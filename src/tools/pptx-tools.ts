import JSZip from 'jszip';
import { z } from 'zod';
import { ApiError } from '../shared/errors.ts';
import { documentMime, inspectOfficeZip } from '../shared/office-format.ts';
import {
  applyReplacements, buildElement, cmToEmu, emuToCm, escapeXml, extractXmlText,
  findElements, findFirstElement, getAttr, setAttr, unescapeXml, validateXmlWellFormed,
} from './ooxml-utils.ts';

/**
 * PPTX 演示文稿专用工具（纯 Node + JSZip 原生 OOXML）：
 * 1. inspectPptxBytes：读取尺寸、母版/版式、每页标题/文字量/字体/对象与布局隐患；
 * 2. editPptxBytes：原地增量修订（文本替换、统一主题字体、最小字号保护），默认不覆盖原件，
 *    并对 SmartArt / 图表 / 复杂动画等如实报告安全边界（limitations）；
 * 3. exportPptxBytes：生成干净克制、16:9 网格、原生可编辑的标准 .pptx（封面/目录/正文/表格/结论页）。
 */

const maxExpandedBytes = 64 * 1024 * 1024;
const maxEntries = 5_000;
const maxEntryBytes = 32 * 1024 * 1024;

export interface PptxSlideSummary {
  index: number;
  partName: string;
  title: string;
  textChars: number;
  shapeCount: number;
  tableCount: number;
  chartCount: number;
  imageCount: number;
  hasNotes: boolean;
  fonts: string[];
  minFontPt: number | null;
  maxFontPt: number | null;
}

export interface PptxLayoutIssue {
  code: 'small_font' | 'dense_text' | 'mixed_fonts' | 'empty_slide' | 'complex_objects';
  severity: 'warn' | 'info';
  message: string;
  slides: number[];
}

export interface PptxInspection {
  size: {
    widthCm: number;
    heightCm: number;
    aspectRatio: string;
  };
  slideCount: number;
  masterCount: number;
  layoutCount: number;
  fontsUsed: string[];
  slides: PptxSlideSummary[];
  complexObjects: {
    charts: number;
    smartArt: number;
    animations: number;
    media: number;
  };
  issues: PptxLayoutIssue[];
  limitations: string[];
}

export const pptxEditPlanSchema = z.object({
  textReplacements: z.array(z.object({
    find: z.string().min(1).max(500),
    replace: z.string().max(1_000),
    slides: z.array(z.number().int().min(1).max(500)).max(100).optional(),
  }).strict()).max(100).optional(),
  typography: z.object({
    fontFamily: z.string().trim().min(1).max(64).optional(),
    minFontSizePt: z.number().min(8).max(48).optional(),
    targetSlides: z.array(z.number().int().min(1).max(500)).max(100).optional(),
  }).strict().optional(),
}).strict();

export type PptxEditPlan = z.infer<typeof pptxEditPlanSchema>;

export const pptxSlideSpecSchema = z.object({
  kind: z.enum(['cover', 'agenda', 'content', 'two_column', 'table', 'conclusion']),
  title: z.string().trim().min(1).max(160),
  subtitle: z.string().max(300).optional(),
  bullets: z.array(z.string().max(400)).max(12).optional(),
  leftTitle: z.string().max(120).optional(),
  leftBullets: z.array(z.string().max(300)).max(10).optional(),
  rightTitle: z.string().max(120).optional(),
  rightBullets: z.array(z.string().max(300)).max(10).optional(),
  table: z.object({
    columns: z.array(z.string().trim().min(1).max(80)).min(1).max(10),
    rows: z.array(z.array(z.union([z.string().max(200), z.number(), z.boolean(), z.null()])).max(10)).max(20),
  }).strict().optional(),
  notes: z.string().max(2_000).optional(),
}).strict();

export const pptxExportSpecSchema = z.object({
  title: z.string().trim().min(1).max(160),
  author: z.string().max(80).optional(),
  fontFamily: z.string().trim().min(1).max(64).optional(),
  accentHex: z.string().regex(/^[0-9A-Fa-f]{6}$/u).optional(),
  slides: z.array(pptxSlideSpecSchema).min(1).max(60),
}).strict();

export type PptxExportSpec = z.infer<typeof pptxExportSpecSchema>;

