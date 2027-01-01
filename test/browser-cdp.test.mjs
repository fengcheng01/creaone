import assert from 'node:assert/strict';
import test from 'node:test';
import {
  advanceTablePagination, collectPageContent, collectPageSnapshot, collectPaginatedTables, collectTargets,
  dispatchBrowserAction, markDispatch, mergePaginatedTableRows, pageContentFromSnapshot, scrollSnapshotIntoView,
} from '../electron/browser-cdp.ts';
import { browserReadSchema } from '../src/shared/contract.ts';

const border = (x, y, width, height) => [x, y, x + width, y, x + width, y + height, x, y + height];

function contents() {
  return {
    getURL: () => 'https://example.test/',
    navigationHistory: { canGoBack: () => false, goBack() {} },
    reload() {},
  };
}

test('观察结果达到 150 项上限时优先保留当前视口内的控件', async () => {
  const nodes = Array.from({ length: 160 }, (_, index) => ({
    backendDOMNodeId: index + 1,
    ignored: false,
    role: { value: 'button' },
    name: { value: index < 155 ? `上方 ${index}` : `底部操作 ${index - 155}` },
  }));
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') {
      const index = params.backendNodeId - 1;
      return { model: { border: index < 155
        ? border(20, 1000 + index * 32, 180, 28)
        : border(20, 100 + (index - 155) * 32, 180, 28) } };
    }
    if (method === 'DOM.describeNode') return { node: { localName: 'button' } };
    throw new Error('Unexpected CDP command ' + method);
  };

  const targets = await collectTargets(send, 'observation');
  const elements = [...targets.values()].map(target => target.element);
  assert.equal(elements.length, 150);
  assert.deepEqual(elements.slice(0, 5).map(element => element.name),
    ['底部操作 0', '底部操作 1', '底部操作 2', '底部操作 3', '底部操作 4']);
  assert.deepEqual(elements.slice(0, 5).map(element => element.targetId),
    ['observation:1', 'observation:2', 'observation:3', 'observation:4', 'observation:5']);
});

test('八千个控件按批量布局快照筛选视口，不逐项测量整页', async () => {
  const count = 8_000;
  const pageY = 100_000;
  const nodes = Array.from({ length: count }, (_, index) => ({
    backendDOMNodeId: index + 1,
    ignored: false,
    role: { value: 'button' },
    name: { value: index >= count - 150 ? `底部操作 ${index - (count - 150)}` : `长列表 ${index}` },
  }));
  let snapshotCalls = 0;
  let boxCalls = 0;
  let describeCalls = 0;
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY } };
    }
    if (method === 'DOMSnapshot.captureSnapshot') {
      snapshotCalls++;
      return {
        documents: [{
          nodes: { backendNodeId: nodes.map(node => node.backendDOMNodeId) },
          layout: {
            nodeIndex: nodes.map((_, index) => index),
            bounds: nodes.map((_, index) => {
              const visibleIndex = index - (count - 150);
              return index >= count - 150
                ? [20, pageY + 40 + visibleIndex * 32, 180, 28]
                : [20, pageY + 1000 + index * 32, 180, 28];
            }),
          },
        }],
      };
    }
    if (method === 'DOM.describeNode') {
      describeCalls++;
      return { node: { localName: 'button' } };
    }
    if (method === 'DOM.getBoxModel') {
      boxCalls++;
      throw new Error('不应逐项测量布局');
    }
    throw new Error('Unexpected CDP command ' + method);
  };

  const targets = await collectTargets(send, 'large-observation');
  const elements = [...targets.values()].map(target => target.element);
  assert.equal(elements.length, 150);
  assert.deepEqual(elements.slice(0, 5).map(element => element.name),
    ['底部操作 0', '底部操作 1', '底部操作 2', '底部操作 3', '底部操作 4']);
  assert.equal(snapshotCalls, 1);
  assert.equal(describeCalls, 150);
  assert.equal(boxCalls, 0);
});

test('八千段正文按批量布局快照生成视口摘要，不逐项测量整页', async () => {
  const count = 8_000;
  const pageY = 100_000;
  const nodes = Array.from({ length: count }, (_, index) => ({
    backendDOMNodeId: index + 1,
    ignored: false,
    role: { value: 'StaticText' },
    name: { value: `段落 ${index} ${'甲'.repeat(32)}` },
  }));
  let snapshotCalls = 0;
  let boxCalls = 0;
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY } };
    }
    if (method === 'DOMSnapshot.captureSnapshot') {
      snapshotCalls++;
      return {
        documents: [{
          nodes: { backendNodeId: nodes.map(node => node.backendDOMNodeId) },
          layout: {
            nodeIndex: nodes.map((_, index) => index),
            bounds: nodes.map((_, index) => index >= count - 20
              ? [20, pageY + 40 + (index - (count - 20)) * 20, 700, 18]
              : [20, pageY + 1000 + index * 20, 700, 18]),
          },
        }],
      };
    }
    if (method === 'DOM.getBoxModel') {
      boxCalls++;
      throw new Error('不应逐项测量正文布局');
    }
    throw new Error('Unexpected CDP command ' + method);
  };

  const snapshot = await collectPageSnapshot(send, { url: 'https://example.test/long', title: '长文' });
  assert.equal(snapshot.sourceTruncated, true);
  assert.match(snapshot.text, /^段落 0/u);
  assert.doesNotMatch(snapshot.text, /段落 7999/u);
  assert.equal(snapshot.viewportText.split('\n').length, 20);
  assert.match(snapshot.viewportText, /^段落 7980/u);
  assert.match(snapshot.viewportText, /段落 7999/u);
  assert.equal(snapshot.viewportOffset, null);
  assert.equal(snapshotCalls, 1);
  assert.equal(boxCalls, 0);
});

async function clickTarget(hitAt) {
  const events = [];
  const send = async (method, params) => {
    if (method === 'DOM.describeNode') return { node: { localName: 'button', attributes: [] } };
    if (method === 'DOM.scrollIntoViewIfNeeded') return {};
    if (method === 'DOM.getBoxModel') return { model: { border: border(100, 100, 160, 60) } };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'object-' + params.backendNodeId } };
    if (method === 'Runtime.callFunctionOn') {
      const [x, y] = params.arguments.map(argument => argument.value);
      return { result: { value: params.objectId === 'object-' + hitAt(x, y) } };
    }
    if (method === 'Runtime.releaseObject') return {};
    if (method === 'Input.dispatchMouseEvent') {
      events.push(params);
      return {};
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const target = {
    nodeId: 10,
    element: { targetId: 'observation:1', role: 'button', name: '目标 A', tag: 'button' },
  };
  await dispatchBrowserAction(contents(), send, { observationId: 'observation', action: 'click', targetId: 'observation:1' }, target);
  return events;
}

test('目标完全被遮挡时拒绝点击，不向遮挡元素发送鼠标事件', async () => {
  const events = [];
  const send = async (method, params) => {
    if (method === 'DOM.describeNode') return { node: { localName: 'button', attributes: [] } };
    if (method === 'DOM.scrollIntoViewIfNeeded') return {};
    if (method === 'DOM.getBoxModel') return { model: { border: border(100, 100, 160, 60) } };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'object-' + params.backendNodeId } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: false } };
    if (method === 'Runtime.releaseObject') return {};
    if (method === 'Input.dispatchMouseEvent') events.push(params);
    return {};
  };
  const target = {
    nodeId: 10,
    element: { targetId: 'observation:1', role: 'button', name: '目标 A', tag: 'button' },
  };
  await assert.rejects(
    dispatchBrowserAction(contents(), send, { observationId: 'observation', action: 'click', targetId: 'observation:1' }, target),
    error => error.code === 40001 && /目标被遮挡/u.test(error.message)
  );
  assert.deepEqual(events, []);
});

test('中心被遮挡但仍有可点击区域时只点击目标自身的命中点', async () => {
  const events = await clickTarget((x) => x >= 150 ? 20 : 10);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'mousePressed');
  assert.equal(events[1].type, 'mouseReleased');
  assert.equal(events[0].x, 140);
  assert.equal(events[0].y, 130);
});

test('页面读取按无障碍子节点顺序保留标题与正文对应关系', async () => {
  const nodes = [
    { nodeId: 'title-one', parentId: 'root', backendDOMNodeId: 1, ignored: false,
      role: { value: 'heading' }, name: { value: '标题一' },
      properties: [{ name: 'level', value: { value: 2 } }] },
    { nodeId: 'title-two', parentId: 'root', backendDOMNodeId: 2, ignored: false,
      role: { value: 'heading' }, name: { value: '标题二' },
      properties: [{ name: 'level', value: { value: 2 } }] },
    { nodeId: 'body-one', parentId: 'root', backendDOMNodeId: 3, ignored: false,
      role: { value: 'StaticText' }, name: { value: '正文一' } },
    { nodeId: 'body-two', parentId: 'root', backendDOMNodeId: 4, ignored: false,
      role: { value: 'StaticText' }, name: { value: '正文二' } },
    { nodeId: 'root', childIds: ['title-one', 'body-one', 'title-two', 'body-two'], ignored: true },
  ];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, params.backendNodeId * 50, 200, 28) } };
    throw new Error('Unexpected CDP command ' + method);
  };
  const page = await collectPageContent(send, { url: 'https://example.test/doc', title: '文档' });
  assert.equal(page.text, ['## 标题一', '正文一', '## 标题二', '正文二'].join('\n'));
});

test('页面读取使用浏览器解析后的链接并单独返回当前视口摘要', async () => {
  const nodes = [
    { nodeId: 'old', backendDOMNodeId: 1, ignored: false, role: { value: 'StaticText' }, name: { value: '上方旧内容' } },
    { nodeId: 'heading', backendDOMNodeId: 2, ignored: false, role: { value: 'heading' }, name: { value: '当前问题' },
      properties: [{ name: 'level', value: { value: 2 } }] },
    { nodeId: 'heading-text', parentId: 'heading', backendDOMNodeId: 3, ignored: false,
      role: { value: 'StaticText' }, name: { value: '当前问题' } },
    { nodeId: 'paragraph', backendDOMNodeId: 4, ignored: false, role: { value: 'StaticText' }, name: { value: '这里描述当前问题。' } },
    { nodeId: 'link', backendDOMNodeId: 5, ignored: false, role: { value: 'link' }, name: { value: '打开详情' } },
    { nodeId: 'link-text', parentId: 'link', backendDOMNodeId: 6, ignored: false,
      role: { value: 'StaticText' }, name: { value: '打开详情' } },
    { nodeId: 'unsafe-link', backendDOMNodeId: 7, ignored: false, role: { value: 'link' }, name: { value: '危险链接' } },
    { nodeId: 'field', backendDOMNodeId: 8, ignored: false, role: { value: 'textbox' },
      name: { value: '状态' }, value: { value: '处理中' } },
    { nodeId: 'bottom', backendDOMNodeId: 9, ignored: false, role: { value: 'StaticText' }, name: { value: '底部内容' } },
  ];
  const boxes = new Map([
    [1, border(20, 1000, 180, 24)], [2, border(20, 40, 180, 30)], [4, border(20, 80, 220, 24)],
    [5, border(20, 120, 160, 28)], [7, border(20, 160, 160, 28)], [8, border(20, 200, 180, 30)],
    [9, border(20, 1100, 180, 24)],
  ]);
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') {
      const box = boxes.get(params.backendNodeId);
      if (!box) throw new Error('No box');
      return { model: { border: box } };
    }
    if (method === 'DOM.resolveNode') return { object: { objectId: 'link-' + params.backendNodeId } };
    if (method === 'Runtime.callFunctionOn') {
      return { result: { value: params.objectId === 'link-5'
        ? 'https://example.test/base/issues/42' : 'javascript:alert(1)' } };
    }
    if (method === 'Runtime.releaseObject') return {};
    throw new Error('Unexpected CDP command ' + method);
  };
  const page = await collectPageContent(send, { url: 'https://example.test/board', title: '看板' }, { maxChars: 500 });
  assert.equal(page.text, [
    '上方旧内容',
    '## 当前问题',
    '这里描述当前问题。',
    '[链接] 打开详情',
    '[链接] 危险链接',
    '[输入框] 状态',
    '底部内容',
  ].join('\n'));
  assert.equal(page.viewportText, [
    '## 当前问题',
    '这里描述当前问题。',
    '[链接] 打开详情',
    '[链接] 危险链接',
    '[输入框] 状态',
  ].join('\n'));
  assert.equal(page.viewportOffset, 6);
  assert.deepEqual(page.headings, [{ text: '当前问题', level: 2, offset: 6 }]);
  assert.deepEqual(page.links, [{ text: '打开详情', url: 'https://example.test/base/issues/42', offset: 24 }]);
  assert.equal(page.nextOffset, null);
});

