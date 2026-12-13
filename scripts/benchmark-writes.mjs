import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { app } from 'electron';
import { Store } from '../electron/dist/src/storage/db.js';
import { artifactPage } from '../electron/dist/src/storage/artifact-blocks.js';

const home = mkdtempSync(join(tmpdir(), 'creaone-writes-'));
app.setPath('userData', home);
app.setPath('sessionData', home);
const round = n => +n.toFixed(2);
const percentile = (samples, p) => round([...samples].sort((a, b) => a - b)[Math.ceil(p * samples.length) - 1]);

void app.whenReady().then(async () => {
  const store = new Store(home);
  try {
    const { id } = store.createSession({ workspaceId: store.workspaces()[0].id, title: '压力测试' });
    const stdout = Array.from({ length: 4096 }, (_, n) =>
      'src/components/file-' + n + '.ts 校验通过  ' + (n * 76379).toString(16) + '   0 warnings 0 errors\n').join('');
    const columns = Array.from({ length: 16 }, (_, i) => '列' + i);
    const rows = Array.from({ length: 1000 }, (_, i) =>
      Object.fromEntries(columns.map((c, j) => [c, j ? 'row-' + i + '-' + j : i])));
    const table = { kind: 'table', payload: { title: '校验结果', columns, rows } };
    const tools = [], tables = [], gaps = [];
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      gaps.push(now - last);
      last = now;
    }, 5);
    let output, preview;
    const start = performance.now();
    try {
      for (let n = 0; n < 60; n++) {
        const before = performance.now();
        output = store.append(id, 'tool', 'tool_result', { toolName: 'run_shell', output: { stdout: stdout + 'tail-' + n } });
        tools.push(performance.now() - before);
        await setImmediate();
        if (n % 5 === 0) {
          const begin = performance.now();
          preview = store.append(id, 'tool', 'artifact_preview', table);
          tables.push(performance.now() - begin);
          await setImmediate();
        }
      }
    } finally { clearInterval(timer); }
    const elapsedMs = round(performance.now() - start);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const dbBytes = statSync(join(home, 'creaone.sqlite')).size;
    const blocks = store.get('SELECT count(*) AS n FROM artifact_blocks').n;
    const result = { elapsedMs, toolP95: percentile(tools, .95), tableP95: percentile(tables, .95),
      timerMax: round(Math.max(0, ...gaps)), dbBytes, blocks };
    console.log(process.platform, process.arch, process.versions.electron, JSON.stringify(result));
    assert.equal(blocks, 0, '未查看的产物不应生成分块');
    assert.equal(store.sessions(undefined, 'tail-59')[0].id, id);
    assert.equal(store.get('SELECT count(*) AS n FROM events WHERE session_id=?', id).n, 72);
    const read = (kind, owner, page) => artifactPage(store, id, kind, owner, new URLSearchParams({ page: String(page) }));
    assert.ok(read('output', output, read('output', output, 0).pages - 1).text.endsWith('tail-59'));
    assert.equal(read('table', preview, read('table', preview, 0).pages - 1).rows.at(-1)['列0'], 999);
  } finally { store.close(); }
}).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(code => {
  rmSync(home, { recursive: true, force: true });
  app.exit(code);
});
