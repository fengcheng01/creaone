import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { getDocumentProxy } from 'unpdf';
import { z } from 'zod';
import { runProcess } from '../platform/process.ts';
import { ApiError } from '../shared/errors.ts';
import { documentMime, inspectOfficeZip } from '../shared/office-format.ts';
import {
  applyReplacements, buildElement, cmToEmu, cmToTwips, detectOfficeRenderer, emuToCm,
  extractXmlText, findDirectChildren, findElements, findFirstElement, getAttr, halfPtToPt, ptToHalfPt,
  ptToTwips, removeAttr, setAttr, sha256Hex, twipsToCm, upsertDirectChild, validateXmlWellFormed,
} from './ooxml-utils.ts';
import type { XmlElementRange } from './ooxml-utils.ts';

/**
 * DOCX 原文保真批量编辑与验收工具：
 * 1. inspectDocxBytes：提取文档结构摘要与排版隐患，不倾倒全文；
 * 2. formatDocxBytes：原地修改 OOXML 样式与布局属性，严禁改字/改数据/改媒体二进制；
 * 3. verifyDocxBytes：对比原件与新件的文本序列、表格数据、媒体 SHA-256、引用顺序与页眉页脚/批注/脚注/超链接，
 *    并支持可选本机渲染验收（无可靠渲染器时如实标记“视觉排版尚未验收”）。
 */

const maxExpandedBytes = 64 * 1024 * 1024;
const maxEntries = 5_000;
const maxEntryBytes = 32 * 1024 * 1024;

export interface DocxParagraphSummary {
  index: number;
  styleId: string | null;
  role: 'title' | 'heading1' | 'heading2' | 'heading3' | 'heading4' | 'caption' | 'empty' | 'image' | 'body';
  preview: string;
  charCount: number;
  hasPageBreak: boolean;
  imageCount: number;
  fonts: string[];
  fontSizePt: number | null;
}

export interface DocxImageSummary {
  index: number;
  paragraphIndex: number;
  rId: string;
  target: string | null;
  widthCm: number;
  heightCm: number;
  aspectRatio: number;
  exceedsContentWidth: boolean;
}

export interface DocxTableSummary {
  index: number;
  rows: number;
  cols: number;
  hasTblHeader: boolean;
  hasCantSplit: boolean;
  headerPreview: string[];
}

export interface DocxLayoutIssue {
  code: 'oversized_image' | 'missing_table_header' | 'missing_cant_split' | 'consecutive_empty_paragraphs' | 'heading_without_keep_next' | 'mixed_fonts' | 'small_font';
  severity: 'warn' | 'info';
  message: string;
  targets: number[];
}

export interface DocxInspection {
  page: {
    widthCm: number;
    heightCm: number;
    marginTopCm: number;
    marginBottomCm: number;
    marginLeftCm: number;
    marginRightCm: number;
    contentWidthCm: number;
    orientation: 'portrait' | 'landscape';
  };
  stats: {
    paragraphs: number;
    nonEmptyParagraphs: number;
    emptyParagraphs: number;
    tables: number;
    images: number;
    headers: number;
    footers: number;
    footnotes: number;
    endnotes: number;
    comments: number;
    hyperlinks: number;
    pageBreaks: number;
    fontsUsed: string[];
  };
  outline: Array<{ index: number; level: number; text: string }>;
  paragraphsSample: DocxParagraphSummary[];
  images: DocxImageSummary[];
  tables: DocxTableSummary[];
  issues: DocxLayoutIssue[];
  truncated: boolean;
}

export const docxFontSpecSchema = z.object({
  eastAsia: z.string().trim().min(1).max(64).optional(),
  ascii: z.string().trim().min(1).max(64).optional(),
  sizePt: z.number().min(6).max(72).optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  color: z.string().regex(/^[0-9A-Fa-f]{6}$/u).optional(),
}).strict();

export const docxParagraphStylePlanSchema = docxFontSpecSchema.extend({
  lineSpacing: z.number().min(0.8).max(3.5).optional(),
  spaceBeforePt: z.number().min(0).max(120).optional(),
  spaceAfterPt: z.number().min(0).max(120).optional(),
  firstLineChars: z.number().min(0).max(8).optional(),
  alignment: z.enum(['left', 'center', 'right', 'both']).optional(),
  keepNext: z.boolean().optional(),
  keepLines: z.boolean().optional(),
  widowControl: z.boolean().optional(),
}).strict();

export const docxFormatPlanSchema = z.object({
  marginsCm: z.object({
    top: z.number().min(0.5).max(8).optional(),
    bottom: z.number().min(0.5).max(8).optional(),
    left: z.number().min(0.5).max(8).optional(),
    right: z.number().min(0.5).max(8).optional(),
  }).strict().optional(),
  body: docxParagraphStylePlanSchema.optional(),
  title: docxParagraphStylePlanSchema.optional(),
  headings: z.object({
    h1: docxParagraphStylePlanSchema.optional(),
    h2: docxParagraphStylePlanSchema.optional(),
    h3: docxParagraphStylePlanSchema.optional(),
    h4: docxParagraphStylePlanSchema.optional(),
  }).strict().optional(),
  caption: docxParagraphStylePlanSchema.optional(),
  images: z.object({
    maxWidthCm: z.number().min(2).max(25).optional(),
    fitToContentWidth: z.boolean().optional(),
    center: z.boolean().optional(),
    spaceBeforePt: z.number().min(0).max(60).optional(),
    spaceAfterPt: z.number().min(0).max(60).optional(),
    keepWithNext: z.boolean().optional(),
  }).strict().optional(),
  tables: z.object({
    fitToContentWidth: z.boolean().optional(),
    repeatHeader: z.boolean().optional(),
    preventRowSplit: z.boolean().optional(),
    headerFill: z.string().regex(/^[0-9A-Fa-f]{6}$/u).optional(),
    headerBold: z.boolean().optional(),
    headerAlign: z.enum(['left', 'center', 'right']).optional(),
    borderColor: z.string().regex(/^[0-9A-Fa-f]{6}$/u).optional(),
    cellPaddingPt: z.number().min(0).max(20).optional(),
    fontSizePt: z.number().min(6).max(36).optional(),
    eastAsiaFont: z.string().trim().min(1).max(64).optional(),
    asciiFont: z.string().trim().min(1).max(64).optional(),
    numericRightAlign: z.boolean().optional(),
  }).strict().optional(),
  paragraphOverrides: z.array(z.object({
    index: z.number().int().min(0).max(100_000),
    style: docxParagraphStylePlanSchema,
    pageBreakBefore: z.boolean().optional(),
  }).strict()).max(200).optional(),
}).strict();

export type DocxFormatPlan = z.infer<typeof docxFormatPlanSchema>;

export interface DocxFidelityReport {
  openable: boolean;
  xmlValid: boolean;
  xmlErrors: string[];
  mammothReadable: boolean;
  textIdentical: boolean;
  paragraphCountBefore: number;
  paragraphCountAfter: number;
  textDiffSamples: Array<{ index: number; before: string; after: string }>;
  tablesIdentical: boolean;
  tableCountBefore: number;
  tableCountAfter: number;
  tableDiffSamples: Array<{ table: number; row: number; col: number; before: string; after: string }>;
  mediaIdentical: boolean;
  mediaCountBefore: number;
  mediaCountAfter: number;
  mediaRefOrderIdentical: boolean;
  mediaBindingDiffSamples: Array<{ index: number; before: string; after: string }>;
  structureIdentical: boolean;
  structureDiffSamples: Array<{ path: string; before: string; after: string }>;
  hyperlinkBindingsIdentical: boolean;
  partsIdentical: boolean;
  partCounts: {
    headers: [number, number];
    footers: [number, number];
    footnotes: [number, number];
    endnotes: [number, number];
    comments: [number, number];
    hyperlinks: [number, number];
  };
  remainingIssues: DocxLayoutIssue[];
  visualStatus: 'rendered_unverified' | 'preview_only' | 'not_rendered' | 'render_failed';
  visualMessage: string;
  renderer?: string;
  renderedPreviewFiles?: string[];
  renderedPageCount?: number;
  paginationWarnings?: string[];
  passed: boolean;
}

const numericCellPattern = /^[+-]?(?:\d{1,3}(?:,\d{3})*|\d+)(?:\.\d+)?%?(?:\s*[元万元亿元件项个%])?$/u;
const captionPattern = /^(?:图|表|Figure|Fig\.|Table)\s*\d+/iu;
const headingStyleMap = new Map<string, 1 | 2 | 3 | 4>([
  ['heading1', 1], ['1', 1], ['标题1', 1], ['heading 1', 1],
  ['heading2', 2], ['2', 2], ['标题2', 2], ['heading 2', 2],
  ['heading3', 3], ['3', 3], ['标题3', 3], ['heading 3', 3],
  ['heading4', 4], ['4', 4], ['标题4', 4], ['heading 4', 4],
]);
const titleStyles = new Set(['title', '标题']);

function assertValidDocxZip(bytes: Buffer) {
  try {
    const info = inspectOfficeZip(bytes, { maxExpandedBytes, maxEntries, maxEntryBytes });
    if (info.mime !== documentMime.docx) throw new ApiError(40001, 'Word 文件格式无效');
    return info;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(40001, 'Word 归档结构无效或声明规模超过安全上限');
  }
}

function parseRelsMap(relsXml: string): Map<string, { target: string; type: string }> {
  const map = new Map<string, { target: string; type: string }>();
  for (const rel of findElements(relsXml, 'Relationship')) {
    const id = getAttr(rel.attrs, 'Id');
    const target = getAttr(rel.attrs, 'Target');
    const type = getAttr(rel.attrs, 'Type') ?? '';
    if (id && target) map.set(id, { target, type });
  }
  return map;
}

