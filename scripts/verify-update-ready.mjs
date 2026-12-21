/**
 * 真实 Electron 更新就绪回执回归：
 * 1) 页面能加载但工作台连接本地 Runtime 失败时，不得向主进程回执更新就绪；
 * 2) 会话列表已出现但首个会话的历史接口失败时不得回执；恢复接口后切换会话、
 *    当前会话历史加载成功要补发就绪回执；
 * 3) Runtime 在线、首屏历史与会话加载完成并真正渲染出可用工作台后，才回执一次；
 * 4) 空工作区（没有任何会话）单独放行，直接回执。
 * macOS 替换脚本只在收到该回执后清理旧版备份，未收到时超时回滚。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain, session } from 'electron';
import { createKeychain } from '../electron/dist/electron/keychain.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-update-ready-')));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});

const sleep = ms => new Promise(done => setTimeout(done, ms));
const waitUntil = async (check, message, timeoutMs = 10000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await sleep(40);
  }
  throw new Error(message);
};

function seed() {
  const db = new Store(home);
  try {
    const workspaceId = db.workspaces()[0].id;
    const first = db.createSession({ workspaceId, title: '更新就绪回归会话' });
    db.append(first.id, 'user', 'user_message', { turnId: 'ready-base', content: '更新就绪回归提问' });
    db.append(first.id, 'assistant', 'assistant_message', { turnId: 'ready-base', content: '更新就绪回归回答' });
    const second = db.createSession({ workspaceId, title: '更新就绪回归第二会话' });
    db.append(second.id, 'user', 'user_message', { turnId: 'ready-second', content: '第二会话提问' });
    db.append(second.id, 'assistant', 'assistant_message', { turnId: 'ready-second', content: '第二会话回答' });
    db.patchUpdateConfig({ autoCheckOnStartup: false });
    return { first: first.id, second: second.id };
  } finally {
    db.close();
  }
}

let runtime;
let emptyRuntime;
const emptyHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-update-ready-empty-')));
let servedConfig = null;
let currentWindow = null;
const acknowledgements = [];

async function openWorkbench() {
  const win = new BrowserWindow({
    show: false,
    width: 1120,
    height: 760,
    useContentSize: true,
    webPreferences: {
      preload: resolve('electron/dist/electron/preload.cjs'),
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  currentWindow = win;
  await win.loadFile(resolve('renderer/dist/index.html'));
  return win;
}

void app.whenReady().then(async () => {
  try {
    seed();
    runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [], islandBridgePath: null });
    const emptyDb = new Store(emptyHome);
    try {
      emptyDb.patchUpdateConfig({ autoCheckOnStartup: false });
    } finally {
      emptyDb.close();
    }
    emptyRuntime = await startRuntime({
      host: createKeychain(), home: emptyHome, externalHarnesses: [], islandBridgePath: null,
    });

    ipcMain.handle('creaone:runtime', () => servedConfig);
    ipcMain.handle('creaone:window-theme', () => undefined);
    ipcMain.handle('creaone:platform', () => ({ platform: process.platform, version: app.getVersion() }));
    ipcMain.handle('creaone:update-state', () => null);
    ipcMain.handle('creaone:update-workbench-ready', async () => {
      // 回执到达时立即读取工作台 DOM，确认 React 确实已渲染出可用界面。
      const dom = currentWindow && !currentWindow.isDestroyed()
        ? await currentWindow.webContents
            .executeJavaScript(`({
              sessions: document.querySelectorAll('.session-item').length,
              rootChildren: document.getElementById('root')?.childElementCount ?? 0
            })`)
            .catch(() => null)
        : null;
      acknowledgements.push({ dom });
      return true;
    });
    for (const key of ['approval-notifications', 'task-notifications', 'notification-status']) {
      ipcMain.handle('creaone:' + key, () => ({ enabled: false }));
    }

    // 场景 1：页面加载成功，但本地 Runtime 不可达（工作台启动失败）。
    servedConfig = { ...runtime.config, baseUrl: 'http://127.0.0.1:9' };
    const failed = await openWorkbench();
    const evalFailed = code => failed.webContents.executeJavaScript(code);
    await waitUntil(
      () => evalFailed(`Boolean(document.querySelector('.runtime-pill .status-dot.offline'))`),
      '页面加载后未进入 Runtime 离线状态'
    );
    await sleep(800);
    assert.equal(acknowledgements.length, 0, '工作台启动失败时不得回执更新就绪');
    failed.destroy();

    // 场景 2：会话列表加载成功，但首个会话的历史接口失败：不得回执；
    // 恢复接口后在同一窗口切换会话、当前会话历史加载成功，应补发就绪回执。
    servedConfig = runtime.config;
    session.defaultSession.webRequest.onBeforeRequest(
      { urls: ['http://*/*'] },
      (details, callback) => callback({ cancel: /\/sessions\/[^/]+\/history(?:\?|$)/u.test(details.url) })
    );
    const historyFailed = await openWorkbench();
    const evalHistoryFailed = code => historyFailed.webContents.executeJavaScript(code);
    await waitUntil(
      () => evalHistoryFailed(`document.querySelectorAll('.session-item').length >= 2`),
      '历史失败场景会话列表未渲染'
    );
    await sleep(1200);
    assert.equal(acknowledgements.length, 0, '首屏历史加载失败时不得回执更新就绪');
    // 恢复历史接口，切换到另一个会话：该会话历史加载成功应补发就绪回执。
    session.defaultSession.webRequest.onBeforeRequest(null);
    const switchedTitle = await evalHistoryFailed(`(() => {
      const target = Array.from(document.querySelectorAll('.session-item')).find(el => !el.classList.contains('active'));
      target?.click();
      return target?.textContent || '';
    })()`);
    assert.ok(switchedTitle.includes('更新就绪回归'), '未能切换到另一个会话');
    const switchedAnswer = switchedTitle.includes('第二会话') ? '第二会话回答' : '更新就绪回归回答';
    await waitUntil(
      () => evalHistoryFailed(`document.body.innerText.includes(${JSON.stringify(switchedAnswer)})`),
      '切换会话后历史正文未显示'
    );
    await waitUntil(() => acknowledgements.length === 1, '切换会话恢复历史后未补发就绪回执', 8000);
    assert.ok(acknowledgements[0].dom && acknowledgements[0].dom.sessions >= 2, '补发回执时工作台尚未渲染');
    await sleep(400);
    assert.equal(acknowledgements.length, 1, '补发就绪回执应只发出一次');
    historyFailed.destroy();

    // 场景 3：Runtime 在线，首屏历史与会话加载完成并渲染出可用界面后才回执。
    const ready = await openWorkbench();
    const evalReady = code => ready.webContents.executeJavaScript(code);
    await waitUntil(
      () => evalReady(`document.querySelectorAll('.session-item').length >= 2`),
      '就绪场景会话列表未渲染'
    );
    await waitUntil(() => acknowledgements.length === 2, '工作台就绪后未回执更新就绪', 8000);
    assert.ok(acknowledgements[1].dom, '回执时无法读取工作台 DOM');
    assert.ok(acknowledgements[1].dom.sessions >= 2, '回执时工作台尚未渲染出会话列表');
    await sleep(400);
    assert.equal(acknowledgements.length, 2, '更新就绪回执应只发出一次');
    ready.destroy();

    // 场景 4：空工作区没有会话，也不需要等待历史加载，直接放行回执。
    servedConfig = emptyRuntime.config;
    const empty = await openWorkbench();
    const evalEmpty = code => empty.webContents.executeJavaScript(code);
    await waitUntil(() => evalEmpty(`Boolean(document.querySelector('.runtime-pill .status-dot:not(.offline):not(.connecting)'))`), '空工作区 Runtime 未在线');
    await waitUntil(() => acknowledgements.length === 3, '空工作区未回执更新就绪', 8000);
    assert.ok(acknowledgements[2].dom, '空工作区回执时无法读取工作台 DOM');
    assert.equal(acknowledgements[2].dom.sessions, 0);
    assert.ok(acknowledgements[2].dom.rootChildren > 0, '空工作区回执时 React 尚未渲染');
    empty.destroy();

    console.log('PASS 更新就绪回执回归通过：启动失败与首屏历史失败不回执，切换会话恢复历史后补发，正常会话与空工作区正确回执');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    currentWindow?.destroy();
    await runtime?.close();
    await emptyRuntime?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(emptyHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    app.exit(process.exitCode ?? 0);
  }
});
setTimeout(() => {
  console.error('FAIL 超时未完成');
  app.exit(1);
}, 60000).unref();
