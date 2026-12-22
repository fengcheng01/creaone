// npm run build 后以 Electron 运行。仅使用临时数据库和回环 HTTP，不访问真实钥匙串。
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, BrowserWindow, ipcMain } from 'electron';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { randomUUID } from 'node:crypto';
import { listenLoopback } from '../electron/dist/src/platform/loopback.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { fakeMcp } from '../test/fixtures/fake-mcp.mjs';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-mcp-ui-')));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});
const host = { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() };
const remote = fakeMcp();
const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true });
const release = Promise.withResolvers();
const http = createServer(async (req, res) => {
  await release.promise;
  await transport.handleRequest(req, res);
});
let runtime, win;
async function waitFor(text) {
  const deadline = Date.now() + 7000;
  let latest;
  while (Date.now() < deadline) {
    latest = await win.webContents.executeJavaScript('document.body.innerText');
    if (latest.includes(text)) return latest;
    await delay(50);
  }
  assert.fail('未看到 ' + text + '\n' + latest?.slice(-500));
}

void app.whenReady().then(async () => {
  await remote.connect(transport);
  await listenLoopback(http);
  const store = new Store(home);
  const { id } = store.saveMcpServer({
    name: 'UI 回显服务', transport: 'streamable-http', url: 'http://127.0.0.1:' + http.address().port + '/mcp',
  }, host);
  store.updateMcpDiscovery(id, 'connected', [{ name: 'cached', description: '上次缓存' }], null);
  store.close();
  runtime = await startRuntime({ host, home, externalHarnesses: [], islandBridgePath: null });
  ipcMain.handle('creaone:runtime', () => runtime.config);
  ipcMain.handle('creaone:window-theme', () => undefined);
  for (const key of ['update-state', 'update-check-result', 'update-rollback', 'workbench-window-state']) {
    ipcMain.handle('creaone:' + key, () => null);
  }
  ipcMain.handle('creaone:platform', () => ({ platform: process.platform, version: app.getVersion() }));
  ipcMain.handle('creaone:update-workbench-ready', () => false);
  for (const key of ['approval-notifications', 'task-notifications', 'notification-status']) {
    ipcMain.handle('creaone:' + key, () => ({ enabled: false }));
  }
  win = new BrowserWindow({ show: false, width: 1180, height: 840, webPreferences: {
    preload: resolve('electron/dist/electron/preload.cjs'), backgroundThrottling: false, contextIsolation: true, sandbox: true,
  } });
  await win.loadFile(resolve('renderer/dist/index.html'));
  await waitFor('设置');
  await win.webContents.executeJavaScript('document.querySelector("[aria-label=设置], [title=打开设置中心]").click()');
  await waitFor('MCP 服务');
  await win.webContents.executeJavaScript('[...document.querySelectorAll(".modal-nav button")].find(el => el.innerText.includes("MCP")).click()');
  const loading = await waitFor('缓存 1 个工具');
  assert.ok(loading.includes('连接中') && loading.includes('支持 CreaOne MCP 共享'));
  release.resolve();
  await waitFor('发现 1 个工具');
  remote.registerTool('late', { description: '新增' }, async () => ({ content: [] }));
  assert.ok((await waitFor('发现 2 个工具')).includes('已连接'));
  await win.webContents.executeJavaScript('document.querySelector(".ext-card [role=switch]").click()');
  await waitFor('未启用');
  console.log('Electron MCP 设置验证通过');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  release.resolve();
  win?.destroy();
  await runtime?.close();
  await remote.close();
  http.close();
  http.closeAllConnections();
  try { rmSync(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); }
  finally { app.exit(process.exitCode ?? 0); }
});
