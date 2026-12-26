import { DESKTOP_PERMISSION_KEYS, type DesktopPermissionKey } from '../common/computer-use.ts';

/**
 * macOS 系统设置隐私与安全性面板的固定枚举映射。
 * 仅允许受信任 Electron 主进程按此白名单跳转，绝不开放任意 URL Scheme，也不自动修改系统权限。
 */
const MACOS_PRIVACY_URLS: Readonly<Record<DesktopPermissionKey, string>> = Object.freeze({
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screenRecording: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  inputObservation: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent',
});

export type OpenMacOsPrivacyResult =
  | { opened: true }
  | { opened: false; reason: 'unsupported_platform' | 'invalid_pane' | 'open_failed' };

/** 按固定枚举与当前平台解析 macOS 系统设置跳转地址；非 darwin 或非法枚举一律返回 null。 */
export function resolveMacOsPrivacyUrl(pane: unknown, platform: string = process.platform): string | null {
  if (platform !== 'darwin') return null;
  if (typeof pane !== 'string') return null;
  if (!(DESKTOP_PERMISSION_KEYS as readonly string[]).includes(pane)) return null;
  return MACOS_PRIVACY_URLS[pane as DesktopPermissionKey];
}

/** 打开 macOS 系统设置对应权限页；非 macOS、非法参数或打开失败均安全返回结构化原因。 */
export async function openMacOsPrivacySettings(
  pane: unknown,
  opener: (url: string) => Promise<void>,
  platform: string = process.platform,
): Promise<OpenMacOsPrivacyResult> {
  if (platform !== 'darwin') return { opened: false, reason: 'unsupported_platform' };
  const url = resolveMacOsPrivacyUrl(pane, platform);
  if (!url) return { opened: false, reason: 'invalid_pane' };
  try {
    await opener(url);
    return { opened: true };
  } catch {
    return { opened: false, reason: 'open_failed' };
  }
}