test('视口偏移定位首个可见段落，并可从同一快照继续读取', async () => {
  const nodes = [
    { nodeId: 'old', backendDOMNodeId: 1, ignored: false,
      role: { value: 'StaticText' }, name: { value: '上方旧内容' } },
    { nodeId: 'heading', backendDOMNodeId: 2, ignored: false,
      role: { value: 'heading' }, name: { value: '当前段落' },
      properties: [{ name: 'level', value: { value: 2 } }] },
    { nodeId: 'body', backendDOMNodeId: 3, ignored: false,
      role: { value: 'StaticText' }, name: { value: '眼前正文' } },
    { nodeId: 'root', childIds: ['old', 'heading', 'body'], ignored: true },
  ];
  const boxes = new Map([
    [1, border(20, 1000, 220, 28)], [2, border(20, 40, 220, 28)], [3, border(20, 80, 220, 28)],
  ]);
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: boxes.get(params.backendNodeId) } };
    throw new Error('Unexpected CDP command ' + method);
  };
  const snapshot = await collectPageSnapshot(send, { url: 'https://example.test/viewport', title: '当前段落' });
  assert.equal(snapshot.viewportOffset, 6);
  assert.equal(snapshot.viewportText, '## 当前段落\n眼前正文');
  assert.deepEqual(snapshot.anchors, [
    { offset: 0, backendNodeId: 1 },
    { offset: 6, backendNodeId: 2 },
    { offset: 14, backendNodeId: 3 },
  ]);
  const content = pageContentFromSnapshot(snapshot, {
    offset: snapshot.viewportOffset, maxChars: 500,
  }, 'snapshot-1');
  assert.equal(content.text, snapshot.viewportText);
  assert.equal(content.viewportText, '');
  assert.equal(content.viewportOffset, null);
});

test('正文快照偏移滚动到最近的正文块并拒绝快照范围外位置', async () => {
  const snapshot = {
    text: '开头🙂\n## 章节\n正文',
    anchors: [
      { offset: 0, backendNodeId: 10 },
      { offset: 4, backendNodeId: 20 },
      { offset: 10, backendNodeId: 30 },
    ],
  };
  const scrolled = [];
  const send = async (method, params) => {
    assert.equal(method, 'DOM.scrollIntoViewIfNeeded');
    scrolled.push(params.backendNodeId);
  };
  await scrollSnapshotIntoView(send, snapshot, 8);
  assert.deepEqual(scrolled, [20]);
  await assert.rejects(scrollSnapshotIntoView(send, snapshot, Array.from(snapshot.text).length),
    error => error.code === 40001 && /超出当前快照范围/u.test(error.message));
  await assert.rejects(scrollSnapshotIntoView(send, { text: '纯文本', anchors: [] }, 0),
    error => error.code === 40001 && /不在当前快照的可滚动范围/u.test(error.message));
});

test('链接偏移按 Unicode 字符定位，并可在同一快照中读取所在段落', async () => {
  const nodes = [
    { nodeId: 'intro', backendDOMNodeId: 1, ignored: false,
      role: { value: 'StaticText' }, name: { value: '开头🙂' } },
    { nodeId: 'link', backendDOMNodeId: 2, ignored: false,
      role: { value: 'link' }, name: { value: '打开详情' } },
    { nodeId: 'link-text', parentId: 'link', backendDOMNodeId: 3, ignored: false,
      role: { value: 'StaticText' }, name: { value: '打开详情' } },
    { nodeId: 'root', childIds: ['intro', 'link', 'link-text'], ignored: true },
  ];
  const boxes = new Map([
    [1, border(20, 40, 220, 28)], [2, border(20, 80, 220, 28)],
  ]);
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: boxes.get(params.backendNodeId) } };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'link-2' } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: 'https://example.test/details/2' } };
    if (method === 'Runtime.releaseObject') return {};
    throw new Error('Unexpected CDP command ' + method);
  };
  const snapshot = await collectPageSnapshot(send, { url: 'https://example.test/', title: '链接' });
  assert.deepEqual(snapshot.links, [{ text: '打开详情', url: 'https://example.test/details/2', offset: 4 }]);
  assert.equal(Array.from(snapshot.text).slice(4).join(''), '[链接] 打开详情');
  const context = pageContentFromSnapshot(snapshot, { offset: snapshot.links[0].offset, maxChars: 500 }, 'snapshot-1');
  assert.match(context.text, /^\[链接\] 打开详情/u);
});

test('链接超出正文采集上限时保留地址但偏移为 null', async () => {
  const nodes = [
    { backendDOMNodeId: 1, ignored: false,
      role: { value: 'StaticText' }, name: { value: '甲'.repeat(200_001) } },
    { backendDOMNodeId: 2, ignored: false, role: { value: 'link' }, name: { value: '较远链接' } },
  ];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, params.backendNodeId * 40, 220, 28) } };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'link-2' } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: 'https://example.test/far' } };
    if (method === 'Runtime.releaseObject') return {};
    throw new Error('Unexpected CDP command ' + method);
  };
  const snapshot = await collectPageSnapshot(send, { url: 'https://example.test/', title: '长文' });
  assert.deepEqual(snapshot.links, [{ text: '较远链接', url: 'https://example.test/far', offset: null }]);
});

test('标题偏移按 Unicode 字符定位，并可在同一快照中直接续读章节', async () => {
  const nodes = [
    { nodeId: 'intro', backendDOMNodeId: 1, ignored: false,
      role: { value: 'StaticText' }, name: { value: '开头🙂' } },
    { nodeId: 'title-one', backendDOMNodeId: 2, ignored: false,
      role: { value: 'heading' }, name: { value: '第一章' },
      properties: [{ name: 'level', value: { value: 2 } }] },
    { nodeId: 'body-one', backendDOMNodeId: 3, ignored: false,
      role: { value: 'StaticText' }, name: { value: '正文一' } },
    { nodeId: 'title-two', backendDOMNodeId: 4, ignored: false,
      role: { value: 'heading' }, name: { value: '第二章' },
      properties: [{ name: 'level', value: { value: 3 } }] },
    { nodeId: 'body-two', backendDOMNodeId: 5, ignored: false,
      role: { value: 'StaticText' }, name: { value: '正文二' } },
    { nodeId: 'root', childIds: ['intro', 'title-one', 'body-one', 'title-two', 'body-two'], ignored: true },
  ];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, params.backendNodeId * 40, 220, 28) } };
    throw new Error('Unexpected CDP command ' + method);
  };
  const snapshot = await collectPageSnapshot(send, { url: 'https://example.test/guide', title: '指南' });
  assert.deepEqual(snapshot.headings, [
    { text: '第一章', level: 2, offset: 4 },
    { text: '第二章', level: 3, offset: 15 },
  ]);
  const points = Array.from(snapshot.text);
  for (const heading of snapshot.headings) {
    assert.ok(points.slice(heading.offset).join('').startsWith(`${'#'.repeat(heading.level)} ${heading.text}`));
  }

  const first = pageContentFromSnapshot(snapshot, { maxChars: 500 }, 'snapshot-1');
  assert.equal(first.headings[0].offset, 4);
  const second = pageContentFromSnapshot(snapshot, {
    offset: first.headings[1].offset, maxChars: 500,
  }, 'snapshot-1');
  assert.ok(second.text.startsWith('### 第二章\n正文二'));
  assert.equal(second.headings.length, 0);
});

test('标题起点超出正文采集上限时不返回不可达偏移', async () => {
  const nodes = [
    { backendDOMNodeId: 1, ignored: false,
      role: { value: 'StaticText' }, name: { value: '甲'.repeat(200_001) } },
    { backendDOMNodeId: 2, ignored: false,
      role: { value: 'heading' }, name: { value: '不可达标题' },
      properties: [{ name: 'level', value: { value: 2 } }] },
  ];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, params.backendNodeId * 40, 220, 28) } };
    throw new Error('Unexpected CDP command ' + method);
  };
  const snapshot = await collectPageSnapshot(send, { url: 'https://example.test/long', title: '长文' });
  assert.equal(Array.from(snapshot.text).length, 200_000);
  assert.deepEqual(snapshot.headings, []);
});

test('页面读取兼容数字输入框和滑块的数值类型', async () => {
  const nodes = [
    { backendDOMNodeId: 1, ignored: false, role: { value: 'StaticText' }, name: { value: '普通正文' } },
    { backendDOMNodeId: 2, ignored: false, role: { value: 'spinbutton' }, name: { value: '数量' }, value: { value: 7 } },
    { backendDOMNodeId: 3, ignored: false, role: { value: 'slider' }, name: { value: '进度' }, value: { value: 42 } },
    { backendDOMNodeId: 4, ignored: false, role: { value: 'StaticText' }, name: { value: '后续正文' } },
  ];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, 40 + params.backendNodeId * 40, 200, 28) } };
    if (method === 'DOM.describeNode') {
      return { node: { localName: 'input', attributes: ['type', params.backendNodeId === 2 ? 'number' : 'range'] } };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const page = await collectPageContent(send, {
    url: 'https://example.test/form', title: '表单',
  }, { includeValues: true });
  assert.equal(page.text, [
    '普通正文',
    '[数字输入框] 数量：7',
    '[滑块] 进度：42',
    '后续正文',
  ].join('\n'));
  assert.equal(page.viewportText, page.text);
});

test('表单默认只返回标签与状态，显式开启后才包含未提交的值', async () => {
  const nodes = [
    { backendDOMNodeId: 1, ignored: false, role: { value: 'StaticText' }, name: { value: '普通正文' } },
    { backendDOMNodeId: 2, ignored: false, role: { value: 'textbox' }, name: { value: '备注' },
      value: { value: '未提交的测试草稿' }, properties: [{ name: 'disabled', value: { value: true } }] },
    { backendDOMNodeId: 3, ignored: false, role: { value: 'checkbox' }, name: { value: '同意条款' },
      properties: [{ name: 'checked', value: { value: true } }] },
    { backendDOMNodeId: 4, ignored: false, role: { value: 'slider' }, name: { value: '强度' },
      value: { value: 80 } },
  ];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, params.backendNodeId * 40, 200, 28) } };
    if (method === 'DOM.describeNode') {
      return { node: { localName: 'input', attributes: params.backendNodeId === 2
        ? ['type', 'text', 'autocomplete', 'off'] : ['type', 'range'] } };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const page = { url: 'https://example.test/form', title: '表单' };
  const redacted = await collectPageContent(send, page);
  assert.equal(redacted.text, [
    '普通正文', '[输入框] 备注（禁用）', '[复选框] 同意条款（已勾选）', '[滑块] 强度',
  ].join('\n'));
  assert.equal(redacted.includesValues, false);
  assert.deepEqual(redacted.redactions, ['formValues']);
  assert.doesNotMatch(redacted.text, /未提交的测试草稿|80/u);
  assert.ok(!Number.isNaN(Date.parse(redacted.capturedAt)));

  const included = await collectPageContent(send, page, { includeValues: true });
  assert.equal(included.includesValues, true);
  assert.deepEqual(included.redactions, []);
  assert.match(included.text, /\[输入框\] 备注（禁用）：未提交的测试草稿/u);
  assert.match(included.text, /\[滑块\] 强度：80/u);
});

test('密码与一次性验证码即使在显式读取值时也始终脱敏', async () => {
  const nodes = [
    { backendDOMNodeId: 1, ignored: false, role: { value: 'textbox' }, name: { value: '登录密码' },
      value: { value: 'ordinary-secret-value' },
      properties: [{ name: 'protected', value: { value: true } }] },
    { backendDOMNodeId: 2, ignored: false, role: { value: 'textbox' }, name: { value: '一次性验证码' },
      value: { value: '748219' },
      properties: [{ name: 'autocomplete', value: { value: 'one-time-code' } }] },
    { backendDOMNodeId: 3, ignored: false, role: { value: 'textbox' }, name: { value: '备注' },
      value: { value: '可以读取的普通输入' } },
  ];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, params.backendNodeId * 40, 220, 28) } };
    if (method === 'DOM.describeNode') {
      const attributes = params.backendNodeId === 1 ? ['type', 'password']
        : params.backendNodeId === 2 ? ['type', 'text', 'autocomplete', 'one-time-code']
          : ['type', 'text', 'autocomplete', 'off'];
      return { node: { localName: 'input', attributes } };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const included = await collectPageContent(send, {
    url: 'https://example.test/login', title: '登录',
  }, { includeValues: true });
  assert.equal(included.text, [
    '[输入框] 登录密码：••••••',
    '[输入框] 一次性验证码：••••••',
    '[输入框] 备注：可以读取的普通输入',
  ].join('\n'));
  assert.doesNotMatch(included.text, /ordinary-secret-value|748219/u);
});