function parseStyleNames(stylesXml: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const style of findElements(stylesXml, 'w:style')) {
    const id = getAttr(style.attrs, 'w:styleId');
    const nameEl = findFirstElement(style.inner, 'w:name');
    const name = nameEl ? getAttr(nameEl.attrs, 'w:val') : undefined;
    if (id) map.set(id, name ?? id);
  }
  return map;
}

function paragraphStyleId(pInner: string): string | null {
  const wrapper: XmlElementRange = {
    start: 0, openEnd: 0, closeStart: pInner.length, end: pInner.length,
    selfClosing: false, tag: 'w:p', attrs: '', inner: pInner,
  };
  const pPr = findDirectChildren(pInner, wrapper, 'w:pPr')[0];
  if (!pPr) return null;
  const pStyle = findDirectChildren(pPr.inner, pPr, 'w:pStyle')[0];
  return pStyle ? (getAttr(pStyle.attrs, 'w:val') ?? null) : null;
}

function paragraphKeepNext(pInner: string): boolean {
  const wrapper: XmlElementRange = {
    start: 0, openEnd: 0, closeStart: pInner.length, end: pInner.length,
    selfClosing: false, tag: 'w:p', attrs: '', inner: pInner,
  };
  const pPr = findDirectChildren(pInner, wrapper, 'w:pPr')[0];
  if (!pPr) return false;
  const keepNext = findDirectChildren(pPr.inner, pPr, 'w:keepNext')[0];
  if (!keepNext) return false;
  const val = getAttr(keepNext.attrs, 'w:val');
  return val !== '0' && val !== 'false';
}

function paragraphOutlineLevel(pInner: string): number | null {
  const wrapper: XmlElementRange = {
    start: 0, openEnd: 0, closeStart: pInner.length, end: pInner.length,
    selfClosing: false, tag: 'w:p', attrs: '', inner: pInner,
  };
  const pPr = findDirectChildren(pInner, wrapper, 'w:pPr')[0];
  if (!pPr) return null;
  const lvl = findDirectChildren(pPr.inner, pPr, 'w:outlineLvl')[0];
  if (!lvl) return null;
  const parsed = Number(getAttr(lvl.attrs, 'w:val'));
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 8 ? parsed + 1 : null;
}

function paragraphFontsAndSize(pInner: string): { fonts: string[]; fontSizePt: number | null } {
  const fonts = new Set<string>();
  let fontSizePt: number | null = null;
  for (const rFonts of findElements(pInner, 'w:rFonts')) {
    for (const attr of ['w:eastAsia', 'w:ascii', 'w:hAnsi']) {
      const value = getAttr(rFonts.attrs, attr);
      if (value) fonts.add(value);
    }
  }
  const sz = findFirstElement(pInner, 'w:sz');
  if (sz) {
    const val = Number(getAttr(sz.attrs, 'w:val'));
    if (Number.isFinite(val) && val > 0) fontSizePt = halfPtToPt(val);
  }
  return { fonts: [...fonts], fontSizePt };
}

function detectParagraphRole(
  pInner: string,
  text: string,
  styleId: string | null,
  styleNames: Map<string, string>,
  imageCount: number,
): DocxParagraphSummary['role'] {
  const trimmed = text.trim();
  const candidates = [styleId, styleId ? styleNames.get(styleId) : undefined]
    .filter((v): v is string => Boolean(v))
    .map(v => v.trim().toLowerCase());
  for (const candidate of candidates) {
    if (titleStyles.has(candidate)) return 'title';
    const level = headingStyleMap.get(candidate);
    if (level === 1) return 'heading1';
    if (level === 2) return 'heading2';
    if (level === 3) return 'heading3';
    if (level === 4) return 'heading4';
    if (candidate === 'caption' || candidate === '题注') return 'caption';
  }
  const outline = paragraphOutlineLevel(pInner);
  if (outline === 1) return 'heading1';
  if (outline === 2) return 'heading2';
  if (outline === 3) return 'heading3';
  if (outline === 4) return 'heading4';
  if (!trimmed) return imageCount > 0 ? 'image' : 'empty';
  if (captionPattern.test(trimmed) && trimmed.length <= 120) return 'caption';
  return 'body';
}

function readPageGeometry(docXml: string) {
  const sectPr = findElements(docXml, 'w:sectPr').at(-1);
  const pgSz = sectPr ? findFirstElement(sectPr.inner, 'w:pgSz') : undefined;
  const pgMar = sectPr ? findFirstElement(sectPr.inner, 'w:pgMar') : undefined;
  const widthTwips = Number(pgSz ? getAttr(pgSz.attrs, 'w:w') : undefined) || 11_906; // A4 默认 21cm
  const heightTwips = Number(pgSz ? getAttr(pgSz.attrs, 'w:h') : undefined) || 16_838; // A4 默认 29.7cm
  const marginTopTwips = Number(pgMar ? getAttr(pgMar.attrs, 'w:top') : undefined) || 1_440;
  const marginBottomTwips = Number(pgMar ? getAttr(pgMar.attrs, 'w:bottom') : undefined) || 1_440;
  const marginLeftTwips = Number(pgMar ? getAttr(pgMar.attrs, 'w:left') : undefined) || 1_800;
  const marginRightTwips = Number(pgMar ? getAttr(pgMar.attrs, 'w:right') : undefined) || 1_800;
  const orient = pgSz ? getAttr(pgSz.attrs, 'w:orient') : undefined;
  const contentWidthTwips = Math.max(1_440, widthTwips - marginLeftTwips - marginRightTwips);
  return {
    widthTwips, heightTwips, marginTopTwips, marginBottomTwips, marginLeftTwips, marginRightTwips,
    contentWidthTwips,
    widthCm: twipsToCm(widthTwips),
    heightCm: twipsToCm(heightTwips),
    marginTopCm: twipsToCm(marginTopTwips),
    marginBottomCm: twipsToCm(marginBottomTwips),
    marginLeftCm: twipsToCm(marginLeftTwips),
    marginRightCm: twipsToCm(marginRightTwips),
    contentWidthCm: twipsToCm(contentWidthTwips),
    orientation: (orient === 'landscape' || widthTwips > heightTwips ? 'landscape' : 'portrait') as 'portrait' | 'landscape',
  };
}

function countPartNotes(xml: string | undefined, tag: string): number {
  if (!xml) return 0;
  return findElements(xml, tag).filter(el => {
    const type = getAttr(el.attrs, 'w:type');
    return type !== 'separator' && type !== 'continuationSeparator';
  }).length;
}

function normalizeZipPartTarget(ownerPartName: string, target: string): string {
  if (/^https?:|^mailto:|^file:/iu.test(target)) return target;
  const cleaned = target.replaceAll('\\', '/');
  if (cleaned.startsWith('/')) return posix.normalize(cleaned.slice(1));
  const baseDir = dirname(ownerPartName).replaceAll('\\', '/');
  return posix.normalize(posix.join(baseDir === '.' ? '' : baseDir, cleaned));
}

function relsPathForPart(partName: string): string {
  const normalized = partName.replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  if (slash < 0) return `_rels/${normalized}.rels`;
  return `${normalized.slice(0, slash)}/_rels/${normalized.slice(slash + 1)}.rels`;
}

/** 按精确出现顺序枚举父 XML 中的直接子元素（保留不同标签间的交错顺序）。 */
function listDirectChildBlocks(parentInner: string, allowedTags: ReadonlySet<string>): XmlElementRange[] {
  const results: XmlElementRange[] = [];
  let cursor = 0;
  let depth = 0;
  while (cursor < parentInner.length) {
    const lt = parentInner.indexOf('<', cursor);
    if (lt < 0) break;
    if (parentInner.startsWith('<!--', lt)) {
      const ce = parentInner.indexOf('-->', lt + 4);
      if (ce < 0) break;
      cursor = ce + 3;
      continue;
    }
    if (parentInner.startsWith('<![CDATA[', lt)) {
      const ce = parentInner.indexOf(']]>', lt + 9);
      if (ce < 0) break;
      cursor = ce + 3;
      continue;
    }
    if (parentInner.startsWith('<?', lt)) {
      const pe = parentInner.indexOf('?>', lt + 2);
      if (pe < 0) break;
      cursor = pe + 2;
      continue;
    }
    let gt = -1;
    let quote: '"' | "'" | undefined;
    for (let i = lt + 1; i < parentInner.length; i++) {
      const ch = parentInner[i];
      if (quote) {
        if (ch === quote) quote = undefined;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = i;
        break;
      }
    }
    if (gt < 0) break;
    const raw = parentInner.slice(lt + 1, gt).trim();
    if (raw.startsWith('/')) {
      depth = Math.max(0, depth - 1);
      cursor = gt + 1;
      continue;
    }
    const selfClosing = raw.endsWith('/');
    const name = raw.split(/[\s/]/u)[0];
    if (depth === 0 && allowedTags.has(name)) {
      if (selfClosing) {
        const openEnd = gt + 1;
        results.push({
          start: lt, openEnd, closeStart: openEnd, end: openEnd,
          selfClosing: true, tag: name, attrs: raw.slice(name.length, -1), inner: '',
        });
        cursor = openEnd;
        continue;
      }
      const matched = findFirstElement(parentInner, name, lt);
      if (matched) {
        results.push(matched);
        cursor = matched.end;
        continue;
      }
    }
    if (!selfClosing) depth++;
    cursor = gt + 1;
  }
  return results;
}

const blockTagSet = new Set(['w:p', 'w:tbl', 'w:sdt']);

