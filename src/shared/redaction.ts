const sensitiveKey = /(?:secret|token|password|passwd|credential|authorization|cookie|(?:api|private|access|signing)[_-]?key|(?:^|[_-])(?:key|auth|jwt)(?:$|[_-]))/iu;
const secretField = /(?:["']?([\w-]+)["']?\s*[:=]\s*|--([\w-]+)\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/gu;

export function redactSensitiveText(value: string, env: NodeJS.ProcessEnv = process.env): string {
  const secrets = Object.entries(env).flatMap(([key, entry]) => sensitiveKey.test(key) && entry && entry.length >= 6 ? [entry] : [])
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) value = value.replaceAll(secret, '[已隐藏]');
  return value
    .replace(/\bBearer[ \t]+[A-Za-z0-9._~+\/=-]+/giu, 'Bearer [已隐藏]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9-]+)\b/gu, '[已隐藏]')
    .replace(/\b(https?:\/\/)[^/\s@]+@/giu, '$1[已隐藏]@')
    .replace(/([?&])([\w-]+)=[^&#\s]+/gu, (match, delimiter: string, key: string) =>
      sensitiveKey.test(key) ? delimiter + '[已隐藏]' : match)
    .replace(secretField, (match, field: string | undefined, flag: string | undefined) =>
      sensitiveKey.test(field ?? flag ?? '') ? '[已隐藏]' : match);
}

/** 通用字段匹配可能把 “ERROR: token=…” 整体当成普通键值，打印日志前先处理嵌套的敏感赋值。 */
export function redactSensitiveLogText(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return redactSensitiveText(value.replace(
    /(?<![\w-])(?:["']?[\w-]{0,128}(?:secret|token|password|passwd|credential|authorization|cookie|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key)["']?[ \t]*[:=][ \t]*|--[\w-]{0,128}(?:secret|token|password|key)[ \t]+)[^\r\n]*/giu,
    '[已隐藏]',
  ), env);
}
