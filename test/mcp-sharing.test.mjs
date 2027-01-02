import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createKeychain } from '../electron/keychain.ts';
import { listenLoopback } from '../src/platform/loopback.ts';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { McpManager } from '../src/tools/mcp-manager.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import { ORCHESTRATOR_MCP_NAME, OrchestratorMcpServer } from '../src/runtime/orchestrator-mcp.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { stream } from '../scripts/verify-smoke.mjs';

const fixture = fileURLToPath(new URL('./fixtures/fake-mcp.mjs', import.meta.url));
const secret = 'test-only-mcp-value';
const config = record => ({ name: '模拟 IDEA', transport: 'stdio', command: process.execPath,
  args: [fixture, record], enabled: true, env: { CREAONE_FAKE_MCP_SECRET: secret } });

async function eventually(check) {
  const deadline = Date.now() + 8000;
  while (!await check()) {
    if (Date.now() >= deadline) assert.fail('状态未在期限内更新');
    await delay(20);
  }
}

function setup(t, options) {
  const home = mkdtempSync(join(tmpdir(), 'mcp-sharing-'));
  const store = new Store(home);
  const host = createKeychain();
  const manager = new McpManager(store, host, options);
  t.after(async () => {
    await manager.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, store, host, manager };
}

async function dynamicMcpServer() {
  const remote = new McpServer({ name: '动态工具模拟服务', version: '1.0.0' });
  const invoked = [];
  let version = 1;
  let transport;
  let connecting;
  const echo = remote.registerTool('echo', {
    description: 'echo-v1',
    inputSchema: { text: z.string() },
  }, async ({ text }) => {
    invoked.push({ version, text });
    return { content: [{ type: 'text', text: `echo-v${version}:${text}` }] };
  });
  const server = createServer((req, res) => {
    void (async () => {
      if (!transport) {
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
        connecting = remote.connect(transport);
      }
      await connecting;
      await transport.handleRequest(req, res);
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
      else res.destroy();
    });
  });
  await listenLoopback(server);
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    invoked,
    update() {
      version = 2;
      echo.update({
        description: 'echo-v2',
        paramsSchema: { text: z.string(), mode: z.string().optional() },
      });
    },
    async close() {
      await remote.close().catch(() => {});
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

test('同一会话切换 Master，工具名稳定且同名隔离，拒绝、撤销和过期时均无副作用', async t => {
  const { home, store, host, manager } = setup(t);
  const record = join(home, 'echo.txt');
  const first = store.saveMcpServer(config(record), host);
  const second = store.saveMcpServer({ ...config(join(home, 'other.txt')), name: 'fastsh' }, host);
  const session = store.createSession({ workspaceId: 'personal', permissionMode: 'standard' });
  const approvals = [];
  const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); });
  const tools = new SessionHostTools({ store, snapshots: new Snapshots(store, home), gate, mcp: manager,
    browser: { get: () => ({ supported: false }) }, publish() {} });
  let master = 'claude-code';
  const context = () => ({ sessionId: session.id, masterHarness: master, turnId: master, depth: 0 });
  const bridge = await new OrchestratorMcpServer({}, ctx => ctx.masterHarness === master, tools).start();
  t.after(() => bridge.close());
  assert.throws(() => bridge.issueSessionToken({ ...context(), depth: 1 }), { code: 40301 });
  assert.deepEqual(await tools.sharedTools({ ...context(), depth: 1 }), []);
  let token = bridge.issueSessionToken(context());
  const rpc = async (name, text) => {
    const res = await fetch(bridge.url, {
      method: 'POST', signal: AbortSignal.timeout(9000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: name ? 'tools/call' : 'tools/list',
        params: name ? { name, arguments: { text } } : {} }),
    });
    if (res.status === 401) return 401;
    const { result } = await res.json();
    assert.ok(!JSON.stringify(result).includes(secret));
    return result;
  };
  const list = async () => (await rpc()).tools.filter(item => item.name.startsWith('mcp__'));
  const items = await list();
  assert.equal(new Set(items.map(item => item.name)).size, 2);
  const target = items.find(item => /模拟 IDEA.*echo.*回显输入/u.test(item.description));
  assert.ok(target, '应返回模拟 IDEA 的 echo 工具');
  const { name, description, inputSchema } = target;
  assert.match(description, /模拟 IDEA.*echo.*回显输入/u);
  assert.deepEqual(inputSchema.required, ['text']);
  assert.equal(inputSchema.properties.text.type, 'string');
  assert.equal((await rpc('mcp__unknown', 'forbidden')).isError, true);
  assert.equal(approvals.length, 0);
  const decide = async (decision, before = () => {}) => {
    const previous = approvals.length;
    const pending = rpc(name, 'allowed');
    await eventually(() => approvals.length === previous + 1);
    const approval = approvals.at(-1);
    assert.equal(approval.riskLevel, 'L3');
    assert.equal(approval.allowSession, false);
    before();
    gate.resolve(approval.approvalId, decision);
    return pending;
  };
  assert.equal((await decide('reject')).isError, true);
  assert.equal(existsSync(record), false);
  assert.equal((await decide('allow_once', () => {
    store.updateSession(session.id, { permissionMode: 'workspace' });
  })).isError, true);
  assert.equal(existsSync(record), false);
  assert.match((await decide('allow_once')).content[0].text, /allowed/u);
  master = 'codex';
  assert.equal(await rpc(name, 'old'), 401);
  token = bridge.issueSessionToken(context());
  assert.deepEqual(await list(), items);
  assert.match((await decide('allow_once')).content[0].text, /allowed/u);
  assert.equal((await decide('allow_once', () => {
    store.toggleMcpServer(first.id, false);
    manager.configurationChanged(first.id);
  })).isError, true);
  assert.equal((await rpc(name, 'disabled')).isError, true);
  assert.equal((await list()).length, 1);
  store.deleteMcpServer(second.id);
  manager.configurationChanged(second.id);
  assert.deepEqual(await list(), []);
  bridge.revokeSessionToken(token);
  assert.equal(await rpc(name, 'revoked'), 401);
  token = bridge.issueSessionToken(context());
  bridge.tickets.get(token).expiresAt = Date.now() - 1;
  assert.equal(await rpc(name, 'expired'), 401);
  assert.equal(readFileSync(record, 'utf8'), 'allowed\nallowed\n');
  assert.equal(existsSync(join(home, 'other.txt')), false);
});