function extractResolvedMediaBindingsFromXml(
  partName: string,
  xml: string,
  rels: Map<string, { target: string; type: string }>,
  mediaHashes: Map<string, string>,
): string[] {
  const bindings: string[] = [];
  const collectAt = (scopePath: string, fragment: string) => {
    for (const blip of findElements(fragment, 'a:blip')) {
      const rId = getAttr(blip.attrs, 'r:embed') ?? getAttr(blip.attrs, 'r:link');
      if (!rId) continue;
      const target = rels.get(rId)?.target ?? '';
      const resolved = target ? normalizeZipPartTarget(partName, target) : '';
      const hash = mediaHashes.get(resolved) ?? `MISSING:${resolved || rId}`;
      bindings.push(`${scopePath}|blip|${resolved}|${hash}`);
    }
    for (const vml of findElements(fragment, 'v:imagedata')) {
      const rId = getAttr(vml.attrs, 'r:id') ?? getAttr(vml.attrs, 'o:relid');
      if (!rId) continue;
      const target = rels.get(rId)?.target ?? '';
      const resolved = target ? normalizeZipPartTarget(partName, target) : '';
      const hash = mediaHashes.get(resolved) ?? `MISSING:${resolved || rId}`;
      bindings.push(`${scopePath}|vml|${resolved}|${hash}`);
    }
  };
  const walkContainer = (containerInner: string, prefix: string) => {
    const blocks = listDirectChildBlocks(containerInner, blockTagSet);
    if (!blocks.length) {
      collectAt(prefix, containerInner);
      return;
    }
    blocks.forEach((blk, idx) => {
      const path = `${prefix}/${blk.tag}[${idx}]`;
      if (blk.tag === 'w:p') {
        collectAt(path, blk.inner);
      } else if (blk.tag === 'w:tbl') {
        const rows = findDirectChildren(blk.inner, blk, 'w:tr');
        rows.forEach((row, rIdx) => {
          const cells = findDirectChildren(row.inner, row, 'w:tc');
          cells.forEach((cell, cIdx) => {
            walkContainer(cell.inner, `${path}/r[${rIdx}]/c[${cIdx}]`);
          });
        });
      } else if (blk.tag === 'w:sdt') {
        const content = findFirstElement(blk.inner, 'w:sdtContent');
        if (content) walkContainer(content.inner, `${path}/sdtContent`);
      }
    });
  };
  const body = findFirstElement(xml, 'w:body');
  walkContainer(body ? body.inner : xml, partName);
  return bindings;
}

function extractDocumentStructureSnapshot(
  docXml: string,
  rels: Map<string, { target: string; type: string }>,
): {
  blocks: Array<{ path: string; kind: string; text: string }>;
  hyperlinks: Array<{ text: string; target: string }>;
  textboxes: string[];
} {
  const blocks: Array<{ path: string; kind: string; text: string }> = [];
  const walk = (containerInner: string, prefix: string) => {
    for (const [idx, blk] of listDirectChildBlocks(containerInner, blockTagSet).entries()) {
      const path = `${prefix}/${blk.tag}[${idx}]`;
      if (blk.tag === 'w:p') {
        blocks.push({ path, kind: 'p', text: extractXmlText(blk.inner) });
      } else if (blk.tag === 'w:tbl') {
        blocks.push({ path, kind: 'tbl', text: `tbl:${findDirectChildren(blk.inner, blk, 'w:tr').length}` });
        const rows = findDirectChildren(blk.inner, blk, 'w:tr');
        rows.forEach((row, rIdx) => {
          const cells = findDirectChildren(row.inner, row, 'w:tc');
          cells.forEach((cell, cIdx) => {
            walk(cell.inner, `${path}/r[${rIdx}]/c[${cIdx}]`);
          });
        });
      } else if (blk.tag === 'w:sdt') {
        blocks.push({ path, kind: 'sdt', text: 'sdt' });
        const content = findFirstElement(blk.inner, 'w:sdtContent');
        if (content) walk(content.inner, `${path}/sdtContent`);
      }
    }
  };
  const body = findFirstElement(docXml, 'w:body');
  if (body) walk(body.inner, 'body');

  const hyperlinks = findElements(docXml, 'w:hyperlink').map(link => {
    const rId = getAttr(link.attrs, 'r:id') ?? '';
    const anchor = getAttr(link.attrs, 'w:anchor') ?? '';
    const target = rId ? (rels.get(rId)?.target ?? `MISSING:${rId}`) : `#${anchor}`;
    return { text: extractXmlText(link.inner), target };
  });

  const textboxes = findElements(docXml, 'w:txbxContent').map(box => extractXmlText(box.inner));
  return { blocks, hyperlinks, textboxes };
}

function extractBodySnapshot(docXml: string) {
  const body = findFirstElement(docXml, 'w:body');
  if (!body) return { paragraphs: [] as string[], tables: [] as string[][][] };
  const paragraphs = findDirectChildren(body.inner, body, 'w:p').map(p => extractXmlText(p.inner));
  const tables = findDirectChildren(body.inner, body, 'w:tbl').map(tbl =>
    findDirectChildren(tbl.inner, tbl, 'w:tr').map(tr =>
      findDirectChildren(tr.inner, tr, 'w:tc').map(tc =>
        findDirectChildren(tc.inner, tc, 'w:p').map(p => extractXmlText(p.inner)).join('\n'),
      ),
    ),
  );
  return { paragraphs, tables };
}

function extractPartTexts(zip: JSZip, prefix: string): Promise<Array<{ name: string; text: string }>> {
  const names = Object.keys(zip.files)
    .filter(name => name.startsWith(`word/${prefix}`) && name.endsWith('.xml'))
    .sort();
  return Promise.all(names.map(async name => ({
    name,
    text: extractXmlText(await zip.file(name)!.async('string')),
  })));
}

