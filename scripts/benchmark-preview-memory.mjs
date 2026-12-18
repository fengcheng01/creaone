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
const lastPage = process.argv.includes('--last');
const distinct = lastPage || process.argv.includes('--distinct');
const adaptive = process.argv.includes('--adaptive');
const revisit = lastPage && process.argv.includes('--revisit');
const mib = bytes => +(bytes / 1048576).toFixed(1);

function seed() {
  const db = new Store(home);
  try {
    const { id } = db.createSession({ workspaceId: 'personal' });
    const requests = [];
    // 在 SQLite 内生成测试文本，避免预热 JS 堆时持有完整产物。
    // 带行号的场景保持每行字节数，确保不同页无法复用压缩结果。
    const lines = distinct
      ? `(WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<999999)
          SELECT group_concat(? || printf('%06d',n) || char(10),'') FROM seq)`
      : "replace(hex(zeroblob(500000)), '0', ?)";
    const label = i => (distinct ? 'src' : 'src/view/') + '构建通过 ' + i + ' 🌱' + (distinct ? '' : '\n');
    for (let i = 0; i < 2; i++) {
      db.run(`INSERT INTO events SELECT ?,?,?, 'tool','tool_result',
        json_object('output',json_object('stdout',${lines} || ?, 'exitCode',0)),?`,
        'log' + i, id, i + 1, label(i), 'END-' + i, new Date().toISOString());
      requests.push({ kind: 'output', id: 'log' + i, query: '', end: 'END-' + i + '\n\nexitCode: 0' });
    }
    for (let i = 0; i < 2; i++) {
      db.run(`INSERT INTO file_snapshots SELECT ?,?,'t','file.ts',1,'','hash',NULL,NULL,1000001,0,
        ${lines} || ?,0,?,NULL`,
        'snap' + i, id, '+' + label(i), '+END-' + i, new Date().toISOString());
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
  const page = (item, n, preview) => jobs.run({
    type: 'page', sessionId: id, id: item.id, kind: item.kind, query: 'page=' + n + item.query,
    ...(adaptive ? { large: true } : {}),
  }, undefined, preview);
  // RSS 包括主线程和所有工作线程。只在请求期间采样，不计入构造数据的峰值。
  const before = process.memoryUsage.rss();
  let peak = before;
  const sample = () => { peak = Math.max(peak, process.memoryUsage.rss()); };
  const timer = setInterval(sample, 5);
  const start = performance.now();
  try {
    const first = await Promise.all(requests.map(async item => {
      const frames = [];
      const result = await page(item, lastPage ? 'last' : 0, value => frames.push({ value, ms: Math.round(performance.now() - start) }));
      assert.equal(frames.length, 1);
      if (lastPage) {
        assert.ok(frames[0].value.text.endsWith(item.end));
        assert.ok(result.text.endsWith(item.end));
      } else assert.equal(frames[0].value.text, result.text);
      sample();
      assert.ok((lastPage || result.text.includes('构建通过')) && result.pages > 1000);
      return { end: lastPage ? result.text : undefined, pages: result.pages, ms: frames[0].ms, completeMs: Math.round(performance.now() - start) };
    }));
    clearInterval(timer);
    let backMs, distantMs, revisitColdMs, revisitWarmMs, revisitPages;
    if (lastPage) {
      const back = performance.now();
      for (const [i, item] of requests.entries()) {
        const part = await page(item, first[i].pages - 2);
        assert.ok(part.text.includes('构建通过'));
        assert.equal(part.pages, first[i].pages);
      }
      backMs = +(performance.now() - back).toFixed(2);
      const db = new Store(home, true);
      try { assert.equal(db.get('SELECT count(*) AS n FROM artifact_blocks').n, 0); }
      finally { db.close(); }
    }
    if (lastPage) {
      const distant = performance.now();
      for (const [i, item] of requests.entries()) {
        const part = await page(item, Math.floor(first[i].pages / 2));
        assert.ok(part.text.includes('构建通过'));
      }
      distantMs = +(performance.now() - distant).toFixed(2);
      const db = new Store(home, true);
      try { assert.equal(db.get('SELECT count(*) AS n FROM artifact_blocks').n, 0); }
      finally { db.close(); }
    }
    if (revisit) {
      const hot = requests.map((item, i) => Array.from({ length: 8 }, (_, slot) => {
        const span = Math.max(1, first[i].pages - 512);
        return Math.floor(span * (slot + 1) / 9);
      }));
      revisitPages = hot.reduce((sum, pages) => sum + pages.length, 0);
      const cold = performance.now();
      for (const [i, item] of requests.entries()) {
        for (const n of hot[i]) assert.ok((await page(item, n)).text.includes('构建通过'));
      }
      revisitColdMs = +(performance.now() - cold).toFixed(2);
      const warm = performance.now();
      for (let round = 0; round < 24; round++) {
        for (const [i, item] of requests.entries()) {
          for (const n of hot[i]) await page(item, n);
        }
      }
      revisitWarmMs = +(performance.now() - warm).toFixed(2);
    }
    for (const [i, item] of requests.entries()) {
      if (lastPage) await page(item, 0);
      const last = await page(item, first[i].pages - 1);
      assert.ok(last.text.endsWith(item.end));
      assert.equal(last.pages, first[i].pages);
      if (lastPage) {
        assert.equal(last.text, first[i].end);
        assert.deepEqual(await page(item, 'last'), last);
        delete first[i].end;
      }
    }
    console.log(process.platform, process.arch, process.versions.electron, JSON.stringify({
      distinct, lastPage, adaptive, backMs, distantMs, dataMiB: mib(bytes), beforeMiB: mib(before),
      peakMiB: mib(peak), deltaMiB: mib(peak - before), revisitPages, revisitColdMs, revisitWarmMs, first,
    }));
  } finally {
    clearInterval(timer);
    await jobs.close();
  }
}).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(code => {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    console.error(error);
    code = 1;
  }
  app.exit(code);
});
