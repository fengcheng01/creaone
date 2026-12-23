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
  assert.ok(result.liveChunkCount <= 4, `流式尾部窗口分块过多：${result.liveChunkCount}`);
  assert.ok(result.stableChunk, '流式追加不应重建既有分块');
  assert.ok(result.liveTailAppended, '位于底部时实时追加未跟随最新思考');
  assert.ok(result.pinnedChunkCount <= 4, `历史窗口初始分块过多：${result.pinnedChunkCount}`);
  assert.equal(result.pinnedAfterAppendChunkCount, result.pinnedChunkCount,
    '阅读历史时流式追加不应继续增加渲染分块');
  assert.equal(result.pinnedAfterAppendChars, result.pinnedChars,
    '阅读历史时流式追加不应增加已渲染字符');
  assert.ok(result.historyKeptOut, '未读的新思考不应进入固定历史窗口');
  assert.ok(result.unreadCountShown, '阅读历史时应显示新增未读字符数');
  assert.ok(result.recordPreserved, '窗口化渲染不应丢失原始思考记录');
  assert.ok(result.earlierAdded > 0 && result.earlierIsChunk, '按需补载未增加一个分块');
  assert.ok(result.earlierStillPinned, '按需补载不应解除历史窗口或混入未读内容');
  assert.ok(result.latestChunkCount <= 4, `回到最新后分块过多：${result.latestChunkCount}`);
  assert.ok(result.latestChars <= result.maxWindowChars, `回到最新后窗口过大：${result.latestChars}`);
  assert.ok(result.latestTailContains, '回到最新后未显示流式追加的尾部内容');
  assert.ok(result.latestAtBottom, '回到最新后应滚动到窗口底部');
  assert.ok(result.expandMs < 300, `跳转后立即展开耗时过高：${result.expandMs}ms`);
  assert.ok(result.liveAppendMs < 150, `尾部思考追加耗时过高：${result.liveAppendMs}ms`);
  assert.ok(result.pinnedAppendMs < 250, `历史窗口接收未读追加耗时过高：${result.pinnedAppendMs}ms`);
}).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
