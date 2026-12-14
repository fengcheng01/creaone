import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import { Store } from '../electron/dist/src/storage/db.js';
import { DatabaseJobs } from '../electron/dist/src/storage/database-jobs.js';

const home = mkdtempSync(join(tmpdir(), 'creaone-structured-'));
app.setPath('userData', home);
app.setPath('sessionData', home);
const table = process.argv.includes('--table');
const middle = process.argv.includes('--middle');
const tail = process.argv.includes('--last');
const deep = tail || middle || process.argv.includes('--deep');
const mib = n => +(n / 1048576).toFixed(1);

function seed() {
  const db = new Store(home);
  try {
    const { id } = db.createSession({ workspaceId: 'personal' });
    const depth = deep ? 24 : 0;
    const payload = table
      ? `json_object('kind','table','payload',json_object('title','构建结果','columns',json_array('name','score','detail','more'),
        'rows',json_group_array(json_object('name','row-' || n,'score',n,'detail',?,'more',?))))`
      : `json_object('output',${"json_object('child',".repeat(depth)}json_object('items',json_group_array(json_object('index',n,'message',
        json_object('path',json_array('a','b',n),'text',?,'more',?))), 'done','END')${')'.repeat(depth)})`;
    const piece = '构建通过🌱\\\n'.repeat(table ? 700 : 70);
    db.run(`WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<?)
      INSERT INTO events SELECT 'artifact',?,1,'tool',?,${payload},? FROM seq`,
      table ? 999 : 9999, id, table ? 'artifact_preview' : 'tool_result', piece, piece, new Date().toISOString());
    return { id, bytes: db.get('SELECT octet_length(payload_json) n FROM events WHERE id=?', 'artifact').n };
  } finally { db.close(); }
}

void app.whenReady().then(async () => {
  const { id, bytes } = seed();
  const jobs = new DatabaseJobs(home);
  const page = (n, query = '', preview) => jobs.run({ type: 'page', sessionId: id, id: 'artifact',
    kind: table ? 'table' : 'output', query: 'page=' + n + query }, undefined, preview);
  const before = process.memoryUsage.rss();
  let prepareMs;
  if (process.argv.includes('--prepare')) {
    const prepareStart = performance.now();
    await jobs.preparePreview();
    prepareMs = +(performance.now() - prepareStart).toFixed(2);
  }
  let peak = before;
  const sample = () => { peak = Math.max(peak, process.memoryUsage.rss()); };
  const timer = setInterval(sample, 5);
  const start = performance.now();
  try {
    const frames = [];
    const target = tail ? 'last' : middle ? 1300 : 0;
    const first = await page(target, '', value => frames.push({ value, ms: Math.round(performance.now() - start) }));
    sample();
    const completeMs = Math.round(performance.now() - start);
    assert.equal(frames.length, 1);
    const firstMs = frames[0].ms;
    if (tail) {
      assert.ok(frames[0].value.text.includes('"done": "END"'));
      assert.ok(frames[0].value.text.length <= 4096);
    } else assert.deepEqual(frames[0].value, table ? { rows: first.rows } : { text: first.text });
    const back = performance.now();
    const previous = [];
    let distantMs;
    const backPages = tail ? 128 : 0;
    if (tail) {
      for (let n = 1; n <= backPages; n++) previous.push(await page(first.pages - 1 - n));
    }
    const backMs = tail ? +(performance.now() - back).toFixed(2) : undefined;
    if (tail) {
      clearInterval(timer);
      const db = new Store(home, true);
      try { assert.equal(db.get('SELECT count(*) AS n FROM artifact_blocks').n, 0); }
      finally { db.close(); }
      const distant = performance.now();
      const center = await page(Math.floor(first.pages / 2));
      distantMs = +(performance.now() - distant).toFixed(2);
      assert.ok(center.text.includes('构建通过'));
      await page(0);
      const inspector = new Store(home, true);
      try { assert.equal(inspector.get('SELECT count(*) AS n FROM artifact_blocks').n, 0); }
      finally { inspector.close(); }
      for (const [i, item] of previous.entries()) assert.deepEqual(await page(first.pages - i - 2), item);
    }
    const last = await page(first.pages - 1);
    if (tail) {
      assert.deepEqual(first, last);
      assert.ok((previous[0].text + last.text).endsWith(frames[0].value.text));
    }
    const jump = performance.now();
    if (deep) {
      for (let i = 1; i <= 20; i++) {
        const part = await page(Math.floor(first.pages * ((i * 7) % 23) / 23));
        assert.equal(part.pages, first.pages);
        assert.ok(part.text.includes('构建通过'));
      }
    }
    const jumpsMs = deep ? +(performance.now() - jump).toFixed(2) : undefined;
    assert.ok(first.pages > 1);
    if (table) {
      assert.equal(first.rows[0].name, 'row-0');
      assert.equal(last.rows.at(-1).score, 999);
      assert.equal(first.chartRows.length, 12);
    } else {
      if (!tail) assert.ok(first.text.includes('构建通过'));
      if (middle) assert.equal((await page(target)).text, first.text);
      if (deep) assert.ok(last.text.includes('"done": "END"') && last.text.endsWith('\n}'));
      else assert.ok(last.text.endsWith('"done": "END"\n}'));
    }
    console.log(process.platform, process.arch, process.versions.electron, JSON.stringify({
      table, deep, middle, tail, backPages, backMs, distantMs, jumpsMs, prepareMs, dataMiB: mib(bytes), beforeMiB: mib(before), peakMiB: mib(peak), deltaMiB: mib(peak - before), firstMs, completeMs, pages: first.pages,
    }));
    if (table) {
      const filtered = await page(0, '&q=row-99&column=score&dir=desc');
      assert.equal(filtered.indices.length, 11);
      assert.equal(filtered.rows[0].score, 999);
      assert.equal(filtered.chartRows[0].score, 0);
    }
  } finally {
    clearInterval(timer);
    await jobs.close();
  }
}).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(code => {
  try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
  catch (error) { console.error(error); code = 1; }
  app.exit(code);
});
