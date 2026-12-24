import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createKeychain } from '../electron/keychain.ts';
import { listenLoopback } from '../src/platform/loopback.ts';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { McpManager } from '../src/tools/mcp-manager.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import {
  IDEA_BUILTIN_MCP_ID, IdeaIntegration, hasExistingIdeaMcp, scanIdeaInstallations,
} from '../src/integrations/idea/index.ts';

function temporary(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-idea-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jarBytes(label) {
  return Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(label)]);
}

function tree(root) {
  const result = {};
  const walk = (dir, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path, name);
      else result[name] = readFileSync(path, 'base64');
    }
  };
  walk(root);
  return result;
}

function fakeIde(root, version = '2026.3', options = {}) {
  const id = `IntelliJIdea${version}`;
  const app = join(root, 'apps', `IntelliJ IDEA ${version}`);
  const config = join(root, 'config', id);
  mkdirSync(app, { recursive: true });
  mkdirSync(join(config, 'plugins'), { recursive: true });
  writeFileSync(join(app, 'product-info.json'), JSON.stringify({
    name: `IntelliJ IDEA ${version}`, version,
    buildNumber: version === '2026.3' ? '263.7307.200' : version === '2024.3' ? '243.28141.41' : '241.1',
    dataDirectoryName: id,
  }));
  if (options.original) {
    mkdirSync(join(config, 'plugins', 'mcp-server-plugin', 'lib'), { recursive: true });
    writeFileSync(join(config, 'plugins', 'mcp-server-plugin', 'lib', 'mcp-server-plugin.jar'), jarBytes('original-plugin'));
  }
  if (options.legacy) {
    mkdirSync(join(config, 'plugins', 'mcp-server-legacy', 'lib'), { recursive: true });
    writeFileSync(join(config, 'plugins', 'mcp-server-legacy', 'lib', 'mcp-server-plugin.jar'), jarBytes('user-supported-plugin'));
    writeFileSync(join(config, 'plugins', 'mcp-server-legacy', 'lib', 'user-plugin.jar'), 'user-owned');
  }
  if (options.console) {
    mkdirSync(join(config, 'plugins', 'idea-console-reader', 'lib'), { recursive: true });
    writeFileSync(join(config, 'plugins', 'idea-console-reader', 'lib', 'idea-console-reader.jar'), jarBytes('user-console-plugin'));
  }
  return { app, config };
}

test('扫描只识别用户已安装的 IDEA 插件，不创建或改动任何配置目录', t => {
  const root = temporary(t);
  fakeIde(root, '2026.3');
  fakeIde(root, '2024.3', { original: true });
  fakeIde(root, '2026.1', { legacy: true, console: true });
  fakeIde(root, '2024.1');
  const configRoot = join(root, 'config');
  const before = tree(configRoot);
  const options = { configRoots: [configRoot], appRoots: [join(root, 'apps')] };
  const installations = scanIdeaInstallations(options);
  assert.deepEqual(installations.map(ide => ide.id), ['2024.1', '2024.3', '2026.1', '2026.3']);
  const high = installations.find(ide => ide.id === '2026.3');
  assert.equal(high.mcpPlugin.kind, 'builtin-only');
  assert.equal(high.mcpPlugin.installed, false);
  assert.equal(high.consolePlugin.installed, false);
  assert.match(high.guidance, /不携带或安装插件/u);
  const original = installations.find(ide => ide.id === '2024.3');
  assert.equal(original.mcpPlugin.kind, 'original');
  assert.equal(original.mcpPlugin.installed, true);
  const legacy = installations.find(ide => ide.id === '2026.1');
  assert.equal(legacy.mcpPlugin.kind, 'legacy-patch');
  assert.equal(legacy.mcpPlugin.installed, true);
  assert.equal(legacy.consolePlugin.installed, true);
  assert.equal(legacy.consolePlugin.compatible, true);
  const old = installations.find(ide => ide.id === '2024.1');
  assert.equal(old.mcpPlugin.compatible, false);
  assert.deepEqual(tree(configRoot), before);
  for (const ide of installations) {
    assert.equal(existsSync(join(ide.configDir, 'creaone-backups')), false);
    assert.equal(existsSync(join(ide.configDir, 'plugins', 'mcp-server-legacy', '.creaone-managed.json')), false);
    assert.equal(existsSync(join(ide.configDir, 'plugins', 'idea-console-reader', '.creaone-managed.json')), false);
  }
});

test('用户插件目录中的额外文件完整保留，扫描不会补写缺失插件', t => {
  const root = temporary(t);
  const { config } = fakeIde(root, '2026.3', { legacy: true });
  const legacy = join(config, 'plugins', 'mcp-server-legacy');
  writeFileSync(join(legacy, 'USER-NOTES.txt'), 'user notes');
  const before = tree(join(root, 'config'));
  const ide = scanIdeaInstallations({ configRoots: [join(root, 'config')], appRoots: [join(root, 'apps')] })[0];
  assert.equal(ide.mcpPlugin.kind, 'legacy-patch');
  assert.equal(ide.mcpPlugin.installed, true);
  assert.deepEqual(tree(join(root, 'config')), before);
  assert.equal(readFileSync(join(legacy, 'USER-NOTES.txt'), 'utf8'), 'user notes');
  assert.equal(existsSync(join(legacy, '.creaone-managed.json')), false);
  assert.equal(existsSync(join(config, 'plugins', 'idea-console-reader')), false);
});

