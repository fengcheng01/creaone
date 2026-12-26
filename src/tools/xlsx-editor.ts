import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { z } from 'zod';
import { ApiError } from '../shared/errors.ts';
import { documentMime, inspectOfficeZip } from '../shared/office-format.ts';

/**
 * Excel（.xlsx）结构检查与保真增量更新工具：
 * 1. inspectSpreadsheetBytes：读取工作表维度、合并单元格、公式数量/样例、数据校验、条件格式、数字格式、
 *    公式错误、空值统计，以及图表/透视表/宏/外部链接等复杂部件清单；
 * 2. updateSpreadsheetBytes：保真读取已有工作簿，增量更新单元格/区域（值或公式）、追加分析汇总表或调整格式：
 *    - 若修改了数据或公式，自动执行确定性公式重算；无法安全求值的公式强制清除旧缓存 result 并标记 needs_recalc；
 *    - 强制设置 workbook.calcProperties.fullCalcOnLoad = true；
 *    - 写后通过 JSZip 校验复杂部件（图表/透视表/宏/外部链接）是否丢失，默认拒绝静默丢弃。
 */

const maxExpandedBytes = 64 * 1024 * 1024;
const maxEntries = 5_000;
const maxEntryBytes = 32 * 1024 * 1024;
const formulaErrors = new Set(['#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#N/A', '#NUM!', '#NULL!']);

export interface SpreadsheetComplexObjects {
  charts: string[];
  pivotTables: string[];
  drawings: string[];
  macros: string[];
  externalLinks: string[];
}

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
  complexObjects: SpreadsheetComplexObjects;
  limitations: string[];
}

