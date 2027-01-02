import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ResolvedTheme, ThemePreference } from '../common/appearance.ts';

export type WorkbenchTheme = ResolvedTheme;
type WindowAppearance = { themePreference: ThemePreference; resolvedTheme: WorkbenchTheme };
const fileName = 'window-appearance.json';

export function normalizeWorkbenchTheme(value: unknown): WorkbenchTheme {
  return value === 'dark' ? 'dark' : 'light';
}

export function workbenchBackgroundColor(theme: WorkbenchTheme): string {
  return theme === 'dark' ? '#15181b' : '#f6f7f7';
}

export function readWindowPreference(userData: string): ThemePreference {
  try {
    const { themePreference } = JSON.parse(readFileSync(join(userData, fileName), 'utf8'));
    if (themePreference === 'dark' || themePreference === 'light') return themePreference;
  } catch {
    // 首次启动或本地偏好损坏时跟随系统。
  }
  return 'system';
}

export function syncWindowAppearance(raw: unknown, native: {
  themeSource: ThemePreference; readonly shouldUseDarkColors: boolean;
}): WindowAppearance {
  const preference = raw && typeof raw === 'object' && 'preference' in raw ? raw.preference : raw;
  const themePreference = preference === 'system' ? preference : normalizeWorkbenchTheme(preference);
  // 从强制浅/深切回系统时，Renderer 上报的 resolved 可能仍受旧 themeSource 影响。
  if (native.themeSource !== themePreference) native.themeSource = themePreference;
  const resolvedTheme = themePreference === 'system' ? (native.shouldUseDarkColors ? 'dark' : 'light') : themePreference;
  return { themePreference, resolvedTheme };
}

export function saveWindowAppearance(userData: string, appearance: WindowAppearance) {
  const file = join(userData, fileName);
  const temp = file + '.' + process.pid + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(appearance), { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