/** 读取已有 DOCX 文档的结构摘要与排版隐患（不输出全部正文）。 */
export async function inspectDocxBytes(
  bytes: Buffer,
  options: { maxSampleParagraphs?: number } = {},
): Promise<DocxInspection> {
  assertValidDocxZip(bytes);
  const zip = await JSZip.loadAsync(bytes);
  const docFile = zip.file('word/document.xml');
  if (!docFile) throw new ApiError(40001, 'Word 文档缺少 word/document.xml');
  const docXml = await docFile.async('string');
  const stylesXml = (await zip.file('word/styles.xml')?.async('string')) ?? '';
  const relsXml = (await zip.file('word/_rels/document.xml.rels')?.async('string')) ?? '';
  const styleNames = parseStyleNames(stylesXml);
  const rels = parseRelsMap(relsXml);
  const page = readPageGeometry(docXml);
  const contentWidthEmu = Math.round((page.contentWidthTwips / 1_440) * 914_400);

  const body = findFirstElement(docXml, 'w:body');
  if (!body) throw new ApiError(40001, 'Word 文档结构不完整（缺少 w:body）');
  const paragraphs = findDirectChildren(body.inner, body, 'w:p');
  const tables = findDirectChildren(body.inner, body, 'w:tbl');
  const maxSamples = Math.max(10, Math.min(200, options.maxSampleParagraphs ?? 40));

  const outline: DocxInspection['outline'] = [];
  const paragraphsSample: DocxParagraphSummary[] = [];
  const images: DocxImageSummary[] = [];
  const fontsUsed = new Set<string>();
  const emptyRuns: number[] = [];
  const headingWithoutKeepNext: number[] = [];
  const smallFonts: number[] = [];
  let nonEmptyParagraphs = 0;
  let emptyParagraphs = 0;
  let pageBreaks = 0;
  let consecutiveEmpty = 0;

  paragraphs.forEach((p, index) => {
    const text = extractXmlText(p.inner);
    const trimmed = text.trim();
    const styleId = paragraphStyleId(p.inner);
    const drawings = findElements(p.inner, 'wp:inline').concat(findElements(p.inner, 'wp:anchor'));
    const hasPageBreak = /<w:br\b[^>]*w:type="page"/u.test(p.inner) || /<w:pageBreakBefore(?:\s|>|\/)/u.test(p.inner);
    if (hasPageBreak) pageBreaks++;
    const role = detectParagraphRole(p.inner, text, styleId, styleNames, drawings.length);
    const { fonts, fontSizePt } = paragraphFontsAndSize(p.inner);
    for (const f of fonts) fontsUsed.add(f);

    if (trimmed || drawings.length > 0) {
      nonEmptyParagraphs++;
      consecutiveEmpty = 0;
    } else {
      emptyParagraphs++;
      consecutiveEmpty++;
      if (consecutiveEmpty >= 2) emptyRuns.push(index);
    }

    if (role === 'heading1' || role === 'heading2' || role === 'heading3' || role === 'heading4') {
      const level = Number(role.slice(-1));
      outline.push({ index, level, text: trimmed.slice(0, 120) });
      if (!paragraphKeepNext(p.inner)) headingWithoutKeepNext.push(index);
    }
    if (fontSizePt !== null && fontSizePt < 8.5 && role === 'body') {
      smallFonts.push(index);
    }

    if (paragraphsSample.length < maxSamples) {
      paragraphsSample.push({
        index,
        styleId,
        role,
        preview: trimmed.slice(0, 100),
        charCount: trimmed.length,
        hasPageBreak,
        imageCount: drawings.length,
        fonts,
        fontSizePt,
      });
    }

    for (const drawing of drawings) {
      const extent = findFirstElement(drawing.inner, 'wp:extent');
      const blip = findFirstElement(drawing.inner, 'a:blip');
      const cx = Number(extent ? getAttr(extent.attrs, 'cx') : undefined) || 0;
      const cy = Number(extent ? getAttr(extent.attrs, 'cy') : undefined) || 0;
      const rId = blip ? (getAttr(blip.attrs, 'r:embed') ?? '') : '';
      const target = rId ? (rels.get(rId)?.target ?? null) : null;
      const exceedsContentWidth = cx > contentWidthEmu + 1_000;
      images.push({
        index: images.length,
        paragraphIndex: index,
        rId,
        target,
        widthCm: emuToCm(cx),
        heightCm: emuToCm(cy),
        aspectRatio: cy > 0 ? Math.round((cx / cy) * 1000) / 1000 : 1,
        exceedsContentWidth,
      });
    }
  });

  const tableSummaries: DocxTableSummary[] = tables.map((tbl, index) => {
    const rows = findDirectChildren(tbl.inner, tbl, 'w:tr');
    const firstRowCells = rows[0] ? findDirectChildren(rows[0].inner, rows[0], 'w:tc') : [];
    const headerPreview = firstRowCells.slice(0, 8).map(tc => extractXmlText(tc.inner).replace(/\s+/gu, ' ').trim().slice(0, 32));
    const hasTblHeader = rows[0] ? /<w:tblHeader(?:\s|>|\/)/u.test(rows[0].inner) : false;
    const hasCantSplit = rows.length > 0 && rows.every(r => /<w:cantSplit(?:\s|>|\/)/u.test(r.inner));
    return {
      index,
      rows: rows.length,
      cols: firstRowCells.length,
      hasTblHeader,
      hasCantSplit,
      headerPreview,
    };
  });

  const issues: DocxLayoutIssue[] = [];
  const oversized = images.filter(img => img.exceedsContentWidth).map(img => img.index);
  if (oversized.length) {
    issues.push({
      code: 'oversized_image', severity: 'warn',
      message: `${oversized.length} 张图片宽度超过正文可用宽度（${page.contentWidthCm} cm），需等比缩放`,
      targets: oversized,
    });
  }
  const missingHeader = tableSummaries.filter(t => t.rows >= 2 && !t.hasTblHeader).map(t => t.index);
  if (missingHeader.length) {
    issues.push({
      code: 'missing_table_header', severity: 'info',
      message: `${missingHeader.length} 个表格未启用跨页重复表头（tblHeader）`,
      targets: missingHeader,
    });
  }
  const missingCantSplit = tableSummaries.filter(t => t.rows >= 1 && !t.hasCantSplit).map(t => t.index);
  if (missingCantSplit.length) {
    issues.push({
      code: 'missing_cant_split', severity: 'info',
      message: `${missingCantSplit.length} 个表格存在未启用防跨页断行（cantSplit）的数据行`,
      targets: missingCantSplit,
    });
  }
  if (headingWithoutKeepNext.length) {
    issues.push({
      code: 'heading_without_keep_next', severity: 'warn',
      message: `${headingWithoutKeepNext.length} 个标题未设置与下段同页（keepNext），可能出现标题落单`,
      targets: headingWithoutKeepNext.slice(0, 20),
    });
  }
  if (emptyRuns.length) {
    issues.push({
      code: 'consecutive_empty_paragraphs', severity: 'info',
      message: `检测到 ${emptyRuns.length} 处连续空段，可能造成无意义留白`,
      targets: emptyRuns.slice(0, 20),
    });
  }
  if (fontsUsed.size >= 4) {
    issues.push({
      code: 'mixed_fonts', severity: 'info',
      message: `正文中混用 ${fontsUsed.size} 种字体（${[...fontsUsed].slice(0, 6).join('、')}）`,
      targets: [],
    });
  }
  if (smallFonts.length) {
    issues.push({
      code: 'small_font', severity: 'warn',
      message: `${smallFonts.length} 个正文字号小于 8.5pt，可能影响打印与阅读`,
      targets: smallFonts.slice(0, 20),
    });
  }

  const headerCount = Object.keys(zip.files).filter(name => /^word\/header\d*\.xml$/iu.test(name)).length;
  const footerCount = Object.keys(zip.files).filter(name => /^word\/footer\d*\.xml$/iu.test(name)).length;
  const footnotesXml = await zip.file('word/footnotes.xml')?.async('string');
  const endnotesXml = await zip.file('word/endnotes.xml')?.async('string');
  const commentsXml = await zip.file('word/comments.xml')?.async('string');
  const hyperlinkCount = [...rels.values()].filter(rel => rel.type.includes('/hyperlink')).length;

  return {
    page: {
      widthCm: page.widthCm,
      heightCm: page.heightCm,
      marginTopCm: page.marginTopCm,
      marginBottomCm: page.marginBottomCm,
      marginLeftCm: page.marginLeftCm,
      marginRightCm: page.marginRightCm,
      contentWidthCm: page.contentWidthCm,
      orientation: page.orientation,
    },
    stats: {
      paragraphs: paragraphs.length,
      nonEmptyParagraphs,
      emptyParagraphs,
      tables: tables.length,
      images: images.length,
      headers: headerCount,
      footers: footerCount,
      footnotes: countPartNotes(footnotesXml, 'w:footnote'),
      endnotes: countPartNotes(endnotesXml, 'w:endnote'),
      comments: countPartNotes(commentsXml, 'w:comment'),
      hyperlinks: hyperlinkCount,
      pageBreaks,
      fontsUsed: [...fontsUsed].slice(0, 20),
    },
    outline: outline.slice(0, 120),
    paragraphsSample,
    images,
    tables: tableSummaries,
    issues,
    truncated: paragraphs.length > maxSamples || outline.length > 120,
  };
}

function mergeParagraphProps(pPrInner: string, spec: z.infer<typeof docxParagraphStylePlanSchema>, pageBreakBefore?: boolean): string {
  let out = pPrInner;
  const wrapper = () => ({
    start: 0, openEnd: 0, closeStart: out.length, end: out.length,
    selfClosing: false, tag: 'w:pPr', attrs: '', inner: out,
  });

  if (spec.alignment) {
    out = upsertDirectChild(out, 'w:jc', `<w:jc w:val="${spec.alignment}"/>`);
  }
  if (spec.keepNext !== undefined) {
    out = upsertDirectChild(out, 'w:keepNext', spec.keepNext ? '<w:keepNext/>' : '<w:keepNext w:val="0"/>');
  }
  if (spec.keepLines !== undefined) {
    out = upsertDirectChild(out, 'w:keepLines', spec.keepLines ? '<w:keepLines/>' : '<w:keepLines w:val="0"/>');
  }
  if (spec.widowControl !== undefined) {
    out = upsertDirectChild(out, 'w:widowControl', spec.widowControl ? '<w:widowControl/>' : '<w:widowControl w:val="0"/>');
  }
  if (pageBreakBefore !== undefined) {
    out = upsertDirectChild(out, 'w:pageBreakBefore', pageBreakBefore ? '<w:pageBreakBefore/>' : '<w:pageBreakBefore w:val="0"/>');
  }
  if (spec.spaceBeforePt !== undefined || spec.spaceAfterPt !== undefined || spec.lineSpacing !== undefined) {
    const existing = findDirectChildren(out, wrapper(), 'w:spacing')[0];
    let attrs = existing?.attrs ?? '';
    if (spec.spaceBeforePt !== undefined) attrs = setAttr(attrs, 'w:before', String(ptToTwips(spec.spaceBeforePt)));
    if (spec.spaceAfterPt !== undefined) attrs = setAttr(attrs, 'w:after', String(ptToTwips(spec.spaceAfterPt)));
    if (spec.lineSpacing !== undefined) {
      attrs = setAttr(attrs, 'w:line', String(Math.round(spec.lineSpacing * 240)));
      attrs = setAttr(attrs, 'w:lineRule', 'auto');
    }
    out = upsertDirectChild(out, 'w:spacing', buildElement('w:spacing', attrs, '', true));
  }
  if (spec.firstLineChars !== undefined) {
    const existing = findDirectChildren(out, wrapper(), 'w:ind')[0];
    let attrs = existing?.attrs ?? '';
    if (spec.firstLineChars === 0) {
      attrs = removeAttr(attrs, 'w:firstLineChars');
      attrs = removeAttr(attrs, 'w:firstLine');
      attrs = setAttr(attrs, 'w:firstLine', '0');
    } else {
      attrs = removeAttr(attrs, 'w:firstLine');
      attrs = setAttr(attrs, 'w:firstLineChars', String(Math.round(spec.firstLineChars * 100)));
    }
    out = upsertDirectChild(out, 'w:ind', buildElement('w:ind', attrs, '', true));
  }
  return out;
}

function mergeRunProps(rPrInner: string, spec: z.infer<typeof docxFontSpecSchema>): string {
  let out = rPrInner;
  const wrapper = () => ({
    start: 0, openEnd: 0, closeStart: out.length, end: out.length,
    selfClosing: false, tag: 'w:rPr', attrs: '', inner: out,
  });

  if (spec.eastAsia || spec.ascii) {
    const existing = findDirectChildren(out, wrapper(), 'w:rFonts')[0];
    let attrs = existing?.attrs ?? '';
    if (spec.eastAsia) attrs = setAttr(attrs, 'w:eastAsia', spec.eastAsia);
    if (spec.ascii) {
      attrs = setAttr(attrs, 'w:ascii', spec.ascii);
      attrs = setAttr(attrs, 'w:hAnsi', spec.ascii);
    }
    out = upsertDirectChild(out, 'w:rFonts', buildElement('w:rFonts', attrs, '', true), true);
  }
  if (spec.sizePt !== undefined) {
    const halfPt = String(ptToHalfPt(spec.sizePt));
    out = upsertDirectChild(out, 'w:sz', `<w:sz w:val="${halfPt}"/>`);
    out = upsertDirectChild(out, 'w:szCs', `<w:szCs w:val="${halfPt}"/>`);
  }
  if (spec.bold !== undefined) {
    out = upsertDirectChild(out, 'w:b', spec.bold ? '<w:b/>' : '<w:b w:val="0"/>');
    out = upsertDirectChild(out, 'w:bCs', spec.bold ? '<w:bCs/>' : '<w:bCs w:val="0"/>');
  }
  if (spec.italic !== undefined) {
    out = upsertDirectChild(out, 'w:i', spec.italic ? '<w:i/>' : '<w:i w:val="0"/>');
    out = upsertDirectChild(out, 'w:iCs', spec.italic ? '<w:iCs/>' : '<w:iCs w:val="0"/>');
  }
  if (spec.color !== undefined) {
    out = upsertDirectChild(out, 'w:color', `<w:color w:val="${spec.color.toUpperCase()}"/>`);
  }
  return out;
}

