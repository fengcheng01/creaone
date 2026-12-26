import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { findExecutable } from '../platform/process.ts';

/**
 * 轻量级 OOXML（Word/PPT/Excel）结构操作与校验工具：
 * 基于标签栈平衡与属性安全读写，避免破坏未知命名空间、批注、脚注、域代码、超链接与关系。
 */

export const EMU_PER_CM = 360_000;
export const EMU_PER_INCH = 914_400;
export const EMU_PER_PT = 12_700;
export const TWIPS_PER_CM = 566.9291;
export const TWIPS_PER_PT = 20;

export function cmToTwips(cm: number): number {
  return Math.round(cm * TWIPS_PER_CM);
}

export function twipsToCm(twips: number): number {
  return Math.round((twips / TWIPS_PER_CM) * 100) / 100;
}

export function cmToEmu(cm: number): number {
  return Math.round(cm * EMU_PER_CM);
}

export function emuToCm(emu: number): number {
  return Math.round((emu / EMU_PER_CM) * 100) / 100;
}

export function ptToHalfPt(pt: number): number {
  return Math.round(pt * 2);
}

export function halfPtToPt(halfPt: number): number {
  return Math.round((halfPt / 2) * 10) / 10;
}

export function ptToTwips(pt: number): number {
  return Math.round(pt * TWIPS_PER_PT);
}

export function twipsToPt(twips: number): number {
  return Math.round((twips / TWIPS_PER_PT) * 10) / 10;
}

