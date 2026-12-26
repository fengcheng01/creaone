import { mkdirSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { AlignmentType, Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from 'docx';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { hostHomeDirectory, isPortablePathSegment, resolveHostPath, workspacePath } from '../platform/paths.ts';
import { reviewChecklistSchema, tablePreviewSchema } from '../shared/contract.ts';
import type { Input, Snapshot } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import { readFileState } from '../storage/snapshots.ts';
import type { Snapshots } from '../storage/snapshots.ts';
import { documentMime, inspectOfficeZip } from '../shared/office-format.ts';
import { docxFormatPlanSchema, formatDocxBytes, inspectDocxBytes, verifyDocxBytes } from './docx-editor.ts';
import type { DocumentRead } from './document-reader.ts';
import { editPptxBytes, exportPptxBytes, inspectPptxBytes, pptxEditPlanSchema, pptxExportSpecSchema } from './pptx-tools.ts';
import { parseSpreadsheetBytesSafe } from './spreadsheet-reader.ts';
import type { SpreadsheetRead } from './spreadsheet-reader.ts';
import { inspectSpreadsheetBytes, spreadsheetUpdateSchema, updateSpreadsheetBytes } from './xlsx-editor.ts';

const maxOfficeBytes = 20 * 1024 * 1024;
const path = z.string().min(1).max(4096);
const title = z.string().trim().min(1).max(256);
const columns = z.array(title).min(1).max(256).refine(values => new Set(values).size === values.length);
const cell = z.union([z.string().max(32_767), z.number(), z.boolean(), z.null()]);
const sectionTable = z.object({ columns, rows: z.array(z.array(cell).max(256)).max(2_000) });
const withinPreviewLimit = (input: object) => Buffer.byteLength(JSON.stringify(input)) <= 1_000_000;

export const officeInputs = {
  office_read_spreadsheet: z.object({ path, sheet: title.optional(), maxRows: z.number().int().min(1).max(1_000).optional() }),
  office_read_document: z.object({ path, maxChars: z.number().int().min(1).max(100_000).optional() }),
  office_export_spreadsheet: z.object({
    path, sheets: z.array(z.object({
      name: title, columns, rows: z.array(z.record(z.string(), cell)).max(10_000),
    })).min(1).max(32),
  }),
  office_export_word: z.object({
    path, title, sections: z.array(z.object({
      heading: title.optional(), paragraphs: z.array(z.string().max(32_767)).max(200).optional(), table: sectionTable.optional(),
    })).min(1).max(100),
  }),
  office_inspect_docx: z.object({
    path,
    maxSampleParagraphs: z.number().int().min(10).max(200).optional(),
  }),
  office_format_docx: z.object({
    sourcePath: path,
    outputPath: path,
    overwriteSource: z.boolean().optional(),
    plan: docxFormatPlanSchema,
    renderPreview: z.boolean().optional(),
  }),
  office_verify_docx: z.object({
    originalPath: path,
    modifiedPath: path,
    renderPreview: z.boolean().optional(),
  }),
  office_inspect_pptx: z.object({ path }),
  office_edit_pptx: z.object({
    sourcePath: path,
    outputPath: path,
    overwriteSource: z.boolean().optional(),
    plan: pptxEditPlanSchema,
  }),
  office_export_pptx: pptxExportSpecSchema.extend({ path }),
  office_inspect_spreadsheet: z.object({ path }),
  office_update_spreadsheet: z.object({
    sourcePath: path,
    outputPath: path,
    overwriteSource: z.boolean().optional(),
    plan: spreadsheetUpdateSchema,
  }),
  emit_table_preview: tablePreviewSchema.refine(withinPreviewLimit, '预览数据过大'),
  emit_review_checklist: reviewChecklistSchema.refine(withinPreviewLimit, '评审清单数据过大'),
};

type Sheet = { name: string; columns: string[]; rows: Iterable<Record<string, unknown>> };
type Section = z.infer<typeof officeInputs.office_export_word>['sections'][number];
type PreviewCell = z.infer<typeof cell>;
type ExportContext = {
  snapshots: Snapshots;
  sessionId: string;
  turnId: string;
  onSnapshot?: (snapshot: Snapshot) => void;
  beforeSave?: () => void;
  signal?: AbortSignal;
  worktreeRoot?: string;
  scratchDir?: string;
};

export function isOfficeFile(path: string) {
  return ['.xlsx', '.csv', '.docx', '.pptx', '.pdf'].includes(extname(path).toLowerCase());
}

function sameResolvedPath(a: string, b: string): boolean {
  const na = resolve(a).replaceAll('\\', '/');
  const nb = resolve(b).replaceAll('\\', '/');
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function resolveExistingOfficePath(
  root: string | null,
  inputPath: string,
  protectedHome: string,
  expectedExts: readonly string[],
  worktreeRoot?: string,
): string {
  const base = root ?? hostHomeDirectory();
  const { target: file } = resolveHostPath(base, inputPath, {
    protectedHome,
    worktreeRoot,
    ...(root ? {} : { allowOutside: true }),
  });
  const ext = extname(file).toLowerCase();
  if (!expectedExts.includes(ext)) {
    throw new ApiError(40001, `仅支持 ${expectedExts.join(' / ')} 文件`);
  }
  return file;
}

function saveOfficeOutput(
  root: string | null,
  outputPath: string,
  extension: string,
  bytes: Buffer,
  context: ExportContext,
  options: { sourceFile?: string; overwriteSource?: boolean } = {},
) {
  context.signal?.throwIfAborted();
  if (extname(outputPath).toLowerCase() !== extension) {
    throw new ApiError(40001, '输出路径必须以 ' + extension + ' 结尾');
  }
  if (!root && !isAbsolute(outputPath) && isPortablePathSegment(outputPath)) {
    return saveExport(null, outputPath, bytes, context);
  }
  const base = root ?? hostHomeDirectory();
  const target = resolveHostPath(base, outputPath, {
    allowMissing: true,
    protectedHome: context.snapshots.home,
    worktreeRoot: context.worktreeRoot,
    ...(root ? {} : { allowOutside: true }),
  }).target;
  if (options.sourceFile && !options.overwriteSource && sameResolvedPath(options.sourceFile, target)) {
    throw new ApiError(40901, '默认禁止覆盖原文件，请将 outputPath 设为新文件名（如 xxx-排版版' + extension + '），或显式传入 overwriteSource: true');
  }
  if (root) {
    return saveExport(root, relative(root, target), bytes, context);
  }
  // 个人空间指定外部绝对路径时直接写入并记录快照（已通过外层 L2 审批与受保护路径校验）。
  context.beforeSave?.();
  if (bytes.length > maxOfficeBytes) throw new ApiError(40001, '导出文件超过大小限制');
  const snapshot = context.snapshots.write(context.sessionId, context.turnId, null, target, bytes, undefined, false, undefined, { personalExport: false });
  if (snapshot.id) context.onSnapshot?.(snapshot);
  return { filePath: target, bytes: bytes.length };
}

export async function inspectDocx(
  root: string | null,
  protectedHome: string,
  input: z.infer<typeof officeInputs.office_inspect_docx>,
  worktreeRoot?: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const file = resolveExistingOfficePath(root, input.path, protectedHome, ['.docx'], worktreeRoot);
  const state = readFileState(file, maxOfficeBytes);
  if (!state) throw new ApiError(40401, 'Word 文档不存在');
  const inspection = await inspectDocxBytes(state.bytes, { maxSampleParagraphs: input.maxSampleParagraphs });
  return { filePath: file, bytes: state.bytes.byteLength, ...inspection };
}

export async function formatDocx(
  root: string | null,
  input: z.infer<typeof officeInputs.office_format_docx>,
  context: ExportContext,
) {
  context.signal?.throwIfAborted();
  const sourceFile = resolveExistingOfficePath(root, input.sourcePath, context.snapshots.home, ['.docx'], context.worktreeRoot);
  const state = readFileState(sourceFile, maxOfficeBytes);
  if (!state) throw new ApiError(40401, '源 Word 文档不存在');
  const formatted = await formatDocxBytes(state.bytes, input.plan);
  // 严格先执行内容与结构保真校验，未通过时绝不落盘、绝不创建快照、绝不标记成功。
  const preWriteFidelity = await verifyDocxBytes(state.bytes, formatted.bytes, {
    renderPreview: false,
    signal: context.signal,
  });
  if (!preWriteFidelity.passed) {
    const reasons: string[] = [];
    if (!preWriteFidelity.openable) reasons.push('输出文档无法打开');
    if (!preWriteFidelity.xmlValid) reasons.push('XML 良构校验失败');
    if (!preWriteFidelity.mammothReadable) reasons.push('mammoth 无法读取');
    if (!preWriteFidelity.textIdentical) reasons.push('正文文本发生变化');
    if (!preWriteFidelity.tablesIdentical) reasons.push('表格数据发生变化');
    if (!preWriteFidelity.mediaIdentical) reasons.push('媒体文件发生变化');
    if (!preWriteFidelity.mediaRefOrderIdentical) reasons.push('图片引用关系或顺序发生变化');
    if (!preWriteFidelity.structureIdentical) reasons.push('文档块结构顺序或嵌套内容发生变化');
    if (!preWriteFidelity.hyperlinkBindingsIdentical) reasons.push('超链接目标绑定发生变化');
    if (!preWriteFidelity.partsIdentical) reasons.push('页眉/页脚/脚注/批注/超链接部件发生变化');
    throw new ApiError(50001, `排版后保真校验未通过，已中止写入新文件：${reasons.join('；') || '未知差异'}`);
  }
  const saved = saveOfficeOutput(root, input.outputPath, '.docx', formatted.bytes, context, {
    sourceFile,
    overwriteSource: input.overwriteSource,
  });
  const fidelity = input.renderPreview
    ? await verifyDocxBytes(state.bytes, formatted.bytes, {
      renderPreview: true,
      signal: context.signal,
      scratchDir: context.scratchDir,
    })
    : preWriteFidelity;
  return {
    sourcePath: sourceFile,
    filePath: saved.filePath,
    bytes: saved.bytes,
    changes: formatted.changes,
    fidelity,
  };
}

export async function verifyDocx(
  root: string | null,
  protectedHome: string,
  input: z.infer<typeof officeInputs.office_verify_docx>,
  worktreeRoot?: string,
  signal?: AbortSignal,
  scratchDir?: string,
) {
  signal?.throwIfAborted();
  const origFile = resolveExistingOfficePath(root, input.originalPath, protectedHome, ['.docx'], worktreeRoot);
  const modFile = resolveExistingOfficePath(root, input.modifiedPath, protectedHome, ['.docx'], worktreeRoot);
  const origState = readFileState(origFile, maxOfficeBytes);
  const modState = readFileState(modFile, maxOfficeBytes);
  if (!origState) throw new ApiError(40401, '原 Word 文档不存在');
  if (!modState) throw new ApiError(40401, '目标 Word 文档不存在');
  const report = await verifyDocxBytes(origState.bytes, modState.bytes, {
    renderPreview: input.renderPreview,
    signal,
    scratchDir,
  });
  return { originalPath: origFile, modifiedPath: modFile, ...report };
}

export async function inspectPptx(
  root: string | null,
  protectedHome: string,
  input: z.infer<typeof officeInputs.office_inspect_pptx>,
  worktreeRoot?: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const file = resolveExistingOfficePath(root, input.path, protectedHome, ['.pptx'], worktreeRoot);
  const state = readFileState(file, maxOfficeBytes);
  if (!state) throw new ApiError(40401, 'PPTX 文件不存在');
  return { filePath: file, bytes: state.bytes.byteLength, ...(await inspectPptxBytes(state.bytes)) };
}

export async function editPptx(
  root: string | null,
  input: z.infer<typeof officeInputs.office_edit_pptx>,
  context: ExportContext,
) {
  context.signal?.throwIfAborted();
  const sourceFile = resolveExistingOfficePath(root, input.sourcePath, context.snapshots.home, ['.pptx'], context.worktreeRoot);
  const state = readFileState(sourceFile, maxOfficeBytes);
  if (!state) throw new ApiError(40401, '源 PPTX 文件不存在');
  const edited = await editPptxBytes(state.bytes, input.plan);
  const saved = saveOfficeOutput(root, input.outputPath, '.pptx', edited.bytes, context, {
    sourceFile,
    overwriteSource: input.overwriteSource,
  });
  return {
    sourcePath: sourceFile,
    filePath: saved.filePath,
    bytes: saved.bytes,
    changes: edited.changes,
    limitations: edited.limitations,
    visualStatus: 'not_rendered' as const,
    visualMessage: '结构与 XML 校验通过、视觉排版尚未验收（未执行 PowerPoint / LibreOffice 渲染）',
  };
}

export async function exportPptx(
  root: string | null,
  input: z.infer<typeof officeInputs.office_export_pptx>,
  context: ExportContext,
) {
  context.signal?.throwIfAborted();
  const { path: outPath, ...spec } = input;
  const bytes = await exportPptxBytes(spec);
  return saveOfficeOutput(root, outPath, '.pptx', bytes, context);
}

export async function inspectSpreadsheet(
  root: string | null,
  protectedHome: string,
  input: z.infer<typeof officeInputs.office_inspect_spreadsheet>,
  worktreeRoot?: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const file = resolveExistingOfficePath(root, input.path, protectedHome, ['.xlsx'], worktreeRoot);
  const state = readFileState(file, maxOfficeBytes);
  if (!state) throw new ApiError(40401, 'Excel 工作簿不存在');
  return { filePath: file, bytes: state.bytes.byteLength, ...(await inspectSpreadsheetBytes(state.bytes)) };
}

export async function updateSpreadsheet(
  root: string | null,
  input: z.infer<typeof officeInputs.office_update_spreadsheet>,
  context: ExportContext,
) {
  context.signal?.throwIfAborted();
  const sourceFile = resolveExistingOfficePath(root, input.sourcePath, context.snapshots.home, ['.xlsx'], context.worktreeRoot);
  const state = readFileState(sourceFile, maxOfficeBytes);
  if (!state) throw new ApiError(40401, '源 Excel 工作簿不存在');
  const updated = await updateSpreadsheetBytes(state.bytes, input.plan);
  const saved = saveOfficeOutput(root, input.outputPath, '.xlsx', updated.bytes, context, {
    sourceFile,
    overwriteSource: input.overwriteSource,
  });
  return {
    sourcePath: sourceFile,
    filePath: saved.filePath,
    bytes: saved.bytes,
    changes: updated.changes,
    integrity: updated.integrity,
  };
}

export async function readSpreadsheet(root: string | null, protectedHome: string,
  input: z.infer<typeof officeInputs.office_read_spreadsheet>, worktreeRoot?: string, signal?: AbortSignal) {
  const { path, sheet, maxRows = 50 } = input;
  const { target: file } = resolveHostPath(root, path, { protectedHome, worktreeRoot });
  const extension = extname(file).toLowerCase();
  if (extension !== '.xlsx' && extension !== '.csv') throw new ApiError(40001, '仅支持 .xlsx 和 .csv 表格');
  const state = readFileState(file, maxOfficeBytes);
  if (!state) throw new ApiError(40401, '表格文件不存在');
  return readSpreadsheetBytes(state.bytes, extension, sheet, maxRows, signal);
}

const spreadsheetWorkers = new Set<Worker>();
const spreadsheetWorkerTimeoutMs = 8_000;

function parseInSpreadsheetWorker(
  bytes: Uint8Array, extension: '.xlsx', sheet: string | undefined, maxRows: number, signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (spreadsheetWorkers.size >= 2) {
    return Promise.reject(new ApiError(40001, '其他表格正在解析，请稍后重试'));
  }
  // Uint8Array.from 总是分配独立的可转移 ArrayBuffer；Buffer.from 在小尺寸时可能落在
  // Node 的共享内存池里，其底层 ArrayBuffer 不能放入 transferList。
  const copy = Uint8Array.from(bytes);
  const url = new URL(import.meta.url.endsWith('.ts')
    ? '../runtime/office-spreadsheet-worker.ts'
    : '../runtime/office-spreadsheet-worker.js', import.meta.url);
  return new Promise<SpreadsheetRead>((resolve, reject) => {
    const worker = new Worker(url, {
      workerData: { bytes: copy, extension, sheet, maxRows }, transferList: [copy.buffer as ArrayBuffer],
      resourceLimits: { maxOldGenerationSizeMb: 192, stackSizeMb: 16 },
    });
    spreadsheetWorkers.add(worker);
    let settled = false;
    const finish = (error?: Error, value?: SpreadsheetRead) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      spreadsheetWorkers.delete(worker);
      void worker.terminate();
      if (error) reject(error);
      else resolve(value!);
    };
    const aborted = () => finish(new ApiError(40901, '表格读取已取消'));
    const timer = setTimeout(() => finish(new ApiError(40001, '表格解析超时，已停止读取')), spreadsheetWorkerTimeoutMs);
    signal?.addEventListener('abort', aborted, { once: true });
    worker.once('message', message => {
      if (message?.ok) finish(undefined, message.value);
      else {
        const rawCode = Number(message?.code);
        const code = ([40001, 40100, 40301, 40302, 40401, 40901, 40902, 50001, 50201] as number[])
          .includes(rawCode) ? rawCode as ConstructorParameters<typeof ApiError>[0] : 40001;
        finish(new ApiError(code,
          typeof message?.message === 'string' ? message.message : '无法读取表格'));
      }
    });
    worker.once('error', () => finish(new ApiError(40001, '无法读取表格，可能已损坏、加密或过于复杂')));
    worker.once('exit', code => {
      if (!settled && code !== 0) finish(new ApiError(40001, '表格解析进程异常退出'));
      else if (!settled) finish(new ApiError(40001, '表格解析未返回结果'));
    });
  });
}

export async function readSpreadsheetBytes(
  bytes: Uint8Array, extension: '.xlsx' | '.csv', sheet?: string, maxRows = 50, signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (bytes.byteLength > maxOfficeBytes) throw new ApiError(40001, '表格文件超过 20 MiB 上限');
  if (extension === '.csv') return parseSpreadsheetBytesSafe(bytes, extension, sheet, maxRows, signal);
  try {
    const inspection = inspectOfficeZip(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      maxExpandedBytes: 64 * 1024 * 1024, maxEntries: 5_000, maxEntryBytes: 32 * 1024 * 1024,
    });
    if (inspection.mime !== documentMime.xlsx) throw new ApiError(40001, 'Excel 文件格式无效');
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(40001, 'Excel 归档结构无效或声明规模超过安全上限');
  }
  return parseInSpreadsheetWorker(bytes, extension, sheet, maxRows, signal);
}

export async function readDocument(root: string | null, protectedHome: string,
  { path, maxChars = 24_000 }: z.infer<typeof officeInputs.office_read_document>, signal?: AbortSignal, worktreeRoot?: string) {
  signal?.throwIfAborted();
  const { target: file } = resolveHostPath(root, path, { protectedHome, worktreeRoot });
  const extension = extname(file).toLowerCase();
  if (extension !== '.docx' && extension !== '.pdf') throw new ApiError(40001, '仅支持 .docx 和 .pdf 文档');
  const state = readFileState(file, maxOfficeBytes);
  if (!state) throw new ApiError(40401, '文档文件不存在');
  return readDocumentBytes(state.bytes, extension, maxChars, signal);
}

const documentWorkers = new Set<Worker>();
const documentWorkerTimeoutMs = 12_000;

function parseInDocumentWorker(
  bytes: Uint8Array, extension: '.docx' | '.pdf', maxChars: number, signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (documentWorkers.size >= 2) {
    return Promise.reject(new ApiError(40001, '其他文档正在解析，请稍后重试'));
  }
  // Uint8Array.from 总是分配独立的可转移 ArrayBuffer，避免共享内存池无法转移。
  const copy = Uint8Array.from(bytes);
  const url = new URL(import.meta.url.endsWith('.ts')
    ? '../runtime/office-document-worker.ts'
    : '../runtime/office-document-worker.js', import.meta.url);
  return new Promise<DocumentRead>((resolve, reject) => {
    const worker = new Worker(url, {
      workerData: { bytes: copy, extension, maxChars }, transferList: [copy.buffer as ArrayBuffer],
      resourceLimits: { maxOldGenerationSizeMb: 192, stackSizeMb: 16 },
    });
    documentWorkers.add(worker);
    let settled = false;
    const finish = (error?: Error, value?: DocumentRead) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      documentWorkers.delete(worker);
      void worker.terminate();
      if (error) reject(error);
      else resolve(value!);
    };
    const aborted = () => finish(new ApiError(40901, '文档读取已取消'));
    const timer = setTimeout(() => finish(new ApiError(40001, '文档解析超时，已停止读取')), documentWorkerTimeoutMs);
    signal?.addEventListener('abort', aborted, { once: true });
    worker.once('message', message => {
      if (message?.ok) finish(undefined, message.value);
      else {
        const rawCode = Number(message?.code);
        const code = ([40001, 40100, 40301, 40302, 40401, 40901, 40902, 50001, 50201] as number[])
          .includes(rawCode) ? rawCode as ConstructorParameters<typeof ApiError>[0] : 40001;
        finish(new ApiError(code,
          typeof message?.message === 'string' ? message.message : '无法读取文档，请检查文件格式或是否加密'));
      }
    });
    worker.once('error', () => finish(new ApiError(40001, '无法读取文档，可能已损坏、加密或过于复杂')));
    worker.once('exit', code => {
      if (!settled && code !== 0) finish(new ApiError(40001, '文档解析进程异常退出'));
      else if (!settled) finish(new ApiError(40001, '文档解析未返回结果'));
    });
  });
}

