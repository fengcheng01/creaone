import ExcelJS from 'exceljs';
import { z } from 'zod';
import { ApiError } from '../shared/errors.ts';
import { documentMime, inspectOfficeZip } from '../shared/office-format.ts';

/**
 * Excel（.xlsx）结构检查与保真增量更新工具：
 * 1. inspectSpreadsheetBytes：读取工作表维度、合并单元格、公式数量/样例、数据校验、条件格式、数字格式、公式错误与空值统计；
 * 2. updateSpreadsheetBytes：保真读取已有工作簿，增量更新单元格/区域（值或公式）、追加分析汇总表或调整表头/数字格式，
 *    保留原有工作表引用、未修改公式、合并单元格、数据校验与条件格式。
 */

const maxExpandedBytes = 64 * 1024 * 1024;
const maxEntries = 5_000;
const maxEntryBytes = 32 * 1024 * 1024;
const formulaErrors = new Set(['#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#N/A', '#NUM!', '#NULL!']);

export interface SpreadsheetSheetInspection {
  name: string;
  rowCount: number;
  columnCount: number;
  mergedCells: string[];
  formulaCount: number;
  formulaSamples: Array<{ address: string; formula: string }>;
  errorCells: Array<{ address: string; error: string }>;
  emptyCellsInUsedRange: number;
  dataValidationCount: number;
  conditionalFormattingCount: number;
  numberFormatsSample: Array<{ address: string; format: string }>;
  headerPreview: string[];
  frozenPane: boolean;
}

export interface SpreadsheetWorkbookInspection {
  sheets: SpreadsheetSheetInspection[];
  totalFormulas: number;
  totalErrors: number;
  totalMergedRanges: number;
}

const cellScalarSchema = z.union([z.string().max(32_767), z.number(), z.boolean(), z.null()]);
export const spreadsheetUpdateSchema = z.object({
  cellUpdates: z.array(z.object({
    sheet: z.string().trim().min(1).max(31),
    cell: z.string().regex(/^[A-Z]{1,3}[1-9]\d{0,6}$/u),
    value: cellScalarSchema.optional(),
    formula: z.string().trim().min(1).max(4096).optional(),
    numFmt: z.string().trim().min(1).max(64).optional(),
  }).strict().refine(u => u.value !== undefined || u.formula !== undefined || u.numFmt !== undefined,
    '单元格更新至少提供 value、formula 或 numFmt 之一')).max(2_000).optional(),
  addSheets: z.array(z.object({
    name: z.string().trim().min(1).max(31),
    columns: z.array(z.string().trim().min(1).max(128)).min(1).max(128),
    rows: z.array(z.array(cellScalarSchema).max(128)).max(10_000),
  }).strict()).max(16).optional(),
  formatSheets: z.array(z.object({
    sheet: z.string().trim().min(1).max(31),
    freezeHeaderRow: z.boolean().optional(),
    autoFilter: z.boolean().optional(),
    headerFill: z.string().regex(/^[0-9A-Fa-f]{6}$/u).optional(),
    headerBold: z.boolean().optional(),
    columnWidths: z.record(z.string().regex(/^[A-Z]{1,3}$/u), z.number().min(4).max(100)).optional(),
    columnNumFmt: z.record(z.string().regex(/^[A-Z]{1,3}$/u), z.string().min(1).max(64)).optional(),
  }).strict()).max(32).optional(),
}).strict();

export type SpreadsheetUpdatePlan = z.infer<typeof spreadsheetUpdateSchema>;

function assertValidXlsxZip(bytes: Buffer) {
  try {
    const info = inspectOfficeZip(bytes, { maxExpandedBytes, maxEntries, maxEntryBytes });
    if (info.mime !== documentMime.xlsx) throw new ApiError(40001, 'Excel 文件格式无效');
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(40001, 'Excel 归档结构无效或声明规模超过安全上限');
  }
}

