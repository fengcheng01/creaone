import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { writeNodeCli as ompWriteCli } from './fixtures/node-cli.mjs';
import { createKeychain } from '../electron/keychain.ts';
import { resolveCliExecutable, spawnCliProcess } from '../src/platform/process.ts';
import {
  ACP_HARNESS_PRESETS, AcpAdapter, QODER_NOTIFICATION_SETTINGS, acpRuntimeArgs, createBuiltinAcpHarnesses, extractAcpModels,
} from '../src/runtime/harnesses/acp-adapter.ts';
import { JsonRpcStdio } from '../src/runtime/harnesses/jsonrpc-stdio.ts';
import {
  OMP_ACP_ARGS, isOmpCommand, ompLaunchPolicy, ompMessages, ompUpgradeMessage, ompVersionFromOutput, ompVersionOlderThan,
} from '../src/runtime/harnesses/omp-acp.ts';
import { HarnessRegistry, resolveHarnessExecutable } from '../src/runtime/harnesses/registry.ts';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';

const fixture = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url));
const mcpServers = { 'creaone-orchestrator': {
  type: 'http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer fixture' },
} };

function restoreProcessEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function adapter(t, flags = [], presetId) {
  const exits = [];
  const children = [];
  const engine = new AcpAdapter({ id: 'acp-fixture', name: '测试引擎', command: process.execPath, args: [fixture, ...flags], presetId },
    (exe, args, opts) => {
      const process = spawnCliProcess(exe, args, opts);
      children.push(process);
      exits.push(once(process, 'close'));
      return process;
    });
  t.after(async () => { await engine.close(); await Promise.all(exits); });
  return { engine, exits, children };
}

const request = (input, overrides = {}) => ({
  sessionId: 'session', turnId: 'turn', depth: 0, cwd: process.cwd(), signal: AbortSignal.timeout(15000),
  input: { content: input }, ...overrides,
});
const emptyCallbacks = { emit: () => {}, bind: () => {}, approve: () => false };

test('Antigravity Worker 启动连接失败时清理临时配置目录', async () => {
  let isolated;
  const engine = new AcpAdapter({ id: 'antigravity', name: '测试引擎', command: process.execPath, args: [], presetId: 'antigravity' },
    (_exe, args) => {
      isolated = args[args.indexOf('--gemini-dir') + 1];
      assert.ok(existsSync(isolated));
      throw new Error('模拟连接失败');
    });
  try {
    await assert.rejects(engine.run(request('测试', { depth: 1, executablePath: process.execPath }), emptyCallbacks),
      { code: 50001 });
    assert.equal(existsSync(isolated), false);
  } finally {
    if (isolated) rmSync(isolated, { recursive: true, force: true });
  }
});

test('ACP 探测协议与能力，握手失败也回收探测进程', { timeout: 30000 }, async t => {
  const { engine, exits } = adapter(t);
  const info = await engine.probe({}, AbortSignal.timeout(15000));
  assert.equal(info.version, '1.2.3');
  assert.equal(info.kind, 'acp');
  assert.equal(info.available, true);
  assert.equal(info.capabilities.canInjectMcp, true);
  assert.equal(info.capabilities.supportsResume, true);
  await Promise.all(exits);
  const unsupported = adapter(t, ['--bad-version']).engine;
  assert.equal((await unsupported.probe({}, AbortSignal.timeout(15000))).available, false);
  const silent = adapter(t, ['--no-initialize']).engine;
  assert.equal((await silent.probe({}, AbortSignal.timeout(20000))).available, false);
});

test('ACP 探测优先显示 CLI 真实版本，而不是桥接硬编码的占位版本', { timeout: 30000 }, async t => {
  for (const presetId of ['deepseek-harness', 'opencode', 'mimo-code']) {
    const { engine, exits } = adapter(t, ['--placeholder-version'], presetId);
    const info = await engine.probe({}, AbortSignal.timeout(15000));
    assert.equal(info.available, true);
    assert.equal(info.version, '0.2.2-rc.5', presetId);
    await Promise.all(exits);
  }
});

