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
const textExtensionSource =
  '\\.(?:' + firmwareExtensionNames + '|exe|msi|dmg|pkg|deb|rpm|apk|ipa|iso|zip|7z|tar|gz|tgz|bz2|xz|rar|jar|war' +
  '|pdf|docx?|xlsx?|pptx?|rtf|csv|tsv|md|txt|log|jsonl?|ya?ml|toml|xml|ini|html?|css|[cm]?[jt]sx?|vue|py|java|go|rs|c|cpp|h|sh|sql|diff|patch' +
  '|png|jpe?g|webp|gif|svg|ico|mp[34]|m4v|mov|ogv|wav|webm|lst|lds)(?![A-Za-z0-9_.-])';
const windowsPathBoundary = new RegExp(
  '[\\n\\r<>"|?*`，。；、！？）】》]|[/\\\\]|' + textExtensionSource,
  'gu',
);
const windowsPathTerminator = /[\n\r<>"|?*`，。；、！？）】》]/u;
const plainTextProductNames = new Set([
  'node.js', 'next.js', 'nuxt.js', 'vue.js', 'react.js', 'angular.js', 'three.js',
  'd3.js', 'chart.js', 'express.js', 'ember.js', 'backbone.js', 'solid.js', 'preact.js', 'deno.js',
]);
const plainTextMapReceivers = new Set([
  'arr', 'array', 'list', 'items', 'entries', 'rows', 'values', 'keys', 'files',
  'nodes', 'children', 'elements', 'records', 'results', 'data', 'map',
]);
const plainTextProcessName = /^(?:bash|brave|chrome|cmd|code|cscript|dotnet|electron|explorer|ffmpeg|ffprobe|firefox|git|java|javaw|msedge|node|nodejs|npm|npx|opera|pnpm|powershell|pwsh|py|python(?:\d(?:\.\d+)?)?w?|regedit|rg|sh|ssh|taskmgr|wscript|yarn)\.exe$/iu;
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

/** 省略路径、占位符与范围写法只是示意，不是可点击的真实路径。 */
function illustrativePath(value: string): boolean {
  if (value.includes('…') || /\.{3,}/u.test(value)) return true;
  if (/\$?\{[^{}\n/]+\}/u.test(value)) return true;
  if (/%[a-zA-Z_][a-zA-Z0-9_]*%/u.test(value) || /%[sd](?=[/._-]|$)/u.test(value)) return true;
  if (/\[[^\]\n]*(?:-|\.\.|,|~|～|至|到)[^\]\n]*\]/u.test(value)) return true;
  return false;
}

