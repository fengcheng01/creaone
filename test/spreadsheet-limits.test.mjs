import assert from 'node:assert/strict';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { readSpreadsheetBytes } from '../src/tools/office-tools.ts';
import { parseSpreadsheetBytesSafe } from '../src/tools/spreadsheet-reader.ts';

async function buildXlsx(rows = [['a', 'b'], [1, 2], [3, 4]]) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Sheet1');
  for (const row of rows) sheet.addRow(row);
  return new Uint8Array(await book.xlsx.writeBuffer());
}

test('受限解析：正常 XLSX 与 CSV 结果保持不变', async () => {
  const xlsx = await buildXlsx();
  const parsed = await parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10);
  assert.equal(parsed.sheet, 'Sheet1');
  assert.deepEqual(parsed.columns, ['a', 'b']);
  assert.equal(parsed.totalRows, 2);
  assert.deepEqual(parsed.rows[0], { a: 1, b: 2 });

  const csv = new TextEncoder().encode('a,b\n1,2\n3,4\n');
  const csvParsed = await parseSpreadsheetBytesSafe(csv, '.csv', 'CSV', 10);
  assert.deepEqual(csvParsed.columns, ['a', 'b']);
  assert.equal(csvParsed.totalRows, 2);
});

async function buildCellXlsx(setup) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Sheet1');
  setup(sheet);
  return new Uint8Array(await book.xlsx.writeBuffer());
}

async function buildMinimalXlsx() {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`);
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>名称</t></is></c><c r="B1" t="inlineStr"><is><t>金额</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>苹果</t></is></c><c r="B2"><v>12</v></c></row></sheetData></worksheet>`);
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return new Uint8Array(buffer);
}

test('受限解析：小于 4 KB 的合法 XLSX 通过独立缓冲区传输给 Worker', async () => {
  const xlsx = await buildMinimalXlsx();
  assert.ok(xlsx.byteLength < 4096, '样本需落在 Node Buffer 共享池阈值内');
  const parsed = await readSpreadsheetBytes(xlsx, '.xlsx', undefined, 10);
  assert.deepEqual(parsed.columns, ['名称', '金额']);
  assert.equal(parsed.rows[0]['名称'], '苹果');
  assert.equal(parsed.rows[0]['金额'], 12);
});

test('受限解析：第 1 行留空时仍保留全部数据行', async () => {
  const xlsx = await buildCellXlsx((sheet) => {
    sheet.getCell('A2').value = 'Alice';
    sheet.getCell('B2').value = 30;
    sheet.getCell('A3').value = 'Bob';
    sheet.getCell('B3').value = 25;
  });
  const parsed = await parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10);
  assert.equal(parsed.totalRows, 2);
  assert.deepEqual(parsed.columns, ['列 1', '列 2']);
  assert.deepEqual(parsed.rows.map(row => row['列 1']), ['Alice', 'Bob']);
});

test('受限解析：表头缺列时按有值最大列号补默认列名并保留数值', async () => {
  const xlsx = await buildCellXlsx((sheet) => {
    sheet.getCell('A1').value = '姓名';
    sheet.getCell('A2').value = '张三';
    sheet.getCell('B2').value = 123;
  });
  const parsed = await parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10);
  assert.deepEqual(parsed.columns, ['姓名', '列 2']);
  assert.equal(parsed.totalRows, 1);
  assert.equal(parsed.rows[0]['姓名'], '张三');
  assert.equal(parsed.rows[0]['列 2'], 123);
  assert.equal(parsed.numericSummary['列 2']?.sum, 123);
});

test('受限解析：空工作表按 0 行返回而不是报错', async () => {
  const xlsx = await buildCellXlsx(() => {});
  const parsed = await parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10);
  assert.deepEqual(parsed.columns, []);
  assert.equal(parsed.totalRows, 0);
  assert.deepEqual(parsed.rows, []);
});