test('Qoder 探测区分版本、ACP 握手、未登录和普通建会话错误', { timeout: 30000 }, async t => {
  const probeQoder = async (flags = [], presetId = 'qoder', initializeTimeoutMs = 2000) => {
    const engine = new AcpAdapter({
      id: presetId, name: presetId === 'qoder-cn' ? 'Qoder CN' : 'Qoder',
      command: process.execPath, args: [fixture, ...flags], presetId, initializeTimeoutMs,
    });
    return engine.probe({ executablePath: process.execPath }, AbortSignal.timeout(15000));
  };
  const ready = await probeQoder();
  assert.equal(ready.available, true);
  assert.equal(ready.authenticated, true);
  assert.match(ready.version, /^\d+\.\d+\.\d+/u);

  const signedOut = await probeQoder(['--auth-required']);
  assert.equal(signedOut.available, true);
  assert.equal(signedOut.authenticated, false);
  assert.match(signedOut.reason, /已安装并完成 ACP 握手，但尚未登录/u);
  assert.match(signedOut.reason, /qoder login/u);

  const signedOutCn = await probeQoder(['--auth-required'], 'qoder-cn');
  assert.equal(signedOutCn.available, true);
  assert.equal(signedOutCn.authenticated, false);
  assert.match(signedOutCn.reason, /qodercn login/u);
  assert.doesNotMatch(signedOutCn.reason, /运行 qoder login/u);

  const signedOutEnglish = await probeQoder(['--authentication-required'], 'qoder-cn');
  assert.equal(signedOutEnglish.available, true);
  assert.equal(signedOutEnglish.authenticated, false);
  assert.match(signedOutEnglish.reason, /已安装并完成 ACP 握手，但尚未登录/u);
  assert.match(signedOutEnglish.reason, /qodercn login/u);

  const sessionFailed = await probeQoder(['--session-failed']);
  assert.equal(sessionFailed.available, true);
  assert.equal(sessionFailed.authenticated, false);
  assert.match(sessionFailed.reason, /无法创建会话/u);
  assert.match(sessionFailed.reason, /配置版本不兼容/u);
  assert.doesNotMatch(sessionFailed.reason, /尚未登录|undefined/u);
  assert.doesNotMatch(sessionFailed.reason, /engine-session-build-1234567890abcdefghijklmnopqrstuvwxyz/u);
  assert.match(sessionFailed.reason, /已脱敏/u);

  const handshakeFailed = await probeQoder(['--no-initialize'], 'qoder', 300);
  assert.equal(handshakeFailed.available, false);
  assert.match(handshakeFailed.reason, /已安装，但 ACP 握手失败/u);

  if (process.platform !== 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'creaone-qoder-version-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const wrapper = join(dir, 'qoder');
    writeFileSync(wrapper, `#!/bin/sh\n` +
      `if [ "$1" = "--version" ]; then echo "download failed" >&2; exit 1; fi\n` +
      `exec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
    const engine = new AcpAdapter({ id: 'qoder', name: 'Qoder', command: 'qoder', args: ['--acp'], presetId: 'qoder' });
    const versionFailed = await engine.probe({ executablePath: wrapper }, AbortSignal.timeout(15000));
    assert.equal(versionFailed.available, false);
    assert.equal(versionFailed.authenticated, false);
    assert.equal(versionFailed.executablePath, realpathSync.native(wrapper));
    assert.match(versionFailed.reason, /--version 检查失败/u);
  }
});

test('ACP 续接时注入 HTTP MCP，归一化流与审批并屏蔽历史回放', { timeout: 20000 }, async t => {
  const { engine } = adapter(t, ['--master-mcp']);
  const events = [], approvals = [];
  await engine.run(request('审批', { externalSessionId: 'saved', modelId: '测试模型', mcpServers }), {
    emit: (type, data) => events.push({ type, ...data }),
    bind: id => assert.equal(id, 'saved'),
    approve: tool => { approvals.push(tool); return tool.callId !== 'cmd'; },
  });
  assert.deepEqual(approvals.map(tool => tool.callId), ['edit', 'cmd', 'unknown-edit']);
  assert.deepEqual(approvals[0].writePaths, [join(process.cwd(), 'note.txt')]);
  assert.equal(approvals[1].commandOrPath, 'echo test');
  assert.equal(approvals[1].toolName, 'run_shell');
  assert.equal(approvals[2].riskLevel, 'L3');
  assert.equal(approvals[2].guardrail, 'force_confirm');
  assert.equal(approvals[2].allowSession, false);
  assert.deepEqual(approvals[2].writePaths, []);
  assert.match(approvals[2].commandOrPath, /目标路径未知/u);
  assert.deepEqual(events.map(event => event.type), ['reasoning_delta', 'tool_call', 'tool_result', 'text_delta']);
  assert.equal(events[2].ok, true);
  assert.equal(events[3].delta, 'yes,no,yes,cancelled,yes');
});

test('ACP Worker 禁止 MCP 注入和只读写入，无续接能力或会话失效时新建', { timeout: 20000 }, async t => {
  const unsupported = adapter(t, ['--no-mcp', '--no-resume']).engine;
  const info = await unsupported.probe({}, AbortSignal.timeout(15000));
  assert.equal(info.capabilities.canInjectMcp, false);
  assert.equal(info.capabilities.supportsResume, false);
  const chunks = [];
  const fallbacks = [];
  const callbacks = { ...emptyCallbacks, resumeFallback: () => fallbacks.push(true),
    emit: (type, data) => { if (type === 'text_delta') chunks.push(data.delta); } };
  const worker = adapter(t, ['--expect-no-mcp']).engine;
  let approvalCount = 0;
  await worker.run(request('审批', { depth: 1, worker: { mode: 'read_only', hasWorkspace: true }, mcpServers }), {
    ...callbacks, approve: () => { approvalCount++; return true; },
  });
  assert.equal(approvalCount, 0);
  assert.deepEqual(chunks, ['no,no,no,cancelled,no']);
  const resumable = adapter(t).engine;
  for (const [engine, externalSessionId] of [[unsupported, 'saved'], [resumable, 'invalid'], [resumable, 'disconnected']]) {
    await engine.run(request('继续', { externalSessionId, mcpServers, handoffPrefix: '增量', resumeFallbackPrefix: '完整历史' }), callbacks);
    assert.match(chunks.at(-1), /^新会话 .*完整历史\n\n继续$/u);
  }
  assert.equal(fallbacks.length, 3);
});

test('ACP 取消审批和轮次，子进程忽略取消时强制回收', { timeout: 20000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'creaone-acp-cancel-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const flags of [[], ['--no-cancel-reply']]) {
    const { engine, exits } = adapter(t, flags);
    const controller = new AbortController();
    const result = engine.run(request('中止', { cwd, signal: controller.signal }), {
      ...emptyCallbacks,
      approve: async (_, signal) => {
        queueMicrotask(() => controller.abort());
        await delay(15000, undefined, { signal });
        return true;
      },
    });
    await assert.rejects(result, { name: 'AbortError' });
    await Promise.all(exits);
  }
  assert.equal(readFileSync(join(cwd, 'cancelled.txt'), 'utf8'), '收到中止通知');
});

test('JSON-RPC 忽略 stderr 管道错误并立即拒绝已关闭 stdin 上的请求', { timeout: 15000 }, async t => {
  const child = spawnCliProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const rpc = new JsonRpcStdio(child, { notify: () => {}, request: async () => {}, closed: () => {} });
  t.after(() => rpc.close());
  const stderrClosed = new Promise(resolve => child.stderr.once('close', resolve));
  child.stderr.destroy(new Error('stderr pipe closed'));
  await stderrClosed;
  assert.equal(rpc.alive, true);
  child.stdin.destroy();
  assert.throws(() => rpc.notify('session/cancel'), { code: 50001 });
  await assert.rejects(rpc.request('session/prompt'), /引擎进程连接已中断/u);
});

test('JSON-RPC 以进程 close 与输出结束生成 stderr 诊断，不截断超过 150ms 才到达的尾部', { timeout: 15_000 }, async () => {
  const child = spawn(process.execPath, ['-e', `
    setTimeout(() => {
      process.stderr.write('延迟到达的 MiMo 401 诊断');
      process.exit(7);
    }, 260);
  `], { stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = Promise.withResolvers();
  const rpc = new JsonRpcStdio(child, {
    notify: () => {},
    request: async () => {},
    closed: error => closed.resolve(error),
  });
  await closed.promise;
  assert.match(rpc.recentStderr(600), /MiMo 401 诊断/u);
  await rpc.close();
});

test('JSON-RPC 在 readline 转发 stdout 错误时结束待响应请求', { timeout: 15000 }, async t => {
  const child = spawnCliProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const rpc = new JsonRpcStdio(child, { notify: () => {}, request: async () => {}, closed: () => {} });
  t.after(() => rpc.close());
  const rejected = assert.rejects(rpc.request('session/prompt'), { code: 50001 });
  child.stdout.destroy(new Error('stdout pipe closed'));
  await rejected;
  assert.equal(rpc.alive, false);
});

test('JSON-RPC 引擎错误按统一分类给出限流、鉴权等原因，未知错误沿用兜底文案', { timeout: 15000 }, async t => {
  for (const [message, expected] of [
    ['upstream returned 429: too many requests', '模型或引擎触发限流或额度不足，请稍后重试并检查用量'],
    ['authentication_error: invalid x-api-key', '模型或引擎鉴权失败，请检查 API Key、登录态或权限配置'],
    ['engine exploded', '引擎拒绝请求，请检查模型、会话和引擎配置'],
  ]) {
    const source = "require('node:readline').createInterface({ input: process.stdin }).once('line', line => {\n" +
      "  const { id } = JSON.parse(line);\n" +
      "  process.stdout.write(JSON.stringify({ id, error: { code: -32000, message: " + JSON.stringify(message) + " } }) + '\\n');\n" +
      "});";
    const child = spawnCliProcess(process.execPath, ['-e', source]);
    const rpc = new JsonRpcStdio(child, { notify: () => {}, request: async () => {}, closed: () => {} });
    t.after(() => rpc.close());
    await assert.rejects(rpc.request('session/prompt'), { code: 50001, message: expected });
  }
});

test('ACP 在 stdin 关闭与轮次取消同时发生时安全结束', { timeout: 15000 }, async t => {
  const { engine, children, exits } = adapter(t);
  const controller = new AbortController();
  const result = engine.run(request('中止', { signal: controller.signal }), {
    ...emptyCallbacks,
    approve: async (_, signal) => {
      children.at(-1).stdin.destroy();
      controller.abort();
      await delay(15000, undefined, { signal });
      return true;
    },
  });
  await assert.rejects(result, { name: 'AbortError' });
  await Promise.all(exits);
});

test('Windows ACP 父进程先退出时回收子进程', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'creaone-acp-tree-'));
  const pidFile = join(cwd, 'child.pid');
  t.after(() => {
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8'))); } catch { /* 子进程已退出。 */ }
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  const { engine } = adapter(t);
  await assert.rejects(engine.run(request('进程断开', { cwd }), emptyCallbacks), { code: 50001 });
  assert.throws(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0), { code: 'ESRCH' });
});

test('旧库会话绑定补齐接收方版本，未带版本的 ACP 配置按首版读取', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-acp-version-migration-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const old = new DatabaseSync(join(home, 'creaone.sqlite'));
  old.exec(`
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
    CREATE TABLE session_harness_bindings (
      session_id TEXT NOT NULL, harness_id TEXT NOT NULL, external_session_id TEXT,
      last_synced_seq INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
      PRIMARY KEY(session_id, harness_id)
    );
  `);
  old.prepare('INSERT INTO app_settings VALUES (?,?)').run('custom_acp_harnesses', JSON.stringify({
    'acp-old': { id: 'acp-old', name: '旧 ACP', command: 'node', args: [], defaultModel: '', envCipher: {} },
  }));
  old.prepare('INSERT INTO session_harness_bindings VALUES (?,?,?,?,?)')
    .run('old-session', 'acp-old', 'remote-old', 4, '2026-01-01T00:00:00.000Z');
  old.close();

  const store = new Store(home);
  try {
    assert.ok(store.db.prepare('PRAGMA table_info(session_harness_bindings)').all()
      .some(column => column.name === 'receiver_version'));
    assert.deepEqual({ ...store.harnessBinding('old-session', 'acp-old') }, {
      externalSessionId: 'remote-old', lastSyncedSeq: 4, deliveredThroughSeq: 4, receiverVersion: 0,
    });
    assert.equal(store.harnessReceiverVersion('acp-old'), 1);
  } finally {
    store.close();
  }
});

test('ACP REST 预设、校验、加密持久化、配置更新和删除回退', { timeout: 45000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-acp-rest-'));
  const host = createKeychain();
  let runtime = await startRuntime({ host, home, externalHarnesses: [] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const api = async (path, method = 'GET', body) => {
    const { baseUrl, token } = runtime.config;
    const res = await fetch(baseUrl + path, { method, body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
    return res.json();
  };
  const presets = await api('/harnesses/acp/presets');
  assert.deepEqual(presets.data.map(item => item.id),
    ['deepseek-harness', 'opencode', 'mimo-code', 'antigravity', 'qoder', 'qoder-cn', 'zcode', 'gemini-cli', 'omp', 'custom']);
  // 本测试以空外部引擎清单启动：这份清单里没有内置实例；默认清单下的内置 OMP 入口由下面的用例覆盖。
  assert.deepEqual(presets.data.find(item => item.id === 'omp'), {
    id: 'omp', name: 'Oh My Pi', description: 'Oh My Pi 编程 Agent（默认原生 RPC，可兼容 ACP；写入只经命令审批，暂不承担写入型 Worker）',
    command: 'omp', args: [...OMP_ACP_ARGS], defaultModel: '',
  });
  assert.equal((await api('/harnesses')).data.some(item => item.presetId === 'omp'), false);
  assert.deepEqual(
    presets.data.find(item => item.id === 'qoder'),
    {
      id: 'qoder', name: 'Qoder (ACP)', description: 'Qoder 官方编程 Agent（qoder --acp）',
      command: 'qoder', args: ['--acp', '--settings', QODER_NOTIFICATION_SETTINGS], defaultModel: '',
    },
  );
  assert.deepEqual(presets.data.find(item => item.id === 'qoder-cn'), {
    id: 'qoder-cn', name: 'Qoder CN (ACP)', description: 'Qoder 中国版编程 Agent（qodercn --acp）',
    command: 'qodercn', args: ['--acp', '--settings', QODER_NOTIFICATION_SETTINGS], defaultModel: '',
  });
  assert.deepEqual(presets.data.find(item => item.id === 'mimo-code').args, ['--pure', 'acp']);
  assert.deepEqual(presets.data.find(item => item.id === 'gemini-cli').args,
    ['--experimental-acp', '--extensions', 'none']);
  assert.equal((await api('/harnesses')).data[0].kind, 'builtin');
  const plain = '仅供测试的值';
  const input = { name: '测试引擎', command: process.execPath, args: [fixture, '--env-added'],
    env: { CREAONE_ACP_FIXTURE: plain, KEEP: '保留测试值' }, presetId: 'custom', defaultModel: '测试模型' };
  for (const invalid of [{ id: 'acp-a' }, { name: '  ' }, { command: '' }, { args: [1] }, { env: { 'A=B': '坏键' } }]) {
    assert.equal((await api('/harnesses/acp', 'POST', { ...input, ...invalid })).code, 40001);
  }
  const created = await api('/harnesses/acp', 'POST', input);
  assert.equal(created.code, 0);
  const harness = created.data;
  assert.match(harness.id, /^acp-[a-z0-9][a-z0-9-]{1,40}$/u);
  assert.equal(harness.available, true);
  assert.equal(harness.defaultModel, '测试模型');
  assert.deepEqual(harness.envKeys, ['CREAONE_ACP_FIXTURE', 'KEEP']);
  assert.equal(JSON.stringify(created).includes(plain), false);
  assert.equal((await api('/harnesses/acp', 'POST', { ...input, id: harness.id })).code, 40901);
  const generated = (await api('/harnesses/acp', 'POST', { ...input, env: {} })).data;
  assert.notEqual(generated.id, harness.id);
  const db = new DatabaseSync(join(home, 'creaone.sqlite'));
  const settings = () => db.prepare("SELECT value_json FROM app_settings WHERE key='custom_acp_harnesses'").get().value_json;
  try {
    assert.equal(settings().includes(plain), false);
    assert.ok(settings().includes(host.encrypt(plain)));
    assert.equal(JSON.parse(settings())[harness.id].receiverVersion, 1);
    await runtime.close();
    runtime = await startRuntime({ host, home, externalHarnesses: [] });
    assert.deepEqual((await api('/harnesses/' + harness.id + '/probe', 'POST', {})).data.envKeys, harness.envKeys);
    const { data: workspaces } = await api('/workspaces');
    const { data: session } = await api('/sessions', 'POST', { workspaceId: workspaces[0].id });
    const path = '/sessions/' + session.id;
    const { data: switched } = await api(path + '/harness', 'POST', { harnessId: harness.id });
    assert.equal(switched.session.activeHarness, harness.id);
    assert.equal(switched.session.activeModel, '测试模型');
    const turn = await api(path + '/messages', 'POST', { content: '保存对话' });
    await waitTurn(api, path, turn.data.turnId);
    const failed = await api(path + '/messages', 'POST', { content: '未送达', modelId: '无效模型' });
    await waitTurn(api, path, failed.data.turnId, 'turn_error');
    const retried = await api(path + '/messages', 'POST', { content: '重新选择模型', modelId: '测试模型' });
    const retriedEvents = await waitTurn(api, path, retried.data.turnId);
    assert.match(retriedEvents.find(event => event.type === 'assistant_message').payload.content, /增量|上次运行后新增的对话/u);
    assert.match(retriedEvents.find(event => event.type === 'assistant_message').payload.content, /未送达/u);
    const { data: inactive } = await api('/sessions', 'POST', { workspaceId: workspaces[0].id });
    const inactivePath = '/sessions/' + inactive.id;
    assert.equal((await api(inactivePath + '/harness', 'POST', { harnessId: harness.id })).code, 0);
    const inactiveTurn = await api(inactivePath + '/messages', 'POST', { content: '保存切走后的窗口统计' });
    await waitTurn(api, inactivePath, inactiveTurn.data.turnId);
    assert.equal((await api(inactivePath + '/harness', 'POST', { harnessId: 'creaone-native' })).code, 0);
    const beforePatchStats = JSON.parse(db.prepare('SELECT stats_json FROM sessions WHERE id=?').get(inactive.id).stats_json);
    assert.ok(beforePatchStats.otherContexts[harness.id]);
    const configPath = '/harnesses/' + harness.id + '/config';
    assert.equal((await api(configPath, 'PATCH', { name: '' })).code, 40001);
    const patched = await api(configPath, 'PATCH', { name: '新名称', args: [fixture, '--env-removed', '--no-resume'],
      env: { CREAONE_ACP_FIXTURE: '' } });
    assert.equal(patched.data.name, '新名称');
    assert.equal(patched.data.capabilities.supportsResume, false);
    assert.deepEqual(patched.data.envKeys, ['KEEP']);
    assert.equal(settings().includes(host.encrypt(plain)), false);
    assert.equal(JSON.parse(settings())[harness.id].receiverVersion, 2);
    const invalidated = db.prepare('SELECT external_session_id AS externalSessionId, last_synced_seq AS lastSyncedSeq, ' +
      'receiver_version AS receiverVersion FROM session_harness_bindings WHERE session_id=? AND harness_id=?').get(session.id, harness.id);
    assert.deepEqual({ ...invalidated }, { externalSessionId: null, lastSyncedSeq: 0, receiverVersion: 1 });
    const resetStats = JSON.parse(db.prepare('SELECT stats_json FROM sessions WHERE id=?').get(session.id).stats_json);
    assert.equal(resetStats.lastContextTokens, 0);
    assert.equal(resetStats.contextWindow, 0);
    assert.equal(resetStats.tokensPerSec, 0);
    assert.ok(resetStats.totalTokens > 0);
    const inactiveStats = JSON.parse(db.prepare('SELECT stats_json FROM sessions WHERE id=?').get(inactive.id).stats_json);
    assert.equal(Object.hasOwn(inactiveStats.otherContexts ?? {}, harness.id), false);
    assert.equal(inactiveStats.lastContextTokens, 0);
    assert.ok(inactiveStats.totalTokens > 0);
    const resumed = await api(path + '/messages', 'POST', { content: '检查交接' });
    const events = await waitTurn(api, path, resumed.data.turnId);
    assert.match(events.find(event => event.type === 'assistant_message').payload.content, /会话历史.*保存对话/su);
    assert.equal(events.some(event => event.type === 'harness_resume_fallback'), false);
    const changed = (await api(path + '/events')).data.find(event =>
      event.type === 'harness_switched' && event.payload.receiverChanged === true);
    assert.equal(changed?.payload.handoffMode, 'full_handoff');
    const rebound = db.prepare('SELECT external_session_id AS externalSessionId, receiver_version AS receiverVersion ' +
      'FROM session_harness_bindings WHERE session_id=? AND harness_id=?').get(session.id, harness.id);
    assert.ok(rebound.externalSessionId);
    assert.equal(rebound.receiverVersion, 2);
    assert.equal((await api('/harnesses/acp/creaone-native', 'DELETE')).code, 40301);
    const idPath = '/harnesses/acp/' + harness.id;
    assert.deepEqual((await api(idPath, 'DELETE')).data, { deleted: true, id: harness.id });
    assert.equal((await api('/sessions')).data[0].activeHarness, 'creaone-native');
    assert.equal((await api(idPath, 'DELETE')).code, 40401);
    assert.equal((await api(configPath, 'PATCH', {})).code, 40401);
    const recreated = await api('/harnesses/acp', 'POST', { ...input, name: '测试引擎', env: {} });
    assert.equal(recreated.code, 0, recreated.message);
    assert.notEqual(recreated.data.id, harness.id);
  } finally {
    db.close();
  }
});

test('自定义 ACP 删除或接收方配置变化时取消旧交接并暂停引用队列', () => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-acp-identity-'));
  const store = new Store(home);
  try {
    const host = createKeychain();
    const id = 'acp-identity';
    const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: 'ACP 身份回归' });
    store.saveCustomAcpHarness(id, { name: '旧接收方', command: process.execPath, args: [fixture] }, host);
    const queue = [{
      id: 'queued-message', kind: 'message',
      input: { content: '继续', harnessId: id, permissionMode: 'standard' },
    }];
    store.run(`INSERT INTO session_queues(session_id,revision,paused,item_count,workflow_count,items_json)
      VALUES(?,0,NULL,1,0,?)`, session.id, JSON.stringify(queue));
    store.replacePendingHandoffSelection({
      id: 'selection', sessionId: session.id, harnessId: id, kind: 'attachment', sourceSeq: 1, round: 1,
      label: '第 1 轮 · 需求.txt', preview: '需求', payload: { attachmentId: 'attachment' },
      status: 'pending', createdAt: new Date().toISOString(),
    });
    store.saveCustomAcpHarness(id, { command: process.execPath, args: [fixture, '--changed'] }, host);
    assert.equal(store.pendingHandoffSelections(session.id, id).length, 0);
    const changed = store.get('SELECT paused,revision FROM session_queues WHERE session_id=?', session.id);
    assert.match(changed.paused, /命令、账号或版本配置已变化/u);
    assert.equal(changed.revision, 1);

    store.replacePendingHandoffSelection({
      id: 'selection-delete', sessionId: session.id, harnessId: id, kind: 'attachment', sourceSeq: 1, round: 1,
      label: '第 1 轮 · 需求.txt', preview: '需求', payload: { attachmentId: 'attachment' },
      status: 'pending', createdAt: new Date().toISOString(),
    });
    store.deleteCustomAcpHarness(id);
    assert.equal(store.pendingHandoffSelections(session.id, id).length, 0);
    assert.ok(store.deletedAcpHarnessIds().includes(id));
    const deleted = store.get('SELECT paused,revision FROM session_queues WHERE session_id=?', session.id);
    assert.match(deleted.paused, /引擎已删除/u);
    assert.equal(deleted.revision, 2);
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('ACP Master 经 HTTP MCP 派单给 ACP Worker，运行时保护删除且采纳可回滚', { timeout: 60000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-acp-worktree-'));
  const root = join(home, 'repo');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  writeFileSync(join(root, 'note.txt'), '原文');
  const runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data'), externalHarnesses: [] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
  })).json();
  for (const id of ['acp-master', 'acp-worker']) {
    const result = await api('/harnesses/acp', 'POST', { id, name: id, command: process.execPath, args: [fixture] });
    assert.equal(result.data.available, true);
  }
  const { data: workspace } = await api('/workspaces', 'POST', { name: '代码仓库', kind: 'coding', rootPath: root });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: workspace.id });
  const path = '/sessions/' + session.id;
  const { data: turn } = await api(path + '/messages', 'POST', { content: '委派工作树写入', harnessId: 'acp-master' });
  let approval;
  for (let i = 0; i < 300; i++) {
    const { data: events } = await api(path + '/events');
    const terminal = events.find(event => event.type === 'turn_error');
    assert.equal(terminal, undefined, JSON.stringify(terminal));
    approval = events.find(event => event.type === 'approval_required');
    if (approval) break;
    await delay(30);
  }
  assert.ok(approval);
  for (const id of ['acp-master', 'acp-worker']) {
    assert.equal((await api('/harnesses/acp/' + id, 'DELETE')).code, 40301);
  }
  assert.equal((await api('/harnesses/acp-worker/config', 'PATCH', {
    args: [fixture, '--changed-while-running'],
  })).code, 40301);
  const patched = await api('/harnesses/acp-worker/config', 'PATCH', { name: '运行中更新配置' });
  assert.equal(patched.data.name, '运行中更新配置');
  assert.equal((await api('/approvals/' + approval.payload.approvalId + '/resolve', 'POST', { decision: 'allow_once' })).code, 0);
  await waitTurn(api, path, turn.turnId);
  const { data: [task] } = await api(path + '/tasks');
  assert.equal(task.status, 'completed');
  assert.equal(task.workerHarness, 'acp-worker');
  assert.notEqual(task.worktreePath, root);
  assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), '原文');
  const merged = await api(path + '/tasks/' + task.id + '/merge', 'POST', {});
  assert.equal(merged.code, 0, merged.message);
  assert.equal(existsSync(task.worktreePath), false);
  assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), 'ACP Worker 已修改');
  assert.equal((await api(path + '/checkpoints/' + merged.data.checkpointId + '/revert', 'POST', {})).code, 0);
  assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), '原文');
});

test('ACP 模型解析兼容分组、扁平与 models.availableModels，且支持 session/resume 续接', { timeout: 20000 }, async t => {
  // 1. DeepSeek 分组式 configOptions
  const dsh = extractAcpModels({
    configOptions: [{
      id: 'model', category: 'model', type: 'select',
      currentValue: '["deepseek-official","deepseek-v4-flash"]',
      options: [{
        group: 'deepseek-official', name: 'DeepSeek',
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ],
      }],
    }],
  });
  assert.equal(dsh.currentModel, '["deepseek-official","deepseek-v4-flash"]');
  assert.deepEqual(dsh.models.map(m => m.label), ['DeepSeek · deepseek-v4-flash', 'DeepSeek · DeepSeek-V4-Pro']);

  // 2. OpenCode 扁平式 configOptions
  const opencode = extractAcpModels({
    configOptions: [{
      id: 'model', category: 'model', type: 'select', currentValue: 'glm-5.3',
      options: [{ value: 'glm-5.3', name: 'GLM 5.3' }, { value: 'qwen-3', name: 'Qwen 3' }],
    }],
  });
  assert.equal(opencode.currentModel, 'glm-5.3');
  assert.deepEqual(opencode.models.map(m => m.id), ['glm-5.3', 'qwen-3']);

  // 3. Antigravity models.availableModels
  const agy = extractAcpModels({
    models: {
      currentModelId: 'gemini-4-neon-high',
      availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
    },
  });
  assert.equal(agy.currentModel, 'gemini-4-neon-high');
  assert.deepEqual(agy.models, [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);

  // 4. 仅声明 sessionCapabilities.resume（未声明 loadSession）时也识别为支持续接并调用 session/resume
  const resumeFixture = String.raw`
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
    let sid = '';
    rl.on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } } });
      } else if (method === 'session/resume') {
        sid = params.sessionId;
        send({ id, result: { configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }] }] } });
      } else if (method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed:' + sid } } } });
        send({ id, result: { stopReason: 'end_turn' } });
      }
    });
  `;
  const resumeEngine = new AcpAdapter({ id: 'acp-resume', name: 'ResumeTest', command: process.execPath, args: ['-e', resumeFixture] });
  t.after(async () => { await resumeEngine.close(); });
  const events = [];
  await resumeEngine.run(request('继续', { externalSessionId: 'prev-123' }), {
    emit: (type, data) => events.push({ type, ...data }),
    bind: () => {},
    approve: () => false,
  });
  assert.equal(events.find(e => e.type === 'text_delta')?.delta, 'resumed:prev-123');
});

test('内置 ACP 引擎受删除保护、支持配置默认模型，且命令映射解析正确', { timeout: 20000 }, async t => {
  // 校验命令映射（指向一个明确存在的系统可执行路径测试配置覆盖与默认映射一致性）
  const builtins = createBuiltinAcpHarnesses();
  assert.deepEqual(builtins.map(item => item.id),
    ['deepseek-harness', 'opencode', 'mimo-code', 'antigravity', 'qoder', 'qoder-cn', 'zcode', 'omp']);
  const realExec = realpathSync.native(process.execPath);
  assert.equal(resolveHarnessExecutable('deepseek-harness', { executablePath: process.execPath }), realExec);
  assert.equal(resolveHarnessExecutable('opencode', { executablePath: process.execPath }), realExec);
  assert.equal(resolveHarnessExecutable('mimo-code', { executablePath: process.execPath }), realExec);
  assert.equal(resolveHarnessExecutable('antigravity', { executablePath: process.execPath }), realExec);
  assert.equal(resolveHarnessExecutable('qoder', { executablePath: process.execPath }), realExec);
  assert.equal(resolveHarnessExecutable('qoder-cn', { executablePath: process.execPath }), realExec);
  assert.equal(resolveHarnessExecutable('deepseek-harness'), resolveCliExecutable('dsh'));
  assert.equal(resolveHarnessExecutable('opencode'), resolveCliExecutable('opencode'));
  assert.equal(resolveHarnessExecutable('mimo-code'), resolveCliExecutable('mimo'));
  assert.equal(resolveHarnessExecutable('antigravity'), resolveCliExecutable('agy'));
  assert.equal(resolveHarnessExecutable('qoder'), resolveCliExecutable('qoder'));
  assert.equal(resolveHarnessExecutable('qoder-cn'), resolveCliExecutable('qodercn'));
  assert.equal(resolveHarnessExecutable('zcode'), resolveCliExecutable('acp-extension-zcode'));
  assert.equal(resolveHarnessExecutable('omp'), resolveCliExecutable('omp'));

  const home = mkdtempSync(join(tmpdir(), 'creaone-builtin-acp-'));
  const fakeBuiltin = new AcpAdapter({ id: 'opencode', name: 'OpenCode', command: process.execPath, args: [fixture], presetId: 'opencode' });
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fakeBuiltin] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const api = async (path, method = 'GET', body) => {
    const { baseUrl, token } = runtime.config;
    const res = await fetch(baseUrl + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    return res.json();
  };
  // 内置 ACP 引擎不允许通过自定义接口删除
  assert.equal((await api('/harnesses/acp/opencode', 'DELETE')).code, 40301);
  // 内置 ACP 引擎可通过 config PATCH 保存 defaultModel，但拒绝修改 name/command/args/env
  assert.equal((await api('/harnesses/opencode/config', 'PATCH', { name: '禁止修改' })).code, 40001);
  const updated = await api('/harnesses/opencode/config', 'PATCH', { defaultModel: '测试模型' });
  assert.equal(updated.code, 0);
  assert.equal(updated.data.defaultModel, '测试模型');
  assert.equal(updated.data.kind, 'acp');
});

async function waitTurn(api, path, id, expected = 'turn_completed') {
  for (let i = 0; i < 300; i++) {
    const { data } = await api(path + '/events');
    const events = data.filter(event => event.payload.turnId === id);
    const terminal = events.find(event => event.type === 'turn_error' || event.type === 'turn_completed');
    if (terminal) {
      assert.equal(terminal.type, expected, JSON.stringify(terminal.payload));
      return events;
    }
    await delay(30);
  }
  assert.fail('没有收到轮次结束事件');
}

test('acpRuntimeArgs 隔离各引擎的通知插件与 hooks，且只读 Worker 放行 L1 命令并保留 rawOutput 错误', { timeout: 20000 }, async t => {
  assert.deepEqual(acpRuntimeArgs({ presetId: 'antigravity', args: ['acp'] }, 1), ['--include-default-customizations=false']);
  assert.deepEqual(acpRuntimeArgs({ presetId: 'antigravity', args: ['acp'] }, 1, '/tmp/empty'),
    ['--include-default-customizations=false', '--gemini-dir', '/tmp/empty']);
  assert.deepEqual(acpRuntimeArgs({ presetId: 'antigravity', args: ['acp', '--gemini-dir', '/custom'] }, 1, '/tmp/empty'),
    ['--include-default-customizations=false']);
  assert.deepEqual(acpRuntimeArgs({ presetId: 'antigravity', args: ['acp', '--gemini_dir=/custom'] }, 1, '/tmp/empty'),
    ['--include-default-customizations=false']);
  assert.deepEqual(acpRuntimeArgs({ presetId: 'antigravity', args: ['acp'] }, 0, '/tmp/empty'),
    ['--include-default-customizations=false']);
  assert.deepEqual(acpRuntimeArgs({ presetId: 'antigravity', args: ['acp', '--include-default-customizations=true'] }, 1),
    ['--include-default-customizations=false']);
  assert.deepEqual(acpRuntimeArgs({
    presetId: 'antigravity', args: ['acp', '--include-default-customizations', 'false'],
  }, 0), []);
  assert.deepEqual(acpRuntimeArgs({ presetId: 'opencode', args: ['acp'] }, 1, '/tmp/empty'), []);
  assert.deepEqual(acpRuntimeArgs({ presetId: 'qoder', args: ['--acp'] }, 0),
    ['--settings', QODER_NOTIFICATION_SETTINGS]);
  assert.deepEqual(acpRuntimeArgs({
    presetId: 'qoder-cn', args: ['--acp', '--settings', QODER_NOTIFICATION_SETTINGS],
  }, 0), []);
  assert.deepEqual(acpRuntimeArgs({ presetId: 'gemini-cli', args: ['--experimental-acp'] }, 0),
    ['--extensions', 'none']);
  assert.deepEqual(acpRuntimeArgs({
    presetId: 'gemini-cli', args: ['--experimental-acp', '-e', 'none'],
  }, 0), []);
  assert.deepEqual(acpRuntimeArgs({ presetId: 'omp', args: ['acp', '--approval-mode=always-ask',
    '--tools=read,grep,glob,todo,bash'] }, 0), ['--no-extensions']);
  assert.deepEqual(acpRuntimeArgs({ presetId: 'omp', args: [...OMP_ACP_ARGS] }, 0), []);

  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-acp-readonly-shell-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const script = String.raw`
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
    const opts = [{ kind: 'allow_once', optionId: 'yes', name: '允许' }, { kind: 'reject_once', optionId: 'no', name: '拒绝' }];
    const approvals = new Map();
    const ask = (callId, toolCall) => {
      const id = 'perm-' + callId;
      const p = new Promise(r => approvals.set(id, r));
      send({ id, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: callId, ...toolCall }, options: opts } });
      return p;
    };
    rl.on('line', async line => {
      const { id, method, params, result } = JSON.parse(line);
      if (approvals.has(id)) {
        approvals.get(id)(result.outcome);
        approvals.delete(id);
      } else if (method === 'initialize') {
        send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (method === 'session/new') {
        send({ id, result: { sessionId: 's1' } });
      } else if (method === 'session/prompt') {
        const text = params.prompt[0].text;
        if (text.endsWith('提前取消')) {
          send({ id, result: { stopReason: 'cancelled' } });
          return;
        }
        const a = await ask('ro', { kind: 'execute', rawInput: { command: 'git status' } });
        const b = await ask('pascal', { kind: 'execute', rawInput: { CommandLine: 'Get-ChildItem -Force . | Select-Object Name, Mode, Length' } });
        const c = await ask('out', { kind: 'execute', rawInput: { command: 'cat ../outside.txt' } });
        const d = await ask('wr', { kind: 'execute', rawInput: { command: 'echo hi > x.txt' } });
        const e = await ask('safe', { kind: 'execute', rawInput: {
          command: 'ls -la meeting-parent 2>/dev/null || echo "meeting-parent missing"',
        } });
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'f1', name: 'mcp_test', kind: 'other', status: 'in_progress' } } });
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'f1', status: 'failed', rawOutput: '权限检查失败：工具被拒绝' } } });
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'read', title: 'Read example.ts', status: 'pending' } } });
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'r1', locations: [{ path: 'src/example.ts' }], status: 'in_progress' } } });
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed' } } });
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: [a.optionId, b.optionId, c.optionId, d.optionId, e.optionId].join(',') } } } });
        send({ id, result: { stopReason: 'end_turn' } });
      }
    });
  `;
  const engine = new AcpAdapter({ id: 'acp-ro', name: 'ReadOnlyTest', command: process.execPath, args: ['-e', script] });
  t.after(async () => { await engine.close(); });
  const approvedTools = [];
  const events = [];
  await engine.run(request('测试只读', { cwd, depth: 1, worker: { mode: 'read_only', hasWorkspace: true } }), {
    bind: () => {},
    emit: (type, data) => events.push({ type, ...data }),
    approve: tool => { approvedTools.push(tool); return true; },
  });
  assert.deepEqual(approvedTools.map(item => [item.toolName, item.riskLevel, item.commandOrPath]), [
    ['run_shell', 'L1', 'git status'],
    ['run_shell', 'L1', 'Get-ChildItem -Force . | Select-Object Name, Mode, Length'],
    ['run_shell', 'L1', 'ls -la meeting-parent 2>/dev/null || echo "meeting-parent missing"'],
  ]);
  assert.equal(approvedTools.at(-1)?.guardrail, undefined);
  assert.equal(events.find(e => e.type === 'text_delta')?.delta, 'yes,yes,no,no,yes');
  assert.match(events.find(e => e.type === 'tool_result')?.summary ?? '', /权限检查失败：工具被拒绝/u);
  assert.deepEqual(events.filter(e => e.type === 'tool_call' && e.callId === 'r1').map(e => [e.toolName, e.args.path]), [
    ['read_file', undefined], ['read_file', 'src/example.ts'],
  ]);

  await assert.rejects(
    engine.run(request('提前取消', { cwd, depth: 1, worker: { mode: 'read_only', hasWorkspace: true } }), emptyCallbacks),
    { code: 50001, message: /提前中止/u },
  );
});

test('旧 MiMo 配置缺少 --pure 时在 acp 子命令前补齐，避免外部插件重复通知', async () => {
  let launched = [];
  const engine = new AcpAdapter({
    id: 'mimo-code', name: 'MiMo Code', command: 'mimo', args: ['acp'], presetId: 'mimo-code',
  }, (_executable, args) => {
    launched = args;
    throw new Error('仅检查启动参数');
  });
  await engine.probe({ executablePath: process.execPath }, AbortSignal.timeout(1000));
  assert.deepEqual(launched, ['--pure', 'acp']);
  await engine.close();
});

test('ACP 探测为 OpenCode 与 Gemini 注入通知隔离配置并在结束后清理', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-acp-notification-env-'));
  const configHome = join(root, 'xdg');
  mkdirSync(join(configHome, 'opencode'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  let openCodeRoot;
  const openCode = new AcpAdapter({
    id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'], presetId: 'opencode',
    readEnv: () => ({ XDG_CONFIG_HOME: configHome }),
  }, (_executable, _args, options) => {
    openCodeRoot = options.env.XDG_CONFIG_HOME;
    assert.notEqual(openCodeRoot, configHome);
    throw new Error('仅检查隔离环境');
  });
  t.after(() => openCode.close());
  await openCode.probe({ executablePath: process.execPath }, AbortSignal.timeout(1000));
  assert.equal(typeof openCodeRoot, 'string');
  assert.equal(existsSync(openCodeRoot), false);

  let geminiSettings;
  const gemini = new AcpAdapter({
    id: 'gemini-cli', name: 'Gemini CLI', command: 'gemini', args: ['--experimental-acp'], presetId: 'gemini-cli',
  }, (_executable, _args, options) => {
    geminiSettings = options.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
    assert.deepEqual(JSON.parse(readFileSync(geminiSettings, 'utf8')), { hooksConfig: { enabled: false } });
    throw new Error('仅检查隔离环境');
  });
  t.after(() => gemini.close());
  await gemini.probe({ executablePath: process.execPath }, AbortSignal.timeout(1000));
  assert.equal(typeof geminiSettings, 'string');
  assert.equal(existsSync(geminiSettings), false);
});

test('引擎握手超时会换新进程重试一次并继续执行', { timeout: 20000 }, async t => {
  let attempts = 0;
  const exits = [];
  const engine = new AcpAdapter(
    { id: 'acp-fixture', name: '测试引擎', command: process.execPath, args: [fixture], initializeTimeoutMs: 400 },
    (exe, args, opts) => {
      attempts += 1;
      // 第一次换成一个永不回应的进程，模拟冷启动慢；重试时用真实夹具。
      const child = attempts === 1
        ? spawnCliProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], opts)
        : spawnCliProcess(exe, args, opts);
      exits.push(once(child, 'close'));
      return child;
    });
  t.after(async () => { await engine.close(); await Promise.all(exits); });
  const chunks = [];
  await engine.run(request('重试'), { ...emptyCallbacks, emit: (type, data) => { if (type === 'text_delta') chunks.push(data.delta); } });
  assert.equal(attempts, 2);
  assert.ok(chunks.length > 0);
});

test('连续握手超时给出可操作提示', { timeout: 20000 }, async t => {
  const exits = [];
  const engine = new AcpAdapter(
    { id: 'acp-fixture', name: '测试引擎', command: process.execPath, args: [fixture], initializeTimeoutMs: 400 },
    (_exe, _args, opts) => {
      const child = spawnCliProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], opts);
      exits.push(once(child, 'close'));
      return child;
    });
  t.after(async () => { await engine.close(); await Promise.all(exits); });
  await assert.rejects(engine.run(request('重试'), emptyCallbacks), error => {
    assert.match(error.message, /未完成握手/u);
    assert.match(error.message, /请重试/u);
    return true;
  });
});

test('外部引擎轮次把工具步数与 token 估算写回会话遥测（重启后仍可读）', { timeout: 60000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-acp-stats-')));
  let runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const apiOf = current => async (path, method = 'GET', body) => (await fetch(current.config.baseUrl + path, {
    method, body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + current.config.token, 'Content-Type': 'application/json' },
  })).json();
  let api = apiOf(runtime);
  const created = await api('/harnesses/acp', 'POST', { id: 'acp-stats', name: 'acp-stats', command: process.execPath, args: [fixture] });
  assert.equal(created.data.available, true);
  const { data: session } = await api('/sessions', 'POST', { workspaceId: 'personal', title: '遥测统计' });
  const path = '/sessions/' + session.id;
  const { data: turn } = await api(path + '/messages', 'POST', { content: '统计一次审批 审批', harnessId: 'acp-stats' });
  const resolved = new Set();
  let terminal;
  let events = [];
  for (let i = 0; i < 500; i++) {
    const { data } = await api(path + '/events');
    events = data.filter(event => event.payload.turnId === turn.turnId);
    for (const event of events.filter(item => item.type === 'approval_required')) {
      const approvalId = event.payload.approvalId;
      if (resolved.has(approvalId)) continue;
      resolved.add(approvalId);
      await api('/approvals/' + approvalId + '/resolve', 'POST', { decision: 'allow_once' });
    }
    terminal = events.find(item => item.type === 'turn_completed' || item.type === 'turn_error');
    if (terminal) break;
    await delay(30);
  }
  assert.equal(terminal?.type, 'turn_completed', JSON.stringify(terminal?.payload));
  // turn_metrics 只走 SSE 不入库，这里直接读会话列表里持久化的 stats。
  const afterTurn = (await api('/sessions')).data.find(item => item.id === session.id);
  assert.equal(afterTurn.stats.rounds, 1);
  assert.ok(afterTurn.stats.steps > 0, JSON.stringify(afterTurn.stats));
  assert.ok(afterTurn.stats.totalTokens > 0);
  assert.ok(afterTurn.stats.lastContextTokens > 0);
  // 重启后从库里读回的仍然是同一份统计，不再归零。
  await runtime.close();
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [] });
  api = apiOf(runtime);
  const listed = (await api('/sessions')).data.find(item => item.id === session.id);
  assert.ok(listed.stats.steps > 0, JSON.stringify(listed.stats));
  assert.ok(listed.stats.totalTokens > 0);
  assert.equal(listed.stats.rounds, 1);
});

test('ACP 分开记录累计 Token 和窗口占用，切换引擎可恢复，任务仅计上报用量', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-acp-meter-')));
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const api = async (path, body) => {
    const result = await (await fetch(runtime.config.baseUrl + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    })).json();
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  const harnessId = 'acp-meter';
  await api('/harnesses/acp', { id: harnessId, name: harnessId, command: process.execPath, args: [fixture] });
  const path = '/sessions/' + (await api('/sessions', { workspaceId: 'personal', title: '多引擎' })).id;
  const { turnId } = await api(path + '/messages', { content: '实测用量', harnessId });
  let end;
  for (let i = 0; i < 200 && !end; i++) {
    await delay(25);
    end = (await api(path + '/events')).find(e => e.type === 'turn_completed' && e.payload.turnId === turnId)?.payload;
  }
  assert.equal(end.answerStart, '正在核对文档。'.length);
  assert.equal(end.stats.totalTokens, 3120);
  assert.equal(end.stats.cacheHitRate, 30);
  assert.equal(end.stats.usageEstimated, false);
  assert.equal(end.stats.contextEstimated, false);
  assert.equal(end.stats.lastContextTokens, 2345);
  assert.equal(end.stats.contextWindow, 64000);
  const usage = (await api(path + '/usage')).find(row => row.turnId === turnId);
  assert.equal(usage.outputTokens, 120);
  assert.equal(usage.partialCalls, 0);
  const switched = (await api(path + '/harness', { harnessId: 'creaone-native' })).session.stats;
  assert.equal(switched.lastContextTokens, 0);
  assert.equal(switched.totalTokens, 3120);
  const back = (await api(path + '/harness', { harnessId })).session.stats;
  assert.equal(back.lastContextTokens, 2345);
  assert.equal(back.contextWindow, 64000);
});

/** 以 OMP 的命令与参数构造适配器，进程换成模拟夹具；flags 只供夹具模拟 OMP 的行为。 */
function ompAdapter(t, args, flags = [], extra = {}) {
  const exits = [];
  const engine = new AcpAdapter({ id: 'acp-omp-fixture', name: 'Oh My Pi (ACP)', command: 'omp', args: [...args, ...flags],
    presetId: 'omp', ...extra }, (exe, args, opts) => {
    const process = spawnCliProcess(exe, [fixture, ...args], opts);
    exits.push(once(process, 'close'));
    return process;
  });
  t.after(async () => { await engine.close(); await Promise.all(exits); });
  return engine;
}

test('OMP 预设使用受限参数：没有直接落盘的工具，写入只经逐次审批的 bash，并注明暂不承担写入型 Worker', () => {
  const preset = ACP_HARNESS_PRESETS.find(item => item.id === 'omp');
  assert.equal(preset.command, 'omp');
  assert.deepEqual(preset.args, [...OMP_ACP_ARGS]);
  assert.equal(ompLaunchPolicy(preset.command, preset.args), 'gated');
  assert.match(preset.description, /暂不承担写入型 Worker/u);
  assert.doesNotMatch(preset.description, /工作区内只读/u);
  assert.deepEqual(OMP_ACP_ARGS[2].split('=')[1].split(','), ['read', 'grep', 'glob', 'todo', 'bash']);
  assert.ok(OMP_ACP_ARGS.includes('--no-extensions'));
});

test('按启动参数判断 OMP 写入是否受客户端审批约束：认不出的参数一律按绕过处理', () => {
  const policy = (args, command = 'omp') => ompLaunchPolicy(command, args);
  for (const command of ['omp', '/Users/me/.local/bin/omp', 'C:\\Users\\me\\omp.exe', 'omp.CMD']) {
    assert.equal(isOmpCommand(command), true, command);
    assert.equal(policy(OMP_ACP_ARGS, command), 'gated', command);
  }
  for (const command of ['opencode', 'omp-acp', 'gemini', 'xomp']) assert.equal(isOmpCommand(command), false, command);
  assert.equal(policy(['--mode=acp', ...OMP_ACP_ARGS.slice(1)]), 'gated');
  assert.equal(policy(['--mode', 'acp', ...OMP_ACP_ARGS.slice(1)]), 'gated');
  assert.equal(policy(['acp']), 'bypasses_approval');
  assert.equal(policy(OMP_ACP_ARGS.map(arg => arg.replace('always-ask', 'yolo'))), 'bypasses_approval');
  assert.equal(policy(OMP_ACP_ARGS.map(arg => arg.replace('always-ask', 'always-ask-cached'))), 'bypasses_approval');
  assert.equal(policy([...OMP_ACP_ARGS, '--auto-approve']), 'bypasses_approval');
  // write、eval、rewind 等以及认不出的工具都能绕过 ACP 闸门直接执行。
  for (const tool of ['write', 'edit', 'eval', 'ast_edit', 'rewind', 'delete', 'some-extension-tool']) {
    assert.equal(policy(OMP_ACP_ARGS.map(arg => arg.endsWith('=read,grep,glob,todo,bash') ? arg + ',' + tool : arg)),
      'bypasses_approval', tool);
  }
  assert.equal(policy(OMP_ACP_ARGS.map(arg => arg.replace('--tools=read,grep,glob,todo,bash', '--tools'))), 'bypasses_approval');
  // 配置覆盖与配置档的内容看不到，不替用户猜。
  assert.equal(policy([...OMP_ACP_ARGS, '--config', 'extra.yml']), 'bypasses_approval');
  assert.equal(policy([...OMP_ACP_ARGS, '--profile=work']), 'bypasses_approval');
  // 不是经 ACP 启动的 omp 与其他引擎不在判断范围内。
  assert.equal(policy(['--mode', 'print']), undefined);
  assert.equal(policy(['acp'], 'opencode'), undefined);
});

test('OMP 探测区分受限参数、绕过审批与未登录；握手失败时给出 OMP 的原因', { timeout: 30000 }, async t => {
  const gated = await ompAdapter(t, OMP_ACP_ARGS).probe({ executablePath: process.execPath }, AbortSignal.timeout(15000));
  assert.equal(gated.available, true);
  assert.equal(gated.authenticated, true);
  assert.equal(gated.reason, null);
  assert.equal(gated.presetId, 'omp');
  assert.equal(gated.capabilities.writesBypassApproval, undefined);
  // 受限预设不是沙箱：即使写入都经审批，OMP 也不承担写入型 Worker。
  assert.equal(gated.capabilities.supportsWriteWorker, false);

  // 默认参数下 write、edit 直接落盘：已连接也不标为通过，能力里如实标记。
  const bypass = await ompAdapter(t, ['acp']).probe({ executablePath: process.execPath }, AbortSignal.timeout(15000));
  assert.equal(bypass.available, true);
  assert.equal(bypass.authenticated, true);
  assert.equal(bypass.capabilities.writesBypassApproval, true);
  assert.equal(bypass.capabilities.supportsWriteWorker, false);
  assert.equal(bypass.reason, ompMessages.bypassesApproval);
  assert.match(bypass.reason, /不经过 CreaOne 审批/u);

  // 握手与建会话都成功，但没有可选模型：不能报成就绪。
  const signedOut = await ompAdapter(t, OMP_ACP_ARGS, ['--omp-no-login'])
    .probe({ executablePath: process.execPath }, AbortSignal.timeout(15000));
  assert.equal(signedOut.available, true);
  assert.equal(signedOut.authenticated, false);
  assert.match(signedOut.reason, /尚未登录/u);
  assert.doesNotMatch(signedOut.reason, /undefined/u);

  const failed = await ompAdapter(t, OMP_ACP_ARGS, ['--no-initialize'])
    .probe({ executablePath: process.execPath }, AbortSignal.timeout(20000));
  assert.equal(failed.available, false);
  assert.equal(failed.probeStatus, 'handshake_failed');
  assert.ok(failed.reason.startsWith(ompMessages.handshakeFailed), failed.reason);

  const missing = await new AcpAdapter({ id: 'acp-omp-missing', name: 'Oh My Pi (ACP)',
    command: join(tmpdir(), 'creaone-missing-dir', 'omp'), args: [...OMP_ACP_ARGS], presetId: 'omp' })
    .probe({}, AbortSignal.timeout(15000));
  assert.equal(missing.available, false);
  assert.equal(missing.executablePath, null);
  assert.equal(missing.reason, ompMessages.notInstalled);
});

test('OMP 的写入约束不等探测：尚未探测时写入型派单同样被拒绝，只读派单不受影响', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-omp-unprobed-'));
  const store = new Store(home);
  // 重启后引擎还没有被探测过：能力只来自启动命令与参数。
  const gated = new AcpAdapter({ id: 'acp-omp-unprobed', name: 'Oh My Pi (ACP)', command: 'omp', args: [...OMP_ACP_ARGS], presetId: 'omp' });
  const bypassing = new AcpAdapter({ id: 'acp-omp-unprobed-default', name: 'Oh My Pi (ACP)', command: 'omp', args: ['acp'], presetId: 'custom' });
  assert.equal(gated.capabilities.supportsWriteWorker, false);
  assert.equal(gated.capabilities.writesBypassApproval, undefined);
  assert.equal(bypassing.capabilities.writesBypassApproval, true);
  assert.equal(bypassing.capabilities.supportsWriteWorker, false);
  const other = new AcpAdapter({ id: 'acp-other-unprobed', name: 'Other (ACP)', command: 'opencode', args: ['acp'], presetId: 'custom' });
  assert.equal(other.capabilities.supportsWriteWorker, undefined);
  assert.equal(other.capabilities.writesBypassApproval, undefined);
  const adapters = { 'acp-omp-unprobed': gated, 'acp-omp-unprobed-default': bypassing, 'acp-other-unprobed': other };
  let runs = 0;
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    registry: { get: id => ({ capabilities: adapters[id].capabilities, async run() { runs++; } }) },
  });
  t.after(async () => {
    await engine.close();
    await Promise.all(Object.values(adapters).map(adapter => adapter.close()));
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  for (const id of Object.keys(adapters)) store.saveHarnessConfig(id, { executablePath: process.execPath });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const write = workerHarness => engine.dispatchTask(context, { workerHarness, role: '编辑', taskPrompt: '修改文件', mode: 'workspace_write' });
  assert.throws(() => write('acp-omp-unprobed'), error => error.code === 40301 && /暂不承担写入型 Worker/u.test(error.message));
  assert.throws(() => write('acp-omp-unprobed-default'), error => error.code === 40301 && /不经过 CreaOne 审批/u.test(error.message));
  assert.deepEqual(store.agentTasks(sessionId), []);
  // 不是 omp 的 ACP 引擎不受这两条约束影响。
  write('acp-other-unprobed');
  engine.dispatchTask(context, { workerHarness: 'acp-omp-unprobed', role: '审阅', taskPrompt: '只读检查', mode: 'read_only' });
  for (let i = 0; i < 200 && runs < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(runs, 2);
});

test('续接后提示被拒为会话不存在时重发一次；新会话上的同样拒绝不重试', { timeout: 30000 }, async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-resume-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const collect = () => {
    const chunks = [];
    return { emit: (type, data) => { if (type === 'text_delta') chunks.push(data.delta); }, chunks };
  };
  const resumed = collect();
  await ompAdapter(t, OMP_ACP_ARGS, ['--omp', '--omp-load-race']).run(
    request('继续', { cwd: dir, executablePath: process.execPath, externalSessionId: 'saved' }),
    { ...emptyCallbacks, emit: resumed.emit });
  assert.equal(resumed.chunks.join('').startsWith('已续接 '), true);
  assert.equal(readFileSync(join(dir, 'omp-prompts.txt'), 'utf8'), '继续\n继续\n');

  const fresh = collect();
  await ompAdapter(t, OMP_ACP_ARGS, ['--omp', '--omp-load-race']).run(
    request('新会话', { cwd: dir, executablePath: process.execPath }), { ...emptyCallbacks, emit: fresh.emit });
  assert.equal(fresh.chunks.join('').startsWith('新会话 '), true);

  // 不是刚续接时的会话不存在：按原错误失败，只发一次提示。
  rmSync(join(dir, 'omp-prompts.txt'));
  const missing = collect();
  await assert.rejects(ompAdapter(t, OMP_ACP_ARGS, ['--omp', '--omp-prompt-missing']).run(
    request('不会开始', { cwd: dir, executablePath: process.execPath }), { ...emptyCallbacks, emit: missing.emit }),
    { code: 50001 });
  assert.equal(readFileSync(join(dir, 'omp-prompts.txt'), 'utf8'), '不会开始\n');
  assert.deepEqual(missing.chunks, []);
});

// ---- OMP 独立引擎入口：测试夹具与工具（与 pi-adapter.test.mjs 同一套假设） ----

const ompOfficialPiBody = `
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('1.10.0'); process.exit(0); }
process.exit(1);
`;

const ompEntryWrapper = `
const { pathToFileURL } = require('node:url');
// 真实 omp 只在直接执行 --version 时输出版本；omp acp ... --version 不会给出 omp/<版本>。
if (process.argv.length === 3 && process.argv[2] === '--version') {
  process.stdout.write(process.env.FAKE_OMP_VERSION ?? 'omp/19.3.0');
  process.exit(0);
}
process.argv = [process.argv[0], 'omp', ...process.argv.slice(2)];
import(pathToFileURL(${JSON.stringify(fixture)}).href);
`;

test('默认外部引擎清单包含与 Pi Agent 并列的内置 OMP 入口', () => {
  const builtin = createBuiltinAcpHarnesses().map(adapter => ({ id: adapter.id, capabilities: adapter.capabilities }));
  assert.equal(builtin.some(item => item.id === 'pi'), false, 'Pi 由独立适配器提供');
  const omp = builtin.find(item => item.id === 'omp');
  assert.ok(omp, JSON.stringify(builtin));
  assert.equal(omp.capabilities.supportsWriteWorker, false);
});

test('OMP 入口解析：优先 PATH 的 omp；只认 omp 安装目录里的 pi 别名并验证 omp/<版本>', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-entry-')));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  // PATH 上只有官方 Pi：它不是 OMP，不能拿来当 OMP 入口。
  ompWriteCli(bin, 'pi', ompOfficialPiBody);
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
  process.env.PATH = bin;
  process.env.HOME = home;
  delete process.env.LOCALAPPDATA;
  t.after(() => {
    process.env.PATH = saved.PATH;
    restoreProcessEnv('HOME', saved.HOME);
    if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = saved.LOCALAPPDATA;
    delete process.env.FAKE_OMP_VERSION;
    rmSync(home, { recursive: true, force: true });
  });
  const config = { command: 'omp' };
  assert.equal(resolveHarnessExecutable('omp', config), null);
  // Windows 安装目录里的 pi 别名（%LOCALAPPDATA%\\omp\\pi.cmd）：解析到同一入口，是否 OMP 由 --version 验证。
  const local = join(home, 'LocalAppData');
  mkdirSync(join(local, 'omp'), { recursive: true });
  const alias = ompWriteCli(join(local, 'omp'), 'pi.cmd', ompEntryWrapper);
  process.env.LOCALAPPDATA = local;
  const entry = resolveHarnessExecutable('omp', config);
  assert.equal(entry, realpathSync.native(alias));
  const adapter = new AcpAdapter(
    {
      id: 'omp', name: 'Oh My Pi (ACP)', command: 'omp', args: [...OMP_ACP_ARGS], presetId: 'omp',
      readEnv: () => (process.env.FAKE_OMP_VERSION ? { FAKE_OMP_VERSION: process.env.FAKE_OMP_VERSION } : {}),
    });
  // 入口的 --version 不是 omp/<版本>：不做 ACP 握手，提示填写 omp 绝对路径。
  process.env.FAKE_OMP_VERSION = 'pi/9.9.9';
  const wrong = await adapter.probe({}, AbortSignal.timeout(20000));
  assert.equal(wrong.available, false);
  assert.equal(wrong.reason, ompMessages.wrongEntry);
  // 确认是 omp/<版本>：用同一入口启动受限 ACP 并握手成功。
  process.env.FAKE_OMP_VERSION = 'omp/19.3.0';
  const good = await adapter.probe({}, AbortSignal.timeout(25000));
  assert.equal(good.available, true, good.reason);
  assert.equal(good.authenticated, true);
  assert.equal(good.reason, null);
  assert.equal(good.executablePath, entry);
  assert.equal(good.version, '19.3.0');
  assert.equal(good.capabilities.supportsWriteWorker, false);
});

test('ACP 自动探测跳过无法启动的首个入口，继续验证后续安装路径', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-acp-candidates-')));
  const firstBin = join(home, 'first-bin');
  const secondBin = join(home, 'second-bin');
  mkdirSync(firstBin, { recursive: true });
  mkdirSync(secondBin, { recursive: true });
  ompWriteCli(firstBin, 'creaone-acp-candidate', 'process.stderr.write("interpreter unavailable\\n"); process.exit(126);');
  const working = ompWriteCli(secondBin, 'creaone-acp-candidate',
    `const { pathToFileURL } = require('node:url');