test('无会话时同步设置事件，重启自动发现，修改后续接原线程并切换引擎调用', async t => {
  const home = mkdtempSync(join(tmpdir(), 'mcp-restart-'));
  const host = createKeychain();
  let runtime = await startRuntime({ home, host, externalHarnesses: [] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const request = (suffix = '', method = 'GET', input) => fetch(runtime.config.baseUrl + '/mcp' + suffix, {
    method, signal: AbortSignal.timeout(8000), body: JSON.stringify(input),
    headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
  });
  const api = async (...args) => {
    const result = await (await request(...args)).json();
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  const events = stream(await request('/stream'));
  const input = { ...config(join(home, 'record')), riskLevel: 'L1' };
  const { id } = await api('', 'POST', input);
  for await (const event of events) if (event.type === 'mcp_servers_updated') break;
  await eventually(async () => (await api())[0]?.status === 'connected');
  const [original] = await api();
  assert.ok(original.lastSuccessAt);
  assert.equal(original.tools.length, 1);
  await runtime.close();
  await delay(10);
  const requests = [];
  const externalHarnesses = ['codex', 'claude-code'].map(id => ({
    id, name: id, capabilities: { canBeMaster: true, canInjectMcp: true, supportsResume: true,
      supportsApprovals: true, supportsStreaming: true, supportsOfficeAndBrowser: true },
    async probe() { return { id }; },
    async run(request, callbacks) {
      const server = request.mcpServers[ORCHESTRATOR_MCP_NAME];
      const client = new Client({ name: id, version: 'test' });
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
        const tool = (await client.listTools()).tools.find(item => item.name.startsWith('mcp__'));
        const result = await client.callTool({ name: tool.name, arguments: { text: id } });
        assert.match(result.content[0].text, /MCP 收到/u);
        requests.push({ id, resume: request.externalSessionId, name: tool.name });
        callbacks.bind(id + '-thread');
        callbacks.delivered?.();
        callbacks.emit('text_delta', { delta: '已回显' });
      } finally { await client.close(); }
    },
  }));
  runtime = await startRuntime({ home, host, externalHarnesses });
  const observer = new Store(home, true);
  try {
    await eventually(() => observer.mcpServer(id).status === 'connected');
    assert.notEqual(observer.mcpServer(id).lastSuccessAt, original.lastSuccessAt);
  } finally { observer.close(); }
  const app = async (path, method = 'GET', input) => {
    const result = await (await fetch(runtime.config.baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(input), signal: AbortSignal.timeout(5000),
    })).json();
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  for (const engine of externalHarnesses) await app('/harnesses/' + engine.id + '/config', 'PATCH', { executablePath: process.execPath });
  const session = await app('/sessions', 'POST', { workspaceId: 'personal', title: '连续调用' });
  const route = '/sessions/' + session.id;
  const turn = async harnessId => {
    const { turnId } = await app(route + '/messages', 'POST', { harnessId, content: '回显' });
    await eventually(async () => {
      const events = await app(route + '/events');
      const terminal = events.find(e => e.payload.turnId === turnId && ['turn_completed', 'turn_error'].includes(e.type));
      if (terminal) assert.equal(terminal.type, 'turn_completed', terminal.payload.message);
      return terminal;
    });
  };
  await turn('codex');
  await api('', 'POST', { ...input, id, name: 'fastsh' });
  await turn('codex');
  await turn('claude-code');
  assert.equal(requests[1].resume, 'codex-thread');
  assert.equal(new Set(requests.map(r => r.name)).size, 1);
  assert.equal(readFileSync(join(home, 'record'), 'utf8'), 'codex\ncodex\nclaude-code\n');
  await eventually(async () => (await api())[0].status === 'connected');
  await api('/' + id, 'PATCH', { enabled: false });
  assert.equal((await api())[0].status, 'idle');
  await api('/' + id, 'PATCH', { enabled: true });
  await eventually(async () => (await api())[0].status === 'connected');
  await api('/' + id, 'DELETE');
  assert.deepEqual(await api(), []);
});

test('第三方 Agent 等待 L3 审批时工具定义变化，旧授权被拒绝且重新审批后可调用新版', { timeout: 15_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'mcp-definition-third-party-'));
  const store = new Store(home);
  const host = createKeychain();
  const manager = new McpManager(store, host);
  const remote = await dynamicMcpServer();
  let bridge;
  t.after(async () => {
    await bridge?.close().catch(() => {});
    await manager.close();
    await remote.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  const server = store.saveMcpServer({
    name: '动态服务', transport: 'streamable-http', url: remote.url, riskLevel: 'L3', enabled: true,
  }, host);
  const session = store.createSession({ workspaceId: 'personal', permissionMode: 'standard', title: '动态工具审批' });
  const approvals = [];
  const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); }, 0);
  const snapshots = new Snapshots(store, home);
  const hostTools = new SessionHostTools({
    store, snapshots, gate, mcp: manager,
    browser: { get: () => ({ supported: false }) }, publish() {},
  });
  const context = { sessionId: session.id, masterHarness: 'codex', turnId: 'turn-dynamic', depth: 0 };
  bridge = await new OrchestratorMcpServer({}, () => true, hostTools).start();
  const token = bridge.issueSessionToken(context);
  const rpc = async (method, params) => {
    const response = await fetch(bridge.url, {
      method: 'POST', signal: AbortSignal.timeout(12_000),
      headers: {
        'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };

  const listed = await rpc('tools/list', {});
  const original = listed.tools.find(tool => tool.name.startsWith('mcp__') && tool.description.includes('echo-v1'));
  assert.ok(original);
  assert.match(original.description, /echo-v1/u);
  const pending = rpc('tools/call', { name: original.name, arguments: { text: '旧的待审批调用' } });
  await eventually(() => approvals.length === 1);
  assert.equal(approvals[0].riskLevel, 'L3');

  remote.update();
  await eventually(() => store.mcpServer(server.id).tools[0]?.description === 'echo-v2');
  gate.resolve(approvals[0].approvalId, 'allow_once');
  const rejected = await pending;
  assert.equal(rejected.isError, true);
  const failure = JSON.parse(rejected.content[0].text);
  assert.equal(failure.code, 40901);
  assert.match(failure.message, /工具定义已变化/u);
  assert.deepEqual(remote.invoked, []);

  const refreshed = await rpc('tools/list', {});
  const updated = refreshed.tools.find(tool => tool.name === original.name);
  assert.match(updated.description, /echo-v2/u);
  assert.ok(updated.inputSchema.properties.mode);
  const retry = rpc('tools/call', {
    name: updated.name, arguments: { text: '重新审批调用', mode: 'v2' },
  });
  await eventually(() => approvals.length === 2);
  assert.equal(approvals[1].riskLevel, 'L3');
  gate.resolve(approvals[1].approvalId, 'allow_once');
  const completed = await retry;
  assert.notEqual(completed.isError, true);
  assert.match(completed.content[0].text, /echo-v2:重新审批调用/u);
  assert.deepEqual(remote.invoked, [{ version: 2, text: '重新审批调用' }]);
});

test('内置 Agent 等待 L3 审批时工具定义变化，不能重放旧授权', { timeout: 15_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'mcp-definition-native-'));
  const store = new Store(home);
  const host = createKeychain();
  const manager = new McpManager(store, host);
  const remote = await dynamicMcpServer();
  const snapshots = new Snapshots(store, home);
  let agent;
  t.after(async () => {
    await agent?.close();
    await manager.close();
    await remote.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  const saved = store.saveMcpServer({
    name: '内置动态服务', transport: 'streamable-http', url: remote.url, riskLevel: 'L3', enabled: true,
  }, host);
  const session = store.createSession({ workspaceId: 'personal', permissionMode: 'standard', title: '内置动态审批' });
  const [initial] = await manager.tools(AbortSignal.timeout(6000));
  assert.ok(initial?.name.startsWith('mcp__'));
  assert.match(initial.description, /echo-v1/u);

  const { MockLanguageModelV3, simulateReadableStream } = await import('ai/test');
  const usage = { inputTokens: { total: 10 }, outputTokens: { total: 5 } };
  const toolCall = (callId, text) => ({ stream: simulateReadableStream({ chunks: [
    { type: 'tool-call', toolCallId: callId, toolName: initial.name, input: JSON.stringify({ text }) },
    { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
  ] }) });
  const textReply = id => ({ stream: simulateReadableStream({ chunks: [
    { type: 'text-start', id }, { type: 'text-delta', id, delta: '完成' }, { type: 'text-end', id },
    { type: 'finish', finishReason: { unified: 'stop' }, usage },
  ] }) });
  const model = new MockLanguageModelV3({
    doStream: [toolCall('built-in-old', '旧的待审批调用'), textReply('first'),
      toolCall('built-in-new', '重新审批调用'), textReply('second')],
  });
  const events = [];
  agent = new (await import('../src/runtime/agent-loop.ts')).AgentLoop(store, snapshots, {
    select: () => ({ id: model.modelId, provider: { apiType: 'openai-compatible' } }),
    contextWindow: () => 128_000,
    connect: () => model,
  }, (type, data) => events.push({ type, data }), manager);
  const approvals = () => events.filter(event => event.type === 'approval_required');

  agent.start(session.id, { content: '先验证旧审批' });
  await eventually(() => approvals().length === 1);
  const firstApproval = approvals()[0].data;
  assert.equal(firstApproval.toolName, initial.name);
  assert.equal(firstApproval.riskLevel, 'L3');
  remote.update();
  await eventually(() => store.mcpServer(saved.id).tools[0]?.description === 'echo-v2');
  agent.gate.resolve(firstApproval.approvalId, 'allow_once');
  await agent.waitForTurn(session.id);
  const rejected = events.find(event => event.type === 'tool_result' &&
    event.data.callId === 'built-in-old')?.data;
  assert.equal(rejected?.code, 40901);
  assert.match(rejected?.summary, /工具定义已变化/u);
  assert.deepEqual(remote.invoked, []);

  agent.start(session.id, { content: '重新审批新定义' });
  await eventually(() => approvals().length === 2);
  const secondApproval = approvals()[1].data;
  assert.equal(secondApproval.toolName, initial.name);
  agent.gate.resolve(secondApproval.approvalId, 'allow_once');
  await agent.waitForTurn(session.id);
  const completed = events.find(event => event.type === 'tool_result' &&
    event.data.callId === 'built-in-new')?.data;
  assert.equal(completed?.ok, true);
  assert.match(completed?.output?.content?.[0]?.text, /echo-v2:重新审批调用/u);
  assert.deepEqual(remote.invoked, [{ version: 2, text: '重新审批调用' }]);
});

test('并发合并、4 个连接上限、超时后保留缓存且退避，不把缓存当可用工具', async t => {
  // 观测并发峰值需要 4 条连接在超时前同时到达测试服务；窗口过短会在高负载 runner 上
  // 把“连接尚未建立”误判成“没有并发”。重试窗口拉长，避免在断言读取请求数前触发退避重连。
  const { store, host, manager } = setup(t, { timeoutMs: 1500, retryMs: 60_000 });
  let requests = 0;
  const arrivals = [];
  const methods = [];
  const server = createServer((req, res) => {
    // 回环随机端口可能收到同机其它服务的探活，只统计本测试为 7 个服务注册的唯一路径。
    if (!/^\/s[0-6]$/u.test(req.url ?? '')) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== 'POST') {
      // 本模拟服务故意不响应 initialize，仅允许 POST；外部或传输层的 GET 探活不算一次连接。
      res.writeHead(405).end();
      return;
    }
    methods.push({ method: req.method, url: req.url });
    req.resume();
    requests++;
    arrivals.push(Date.now());
  });
  await listenLoopback(server);
  t.after(() => { server.close(); server.closeAllConnections(); });
  const servers = Array.from({ length: 7 }, (_, i) => store.saveMcpServer({
    name: 'timeout-' + i, transport: 'streamable-http', url: 'http://127.0.0.1:' + server.address().port + '/s' + i,
  }, host));
  const id = servers[0].id;
  store.updateMcpDiscovery(id, 'connected', [{ name: 'old', description: '' }], null);
  assert.equal(manager.listPublicServers()[0].status, 'stale');
  const signal = AbortSignal.timeout(15_000);
  const attempts = Array.from({ length: 6 }, () => manager.tools(signal));
  assert.equal(manager.listPublicServers()[0].status, 'connecting');
  for (const tools of await Promise.all(attempts)) assert.deepEqual(tools, []);
  // 第 5 条只能在首批 1.5 秒连接超时后启动。这里不按服务端 socket close 统计，
  // 因为已中止连接的 keep-alive socket 退出时间晚于客户端并发槽释放时间。
  assert.ok(arrivals[4] - arrivals[0] >= 1000,
    `第 5 条连接启动过早：${arrivals[4] - arrivals[0]}ms，requests=${requests}`);
  assert.equal(requests, 7, JSON.stringify(methods));
  assert.deepEqual(await manager.tools(signal), []);
  assert.equal(requests, 7);
  const [failed] = manager.listPublicServers();
  assert.equal(failed.status, 'error');
  assert.match(failed.lastError, /超时/u);
  assert.equal(failed.tools[0].name, 'old');
  assert.ok(failed.lastSuccessAt);
});

test('无 listChanged 的服务失败后自动恢复，并在缓存过期后更新清单', async t => {
  const errors = [];
  const { store, host, manager } = setup(t, { retryMs: 80, cacheMs: 200, updated: () => {
    const failed = store.mcpServers().find(row => row.status === 'error');
    if (failed) errors.push(failed.lastError);
  } });
  let attempts = 0, lists = 0;
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    const { method, id } = JSON.parse(body);
    if (method === 'initialize' && ++attempts === 1) return res.writeHead(503).end(secret);
    if (!id && id !== 0) return res.writeHead(202).end();
    const result = method === 'initialize'
      ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } }
      : { tools: [{ name: 'echo_' + (++lists), inputSchema: { type: 'object' } }] };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await listenLoopback(server);
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { id } = store.saveMcpServer({ name: 'recover', transport: 'streamable-http',
    url: 'http://127.0.0.1:' + server.address().port }, host);
  manager.scheduleDiscovery();
  await eventually(() => lists >= 2 && store.mcpServer(id).tools[0]?.name !== 'echo_1');
  assert.ok(errors.length > 0 && errors.every(message => !message.includes(secret)));
  assert.equal(attempts, 2);
  assert.equal(store.mcpServer(id).status, 'connected');
});

test('IDEA classpath 与 fastsh Windows 路径从设置输入传到 stdio 子进程仍是完整参数', async t => {
  const { parseArgsText } = await import('../renderer/src/utils/mcpForm.ts');
  const { store, home, host, manager } = setup(t);
  const classpath = String.raw`C:\Program Files\JetBrains\IntelliJ IDEA\lib\a.jar;D:\工具\lib\b.jar`;
  const fastsh = String.raw`C:\Dev Tools\fastsh\server.js`;
  const expected = [['-classpath', classpath, 'com.intellij.mcp.Main'], [fastsh, '--stdio']];
  for (const [index, raw] of [`-classpath "${classpath}" com.intellij.mcp.Main`, `"${fastsh}" --stdio`].entries()) {
    const record = join(home, 'argv-' + index);
    const code = "require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)));" +
      "import('./test/fixtures/fake-mcp.mjs').then(async ({fakeMcp}) => {" +
      "const {StdioServerTransport} = await import('@modelcontextprotocol/sdk/server/stdio.js');" +
      "await fakeMcp().connect(new StdioServerTransport()); });";
    store.saveMcpServer({ name: index ? 'fastsh' : 'IDEA', transport: 'stdio', command: process.execPath,
      args: ['-e', code, '--', record, ...parseArgsText(raw)] }, host);
  }
  const tools = await manager.tools(AbortSignal.timeout(6000));
  assert.equal(tools.length, 2);
  for (const [index, tool] of tools.entries()) {
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'argv-' + index), 'utf8')), expected[index]);
    assert.match((await tool.execute({ text: 'ok' })).content[0].text, /ok/u);
  }
});
