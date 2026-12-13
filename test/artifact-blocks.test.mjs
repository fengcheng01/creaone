import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';
import { artifactPage } from '../src/storage/artifact-blocks.ts';
import { formatToolText } from '../common/tool-text.ts';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-blocks-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const workspaceId = store.workspaces()[0].id;
  const id = store.createSession({ workspaceId }).id;
  const other = store.createSession({ workspaceId }).id;
  const read = (kind, owner, page, params = {}, session = id) =>
    artifactPage(store, session, kind, owner, new URLSearchParams({ ...params, page: String(page) }));
  const count = () => store.get('SELECT count(*) AS n FROM artifact_blocks').n;
  return { store, id, other, read, count };
}

test('工具分块支持跳至末页，跨页保留换行和代理对，已建索引的正文不再整份读取', t => {
  const { store, id, other, read, count } = fixture(t);
  const content = '🧭'.repeat(50000) + '\r\n' + '逐行输出\n'.repeat(20000);
  const args = { path: 'a', content };
  const output = { stdout: content + '最后一行', exitCode: 0 };
  const call = store.append(id, 'tool', 'tool_call', { args });
  const result = store.append(id, 'tool', 'tool_result', { output });
  assert.equal(count(), 0, '写入时不压缩未打开的正文');
  read('args', call, 0);
  read('output', result, 0);
  assert.ok(count() > 10);
  const payloads = store.historyPage(id, undefined, true).events.map(event => event.payload);
  assert.equal(payloads[0].argsRef, call);
  assert.equal(payloads[1].outputRef, result);
  const probe = t.mock.method(store.db, 'prepare');
  for (const [kind, owner, value] of [['args', call, args], ['output', result, output]]) {
    const { pages } = read(kind, owner, 0);
    assert.ok(read(kind, owner, pages - 1).text.length > 0);
    const parts = Array.from({ length: pages }, (_, i) => read(kind, owner, i).text);
    assert.ok(parts.every(part => part.length <= 8192 && part.isWellFormed()));
    assert.equal(parts.join(''), formatToolText(value));
    for (const bad of [-1, '2.1', '1e2', '01', pages]) assert.throws(() => read(kind, owner, bad), { code: 40001 });
  }
  assert.ok(probe.mock.calls.every(call => !call.arguments[0].includes('payload_json')));
  assert.throws(() => read('output', result, 0, {}, other), { code: 40401 });
  assert.throws(() => read('args', result, 0), { code: 40401 });
  assert.throws(() => read('diff', result, 0, { source: 'output', path: '' }), { code: 40001 });
  store.deleteSession(id);
  assert.equal(count(), 0);
  assert.equal(store.get('SELECT count(*) AS n FROM event_summaries').n, 0);
});

test('旧快照首次展开生成索引，长单行、CRLF 与多字节文本可以完整拼回，工作树变更使旧块失效', t => {
  const { store, id, other, read, count } = fixture(t);
  const path = 'src/项目 + 新.ts';
  const diff = '+a\r\n'.repeat(320) + '-' + 'x'.repeat(16382) + '🌱'.repeat(12000) + '\r\n+完毕';
  store.run("INSERT INTO file_snapshots VALUES('snap',?,'t',?,1,'','hash',NULL,NULL,1,0,?,0,?)", id, path, diff, new Date().toISOString());
  const params = { source: 'file_snapshot', path };
  assert.equal(count(), 0);
  const { pages } = read('diff', 'snap', 0, params);
  assert.equal(count(), pages + 1);
  const chunks = Array.from({ length: pages }, (_, i) => read('diff', 'snap', i, params).text);
  assert.equal(chunks[0], '+a\r\n'.repeat(160));
  assert.ok(chunks.every(text => text.isWellFormed() && text.length <= 16385));
  assert.equal(chunks.join(''), diff);
  assert.throws(() => read('diff', 'snap', 0, { ...params, path: 'other' }), { code: 40401 });
  assert.throws(() => read('diff', 'snap', 0, params, other), { code: 40401 });
  store.createAgentTask({ id: 'worker', sessionId: id, parentTurnId: 't', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: 'frontend', taskPrompt: '检查', mode: 'workspace_write', modelId: 'demo' });
  for (const diffText of ['+旧', '+新']) {
    store.updateAgentTask('worker', { files: [{ filePath: path, diffText }] });
    assert.equal(read('diff', 'worker', 0, { source: 'worktree_task', path }).text, diffText);
  }
});

test('表格按字节和行数分块，搜索排序跨页且图表维持原始顺序', t => {
  const { store, id, read, other } = fixture(t);
  const rows = Array.from({ length: 100 }, (_, i) => ({ n: i, label: 'row-' + i, text: 'x'.repeat(10000) }));
  const event = store.append(id, 'tool', 'artifact_preview', { kind: 'table', payload: { title: '样本', columns: ['n', 'label', 'text'], rows } });
  const compact = store.historyPage(id, undefined, true).events[0].payload.payload;
  assert.equal(compact.rowCount, 100);
  assert.deepEqual(compact.rows, []);
  const part = read('table', event, 0);
  assert.ok(part.rows.length < 30);
  const all = Array.from({ length: part.pages }, (_, i) => read('table', event, i).rows).flat();
  assert.deepEqual(all, rows);
  const filter = read('table', event, 0, { q: 'ROW-9', column: 'n', dir: 'desc' });
  assert.deepEqual(filter.indices, [99, 98, 97, 96, 95, 94, 93, 92, 91, 90, 9]);
  assert.equal(filter.rows[0].n, 99);
  assert.equal(filter.chartRows[0].n, 0);
  assert.ok(!Object.hasOwn(filter.chartRows[0], 'text'));
  assert.deepEqual(read('table', event, 0, { q: '不存在' }).rows, []);
  assert.throws(() => read('table', event, 0, {}, other), { code: 40401 });
  assert.throws(() => read('table', event, 0, { column: 'missing', dir: 'asc' }), { code: 40001 });
});
