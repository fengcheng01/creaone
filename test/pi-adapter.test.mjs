import assert from 'node:assert/strict';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { writeNodeCli as writeCli } from './fixtures/node-cli.mjs';
import { AcpAdapter } from '../src/runtime/harnesses/acp-adapter.ts';
import { PI_RPC_ARGS, PiAdapter } from '../src/runtime/harnesses/pi-adapter.ts';
import { HarnessRegistry, resolveVerifiedPiExecutable } from '../src/runtime/harnesses/registry.ts';
import { agentPackage } from '../src/runtime/harnesses/install.ts';
import { OMP_ACP_ARGS, ompForeignPiEntryMessage, ompMessages } from '../src/runtime/harnesses/omp-acp.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { Models } from '../src/runtime/models.ts';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { SharedModelRouter } from '../src/runtime/shared-model-router.ts';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';

const acpFixture = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url));

/** PATH 上的 pi 实际是 OMP 的别名：--version 输出 omp/<版本>；一旦按 Pi RPC 启动就写标记供断言。 */
const ompAliasBody = marker => `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('omp/18.20.3'); process.exit(0); }
fs.writeFileSync(${marker}, 'rpc');
process.exit(1);
`;

/** 官方 Pi 的最小 JSONL 协议：--version 与 RPC 的 get_state / get_available_models。 */
const officialPiBody = `
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('1.10.0'); process.exit(0); }
const send = value => process.stdout.write(JSON.stringify(value) + String.fromCharCode(10));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'get_state') {
    send({ type: 'response', id: frame.id, success: true,
      data: { model: { provider: 'demo', id: 'series/mini', contextWindow: 32000 }, sessionId: 'official-pi' } });
  } else if (frame.type === 'get_available_models') {
    send({ type: 'response', id: frame.id, success: true,
      data: { models: [{ provider: 'demo', id: 'series/mini', contextWindow: 32000 }] } });
  }
});
`;

/** OMP 入口包装：--version 由环境变量 FAKE_OMP_VERSION 控制；其余参数原样交给 ACP fixture。 */
const ompEntryBody = `
const { pathToFileURL } = require('node:url');
if (process.argv.includes('--version')) {
  process.stdout.write(process.env.FAKE_OMP_VERSION ?? 'omp/19.3.0');
  process.exit(0);
}
process.argv = [process.argv[0], 'omp', ...process.argv.slice(2)];
import(pathToFileURL(${JSON.stringify(acpFixture)}).href);
`;

/** 测试期间只看得到给定 PATH 与 HOME（HOME 用来屏蔽真实 ~/.local/bin 等候选目录）。 */
function isolateCliEnv(t, { path: pathValue, home, localappdata }) {
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, LOCALAPPDATA: process.env.LOCALAPPDATA };
  process.env.PATH = pathValue ?? saved.PATH;
  process.env.HOME = home ?? saved.HOME;
  if (localappdata === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = localappdata;
  t.after(() => {
    process.env.PATH = saved.PATH;
    process.env.HOME = saved.HOME;
    if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = saved.LOCALAPPDATA;
  });
}

test('Pi 托管 RPC 不发现用户扩展，只加载 CreaOne 自身的审批扩展', () => {
  assert.ok(PI_RPC_ARGS.includes('--no-extensions'));
  assert.ok(PI_RPC_ARGS.includes('--no-mcp'));
  assert.equal(PI_RPC_ARGS.includes('--extension'), false);
});


