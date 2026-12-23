// 仅把完整路径或常见文件名变为操作入口，保留普通代码、版本号和外链。
const firmwareExtensionNames = 'bin|elf|hex|uf2|img|map|out|axf|srec|s19|mot|rom|fw|efi|wasm|o|a|so|dylib|dll|dat|db|sqlite3?';
const fileExtension = new RegExp(
  '\\.(?:' +
  firmwareExtensionNames +
  '|exe|msi|dmg|pkg|deb|rpm|apk|ipa|iso|zip|7z|tar|gz|tgz|bz2|xz|rar|jar|war' +
  '|pdf|docx?|xlsx?|pptx?|rtf|csv|tsv|md|txt|log|jsonl?|ya?ml|toml|xml|ini|html?|css|[cm]?[jt]sx?|vue|py|java|go|rs|c|cpp|h|sh|sql|diff|patch' +
  '|png|jpe?g|webp|gif|svg|ico|mp[34]|m4v|mov|ogv|wav|webm|lst|lds)$',
  'iu',
);
const genericPathFile = /\/[^/\s]+\.[a-z][a-z0-9]{0,12}$/iu;
const textExtensionBoundary = new RegExp(
  '\\.(?:' + firmwareExtensionNames + '|exe|msi|dmg|pkg|deb|rpm|apk|ipa|iso|zip|7z|tar|gz|tgz|bz2|xz|rar|jar|war' +
  '|pdf|docx?|xlsx?|pptx?|rtf|csv|tsv|md|txt|log|jsonl?|ya?ml|toml|xml|ini|html?|css|[cm]?[jt]sx?|vue|py|java|go|rs|c|cpp|h|sh|sql|diff|patch' +
  '|png|jpe?g|webp|gif|svg|ico|mp[34]|m4v|mov|ogv|wav|webm|lst|lds)(?![A-Za-z0-9_.-])',
  'giu',
);
const plainTextProductNames = new Set([
  'node.js', 'next.js', 'nuxt.js', 'vue.js', 'react.js', 'angular.js', 'three.js',
  'd3.js', 'chart.js', 'express.js', 'ember.js', 'backbone.js', 'solid.js', 'preact.js', 'deno.js',
]);
const plainTextMapReceivers = new Set([
  'arr', 'array', 'list', 'items', 'entries', 'rows', 'values', 'keys', 'files',
  'nodes', 'children', 'elements', 'records', 'results', 'data', 'map',
]);
const videoMimeByExtension = new Map([
  [".mp4", "video/mp4"],
  [".m4v", "video/mp4"],
  [".webm", "video/webm"],
  [".mov", "video/quicktime"],
  [".ogv", "video/ogg"]
]);

export function deliverableVideoMime(path: string): string | undefined {
  const name = path.split(/[\\/]/u).pop()?.toLowerCase() ?? "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? videoMimeByExtension.get(name.slice(dot)) : undefined;
}

export type DeliverableKind = 'file' | 'directory';

function normalizedPath(value: string): string {
  return value.trim().replaceAll('\\', '/');
}

/** 末尾带目录分隔符且至少包含一个有效路径段时，视为明确的目录引用。 */
export function isDirectoryReference(value: string): boolean {
  const normalized = normalizedPath(value);
  if (!normalized.endsWith('/')) return false;
  const stripped = normalized.replace(/\/+$/u, '');
  if (!stripped || stripped === '.' || /^[A-Za-z]:$/u.test(stripped)) return false;
  return stripped.split('/').some(segment => segment !== '' && segment !== '.');
}

export function deliverableKind(value: string): DeliverableKind {
  return isDirectoryReference(value) ? 'directory' : 'file';
}

export interface DeliverableRevisionStat {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  dev: number;
  ino: number;
}

export function deliverableFileRevision(stat: DeliverableRevisionStat): string {
  const micros = (value: number) => Math.round(value * 1000).toString(36);
  return [
    stat.size.toString(36),
    micros(stat.mtimeMs),
    micros(stat.ctimeMs),
    micros(stat.birthtimeMs),
    stat.dev.toString(36),
    stat.ino.toString(36),
  ].join(".");
}

export function resumeVideoTime(saved: number, duration: number): number {
  if (!Number.isFinite(saved) || saved <= 0 || !Number.isFinite(duration) || duration <= 0) return 0;
  return Math.min(saved, Math.max(0, duration - 0.1));
}

