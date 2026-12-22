/**
 * OpenCode CLI 共享模型版本门禁纯逻辑（供运行时与前端共同复用）。
 * 当前仅实测通过 OpenCode 1.x 的 `OPENCODE_CONFIG_CONTENT` 注入方式；
 * 2.x 或无法确认主版本的安装一律阻止启用共享模型，不猜测兼容。
 */

/**
 * 解析 OpenCode CLI 版本号的主版本段。
 * 示例：`"1.2.15"` → `1`，`"v2.0.0-beta.1"` → `2`，无法解析返回 `null`。
 */
export function parseOpenCodeMajorVersion(version?: string | null): number | null {
  if (!version || typeof version !== 'string') return null;
  const match = /^\s*v?(\d+)\.\d+/iu.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) ? major : null;
}

/** 仅对已实测通过的 OpenCode 1.x 版本开放 CreaOne 共享模型。 */
export function isSupportedOpenCodeSharedModelVersion(version?: string | null): boolean {
  return parseOpenCodeMajorVersion(version) === 1;
}

/** OpenCode 版本不符合共享模型已验证范围时的明确错误文案。 */
export function openCodeSharedModelVersionError(version?: string | null): string {
  const trimmed = version?.trim();
  if (trimmed) {
    return `当前仅实测支持 OpenCode 1.x 使用 CreaOne 共享模型，检测到的版本（${trimmed}）尚未验证配置注入方式，请切回原生模型`;
  }
  return '无法确认当前 OpenCode 版本（仅实测支持 1.x），已阻止启用 CreaOne 共享模型；请先刷新引擎状态或切回原生模型';
}