/** 文件名里的数字范围通常是“报告 1-3.pdf”式示意；日期样式保留。 */
function illustrativeFileRange(name: string): boolean {
  const stem = name.replace(/\.[^.]+$/u, '');
  if (/(?:^|[-_.])(?:19|20)\d{2}[-_.]\d{1,2}[-_.]\d{1,2}(?:$|[-_.])/u.test(stem)) return false;
  const range = /(?<!\d)(\d{1,4})\s*(?:-|~|～|–|—|至|到)\s*[^\d\s]{0,16}?(\d{1,4})$/u.exec(stem);
  return Boolean(range && Number(range[1]) < Number(range[2]));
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
  if (!link && illustrativePath(local)) return;
  if (isDirectoryReference(local)) return path;
  const base = local.split("/").at(-1) ?? "";
  const bare = !local.includes("/");
  if (!link && bare && plainTextProcessName.test(base)) return;
  if (/\.map$/iu.test(local) && !local.includes('/')) {
    const stem = base.slice(0, -4);
    if (/^[A-Z]/u.test(stem) || plainTextMapReceivers.has(stem.toLowerCase())) return;
  }
  if (fileExtension.test(local)) {
    const ext = fileExtension.exec(local)?.[0] ?? "";
    if (base.length <= ext.length) return;
    if (!link && illustrativeFileRange(base)) return;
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
const pathClause = /[^,;!?，。；：、\n\r]+/gu;
const MAX_WHITESPACE_PATH_WORDS = 12;
const numericRangeExpression = /(?<!\d)(\d{1,4})\s*(?:-|~|～|–|—|至|到)\s*[^\d\s]{0,16}?(\d{1,4})/gu;
const pathConnectorWords = new Set([
  'and', 'or', 'with', 'to', 'for', 'in', 'on', 'at', 'by', 'from',
  '和', '与', '及', '跟', '同', '或', '以及', '还有', '然后', '并且',
]);

/** 普通文本候选的最终过滤：省略号后缀、赋值右侧、产品名与 map 代码符号不生成链接。 */
function plainTextPathAllowed(path: string, text: string, start: number, end: number): boolean {
  if (text[start - 1] === '…' || text[start - 1] === '⋯') return false;
  if (blockedPlainTextContext(text, start)) return false;
  let chunkStart = start;
  while (chunkStart > 0 && !hardDelimiter.test(text[chunkStart - 1])) chunkStart--;
  let chunkEnd = end;
  while (chunkEnd < text.length && !hardDelimiter.test(text[chunkEnd])) chunkEnd++;
  const chunk = text.slice(chunkStart, chunkEnd);
  if (chunk.includes('…') || /\.{3,}/u.test(chunk)) return false;
  if (text[start - 1] === '{' || text[end] === '{') return false;
  const windowStart = Math.max(0, start - 32);
  const window = text.slice(windowStart, Math.min(text.length, end + 16));
  for (const match of window.matchAll(numericRangeExpression)) {
    if (Number(match[1]) >= Number(match[2])) continue;
    const matchStart = windowStart + match.index!;
    if (matchStart < end && matchStart + match[0].length > start) return false;
  }
  const bare = !path.includes('/') && !path.includes('\\');
  if (bare && plainTextProductNames.has(path.toLowerCase())) return false;
  if (bare && looksLikePlainTextMapSymbol(path, text, end)) return false;
  return true;
}

function pushReference(
  references: DeliverableReference[],
  text: string,
  start: number,
  end: number,
  plainText: boolean,
) {
  while (start < end && hardDelimiter.test(text[start])) start++;
  // 省略号在裁掉结尾标点前就应整段拒绝，避免把 docs/... 截成可点击的 docs/。
  const candidate = text.slice(start, end);
  if (plainText && (candidate.includes('…') || /\.{3,}/u.test(candidate))) return;
  while (end > start && /[.,;:!?]/u.test(text[end - 1])) end--;
  if (end <= start) return;
  const raw = text.slice(start, end);
  const path = deliverablePath(raw);
  if (!path) return;
  if (plainText && !plainTextPathAllowed(path, text, start, end)) return;
  references.push({ start, end, path, kind: deliverableKind(path) });
}

/**
 * 识别包含空格、内部由空白分隔的路径（如 `build/my fw dir/boot.bin`）。
 * 从首个疑似路径词向后拼接有限的词窗口，只接受最早的完整边界，避免把后缀截成单独链接。
 */
function scanWhitespacePaths(text: string, references: DeliverableReference[]) {
  for (const clause of text.matchAll(pathClause)) {
    const offset = clause.index!;
    const words: Array<{ start: number; end: number }> = [];
    for (const word of clause[0].matchAll(/\S+/gu)) {
      let start = offset + word.index!;
      let end = start + word[0].length;
      while (start < end && hardDelimiter.test(text[start])) start++;
      while (end > start && hardDelimiter.test(text[end - 1])) end--;
      if (end > start) words.push({ start, end });
    }
    for (let index = 0; index < words.length; index++) {
      const first = text.slice(words[index].start, words[index].end);
      if (!/[\\/]/u.test(first) && !deliverablePath(first)) continue;
      const limit = Math.min(words.length, index + MAX_WHITESPACE_PATH_WORDS);
      for (let last = index; last < limit; last++) {
        let joined = true;
        for (let middle = index + 1; middle < last; middle++) {
          const word = text.slice(words[middle].start, words[middle].end);
          if (pathConnectorWords.has(word.toLowerCase()) || deliverablePath(word)) {
            joined = false;
            break;
          }
        }
        if (!joined) continue;
        let end = words[last].end;
        while (end > words[index].start && /[.,;:!?]/u.test(text[end - 1])) end--;
        const path = deliverablePath(text.slice(words[index].start, end));
        if (!path || !plainTextPathAllowed(path, text, words[index].start, end)) continue;
        references.push({ start: words[index].start, end, path, kind: deliverableKind(path) });
        break;
      }
    }
  }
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

/** Windows 绝对路径可包含空格；只扫描到所属路径的边界或终止符，避免逐个盘符扫描剩余全文。 */
function scanWindowsPaths(text: string, references: DeliverableReference[]) {
  for (const drive of text.matchAll(/(?<![A-Za-z0-9_])[A-Za-z]:[\\/]/gu)) {
    const start = drive.index!;
    windowsPathBoundary.lastIndex = start + 3;
    let chosen: { end: number; path: string } | undefined;
    for (;;) {
      const boundary = windowsPathBoundary.exec(text);
      if (!boundary) break;
      const token = boundary[0];
      if (token.length === 1 && windowsPathTerminator.test(token)) break;
      if (token === '/' || token === '\\') {
        const next = text[boundary.index + 1];
        if (next !== undefined && !hardDelimiter.test(next)) continue;
        const end = boundary.index + 1;
        const path = deliverablePath(text.slice(start, end));
        if (path && isDirectoryReference(path)) { chosen = { end, path }; break; }
        continue;
      }
      const end = boundary.index + token.length;
      const path = deliverablePath(text.slice(start, end));
      if (path) { chosen = { end, path }; break; }
    }
    if (!chosen) continue;
    references.push({ start, end: chosen.end, path: chosen.path, kind: deliverableKind(chosen.path) });
  }
}

function scanPlainReferences(text: string): DeliverableReference[] {
  const found: DeliverableReference[] = [];
  scanQuoted(text, found);
  scanWindowsPaths(text, found);
  scanWhitespacePaths(text, found);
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
  // 先按起点升序、同起点更长者优先排序，再线性剔除重叠候选，避免长会话中的平方级遍历。
  found.sort((left, right) => left.start - right.start || right.end - left.end);
  const selected: DeliverableReference[] = [];
  let lastEnd = -1;
  for (const item of found) {
    if (item.start < lastEnd) continue;
    selected.push(item);
    lastEnd = item.end;
  }
  return selected;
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
  const plain = scanPlainReferences(text);
  // 表格单元格常直接放一个带空格的路径；但先判断是否存在多个独立路径，
  // 避免把 "build/a.bin 和 build/b.bin" 整格误当成一个路径。
  if (!options.allowWhitespacePath || plain.length > 1) return plain;
  const trimmed = text.trim();
  if (trimmed.length >= 3 && !hardDelimiter.test(trimmed[0])) {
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
  return plain;
}