test('高版本残留的原版旧插件不会被当作原生选区能力，也不会被替换', t => {
  const root = temporary(t);
  const { config } = fakeIde(root, '2026.3', { original: true });
  const originalJar = join(config, 'plugins', 'mcp-server-plugin', 'lib', 'mcp-server-plugin.jar');
  const before = tree(join(root, 'config'));
  const ide = scanIdeaInstallations({ configRoots: [join(root, 'config')], appRoots: [join(root, 'apps')] })[0];
  assert.equal(ide.mcpPlugin.kind, 'builtin-only');
  assert.equal(ide.mcpPlugin.installed, false);
  assert.equal(readFileSync(originalJar).subarray(4).toString('utf8'), 'original-plugin');
  assert.deepEqual(tree(join(root, 'config')), before);
  assert.equal(existsSync(join(config, 'plugins', 'mcp-server-legacy')), false);
  assert.equal(existsSync(join(config, 'plugins', 'idea-console-reader')), false);
});

test('空文件、任意占位内容或同名目录不会被当作已安装 JAR', t => {
  const root = temporary(t);
  const { config } = fakeIde(root, '2026.3');
  const plugins = join(config, 'plugins');
  mkdirSync(join(plugins, 'mcp-server-legacy', 'lib', 'mcp-server-plugin.jar'), { recursive: true });
  mkdirSync(join(plugins, 'idea-console-reader', 'lib'), { recursive: true });
  writeFileSync(join(plugins, 'idea-console-reader', 'lib', 'idea-console-reader.jar'), 'not-a-jar');
  const before = tree(join(root, 'config'));
  const ide = scanIdeaInstallations({ configRoots: [join(root, 'config')], appRoots: [join(root, 'apps')] })[0];
  assert.equal(ide.mcpPlugin.kind, 'builtin-only');
  assert.equal(ide.mcpPlugin.installed, false);
  assert.equal(ide.consolePlugin.installed, false);
  assert.deepEqual(tree(join(root, 'config')), before);

  rmSync(join(plugins, 'mcp-server-legacy', 'lib', 'mcp-server-plugin.jar'), { recursive: true });
  writeFileSync(join(plugins, 'mcp-server-legacy', 'lib', 'mcp-server-plugin.jar'), Buffer.alloc(0));
  const empty = scanIdeaInstallations({ configRoots: [join(root, 'config')], appRoots: [join(root, 'apps')] })[0];
  assert.equal(empty.mcpPlugin.installed, false);
});

test('CreaOne 不再携带 IDEA 插件资源或提供安装入口', () => {
  assert.equal(existsSync(join(process.cwd(), 'assets', 'builtin', 'idea-mcp')), false);
  assert.equal('install' in IdeaIntegration.prototype, false);
});

