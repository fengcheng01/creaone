import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startRuntime } from './runtime-test-support.mjs';
import {
  DEFAULT_APP_SHORTCUTS,
  appShortcutValidationError,
  formatShortcut,
  normalizeShortcut,
  resolveAppShortcuts,
  shortcutDisplayParts,
  shortcutFromEvent,
  shortcutMatchesEvent,
  shortcutsConflict,
  validateAppShortcutConfig,
} from '../src/shared/shortcuts.ts';
import { Store } from '../src/storage/db.ts';

function tempDirectory(t, prefix) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('应用快捷键解析、跨平台匹配、录制与展示', () => {
  assert.deepEqual(DEFAULT_APP_SHORTCUTS, {
    searchSessions: 'CommandOrControl+K',
    findMessages: 'CommandOrControl+F',
    newSession: 'CommandOrControl+N',
    guideTurn: 'Alt+Enter',
  });
  assert.deepEqual(resolveAppShortcuts({
    searchSessions: '',
    findMessages: 'CommandOrControl+C',
    newSession: 'alt+n',
  }), {
    searchSessions: '',
    findMessages: DEFAULT_APP_SHORTCUTS.findMessages,
    newSession: 'Alt+N',
    guideTurn: 'Alt+Enter',
  });
  assert.deepEqual(resolveAppShortcuts({ guideTurn: 'not+a+key' }), DEFAULT_APP_SHORTCUTS);

  assert.equal(normalizeShortcut(' cmdorctrl + shift + k '), 'CommandOrControl+Shift+K');
  assert.equal(normalizeShortcut('option+return'), 'Alt+Enter');
  assert.equal(normalizeShortcut('Ctrl++K'), null);
  assert.equal(normalizeShortcut('Hyper+K'), null);

  const macCommand = { key: 'k', code: 'KeyK', metaKey: true };
  const macControl = { key: 'k', code: 'KeyK', ctrlKey: true };
  const winControl = { key: 'n', code: 'KeyN', ctrlKey: true };
  const winMeta = { key: 'n', code: 'KeyN', metaKey: true };
  assert.equal(shortcutFromEvent(macCommand, 'mac'), 'CommandOrControl+K');
  assert.equal(shortcutFromEvent(macControl, 'mac'), 'Control+K');
  assert.equal(shortcutFromEvent(winControl, 'win'), 'CommandOrControl+N');
  assert.equal(shortcutFromEvent(winMeta, 'win'), 'Super+N');
  assert.equal(shortcutFromEvent({ key: ' ', metaKey: true }, 'mac'), 'CommandOrControl+Space');
  assert.equal(shortcutFromEvent({ key: 'Shift', shiftKey: true }, 'win'), null);
  assert.equal(shortcutFromEvent({ ...macCommand, repeat: true }, 'mac'), null);

  assert.equal(shortcutMatchesEvent('CommandOrControl+K', macCommand, 'mac'), true);
  assert.equal(shortcutMatchesEvent('CommandOrControl+K', macControl, 'mac'), false);
  assert.equal(shortcutMatchesEvent('CommandOrControl+K', { ...macCommand, shiftKey: true }, 'mac'), false);
  assert.equal(shortcutMatchesEvent('CommandOrControl+N', winControl, 'win'), true);
  assert.equal(shortcutMatchesEvent('CommandOrControl+N', { ...winControl, repeat: true }, 'win'), false);
  assert.equal(shortcutMatchesEvent('Alt+Enter', { key: 'Enter', code: 'Enter', altKey: true }, 'mac'), true);

  const macDeadKey = { key: 'Dead', code: 'KeyE', altKey: true };
  const winAltGraphCharacter = {
    key: '€',
    code: 'KeyE',
    ctrlKey: true,
    altKey: true,
    getModifierState: modifier => modifier === 'AltGraph',
  };
  const winCtrlAltE = {
    key: 'e',
    code: 'KeyE',
    ctrlKey: true,
    altKey: true,
    getModifierState: () => false,
  };
  assert.equal(shortcutFromEvent(macDeadKey, 'mac'), null);
  assert.equal(shortcutMatchesEvent('Alt+E', macDeadKey, 'mac'), false);
  assert.equal(shortcutFromEvent(winAltGraphCharacter, 'win'), null);
  assert.equal(shortcutMatchesEvent('CommandOrControl+Alt+E', winAltGraphCharacter, 'win'), false);
  assert.equal(shortcutFromEvent({ key: 'AltGraph', code: 'AltRight' }, 'win'), null);
  assert.equal(shortcutMatchesEvent(
    'CommandOrControl+Alt+E',
    { ...winCtrlAltE, altGraphKey: true },
    'win',
  ), false);
  assert.equal(shortcutMatchesEvent('CommandOrControl+Alt+E', winCtrlAltE, 'win'), true);

  assert.equal(shortcutsConflict('CommandOrControl+K', 'Ctrl+K', 'win'), true);
  assert.equal(shortcutsConflict('CommandOrControl+K', 'Ctrl+K', 'mac'), false);
  assert.deepEqual(shortcutDisplayParts('CommandOrControl+Shift+K', 'mac'), ['⌘', '⇧', 'K']);
  assert.equal(formatShortcut('CommandOrControl+Shift+K', 'mac'), '⌘⇧K');
  assert.equal(formatShortcut('CommandOrControl+Shift+K', 'win'), 'Ctrl+Shift+K');
  assert.equal(formatShortcut('Alt+Enter', 'mac'), '⌥↵');
});