test('AXTree 未暴露属性时仍按真实 DOM 的 type 与 autocomplete 脱敏', async () => {
  const nodes = [
    { backendDOMNodeId: 1, ignored: false, role: { value: 'textbox' }, name: { value: '登录密码' },
      value: { value: 'dom-password-secret' } },
    { backendDOMNodeId: 2, ignored: false, role: { value: 'textbox' }, name: { value: '一次性验证码' },
      value: { value: '619284' } },
    { backendDOMNodeId: 3, ignored: false, role: { value: 'textbox' }, name: { value: '备注' },
      value: { value: '可读取备注' } },
  ];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, params.backendNodeId * 40, 220, 28) } };
    if (method === 'DOM.describeNode') {
      const attributes = params.backendNodeId === 1 ? ['type', 'password']
        : params.backendNodeId === 2 ? ['type', 'text', 'autocomplete', 'one-time-code']
          : ['type', 'text', 'autocomplete', 'off'];
      return { node: { localName: 'input', attributes } };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const included = await collectPageContent(send, {
    url: 'https://example.test/login', title: '登录',
  }, { includeValues: true });
  assert.equal(included.text, [
    '[输入框] 登录密码：••••••',
    '[输入框] 一次性验证码：••••••',
    '[输入框] 备注：可读取备注',
  ].join('\n'));
  assert.doesNotMatch(included.text, /dom-password-secret|619284/u);
});

test('无法核对真实 DOM 属性时默认隐藏字段值，已确认的普通备注仍可读取', async () => {
  const nodes = [
    { backendDOMNodeId: 1, ignored: false, role: { value: 'textbox' }, name: { value: '验证码' },
      value: { value: '无法核对属性的验证码' } },
    { backendDOMNodeId: 2, ignored: false, role: { value: 'textbox' }, name: { value: '备注' },
      value: { value: '可读取的普通备注' } },
  ];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, params.backendNodeId * 40, 220, 28) } };
    if (method === 'DOM.describeNode') {
      if (params.backendNodeId === 1) throw new Error('节点已失效');
      return { node: { localName: 'input', attributes: ['type', 'text', 'autocomplete', 'off'] } };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const included = await collectPageContent(send, {
    url: 'https://example.test/form', title: '表单',
  }, { includeValues: true });
  assert.equal(included.text, [
    '[输入框] 验证码：••••••',
    '[输入框] 备注：可读取的普通备注',
  ].join('\n'));
  assert.doesNotMatch(included.text, /无法核对属性的验证码/u);
});

test('读取期间页面导航会丢弃旧 AXTree 并按新文档重新读取', async () => {
  let generation = 0;
  let mainTrees = 0;
  const oldNodes = [
    { backendDOMNodeId: 1, ignored: false, role: { value: 'textbox' }, name: { value: '一次性验证码' },
      value: { value: '旧页面验证码 648219' } },
    { backendDOMNodeId: 2, ignored: false, role: { value: 'textbox' }, name: { value: '备注' },
      value: { value: '旧页面备注' } },
  ];
  const newNodes = [
    { backendDOMNodeId: 11, ignored: false, role: { value: 'textbox' }, name: { value: '一次性验证码' },
      value: { value: '新页面验证码 915734' } },
    { backendDOMNodeId: 12, ignored: false, role: { value: 'textbox' }, name: { value: '备注' },
      value: { value: '导航后的普通备注' } },
  ];
  const send = async (method, params) => {
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: {
        id: 'main', loaderId: 'loader-' + generation,
        url: 'https://example.test/' + (generation ? 'next' : 'old'),
      } } };
    }
    if (method === 'Accessibility.getFullAXTree') {
      mainTrees += 1;
      if (generation === 0 && mainTrees === 1) {
        generation = 1;
        return { nodes: oldNodes };
      }
      return { nodes: newNodes };
    }
    if (method === 'Runtime.evaluate') {
      if (String(params?.expression).includes('location.href')) {
        return { result: { value: { url: 'https://example.test/next', title: '跳转后的页面' } } };
      }
      return { result: { value: {
        loading: false, tables: [], tableBindings: [], scrollContainers: [], iframeSections: [],
        visibleTextFallback: '',
      } } };
    }
    if (method === 'DOM.describeNode') {
      const sensitive = params.backendNodeId === 1 || params.backendNodeId === 11;
      return { node: { localName: 'input', attributes: sensitive
        ? ['type', 'text', 'autocomplete', 'one-time-code']
        : ['type', 'text', 'autocomplete', 'off'] } };
    }
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, params.backendNodeId * 40, 220, 28) } };
    throw new Error('Unexpected CDP command ' + method);
  };
  const snapshot = await collectPageSnapshot(send, {
    url: 'https://example.test/old', title: '旧页面',
  }, { includeValues: true });
  assert.equal(mainTrees, 2);
  assert.equal(snapshot.url, 'https://example.test/next');
  assert.equal(snapshot.title, '跳转后的页面');
  assert.match(snapshot.text, /\[输入框\] 备注：导航后的普通备注/u);
  assert.doesNotMatch(snapshot.text, /旧页面备注|648219|915734/u);
});

test('contenteditable 草稿按实际可编辑区域脱敏，默认读取和搜索都不命中', async () => {
  const nodes = [
    { nodeId: 'normal', backendDOMNodeId: 1, ignored: false,
      role: { value: 'StaticText' }, name: { value: '普通正文' } },
    { nodeId: 'editor', childIds: ['draft'], backendDOMNodeId: 2, ignored: true,
      role: { value: 'GenericContainer' }, properties: [{ name: 'editable', value: { value: 'richtext' } }] },
    { nodeId: 'draft', parentId: 'editor', backendDOMNodeId: 3, ignored: false,
      role: { value: 'StaticText' }, name: { value: '未提交的富文本草稿' } },
  ];
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, params.backendNodeId * 40, 220, 28) } };
    throw new Error('Unexpected CDP command ' + method);
  };
  const page = { url: 'https://example.test/editor', title: '编辑页' };
  const redactedSnapshot = await collectPageSnapshot(send, page);
  const redacted = pageContentFromSnapshot(redactedSnapshot, {
    maxChars: 500, query: '未提交的富文本草稿',
  }, 'snapshot-1');
  assert.equal(redacted.text, '普通正文');
  assert.equal(redacted.viewportText, '普通正文');
  assert.equal(redacted.matchCount, 0);
  assert.deepEqual(redacted.matches, []);
  assert.deepEqual(redacted.redactions, ['editableText']);

  const includedSnapshot = await collectPageSnapshot(send, page, { includeValues: true });
  const included = pageContentFromSnapshot(includedSnapshot, {
    maxChars: 500, query: '未提交的富文本草稿',
  }, 'snapshot-2');
  assert.match(included.text, /普通正文\n未提交的富文本草稿/u);
  assert.equal(included.matchCount, 1);
  assert.match(included.matches[0].snippet, /未提交的富文本草稿/u);
  assert.deepEqual(included.redactions, []);
});

test('页面读取按 Unicode 字符分页，不拆开代理对', async () => {
  const full = '甲🙂'.repeat(400);
  const nodes = [{ backendDOMNodeId: 1, ignored: false, role: { value: 'StaticText' }, name: { value: full } }];
  const send = async (method) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, 40, 400, 100) } };
    throw new Error('Unexpected CDP command ' + method);
  };
  const page = { url: 'https://example.test/', title: '长文' };
  const first = await collectPageContent(send, page, { maxChars: 500 });
  assert.equal(Array.from(first.text).length, 500);
  assert.equal(first.nextOffset, 500);
  assert.equal(first.totalChars, 800);
  const second = await collectPageContent(send, page, { offset: 500, maxChars: 500 });
  assert.equal(Array.from(second.text).length, 300);
  assert.equal(second.nextOffset, null);
  assert.equal(first.text + second.text, full);
});

test('滚动后继续读取仍按固定文档顺序拼接，不重复也不漏段', async () => {
  const fullLines = Array.from({ length: 12 }, (_, index) => `第 ${index} 段 ${'甲'.repeat(60)}`);
  const full = fullLines.join('\n');
  const nodes = fullLines.map((text, index) => ({
    backendDOMNodeId: index + 1, ignored: false, role: { value: 'StaticText' }, name: { value: text },
  }));
  let scrolled = false;
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') {
      const index = params.backendNodeId - 1;
      const visible = scrolled ? index < 3 : index >= 9;
      return { model: { border: border(20, visible ? 40 + (index % 3) * 80 : 1000 + index * 40, 220, 28) } };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const page = { url: 'https://example.test/long', title: '长文' };
  const first = await collectPageContent(send, page, { maxChars: 500 });
  assert.ok(first.text.startsWith(fullLines[0]));
  assert.match(first.viewportText, /第 11 段/u);
  assert.equal(first.nextOffset, 500);
  scrolled = true;
  const second = await collectPageContent(send, page, { offset: first.nextOffset, maxChars: 500 });
  assert.equal(second.viewportText, '');
  assert.equal(first.text + second.text, full);
});

test('同一正文快照分页不受读取后的 DOM 改写影响', async () => {
  const original = Array.from({ length: 12 }, (_, index) => `原始段落 ${index} ${'乙'.repeat(60)}`).join('\n');
  const nodes = [{ backendDOMNodeId: 1, ignored: false, role: { value: 'StaticText' }, name: { value: original } }];
  const send = async (method) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, 40, 400, 100) } };
    throw new Error('Unexpected CDP command ' + method);
  };
  const snapshot = await collectPageSnapshot(send, { url: 'https://example.test/dynamic', title: '动态页面' });
  const first = pageContentFromSnapshot(snapshot, { maxChars: 500 }, 'snapshot-1');
  nodes[0].name.value = '页面内容已改写';
  assert.equal(first.snapshotId, 'snapshot-1');
  assert.equal(first.nextOffset, 500);
  const second = pageContentFromSnapshot(snapshot, { offset: first.nextOffset, maxChars: 500 }, 'snapshot-1');
  assert.equal(second.snapshotId, 'snapshot-1');
  assert.equal(first.text + second.text, original);
});

test('页面读取可在同一快照中定位关键词并按匹配偏移续读', () => {
  const text = '开头🙂 关键内容 alpha\n第二段关键内容 beta\n第三段关键内容 gamma\n第四段关键内容 delta';
  const snapshot = {
    url: 'https://example.test/search', title: '搜索', text, viewportText: '', viewportOffset: null,
    capturedAt: '2026-12-16T00:00:00.000Z', includesValues: false, redactions: [],
    totalChars: Array.from(text).length, sourceTruncated: false, headings: [], links: [],
  };
  const first = pageContentFromSnapshot(snapshot, { maxChars: 500, query: '关键内容' }, 'snapshot-1');
  assert.equal(first.snapshotId, 'snapshot-1');
  assert.equal(first.matchCount, 4);
  assert.equal(first.matches.length, 4);
  assert.equal(first.matches[0].offset, Array.from('开头🙂 ').length);
  assert.match(first.matches[0].snippet, /关键内容 alpha/u);
  assert.equal(first.nextMatchOffset, null);
  const second = pageContentFromSnapshot(snapshot, {
    offset: first.matches[1].offset, maxChars: 500, query: '关键内容',
  }, 'snapshot-1');
  assert.ok(second.text.startsWith('关键内容 beta'));
  assert.deepEqual(second.matches, first.matches);
  assert.equal(second.matchCount, 4);
});

test('关键词匹配可按 matchOffset 分页并返回下一页游标', () => {
  const text = Array.from({ length: 45 }, (_, index) => `命中 ${index}`).join(' | ');
  const snapshot = {
    url: 'https://example.test/matches', title: '匹配分页', text, viewportText: '', viewportOffset: null,
    capturedAt: '2026-12-16T00:00:00.000Z', includesValues: false, redactions: [],
    totalChars: Array.from(text).length, sourceTruncated: false, headings: [], links: [],
  };
  const first = pageContentFromSnapshot(snapshot, { query: '命中', maxChars: 500 }, 'snapshot-1');
  assert.equal(first.matches.length, 20);
  assert.equal(first.matchCount, 45);
  assert.equal(first.nextMatchOffset, 20);
  assert.match(first.matches[0].snippet, /^命中 0/u);
  const second = pageContentFromSnapshot(snapshot, {
    query: '命中', matchOffset: first.nextMatchOffset, maxChars: 500,
  }, 'snapshot-1');
  assert.equal(second.matches.length, 20);
  assert.match(second.matches[0].snippet, /命中 20/u);
  assert.ok(second.matches[0].offset > first.matches[19].offset);
  assert.equal(second.nextMatchOffset, 40);
  const third = pageContentFromSnapshot(snapshot, {
    query: '命中', matchOffset: second.nextMatchOffset, maxChars: 500,
  }, 'snapshot-1');
  assert.equal(third.matches.length, 5);
  assert.match(third.matches.at(-1).snippet, /命中 44/u);
  assert.equal(third.nextMatchOffset, null);
  assert.equal(first.capturedAt, third.capturedAt);
});

