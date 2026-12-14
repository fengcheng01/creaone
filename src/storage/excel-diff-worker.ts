import { closeSync, createReadStream, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import { gzipSync } from 'node:zlib';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { documentMime, officeZipMime } from '../shared/office-format.ts';
import type { SheetChanges } from '../shared/contract.ts';

const maxCells = 300_000;
const stored = 4096;
const pageSize = 100;
type StoredCell = [number, string];

function clip(text: string, limit: number) {
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}

// 比较原始值，跳过仅含样式的空单元格。不执行公式，不读取外部链接。
function cellValue(value: ExcelJS.CellValue | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return JSON.stringify(value);
  if (!value || typeof value !== 'object') return String(value);
  if ('richText' in value) return JSON.stringify(value.richText.map(item => item.text).join(''));
  if ('hyperlink' in value) return JSON.stringify(value.text) + ' → ' + value.hyperlink;
  if ('error' in value) return value.error;
  return JSON.stringify(value);
}

function cellText(cell: ExcelJS.Cell): string | undefined {
  const raw = cell.value;
  if (raw == null) return undefined;
  if (typeof raw === 'object' && 'formula' in raw) {
    const result = 'result' in raw && raw.result != null ? ' → ' + cellValue(raw.result as ExcelJS.CellValue) : '';
    return clip('=' + raw.formula + result, stored);
  }
  return clip(cellValue(raw), stored);
}

type Spool = { order: string[]; sheets: Map<string, string>; cells: number };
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

function xmlAttributes(tag: string) {
  const values: Record<string, string> = {};
  for (const match of tag.matchAll(/([\w:.-]+)="([^"]*)"/gu)) {
    values[match[1]] = match[2].replaceAll('&amp;', '&').replaceAll('&quot;', '"')
      .replaceAll('&apos;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>');
  }
  return values;
}

async function sheetLinks(zip: JSZip, target: string, sheetNo: string) {
  const file = 'xl/worksheets/_rels/sheet' + sheetNo + '.xml.rels';
  const rels = await zip.file(file)?.async('string');
  if (!rels) return new Map<string, string>();
  const targets = new Map<string, string>();
  for (const match of rels.matchAll(/<Relationship\b[^>]*>/gu)) {
    const values = xmlAttributes(match[0]);
    if (values.Id && values.Target && values.Target !== '#') targets.set(values.Id, values.Target);
  }
  if (!targets.size) return new Map<string, string>();
  const links = new Map<string, string>();
  const input = zip.file(target)!.nodeStream();
  let tail = '';
  const inspect = (chunk: Uint8Array) => {
    const text = tail + Buffer.from(chunk).toString('utf8');
    for (const match of text.matchAll(/<hyperlink\b[^>]*>/gu)) {
      const values = xmlAttributes(match[0]);
      const link = values['r:id'] ? targets.get(values['r:id']) : undefined;
      if (values.ref && link) links.set(values.ref, link);
    }
    tail = text.slice(-8192);
  };
  await new Promise<void>((resolve, reject) => {
    input.on('data', inspect);
    input.once('end', resolve);
    input.once('error', reject);
  });
  return links;
}

async function spool(bytes: Uint8Array, folder: string, side: 'before' | 'after'): Promise<Spool> {
  mkdirSync(folder, { recursive: true });
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (officeZipMime(buffer, 128 * 1024 * 1024) !== documentMime.xlsx) throw new Error('无效或过大的工作簿');
  const zip = await JSZip.loadAsync(buffer);
  const options = {
    sharedStrings: 'cache', styles: 'cache', hyperlinks: 'ignore', entries: 'ignore', worksheets: 'emit',
  };
  // 部分工作簿把工作表放在 workbook.xml 和共享字符串之前。按中央目录读取关系后
  // 直接逐表流式解析，不要求压缩条目按特定顺序排列。
  const reader = new WorkbookReader(undefined, options);
  const rels = zip.file('xl/_rels/workbook.xml.rels');
  const book = zip.file('xl/workbook.xml');
  if (!rels || !book) throw new Error('工作簿关系不完整');
  await reader._parseRels(rels.nodeStream());
  await reader._parseWorkbook(book.nodeStream());
  const sharedStrings = zip.file('xl/sharedStrings.xml');
  if (sharedStrings) for await (const _ of reader._parseSharedStrings(sharedStrings.nodeStream())) { void _; }
  const styles = zip.file('xl/styles.xml');
  if (styles) await reader._parseStyles(styles.nodeStream());
  const result: Spool = { order: [], sheets: new Map(), cells: 0 };
  for (const item of reader.model.sheets) {
    const relation = reader.workbookRels.find(rel => rel.Id === item.rId);
    const target = relation?.Target.replace(/^\/+/u, '') ?? '';
    if (!/^(?:xl\/)?worksheets\/sheet\d+\.xml$/iu.test(target)) continue;
    const entry = zip.file(target.startsWith('xl/') ? target : 'xl/' + target);
    const sheetNo = /sheet(\d+)\.xml$/iu.exec(target)?.[1];
    if (!entry || !sheetNo) continue;
    const links = await sheetLinks(zip, target.startsWith('xl/') ? target : 'xl/' + target, sheetNo);
    const sheet = new WorksheetReader({ workbook: reader, id: sheetNo, iterator: entry.nodeStream(), options });
    if (result.order.length >= 100) throw new Error('工作表数量超限');
    const name = item.name;
    result.order.push(name);
    const file = join(folder, side + '-' + result.order.length + '.jsonl');
    result.sheets.set(name, file);
    const fd = openSync(file, 'w');
    let pending: string[] = [];
    let pendingBytes = 0;
    try {
      for await (const row of sheet) {
        row.eachCell({ includeEmpty: false }, (cell, column) => {
          const hyperlink = links.get(cell.address);
          const text = hyperlink
            ? clip(JSON.stringify(String(cell.text ?? cell.value ?? '')) + ' → ' + hyperlink, stored)
            : cellText(cell);
          if (text === undefined) return;
          if (++result.cells > maxCells) throw new Error('单元格过多');
          const line = JSON.stringify([(row.number - 1) * 16384 + column, text] satisfies StoredCell) + '\n';
          pending.push(line);
          pendingBytes += line.length;
          if (pendingBytes >= 256 * 1024) {
            writeSync(fd, pending.join(''));
            pending = [];
            pendingBytes = 0;
          }
        });
      }
      if (pending.length) writeSync(fd, pending.join(''));
    } finally { closeSync(fd); }
  }
  if (!result.order.length) throw new Error('没有工作表');
  return result;
}