test('受限解析：输入字节、条目数与单条目上限', async () => {
  const xlsx = await buildXlsx();
  await assert.rejects(parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10, undefined, { maxInputBytes: 10 }),
    (error) => error.code === 40001);
  await assert.rejects(parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10, undefined, { maxArchiveEntries: 1 }),
    (error) => error.code === 40001);
  await assert.rejects(parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10, undefined, { maxEntryBytes: 8 }),
    (error) => error.code === 40001);
  await assert.rejects(parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10, undefined, { maxExpandedBytes: 50 }),
    (error) => error.code === 40001);
});

test('受限解析：行、单元格、列与工作表上限', async () => {
  const xlsx = await buildXlsx();
  await assert.rejects(parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10, undefined, { maxSourceRows: 1 }),
    (error) => error.code === 40001);
  await assert.rejects(parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10, undefined, { maxCells: 1 }),
    (error) => error.code === 40001);
  await assert.rejects(parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10, undefined, { maxColumns: 1 }),
    (error) => error.code === 40001);
  await assert.rejects(parseSpreadsheetBytesSafe(xlsx, '.xlsx', undefined, 10, undefined, { maxSheets: 0 }),
    (error) => error.code === 40001);
});

test('受限解析：声明尺寸被篡改小于实际时拒绝，不冒充完整正文', async () => {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('S').addRow(['a', 'b']);
  const base = Buffer.from(await book.xlsx.writeBuffer());
  const zip = await JSZip.loadAsync(base);
  zip.file('xl/big.bin', Buffer.alloc(400_000, 0x41), { compression: 'STORE' });
  const out = Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  patchUncompressedSize(out, 'xl/big.bin', 10);
  await assert.rejects(parseSpreadsheetBytesSafe(new Uint8Array(out), '.xlsx', 'S', 10),
    (error) => error.code === 40001);
});

test('受限解析：CSV 行上限', async () => {
  const csv = new TextEncoder().encode('a,b\n1,2\n3,4\n');
  await assert.rejects(parseSpreadsheetBytesSafe(csv, '.csv', 'CSV', 10, undefined, { maxSourceRows: 1 }),
    (error) => error.code === 40001);
});

test('受限解析：取消会终止 Worker 并返回 40901', async () => {
  const xlsx = await buildXlsx();
  const controller = new AbortController();
  const pending = readSpreadsheetBytes(xlsx, '.xlsx', undefined, 10, controller.signal);
  controller.abort();
  await assert.rejects(pending, (error) => error.code === 40901);
});

test('受限解析：并行 Worker 上限为 2，第三个请求被拒', async () => {
  const xlsx = await buildXlsx();
  const first = readSpreadsheetBytes(xlsx, '.xlsx', undefined, 10);
  const second = readSpreadsheetBytes(xlsx, '.xlsx', undefined, 10);
  const third = readSpreadsheetBytes(xlsx, '.xlsx', undefined, 10);
  const results = await Promise.allSettled([first, second, third]);
  assert.equal(results[2].status, 'rejected');
  assert.equal(results[2].reason.code, 40001);
  for (const result of results.slice(0, 2)) assert.equal(result.status, 'fulfilled');
});

function patchUncompressedSize(buffer, name, size) {
  for (const [signature, nameLengthAt, nameAt, sizeAt] of [
    [0x02014b50, 28, 46, 24],
    [0x04034b50, 26, 30, 22],
  ]) {
    const sig = Buffer.from([signature & 0xff, (signature >> 8) & 0xff, (signature >> 16) & 0xff, (signature >>> 24) & 0xff]);
    let index = 0;
    while ((index = buffer.indexOf(sig, index)) !== -1) {
      const length = buffer.readUInt16LE(index + nameLengthAt);
      if (buffer.toString('utf8', index + nameAt, index + nameAt + length) === name) {
        buffer.writeUInt32LE(size, index + sizeAt);
      }
      index += nameAt + length;
    }
  }
}