test('继续读取正文的接口参数必须携带 snapshotId', () => {
  assert.equal(browserReadSchema.safeParse({ offset: 500 }).success, false);
  assert.equal(browserReadSchema.safeParse({ snapshotId: 'snapshot-1', offset: 500 }).success, true);
  assert.equal(browserReadSchema.safeParse({ query: '   ' }).success, false);
  assert.equal(browserReadSchema.safeParse({ query: '登录问题' }).success, true);
  assert.equal(browserReadSchema.safeParse({ includeValues: true }).success, true);
  assert.equal(browserReadSchema.safeParse({ includeValues: 'yes' }).success, false);
  assert.equal(browserReadSchema.safeParse({ matchOffset: 20 }).success, false);
  assert.equal(browserReadSchema.safeParse({ query: '登录', matchOffset: 20 }).success, true);
});

/** 可编排的 CDP 应答：pageInput 记录真正发给页面的输入事件，failIn 决定某条输入命令如何失败。 */
function scriptableSend({ failIn, onCommand } = {}) {
  const pageInput = [];
  const send = async (method, params) => {
    // 点击前的命中测试也走 Runtime.callFunctionOn，但不是输入；只有下拉选择真正改动了页面。
    const input = method.startsWith('Input.') ||
      (method === 'Runtime.callFunctionOn' && params.functionDeclaration.includes('selectedIndex'));
    if (input) {
      const failure = await failIn?.(method, params, pageInput);
      if (failure) throw failure;
      pageInput.push({ method, params });
      return method === 'Runtime.callFunctionOn' ? { result: { value: true } } : {};
    }
    if (method === 'DOM.describeNode') return { node: { localName: 'button', attributes: [] } };
    if (method === 'DOM.scrollIntoViewIfNeeded' || method === 'DOM.focus' || method === 'Runtime.releaseObject') return {};
    if (method === 'DOM.getBoxModel') return { model: { border: border(100, 100, 160, 60) } };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'object-' + params.backendNodeId } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: true } };
    throw new Error('Unexpected CDP command ' + method);
  };
  return { send, pageInput };
}

const submitTarget = { nodeId: 10, element: { targetId: 'observation:1', role: 'button', name: '提交', tag: 'button' } };
const click = { observationId: 'observation', action: 'click', targetId: 'observation:1' };

test('点击已发出后页面跳转：回执为结果未知，不当作失败，也不声称成功', async () => {
  let navigated = false;
  const { send, pageInput } = scriptableSend({
    // 按下已经到达页面并触发了提交跳转，松开时页面版本已变：宿主在发出前拒绝这条命令。
    failIn: async (method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') navigated = true;
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        return markDispatch(new Error('stale_observation: 页面观察已过期'), 'not_dispatched');
      }
      return undefined;
    },
  });
  const receipt = await dispatchBrowserAction(contents(), send, click, submitTarget);
  assert.equal(receipt.state, 'unknown');
  assert.match(receipt.error, /页面在动作执行途中跳转/u);
  // 页面确实收到了按下事件，且没有多发任何输入。
  assert.deepEqual(pageInput.map(event => event.params.type), ['mousePressed']);
  assert.equal(navigated, true);
});

test('第一条输入发出前就被拒绝：回执为未发出，页面没有收到任何输入', async () => {
  for (const failure of [
    markDispatch(new Error('stale_observation: 页面观察已过期'), 'not_dispatched'),
    markDispatch({ code: 'WINDOW_DESTROYED' }, 'not_dispatched'),
  ]) {
    const { send, pageInput } = scriptableSend({ failIn: method => method === 'Input.dispatchMouseEvent' ? failure : undefined });
    const receipt = await dispatchBrowserAction(contents(), send, click, submitTarget);
    assert.equal(receipt.state, 'not_dispatched');
    assert.equal(receipt.error, failure.message ?? '工作浏览器页面没有确认这次输入');
    assert.deepEqual(pageInput, []);
  }
});

test('输入已交给浏览器但没有拿到确认（超时、断线）：回执为结果未知', async () => {
  const timeout = markDispatch(new Error('工作浏览器页面响应超时'), 'unknown');
  const detached = markDispatch(new Error('Debugger is not attached to the target.'), 'unknown');
  for (const failure of [timeout, detached, new Error('没有标记的失败')]) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      const { send, pageInput } = scriptableSend({
        failIn: (method, params) => method === 'Input.dispatchMouseEvent' && params.type === type ? failure : undefined,
      });
      const receipt = await dispatchBrowserAction(contents(), send, click, submitTarget);
      assert.equal(receipt.state, 'unknown', type);
      assert.equal(pageInput.length, type === 'mousePressed' ? 0 : 1);
    }
  }
});

test('按键、输入、滚动与选择按实际发出到哪一步给出回执', async () => {
  // 回车：按下已发出、松开前页面跳转。
  const enter = scriptableSend({
    failIn: (method, params) => method === 'Input.dispatchKeyEvent' && params.type === 'keyUp'
      ? markDispatch(new Error('stale_observation'), 'not_dispatched') : undefined,
  });
  assert.deepEqual(
    await dispatchBrowserAction(contents(), enter.send, { observationId: 'o', action: 'press', key: 'Enter' }),
    { state: 'unknown', error: '页面在动作执行途中跳转或变化，无法确认动作是否完整执行' });
  assert.deepEqual(enter.pageInput.map(event => event.params.type), ['keyDown']);

  const keyBlocked = scriptableSend({
    failIn: method => method === 'Input.dispatchKeyEvent' ? markDispatch(new Error('stale_observation'), 'not_dispatched') : undefined,
  });
  assert.deepEqual(
    await dispatchBrowserAction(contents(), keyBlocked.send, { observationId: 'o', action: 'press', key: 'Enter' }),
    { state: 'not_dispatched', error: 'stale_observation' });
  const keyOk = scriptableSend();
  assert.deepEqual(
    await dispatchBrowserAction(contents(), keyOk.send, { observationId: 'o', action: 'press', key: 'Enter' }, submitTarget),
    { state: 'dispatched' });
  assert.deepEqual(keyOk.pageInput.map(event => event.params.type), ['keyDown', 'keyUp']);

  // 输入文本：发出后超时算未知，发出前被拒算未发出。
  const textbox = { nodeId: 11, element: { targetId: 'o:2', role: 'textbox', name: '留言', tag: 'input' } };
  const type = { observationId: 'o', action: 'type', targetId: 'o:2', text: '你好' };
  const typeLost = scriptableSend({
    failIn: method => method === 'Input.insertText' ? markDispatch(new Error('工作浏览器页面响应超时'), 'unknown') : undefined,
  });
  assert.deepEqual(await dispatchBrowserAction(contents(), typeLost.send, type, textbox), { state: 'unknown', error: '工作浏览器页面响应超时' });
  const typeRefused = scriptableSend({
    failIn: method => method === 'Input.insertText' ? markDispatch(new Error('stale_observation'), 'not_dispatched') : undefined,
  });
  assert.deepEqual(await dispatchBrowserAction(contents(), typeRefused.send, type, textbox), { state: 'not_dispatched', error: 'stale_observation' });

  const scrollOk = scriptableSend();
  assert.deepEqual(
    await dispatchBrowserAction(contents(), scrollOk.send, { observationId: 'o', action: 'scroll', deltaY: 300 }),
    { state: 'dispatched' });
  assert.equal(scrollOk.pageInput[0].params.type, 'mouseWheel');

  // 下拉选择先确认事件已派发，再单独回读选中结果。
  const select = { observationId: 'o', action: 'select', targetId: 'o:3', text: 'Dos' };
  const combo = { nodeId: 12, element: { targetId: 'o:3', role: 'combobox', name: 'Pick', tag: 'select' } };
  const selectSend = (dispatched, failure, matched = dispatched) => async (method, params) => {
    if (method === 'DOM.describeNode') return { node: { localName: 'select', attributes: [] } };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'object-12' } };
    if (method === 'DOM.focus') return {};
    if (method === 'Runtime.releaseObject') return {};
    if (method === 'Runtime.callFunctionOn') {
      if (params.functionDeclaration.includes('focusElementForDispatch')) {
        return { result: { value: true } };
      }
      if (failure) throw failure;
      return {
        result: {
          value: params.functionDeclaration.includes('this.selectedOptions')
            ? { connected: true, matched }
            : { dispatched },
        },
      };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  assert.deepEqual(await dispatchBrowserAction(contents(), selectSend(false), select, combo),
    { state: 'not_dispatched', error: '下拉元素中未找到可用选项或选择未生效' });
  assert.deepEqual(
    await dispatchBrowserAction(contents(), selectSend(true, markDispatch(new Error('工作浏览器页面响应超时'), 'unknown')), select, combo),
    { state: 'unknown', error: '工作浏览器页面响应超时' });
  assert.deepEqual(await dispatchBrowserAction(contents(), selectSend(true), select, combo), { state: 'dispatched' });
  assert.deepEqual(await dispatchBrowserAction(contents(), selectSend(true, undefined, false), select, combo), {
    state: 'unknown', error: '下拉选择事件已派发，但选项未保持为预期结果',
  });

  // 返回与刷新：没有历史页面时如实说明未发出。
  assert.deepEqual(await dispatchBrowserAction(contents(), scriptableSend().send, { observationId: 'o', action: 'back' }),
    { state: 'not_dispatched', error: '没有可以返回的历史页面' });
  let reloaded = 0;
  assert.deepEqual(
    await dispatchBrowserAction({ ...contents(), reload: () => { reloaded++; } }, scriptableSend().send, { observationId: 'o', action: 'reload' }),
    { state: 'dispatched' });
  assert.equal(reloaded, 1);
});

test('高 DPI 2x 下将 DOMSnapshot 设备像素换算为 CSS 像素，长列表滚到底可见底部操作且尺寸不翻倍', async () => {
  const count = 2_000;
  const scale = 2;
  const cssHeight = 32;
  const cssWidth = 220;
  const cssViewportWidth = 785;
  const cssViewportHeight = 568;
  const cssPageY = count * cssHeight - cssViewportHeight;
  const nodes = Array.from({ length: count }, (_, index) => ({
    backendDOMNodeId: index + 1,
    ignored: false,
    role: { value: 'button' },
    name: { value: index === count - 1 ? '底部操作' : `列表按钮 ${index}` },
  }));
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') {
      return {
        cssVisualViewport: { clientWidth: cssViewportWidth, clientHeight: cssViewportHeight, pageX: 0, pageY: cssPageY },
        visualViewport: { clientWidth: cssViewportWidth * scale, clientHeight: cssViewportHeight * scale, pageX: 0, pageY: cssPageY },
      };
    }
    if (method === 'DOMSnapshot.captureSnapshot') {
      return {
        documents: [{
          nodes: { backendNodeId: nodes.map(node => node.backendDOMNodeId) },
          layout: {
            nodeIndex: nodes.map((_, index) => index),
            bounds: nodes.map((_, index) => [8 * scale, index * cssHeight * scale, cssWidth * scale, cssHeight * scale]),
          },
        }],
      };
    }
    if (method === 'DOM.describeNode') return { node: { localName: 'button' } };
    throw new Error('Unexpected CDP command ' + method + ' ' + JSON.stringify(params));
  };

  const targets = await collectTargets(send, 'hidpi-list');
  const elements = [...targets.values()].map(target => target.element);
  assert.equal(elements.length, 150);
  const bottom = elements.find(element => element.name === '底部操作');
  assert.ok(bottom, '2x 屏滚到底应返回底部操作控件');
  assert.deepEqual(bottom.box, { x: 8, y: cssViewportHeight - cssHeight, width: cssWidth, height: cssHeight });
});

test('高 DPI 叠加 1.5x 缩放（3x 浮点视口）下长正文视口摘要仍精准命中末尾段落', async () => {
  const count = 2_000;
  const scale = 3;
  const cssLineHeight = 24;
  const cssViewportWidth = 523.3333740234375;
  const cssViewportHeight = 378.66668701171875;
  const cssPageY = count * cssLineHeight - cssViewportHeight;
  const nodes = Array.from({ length: count }, (_, index) => ({
    backendDOMNodeId: index + 1,
    ignored: false,
    role: { value: 'StaticText' },
    name: { value: `长文第 ${index} 段` },
  }));
  const send = async (method) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') {
      return {
        cssVisualViewport: { clientWidth: cssViewportWidth, clientHeight: cssViewportHeight, pageX: 0, pageY: cssPageY },
        visualViewport: { clientWidth: 1570, clientHeight: 1136, pageX: 0, pageY: cssPageY },
        cssLayoutViewport: { clientWidth: 523, clientHeight: 378, pageX: 0, pageY: Math.round(cssPageY) },
        layoutViewport: { clientWidth: 1570, clientHeight: 1136, pageX: 0, pageY: Math.round(cssPageY * scale) },
      };
    }
    if (method === 'DOMSnapshot.captureSnapshot') {
      return {
        documents: [{
          nodes: { backendNodeId: nodes.map(node => node.backendDOMNodeId) },
          layout: {
            nodeIndex: nodes.map((_, index) => index),
            bounds: nodes.map((_, index) => [0, index * cssLineHeight * scale, 1570, cssLineHeight * scale]),
          },
        }],
      };
    }
    throw new Error('Unexpected CDP command ' + method);
  };

  const snapshot = await collectPageSnapshot(send, { url: 'https://example.test/zoom', title: '缩放长文' });
  assert.match(snapshot.viewportText, /长文第 1999 段/u);
  assert.doesNotMatch(snapshot.viewportText, /长文第 0 段/u);
});