async function* lines(file: string): AsyncGenerator<StoredCell> {
  const input = createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  let rest = '';
  try {
    for await (const chunk of input) {
      rest += chunk;
      let start = 0;
      for (let end = rest.indexOf('\n'); end >= 0; end = rest.indexOf('\n', start)) {
        yield JSON.parse(rest.slice(start, end)) as StoredCell;
        start = end + 1;
      }
      rest = rest.slice(start);
    }
    if (rest) yield JSON.parse(rest) as StoredCell;
  } finally { input.destroy(); }
}

async function compareSheet(before: string | undefined, after: string | undefined, folder: string, index: number) {
  const a = before ? lines(before)[Symbol.asyncIterator]() : undefined;
  const b = after ? lines(after)[Symbol.asyncIterator]() : undefined;
  let left = await a?.next();
  let right = await b?.next();
  const cells: { address: string; before: string | null; after: string | null }[] = [];
  let count = 0;
  let pages = 0;
  const address = (key: number) => {
    const row = Math.floor((key - 1) / 16384) + 1;
    let col = (key - 1) % 16384 + 1;
    let letters = '';
    while (col > 0) {
      col--;
      letters = String.fromCharCode(65 + col % 26) + letters;
      col = Math.floor(col / 26);
    }
    return letters + row;
  };
  const flush = () => {
    if (!cells.length) return;
    const file = join(folder, `sheet-${index}-page-${pages}.json.gz`);
    writeFileSync(file, gzipSync(JSON.stringify(cells), { level: 4 }));
    pages++;
    cells.length = 0;
  };
  const add = (key: number, from?: string, to?: string) => {
    if (from === to) return;
    count++;
    cells.push({ address: address(key), before: from ?? null, after: to ?? null });
    if (cells.length >= pageSize) flush();
  };
  while (left?.done === false || right?.done === false) {
    const lk = left?.done === false ? left.value[0] : Infinity;
    const rk = right?.done === false ? right.value[0] : Infinity;
    if (lk === rk) {
      add(lk, left!.value[1], right!.value[1]);
      left = await a!.next();
      right = await b!.next();
    } else if (lk < rk) {
      add(lk, left!.value[1], undefined);
      left = await a!.next();
    } else {
      add(rk, undefined, right!.value[1]);
      right = await b!.next();
    }
  }
  flush();
  return { count, pages };
}

const before = await spool(workerData.before, join(workerData.folder, 'before'), 'before');
const after = await spool(workerData.after, join(workerData.folder, 'after'), 'after');
const names = [...new Set([...before.order, ...after.order])];
const sheets: (Omit<SheetChanges, 'cells'> & { pages: number })[] = [];
let total = 0;
for (const [index, name] of names.entries()) {
  const existsBefore = before.sheets.has(name);
  const existsAfter = after.sheets.has(name);
  const changes = await compareSheet(before.sheets.get(name), after.sheets.get(name), workerData.folder, index);
  total += changes.count;
  sheets.push({
    name,
    status: !existsBefore ? 'added' : !existsAfter ? 'removed' : changes.count ? 'changed' : 'same',
    count: changes.count,
    pages: changes.pages,
  });
}
parentPort!.postMessage({ sheets, total, pageSize });