function assertValidPptxZip(bytes: Buffer) {
  try {
    const info = inspectOfficeZip(bytes, { maxExpandedBytes, maxEntries, maxEntryBytes });
    if (info.mime !== documentMime.pptx) throw new ApiError(40001, 'PowerPoint 文件格式无效');
    return info;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(40001, 'PPTX 归档结构无效或声明规模超过安全上限');
  }
}

function sortedSlideNames(zip: JSZip): string[] {
  return Object.keys(zip.files)
    .filter(name => /^ppt\/slides\/slide\d+\.xml$/iu.test(name))
    .sort((a, b) => {
      const na = Number(/slide(\d+)\.xml$/iu.exec(a)?.[1] ?? 0);
      const nb = Number(/slide(\d+)\.xml$/iu.exec(b)?.[1] ?? 0);
      return na - nb;
    });
}

function formatAspectRatio(widthCm: number, heightCm: number): string {
  if (heightCm <= 0) return 'unknown';
  const ratio = widthCm / heightCm;
  if (Math.abs(ratio - 16 / 9) < 0.08) return '16:9';
  if (Math.abs(ratio - 4 / 3) < 0.08) return '4:3';
  if (Math.abs(ratio - 16 / 10) < 0.08) return '16:10';
  return `${Math.round(ratio * 100) / 100}:1`;
}