export async function readDocumentBytes(bytes: Buffer, extension: '.docx' | '.pdf', maxChars: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (bytes.byteLength > maxOfficeBytes) throw new ApiError(40001, '文档文件超过 20 MiB 上限');
  if (extension === '.docx') {
    try {
      const inspection = inspectOfficeZip(bytes, {
        maxExpandedBytes: 64 * 1024 * 1024, maxEntries: 5_000, maxEntryBytes: 32 * 1024 * 1024,
      });
      if (inspection.mime !== documentMime.docx) throw new ApiError(40001, 'Word 文件格式无效');
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(40001, 'Word 归档结构无效或声明规模超过安全上限');
    }
  }
  return parseInDocumentWorker(bytes, extension, maxChars, signal);
}

function cellText(value: unknown) {
  return (typeof value === 'string' ? value : JSON.stringify(value) ?? '').slice(0, 32_767);
}

async function makeExcel(sheets: Sheet[], signal?: AbortSignal) {
  // 保留最终压缩文件供快照和原子写入使用，不保留工作表对象或全局字符串表。
  const chunks: Buffer[] = [];
  let bytes = 0;
  const stream = new Writable({
    write(chunk: Buffer, _, done) {
      bytes += chunk.length;
      if (bytes <= maxOfficeBytes) chunks.push(chunk);
      done();
    },
  });
  const check = () => {
    signal?.throwIfAborted();
    if (bytes > maxOfficeBytes) throw new ApiError(40001, '导出文件超过大小限制');
  };
  check();
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream, useStyles: true, useSharedStrings: false });
  const used = new Set<string>();
  for (const { name, columns, rows } of sheets) {
    const base = name.replace(/[\\/*?:[\]]/gu, ' ').trim().replace(/^'+|'+$/gu, '').slice(0, 31).replace(/'+$/u, '') || '表格';
    let sheetName = base.toLowerCase() === 'history' ? base + ' 1' : base;
    for (let index = 2; used.has(sheetName.toLowerCase()); index++) {
      const suffix = ' ' + index;
      sheetName = base.slice(0, 31 - suffix.length) + suffix;
    }
    used.add(sheetName.toLowerCase());
    const sheet = workbook.addWorksheet(sheetName, { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = columns.map(header => ({ header, width: Math.min(48, Math.max(14, header.length * 2 + 4)) }));
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF28445E' } };
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
    sheet.getRow(1).commit();
    let pending = 0;
    for (const row of rows) {
      sheet.addRow(columns.map(column => {
        const value = Object.hasOwn(row, column) ? row[column] : null;
        pending += 40;
        if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
        const text = cellText(value);
        pending += text.length;
        return text;
      })).commit();
      if (pending >= 128 * 1024) {
        // 让 ZIP 压缩及取消请求有机会执行。
        await setImmediate();
        check();
        pending = 0;
      }
    }
    sheet.commit();
  }
  await workbook.commit();
  check();
  return Buffer.concat(chunks, bytes);
}

function wordTable({ columns, rows }: NonNullable<Section['table']>) {
  const tableRow = (values: PreviewCell[], header = false) => new TableRow({
    tableHeader: header,
    children: columns.map((_, index) => new TableCell({
      ...(header ? { shading: { fill: 'E7EEF6' } } : {}),
      children: [new Paragraph({ children: [new TextRun({ text: String(values[index] ?? ''), bold: header })] })],
    })),
  });
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: [tableRow(columns, true), ...rows.map(row => tableRow(row))],
  });
}

function makeWord(title: string, sections: Section[]) {
  const children: (Paragraph | Table)[] = [
    new Paragraph({ text: title, heading: HeadingLevel.TITLE, alignment: AlignmentType.CENTER }),
  ];
  for (const section of sections) {
    if (section.heading) children.push(new Paragraph({ text: section.heading, heading: HeadingLevel.HEADING_1 }));
    for (const text of section.paragraphs ?? []) {
      for (const line of text.split(/\r\n|\r|\n/u)) children.push(new Paragraph({ text: line, spacing: { after: 100 } }));
    }
    if (section.table) children.push(wordTable(section.table));
  }
  return Packer.toBuffer(new Document({ title, sections: [{ children }] }));
}

export function officeExportName(title: string, extension: string, fileName?: string) {
  if (fileName !== undefined && !isPortablePathSegment(fileName)) throw new ApiError(40301, '导出文件名不能包含路径或保留字符');
  const base = title.replace(/[\\/<>:"|?*\x00-\x1f]/gu, ' ').trim().slice(0, 80).replace(/[. ]+$/u, '');
  const name = fileName ?? (isPortablePathSegment(base) ? base : '报告');
  const fullName = name.toLowerCase().endsWith(extension) ? name : name + extension;
  if (Buffer.byteLength(fullName) > 255) throw new ApiError(40001, '导出文件名过长');
  return fullName;
}

function saveExport(rootPath: string | null, path: string, bytes: Buffer, context: ExportContext) {
  context.signal?.throwIfAborted();
  context.beforeSave?.();
  if (bytes.length > maxOfficeBytes) throw new ApiError(40001, '导出文件超过大小限制');
  const { snapshots, sessionId, turnId, onSnapshot } = context;
  if (rootPath) {
    const filePath = resolveHostPath(rootPath, path, { allowMissing: true, protectedHome: snapshots.home, worktreeRoot: context.worktreeRoot }).target;
    const snapshot = snapshots.write(sessionId, turnId, rootPath, path, bytes, undefined, false, context.worktreeRoot);
    if (snapshot.id) onSnapshot?.(snapshot);
    return { filePath, bytes: bytes.length };
  }
  const folder = workspacePath(snapshots.home, join('exports', sessionId), true);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const filePath = workspacePath(folder, path, true);
  const snapshot = snapshots.write(sessionId, turnId, null, filePath, bytes, undefined, false, undefined, { personalExport: true });
  if (snapshot.id) onSnapshot?.(snapshot);
  return { filePath, bytes: bytes.length };
}

export async function exportExcelToWorkspace(rootPath: string | null, payload: Omit<Input<'exportExcel'>, 'rows'> & Pick<Sheet, 'rows'>, context: ExportContext) {
  const name = officeExportName(payload.title, '.xlsx', payload.fileName);
  const bytes = await makeExcel([{ ...payload, name: payload.title }], context.signal);
  return saveExport(rootPath, name, bytes, context);
}

export async function exportWordToWorkspace(rootPath: string | null, payload: Input<'exportWord'>, context: ExportContext) {
  const name = officeExportName(payload.title, '.docx', payload.fileName);
  const bytes = await makeWord(payload.title, [{
    paragraphs: [payload.summary],
    table: { columns: ['级别', '复核事项', '完成状态'], rows: payload.items.map(item => [item.level, item.text, item.done ? '已完成' : '待完成']) },
  }]);
  return saveExport(rootPath, name, bytes, context);
}

function officePath(root: string, input: string, extension: string, context: ExportContext) {
  if (extname(input).toLowerCase() !== extension) throw new ApiError(40001, '导出路径必须以 ' + extension + ' 结尾');
  return resolveHostPath(root, input, { allowMissing: true, protectedHome: context.snapshots.home, worktreeRoot: context.worktreeRoot }).target;
}

function personalOfficePath(input: string, extension: string) {
  if (extname(input).toLowerCase() !== extension) throw new ApiError(40001, '导出路径必须以 ' + extension + ' 结尾');
  if (!isPortablePathSegment(input)) throw new ApiError(40301, '个人空间导出文件只能填写文件名');
  return input;
}

export async function exportSpreadsheet(root: string | null, input: z.infer<typeof officeInputs.office_export_spreadsheet>, context: ExportContext) {
  if (!root) {
    return saveExport(null, personalOfficePath(input.path, '.xlsx'), await makeExcel(input.sheets, context.signal), context);
  }
  const file = officePath(root, input.path, '.xlsx', context);
  return saveExport(root, relative(root, file), await makeExcel(input.sheets, context.signal), context);
}

export async function exportWord(root: string | null, input: z.infer<typeof officeInputs.office_export_word>, context: ExportContext) {
  if (!root) {
    return saveExport(null, personalOfficePath(input.path, '.docx'), await makeWord(input.title, input.sections), context);
  }
  const file = officePath(root, input.path, '.docx', context);
  return saveExport(root, relative(root, file), await makeWord(input.title, input.sections), context);
}