async function loadWorkbook(bytes: Buffer): Promise<ExcelJS.Workbook> {
  assertValidXlsxZip(bytes);
  const workbook = new ExcelJS.Workbook();
  // eslint 无需任何禁用，直接通过 ArrayBuffer 视图喂给 exceljs。
  const streamBuf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  await workbook.xlsx.load(streamBuf as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
  return workbook;
}

/** 深度检查已有 .xlsx 工作簿结构（公式、错误值、合并单元格、校验与条件格式）。 */
export async function inspectSpreadsheetBytes(bytes: Buffer): Promise<SpreadsheetWorkbookInspection> {
  const workbook = await loadWorkbook(bytes);
  const sheets: SpreadsheetSheetInspection[] = [];
  let totalFormulas = 0;
  let totalErrors = 0;
  let totalMergedRanges = 0;

  workbook.eachSheet(sheet => {
    const merges = [...(sheet.model.merges ?? [])];
    const formulaSamples: Array<{ address: string; formula: string }> = [];
    const errorCells: Array<{ address: string; error: string }> = [];
    const numberFormatsSample: Array<{ address: string; format: string }> = [];
    const seenFormats = new Set<string>();
    let formulaCount = 0;
    let emptyCellsInUsedRange = 0;

    const maxRow = Math.min(sheet.rowCount, 5_000);
    const maxCol = Math.min(sheet.columnCount, 128);
    const headerPreview: string[] = [];
    if (maxRow >= 1) {
      const firstRow = sheet.getRow(1);
      for (let c = 1; c <= Math.min(maxCol, 20); c++) {
        const val = firstRow.getCell(c).value;
        headerPreview.push(val == null ? '' : String(val).slice(0, 32));
      }
    }

    for (let r = 1; r <= maxRow; r++) {
      const row = sheet.getRow(r);
      for (let c = 1; c <= maxCol; c++) {
        const cell = row.getCell(c);
        const value = cell.value;
        if (value == null || value === '') {
          emptyCellsInUsedRange++;
          continue;
        }
        if (cell.numFmt && cell.numFmt !== 'General' && !seenFormats.has(cell.numFmt) && numberFormatsSample.length < 12) {
          seenFormats.add(cell.numFmt);
          numberFormatsSample.push({ address: cell.address, format: cell.numFmt });
        }
        if (typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) {
          formulaCount++;
          const expr = 'formula' in value && value.formula ? value.formula : ('sharedFormula' in value ? String(value.sharedFormula) : '');
          if (formulaSamples.length < 15 && expr) formulaSamples.push({ address: cell.address, formula: '=' + expr });
          if ('result' in value && value.result && typeof value.result === 'object' && 'error' in value.result) {
            errorCells.push({ address: cell.address, error: String(value.result.error) });
          }
        } else if (typeof value === 'object' && 'error' in value) {
          errorCells.push({ address: cell.address, error: String(value.error) });
        } else if (typeof value === 'string' && formulaErrors.has(value.trim())) {
          errorCells.push({ address: cell.address, error: value.trim() });
        }
      }
    }

    const validations = (sheet as unknown as { dataValidations?: { model?: Record<string, unknown> } }).dataValidations?.model ?? {};
    const condFormats = (sheet as unknown as { conditionalFormattings?: unknown[] }).conditionalFormattings ?? [];
    const frozenPane = Boolean(sheet.views?.some(view => view.state === 'frozen'));

    totalFormulas += formulaCount;
    totalErrors += errorCells.length;
    totalMergedRanges += merges.length;

    sheets.push({
      name: sheet.name,
      rowCount: sheet.rowCount,
      columnCount: sheet.columnCount,
      mergedCells: merges.slice(0, 50),
      formulaCount,
      formulaSamples,
      errorCells: errorCells.slice(0, 30),
      emptyCellsInUsedRange,
      dataValidationCount: Object.keys(validations).length,
      conditionalFormattingCount: Array.isArray(condFormats) ? condFormats.length : 0,
      numberFormatsSample,
      headerPreview,
      frozenPane,
    });
  });

  return { sheets, totalFormulas, totalErrors, totalMergedRanges };
}

function columnLettersToIndex(letters: string): number {
  let result = 0;
  for (const ch of letters.toUpperCase()) {
    result = result * 26 + (ch.charCodeAt(0) - 64);
  }
  return result;
}

/**
 * 在保留原有工作表引用、未修改公式、合并单元格、数据校验与条件格式的前提下增量更新 .xlsx。
 * 返回更新后字节与完整性核对摘要。
 */
export async function updateSpreadsheetBytes(
  originalBytes: Buffer,
  rawPlan: SpreadsheetUpdatePlan,
): Promise<{
  bytes: Buffer;
  changes: {
    cellsUpdated: number;
    sheetsAdded: number;
    sheetsFormatted: number;
  };
  integrity: {
    originalFormulas: number;
    remainingFormulas: number;
    originalMerges: number;
    remainingMerges: number;
    preservedExistingSheets: boolean;
    errorCount: number;
  };
}> {
  const plan = spreadsheetUpdateSchema.parse(rawPlan);
  const beforeInfo = await inspectSpreadsheetBytes(originalBytes);
  const workbook = await loadWorkbook(originalBytes);
  const originalSheetNames = workbook.worksheets.map(s => s.name);

  let cellsUpdated = 0;
  let sheetsAdded = 0;
  let sheetsFormatted = 0;

  for (const update of plan.cellUpdates ?? []) {
    const sheet = workbook.getWorksheet(update.sheet);
    if (!sheet) throw new ApiError(40401, `工作表不存在：${update.sheet}`);
    const cell = sheet.getCell(update.cell);
    if (update.formula !== undefined) {
      const expr = update.formula.startsWith('=') ? update.formula.slice(1) : update.formula;
      cell.value = { formula: expr };
    } else if (update.value !== undefined) {
      cell.value = update.value;
    }
    if (update.numFmt !== undefined) {
      cell.numFmt = update.numFmt;
    }
    cellsUpdated++;
  }

  for (const added of plan.addSheets ?? []) {
    if (workbook.getWorksheet(added.name)) {
      throw new ApiError(40901, `工作表已存在，无法重复新增：${added.name}`);
    }
    const sheet = workbook.addWorksheet(added.name, { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.addRow(added.columns);
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF28445E' } };
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: added.columns.length } };
    for (const row of added.rows) sheet.addRow(row);
    sheet.columns = added.columns.map(col => ({ width: Math.min(48, Math.max(12, col.length * 2 + 4)) }));
    sheetsAdded++;
  }

  for (const fmt of plan.formatSheets ?? []) {
    const sheet = workbook.getWorksheet(fmt.sheet);
    if (!sheet) throw new ApiError(40401, `工作表不存在：${fmt.sheet}`);
    if (fmt.freezeHeaderRow) {
      sheet.views = [{ state: 'frozen', ySplit: 1 }];
    }
    if (fmt.autoFilter && sheet.columnCount >= 1) {
      sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columnCount } };
    }
    if (fmt.headerFill || fmt.headerBold !== undefined) {
      const headerRow = sheet.getRow(1);
      headerRow.eachCell({ includeEmpty: false }, cell => {
        if (fmt.headerBold !== undefined) {
          cell.font = { ...(cell.font ?? {}), bold: fmt.headerBold, ...(fmt.headerFill ? { color: { argb: 'FFFFFFFF' } } : {}) };
        }
        if (fmt.headerFill) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF' + fmt.headerFill.toUpperCase() } };
        }
      });
    }
    for (const [colKey, width] of Object.entries(fmt.columnWidths ?? {})) {
      sheet.getColumn(columnLettersToIndex(colKey)).width = width;
    }
    for (const [colKey, numFmt] of Object.entries(fmt.columnNumFmt ?? {})) {
      const col = sheet.getColumn(columnLettersToIndex(colKey));
      col.numFmt = numFmt;
    }
    sheetsFormatted++;
  }

  const outArrayBuf = await workbook.xlsx.writeBuffer();
  const outBytes = Buffer.from(outArrayBuf);
  const afterInfo = await inspectSpreadsheetBytes(outBytes);
  const afterSheetNames = new Set(afterInfo.sheets.map(s => s.name));
  const preservedExistingSheets = originalSheetNames.every(name => afterSheetNames.has(name));

  return {
    bytes: outBytes,
    changes: { cellsUpdated, sheetsAdded, sheetsFormatted },
    integrity: {
      originalFormulas: beforeInfo.totalFormulas,
      remainingFormulas: afterInfo.totalFormulas,
      originalMerges: beforeInfo.totalMergedRanges,
      remainingMerges: afterInfo.totalMergedRanges,
      preservedExistingSheets,
      errorCount: afterInfo.totalErrors,
    },
  };
}