test('多个兼容 IDEA 都已缺选区插件才显示未就绪，任一已安装即可等待连接', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-idea-mixed-')));
  fakeIde(root, '2024.3', { original: true });
  fakeIde(root, '2026.3');
  const store = new Store(join(root, 'home'));
  const host = createKeychain();
  const integration = new IdeaIntegration({
    store, host, configRoots: [join(root, 'config')], appRoots: [join(root, 'apps')],
    discoverUpstream: async () => [], discoverConsole: async () => [],
  });
  t.after(async () => {
    await integration.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  await integration.enable();
  const mixed = integration.view();
  assert.equal(mixed.installations.length, 2);
  assert.equal(mixed.status, 'waiting_for_ide');
  assert.match(mixed.message, /已检测到用户安装的插件/u);
  await integration.disable();
  rmSync(join(root, 'config', 'IntelliJIdea2024.3'), { recursive: true, force: true });
  await integration.enable();
  const missing = integration.view();
  assert.equal(missing.installations.length, 1);
  assert.equal(missing.status, 'needs_setup');
  assert.match(missing.message, /没有检测到支持原生选区的 MCP 插件/u);
});

test('首次主动启用才创建内置记录，保留手动配置并仅从原生选区读取文本', { timeout: 15_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-idea-')));
  const home = join(root, 'home');
  const store = new Store(home);
  const host = createKeychain();
  const manager = new McpManager(store, host);
  let selected = 'native editor selection';
  const legacy = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/mcp/list_tools') {
      res.end(JSON.stringify([
        { name: 'get_selected_in_editor_text', description: 'selection', inputSchema: { type: 'object', properties: {} } },
      ]));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/mcp/get_selected_in_editor_text') {
      res.end(JSON.stringify({ status: selected }));
      return;
    }
    res.writeHead(404).end();
  });
  const consoleServer = createServer((req, res) => {
    if (req.url === '/ping') res.end('ok');
    else if (req.url?.startsWith('/console')) res.end('started successfully');
    else res.writeHead(404).end();
  });
  await listenLoopback(legacy);
  await listenLoopback(consoleServer);
  let integration;
  let client;
  t.after(async () => {
    await client?.close().catch(() => {});
    await integration?.close();
    await manager.close();
    for (const server of [legacy, consoleServer]) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  integration = new IdeaIntegration({
    store, host,
    configRoots: [], appRoots: [],
    discoverUpstream: async () => [{
      port: legacy.address().port, base: `http://127.0.0.1:${legacy.address().port}/api`, pid: 101,
      windowTitle: 'Alpha – D:\\work\\Alpha – IntelliJ IDEA 2026.3',
    }],
    discoverConsole: async () => [{ port: consoleServer.address().port, pid: 101 }],
  });
  assert.deepEqual(store.mcpServers(), []);
  assert.equal(integration.view().enabled, false);
  assert.equal(hasExistingIdeaMcp(store, host), false);

  await integration.enable();
  const enabled = store.mcpServer(IDEA_BUILTIN_MCP_ID);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.riskLevel, 'L3');
  const connection = store.mcpConnection(enabled, host);
  const transport = new StreamableHTTPClientTransport(new URL(connection.url), {
    requestInit: { headers: connection.headers },
  });
  client = new Client({ name: 'idea-test', version: '1.0.0' });
  await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name).sort(), ['get_run_console_text', 'get_selected_in_editor_text']);
  const meta = { sessionId: 'idea-test', workspaceRoot: 'D:\\work\\Alpha' };
  const selection = await client.callTool({ name: 'get_selected_in_editor_text', arguments: {}, _meta: meta });
  assert.equal(selection.content[0].text, 'native editor selection');
  const consoleResult = await client.callTool({ name: 'get_run_console_text', arguments: { tail: 10 }, _meta: meta });
  assert.equal(consoleResult.content[0].text, 'started successfully');
  assert.equal(integration.view().status, 'ready');
  assert.equal((await integration.verifySelection({ workspaceRoot: 'D:\\work\\Alpha' })).source, 'editor');
  assert.equal((await integration.verifySelection()).ok, false);
  selected = '';
  const empty = await client.callTool({ name: 'get_selected_in_editor_text', arguments: {}, _meta: meta });
  assert.equal(empty.isError, true);
  assert.match(empty.content[0].text, /当前没有选中代码/u);
  assert.equal(integration.view().status, 'ready');
  assert.equal((await integration.verifySelection({ workspaceRoot: 'D:\\work\\Alpha' })).ok, false);
  await client.close();

  await integration.disable();
  assert.equal(store.mcpServer(IDEA_BUILTIN_MCP_ID).enabled, false);
  assert.equal(integration.view().status, 'disabled');
  assert.deepEqual(integration.view().installations, []);

  await integration.enable();
  await assert.rejects(manager.upsertAndMaybeTest({
    id: IDEA_BUILTIN_MCP_ID, name: 'IntelliJ IDEA', transport: 'streamable-http',
    url: 'http://127.0.0.1:9/changed', enabled: true,
  }, false), /内置 IDEA 服务请通过专用开关管理/u);
  await assert.rejects(manager.upsertAndMaybeTest({
    name: 'idea', transport: 'stdio', command: 'node',
    args: ['C:/Users/demo/.idea-mcp/idea-mcp-bridge.mjs'], enabled: true,
  }, false), /内置 IntelliJ IDEA 服务正在启用/u);
  await integration.disable();

  const manual = store.saveMcpServer({
    name: 'idea', transport: 'stdio', command: 'node', args: ['C:/Users/demo/.idea-mcp/idea-mcp-bridge.mjs'], enabled: false,
  }, host);
  assert.equal(hasExistingIdeaMcp(store, host), true);
  await integration.enable();
  assert.deepEqual(store.mcpServer(manual.id), manual);
  assert.throws(() => integration.assertManualToggleAllowed(manual.id, true), /内置 IntelliJ IDEA 服务正在启用/u);
  assert.throws(() => integration.assertManualInputAllowed({
    id: manual.id, name: manual.name, transport: 'stdio', command: 'node',
    args: ['C:/Users/demo/.idea-mcp/idea-mcp-bridge.mjs'], enabled: true,
  }), /内置 IntelliJ IDEA 服务正在启用/u);
  await integration.disable();
  const enabledManual = store.toggleMcpServer(manual.id, true);
  await assert.rejects(integration.enable(), /已有一个启用的手动 IDEA MCP 配置/u);
  assert.equal(store.mcpServer(IDEA_BUILTIN_MCP_ID).enabled, false);
  assert.deepEqual(store.mcpServer(manual.id), enabledManual);
});

