import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';
import { DatabaseJobs } from '../src/storage/database-jobs.ts';
import { indexLogs } from '../src/storage/log-search.ts';
import { artifactPage } from '../src/storage/artifact-blocks.ts';

const prefix = '日志'.repeat(12000);
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-log-search-'));
  const db = new Store(home);
  t.after(() => {
    if (db.db.isOpen) db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { id } = db.createSession({ workspaceId: 'personal', title: '项目构建' });
  const append = text => db.append(id, 'tool', 'tool_result', { output: { stdout: prefix + text } });
  return { db, home, id, append };
}

test('日志签名兼容单字、组合查询、代理对和大小写，碰撞时核对原文，追加和删除立即可见', t => {
  const { db, id, append } = fixture(t);
  append('🙂跨行\n某段MiXeD-42！');
  append('尾部🌱');
  db.append(id, 'user', 'user_message', { content: '关键词' });
  const find = query => db.sessions('personal', query).map(s => s.id);
  const queries = ['某', '尾部', '🌱', '🙂跨', '志🙂跨行', 'MiXed-42！', '构建 关键词 段mixed 尾部', '关键词 关键词'];
  for (const q of queries) assert.deepEqual(find(q), [id], q);
  assert.equal(db.get('SELECT count(*) n FROM log_search WHERE signature IS NULL').n, 2);
  while (indexLogs(db)) { /* 构建完所有批次 */ }
  for (const q of queries) assert.deepEqual(find(q), [id], q);
  assert.deepEqual(db.sessions('unrelated', '尾部'), []);
  assert.deepEqual(find('查询不到'), []);
  const { n } = db.get('SELECT length(signature) n FROM log_search LIMIT 1');
  assert.ok(n > 0 && n <= 4096);
  db.run('UPDATE log_search SET signature=?', Buffer.alloc(n, 255));
  assert.deepEqual(find('查询不到'), []);
  append('刚追加');
  assert.deepEqual(find('刚追加 尾部'), [id]);
  db.deleteSession(id);
  assert.equal(db.get('SELECT count(*) n FROM log_search').n, 0);
});

test('旧库升级可立即检索，在部分建索引、重启和整理后保持结果', async t => {
  const { db, home, id, append } = fixture(t);
  for (let i = 0; i < 20; i++) append('第' + i + '条');
  db.db.exec(`DROP TRIGGER queue_large_log; DROP TABLE log_search;
    CREATE INDEX large_tool_results ON events(session_id) WHERE type='tool_result' AND octet_length(payload_json)>=65536`);
  db.close();
  const migrated = new Store(home);
  try {
    assert.equal(migrated.sessions(undefined, '第19条')[0].id, id);
    assert.equal(indexLogs(migrated), true);
    const pending = migrated.get('SELECT count(*) n FROM log_search WHERE signature IS NULL').n;
    assert.ok(pending > 0 && pending < 20);
    assert.equal(migrated.sessions(undefined, '第1条 第19条')[0].id, id);
  } finally { migrated.close(); }
  const jobs = new DatabaseJobs(home);
  try {
    while (await jobs.run({ type: 'index' })) { /* 完成剩余批次 */ }
    await jobs.run({ type: 'compact' });
    assert.equal((await jobs.run({ type: 'search', query: '第19条' }))[0].id, id);
  } finally { await jobs.close(); }
  const reopened = new Store(home);
  try {
    assert.equal(indexLogs(reopened), false);
    assert.equal(reopened.sessions('personal', '第1条 第19条')[0].id, id);
  } finally { reopened.close(); }
});

test('独立调度搜索和两份首屏，同一产物顺序处理，整理等待在途缓存并阻止后续写入', async t => {
  const { db, home, id, append } = fixture(t);
  const a = append('A');
  const b = append('B');
  const jobs = new DatabaseJobs(home);
  const post = t.mock.method(Worker.prototype, 'postMessage');
  const page = (owner, signal) => jobs.run({ type: 'page', sessionId: id, kind: 'output', id: owner, query: 'page=0' }, signal);
  try {
    const search = jobs.run({ type: 'search', query: '项目构建' });
    const first = page(a);
    const duplicate = page(a);
    const second = page(b);
    const abort = new AbortController();
    const cancelled = page(b, abort.signal);
    const compact = jobs.run({ type: 'compact' });
    const after = page(a);
    const calls = post.mock.calls.filter(c => c.arguments[0]?.job);
    assert.deepEqual(calls.map(c => c.arguments[0].job.type), ['search', 'page', 'page']);
    assert.equal(new Set(calls.map(c => c.this)).size, 3);
    abort.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    assert.equal((await search)[0].id, id);
    assert.deepEqual(await first, await duplicate);
    assert.ok((await second).pages > 1);
    const stats = await compact;
    assert.ok(stats.before.cacheBytes > 0);
    assert.equal(stats.after.cacheBytes, 0);
    assert.deepEqual(await after, await first);
    assert.equal(db.get('SELECT count(*) n FROM artifact_cache').n, 1);
    assert.equal(post.mock.calls.filter(c => c.arguments[0]?.job?.type === 'page').length, 4);
  } finally { await jobs.close(); }
});

test('取消已派发的检索和预览，停止压缩且不残留半份缓存', async t => {
  const { db, home, id, append } = fixture(t);
  const owner = append('末尾');
  const jobs = new DatabaseJobs(home);
  try {
    const controller = new AbortController();
    const search = jobs.run({ type: 'search', query: '末尾' }, controller.signal);
    const page = jobs.run({ type: 'page', sessionId: id, kind: 'output', id: owner, query: 'page=0' }, controller.signal);
    controller.abort();
    await Promise.all([search, page].map(p => assert.rejects(p, { code: 40901 })));
    assert.equal((await jobs.run({ type: 'search', query: '末尾' }))[0].id, id);
  } finally { await jobs.close(); }
  let checks = 0;
  assert.throws(() => artifactPage(db, id, 'output', owner, new URLSearchParams('page=0'), () => {
    if (++checks === 3) throw new Error('cancel');
  }), /cancel/);
  assert.equal(db.get('SELECT count(*) n FROM artifact_blocks').n, 0);
});

test('短样本和最近的精确命中跳过原文查询，跨样本不误报，不缓存整个会话结果', t => {
  const { db, id } = fixture(t);
  const text = 'Warnings🌱' + '首'.repeat(8000) + '工具ÄÖ-1' + '内'.repeat(24000) + '末尾校验';
  db.append(id, 'tool', 'tool_result', { output: text });
  indexLogs(db);
  const sample = db.get('SELECT sample FROM log_search').sample;
  assert.ok(Buffer.byteLength(sample) <= 290 && !sample.includes('\uFFFD'));
  const probe = t.mock.method(db.db, 'prepare');
  const reads = () => probe.mock.calls.filter(c => c.arguments[0].includes('payload_json')).length;
  const find = q => db.sessions('personal', q).map(s => s.id);
  assert.deepEqual(find('WARNINGS🌱 校验'), [id]);
  assert.equal(reads(), 0);
  assert.deepEqual(find('工具äö-1'), [id]);
  assert.equal(reads(), 1);
  assert.deepEqual(find('工具ÄÖ-1'), [id]);
  assert.equal(reads(), 1);
  assert.deepEqual(find('首内'), []);
  const extra = db.createSession({ workspaceId: 'personal' }).id;
  db.append(extra, 'tool', 'tool_result', { output: text });
  assert.deepEqual(find('工具äö-1').sort(), [id, extra].sort());
  db.deleteSession(id);
  assert.deepEqual(find('工具äö-1'), [extra]);
});

test('旧位图升级期间仍可查询，后台补样本后重启可用', t => {
  const { db, home, id, append } = fixture(t);
  append('服务就绪');
  indexLogs(db);
  db.db.exec(`DROP INDEX log_ranges_pending; ALTER TABLE log_search DROP COLUMN segments; ALTER TABLE log_search DROP COLUMN sample;
    CREATE INDEX log_pending ON log_search(event_id) WHERE signature IS NULL`);
  db.close();
  const migrated = new Store(home);
  try {
    assert.equal(migrated.sessions(undefined, '服务就绪')[0].id, id);
    assert.equal(indexLogs(migrated), true);
    assert.equal(indexLogs(migrated), false);
  } finally { migrated.close(); }
  const reopened = new Store(home);
  try {
    assert.ok(reopened.get('SELECT sample FROM log_search').sample.includes('服务就绪'));
    assert.equal(reopened.sessions(undefined, '服务就绪')[0].id, id);
  } finally { reopened.close(); }
});

test('样本外关键词只在相同片段中复用，跨段查询逐条核对，重启可用', t => {
  const { db, home } = fixture(t);
  const head = ('x'.repeat(3210) + 'Shared-🌱').padEnd(65533, 'x') + 'ABC';
  const ids = [];
  for (let i = 0; i < 6; i++) {
    const { id } = db.createSession({ workspaceId: 'personal' });
    ids.push(id);
    const tail = (i % 2 ? 'DEF' : 'ghi').padEnd(90000, 'y') + i;
    db.append(id, 'tool', 'tool_result', { content: head + tail });
  }
  while (indexLogs(db)) { /* 完成 */ }
  const rows = db.all('SELECT sample,segments FROM log_search');
  assert.ok(rows.every(r => !r.sample.includes('shared') && !r.sample.includes('abcdef')));
  const keys = rows.map(r => r.segments.split(',')[0]).filter(Boolean);
  assert.equal(keys.length, 5);
  assert.equal(new Set(keys).size, 1);
  const { n } = db.get('SELECT length(signature) n FROM log_search LIMIT 1');
  db.run('UPDATE log_search SET signature=?', Buffer.alloc(n, 255));
  db.close();
  const reopened = new Store(home);
  try {
    const find = q => reopened.sessions('personal', q).map(s => s.id).sort();
    const prepare = reopened.db.prepare.bind(reopened.db);
    const reads = [];
    t.mock.method(reopened.db, 'prepare', sql => {
      const stmt = prepare(sql);
      if (sql.includes('payload_json')) reads.push(t.mock.method(stmt, 'get'));
      return stmt;
    });
    assert.deepEqual(find('SHARED-🌱'), [...ids].sort());
    assert.equal(reads.reduce((n, get) => n + get.mock.callCount(), 0), 2);
    assert.deepEqual(find('abcdef'), [ids[1], ids[3], ids[5]].sort());
    assert.deepEqual(find('shared-🌱 abcGHI'), [ids[0], ids[2], ids[4]].sort());
    assert.deepEqual(find('abcXXX'), []);
    assert.deepEqual(reopened.sessions('unrelated', 'shared-🌱'), []);
  } finally { reopened.close(); }
});

test('旧片段索引后台补正文范围，转义文本回退，并排除元数据中的同名词', t => {
  const { db, home, id } = fixture(t);
  const a = db.append(id, 'tool', 'tool_result', { title: 'only-metadata', output: '甲'.repeat(23000) + '正文🌱' });
  const b = db.append(id, 'tool', 'tool_result', { content: '甲'.repeat(12000) + '\n内容A' + '乙'.repeat(14000) });
  while (indexLogs(db)) { /* 完成 */ }
  db.db.exec('DROP INDEX log_ranges_pending; ALTER TABLE log_search DROP COLUMN raw_start; ALTER TABLE log_search DROP COLUMN raw_bytes;' +
    ' CREATE INDEX log_segments_pending ON log_search(event_id) WHERE segments IS NULL OR sample IS NULL');
  db.close();
  const upgraded = new Store(home);
  try {
    assert.equal(upgraded.sessions('personal', '内容A')[0].id, id);
    while (indexLogs(upgraded)) { /* 补齐旧记录 */ }
    assert.ok(upgraded.get('SELECT raw_start FROM log_search WHERE event_id=?', a).raw_start > 1);
    assert.equal(upgraded.get('SELECT raw_start FROM log_search WHERE event_id=?', b).raw_start, 0);
    const { size } = upgraded.get('SELECT length(signature) size FROM log_search LIMIT 1');
    upgraded.run('UPDATE log_search SET signature=?', Buffer.alloc(size, 255));
    assert.deepEqual(upgraded.sessions('personal', 'only-metadata'), []);
    assert.equal(upgraded.sessions('personal', '内容')[0].id, id);
  } finally { upgraded.close(); }
});

test('复用片段位图时重新计算跨段窗口，超出复用范围的正文仍可搜索', t => {
  const { db, id } = fixture(t);
  const size = 65536;
  const tail = ('cde' + 'x'.repeat(size - 5) + '盛放').repeat(3);
  const add = (owner, marker) => db.append(owner, 'tool', 'tool_result', {
    content: marker.padEnd(size - 2, 'a') + marker + tail + '结束🧭' + 'y'.repeat(4000),
  });
  add(id, 'AB');
  const other = db.createSession({ workspaceId: 'personal' }).id;
  add(other, 'XY');
  while (indexLogs(db)) { /* 完成 */ }
  assert.deepEqual(db.sessions(undefined, 'ABcde').map(s => s.id), [id]);
  assert.deepEqual(db.sessions(undefined, 'XYcde').map(s => s.id), [other]);
  for (const q of ['盛放cde', '盛放结束', '结束🧭']) assert.equal(db.sessions(undefined, q).length, 2);
});

test('索引独立于前台线程，收到交互请求后提前结束批次，整理等待所有在途任务', async t => {
  const { db, id, append, home } = fixture(t);
  for (let i = 0; i < 45; i++) append('回填' + i);
  const jobs = new DatabaseJobs(home);
  const post = t.mock.method(Worker.prototype, 'postMessage');
  try {
    const background = jobs.run({ type: 'index' });
    const search = jobs.run({ type: 'search', query: '回填44' });
    const compact = jobs.run({ type: 'compact' });
    const calls = post.mock.calls.filter(call => call.arguments[0]?.job);
    assert.deepEqual(calls.map(call => call.arguments[0].job.type), ['index', 'search']);
    assert.notEqual(calls[0].this, calls[1].this);
    assert.equal(Atomics.load(calls[0].arguments[0].flag, 1), 1);
    assert.equal(await background, true);
    assert.equal((await search)[0].id, id);
    await compact;
    const total = () => db.get('SELECT count(*) n FROM log_search WHERE signature IS NOT NULL').n;
    assert.equal(total(), 1);
    while (await jobs.run({ type: 'index' })) { /* 完成 */ }
    assert.equal(total(), 45);
  } finally { await jobs.close(); }
});

test('首屏不释放预览线程，可取消剩余分块，重试生成完整缓存', async t => {
  const { db, id, home } = fixture(t);
  const owner = db.append(id, 'tool', 'tool_result', { output: '输出🌱\n'.repeat(900000) });
  const jobs = new DatabaseJobs(home);
  const request = { type: 'page', sessionId: id, kind: 'output', id: owner, query: 'page=0' };
  const abort = new AbortController();
  let first;
  try {
    const pending = jobs.run(request, abort.signal, preview => {
      first = preview;
      assert.ok(jobs.foregroundBusy);
      abort.abort();
    });
    await assert.rejects(pending, { code: 40901 });
    assert.ok(first.text.startsWith('输出🌱'));
    assert.equal(db.get('SELECT count(*) n FROM artifact_blocks').n, 0);
    const complete = await jobs.run(request);
    assert.equal(complete.text, first.text);
    assert.ok(complete.pages > 1);
    assert.deepEqual(await jobs.run(request, undefined, () => assert.fail('缓存命中不重复发送首屏')), complete);
  } finally { await jobs.close(); }
});

test('连续两批首屏只投递一次，复用预览线程回填索引，整理不打断剩余分页', { timeout: 20000 }, async t => {
  const { db, home, id } = fixture(t);
  const keys = Array.from({ length: 4 }, (_, i) =>
    db.append(id, 'tool', 'tool_result', { output: '日志-' + i + '\n' + 'x'.repeat(2200000) + 'End' + i }));
  const jobs = new DatabaseJobs(home);
  const post = t.mock.method(Worker.prototype, 'postMessage');
  const requests = () => post.mock.calls.filter(c => c.arguments[0]?.job);
  const page = (owner, n, show) => jobs.run({ type: 'page', sessionId: id, kind: 'output', id: owner, query: 'page=' + n }, undefined, show);
  try {
    for (let round = 0; round < 2; round++) {
      const seen = [];
      const first = keys.map((owner, i) => page(owner, 0, value => {
        assert.ok(value.text.startsWith('日志-' + i));
        seen.push(i);
      }));
      const duplicate = page(keys[0], 0);
      const compact = jobs.run({ type: 'compact' });
      const results = await Promise.all(first);
      assert.deepEqual(seen.sort(), [0, 1, 2, 3]);
      assert.deepEqual(await duplicate, results[0]);
      assert.equal((await compact).after.cacheBytes, 0);
      assert.equal(db.get('SELECT count(*) n FROM artifact_blocks').n, 0);
      assert.ok(requests().some(c => c.arguments[0].progressive && Atomics.load(c.arguments[0].flag, 1)));
    }
    const workers = new Set(requests().filter(c => c.arguments[0].job.type === 'page').map(c => c.this));
    assert.equal(workers.size, 2);
    while (await jobs.run({ type: 'index' })) { /* 等待回填 */ }
    assert.ok(workers.has(requests().at(-1).this));
    assert.equal(db.get('SELECT count(*) n FROM log_search WHERE signature IS NULL').n, 0);
    const first = await page(keys[3], 0);
    assert.ok((await page(keys[3], first.pages - 1)).text.endsWith('End3'));
  } finally { await jobs.close(); }
});

test('首屏让出时取消不会重新入队或残留缓存', async t => {
  const { db, home, id } = fixture(t);
  const jobs = new DatabaseJobs(home);
  const abort = new AbortController();
  const owners = Array.from({ length: 3 }, (_, i) =>
    db.append(id, 'tool', 'tool_result', { output: '第' + i + '份\n' + '大'.repeat(750000) }));
  try {
    const work = owners.map((owner, i) => jobs.run(
      { type: 'page', sessionId: id, kind: 'output', id: owner, query: 'page=0' },
      i === 0 ? abort.signal : undefined, () => { if (i === 0) abort.abort(); }));
    await assert.rejects(work[0], { code: 40901 });
    await Promise.all(work.slice(1));
    assert.equal(db.get('SELECT count(*) n FROM artifact_blocks WHERE owner_id=?', owners[0]).n, 0);
    assert.equal(db.get('SELECT count(*) n FROM artifact_cache').n, 2);
  } finally { await jobs.close(); }
});

test('超大体量预览只占一路，小产物继续使用第二个预览线程', async t => {
  const { db, home, id } = fixture(t);
  const owners = Array.from({ length: 3 }, (_, i) =>
    db.append(id, 'tool', 'tool_result', { output: '体量-' + i + '\n' + 'x'.repeat(2200000) + 'End' + i }));
  const jobs = new DatabaseJobs(home);
  const post = t.mock.method(Worker.prototype, 'postMessage');
  const requests = () => post.mock.calls.filter(c => c.arguments[0]?.job);
  const page = (owner, large) => jobs.run({
    type: 'page', sessionId: id, kind: 'output', id: owner, query: 'page=0', ...(large ? { large: true } : {}),
  });
  try {
    const firstLarge = page(owners[0], true);
    const secondLarge = page(owners[1], true);
    const small = page(owners[2], false);
    const started = requests();
    assert.equal(started.filter(call => call.arguments[0].job.large).length, 1);
    assert.equal(started.length, 2);
    await Promise.all([firstLarge, secondLarge, small]);
    assert.equal(new Set(requests().map(call => call.this)).size, 2);
    assert.ok(db.artifactBytes(id, 'output', owners[0], 'page=0') > 2_000_000);
  } finally { await jobs.close(); }
});

test('长历史预热只创建一个轻量线程，首次预览复用该线程，关闭后不再启动', async t => {
  const { db, id, home } = fixture(t);
  const owner = db.append(id, 'tool', 'tool_result', { output: '长日志🌱'.repeat(320000) });
  const jobs = new DatabaseJobs(home);
  const post = t.mock.method(Worker.prototype, 'postMessage');
  try {
    await Promise.all([jobs.preparePreview(), jobs.preparePreview()]);
    assert.equal(db.get('SELECT count(*) n FROM artifact_blocks').n, 0);
    const page = await jobs.run({ type: 'page', sessionId: id, kind: 'output', id: owner, query: 'page=last' });
    assert.ok(page.text.endsWith('长日志🌱'));
    await jobs.preparePreview();
  } finally { await jobs.close(); }
  await jobs.preparePreview();
  const requests = post.mock.calls.filter(c => c.arguments[0]?.job);
  assert.deepEqual(requests.map(c => c.arguments[0].job.type), ['prepare', 'page']);
  assert.equal(requests[0].this, requests[1].this);
});
