import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { artifactPage, cacheBudget } from '../src/storage/artifact-blocks.ts';
import { DatabaseJobs } from '../src/storage/database-jobs.ts';
import { Store } from '../src/storage/db.ts';
import { databaseStats, storageOverview } from '../src/storage/maintenance.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { versionStorage } from '../src/storage/version-storage.ts';

const output = '大日志🌱'.repeat(16000) + 'Last-Tag 尾部';
function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-maintenance-')));
  const store = new Store(home);
  const id = store.createSession({ workspaceId: 'personal', title: '计划复测' }).id;
  t.after(() => {
    if (store.db.isOpen) store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, id, store };
}

test('大日志不重复建立全文索引，保留跨事件检索和事务回滚', t => {
  const { id, store } = fixture(t);
  assert.throws(() => store.transaction(() => {
    store.append(id, 'tool', 'tool_result', { output });
    throw new Error('abort');
  }), /abort/);
  assert.equal(store.get('SELECT count(*) n FROM event_summaries').n, 0);
  assert.equal(store.sessions(undefined, 'last-tag').length, 0);
  store.append(id, 'user', 'user_message', { content: '小消息' });
  const event = store.append(id, 'tool', 'tool_result', { output });
  assert.equal(store.get('SELECT count(*) n FROM events_fts WHERE entry_id=?', event).n, 0);
  assert.deepEqual(store.sessions('personal', '复测 小消息 last-tag 尾部').map(s => s.id), [id]);
  assert.equal(store.sessions('another', '尾部').length, 0);
  assert.equal(store.sessions(undefined, '尾部 不匹配').length, 0);
});

test('升级恢复旧分块用量，超预算整份淘汰，会话删除后不残留缓存', t => {
  const { id, home, store } = fixture(t);
  const first = store.append(id, 'tool', 'tool_result', { output });
  const second = store.append(id, 'tool', 'tool_result', { output: output + '2' });
  const page = (db, owner) => artifactPage(db, id, 'output', owner, new URLSearchParams('page=0'));
  const before = page(store, first);
  const bytes = store.get('SELECT sum(length(body)) n FROM artifact_blocks').n;
  assert.ok(bytes > 0);
  store.db.exec('DROP TRIGGER clear_cache_size; DROP TABLE artifact_cache');
  store.close();
  const db = new Store(home);
  try {
    assert.equal(databaseStats(db).cacheBytes, bytes);
    db.run('UPDATE artifact_cache SET bytes=?', cacheBudget);
    page(db, second);
    assert.equal(db.get('SELECT count(*) n FROM artifact_blocks WHERE owner_id=?', first).n, 0);
    assert.ok(databaseStats(db).cacheBytes > 0);
    assert.deepEqual(page(db, first), before);
    db.deleteSession(id);
    assert.equal(databaseStats(db).cacheBytes, 0);
  } finally { db.close(); }
});

