import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';
import { collectPageSnapshot } from '../electron/dist/electron/browser-cdp.js';

const home = mkdtempSync(join(tmpdir(), 'creaone-browser-redaction-'));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => {});

let window;
let timeout;
void app.whenReady().then(async () => {
  window = new BrowserWindow({
    show: false,
    webPreferences: { partition: 'browser-redaction-regression', sandbox: true, backgroundThrottling: false },
  });
  await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><meta charset="utf-8">
    <title>敏感输入</title>
    <label>登录密码 <input aria-label="登录密码" type="password" value="REAL-PASSWORD-9347"></label>
    <label>一次性验证码 <input aria-label="一次性验证码" autocomplete="one-time-code" value="648219"></label>
    <label>普通备注 <input aria-label="普通备注" autocomplete="off" value="可读取的普通备注"></label>`));
  const debuggerApi = window.webContents.debugger;
  debuggerApi.attach('1.3');
  const send = (method, params) => debuggerApi.sendCommand(method, params);
  const snapshot = await collectPageSnapshot(send, {
    url: window.webContents.getURL(), title: window.webContents.getTitle(),
  }, { includeValues: true });
  assert.match(snapshot.text, /登录密码：••••••/u);
  assert.match(snapshot.text, /一次性验证码：••••••/u);
  assert.match(snapshot.text, /普通备注：可读取的普通备注/u);
  assert.doesNotMatch(snapshot.text, /REAL-PASSWORD-9347|648219/u);
  console.log('Electron Chromium 真实 DOM 敏感字段脱敏验证通过');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  clearTimeout(timeout);
  window?.destroy();
  rmSync(home, { recursive: true, force: true });
  app.exit(process.exitCode ?? 0);
});
timeout = setTimeout(() => {
  console.error('Electron Chromium 敏感字段回归超时');
  app.exit(124);
}, 15_000);
