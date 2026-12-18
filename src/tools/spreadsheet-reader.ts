import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import Papa from 'papaparse';
import { ApiError } from '../shared/errors.ts';
import { inspectOfficeZip } from '../shared/office-format.ts';

export type SpreadsheetLimits = {
  maxInputBytes: number;
  maxExpandedBytes: number;
  maxEntryBytes: number;
  maxArchiveEntries: number;
  maxSourceRows: number;
  maxCells: number;
  maxColumns: number;
  maxSheets: number;
};

const defaultLimits: SpreadsheetLimits = {
  maxInputBytes: 20 * 1024 * 1024,
  maxExpandedBytes: 64 * 1024 * 1024,
  maxEntryBytes: 32 * 1024 * 1024,
  maxArchiveEntries: 5_000,
  maxSourceRows: 50_000,
  maxCells: 250_000,
  maxColumns: 256,
  maxSheets: 100,
};

function resolveLimits(overrides?: Partial<SpreadsheetLimits>): SpreadsheetLimits {
  return overrides ? { ...defaultLimits, ...overrides } : defaultLimits;
}

export type SpreadsheetCell = string | number | boolean | null;
export type SpreadsheetRead = {
  sheets: string[];
  sheet: string;
  columns: string[];
  totalRows: number;
  rows: Record<string, SpreadsheetCell>[];
  numericSummary: Record<string, { sum: number; min: number; max: number; avg: number }>;
};

type ReaderInternals = {
  model: { sheets: { id: number; name: string; state?: string; rId: string }[] };
  workbookRels: { Id: string; Target: string }[];
  _parseRels(stream: NodeJS.ReadableStream): Promise<void>;
  _parseWorkbook(stream: NodeJS.ReadableStream): Promise<void>;
  _parseSharedStrings(stream: NodeJS.ReadableStream): AsyncGenerator<unknown>;
  _parseStyles(stream: NodeJS.ReadableStream): Promise<void>;
};
type StreamingRow = ExcelJS.Row & { number: number };
type StreamingSheet = AsyncIterable<StreamingRow> & { name: string };

const require = createRequire(import.meta.url);
const WorkbookReader = require('exceljs/lib/stream/xlsx/workbook-reader.js') as new (
  input: unknown, options: Record<string, string>) => ReaderInternals;
const WorksheetReader = require('exceljs/lib/stream/xlsx/worksheet-reader.js') as new (options: {
  workbook: ReaderInternals; id: string; iterator: NodeJS.ReadableStream; options: Record<string, string>;
}) => StreamingSheet;

function cellValue(value: ExcelJS.CellValue): SpreadsheetCell {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return value;
  if ('richText' in value) return value.richText.map(part => part.text).join('');
  if ('text' in value) return String(value.text);
  if ('error' in value) return value.error;
  if ('result' in value) return cellValue(value.result as ExcelJS.CellValue);
  return String(value);
}

function summarize(headers: SpreadsheetCell[], rows: Iterable<SpreadsheetCell[]>, maxRows: number) {
  const used = new Set<string>();
  const columns = headers.map((value, index) => {
    const base = String(value ?? '').trim() || '列 ' + (index + 1);
    let name = base;
    for (let suffix = 2; used.has(name); suffix++) name = base + ' (' + suffix + ')';
    used.add(name);
    return name;
  });
  const samples: Record<string, SpreadsheetCell>[] = [];
  const totals = new Map<string, { count: number; sum: number; min: number; max: number }>();
  let totalRows = 0;
  for (const row of rows) {
    totalRows++;
    const getValue = (index: number) => row[index] ?? null;
    if (samples.length < maxRows) samples.push(Object.fromEntries(columns.map((column, index) => [column, getValue(index)])));
    columns.forEach((column, index) => {
      const value = getValue(index);
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
      const entry = totals.get(column);
      if (entry) {
        entry.count++;
        entry.sum += value;
        entry.min = Math.min(entry.min, value);
        entry.max = Math.max(entry.max, value);
      } else {
        totals.set(column, { count: 1, sum: value, min: value, max: value });
      }
    });
  }
  const numericSummary = Object.fromEntries([...totals].map(([column, { count, ...stats }]) =>
    [column, { ...stats, avg: stats.sum / count }]));
  return { columns, totalRows, rows: samples, numericSummary };
}