test('应用快捷键拒绝不安全组合、重复项及全局快捷键冲突', () => {
  for (const platform of ['mac', 'win']) {
    for (const shortcut of Object.values(DEFAULT_APP_SHORTCUTS)) {
      assert.equal(appShortcutValidationError(shortcut, platform), null, shortcut);
    }
  }
  assert.equal(appShortcutValidationError('', 'mac'), null);
  assert.equal(appShortcutValidationError('F9', 'win'), null);
  assert.match(appShortcutValidationError('K', 'mac') ?? '', /至少|需包含/u);
  assert.match(appShortcutValidationError('Shift+K', 'win') ?? '', /至少|需包含/u);
  assert.match(appShortcutValidationError('CommandOrControl+C', 'mac') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Space', 'win') ?? '', /占用/u);
  assert.match(appShortcutValidationError('Alt+F4', 'win') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Shift+I', 'win') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Alt+I', 'mac') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Control+F', 'mac') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Shift+3', 'mac') ?? '', /占用/u);
  assert.match(appShortcutValidationError('Super+K', 'win') ?? '', /占用/u);
  assert.match(appShortcutValidationError('Alt+Space', 'win') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Shift+R', 'win') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Shift+V', 'mac') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Shift+V', 'win') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Alt+H', 'mac') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Alt+Shift+V', 'mac') ?? '', /占用/u);
  assert.match(appShortcutValidationError('CommandOrControl+Control+Shift+3', 'mac') ?? '', /占用/u);
  assert.equal(appShortcutValidationError('CommandOrControl+Shift+M', 'mac'), null);
  assert.equal(appShortcutValidationError('CommandOrControl+Shift+M', 'win'), null);
  assert.equal(appShortcutValidationError('CommandOrControl+Alt+H', 'win'), null);
  assert.equal(appShortcutValidationError('CommandOrControl+Alt+Shift+V', 'win'), null);

  const platformSpecific = validateAppShortcutConfig(
    { findMessages: 'CommandOrControl+Alt+C' },
    { platform: 'win' },
  );
  assert.equal(platformSpecific.ok, true);
  assert.equal(validateAppShortcutConfig(
    { findMessages: 'CommandOrControl+Alt+C' },
    { platform: 'mac' },
  ).ok, false);

  const partial = validateAppShortcutConfig(
    { searchSessions: 'alt + k' },
    { platform: 'mac', globalShortcut: 'Alt+Space' },
  );
  assert.equal(partial.ok, true);
  if (partial.ok) {
    assert.equal(partial.value.searchSessions, 'Alt+K');
    assert.equal(partial.value.findMessages, DEFAULT_APP_SHORTCUTS.findMessages);
  }

  const duplicate = validateAppShortcutConfig(
    { newSession: 'Alt+K' },
    { platform: 'win', existing: { searchSessions: 'Alt+K' } },
  );
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.match(duplicate.error, /多个功能/u);

  const globalConflict = validateAppShortcutConfig(
    { findMessages: 'Ctrl+Shift+K' },
    { platform: 'win', globalShortcut: 'CommandOrControl+Shift+K' },
  );
  assert.equal(globalConflict.ok, false);
  if (!globalConflict.ok) assert.match(globalConflict.error, /全局唤起/u);
});