export interface SpreadsheetFormulaRecalculation {
  status: 'no_formulas' | 'recalculated' | 'needs_recalc';
  recalculatedCount: number;
  staleClearedCount: number;
  pendingRecalcCells: Array<{ sheet: string; address: string; formula: string }>;
  fullCalcOnLoad: boolean;
  note: string;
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
  /** 默认为 false：检测到图表/透视表/宏/外部链接会在重写时丢失时拒绝落盘。 */
  allowStripComplexObjects: z.boolean().optional(),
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

async function scanComplexObjects(bytes: Buffer): Promise<SpreadsheetComplexObjects> {
  const zip = await JSZip.loadAsync(bytes);
  const names = Object.keys(zip.files).filter(name => !zip.files[name].dir).sort();
  return {
    charts: names.filter(name => /^xl\/charts\/chart\d+\.xml$/iu.test(name)),
    pivotTables: names.filter(name => /^xl\/pivotTables\/pivotTable\d+\.xml$/iu.test(name)),
    drawings: names.filter(name => /^xl\/drawings\/drawing\d+\.xml$/iu.test(name)),
    macros: names.filter(name => /^xl\/vbaProject\.bin$/iu.test(name)),
    externalLinks: names.filter(name => /^xl\/externalLinks\/externalLink\d+\.xml$/iu.test(name)),
  };
}

function complexObjectList(obj: SpreadsheetComplexObjects): string[] {
  return [...obj.charts, ...obj.pivotTables, ...obj.drawings, ...obj.macros, ...obj.externalLinks];
}

function complexLimitations(obj: SpreadsheetComplexObjects): string[] {
  const notes: string[] = [];
  if (obj.charts.length) notes.push(`包含 ${obj.charts.length} 个原生图表（ExcelJS 重写可能丢失图表对象）`);
  if (obj.pivotTables.length) notes.push(`包含 ${obj.pivotTables.length} 个数据透视表（ExcelJS 重写可能丢失透视表定义）`);
  if (obj.macros.length) notes.push(`包含宏项目 ${obj.macros.join(', ')}（不支持编辑宏）`);
  if (obj.externalLinks.length) notes.push(`包含 ${obj.externalLinks.length} 个外部工作簿链接`);
  return notes;
}

async function loadWorkbook(bytes: Buffer): Promise<ExcelJS.Workbook> {
  assertValidXlsxZip(bytes);
  const workbook = new ExcelJS.Workbook();
  const streamBuf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  await workbook.xlsx.load(streamBuf as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
  return workbook;
}

function columnLettersToIndex(letters: string): number {
  let result = 0;
  for (const ch of letters.toUpperCase()) {
    result = result * 26 + (ch.charCodeAt(0) - 64);
  }
  return result;
}

function parseCellAddress(raw: string): { col: number; row: number } | null {
  const m = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/iu.exec(raw.trim());
  if (!m) return null;
  return { col: columnLettersToIndex(m[1]), row: Number(m[2]) };
}

function resolveCellScalar(workbook: ExcelJS.Workbook, sheetName: string, row: number, col: number): { ok: true; value: string | number | boolean | null } | { ok: false } {
  const sheet = workbook.getWorksheet(sheetName);
  if (!sheet) return { ok: false };
  const raw = sheet.getRow(row).getCell(col).value;
  if (raw == null) return { ok: true, value: null };
  if (typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'string') {
    return { ok: true, value: raw };
  }
  if (raw instanceof Date) return { ok: false };
  if (typeof raw === 'object' && ('formula' in raw || 'sharedFormula' in raw)) {
    if ('result' in raw && (typeof raw.result === 'number' || typeof raw.result === 'boolean' || typeof raw.result === 'string')) {
      return { ok: true, value: raw.result };
    }
    return { ok: false };
  }
  return { ok: false };
}

/**
 * 确定性安全公式求值器（零 eval / Function）：
 * 支持单表/跨表引用、区域展开与 SUM/AVERAGE/MIN/MAX/COUNT/COUNTA/PRODUCT + 基础四则运算。
 * 遇到任何不支持函数（如 IF/VLOOKUP/INDEX/MATCH）、循环依赖或除零时返回 { ok: false }。
 */
function evaluateFormulaSafely(
  formulaText: string,
  workbook: ExcelJS.Workbook,
  defaultSheetName: string,
): { ok: true; value: number } | { ok: false } {
  const src = formulaText.startsWith('=') ? formulaText.slice(1).trim() : formulaText.trim();
  if (!src || src.length > 512) return { ok: false };
  // 若包含比较符或不支持的函数名，直接拒绝求值交由 Excel/LibreOffice 重算。
  if (/[<>=&"]/u.test(src)) return { ok: false };

  type Token =
    | { kind: 'num'; val: number }
    | { kind: 'op'; val: '+' | '-' | '*' | '/' | '(' | ')' | ',' }
    | { kind: 'fn'; val: string }
    | { kind: 'ref'; sheet: string; ref: string };

  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/u.test(ch)) { i++; continue; }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '(' || ch === ')' || ch === ',') {
      tokens.push({ kind: 'op', val: ch });
      i++;
      continue;
    }
    if (/[0-9.]/u.test(ch)) {
      let end = i;
      while (end < src.length && /[0-9.]/u.test(src[end])) end++;
      const num = Number(src.slice(i, end));
      if (!Number.isFinite(num)) return { ok: false };
      tokens.push({ kind: 'num', val: num });
      i = end;
      continue;
    }
    // 带引号跨表引用：'表名'!A1:B2 或 '表名'!A1
    if (ch === "'") {
      const close = src.indexOf("'", i + 1);
      if (close < 0 || src[close + 1] !== '!') return { ok: false };
      const sheet = src.slice(i + 1, close);
      let end = close + 2;
      while (end < src.length && /[$A-Za-z0-9:]/u.test(src[end])) end++;
      const ref = src.slice(close + 2, end);
      if (!ref) return { ok: false };
      tokens.push({ kind: 'ref', sheet, ref });
      i = end;
      continue;
    }
    if (/[A-Za-z_$]/u.test(ch)) {
      let end = i;
      while (end < src.length && /[A-Za-z0-9_$:!]/u.test(src[end])) end++;
      const word = src.slice(i, end);
      let look = end;
      while (look < src.length && /\s/u.test(src[look])) look++;
      if (src[look] === '(') {
        const fn = word.toUpperCase();
        // 严格限定纯数值聚合函数白名单；COUNTA 等非纯数值函数统一交由 Excel/LibreOffice 重算。
        if (!['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'PRODUCT'].includes(fn)) return { ok: false };
        tokens.push({ kind: 'fn', val: fn });
      } else if (word.includes('!')) {
        const bang = word.indexOf('!');
        tokens.push({ kind: 'ref', sheet: word.slice(0, bang), ref: word.slice(bang + 1) });
      } else {
        tokens.push({ kind: 'ref', sheet: defaultSheetName, ref: word });
      }
      i = end;
      continue;
    }
    return { ok: false };
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const peekOp = (ops: readonly string[]): boolean => {
    const tok = tokens[pos];
    return Boolean(tok && tok.kind === 'op' && ops.includes(tok.val));
  };
  const consume = () => tokens[pos++];
  const consumeOp = () => consume() as { kind: 'op'; val: '+' | '-' | '*' | '/' | '(' | ')' | ',' };

  const expandRangeValues = (sheet: string, ref: string): { ok: true; values: Array<string | number | boolean | null> } | { ok: false } => {
    const parts = ref.split(':');
    if (parts.length === 1) {
      const addr = parseCellAddress(parts[0]);
      if (!addr) return { ok: false };
      const cell = resolveCellScalar(workbook, sheet, addr.row, addr.col);
      return cell.ok ? { ok: true, values: [cell.value] } : { ok: false };
    }
    if (parts.length === 2) {
      const a = parseCellAddress(parts[0]);
      const b = parseCellAddress(parts[1]);
      if (!a || !b) return { ok: false };
      const r1 = Math.min(a.row, b.row);
      const r2 = Math.max(a.row, b.row);
      const c1 = Math.min(a.col, b.col);
      const c2 = Math.max(a.col, b.col);
      if ((r2 - r1 + 1) * (c2 - c1 + 1) > 10_000) return { ok: false };
      const values: Array<string | number | boolean | null> = [];
      for (let r = r1; r <= r2; r++) {
        for (let c = c1; c <= c2; c++) {
          const cell = resolveCellScalar(workbook, sheet, r, c);
          if (!cell.ok) return { ok: false };
          values.push(cell.value);
        }
      }
      return { ok: true, values };
    }
    return { ok: false };
  };

  const parseExpr = (): { ok: true; val: number } | { ok: false } => {
    let left = parseTerm();
    if (!left.ok) return left;
    while (peekOp(['+', '-'])) {
      const op = consumeOp().val;
      const right = parseTerm();
      if (!right.ok) return right;
      left = { ok: true, val: op === '+' ? left.val + right.val : left.val - right.val };
    }
    return left;
  };

  const parseTerm = (): { ok: true; val: number } | { ok: false } => {
    let left = parseUnary();
    if (!left.ok) return left;
    while (peekOp(['*', '/'])) {
      const op = consumeOp().val;
      const right = parseUnary();
      if (!right.ok) return right;
      if (op === '/' && right.val === 0) return { ok: false };
      left = { ok: true, val: op === '*' ? left.val * right.val : left.val / right.val };
    }
    return left;
  };

  const parseUnary = (): { ok: true; val: number } | { ok: false } => {
    if (peekOp(['+', '-'])) {
      const op = consumeOp().val;
      const inner = parseUnary();
      if (!inner.ok) return inner;
      return { ok: true, val: op === '-' ? -inner.val : inner.val };
    }
    return parsePrimary();
  };

  const parsePrimary = (): { ok: true; val: number } | { ok: false } => {
    const tok = peek();
    if (!tok) return { ok: false };
    if (tok.kind === 'num') {
      consume();
      return { ok: true, val: tok.val };
    }
    if (peekOp(['('])) {
      consume();
      const inner = parseExpr();
      if (!inner.ok || !peekOp([')'])) return { ok: false };
      consume();
      return inner;
    }
    if (tok.kind === 'ref') {
      consume();
      if (tok.ref.includes(':')) return { ok: false };
      const addr = parseCellAddress(tok.ref);
      if (!addr) return { ok: false };
      const cell = resolveCellScalar(workbook, tok.sheet, addr.row, addr.col);
      if (!cell.ok) return { ok: false };
      if (cell.value === null) return { ok: true, val: 0 };
      if (typeof cell.value === 'number') return { ok: true, val: cell.value };
      return { ok: false };
    }
    if (tok.kind === 'fn') {
      const fn = consume() as { kind: 'fn'; val: string };
      if (!peekOp(['('])) return { ok: false };
      consume();
      const allVals: Array<string | number | boolean | null> = [];
      if (!peekOp([')'])) {
        for (;;) {
          const argTok = peek();
          const nextTok = tokens[pos + 1];
          const isStandaloneRef = Boolean(
            argTok?.kind === 'ref' && nextTok?.kind === 'op' && (nextTok.val === ',' || nextTok.val === ')'),
          );
          if (isStandaloneRef && argTok?.kind === 'ref') {
            // 单单元格引用与区域引用统一保留 null/文本/布尔原值，避免空单元格被误当成数字 0。
            consume();
            const expanded = expandRangeValues(argTok.sheet, argTok.ref);
            if (!expanded.ok) return { ok: false };
            allVals.push(...expanded.values);
          } else {
            const exprVal = parseExpr();
            if (!exprVal.ok) return { ok: false };
            allVals.push(exprVal.val);
          }
          if (peekOp([','])) {
            consume();
            continue;
          }
          break;
        }
      }
      if (!peekOp([')'])) return { ok: false };
      consume();
      const nums = allVals.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      if (fn.val === 'SUM') return { ok: true, val: nums.reduce((a, b) => a + b, 0) };
      if (fn.val === 'AVERAGE') return nums.length ? { ok: true, val: nums.reduce((a, b) => a + b, 0) / nums.length } : { ok: false };
      if (fn.val === 'MIN') return nums.length ? { ok: true, val: Math.min(...nums) } : { ok: false };
      if (fn.val === 'MAX') return nums.length ? { ok: true, val: Math.max(...nums) } : { ok: false };
      if (fn.val === 'COUNT') return { ok: true, val: nums.length };
      if (fn.val === 'PRODUCT') return { ok: true, val: nums.reduce((a, b) => a * b, 1) };
      return { ok: false };
    }
    return { ok: false };
  };

  const result = parseExpr();
  if (!result.ok || pos !== tokens.length || !Number.isFinite(result.val)) return { ok: false };
  // 与 Excel IEEE 754 15 位有效数字口径一致：消除 0.1+0.2 噪声，绝不把极小数（如 3e-11）舍入为 0。
  return { ok: true, value: Number(result.val.toPrecision(15)) };
}

/** 深度检查已有 .xlsx 工作簿结构（公式、错误值、合并单元格、校验、条件格式与复杂部件）。 */
export async function inspectSpreadsheetBytes(bytes: Buffer): Promise<SpreadsheetWorkbookInspection> {
  const workbook = await loadWorkbook(bytes);
  const complexObjects = await scanComplexObjects(bytes);
  const limitations = complexLimitations(complexObjects);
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

  return { sheets, totalFormulas, totalErrors, totalMergedRanges, complexObjects, limitations };
}

/**
 * 在保留原有工作表引用、未修改公式、合并单元格、数据校验与条件格式的前提下增量更新 .xlsx。
 * 强制执行公式重算/旧缓存失效策略，并拦截复杂对象（图表/透视表/宏/外部链接）被静默丢失。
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
    formulaRecalculation: SpreadsheetFormulaRecalculation;
    complexObjectsPreserved: boolean;
    droppedComplexParts: string[];
  };
}> {
  const plan = spreadsheetUpdateSchema.parse(rawPlan);
  const beforeInfo = await inspectSpreadsheetBytes(originalBytes);
  const beforeComplex = complexObjectList(beforeInfo.complexObjects);
  const workbook = await loadWorkbook(originalBytes);
  const originalSheetNames = workbook.worksheets.map(s => s.name);

  let cellsUpdated = 0;
  let sheetsAdded = 0;
  let sheetsFormatted = 0;
  let dataOrFormulaMutated = false;

  for (const update of plan.cellUpdates ?? []) {
    const sheet = workbook.getWorksheet(update.sheet);
    if (!sheet) throw new ApiError(40401, `工作表不存在：${update.sheet}`);
    const cell = sheet.getCell(update.cell);
    if (update.formula !== undefined) {
      const expr = update.formula.startsWith('=') ? update.formula.slice(1) : update.formula;
      cell.value = { formula: expr };
      dataOrFormulaMutated = true;
    } else if (update.value !== undefined) {
      cell.value = update.value;
      dataOrFormulaMutated = true;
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
      sheet.getColumn(columnLettersToIndex(colKey)).numFmt = numFmt;
    }
    sheetsFormatted++;
  }

  // 公式重算与过期缓存失效：修改过数据或公式时，绝不把旧缓存值当作正确结果。
  // 同时识别普通公式、共享公式主单元格与共享公式从单元格；共享公式统一清除旧缓存交由 Excel/LibreOffice 重算。
  type FormulaEntry =
    | { kind: 'plain'; sheetName: string; cell: ExcelJS.Cell; formula: string }
    | { kind: 'shared_master'; sheetName: string; cell: ExcelJS.Cell; formula: string; ref?: string }
    | { kind: 'shared_slave'; sheetName: string; cell: ExcelJS.Cell; sharedFormula: string };
  const formulaCells: FormulaEntry[] = [];
  workbook.eachSheet(sheet => {
    sheet.eachRow({ includeEmpty: false }, row => {
      row.eachCell({ includeEmpty: false }, cell => {
        const val = cell.value;
        if (!val || typeof val !== 'object') return;
        const rec = val as { formula?: unknown; sharedFormula?: unknown; shareType?: unknown; ref?: unknown };
        if (rec.shareType === 'shared' && typeof rec.formula === 'string') {
          formulaCells.push({
            kind: 'shared_master',
            sheetName: sheet.name,
            cell,
            formula: rec.formula,
            ...(typeof rec.ref === 'string' ? { ref: rec.ref } : {}),
          });
        } else if (typeof rec.sharedFormula === 'string') {
          formulaCells.push({
            kind: 'shared_slave',
            sheetName: sheet.name,
            cell,
            sharedFormula: rec.sharedFormula,
          });
        } else if (typeof rec.formula === 'string') {
          formulaCells.push({ kind: 'plain', sheetName: sheet.name, cell, formula: rec.formula });
        }
      });
    });
  });

  let formulaRecalculation: SpreadsheetFormulaRecalculation;
  if (formulaCells.length === 0) {
    formulaRecalculation = {
      status: 'no_formulas',
      recalculatedCount: 0,
      staleClearedCount: 0,
      pendingRecalcCells: [],
      fullCalcOnLoad: false,
      note: '工作簿不包含公式单元格',
    };
  } else if (dataOrFormulaMutated) {
    // 强制 Excel / LibreOffice 打开时全量重算
    workbook.calcProperties = { ...(workbook.calcProperties ?? {}), fullCalcOnLoad: true };
    // 先清除全部公式（含共享公式主/从单元格）的旧缓存结果，防止任何未重算公式残留过期值。
    const resolved = new Set<ExcelJS.Cell>();
    for (const item of formulaCells) {
      if (item.kind === 'plain') {
        item.cell.value = { formula: item.formula };
      } else if (item.kind === 'shared_master') {
        item.cell.value = {
          formula: item.formula,
          shareType: 'shared',
          ...(item.ref ? { ref: item.ref } : {}),
        } as unknown as ExcelJS.CellValue;
      } else {
        item.cell.value = { sharedFormula: item.sharedFormula };
      }
    }
    // 仅对普通公式执行多轮确定性求值；共享公式一律交由 Excel/LibreOffice 重算。
    const plainEntries = formulaCells.filter((item): item is Extract<FormulaEntry, { kind: 'plain' }> => item.kind === 'plain');
    for (let pass = 0; pass < 8; pass++) {
      let progressed = false;
      for (const item of plainEntries) {
        if (resolved.has(item.cell)) continue;
        const evalRes = evaluateFormulaSafely(item.formula, workbook, item.sheetName);
        if (evalRes.ok) {
          item.cell.value = { formula: item.formula, result: evalRes.value };
          resolved.add(item.cell);
          progressed = true;
        }
      }
      if (!progressed) break;
    }
    const pendingRecalcCells = formulaCells
      .filter(item => !resolved.has(item.cell))
      .slice(0, 50)
      .map(item => ({
        sheet: item.sheetName,
        address: item.cell.address,
        formula: item.kind === 'shared_slave' ? `shared:${item.sharedFormula}` : '=' + item.formula,
      }));
    const recalculatedCount = resolved.size;
    const staleClearedCount = formulaCells.length - resolved.size;
    formulaRecalculation = {
      status: staleClearedCount > 0 ? 'needs_recalc' : 'recalculated',
      recalculatedCount,
      staleClearedCount,
      pendingRecalcCells,
      fullCalcOnLoad: true,
      note: staleClearedCount > 0
        ? `已重算 ${recalculatedCount} 个公式；另有 ${staleClearedCount} 个普通或共享公式已清除过期缓存并启用打开时全量重算（fullCalcOnLoad）`
        : `已确定性重算全部 ${recalculatedCount} 个公式并启用 fullCalcOnLoad`,
    };
  } else {
    formulaRecalculation = {
      status: 'recalculated',
      recalculatedCount: 0,
      staleClearedCount: 0,
      pendingRecalcCells: [],
      fullCalcOnLoad: Boolean(workbook.calcProperties?.fullCalcOnLoad),
      note: '本次未修改单元格数据或公式，保留原有公式与缓存结果',
    };
  }

  const outArrayBuf = await workbook.xlsx.writeBuffer();
  let outBytes: Buffer = Buffer.from(outArrayBuf);

  // 确保 xl/workbook.xml 实际写入 fullCalcOnLoad="1"，防止 ExcelJS 忽略或未序列化 calcProperties。
  if (formulaRecalculation.fullCalcOnLoad) {
    const outZip = await JSZip.loadAsync(outBytes);
    const wbXml = await outZip.file('xl/workbook.xml')?.async('string');
    if (wbXml) {
      let nextWbXml = wbXml;
      if (/<calcPr\b[^>]*>/u.test(wbXml)) {
        nextWbXml = wbXml.replace(/<calcPr\b([^>]*?)(\/?)>/u, (_all, attrs: string, selfClose: string) => {
          const cleaned = attrs.replace(/\s+fullCalcOnLoad="[^"]*"/gu, '');
          return `<calcPr${cleaned} fullCalcOnLoad="1"${selfClose}>`;
        });
      } else if (wbXml.includes('</workbook>')) {
        nextWbXml = wbXml.replace('</workbook>', '<calcPr fullCalcOnLoad="1"/></workbook>');
      }
      if (nextWbXml !== wbXml) {
        outZip.file('xl/workbook.xml', nextWbXml);
        outBytes = await outZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      }
    }
  }

  // 写后检查复杂对象（图表/透视表/宏/外部链接）是否被 ExcelJS 静默丢弃。
  const afterComplexObj = await scanComplexObjects(outBytes);
  const afterComplexSet = new Set(complexObjectList(afterComplexObj));
  const droppedComplexParts = beforeComplex.filter(part => !afterComplexSet.has(part));
  const complexObjectsPreserved = droppedComplexParts.length === 0;
  if (!complexObjectsPreserved && !plan.allowStripComplexObjects) {
    throw new ApiError(
      40901,
      `原工作簿包含复杂对象，当前写入引擎无法无损保留以下部件：${droppedComplexParts.slice(0, 10).join('、')}。` +
      `已中止写入以防数据/图表静默丢失（如确认可丢弃请显式传入 allowStripComplexObjects: true）。`,
    );
  }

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
      formulaRecalculation,
      complexObjectsPreserved,
      droppedComplexParts,
    },
  };
}
