import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from './runtime-test-support.mjs';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

async function setup(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-scenes-')));
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function restart() {
    await runtime?.close();
    runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data') });
  }
  await restart();
  async function request(path, method = 'GET', body) {
    const { baseUrl, token } = runtime.config;
    return fetch(baseUrl + path, { method, body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10_000) });
  }
  async function api(...args) {
    const res = await request(...args);
    const result = await res.json();
    assert.equal(result.code, 0, result.message);
    return result.data;
  }
  async function expectError(status, code, ...args) {
    const res = await request(...args);
    assert.equal(res.status, status);
    const error = await res.json();
    assert.equal(error.code, code);
    return error.message;
  }
  async function runTurn(route, content) {
    const response = await request(route + '/stream');
    const { turnId } = await api(route + '/messages', 'POST', { content });
    const events = [];
    for await (const event of stream(response)) {
      if (event.data.turnId !== turnId) continue;
      events.push(event);
      if (event.type === 'turn_error') assert.fail(JSON.stringify(event.data));
      if (event.type === 'turn_completed') return { completed: event.data, events };
    }
    assert.fail('SSE 未返回轮次完成事件');
  }
  return { home, restart, api, expectError, runTurn, get config() { return runtime.config; } };
}

test('场景 CRUD 与默认权限配置按契约校验并跨重启保存', async t => {
  const env = await setup(t);
  const { api, expectError, restart } = env;
  const config = '/app/agent/config';
  for (const path of ['/scenes', config]) {
    assert.equal((await fetch(env.config.baseUrl + path)).status, 401);
  }
  const builtins = await api('/scenes');
  assert.deepEqual(new Set(builtins.map(scene => scene.id)), new Set(['coding', 'triage', 'review', 'office']));
  assert.ok(builtins.every(scene => scene.isBuiltin && scene.instruction));
  assert.deepEqual(await api(config), { defaultPermissionMode: 'standard', defaultHarnessId: '', backgroundSummaryEnabled: false, fastshAccelerationEnabled: true, taskStateRecoveryEnabled: false });

  const create = { id: ' report_2 ', label: '报告整理', instruction: '梳理关键证据。' };
  const report = await api('/scenes', 'POST', create);
  assert.equal(report.id, 'report_2');
  assert.equal(report.label, create.label);
  assert.equal(report.instruction, create.instruction);
  assert.equal(report.isBuiltin, false);
  assert.equal(typeof report.updatedAt, 'string');
  const generated = await api('/scenes', 'POST', { label: '自动标识', instruction: '生成标识。' });
  assert.match(generated.id, /^[a-z0-9][a-z0-9_-]{0,47}$/u);
  await expectError(409, 40901, '/scenes', 'POST', create);
  await expectError(409, 40901, '/scenes', 'POST', { ...create, id: 'coding' });
  await expectError(400, 40001, '/scenes', 'POST', { ...create, id: 'Invalid/id' });
  await expectError(400, 40001, '/scenes/' + report.id, 'PATCH', { defaultRightTab: 'invalid' });
  await expectError(404, 40401, '/scenes/missing', 'PATCH', { label: '不存在' });
  await expectError(404, 40401, '/scenes/missing', 'DELETE');
  assert.equal(await expectError(403, 40301, '/scenes/coding', 'DELETE'), '内置场景不可删除');
  const coding = await api('/scenes/coding', 'PATCH', { label: '代码整理', instruction: '整理源代码。' });
  assert.equal(coding.label, '代码整理');
  assert.equal(coding.instruction, '整理源代码。');
  assert.equal(coding.isBuiltin, true);
  const updated = await api('/scenes/' + report.id, 'PATCH', { defaultRightTab: 'table', toolsBadge: '报表工具' });
  assert.deepEqual({ ...updated, updatedAt: report.updatedAt }, { ...report, defaultRightTab: 'table', toolsBadge: '报表工具' });

  await expectError(400, 40001, config, 'PATCH', { maxModelSteps: 40 });
  await expectError(400, 40001, config, 'PATCH', { taskTokenLimit: 2000 });
  await expectError(400, 40001, config, 'PATCH', { taskTimeLimitMinutes: 5 });
  await expectError(400, 40001, config, 'PATCH', { defaultPermissionMode: 'workspace', unexpected: true });
  await expectError(400, 40001, config, 'PATCH', {});
  assert.deepEqual(await api(config, 'PATCH', { defaultPermissionMode: 'full' }),
    { defaultPermissionMode: 'full', defaultHarnessId: '', backgroundSummaryEnabled: false, fastshAccelerationEnabled: true, taskStateRecoveryEnabled: false });
  const fullWorkspace = await api('/workspaces', 'POST', { name: '完整访问默认值', kind: 'coding', rootPath: env.home });
  const fullDefaultSession = await api('/sessions', 'POST', { workspaceId: fullWorkspace.id });
  assert.equal(fullDefaultSession.permissionMode, 'full');
  await expectError(400, 40001, config, 'PATCH', { defaultHarnessId: '\u0000' });
  assert.deepEqual(await api(config, 'PATCH', { defaultPermissionMode: 'workspace' }),
    { defaultPermissionMode: 'workspace', defaultHarnessId: '', backgroundSummaryEnabled: false, fastshAccelerationEnabled: true, taskStateRecoveryEnabled: false });
  assert.deepEqual(await api(config, 'PATCH', { defaultHarnessId: 'codex' }),
    { defaultPermissionMode: 'workspace', defaultHarnessId: 'codex', backgroundSummaryEnabled: false, fastshAccelerationEnabled: true, taskStateRecoveryEnabled: false });
  await restart();
  assert.deepEqual(await api(config), { defaultPermissionMode: 'workspace', defaultHarnessId: 'codex', backgroundSummaryEnabled: false, fastshAccelerationEnabled: true, taskStateRecoveryEnabled: false });
  const saved = await api('/scenes');
  assert.deepEqual(saved.find(scene => scene.id === 'coding'), coding);
  assert.deepEqual(saved.find(scene => scene.id === report.id), updated);
  assert.deepEqual(await api('/scenes/' + report.id, 'DELETE'), { deleted: true });
  await restart();
  assert.ok(!(await api('/scenes')).some(scene => scene.id === report.id));
});

