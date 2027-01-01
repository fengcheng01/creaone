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
const html = (title, password, otp, note) => 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
  <meta charset="utf-8">
  <title>${title}</title>
  <label>登录密码 <input aria-label="登录密码" type="password" value="${password}"></label>
  <label>一次性验证码 <input aria-label="一次性验证码" autocomplete="one-time-code" value="${otp}"></label>
  <label>普通备注 <input aria-label="普通备注" autocomplete="off" value="${note}"></label>`);

void app.whenReady().then(async () => {
  window = new BrowserWindow({
    show: false,
    webPreferences: { partition: 'browser-redaction-regression', sandbox: true, backgroundThrottling: false },
  });
  await window.loadURL(html('敏感输入', 'REAL-PASSWORD-9347', '648219', '可读取的普通备注'));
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

  const nextPage = html('跳转后的页面', 'NEXT-PASSWORD-2751', '915734', '导航后的普通备注');
  let navigated = false;
  const sendDuringNavigation = async (method, params) => {
    const result = await debuggerApi.sendCommand(method, params);
    if (method === 'Accessibility.getFullAXTree' && !navigated && params?.frameId === undefined) {
      navigated = true;
      await window.loadURL(nextPage);
    }
    return result;
  };
  const refreshed = await collectPageSnapshot(sendDuringNavigation, {
    url: window.webContents.getURL(), title: window.webContents.getTitle(),
  }, { includeValues: true });
  assert.equal(navigated, true);
  assert.equal(refreshed.title, '跳转后的页面');
  assert.match(refreshed.text, /登录密码：••••••/u);
  assert.match(refreshed.text, /一次性验证码：••••••/u);
  assert.match(refreshed.text, /普通备注：导航后的普通备注/u);
  assert.doesNotMatch(refreshed.text, /REAL-PASSWORD-9347|648219|NEXT-PASSWORD-2751|915734|可读取的普通备注/u);

  const { nodes } = await send('Accessibility.getFullAXTree');
  const otpNode = nodes.find(node => node.role?.value === 'textbox' && node.name?.value === '一次性验证码');
  assert.ok(otpNode?.backendDOMNodeId);
  const sendWithDescribeFailure = async (method, params) => {
    if (method === 'DOM.describeNode' && params?.backendNodeId === otpNode.backendDOMNodeId) {
      throw new Error('模拟真实属性读取失败');
    }
    return send(method, params);
  };
  const failClosed = await collectPageSnapshot(sendWithDescribeFailure, {
    url: window.webContents.getURL(), title: window.webContents.getTitle(),
  }, { includeValues: true });
  assert.match(failClosed.text, /一次性验证码：••••••/u);
  assert.match(failClosed.text, /普通备注：导航后的普通备注/u);
  assert.doesNotMatch(failClosed.text, /NEXT-PASSWORD-2751|915734/u);
  console.log('Electron Chromium 真实 DOM 脱敏与导航重读验证通过');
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
