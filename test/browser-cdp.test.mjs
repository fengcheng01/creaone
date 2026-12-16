import assert from 'node:assert/strict';
import test from 'node:test';
import { collectTargets, dispatchBrowserAction } from '../electron/browser-cdp.ts';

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
