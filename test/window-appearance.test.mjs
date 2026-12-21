import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  normalizeWorkbenchTheme,
  workbenchBackgroundColor,
} from '../electron/window-appearance.ts';

test('工作台窗口背景跟随主题并使用不透明的界面底色', () => {
  assert.equal(normalizeWorkbenchTheme('dark'), 'dark');
  assert.equal(normalizeWorkbenchTheme('light'), 'light');
  assert.equal(normalizeWorkbenchTheme('unexpected'), 'light');
  assert.equal(workbenchBackgroundColor('light'), '#f6f7f9');
  assert.equal(workbenchBackgroundColor('dark'), '#17191e');
});

test('Windows 恢复最小化窗口时请求完整重绘，并同步主窗口底色', () => {
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  assert.match(main, /backgroundColor: workbenchBackgroundColor\(workbenchTheme\)/u);
  assert.match(main, /process\.platform === 'win32'[\s\S]*target\.on\('restore'[\s\S]*target\.webContents\.invalidate\(\)/u);
  assert.match(main, /ipcMain\.handle\('creaone:window-theme'[\s\S]*window!\.setBackgroundColor\(workbenchBackgroundColor\(workbenchTheme\)\)/u);
});
