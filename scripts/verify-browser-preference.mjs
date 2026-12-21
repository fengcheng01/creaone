import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { createBrowserHost } from '../electron/dist/electron/browser-host.js';
import { createKeychain } from '../electron/dist/electron/keychain.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-browser-preference-ui-')));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});
const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));

async function waitUntil(check, message) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await delay(40);
  }
  throw new Error(message);
}

let runtime;
let win;
let browser;
let exitCode = 1;
const watchdog = setTimeout(() => app.exit(124), 40000);
void app.whenReady().then(async () => {
  try {
    const db = new Store(home);
    let first;
    let second;
    try {
      const workspaceId = db.workspaces()[0].id;
      first = db.createSession({ workspaceId, title: '浏览器偏好会话甲' });
      second = db.createSession({ workspaceId, title: '浏览器偏好会话乙' });
      db.patchUpdateConfig({ autoCheckOnStartup: false });
    } finally {
      db.close();
    }
    browser = createBrowserHost();
    runtime = await startRuntime({ host: { ...createKeychain(), browser }, home, externalHarnesses: [], islandBridgePath: null });
    ipcMain.handle('creaone:runtime', () => runtime.config);
    ipcMain.handle('creaone:platform', () => ({ platform: process.platform, version: app.getVersion() }));
    for (const name of ['window-theme', 'workbench-window-state', 'update-state', 'update-check-result', 'update-workbench-ready', 'update-rollback']) {
      ipcMain.handle('creaone:' + name, () => null);
    }
    for (const name of ['approval-notifications', 'task-notifications', 'notification-status']) {
      ipcMain.handle('creaone:' + name, () => ({ enabled: false }));
    }
    const setWindow = async () => {
      win = new BrowserWindow({ show: false, width: 1320, height: 850, webPreferences: {
        preload: resolve('electron/dist/electron/preload.cjs'), contextIsolation: true, sandbox: true,
        backgroundThrottling: false,
      } });
      await win.loadFile(resolve('renderer/dist/index.html'));
    };
    const evalPage = code => win.webContents.executeJavaScript(code);
    const select = async name => {
      const expression = `Array.from(document.querySelectorAll('.session-item')).find(item => item.textContent.includes(${JSON.stringify(name)}))`;
      await waitUntil(() => evalPage(`Boolean(${expression})`), '会话列表未出现：' + name);
      await evalPage(`(${expression}).click()`);
      const panel = 'button[aria-label="切换工作面板"]';
      await waitUntil(() => evalPage(`Boolean(document.querySelector(${JSON.stringify(panel)}))`), '工作面板入口未出现');
      await evalPage(`document.querySelector(${JSON.stringify(panel + '[aria-expanded="false"]')})?.click()`);
      const tab = `Array.from(document.querySelectorAll('.right-tab')).find(button => button.title.startsWith('浏览器'))`;
      await waitUntil(() => evalPage(`Boolean(${tab})`), '浏览器页签未出现');
      await evalPage(`(${tab}).click()`);
      await waitUntil(() => evalPage("Boolean(document.querySelector('.browser-preference-toggle input:not(:disabled)'))"), '开关不可用');
    };
    const state = () => evalPage("document.querySelector('.browser-preference-toggle input')?.checked");
    const change = () => evalPage("document.querySelector('.browser-preference-toggle input').click()");
    const sessions = async () => {
      const { token, baseUrl } = runtime.config;
      const result = await (await fetch(baseUrl + '/sessions', { headers: { Authorization: 'Bearer ' + token } })).json();
      assert.equal(result.code, 0, result.message);
      return result.data;
    };
    const saved = async id => Boolean((await sessions()).find(item => item.id === id)?.preferWorkBrowser);

    await setWindow();
    await select(first.title);
    assert.equal(await state(), false);
    await change();
    await waitUntil(async () => await state() === true && await saved(first.id), '启用未保存');
    await select(second.title);
    assert.equal(await state(), false);
    assert.equal(await saved(second.id), false);
    await select(first.title);
    assert.equal(await state(), true);
    win.destroy();
    await runtime.close();
    await browser.close();
    browser = createBrowserHost();
    runtime = await startRuntime({ host: { ...createKeychain(), browser }, home, externalHarnesses: [], islandBridgePath: null });
    await setWindow();
    await select(first.title);
    assert.equal(await state(), true);
    await change();
    await waitUntil(async () => await state() === false && !(await saved(first.id)), '关闭未保存');
    console.log('工作浏览器偏好：真实 Electron 输入、会话隔离、Runtime 与窗口重启后保留、关闭保存均通过');
    exitCode = 0;
  } catch (error) {
    console.error(error);
  } finally {
    clearTimeout(watchdog);
    if (win && !win.isDestroyed()) win.destroy();
    await runtime?.close();
    await browser?.close();
    rmSync(home, { recursive: true, force: true });
    app.exit(exitCode);
  }
});