test('DOMSnapshot 携带 nodeName 与 strings 时 collectTargets 不再逐项调用 DOM.describeNode', async () => {
  const nodes = [
    { backendDOMNodeId: 1, ignored: false, role: { value: 'textbox' }, name: { value: '用户名' } },
    { backendDOMNodeId: 2, ignored: false, role: { value: 'button' }, name: { value: '提交' } },
    { backendDOMNodeId: 3, ignored: false, role: { value: 'combobox' }, name: { value: '分类' } },
  ];
  let describeCalls = 0;
  const send = async method => {
    if (method === 'Accessibility.getFullAXTree') return { nodes };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOMSnapshot.captureSnapshot') {
      return {
        strings: ['INPUT', 'BUTTON', 'SELECT'],
        documents: [{
          nodes: { backendNodeId: [1, 2, 3], nodeName: [0, 1, 2] },
          layout: {
            nodeIndex: [0, 1, 2],
            bounds: [[10, 10, 120, 30], [10, 50, 80, 30], [10, 90, 120, 30]],
          },
        }],
      };
    }
    if (method === 'DOM.describeNode') {
      describeCalls++;
      throw new Error('快照已包含 nodeName，不应再调用 DOM.describeNode');
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const targets = await collectTargets(send, 'obs-fast');
  const elements = [...targets.values()].map(target => target.element);
  assert.equal(describeCalls, 0);
  assert.deepEqual(elements.map(item => item.tag), ['input', 'button', 'select']);
});

function createMockFormEnvironment(initial, options = {}) {
  const state = new Map(Object.entries(initial).map(([id, item]) => [Number(id), { ...item }]));
  const events = [];
  let selectedId = null;
  let focusedId = null;
  const targets = new Map();
  for (const [idStr, item] of Object.entries(initial)) {
    const nodeId = Number(idStr);
    const targetId = `obs:${nodeId}`;
    targets.set(targetId, {
      nodeId,
      element: {
        targetId,
        role: item.role,
        name: item.name,
        tag: item.localName,
        ...(item.disabled ? { disabled: true } : {}),
      },
    });
  }
  const send = async (method, params) => {
    options.onCommand?.(method, params);
    if (method === 'DOM.describeNode') {
      const item = state.get(params.backendNodeId);
      const attributes = [];
      if (item.inputType) attributes.push('type', item.inputType);
      if (item.autocomplete) attributes.push('autocomplete', item.autocomplete);
      return { node: { localName: item.localName, attributes } };
    }
    if (method === 'DOM.scrollIntoViewIfNeeded') return {};
    if (method === 'DOM.focus') { focusedId = params.backendNodeId; return {}; }
    if (method === 'DOM.getBoxModel') {
      const y = 20 + params.backendNodeId * 40;
      return { model: { border: border(20, y, 160, 28) } };
    }
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-' + params.backendNodeId } };
    if (method === 'Runtime.releaseObject') return {};
    if (method === 'Runtime.callFunctionOn') {
      const nodeId = Number(params.objectId.slice(4));
      const item = state.get(nodeId);
      const fn = params.functionDeclaration;
      if (fn.includes('focusElementForDispatch')) {
        focusedId = nodeId;
        options.onFocus?.(nodeId);
        return { result: { value: item.connected !== false && typeof item.localName === 'string' } };
      }
      if (fn.includes('batchFormOwnership')) {
        const elements = [params.objectId, ...params.arguments.map(arg => arg.objectId)]
          .map(objectId => state.get(Number(objectId.slice(4))));
        if (elements.some(element => !element || element.connected === false)) {
          return { result: { value: 'unconfirmed' } };
        }
        if (new Set(elements.map(element => element.documentId ?? 1)).size > 1) {
          return { result: { value: 'different_document' } };
        }
        const usesClosest = fn.includes("element.closest('form')");
        const native = element => [
          'button', 'fieldset', 'input', 'object', 'output', 'select', 'textarea',
        ].includes(element.localName);
        const forms = elements.map(element => {
          const own = element.formId === undefined ? 1 : element.formId;
          if (usesClosest && !native(element) && own === null) return element.outerFormId ?? null;
          return own;
        });
        if (forms.some(formId => formId === null)) return { result: { value: 'missing_form' } };
        if (new Set(forms).size > 1) return { result: { value: 'different_form' } };
        return { result: { objectId: 'form:' + forms[0] } };
      }
      if (fn.includes('batchFormStillOwned')) {
        const expectedForm = params.arguments[0].objectId.slice(5);
        const native = [
          'button', 'fieldset', 'input', 'object', 'output', 'select', 'textarea',
        ].includes(item.localName);
        const own = item.formId === undefined ? 1 : item.formId;
        const currentForm = !native && own === null ? item.outerFormId ?? null : own;
        return {
          result: {
            value: item.connected !== false
              && currentForm !== null
              && String(currentForm) === expectedForm,
          },
        };
      }
      if (fn.includes('hadValue')) {
        const hadValue = typeof item.value === 'string' && item.value.length > 0;
        if (hadValue) selectedId = nodeId;
        return { result: { value: { connected: true, hadValue } } };
      }
      if (fn.includes('function (expected, exact)')) {
        const [expected, exact] = params.arguments.map(arg => arg.value);
        const actual = item.value ?? '';
        const matched = exact ? actual === expected : actual.endsWith(expected);
        return { result: { value: { connected: true, matched } } };
      }
      if (fn.includes('this.checked')) {
        const supported = item.localName === 'input' && (item.inputType === 'checkbox' || item.inputType === 'radio');
        return { result: { value: { supported, checked: Boolean(item.checked) } } };
      }
      if (fn.includes('this.selectedIndex')) {
        const text = params.arguments[0].value;
        const ok = item.options?.includes(text) === true;
        if (ok) {
          if (!item.revertOnSelect) item.value = text;
          events.push({ method: 'select', nodeId, text });
        }
        return { result: { value: { dispatched: ok } } };
      }
      if (fn.includes('this.selectedOptions')) {
        const text = params.arguments[0].value;
        return {
          result: {
            value: {
              connected: item.connected !== false,
              matched: item.connected !== false && item.value === text,
            },
          },
        };
      }
      if (fn.includes('elementFromPoint')) {
        return { result: { value: true } };
      }
      throw new Error('Unexpected Runtime.callFunctionOn: ' + fn);
    }
    if (method === 'Input.dispatchKeyEvent') {
      events.push({ method, params, nodeId: focusedId });
      if (params.key === 'Backspace' && params.type === 'rawKeyDown' && selectedId === focusedId) {
        const item = state.get(focusedId);
        item.value = '';
        selectedId = null;
      }
      return {};
    }
    if (method === 'Input.insertText') {
      events.push({ method, params, nodeId: focusedId });
      const item = state.get(focusedId);
      item.value = item.tamper !== undefined ? item.tamper : (item.value ?? '') + params.text;
      return {};
    }
    if (method === 'Input.dispatchMouseEvent') {
      events.push({ method, params });
      if (params.type === 'mouseReleased') {
        const nodeId = Math.round((params.y - 34) / 40);
        const item = state.get(nodeId);
        if (item && (item.inputType === 'checkbox' || item.inputType === 'radio')) {
          item.checked = item.inputType === 'radio' ? true : !item.checked;
        }
      }
      return {};
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  return { state, events, targets, send };
}

test('fill_form 批量执行清空覆盖、追加、下拉、幂等勾选与取消勾选并全部回读通过', async () => {
  const env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '标题', value: '旧标题' },
    2: { localName: 'input', role: 'textbox', name: '备注', value: '前缀-' },
    3: { localName: 'select', role: 'combobox', name: '状态', options: ['草稿', '发布'], value: '草稿' },
    4: { localName: 'input', inputType: 'checkbox', role: 'checkbox', name: '同意', checked: false },
    5: { localName: 'input', inputType: 'checkbox', role: 'checkbox', name: '已勾选保持', checked: true },
    6: { localName: 'input', inputType: 'checkbox', role: 'checkbox', name: '取消订阅', checked: true },
  });
  const receipt = await dispatchBrowserAction(contents(), env.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '新标题' },
      { targetId: 'obs:2', kind: 'type', text: '追加内容', clear: false },
      { targetId: 'obs:3', kind: 'select', text: '发布' },
      { targetId: 'obs:4', kind: 'check' },
      { targetId: 'obs:5', kind: 'check' },
      { targetId: 'obs:6', kind: 'uncheck' },
    ],
  }, undefined, env.targets);
  assert.equal(receipt.state, 'dispatched');
  assert.equal(receipt.fields?.length, 6);
  assert.ok(receipt.fields.every(item => item.status === 'verified'));
  assert.equal(env.state.get(1).value, '新标题');
  assert.equal(env.state.get(2).value, '前缀-追加内容');
  assert.equal(env.state.get(3).value, '发布');
  assert.equal(env.state.get(4).checked, true);
  assert.equal(env.state.get(5).checked, true);
  assert.equal(env.state.get(6).checked, false);
  // 幂等已勾选的 obs:5 不应触发点击（只点了 obs:4 和 obs:6 两次鼠标按下/松开）。
  assert.equal(env.events.filter(event => event.method === 'Input.dispatchMouseEvent').length, 4);
  // 回执中绝不包含任何表单实际值。
  const serialized = JSON.stringify(receipt);
  assert.doesNotMatch(serialized, /新标题|追加内容|前缀|发布/u);
});

test('fill_form 预检拦截密码框、禁用控件与 radio 上执行 uncheck 且发出 0 个输入事件', async () => {
  const env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '普通框', value: '' },
    2: { localName: 'input', inputType: 'password', role: 'textbox', name: '密码', value: '' },
    3: { localName: 'input', role: 'textbox', name: '禁用框', value: '', disabled: true },
    4: { localName: 'input', inputType: 'radio', role: 'radio', name: '单选', checked: true },
  });
  await assert.rejects(
    dispatchBrowserAction(contents(), env.send, {
      observationId: 'obs',
      action: 'fill_form',
      fields: [{ targetId: 'obs:1', kind: 'type', text: 'abc' }, { targetId: 'obs:2', kind: 'type', text: 'secret' }],
    }, undefined, env.targets),
    error => error.code === 40001 && /密码框/u.test(error.message),
  );
  await assert.rejects(
    dispatchBrowserAction(contents(), env.send, {
      observationId: 'obs',
      action: 'fill_form',
      fields: [{ targetId: 'obs:1', kind: 'type', text: 'abc' }, { targetId: 'obs:3', kind: 'type', text: 'x' }],
    }, undefined, env.targets),
    error => error.code === 40001 && /禁用/u.test(error.message),
  );
  await assert.rejects(
    dispatchBrowserAction(contents(), env.send, {
      observationId: 'obs',
      action: 'fill_form',
      fields: [{ targetId: 'obs:4', kind: 'uncheck' }],
    }, undefined, env.targets),
    error => error.code === 40001 && /uncheck/u.test(error.message),
  );
  assert.equal(env.events.length, 0);
});

test('fill_form 回读不符或中途页面变化时立即中止剩余字段并返回 unknown', async () => {
  const tamperEnv = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '被改写框', value: '', tamper: '被截断' },
    2: { localName: 'input', role: 'textbox', name: '后续框', value: '' },
  });
  const mismatch = await dispatchBrowserAction(contents(), tamperEnv.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '完整输入' },
      { targetId: 'obs:2', kind: 'type', text: '不应写入' },
    ],
  }, undefined, tamperEnv.targets);
  assert.equal(mismatch.state, 'unknown');
  assert.deepEqual(mismatch.fields.map(item => item.status), ['mismatch', 'skipped']);
  assert.equal(tamperEnv.state.get(2).value, '');

  const navEnv = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '第一项', value: '' },
    2: { localName: 'input', role: 'textbox', name: '第二项', value: '' },
  });
  let checks = 0;
  const stopped = await dispatchBrowserAction(
    contents(),
    navEnv.send,
    {
      observationId: 'obs',
      action: 'fill_form',
      fields: [
        { targetId: 'obs:1', kind: 'type', text: '值1' },
        { targetId: 'obs:2', kind: 'type', text: '值2' },
      ],
    },
    undefined,
    navEnv.targets,
    () => (++checks > 2 ? '页面已跳转' : undefined),
  );
  assert.equal(stopped.state, 'unknown');
  assert.equal(stopped.error, '页面已跳转');
  assert.deepEqual(stopped.fields.map(item => item.status), ['verified', 'skipped']);
  assert.equal(navEnv.state.get(2).value, '');
});