test('运行时整理回收空闲页和旧索引，保留原文、全文搜索和分页', async t => {
  const { home, id, store } = fixture(t);
  const event = store.append(id, 'tool', 'tool_result', { output });
  store.run('INSERT INTO events_fts VALUES (?,?,?)', id, event, 'Last-Tag');
  store.db.exec('CREATE TABLE unused AS SELECT zeroblob(2097152); DROP TABLE unused');
  store.close();
  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  const { baseUrl, token } = runtime.config;
  const request = (path, body) => fetch(baseUrl + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = async (...args) => {
    const response = await request(...args);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result).slice(0, 160));
    return result.data;
  };
  try {
    const page = '/sessions/' + id + '/output/' + event + '?page=';
    assert.equal((await fetch(baseUrl + '/app/storage')).status, 401);
    assert.equal((await request('/app/storage/compact', { unknown: true })).status, 400);
    assert.equal((await request(page + '-1')).status, 400);
    const { pages } = await data(page + '0');
    const stats = await data('/app/storage');
    const overview = await data('/app/storage/overview');
    assert.equal(overview.database.diskBytes, stats.diskBytes);
    assert.ok(overview.totalBytes >= overview.database.diskBytes);
    assert.equal((await fetch(baseUrl + '/app/storage/overview')).status, 401);
    const reminder = await data('/app/storage/reminder');
    assert.equal(reminder.needed, false);
    assert.ok(stats.freeBytes > 0 && stats.cacheBytes > 0);
    // 在工作线程真正开始整理前暂停，确定性地检查同一时刻的读写权限。
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const run = DatabaseJobs.prototype.run;
    t.mock.method(DatabaseJobs.prototype, 'run', async function (job) {
      if (job.type === 'compact') {
        started.resolve();
        await resume.promise;
      }
      return run.call(this, job);
    });
    const compact = data('/app/storage/compact', {});
    try {
      await Promise.race([started.promise, compact]);
      assert.equal((await request('/sessions', { workspaceId: 'personal' })).status, 409);
      assert.equal((await request('/app/storage/compact', {})).status, 409);
      assert.equal((await request('/sessions')).status, 200);
    } finally { resume.resolve(); }
    const { before, after } = await compact;
    assert.ok(before.diskBytes > after.diskBytes);
    assert.ok(before.databaseBytes > after.databaseBytes);
    assert.equal(after.cacheBytes, 0);
    assert.equal(after.walBytes, 0);
    assert.equal((await data('/sessions?q=last-tag'))[0].id, id);
    assert.ok((await data(page + (pages - 1))).text.includes('尾部'));
  } finally { await runtime.close(); }
  const db = new Store(home);
  try {
    assert.equal(db.get('PRAGMA integrity_check').integrity_check, 'ok');
    assert.equal(db.get('SELECT count(*) n FROM events_fts WHERE entry_id=?', event).n, 0);
    assert.equal(JSON.parse(db.get('SELECT payload_json FROM events WHERE id=?', event).payload_json).output, output);
  } finally { db.close(); }
});

