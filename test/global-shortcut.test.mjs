import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createGlobalShortcutBinding } from '../electron/global-shortcut.ts';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';

/** 记录注册调用的快捷键宿主：taken 表示被其它应用占用，throws 表示无法解析。 */
function fakeShortcutHost(taken = [], throws = []) {
  const active = new Map();
  const calls = [];
  return {
    active,
    calls,
    host: {
      register(accelerator, callback) {
        calls.push('register ' + accelerator);
        if (throws.includes(accelerator)) throw new Error('Invalid accelerator');
        if (taken.includes(accelerator)) return false;
        active.set(accelerator, callback);
        return true;
      },
      unregisterAll() {
        calls.push('unregisterAll');
        active.clear();
      },
    },
  };
}

test('全局唤起快捷键按配置注册，切换失败时恢复原快捷键，空字符串关闭', () => {
  const { host, active, calls } = fakeShortcutHost(['F9'], ['NotAKey']);
  const show = () => {};
  const failed = [];
  const binding = createGlobalShortcutBinding(host, show, accelerator => failed.push(accelerator));

  assert.equal(binding.apply('Alt+Space'), true);
  assert.equal(active.get('Alt+Space'), show);
  // 重复设置同一快捷键不重新注册。
  const registered = calls.length;
  assert.equal(binding.apply(' Alt+Space '), true);
  assert.equal(calls.length, registered);

  assert.equal(binding.apply('Ctrl+Alt+C'), true);
  assert.deepEqual([...active.keys()], ['Ctrl+Alt+C']);

  // 被占用或无法解析的新快捷键：保留原快捷键并上报失败。
  for (const conflict of ['F9', 'NotAKey']) {
    assert.equal(binding.apply(conflict), false);
    assert.deepEqual([...active.keys()], ['Ctrl+Alt+C']);
    assert.equal(active.get('Ctrl+Alt+C'), show);
  }
  assert.deepEqual(failed, ['F9', 'NotAKey']);

  assert.equal(binding.apply(''), true);
  assert.equal(active.size, 0);
  // 已关闭时再次关闭不触碰宿主。
  const closed = calls.length;
  assert.equal(binding.apply(''), true);
  assert.equal(calls.length, closed);
  // 关闭后原快捷键已释放，可重新绑定到其它组合。
  assert.equal(binding.apply('Ctrl+Shift+K'), true);
  assert.deepEqual([...active.keys()], ['Ctrl+Shift+K']);
});

test('快捷键格式无效时抛错，已注册的快捷键不受影响', () => {
  const { host, active, calls } = fakeShortcutHost();
  const binding = createGlobalShortcutBinding(host, () => {});
  assert.equal(binding.apply('Alt+Space'), true);
  const registered = calls.length;
  for (const invalid of ['Alt + Space', 'alt+space&&&', '<script>', 'a'.repeat(65), 'Alt++Space', 42, null, undefined]) {
    assert.throws(() => binding.apply(invalid), /快捷键格式无效/u);
  }
  assert.equal(calls.length, registered);
  assert.deepEqual([...active.keys()], ['Alt+Space']);
});

test('桌面配置接口保存全局唤起快捷键并在重启后恢复', { timeout: 30_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-desktop-config-')));
  let runtime = await startRuntime({ host: createKeychain(), home });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function raw(path, method = 'GET', body) {
    const response = await fetch(runtime.config.baseUrl + path, { method, body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(7000) });
    return { status: response.status, ...await response.json() };
  }
  async function api(...args) {
    const result = await raw(...args);
    assert.equal(result.code, 0, result.message);
    return result.data;
  }
  const config = '/app/desktop/config';
  assert.deepEqual(await api(config), { globalShortcut: 'Alt+Space' });
  assert.equal(runtime.desktopConfig().globalShortcut, 'Alt+Space');
  assert.equal((await fetch(runtime.config.baseUrl + config)).status, 401);
  assert.deepEqual(await api(config, 'PATCH', { globalShortcut: ' Ctrl+Alt+C ' }), { globalShortcut: 'Ctrl+Alt+C' });
  for (const invalid of [{ globalShortcut: 'alt+space&&&' }, { globalShortcut: 'a'.repeat(65) }, { globalShortcut: 42 },
    { tray: true }]) {
    assert.equal((await raw(config, 'PATCH', invalid)).code, 40001);
  }
  assert.equal(runtime.desktopConfig().globalShortcut, 'Ctrl+Alt+C');
  await runtime.close();
  runtime = await startRuntime({ host: createKeychain(), home });
  assert.deepEqual(await api(config), { globalShortcut: 'Ctrl+Alt+C' });
  assert.deepEqual(await api(config, 'PATCH', { trayLowMemory: { enabled: true, delaySeconds: 900 } }), {
    globalShortcut: 'Ctrl+Alt+C', trayLowMemory: { enabled: true, delaySeconds: 900 }
  });
  for (const invalid of [
    { trayLowMemory: { enabled: true, delaySeconds: 10 } },
    { trayLowMemory: { enabled: 'yes', delaySeconds: 300 } },
  ]) {
    assert.equal((await raw(config, 'PATCH', invalid)).code, 40001);
  }
  assert.deepEqual(await api(config, 'PATCH', { globalShortcut: '' }), {
    globalShortcut: '', trayLowMemory: { enabled: true, delaySeconds: 900 }
  });
  assert.equal(runtime.desktopConfig().globalShortcut, '');
  assert.deepEqual(runtime.desktopConfig().trayLowMemory, { enabled: true, delaySeconds: 900 });
});
