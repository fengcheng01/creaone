import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachDevTools, devToolsEnabled, isDevToolsShortcut } from '../electron/devtools.ts';

const key = (overrides = {}) => ({ type: 'keyDown', key: 'i', control: true, shift: true, alt: false, meta: false, ...overrides });

/** 记录调用与监听器的开发者工具宿主。 */
function fakeHost(opened = false) {
  const calls = [];
  const listeners = new Map();
  const state = { opened };
  return {
    calls,
    state,
    host: {
      on(event, listener) { listeners.set(event, listener); },
      once(event, listener) { listeners.set(event, listener); },
      isDevToolsOpened() { return state.opened; },
      openDevTools(options) { calls.push('open ' + (options?.mode ?? 'dock')); state.opened = true; },
      closeDevTools() { calls.push('close'); state.opened = false; },
    },
    /** 模拟一次按键，返回事件是否被拦下。 */
    press(input) {
      let prevented = false;
      listeners.get('before-input-event')?.({ preventDefault: () => { prevented = true; } }, input);
      return prevented;
    },
    load() { listeners.get('did-finish-load')?.(); },
  };
}

test('打包版默认关闭开发者工具，开发服务器下始终启用，CREAONE_DEVTOOLS=1 时启用', () => {
  assert.equal(devToolsEnabled(undefined, undefined), false);
  assert.equal(devToolsEnabled(undefined, '1'), true);
  assert.equal(devToolsEnabled('http://127.0.0.1:5173', undefined), true);
  assert.equal(devToolsEnabled(undefined, 'true'), false);
  assert.equal(devToolsEnabled(undefined, ''), false);
});

test('切换开发者工具的按键：Windows 与 Linux 用 Ctrl+Shift+I，macOS 用 Cmd+Option+I', () => {
  assert.equal(isDevToolsShortcut(key(), 'win32'), true);
  assert.equal(isDevToolsShortcut(key({ key: 'I' }), 'linux'), true);
  assert.equal(isDevToolsShortcut(key({ shift: false }), 'win32'), false);
  assert.equal(isDevToolsShortcut(key({ alt: true }), 'win32'), false);
  assert.equal(isDevToolsShortcut(key({ meta: true }), 'win32'), false);
  assert.equal(isDevToolsShortcut(key({ type: 'keyUp' }), 'win32'), false);
  assert.equal(isDevToolsShortcut(key({ key: 'j' }), 'win32'), false);
  assert.equal(isDevToolsShortcut(key({ control: false, shift: false, alt: true, meta: true }), 'darwin'), true);
  assert.equal(isDevToolsShortcut(key(), 'darwin'), false);
});

test('开发者工具开启时：页面首次加载后自动打开，快捷键可反复开关，其它按键不受影响', () => {
  const { host, calls, state, press, load } = fakeHost();
  attachDevTools(host, 'win32');

  assert.deepEqual(calls, []);
  load();
  assert.deepEqual(calls, ['open detach']);
  assert.equal(state.opened, true);

  assert.equal(press(key()), true);
  assert.equal(state.opened, false);
  press(key());
  assert.deepEqual(calls, ['open detach', 'close', 'open detach']);
  assert.equal(state.opened, true);

  assert.equal(press(key({ shift: false })), false);
  assert.equal(press(key({ key: 'c' })), false);
  assert.equal(calls.length, 3);
});

test('开发者工具已经打开时，页面加载不会重复打开', () => {
  const { host, calls, load } = fakeHost(true);
  attachDevTools(host, 'win32');
  load();
  assert.deepEqual(calls, []);
});