export function deliverablePath(value: string, link = false): string | undefined {
  if (!value || value.length > 4096) return;
  let path = value.trim();
  if (link) {
    try { path = decodeURIComponent(path.split(/[?#]/u, 1)[0]); } catch { return; }
  }
  if (/[\r\n\t\x00-\x1f]/u.test(path)) return;
  const local = path.replaceAll("\\", "/");
  if (local.startsWith("//") || local.startsWith("…") || local.startsWith("...") || local.split("/").includes("..") ||
      /^(?:[A-Za-z][A-Za-z0-9+.-]+):/u.test(local) ||
      /^[A-Za-z]:\/\//u.test(local) ||
      /[<>"|?*\x00-\x1f:]/u.test(local.replace(/^[A-Za-z]:\//u, "")) ||
      /^(?:(?:git|npm|pnpm|node|python3?|cat|echo|cp|mv|rm|open|cd|ls|curl|bash|sh|java|tar|unzip)\s+|\$ |~\/)|\s--?\w|[=;`]/u.test(local)) return;
  if (isDirectoryReference(local)) return path;
  const base = local.split("/").at(-1) ?? "";
  if (/\.map$/iu.test(local) && !local.includes('/')) {
    const stem = base.slice(0, -4);
    if (/^[A-Z]/u.test(stem) || plainTextMapReceivers.has(stem.toLowerCase())) return;
  }
  if (fileExtension.test(local)) {
    const ext = fileExtension.exec(local)?.[0] ?? "";
    if (base.length <= ext.length) return;
    return path;
  }
  if (!(local.includes("/") && genericPathFile.test(local))) return;
  return path;
}

export interface DeliverableReference {
  start: number;
  end: number;
  path: string;
  kind: DeliverableKind;
}

function looksLikePlainTextMapSymbol(path: string, text: string, end: number): boolean {
  if (!/\.map$/iu.test(path)) return false;
  const base = path.slice(0, -4);
  if (base.includes('/') || base.includes('\\') || base.includes('.') || /[_\-\d]/u.test(base)) return false;
  if (/^[A-Z]/u.test(base)) return true;
  if (text[end] === '(') return true;
  return plainTextMapReceivers.has(base.toLowerCase());
}

/** 代码片段、赋值右侧或 shell 选项之后的词不应被当作普通文本文件引用。 */
function blockedPlainTextContext(text: string, start: number): boolean {
  const before = text.slice(Math.max(0, start - 12), start);
  if (/(?:^|[\s,;])(?:=|\+=|==)\s*$/u.test(before)) return true;
  if (/--\s+$/u.test(before)) return true;
  return false;
}

const hardDelimiter = /[\s,;!?()[\]{}<>"'`，。；：、！？（）【】《》“”‘’\u3000]/u;
const asciiPathRun = /[A-Za-z0-9_./\\:~%+@#$&*-]+/gu;

function pushReference(
  references: DeliverableReference[],
  text: string,
  start: number,
  end: number,
  plainText: boolean,
) {
  while (start < end && hardDelimiter.test(text[start])) start++;
  while (end > start && /[.,;:!?]/u.test(text[end - 1])) end--;
  if (end <= start) return;
  if (plainText && blockedPlainTextContext(text, start)) return;
  const raw = text.slice(start, end);
  const path = deliverablePath(raw);
  if (!path) return;
  if (plainText) {
    const bare = !path.includes('/') && !path.includes('\\');
    if (bare && plainTextProductNames.has(path.toLowerCase())) return;
    if (bare && looksLikePlainTextMapSymbol(path, text, start + raw.length)) return;
  }
  references.push({ start, end, path, kind: deliverableKind(path) });
}

function scanQuoted(text: string, references: DeliverableReference[]) {
  const quoted = /"([^"\n]+)"|'([^'\n]+)'|“([^”\n]+)”|‘([^’\n]+)’/gu;
  for (const match of text.matchAll(quoted)) {
    const inner = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (!inner) continue;
    const leading = inner.length - inner.trimStart().length;
    const start = match.index! + match[0].indexOf(inner) + leading;
    const value = inner.trim();
    const path = deliverablePath(value);
    if (!path) continue;
    references.push({ start, end: start + value.length, path, kind: deliverableKind(path) });
  }
}

/** Windows 绝对路径可包含空格，以扩展名或目录分隔符后的空白作为结束位置。 */
function scanWindowsPaths(text: string, references: DeliverableReference[]) {
  for (const drive of text.matchAll(/(?<![A-Za-z0-9_])[A-Za-z]:[\\/]/gu)) {
    const start = drive.index!;
    let limit = text.length;
    for (let index = start + 3; index < text.length; index++) {
      const char = text[index];
      if (char === '\n' || char === '\r' || char === '<' || char === '>' || char === '"' || char === '|' ||
          char === '?' || char === '*' || char === '`' || char === '，' || char === '。' || char === '；' ||
          char === '、' || char === '！' || char === '？' || char === '）' || char === '】' || char === '》') {
        limit = index;
        break;
      }
    }
    const span = text.slice(start, limit);
    let chosen: { end: number; path: string } | undefined;
    textExtensionBoundary.lastIndex = 0;
    for (const ext of span.matchAll(textExtensionBoundary)) {
      const end = ext.index! + ext[0].length;
      const path = deliverablePath(span.slice(0, end));
      if (path) { chosen = { end, path }; break; }
    }
    if (!chosen) {
      for (let index = 2; index < span.length; index++) {
        if (span[index] !== '/' && span[index] !== '\\') continue;
        const next = span[index + 1];
        if (next !== undefined && !hardDelimiter.test(next)) continue;
        const candidate = span.slice(0, index + 1);
        const path = deliverablePath(candidate);
        if (path && isDirectoryReference(path)) { chosen = { end: index + 1, path }; break; }
      }
    }
    if (!chosen) continue;
    const value = span.slice(0, chosen.end);
    references.push({ start, end: start + value.length, path: chosen.path, kind: deliverableKind(chosen.path) });
  }
}

/**
 * 从普通 Markdown 文本节点中查找文件与目录引用。
 * 只在点击/渲染阶段使用共享规则，不访问磁盘；候选是否真实存在由后端在点击时校验。
 */
export function findDeliverableReferences(
  text: string,
  options: { allowWhitespacePath?: boolean } = {},
): DeliverableReference[] {
  if (!text || text.length < 3) return [];
  if (!/[./\\]/u.test(text)) return [];
  const trimmed = text.trim();
  // 表格单元格常直接放一个带空格的路径，允许把整个单元格当作单个候选；
  // 正文仍按词切分，避免把整句中文与路径拼成一个不存在的文件。
  if (options.allowWhitespacePath && trimmed.length >= 3 && !hardDelimiter.test(trimmed[0])) {
    const wholePath = deliverablePath(trimmed);
    if (wholePath) {
      const bare = !wholePath.includes('/') && !wholePath.includes('\\');
      const productName = bare && plainTextProductNames.has(wholePath.toLowerCase());
      if (!productName && !(bare && looksLikePlainTextMapSymbol(wholePath, text, text.length))) {
        const leading = text.length - text.trimStart().length;
        return [{
          start: leading,
          end: leading + trimmed.length,
          path: wholePath,
          kind: deliverableKind(wholePath),
        }];
      }
    }
  }
  const found: DeliverableReference[] = [];
  scanQuoted(text, found);
  scanWindowsPaths(text, found);
  // 以标点或换行分隔的独立片段若整段是一个带空格的相对路径，按完整路径识别。
  for (const clause of text.matchAll(/[^,;!?，。；：、\n\r]+/gu)) {
    const raw = clause[0];
    const value = raw.trim();
    if (!/\s/u.test(value)) continue;
    const firstToken = value.split(/\s+/u)[0] ?? "";
    if (!/[\\/]/u.test(firstToken)) continue;
    const path = deliverablePath(value);
    if (!path) continue;
    // 同一片段里以空白分隔多个独立路径（如 "one/a.txt 与 two/a.txt"）时，
    // 不能把整句当成一个带空格的路径；交给后续逐词扫描分别识别。
    if (value.split(/\s+/u).filter(token => deliverablePath(token)).length > 1) continue;
    const leading = raw.length - raw.trimStart().length;
    const start = clause.index! + leading;
    found.push({ start, end: start + value.length, path, kind: deliverableKind(path) });
  }
  for (const match of text.matchAll(asciiPathRun)) {
    pushReference(found, text, match.index!, match.index! + match[0].length, true);
  }
  let index = 0;
  while (index < text.length) {
    while (index < text.length && hardDelimiter.test(text[index])) index++;
    const start = index;
    while (index < text.length && !hardDelimiter.test(text[index])) index++;
    if (index > start) pushReference(found, text, start, index, true);
  }
  if (!found.length) return [];
  found.sort((left, right) => left.start - right.start || right.end - left.end);
  const selected: DeliverableReference[] = [];
  for (const item of found) {
    if (selected.some(existing => item.start < existing.end && item.end > existing.start)) continue;
    selected.push(item);
  }
  return selected;
}
