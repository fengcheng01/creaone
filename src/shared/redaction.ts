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
