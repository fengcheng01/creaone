import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { IslandBridge } from '../src/runtime/island-bridge.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { redactSensitiveText } from '../src/shared/redaction.ts';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'creaone-island-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, path: join(root, 'island', 'external-agents.json') };
}

test('灵动岛原子写出进度和心跳，五分钟后清理终态', t => {
  const { path, root } = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 120_000 });
  const bridge = new IslandBridge(path);
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  bridge.upsertTurn('t', 'creaone-native', '普通对话', root);
  bridge.upsertTask('w', 'acp-custom', '实现'.repeat(40), root, 'claude-code');
  assert.equal(read().source, 'creaone');
  assert.deepEqual(read().agents.map(a => [a.id, a.provider, a.phase]), [
    ['turn-t', 'creaone', 'running'], ['w', 'claudeCode', 'running'],
  ]);
  assert.equal(read().agents[1].task.length, 48);
  bridge.updateTurnSummary('t', '正在读取 example.ts');
  t.mock.timers.tick(250);
  assert.equal(read().agents[0].summary, '正在读取 example.ts');
  t.mock.timers.tick(7750);
  assert.equal(read().updatedAt, 128_000);
  assert.equal(read().agents[0].updatedAt, 128_000);
  assert.equal(read().agents[0].startedAt, 120_000);
  bridge.finishTurn('t', 'completed');
  bridge.finishTask('w', 'failed');
  assert.deepEqual(read().agents.map(a => a.phase), ['completed', 'failed']);
  t.mock.timers.tick(299_999);
  assert.equal(read().agents.length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(read().agents, []);
  assert.deepEqual(readdirSync(join(root, 'island')), ['external-agents.json']);
  bridge.close();
});

test('并发审批仅影响所属 Worker 或普通对话，退出同步清除在途状态', async t => {
  const { path } = fixture(t);
  const bridge = new IslandBridge(path);
  t.after(() => bridge.close());
  const agents = () => JSON.parse(readFileSync(path, 'utf8')).agents;
  bridge.upsertTurn('t', 'codex', '普通对话');
  bridge.upsertTask('w1', 'deepseek-harness', '后端');
  bridge.upsertTask('w2', 'antigravity', '前端');
  bridge.setWorkflowGate('run');
  const gate = new PermissionGate(() => {}, 120_000, pending => bridge.syncPendingApprovals(pending));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const request = { sessionId: 's', turnId: 't', workspaceId: 'ws', callId: 'call', toolName: 'run_shell',
    riskLevel: 'L3', commandOrPath: 'Bearer secret-value' };
  const promises = [
    gate.wait({ ...request, taskId: 'w2' }, controller.signal),
    gate.wait({ ...request, taskId: 'w2' }, controller.signal),
    gate.wait(request, controller.signal),
  ];
  assert.deepEqual(agents().filter(a => a.needsApproval).map(a => a.id), ['turn-t', 'w2', 'gate-run']);
  assert.ok(!JSON.stringify(agents()).includes('secret-value'));
  const [first, second, third] = gate.listPending('s');
  assert.deepEqual([first.callId, second.callId, third.callId], ['w2:call', 'w2:call', 'call']);
  gate.resolve(first.approvalId, 'allow_once');
  assert.equal(agents().find(a => a.id === 'w2').phase, 'waiting');
  gate.resolve(second.approvalId, 'reject');
  assert.equal(agents().find(a => a.id === 'w2').phase, 'running');
  gate.resolve(third.approvalId, 'allow_once');
  assert.deepEqual(await Promise.all(promises), [true, false, true]);
  bridge.clearWorkflowGate('run');
  bridge.finishTask('w1', 'completed');
  bridge.close();
  assert.deepEqual(agents().map(a => [a.id, a.phase, a.needsApproval]), [['w1', 'completed', false]]);
});