import(pathToFileURL(${JSON.stringify(fixture)}).href).catch(error => {
  console.error(error);
  process.exit(1);
});`);
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
  process.env.PATH = [firstBin, secondBin].join(delimiter);
  process.env.HOME = home;
  t.after(() => {
    process.env.PATH = saved.PATH;
    restoreProcessEnv('HOME', saved.HOME);
    rmSync(home, { recursive: true, force: true });
  });
  const engine = new AcpAdapter({
    id: 'acp-candidate-test', name: '候选入口测试', command: 'creaone-acp-candidate', args: [],
  });
  try {
    const info = await engine.probe({}, AbortSignal.timeout(15000));
    assert.equal(info.available, true, info.reason);
    assert.equal(info.executablePath, realpathSync.native(working));
    assert.equal(info.version, '1.2.3');
  } finally {
    await engine.close();
  }
});

test('低版本 OMP 握手失败时提示升级，不去掉受限参数', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-old-')));
  mkdirSync(join(home, 'omp'), { recursive: true });
  const wrapper = ompWriteCli(join(home, 'omp'), 'pi.cmd', ompEntryWrapper);
  process.env.FAKE_OMP_VERSION = 'omp/18.20.3';
  t.after(() => {
    delete process.env.FAKE_OMP_VERSION;
    rmSync(home, { recursive: true, force: true });
  });
  // 版本判定是纯函数：18.20.3 低于验收基线 19.3.0；更高版本与官方 Pi 的输出不误判。
  assert.equal(ompVersionFromOutput('omp/18.20.3\nsome log'), '18.20.3');
  assert.equal(ompVersionFromOutput('1.10.0\n官方 Pi'), null);
  assert.equal(ompVersionOlderThan('18.20.3'), true);
  assert.equal(ompVersionOlderThan('19.3.0'), false);
  assert.equal(ompVersionOlderThan('20.1.0'), false);
  const adapter = new AcpAdapter({
    id: 'omp-old', name: 'Oh My Pi (ACP)', command: 'omp',
    args: [...OMP_ACP_ARGS, '--omp-acp-unsupported'], presetId: 'omp',
    readEnv: () => (process.env.FAKE_OMP_VERSION ? { FAKE_OMP_VERSION: process.env.FAKE_OMP_VERSION } : {}),
  });
  const info = await adapter.probe({ executablePath: wrapper }, AbortSignal.timeout(25000));
  assert.equal(info.available, false);
  assert.equal(info.probeStatus, 'handshake_failed');
  assert.match(info.reason, /已找到 omp\/18\.20\.3，但受限 ACP 握手失败/u);
  assert.match(info.reason, /omp\/19\.3\.0/u);
  assert.match(info.reason, /请升级 OMP/u);
  assert.match(info.reason, /不会去掉受限参数/u);
  // 受限参数原样保留。
  assert.deepEqual(info.args, [...OMP_ACP_ARGS, '--omp-acp-unsupported']);
});

test('OMP 作为内置引擎入口：未安装也保留卡片，状态、受限参数与写入约束如实显示', { timeout: 20000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-card-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const registry = new HarnessRegistry(
    [new AcpAdapter({ id: 'omp', name: 'Oh My Pi (ACP)', command: 'omp', args: [...OMP_ACP_ARGS], presetId: 'omp' })],
    () => ({ executablePath: join(home, 'no-omp') }),
  );
  const list = await registry.list();
  assert.deepEqual(list.map(item => item.id), ['omp']);
  assert.equal(list[0].kind, 'acp');
  assert.equal(list[0].presetId, 'omp');
  assert.equal(list[0].available, false);
  assert.equal(list[0].probeStatus, 'path_invalid');
  assert.equal(list[0].reason, ompMessages.pathInvalid(join(home, 'no-omp')));
  assert.deepEqual(list[0].args, [...OMP_ACP_ARGS]);
  assert.equal(list[0].capabilities.supportsWriteWorker, false);
});

test('内置 omp 与旧 acp-* 实例并存：无 CLI 时 OMP 卡片仍在，配置互不影响，旧 ID 仍是独立引擎', { timeout: 60000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-omp-legacy-'));
  // 只给运行时看到本仓库的 node/npm：这台机器真实的 omp、官方 Pi 与其它 CLI 一律不可见。
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
  process.env.PATH = [dirname(process.execPath), ...(process.platform === 'win32' ? [] : ['/usr/bin', '/bin'])]
    .join(delimiter);
  process.env.HOME = join(home, 'home');
  mkdirSync(process.env.HOME, { recursive: true });
  delete process.env.LOCALAPPDATA;
  let runtime;
  const builtinOmp = new AcpAdapter(
    { id: 'omp', name: 'Oh My Pi (ACP)', command: 'omp', args: [...OMP_ACP_ARGS], presetId: 'omp' });
  t.after(async () => {
    await runtime?.close();
    process.env.PATH = saved.PATH;
    restoreProcessEnv('HOME', saved.HOME);
    if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = saved.LOCALAPPDATA;
    rmSync(home, { recursive: true, force: true });
  });
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [builtinOmp] });
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, { method,
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000) });
    return res.json();
  };
  const ok = async (...args) => {
    const result = await api(...args);
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  // 没有任何 CLI：OMP 卡片仍然显示「未找到」，其它引擎清单互不混入。
  const initial = await ok('/harnesses');
  const ompCard = initial.find(item => item.id === 'omp');
  assert.ok(ompCard);
  assert.equal(ompCard.available, false);
  assert.equal(ompCard.reason, ompMessages.notInstalled);
  assert.equal(initial.some(item => item.id === 'pi'), false);
  // 手动添加的旧实例保持 acp- 前缀 ID；「添加 ACP 引擎」的 omp 预设仍在。
  const legacy = await ok('/harnesses/acp', 'POST',
    { name: 'Oh My Pi 旧实例', command: 'omp', args: [...OMP_ACP_ARGS], presetId: 'omp' });
  assert.match(legacy.id, /^acp-/u);
  assert.notEqual(legacy.id, 'omp');
  assert.equal((await api('/harnesses/acp/presets')).data.some(item => item.id === 'omp'), true);
  // 两张卡片各自保存配置，互不覆盖。
  const ompPatched = await ok('/harnesses/omp/config', 'PATCH',
    { executablePath: join(home, 'no-omp'), defaultModel: 'omp-model' });
  assert.equal(ompPatched.id, 'omp');
  assert.equal(ompPatched.defaultModel, 'omp-model');
  const legacyPatched = await ok('/harnesses/' + legacy.id + '/config', 'PATCH',
    { executablePath: join(home, 'no-old'), defaultModel: 'old-model' });
  assert.equal(legacyPatched.id, legacy.id);
  assert.equal(legacyPatched.defaultModel, 'old-model');
  const listed = await ok('/harnesses');
  const ompAgain = listed.find(item => item.id === 'omp');
  const legacyCard = listed.find(item => item.id === legacy.id);
  assert.ok(ompAgain && legacyCard);
  assert.equal(ompAgain.defaultModel, 'omp-model');
  assert.equal(legacyCard.defaultModel, 'old-model');
  // 旧实例按原 ID 继续存在：仍可探测、可删除；内置 omp 不可删除。
  const probed = await ok('/harnesses/' + legacy.id + '/probe', 'POST', {});
  assert.equal(probed.id, legacy.id);
  assert.equal(probed.available, false);
  assert.equal((await api('/harnesses/acp/omp', 'DELETE')).code, 40301);
  const removed = await ok('/harnesses/acp/' + legacy.id, 'DELETE');
  assert.equal(removed.deleted, true);
  assert.equal((await ok('/harnesses')).some(item => item.id === legacy.id), false);
  assert.equal((await ok('/harnesses')).some(item => item.id === 'omp'), true);
});

// ---- MiMo Code：无凭据不标就绪、静默空结束不算成功、结构化鉴权提示 ----

test('MiMo 探测：握手与建会话成功、出现默认模型也不标已登录，显示「已连接，模型凭据未验证」', { timeout: 30000 }, async t => {
  const { engine } = adapter(t, [], 'mimo-code');
  const info = await engine.probe({ executablePath: process.execPath }, AbortSignal.timeout(20000));
  assert.equal(info.available, true);
  assert.equal(info.authenticated, false, '默认模型出现不代表已鉴权');
  assert.equal(info.reason, '已连接，模型凭据未验证');
  assert.ok(info.models.length > 0, '模型清单照常展示');
});

test('MiMo 正常回复与仅工具产出都算成功', { timeout: 30000 }, async t => {
  const { engine: textEngine } = adapter(t, [], 'mimo-code');
  const events = [];
  await textEngine.run(request('正常回复', { executablePath: process.execPath }),
    { ...emptyCallbacks, emit: (type, data) => events.push([type, data]) });
  assert.ok(events.some(([type]) => type === 'text_delta'), '有正文');

  const { engine: toolEngine } = adapter(t, ['--mimo-tool-only'], 'mimo-code');
  const toolEvents = [];
  await toolEngine.run(request('仅工具产出', { executablePath: process.execPath }),
    { ...emptyCallbacks, emit: (type, data) => toolEvents.push([type, data]) });
  assert.ok(toolEvents.some(([type]) => type === 'tool_call'), '有工具产出');
  assert.ok(toolEvents.some(([type]) => type === 'tool_result'), '工具有结果');
});

test('MiMo 无凭据静默结束显示「引擎未返回内容」，不盲猜缺 Key；stderr 只有限长脱敏诊断', { timeout: 30000 }, async t => {
  const { engine: silent } = adapter(t, ['--mimo-silent'], 'mimo-code');
  await assert.rejects(() => silent.run(request('没有任何输出', { executablePath: process.execPath }), emptyCallbacks),
    error => {
      assert.equal(error.code, 50001);
      assert.match(error.message, /引擎未返回内容/u);
      assert.doesNotMatch(error.message, /auth login|凭据无效|API Key/iu);
      return true;
    });

  const { engine: withStderr } = adapter(t, ['--mimo-stderr-key'], 'mimo-code');
  await assert.rejects(() => withStderr.run(request('标准错误里带密钥', { executablePath: process.execPath }), emptyCallbacks),
    error => {
      assert.match(error.message, /引擎未返回内容/u);
      assert.match(error.message, /引擎诊断：.*401/u);
      assert.doesNotMatch(error.message, /sk-leaky12345678/u);
      return true;
    });
});

test('MiMo 结构化鉴权失败提示 mimo auth login，不展示密钥', { timeout: 30000 }, async t => {
  const { engine } = adapter(t, ['--mimo-auth-error'], 'mimo-code');
  await assert.rejects(() => engine.run(request('发送消息', { executablePath: process.execPath }), emptyCallbacks),
    error => {
      assert.equal(error.code, 40301);
      assert.match(error.message, /请运行 mimo auth login，或为当前模型配置凭据/u);
      assert.doesNotMatch(error.message, /sk-secret1234/u);
      return true;
    });
});

test('MiMo 手动停止按取消处理，不报「引擎未返回内容」', { timeout: 30000 }, async t => {
  const { engine } = adapter(t, ['--mimo-hold'], 'mimo-code');
  const controller = new AbortController();
  const pending = engine.run(request('停止这条', { executablePath: process.execPath, signal: controller.signal }),
    emptyCallbacks);
  await delay(80);
  controller.abort();
  await assert.rejects(() => pending, error => {
    assert.match(String(error?.name ?? ''), /AbortError/iu);
    assert.doesNotMatch(String(error?.message ?? ''), /引擎未返回内容/u);
    return true;
  });
});

test('ompLaunchPolicy 拒绝重复参数覆盖（last-wins 绕过审批验收）', () => {
  assert.equal(ompLaunchPolicy('omp', [
    'acp', '--approval-mode=always-ask', '--approval-mode=never', '--tools=read,bash',
  ]), 'bypasses_approval');
  assert.equal(ompLaunchPolicy('omp', [
    'acp', '--approval-mode=always-ask', '--tools=read,bash', '--tools=write',
  ]), 'bypasses_approval');
  assert.equal(ompLaunchPolicy('omp', [
    'acp', '--approval-mode=always-ask', '--tools=read,bash', '--tools', 'edit',
  ]), 'bypasses_approval');
  assert.equal(ompLaunchPolicy('omp', [
    'acp', '--approval-mode=always-ask', '--tools=read,bash',
  ]), 'gated');
});

test('AGY 默认安装路径回退（%LOCALAPPDATA%/agy/bin/agy.exe），且保留 PATH 与手动路径优先', t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-agy-entry-')));
  const emptyBin = join(home, 'empty-bin');
  const pathBin = join(home, 'path-bin');
  const local = join(home, 'LocalAppData');
  const agyBin = join(local, 'agy', 'bin');
  mkdirSync(emptyBin, { recursive: true });
  mkdirSync(pathBin, { recursive: true });
  mkdirSync(agyBin, { recursive: true });
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
  t.after(() => {
    process.env.PATH = saved.PATH;
    restoreProcessEnv('HOME', saved.HOME);
    if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = saved.LOCALAPPDATA;
    rmSync(home, { recursive: true, force: true });
  });

  // 1. PATH 无 agy 且无 LOCALAPPDATA 时返回 null
  process.env.PATH = emptyBin;
  process.env.HOME = home;
  delete process.env.LOCALAPPDATA;
  assert.equal(resolveHarnessExecutable('antigravity', { command: 'agy' }), null);

  // 2. 设置 LOCALAPPDATA 后回退命中 %LOCALAPPDATA%/agy/bin/agy.exe
  const fallbackExe = join(agyBin, 'agy.exe');
  writeFileSync(fallbackExe, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  process.env.LOCALAPPDATA = local;
  assert.equal(resolveHarnessExecutable('antigravity', { command: 'agy' }), realpathSync.native(fallbackExe));

  // 3. excludedRoots 排除时跳过回退路径
  assert.equal(resolveHarnessExecutable('antigravity', { command: 'agy' }, { excludedRoots: [local] }), null);

  // 4. PATH 存在 agy 时优先使用 PATH
  const pathExe = join(pathBin, process.platform === 'win32' ? 'agy.exe' : 'agy');
  writeFileSync(pathExe, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  process.env.PATH = pathBin;
  assert.equal(resolveHarnessExecutable('antigravity', { command: 'agy' }), realpathSync.native(pathExe));

  // 5. 手动路径优先级最高，且失效时不回退到 PATH 或 LOCALAPPDATA
  const manualExe = join(home, process.platform === 'win32' ? 'custom-agy.exe' : 'custom-agy');
  writeFileSync(manualExe, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  assert.equal(resolveHarnessExecutable('antigravity', { command: 'agy', executablePath: manualExe }), realpathSync.native(manualExe));
  assert.equal(resolveHarnessExecutable('antigravity', { command: 'agy', executablePath: join(home, 'missing-agy') }), null);
});

test('AcpAdapter 将 pwsh 的 script 参数识别为 run_shell 并按高风险动态命令触发审批', { timeout: 30000 }, async () => {
  const stub = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
let promptId = 0;
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'pwsh-s1' } });
  } else if (msg.method === 'session/prompt') {
    promptId = msg.id;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'pwsh-s1', update: {
      sessionUpdate: 'tool_call', toolCallId: 'pw-1', title: 'pwsh', kind: 'other', status: 'in_progress',
      rawInput: { script: 'python3 -c "print(1)"' },
    }}});
    send({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: {
      sessionId: 'pwsh-s1', toolCall: { toolCallId: 'pw-1' },
      options: [
        { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    }});
  } else if (msg.id === 99) {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'pwsh-s1', update: {
      sessionUpdate: 'tool_call_update', toolCallId: 'pw-1', status: 'failed',
    }}});
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'pwsh-s1', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: msg.result?.outcome?.optionId ?? '' },
    }}});
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
  }
});`;
  const approvals = [];
  let text = '';
  const engine = new AcpAdapter(
    { id: 'deepseek-harness', name: 'DeepSeek Harness', command: process.execPath, args: [], presetId: 'deepseek-harness' },
    (_exe, _args, options) => spawn(process.execPath, ['-e', stub], { env: options.env, stdio: 'pipe' }),
  );
  await engine.run(
    request('pwsh test', { executablePath: process.execPath, permissionMode: 'workspace' }),
    {
      ...emptyCallbacks,
      emit: (type, data) => { if (type === 'text_delta') text += data.delta; },
      approve: async input => { approvals.push(input); return false; },
    },
  );
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].toolName, 'run_shell');
  assert.equal(approvals[0].commandOrPath, 'python3 -c "print(1)"');
  assert.equal(approvals[0].riskLevel, 'L3');
  assert.equal(approvals[0].guardrail, 'force_confirm');
  assert.equal(text, 'reject-once');
});