test('fill_form 在第一项派发前停止时没有副作用，并保留全部跳过回执', async () => {
  const env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '第一项', value: '' },
    2: { localName: 'input', role: 'textbox', name: '第二项', value: '' },
  });
  let checks = 0;
  const receipt = await dispatchBrowserAction(
    contents(),
    env.send,
    {
      observationId: 'obs',
      action: 'fill_form',
      fields: [
        { targetId: 'obs:1', kind: 'type', text: '值1' },
        { targetId: 'obs:2', kind: 'type', text: '值2' },
      ],
    },
    undefined,
    env.targets,
    () => (++checks === 1 ? '操作已取消，已停止后续字段' : undefined),
  );
  assert.equal(receipt.state, 'not_dispatched');
  assert.equal(receipt.error, '操作已取消，已停止后续字段');
  assert.deepEqual(receipt.fields.map(item => item.status), ['skipped', 'skipped']);
  assert.equal(receipt.fields[0].error, '操作已取消，已停止后续字段');
  assert.equal(receipt.fields[1].error, undefined);
  assert.equal(env.events.length, 0);
});

test('fill_form 后续状态检查异常时不丢弃已完成项', async () => {
  const env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '第一项', value: '' },
    2: { localName: 'input', role: 'textbox', name: '第二项', value: '' },
  });
  let checks = 0;
  const receipt = await dispatchBrowserAction(
    contents(),
    env.send,
    {
      observationId: 'obs',
      action: 'fill_form',
      fields: [
        { targetId: 'obs:1', kind: 'type', text: '值1' },
        { targetId: 'obs:2', kind: 'type', text: '值2' },
      ],
    },
    undefined,
    env.targets,
    () => {
      if (++checks > 2) throw new Error('页面状态检查失败');
    },
  );
  assert.equal(receipt.state, 'unknown');
  assert.equal(receipt.error, '页面状态检查失败');
  assert.deepEqual(receipt.fields.map(item => item.status), ['verified', 'skipped']);
  assert.equal(env.state.get(1).value, '值1');
  assert.equal(env.state.get(2).value, '');
});

test('fill_form 下拉事件已派发但页面还原选项时记为 mismatch，不再回报未发出', async () => {
  const env = createMockFormEnvironment({
    1: { localName: 'select', role: 'combobox', name: '状态', options: ['草稿', '发布'], value: '草稿', revertOnSelect: true },
    2: { localName: 'input', role: 'textbox', name: '后续框', value: '' },
  });
  const batch = await dispatchBrowserAction(contents(), env.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'select', text: '发布' },
      { targetId: 'obs:2', kind: 'type', text: '不应写入' },
    ],
  }, undefined, env.targets);
  assert.equal(batch.state, 'unknown');
  assert.deepEqual(batch.fields.map(item => item.status), ['mismatch', 'skipped']);
  assert.equal(env.state.get(1).value, '草稿');
  assert.equal(env.state.get(2).value, '');
  assert.equal(env.events.filter(event => event.method === 'select').length, 1);

  const single = await dispatchBrowserAction(contents(), env.send, {
    observationId: 'obs',
    action: 'select',
    targetId: 'obs:1',
    text: '发布',
  }, env.targets.get('obs:1'));
  assert.equal(single.state, 'unknown');
  assert.equal(single.error, '下拉选择事件已派发，但选项未保持为预期结果');
});

test('fill_form 后续下拉查询失败时保留已完成项，并以逐项回执返回 unknown', async () => {
  let selectQueries = 0;
  const env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '已填项', value: '' },
    2: { localName: 'input', role: 'textbox', name: '剩余项', value: '' },
    3: { localName: 'select', role: 'combobox', name: '查询失败项', options: ['草稿', '发布'], value: '草稿' },
  }, {
    onCommand(method, params) {
      if (method === 'DOM.resolveNode' && params.backendNodeId === 3 && ++selectQueries === 2) {
        throw new Error('目标查询失败');
      }
    },
  });
  const receipt = await dispatchBrowserAction(contents(), env.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '已写入' },
      { targetId: 'obs:3', kind: 'select', text: '发布' },
      { targetId: 'obs:2', kind: 'type', text: '不应写入' },
    ],
  }, undefined, env.targets);
  assert.equal(receipt.state, 'unknown');
  assert.deepEqual(receipt.fields.map(item => item.status), ['verified', 'not_dispatched', 'skipped']);
  assert.equal(env.state.get(1).value, '已写入');
  assert.equal(env.state.get(3).value, '草稿');
  assert.equal(env.state.get(2).value, '');
  assert.equal(env.events.filter(event => event.method === 'select').length, 0);
});

test('fill_form 后续字段清空未派发时逐项仍记为 not_dispatched', async () => {
  let focusedId = null;
  const env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '已完成项', value: '旧值' },
    2: { localName: 'input', role: 'textbox', name: '拒绝清空项', value: '保留值' },
    3: { localName: 'input', role: 'textbox', name: '后续项', value: '' },
  }, {
    onCommand(method, params) {
      if (method === 'Runtime.callFunctionOn' && params.functionDeclaration?.includes('focusElementForDispatch')) {
        focusedId = Number(params.objectId.slice(4));
      }
      if (method === 'Input.dispatchKeyEvent' && focusedId === 2) {
        throw markDispatch(new Error('清空命令未派发'), 'not_dispatched');
      }
    },
  });
  const receipt = await dispatchBrowserAction(contents(), env.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '已完成' },
      { targetId: 'obs:2', kind: 'type', text: '不应写入' },
      { targetId: 'obs:3', kind: 'type', text: '不应写入' },
    ],
  }, undefined, env.targets);
  assert.equal(receipt.state, 'unknown');
  assert.deepEqual(receipt.fields.map(item => item.status), ['verified', 'not_dispatched', 'skipped']);
  assert.equal(env.state.get(1).value, '已完成');
  assert.equal(env.state.get(2).value, '保留值');
  assert.equal(env.state.get(3).value, '');
});

test('fill_form 清空已派发但输入未派发时当前项记为 unknown', async () => {
  let focusedId = null;
  const env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '已完成项', value: '' },
    2: { localName: 'input', role: 'textbox', name: '已清空但未输入项', value: '旧值' },
    3: { localName: 'input', role: 'textbox', name: '后续项', value: '' },
  }, {
    onCommand(method, params) {
      if (method === 'Runtime.callFunctionOn' && params.functionDeclaration?.includes('focusElementForDispatch')) {
        focusedId = Number(params.objectId.slice(4));
      }
      if (method === 'Input.insertText' && focusedId === 2) {
        throw markDispatch(new Error('输入命令未派发'), 'not_dispatched');
      }
    },
  });
  const receipt = await dispatchBrowserAction(contents(), env.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '已完成' },
      { targetId: 'obs:2', kind: 'type', text: '不应写入' },
      { targetId: 'obs:3', kind: 'type', text: '不应写入' },
    ],
  }, undefined, env.targets);
  assert.equal(receipt.state, 'unknown');
  assert.deepEqual(receipt.fields.map(item => item.status), ['verified', 'unknown', 'skipped']);
  assert.equal(env.state.get(1).value, '已完成');
  assert.equal(env.state.get(2).value, '');
  assert.equal(env.state.get(3).value, '');
  assert.ok(env.events.some(event => event.method === 'Input.dispatchKeyEvent' && event.nodeId === 2));
  assert.ok(!env.events.some(event => event.method === 'Input.insertText' && event.nodeId === 2));
});

test('fill_form 多字段写入前核验同一文档同一表单，归属不明时退回单字段', async () => {
  const differentForms = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '表单甲', value: '', formId: 'a' },
    2: { localName: 'input', role: 'textbox', name: '表单乙', value: '', formId: 'b' },
  });
  await assert.rejects(dispatchBrowserAction(contents(), differentForms.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '甲值' },
      { targetId: 'obs:2', kind: 'type', text: '乙值' },
    ],
  }, undefined, differentForms.targets), error => error.code === 40001 && /不属于同一表单/u.test(error.message));
  assert.equal(differentForms.events.length, 0);
  assert.equal(differentForms.state.get(1).value, '');
  assert.equal(differentForms.state.get(2).value, '');

  const differentDocuments = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '文档甲', value: '', documentId: 'a' },
    2: { localName: 'input', role: 'textbox', name: '文档乙', value: '', documentId: 'b' },
  });
  await assert.rejects(dispatchBrowserAction(contents(), differentDocuments.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '甲值' },
      { targetId: 'obs:2', kind: 'type', text: '乙值' },
    ],
  }, undefined, differentDocuments.targets), error => error.code === 40001 && /同一文档/u.test(error.message));
  assert.equal(differentDocuments.events.length, 0);

  const unconfirmed = createMockFormEnvironment({
    1: { localName: 'div', role: 'textbox', name: '自定义控件', value: '', formId: null },
    2: { localName: 'input', role: 'textbox', name: '普通控件', value: '' },
  });
  await assert.rejects(dispatchBrowserAction(contents(), unconfirmed.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '自定义值' },
      { targetId: 'obs:2', kind: 'type', text: '普通值' },
    ],
  }, undefined, unconfirmed.targets), error => error.code === 40001 && /每次只填写一个字段/u.test(error.message));
  assert.equal(unconfirmed.events.length, 0);

  const single = await dispatchBrowserAction(contents(), unconfirmed.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [{ targetId: 'obs:1', kind: 'type', text: '单字段值' }],
  }, undefined, unconfirmed.targets);
  assert.equal(single.state, 'dispatched');
  assert.deepEqual(single.fields.map(item => item.status), ['verified']);
  assert.equal(unconfirmed.state.get(1).value, '单字段值');
});

test('fill_form 原生控件只信 .form，不把外层表单当作自己的归属', async () => {
  const orphan = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '原生无归属', value: '', formId: null, outerFormId: 'outer' },
    2: { localName: 'input', role: 'textbox', name: '外层表单字段', value: '', formId: 'outer', outerFormId: 'outer' },
  });
  await assert.rejects(dispatchBrowserAction(contents(), orphan.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '不应写入' },
      { targetId: 'obs:2', kind: 'type', text: '不应写入' },
    ],
  }, undefined, orphan.targets), error => error.code === 40001 && /同一表单/u.test(error.message));
  assert.equal(orphan.events.length, 0);
  assert.equal(orphan.state.get(1).value, '');
  assert.equal(orphan.state.get(2).value, '');

  const buttonOrphan = createMockFormEnvironment({
    1: {
      localName: 'button', role: 'checkbox', name: '按钮开关',
      checked: false, formId: null, outerFormId: 'outer',
    },
    2: { localName: 'input', role: 'textbox', name: '外层表单字段', value: '', formId: 'outer', outerFormId: 'outer' },
  });
  await assert.rejects(dispatchBrowserAction(contents(), buttonOrphan.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'check' },
      { targetId: 'obs:2', kind: 'type', text: '不应写入' },
    ],
  }, undefined, buttonOrphan.targets), error => error.code === 40001 && /同一表单/u.test(error.message));
  assert.equal(buttonOrphan.events.length, 0);
  assert.equal(buttonOrphan.state.get(1).checked, false);
  assert.equal(buttonOrphan.state.get(2).value, '');

  const custom = createMockFormEnvironment({
    1: { localName: 'div', role: 'textbox', name: '表单内自定义控件', value: '', formId: null, outerFormId: 'outer' },
    2: { localName: 'input', role: 'textbox', name: '外层表单字段', value: '', formId: 'outer', outerFormId: 'outer' },
  });
  const customBatch = await dispatchBrowserAction(contents(), custom.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '自定义值' },
      { targetId: 'obs:2', kind: 'type', text: '普通值' },
    ],
  }, undefined, custom.targets);
  assert.equal(customBatch.state, 'dispatched');
  assert.deepEqual(customBatch.fields.map(item => item.status), ['verified', 'verified']);
  assert.equal(custom.state.get(1).value, '自定义值');
  assert.equal(custom.state.get(2).value, '普通值');
});

test('fill_form 每项写入前复核表单归属，前一项动态移走后续字段时停止', async () => {
  let env;
  env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '第一项', value: '' },
    2: { localName: 'input', role: 'textbox', name: '第二项', value: '' },
  }, {
    onCommand(method, params) {
      if (method === 'Input.insertText' && params.text === '第一项') {
        env.state.get(2).formId = 'other-form';
      }
    },
  });
  const receipt = await dispatchBrowserAction(contents(), env.send, {
    observationId: 'obs',
    action: 'fill_form',
    fields: [
      { targetId: 'obs:1', kind: 'type', text: '第一项' },
      { targetId: 'obs:2', kind: 'type', text: '第二项' },
    ],
  }, undefined, env.targets);
  assert.equal(receipt.state, 'unknown');
  assert.match(receipt.error, /同一表单/u);
  assert.deepEqual(receipt.fields.map(item => item.status), ['verified', 'skipped']);
  assert.match(receipt.fields[1].error, /同一表单/u);
  assert.equal(env.state.get(1).value, '第一项');
  assert.equal(env.state.get(2).value, '');
  assert.equal(env.events.filter(event => event.method === 'Input.insertText').length, 1);
});

