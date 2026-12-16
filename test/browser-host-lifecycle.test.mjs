import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearBlockedWindow, consumeBlockedWindow, markBlockedWindow, shouldReclaimHiddenWindow,
} from '../electron/browser-host-lifecycle.ts';

test('闲置窗口回收排除可见、执行中、等待接管和已销毁窗口', () => {
  const idle = { destroyed: false, visible: false, interaction: 0, handoffPending: false };
  assert.equal(shouldReclaimHiddenWindow(idle), true);
  assert.equal(shouldReclaimHiddenWindow({ ...idle, destroyed: true }), false);
  assert.equal(shouldReclaimHiddenWindow({ ...idle, visible: true }), false);
  assert.equal(shouldReclaimHiddenWindow({ ...idle, interaction: 1 }), false);
  assert.equal(shouldReclaimHiddenWindow({ ...idle, handoffPending: true }), false);
});

test('延迟的新窗口拦截结果独立保留，并在下次读取时只消费一次', () => {
  const entry = { windowBlocked: false, error: null };
  markBlockedWindow(entry);
  entry.error = null;
  assert.equal(consumeBlockedWindow(entry), true);
  assert.equal(consumeBlockedWindow(entry), false);
  markBlockedWindow(entry);
  clearBlockedWindow(entry);
  assert.equal(consumeBlockedWindow(entry), false);
});
