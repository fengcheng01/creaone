import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, ipcMain, nativeImage } from 'electron';
import { createKeychain } from '../electron/dist/electron/keychain.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { AttachmentStore } from '../electron/dist/src/runtime/attachments.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';

const home = mkdtempSync(join(tmpdir(), 'creaone-large-'));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});

function seed() {
  const db = new Store(home);
  try {
    db.patchUpdateConfig({ autoCheckOnStartup: false });
    const workspaceId = db.workspaces()[0].id;
    const { id } = db.createSession({ workspaceId, title: '超大单件' });
    const output = db.append(id, 'tool', 'tool_result', { toolName: 'run_shell', output: { stdout: 'hello world\n'.repeat(700000) + 'END' } });
    const diff = '+another line of code\n'.repeat(400000) + '+END';
    db.run("INSERT INTO file_snapshots VALUES('snap',?,'turn','a.ts',1,'','test',NULL,NULL,400001,0,?,0,?,NULL)", id, diff, new Date().toISOString());
    const columns = Array.from({ length: 36 }, (_, i) => 'C' + i);
    const rows = Array.from({ length: 1000 }, (_, i) => ({ C0: i, C1: 'row' + i, C2: 'x'.repeat(8000) }));
    const table = db.append(id, 'tool', 'artifact_preview', { kind: 'table', payload: { title: '大表', columns, rows } });
    const photos = db.createSession({ workspaceId, title: '高清附件' }).id;
    const store = new AttachmentStore(home);
    const width = 3840, height = 2160;
    const pixels = Buffer.alloc(width * height * 4, 255);
    for (let i = 0; i < width * height; i++) {
      pixels[4 * i] = (i % width) / 16;
      pixels[4 * i + 1] = i / width / 10;
    }
    for (let turn = 0; turn < 3; turn++) {
      const attachments = Array.from({ length: 8 }, (_, k) => {
        const index = turn * 8 + k;
        for (let p = 2; p < pixels.length; p += 4) pixels[p] = index * 10;
        const jpeg = nativeImage.createFromBitmap(pixels, { width, height }).toJPEG(85);
        return store.save(photos, { fileName: index + '.jpg', mime: 'image/jpeg', size: jpeg.length, base64Data: jpeg.toString('base64') });
      });
      db.append(photos, 'user', 'user_message', { turnId: String(turn), content: '照片组 ' + turn, attachments });
    }
    db.createSession({ workspaceId, title: '对照会话' });
    return { id, output, table };
  } finally {
    db.close();
  }
}

async function photosTest(lightbox) {
  const frame = () => new Promise(done => requestAnimationFrame(done));
  const wait = async check => {
    const start = performance.now();
    while (!check()) {
      if (performance.now() - start > 20000) throw new Error('等待超时 ' + check + ' ' + [all().length, all().filter(img => img.naturalWidth).length, document.querySelectorAll('.msg-attachment-img-fallback').length]);
      await frame();
    }
  };
  const all = () => [...document.querySelectorAll('.msg-attachment-img')];
  if (lightbox) {
    // 左上至右下的绿、蓝通道是渐变，检查缩放是否完整保留原图边缘。
    if (all()[0].naturalWidth <= 192) {
      const canvas = document.createElement('canvas');
      canvas.width = 192;
      canvas.height = 108;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(all()[0], 0, 0);
      const [, green, blue] = ctx.getImageData(185, 100, 1, 1).data;
      if (green < 160 || blue < 185) throw new Error('缩略图边缘缺失');
    }
    all()[0].click();
    const current = () => document.querySelector('.attachment-lightbox-img');
    await wait(() => current()?.naturalWidth === 3840);
    document.querySelector('.attachment-lightbox-nav.next').click();
    await wait(() => current()?.alt === '1.jpg' && current().naturalWidth === 3840);
    document.querySelector('.attachment-lightbox-btn.close').click();
    await wait(() => !current());
    return;
  }
  const title = () => [...document.querySelectorAll('.session-title')].find(el => el.textContent === '高清附件');
  await wait(() => title() && document.querySelector('.session-item.active')?.textContent.includes('对照会话'));
  const start = performance.now();
  title().click();
  await wait(() => all().some(img => img.naturalWidth > 0));
  const firstMs = Math.round(performance.now() - start);
  await wait(() => all().length === 24 && all().every(img => img.complete && img.naturalWidth > 0));
  await frame();
  await frame();
  const pixels = all().reduce((total, img) => total + img.naturalWidth * img.naturalHeight, 0);
  const loadMs = Math.round(performance.now() - start);
  await new Promise(done => setTimeout(done, 500));
  return { firstMs, loadMs, pixels, maxWidth: Math.max(...all().map(img => img.naturalWidth)) };
}

let runtime, win;
void app.whenReady().then(async () => {
  const { id, output, table } = seed();
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [], islandBridgePath: null });
  ipcMain.handle('creaone:runtime', () => runtime.config);
  ipcMain.handle('creaone:platform', () => ({ platform: process.platform, version: app.getVersion() }));
  ipcMain.handle('creaone:update-workbench-ready', () => false);
  win = new BrowserWindow({ width: 1280, height: 800, useContentSize: true, webPreferences: {
    preload: resolve('electron/dist/electron/preload.cjs'), backgroundThrottling: false, contextIsolation: true, sandbox: true,
  } });
  const web = win.webContents;
  await win.loadFile(resolve('renderer/dist/index.html'));
  const pid = web.getOSProcessId();
  const read = () => app.getAppMetrics().find(item => item.pid === pid).memory.workingSetSize;
  let peak = read();
  const timer = setInterval(() => { peak = Math.max(peak, read()); }, 25);
  const result = await web.executeJavaScript('(' + photosTest.toString() + ')(false)').finally(() => clearInterval(timer));
  console.log(process.platform, process.arch, process.versions.electron, JSON.stringify({ ...result, peakRendererMiB: +(peak / 1024).toFixed(1) }));
  await web.executeJavaScript('(' + photosTest.toString() + ')(true)');
  assert.ok(result.maxWidth > 0 && result.maxWidth <= 192);
  const sizes = [];
  for (const endpoint of ['output/' + output + '?page=0', 'diff/snap?source=file_snapshot&path=a.ts&page=0', 'table/' + table + '?page=0']) {
    const read = async page => {
      const url = runtime.config.baseUrl + '/sessions/' + id + '/' + endpoint.replace('page=0', 'page=' + page);
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + runtime.config.token } });
      assert.ok(res.ok);
      const bytes = await res.arrayBuffer();
      if (!page) sizes.push(bytes.byteLength);
      assert.ok(bytes.byteLength < 300 * 1024);
      return JSON.parse(Buffer.from(bytes).toString('utf8')).data;
    };
    const { pages } = await read(0);
    assert.ok(pages > 1);
    const last = await read(pages - 1);
    if (last.rows) assert.equal(last.rows.at(-1).C0, 999);
    else assert.ok(last.text.endsWith('END'));
  }
  console.log('first page bytes', sizes);
}).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(async code => {
  win?.destroy();
  await runtime?.close();
  rmSync(home, { recursive: true, force: true });
  app.exit(code);
});
