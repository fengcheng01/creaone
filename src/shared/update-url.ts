/** 更新链路只接受带可信 HTTPS 地址的清单、安装包和重定向目标。 */
export const MAX_UPDATE_REDIRECTS = 5;

export function secureUpdateUrl(raw: unknown): URL | null {
  try {
    const target = raw instanceof URL ? raw : new URL(String(raw));
    if (target.protocol !== 'https:' || target.username || target.password) return null;
    return target;
  } catch {
    return null;
  }
}

export function isSecureUpdateUrl(value: unknown): value is string {
  return secureUpdateUrl(value)?.href === value;
}

export function safeUpdateRedirectTarget(raw: unknown, base?: string | URL): URL | null {
  try {
    return secureUpdateUrl(base === undefined ? raw : new URL(String(raw), base));
  } catch {
    return null;
  }
}
