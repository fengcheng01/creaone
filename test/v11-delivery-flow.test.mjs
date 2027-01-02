import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { projectActionResultSchema } from '../src/shared/contract.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

const message = '授信阈值不符合校验规则';
const modulePath = 'credit-service';
const sourcePath = join(modulePath, 'src', 'main', 'java', 'example', 'CreditPolicy.java');
const generatedPath = join(modulePath, 'target', 'generated-sources', 'example', 'CreditPolicy.java');
const source = [
  'package example;',
  'public final class CreditPolicy {',
  '    public static int limit(int value) {',
  `        if (value < 0) throw new IllegalArgumentException("${message}");`,
  '        return 1;',
  '    }',
  '}',
  '',
].join('\n');

const processResult = (stdout = '', exitCode = 0) => ({
  stdout, stderr: '', exitCode, timedOut: false, truncated: false, treeTerminated: null,
});

async function fixture(t, respond, execute) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-交付验证-')));
  const root = join(home, '项目');
  const jdkHome = join(home, 'JDK 8');
  const mavenHome = join(home, 'Maven');
  const host = createKeychain();
  const frames = [];
  let runtime;
  let fake;
  t.after(async () => {
    await runtime?.close();
    await fake?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const put = (path, content = '') => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  const pom = '<modelVersion>4.0.0</modelVersion><groupId>example</groupId><version>1.0</version>';
  put(join(root, 'pom.xml'), `<project>${pom}<artifactId>credit</artifactId><packaging>pom</packaging>
    <modules><module>${modulePath}</module><module>credit-api</module></modules></project>`);
  put(join(root, 'credit-api', 'pom.xml'), `<project>${pom}<artifactId>credit-api</artifactId></project>`);
  put(join(root, modulePath, 'pom.xml'), `<project>${pom}<artifactId>${modulePath}</artifactId>
    <properties><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
      <maven.compiler.source>8</maven.compiler.source><maven.compiler.target>8</maven.compiler.target></properties>
    <dependencies><dependency><groupId>junit</groupId><artifactId>junit</artifactId>
      <version>4.13.2</version><scope>test</scope></dependency></dependencies></project>`);
  put(join(root, sourcePath), source);
  put(join(root, generatedPath), source);
  put(join(root, modulePath, 'src/test/java/example/CreditPolicyTest.java'), `package example;
public class CreditPolicyTest {
    @org.junit.Test public void minimumLimit() {
        org.junit.Assert.assertEquals(2, CreditPolicy.limit(0));
    }
}
`);
  put(join(jdkHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'));
  put(join(mavenHome, 'bin', 'm2.conf'));
  put(join(mavenHome, 'boot', 'plexus-classworlds-2.6.0.jar'));

  const start = () => startRuntime({ host, home: join(home, 'data'), async projectActionExecutor(_command, args, cwd) {
    if (args[0] === '-version') return { ...processResult(), stderr: 'openjdk version "1.8.0_402"' };
    if (args.at(-1) === '--version') return processResult('Apache Maven 3.9.9');
    frames.push({ args, cwd });
    return execute(cwd);
  } });
  fake = await startFakeModel({ respond });
  runtime = await start();
  const request = (path, method = 'GET', body) => fetch(runtime.config.baseUrl + path, {
    method, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
  });
  const api = async (...args) => {
    const response = await request(...args);
    const result = await response.json();
    assert.equal(response.status, 200, result.message);
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  await api('/models', 'POST', { name: '模拟交付模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl,
    apiKey: 'smoke-secret', models: ['primary'], isDefault: true });
  const { id: workspaceId } = await api('/workspaces', 'POST', { name: '多模块项目', kind: 'coding', rootPath: root });
  await api(`/workspaces/${workspaceId}/project-actions`, 'PATCH', {
    trusted: true, jdkHome, mavenHome, modulePath, testClass: 'example.CreditPolicyTest', timeoutSec: 15,
  });
  const { id } = await api('/sessions', 'POST', { workspaceId, permissionMode: 'workspace' });
  return { root, route: '/sessions/' + id, frames, request, api, async restart() {
    await runtime.close();
    runtime = await start();
  } };
}

async function runTurn({ route, api, request }, content, onEvent) {
  const live = stream(await request(route + '/stream'));
  const { turnId } = await api(route + '/messages', 'POST', { content });
  const events = [];
  for await (const event of live) {
    if (event.data.turnId !== turnId) continue;
    events.push(event);
    assert.notEqual(event.type, 'turn_error', JSON.stringify(event.data));
    await onEvent?.(event);
    if (event.type === 'turn_completed') return events;
  }
  assert.fail('未收到轮次完成事件');
}

const approvalPath = data => '/approvals/' + data.approvalId + '/resolve';
const isActionResult = (type, payload) => type === 'tool_result' && payload.toolName === 'run_project_action';
const isDeliveryEvent = (type, payload) => type === 'snapshot_created' || isActionResult(type, payload);

test('从中文文案定位源码，经补丁、定向测试失败和修复重跑后可在重启时还原交付历史', { timeout: 20_000 }, async t => {
  const input = `修复业务边界值计算，保留异常提示“${message}”，并运行已配置的定向测试。`;
  assert.doesNotMatch(input, /\.java\b/iu);
  const env = await fixture(t, ({ body, task, toolCount, write }) => {
    const results = body.messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
    const match = results[0]?.output?.matches?.[0];
    const action = results.at(-1)?.output;
    if (toolCount === 0 && task === input) {
      writeToolCalls(write, ['search_text', { query: message, contextLines: 1 }]);
    } else if (match && (toolCount === 1 || (toolCount === 3 && action?.status === 'failed' &&
        action.logExcerpt.includes('断言失败：期望 2，实际 3')))) {
      const original = match.after[0];
      const oldLine = toolCount === 1 ? original : original.replace('1', '3');
      const newLine = original.replace('1', toolCount === 1 ? '3' : '2');
      const line = match.line + 1;
      const label = match.path.replaceAll('\\', '/');
      const patch = `--- a/${label}\n+++ b/${label}\n@@ -${line} +${line} @@\n-${oldLine}\n+${newLine}\n`;
      writeToolCalls(write, ['patch_file', { path: match.path, patch }]);
    } else if ((toolCount === 2 || toolCount === 4) && results.at(-1)?.ok) {
      writeToolCalls(write, ['run_project_action', { actionId: 'test_class' }]);
    } else {
      write({ content: '处理结束。' }, 'stop');
    }
    return true;
  }, cwd => {
    const code = readFileSync(join(cwd, sourcePath), 'utf8');
    const value = code.match(/\breturn (\d+);/u)?.[1];
    return value === '2' ? processResult('Tests run: 1, Failures: 0, Errors: 0, Skipped: 0')
      : processResult(`Tests run: 1, Failures: 1, Errors: 0, Skipped: 0\n断言失败：期望 2，实际 ${value}`, 1);
  });
  const { api, route, root, frames } = env;
  const readHistory = async () => (await api(route + '/events')).filter(event => isDeliveryEvent(event.type, event.payload));
  const snapshots = async () => api(route + '/snapshots');
  const approvals = [];
  const live = await runTurn(env, input, async ({ type, data }) => {
    if (type !== 'approval_required') return;
    assert.equal(data.toolName, 'run_project_action');
    assert.equal(data.allowSession, false);
    assert.equal(frames.length, approvals.length);
    approvals.push(data.approvalId);
    if (approvals.length === 1) {
      assert.equal(readFileSync(join(root, sourcePath), 'utf8'), source.replace('return 1;', 'return 3;'));
    }
    if (approvals.length === 2) {
      const intermediate = await readHistory();
      assert.deepEqual(intermediate.map(event => event.type), ['snapshot_created', 'tool_result', 'snapshot_created']);
      const [firstEdit, failed, newEdit] = intermediate;
      assert.ok(firstEdit.seq < failed.seq && failed.seq < newEdit.seq);
      assert.equal(failed.payload.output.status, 'failed');
      assert.ok((await snapshots()).some(item => item.id === newEdit.payload.snapshot.id && !item.reverted));
    }
    await api(approvalPath(data), 'POST', { decision: 'allow_once' });
  });
  assert.equal(live.at(-1).data.finishReason, 'stop');
  assert.equal(new Set(approvals).size, 2);
  assert.equal(frames.length, 2);
  for (const { args, cwd } of frames) {
    assert.equal(cwd, root);
    assert.deepEqual(args.slice(-5), ['test', '-DfailIfNoTests=true', '-Dtest=example.CreditPolicyTest', '-pl', modulePath]);
  }
  const results = live.filter(event => event.type === 'tool_result').map(event => event.data);
  assert.deepEqual(results.map(result => [result.toolName, result.ok]), [
    ['search_text', true], ['patch_file', true], ['run_project_action', false], ['patch_file', true], ['run_project_action', true],
  ]);
  assert.deepEqual(results[0].output.matches.map(match => match.path), [sourcePath]);
  assert.equal(readFileSync(join(root, generatedPath), 'utf8'), source);
  assert.equal(readFileSync(join(root, sourcePath), 'utf8'), source.replace('return 1;', 'return 2;'));

  await env.restart();
  const history = await readHistory();
  assert.deepEqual(history.map(event => event.type), ['snapshot_created', 'tool_result', 'snapshot_created', 'tool_result']);
  assert.ok(history.every((event, index) => index === 0 || history[index - 1].seq < event.seq));
  assert.deepEqual(history.map(event => event.payload),
    live.filter(event => isDeliveryEvent(event.type, event.data)).map(event => event.data));
  const [firstEdit, failed, newEdit, passed] = history;
  assert.equal(firstEdit.payload.snapshot.id, results[1].output.snapshotId);
  assert.equal(newEdit.payload.snapshot.id, results[3].output.snapshotId);
  const failedOutput = projectActionResultSchema.parse(failed.payload.output);
  const passedOutput = projectActionResultSchema.parse(passed.payload.output);
  assert.equal(failedOutput.status, 'failed');
  assert.match(failedOutput.logExcerpt, /断言失败：期望 2，实际 3/u);
  assert.deepEqual(failedOutput.testStats, { run: 1, failures: 1, errors: 0, skipped: 0 });
  assert.equal(passedOutput.status, 'passed');
  assert.deepEqual(passedOutput.testStats, { run: 1, failures: 0, errors: 0, skipped: 0 });
  assert.deepEqual((await snapshots()).map(({ id, filePath, reverted }) => ({ id, filePath, reverted })),
    [newEdit, firstEdit].map(({ payload: { snapshot: { id } } }) => ({ id, filePath: sourcePath, reverted: false })));
});

test('审批层意外异常仍通过 SSE 和历史接口提供结构化验证结果', { timeout: 20_000 }, async t => {
  const env = await fixture(t, ({ toolCount, write }) => {
    if (toolCount === 0) writeToolCalls(write, ['run_project_action', { actionId: 'test_class' }]);
    else write({ content: '处理结束。' }, 'stop');
    return true;
  }, () => assert.fail('审批异常后不得启动验证'));
  t.mock.method(PermissionGate.prototype, 'wait', async () => { throw new Error('模拟审批通道异常'); });
  const live = await runTurn(env, '运行已配置的定向测试。');
  const history = await env.api(env.route + '/events');
  const results = history.filter(event => isActionResult(event.type, event.payload));
  assert.equal(results.length, 1);
  const [result] = results;
  assert.equal(result.payload.ok, false);
  assert.equal(projectActionResultSchema.parse(result.payload.output).status, 'env_error');
  assert.deepEqual(result.payload, live.find(event => isActionResult(event.type, event.data))?.data);
  assert.equal(env.frames.length, 0);
});
