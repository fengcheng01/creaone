import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { join } from 'node:path';

const home = process.argv[2];
app.setPath('userData', home);
app.setPath('sessionData', home);
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1060, height: 800, show: false,
    webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true } });
  const web = win.webContents;
  web.on('console-message', event => console.log(event.message));
  await win.loadFile(join(home, 'index.html'));
  const result = await web.executeJavaScript('window.measureReasoningJump()');
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, ...result }));
  assert.ok(result.prefixHidden, '首屏不应把 120 万字符全部挂载到 DOM');
  assert.ok(result.domChars <= result.maxWindowChars, `DOM 文本窗口过大：${result.domChars}`);
  assert.ok(result.chunkCount <= 4, `首屏分块过多：${result.chunkCount}`);
  assert.ok(result.metaHasTotal, '窗口提示应保留完整字符总数');
  assert.ok(result.stableChunk, '流式追加不应重建既有分块');
  assert.ok(result.tailAppended && result.recordPreserved, '实时追加未刷新尾部或丢失记录');
  assert.ok(result.earlierAdded > 0 && result.earlierIsChunk, '按需补载未增加一个分块');
  assert.ok(result.expandMs < 300, `跳转后立即展开耗时过高：${result.expandMs}ms`);
  assert.ok(result.appendMs < 150, `尾部思考追加耗时过高：${result.appendMs}ms`);
}).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