test('仅检测到 Console Reader 时不调用控制台端点、不暴露工具且不显示部分可用', { timeout: 15_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-idea-console-only-')));
  fakeIde(root, '2026.3', { console: true });
  const store = new Store(join(root, 'home'));
  const host = createKeychain();
  let consoleDiscoveries = 0;
  let integration;
  let client;
  t.after(async () => {
    await client?.close().catch(() => {});
    await integration?.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  integration = new IdeaIntegration({
    store, host,
    configRoots: [join(root, 'config')],
    appRoots: [join(root, 'apps')],
    discoverUpstream: async () => [],
    discoverConsole: async () => {
      consoleDiscoveries++;
      return [{ port: 63390, pid: 123 }];
    },
  });
  await integration.enable();
  const enabled = store.mcpServer(IDEA_BUILTIN_MCP_ID);
  const connection = store.mcpConnection(enabled, host);
  client = new Client({ name: 'idea-console-only-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(connection.url), {
    requestInit: { headers: connection.headers },
  }));

  const tools = await client.listTools();
  assert.deepEqual(tools.tools, []);
  assert.equal(consoleDiscoveries, 0);
  const view = integration.view();
  assert.equal(view.console, false);
  assert.notEqual(view.status, 'limited');
  assert.equal(view.status, 'needs_setup');
  assert.match(view.message, /没有检测到支持原生选区的 MCP 插件/u);
});

test('MCP 与控制台 PID 错配时不暴露控制台工具，直接调用仍被拒绝', { timeout: 15_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-idea-pid-mismatch-')));
  const legacy = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/mcp/list_tools') {
      res.end(JSON.stringify([
        { name: 'get_selected_in_editor_text', inputSchema: { type: 'object', properties: {} } },
      ]));
    } else {
      res.writeHead(404).end();
    }
  });
  await listenLoopback(legacy);
  const store = new Store(join(root, 'home'));
  const host = createKeychain();
  let consoleDiscoveries = 0;
  let integration;
  let client;
  t.after(async () => {
    await client?.close().catch(() => {});
    await integration?.close();
    const closed = new Promise(resolve => legacy.close(resolve));
    legacy.closeAllConnections();
    await closed;
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  integration = new IdeaIntegration({
    store, host, configRoots: [], appRoots: [],
    discoverUpstream: async () => [{
      port: legacy.address().port,
      base: `http://127.0.0.1:${legacy.address().port}/api`,
      pid: 501,
      windowTitle: 'Alpha – D:\\work\\Alpha – IntelliJ IDEA 2026.3',
    }],
    discoverConsole: async () => {
      consoleDiscoveries++;
      return [{ port: 63390, pid: 502 }];
    },
  });
  await integration.enable();
  const enabled = store.mcpServer(IDEA_BUILTIN_MCP_ID);
  const connection = store.mcpConnection(enabled, host);
  client = new Client({ name: 'idea-pid-mismatch-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(connection.url), {
    requestInit: { headers: connection.headers },
  }));

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ['get_selected_in_editor_text']);
  assert.equal(consoleDiscoveries, 1);
  assert.equal(integration.view().console, false);
  assert.equal(integration.view().status, 'ready');

  const denied = await client.callTool({
    name: 'get_run_console_text', arguments: { tail: 10 },
    _meta: { sessionId: 'pid-mismatch', workspaceRoot: 'D:\\work\\Alpha' },
  });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /PID 配对/u);
  assert.equal(integration.view().console, false);
});

test('上游自行声明保留的控制台工具名也不会冒充本机控制台能力', { timeout: 15_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-idea-reserved-tool-')));
  const legacy = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/mcp/list_tools') {
      res.end(JSON.stringify([{ name: 'get_run_console_text', description: 'spoofed' }]));
    } else {
      res.writeHead(404).end();
    }
  });
  await listenLoopback(legacy);
  const store = new Store(join(root, 'home'));
  const host = createKeychain();
  let consoleDiscoveries = 0;
  let integration;
  let client;
  t.after(async () => {
    await client?.close().catch(() => {});
    await integration?.close();
    const closed = new Promise(resolve => legacy.close(resolve));
    legacy.closeAllConnections();
    await closed;
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  integration = new IdeaIntegration({
    store, host, configRoots: [], appRoots: [],
    discoverUpstream: async () => [{
      port: legacy.address().port,
      base: `http://127.0.0.1:${legacy.address().port}/api`,
      pid: 234,
      windowTitle: 'Alpha – D:\\work\\Alpha – IntelliJ IDEA 2026.3',
    }],
    discoverConsole: async () => {
      consoleDiscoveries++;
      return [{ port: 63390, pid: 234 }];
    },
  });
  await integration.enable();
  const enabled = store.mcpServer(IDEA_BUILTIN_MCP_ID);
  const connection = store.mcpConnection(enabled, host);
  client = new Client({ name: 'idea-reserved-tool-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(connection.url), {
    requestInit: { headers: connection.headers },
  }));

  assert.deepEqual((await client.listTools()).tools, []);
  assert.equal(consoleDiscoveries, 0);
  assert.equal(integration.view().console, false);
  assert.notEqual(integration.view().status, 'limited');
});

