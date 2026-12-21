import { deliverablePath } from './deliverable.ts';

const MAX_LINE_LENGTH = 16384;

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/gu, ' ').toLowerCase();
}

function findClosingBackticks(line: string, openEnd: number, tickCount: number): number {
  let index = openEnd;
  while (index < line.length) {
    if (line.charCodeAt(index) === 96) {
      let runEnd = index;
      while (runEnd < line.length && line.charCodeAt(runEnd) === 96) runEnd += 1;
      if (runEnd - index === tickCount) return index;
      index = runEnd;
      continue;
    }
    index += 1;
  }
  return -1;
}

function parseLinkTitle(line: string, start: number): number {
  if (start >= line.length) return -1;
  const opener = line[start];
  const closer = opener === '"' ? '"' : opener === '\'' ? '\'' : opener === '(' ? ')' : '';
  if (!closer) return -1;
  let index = start + 1;
  while (index < line.length) {
    const ch = line[index];
    if (ch === '\\' && index + 1 < line.length) {
      index += 2;
      continue;
    }
    if (ch === closer) return index + 1;
    index += 1;
  }
  return -1;
}

function skipInlineSpaces(line: string, start: number): number {
  let index = start;
  while (index < line.length && (line[index] === ' ' || line[index] === '\t')) index += 1;
  return index;
}

/**
 * 解析 CommonMark 链接目标（支持尖括号含空格/括号及非尖括号平衡括号），
 * 不吞掉 Windows 路径中的反斜线（如 `\个人文件`、`\demo.mp4`）。
 */
function parseLinkDestination(
  line: string,
  start: number,
  stopAtCloseParen: boolean,
): { destination: string; end: number } | null {
  if (start >= line.length) return null;
  if (line[start] === '<') {
    let index = start + 1;
    while (index < line.length) {
      const ch = line[index];
      if (ch === '\n' || ch === '\r' || ch === '<') return null;
      if (ch === '\\' && index + 1 < line.length && (line[index + 1] === '>' || line[index + 1] === '<')) {
        index += 2;
        continue;
      }
      if (ch === '>') {
        return { destination: line.slice(start + 1, index), end: index + 1 };
      }
      index += 1;
    }
    return null;
  }
  let index = start;
  let parenDepth = 0;
  while (index < line.length) {
    const ch = line[index];
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) break;
    if (ch === '\\' && index + 1 < line.length && (line[index + 1] === '(' || line[index + 1] === ')')) {
      index += 2;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      index += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) {
        if (!stopAtCloseParen) return null;
        break;
      }
      parenDepth -= 1;
      index += 1;
      continue;
    }
    index += 1;
  }
  if (index === start || parenDepth !== 0) return null;
  return { destination: line.slice(start, index), end: index };
}

function parseInlineLinkTail(line: string, start: number): { destination: string; end: number } | null {
  let index = skipInlineSpaces(line, start);
  const parsed = parseLinkDestination(line, index, true);
  if (!parsed) return null;
  index = parsed.end;
  const afterDestSpaces = skipInlineSpaces(line, index);
  if (afterDestSpaces < line.length && line[afterDestSpaces] === ')') {
    return { destination: parsed.destination, end: afterDestSpaces + 1 };
  }
  // 存在标题时，目标和标题之间必须有至少一个空白字符。
  if (afterDestSpaces === index) return null;
  const titleEnd = parseLinkTitle(line, afterDestSpaces);
  if (titleEnd < 0) return null;
  const closePos = skipInlineSpaces(line, titleEnd);
  if (closePos >= line.length || line[closePos] !== ')') return null;
  return { destination: parsed.destination, end: closePos + 1 };
}

function findClosingBracket(line: string, start: number): number {
  let index = start + 1;
  let depth = 0;
  while (index < line.length) {
    const ch = line[index];
    if (ch === '\\' && index + 1 < line.length && (line[index + 1] === '[' || line[index + 1] === ']' || line[index + 1] === '`')) {
      index += 2;
      continue;
    }
    if (ch === '`') {
      let runEnd = index;
      while (runEnd < line.length && line[runEnd] === '`') runEnd += 1;
      const close = findClosingBackticks(line, runEnd, runEnd - index);
      index = close >= 0 ? close + (runEnd - index) : runEnd;
      continue;
    }
    if (ch === '[') {
      depth += 1;
      index += 1;
      continue;
    }
    if (ch === ']') {
      if (depth === 0) return index;
      depth -= 1;
      index += 1;
      continue;
    }
    index += 1;
  }
  return -1;
}

