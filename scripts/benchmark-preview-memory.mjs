import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import { Store } from '../electron/dist/src/storage/db.js';
import { DatabaseJobs } from '../electron/dist/src/storage/database-jobs.js';

const home = mkdtempSync(join(tmpdir(), 'creaone-preview-'));
app.setPath('userData', home);
app.setPath('sessionData', home);
const mib = bytes => +(bytes / 1048576).toFixed(1);

function seed() {
  const db = new Store(home);
  try {
    const { id } = db.createSession({ workspaceId: 'personal' });
    const requests = [];
    // 在 SQLite 内生成测试文本，避免预热 JS 堆时持有完整产物。
    for (let i = 0; i < 2; i++) {
      db.run(`INSERT INTO events SELECT ?,?,?, 'tool','tool_result',
        json_object('output',json_object('stdout',replace(hex(zeroblob(500000)), '0', ?) || ?, 'exitCode',0)),?`,
        'log' + i, id, i + 1, 'src/view/构建通过 ' + i + ' 🌱\n', 'END-' + i, new Date().toISOString());
      requests.push({ kind: 'output', id: 'log' + i, query: '', end: 'END-' + i + '\n\nexitCode: 0' });
    }
    for (let i = 0; i < 2; i++) {
      db.run(`INSERT INTO file_snapshots SELECT ?,?,'t','file.ts',1,'','hash',NULL,NULL,1000001,0,
        replace(hex(zeroblob(500000)), '0', ?) || ?,0,?`,
        'snap' + i, id, '+src/view/构建通过 ' + i + ' 🌱\n', '+END-' + i, new Date().toISOString());
      requests.push({ kind: 'diff', id: 'snap' + i, query: '&source=file_snapshot&path=file.ts', end: '+END-' + i });
    }
    const bytes = db.get(`SELECT (SELECT sum(octet_length(payload_json)) FROM events) +
      (SELECT sum(octet_length(diff_text)) FROM file_snapshots) AS n`).n;
    return { id, requests, bytes };
  } finally { db.close(); }
}

void app.whenReady().then(async () => {
  const { id, requests, bytes } = seed();
  const jobs = new DatabaseJobs(home);
  const page = (item, n, preview) => jobs.run({ type: 'page', sessionId: id, id: item.id, kind: item.kind, query: 'page=' + n + item.query }, undefined, preview);
  // RSS 包括主线程和所有工作线程。只在请求期间采样，不计入构造数据的峰值。
  const before = process.memoryUsage.rss();
  let peak = before;
  const sample = () => { peak = Math.max(peak, process.memoryUsage.rss()); };
  const timer = setInterval(sample, 5);
  const start = performance.now();
  try {
    const first = await Promise.all(requests.map(async item => {
      const frames = [];
      const result = await page(item, 0, value => frames.push({ value, ms: Math.round(performance.now() - start) }));
      assert.equal(frames.length, 1);
      assert.equal(frames[0].value.text, result.text);
      sample();
      assert.ok(result.text.includes('构建通过') && result.pages > 1000);
      return { pages: result.pages, ms: frames[0].ms, completeMs: Math.round(performance.now() - start) };
    }));
    for (const [i, item] of requests.entries()) {
      const last = await page(item, first[i].pages - 1);
      assert.ok(last.text.endsWith(item.end));
    }
    console.log(process.platform, process.arch, process.versions.electron, JSON.stringify({
      dataMiB: mib(bytes), beforeMiB: mib(before), peakMiB: mib(peak), deltaMiB: mib(peak - before), first,
    }));
  } finally {
    clearInterval(timer);
    await jobs.close();
  }
}).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(code => {
  rmSync(home, { recursive: true, force: true });
  app.exit(code);
});
