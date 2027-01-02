import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { createKeychain } from '../electron/keychain.ts';
import { seedArtifacts } from '../scripts/artifact-fixture.mjs';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';

test('紧凑历史保留早期产物与交付信息，详情仅对当前会话可见，按筛选顺序导出', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-artifacts-'));
  const db = new Store(home);
  t.after(() => {
    if (db.db.isOpen) db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const workspaceId = db.workspaces()[0].id;
  const id = db.transaction(() => seedArtifacts(db, workspaceId));
  const other = db.createSession({ workspaceId }).id;
  const files = [{ filePath: '子目录/a+b #.js', additions: 1, deletions: 0, reverted: false, diffText: '+123' }];
  const checkpoint = { sessionId: id, id: 'cp', turnId: 't', harnessId: 'creaone-native', beforeTree: 'before', afterTree: 'after',
    createdAt: new Date().toISOString(), reverted: false, files };
  db.insertCheckpoint({ ...checkpoint, repoRoot: home, beforeRef: 'b', afterRef: 'a' });
  db.append(id, 'tool', 'checkpoint_created', { checkpoint });
  db.createAgentTask({ id: 'worker', sessionId: id, parentTurnId: 't', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: 'frontend', taskPrompt: '检查', mode: 'workspace_write', modelId: 'demo' });
  db.updateAgentTask('worker', { status: 'completed', files });
  const log = '大段文本'.repeat(3000);
  db.append(id, 'tool', 'tool_result', { toolName: 'write_file', ok: true, output: { path: 'a', log } });
  db.append(id, 'tool', 'tool_result', { toolName: 'run_project_action', output: { status: 'failed', logExcerpt: log } });
  assert.ok(db.artifactBytes(id, 'diff', 'snap-0', new URLSearchParams({ page: '0', source: 'file_snapshot', path: 'batch-0.ts' }).toString()) > 0);
  assert.ok(db.artifactBytes(id, 'diff', 'cp', new URLSearchParams({ page: '0', source: 'git_checkpoint', path: files[0].filePath }).toString()) > 0);
  assert.ok(db.artifactBytes(id, 'diff', 'worker', new URLSearchParams({ page: '0', source: 'worktree_task', path: files[0].filePath }).toString()) > 0);
  for (let i = 0; i < 24; i++) db.append(id, 'user', 'user_message', { turnId: 'later-' + i, content: '继续' });
  db.close();

  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  try {
    const request = async (sessionId, path, body, status = 200) => {
      const response = await fetch(runtime.config.baseUrl + '/sessions/' + sessionId + '/' + path, {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body),
        headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      });
      assert.equal(response.status, status, path);
      return (await response.json()).data;
    };
    const read = path => request(id, path);
    const page = await read('history?view=compact');
    const previous = await read('history?view=compact&before=' + page.before);
    assert.ok(Buffer.byteLength(JSON.stringify([page, previous])) < 50_000);
    const payload = (type, tool) => page.context.find(e => e.type === type && (!tool || e.payload.toolName === tool)).payload;
    assert.equal(payload('tool_result', 'write_file').output.path, 'a');
    const action = payload('tool_result', 'run_project_action');
    assert.equal(action.output.status, 'failed');
    assert.ok(action.output.logExcerpt.endsWith(log.slice(-1024)));
    assert.equal((await read('output/' + action.outputRef)).logExcerpt, log);
    assert.equal(payload('checkpoint_created').checkpoint.files[0].diffText, '');
    assert.equal(payload('snapshot_created').snapshot.diffText, '');
    const table = payload('artifact_preview').payload;
    assert.equal(table.rowCount, 1000);
    assert.deepEqual(table.rows, []);
    const args = previous.events.find(e => e.payload.argsRef);
    const output = previous.events.find(e => e.payload.outputRef);
    assert.equal(output.id, output.payload.outputRef);
    assert.equal(args.id, args.payload.argsRef);
    const inspect = new Store(home, true);
    try {
      assert.ok(inspect.artifactBytes(id, 'output', output.id, 'page=0') > 0);
      assert.ok(inspect.artifactBytes(id, 'args', args.id, 'page=0') > 0);
      assert.ok(inspect.artifactBytes(id, 'table', table.eventId, 'page=0') > 0);
    } finally { inspect.close(); }
    assert.match((await read('output/' + output.id)).stdout, /end-of-log-0$/u);
    assert.equal((await read('args/' + args.id)).rows[999]['列35'], 'cell-999-35');
    assert.equal((await read('table/' + table.eventId)).rows.length, 1000);
    await request(id, 'output/' + args.id, undefined, 404);
    for (const path of ['output/' + output.id, 'args/' + args.id, 'table/' + table.eventId]) {
      await request(other, path, undefined, 404);
    }
    for (const [endpoint, source, key, file] of [['snapshots', 'file_snapshot', 'snap-0', 'batch-0.ts'],
      ['checkpoints', 'git_checkpoint', 'cp', files[0].filePath], ['tasks', 'worktree_task', 'worker', files[0].filePath]]) {
      const list = await read(endpoint + '?view=compact');
      assert.equal((list[0].files?.[0] ?? list[0]).diffText, '');
      const path = 'diff/' + key + '?' + new URLSearchParams({ source, path: file });
      const diff = await read(path);
      if (endpoint === 'snapshots') assert.match(diff, /item5999/u);
      else assert.equal(diff, '+123');
      await request(other, path, undefined, 404);
      await request(id, path + 'invalid', undefined, 404);
    }
    const eventId = table.eventId;
    for (const indices of [[0, 0], [-1], [1000]]) await request(id, 'export/table', { eventId, indices }, 400);
    await request(other, 'export/table', { eventId, indices: [0] }, 404);
    const result = await request(id, 'export/table', { eventId, indices: [999, 500, 0] });
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(result.filePath);
    assert.deepEqual(book.worksheets[0].getColumn(1).values.slice(1), ['列0', 999, 500, 0]);
    const original = await read('history?before=' + page.before);
    assert.equal(original.events.find(e => e.id === table.eventId).payload.payload.rows.length, 1000);
    assert.match(original.events.find(e => e.id === output.id).payload.output.stdout, /end-of-log-0$/u);
  } finally {
    await runtime.close();
  }
});