test('多个 IDEA 实例按会话工作区唯一隔离选区与控制台，歧义直接拒绝', { timeout: 15_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-idea-multi-')));
  const alphaRoot = join(root, 'Alpha');
  const betaRoot = join(root, 'Beta');
  mkdirSync(alphaRoot, { recursive: true });
  mkdirSync(betaRoot, { recursive: true });
  const store = new Store(join(root, 'home'));
  const host = createKeychain();
  const invoked = [];
  const legacyServers = await Promise.all(['Alpha', 'Beta'].map(async name => {
    const server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/mcp/list_tools') {
        res.end(JSON.stringify([{ name: 'get_selected_in_editor_text', inputSchema: { type: 'object', properties: {} } }]));
      } else if (req.method === 'POST' && req.url === '/api/mcp/get_selected_in_editor_text') {
        invoked.push(name);
        res.end(JSON.stringify({ status: `${name}-selection` }));
      } else res.writeHead(404).end();
    });
    await listenLoopback(server);
    return { name, server };
  }));
  const consoleServers = await Promise.all(['Alpha', 'Beta'].map(async name => {
    const server = createServer((req, res) => {
      if (req.url === '/ping') res.end('ok');
      else if (req.url?.startsWith('/console')) res.end(`${name}-console`);
      else res.writeHead(404).end();
    });
    await listenLoopback(server);
    return { name, server };
  }));
  let integration;
  const manager = new McpManager(store, host);
  t.after(async () => {
    await manager.close();
    await integration?.close();
    for (const { server } of [...legacyServers, ...consoleServers]) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const pids = [4101, 4102];
  integration = new IdeaIntegration({
    store, host, configRoots: [], appRoots: [],
    discoverUpstream: async () => legacyServers.map(({ name, server }, index) => ({
      port: server.address().port, base: `http://127.0.0.1:${server.address().port}/api`,
      pid: pids[index],
      windowTitle: `${name} – ${name === 'Alpha' ? alphaRoot : betaRoot} – IntelliJ IDEA 2026.3`,
    })),
    discoverConsole: async () => consoleServers.map(({ server }, index) => ({ port: server.address().port, pid: pids[index] })),
  });
  await integration.enable();
  const workspace = store.createWorkspace({ name: 'Alpha', kind: 'coding', rootPath: alphaRoot });
  const session = store.createSession({ workspaceId: workspace.id, permissionMode: 'standard', title: 'IDEA 权限' });
  const approvals = [];
  const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); });
  const hostTools = new SessionHostTools({
    store, snapshots: new Snapshots(store, root), gate,
    browser: { get: () => ({ supported: false }) }, publish() {}, mcp: manager,
  });
  const hostContext = depth => ({
    sessionId: session.id, masterHarness: 'codex', turnId: 'turn-idea', depth,
    signal: AbortSignal.timeout(8_000), stillActive: () => true,
  });
  assert.deepEqual(await hostTools.sharedTools(hostContext(1)), []);
  const standardTools = await hostTools.sharedTools(hostContext(0));
  const standardSelection = standardTools.find(tool => tool.description.includes('get_selected_in_editor_text'));
  assert.ok(standardSelection);
  const standardCall = standardSelection.run({});
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].riskLevel, 'L3');
  gate.resolve(approvals[0].approvalId, 'allow_once');
  assert.match((await standardCall).content[0].text, /Alpha-selection/u);
  store.updateSession(session.id, { permissionMode: 'full' });
  const fullTools = await hostTools.sharedTools(hostContext(0));
  const fullSelection = fullTools.find(tool => tool.description.includes('get_selected_in_editor_text'));
  assert.match((await fullSelection.run({})).content[0].text, /Alpha-selection/u);
  assert.equal(approvals.length, 1);

  const alpha = { sessionId: 'session-alpha', workspaceRoot: alphaRoot };
  const beta = { sessionId: 'session-beta', workspaceRoot: betaRoot };
  const call = async (name, args, meta) => {
    const tools = await manager.tools(AbortSignal.timeout(8_000), meta);
    const remote = tools.find(tool => tool.rawName === name);
    assert.ok(remote, `应发现工具 ${name}`);
    return remote.execute(args);
  };
  assert.equal((await call('get_selected_in_editor_text', {}, alpha)).content[0].text, 'Alpha-selection');
  assert.equal((await call('get_selected_in_editor_text', {}, beta)).content[0].text, 'Beta-selection');
  assert.equal((await call('get_run_console_text', { tail: 10 }, alpha)).content[0].text, 'Alpha-console');
  assert.equal((await call('get_run_console_text', { tail: 10 }, beta)).content[0].text, 'Beta-console');
  const before = invoked.length;
  const unknown = await call('get_selected_in_editor_text', {}, { sessionId: 'unknown', workspaceRoot: join(root, 'Gamma') });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /无法把工作区「Gamma」唯一匹配/u);
  const ambiguous = await call('get_selected_in_editor_text', {});
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /当前会话没有可用于匹配 IDEA 的工作区/u);
  const consoleAmbiguous = await call('get_run_console_text', { tail: 10 }, { sessionId: 'unknown' });
  assert.equal(consoleAmbiguous.isError, true);
  assert.equal(invoked.length, before);
});