/** 读取 PPTX 结构摘要、母版/版式信息、复杂对象统计与布局隐患。 */
export async function inspectPptxBytes(bytes: Buffer): Promise<PptxInspection> {
  assertValidPptxZip(bytes);
  const zip = await JSZip.loadAsync(bytes);
  const presXml = await zip.file('ppt/presentation.xml')?.async('string');
  if (!presXml) throw new ApiError(40001, 'PPTX 缺少 ppt/presentation.xml');

  const sldSz = findFirstElement(presXml, 'p:sldSz');
  const cx = Number(sldSz ? getAttr(sldSz.attrs, 'cx') : undefined) || cmToEmu(33.867);
  const cy = Number(sldSz ? getAttr(sldSz.attrs, 'cy') : undefined) || cmToEmu(19.05);
  const widthCm = emuToCm(cx);
  const heightCm = emuToCm(cy);

  const slideNames = sortedSlideNames(zip);
  const masterCount = Object.keys(zip.files).filter(name => /^ppt\/slideMasters\/slideMaster\d+\.xml$/iu.test(name)).length;
  const layoutCount = Object.keys(zip.files).filter(name => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/iu.test(name)).length;
  const chartFiles = Object.keys(zip.files).filter(name => /^ppt\/charts\/chart\d+\.xml$/iu.test(name)).length;
  const smartArtFiles = Object.keys(zip.files).filter(name => /^ppt\/diagrams\//iu.test(name) && name.endsWith('.xml')).length;
  const mediaFiles = Object.keys(zip.files).filter(name => name.startsWith('ppt/media/') && !zip.files[name].dir).length;

  const slides: PptxSlideSummary[] = [];
  const allFonts = new Set<string>();
  const smallFontSlides: number[] = [];
  const denseSlides: number[] = [];
  const emptySlides: number[] = [];
  let animations = 0;

  for (let i = 0; i < slideNames.length; i++) {
    const partName = slideNames[i];
    const slideIndex = i + 1;
    const xml = await zip.file(partName)!.async('string');
    const shapes = findElements(xml, 'p:sp');
    const tables = findElements(xml, 'a:tbl').length;
    const images = findElements(xml, 'p:pic').length;
    const charts = findElements(xml, 'c:chart').length;
    const hasAnim = /<p:timing(?:\s|>)/u.test(xml);
    if (hasAnim) animations++;

    const slideNo = /slide(\d+)\.xml$/iu.exec(partName)?.[1] ?? '';
    const hasNotes = Boolean(zip.file(`ppt/notesSlides/notesSlide${slideNo}.xml`));

    let title = '';
    const texts: string[] = [];
    const fonts = new Set<string>();
    let minFontPt: number | null = null;
    let maxFontPt: number | null = null;

    for (const sp of shapes) {
      const ph = findFirstElement(sp.inner, 'p:ph');
      const phType = ph ? getAttr(ph.attrs, 'type') : undefined;
      const text = extractXmlText(sp.inner, 'a:t').trim();
      if (text) {
        texts.push(text);
        if (!title && (phType === 'title' || phType === 'ctrTitle' || phType === 'subTitle')) {
          title = text.slice(0, 100);
        }
      }
      for (const rPr of findElements(sp.inner, 'a:rPr')) {
        const sz = Number(getAttr(rPr.attrs, 'sz'));
        if (Number.isFinite(sz) && sz > 0) {
          const pt = Math.round((sz / 100) * 10) / 10;
          minFontPt = minFontPt === null ? pt : Math.min(minFontPt, pt);
          maxFontPt = maxFontPt === null ? pt : Math.max(maxFontPt, pt);
        }
      }
      for (const tag of ['a:latin', 'a:ea', 'a:cs']) {
        for (const el of findElements(sp.inner, tag)) {
          const face = getAttr(el.attrs, 'typeface');
          if (face && !face.startsWith('+')) {
            fonts.add(face);
            allFonts.add(face);
          }
        }
      }
    }
    if (!title && texts.length) title = texts[0].slice(0, 80);
    const totalChars = texts.join('').length;

    if (minFontPt !== null && minFontPt < 10) smallFontSlides.push(slideIndex);
    if (totalChars > 550) denseSlides.push(slideIndex);
    if (totalChars === 0 && images === 0 && tables === 0 && charts === 0) emptySlides.push(slideIndex);

    slides.push({
      index: slideIndex,
      partName,
      title,
      textChars: totalChars,
      shapeCount: shapes.length,
      tableCount: tables,
      chartCount: charts,
      imageCount: images,
      hasNotes,
      fonts: [...fonts],
      minFontPt,
      maxFontPt,
    });
  }

  const issues: PptxLayoutIssue[] = [];
  if (smallFontSlides.length) {
    issues.push({
      code: 'small_font', severity: 'warn',
      message: `第 ${smallFontSlides.join('、')} 页存在小于 10pt 的文字，投影阅读可能偏小`,
      slides: smallFontSlides,
    });
  }
  if (denseSlides.length) {
    issues.push({
      code: 'dense_text', severity: 'info',
      message: `第 ${denseSlides.join('、')} 页文字超过 550 字，建议精简或拆页`,
      slides: denseSlides,
    });
  }
  if (allFonts.size >= 4) {
    issues.push({
      code: 'mixed_fonts', severity: 'info',
      message: `演示文稿混用 ${allFonts.size} 种显式字体（${[...allFonts].slice(0, 6).join('、')}）`,
      slides: [],
    });
  }
  if (emptySlides.length) {
    issues.push({
      code: 'empty_slide', severity: 'info',
      message: `第 ${emptySlides.join('、')} 页内容为空`,
      slides: emptySlides,
    });
  }

  const limitations: string[] = [];
  if (smartArtFiles > 0) limitations.push(`包含 ${smartArtFiles} 个 SmartArt/Diagram 对象：当前仅支持只读检查，不支持结构修改`);
  if (chartFiles > 0) limitations.push(`包含 ${chartFiles} 个嵌入式图表：当前保留原图表不修改数据序列`);
  if (animations > 0) limitations.push(`包含 ${animations} 页动画/切换计时：当前保留原动画配置，不做动画编辑`);

  if (limitations.length) {
    issues.push({
      code: 'complex_objects', severity: 'info',
      message: limitations.join('；'),
      slides: [],
    });
  }

  return {
    size: { widthCm, heightCm, aspectRatio: formatAspectRatio(widthCm, heightCm) },
    slideCount: slides.length,
    masterCount,
    layoutCount,
    fontsUsed: [...allFonts].slice(0, 20),
    slides,
    complexObjects: {
      charts: chartFiles,
      smartArt: smartArtFiles,
      animations,
      media: mediaFiles,
    },
    issues,
    limitations,
  };
}

/**
 * 原地增量修订已有 PPTX：文本替换、统一主题字体与最小字号保护。
 * 保留母版、版式、图片、图表、SmartArt 与动画；超出安全编辑范围的对象在 limitations 中如实说明。
 */
export async function editPptxBytes(
  originalBytes: Buffer,
  rawPlan: PptxEditPlan,
): Promise<{
  bytes: Buffer;
  changes: {
    slidesModified: number;
    replacementsApplied: number;
    fontUpdates: number;
    xmlValid: boolean;
  };
  limitations: string[];
}> {
  assertValidPptxZip(originalBytes);
  const plan = pptxEditPlanSchema.parse(rawPlan);
  const beforeInfo = await inspectPptxBytes(originalBytes);
  const zip = await JSZip.loadAsync(originalBytes);
  const slideNames = sortedSlideNames(zip);

  let slidesModified = 0;
  let replacementsApplied = 0;
  let fontUpdates = 0;

  for (let i = 0; i < slideNames.length; i++) {
    const partName = slideNames[i];
    const slideNo = i + 1;
    let xml = await zip.file(partName)!.async('string');
    let slideChanged = false;

    if (plan.textReplacements?.length) {
      const applicable = plan.textReplacements.filter(rule => !rule.slides?.length || rule.slides.includes(slideNo));
      if (applicable.length) {
        const tElements = findElements(xml, 'a:t');
        const reps: Array<{ start: number; end: number; text: string }> = [];
        for (const el of tElements) {
          const current = unescapeXml(el.inner);
          let next = current;
          for (const rule of applicable) {
            if (next.includes(rule.find)) {
              const parts = next.split(rule.find);
              replacementsApplied += parts.length - 1;
              next = parts.join(rule.replace);
            }
          }
          if (next !== current) {
            reps.push({ start: el.start, end: el.end, text: buildElement('a:t', el.attrs, escapeXml(next)) });
          }
        }
        if (reps.length) {
          xml = applyReplacements(xml, reps);
          slideChanged = true;
        }
      }
    }

    if (plan.typography && (!plan.typography.targetSlides?.length || plan.typography.targetSlides.includes(slideNo))) {
      const rPrs = findElements(xml, 'a:rPr');
      const reps: Array<{ start: number; end: number; text: string }> = [];
      for (const rPr of rPrs) {
        let attrs = rPr.attrs;
        let inner = rPr.inner;
        let touched = false;
        if (plan.typography.minFontSizePt !== undefined) {
          const minSz = Math.round(plan.typography.minFontSizePt * 100);
          const currentSz = Number(getAttr(attrs, 'sz'));
          if (Number.isFinite(currentSz) && currentSz > 0 && currentSz < minSz) {
            attrs = setAttr(attrs, 'sz', String(minSz));
            touched = true;
          }
        }
        if (plan.typography.fontFamily) {
          const face = escapeXml(plan.typography.fontFamily);
          if (/<a:latin\b/u.test(inner)) {
            inner = inner.replace(/<a:latin\b([^>]*?)\btypeface="[^"]*"/gu, `<a:latin$1typeface="${face}"`);
          } else {
            inner += `<a:latin typeface="${face}"/>`;
          }
          if (/<a:ea\b/u.test(inner)) {
            inner = inner.replace(/<a:ea\b([^>]*?)\btypeface="[^"]*"/gu, `<a:ea$1typeface="${face}"`);
          } else {
            inner += `<a:ea typeface="${face}"/>`;
          }
          touched = true;
        }
        if (touched) {
          fontUpdates++;
          reps.push({ start: rPr.start, end: rPr.end, text: buildElement('a:rPr', attrs, inner, rPr.selfClosing && !inner.length) });
        }
      }
      if (reps.length) {
        xml = applyReplacements(xml, reps);
        slideChanged = true;
      }
    }

    if (slideChanged) {
      const check = validateXmlWellFormed(xml);
      if (!check.ok) throw new ApiError(50001, `第 ${slideNo} 页 XML 校验未通过，已放弃写入：${check.error}`);
      zip.file(partName, xml);
      slidesModified++;
    }
  }

  const outBytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  assertValidPptxZip(outBytes);
  return {
    bytes: outBytes,
    changes: { slidesModified, replacementsApplied, fontUpdates, xmlValid: true },
    limitations: beforeInfo.limitations,
  };
}

function pShapeText(opts: {
  id: number;
  name: string;
  xCm: number;
  yCm: number;
  wCm: number;
  hCm: number;
  lines: Array<{ text: string; sizePt: number; bold?: boolean; color?: string; align?: 'l' | 'ctr' | 'r'; bullet?: boolean }>;
  fontFamily: string;
}): string {
  const x = cmToEmu(opts.xCm);
  const y = cmToEmu(opts.yCm);
  const w = cmToEmu(opts.wCm);
  const h = cmToEmu(opts.hCm);
  const font = escapeXml(opts.fontFamily);
  const paragraphs = opts.lines.map(line => {
    const color = (line.color ?? '1F2937').toUpperCase();
    const sz = Math.round(line.sizePt * 100);
    const algn = line.align ?? 'l';
    const bulletXml = line.bullet ? '<a:buChar char="•"/>' : '<a:buNone/>';
    const marL = line.bullet ? ' marL="228600" indent="-228600"' : '';
    return `<a:p><a:pPr algn="${algn}"${marL}><a:spcAft><a:spcPts val="600"/></a:spcAft>${bulletXml}</a:pPr>` +
      `<a:r><a:rPr lang="zh-CN" sz="${sz}" b="${line.bold ? '1' : '0'}" dirty="0">` +
      `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>` +
      `<a:latin typeface="${font}"/><a:ea typeface="${font}"/>` +
      `</a:rPr><a:t>${escapeXml(line.text)}</a:t></a:r></a:p>`;
  }).join('');

  return `<p:sp>` +
    `<p:nvSpPr><p:cNvPr id="${opts.id}" name="${escapeXml(opts.name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="91440" rIns="91440" tIns="45720" bIns="45720"/><a:lstStyle/>${paragraphs}</p:txBody>` +
    `</p:sp>`;
}

function pAccentLine(id: number, xCm: number, yCm: number, wCm: number, hCm: number, colorHex: string): string {
  return `<p:sp>` +
    `<p:nvSpPr><p:cNvPr id="${id}" name="Accent ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${cmToEmu(xCm)}" y="${cmToEmu(yCm)}"/><a:ext cx="${cmToEmu(wCm)}" cy="${cmToEmu(hCm)}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
    `<a:solidFill><a:srgbClr val="${colorHex.toUpperCase()}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr>` +
    `</p:sp>`;
}

function pTableShape(
  id: number,
  table: NonNullable<z.infer<typeof pptxSlideSpecSchema>['table']>,
  accentHex: string,
  fontFamily: string,
): string {
  const x = cmToEmu(1.8);
  const y = cmToEmu(4.2);
  const totalW = cmToEmu(30.2);
  const colW = Math.floor(totalW / table.columns.length);
  const rowH = cmToEmu(Math.min(1.2, Math.max(0.75, 11.5 / (table.rows.length + 1))));
  const totalH = rowH * (table.rows.length + 1);
  const font = escapeXml(fontFamily);

  const gridCols = table.columns.map(() => `<a:gridCol w="${colW}"/>`).join('');
  const renderCell = (value: string, header: boolean) => {
    const fill = header ? accentHex.toUpperCase() : 'FFFFFF';
    const textColor = header ? 'FFFFFF' : '1F2937';
    return `<a:tc><a:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/>` +
      `<a:p><a:pPr algn="${header ? 'ctr' : 'l'}"/><a:r><a:rPr lang="zh-CN" sz="${header ? 1200 : 1100}" b="${header ? '1' : '0'}">` +
      `<a:solidFill><a:srgbClr val="${textColor}"/></a:solidFill><a:latin typeface="${font}"/><a:ea typeface="${font}"/></a:rPr>` +
      `<a:t>${escapeXml(value)}</a:t></a:r></a:p></a:txBody>` +
      `<a:tcPr marL="91440" marR="91440" marT="45720" marB="45720"><a:lnB w="6350"><a:solidFill><a:srgbClr val="D1D5DB"/></a:solidFill></a:lnB>` +
      `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill></a:tcPr></a:tc>`;
  };
  const headerRow = `<a:tr h="${rowH}">${table.columns.map(col => renderCell(col, true)).join('')}</a:tr>`;
  const bodyRows = table.rows.map(row =>
    `<a:tr h="${rowH}">${table.columns.map((_, idx) => renderCell(String(row[idx] ?? ''), false)).join('')}</a:tr>`,
  ).join('');

  return `<p:graphicFrame>` +
    `<p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${totalW}" cy="${totalH}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${gridCols}</a:tblGrid>${headerRow}${bodyRows}</a:tbl>` +
    `</a:graphicData></a:graphic></p:graphicFrame>`;
}

function buildSlideXml(
  slide: z.infer<typeof pptxSlideSpecSchema>,
  slideIndex: number,
  totalSlides: number,
  accentHex: string,
  fontFamily: string,
): string {
  const shapes: string[] = [];
  let nextId = 2;

  if (slide.kind === 'cover') {
    shapes.push(pAccentLine(nextId++, 1.8, 6.2, 2.8, 0.14, accentHex));
    shapes.push(pShapeText({
      id: nextId++, name: 'Title', xCm: 1.8, yCm: 6.8, wCm: 29.5, hCm: 3.4, fontFamily,
      lines: [{ text: slide.title, sizePt: 34, bold: true, color: '111827' }],
    }));
    if (slide.subtitle) {
      shapes.push(pShapeText({
        id: nextId++, name: 'Subtitle', xCm: 1.8, yCm: 10.6, wCm: 26, hCm: 2.0, fontFamily,
        lines: [{ text: slide.subtitle, sizePt: 16, color: '4B5563' }],
      }));
    }
  } else {
    // 统一页眉标题 + 细强调线 + 克制页码
    shapes.push(pShapeText({
      id: nextId++, name: 'Header', xCm: 1.8, yCm: 1.2, wCm: 30.2, hCm: 1.8, fontFamily,
      lines: [{ text: slide.title, sizePt: 24, bold: true, color: '111827' }],
    }));
    shapes.push(pAccentLine(nextId++, 1.8, 3.15, 30.2, 0.05, 'E5E7EB'));
    shapes.push(pAccentLine(nextId++, 1.8, 3.13, 3.2, 0.09, accentHex));

    if (slide.kind === 'two_column') {
      shapes.push(pShapeText({
        id: nextId++, name: 'LeftColumn', xCm: 1.8, yCm: 4.0, wCm: 14.3, hCm: 12.8, fontFamily,
        lines: [
          ...(slide.leftTitle ? [{ text: slide.leftTitle, sizePt: 16, bold: true, color: accentHex }] : []),
          ...(slide.leftBullets ?? []).map(text => ({ text, sizePt: 14, color: '1F2937', bullet: true })),
        ],
      }));
      shapes.push(pAccentLine(nextId++, 16.9, 4.1, 0.04, 12.0, 'E5E7EB'));
      shapes.push(pShapeText({
        id: nextId++, name: 'RightColumn', xCm: 17.7, yCm: 4.0, wCm: 14.3, hCm: 12.8, fontFamily,
        lines: [
          ...(slide.rightTitle ? [{ text: slide.rightTitle, sizePt: 16, bold: true, color: accentHex }] : []),
          ...(slide.rightBullets ?? []).map(text => ({ text, sizePt: 14, color: '1F2937', bullet: true })),
        ],
      }));
    } else if (slide.kind === 'table' && slide.table) {
      shapes.push(pTableShape(nextId++, slide.table, accentHex, fontFamily));
    } else {
      const lines = [
        ...(slide.subtitle ? [{ text: slide.subtitle, sizePt: 14, color: '4B5563' }] : []),
        ...(slide.bullets ?? []).map(text => ({ text, sizePt: slide.kind === 'agenda' ? 16 : 15, color: '1F2937', bullet: true })),
      ];
      if (lines.length) {
        shapes.push(pShapeText({
          id: nextId++, name: 'Body', xCm: 1.8, yCm: 4.0, wCm: 30.2, hCm: 12.8, fontFamily, lines,
        }));
      }
    }

    shapes.push(pShapeText({
      id: nextId++, name: 'Footer', xCm: 27.0, yCm: 17.4, wCm: 5.0, hCm: 0.9, fontFamily,
      lines: [{ text: `${slideIndex} / ${totalSlides}`, sizePt: 10, color: '6B7280', align: 'r' }],
    }));
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
    `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    `${shapes.join('')}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

/**
 * 纯 Node 生成标准、原生可编辑、16:9 网格且版式克制的 .pptx 演示文稿。
 * 不包含渐变堆叠卡片或不可编辑整页截图。
 */
export async function exportPptxBytes(rawSpec: PptxExportSpec): Promise<Buffer> {
  const spec = pptxExportSpecSchema.parse(rawSpec);
  const fontFamily = spec.fontFamily ?? 'Microsoft YaHei';
  const accentHex = (spec.accentHex ?? '28445E').toUpperCase();
  const zip = new JSZip();

  const slideCount = spec.slides.length;
  const widthEmu = 12_192_000; // 16:9 33.867cm
  const heightEmu = 6_858_000; // 19.05cm

  const slideOverrides = spec.slides.map((_, idx) =>
    `<Override PartName="/ppt/slides/slide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
  ).join('');
  const notesOverrides = spec.slides.map((s, idx) => s.notes
    ? `<Override PartName="/ppt/notesSlides/notesSlide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`
    : '',
  ).join('');

  zip.file('[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
    `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>` +
    `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>` +
    `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
    `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
    `${slideOverrides}${notesOverrides}</Types>`);

  zip.file('_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
    `</Relationships>`);

  zip.file('docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">` +
    `<dc:title>${escapeXml(spec.title)}</dc:title>` +
    `<dc:creator>${escapeXml(spec.author ?? 'CreaOne')}</dc:creator>` +
    `</cp:coreProperties>`);

  const sldIds = spec.slides.map((_, idx) => `<p:sldId id="${256 + idx}" r:id="rId${idx + 3}"/>`).join('');
  zip.file('ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    `<p:sldIdLst>${sldIds}</p:sldIdLst>` +
    `<p:sldSz cx="${widthEmu}" cy="${heightEmu}" type="screen16x9"/>` +
    `<p:notesSz cx="${heightEmu}" cy="${widthEmu}"/></p:presentation>`);

  const presRels = spec.slides.map((_, idx) =>
    `<Relationship Id="rId${idx + 3}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx + 1}.xml"/>`,
  ).join('');
  zip.file('ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>` +
    `${presRels}</Relationships>`);

  zip.file('ppt/theme/theme1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="CreaOne Clean">` +
    `<a:themeElements>` +
    `<a:clrScheme name="Clean"><a:dk1><a:srgbClr val="111827"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>` +
    `<a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2>` +
    `<a:accent1><a:srgbClr val="${accentHex}"/></a:accent1><a:accent2><a:srgbClr val="4B5563"/></a:accent2>` +
    `<a:accent3><a:srgbClr val="64748B"/></a:accent3><a:accent4><a:srgbClr val="0F766E"/></a:accent4>` +
    `<a:accent5><a:srgbClr val="B45309"/></a:accent5><a:accent6><a:srgbClr val="475569"/></a:accent6>` +
    `<a:hlink><a:srgbClr val="${accentHex}"/></a:hlink><a:folHlink><a:srgbClr val="475569"/></a:folHlink></a:clrScheme>` +
    `<a:fontScheme name="Clean"><a:majorFont><a:latin typeface="${escapeXml(fontFamily)}"/><a:ea typeface="${escapeXml(fontFamily)}"/><a:cs typeface=""/></a:majorFont>` +
    `<a:minorFont><a:latin typeface="${escapeXml(fontFamily)}"/><a:ea typeface="${escapeXml(fontFamily)}"/><a:cs typeface=""/></a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="Clean"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
    `<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
    `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
    `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="lt1"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>` +
    `</a:themeElements></a:theme>`);

  zip.file('ppt/slideMasters/slideMaster1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>` +
    `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
    `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`);

  zip.file('ppt/slideMasters/_rels/slideMaster1.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>` +
    `</Relationships>`);

  zip.file('ppt/slideLayouts/slideLayout1.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
    `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
    `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">` +
    `<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`);

  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
    `</Relationships>`);

  spec.slides.forEach((slide, idx) => {
    const no = idx + 1;
    zip.file(`ppt/slides/slide${no}.xml`, buildSlideXml(slide, no, slideCount, accentHex, fontFamily));
    const notesRel = slide.notes
      ? `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide${no}.xml"/>`
      : '';
    zip.file(`ppt/slides/_rels/slide${no}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
      `${notesRel}</Relationships>`);
    if (slide.notes) {
      zip.file(`ppt/notesSlides/notesSlide${no}.xml`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
        `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
        `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr/>` +
        `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN"/><a:t>${escapeXml(slide.notes)}</a:t></a:r></a:p></p:txBody></p:sp>` +
        `</p:spTree></p:cSld></p:notes>`);
      zip.file(`ppt/notesSlides/_rels/notesSlide${no}.xml.rels`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="../slides/slide${no}.xml"/>` +
        `</Relationships>`);
    }
  });

  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  assertValidPptxZip(bytes);
  return bytes;
}
