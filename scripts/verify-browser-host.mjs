import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, session } from 'electron';
import { createBrowserHost } from '../electron/dist/electron/browser-host.js';
import { listenLoopback } from '../electron/dist/src/platform/loopback.js';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-browser-host-')));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => { /* 断言和清理结束后显式退出。 */ });
app.on('render-process-gone', (_event, _contents, details) => console.error('Electron 页面进程退出', details));
app.on('web-contents-created', (_event, contents) => {
  contents.on('did-fail-load', (_event, code, description) => console.error('测试页加载失败', code, description));
});
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  if (req.url === '/login') return res.end('<input type="password">');
  if (req.url.startsWith('/next')) return res.end('<title>Next</title><button>Back</button>');
  return res.end('<title>Work</title><form action="/next"><input name="name" aria-label="Name">' +
    '<select name="pick" aria-label="Pick"><option>Uno</option><optgroup disabled><option value="Dos">Disabled</option></optgroup><option value="Dos">Second</option></select><button>Go</button></form>');
});

async function verifyBrowserHost() {
  await listenLoopback(server);
  const base = 'http://127.0.0.1:' + server.address().port;
  host = createBrowserHost();
  stage = '打开网页';
  const opened = await host.open('one', 'work', base);
  assert.equal(opened.title, 'Work', JSON.stringify(opened));
  const work = session.fromPartition('persist:creaone-work');
  await work.cookies.set({ url: base, name: 'test', value: 'work', expirationDate: Date.now() / 1000 + 60 });
  stage = '第一次观察';
  let observed = await host.observe('one', 'work');
  assert.equal(observed.isVisible, false);
  assert.match(observed.screenshotDataUrl, /^data:image\/jpeg;base64,/u);
  const input = observed.elements.find(element => element.role === 'textbox');
  assert.ok(input?.box, JSON.stringify(observed.elements));
  stage = '输入文本';
  await host.act('one', 'work', { action: 'type', targetId: input.targetId, observationId: observed.lastObservationId, text: 'Hello' });
  await assert.rejects(host.act('one', 'work', { action: 'reload', observationId: observed.lastObservationId }), { code: 40902 });
  observed = await host.observe('one', 'work');
  stage = '选择下拉选项';
  const combo = observed.elements.find(element => element.tag === 'select');
  await assert.rejects(host.act('one', 'work', {
    action: 'select', targetId: combo.targetId, observationId: observed.lastObservationId, text: 'Disabled',
  }), { code: 40001 });
  observed = await host.observe('one', 'work');
  await host.act('one', 'work', { action: 'select', targetId: observed.elements.find(element => element.tag === 'select').targetId,
    observationId: observed.lastObservationId, text: 'Second' });
  observed = await host.observe('one', 'work');
  stage = '点击提交并等待跳转';
  const next = Promise.withResolvers();
  const unlisten = host.onStateChanged(state => { if (state.title === 'Next') next.resolve(state); });
  const submit = observed.elements.find(element => element.role === 'button');
  const clicked = await host.act('one', 'work', { action: 'click', targetId: submit.targetId, observationId: observed.lastObservationId });
  if (clicked.title === 'Next') next.resolve(clicked);
  assert.equal((await next.promise).url, base + '/next?name=Hello&pick=Dos');
  unlisten();

  stage = '人工接管和清理临时分区';
  const ephemeral = await host.open('one', 'ephemeral', base + '/login');
  assert.match(ephemeral.handoffReason, /登录/u);
  assert.equal((await host.requestHumanHandoff('one', 'ephemeral')).isVisible, true);
  const temporary = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === base + '/login').webContents.session;
  assert.equal(temporary.storagePath, null);
  assert.deepEqual(await temporary.cookies.get({ name: 'test' }), []);
  await temporary.cookies.set({ url: base, name: 'test', value: 'temporary' });
  await host.resolveHandoff('one', 'ephemeral', 'resume');
  await host.clearWorkStorage();
  assert.deepEqual(await work.cookies.get({ name: 'test' }), []);
  assert.equal((await temporary.cookies.get({ name: 'test' }))[0].value, 'temporary');
  await host.closeSession('one');
  assert.deepEqual(await temporary.cookies.get({ name: 'test' }), []);
  console.log('Electron 实窗浏览器验证通过');
}

let host;
let stage = '启动 Electron';
const timeout = setTimeout(() => {
  console.error('Electron 实窗浏览器验证超时：' + stage);
  app.exit(124);
}, 25_000);
void app.whenReady().then(verifyBrowserHost).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(async exitCode => {
  try { await host?.close(); } finally {
    server.closeAllConnections();
    server.close();
    clearTimeout(timeout);
    app.exit(exitCode);
  }
});