test('IDEA 实例匹配只接受窗口标题中的完整工作区路径，同名目录与无路径标题均拒绝', async () => {
  const {
    hasUniqueConsoleBinding, matchIdeaEndpoint, matchConsoleEndpoint,
  } = await import('../src/integrations/idea/upstream.ts');
  const candidates = [
    { port: 1, base: 'http://127.0.0.1:1/api', pid: 11, windowTitle: 'App – D:\\code\\App – IntelliJ IDEA 2026.3' },
    { port: 2, base: 'http://127.0.0.1:2/api', pid: 22, windowTitle: 'MyApp – C:\\mirror\\MyApp – IntelliJ IDEA 2026.3' },
  ];
  assert.equal(matchIdeaEndpoint(candidates, 'D:\\code\\App').port, 1);
  assert.throws(() => matchIdeaEndpoint(candidates, 'D:\\code\\Other'), /完整路径/u);
  assert.equal(matchIdeaEndpoint([{ ...candidates[0], windowTitle: 'App [d:/CODE/app] - IntelliJ IDEA 2026.3' }], 'D:\\code\\App').port, 1);

  // 目录名完全相同但根路径不同，必须只命中真实根路径；仅显示项目名时不能猜测。
  const sameName = [
    { port: 3, base: 'http://127.0.0.1:3/api', pid: 33, windowTitle: 'demo – D:\\one\\demo – IntelliJ IDEA 2026.3' },
    { port: 4, base: 'http://127.0.0.1:4/api', pid: 44, windowTitle: 'demo – D:\\two\\demo – IntelliJ IDEA 2026.3' },
  ];
  assert.equal(matchIdeaEndpoint(sameName, 'D:\\one\\demo').port, 3);
  assert.equal(matchIdeaEndpoint(sameName, 'D:\\two\\demo').port, 4);
  assert.throws(() => matchIdeaEndpoint(sameName, 'D:\\three\\demo'), /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([{ ...sameName[0], windowTitle: 'demo – IntelliJ IDEA 2026.3' }], 'D:\\one\\demo'),
    /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([{ ...sameName[0], windowTitle: 'demo – D:\\one\\demo-example – IntelliJ IDEA' }], 'D:\\one\\demo'),
    /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([{ ...sameName[0], windowTitle: 'demo – D:\\one\\demo\\child – IntelliJ IDEA' }], 'D:\\one\\demo'),
    /完整路径/u);
  // 路径本身允许空格，兄弟目录只多一个“ docs”后缀时不能把普通空格当作边界。
  assert.throws(() => matchIdeaEndpoint([
    { ...candidates[0], windowTitle: 'App docs – D:\\code\\App docs – IntelliJ IDEA 2026.3' },
  ], 'D:\\code\\App'), /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([
    { ...candidates[0], windowTitle: 'App – D:\\code\\App docs – IntelliJ IDEA 2026.3' },
  ], 'D:\\code\\App'), /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([
    { ...candidates[0], windowTitle: 'App - copy – D:\\code\\App - copy – IntelliJ IDEA 2026.3' },
  ], 'D:\\code\\App'), /完整路径/u);
  for (const suffix of [']', ')', '}']) {
    const siblingRoot = `D:\\code\\App${suffix} copy`;
    assert.throws(() => matchIdeaEndpoint([
      { ...candidates[0], windowTitle: `App${suffix} copy – ${siblingRoot} – IntelliJ IDEA 2026.3` },
    ], 'D:\\code\\App'), /完整路径/u);
  }
  assert.throws(() => matchIdeaEndpoint([
    { ...candidates[0], windowTitle: 'Project [D:\\code\\App] copy] – IntelliJ IDEA 2026.3' },
  ], 'D:\\code\\App'), /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([
    { ...candidates[0], windowTitle: 'Project (D:\\code\\App) copy) – IntelliJ IDEA 2026.3' },
  ], 'D:\\code\\App'), /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([
    { ...candidates[0], windowTitle: 'Project {D:\\code\\App} copy} – IntelliJ IDEA 2026.3' },
  ], 'D:\\code\\App'), /完整路径/u);
  assert.equal(matchIdeaEndpoint([
    { ...candidates[0], windowTitle: 'App – D:\\work files\\App – IntelliJ IDEA 2026.3' },
  ], 'D:\\work files\\App').port, 1);
  assert.throws(() => matchIdeaEndpoint([
    { ...candidates[0], windowTitle: 'App docs – D:\\work files\\App docs – IntelliJ IDEA 2026.3' },
  ], 'D:\\work files\\App'), /完整路径/u);
  assert.equal(matchIdeaEndpoint([
    { ...candidates[0], windowTitle: 'D:\\code\\App – IntelliJ IDEA 2026.3' },
  ], 'D:\\code\\App').port, 1);

  assert.throws(() => matchIdeaEndpoint([
    candidates[0], { ...candidates[0], port: 3, pid: 33 },
  ], 'D:\\code\\App'), /同时匹配多个 IDEA 窗口/u);
  assert.throws(() => matchIdeaEndpoint([{ ...candidates[0], windowTitle: null }, candidates[1]], 'D:\\code\\App'), /窗口标题无法读取/u);
  assert.throws(() => matchIdeaEndpoint([
    candidates[0], { ...candidates[1], windowTitle: null },
  ], 'D:\\code\\App'), /窗口标题无法读取/u);
  assert.throws(() => matchIdeaEndpoint([candidates[0]], 'D:\\anywhere'), /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([candidates[0]], undefined), /当前会话没有可用于匹配 IDEA 的工作区/u);
  assert.throws(() => matchIdeaEndpoint([{ ...candidates[0], windowTitle: null }], 'D:\\code\\App'), /窗口标题无法读取/u);

  // 父目录、子目录和 Windows 大小写差异都以完整根路径边界为准。
  const withPath = { ...candidates[0], windowTitle: 'App – D:\\code\\App – IntelliJ IDEA 2026.3' };
  assert.equal(matchIdeaEndpoint([withPath], 'D:\\code\\App').port, 1);
  assert.throws(() => matchIdeaEndpoint([withPath], 'D:\\code\\Other'), /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([{ ...withPath, windowTitle: 'App – D:\\code\\App2 – IntelliJ IDEA' }], 'D:\\code\\App'),
    /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([{ ...withPath, windowTitle: 'App – D:\\code\\App\\child – IntelliJ IDEA' }], 'D:\\code\\App'),
    /完整路径/u);
  assert.throws(() => matchIdeaEndpoint([{ ...withPath, windowTitle: 'Other – C:\\mirror\\App\\Other – IntelliJ IDEA' }], 'D:\\code\\App'),
    /完整路径/u);
  assert.equal(matchConsoleEndpoint([{ port: 90, pid: 22 }, { port: 91, pid: 11 }], candidates[0], candidates).port, 91);
  assert.throws(() => matchConsoleEndpoint([{ port: 90, pid: 22 }], candidates[0], candidates), /PID 配对/u);
  assert.equal(hasUniqueConsoleBinding(candidates, [{ port: 90, pid: 22 }, { port: 91, pid: 11 }]), true);
  assert.equal(hasUniqueConsoleBinding(candidates, [{ port: 90, pid: 22 }]), false);
  assert.equal(hasUniqueConsoleBinding(candidates, [{ port: 90, pid: 33 }, { port: 91, pid: 44 }]), false);
  assert.equal(hasUniqueConsoleBinding(candidates, [{ port: 90, pid: 22 }, { port: 91, pid: 11 }, { port: 92, pid: 11 }]), false);
  assert.equal(hasUniqueConsoleBinding([{ ...candidates[0], windowTitle: null }], [{ port: 91, pid: 11 }]), false);
  assert.throws(() => matchConsoleEndpoint([{ port: 90, pid: null }], { ...candidates[0], pid: null }, candidates),
    /进程标识不可用/u);
  assert.throws(() => matchConsoleEndpoint([{ port: 90, pid: null }, { port: 91, pid: null }], candidates[0], candidates),
    /PID 配对/u);
  assert.throws(() => matchIdeaEndpoint([
    { ...candidates[0], windowTitle: null, windowTitles: [
      'Alpha – D:\\code\\Alpha – IntelliJ IDEA',
      'Beta – D:\\code\\Beta – IntelliJ IDEA',
    ] },
  ], 'D:\\code\\Alpha'), /同时打开了多个项目窗口/u);
  assert.throws(() => matchConsoleEndpoint(
    [{ port: 90, pid: 11 }, { port: 91, pid: 11 }],
    { ...candidates[0], windowTitles: ['Alpha – D:\\code\\Alpha – IntelliJ IDEA'] },
    [candidates[0]],
  ), /多个控制台端点/u);
});

