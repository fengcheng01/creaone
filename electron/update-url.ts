/**
 * 更新相关地址校验：清单取数与安装包下载共用同一套重定向安全规则。
 */

/** 校验重定向目标：仅允许 http/https 且不得携带凭证。 */
export function safeRedirectTarget(raw: unknown): URL | null {
  try {
    const target = new URL(String(raw));
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
    if (target.username || target.password) return null;
    return target;
  } catch {
    return null;
  }
}