function csvCell(value: string): SpreadsheetCell {
  if (value === '') return null;
  if (/^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(value)) {
    const number = Number(value);
    if (Number.isFinite(number) && Math.abs(number) <= Number.MAX_SAFE_INTEGER) return number;
  }
  return value;
}

async function consumeActualArchive(zip: JSZip, limits: SpreadsheetLimits, signal?: AbortSignal) {
  let entries = 0;
  let expandedBytes = 0;
  for (const entry of Object.values(zip.files)) {
    signal?.throwIfAborted();
    if (entry.dir) continue;
    entries += 1;
    if (entries > limits.maxArchiveEntries) throw new ApiError(40001, '表格压缩条目过多，已停止读取');
    let entryBytes = 0;
    await new Promise<void>((resolve, reject) => {
      const stream = entry.nodeStream() as NodeJS.ReadableStream & { destroy(error?: Error): void };
      const aborted = () => {
        stream.destroy();
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', aborted, { once: true });
      stream.on('data', (chunk: Buffer | string) => {
        entryBytes += Buffer.byteLength(chunk);
        expandedBytes += Buffer.byteLength(chunk);
        if (entryBytes > limits.maxEntryBytes || expandedBytes > limits.maxExpandedBytes) {
          stream.destroy();
          reject(new ApiError(40001, '表格实际解压规模超过安全上限，已停止读取'));
        }
      });
      stream.once('end', resolve);
      stream.once('error', reject);
      stream.once('close', () => signal?.removeEventListener('abort', aborted));
    });
    signal?.throwIfAborted();
  }
}

async function readXlsx(bytes: Buffer, sheet: string | undefined, maxRows: number, signal: AbortSignal | undefined,
  limits: SpreadsheetLimits): Promise<SpreadsheetRead> {
  signal?.throwIfAborted();
  try {
    inspectOfficeZip(bytes, {
      maxExpandedBytes: limits.maxExpandedBytes, maxEntries: limits.maxArchiveEntries, maxEntryBytes: limits.maxEntryBytes,
    });
  } catch {
    throw new ApiError(40001, '表格归档结构无效或声明规模超过安全上限');
  }
  const zip = await JSZip.loadAsync(bytes);
  await consumeActualArchive(zip, limits, signal);
  signal?.throwIfAborted();
  const options = {
    sharedStrings: 'cache', styles: 'cache', hyperlinks: 'ignore', entries: 'ignore', worksheets: 'emit',
  };
  const reader = new WorkbookReader(undefined, options);
  const rels = zip.file('xl/_rels/workbook.xml.rels');
  const book = zip.file('xl/workbook.xml');
  if (!rels || !book) throw new ApiError(40001, 'Excel 工作簿关系不完整');
  await reader._parseRels(rels.nodeStream());
  await reader._parseWorkbook(book.nodeStream());
  const sharedStrings = zip.file('xl/sharedStrings.xml');
  if (sharedStrings) for await (const _ of reader._parseSharedStrings(sharedStrings.nodeStream())) { void _; }
  const styles = zip.file('xl/styles.xml');
  if (styles) await reader._parseStyles(styles.nodeStream());
  if (reader.model.sheets.length > limits.maxSheets) throw new ApiError(40001, '工作表数量超过安全上限');
  const names = reader.model.sheets.map(item => item.name);
  const selected = sheet
    ? reader.model.sheets.find(item => item.name === sheet)
    : reader.model.sheets[0];
  if (!selected) throw new ApiError(40401, '工作表不存在');
  const relation = reader.workbookRels.find(item => item.Id === selected.rId);
  const target = relation?.Target.replace(/^\/+/u, '') ?? '';
  const sheetNo = /(?:^|\/)sheet(\d+)\.xml$/iu.exec(target)?.[1];
  const entry = sheetNo
    ? zip.file(target.startsWith('xl/') ? target : 'xl/' + target)
    : undefined;
  if (!entry || !sheetNo) throw new ApiError(40001, 'Excel 工作表路径无效');
  const worksheet = new WorksheetReader({ workbook: reader, id: sheetNo, iterator: entry.nodeStream(), options });
  let headerCells: SpreadsheetCell[] = [];
  const dataRows: SpreadsheetCell[][] = [];
  let sourceRows = 0;
  let cells = 0;
  let maxColumn = 0;
  for await (const row of worksheet) {
    signal?.throwIfAborted();
    const values = new Map<number, SpreadsheetCell>();
    row.eachCell({ includeEmpty: false }, (cell, column) => {
      if (column > limits.maxColumns) throw new ApiError(40001, '表格列数超过安全上限');
      values.set(column - 1, cellValue(cell.value));
    });
    // 与 ExcelJS eachRow 行为一致：完全空白的行既不算表头也不算数据行。
    if (!values.size) continue;
    cells += values.size;
    if (cells > limits.maxCells) throw new ApiError(40001, '表格单元格数量超过安全上限');
    const width = Math.max(...values.keys()) + 1;
    maxColumn = Math.max(maxColumn, width);
    const line = Array.from({ length: width }, (_, index) => values.get(index) ?? null);
    if (row.number === 1) {
      // 表头固定取实际第 1 行；第 1 行留空时不会把首条数据误当表头。
      headerCells = line;
      continue;
    }
    sourceRows += 1;
    if (sourceRows > limits.maxSourceRows) throw new ApiError(40001, '表格行数超过安全上限');
    dataRows.push(line);
  }
  // 按所选表内有值的最大列号补齐表头，缺失列沿用“列 N”默认名；空表按 0 行返回。
  const header = Array.from({ length: maxColumn }, (_, index) => headerCells[index] ?? null);
  return { sheets: names, sheet: selected.name, ...summarize(header, dataRows, maxRows) };
}

export async function parseSpreadsheetBytesSafe(
  bytes: Uint8Array,
  extension: '.xlsx' | '.csv',
  sheet?: string,
  maxRows = 50,
  signal?: AbortSignal,
  limitOverrides?: Partial<SpreadsheetLimits>,
): Promise<SpreadsheetRead> {
  signal?.throwIfAborted();
  const limits = resolveLimits(limitOverrides);
  if (bytes.byteLength > limits.maxInputBytes) throw new ApiError(40001, '表格文件超过 20 MiB 上限');
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (extension === '.csv') {
    if (sheet && sheet !== 'CSV') throw new ApiError(40401, '工作表不存在');
    const parsed = Papa.parse<string[]>(new TextDecoder('utf-8', { fatal: true }).decode(buffer), { skipEmptyLines: 'greedy' });
    if (parsed.errors.some(error => error.type !== 'Delimiter')) throw new ApiError(40001, 'CSV 表格格式无效');
    if (parsed.data.length > limits.maxSourceRows + 1) throw new ApiError(40001, 'CSV 行数超过安全上限');
    if (parsed.data.reduce((total, row) => total + row.length, 0) > limits.maxCells) {
      throw new ApiError(40001, 'CSV 单元格数量超过安全上限');
    }
    const [headers = [], ...rows] = parsed.data;
    return { sheets: ['CSV'], sheet: 'CSV', ...summarize(headers, rows.map(row => row.map(csvCell)), maxRows) };
  }
  try {
    return await readXlsx(buffer, sheet, maxRows, signal, limits);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ApiError) throw error;
    throw new ApiError(40001, '无法读取表格，请检查文件格式或是否加密');
  }
}