function applyRunFormattingToParagraph(pInner: string, spec: z.infer<typeof docxFontSpecSchema>): string {
  const hasRunStyle = spec.eastAsia || spec.ascii || spec.sizePt !== undefined ||
    spec.bold !== undefined || spec.italic !== undefined || spec.color !== undefined;
  if (!hasRunStyle) return pInner;
  const runs = findElements(pInner, 'w:r');
  if (!runs.length) return pInner;
  const replacements = runs.map(run => {
    // 跳过仅包含图形/域代码的 run 避免意外改动非文本属性
    if (/<(?:w:drawing|w:pict|w:object)\b/u.test(run.inner)) return null;
    const rPr = findDirectChildren(run.inner, run, 'w:rPr')[0];
    const nextRPr = `<w:rPr>${mergeRunProps(rPr?.inner ?? '', spec)}</w:rPr>`;
    const nextInner = rPr
      ? run.inner.slice(0, rPr.start) + nextRPr + run.inner.slice(rPr.end)
      : nextRPr + run.inner;
    return { start: run.start, end: run.end, text: buildElement('w:r', run.attrs, nextInner) };
  }).filter((item): item is NonNullable<typeof item> => item !== null);
  return applyReplacements(pInner, replacements);
}

function scaleDrawingsInParagraph(pInner: string, maxWidthEmu: number): { xml: string; scaledCount: number } {
  let scaledCount = 0;
  const drawings = [...findElements(pInner, 'wp:inline'), ...findElements(pInner, 'wp:anchor')];
  if (!drawings.length) return { xml: pInner, scaledCount: 0 };
  const replacements = drawings.map(drawing => {
    const extent = findFirstElement(drawing.inner, 'wp:extent');
    if (!extent) return null;
    const cx = Number(getAttr(extent.attrs, 'cx')) || 0;
    const cy = Number(getAttr(extent.attrs, 'cy')) || 0;
    if (cx <= 0 || cy <= 0 || cx <= maxWidthEmu) return null;
    const ratio = maxWidthEmu / cx;
    const nextCx = Math.round(maxWidthEmu);
    const nextCy = Math.max(1, Math.round(cy * ratio));
    scaledCount++;
    const subReps: Array<{ start: number; end: number; text: string }> = [];
    const nextExtentAttrs = setAttr(setAttr(extent.attrs, 'cx', String(nextCx)), 'cy', String(nextCy));
    subReps.push({ start: extent.start, end: extent.end, text: buildElement('wp:extent', nextExtentAttrs, '', true) });
    // 同步更新图形 <a:xfrm> 内的 <a:ext .../>，保证 Word / LibreOffice 渲染尺寸一致且不拉伸。
    for (const xfrm of findElements(drawing.inner, 'a:xfrm')) {
      const aExt = findFirstElement(xfrm.inner, 'a:ext');
      if (!aExt) continue;
      const aAttrs = setAttr(setAttr(aExt.attrs, 'cx', String(nextCx)), 'cy', String(nextCy));
      subReps.push({
        start: xfrm.openEnd + aExt.start,
        end: xfrm.openEnd + aExt.end,
        text: buildElement('a:ext', aAttrs, '', true),
      });
    }
    const nextInner = applyReplacements(drawing.inner, subReps);
    return { start: drawing.start, end: drawing.end, text: buildElement(drawing.tag, drawing.attrs, nextInner) };
  }).filter((item): item is NonNullable<typeof item> => item !== null);
  return { xml: applyReplacements(pInner, replacements), scaledCount };
}

function formatTableXml(
  tbl: XmlElementRange,
  spec: NonNullable<DocxFormatPlan['tables']>,
  contentWidthTwips: number,
): string {
  let inner = tbl.inner;
  const wrapper = () => ({
    start: 0, openEnd: 0, closeStart: inner.length, end: inner.length,
    selfClosing: false, tag: 'w:tbl', attrs: tbl.attrs, inner,
  });

  // 更新 tblPr（宽度、边框、内边距）
  const existingTblPr = findDirectChildren(inner, wrapper(), 'w:tblPr')[0];
  let tblPrInner = existingTblPr?.inner ?? '';
  if (spec.fitToContentWidth) {
    tblPrInner = upsertDirectChild(tblPrInner, 'w:tblW', `<w:tblW w:w="${contentWidthTwips}" w:type="dxa"/>`);
    tblPrInner = upsertDirectChild(tblPrInner, 'w:tblLayout', '<w:tblLayout w:type="autofit"/>');
  }
  if (spec.borderColor) {
    const color = spec.borderColor.toUpperCase();
    const borders = `<w:tblBorders>` +
      `<w:top w:val="single" w:sz="6" w:space="0" w:color="${color}"/>` +
      `<w:bottom w:val="single" w:sz="6" w:space="0" w:color="${color}"/>` +
      `<w:insideH w:val="single" w:sz="4" w:space="0" w:color="${color}"/>` +
      `<w:left w:val="none"/><w:right w:val="none"/><w:insideV w:val="none"/>` +
      `</w:tblBorders>`;
    tblPrInner = upsertDirectChild(tblPrInner, 'w:tblBorders', borders);
  }
  if (spec.cellPaddingPt !== undefined) {
    const pad = ptToTwips(spec.cellPaddingPt);
    const padH = Math.round(pad * 1.4);
    const cellMar = `<w:tblCellMar>` +
      `<w:top w:w="${pad}" w:type="dxa"/><w:bottom w:w="${pad}" w:type="dxa"/>` +
      `<w:left w:w="${padH}" w:type="dxa"/><w:right w:w="${padH}" w:type="dxa"/>` +
      `</w:tblCellMar>`;
    tblPrInner = upsertDirectChild(tblPrInner, 'w:tblCellMar', cellMar);
  }
  const nextTblPr = `<w:tblPr>${tblPrInner}</w:tblPr>`;
  inner = existingTblPr
    ? inner.slice(0, existingTblPr.start) + nextTblPr + inner.slice(existingTblPr.end)
    : nextTblPr + inner;

  // 更新每一行：表头行 tblHeader / 底纹 / 加粗 / 居中，全部行 cantSplit，数值列右对齐
  const rows = findDirectChildren(inner, wrapper(), 'w:tr');
  const rowReplacements = rows.map((row, rowIndex) => {
    const isHeader = rowIndex === 0;
    let rowInner = row.inner;
    const rowWrap = () => ({
      start: 0, openEnd: 0, closeStart: rowInner.length, end: rowInner.length,
      selfClosing: false, tag: 'w:tr', attrs: row.attrs, inner: rowInner,
    });
    const existingTrPr = findDirectChildren(rowInner, rowWrap(), 'w:trPr')[0];
    let trPrInner = existingTrPr?.inner ?? '';
    if (spec.preventRowSplit !== false) {
      trPrInner = upsertDirectChild(trPrInner, 'w:cantSplit', '<w:cantSplit/>');
    }
    if (isHeader && spec.repeatHeader !== false) {
      trPrInner = upsertDirectChild(trPrInner, 'w:tblHeader', '<w:tblHeader/>');
    }
    const nextTrPr = `<w:trPr>${trPrInner}</w:trPr>`;
    rowInner = existingTrPr
      ? rowInner.slice(0, existingTrPr.start) + nextTrPr + rowInner.slice(existingTrPr.end)
      : nextTrPr + rowInner;

    const cells = findDirectChildren(rowInner, rowWrap(), 'w:tc');
    const cellReps = cells.map(cell => {
      let cellInner = cell.inner;
      const cellWrap = () => ({
        start: 0, openEnd: 0, closeStart: cellInner.length, end: cellInner.length,
        selfClosing: false, tag: 'w:tc', attrs: cell.attrs, inner: cellInner,
      });
      const existingTcPr = findDirectChildren(cellInner, cellWrap(), 'w:tcPr')[0];
      let tcPrInner = existingTcPr?.inner ?? '';
      if (isHeader && spec.headerFill) {
        tcPrInner = upsertDirectChild(tcPrInner, 'w:shd', `<w:shd w:val="clear" w:color="auto" w:fill="${spec.headerFill.toUpperCase()}"/>`);
      }
      tcPrInner = upsertDirectChild(tcPrInner, 'w:vAlign', '<w:vAlign w:val="center"/>');
      const nextTcPr = `<w:tcPr>${tcPrInner}</w:tcPr>`;
      cellInner = existingTcPr
        ? cellInner.slice(0, existingTcPr.start) + nextTcPr + cellInner.slice(existingTcPr.end)
        : nextTcPr + cellInner;

      const cellParagraphs = findDirectChildren(cellInner, cellWrap(), 'w:p');
      const pReps = cellParagraphs.map(cp => {
        const text = extractXmlText(cp.inner).trim();
        let cpInner = cp.inner;
        const cpWrap = () => ({
          start: 0, openEnd: 0, closeStart: cpInner.length, end: cpInner.length,
          selfClosing: false, tag: 'w:p', attrs: cp.attrs, inner: cpInner,
        });
        const align: 'left' | 'center' | 'right' | undefined = isHeader
          ? (spec.headerAlign ?? 'center')
          : spec.numericRightAlign && text && numericCellPattern.test(text)
            ? 'right'
            : undefined;
        const existingPPr = findDirectChildren(cpInner, cpWrap(), 'w:pPr')[0];
        const nextPPrInner = mergeParagraphProps(existingPPr?.inner ?? '', {
          ...(align ? { alignment: align } : {}),
          spaceBeforePt: 2,
          spaceAfterPt: 2,
          lineSpacing: 1.15,
        });
        const nextPPr = `<w:pPr>${nextPPrInner}</w:pPr>`;
        cpInner = existingPPr
          ? cpInner.slice(0, existingPPr.start) + nextPPr + cpInner.slice(existingPPr.end)
          : nextPPr + cpInner;
        cpInner = applyRunFormattingToParagraph(cpInner, {
          ...(spec.eastAsiaFont ? { eastAsia: spec.eastAsiaFont } : {}),
          ...(spec.asciiFont ? { ascii: spec.asciiFont } : {}),
          ...(spec.fontSizePt !== undefined ? { sizePt: spec.fontSizePt } : {}),
          ...(isHeader && spec.headerBold !== undefined ? { bold: spec.headerBold } : {}),
        });
        return { start: cp.start, end: cp.end, text: buildElement('w:p', cp.attrs, cpInner) };
      });
      cellInner = applyReplacements(cellInner, pReps);
      return { start: cell.start, end: cell.end, text: buildElement('w:tc', cell.attrs, cellInner) };
    });
    rowInner = applyReplacements(rowInner, cellReps);
    return { start: row.start, end: row.end, text: buildElement('w:tr', row.attrs, rowInner) };
  });
  inner = applyReplacements(inner, rowReplacements);
  return buildElement('w:tbl', tbl.attrs, inner);
}

