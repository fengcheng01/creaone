import { measureArtifacts, seedArtifacts, verifyArtifacts } from './artifact-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain } from 'electron';
import { createKeychain } from '../electron/dist/electron/keychain.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';

const home = mkdtempSync(join(tmpdir(), 'creaone-history-'));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});
const artifacts = process.argv.includes('--artifacts');
const sizes = [500, 2000, 10000];

function seed() {
  const db = new Store(home);
  const workspaceId = db.workspaces()[0].id;
  try {
    const sessionId = db.transaction(() => {
      if (artifacts) return seedArtifacts(db, workspaceId);
      for (const size of [...sizes, 5]) {
        const { id } = db.createSession({ workspaceId, title: '历史测试-' + size });
        for (let i = 1; i <= size / 5; i++) {
          const turnId = id + '-' + i;
          db.append(id, 'user', 'user_message', { turnId, content: '检查第 ' + i + ' 项的输入校验和错误处理。' });
          db.append(id, 'system', 'turn_started', { turnId, scene: 'coding', harnessId: 'creaone-native', modelId: 'test' });
          db.append(id, 'assistant', 'reasoning_delta', { turnId, delta: '核对边界条件和已有测试。' });
          db.append(id, 'assistant', 'assistant_message', { turnId,
            content: '**核对完成**\n\n- 验证空输入和重复提交。\n- 检查异常恢复。\n\n结果-' + size + '-' + i });
          db.append(id, 'system', 'turn_completed', { turnId, finishReason: 'stop' });
        }
      }
    });
    db.patchUpdateConfig({ autoCheckOnStartup: false });
    return sessionId;
  } finally {
    db.close();
  }
}

// 在打包后的渲染页面中执行，以侧栏点击到末条 Markdown 可见后的第二帧计时。
async function measure(size) {
  const frame = () => new Promise(resolveFrame => requestAnimationFrame(resolveFrame));
  const wait = async check => {
    const start = performance.now();
    while (!check()) {
      if (performance.now() - start > 45000) throw new Error('会话未就绪 ' + size + ' ' + document.body.innerText.slice(-200));
      await frame();
    }
  };
  const ready = n => document.querySelector('.chat-scroll .msg-assistant:last-of-type') &&
    document.querySelector('.chat-scroll')?.textContent.includes('结果-' + n + '-' + (n / 5));
  const select = async n => {
    const title = [...document.querySelectorAll('.session-title')].find(el => el.textContent.trim() === '历史测试-' + n);
    if (!title) throw new Error('找不到基准会话 ' + n);
    const start = performance.now();
    title.click();
    await wait(() => ready(n));
    await frame();
    await frame();
    return Math.round(performance.now() - start);
  };
  await wait(() => ready(5));
  const loads = [await select(size)];
  for (let i = 0; i < 2; i++) {
    await select(5);
    loads.push(await select(size));
  }
  const scroller = document.querySelector('.chat-scroll');
  await new Promise(done => setTimeout(done, 350));
  const gap = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  const intervals = [];
  let last = await frame();
  for (let i = 0; i < 80; i++) {
    scroller.scrollTop += i < 40 ? -90 : 90;
    const next = await frame();
    intervals.push(next - last);
    last = next;
  }
  intervals.sort((a, b) => a - b);
  return {
    size, openMs: loads[0], switchMs: loads.slice(1), gap,
    rows: scroller.querySelectorAll('.msg-row').length,
    nodes: scroller.querySelectorAll('*').length,
    p95FrameMs: +intervals[75].toFixed(1), maxFrameMs: +intervals.at(-1).toFixed(1),
  };
}

