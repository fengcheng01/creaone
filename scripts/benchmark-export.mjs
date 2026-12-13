import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { app } from 'electron';
import ExcelJS from 'exceljs';
import { createKeychain } from '../electron/dist/electron/keychain.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';

const home = mkdtempSync(join(tmpdir(), 'creaone-export-'));
app.setPath('userData', home);
app.setPath('sessionData', home);
const mib = n => +(n / 1048576).toFixed(1);

// 生成每个单元格都不同的宽表，避免共享字符串掩盖导出时的内存开销。
function seed() {
  const db = new Store(home);
  try {
    const { id } = db.createSession({ workspaceId: 'personal' });
    const columns = Array.from({ length: 96 }, (_, i) => '列' + i);
    const fields = columns.map((name, i) => "'" + name + "'," + (i ? "? || '-" + i + "-' || n" : "n"));
    db.run(`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<999)
      INSERT INTO events SELECT 'artifact',?,1,'tool','artifact_preview',
        json_object('kind','table','title','报表','columns',json(?),'rows',json_group_array(json_object(${fields}))),? FROM seq`,
      id, JSON.stringify(columns), ...columns.slice(1).map(() => '项目🌱'.repeat(24)), new Date().toISOString());
    db.patchUpdateConfig({ autoCheckOnStartup: false });
    return { id, bytes: db.get('SELECT octet_length(payload_json) n FROM events WHERE id=?', 'artifact').n };
  } finally { db.close(); }
}

void app.whenReady().then(async () => {
  const { id, bytes } = seed();
  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  const { baseUrl, token } = runtime.config;
  const api = async (path, body) => {
    const res = await fetch(baseUrl + '/sessions/' + id + '/' + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    const json = await res.json();
    assert.equal(json.code, 0, json.message);
    return json.data;
  };
  // 在独立线程采样，同步解析及生成工作表时主线程可能阻塞。
  const sampler = new Worker(`
    const { parentPort } = require('node:worker_threads');
    parentPort.on('message', () => parentPort.postMessage(process.memoryUsage.rss()));
    setInterval(() => parentPort.postMessage(process.memoryUsage.rss()), 5);
  `, { eval: true });
  try {
    const indices = (await api('table/artifact?page=0&column=列0&dir=desc')).indices;
    assert.equal(indices.length, 1000);
    const [before] = await once(sampler, 'message');
    let peak = before;
    sampler.on('message', value => { peak = Math.max(peak, value); });
    const start = performance.now();
    const result = await api('export/table', { eventId: 'artifact', indices });
    const elapsedMs = Math.round(performance.now() - start);
    await once(sampler, 'message');
    console.log(process.platform, process.arch, process.versions.electron, JSON.stringify({
      dataMiB: mib(bytes), beforeMiB: mib(before), peakMiB: mib(peak), deltaMiB: mib(peak - before), elapsedMs, bytes: result.bytes,
    }));
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(result.filePath);
    const sheet = book.worksheets[0];
    assert.equal(sheet.rowCount, 1001);
    assert.equal(sheet.getCell('A2').value, 999);
    assert.equal(sheet.getRow(1001).getCell(96).value, '项目🌱'.repeat(24) + '-95-0');
    assert.equal(sheet.getRow(1).font.bold, true);
  } finally {
    await sampler.terminate();
    await runtime.close();
  }
}).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(code => {
  rmSync(home, { recursive: true, force: true });
  app.exit(code);
});