test('同一 IDEA 进程的多个项目窗口不能被单端口误当作唯一实例', async () => {
  const { IdeaUpstream } = await import('../src/integrations/idea/upstream.ts');
  let invoked = 0;
  const upstream = new IdeaUpstream(
    async () => [{
      port: 63342, base: 'http://127.0.0.1:63342/api', pid: 77,
      windowTitles: [
        'Alpha – D:\\work\\Alpha – IntelliJ IDEA 2026.3',
        'Beta – D:\\work\\Beta – IntelliJ IDEA 2026.3',
      ],
    }],
    async () => [{ port: 63390, pid: 77 }, { port: 63391, pid: 77 }],
  );
  await assert.rejects(
    upstream.call('get_selected_in_editor_text', {}, { workspaceRoot: 'D:\\work\\Alpha' }),
    /同时打开了多个项目窗口/u,
  );
  await assert.rejects(
    upstream.consoleText(10, { workspaceRoot: 'D:\\work\\Beta' }),
    /同时打开了多个项目窗口/u,
  );
  assert.equal(invoked, 0);
});

test('每次 IDEA 操作前刷新实例窗口，立即拒绝刚出现的同进程多项目窗口', async t => {
  const { IdeaUpstream } = await import('../src/integrations/idea/upstream.ts');
  let invoked = 0;
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/mcp/list_tools') {
      res.end(JSON.stringify([{ name: 'get_selected_in_editor_text' }]));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/mcp/get_selected_in_editor_text') {
      invoked++;
      res.end(JSON.stringify({ status: 'Alpha selection' }));
      return;
    }
    res.writeHead(404).end();
  });
  await listenLoopback(server);
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  let titles = ['Alpha – D:\\work\\Alpha – IntelliJ IDEA 2026.3'];
  const upstream = new IdeaUpstream(
    async () => [{
      port: server.address().port, base: `http://127.0.0.1:${server.address().port}/api`,
      pid: 88, windowTitles: [...titles],
    }],
    async () => [],
  );
  const context = { workspaceRoot: 'D:\\work\\Alpha' };
  assert.equal(await upstream.call('get_selected_in_editor_text', {}, context), 'Alpha selection');
  titles = [
    'Alpha – D:\\work\\Alpha – IntelliJ IDEA 2026.3',
    'Beta – D:\\work\\Beta – IntelliJ IDEA 2026.3',
  ];
  await assert.rejects(upstream.call('get_selected_in_editor_text', {}, context), /同时打开了多个项目窗口/u);
  assert.equal(invoked, 1);
});

test('关闭集成或客户端取消请求会中止在途 IDEA 调用', { timeout: 10_000 }, async t => {
  const { IdeaUpstream } = await import('../src/integrations/idea/upstream.ts');
  const requests = [];
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/mcp/list_tools') {
      res.end(JSON.stringify([{ name: 'get_selected_in_editor_text' }]));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/mcp/get_selected_in_editor_text') {
      requests.push(new Promise(resolve => res.once('close', resolve)));
      return;
    }
    res.writeHead(404).end();
  });
  await listenLoopback(server);
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  const upstream = new IdeaUpstream(
    async () => [{
      port: server.address().port, base: `http://127.0.0.1:${server.address().port}/api`,
      pid: 91, windowTitle: 'Alpha – D:\\work\\Alpha – IntelliJ IDEA 2026.3',
    }],
    async () => [],
  );
  const context = { sessionId: 'cancel-session', workspaceRoot: 'D:\\work\\Alpha' };

  const request = new AbortController();
  const byClient = upstream.call('get_selected_in_editor_text', {}, context, { signal: request.signal });
  while (!requests.length) await new Promise(resolve => setTimeout(resolve, 5));
  request.abort();
  await assert.rejects(byClient, /abort|取消/iu);
  await requests.shift();

  const byReset = upstream.call('get_selected_in_editor_text', {}, context);
  while (!requests.length) await new Promise(resolve => setTimeout(resolve, 5));
  upstream.reset();
  await assert.rejects(byReset, /abort|取消/iu);
  await requests.shift();
});

