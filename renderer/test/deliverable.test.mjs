import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileCategory, uniqueMoves } from '../src/utils/fileCatalog.ts';
import { deliverablePath, deliverableVideoMime, resumeVideoTime } from '../../common/deliverable.ts';
import { deliverableSelectionKey, nextDeliverableSelection } from '../src/utils/deliverableState.ts';

test('将完整的文件名、路径和编码后的 Markdown 目标识别为产物', () => {
  for (const file of ['installer\\BS工具集_10.0.11-dev_x64-setup.exe', './报告.pdf', 'C:\\项目\\发布 1.zip', '/tmp/demo/example.bin', 'README.md']) {
    assert.equal(deliverablePath(file), file);
  }
  assert.equal(deliverablePath('reports/%E8%A1%A8%201.xlsx', true), 'reports/表 1.xlsx');
  for (const text of ['https://example.com/a.zip', '//example.com/a.txt', 'v2.0.1', 'git diff -- file.ts', 'window.location', 'a\nb.txt', 'a/../x.txt', 'file:///tmp/a.pdf', 'value = a.json']) {
    assert.equal(deliverablePath(text), undefined);
  }
  assert.equal(deliverablePath('%2e%2e/test.png', true), undefined);
});

test('会话文件分类兼容中文、混合大小写和多重扩展名', () => {
  assert.equal(fileCategory('打包/应用.TAR.GZ'), '安装包与压缩包');
  assert.equal(fileCategory('src/main.tsx'), '代码');
  assert.equal(fileCategory('成果.PDF'), '文档');
  assert.equal(fileCategory('报告.xlsx'), '表格');
  assert.equal(fileCategory('icon.PNG'), '图片');
  assert.equal(fileCategory('介绍.MP4'), '视频');
  assert.equal(fileCategory('LICENSE'), '其他');
});

test('批量选择跳过多候选、共享目标、已有历史和未匹配的文件', () => {
  const row = (path, ...names) => ({ path, choices: names.map(destination => ({ destination, plan: 'ok' })) });
  const choices = uniqueMoves([
    row('a', 'one'), row('b', 'two', 'three'), row('c', 'two'), row('d'),
    { path: 'e', choices: [{ destination: 'four', conflict: '已关联' }] },
    row('f', 'shared'), row('g', 'shared'),
  ]);
  assert.deepEqual([...choices], [['a', 'one']]);
});

test('再次点击同一条代码引用也会生成新的预览标识，重置版本页签并重新定位', () => {
  const location = { startLine: 42, endLine: 67 };
  const first = nextDeliverableSelection('session-1', 'src/OrderService.java', location, 1);
  const second = nextDeliverableSelection('session-1', 'src/OrderService.java', location, 2);
  assert.notEqual(deliverableSelectionKey(first), deliverableSelectionKey(second));
  assert.deepEqual(second, {
    sessionId: 'session-1',
    path: 'src/OrderService.java',
    location,
    openId: 2,
  });
});

test('视频产物识别常见内嵌格式，不构造携带通用令牌的媒体 URL', () => {
  assert.equal(deliverableVideoMime('D:\\项目\\演示 1&2.MP4'), 'video/mp4');
  assert.equal(deliverableVideoMime('exports/clip.m4v'), 'video/mp4');
  assert.equal(deliverableVideoMime('clip.webm'), 'video/webm');
  assert.equal(deliverableVideoMime('clip.mov'), 'video/quicktime');
  assert.equal(deliverableVideoMime('clip.mkv'), undefined);
  assert.equal(deliverableVideoMime('clip.mp3'), undefined);
  const common = readFileSync(new URL('../../common/deliverable.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(common, /deliverableContentUrl|query\.set\(["']token/u);
});

test('视频重试先清掉旧地址并重新请求文件预览信息', () => {
  const source = readFileSync(new URL('../src/components/Deliverable.tsx', import.meta.url), 'utf8');
  const retryAt = source.indexOf('重试播放');
  const retryBlock = source.slice(Math.max(0, retryAt - 400), retryAt + 300);
  assert.match(retryBlock, /setInfo\(undefined\)/u);
  assert.match(retryBlock, /setRetry\(value => value \+ 1\)/u);
  assert.match(source, /useDeliverablePreviewUrl/u);
  assert.doesNotMatch(source, /deliverableUrl\(/u);
  assert.match(source, /key=\{`\$\{info\.path\}:\$\{info\.revision\}:\$\{videoAttempt\}`\}/u);
});

test('视频重试保留位置并适配新版本时长', () => {
  assert.equal(resumeVideoTime(42.5, 100), 42.5);
  assert.equal(resumeVideoTime(12, 8), 7.9);
  assert.equal(resumeVideoTime(12, 0), 0);
  assert.equal(resumeVideoTime(-1, 100), 0);
  assert.equal(resumeVideoTime(12, Number.POSITIVE_INFINITY), 0);

  const source = readFileSync(new URL('../src/components/Deliverable.tsx', import.meta.url), 'utf8');
  assert.match(source, /resumeVideoTime\(videoPosition\.current, event\.currentTarget\.duration\)/u);
  assert.match(source, /onTimeUpdate=\{event => \{ videoPosition\.current = event\.currentTarget\.currentTime; \}\}/u);
  assert.match(source, /videoPosition\.current = 0; \}, \[file\.sessionId, file\.path, sheet\]/u);
});

test('消息引用透传上下文，失败状态不再无条件挂载版本面板', () => {
  const md = readFileSync(new URL('../src/components/MarkdownRenderer.tsx', import.meta.url), 'utf8');
  const cards = readFileSync(new URL('../src/components/chat/ChatMessageCards.tsx', import.meta.url), 'utf8');
  const deliverable = readFileSync(new URL('../src/components/Deliverable.tsx', import.meta.url), 'utf8');
  const versions = readFileSync(new URL('../src/components/FileVersionPanel.tsx', import.meta.url), 'utf8');

  assert.match(md, /fileContext\?: DeliverableContext/u);
  assert.match(md, /<FileLink path=\{path\} context=\{fileContext\}/u);
  assert.match(cards, /fileContext=\{\{ messageId: entry\.messageEventId, turnId: entry\.turnId \}\}/u);
  assert.match(deliverable, /failure\?\.reason === "missing" && failure\.hasHistoryHint/u);
  assert.match(deliverable, /info\?\.referencePath \?\? failure\?\.resolvedPath \?\? file\.path/u);
  assert.doesNotMatch(deliverable, /\(history && info\) \|\| error/u);
  assert.match(versions, /仅在回复中提及，未保存可恢复的历史版本。/u);
});

test('外部只读文件接入选择授权、外部视频票据与移除授权', () => {
  const source = readFileSync(new URL('../src/components/Deliverable.tsx', import.meta.url), 'utf8');
  const tickets = readFileSync(new URL('../src/hooks/usePreviewTickets.ts', import.meta.url), 'utf8');
  assert.match(source, /selectExternalDeliverable/u);
  assert.match(source, /revokeExternalDeliverable/u);
  assert.match(source, /移除授权/u);
  assert.match(source, /!info\.externalReadOnly/u);
  assert.match(tickets, /external_deliverable/u);
});
