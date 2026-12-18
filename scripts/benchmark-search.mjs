import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import { Store } from '../electron/dist/src/storage/db.js';
import { DatabaseJobs } from '../electron/dist/src/storage/database-jobs.js';

const shifted = process.argv.includes('--shifted');
const distinct = shifted || process.argv.includes('--distinct');
const home = mkdtempSync(join(tmpdir(), 'creaone-search-'));
app.setPath('userData', home);
app.setPath('sessionData', home);
const dbSize = () => statSync(join(home, 'creaone.sqlite')).size;
const elapsed = start => Math.round(performance.now() - start);

function seed() {
  const store = new Store(home);
  try {
    const workspaceId = store.workspaces()[0].id;
    const lines = Array.from({ length: 3200 }, (_, i) =>
      'src/view/component-' + i + '.ts checked ' + (i * 72347).toString(16) + ' in 24ms, 0 warnings, 0 errors\n').join('');
    const source = lines.split('\n');
    let target;
    for (let i = 0; i < 100; i++) {
      const { id } = store.createSession({ workspaceId, title: '构建记录-' + i });
      const cut = shifted ? (i * 891) % 3200 : 0;
      const ordered = shifted ? [...source.slice(cut, -1), ...source.slice(0, cut), ''].join('\n') : lines;
      const body = distinct ? ordered.replaceAll('src/view/', 'src/view-' + String(i).padStart(2, '0') + '/') : lines;
      for (let j = 0; j < 6; j++) {
        const tail = i === 87 && j === 4 ? '末尾 生成失败 Unique-Needle-87' : 'task-' + i + '-' + j;
        store.append(id, 'tool', 'tool_result', { output: { stdout: body + tail } });
      }
      if (i === 87) target = id;
    }
    const tool = store.append(target, 'tool', 'tool_result', { output: 'hello world\n'.repeat(700000) + 'END' });
    store.run("INSERT INTO file_snapshots VALUES('snap',?,'turn','a.ts',1,'','test',NULL,NULL,400001,0,?,0,?,NULL)",
      target, '+another line of code\n'.repeat(400000) + '+END', new Date().toISOString());
    return { target, tool };
  } finally { store.close(); }
}

void app.whenReady().then(async () => {
  const { target, tool } = seed();
  const before = dbSize();
  let jobs = new DatabaseJobs(home);
  const search = query => jobs.run({ type: 'search', query });
  const output = page => jobs.run({ type: 'page', sessionId: target, kind: 'output', id: tool, query: 'page=' + page });
  const diff = page => jobs.run({ type: 'page', sessionId: target, kind: 'diff', id: 'snap', query: 'source=file_snapshot&path=a.ts&page=' + page });
  const check = list => assert.deepEqual(list.map(s => s.id), [target]);
  try {
    const start = performance.now();
    const cold = search('unique-needle-87').then(list => { check(list); return elapsed(start); });
    const first = output(0).then(value => ({ ...value, ms: elapsed(start) }));
    const second = diff(0).then(value => ({ ...value, ms: elapsed(start) }));
    const [coldMs, log, patch] = await Promise.all([cold, first, second]);
    assert.ok((await output(log.pages - 1)).text.endsWith('END'));
    assert.ok((await diff(patch.pages - 1)).text.endsWith('END'));
    const timed = async (q, expected = check) => {
      const t = performance.now();
      expected(await search(q));
      return elapsed(t);
    };
    const indexing = performance.now();
    while (await jobs.run({ type: 'index' })) { /* 运行时分批调度，这里连续执行以单独计量建索引开销。 */ }
    const indexMs = elapsed(indexing);
    const shortMs = await timed('末尾');
    const multiMs = await timed('构建记录 失败 Needle');
    const missMs = await timed('absent-word-392', list => assert.equal(list.length, 0));
    const all = list => assert.equal(list.length, 100);
    const commonMs = await timed('warnings', all);
    const middleMs = await timed('component-2345.ts', all);
    const repeatMs = await timed('COMPONENT-2345.ts', all);
    const commonPairMs = await timed('checked warnings', all);
    await jobs.close();
    jobs = new DatabaseJobs(home);
    const restartMs = await timed('生成失败');
    console.log(process.platform, process.arch, process.versions.electron, JSON.stringify({
      distinct, shifted, before, coldMs, logMs: log.ms, diffMs: patch.ms, indexMs, shortMs, multiMs, missMs, commonMs, middleMs, repeatMs, commonPairMs, restartMs, after: dbSize(),
    }));
  } finally { await jobs.close(); }
}).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(code => {
  rmSync(home, { recursive: true, force: true });
  app.exit(code);
});