test('fill_form 聚焦后取消会阻止当前字段清空与输入，并跳过剩余字段', async () => {
  const controller = new AbortController();
  const env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '当前字段', value: '旧值' },
    2: { localName: 'input', role: 'textbox', name: '后续字段', value: '' },
  }, {
    onFocus(nodeId) {
      if (nodeId === 1) controller.abort();
    },
  });
  const receipt = await dispatchBrowserAction(
    contents(),
    env.send,
    {
      observationId: 'obs',
      action: 'fill_form',
      fields: [
        { targetId: 'obs:1', kind: 'type', text: '不应写入' },
        { targetId: 'obs:2', kind: 'type', text: '也不应写入' },
      ],
    },
    undefined,
    env.targets,
    () => controller.signal.aborted ? '操作已取消，已停止后续字段' : undefined,
  );
  assert.equal(receipt.state, 'not_dispatched');
  assert.equal(receipt.error, '操作已取消，已停止后续字段');
  assert.deepEqual(receipt.fields.map(item => item.status), ['skipped', 'skipped']);
  assert.equal(receipt.fields[0].error, '操作已取消，已停止后续字段');
  assert.equal(env.state.get(1).value, '旧值');
  assert.equal(env.state.get(2).value, '');
  assert.equal(env.events.length, 0);
});

test('fill_form 在归属复核期间取消时不会继续清空或输入', async () => {
  const controller = new AbortController();
  const env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '当前字段', value: '旧值' },
    2: { localName: 'input', role: 'textbox', name: '后续字段', value: '' },
  }, {
    onCommand(method, params) {
      if (method === 'Runtime.callFunctionOn'
        && params.functionDeclaration.includes('batchFormStillOwned')) {
        controller.abort();
      }
    },
  });
  const receipt = await dispatchBrowserAction(
    contents(),
    env.send,
    {
      observationId: 'obs',
      action: 'fill_form',
      fields: [
        { targetId: 'obs:1', kind: 'type', text: '不应写入' },
        { targetId: 'obs:2', kind: 'type', text: '也不应写入' },
      ],
    },
    undefined,
    env.targets,
    () => controller.signal.aborted ? '操作已取消，已停止后续字段' : undefined,
  );
  assert.equal(receipt.state, 'not_dispatched');
  assert.equal(receipt.error, '操作已取消，已停止后续字段');
  assert.deepEqual(receipt.fields.map(item => item.status), ['skipped', 'skipped']);
  assert.equal(env.state.get(1).value, '旧值');
  assert.equal(env.state.get(2).value, '');
  assert.equal(env.events.length, 0);
});

test('fill_form 清空后、输入前取消时不再写入文本，但保留已清空字段的未知回执', async () => {
  let cancelled = false;
  const env = createMockFormEnvironment({
    1: { localName: 'input', role: 'textbox', name: '当前字段', value: '旧值' },
    2: { localName: 'input', role: 'textbox', name: '后续字段', value: '' },
  }, {
    onCommand(method, params) {
      if (method === 'Input.dispatchKeyEvent' && params.key === 'Backspace' && params.type === 'rawKeyDown') {
        cancelled = true;
      }
    },
  });
  const receipt = await dispatchBrowserAction(
    contents(),
    env.send,
    {
      observationId: 'obs',
      action: 'fill_form',
      fields: [
        { targetId: 'obs:1', kind: 'type', text: '不应写入' },
        { targetId: 'obs:2', kind: 'type', text: '也不应写入' },
      ],
    },
    undefined,
    env.targets,
    () => cancelled ? '操作已取消，已停止后续字段' : undefined,
  );
  assert.equal(receipt.state, 'unknown');
  assert.deepEqual(receipt.fields.map(item => item.status), ['unknown', 'skipped']);
  assert.equal(receipt.fields[0].error, '操作已取消，已停止后续字段');
  assert.equal(env.state.get(1).value, '');
  assert.equal(env.state.get(2).value, '');
  assert.equal(env.events.filter(event => event.method === 'Input.insertText').length, 0);
});

test('fill_form 聚焦后取消会阻止当前下拉与勾选控件派发', async () => {
  const selectController = new AbortController();
  const selectEnv = createMockFormEnvironment({
    1: { localName: 'select', role: 'combobox', name: '当前下拉', options: ['草稿', '发布'], value: '草稿' },
    2: { localName: 'input', role: 'textbox', name: '后续字段', value: '' },
  }, {
    onFocus(nodeId) {
      if (nodeId === 1) selectController.abort();
    },
  });
  const selectReceipt = await dispatchBrowserAction(
    contents(),
    selectEnv.send,
    {
      observationId: 'obs',
      action: 'fill_form',
      fields: [
        { targetId: 'obs:1', kind: 'select', text: '发布' },
        { targetId: 'obs:2', kind: 'type', text: '不应写入' },
      ],
    },
    undefined,
    selectEnv.targets,
    () => selectController.signal.aborted ? '操作已取消，已停止后续字段' : undefined,
  );
  assert.equal(selectReceipt.state, 'not_dispatched');
  assert.deepEqual(selectReceipt.fields.map(item => item.status), ['skipped', 'skipped']);
  assert.equal(selectEnv.state.get(1).value, '草稿');
  assert.equal(selectEnv.events.length, 0);

  const checkController = new AbortController();
  const checkEnv = createMockFormEnvironment({
    1: { localName: 'input', inputType: 'checkbox', role: 'checkbox', name: '当前勾选', checked: false },
    2: { localName: 'input', role: 'textbox', name: '后续字段', value: '' },
  }, {
    onFocus(nodeId) {
      if (nodeId === 1) checkController.abort();
    },
  });
  const checkReceipt = await dispatchBrowserAction(
    contents(),
    checkEnv.send,
    {
      observationId: 'obs',
      action: 'fill_form',
      fields: [
        { targetId: 'obs:1', kind: 'check' },
        { targetId: 'obs:2', kind: 'type', text: '不应写入' },
      ],
    },
    undefined,
    checkEnv.targets,
    () => checkController.signal.aborted ? '操作已取消，已停止后续字段' : undefined,
  );
  assert.equal(checkReceipt.state, 'not_dispatched');
  assert.deepEqual(checkReceipt.fields.map(item => item.status), ['skipped', 'skipped']);
  assert.equal(checkEnv.state.get(1).checked, false);
  assert.equal(checkEnv.events.length, 0);
});

test('collectTargets 采集子 iframe 目标并保留 frameId 与唯一 locator 指纹', async () => {
  const send = async (method, params) => {
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'main', name: '', url: 'https://example.test/' },
          childFrames: [{ frame: { id: 'sub-1', name: '明细表', url: 'https://example.test/iframe' } }],
        },
      };
    }
    if (method === 'Accessibility.getFullAXTree') {
      if (params?.frameId === 'sub-1') {
        return { nodes: [{ backendDOMNodeId: 20, ignored: false, role: { value: 'button' }, name: { value: '刷新子表' } }] };
      }
      return { nodes: [{ backendDOMNodeId: 10, ignored: false, role: { value: 'button' }, name: { value: '主按钮' } }] };
    }
    if (method === 'DOM.describeNode') return { node: { localName: 'button' } };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.getBoxModel') return { model: { border: border(20, 20, 100, 32) } };
    throw new Error('Unexpected CDP command ' + method);
  };
  const targets = await collectTargets(send, 'obs-frame');
  const list = [...targets.values()];
  assert.equal(list.length, 2);
  const sub = list.find(item => item.element.name === '刷新子表');
  assert.ok(sub);
  assert.equal(sub.element.frameId, 'sub-1');
  assert.equal(sub.element.frameName, '明细表');
  assert.deepEqual(sub.locator, { frameId: 'sub-1', role: 'button', name: '刷新子表', tag: 'button' });
});

test('collectPageSnapshot 融合 DOM 结构化表格、同源 iframe 内容与滚动容器', async () => {
  const send = async (method, params) => {
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'main', url: 'https://example.test/' },
          childFrames: [{ frame: { id: 'sub-1', name: '子框架', url: 'https://example.test/sub' } }],
        },
      };
    }
    if (method === 'Accessibility.getFullAXTree') {
      if (params?.frameId === 'sub-1') return { nodes: [] };
      return { nodes: [{ nodeId: '1', backendDOMNodeId: 1, ignored: false, role: { value: 'heading' }, name: { value: '运营看板' }, properties: [{ name: 'level', value: { value: 1 } }] }] };
    }
    if (method === 'Runtime.evaluate') {
      return {
        result: {
          value: {
            loading: false,
            tables: [{
              index: 0,
              headers: ['订单号', '区域', '金额'],
              rows: [['ORD-001', '华东', '12,000'], ['ORD-002', '华南', '8,500']],
              totalRowsHint: 20,
              virtualized: true,
              pagination: '第 1 页 / 共 10 页',
            }],
            scrollContainers: [{ name: '虚拟日志列表', scrollTop: 0, scrollHeight: 1200, clientHeight: 200 }],
            iframeSections: [{ name: '子框架', url: '/sub', text: '子框架明细表 128,000' }],
            visibleTextFallback: '运营看板',
          },
        },
      };
    }
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOMSnapshot.captureSnapshot') return { documents: [], strings: [] };
    if (method === 'DOM.getBoxModel') return { model: { border: border(0, 0, 200, 30) } };
    throw new Error('Unexpected CDP command ' + method);
  };
  const snap = await collectPageSnapshot(send, { url: 'https://example.test/', title: '运营看板' });
  const content = pageContentFromSnapshot(snap, { tableIndex: 0 });
  assert.equal(content.tables?.length, 1);
  assert.equal(content.tables[0].virtualized, true);
  assert.match(content.text, /ORD-001 \| 华东 \| 12,000/u);
  assert.match(content.text, /子框架明细表 128,000/u);
  assert.equal(content.scrollContainers?.length, 1);
  assert.equal(content.frames?.length, 1);
});

test('dispatchBrowserAction 支持元素失效后的唯一重定位与多候选拒绝重定位', async () => {
  const events = [];
  const makeSend = (axMatches) => async (method, params) => {
    if (method === 'DOM.describeNode') {
      if (params.backendNodeId === 10) throw new Error('No node with given id found');
      return { node: { localName: 'button', attributes: [] } };
    }
    if (method === 'Accessibility.getFullAXTree') return { nodes: axMatches };
    if (method === 'DOM.scrollIntoViewIfNeeded') return {};
    if (method === 'DOM.getBoxModel') return { model: { border: border(100, 100, 120, 40) } };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-' + params.backendNodeId } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: true } };
    if (method === 'Runtime.releaseObject') return {};
    if (method === 'Input.dispatchMouseEvent') events.push(params);
    return {};
  };
  const staleTarget = {
    nodeId: 10,
    element: { targetId: 'obs:1', role: 'button', name: '下一页', tag: 'button' },
    locator: { role: 'button', name: '下一页', tag: 'button' },
  };
  // 唯一匹配 -> 自动重定位并标记 relocated: true
  const uniqueRes = await dispatchBrowserAction(
    contents(),
    makeSend([{ backendDOMNodeId: 99, ignored: false, role: { value: 'button' }, name: { value: '下一页' } }]),
    { observationId: 'obs', action: 'click', targetId: 'obs:1' },
    staleTarget,
  );
  assert.equal(uniqueRes.state, 'dispatched');
  assert.equal(uniqueRes.relocated, true);
  assert.equal(events.length, 2);

  // 多候选歧义 -> 绝不猜测，返回 not_dispatched
  events.length = 0;
  const dupRes = await dispatchBrowserAction(
    contents(),
    makeSend([
      { backendDOMNodeId: 99, ignored: false, role: { value: 'button' }, name: { value: '下一页' } },
      { backendDOMNodeId: 100, ignored: false, role: { value: 'button' }, name: { value: '下一页' } },
    ]),
    { observationId: 'obs', action: 'click', targetId: 'obs:1' },
    staleTarget,
  );
  assert.equal(dupRes.state, 'not_dispatched');
  assert.equal(events.length, 0);
});

test('dispatchBrowserAction 支持按 targetId 滚动虚拟列表容器', async () => {
  const calls = [];
  const send = async (method, params) => {
    calls.push({ method, params });
    if (method === 'DOM.resolveNode') return { object: { objectId: 'scroll-1' } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: { ok: true, scrollTop: 300, scrollHeight: 1200, clientHeight: 200 } } };
    if (method === 'Runtime.releaseObject') return {};
    throw new Error('Unexpected CDP command ' + method);
  };
  const receipt = await dispatchBrowserAction(
    contents(),
    send,
    { observationId: 'obs', action: 'scroll', targetId: 'obs:list', deltaY: 300 },
    { nodeId: 42, element: { targetId: 'obs:list', role: 'list', name: '虚拟列表', tag: 'div' } },
  );
  assert.equal(receipt.state, 'dispatched');
  assert.equal(calls.some(c => c.method === 'Runtime.callFunctionOn'), true);
});