test('统一存储总览汇总数据库、历史副本、附件和导出且不跟随链接', t => {
  const { home, store } = fixture(t);
  const project = mkdtempSync(join(tmpdir(), 'creaone-overview-project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const workspace = store.createWorkspace({ name: '空间统计', kind: 'coding', rootPath: project });
  const root = workspace.rootPath;
  const session = store.createSession({ workspaceId: workspace.id, title: '统计会话' });
  const snapshots = new Snapshots(store, home);
  snapshots.write(session.id, 'turn1', root, 'a.bin', Buffer.from('abc'));
  snapshots.write(session.id, 'turn2', root, 'a.bin', Buffer.from('wxyz'));
  const attachments = join(home, 'attachments', session.id);
  mkdirSync(attachments, { recursive: true });
  writeFileSync(join(attachments, 'photo.bin'), Buffer.alloc(37, 1));
  const exports = join(home, 'exports', session.id);
  mkdirSync(exports, { recursive: true });
  writeFileSync(join(exports, '报告.docx'), Buffer.alloc(51, 2));
  if (process.platform !== 'win32') symlinkSync(join(root, 'a.bin'), join(attachments, 'linked.bin'));
  const overview = storageOverview(store, home);
  assert.equal(overview.history.count, 3);
  assert.equal(overview.history.backups, 3);
  assert.equal(overview.history.contents, 7);
  assert.equal(overview.attachments.bytes, 37);
  assert.equal(overview.attachments.files, 1);
  assert.equal(overview.exports.bytes, 51);
  assert.equal(overview.exports.files, 1);
  assert.equal(overview.attachments.incomplete, process.platform !== 'win32');
  assert.equal(overview.totalBytes,
    overview.database.diskBytes + overview.history.bytes + overview.attachments.bytes + overview.exports.bytes);
  assert.equal(overview.limited, false);
});

test('旧版定时策略表升级后补齐每日调度的默认列并保留已有策略', t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-schedule-upgrade-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const legacy = new DatabaseSync(join(home, 'creaone.sqlite'));
  try {
    legacy.exec(`CREATE TABLE version_schedule (
      id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0,
      interval_hours INTEGER NOT NULL DEFAULT 24, quota_only INTEGER NOT NULL DEFAULT 0,
      notify INTEGER NOT NULL DEFAULT 1, last_run_at TEXT, next_run_at TEXT, last_result_json TEXT
    );
    INSERT INTO version_schedule VALUES(1,1,12,1,0,'2026-01-01T00:00:00.000Z','2026-01-01T12:00:00.000Z',NULL);`);
  } finally { legacy.close(); }
  const store = new Store(home);
  try {
    const row = store.get(`SELECT enabled, mode, interval_hours AS intervalHours,
      daily_time AS dailyTime, time_zone AS timeZone, quota_only AS quotaOnly, notify
      FROM version_schedule WHERE id=1`);
    assert.deepEqual({ ...row }, { enabled: 1, mode: 'interval', intervalHours: 12, dailyTime: '03:00',
      timeZone: '', quotaOnly: 1, notify: 0 });
    assert.equal(store.get('SELECT count(*) n FROM version_schedule').n, 1);
  } finally { store.close(); }
});

test('存储总览按会话占用降序排列并只返回前八个会话', t => {
  const { home, store } = fixture(t);
  const project = mkdtempSync(join(tmpdir(), 'creaone-overview-ranking-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const workspace = store.createWorkspace({ name: '会话排行', kind: 'coding', rootPath: project });
  const snapshots = new Snapshots(store, home);
  const created = [];
  for (let index = 1; index <= 10; index++) {
    const session = store.createSession({ workspaceId: workspace.id, title: '会话 ' + String(index).padStart(2, '0') });
    snapshots.write(session.id, 'turn', workspace.rootPath, 'file-' + index + '.bin', Buffer.alloc(index, index));
    created.push(session);
  }
  store.createSession({ workspaceId: workspace.id, title: '空会话' });
  const overview = storageOverview(store, home);
  assert.equal(overview.history.bytes, 55);
  assert.equal(overview.history.sessionsLimited, true);
  assert.deepEqual(overview.history.sessions.map(session => session.bytes), [10, 9, 8, 7, 6, 5, 4, 3]);
  assert.deepEqual(overview.history.sessions.map(session => session.title),
    ['会话 10', '会话 09', '会话 08', '会话 07', '会话 06', '会话 05', '会话 04', '会话 03']);
  assert.ok(overview.history.sessions.every(session =>
    created.some(item => item.id === session.id) && session.copies === 1 && session.reclaimable === 0));
});

test('运行时重启后到期的定时策略会自动清理过期副本并写入审计', async t => {
  const { home, store } = fixture(t);
  const project = mkdtempSync(join(tmpdir(), 'creaone-scheduled-project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const workspace = store.createWorkspace({ name: '定时空间', kind: 'coding', rootPath: project });
  const root = workspace.rootPath;
  const session = store.createSession({ workspaceId: workspace.id, title: '定时会话' });
  const snapshots = new Snapshots(store, home);
  const first = snapshots.write(session.id, 'turn1', root, 'old.bin', Buffer.from('old'));
  snapshots.write(session.id, 'turn2', root, 'old.bin', Buffer.from('new'));
  store.run('UPDATE file_snapshots SET created_at=? WHERE id=?', '2020-01-01T00:00:00Z', first.id);
  store.run('INSERT OR REPLACE INTO version_retention VALUES(?,1,0)', session.id);
  const content = join(home, 'version-content', session.id, first.afterHash + '.bin');
  assert.equal(existsSync(content), true);
  versionStorage(store, home, session.id, {
    action: 'schedule', scope: 'all',
    schedule: { enabled: true, intervalHours: 24, quotaOnly: false, notify: false },
  });
  store.run('UPDATE version_schedule SET next_run_at=? WHERE id=1', new Date(Date.now() - 1000).toISOString());
  store.close();
  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  try {
    for (let i = 0; i < 120 && existsSync(content); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(existsSync(content), false);
  } finally { await runtime.close(); }
  const verified = new Store(home);
  try {
    const record = verified.get('SELECT trigger,copies,released FROM version_cleanup ORDER BY created_at DESC LIMIT 1');
    assert.equal(record?.trigger, 'system');
    assert.equal(record?.copies, 1);
    assert.equal(record?.released, 3);
    assert.ok(Date.parse(verified.get('SELECT next_run_at AS next FROM version_schedule WHERE id=1').next) > Date.now());
  } finally { verified.close(); }
});