function parseReferenceDefinition(line: string): { key: string; destination: string } | null {
  const trimmedStart = /^ {0,3}\[/u.exec(line);
  if (!trimmedStart) return null;
  const openPos = trimmedStart[0].length - 1;
  const closePos = findClosingBracket(line, openPos);
  if (closePos < 0 || line[closePos + 1] !== ':') return null;
  const label = line.slice(openPos + 1, closePos);
  const key = normalizeRefLabel(label);
  if (!key) return null;
  const destStart = skipInlineSpaces(line, closePos + 2);
  const parsed = parseLinkDestination(line, destStart, false);
  if (!parsed) return null;
  const afterDestSpaces = skipInlineSpaces(line, parsed.end);
  if (afterDestSpaces === line.length) {
    return { key, destination: parsed.destination };
  }
  if (afterDestSpaces === parsed.end) return null;
  const titleEnd = parseLinkTitle(line, afterDestSpaces);
  if (titleEnd < 0) return null;
  if (skipInlineSpaces(line, titleEnd) !== line.length) return null;
  return { key, destination: parsed.destination };
}

function* nonFenceLines(content: string): Generator<string> {
  let fence = '';
  for (const rawLine of content.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = '';
      continue;
    }
    if (fence || line.length > MAX_LINE_LENGTH) continue;
    yield line;
  }
}

function collectDefinitions(content: string): Map<string, string> {
  const defs = new Map<string, string>();
  for (const line of nonFenceLines(content)) {
    const def = parseReferenceDefinition(line);
    if (def && !defs.has(def.key)) {
      defs.set(def.key, def.destination);
    }
  }
  return defs;
}

/**
 * 按 CommonMark / GFM 语义线性提取 Markdown 回复中的文件引用：
 * - 完整支持尖括号链接（含中文、空格、任意圆括号与可选标题）；
 * - 支持非尖括号平衡嵌套圆括号链接；
 * - 支持文档级引用式链接定义；
 * - 与前端 MarkdownRenderer 一致：链接标签内的行内代码不作为独立文件引用提取。
 */
export function* extractMarkdownFileRefs(content: string): Generator<string> {
  const definitions = collectDefinitions(content);
  for (const line of nonFenceLines(content)) {
    if (parseReferenceDefinition(line)) continue;
    let index = 0;
    let plainBuffer = '';
    const codeSpans: string[] = [];

    const emittedLinks: string[] = [];
    while (index < line.length) {
      const ch = line[index];
      if (ch === '\\' && index + 1 < line.length) {
        plainBuffer += line.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (ch === '`') {
        let runEnd = index;
        while (runEnd < line.length && line[runEnd] === '`') runEnd += 1;
        const tickCount = runEnd - index;
        const closePos = findClosingBackticks(line, runEnd, tickCount);
        if (closePos >= 0) {
          let codeText = line.slice(runEnd, closePos);
          if (codeText.length >= 2 && codeText.startsWith(' ') && codeText.endsWith(' ') && codeText.trim().length > 0) {
            codeText = codeText.slice(1, -1);
          }
          codeSpans.push(codeText);
          // 保留非 | 占位符，避免破坏表格单元格边界。
          plainBuffer += ' ';
          index = closePos + tickCount;
          continue;
        }
        plainBuffer += line.slice(index, runEnd);
        index = runEnd;
        continue;
      }
      if (ch === '[') {
        const closeBracket = findClosingBracket(line, index);
        if (closeBracket >= 0) {
          const label = line.slice(index + 1, closeBracket);
          const nextChar = line[closeBracket + 1];
          if (nextChar === '(') {
            const tail = parseInlineLinkTail(line, closeBracket + 2);
            if (tail) {
              emittedLinks.push(tail.destination);
              index = tail.end;
              plainBuffer += ' ';
              continue;
            }
          } else if (nextChar === '[') {
            const closeRef = findClosingBracket(line, closeBracket + 1);
            if (closeRef >= 0) {
              const refLabel = line.slice(closeBracket + 2, closeRef);
              const key = normalizeRefLabel(refLabel || label);
              const dest = key ? definitions.get(key) : undefined;
              if (dest !== undefined) {
                emittedLinks.push(dest);
                index = closeRef + 1;
                plainBuffer += ' ';
                continue;
              }
            }
          } else {
            const key = normalizeRefLabel(label);
            const dest = key ? definitions.get(key) : undefined;
            if (dest !== undefined) {
              emittedLinks.push(dest);
              index = closeBracket + 1;
              plainBuffer += ' ';
              continue;
            }
          }
        }
      }
      plainBuffer += ch;
      index += 1;
    }

    for (const dest of emittedLinks) {
      const path = deliverablePath(dest, true);
      if (path) yield path;
    }
    for (const codeText of codeSpans) {
      const path = deliverablePath(codeText);
      if (path) yield path;
    }
    if (plainBuffer.includes('|')) {
      for (const cell of plainBuffer.split('|')) {
        const path = deliverablePath(cell);
        if (path) yield path;
      }
    }
  }
}