test('P1-2：真实分页跨页相同内容合法记录不丢失，虚拟滚动按可靠行标识精准去重', async () => {
  // 审查用例：2 页共 4 条记录，跨页首尾两条内容相同但独立，无 rowKey 时真实分页必须完整保留 4 条
  const realPaginated = mergePaginatedTableRows(
    [['华东', '100'], ['华南', '100']],
    [['华南', '100'], ['华北', '200']],
    { mode: 'pagination' },
  );
  assert.equal(realPaginated.deduped, false);
  assert.equal(realPaginated.rows.length, 4);

  // 真实分页默认全量保留：不推测 rowKey/rowIndex 全局唯一性，即便相同 rowKey 或末页仅 1 条重新编号也绝不丢行
  const keyedPaginated = mergePaginatedTableRows(
    [['华东', '100'], ['华南', '100']],
    [['华南', '100'], ['华北', '200']],
    {
      mode: 'pagination',
      existingMeta: [{ rowKey: 'id-1' }, { rowKey: 'id-2' }],
      incomingMeta: [{ rowKey: 'id-2' }, { rowKey: 'id-3' }],
    },
  );
  assert.equal(keyedPaginated.deduped, false);
  assert.equal(keyedPaginated.identityReliable, false);
  assert.equal(keyedPaginated.rows.length, 4);

  // 集成复审边界用例：最后一页只有 1 条记录且页面重新编号为 1，应严格保留 3 行
  const lastSingleRenumbered = mergePaginatedTableRows(
    [['华东', '100'], ['华南', '200']],
    [['华东', '100']],
    {
      mode: 'pagination',
      existingMeta: [{ rowKey: '1' }, { rowKey: '2' }],
      incomingMeta: [{ rowKey: '1' }],
    },
  );
  assert.equal(lastSingleRenumbered.deduped, false);
  assert.equal(lastSingleRenumbered.rows.length, 3);

  const lastSingleRowIndex = mergePaginatedTableRows(
    [['华东', '100'], ['华南', '200']],
    [['华东', '100']],
    {
      mode: 'pagination',
      existingMeta: [{ rowIndex: 1 }, { rowIndex: 2 }],
      incomingMeta: [{ rowIndex: 1 }],
    },
  );
  assert.equal(lastSingleRowIndex.deduped, false);
  assert.equal(lastSingleRowIndex.rows.length, 3);

  // 真实分页跨页内容相同但 rowKey 不同（两条独立业务记录）必须保留 4 条
  const distinctKeyPaginated = mergePaginatedTableRows(
    [['华东', '100'], ['华南', '100']],
    [['华南', '100'], ['华北', '200']],
    {
      mode: 'pagination',
      existingMeta: [{ rowKey: 'id-1' }, { rowKey: 'id-2' }],
      incomingMeta: [{ rowKey: 'id-3' }, { rowKey: 'id-4' }],
    },
  );
  assert.equal(distinctKeyPaginated.deduped, false);
  assert.equal(distinctKeyPaginated.rows.length, 4);

  // 虚拟滚动有 aria-rowindex 时精准去重
  const vscrollIndexed = mergePaginatedTableRows(
    [['A', '1'], ['B', '2'], ['C', '3']],
    [['C', '3'], ['D', '4']],
    {
      mode: 'virtual_scroll',
      existingMeta: [{ rowIndex: 1 }, { rowIndex: 2 }, { rowIndex: 3 }],
      incomingMeta: [{ rowIndex: 3 }, { rowIndex: 4 }],
    },
  );
  assert.equal(vscrollIndexed.deduped, true);
  assert.equal(vscrollIndexed.rows.length, 4);

  // 虚拟滚动无行标识时，单行巧合不误删；连续 >= 2 行重叠才合并
  const vscrollSingle = mergePaginatedTableRows(
    [['A', '1'], ['B', '2']],
    [['B', '2'], ['C', '3']],
    { mode: 'virtual_scroll' },
  );
  assert.equal(vscrollSingle.deduped, false);
  assert.equal(vscrollSingle.rows.length, 4);
  assert.equal(vscrollSingle.identityReliable, false);

  // 端到端 mock collectPaginatedTables：2 页共 4 条、跨页相同内容无 rowKey、pagination 从 1/2 变为 2/2
  let pageNo = 1;
  const send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes: [] };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://example.test/' }, childFrames: [] } };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'Runtime.evaluate') {
      const expr = params.expression || '';
      if (expr.includes('const framePath =')) {
        if (pageNo < 2) { pageNo = 2; return { result: { value: 'clicked_next' } }; }
        return { result: { value: 'end' } };
      }
      return {
        result: {
          value: {
            loading: false,
            tables: [{
              index: 0,
              headers: ['区域', '金额'],
              rows: pageNo === 1 ? [['华东', '100'], ['华南', '100']] : [['华南', '100'], ['华北', '200']],
              totalRowsHint: 4,
              pagination: `第 ${pageNo}/2 页`,
            }],
            tableBindings: [{
              index: 0,
              framePath: [],
              docTableIndex: 0,
              paginationBinding: pageNo === 1 ? 'bound_next' : 'end_bound',
              rowIdentities: [{}, {}],
            }],
            scrollContainers: [],
            iframeSections: [],
            visibleTextFallback: '',
          },
        },
      };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const snap = await collectPaginatedTables(send, { url: 'https://example.test/', title: '同内容跨页' }, { maxPages: 5 });
  assert.equal(snap.tables[0].rows.length, 4);
  assert.equal(snap.tables[0].pagesRead, 2);
  assert.equal(snap.tables[0].completeness, 'complete');
  assert.equal(snap.tables[0].deduped, undefined);

  // 复审边界用例：真实分页每页 aria-rowindex 从 1 重新计数时，绝不得把页内索引当全局标识去重
  const resetRowIndexMerged = mergePaginatedTableRows(
    [['华东', '100'], ['华南', '100']],
    [['华南', '100'], ['华北', '200']],
    {
      mode: 'pagination',
      existingMeta: [{ rowIndex: 1 }, { rowIndex: 2 }],
      incomingMeta: [{ rowIndex: 1 }, { rowIndex: 2 }],
    },
  );
  assert.equal(resetRowIndexMerged.deduped, false);
  assert.equal(resetRowIndexMerged.rows.length, 4);

  // 复审边界用例：真实分页每页局部 rowKey 从相同前缀重置时（如每页 row-1/row-2），同样保留全部 4 条
  const resetRowKeyMerged = mergePaginatedTableRows(
    [['华东', '100'], ['华南', '100']],
    [['华南', '100'], ['华北', '200']],
    {
      mode: 'pagination',
      existingMeta: [{ rowKey: 'row-1' }, { rowKey: 'row-2' }],
      incomingMeta: [{ rowKey: 'row-1' }, { rowKey: 'row-2' }],
    },
  );
  assert.equal(resetRowKeyMerged.deduped, false);
  assert.equal(resetRowKeyMerged.rows.length, 4);

  // collectPaginatedTables 端到端 mock：每页 rowIndex 从 1 重新计数，跨页首尾同内容 -> 必须保留 4 条
  let resetPageNo = 1;
  const resetIndexSend = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes: [] };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://example.test/' }, childFrames: [] } };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'Runtime.evaluate') {
      const expr = params.expression || '';
      if (expr.includes('const framePath =')) {
        if (resetPageNo < 2) { resetPageNo = 2; return { result: { value: 'clicked_next' } }; }
        return { result: { value: 'end' } };
      }
      return {
        result: {
          value: {
            loading: false,
            tables: [{
              index: 0,
              headers: ['区域', '金额'],
              rows: resetPageNo === 1 ? [['华东', '100'], ['华南', '100']] : [['华南', '100'], ['华北', '200']],
              totalRowsHint: 4,
              pagination: `第 ${resetPageNo}/2 页`,
            }],
            tableBindings: [{
              index: 0,
              framePath: [],
              docTableIndex: 0,
              paginationBinding: resetPageNo === 1 ? 'bound_next' : 'end_bound',
              rowIdentities: [{ rowIndex: 1 }, { rowIndex: 2 }],
            }],
            scrollContainers: [],
            iframeSections: [],
            visibleTextFallback: '',
          },
        },
      };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const resetSnap = await collectPaginatedTables(resetIndexSend, { url: 'https://example.test/', title: '页内索引重置' }, { maxPages: 5 });
  assert.equal(resetSnap.tables[0].rows.length, 4);
  assert.equal(resetSnap.tables[0].pagesRead, 2);
  assert.equal(resetSnap.tables[0].completeness, 'complete');
  assert.equal(resetSnap.tables[0].deduped, undefined);
});

test('P1-3：多表格与同源 iframe 绑定推进，分页归属歧义时返回 partial 不猜测', async () => {
  // 1. 歧义布局：多表共享分页器 -> 直接返回 partial，pagesRead === 1，绝不调用推进脚本
  let advanceCalls = 0;
  const ambiguousSend = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes: [] };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://example.test/' }, childFrames: [] } };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'Runtime.evaluate') {
      if ((params.expression || '').includes('const framePath =')) {
        advanceCalls += 1;
        return { result: { value: 'clicked_next' } };
      }
      return {
        result: {
          value: {
            loading: false,
            tables: [
              { index: 0, headers: ['表1'], rows: [['a1']], totalRowsHint: 2 },
              { index: 1, headers: ['表2'], rows: [['b1']], totalRowsHint: 2 },
            ],
            tableBindings: [
              { index: 0, framePath: [], docTableIndex: 0, paginationBinding: 'ambiguous', rowIdentities: [{ rowKey: 'a1' }] },
              { index: 1, framePath: [], docTableIndex: 1, paginationBinding: 'ambiguous', rowIdentities: [{ rowKey: 'b1' }] },
            ],
            scrollContainers: [],
            iframeSections: [],
            visibleTextFallback: '',
          },
        },
      };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const ambSnap = await collectPaginatedTables(ambiguousSend, { url: 'https://example.test/', title: '歧义' }, { tableIndex: 1 });
  assert.equal(advanceCalls, 0);
  assert.equal(ambSnap.tables[1].pagesRead, 1);
  assert.equal(ambSnap.tables[1].completeness, 'partial');

  // 2. 指定 tableIndex 指向同源 iframe 内表格 -> 推进表达式精确传入 framePath=[0], docTableIndex=0，且绝不推进表 0
  const advanceTargets = [];
  let iframePage = 1;
  const iframeSend = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes: [] };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://example.test/' }, childFrames: [] } };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
    if (method === 'Runtime.evaluate') {
      const expr = params.expression || '';
      if (expr.includes('const framePath =')) {
        const pathMatch = expr.match(/const framePath = (\[[^\]]*\]);/u);
        const idxMatch = expr.match(/const docTableIndex = (\d+);/u);
        advanceTargets.push({ framePath: JSON.parse(pathMatch[1]), docTableIndex: Number(idxMatch[1]) });
        if (iframePage < 2) { iframePage = 2; return { result: { value: 'clicked_next' } }; }
        return { result: { value: 'end' } };
      }
      return {
        result: {
          value: {
            loading: false,
            tables: [
              { index: 0, headers: ['主表'], rows: [['m1']], totalRowsHint: 2 },
              { index: 1, frameName: 'orders-frame', headers: ['订单'], rows: iframePage === 1 ? [['o1']] : [['o2']], totalRowsHint: 2, pagination: `第 ${iframePage}/2 页` },
            ],
            tableBindings: [
              { index: 0, framePath: [], docTableIndex: 0, paginationBinding: 'bound_next', rowIdentities: [{ rowKey: 'm1' }] },
              { index: 1, framePath: [0], docTableIndex: 0, paginationBinding: iframePage === 1 ? 'bound_next' : 'end_bound', rowIdentities: [{ rowKey: iframePage === 1 ? 'o1' : 'o2' }] },
            ],
            scrollContainers: [],
            iframeSections: [],
            visibleTextFallback: '',
          },
        },
      };
    }
    throw new Error('Unexpected CDP command ' + method);
  };
  const iframeSnap = await collectPaginatedTables(iframeSend, { url: 'https://example.test/', title: 'iframe 表格' }, { tableIndex: 1 });
  assert.ok(advanceTargets.length >= 1);
  assert.deepEqual(advanceTargets[0], { framePath: [0], docTableIndex: 0 });
  assert.deepEqual(iframeSnap.tables[0].rows, [['m1']]);
  assert.deepEqual(iframeSnap.tables[1].rows, [['o1'], ['o2']]);
  assert.equal(iframeSnap.tables[1].completeness, 'complete');

  // 3. 显式传入不存在的 tableIndex 时不回退到表格 0
  const missingSnap = await collectPaginatedTables(iframeSend, { url: 'https://example.test/', title: '越界' }, { tableIndex: 9 });
  assert.equal(missingSnap.tables[0].pagesRead, undefined);

  // 4. advanceTablePagination 自身对异常响应降级为 missing
  const broken = await advanceTablePagination(async () => { throw new Error('boom'); }, { framePath: [0], docTableIndex: 0 });
  assert.equal(broken, 'missing');
});