/**
 * 原地批量修改 DOCX OOXML 样式与布局属性，返回新字节与变更统计。
 * 绝不重建文档，不修改任何文字、数据、媒体二进制、页眉页脚、脚注、批注或超链接。
 */
export async function formatDocxBytes(
  originalBytes: Buffer,
  rawPlan: DocxFormatPlan,
): Promise<{
  bytes: Buffer;
  changes: {
    marginsUpdated: boolean;
    paragraphsFormatted: number;
    imagesScaled: number;
    tablesFormatted: number;
  };
}> {
  assertValidDocxZip(originalBytes);
  const plan = docxFormatPlanSchema.parse(rawPlan);
  const zip = await JSZip.loadAsync(originalBytes);
  const docFile = zip.file('word/document.xml');
  if (!docFile) throw new ApiError(40001, 'Word 文档缺少 word/document.xml');
  let docXml = await docFile.async('string');
  const stylesXml = (await zip.file('word/styles.xml')?.async('string')) ?? '';
  const styleNames = parseStyleNames(stylesXml);
  const page = readPageGeometry(docXml);

  let marginsUpdated = false;
  let nextContentWidthTwips = page.contentWidthTwips;
  if (plan.marginsCm) {
    const sectPrs = findElements(docXml, 'w:sectPr');
    const sectReps = sectPrs.map(sectPr => {
      let sectInner = sectPr.inner;
      const pgMar = findFirstElement(sectInner, 'w:pgMar');
      let attrs = pgMar?.attrs ?? '';
      if (plan.marginsCm!.top !== undefined) attrs = setAttr(attrs, 'w:top', String(cmToTwips(plan.marginsCm!.top)));
      if (plan.marginsCm!.bottom !== undefined) attrs = setAttr(attrs, 'w:bottom', String(cmToTwips(plan.marginsCm!.bottom)));
      if (plan.marginsCm!.left !== undefined) attrs = setAttr(attrs, 'w:left', String(cmToTwips(plan.marginsCm!.left)));
      if (plan.marginsCm!.right !== undefined) attrs = setAttr(attrs, 'w:right', String(cmToTwips(plan.marginsCm!.right)));
      const nextPgMar = buildElement('w:pgMar', attrs, '', true);
      sectInner = pgMar
        ? sectInner.slice(0, pgMar.start) + nextPgMar + sectInner.slice(pgMar.end)
        : sectInner + nextPgMar;
      marginsUpdated = true;
      return { start: sectPr.start, end: sectPr.end, text: buildElement('w:sectPr', sectPr.attrs, sectInner) };
    });
    docXml = applyReplacements(docXml, sectReps);
    const left = plan.marginsCm.left !== undefined ? cmToTwips(plan.marginsCm.left) : page.marginLeftTwips;
    const right = plan.marginsCm.right !== undefined ? cmToTwips(plan.marginsCm.right) : page.marginRightTwips;
    nextContentWidthTwips = Math.max(1_440, page.widthTwips - left - right);
  }

  const maxImgWidthCm = plan.images?.maxWidthCm !== undefined
    ? Math.min(plan.images.maxWidthCm, twipsToCm(nextContentWidthTwips))
    : plan.images?.fitToContentWidth !== false
      ? Math.max(2, twipsToCm(nextContentWidthTwips) * 0.96)
      : undefined;
  const maxImgWidthEmu = maxImgWidthCm !== undefined ? cmToEmu(maxImgWidthCm) : undefined;

  const body = findFirstElement(docXml, 'w:body');
  if (!body) throw new ApiError(40001, 'Word 文档缺少 w:body');

  const overrideMap = new Map((plan.paragraphOverrides ?? []).map(item => [item.index, item]));
  const bodyParagraphs = findDirectChildren(body.inner, body, 'w:p');
  const bodyTables = findDirectChildren(body.inner, body, 'w:tbl');
  const bodyReplacements: Array<{ start: number; end: number; text: string }> = [];
  let paragraphsFormatted = 0;
  let imagesScaled = 0;
  let tablesFormatted = 0;

  bodyParagraphs.forEach((p, index) => {
    const text = extractXmlText(p.inner);
    const styleId = paragraphStyleId(p.inner);
    const hasDrawing = /<(?:wp:inline|wp:anchor)\b/u.test(p.inner);
    const role = detectParagraphRole(p.inner, text, styleId, styleNames, hasDrawing ? 1 : 0);

    let pInner = p.inner;
    let changed = false;

    let styleSpec: z.infer<typeof docxParagraphStylePlanSchema> | undefined;
    if (role === 'title') styleSpec = plan.title;
    else if (role === 'heading1') styleSpec = plan.headings?.h1;
    else if (role === 'heading2') styleSpec = plan.headings?.h2;
    else if (role === 'heading3') styleSpec = plan.headings?.h3;
    else if (role === 'heading4') styleSpec = plan.headings?.h4;
    else if (role === 'caption') styleSpec = plan.caption;
    else if (role === 'body') styleSpec = plan.body;

    const override = overrideMap.get(index);
    const mergedSpec = override
      ? { ...(styleSpec ?? {}), ...override.style }
      : styleSpec;

    if (hasDrawing && plan.images) {
      if (maxImgWidthEmu !== undefined) {
        const scaled = scaleDrawingsInParagraph(pInner, maxImgWidthEmu);
        if (scaled.scaledCount > 0) {
          pInner = scaled.xml;
          imagesScaled += scaled.scaledCount;
          changed = true;
        }
      }
      const imgPPrSpec: z.infer<typeof docxParagraphStylePlanSchema> = {
        ...(plan.images.center ? { alignment: 'center' as const } : {}),
        ...(plan.images.spaceBeforePt !== undefined ? { spaceBeforePt: plan.images.spaceBeforePt } : {}),
        ...(plan.images.spaceAfterPt !== undefined ? { spaceAfterPt: plan.images.spaceAfterPt } : {}),
        ...(plan.images.keepWithNext !== undefined ? { keepNext: plan.images.keepWithNext } : {}),
        ...(mergedSpec ?? {}),
      };
      if (Object.keys(imgPPrSpec).length > 0 || override?.pageBreakBefore !== undefined) {
        const cpWrap = {
          start: 0, openEnd: 0, closeStart: pInner.length, end: pInner.length,
          selfClosing: false, tag: 'w:p', attrs: p.attrs, inner: pInner,
        };
        const existingPPr = findDirectChildren(pInner, cpWrap, 'w:pPr')[0];
        const nextPPr = `<w:pPr>${mergeParagraphProps(existingPPr?.inner ?? '', imgPPrSpec, override?.pageBreakBefore)}</w:pPr>`;
        pInner = existingPPr
          ? pInner.slice(0, existingPPr.start) + nextPPr + pInner.slice(existingPPr.end)
          : nextPPr + pInner;
        changed = true;
      }
    } else if (mergedSpec || override?.pageBreakBefore !== undefined) {
      const cpWrap = {
        start: 0, openEnd: 0, closeStart: pInner.length, end: pInner.length,
        selfClosing: false, tag: 'w:p', attrs: p.attrs, inner: pInner,
      };
      const existingPPr = findDirectChildren(pInner, cpWrap, 'w:pPr')[0];
      const nextPPrInner = mergeParagraphProps(existingPPr?.inner ?? '', mergedSpec ?? {}, override?.pageBreakBefore);
      const nextPPr = `<w:pPr>${nextPPrInner}</w:pPr>`;
      pInner = existingPPr
        ? pInner.slice(0, existingPPr.start) + nextPPr + pInner.slice(existingPPr.end)
        : nextPPr + pInner;
      if (mergedSpec) pInner = applyRunFormattingToParagraph(pInner, mergedSpec);
      changed = true;
    }

    if (changed) {
      paragraphsFormatted++;
      bodyReplacements.push({
        start: body.openEnd + p.start,
        end: body.openEnd + p.end,
        text: buildElement('w:p', p.attrs, pInner),
      });
    }
  });

  if (plan.tables && bodyTables.length > 0) {
    for (const tbl of bodyTables) {
      const formatted = formatTableXml(tbl, plan.tables, nextContentWidthTwips);
      tablesFormatted++;
      bodyReplacements.push({
        start: body.openEnd + tbl.start,
        end: body.openEnd + tbl.end,
        text: formatted,
      });
    }
  }

  docXml = applyReplacements(docXml, bodyReplacements);
  const xmlCheck = validateXmlWellFormed(docXml);
  if (!xmlCheck.ok) {
    throw new ApiError(50001, `排版后文档 XML 校验未通过，已放弃写入：${xmlCheck.error}`);
  }
  zip.file('word/document.xml', docXml);
  const output = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return {
    bytes: output,
    changes: { marginsUpdated, paragraphsFormatted, imagesScaled, tablesFormatted },
  };
}