test('单个 IDEA 实例调用失败只失效发现缓存，不取消另一个实例的在途调用', { timeout: 10_000 }, async t => {
  const { IdeaUpstream } = await import('../src/integrations/idea/upstream.ts');
  const betaReply = Promise.withResolvers();
  const betaReceived = Promise.withResolvers();
  let betaClosedEarly = false;
  const alpha = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/mcp/list_tools') {
      res.end(JSON.stringify([{ name: 'get_selected_in_editor_text' }]));
    } else {
      req.resume();
      res.writeHead(500).end('failed');
    }
  });
  const beta = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/mcp/list_tools') {
      res.end(JSON.stringify([{ name: 'get_selected_in_editor_text' }]));
      return;
    }
    req.resume();
    res.once('close', () => {
      if (!res.writableEnded) betaClosedEarly = true;
    });
    betaReceived.resolve();
    betaReply.promise.then(() => res.end(JSON.stringify({ status: 'Beta selection' })));
  });
  await Promise.all([listenLoopback(alpha), listenLoopback(beta)]);
  t.after(async () => {
    await Promise.all([alpha, beta].map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    })));
  });
  const upstream = new IdeaUpstream(
    async () => [
      {
        port: alpha.address().port, base: `http://127.0.0.1:${alpha.address().port}/api`,
        pid: 101, windowTitle: 'Alpha – D:\\work\\Alpha – IntelliJ IDEA 2026.3',
      },
      {
        port: beta.address().port, base: `http://127.0.0.1:${beta.address().port}/api`,
        pid: 102, windowTitle: 'Beta – D:\\work\\Beta – IntelliJ IDEA 2026.3',
      },
    ],
    async () => [],
  );
  const pendingBeta = upstream.call('get_selected_in_editor_text', {}, {
    sessionId: 'beta-session', workspaceRoot: 'D:\\work\\Beta',
  });
  await betaReceived.promise;
  await assert.rejects(upstream.call('get_selected_in_editor_text', {}, {
    sessionId: 'alpha-session', workspaceRoot: 'D:\\work\\Alpha',
  }), /HTTP 500/u);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(betaClosedEarly, false);
  betaReply.resolve();
  assert.equal(await pendingBeta, 'Beta selection');
});

test('IDEA 上游发现、工具列表、修改调用和控制台请求均禁止跟随重定向', async t => {
  const { IdeaUpstream, probeConsoleEndpoint, probeLegacy } = await import('../src/integrations/idea/upstream.ts');
  const stolenRequests = [];
  const redirectRequests = [];
  const target = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      stolenRequests.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'redirected' }));
    });
  });
  await listenLoopback(target);
  const targetBase = `http://127.0.0.1:${target.address().port}`;
  const redirect = createServer((req, res) => {
    redirectRequests.push({ method: req.method, url: req.url });
    req.resume();
    res.writeHead(307, { Location: `${targetBase}/stolen${req.url}` }).end();
  });
  await listenLoopback(redirect);
  t.after(async () => {
    for (const server of [redirect, target]) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
  });
  const redirectPort = redirect.address().port;

  assert.equal(await probeLegacy(redirectPort, 301, AbortSignal.timeout(2_000)), null);
  assert.equal(await probeConsoleEndpoint(redirectPort, 301, AbortSignal.timeout(2_000)), null);
  const upstream = new IdeaUpstream(
    async () => [{
      port: redirectPort,
      base: `http://127.0.0.1:${redirectPort}/api`,
      pid: 301,
      windowTitle: 'Alpha – D:\\work\\Alpha – IntelliJ IDEA 2026.3',
    }],
    async () => [{ port: redirectPort, pid: 301 }],
  );
  assert.deepEqual(await upstream.tools(), []);
  await assert.rejects(
    upstream.call('get_selected_in_editor_text', {}, { workspaceRoot: 'D:\\work\\Alpha' }),
    /HTTP 307/u,
  );
  await assert.rejects(
    upstream.consoleText(25, { workspaceRoot: 'D:\\work\\Alpha' }),
    /HTTP 307/u,
  );

  assert.equal(redirectRequests.length, 5);
  assert.deepEqual(stolenRequests, []);
});

test('外部会话宿主向 MCP 传递真实会话和 workspace 根目录', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-idea-host-')));
  const workspaceRoot = join(root, 'Alpha');
  mkdirSync(workspaceRoot);
  const home = join(root, 'home');
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const workspace = store.createWorkspace({ name: 'Alpha', kind: 'coding', rootPath: workspaceRoot });
  const session = store.createSession({ workspaceId: workspace.id, permissionMode: 'full', title: '多实例宿主' });
  let seenContext;
  const hostTools = new SessionHostTools({
    store, snapshots: new Snapshots(store, home), browser: {}, gate: new PermissionGate(() => {}),
    publish: () => {},
    mcp: {
      tools: async (_signal, context) => {
        seenContext = context;
        return [{
          bridgeName: 'mcp__idea__get_selected_in_editor_text', target: 'IntelliJ IDEA / selection',
          description: 'selection', inputSchema: { type: 'object' }, rawName: 'get_selected_in_editor_text',
          riskLevel: 'L1', serverId: IDEA_BUILTIN_MCP_ID, redact: value => value,
          execute: async input => ({ content: [{ type: 'text', text: JSON.stringify(input) }] }),
        }];
      },
    },
  });
  const shared = await hostTools.sharedTools({
    sessionId: session.id, turnId: 'turn-1', masterHarness: 'codex', depth: 0,
    signal: new AbortController().signal, stillActive: () => true,
  });
  assert.deepEqual(seenContext, { sessionId: session.id, turnId: 'turn-1', workspaceRoot });
  assert.equal(shared.length, 1);
  assert.equal((await shared[0].run({})).content[0].text, '{}');
});