test('首屏流仅用于未排序和未过滤的首页，末行校验失败时发送错误并丢弃缓存', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-progressive-'));
  const db = new Store(home);
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  const { id } = db.createSession({ workspaceId: 'personal' });
  const rows = Array.from({ length: 200 }, (_, n) => ({ n, text: '构建🌱'.repeat(500) }));
  const append = rows => db.append(id, 'tool', 'artifact_preview', { kind: 'table', title: '结果', columns: ['n', 'text'], rows });
  const ok = append(rows);
  const bad = append([...rows, { n: {} }]);
  const sorted = append(rows);
  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  try {
    const get = (event, q = '') => fetch(runtime.config.baseUrl + '/sessions/' + id + '/table/' + event + '?page=0' + q, {
      headers: { Authorization: 'Bearer ' + runtime.config.token, Accept: 'application/x-ndjson' },
    });
    const stream = async owner => {
      const res = await get(owner);
      assert.match(res.headers.get('content-type'), /ndjson/);
      const messages = (await res.text()).trim().split('\n').map(line => JSON.parse(line));
      assert.equal(messages.length, 2);
      assert.deepEqual(Object.keys(messages[0].preview), ['rows']);
      return messages;
    };
    const [first, last] = await stream(ok);
    assert.deepEqual(first.preview.rows, last.data.rows);
    assert.equal(last.data.indices.length, rows.length);
    assert.equal(last.data.chartRows.length, 12);
    assert.deepEqual((await (await get(ok)).json()).data, last.data);
    assert.equal((await stream(bad))[1].code, 40001);
    assert.equal(db.get('SELECT count(*) n FROM artifact_blocks WHERE owner_id=?', bad).n, 0);
    const filtered = await (await get(sorted, '&column=n&dir=desc&q=199')).json();
    assert.deepEqual(filtered.data.indices, [199]);
  } finally { await runtime.close(); }
});