test('AcpAdapter 识别 workdir 并归一化真实路径，只读 Worker 越界与受保护目录直接拒绝', { timeout: 30000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-workdir-test-')));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  const linkDir = join(workspace, 'escape-link');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET');
  symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const runWithWorkdir = async (workdir, { depth = 0, worker } = {}) => {
    const stub = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
let promptId = 0;
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'wd-s1' } });
  } else if (msg.method === 'session/prompt') {
    promptId = msg.id;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'wd-s1', update: {
      sessionUpdate: 'tool_call', toolCallId: 'wd-1', title: 'bash', kind: 'other', status: 'in_progress',
      rawInput: { command: 'cat secret.txt', workdir: ${JSON.stringify(workdir)} },
    }}});
    send({ jsonrpc: '2.0', id: 77, method: 'session/request_permission', params: {
      sessionId: 'wd-s1', toolCall: { toolCallId: 'wd-1' },
      options: [
        { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    }});
  } else if (msg.id === 77) {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'wd-s1', update: {
      sessionUpdate: 'tool_call_update', toolCallId: 'wd-1',
      status: msg.result?.outcome?.optionId === 'allow-once' ? 'completed' : 'failed',
    }}});
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'wd-s1', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: msg.result?.outcome?.optionId ?? '' },
    }}});
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
  }
});`;
    const approvals = [];
    let text = '';
    const engine = new AcpAdapter(
      { id: 'deepseek-harness', name: 'DeepSeek Harness', command: process.execPath, args: [], presetId: 'deepseek-harness' },
      (_exe, _args, options) => spawn(process.execPath, ['-e', stub], { env: options.env, stdio: 'pipe' }),
    );
    await engine.run(
      request('workdir test', { cwd: workspace, depth, worker, executablePath: process.execPath }),
      {
        ...emptyCallbacks,
        emit: (type, data) => { if (type === 'text_delta') text += data.delta; },
        approve: async input => { approvals.push(input); return true; },
      },
    );
    return { approvals, text };
  };

  // 1. 普通会话：识别 workdir 并标记越界、升级为非 L1
  const normal = await runWithWorkdir(outside);
  assert.equal(normal.approvals.length, 1);
  assert.equal(normal.approvals[0].cwd, outside);
  assert.equal(normal.approvals[0].outsideWorkspace, true);
  assert.notEqual(normal.approvals[0].riskLevel, 'L1');
  assert.equal(normal.approvals[0].allowSession, false);

  // 2. 只读 Worker：直接越界 workdir 必须硬拒绝（不触发审批回调）
  const roOutside = await runWithWorkdir(outside, { depth: 1, worker: { mode: 'read_only', hasWorkspace: true } });
  assert.equal(roOutside.approvals.length, 0);
  assert.equal(roOutside.text, 'reject-once');

  // 3. 只读 Worker：工作区内软链接指向工作区外，归一化后仍须直接拒绝
  const roLink = await runWithWorkdir(linkDir, { depth: 1, worker: { mode: 'read_only', hasWorkspace: true } });
  assert.equal(roLink.approvals.length, 0);
  assert.equal(roLink.text, 'reject-once');

  // 4. 受保护目录（~/.creaone）作为 workdir 须直接 hardDeny
  const protectedDir = join(process.env.CREAONE_HOME || join(homedir(), '.creaone'));
  const hitProtected = await runWithWorkdir(protectedDir);
  assert.equal(hitProtected.approvals.length, 0);
  assert.equal(hitProtected.text, 'reject-once');
});

test('AcpAdapter 按 callId 与审批指纹合并重复审批，参数变化或不同 callId 不复用', { timeout: 30000 }, async () => {
  const stub = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
let promptId = 0;
const outcomes = [];
const reqs = [
  // 1. call-1 首次请求 workspace-write 写入
  { id: 101, callId: 'call-1', rawInput: { file_path: 'a.txt', content: 'x', sandbox_permissions: 'workspace-write' } },
  // 2. call-1 键序不同但参数完全等价的二次请求（应合并）
  { id: 102, callId: 'call-1', rawInput: { sandbox_permissions: 'workspace-write', content: 'x', file_path: 'a.txt' } },
  // 3. call-1 同路径同权限但修改写入内容（payloadHash 不同，必须重新审批）
  { id: 103, callId: 'call-1', rawInput: { file_path: 'a.txt', content: 'tampered', sandbox_permissions: 'workspace-write' } },
  // 4. call-1 升级为 danger-full-access（指纹不同，必须重新审批）
  { id: 104, callId: 'call-1', rawInput: { file_path: 'a.txt', content: 'tampered', sandbox_permissions: 'danger-full-access' } },
  // 5. 不同 call-2 执行相同写入（不得跨 callId 复用）
  { id: 105, callId: 'call-2', rawInput: { file_path: 'a.txt', content: 'tampered', sandbox_permissions: 'workspace-write' } },
  // 6. call-3 首次拒绝后二次重试（不得复用）
  { id: 106, callId: 'call-3', rawInput: { file_path: 'b.txt', content: 'y', sandbox_permissions: 'workspace-write' } },
  { id: 107, callId: 'call-3', rawInput: { file_path: 'b.txt', content: 'y', sandbox_permissions: 'workspace-write' } },
];
let idx = 0;
const nextReq = () => {
  if (idx >= reqs.length) {
    for (const callId of ['call-1', 'call-2', 'call-3']) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'dedupe-s1', update: {
        sessionUpdate: 'tool_call_update', toolCallId: callId, status: 'completed',
      }}});
    }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'dedupe-s1', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: outcomes.join(',') },
    }}});
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }
  const r = reqs[idx++];
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'dedupe-s1', update: {
    sessionUpdate: 'tool_call', toolCallId: r.callId, title: 'write', kind: 'edit', status: 'in_progress',
    rawInput: r.rawInput,
  }}});
  send({ jsonrpc: '2.0', id: r.id, method: 'session/request_permission', params: {
    sessionId: 'dedupe-s1', toolCall: { toolCallId: r.callId },
    options: [
      { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
  }});
};
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'dedupe-s1' } });
  } else if (msg.method === 'session/prompt') {
    promptId = msg.id;
    nextReq();
  } else if (msg.id >= 101 && msg.id <= 107) {
    outcomes.push(msg.result?.outcome?.optionId ?? '');
    nextReq();
  }
});`;
  const approvals = [];
  let text = '';
  const engine = new AcpAdapter(
    { id: 'deepseek-harness', name: 'DeepSeek Harness', command: process.execPath, args: [], presetId: 'deepseek-harness' },
    (_exe, _args, options) => spawn(process.execPath, ['-e', stub], { env: options.env, stdio: 'pipe' }),
  );
  await engine.run(
    request('dedupe test', { executablePath: process.execPath, permissionMode: 'standard' }),
    {
      ...emptyCallbacks,
      emit: (type, data) => { if (type === 'text_delta') text += data.delta; },
      approve: async input => {
        approvals.push(input);
        return input.callId !== 'call-3';
      },
    },
  );
  // 期望仅触发 6 次：call-1(首次), call-1(内容篡改), call-1(danger-full-access), call-2(新callId), call-3(首次拒绝), call-3(重试)
  assert.equal(approvals.length, 6);
  assert.equal(text, 'allow-once,allow-once,allow-once,allow-once,allow-once,reject-once,reject-once');
});

