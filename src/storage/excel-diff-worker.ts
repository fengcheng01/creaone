import { parentPort, workerData } from 'node:worker_threads';
import ExcelJS from 'exceljs';
import { documentMime, officeZipMime } from '../shared/office-format.ts';
import type { SheetChanges } from '../shared/contract.ts';

// 比较原始值，跳过仅含样式的空单元格。不执行公式，不读取外部链接。
function cellValue(value: ExcelJS.CellValue): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return JSON.stringify(value);
  if (!value || typeof value !== 'object') return String(value);
  if ('richText' in value) return JSON.stringify(value.richText.map(item => item.text).join(''));
  if ('hyperlink' in value) return JSON.stringify(value.text) + ' → ' + value.hyperlink;
  if ('error' in value) return value.error;
  return JSON.stringify(value);
}

async function read(bytes: Uint8Array) {
  if (officeZipMime(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), 32 * 1024 * 1024) !== documentMime.xlsx) {
    throw new Error('无效或过大的工作簿');
  }
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes.slice().buffer as ArrayBuffer);
  if (!workbook.worksheets.length || workbook.worksheets.length > 100) throw new Error('工作表数量超限');
  const sheets = new Map<string, Map<number, { address: string; value: string }>>();
  let count = 0;
  for (const sheet of workbook.worksheets) {
    const cells = new Map<number, { address: string; value: string }>();
    sheets.set(sheet.name, cells);
    sheet.eachRow(row => row.eachCell(cell => {
      if (cell.type === ExcelJS.ValueType.Merge || cell.value == null) return;
      if (++count > 150000) throw new Error('单元格过多');
      const formula = cell.type === ExcelJS.ValueType.Formula ? cell.formula : undefined;
      const value = formula ? '=' + formula + (cell.result == null ? '' : ' → ' + cellValue(cell.result))
        : cellValue(cell.value);
      cells.set((Number(cell.row) - 1) * 16384 + Number(cell.col), { address: cell.address, value });
    }));
  }
  return sheets;
}

const from = await read(workerData.before);
const to = await read(workerData.after);
const changes: SheetChanges[] = [];
for (const name of new Set([...from.keys(), ...to.keys()])) {
  const before = from.get(name);
  const after = to.get(name);
  const sheet: SheetChanges = { name, count: 0, status: !before ? 'added' : !after ? 'removed' : 'same', cells: [] };
  const display = (text: string | undefined) => text === undefined ? null : text.length > 160 ? text.slice(0, 159) + '…' : text;
  const collect = (address: string, a?: string, b?: string) => {
    if (a === b) return;
    sheet.count++;
    if (sheet.cells.length < 100) {
      sheet.cells.push({ address, before: display(a), after: display(b) });
    }
  };
  // 新增与移除的单元格按同一行列顺序取样，避免把首行新增内容排到末尾。
  const keys = new Set(before?.keys());
  if (after) for (const key of after.keys()) keys.add(key);
  for (const key of [...keys].sort((a, b) => a - b)) {
    const a = before?.get(key);
    const b = after?.get(key);
    collect((a ?? b!).address, a?.value, b?.value);
  }
  if (sheet.count && sheet.status === 'same') sheet.status = 'changed';
  changes.push(sheet);
}
// 均分展示额度，后面的工作表也能看到示例。未用满的额度留给差异较多的表。
let remaining = 500;
const bySize = [...changes].sort((a, b) => a.cells.length - b.cells.length);
for (const [i, sheet] of bySize.entries()) {
  sheet.cells = sheet.cells.slice(0, Math.floor(remaining / (bySize.length - i)));
  remaining -= sheet.cells.length;
}
parentPort!.postMessage(changes);