test('外部引擎轮次的真实审批同步到灵动岛，关闭运行时同步移除在途轮次', { timeout: 15_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-island-runtime-'));
  const path = join(root, 'island.json');
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  let runtime;
  t.after(async () => { await runtime?.close(); rmSync(root, { recursive: true, force: true }); });
  const approved = Promise.withResolvers();
  const adapter = {
    id: 'codex', name: 'Codex', capabilities: {},
    async probe() { return { id: 'codex', available: true }; },
    async run({ signal }, callbacks) {
      const command = 'git config user.name';
      callbacks.emit('tool_call', { callId: 'config', toolName: 'run_shell', args: { command }, riskLevel: 'L3' });
      approved.resolve(await callbacks.approve({ callId: 'config', toolName: 'run_shell', commandOrPath: command, riskLevel: 'L3' }));
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    },
  };
  runtime = await startRuntime({ host: createKeychain(), home: join(root, 'data'),
    externalHarnesses: [adapter], islandBridgePath: path });
  const request = async (route, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + route, { method, body: JSON.stringify(body), signal: AbortSignal.timeout(3000),
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' } });
    const result = await res.json();
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  await request('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const workspace = await request('/workspaces', 'POST', { name: '测试', kind: 'coding', rootPath: cwd });
  const session = await request('/sessions', 'POST', { workspaceId: workspace.id });
  const route = '/sessions/' + session.id;
  const turn = await request(route + '/messages', 'POST', { harnessId: 'codex', content: '私有请求文本' });
  const read = () => JSON.parse(readFileSync(path, 'utf8')).agents;
  const expiry = Date.now() + 3000;
  let pending;
  while (Date.now() < expiry) {
    [pending] = await request(route + '/approvals');
    if (pending) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(pending);
  assert.deepEqual(read().map(({ id, provider, phase, needsApproval }) => [id, provider, phase, needsApproval]),
    [['turn-' + turn.turnId, 'codex', 'waiting', true]]);
  await request('/approvals/' + pending.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
  assert.equal(await approved.promise, true);
  assert.equal(read()[0].phase, 'running');
  assert.doesNotMatch(readFileSync(path, 'utf8'), /git config user\.name|私有请求文本/u);
  const closing = runtime.close();
  assert.deepEqual(read(), []);
  await closing;
});

test('脱敏覆盖敏感环境变量、Bearer 和常见密钥格式', () => {
  const value = redactSensitiveText(
    '启动失败 fixture-secret Bearer some.proxy-token sk-direct --password "long value" API_KEY=other',
    { CUSTOM_API_KEY: 'fixture-secret' },
  );
  assert.doesNotMatch(value, /fixture-secret|some\.proxy-token|sk-direct|long value|API_KEY=other/u);
  assert.match(value, /^启动失败/u);
});

test('测试隔离真实 APPDATA，显式关闭和磁盘失败均安全', t => {
  const { root, path } = fixture(t);
  const appdata = process.env.APPDATA;
  const override = process.env.CREAONE_ISLAND_BRIDGE_PATH;
  t.after(() => {
    if (appdata === undefined) delete process.env.APPDATA; else process.env.APPDATA = appdata;
    if (override === undefined) delete process.env.CREAONE_ISLAND_BRIDGE_PATH; else process.env.CREAONE_ISLAND_BRIDGE_PATH = override;
  });
  process.env.APPDATA = root;
  delete process.env.CREAONE_ISLAND_BRIDGE_PATH;
  const fallback = new IslandBridge();
  fallback.upsertTurn('t', 'codex', '测试');
  fallback.close();
  assert.equal(existsSync(join(root, 'com.epoint.SplitMergeTool')), false);
  process.env.CREAONE_ISLAND_BRIDGE_PATH = path;
  const disabled = new IslandBridge(null);
  disabled.upsertTurn('t', 'codex', '测试');
  disabled.close();
  assert.equal(existsSync(path), false);
  const overridden = new IslandBridge();
  overridden.upsertTurn('t', 'codex', '测试');
  overridden.close();
  assert.equal(existsSync(path), true);
  mkdirSync(join(root, 'broken'));
  writeFileSync(join(root, 'broken', 'file'), '');
  const broken = new IslandBridge(join(root, 'broken', 'file', 'external-agents.json'));
  assert.doesNotThrow(() => {
    broken.upsertTurn('t', 'codex', '测试');
    broken.close();
  });
});