async function verifyPaging() {
  const scroller = document.querySelector('.chat-scroll');
  const frames = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  const wait = async test => {
    const start = performance.now();
    while (!test()) {
      if (performance.now() - start > 4000) throw new Error('历史翻页未就绪 ' + scroller.innerText.slice(0, 100));
      await frames();
    }
  };
  let maxShift = 0;
  for (let i = 1; i <= 4; i++) {
    scroller.scrollTop = 0;
    const block = scroller.querySelector('.history-block');
    await wait(() => block.childElementCount > 0);
    await frames();
    const top = block.getBoundingClientRect().top;
    scroller.querySelector('.history-earlier').click();
    await wait(() => scroller.querySelectorAll('.history-block').length === i + 1);
    await frames();
    maxShift = Math.max(maxShift, Math.abs(block.getBoundingClientRect().top - top));
    const marker = '结果-10000-' + (2000 - i * 24);
    if (!block.previousElementSibling?.textContent.includes(marker)) throw new Error('分页顺序错误 ' + marker);
  }
  scroller.scrollTop = scroller.clientHeight * 2;
  await wait(() => document.querySelector('.history-top'));
  document.querySelector('.history-top').click();
  await wait(() => scroller.scrollTop < 1 && scroller.textContent.includes('结果-10000-1881'));
  if (scroller.querySelectorAll('.history-block').length !== 5) throw new Error('回到顶部不应自动加载历史');
  const firstPage = scroller.querySelector('.history-block');
  firstPage.querySelector('.trace-summary').click();
  await wait(() => firstPage.querySelector('.reasoning-text'));
  const latest = document.querySelector('.history-latest');
  latest.click();
  await wait(() => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2 &&
    scroller.querySelectorAll('.msg-row').length <= 96);
  await wait(() => firstPage.childElementCount === 0);
  const last = scroller.textContent.includes('结果-10000-2000');
  await wait(() => !document.querySelector('.history-jumps'));
  document.querySelector('.message-find').click();
  await wait(() => document.querySelector('.message-finder[open] input'));
  const input = document.querySelector('.message-finder input');
  const marker = '结果-10000-1881';
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, marker);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await wait(() => document.querySelector('.message-results button')?.textContent.includes(marker));
  document.querySelector('.message-results button').click();
  await wait(() => scroller.querySelector('.msg-row:focus')?.textContent.includes(marker) &&
    scroller.querySelectorAll('.msg-row').length <= 96);
  if (!scroller.querySelector('.msg-row:focus .reasoning-text')) throw new Error('回收后未恢复展开的活动');
  const target = scroller.querySelector('.msg-row:focus').getBoundingClientRect();
  const viewport = scroller.getBoundingClientRect();
  if (target.top < viewport.top || target.top >= viewport.bottom) throw new Error('查找后未跳到离屏消息');
  return { maxShift, last, rows: scroller.querySelectorAll('.msg-row').length };
}

let runtime, win;
void app.whenReady().then(async () => {
  const sessionId = seed();
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [], islandBridgePath: null });
  ipcMain.handle('creaone:runtime', () => runtime.config);
  ipcMain.handle('creaone:platform', () => ({ platform: process.platform, version: app.getVersion() }));
  ipcMain.handle('creaone:update-workbench-ready', () => false);
  win = new BrowserWindow({ width: 1280, height: 800, useContentSize: true, webPreferences: {
    preload: resolve('electron/dist/electron/preload.cjs'), backgroundThrottling: false, contextIsolation: true, sandbox: true,
  } });
  const web = win.webContents;
  web.debugger.attach();
  console.log(process.platform, process.arch, process.versions.electron);
  if (artifacts) {
    await win.loadFile(resolve('renderer/dist/index.html'));
    const result = await web.executeJavaScript('(' + measureArtifacts.toString() + ')()');
    await web.debugger.sendCommand('HeapProfiler.collectGarbage');
    const { usedSize } = await web.debugger.sendCommand('Runtime.getHeapUsage');
    let initialBytes = 0;
    for (const endpoint of ['history', 'snapshots', 'tasks', 'checkpoints']) {
      const response = await fetch(runtime.config.baseUrl + '/sessions/' + sessionId + '/' + endpoint + '?view=compact',
        { headers: { Authorization: 'Bearer ' + runtime.config.token } });
      assert.ok(response.ok);
      initialBytes += (await response.arrayBuffer()).byteLength;
    }
    console.log(JSON.stringify({ ...result, initialBytes, heapMiB: +(usedSize / 1048576).toFixed(1) }));
    assert.ok(initialBytes < 64 * 1024, '大块正文不应随会话首页传输');
    assert.equal(result.lines, 160);
    assert.equal(result.cells, 1440);
    await web.executeJavaScript('(' + verifyArtifacts.toString() + ')()');
    return;
  }
  for (const size of sizes) {
    await win.loadFile(resolve('renderer/dist/index.html'));
    const result = await web.executeJavaScript('(' + measure.toString() + ')(' + size + ')');
    await web.debugger.sendCommand('HeapProfiler.collectGarbage');
    const { usedSize } = await web.debugger.sendCommand('Runtime.getHeapUsage');
    console.log(JSON.stringify({ ...result, heapMiB: +(usedSize / 1048576).toFixed(1) }));
    assert.ok(result.rows > 0 && Math.abs(result.gap) <= 2, '打开会话后应定位最新消息');
    assert.equal(result.rows, 48, '初始仅渲染最近 24 轮');
  }
  const paging = await web.executeJavaScript('(' + verifyPaging.toString() + ')()');
  console.log('paging', paging);
  assert.ok(paging.last && paging.maxShift <= 2 && paging.rows <= 96, '翻页应保持阅读位置并回收远处页面');
}).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(async code => {
  win?.destroy();
  await runtime?.close();
  // 窗口销毁后 Chromium 仍可能短暂写入 Session Storage。
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    console.error(error);
    code = 1;
  }
  app.exit(code);
});