test('自定义场景保留工具并注入提示词，长链路不再被旧步数限制截断', async t => {
  const { home, api, runTurn } = await setup(t);
  writeFileSync(join(home, 'evidence.txt'), '可用于总结的证据');
  const fake = await startFakeModel({
    respond({ task, toolCount, write }) {
      if (task === '验证自然结束') {
        if (toolCount === 0) {
          write({ content: '说明：' });
          writeToolCalls(write, ['read_file', { path: 'evidence.txt' }]);
        } else {
          write({ content: '## 结果' });
          write({ content: '\n已核对。' }, 'stop');
        }
      } else if (task === '验证长链路') {
        if (toolCount === 0) write({ content: '阶段一\n' });
        if (toolCount === 1) write({ content: '阶段二\n\n' });
        if (toolCount === 7) write({ content: '阶段三' });
        if (toolCount < 8) writeToolCalls(write, ['read_file', { path: 'evidence.txt' }]);
        else {
          write({ reasoning_content: '根据已读取的证据汇总。' });
          write({ content: '## 阶段汇总' }, 'stop');
        }
      } else if (task === '验证场景回退') {
        write({ content: '通用提示已启用。' }, 'stop');
      } else {
        write({ reasoning_content: '根据已读取的证据汇总。' });
        write({ content: '## 阶段汇总' }, 'stop');
      }
      return true;
    },
  });
  t.after(() => fake.close());
  await api('/models', 'POST', {
    name: '模拟主模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret', models: ['primary'], isDefault: true,
  });
  const { id: workspaceId } = await api('/workspaces', 'POST', { name: '场景验证项目', kind: 'coding', rootPath: home });
  const { id: scene } = await api('/scenes', 'POST', { id: 'investigation', label: '专项核对', instruction: '首先核对原始证据。' });
  const session = await api('/sessions', 'POST', { workspaceId, scene });
  assert.equal(session.scene, scene);
  const route = '/sessions/' + session.id;
  const natural = await runTurn(route, '验证自然结束');
  assert.equal(natural.completed.finishReason, 'stop');
  assert.equal(natural.completed.stepLimitReached, undefined);
  assert.deepEqual(natural.events.filter(event => event.type === 'text_delta').map(event => event.data.delta),
    ['说明：', '\n\n', '## 结果', '\n已核对。']);
  const first = fake.contexts.find(body => body.stream);
  assert.match(first.messages.find(message => message.role === 'system').content, /首先核对原始证据。/u);
  for (const name of ['read_file', 'run_shell', 'emit_review_checklist']) {
    assert.ok(first.tools.some(tool => tool.function.name === name), name);
  }

  await api('/scenes/' + scene, 'PATCH', { instruction: '使用更新后的场景指令。' });
  const start = fake.contexts.length;
  const { completed, events } = await runTurn(route, '验证长链路');
  assert.equal(completed.finishReason, 'stop');
  assert.equal(completed.stepLimitReached, undefined);
  assert.equal(completed.stats.steps - natural.completed.stats.steps, 9);
  assert.equal(completed.stats.rounds - natural.completed.stats.rounds, 1);
  assert.equal(completed.stats.outputTokens - natural.completed.stats.outputTokens, 9 * 24);
  const calls = fake.contexts.slice(start).filter(body => body.stream);
  assert.equal(calls.length, 9);
  for (const call of calls) assert.ok(call.tools.length);
  assert.match(calls[0].messages.find(message => message.role === 'system').content, /使用更新后的场景指令。/u);
  assert.equal(calls.at(-1).messages.filter(message => message.role === 'tool').length, 8);

  const deltas = events.filter(event => event.type === 'text_delta').map(event => event.data.delta);
  assert.deepEqual(deltas, ['阶段一\n', '\n', '阶段二\n\n', '阶段三', '\n\n', '## 阶段汇总']);
  const reasoning = events.filter(event => event.type === 'reasoning_delta').map(event => event.data.delta).join('');
  assert.equal(reasoning, '根据已读取的证据汇总。');
  const history = await api(route + '/events');
  const persisted = history.filter(event => event.payload.turnId === completed.turnId);
  assert.deepEqual(persisted.find(event => event.type === 'assistant_message').payload, {
    turnId: completed.turnId, content: deltas.join(''),
  });
  assert.deepEqual(persisted.find(event => event.type === 'reasoning_delta').payload, { turnId: completed.turnId, delta: reasoning });
  for (const summary of [completed.stats.sessionCostSummary, completed.stats.turnCostSummary]) {
    assert.equal(summary?.status, 'unknown');
    assert.ok(summary.unknownRequests > 0);
    assert.deepEqual(summary.byCurrency, {});
  }
  const {
    sessionCostSummary: _sessionCostSummary,
    turnCostSummary: _turnCostSummary,
    ...persistedStats
  } = completed.stats;
  const persistedCompleted = persisted.find(event => event.type === 'turn_completed').payload;
  assert.equal(persistedCompleted.stats.sessionCostSummary, undefined);
  assert.equal(persistedCompleted.stats.turnCostSummary, undefined);
  assert.deepEqual(persistedCompleted, { ...completed, stats: persistedStats });

  await api('/scenes/' + scene, 'DELETE');
  await runTurn(route, '验证场景回退');
  const system = fake.contexts.at(-1).messages.find(message => message.role === 'system').content;
  assert.match(system, /你是 CreaOne 工作台助手/u);
  assert.doesNotMatch(system, /使用更新后的场景指令/u);
});
