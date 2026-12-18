import { parentPort, workerData } from 'node:worker_threads';
import { readDocumentBytes } from '../tools/office-tools.ts';
import { parseSpreadsheetBytesSafe } from '../tools/spreadsheet-reader.ts';
import { documentMime, inspectOfficeZip, officeZipMime } from '../shared/office-format.ts';
import type { DeliverableInfo } from '../shared/contract.ts';

async function preview(): Promise<Partial<DeliverableInfo>> {
  const { buffer, ext, sheet }: { buffer: Uint8Array; ext: '.csv' | '.docx' | '.xlsx'; sheet?: string } = workerData;
  const bytes = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (ext === '.docx') {
    if (officeZipMime(bytes, 32 * 1024 * 1024) !== documentMime.docx) throw new Error('格式不符');
  } else if (ext === '.xlsx') {
    const inspection = inspectOfficeZip(bytes, {
      maxExpandedBytes: 64 * 1024 * 1024, maxEntries: 5_000, maxEntryBytes: 32 * 1024 * 1024,
    });
    if (inspection.mime !== documentMime.xlsx) throw new Error('格式不符');
  }
  if (ext === '.docx') {
    const { text, truncated } = await readDocumentBytes(bytes, ext, 32000);
    return { text, truncated };
  }
  const data = await parseSpreadsheetBytesSafe(bytes, ext, sheet, 50);
  const columns = data.columns.slice(0, 20);
  let truncated = columns.length < data.columns.length || data.sheets.length > 100 || data.totalRows > data.rows.length;
  const display = (value: string) => {
    if (value.length <= 256) return value;
    truncated = true;
    return value.slice(0, 255) + '…';
  };
  return {
    table: {
      sheet: data.sheet, sheets: data.sheets.slice(0, 100), totalRows: data.totalRows,
      columns: columns.map(display), rows: data.rows.map(row => columns.map(key => display(String(row[key] ?? '')))),
    },
    truncated,
  };
}

parentPort!.postMessage(await preview());