/** 可选的本机渲染验收：在隔离临时目录内执行，完成后由调用方清理。 */
async function tryRenderDocx(
  bytes: Buffer,
  signal?: AbortSignal,
  timeoutMs = 20_000,
  scratchDir?: string,
): Promise<Pick<DocxFidelityReport, 'visualStatus' | 'visualMessage' | 'renderer' | 'renderedPreviewFiles' | 'renderedPageCount' | 'paginationWarnings'>> {
  const renderer = detectOfficeRenderer();
  if (!renderer.available) {
    return {
      visualStatus: 'not_rendered',
      visualMessage: `结构与内容校验通过、视觉排版尚未验收（${renderer.reason}）`,
    };
  }
  const baseDir = scratchDir && existsSync(scratchDir) ? scratchDir : tmpdir();
  const workDir = mkdtempSync(join(baseDir, 'creaone-docx-render-'));
  try {
    const inputPath = join(workDir, 'input.docx');
    writeFileSync(inputPath, bytes);
    if (renderer.kind === 'libreoffice') {
      const pdfRes = await runProcess(
        renderer.executable,
        ['--headless', '--convert-to', 'pdf', '--outdir', workDir, inputPath],
        workDir, signal ?? AbortSignal.timeout(timeoutMs), timeoutMs,
      );
      const pdfPath = join(workDir, 'input.pdf');
      if (pdfRes.exitCode !== 0 || pdfRes.timedOut || !existsSync(pdfPath)) {
        return {
          visualStatus: 'render_failed',
          visualMessage: '结构与内容校验通过，但 LibreOffice 渲染失败，视觉排版尚未验收',
          renderer: renderer.executable,
        };
      }
      // 使用 unpdf 解析实际页数与每页文本密度，识别空白页或疑似孤行尾页；
      // 仅完成渲染与基础分页检查不等于视觉版面完全验收通过。
      let renderedPageCount: number | undefined;
      const paginationWarnings: string[] = [];
      try {
        const pdfBytes = readFileSync(pdfPath);
        const pdf = await getDocumentProxy(new Uint8Array(pdfBytes));
        try {
          renderedPageCount = pdf.numPages;
          const lengths: number[] = [];
          for (let page = 1; page <= pdf.numPages; page++) {
            const proxy = await pdf.getPage(page);
            const { items } = await proxy.getTextContent();
            const txt = items.map(item => 'str' in item ? item.str : '').join('').trim();
            lengths.push(txt.length);
            if (txt.length === 0) paginationWarnings.push(`第 ${page} 页未检测到文本（可能为空白页或纯图页）`);
          }
          if (pdf.numPages >= 2 && lengths.at(-1)! > 0 && lengths.at(-1)! < 40) {
            paginationWarnings.push(`末页（第 ${pdf.numPages} 页）仅 ${lengths.at(-1)} 个字符，可能存在孤行尾页`);
          }
        } finally {
          await pdf.loadingTask.destroy();
        }
      } catch {
        paginationWarnings.push('未能解析渲染后 PDF 的页数与文本分布');
      }
      return {
        visualStatus: 'rendered_unverified',
        visualMessage: renderedPageCount !== undefined
          ? `已通过 LibreOffice 渲染为 ${renderedPageCount} 页 PDF 并完成基础分页文本检查${paginationWarnings.length ? `（发现 ${paginationWarnings.length} 条分页提醒）` : ''}；视觉版式与图文对齐仍待人工或视觉审查确认`
          : '已通过 LibreOffice 生成 PDF，但未完成分页与视觉版面审查',
        renderer: renderer.executable,
        renderedPreviewFiles: ['input.pdf'],
        ...(renderedPageCount !== undefined ? { renderedPageCount } : {}),
        paginationWarnings,
      };
    }
    // macOS qlmanage 仅生成预览缩略图，无法验证精确分页与跨页断行，因此诚实标为 preview_only。
    const outDir = join(workDir, 'ql');
    mkdirSync(outDir, { recursive: true });
    const qlRes = await runProcess(
      renderer.executable,
      ['-t', '-s', '1200', '-o', outDir, inputPath],
      workDir, signal ?? AbortSignal.timeout(timeoutMs), timeoutMs,
    );
    const outputs = existsSync(outDir) ? readdirSync(outDir).filter(name => name.endsWith('.png')) : [];
    if (qlRes.exitCode !== 0 || qlRes.timedOut || !outputs.length) {
      return {
        visualStatus: 'not_rendered',
        visualMessage: '结构与内容校验通过、视觉排版尚未验收（系统仅检测到预览工具且未生成有效预览图）',
        renderer: renderer.executable,
      };
    }
    // 只读确认生成预览文件存在且非空，随后清理隔离目录。
    const previewBytes = readFileSync(join(outDir, outputs[0])).byteLength;
    return {
      visualStatus: 'preview_only',
      visualMessage: `结构与内容校验通过；已通过 QuickLook 生成首图预览（${previewBytes} 字节），但精确分页与视觉排版仍待 Word / LibreOffice 验收`,
      renderer: renderer.executable,
      renderedPreviewFiles: outputs,
    };
  } catch {
    return {
      visualStatus: 'render_failed',
      visualMessage: '结构与内容校验通过，但渲染验收过程异常，视觉排版尚未验收',
      renderer: renderer.executable,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * 校验修改后的 DOCX 与原件之间的完整内容保真度与可打开性：
 * 文本序列、表格数据、媒体文件 SHA-256、图片引用顺序、页眉/页脚/脚注/尾注/批注/超链接。
 */
export async function verifyDocxBytes(
  originalBytes: Buffer,
  modifiedBytes: Buffer,
  options: { renderPreview?: boolean; signal?: AbortSignal; scratchDir?: string } = {},
): Promise<DocxFidelityReport> {
  let openable = false;
  let xmlValid = false;
  const xmlErrors: string[] = [];
  let mammothReadable = false;

  try {
    assertValidDocxZip(modifiedBytes);
    openable = true;
  } catch (error) {
    xmlErrors.push(error instanceof Error ? error.message : 'ZIP 结构无效');
  }

  const origZip = await JSZip.loadAsync(originalBytes);
  let modZip: JSZip | undefined;
  if (openable) {
    try {
      modZip = await JSZip.loadAsync(modifiedBytes);
    } catch {
      openable = false;
      xmlErrors.push('JSZip 无法重新打开输出文档');
    }
  }

  if (!modZip) {
    return {
      openable: false, xmlValid: false, xmlErrors, mammothReadable: false,
      textIdentical: false, paragraphCountBefore: 0, paragraphCountAfter: 0, textDiffSamples: [],
      tablesIdentical: false, tableCountBefore: 0, tableCountAfter: 0, tableDiffSamples: [],
      mediaIdentical: false, mediaCountBefore: 0, mediaCountAfter: 0,
      mediaRefOrderIdentical: false, mediaBindingDiffSamples: [],
      structureIdentical: false, structureDiffSamples: [],
      hyperlinkBindingsIdentical: false,
      partsIdentical: false,
      partCounts: { headers: [0, 0], footers: [0, 0], footnotes: [0, 0], endnotes: [0, 0], comments: [0, 0], hyperlinks: [0, 0] },
      remainingIssues: [],
      visualStatus: 'not_rendered',
      visualMessage: '输出文档损坏，未执行渲染验收',
      passed: false,
    };
  }

  // 逐个 XML 核心部件执行良构性校验
  const xmlParts = Object.keys(modZip.files).filter(name => name.endsWith('.xml') || name.endsWith('.rels'));
  xmlValid = true;
  for (const name of xmlParts) {
    const content = await modZip.file(name)!.async('string');
    const res = validateXmlWellFormed(content);
    if (!res.ok) {
      xmlValid = false;
      xmlErrors.push(`${name}: ${res.error}`);
    }
  }

  // 验证 mammoth 仍可正常提取文本（进一步证明主流库可打开）
  try {
    await mammoth.extractRawText({ buffer: modifiedBytes });
    mammothReadable = true;
  } catch {
    mammothReadable = false;
    xmlErrors.push('mammoth 无法读取输出文档');
  }

  const origDocXml = (await origZip.file('word/document.xml')?.async('string')) ?? '';
  const modDocXml = (await modZip.file('word/document.xml')?.async('string')) ?? '';
  const origBody = extractBodySnapshot(origDocXml);
  const modBody = extractBodySnapshot(modDocXml);

  const textDiffSamples: DocxFidelityReport['textDiffSamples'] = [];
  const maxP = Math.max(origBody.paragraphs.length, modBody.paragraphs.length);
  for (let i = 0; i < maxP; i++) {
    const before = origBody.paragraphs[i] ?? '';
    const after = modBody.paragraphs[i] ?? '';
    if (before !== after && textDiffSamples.length < 10) {
      textDiffSamples.push({ index: i, before: before.slice(0, 80), after: after.slice(0, 80) });
    }
  }
  const textIdentical = origBody.paragraphs.length === modBody.paragraphs.length && textDiffSamples.length === 0;

  const tableDiffSamples: DocxFidelityReport['tableDiffSamples'] = [];
  let tablesIdentical = origBody.tables.length === modBody.tables.length;
  for (let t = 0; t < Math.min(origBody.tables.length, modBody.tables.length); t++) {
    const bt = origBody.tables[t];
    const at = modBody.tables[t];
    if (bt.length !== at.length) tablesIdentical = false;
    for (let r = 0; r < Math.min(bt.length, at.length); r++) {
      if (bt[r].length !== at[r].length) tablesIdentical = false;
      for (let c = 0; c < Math.min(bt[r].length, at[r].length); c++) {
        if (bt[r][c] !== at[r][c]) {
          tablesIdentical = false;
          if (tableDiffSamples.length < 10) {
            tableDiffSamples.push({ table: t, row: r, col: c, before: bt[r][c].slice(0, 40), after: at[r][c].slice(0, 40) });
          }
        }
      }
    }
  }

  const readMediaHashes = async (zip: JSZip) => {
    const entries = Object.keys(zip.files).filter(name => name.startsWith('word/media/') && !zip.files[name].dir).sort();
    const map = new Map<string, string>();
    for (const name of entries) {
      map.set(name, sha256Hex(await zip.file(name)!.async('nodebuffer')));
    }
    return map;
  };
  const origMedia = await readMediaHashes(origZip);
  const modMedia = await readMediaHashes(modZip);
  const mediaIdentical = origMedia.size === modMedia.size &&
    [...origMedia.entries()].every(([name, hash]) => modMedia.get(name) === hash);

  const origRels = parseRelsMap((await origZip.file('word/_rels/document.xml.rels')?.async('string')) ?? '');
  const modRels = parseRelsMap((await modZip.file('word/_rels/document.xml.rels')?.async('string')) ?? '');

  // 逐部件解析真实图片引用映射（位置 + 目标媒体路径 + 媒体 SHA-256），彻底拦截 .rels 交换图片目标的假通过。
  const collectAllMediaBindings = async (zip: JSZip, mediaHashes: Map<string, string>, docRels: Map<string, { target: string; type: string }>) => {
    const result: string[] = [];
    const docXml = (await zip.file('word/document.xml')?.async('string')) ?? '';
    result.push(...extractResolvedMediaBindingsFromXml('word/document.xml', docXml, docRels, mediaHashes));
    const headerFooterParts = Object.keys(zip.files)
      .filter(name => /^word\/(?:header|footer)\d*\.xml$/iu.test(name))
      .sort();
    for (const part of headerFooterParts) {
      const partXml = await zip.file(part)!.async('string');
      const partRelsXml = (await zip.file(relsPathForPart(part))?.async('string')) ?? '';
      const partRels = parseRelsMap(partRelsXml);
      result.push(...extractResolvedMediaBindingsFromXml(part, partXml, partRels, mediaHashes));
    }
    return result;
  };
  const [origBindings, modBindings] = await Promise.all([
    collectAllMediaBindings(origZip, origMedia, origRels),
    collectAllMediaBindings(modZip, modMedia, modRels),
  ]);
  const mediaBindingDiffSamples: DocxFidelityReport['mediaBindingDiffSamples'] = [];
  const maxB = Math.max(origBindings.length, modBindings.length);
  for (let i = 0; i < maxB; i++) {
    if (origBindings[i] !== modBindings[i] && mediaBindingDiffSamples.length < 10) {
      mediaBindingDiffSamples.push({
        index: i,
        before: origBindings[i] ?? '<missing>',
        after: modBindings[i] ?? '<missing>',
      });
    }
  }
  const mediaRefOrderIdentical = origBindings.length === modBindings.length && mediaBindingDiffSamples.length === 0;

  // 递归比对正文块交错顺序（p / tbl / sdt）、嵌套表格、内容控件与文本框内容及超链接锚点→URL 绑定。
  const origStruct = extractDocumentStructureSnapshot(origDocXml, origRels);
  const modStruct = extractDocumentStructureSnapshot(modDocXml, modRels);
  const structureDiffSamples: DocxFidelityReport['structureDiffSamples'] = [];
  const maxBlocks = Math.max(origStruct.blocks.length, modStruct.blocks.length);
  for (let i = 0; i < maxBlocks; i++) {
    const b = origStruct.blocks[i];
    const a = modStruct.blocks[i];
    if (!b || !a || b.path !== a.path || b.kind !== a.kind || b.text !== a.text) {
      if (structureDiffSamples.length < 10) {
        structureDiffSamples.push({
          path: b?.path ?? a?.path ?? `index[${i}]`,
          before: b ? `${b.kind}:${b.text.slice(0, 60)}` : '<missing>',
          after: a ? `${a.kind}:${a.text.slice(0, 60)}` : '<missing>',
        });
      }
    }
  }
  const textboxesIdentical = JSON.stringify(origStruct.textboxes) === JSON.stringify(modStruct.textboxes);
  if (!textboxesIdentical && structureDiffSamples.length < 10) {
    structureDiffSamples.push({
      path: 'textboxes',
      before: JSON.stringify(origStruct.textboxes).slice(0, 60),
      after: JSON.stringify(modStruct.textboxes).slice(0, 60),
    });
  }
  const structureIdentical = structureDiffSamples.length === 0 && textboxesIdentical;
  const hyperlinkBindingsIdentical = JSON.stringify(origStruct.hyperlinks) === JSON.stringify(modStruct.hyperlinks);

  const [origHeaders, modHeaders, origFooters, modFooters] = await Promise.all([
    extractPartTexts(origZip, 'header'),
    extractPartTexts(modZip, 'header'),
    extractPartTexts(origZip, 'footer'),
    extractPartTexts(modZip, 'footer'),
  ]);
  const origFootnotes = await origZip.file('word/footnotes.xml')?.async('string');
  const modFootnotes = await modZip.file('word/footnotes.xml')?.async('string');
  const origEndnotes = await origZip.file('word/endnotes.xml')?.async('string');
  const modEndnotes = await modZip.file('word/endnotes.xml')?.async('string');
  const origComments = await origZip.file('word/comments.xml')?.async('string');
  const modComments = await modZip.file('word/comments.xml')?.async('string');
  const origLinks = [...origRels.values()].filter(r => r.type.includes('/hyperlink')).map(r => r.target).sort();
  const modLinks = [...modRels.values()].filter(r => r.type.includes('/hyperlink')).map(r => r.target).sort();

  const partCounts: DocxFidelityReport['partCounts'] = {
    headers: [origHeaders.length, modHeaders.length],
    footers: [origFooters.length, modFooters.length],
    footnotes: [countPartNotes(origFootnotes, 'w:footnote'), countPartNotes(modFootnotes, 'w:footnote')],
    endnotes: [countPartNotes(origEndnotes, 'w:endnote'), countPartNotes(modEndnotes, 'w:endnote')],
    comments: [countPartNotes(origComments, 'w:comment'), countPartNotes(modComments, 'w:comment')],
    hyperlinks: [origLinks.length, modLinks.length],
  };

  const partsIdentical =
    JSON.stringify(origHeaders) === JSON.stringify(modHeaders) &&
    JSON.stringify(origFooters) === JSON.stringify(modFooters) &&
    (origFootnotes ?? '') === (modFootnotes ?? '') &&
    (origEndnotes ?? '') === (modEndnotes ?? '') &&
    (origComments ?? '') === (modComments ?? '') &&
    JSON.stringify(origLinks) === JSON.stringify(modLinks) &&
    hyperlinkBindingsIdentical;

  const afterInspection = await inspectDocxBytes(modifiedBytes, { maxSampleParagraphs: 10 });
  const render = options.renderPreview
    ? await tryRenderDocx(modifiedBytes, options.signal, 20_000, options.scratchDir)
    : {
      visualStatus: 'not_rendered' as const,
      visualMessage: '结构与内容校验通过、视觉排版尚未验收（未执行渲染预览）',
    };

  const passed = openable && xmlValid && mammothReadable && textIdentical &&
    tablesIdentical && mediaIdentical && mediaRefOrderIdentical &&
    structureIdentical && hyperlinkBindingsIdentical && partsIdentical;

  return {
    openable, xmlValid, xmlErrors, mammothReadable,
    textIdentical,
    paragraphCountBefore: origBody.paragraphs.length,
    paragraphCountAfter: modBody.paragraphs.length,
    textDiffSamples,
    tablesIdentical,
    tableCountBefore: origBody.tables.length,
    tableCountAfter: modBody.tables.length,
    tableDiffSamples,
    mediaIdentical,
    mediaCountBefore: origMedia.size,
    mediaCountAfter: modMedia.size,
    mediaRefOrderIdentical,
    mediaBindingDiffSamples,
    structureIdentical,
    structureDiffSamples,
    hyperlinkBindingsIdentical,
    partsIdentical,
    partCounts,
    remainingIssues: afterInspection.issues,
    ...render,
    passed,
  };
}
