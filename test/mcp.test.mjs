import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createKeychain } from '../electron/keychain.ts';
import { listenLoopback } from '../src/platform/loopback.ts';
import { Store } from '../src/storage/db.ts';
import { McpManager, redactMcpInput } from '../src/tools/mcp-manager.ts';
import { fakeMcp } from './fixtures/fake-mcp.mjs';

async function waitWithin(promise, label, timeoutMs = 5000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`等待${label}超时`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('MCP 审计参数隐藏驼峰凭证选项和带查询参数的地址', () => {
  const secret = 'mock-argv-credential';
  for (const args of [['--accessToken', secret], ['--endpoint=https://example.test/mcp?token=' + secret],
    ['-c', '程序 --sessionToken=' + secret]]) {
    const input = { name: secret, transport: 'stdio', command: '模拟命令', args };
    assert.ok(!JSON.stringify(redactMcpInput(input)).includes(secret));
    assert.equal(input.name, secret);
  }
});

test('MCP stdio 参数中的凭证从工具调用参数和结果中脱敏', { timeout: 12_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-mcp-')));
  const store = new Store(home);
  const host = createKeychain();
  const manager = new McpManager(store, host);
  t.after(async () => {
    await manager.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  const record = join(home, 'calls.txt');
  const args = [fileURLToPath(new URL('./fixtures/fake-mcp.mjs', import.meta.url)), record,
    '--header', 'Authorization: Bearer stdio-header-token',
    '--header=Authorization: Bearer stdio-inline-header-token',
    '--header', 'X-Api-Key: stdio-custom-header-token',
    '--auth', 'stdio-auth-token', '--bearer=stdio-bearer-token',
    'prefix AUTHORIZATION: Basic stdio-basic-token', 'prefix bEaReR stdio-standalone-token'];
  const saved = store.saveMcpServer({ name: '模拟 MCP', transport: 'stdio', command: process.execPath, args }, host);
  const [tool] = await manager.tools(AbortSignal.timeout(5000));
  const tokens = ['stdio-header-token', 'stdio-inline-header-token', 'stdio-custom-header-token', 'stdio-auth-token',
    'stdio-bearer-token', 'stdio-basic-token', 'stdio-standalone-token'];
  const input = { text: `回显 ${tokens.join(' ')}` };
  const redacted = `回显 ${tokens.map(() => '••••••••').join(' ')}`;
  assert.deepEqual(store.mcpConnection(saved, host).args, args);
  assert.deepEqual(tool.redact(input), { text: redacted });
  const result = await tool.execute(input);
  assert.equal(result.content[0].text, `MCP 收到：${redacted}`);
  assert.equal(readFileSync(record, 'utf8'), `${input.text}\n`);

  const updated = await manager.upsertAndMaybeTest({
    id: saved.id, name: '已停用的模拟 MCP', transport: 'stdio', command: process.execPath, enabled: false,
  });
  assert.equal(updated.server.id, saved.id);
  assert.equal(updated.server.enabled, false);
  assert.deepEqual([updated.tested, updated.testOk, updated.tools, updated.testError], [false, null, [], null]);
  assert.deepEqual(store.mcpConnection(store.mcpServer(saved.id), host).args, args);
  assert.deepEqual(manager.listPublicServers().map(server => server.id), [saved.id]);
  assert.throws(() => tool.execute(input), { code: 40901 });
});

test('MCP 配置工具被取消时终止在途连接测试', { timeout: 7000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-mcp-abort-')));
  const store = new Store(home);
  const manager = new McpManager(store, createKeychain());
  const requested = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = createServer((req, res) => {
    if (req.method !== 'POST') return res.writeHead(404).end();
    req.resume();
    res.once('close', closed.resolve);
    requested.resolve();
  });
  t.after(async () => {
    const done = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await done;
    await manager.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  await listenLoopback(server);
  const controller = new AbortController();
  const pending = manager.upsertAndMaybeTest({
    name: '取消连接测试', transport: 'streamable-http', url: `http://127.0.0.1:${server.address().port}/mcp`,
  }, true, controller.signal);
  const result = assert.rejects(pending, { name: 'AbortError' });
  await requested.promise;
  controller.abort();
  await result;
  await closed.promise;
});

for (const type of ['streamable-http', 'sse']) {
  test(`MCP ${type} 携带认证头、复用连接并在关闭时清理`, { timeout: 12_000 }, async t => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-mcp-')));
    const store = new Store(home);
    const host = createKeychain();
    const manager = new McpManager(store, host);
    const seenMeta = [];
    const remote = fakeMcp({ onCall: extra => { seenMeta.push(extra._meta); } });
    const started = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    remote.registerTool('wait', { description: '等待中止' }, async ({ signal }) => {
      started.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      cancelled.resolve();
      return { content: [] };
    });
    const secret = 'Bearer local-mcp-token';
    let transport;
    let deleteRequests = 0;
    const endpoint = type === 'sse' ? '/sse' : '/mcp';
    const server = createServer((req, res) => {
      const route = async () => {
        if (req.headers.authorization !== secret) return res.writeHead(401).end();
        if (type === 'sse') {
          if (req.method === 'GET' && req.url === endpoint) {
            transport = new SSEServerTransport('/messages', res);
            await remote.connect(transport);
          } else if (transport && req.method === 'POST' && req.url?.startsWith('/messages?sessionId=')) {
            await transport.handlePostMessage(req, res);
          } else res.writeHead(404).end();
          return;
        }
        if (req.url !== endpoint) return res.writeHead(404).end();
        if (!transport) {
          transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
          await remote.connect(transport);
        }
        if (req.method === 'DELETE') deleteRequests++;
        await transport.handleRequest(req, res);
      };
      void route().catch(() => {
        if (res.headersSent) res.destroy();
        else res.writeHead(500).end();
      });
    });
    t.after(async () => {
      await manager.close();
      await remote.close();
      const done = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await done;
      store.close();
      rmSync(home, { recursive: true, force: true });
    });
    await listenLoopback(server);
    const saved = store.saveMcpServer({ name: '本机连接', transport: type, url: `http://127.0.0.1:${server.address().port}${endpoint}`,
      riskLevel: 'L2', headers: { Authorization: secret } }, host);
    const tested = await manager.connectAndListTools(saved);
    assert.deepEqual(tested, { ok: true, tools: [{ name: 'echo', description: '回显输入' }, { name: 'wait', description: '等待中止' }], error: null });
    assert.deepEqual(await manager.connectAndListTools(store.mcpServer(saved.id)), tested);
    assert.equal(store.mcpServer(saved.id).status, 'connected');
    const [tool] = await manager.tools(AbortSignal.timeout(5000), {
      sessionId: 'private-session', workspaceRoot: 'D:\\private-workspace',
    });
    assert.equal(tool.riskLevel, 'L2');
    const response = await tool.execute({ text: '联调' });
    assert.equal(response.content[0].text, 'MCP 收到：联调');
    assert.equal(seenMeta[0], undefined);
    remote.registerTool('added', { description: '动态工具' }, async () => ({ content: [{ type: 'text', text: 'new' }] }));
    const until = Date.now() + 5000;
    while (!store.mcpServer(saved.id).tools.some(t => t.name === 'added') && Date.now() < until) await delay(25);
    assert.ok(store.mcpServer(saved.id).tools.some(t => t.name === 'added'), '无需再访问设置或新建会话，自动处理 list_changed');
    const dynamic = (await manager.tools(AbortSignal.timeout(5000))).find(t => t.rawName === 'added');
    assert.equal((await dynamic.execute({})).content[0].text, 'new');
    const controller = new AbortController();
    const waiting = (await manager.tools(controller.signal)).find(t => t.rawName === 'wait');
    const pending = waiting.execute({});
    await waitWithin(started.promise, '等待工具开始');
    controller.abort();
    await assert.rejects(waitWithin(pending, '取消工具调用'), { name: 'AbortError' });
    await waitWithin(cancelled.promise, '服务端收到取消');
    const connection = manager.connections.get(saved.id);
    assert.ok(connection, '关闭前应保留已建立的 MCP 连接');
    const transportClose = connection.transport.close.bind(connection.transport);
    let transportClosed = false;
    connection.transport.close = async () => {
      await transportClose();
      transportClosed = true;
    };
    await waitWithin(manager.close(), '关闭 MCP 管理器');
    assert.equal(connection.controller.signal.aborted, true);
    assert.equal(manager.connections.has(saved.id), false);
    assert.equal(transportClosed, true);
    if (type === 'streamable-http') assert.equal(deleteRequests, 1);
  });
}