export function ptToEmu(pt: number): number {
  return Math.round(pt * EMU_PER_PT);
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function unescapeXml(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export interface XmlElementRange {
  /** 元素起始 '<' 的索引 */
  start: number;
  /** 开标签结束 '>' 的下一位索引 */
  openEnd: number;
  /** 闭标签起始 '<' 的索引（自闭合时等于 openEnd） */
  closeStart: number;
  /** 元素结束 '>' 的下一位索引 */
  end: number;
  /** 是否为自闭合标签 */
  selfClosing: boolean;
  /** 完整标签名（含前缀） */
  tag: string;
  /** 开标签内的原始属性串 */
  attrs: string;
  /** 内部 XML 字符串（自闭合时为空字符串） */
  inner: string;
}

function skipTagEnd(xml: string, start: number): number {
  let quote: '"' | "'" | undefined;
  for (let i = start + 1; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

/** 从指定偏移开始扫描所有顶层匹配的同名元素（正确处理同名嵌套与自闭合）。 */
export function findElements(xml: string, tagName: string, fromIndex = 0, toIndex = xml.length): XmlElementRange[] {
  const results: XmlElementRange[] = [];
  const prefix = '<' + tagName;
  const closeToken = '</' + tagName + '>';
  let i = fromIndex;
  while (i < toIndex) {
    const idx = xml.indexOf('<', i);
    if (idx < 0 || idx >= toIndex) break;
    if (xml.startsWith('<!--', idx)) {
      const commentEnd = xml.indexOf('-->', idx + 4);
      if (commentEnd < 0) break;
      i = commentEnd + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', idx)) {
      const cdataEnd = xml.indexOf(']]>', idx + 9);
      if (cdataEnd < 0) break;
      i = cdataEnd + 3;
      continue;
    }
    if (xml.startsWith(prefix, idx)) {
      const next = xml[idx + prefix.length];
      if (next === '>' || next === '/' || next === ' ' || next === '\t' || next === '\r' || next === '\n') {
        const gt = skipTagEnd(xml, idx);
        if (gt < 0 || gt >= toIndex) break;
        const openEnd = gt + 1;
        const rawOpen = xml.slice(idx + prefix.length, gt);
        const selfClosing = rawOpen.trimEnd().endsWith('/');
        const attrs = selfClosing ? rawOpen.trimEnd().slice(0, -1) : rawOpen;
        if (selfClosing) {
          results.push({ start: idx, openEnd, closeStart: openEnd, end: openEnd, selfClosing: true, tag: tagName, attrs, inner: '' });
          i = openEnd;
          continue;
        }
        // 使用栈平衡查找对应的闭标签，防止同名嵌套错配。
        let depth = 1;
        let scan = openEnd;
        let closeStart = -1;
        let end = -1;
        while (scan < toIndex) {
          const lt = xml.indexOf('<', scan);
          if (lt < 0 || lt >= toIndex) break;
          if (xml.startsWith('<!--', lt)) {
            const ce = xml.indexOf('-->', lt + 4);
            if (ce < 0) break;
            scan = ce + 3;
            continue;
          }
          if (xml.startsWith('<![CDATA[', lt)) {
            const ce = xml.indexOf(']]>', lt + 9);
            if (ce < 0) break;
            scan = ce + 3;
            continue;
          }
          if (xml.startsWith(closeToken, lt)) {
            depth--;
            if (depth === 0) {
              closeStart = lt;
              end = lt + closeToken.length;
              break;
            }
            scan = lt + closeToken.length;
            continue;
          }
          if (xml.startsWith(prefix, lt)) {
            const ch = xml[lt + prefix.length];
            if (ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
              const innerGt = skipTagEnd(xml, lt);
              if (innerGt < 0 || innerGt >= toIndex) break;
              const innerSelf = xml.slice(lt + prefix.length, innerGt).trimEnd().endsWith('/');
              if (!innerSelf) depth++;
              scan = innerGt + 1;
              continue;
            }
          }
          scan = lt + 1;
        }
        if (closeStart >= 0 && end >= 0) {
          results.push({
            start: idx, openEnd, closeStart, end, selfClosing: false,
            tag: tagName, attrs, inner: xml.slice(openEnd, closeStart),
          });
          i = end;
          continue;
        }
      }
    }
    i = idx + 1;
  }
  return results;
}

/** 查找第一个匹配的同名元素。 */
export function findFirstElement(xml: string, tagName: string, fromIndex = 0, toIndex = xml.length): XmlElementRange | undefined {
  return findElements(xml, tagName, fromIndex, toIndex)[0];
}

/** 查找直接子元素（跳过更深层嵌套）。 */
export function findDirectChildren(_xml: string, parent: XmlElementRange, childTagName: string): XmlElementRange[] {
  const inner = parent.inner;
  const results: XmlElementRange[] = [];
  let i = 0;
  let depth = 0;
  while (i < inner.length) {
    const lt = inner.indexOf('<', i);
    if (lt < 0) break;
    if (inner.startsWith('<!--', lt)) {
      const ce = inner.indexOf('-->', lt + 4);
      if (ce < 0) break;
      i = ce + 3;
      continue;
    }
    if (inner.startsWith('<![CDATA[', lt)) {
      const ce = inner.indexOf(']]>', lt + 9);
      if (ce < 0) break;
      i = ce + 3;
      continue;
    }
    if (inner.startsWith('<?', lt)) {
      const pe = inner.indexOf('?>', lt + 2);
      if (pe < 0) break;
      i = pe + 2;
      continue;
    }
    const gt = skipTagEnd(inner, lt);
    if (gt < 0) break;
    const raw = inner.slice(lt + 1, gt).trim();
    if (raw.startsWith('/')) {
      depth = Math.max(0, depth - 1);
      i = gt + 1;
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const name = raw.split(/[\s/]/u)[0];
    if (depth === 0 && name === childTagName) {
      if (selfClosing) {
        const openEnd = gt + 1;
        results.push({
          start: lt, openEnd, closeStart: openEnd, end: openEnd, selfClosing: true,
          tag: name, attrs: raw.slice(name.length, -1), inner: '',
        });
        i = openEnd;
        continue;
      }
      const found = findFirstElement(inner, name, lt);
      if (found) {
        results.push(found);
        i = found.end;
        continue;
      }
    }
    if (!selfClosing) depth++;
    i = gt + 1;
  }
  return results;
}

/** 读取开标签属性值（自动 XML 反转义）。 */
export function getAttr(attrs: string, name: string): string | undefined {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const match = new RegExp(`(?:^|\\s)${escapedName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'u').exec(attrs);
  if (!match) return undefined;
  return unescapeXml(match[1] ?? match[2] ?? '');
}

/** 设置或更新开标签属性值（保留其他属性）。 */
export function setAttr(attrs: string, name: string, value: string): string {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const encoded = escapeXml(value);
  const pattern = new RegExp(`(^|\\s)${escapedName}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'u');
  if (pattern.test(attrs)) {
    return attrs.replace(pattern, `$1${name}="${encoded}"`);
  }
  return `${attrs} ${name}="${encoded}"`;
}

/** 移除开标签属性。 */
export function removeAttr(attrs: string, name: string): string {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return attrs.replace(new RegExp(`(?:^|\\s)${escapedName}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'gu'), '');
}

/** 构造或替换标签的属性串与子内容。 */
export function buildElement(tag: string, attrs: string, inner: string, selfClosing = false): string {
  const trimmedAttrs = attrs.trim();
  const attrPart = trimmedAttrs ? ' ' + trimmedAttrs : '';
  if (selfClosing || inner.length === 0) return `<${tag}${attrPart}/>`;
  return `<${tag}${attrPart}>${inner}</${tag}>`;
}

/** 按逆序应用区间替换，保证索引不漂移。 */
export function applyReplacements(source: string, replacements: Array<{ start: number; end: number; text: string }>): string {
  if (!replacements.length) return source;
  const sorted = [...replacements].sort((a, b) => b.start - a.start);
  let out = source;
  for (const { start, end, text } of sorted) {
    out = out.slice(0, start) + text + out.slice(end);
  }
  return out;
}

/** 提取某段 XML 内指定文本标签（默认 w:t）拼接后的纯文本，保留制表符与换行。 */
export function extractXmlText(xml: string, textTag = 'w:t'): string {
  const parts: string[] = [];
  const tokenPattern = new RegExp(
    `<${textTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${textTag}>|<w:tab\\s*\\/>|<w:br(?:\\s[^>]*)?\\/>|<w:cr\\s*\\/>`,
    'gu',
  );
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(xml)) !== null) {
    if (match[1] !== undefined) parts.push(unescapeXml(match[1]));
    else if (match[0].startsWith('<w:tab')) parts.push('\t');
    else parts.push('\n');
  }
  return parts.join('');
}

/** 替换或插入某父元素内唯一的直接子元素（如 w:pPr、w:rPr、w:tblPr、w:tcPr）。 */
export function upsertDirectChild(parentInner: string, childTag: string, nextChildXml: string, prepend = false): string {
  const wrapper: XmlElementRange = {
    start: 0, openEnd: 0, closeStart: parentInner.length, end: parentInner.length,
    selfClosing: false, tag: '_root', attrs: '', inner: parentInner,
  };
  const existing = findDirectChildren(parentInner, wrapper, childTag)[0];
  if (existing) {
    return parentInner.slice(0, existing.start) + nextChildXml + parentInner.slice(existing.end);
  }
  return prepend ? nextChildXml + parentInner : parentInner + nextChildXml;
}

/**
 * 轻量级 XML 良构校验器：检查标签配对、闭合、重复关闭、未闭合注释/CDATA。
 * 不能替代完整 Schema 验证，但能可靠拦截编辑造成的损坏 XML。
 */
export function validateXmlWellFormed(xml: string): { ok: boolean; error?: string } {
  const stack: string[] = [];
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) return { ok: false, error: '存在未闭合的 XML 注释' };
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) return { ok: false, error: '存在未闭合的 CDATA 段' };
      i = end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) return { ok: false, error: '存在未闭合的处理指令' };
      i = end + 2;
      continue;
    }
    const gt = skipTagEnd(xml, lt);
    if (gt < 0) return { ok: false, error: `位置 ${lt} 处的标签未闭合` };
    const raw = xml.slice(lt + 1, gt).trim();
    if (!raw) return { ok: false, error: `位置 ${lt} 处存在空标签` };
    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim();
      const top = stack.pop();
      if (top !== name) return { ok: false, error: `闭合标签 </${name}> 与期望 </${top ?? '无'}> 不匹配` };
    } else if (raw.startsWith('!')) {
      // DOCTYPE 等声明忽略
    } else if (!raw.endsWith('/')) {
      const name = raw.split(/[\s/]/u)[0];
      if (!name) return { ok: false, error: `位置 ${lt} 处标签名为空` };
      stack.push(name);
    }
    i = gt + 1;
  }
  if (stack.length > 0) {
    return { ok: false, error: `文档末尾存在未闭合标签：<${stack.at(-1)}>` };
  }
  return { ok: true };
}

export type OfficeRendererInfo =
  | { available: true; kind: 'libreoffice' | 'word_com' | 'qlmanage'; executable: string; supportsPagination: boolean }
  | { available: false; reason: string };

/** 探测本机可用的文档渲染器：优先 LibreOffice（精准分页），其次 Windows Word / macOS qlmanage（预览级）。 */
export function detectOfficeRenderer(): OfficeRendererInfo {
  const candidates = process.platform === 'win32'
    ? [
      'soffice.exe',
      'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
      'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
    ]
    : [
      'soffice',
      'libreoffice',
      '/Applications/LibreOffice.app/Contents/MacOS/soffice',
      '/opt/homebrew/bin/soffice',
      '/usr/local/bin/soffice',
    ];
  for (const candidate of candidates) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (existsSync(candidate)) {
        return { available: true, kind: 'libreoffice', executable: candidate, supportsPagination: true };
      }
      continue;
    }
    try {
      const found = findExecutable(candidate, '\u0000');
      return { available: true, kind: 'libreoffice', executable: found, supportsPagination: true };
    } catch {
      // 继续尝试下一个候选
    }
  }
  if (process.platform === 'darwin' && existsSync('/usr/bin/qlmanage')) {
    return { available: true, kind: 'qlmanage', executable: '/usr/bin/qlmanage', supportsPagination: false };
  }
  return { available: false, reason: '未检测到 LibreOffice 或 Microsoft Word 等可靠文档渲染器' };
}
