const sensitiveKey = /(?:secret|token|password|passwd|credential|authorization|cookie|(?:api|private|access|signing)[_-]?key|(?:^|[_-])(?:key|auth|jwt|sig|signature)(?:$|[_-]))/iu;
const presignedUrlParam = /^(?:x-amz-(?:signature|credential|security-token)|x-goog-(?:signature|credential)|awsaccesskeyid|googleaccessid|signature|sig|sas)$/iu;
const pemBlockPattern = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const secretFieldPrefix = /(?<![\w-])["']?([\w-]+)["']?\s*[:=]\s*/gu;
const secretFlagPrefix = /(?<![\w-])--([\w-]+)\s+/gu;
const secretSchemePrefix = /^(?:Bearer|Basic|Token)[ \t]+/iu;
const quotedSecretValue = /^(?:"[^"\r\n]*"|'[^'\r\n]*')/u;
const secretValueBoundary = /[\s,;&，。；:：！？、)\]）】}>」』”’]/u;
const colonContinuation = /[A-Za-z0-9._~+\/=-]/u;
const redactedValue = /^(?:\[已隐藏\]|["']\[已隐藏\]["'])(?=$|[\s,;&，。；：！？、)\]）】}>」』”’:])/u;
const pairedDelimiters: Readonly<Record<string, string>> = {
  '(': ')', '[': ']', '{': '}', '<': '>', '（': '）', '【': '】', '《': '》',
  '「': '」', '『': '』', '‘': '’', '“': '”',
};
const REDACTED = '[已隐藏]';

function selectedSecretValue(input: string): string | undefined {
  const scheme = secretSchemePrefix.exec(input)?.[0] ?? '';
  const candidate = input.slice(scheme.length);
  if (!candidate || redactedValue.test(candidate)) return undefined;
  const quoted = quotedSecretValue.exec(candidate)?.[0];
  if (quoted) return scheme + quoted;
  const first = Array.from(candidate)[0];
  if (!first || /\s/u.test(first)) return undefined;
  const afterFirst = candidate.slice(first.length);
  let length = 0;
  while (length < afterFirst.length) {
    const character = afterFirst[length];
    if (!secretValueBoundary.test(character)) {
      length += 1;
      continue;
    }
    if ((character === ':' || character === '：') && colonContinuation.test(afterFirst[length + 1] ?? '')) {
      length += 1;
      continue;
    }
    break;
  }
  const continuation = afterFirst.slice(0, length);
  const closer = pairedDelimiters[first];
  const closing = closer && candidate[first.length + continuation.length] === closer ? closer : '';
  return scheme + first + continuation + closing;
}

function sensitiveValueRanges(value: string) {
  const ranges: Array<{ start: number; end: number }> = [];
  const collect = (pattern: RegExp) => {
    pattern.lastIndex = 0;
    for (const match of value.matchAll(pattern)) {
      const field = match[1];
      if (!field || !sensitiveKey.test(field)) continue;
      const matchStart = match.index ?? 0;
      const valueStart = matchStart + match[0].length;
      const selected = selectedSecretValue(value.slice(valueStart));
      if (selected) ranges.push({ start: matchStart, end: valueStart + selected.length });
    }
  };
  collect(secretFieldPrefix);
  collect(secretFlagPrefix);
  return ranges;
}

function mergeRanges(ranges: Array<{ start: number; end: number }>) {
  ranges.sort((left, right) => left.start - right.start || right.end - left.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (!previous || range.start >= previous.end) merged.push(range);
    else previous.end = Math.max(previous.end, range.end);
  }
  return merged;
}

function environmentSecretRanges(value: string, env: NodeJS.ProcessEnv) {
  const secrets = [...new Set(Object.entries(env)
    .flatMap(([key, entry]) => sensitiveKey.test(key) && entry && entry.length >= 6 ? [entry] : []))]
    .sort((left, right) => right.length - left.length);
  const ranges: Array<{ start: number; end: number }> = [];
  for (const secret of secrets) {
    let cursor = 0;
    while (cursor <= value.length - secret.length) {
      const start = value.indexOf(secret, cursor);
      if (start < 0) break;
      ranges.push({ start, end: start + secret.length });
      cursor = start + secret.length;
    }
  }
  return ranges;
}

function maskSensitiveValues(value: string, ranges: Array<{ start: number; end: number }>): string {
  const merged = mergeRanges(ranges);
  if (!merged.length) return value;
  let masked = '';
  let cursor = 0;
  for (const range of merged) {
    masked += value.slice(cursor, range.start) + REDACTED;
    cursor = range.end;
  }
  return masked + value.slice(cursor);
}

/** 逐行替换跨行 PEM 私钥块，严格保持原始换行数量以兼容命令日志行号索引。 */
function redactPemBlocksPreservingLines(input: string): string {
  return input.replace(pemBlockPattern, block =>
    block.split(/\r?\n/u).map(() => REDACTED).join('\n'),
  );
}

export function redactSensitiveText(value: string, env: NodeJS.ProcessEnv = process.env): string {
  const pemMasked = redactPemBlocksPreservingLines(value);
  const ranges = [
    ...sensitiveValueRanges(pemMasked),
    ...environmentSecretRanges(pemMasked, env),
  ];
  const normalized = maskSensitiveValues(pemMasked, ranges)
    .replace(/\bBearer[ \t]+[A-Za-z0-9._~+\/:=-]+/giu, 'Bearer ' + REDACTED)
    .replace(/\bBasic[ \t]+[A-Za-z0-9._~+\/:=-]+/giu, 'Basic ' + REDACTED)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, REDACTED)
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu, REDACTED)
    .replace(/\b(?:sk-[A-Za-z0-9_:-]+|pk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_:]+|github_pat_[A-Za-z0-9_:]+|glpat-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9:-]+)\b/gu, REDACTED)
    .replace(/\b(https?:\/\/)[^/\s@]+@/giu, '$1[已隐藏]@')
    .replace(/([?&])([\w-]+)=([^&#\s]+)/gu, (match, delimiter: string, key: string, rawValue: string) =>
      (sensitiveKey.test(key) || presignedUrlParam.test(key)) && !redactedValue.test(rawValue)
        ? delimiter + REDACTED
        : match);
  return normalized;
}

/** 通用字段匹配可能把 “ERROR: token=…” 整体当成普通键值，打印日志前先处理嵌套的敏感赋值。 */
export function redactSensitiveLogText(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return redactSensitiveText(value.replace(
    /(?<![\w-])(?:["']?[\w-]{0,128}(?:secret|token|password|passwd|credential|authorization|cookie|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key)["']?[ \t]*[:=][ \t]*|--[\w-]{0,128}(?:secret|token|password|key)[ \t]+)[^\r\n]*/giu,
    REDACTED,
  ), env);
}

/**
 * 用户要求只在敏感赋值的值位置脱敏，保留同一条约束中的业务文字，
 * 避免把整行压成统一的占位符后既丢失要求又造成错误的覆盖判断。
 */
export function redactSensitiveStructuredText(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return redactSensitiveText(value, env);
}