test('桌面配置字段级保存快捷键并拒绝冲突，旧配置保持原状', (t) => {
  const home = tempDirectory(t, 'creaone-app-shortcuts-');
  let store = new Store(home);
  try {
    store.run(
      "INSERT INTO app_settings(key,value_json) VALUES ('desktop_config',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
      JSON.stringify({ globalShortcut: 'Alt+Space' }),
    );
    assert.deepEqual(store.desktopConfig(), { globalShortcut: 'Alt+Space' });
    assert.throws(
      () => store.patchDesktopConfig({ globalShortcut: 'CommandOrControl+K' }),
      (error) => error.code === 40001,
    );
    assert.deepEqual(store.desktopConfig(), { globalShortcut: 'Alt+Space' });

    const first = store.patchDesktopConfig({ appShortcuts: { searchSessions: ' alt + k ' } });
    assert.deepEqual(first, {
      globalShortcut: 'Alt+Space',
      appShortcuts: {
        searchSessions: 'Alt+K',
        findMessages: 'CommandOrControl+F',
        newSession: 'CommandOrControl+N',
        guideTurn: 'Alt+Enter',
      },
    });

    const second = store.patchDesktopConfig({
      appShortcuts: { findMessages: 'CommandOrControl+Shift+F' },
    });
    assert.equal(second.appShortcuts.searchSessions, 'Alt+K');
    assert.equal(second.appShortcuts.findMessages, 'CommandOrControl+Shift+F');
    assert.equal(second.appShortcuts.newSession, 'CommandOrControl+N');

    const global = store.patchDesktopConfig({ globalShortcut: 'Ctrl+Alt+C' });
    assert.equal(global.globalShortcut, 'Ctrl+Alt+C');
    assert.deepEqual(global.appShortcuts, second.appShortcuts);
    const tray = store.patchDesktopConfig({ trayLowMemory: { enabled: true, delaySeconds: 300 } });
    assert.deepEqual(tray.appShortcuts, second.appShortcuts);

    for (const invalid of [
      { appShortcuts: { newSession: 'Alt+K' } },
      { appShortcuts: { guideTurn: 'CommandOrControl+C' } },
      { appShortcuts: { guideTurn: 'Ctrl++K' } },
      { globalShortcut: 'Alt+K' },
    ]) {
      assert.throws(() => store.patchDesktopConfig(invalid), (error) => error.code === 40001);
    }
    assert.equal(store.desktopConfig().globalShortcut, 'Ctrl+Alt+C');
    assert.deepEqual(store.desktopConfig().appShortcuts, second.appShortcuts);
  } finally {
    store.close();
  }

  store = new Store(home);
  try {
    assert.deepEqual(store.desktopConfig().appShortcuts, {
      searchSessions: 'Alt+K',
      findMessages: 'CommandOrControl+Shift+F',
      newSession: 'CommandOrControl+N',
      guideTurn: 'Alt+Enter',
    });
  } finally {
    store.close();
  }
});

test('桌面配置接口支持快捷键字段级 PATCH 并校验冲突', { timeout: 30_000 }, async (t) => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-app-shortcuts-runtime-')));
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(temp, { recursive: true, force: true });
  });
  runtime = await startRuntime({
    home: join(temp, 'runtime'),
    appPath: temp,
    externalHarnesses: [],
    host: { encrypt: (value) => value, decrypt: (value) => value },
  });
  const headers = {
    Authorization: 'Bearer ' + runtime.config.token,
    'Content-Type': 'application/json',
  };
  const request = async (body) => (await fetch(runtime.config.baseUrl + '/app/desktop/config', {
    method: 'PATCH',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  })).json();
  const api = async (body) => {
    const response = await request(body);
    assert.equal(response.code, 0, JSON.stringify(response));
    return response.data;
  };

  assert.deepEqual(await api({ appShortcuts: { searchSessions: 'Alt+K' } }), {
    globalShortcut: 'Alt+Space',
    appShortcuts: {
      searchSessions: 'Alt+K',
      findMessages: 'CommandOrControl+F',
      newSession: 'CommandOrControl+N',
      guideTurn: 'Alt+Enter',
    },
  });
  assert.deepEqual(await api({ appShortcuts: { findMessages: 'Alt+M' } }), {
    globalShortcut: 'Alt+Space',
    appShortcuts: {
      searchSessions: 'Alt+K',
      findMessages: 'Alt+M',
      newSession: 'CommandOrControl+N',
      guideTurn: 'Alt+Enter',
    },
  });
  for (const invalid of [
    { appShortcuts: { newSession: 'Alt+K' } },
    { appShortcuts: { guideTurn: 'CommandOrControl+V' } },
    { globalShortcut: 'Alt+K' },
  ]) {
    assert.equal((await request(invalid)).code, 40001);
  }
  assert.equal(runtime.desktopConfig().appShortcuts.searchSessions, 'Alt+K');
  assert.equal(runtime.desktopConfig().appShortcuts.findMessages, 'Alt+M');
});
