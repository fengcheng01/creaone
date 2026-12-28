import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, session } from 'electron';
import { createBrowserHost } from '../electron/dist/electron/browser-host.js';
import { listenLoopback } from '../electron/dist/src/platform/loopback.js';
import { BrowserManager } from '../electron/dist/src/runtime/browser-manager.js';

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-browser-host-')));
app.setPath('userData', home);
app.setPath('sessionData', home);
app.on('window-all-closed', () => { /* 断言和清理结束后显式退出。 */ });
app.on('render-process-gone', (_event, _contents, details) => console.error('Electron 页面进程退出', details));
app.on('web-contents-created', (_event, contents) => {
  contents.on('did-fail-load', (_event, code, description) => console.error('测试页加载失败', code, description));
});
const dynamicPageText = Array.from({ length: 12 }, (_, index) =>
  `动态段落 ${index} ${'甲'.repeat(60)}`).join('\n');
// 页面真正收到的提交次数：验证回执丢失时不会重复提交。
let submissions = 0;
let abortBatchSignal;
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (req.method === 'POST' && req.url === '/abort-batch') {
    abortBatchSignal?.();
    res.statusCode = 204;
    return res.end();
  }
  if (req.url.startsWith('/submitted')) {
    submissions += 1;
    return res.end('<title>Submitted</title><p>已提交</p>');
  }
  if (req.url === '/lost-receipt') {
    // 按下后页面主线程卡住 6 秒再提交：宿主等不到确认（5 秒超时），但提交确实会成功；页面地址不变。
    return res.end(`<title>Lost Receipt</title><button id="submit" onmousedown="const end = Date.now() + 6000;
      while (Date.now() < end) {} fetch('/submitted');">提交</button>`);
  }
  if (req.url === '/login') return res.end('<input type="password">');
  if (req.url.startsWith('/next')) return res.end('<title>Next</title><button>Back</button>');
  if (req.url.startsWith('/clicked')) {
    const which = new URL(req.url, 'http://localhost').searchParams.get('which');
    return res.end(`<title>Clicked ${which}</title><p>clicked ${which}</p>`);
  }
  if (req.url === '/overlap') {
    return res.end(`<title>Overlap</title><style>
      body { margin: 0; } .stage { position: relative; width: 360px; height: 180px; }
      button { position: absolute; top: 20px; height: 60px; }
      #target-a { left: 20px; width: 160px; }
      #cover-b { left: 80px; width: 120px; z-index: 2; }
    </style><div class="stage">
      <button id="target-a" onclick="location.href='/clicked?which=A'"><span>目标 A</span></button>
      <button id="cover-b" onclick="location.href='/clicked?which=B'">遮挡 B</button>
    </div>`);
  }
  if (req.url === '/covered') {
    return res.end(`<title>Covered</title><style>
      body { margin: 0; } .stage { position: relative; width: 360px; height: 180px; }
      button { position: absolute; left: 20px; top: 20px; width: 160px; height: 60px; }
      #cover-b { z-index: 2; }
    </style><div class="stage">
      <button id="target-a" onclick="location.href='/clicked?which=A'">目标 A</button>
      <button id="cover-b" onclick="location.href='/clicked?which=B'">完全遮挡 B</button>
    </div>`);
  }
  if (req.url === '/popup') {
    return res.end('<title>Popup</title><button onclick="window.open(\'/next\', \'_blank\')">打开新窗口</button>');
  }
  if (req.url === '/delayed-popup') {
    return res.end('<title>Delayed Popup</title><button onclick="setTimeout(() => window.open(\'/next\', \'_blank\'), 40)">稍后打开新窗口</button>');
  }
  if (req.url === '/list') {
    const buttons = Array.from({ length: 2000 }, (_, index) =>
      `<button>${index === 1999 ? '底部操作' : '列表按钮 ' + index}</button>`).join('');
    return res.end(`<title>Long List</title><style>button { display: block; width: 220px; height: 32px; }</style>
      ${buttons}<script>window.scrollTo(0, document.body.scrollHeight);</script>`);
  }
  if (req.url === '/long-article') {
    const paragraphs = Array.from({ length: 2000 }, (_, index) => `<p>长文第 ${index} 段</p>`).join('');
    return res.end(`<title>Long Article</title><style>p { height: 24px; margin: 0; }</style>
      ${paragraphs}<script>window.scrollTo(0, document.body.scrollHeight);</script>`);
  }
  if (req.url === '/article') {
    return res.end(`<title>项目详情</title><style>
      body { margin: 0; } .spacer { height: 900px; }
    </style><div class="spacer">上方旧内容</div>
      <main><h2>当前问题</h2><p>登录接口返回 500</p>
      <label>数量 <input type="number" value="7"></label>
      <label>进度 <input type="range" value="42"></label>
      <div contenteditable="true"><p>未提交编辑草稿</p></div>
      <a href="/issues/42">查看详情</a><a href="javascript:alert(1)">危险链接</a></main>
      <script>window.scrollTo(0, document.body.scrollHeight);</script>`);
  }
  if (req.url === '/dynamic') {
    return res.end(`<title>Dynamic</title><pre id="content"></pre><script>
      document.getElementById('content').textContent = ${JSON.stringify(dynamicPageText)};
      setTimeout(() => { document.getElementById('content').textContent = '页面内容已动态改写'; }, 300);
    </script>`);
  }
  if (req.url === '/ordered') {
    return res.end('<title>Ordered</title><main><h2>标题一</h2><p>正文一</p><h2>标题二</h2><p>正文二</p></main>');
  }
  if (req.url === '/base') {
    return res.end('<title>Base</title><base href="/wiki/"><a href="details">查看详情</a>');
  }
  if (req.url === '/many-matches') {
    const lines = Array.from({ length: 45 }, (_, index) => `<p>匹配词 ${index}</p>`).join('');
    return res.end(`<title>Many Matches</title>${lines}`);
  }
  if (req.url === '/batch-form') {
    return res.end(`<title>Batch Form</title><form id="batch" action="/next">
      <input name="name" aria-label="Name" value="OldName">
      <input type="number" name="qty" aria-label="Qty" value="1">
      <select name="pick" aria-label="Pick"><option value="Uno">Uno</option><option value="Dos">Second</option></select>
      <label><input type="checkbox" name="agree" aria-label="Agree">Agree</label>
      <label><input type="checkbox" name="keep" aria-label="Keep" checked>Keep</label>
      <button type="button" id="submit-btn" onclick="setTimeout(() => {
        const params = new URLSearchParams(new FormData(document.getElementById('batch')));
        location.href = '/next?' + params.toString();
      }, 150)">Submit</button>
    </form>`);
  }
  if (req.url === '/tamper-form') {
    return res.end(`<title>Tamper Form</title><form>
      <input id="tamper" aria-label="Tamper" oninput="if (this.value.length > 2) this.value = 'BAD';">
      <input id="second" aria-label="Second">
      <input id="locked" aria-label="Locked" disabled>
    </form>`);
  }
  if (req.url === '/two-forms') {
    return res.end(`<title>Two Forms</title>
      <form id="first"><input aria-label="First Field" value="old first"></form>
      <form id="second"><input aria-label="Second Field" value="old second"></form>`);
  }
  if (req.url === '/custom-single') {
    return res.end(`<title>Custom Single</title>
      <div contenteditable="true" role="textbox" aria-label="Custom Single"></div>
      <form><input aria-label="Native Field" value="old native"></form>`);
  }
  if (req.url === '/revert-form') {
    return res.end(`<title>Revert Form</title><form>
      <select aria-label="Reverting Pick" onchange="if (this.value === 'Dos') this.value = 'Uno';">
        <option value="Uno">Uno</option><option value="Dos">Dos</option>
      </select>
      <input aria-label="After Revert">
    </form>`);
  }
  if (req.url === '/cancel-form') {
    return res.end(`<title>Cancel Form</title><form>
      <input aria-label="Cancel First" oninput="const request = new XMLHttpRequest();
        request.open('POST', '/abort-batch', false); request.send();">
      <input aria-label="Cancel Second">
    </form>`);
  }
  if (req.url === '/cancel-focus-form') {
    return res.end(`<title>Cancel Focus Form</title><form>
      <input aria-label="Focus Cancel First" value="old focus" onfocus="const request = new XMLHttpRequest();
        request.open('POST', '/abort-batch', false); request.send();">
      <input aria-label="Focus Cancel Second" value="old second">
    </form>`);
  }
  if (req.url === '/moving-form') {
    return res.end(`<title>Moving Form</title>
      <form id="first">
        <input aria-label="Move First" oninput="document.getElementById('move-second').setAttribute('form', 'second')">
        <input id="move-second" aria-label="Move Second" value="old second">
      </form>
      <form id="second"><input aria-label="Second Anchor"></form>`);
  }
  if (req.url === '/orphan-form') {
    return res.end(`<title>Orphan Form</title><form id="outer">
      <input form="missing" aria-label="Orphan Native" value="old orphan">
      <input aria-label="Outer Native" value="old outer">
    </form>`);
  }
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
  assert.equal(observed.screenshotDataUrl, '', '默认 observe 优先 DOM 与可访问性语义，不主动截图');
  const withShot = await host.observe('one', 'work', { includeScreenshot: true });
  assert.match(withShot.screenshotDataUrl, /^data:image\/jpeg;base64,/u);
  observed = withShot;
  const input = observed.elements.find(element => element.role === 'textbox');
  assert.ok(input?.box, JSON.stringify(observed.elements));
  stage = '输入文本';
  await host.act('one', 'work', { action: 'type', targetId: input.targetId, observationId: observed.lastObservationId, text: 'Hello' });
  await assert.rejects(host.act('one', 'work', { action: 'reload', observationId: observed.lastObservationId }), { code: 40902 });
  observed = await host.observe('one', 'work');
  stage = '选择下拉选项';
  const combo = observed.elements.find(element => element.tag === 'select');
  const notSelected = await host.act('one', 'work', {
    action: 'select', targetId: combo.targetId, observationId: observed.lastObservationId, text: 'Disabled',
  });
  assert.equal(notSelected.lastAction.state, 'not_dispatched');
  assert.match(notSelected.lastAction.error, /未找到可用选项|选择未生效/u);
  observed = await host.observe('one', 'work');
  await host.act('one', 'work', { action: 'select', targetId: observed.elements.find(element => element.tag === 'select').targetId,
    observationId: observed.lastObservationId, text: 'Second' });
  observed = await host.observe('one', 'work');
  stage = '点击提交并等待跳转';
  const next = Promise.withResolvers();
  const unlisten = host.onStateChanged(state => { if (state.title === 'Next') next.resolve(state); });
  const submit = observed.elements.find(element => element.role === 'button');
  const clicked = await host.act('one', 'work', { action: 'click', targetId: submit.targetId, observationId: observed.lastObservationId });
  assert.equal(clicked.lastAction.state, 'dispatched');
  assert.equal(clicked.lastAction.targetName, 'Go');
  if (clicked.title === 'Next') next.resolve(clicked);
  assert.equal((await next.promise).url, base + '/next?name=Hello&pick=Dos');
  unlisten();

  stage = '重叠目标只点击真实命中点';
  await host.open('one', 'work', base + '/overlap');
  observed = await host.observe('one', 'work');
  const clickedA = Promise.withResolvers();
  const unlistenClick = host.onStateChanged(state => { if (state.url.startsWith(base + '/clicked')) clickedA.resolve(state); });
  await host.act('one', 'work', { action: 'click', targetId: observed.elements.find(element => element.name === '目标 A').targetId,
    observationId: observed.lastObservationId });
  assert.match((await clickedA.promise).url, /[?&]which=A(?:&|$)/u);
  unlistenClick();

  stage = '完全遮挡目标时拒绝点击';
  await host.open('one', 'work', base + '/covered');
  observed = await host.observe('one', 'work');
  await assert.rejects(host.act('one', 'work', {
    action: 'click', targetId: observed.elements.find(element => element.name === '目标 A').targetId,
    observationId: observed.lastObservationId,
  }), error => error.code === 40001 && /目标被遮挡/u.test(error.message));
  assert.equal((await host.observe('one', 'work')).url, base + '/covered');

  stage = '长列表滚动后优先返回视口控件';
  await host.open('one', 'work', base + '/list');
  const defaultObserved = await host.observe('one', 'work');
  assert.equal(defaultObserved.elements.length, 80, '默认 observe 精简上限应为 80 项以控制上下文体积');
  assert.ok(defaultObserved.elements.some(element => element.name === '底部操作'), JSON.stringify(defaultObserved.elements.slice(0, 5)));
  observed = await host.observe('one', 'work', { maxElements: 150 });
  assert.equal(observed.elements.length, 150);
  assert.ok(observed.elements.some(element => element.name === '底部操作'), JSON.stringify(observed.elements.slice(0, 5)));

  stage = '长正文滚动后批量读取当前视口摘要';
  await host.open('one', 'work', base + '/long-article');
  const longContent = await host.read('one', 'work', { maxChars: 8000 });
  assert.match(longContent.text, /^长文第 0 段/u);
  assert.match(longContent.viewportText, /长文第 1999 段/u);
  assert.ok(Number.isInteger(longContent.viewportOffset), JSON.stringify(longContent));
  const longViewportPage = await host.read('one', 'work', {
    snapshotId: longContent.snapshotId, offset: longContent.viewportOffset, maxChars: 4000,
  });
  assert.ok(longViewportPage.text.startsWith(longContent.viewportText), longViewportPage.text);
  await host.scrollTo('one', 'work', { snapshotId: longContent.snapshotId, offset: 0 });
  const afterReveal = await host.read('one', 'work', { maxChars: 8000 });
  assert.match(afterReveal.viewportText, /^长文第 0 段/u);

  stage = '页面正文保留文档顺序并返回当前视口摘要';
  await host.open('one', 'work', base + '/article');
  const content = await host.read('one', 'work', { maxChars: 500 });
  assert.match(content.text, /^上方旧内容/u);
  assert.match(content.viewportText, /^## 当前问题/u);
  assert.match(content.text, /登录接口返回 500/u);
  assert.match(content.text, /\[数字输入框\] 数量/u);
  assert.doesNotMatch(content.text, /数量：7|进度：42|未提交编辑草稿/u);
  assert.equal(content.includesValues, false);
  assert.deepEqual(content.redactions, ['formValues', 'editableText']);
  assert.ok(!Number.isNaN(Date.parse(content.capturedAt)));
  assert.deepEqual(content.headings, [{ text: '当前问题', level: 2, offset: 6 }]);
  assert.equal(content.viewportOffset, 6);
  const headingPage = await host.read('one', 'work', {
    snapshotId: content.snapshotId, offset: content.headings[0].offset, maxChars: 500,
  });
  assert.match(headingPage.text, /^## 当前问题/u);
  const viewportPage = await host.read('one', 'work', {
    snapshotId: content.snapshotId, offset: content.viewportOffset, maxChars: 500,
  });
  assert.ok(viewportPage.text.startsWith(content.viewportText), viewportPage.text);
  assert.equal(viewportPage.viewportOffset, null);
  const detailLink = content.links.find(link => link.text === '查看详情' && link.url === base + '/issues/42');
  assert.ok(Number.isInteger(detailLink.offset), JSON.stringify(content.links));
  const linkPage = await host.read('one', 'work', {
    snapshotId: content.snapshotId, offset: detailLink.offset, maxChars: 500,
  });
  assert.match(linkPage.text, /^\[链接\] 查看详情/u);
  assert.ok(!content.links.some(link => link.text === '危险链接'));
  assert.ok(content.totalChars > 0 && content.nextOffset === null);
  const withValues = await host.read('one', 'work', { maxChars: 500, includeValues: true });
  assert.match(withValues.text, /\[数字输入框\] 数量：7/u);
  assert.match(withValues.text, /\[滑块\] 进度：42/u);
  assert.match(withValues.text, /未提交编辑草稿/u);
  assert.equal(withValues.includesValues, true);
  assert.deepEqual(withValues.redactions, []);
  const includedDraft = await host.read('one', 'work', {
    snapshotId: withValues.snapshotId, offset: 0, maxChars: 500, includeValues: true,
    query: '未提交编辑草稿',
  });
  assert.equal(includedDraft.matchCount, 1);
  assert.deepEqual(includedDraft.redactions, []);
  const hiddenDraft = await host.read('one', 'work', {
    maxChars: 500, query: '未提交编辑草稿',
  });
  assert.equal(hiddenDraft.matchCount, 0);
  assert.deepEqual(hiddenDraft.redactions, ['formValues', 'editableText']);
  const located = await host.read('one', 'work', { maxChars: 500, query: '登录接口' });
  assert.equal(located.matchCount, 1);
  assert.match(located.matches[0].snippet, /登录接口返回 500/u);
  const locatedPage = await host.read('one', 'work', {
    snapshotId: located.snapshotId, offset: located.matches[0].offset, maxChars: 500,
  });
  assert.match(locatedPage.text, /^登录接口返回 500/u);
  await host.open('one', 'work', base + '/many-matches');
  const matchesFirst = await host.read('one', 'work', { maxChars: 500, query: '匹配词' });
  assert.equal(matchesFirst.matches.length, 20);
  assert.equal(matchesFirst.matchCount, 45);
  assert.equal(matchesFirst.nextMatchOffset, 20);
  const matchesSecond = await host.read('one', 'work', {
    snapshotId: matchesFirst.snapshotId, offset: 0, maxChars: 500, query: '匹配词',
    matchOffset: matchesFirst.nextMatchOffset,
  });
  assert.equal(matchesSecond.matches.length, 20);
  assert.match(matchesSecond.matches[0].snippet, /匹配词 20/u);
  assert.equal(matchesSecond.nextMatchOffset, 40);
  const matchesLast = await host.read('one', 'work', {
    snapshotId: matchesFirst.snapshotId, offset: 0, maxChars: 500, query: '匹配词',
    matchOffset: matchesSecond.nextMatchOffset,
  });
  assert.equal(matchesLast.matches.length, 5);
  assert.match(matchesLast.matches.at(-1).snippet, /匹配词 44/u);
  assert.equal(matchesLast.nextMatchOffset, null);
  assert.equal(matchesLast.capturedAt, matchesFirst.capturedAt);

  stage = '正文续读绑定首次读取快照';
  await host.open('one', 'work', base + '/dynamic');
  const firstRead = await host.read('one', 'work', { maxChars: 500 });
  assert.ok(firstRead.snapshotId);
  assert.equal(firstRead.nextOffset, 500);
  assert.ok(!Number.isNaN(Date.parse(firstRead.capturedAt)));
  await new Promise(resolve => setTimeout(resolve, 500));
  await assert.rejects(host.read('one', 'work', {
    snapshotId: firstRead.snapshotId, offset: firstRead.nextOffset, includeValues: true,
  }), error => error.code === 40001 && /采集范围不同/u.test(error.message));
  const secondRead = await host.read('one', 'work', {
    snapshotId: firstRead.snapshotId, offset: firstRead.nextOffset, maxChars: 500,
  });
  assert.equal(secondRead.snapshotId, firstRead.snapshotId);
  assert.equal(secondRead.capturedAt, firstRead.capturedAt);
  assert.equal(secondRead.viewportText, '');
  assert.equal(firstRead.text + secondRead.text, dynamicPageText);
  const refreshed = await host.read('one', 'work', { maxChars: 500 });
  assert.match(refreshed.text, /页面内容已动态改写/u);
  assert.notEqual(refreshed.capturedAt, firstRead.capturedAt);
  await host.open('one', 'work', base + '/article');
  await assert.rejects(host.read('one', 'work', {
    snapshotId: firstRead.snapshotId, offset: firstRead.nextOffset,
  }), error => error.code === 40901 && /快照已失效/u.test(error.message));

  stage = '正文按语义树子节点顺序保持标题与正文对应';
  await host.open('one', 'work', base + '/ordered');
  const ordered = await host.read('one', 'work', { maxChars: 500 });
  const order = ['标题一', '正文一', '标题二', '正文二'].map(text => ordered.text.indexOf(text));
  assert.ok(order.every(index => index >= 0), ordered.text);
  assert.deepEqual([...order].sort((a, b) => a - b), order, ordered.text);

  stage = '站内链接按浏览器 base href 解析';
  await host.open('one', 'work', base + '/base');
  const based = await host.read('one', 'work', { maxChars: 500 });
  assert.ok(based.links.some(link => link.text === '查看详情' && link.url === base + '/wiki/details'),
    JSON.stringify(based.links));

  stage = '新窗口被拦截时点击仍记为已发出';
  await host.open('one', 'work', base + '/popup');
  observed = await host.observe('one', 'work');
  const popupButton = observed.elements.find(element => element.name === '打开新窗口');
  const popupClick = await host.act('one', 'work', {
    action: 'click', targetId: popupButton.targetId, observationId: observed.lastObservationId,
  });
  assert.equal(popupClick.lastAction.state, 'dispatched');
  assert.match(popupClick.error ?? '', /新窗口已拦截/u);
  assert.equal((await host.observe('one', 'work')).url, base + '/popup');

  stage = '提交成功但回执丢失：记为结果未知，同一个提交不会被自动重放';
  const manager = new BrowserManager({ session: id => ({ id }), append() {} }, () => {}, host);
  const countUntil = async expected => {
    for (let i = 0; i < 90 && submissions < expected; i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(submissions, expected);
  };
  try {
    await manager.open('two', base + '/lost-receipt', 'work');
    let seen = await manager.observe('two');
    const submitAgain = extra => ({
      action: 'click', targetId: seen.elements.find(element => element.name === '提交').targetId, observationId: seen.lastObservationId, ...extra,
    });
    const lost = await manager.act('two', submitAgain());
    assert.equal(lost.lastAction.state, 'unknown');
    assert.match(lost.lastAction.error, /响应超时/u);
    assert.equal(submissions, 0, '按下尚未处理完，提交还没发生');
    await countUntil(1);
    // 页面恢复后重新观察，原样再点两次都被拦下：提交不会重复。
    seen = await manager.observe('two');
    await assert.rejects(manager.act('two', submitAgain()), error => error.code === 40902 && /^action_replay_blocked:/u.test(error.message));
    await assert.rejects(manager.act('two', submitAgain()), error => /^action_replay_blocked:/u.test(error.message));
    assert.equal(manager.receipt('two').state, 'unknown');
    assert.equal(submissions, 1);
    // 中间滚动一次再重新观察，也不代表这次提交有了结论：原样再点仍然被拦下。
    await manager.act('two', { action: 'scroll', deltaY: 200, observationId: seen.lastObservationId });
    seen = await manager.observe('two');
    await assert.rejects(manager.act('two', submitAgain()),
      error => error.code === 40902 && /^action_replay_blocked:/u.test(error.message));
    assert.equal(manager.receipt('two').action, 'scroll');
    assert.equal(submissions, 1);
    // 确认未生效后显式重试：才会发出第二次。
    const retried = await manager.act('two', submitAgain({ retry: true }));
    assert.equal(retried.lastAction.state, 'unknown');
    await countUntil(2);
  } finally {
    await manager.close();
  }

  stage = '延迟的新窗口请求保留到下一次读取';
  await host.open('one', 'work', base + '/delayed-popup');
  observed = await host.observe('one', 'work');
  const delayedPopupButton = observed.elements.find(element => element.name === '稍后打开新窗口');
  const delayedClick = await host.act('one', 'work', {
    action: 'click', targetId: delayedPopupButton.targetId, observationId: observed.lastObservationId,
  });
  assert.equal(delayedClick.url, base + '/delayed-popup');
  await new Promise(resolve => setTimeout(resolve, 100));
  await assert.rejects(host.observe('one', 'work'),
    error => error.code === 40001 && /新窗口已拦截/u.test(error.message));
  assert.equal((await host.observe('one', 'work')).url, base + '/delayed-popup');

  stage = '关闭网页并保留持久化登录态';
  assert.equal((await work.cookies.get({ name: 'test' }))[0].value, 'work');
  await host.closePage('one', 'work');
  assert.ok(!BrowserWindow.getAllWindows().some(window => window.webContents.getURL() === base + '/delayed-popup'));
  assert.equal((await host.observe('one', 'work')).isOpen, false);
  await host.open('one', 'work', base);
  assert.equal((await work.cookies.get({ name: 'test' }))[0].value, 'work');

  stage = '长期闲置的隐藏窗口自动回收并保护等待接管页面';
  const reclaimHost = createBrowserHost({ hiddenWindowIdleMs: 120 });
  idleHost = reclaimHost;
  await reclaimHost.open('idle', 'work', base + '/ordered?marker=idle');
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.ok(!BrowserWindow.getAllWindows().some(window => window.webContents.getURL().includes('marker=idle')));
  assert.equal((await reclaimHost.observe('idle', 'work')).isOpen, false);
  await reclaimHost.open('handoff', 'work', base + '/login');
  await reclaimHost.requestHumanHandoff('handoff', 'work');
  await reclaimHost.setVisibility('handoff', 'work', false);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal((await reclaimHost.setVisibility('handoff', 'work', true)).isOpen, true);
  await reclaimHost.resolveHandoff('handoff', 'work', 'resume');
  await reclaimHost.setVisibility('handoff', 'work', false);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal((await reclaimHost.observe('handoff', 'work')).isOpen, false);
  await reclaimHost.close();
  idleHost = undefined;

  stage = '批量填表、回读校验与等待联带观察';
  await host.open('one', 'work', base + '/batch-form');
  observed = await host.observe('one', 'work');
  const findEl = name => observed.elements.find(element => element.name === name);
  const filled = await host.act('one', 'work', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [
      { targetId: findEl('Name').targetId, kind: 'type', text: 'CreaOne' },
      { targetId: findEl('Qty').targetId, kind: 'type', text: '42' },
      { targetId: findEl('Pick').targetId, kind: 'select', text: 'Second' },
      { targetId: findEl('Agree').targetId, kind: 'check' },
      { targetId: findEl('Keep').targetId, kind: 'check' },
    ],
    observeAfter: true,
  });
  assert.equal(filled.lastAction.state, 'dispatched', JSON.stringify(filled.lastAction));
  assert.equal(filled.lastAction.fields?.length, 5);
  assert.ok(filled.lastAction.fields.every(field => field.status === 'verified'), JSON.stringify(filled.lastAction.fields));
  assert.ok(filled.lastObservationId, 'observeAfter 应直接返回新 observationId');
  const submitBtn = filled.elements.find(element => element.name === 'Submit');
  assert.ok(submitBtn, JSON.stringify(filled.elements));
  const submitted = await host.act('one', 'work', {
    observationId: filled.lastObservationId,
    action: 'click',
    targetId: submitBtn.targetId,
    waitFor: { urlContains: '/next', text: 'Back', timeoutMs: 3000 },
    observeAfter: true,
  });
  assert.equal(submitted.lastAction.state, 'dispatched');
  assert.equal(submitted.lastAction.waitMatched, true, JSON.stringify(submitted.lastAction));
  assert.equal(submitted.url, base + '/next?name=CreaOne&qty=42&pick=Dos&agree=on&keep=on');
  assert.ok(submitted.lastObservationId, '跳转等待命中后应直接附带新页面 observationId');

  stage = '批量填表回读不符立即中止且禁用控件预检拒绝';
  await host.open('one', 'work', base + '/tamper-form');
  observed = await host.observe('one', 'work');
  const tamperResult = await host.act('one', 'work', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [
      { targetId: findEl('Tamper').targetId, kind: 'type', text: 'ValidValue' },
      { targetId: findEl('Second').targetId, kind: 'type', text: 'ShouldNotWrite' },
    ],
    observeAfter: true,
  });
  assert.equal(tamperResult.lastAction.state, 'unknown', JSON.stringify(tamperResult.lastAction));
  assert.deepEqual(tamperResult.lastAction.fields.map(field => field.status), ['mismatch', 'skipped']);
  assert.equal(tamperResult.lastObservationId, null, '回读不符时不附带新观察');
  const readTamper = await host.read('one', 'work', { includeValues: true });
  assert.doesNotMatch(readTamper.text, /ShouldNotWrite/u);
  observed = await host.observe('one', 'work');
  await assert.rejects(host.act('one', 'work', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [
      { targetId: findEl('Second').targetId, kind: 'type', text: 'NoSideEffect' },
      { targetId: findEl('Locked').targetId, kind: 'type', text: 'Blocked' },
    ],
  }), error => error.code === 40001 && /禁用/u.test(error.message));

  stage = '批量填表拒绝跨表单字段且下拉回滚保留 mismatch 回执';
  await host.open('one', 'work', base + '/two-forms');
  observed = await host.observe('one', 'work');
  await assert.rejects(host.act('one', 'work', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [
      { targetId: findEl('First Field').targetId, kind: 'type', text: 'new first' },
      { targetId: findEl('Second Field').targetId, kind: 'type', text: 'new second' },
    ],
  }), error => error.code === 40001 && /不属于同一表单/u.test(error.message));
  const readCrossForms = await host.read('one', 'work', { includeValues: true });
  assert.match(readCrossForms.text, /First Field：old first/u);
  assert.match(readCrossForms.text, /Second Field：old second/u);
  assert.doesNotMatch(readCrossForms.text, /new first|new second/u);

  await host.open('one', 'work', base + '/custom-single');
  observed = await host.observe('one', 'work');
  await assert.rejects(host.act('one', 'work', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [
      { targetId: findEl('Custom Single').targetId, kind: 'type', text: 'BatchWouldWrite' },
      { targetId: findEl('Native Field').targetId, kind: 'type', text: 'BatchWouldWrite' },
    ],
  }), error => error.code === 40001 && /每次只填写一个字段/u.test(error.message));
  const readCustomRejected = await host.read('one', 'work', { includeValues: true });
  assert.match(readCustomRejected.text, /Native Field：old native/u);
  assert.doesNotMatch(readCustomRejected.text, /BatchWouldWrite/u);
  observed = await host.observe('one', 'work');
  const customSingle = await host.act('one', 'work', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [{ targetId: findEl('Custom Single').targetId, kind: 'type', text: 'single written' }],
  });
  assert.equal(customSingle.lastAction.state, 'dispatched', JSON.stringify(customSingle.lastAction));
  assert.deepEqual(customSingle.lastAction.fields.map(field => field.status), ['verified']);
  const readCustomSingle = await host.read('one', 'work', { includeValues: true });
  assert.match(readCustomSingle.text, /single written/u);

  await host.open('one', 'work', base + '/revert-form');
  observed = await host.observe('one', 'work');
  const reverted = await host.act('one', 'work', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [
      { targetId: findEl('Reverting Pick').targetId, kind: 'select', text: 'Dos' },
      { targetId: findEl('After Revert').targetId, kind: 'type', text: 'ShouldNotWrite' },
    ],
  });
  assert.equal(reverted.lastAction.state, 'unknown', JSON.stringify(reverted.lastAction));
  assert.deepEqual(reverted.lastAction.fields.map(field => field.status), ['mismatch', 'skipped']);
  const readReverted = await host.read('one', 'work', { includeValues: true });
  assert.match(readReverted.text, /Reverting Pick[^：\n]*：Uno/u);
  assert.doesNotMatch(readReverted.text, /ShouldNotWrite/u);

  stage = '批量填表拒绝 .form 为空的嵌套控件，并在逐项写入前复核归属';
  await host.open('one', 'work', base + '/orphan-form');
  observed = await host.observe('one', 'work');
  await assert.rejects(host.act('one', 'work', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [
      { targetId: findEl('Orphan Native').targetId, kind: 'type', text: 'ShouldNotWrite' },
      { targetId: findEl('Outer Native').targetId, kind: 'type', text: 'ShouldNotWrite' },
    ],
  }), error => error.code === 40001 && /同一表单/u.test(error.message));
  const readOrphan = await host.read('one', 'work', { includeValues: true });
  assert.match(readOrphan.text, /Orphan Native：old orphan/u);
  assert.match(readOrphan.text, /Outer Native：old outer/u);
  assert.doesNotMatch(readOrphan.text, /ShouldNotWrite/u);

  await host.open('one', 'work', base + '/moving-form');
  observed = await host.observe('one', 'work');
  const moved = await host.act('one', 'work', {
    observationId: observed.lastObservationId,
    action: 'fill_form',
    fields: [
      { targetId: findEl('Move First').targetId, kind: 'type', text: 'first written' },
      { targetId: findEl('Move Second').targetId, kind: 'type', text: 'ShouldNotWrite' },
    ],
  });
  assert.equal(moved.lastAction.state, 'unknown', JSON.stringify(moved.lastAction));
  assert.deepEqual(moved.lastAction.fields.map(field => field.status), ['verified', 'skipped']);
  assert.match(moved.lastAction.error, /同一表单/u);
  const readMoved = await host.read('one', 'work', { includeValues: true });
  assert.match(readMoved.text, /Move First：first written/u);
  assert.match(readMoved.text, /Move Second：old second/u);
  assert.doesNotMatch(readMoved.text, /ShouldNotWrite/u);

  stage = '批量填表运行中取消后保留已完成项并跳过剩余字段';
  await host.open('one', 'work', base + '/cancel-form');
  observed = await host.observe('one', 'work');
  const cancelController = new AbortController();
  abortBatchSignal = () => cancelController.abort();
  const cancelManager = new BrowserManager({ session: id => ({ id }), append() {} }, () => {}, host);
  try {
    await cancelManager.open('cancel', base + '/cancel-form', 'work');
    const cancelObserved = await cancelManager.observe('cancel', 'work');
    const cancelName = name => cancelObserved.elements.find(element => element.name === name);
    const cancelled = await cancelManager.act('cancel', {
      observationId: cancelObserved.lastObservationId,
      action: 'fill_form',
      fields: [
        { targetId: cancelName('Cancel First').targetId, kind: 'type', text: 'first written' },
        { targetId: cancelName('Cancel Second').targetId, kind: 'type', text: 'ShouldNotWrite' },
      ],
    }, { sessionId: 'cancel', turnId: 'cancel-turn', signal: cancelController.signal });
    assert.equal(cancelController.signal.aborted, true);
    assert.equal(cancelled.lastAction.state, 'unknown', JSON.stringify(cancelled.lastAction));
    assert.deepEqual(cancelled.lastAction.fields.map(field => field.status), ['verified', 'skipped']);
    const readCancelled = await host.read('cancel', 'work', { includeValues: true });
    assert.match(readCancelled.text, /Cancel First：first written/u);
    assert.doesNotMatch(readCancelled.text, /ShouldNotWrite/u);
  } finally {
    abortBatchSignal = undefined;
    await cancelManager.close();
  }

  stage = '批量填表聚焦后取消时当前字段也不写入';
  const focusCancelController = new AbortController();
  abortBatchSignal = () => focusCancelController.abort();
  const focusCancelManager = new BrowserManager({ session: id => ({ id }), append() {} }, () => {}, host);
  try {
    await focusCancelManager.open('focus-cancel', base + '/cancel-focus-form', 'work');
    const focusWindow = BrowserWindow.getAllWindows().find(window =>
      window.webContents.getURL() === base + '/cancel-focus-form');
    assert.ok(focusWindow, '聚焦取消场景需要可见窗口以触发表单 focus 事件');
    focusWindow.show();
    focusWindow.focus();
    focusWindow.webContents.focus();
    await new Promise(resolve => setTimeout(resolve, 80));
    const focusCancelObserved = await focusCancelManager.observe('focus-cancel', 'work');
    const focusCancelName = name => focusCancelObserved.elements.find(element => element.name === name);
    const focusCancelled = await focusCancelManager.act('focus-cancel', {
      observationId: focusCancelObserved.lastObservationId,
      action: 'fill_form',
      fields: [
        { targetId: focusCancelName('Focus Cancel First').targetId, kind: 'type', text: 'ShouldNotWrite' },
        { targetId: focusCancelName('Focus Cancel Second').targetId, kind: 'type', text: 'ShouldNotWrite' },
      ],
    }, { sessionId: 'focus-cancel', turnId: 'focus-cancel-turn', signal: focusCancelController.signal });
    assert.equal(focusCancelController.signal.aborted, true);
    assert.equal(focusCancelled.lastAction.state, 'not_dispatched', JSON.stringify(focusCancelled.lastAction));
    assert.deepEqual(focusCancelled.lastAction.fields.map(field => field.status), ['skipped', 'skipped']);
    const readFocusCancelled = await host.read('focus-cancel', 'work', { includeValues: true });
    assert.match(readFocusCancelled.text, /Focus Cancel First：old focus/u);
    assert.match(readFocusCancelled.text, /Focus Cancel Second：old second/u);
    assert.doesNotMatch(readFocusCancelled.text, /ShouldNotWrite/u);
  } finally {
    abortBatchSignal = undefined;
    await focusCancelManager.close();
  }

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
let idleHost;
let stage = '启动 Electron';
const timeout = setTimeout(() => {
  console.error('Electron 实窗浏览器验证超时：' + stage);
  app.exit(124);
}, 45_000);
void app.whenReady().then(verifyBrowserHost).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(async exitCode => {
  try { await host?.close(); } finally {
    await idleHost?.close();
    server.closeAllConnections();
    server.close();
    clearTimeout(timeout);
    app.exit(exitCode);
  }
});