// 独立进程模拟 Pi JSONL 协议。只加载适配器明确传入的审批扩展，无需安装 Pi 或登录。
const fixture = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.10.0'); process.exit(0); }
const option = key => args[args.indexOf(key) + 1];
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const emit = (type, fields = {}) => send({ type, ...fields });
const nativeModel = { provider: 'demo', id: 'series/mini', contextWindow: 32000 };
const handlers = {};
let confirm;
let sharedModel;
const ctx = { ui: {
  notify: message => emit('extension_ui_request', { method: 'notify', message }),
  confirm: (title, message) => new Promise(resolve => {
    confirm = resolve;
    emit('extension_ui_request', { method: 'confirm', id: 'tool', title, message });
  }),
} };
// 进程存活期间持续写入心跳，用例据此确认停止后旧进程确已退出。
setInterval(() => { try { fs.writeFileSync('beat', String(Date.now())); } catch {} }, 20);
require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
  const { type, id, message, confirmed, provider, modelId } = JSON.parse(line);
  const ok = data => emit('response', { id, success: true, command: type, data });
  if (type === 'get_state') {
    if (args.includes('--extension') && !fs.existsSync('no-bridge')) {
      const ext = await import(pathToFileURL(option('--extension')).href);
      ext.default({ on: (name, fn) => { handlers[name] = fn; } });
      await handlers.session_start({}, ctx);
    }
    ok({ model: nativeModel, sessionId: 'pi-123' });
  } else if (type === 'get_available_models') ok({ models: [nativeModel] });
  else if (type === 'set_model') {
    if (provider === 'creaone') {
      const json = fs.readFileSync(path.join(option('--agent-dir'), 'models.json'), 'utf8');
      const parsed = JSON.parse(json);
      sharedModel = parsed.providers.creaone.models.find(model => model.id === modelId);
      if (!process.env.CREAONE_PI_TOKEN || json.includes(process.env.CREAONE_PI_TOKEN) ||
          parsed.providers.creaone.apiKey !== '$CREAONE_PI_TOKEN' ||
          (modelId === 'shared-small' && (sharedModel?.contextWindow !== 4096 || sharedModel?.maxTokens !== 2048)))
        process.exit(2);
    }
    ok({ provider, id: modelId });
  } else if (type === 'extension_ui_response') confirm(confirmed);
  else if (type === 'steer') {
    // 与 Pi 一致：回执只表示已排队；引导进入上下文时才会补发一条用户消息事件。
    fs.writeFileSync('steer.json', JSON.stringify({ message }));
    if (fs.existsSync('steer-fail')) {
      send({ type: 'response', id, success: false, command: 'steer', error: { message: 'queue is closed' } });
      return;
    }
    // 读到引导、没回回执就退出：适配器不知道 Pi 是否已经处理。
    if (fs.existsSync('steer-silent')) process.exit(4);
    ok({ disposition: fs.existsSync('steer-handled') ? 'handled' : 'queued' });
    if (fs.existsSync('steer-crash')) process.exit(3);
    if (fs.existsSync('steer-deliver')) {
      const user = { role: 'user', content: [{ type: 'text', text: message }], timestamp: 1 };
      emit('message_start', { message: user });
      emit('message_end', { message: user });
    }
  } else if (type === 'prompt') {
    if (args.includes('--session-dir')) {
      const session = path.join(option('--session-dir'), 'test_pi-123.jsonl');
      if (!fs.existsSync(session)) fs.writeFileSync(session, '{}');
    }
    const resumed = args.includes('--session');
    if (resumed && sharedModel && fs.statSync(option('--session')).size > sharedModel.contextWindow * 0.75)
      fs.writeFileSync('compacted.json', JSON.stringify({ sharedModel, resumed }));
    fs.writeFileSync('submitted.json', JSON.stringify({ message, args, sharedModel, resumed }));
    ok({ disposition: 'started' });
    if (message === 'hold') return;
    // slow：等到用例放行后才继续，用来在主轮执行期间引导或制造失败。
    while (message === 'slow' && !fs.existsSync('release')) await new Promise(resolve => setTimeout(resolve, 10));
    if (message === 'auth-error') {
      emit('message_end', { message: { role: 'assistant', content: [], stopReason: 'error',
        errorMessage: '401 {"error":{"type":"authentication_error","message":"invalid api key"}}' } });
      emit('agent_settled');
      return;
    }
    const tool = { toolName: 'write', toolCallId: 'x', input: { path: 'note.txt' } };
    emit('tool_execution_start', { ...tool, args: tool.input });
    const blocked = Boolean((await handlers.tool_call(tool, ctx))?.block);
    emit('tool_execution_end', { ...tool, isError: blocked });
    const text = (blocked ? 'denied' : 'allowed') + '\u2028中文';
    emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: 'thought' } });
    emit('message_update', { assistantMessageEvent: { type: 'text_delta', delta: text } });
    emit('message_end', { message: { role: 'assistant', content: [{type:'text', text}],
      usage: { input: 4, output: 2, cacheRead: 1, totalTokens: 7 } } });
    emit('agent_end');
    emit('agent_settled');
  }
});
`;

function setup(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-test-')));
  t.after(async () => {
    // Windows 的 .cmd 测试桩退出后可能短暂保留工作目录句柄；有限重试，真实泄漏仍让用例失败。
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(home, { recursive: true, force: true });
        return;
      } catch (error) {
        if (process.platform !== 'win32' || attempt >= 50 || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
        await delay(100);
      }
    }
  });
  const executablePath = writeCli(home, 'pi', fixture);
  const signal = AbortSignal.timeout(10000);
  const request = { sessionId: 'session', turnId: 'turn', cwd: home, executablePath, signal,
    input: { content: '测试' }, modelId: 'demo/series/mini' };
  const events = [];
  const callbacks = {
    bind: id => events.push(['bind', id]),
    delivered: () => events.push(['delivered']),
    emit: (type, data) => events.push([type, data]),
    approve: tool => { events.push(['approve', tool]); return true; },
    usage: data => events.push(['usage', data]),
  };
  return { home, adapter: new PiAdapter(home), request, callbacks, events,
    submitted: () => JSON.parse(readFileSync(join(home, 'submitted.json'), 'utf8')) };
}

async function sharedPiLease(home) {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      data: [{ id: 'shared-small', context_window: 4096, max_output_tokens: 2048 }],
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const store = new Store(home);
  const host = createKeychain();
  const provider = store.saveProvider({
    name: '小输出模型', apiType: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: 'sk-small-output', models: ['shared-small'],
  }, host);
  const models = new Models(store, host);
  await models.discover({ providerId: provider.id }, AbortSignal.timeout(5000));
  const relay = await startLocalModelRelay();
  const shared = new SharedModelRouter(store, host, relay, models);
  const connection = shared.publicConnections().find(item =>
    item.providerId === provider.id && item.supportedHarnesses.includes('pi'));
  assert.ok(connection);
  const lease = await shared.issue('pi', connection.id, 'shared-small');
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    shared.revoke(lease);
    await relay.close();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    store.close();
  };
  return { lease, close };
}

function runtimeClient(runtime) {
  const { baseUrl, token } = runtime.config;
  return async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })).json();
}

async function finishTurn(api, path, turnId, decision) {
  const resolved = new Set();
  for (let i = 0; i < 500; i++) {
    const { data: events } = await api(path + '/events');
    const turnEvents = events.filter(event => event.payload?.turnId === turnId);
    for (const event of turnEvents.filter(item => item.type === 'approval_required')) {
      const approvalId = event.payload.approvalId;
      if (resolved.has(approvalId)) continue;
      const result = await api('/approvals/' + approvalId + '/resolve', 'POST', { decision });
      assert.equal(result.code, 0, result.message);
      resolved.add(approvalId);
    }
    const terminal = turnEvents.find(event => event.type === 'turn_error' || event.type === 'turn_completed');
    if (terminal) return { terminal, events: turnEvents, approvals: resolved.size };
    await delay(30);
  }
  assert.fail('等待 Pi 轮次结束超时：' + turnId);
}

async function configuredPiRuntime(t, root, executablePath) {
  const runtime = await startRuntime({ host: createKeychain(), home: join(root, 'data') });
  t.after(async () => {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });
  const api = runtimeClient(runtime);
  const configured = await api('/harnesses/pi/config', 'PATCH', { executablePath });
  assert.equal(configured.code, 0, configured.message);
  return api;
}

test('Pi 作为内置引擎注册，并通过 RPC 读取原生模型及上下文窗口', async t => {
  const { home, request } = setup(t);
  assert.equal(agentPackage('pi'), '@earendil-works/pi-coding-agent');
  const runtime = await startRuntime({ host: createKeychain(), home });
  try {
    const response = await fetch(runtime.config.baseUrl + '/harnesses/pi/config', {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ executablePath: request.executablePath }),
    });
    const result = await response.json();
    assert.equal(result.code, 0, result.message);
    assert.equal(result.data.id, 'pi');
    assert.equal(result.data.authenticated, true);
    assert.equal(result.data.defaultModel, 'demo/series/mini');
    assert.equal(result.data.models[0].contextWindow, 32000);
  } finally { await runtime.close(); }
});

test('Pi 续接原生会话，流式输出不重复，写入经宿主审批，统计缓存 Token', async t => {
  const { adapter, request, callbacks, events, submitted } = setup(t);
  await adapter.run(request, callbacks);
  assert.deepEqual(events.slice(0, 2), [['bind', 'pi-123'], ['delivered']]);
  assert.deepEqual(events.find(([type]) => type === 'approve')[1].writePaths, ['note.txt']);
  assert.deepEqual(events.filter(([type]) => type === 'text_delta'), [['text_delta', { delta: 'allowed\u2028中文' }]]);
  assert.deepEqual(events.at(-1)[1], {
    inputTokens: 5,
    outputTokens: 2,
    cachedInputTokens: 1,
    cacheReported: true,
    contextTokens: 7,
    requestUsage: {
      requestId: 'pi-msg-1',
      source: 'pi',
      inputTokens: 5,
      outputTokens: 2,
      cacheReadInputTokens: 1,
      uncachedInputTokens: 4,
      cacheReported: true,
      contextTokens: 7,
      final: true,
    },
  });
  assert.equal(submitted().args.includes('测试'), false);
  await adapter.run({ ...request, externalSessionId: 'pi-123' }, callbacks);
  assert.ok(submitted().args.includes('--session'));
});

test('Pi 未加载审批扩展时拒绝发送，缺失会话时执行本地交接', async t => {
  const { home, adapter, request, callbacks, events, submitted } = setup(t);
  assert.equal(adapter.resumeFallbackHandoff, true);
  writeFileSync(join(home, 'no-bridge'), '');
  await assert.rejects(adapter.run(request, callbacks), { code: 40301 });
  assert.deepEqual(events, []);
  assert.throws(submitted, { code: 'ENOENT' });
  rmSync(join(home, 'no-bridge'));
  await adapter.run({ ...request, externalSessionId: 'missing', resumeFallbackPrefix: 'old' }, callbacks);
  assert.equal(submitted().message, 'old\n\n测试');
  await assert.rejects(
    adapter.run({ ...request, externalSessionId: 'missing', fallbackRequiresHandoff: true }, callbacks),
    { code: 40901 },
  );
});

test('Pi 只读 Worker 禁用写入和终端，不绑定会话，共享路由临时配置在退出时删除', async t => {
  const { adapter, request, callbacks, events, submitted } = setup(t);
  await adapter.run({ ...request, depth: 1, worker: { mode: 'read_only' },
    modelRoute: { protocol: 'anthropic-messages', baseUrl: 'http://localhost', token: 'mock-ticket', modelId: 'shared' },
  }, callbacks);
  assert.equal(events.some(([type]) => ['approve', 'bind'].includes(type)), false);
  assert.equal(events.find(([type]) => type === 'tool_result')[1].ok, false);
  const { args } = submitted();
  assert.ok(args.includes('--no-session'));
  assert.equal(args[args.indexOf('--tools') + 1], 'read,ls,find,grep');
  assert.throws(() => readFileSync(args[args.indexOf('--extension') + 1]), { code: 'ENOENT' });
});

test('Pi 等待模型时响应停止请求', async t => {
  const { adapter, request, callbacks } = setup(t);
  const controller = new AbortController();
  await assert.rejects(adapter.run({ ...request, input: { content: 'hold' },
    signal: AbortSignal.any([controller.signal, request.signal]) },
  { ...callbacks, delivered: () => controller.abort() }), { name: 'AbortError' });
});

test('Pi 停止后旧进程退出，随后可重新发送并完成新轮次', async t => {
  const f = setup(t);
  const controller = new AbortController();
  const delivered = Promise.withResolvers();
  const running = f.adapter.run({ ...f.request, input: { content: 'hold' },
    signal: AbortSignal.any([controller.signal, f.request.signal]) },
  { ...f.callbacks, delivered: delivered.resolve });
  await delivered.promise;
  await delay(80);
  controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
  const beat = join(f.home, 'beat');
  assert.ok(existsSync(beat), '模拟 Pi 未写入心跳');
  const last = statSync(beat).mtimeMs;
  await delay(200);
  assert.equal(statSync(beat).mtimeMs, last, '停止后旧 Pi 进程仍在运行');

  await f.adapter.run(f.request, f.callbacks);
  assert.equal(f.submitted().message, '测试');
  assert.ok(f.events.some(([type]) => type === 'delivered'));
  assert.ok(f.events.some(([type]) => type === 'text_delta'));
});

test('Pi 原生模型鉴权失败时指出引擎和模型，并提示可改用 CreaOne 模型', async t => {
  const { adapter, request, callbacks } = setup(t);
  await assert.rejects(
    adapter.run({ ...request, input: { content: 'auth-error' } }, callbacks),
    (error) => {
      assert.match(error.message, /Pi Agent/u);
      assert.match(error.message, /demo\/series\/mini/u);
      assert.match(error.message, /CreaOne 模型/u);
      return true;
    },
  );
});

test('Pi 共享模型首条消息使用发现的上限，输出上限 2048 时不会默认发 16384', async t => {
  const { home, adapter, request, callbacks, events } = setup(t);
  const shared = await sharedPiLease(home);
  try {
    assert.equal(shared.lease.contextWindow, 4096);
    assert.equal(shared.lease.maxOutputTokens, 2048);
    await adapter.run({ ...request, modelRoute: shared.lease }, callbacks);
    assert.equal(events.some(([type]) => type === 'delivered'), true);
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'submitted.json'), 'utf8')).sharedModel, {
      id: 'shared-small', name: 'shared-small', contextWindow: 4096, maxTokens: 2048,
    });
  } finally {
    await shared.close();
  }
});

test('Pi 可直接使用本机 Magpie 的自动 CreaOne 连接', async t => {
  const { home, adapter, request, callbacks, events, submitted } = setup(t);
  const store = new Store(home);
  const host = createKeychain();
  const relay = await startLocalModelRelay();
  try {
    store.saveProvider({
      name: 'Magpie 本地路由', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:3425/v1',
      apiKey: '', models: ['auto/minimax-m3.1-flash'],
    }, host, 'magpie-router');
    const shared = new SharedModelRouter(store, host, relay);
    const connection = shared.publicConnections().find(item =>
      item.providerId === 'magpie-router' && item.supportedHarnesses.includes('pi'));
    assert.ok(connection);
    assert.equal(shared.canUse('pi', connection.id, 'auto/minimax-m3.1-flash'), true);
    const lease = await shared.issue('pi', connection.id, 'auto/minimax-m3.1-flash');
    await adapter.run({ ...request, modelRoute: lease }, callbacks);
    assert.equal(events.some(([type]) => type === 'delivered'), true);
    assert.equal(submitted().sharedModel.id, 'auto/minimax-m3.1-flash');
    shared.revoke(lease);
  } finally {
    await relay.close();
    store.close();
  }
});

test('Pi 长会话续接仍携带真实窗口，并按该窗口触发压缩', async t => {
  const { home, adapter, request, callbacks } = setup(t);
  const shared = await sharedPiLease(home);
  try {
    await adapter.run({ ...request, modelRoute: shared.lease }, callbacks);
    const sessionDirectory = join(home, 'pi-sessions', request.sessionId);
    const sessionFile = readdirSync(sessionDirectory).find(name => name.endsWith('_pi-123.jsonl'));
    assert.ok(sessionFile);
    appendFileSync(join(sessionDirectory, sessionFile), 'x'.repeat(4000));
    await adapter.run({ ...request, externalSessionId: 'pi-123', modelRoute: shared.lease }, callbacks);
    const submitted = JSON.parse(readFileSync(join(home, 'submitted.json'), 'utf8'));
    assert.equal(submitted.resumed, true);
    assert.deepEqual(submitted.sharedModel, {
      id: 'shared-small', name: 'shared-small', contextWindow: 4096, maxTokens: 2048,
    });
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'compacted.json'), 'utf8')), {
      sharedModel: { id: 'shared-small', name: 'shared-small', contextWindow: 4096, maxTokens: 2048 },
      resumed: true,
    });
  } finally {
    await shared.close();
  }
});

/** 启动一个停在模型等待中的 Pi 轮次，等到适配器注册引导处理器。 */
async function heldTurn(t, prompt = 'hold') {
  const f = setup(t);
  const controller = new AbortController();
  let handler;
  const steerings = [];
  const run = f.adapter.run({ ...f.request, input: { content: prompt },
    signal: AbortSignal.any([controller.signal, f.request.signal]) },
  { ...f.callbacks, setSteer: value => { steerings.push(typeof value); if (value) handler = value; } });
  void run.catch(() => {});
  for (let i = 0; i < 500 && !handler; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(typeof handler, 'function', '适配器未注册引导处理器');
  return { ...f, controller, run, steerings, steer: content => handler(content) };
}

test('Pi 确认启动本轮后才注册引导；steer 回执不算送达，用户消息事件出现后才算送达', async t => {
  const f = await heldTurn(t);
  assert.ok(f.events.findIndex(([type]) => type === 'delivered') >= 0);
  writeFileSync(join(f.home, 'steer-deliver'), '');
  const receipt = await f.steer('改用本地缓存');
  assert.equal(receipt.receipt, 'accepted');
  assert.equal(await receipt.settled, 'delivered');
  assert.deepEqual(JSON.parse(readFileSync(join(f.home, 'steer.json'), 'utf8')), { message: '改用本地缓存' });
  // 回执只是入队时，最终结果不能当作已送达；主动停止后不再读取 Pi 的事件，按无法确认了结。
  rmSync(join(f.home, 'steer-deliver'));
  const queued = await f.steer('还没送达');
  assert.equal(queued.receipt, 'accepted');
  f.controller.abort();
  await assert.rejects(f.run, { name: 'AbortError' });
  assert.equal(await queued.settled, 'uncertain');
  assert.equal(f.steerings.at(-1), 'undefined');
});

test('停止时仍在 Pi 队列里的引导不会被续接：旧进程退出，送达结果按无法确认了结', async t => {
  const f = await heldTurn(t);
  const receipt = await f.steer('稍后处理');
  assert.equal(receipt.receipt, 'accepted');
  const beat = join(f.home, 'beat');
  for (let i = 0; i < 200 && !existsSync(beat); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(existsSync(beat), '模拟 Pi 未写入心跳');
  f.controller.abort();
  await assert.rejects(f.run, { name: 'AbortError' });
  assert.equal(await receipt.settled, 'uncertain');
  // CreaOne 每轮新起一个 Pi 进程，停止即结束整棵进程树：心跳不再更新，队列里的引导没有被处理。
  await new Promise(resolve => setTimeout(resolve, 120));
  const last = statSync(beat).mtimeMs;
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(statSync(beat).mtimeMs, last, '旧 Pi 进程仍在运行');
  assert.ok(!existsSync(join(f.home, 'steer-deliver')));
  // 本轮结束后不再接收引导。
  await assert.rejects(f.steer('再来一条'), error => error.code === 40901 && /已结束/u.test(error.message));
});

test('Pi 读到引导后、回执前退出：按结果未知返回而不是拒绝，由用户核对', async t => {
  const f = await heldTurn(t);
  writeFileSync(join(f.home, 'steer-silent'), '');
  const lost = await f.steer('回执前断开');
  assert.equal(lost.receipt, 'unknown');
  assert.deepEqual(JSON.parse(readFileSync(join(f.home, 'steer.json'), 'utf8')), { message: '回执前断开' });
  assert.equal(await lost.settled, 'uncertain');
  await assert.rejects(f.run, error => error.code === 50001);
  assert.equal(f.steerings.at(-1), 'undefined');
  // 轮次结束后才到达的引导没有写入输入通道，仍然明确拒绝。
  await assert.rejects(f.steer('轮次已结束'), error => error.code === 40901 && /已结束/u.test(error.message));
});

test('引导被 Pi 拒绝时只了结这一条，主轮继续执行到结束', async t => {
  const f = await heldTurn(t, 'slow');
  writeFileSync(join(f.home, 'steer-fail'), '');
  await assert.rejects(f.steer('会被拒绝'), error => error.code === 50001 && /未接受这条引导/u.test(error.message));
  assert.equal(f.events.some(([type]) => type === 'text_delta'), false);
  writeFileSync(join(f.home, 'release'), '');
  await f.run;
  assert.deepEqual(f.events.filter(([type]) => type === 'text_delta'), [['text_delta', { delta: 'allowed\u2028中文' }]]);
  assert.equal(f.steerings.at(-1), 'undefined');
});

test('本轮结束时仍未送达的引导按未送达了结；被输入处理器消费或进程异常退出时无法确认', async t => {
  const missed = await heldTurn(t, 'slow');
  const queued = await missed.steer('没有等到');
  assert.equal(queued.receipt, 'accepted');
  writeFileSync(join(missed.home, 'release'), '');
  await missed.run;
  assert.equal(await queued.settled, 'missed');
  // handled：引擎的输入处理器消费了这条引导，不会再出现用户消息事件。
  const handled = await heldTurn(t, 'slow');
  writeFileSync(join(handled.home, 'steer-handled'), '');
  const consumed = await handled.steer('被处理器消费');
  writeFileSync(join(handled.home, 'release'), '');
  await handled.run;
  assert.equal(await consumed.settled, 'uncertain');
  // 进程异常退出：送达事件可能丢失，不能断言未送达。
  const crashed = await heldTurn(t);
  writeFileSync(join(crashed.home, 'steer-crash'), '');
  const lost = await crashed.steer('无法确认');
  await assert.rejects(crashed.run, error => error.code === 50001);
  assert.equal(await lost.settled, 'uncertain');
});

test('PATH 上的 pi 实际是 Oh My Pi 时不启动 Pi RPC，也不误报成 Pi', { timeout: 20000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-omp-alias-')));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeCli(bin, 'pi', ompAliasBody(JSON.stringify(join(bin, 'rpc-started'))));
  isolateCliEnv(t, { path: bin, home });
  const info = await new PiAdapter(home).probe({}, AbortSignal.timeout(15000));
  assert.equal(info.available, false);
  assert.equal(info.executablePath, null);
  assert.equal(info.reason, ompForeignPiEntryMessage('18.20.3'));
  assert.equal(existsSync(join(bin, 'rpc-started')), false);
});

test('只装官方 Pi 时 Pi 探测正常；没有 OMP 入口时如实报未找到', { timeout: 20000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-only-')));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  writeCli(bin, 'pi', officialPiBody);
  isolateCliEnv(t, { path: bin, home });
  const pi = await new PiAdapter(home).probe({}, AbortSignal.timeout(15000));
  assert.equal(pi.available, true);
  assert.equal(pi.authenticated, true);
  assert.equal(pi.reason, null);
  assert.equal(pi.defaultModel, 'demo/series/mini');
  assert.ok(pi.executablePath?.startsWith(bin), pi.executablePath);
  // PATH 与常见目录里都没有 omp：内置 OMP 入口如实显示未找到。
  const omp = await new AcpAdapter(
    { id: 'omp', name: 'Oh My Pi (ACP)', command: 'omp', args: [...OMP_ACP_ARGS], presetId: 'omp' },
  ).probe({}, AbortSignal.timeout(15000));
  assert.equal(omp.available, false);
  assert.equal(omp.reason, ompMessages.notInstalled);
});

test('OMP 别名排在 PATH 前面时各走各的协议：Pi 用官方入口的 RPC，OMP 用受限 ACP', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-omp-both-')));
  const aliasDir = join(home, 'alias');
  const officialDir = join(home, 'official');
  mkdirSync(aliasDir);
  mkdirSync(officialDir);
  writeCli(aliasDir, 'pi', ompAliasBody(JSON.stringify(join(aliasDir, 'rpc-started'))));
  writeCli(aliasDir, 'omp', ompEntryBody);
  writeCli(officialDir, 'pi', officialPiBody);
  isolateCliEnv(t, { path: [aliasDir, officialDir].join(delimiter), home });
  const pi = await new PiAdapter(home).probe({}, AbortSignal.timeout(20000));
  assert.equal(pi.available, true, pi.reason);
  assert.equal(pi.authenticated, true);
  assert.ok(pi.executablePath?.startsWith(officialDir), pi.executablePath);
  assert.equal(existsSync(join(aliasDir, 'rpc-started')), false);
  const omp = await new AcpAdapter(
    { id: 'omp', name: 'Oh My Pi (ACP)', command: 'omp', args: [...OMP_ACP_ARGS], presetId: 'omp' },
  ).probe({}, AbortSignal.timeout(20000));
  assert.equal(omp.available, true, omp.reason);
  assert.equal(omp.authenticated, true);
  assert.equal(omp.reason, null);
  assert.ok(omp.executablePath?.startsWith(aliasDir), omp.executablePath);
  assert.equal(omp.capabilities.supportsWriteWorker, false);
});

test('手动把 OMP 路径填给 Pi 时明确报选错，不静默换路径也不发 RPC', { timeout: 20000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-wrong-entry-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const shim = writeCli(bin, 'pi', ompAliasBody(JSON.stringify(join(bin, 'rpc-started'))));
  const info = await new PiAdapter(home).probe({ executablePath: shim }, AbortSignal.timeout(15000));
  assert.equal(info.available, false);
  assert.equal(info.reason, ompMessages.piEntryIsOmp);
  assert.equal(info.configuredPath, shim);
  assert.equal(existsSync(join(bin, 'rpc-started')), false);
});

for (const scenario of [
  { label: '允许', decision: 'allow_once', ok: true, text: 'allowed' },
  { label: '拒绝', decision: 'reject', ok: false, text: 'denied' },
]) {
  test(`Pi 需要审批时经正常接口${scenario.label}，并完成本轮`, { timeout: 20000 }, async t => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-approval-')));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const executablePath = writeCli(bin, 'pi', fixture);
    const api = await configuredPiRuntime(t, root, executablePath);
    const { data: session } = await api('/sessions', 'POST',
      { workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'pi' });
    const path = '/sessions/' + session.id;
    const { data: turn } = await api(path + '/messages', 'POST', { content: '审批' });
    const { terminal, events, approvals } = await finishTurn(api, path, turn.turnId, scenario.decision);
    assert.equal(terminal.type, 'turn_completed', JSON.stringify(terminal.payload));
    assert.equal(approvals, 1);
    assert.equal(events.find(event => event.type === 'approval_resolved')?.payload.decision, scenario.decision);
    assert.equal(events.find(event => event.type === 'tool_result')?.payload.ok, scenario.ok);
  });
}

test('Pi 冷启动（无 probe 缓存）在 OMP 别名排前时仍选官方 Pi，覆盖普通会话、Worker 与兜底解析', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-cold-start-')));
  const aliasDir = join(home, 'alias');
  const officialDir = join(home, 'official');
  mkdirSync(aliasDir);
  mkdirSync(officialDir);
  const ompMarker = join(aliasDir, 'rpc-started');
  const ompShim = writeCli(aliasDir, 'pi', ompAliasBody(JSON.stringify(ompMarker)));
  const officialPi = writeCli(officialDir, 'pi', fixture);
  isolateCliEnv(t, { path: [aliasDir, officialDir].join(delimiter), home });

  // 1) 新建 HarnessRegistry（无 probe、无 probeCache）：同步 resolveExecutable('pi') 返回 null 不阻塞；异步 resolveExecutableAsync 核验并选官方 Pi。
  const freshRegistry = new HarnessRegistry([new PiAdapter(home)], () => ({}));
  assert.equal(freshRegistry.resolveExecutable('pi'), null);
  assert.equal(await freshRegistry.resolveExecutableAsync('pi'), officialPi);
  assert.equal(freshRegistry.resolveExecutable('pi'), officialPi);
  assert.equal(existsSync(ompMarker), false);

  // 2) 手动把 executablePath 指向 OMP 别名：冷启动同步返回 null，异步核验直接拒绝，不静默回退到 PATH 里的官方 Pi。
  assert.equal(freshRegistry.resolveExecutable('pi', { executablePath: ompShim }), null);
  await assert.rejects(
    freshRegistry.resolveExecutableAsync('pi', { executablePath: ompShim }),
    error => error?.code === 40001 && error.message === ompMessages.piEntryIsOmp,
  );
  assert.equal(existsSync(ompMarker), false);

  // 3) 通过 OrchestratorEngine 冷启动派发只读 Pi Worker（且验证无 resolveExecutable 的兜底分支）。
  const store = new Store(home);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'pi' });
  const controller = new AbortController();
  let seenWorkerExecutable = '';
  const stubAdapter = {
    id: 'pi',
    name: 'Pi Agent',
    capabilities: {},
    async run(request) {
      seenWorkerExecutable = request.executablePath ?? '';
      return { text: 'worker-ok', externalSessionId: null };
    },
  };
  const orchestrator = new OrchestratorEngine({
    store,
    home,
    registry: { get: id => { if (id !== 'pi') throw new Error(id); return stubAdapter; } },
    gate: new PermissionGate(),
    publish: () => {},
    isMasterActive: () => true,
  });
  const ctx = { sessionId: session.id, turnId: 'turn-cold', masterHarness: 'native', depth: 0, signal: controller.signal };
  const task = orchestrator.dispatchTask(
    ctx,
    { workerHarness: 'pi', role: 'explorer', taskPrompt: '冷启动核验', mode: 'read_only' },
  );
  await orchestrator.waitTasks(ctx, { taskIds: [task.id], timeoutMs: 5000 });
  await orchestrator.close();
  store.close();
  assert.equal(seenWorkerExecutable, officialPi);
  assert.equal(existsSync(ompMarker), false);

  // 4) 通过 startRuntime 冷启动创建 Pi 会话并发送消息（完全不调 /harnesses/pi/probe）。
  const runtime = await startRuntime({ host: createKeychain(), home });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const api = runtimeClient(runtime);
  const created = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'pi' });
  assert.equal(created.code, 0, created.message);
  const msgRes = await api(`/sessions/${created.data.id}/messages`, 'POST', { content: '冷启动普通会话' });
  assert.equal(msgRes.code, 0, msgRes.message);
  const { terminal } = await finishTurn(api, `/sessions/${created.data.id}`, msgRes.data.turnId, 'allow_once');
  assert.equal(terminal.type, 'turn_completed', JSON.stringify(terminal.payload));
  assert.equal(existsSync(ompMarker), false);
});

test('Pi 冷启动在 PATH 仅含 OMP 别名时明确报错，不启动 OMP', { timeout: 20000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-cold-omp-only-')));
  const aliasDir = join(home, 'alias');
  mkdirSync(aliasDir);
  const ompMarker = join(aliasDir, 'rpc-started');
  writeCli(aliasDir, 'pi', ompAliasBody(JSON.stringify(ompMarker)));
  isolateCliEnv(t, { path: aliasDir, home });

  await assert.rejects(
    resolveVerifiedPiExecutable({}),
    error => error?.code === 40001 && /Oh My Pi/u.test(error.message),
  );
  const freshRegistry = new HarnessRegistry([new PiAdapter(home)], () => ({}));
  assert.equal(freshRegistry.resolveExecutable('pi'), null);
  await assert.rejects(
    freshRegistry.resolveExecutableAsync('pi'),
    error => error?.code === 40001 && /Oh My Pi/u.test(error.message),
  );
  assert.equal(existsSync(ompMarker), false);

  // Worker 冷启动同样只通过异步身份核验并如实失败，不误启动 OMP。
  const store = new Store(home);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'pi' });
  const controller = new AbortController();
  let workerRan = false;
  const stubAdapter = {
    id: 'pi',
    name: 'Pi Agent',
    capabilities: {},
    async run() { workerRan = true; return { text: 'unexpected', externalSessionId: null }; },
  };
  const orchestrator = new OrchestratorEngine({
    store,
    home,
    registry: { get: id => { if (id !== 'pi') throw new Error(id); return stubAdapter; } },
    gate: new PermissionGate(),
    publish: () => {},
    isMasterActive: () => true,
  });
  const ctx = { sessionId: session.id, turnId: 'turn-cold-omp', masterHarness: 'native', depth: 0, signal: controller.signal };
  const workerTask = orchestrator.dispatchTask(
    ctx,
    { workerHarness: 'pi', role: 'explorer', taskPrompt: '不应启动 OMP Worker', mode: 'read_only' },
  );
  const [finished] = await orchestrator.waitTasks(ctx, { taskIds: [workerTask.id], timeoutMs: 5000 });
  await orchestrator.close();
  store.close();
  assert.equal(workerRan, false);
  assert.equal(finished.status, 'failed');
  assert.match(finished.errorMessage ?? '', /Oh My Pi/u);
  assert.equal(existsSync(ompMarker), false);

  const runtime = await startRuntime({ host: createKeychain(), home });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const headers = { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' };
  const created = await fetch(runtime.config.baseUrl + '/sessions', {
    method: 'POST', headers, body: JSON.stringify({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'pi' }),
  }).then(r => r.json());
  assert.equal(created.code, 0, created.message);
  const sent = await fetch(runtime.config.baseUrl + `/sessions/${created.data.id}/messages`, {
    method: 'POST', headers, body: JSON.stringify({ content: '不应启动 OMP' }),
  }).then(r => r.json());
  assert.equal(sent.code, 40001);
  assert.match(sent.message, /Oh My Pi/u);
  assert.equal(existsSync(ompMarker), false);
});

test('Pi 冷启动遇到慢 CLI 查版本时不阻塞运行时事件循环，且身份核验依然准确', { timeout: 20000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-slow-version-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const aliasDir = join(home, 'alias');
  const officialDir = join(home, 'official');
  mkdirSync(aliasDir);
  mkdirSync(officialDir);
  const ompMarker = join(aliasDir, 'rpc-started');
  writeCli(aliasDir, 'pi', `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  setTimeout(() => { process.stdout.write('omp/18.20.3'); process.exit(0); }, 450);
  return;
}
fs.writeFileSync(${JSON.stringify(ompMarker)}, 'rpc');
process.exit(1);
`);
  const officialPi = writeCli(officialDir, 'pi', `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  setTimeout(() => { process.stdout.write('1.10.0'); process.exit(0); }, 450);
  return;
}
process.exit(0);
`);
  isolateCliEnv(t, { path: [aliasDir, officialDir].join(delimiter), home });

  const registry = new HarnessRegistry([new PiAdapter(home)], () => ({}));
  const startedAt = performance.now();
  let timerFiredAt = 0;
  const timerDone = new Promise(resolve => {
    setTimeout(() => {
      timerFiredAt = performance.now() - startedAt;
      resolve();
    }, 10);
  });
  const [resolvedA, resolvedB] = await Promise.all([
    registry.resolveExecutableAsync('pi'),
    registry.resolveExecutableAsync('pi'),
    timerDone,
  ]).then(values => values.slice(0, 2));
  const totalElapsed = performance.now() - startedAt;
  assert.equal(resolvedA, officialPi);
  assert.equal(resolvedB, officialPi);
  assert.ok(totalElapsed >= 800, `应真实等待慢 CLI 完成两次版本核验，实际 ${totalElapsed}ms`);
  assert.ok(timerFiredAt < 300, `慢 CLI 核验期间 10ms 定时器不应被阻塞，实际 ${timerFiredAt}ms`);
  assert.equal(existsSync(ompMarker), false);
});

