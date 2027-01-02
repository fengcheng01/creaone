import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { artifactPage, cacheBudget } from '../src/storage/artifact-blocks.ts';
import { DatabaseJobs } from '../src/storage/database-jobs.ts';
import { Store } from '../src/storage/db.ts';
import {
  databaseStats, deleteStorageEntries, deleteStorageEntry, manageStorageRetention,
  recordStorageRetentionReminder, recordStorageRetentionRun, storageOverview, storageRetentionPolicy,
  storageRetentionReminder, storageRetentionRetryDelay, storageRetentionPreview, runStorageRetentionPolicy,
} from '../src/storage/maintenance.ts';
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

function ageFile(path, days) {
  const time = new Date(Date.now() - days * 86400000);
  utimesSync(path, time, time);
}

function failStorageOverview(store) {
  const run = store.run;
  store.run = function (sql, ...args) {
    if (String(sql).includes('storage_usage_history')) throw new Error('存储总览暂不可用');
    return run.call(this, sql, ...args);
  };
  return () => {
    store.run = run;
  };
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
    assert.deepEqual(Object.keys(overview.database).sort(), Object.keys(stats).sort());
    assert.ok(overview.database.diskBytes > 0);
    assert.ok(overview.database.databaseBytes > 0);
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
  store.run('INSERT OR REPLACE INTO version_retention VALUES(?,1,0)', session.id);
  store.run("UPDATE file_snapshots SET created_at='2020-01-01T00:00:00Z'");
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
  assert.deepEqual(overview.attachments.items.map(item => ({
    area: item.area, sessionId: item.sessionId, sessionTitle: item.sessionTitle,
    path: item.path, bytes: item.bytes,
  })), [{
    area: 'attachments', sessionId: session.id, sessionTitle: '统计会话',
    path: session.id + '/photo.bin', bytes: 37,
  }]);
  assert.deepEqual(overview.exports.items.map(item => ({
    area: item.area, sessionId: item.sessionId, sessionTitle: item.sessionTitle,
    path: item.path, bytes: item.bytes,
  })), [{
    area: 'exports', sessionId: session.id, sessionTitle: '统计会话',
    path: session.id + '/报告.docx', bytes: 51,
  }]);
  assert.ok(Number.isFinite(Date.parse(overview.exports.items[0].modifiedAt)));
  assert.equal(overview.history.files.length, 1);
  assert.deepEqual({
    sessionId: overview.history.files[0].sessionId, path: overview.history.files[0].path,
    eligible: overview.history.files[0].eligible, reclaimable: overview.history.files[0].reclaimable,
  }, { sessionId: session.id, path: 'a.bin', eligible: 1, reclaimable: 3 });
  assert.equal(overview.attachments.incomplete, process.platform !== 'win32');
  assert.equal(overview.totalBytes,
    overview.database.diskBytes + overview.history.bytes + overview.attachments.bytes + overview.exports.bytes);
  assert.equal(overview.limited, false);
});

test('历史副本目录不可读时总览保留部分统计并阻止清理', t => {
  if (process.platform === 'win32' ||
      (typeof process.getuid === 'function' && process.getuid() === 0)) {
    return t.skip('仅验证非 root 的 POSIX 目录权限');
  }
  const { home, store } = fixture(t);
  const project = mkdtempSync(join(tmpdir(), 'creaone-partial-overview-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const workspace = store.createWorkspace({ name: '部分历史统计', kind: 'coding', rootPath: project });
  const root = workspace.rootPath;
  const first = store.createSession({ workspaceId: workspace.id, title: '历史一' });
  const second = store.createSession({ workspaceId: workspace.id, title: '历史二' });
  const snapshots = new Snapshots(store, home);
  const addHistory = (session, name, before, after) => {
    const target = join(root, name);
    writeFileSync(target, before);
    snapshots.write(session.id, 'turn1', root, name, before);
    writeFileSync(target, after);
    snapshots.write(session.id, 'turn2', root, name, after);
  };
  const firstBefore = '第一份写入前内容';
  addHistory(first, 'first.txt', firstBefore, '第一份写入后内容');
  addHistory(second, 'second.txt', '第二份写入前内容', '第二份写入后内容');
  const attachments = join(home, 'attachments', second.id);
  mkdirSync(attachments, { recursive: true });
  writeFileSync(join(attachments, 'photo.bin'), Buffer.alloc(31, 1));
  const exports = join(home, 'exports', second.id);
  mkdirSync(exports, { recursive: true });
  writeFileSync(join(exports, 'report.docx'), Buffer.alloc(29, 2));

  const full = storageOverview(store, home);
  const locked = join(home, 'snapshots', first.id, 'turn2');
  const lockedFiles = readdirSync(locked).length;
  assert.ok(lockedFiles > 0);
  let partial;
  let failedPlan;
  let preview;
  chmodSync(locked, 0o000);
  try {
    partial = storageOverview(store, home);
    preview = versionStorage(store, home, first.id, { action: 'preview', scope: 'all' });
    try {
      versionStorage(store, home, first.id, { action: 'clean', scope: 'all', plan: preview.plan });
    } catch (error) {
      failedPlan = error;
    }
  } finally {
    chmodSync(locked, 0o700);
  }

  assert.ok(partial);
  assert.equal(partial.history.incomplete, true);
  assert.equal(partial.history.backups, full.history.backups - Buffer.byteLength(firstBefore));
  assert.equal(partial.history.contents, full.history.contents);
  assert.equal(partial.history.count, full.history.count - 1);
  assert.equal(partial.attachments.bytes, 31);
  assert.equal(partial.attachments.files, 1);
  assert.equal(partial.attachments.incomplete, false);
  assert.equal(partial.exports.bytes, 29);
  assert.equal(partial.exports.files, 1);
  assert.equal(partial.exports.incomplete, false);
  assert.equal(partial.totalBytes,
    partial.database.diskBytes + partial.history.bytes + partial.attachments.bytes + partial.exports.bytes);
  assert.equal(preview.incomplete, true);
  assert.equal(failedPlan?.code, 40901);
  assert.equal(readdirSync(locked).length, lockedFiles);

  const recovered = storageOverview(store, home);
  assert.equal(recovered.history.incomplete, false);
  assert.equal(recovered.history.backups, full.history.backups);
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
    assert.equal(store.get("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name='version_schedule_history'").n, 1);
    assert.equal(store.get("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name='version_reminder_history'").n, 1);
    assert.equal(store.get("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name='storage_usage_history'").n, 1);
    assert.equal(store.get(`SELECT retry_count AS retryCount,retry_scheduled_for AS retryScheduledFor
      FROM version_schedule WHERE id=1`).retryCount, 0);
    assert.equal(store.get(`SELECT retry_attempt AS retryAttempt,next_retry_at AS nextRetryAt
      FROM version_schedule_history LIMIT 1`), undefined);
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
  const missedDue = new Date(Date.now() - 3 * 86400000 - 5000).toISOString();
  store.run('UPDATE version_schedule SET next_run_at=? WHERE id=1', missedDue);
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
    const history = verified.get(`SELECT scheduled_for AS scheduledFor,trigger,status,catch_up AS catchUp,
      missed_count AS missedCount FROM version_schedule_history ORDER BY rowid DESC LIMIT 1`);
    assert.equal(history.scheduledFor, missedDue);
    assert.equal(history.trigger, 'schedule');
    assert.equal(history.status, 'cleaned');
    assert.equal(history.catchUp, 1);
    assert.ok(history.missedCount >= 4);
    assert.ok(Date.parse(verified.get('SELECT next_run_at AS next FROM version_schedule WHERE id=1').next) > Date.now());
  } finally { verified.close(); }
});

test('定时补跑遇到无法核对的副本时只记录一条失败历史', async t => {
  if (process.platform === 'win32') return t.skip('Windows 无管理员权限时不能创建符号链接');
  const { home, id, store } = fixture(t);
  const content = join(home, 'version-content', id);
  mkdirSync(content, { recursive: true });
  symlinkSync(join(home, 'unexpected.bin'), join(content, 'link.bin'));
  versionStorage(store, home, id, {
    action: 'schedule', scope: 'all',
    schedule: { enabled: true, intervalHours: 24, quotaOnly: false, notify: false },
  });
  store.run('UPDATE version_schedule SET next_run_at=? WHERE id=1',
    new Date(Date.now() - 2 * 86400000).toISOString());
  store.close();
  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  try {
    const finished = () => {
      const current = new Store(home);
      try {
        const next = current.get('SELECT next_run_at AS next FROM version_schedule WHERE id=1')?.next;
        return Date.parse(String(next)) > Date.now();
      } finally { current.close(); }
    };
    for (let i = 0; i < 200 && !finished(); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(finished(), true);
  } finally {
    await runtime.close();
  }
  const verified = new Store(home);
  try {
    const rows = verified.all(`SELECT trigger,status,catch_up AS catchUp,missed_count AS missedCount
      FROM version_schedule_history ORDER BY rowid`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].trigger, 'schedule');
    assert.equal(rows[0].status, 'failed');
    assert.equal(rows[0].catchUp, 1);
    assert.ok(rows[0].missedCount >= 2);
  } finally { verified.close(); }
});

test('存储文件定位仅允许附件和导出目录内的普通文件', async t => {
  const { home, store, id } = fixture(t);
  const exports = join(home, 'exports', id);
  mkdirSync(exports, { recursive: true });
  const report = join(exports, '报告.txt');
  writeFileSync(report, 'local');
  store.close();
  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  try {
    assert.equal(runtime.resolveStorageEntry('exports', id + '/报告.txt'), report);
    assert.throws(() => runtime.resolveStorageEntry('exports', '../creaone.sqlite'), { code: 40301 });
    assert.throws(() => runtime.resolveStorageEntry('attachments', id + '/missing.bin'), { code: 40301 });
    if (process.platform !== 'win32') {
      const outside = join(home, 'outside.txt');
      writeFileSync(outside, 'outside');
      symlinkSync(outside, join(exports, 'link.txt'));
      assert.throws(() => runtime.resolveStorageEntry('exports', id + '/link.txt'), { code: 40301 });
    }
  } finally {
    await runtime.close();
  }
});

test('文件保留策略按年龄清理未引用文件并保护历史附件、版本和移动记录', t => {
  const { home, store, id } = fixture(t);
  const attachmentFolder = join(home, 'attachments', id);
  const exportFolder = join(home, 'exports', id);
  mkdirSync(attachmentFolder, { recursive: true });
  mkdirSync(exportFolder, { recursive: true });

  const oldUnusedId = '1'.repeat(24);
  const oldUnused = join(attachmentFolder, oldUnusedId);
  const oldUnusedMeta = oldUnused + '.json';
  const oldUnusedMetaText = JSON.stringify({ id: oldUnusedId, name: '旧素材.bin', size: 30 });
  writeFileSync(oldUnused, Buffer.alloc(30, 1));
  writeFileSync(oldUnusedMeta, oldUnusedMetaText);
  ageFile(oldUnused, 45);

  const oldReferencedId = '2'.repeat(24);
  const oldReferenced = join(attachmentFolder, oldReferencedId);
  const oldReferencedMeta = oldReferenced + '.json';
  const oldReferencedMetaText = JSON.stringify({ id: oldReferencedId, name: '历史约定.txt', size: 24 });
  writeFileSync(oldReferenced, Buffer.alloc(24, 2));
  writeFileSync(oldReferencedMeta, oldReferencedMetaText);
  ageFile(oldReferenced, 50);
  store.append(id, 'user', 'user_message', {
    content: '请查看历史约定',
    attachments: [{ kind: 'file', id: oldReferencedId, name: '历史约定.txt' }],
  });

  const currentId = '3'.repeat(24);
  const current = join(attachmentFolder, currentId);
  const currentMetaText = JSON.stringify({ id: currentId, name: '最新素材.bin', size: 18 });
  writeFileSync(current, Buffer.alloc(18, 3));
  writeFileSync(current + '.json', currentMetaText);

  const oldExport = join(exportFolder, '过期报告.xlsx');
  writeFileSync(oldExport, Buffer.alloc(17, 4));
  ageFile(oldExport, 45);
  const currentExport = join(exportFolder, '当前报告.xlsx');
  writeFileSync(currentExport, Buffer.alloc(19, 5));

  const snapshots = new Snapshots(store, home);
  const referencedSnapshot = snapshots.write(
    id, 'turn-export', null, '版本报告.xlsx', Buffer.alloc(21, 6),
    undefined, false, undefined, { personalExport: true },
  );
  ageFile(referencedSnapshot.filePath, 55);
  const movedExport = join(exportFolder, '移动后报告.xlsx');
  writeFileSync(movedExport, Buffer.alloc(23, 7));
  ageFile(movedExport, 60);
  store.run('INSERT INTO file_moves(id,session_id,origin,destination,created_at) VALUES(?,?,?,?,?)',
    'move-ranking', id, join(exportFolder, '移动前报告.xlsx'), movedExport, new Date().toISOString());

  const policy = {
    attachments: { enabled: true, maxAgeDays: 30, maxBytes: 0 },
    exports: { enabled: true, maxAgeDays: 30, maxBytes: 0 },
    autoEnabled: false,
    intervalHours: 24,
  };
  const saved = manageStorageRetention(store, home, { action: 'save', policy });
  assert.equal(existsSync(oldUnused), true);
  assert.equal(existsSync(oldExport), true);
  assert.equal(saved.areas.attachments.files, 3);
  assert.equal(saved.areas.attachments.protectedFiles, 1);
  assert.equal(saved.areas.attachments.protectedBytes, 24 + Buffer.byteLength(oldReferencedMetaText));
  assert.equal(saved.areas.attachments.eligibleFiles, 1);
  assert.equal(saved.areas.attachments.eligibleBytes, 30 + Buffer.byteLength(oldUnusedMetaText));
  assert.equal(saved.areas.attachments.bytes,
    30 + 24 + 18 + Buffer.byteLength(oldUnusedMetaText) +
    Buffer.byteLength(oldReferencedMetaText) + Buffer.byteLength(currentMetaText));
  assert.equal(saved.areas.attachments.preview[0].path, id + '/' + oldUnusedId);
  assert.equal(saved.areas.attachments.preview[0].name, '旧素材.bin');
  assert.deepEqual(saved.areas.attachments.preview[0].reasons, ['age']);
  assert.equal(saved.areas.exports.files, 4);
  assert.equal(saved.areas.exports.protectedFiles, 2);
  assert.equal(saved.areas.exports.eligibleFiles, 1);
  assert.equal(saved.areas.exports.preview[0].path, id + '/过期报告.xlsx');
  assert.deepEqual(saved.areas.exports.preview[0].reasons, ['age']);
  assert.equal(saved.incomplete, false);
  assert.equal(saved.truncated, false);

  const result = manageStorageRetention(store, home, {
    action: 'run', trigger: 'manual', plan: saved.plan,
  });
  assert.equal(result.run.status, 'cleaned');
  assert.equal(result.run.removedEntries, 2);
  assert.equal(result.run.removedFiles, 3);
  assert.equal(result.run.removedBytes, 30 + Buffer.byteLength(oldUnusedMetaText) + 17);
  assert.equal(existsSync(oldUnused), false);
  assert.equal(existsSync(oldUnusedMeta), false);
  assert.equal(existsSync(oldExport), false);
  assert.equal(existsSync(oldReferenced), true);
  assert.equal(existsSync(oldReferencedMeta), true);
  assert.equal(existsSync(current), true);
  assert.equal(existsSync(currentExport), true);
  assert.equal(existsSync(referencedSnapshot.filePath), true);
  assert.equal(existsSync(movedExport), true);
  assert.equal(result.overview.attachments.files, 2);
  assert.equal(result.overview.exports.files, 3);
  const policyAfter = storageRetentionPolicy(store);
  assert.equal(policyAfter.lastResult?.status, 'cleaned');
  assert.equal(policyAfter.history[0].removedEntries, 2);
});

test('文件保留策略按目录上限从最旧文件清理并把附件元数据计入释放量', t => {
  const { home, store, id } = fixture(t);
  const attachmentFolder = join(home, 'attachments', id);
  mkdirSync(attachmentFolder, { recursive: true });
  const definitions = [
    { id: 'a'.repeat(24), name: '最旧.bin', age: 20 },
    { id: 'b'.repeat(24), name: '中间.bin', age: 10 },
    { id: 'c'.repeat(24), name: '最新.bin', age: 0 },
  ];
  const files = definitions.map(item => {
    const path = join(attachmentFolder, item.id);
    const meta = path + '.json';
    const text = JSON.stringify({ id: item.id, name: item.name, size: 40 });
    writeFileSync(path, Buffer.alloc(40, 1));
    writeFileSync(meta, text);
    if (item.age) ageFile(path, item.age);
    return { ...item, path, meta, reclaimable: 40 + Buffer.byteLength(text) };
  });
  const total = files.reduce((sum, item) => sum + item.reclaimable, 0);
  const maxBytes = total - files[0].reclaimable - 1;
  const saved = manageStorageRetention(store, home, {
    action: 'save',
    policy: {
      attachments: { enabled: true, maxAgeDays: 0, maxBytes },
      exports: { enabled: false, maxAgeDays: 0, maxBytes: 0 },
      autoEnabled: false,
      intervalHours: 24,
    },
  });
  assert.equal(saved.areas.attachments.bytes, total);
  assert.equal(saved.areas.attachments.overLimitBytes, total - maxBytes);
  assert.equal(saved.areas.attachments.eligibleFiles, 2);
  assert.equal(saved.areas.attachments.eligibleBytes,
    files[0].reclaimable + files[1].reclaimable);
  assert.deepEqual(saved.areas.attachments.preview.map(item => item.name), ['最旧.bin', '中间.bin']);
  assert.deepEqual(saved.areas.attachments.preview.map(item => item.reasons), [['size'], ['size']]);
  assert.equal(saved.areas.attachments.remainingBytes, files[2].reclaimable);

  const result = manageStorageRetention(store, home, {
    action: 'run', trigger: 'manual', plan: saved.plan,
  });
  assert.equal(result.run.status, 'cleaned');
  assert.equal(result.run.removedEntries, 2);
  assert.equal(result.run.removedFiles, 4);
  assert.equal(result.run.removedBytes, files[0].reclaimable + files[1].reclaimable);
  assert.equal(existsSync(files[0].path), false);
  assert.equal(existsSync(files[0].meta), false);
  assert.equal(existsSync(files[1].path), false);
  assert.equal(existsSync(files[1].meta), false);
  assert.equal(existsSync(files[2].path), true);
  assert.equal(existsSync(files[2].meta), true);
  assert.equal(result.overview.attachments.bytes, files[2].reclaimable);
});

test('文件保留策略拒绝过期计划并保持全部文件不变', t => {
  const { home, store, id } = fixture(t);
  const exportFolder = join(home, 'exports', id);
  mkdirSync(exportFolder, { recursive: true });
  const target = join(exportFolder, '仍待确认.xlsx');
  writeFileSync(target, Buffer.alloc(12, 3));
  ageFile(target, 45);
  const saved = manageStorageRetention(store, home, {
    action: 'save',
    policy: {
      attachments: { enabled: false, maxAgeDays: 30, maxBytes: 0 },
      exports: { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      autoEnabled: false,
      intervalHours: 24,
    },
  });
  assert.equal(existsSync(target), true);
  assert.equal(saved.areas.exports.eligibleFiles, 1);
  writeFileSync(target, Buffer.alloc(13, 4));
  ageFile(target, 46);
  assert.throws(() => manageStorageRetention(store, home, {
    action: 'run', trigger: 'manual', plan: saved.plan,
  }), error => error?.code === 40901 && /重新确认/u.test(error.message));
  assert.equal(existsSync(target), true);
  assert.equal(storageRetentionPolicy(store).history.length, 0);
});

test('文件保留策略遇到符号链接时不删除任何文件', t => {
  if (process.platform === 'win32') return t.skip('Windows 无管理员权限时不能创建符号链接');
  const { home, store, id } = fixture(t);
  const exportFolder = join(home, 'exports', id);
  mkdirSync(exportFolder, { recursive: true });
  const target = join(exportFolder, '不能误删.xlsx');
  writeFileSync(target, Buffer.alloc(10, 5));
  ageFile(target, 45);
  const outside = join(home, 'outside.bin');
  writeFileSync(outside, 'outside');
  symlinkSync(outside, join(exportFolder, 'link.bin'));
  const saved = manageStorageRetention(store, home, {
    action: 'save',
    policy: {
      attachments: { enabled: false, maxAgeDays: 30, maxBytes: 0 },
      exports: { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      autoEnabled: false,
      intervalHours: 24,
    },
  });
  assert.equal(saved.areas.exports.incomplete, true);
  const blocked = manageStorageRetention(store, home, {
    action: 'run', trigger: 'manual', plan: saved.plan,
  });
  assert.equal(blocked.run.status, 'blocked');
  assert.match(blocked.run.message, /未删除任何文件/u);
  assert.equal(existsSync(target), true);
  assert.equal(storageRetentionPolicy(store).history[0].status, 'blocked');
});

test('文件保留策略超过候选上限时整批阻止而不部分删除', t => {
  const { home, store, id } = fixture(t);
  const exportFolder = join(home, 'exports', id);
  mkdirSync(exportFolder, { recursive: true });
  for (let index = 0; index < 5001; index++) {
    const path = join(exportFolder, 'item-' + String(index).padStart(5, '0') + '.txt');
    writeFileSync(path, 'x');
    ageFile(path, 10);
  }
  const saved = manageStorageRetention(store, home, {
    action: 'save',
    policy: {
      attachments: { enabled: false, maxAgeDays: 0, maxBytes: 0 },
      exports: { enabled: true, maxAgeDays: 1, maxBytes: 0 },
      autoEnabled: false,
      intervalHours: 24,
    },
  });
  assert.equal(saved.areas.exports.files, 5001, `实际扫描文件数异常: ${JSON.stringify(saved.areas.exports)}`);
  assert.equal(saved.areas.exports.incomplete, false, `扫描不应标记为不完整: ${JSON.stringify(saved.areas.exports)}`);
  assert.equal(saved.truncated, true, `超过 5000 候选上限必须置 truncated=true: ${JSON.stringify({
    truncated: saved.truncated,
    exports: {
      files: saved.areas.exports.files,
      incomplete: saved.areas.exports.incomplete,
      eligibleFiles: saved.areas.exports.eligibleFiles,
      protectedFiles: saved.areas.exports.protectedFiles,
    },
  })}`);
  assert.equal(saved.areas.exports.eligibleFiles, 5000);
  const blocked = manageStorageRetention(store, home, {
    action: 'run', trigger: 'manual', plan: saved.plan,
  });
  assert.equal(blocked.run.status, 'blocked');
  assert.match(blocked.run.message, /超过 5000 项/u);
  assert.equal(readdirSync(exportFolder).length, 5001);
});

test('文件保留策略失败按 1、5、15 分钟退避重试并避免重复提醒', t => {
  const { home, store } = fixture(t);
  manageStorageRetention(store, home, {
    action: 'save',
    policy: {
      attachments: { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      exports: { enabled: false, maxAgeDays: 0, maxBytes: 0 },
      autoEnabled: true,
      intervalHours: 24,
      totalMaxBytes: 0,
    },
  });
  assert.deepEqual([1, 2, 3].map(storageRetentionRetryDelay), [60_000, 300_000, 900_000]);
  const start = Date.now();
  let run = recordStorageRetentionRun(store, 'schedule', 'failed', { message: '目录暂时无法访问' }, start);
  assert.equal(run.retryAttempt, 0);
  assert.equal(run.nextRetryAt, new Date(start + 60_000).toISOString());
  assert.equal(storageRetentionPolicy(store).retryCount, 1);

  run = recordStorageRetentionRun(store, 'retry', 'failed', { message: '目录暂时无法访问' },
    start + 60_000);
  assert.equal(run.retryAttempt, 1);
  assert.equal(run.nextRetryAt, new Date(start + 60_000 + 5 * 60_000).toISOString());
  assert.equal(storageRetentionPolicy(store).retryCount, 2);

  run = recordStorageRetentionRun(store, 'retry', 'failed', { message: '目录暂时无法访问' },
    start + 6 * 60_000);
  assert.equal(run.retryAttempt, 2);
  assert.equal(run.nextRetryAt, new Date(start + 6 * 60_000 + 15 * 60_000).toISOString());
  assert.equal(storageRetentionPolicy(store).retryCount, 3);

  const reminder = storageRetentionReminder(store);
  assert.equal(reminder.needed, true);
  assert.equal(reminder.kind, 'retention-failed');
  assert.match(reminder.message, /第 3\/3 次自动重试/u);
  recordStorageRetentionReminder(store, { signature: reminder.signature, channel: 'in-app' });
  assert.equal(storageRetentionReminder(store).needed, false);

  run = recordStorageRetentionRun(store, 'retry', 'failed', { message: '目录仍然无法访问' },
    start + 21 * 60_000);
  assert.equal(run.retryAttempt, 3);
  assert.equal(run.nextRetryAt, null);
  assert.equal(storageRetentionPolicy(store).retryCount, 0);

  recordStorageRetentionRun(store, 'retry', 'cleaned', {
    removedEntries: 1, removedFiles: 1, removedBytes: 10, message: '已恢复并完成清理',
  }, start + 22 * 60_000);
  const recovered = storageRetentionPolicy(store);
  assert.equal(recovered.retryCount, 0);
  assert.equal(recovered.nextRetryAt, null);
  assert.equal(recovered.lastResult.status, 'cleaned');
});

test('跨会话文件总预算按最旧优先叠加清理并写入统一空间时间线', t => {
  const { home, store, id } = fixture(t);
  const second = store.createSession({ workspaceId: 'personal', title: '第二会话' }).id;
  const firstFolder = join(home, 'attachments', id);
  const secondFolder = join(home, 'attachments', second);
  const exportFolder = join(home, 'exports', second);
  mkdirSync(firstFolder, { recursive: true });
  mkdirSync(secondFolder, { recursive: true });
  mkdirSync(exportFolder, { recursive: true });
  const first = join(firstFolder, 'a'.repeat(24));
  const secondFile = join(secondFolder, 'b'.repeat(24));
  const exported = join(exportFolder, '最早导出.txt');
  writeFileSync(first, Buffer.alloc(20, 1));
  writeFileSync(secondFile, Buffer.alloc(20, 2));
  writeFileSync(exported, Buffer.alloc(20, 3));
  ageFile(first, 10);
  ageFile(secondFile, 20);
  ageFile(exported, 30);
  const overview = storageOverview(store, home);
  const total = overview.attachments.bytes + overview.exports.bytes;
  const saved = manageStorageRetention(store, home, {
    action: 'save',
    policy: {
      attachments: { enabled: false, maxAgeDays: 0, maxBytes: 0 },
      exports: { enabled: false, maxAgeDays: 0, maxBytes: 0 },
      autoEnabled: true,
      intervalHours: 24,
      totalMaxBytes: total - 21,
    },
  });
  assert.ok(saved.totalOverLimitBytes > 0);
  assert.ok(Date.parse(saved.policy.nextRunAt) <= Date.now() + 2_000);
  assert.equal(saved.areas.exports.preview[0].name, '最早导出.txt');
  assert.deepEqual(saved.areas.exports.preview[0].reasons, ['budget']);
  const selected = [...saved.areas.attachments.preview, ...saved.areas.exports.preview];
  assert.ok(selected.some(file => file.sessionId !== id));
  const result = manageStorageRetention(store, home, {
    action: 'run', trigger: 'manual', plan: saved.plan,
  });
  assert.equal(result.run.status, 'cleaned');
  assert.equal(existsSync(exported), false);
  assert.ok(result.state.totalBytes <= result.state.totalMaxBytes);
  assert.ok(result.state.timeline.some(entry => entry.kind === 'usage'));
  assert.ok(result.state.timeline.some(entry => entry.kind === 'run' && entry.run?.id === result.run.id));
  const reopened = storageRetentionPreview(store, home, { action: 'preview' });
  assert.ok(reopened.timeline.some(entry => entry.kind === 'usage'));
  assert.ok(reopened.timeline.some(entry => entry.kind === 'run' && entry.run?.id === result.run.id));
});

test('存储管理识别附件名称与引用、同步删除元数据并记录空间趋势采样', t => {
  const { home, store, id } = fixture(t);
  const attachmentId = 'a'.repeat(24);
  const attachmentFolder = join(home, 'attachments', id);
  const exportFolder = join(home, 'exports', id);
  mkdirSync(attachmentFolder, { recursive: true });
  mkdirSync(exportFolder, { recursive: true });
  const attachment = join(attachmentFolder, attachmentId);
  const metaText = JSON.stringify({
    id: attachmentId, kind: 'file', mime: 'text/plain', name: '原始笔记.txt', size: 37,
  });
  writeFileSync(attachment, Buffer.alloc(37, 7));
  writeFileSync(attachment + '.json', metaText);
  store.append(id, 'user', 'user_message', {
    content: '处理附件', attachments: [{ kind: 'file', id: attachmentId }],
  });
  const report = join(exportFolder, '报告.docx');
  writeFileSync(report, Buffer.alloc(51, 3));
  const first = storageOverview(store, home);
  const metaBytes = Buffer.byteLength(metaText);
  assert.equal(first.attachments.bytes, 37 + metaBytes);
  assert.equal(first.attachments.files, 1);
  assert.deepEqual(first.attachments.items.map(item => ({
    name: item.name, sessionId: item.sessionId, bytes: item.bytes, referenced: item.referenced,
  })), [{ name: '原始笔记.txt', sessionId: id, bytes: 37, referenced: true }]);
  assert.equal(first.exports.files, 1);
  assert.equal(first.exports.items[0].name, '报告.docx');
  assert.equal(first.exports.items[0].referenced, false);
  assert.equal(first.trend.length, 1);
  assert.equal(first.trend[0].attachmentBytes, first.attachments.bytes);
  assert.equal(storageOverview(store, home).trend.length, 1);
  const attachmentItem = first.attachments.items[0];
  const removedAttachment = deleteStorageEntry(store, home, {
    area: 'attachments', path: attachmentItem.path,
    expectedBytes: attachmentItem.bytes, expectedModifiedAt: attachmentItem.modifiedAt,
  });
  assert.equal(removedAttachment.removedFiles, 2);
  assert.equal(removedAttachment.removedBytes, 37 + metaBytes);
  assert.equal(existsSync(attachment), false);
  assert.equal(existsSync(attachment + '.json'), false);
  assert.equal(removedAttachment.overview.attachments.bytes, 0);
  assert.equal(removedAttachment.overview.attachments.files, 0);
  assert.ok(removedAttachment.overview.trend.length >= 2);
  assert.equal(removedAttachment.overview.trend.at(-1).attachmentBytes, 0);
  const stale = first.exports.items[0];
  writeFileSync(report, Buffer.alloc(63, 4));
  assert.throws(() => deleteStorageEntry(store, home, {
    area: 'exports', path: stale.path,
    expectedBytes: stale.bytes, expectedModifiedAt: stale.modifiedAt,
  }), { code: 40901 });
  assert.equal(existsSync(report), true);
  const refreshed = storageOverview(store, home);
  const latest = refreshed.exports.items[0];
  assert.equal(latest.bytes, 63);
  const removedExport = deleteStorageEntry(store, home, {
    area: 'exports', path: latest.path,
    expectedBytes: latest.bytes, expectedModifiedAt: latest.modifiedAt,
  });
  assert.equal(removedExport.removedFiles, 1);
  assert.equal(removedExport.removedBytes, 63);
  assert.equal(existsSync(report), false);
  assert.equal(removedExport.overview.exports.bytes, 0);
  assert.throws(() => deleteStorageEntry(store, home, {
    area: 'exports', path: '../creaone.sqlite',
    expectedBytes: 0, expectedModifiedAt: new Date().toISOString(),
  }), { code: 40301 });
});

test('批量删除先完整预校验，阻止部分删除并去重统计附件元数据', t => {
  const { home, store, id } = fixture(t);
  const attachmentFolder = join(home, 'attachments', id);
  const exportFolder = join(home, 'exports', id);
  mkdirSync(attachmentFolder, { recursive: true });
  mkdirSync(exportFolder, { recursive: true });
  const attachmentId = 'b'.repeat(24);
  const attachment = join(attachmentFolder, attachmentId);
  const metaText = JSON.stringify({ id: attachmentId, name: '批量附件.txt', size: 20 });
  const meta = attachment + '.json';
  const sibling = join(attachmentFolder, 'c'.repeat(24));
  const report = join(exportFolder, '批量导出.csv');
  writeFileSync(attachment, Buffer.alloc(20, 1));
  writeFileSync(meta, metaText);
  writeFileSync(sibling, Buffer.alloc(30, 2));
  writeFileSync(report, Buffer.alloc(40, 3));
  const overview = storageOverview(store, home);
  const attachmentItem = overview.attachments.items.find(item => item.path.endsWith(attachmentId));
  const exportItem = overview.exports.items[0];
  assert.ok(attachmentItem);
  assert.ok(exportItem);
  assert.throws(() => deleteStorageEntries(store, home, {
    items: [
      { area: 'attachments', path: attachmentItem.path,
        expectedBytes: attachmentItem.bytes, expectedModifiedAt: attachmentItem.modifiedAt },
      { area: 'exports', path: '../creaone.sqlite',
        expectedBytes: 0, expectedModifiedAt: new Date().toISOString() },
    ],
  }), { code: 40301 });
  assert.equal(existsSync(attachment), true);
  assert.equal(existsSync(meta), true);
  writeFileSync(report, Buffer.alloc(41, 4));
  assert.throws(() => deleteStorageEntries(store, home, {
    items: [
      { area: 'attachments', path: attachmentItem.path,
        expectedBytes: attachmentItem.bytes, expectedModifiedAt: attachmentItem.modifiedAt },
      { area: 'exports', path: exportItem.path,
        expectedBytes: exportItem.bytes, expectedModifiedAt: exportItem.modifiedAt },
    ],
  }), { code: 40901 });
  assert.equal(existsSync(attachment), true);
  assert.equal(existsSync(meta), true);
  assert.equal(existsSync(report), true);
  const refreshed = storageOverview(store, home);
  const latestAttachment = refreshed.attachments.items.find(item => item.path.endsWith(attachmentId));
  const latestExport = refreshed.exports.items[0];
  const removed = deleteStorageEntries(store, home, {
    items: [
      { area: 'attachments', path: latestAttachment.path,
        expectedBytes: latestAttachment.bytes, expectedModifiedAt: latestAttachment.modifiedAt },
      { area: 'exports', path: latestExport.path,
        expectedBytes: latestExport.bytes, expectedModifiedAt: latestExport.modifiedAt },
    ],
  });
  assert.equal(removed.status, 'completed');
  assert.equal(removed.removedEntries, 2);
  assert.equal(removed.failedEntries, 0);
  assert.equal(removed.removedFiles, 3);
  assert.equal(removed.removedBytes, latestAttachment.bytes + Buffer.byteLength(metaText) + latestExport.bytes);
  assert.deepEqual(removed.items.map(item => ({
    area: item.area, status: item.status, removedFiles: item.removedFiles, error: item.error,
  })), [
    { area: 'attachments', status: 'removed', removedFiles: 2, error: null },
    { area: 'exports', status: 'removed', removedFiles: 1, error: null },
  ]);
  assert.equal(existsSync(attachment), false);
  assert.equal(existsSync(meta), false);
  assert.equal(existsSync(report), false);
  assert.equal(existsSync(sibling), true);
  assert.equal(removed.overview.exports.files, 0);
  assert.equal(removed.overview.attachments.files, 1);
  assert.equal(removed.overview.attachments.bytes, 30);
});

test('批量删除按项记录成功与权限失败，保留已删数量和剩余文件', t => {
  if (process.platform === 'win32' ||
      (typeof process.getuid === 'function' && process.getuid() === 0)) {
    return t.skip('仅验证非 root 的 POSIX 目录权限');
  }
  const { home, store, id } = fixture(t);
  const exportRoot = join(home, 'exports', id);
  const lockedFolder = join(exportRoot, 'locked');
  mkdirSync(lockedFolder, { recursive: true });
  const first = join(exportRoot, 'a-first.txt');
  const second = join(lockedFolder, 'b-second.txt');
  writeFileSync(first, Buffer.alloc(13, 1));
  writeFileSync(second, Buffer.alloc(17, 2));
  const overview = storageOverview(store, home);
  const firstItem = overview.exports.items.find(item => item.path.endsWith('/a-first.txt'));
  const secondItem = overview.exports.items.find(item => item.path.endsWith('/b-second.txt'));
  assert.ok(firstItem);
  assert.ok(secondItem);
  chmodSync(lockedFolder, 0o500);
  let removed;
  try {
    removed = deleteStorageEntries(store, home, {
      items: [firstItem, secondItem].map(item => ({
        area: 'exports', path: item.path, expectedBytes: item.bytes, expectedModifiedAt: item.modifiedAt,
      })),
    });
  } finally {
    chmodSync(lockedFolder, 0o700);
  }
  assert.equal(removed.status, 'partial');
  assert.equal(removed.removedEntries, 1);
  assert.equal(removed.failedEntries, 1);
  assert.equal(removed.removedFiles, 1);
  assert.equal(removed.removedBytes, 13);
  assert.deepEqual(removed.items.map(item => ({
    path: item.path, status: item.status, removedFiles: item.removedFiles,
    removedBytes: item.removedBytes,
  })), [
    { path: firstItem.path, status: 'removed', removedFiles: 1, removedBytes: 13 },
    { path: secondItem.path, status: 'failed', removedFiles: 0, removedBytes: 0 },
  ]);
  assert.match(removed.items[1].error, /权限不足/u);
  assert.equal(existsSync(first), false);
  assert.equal(existsSync(second), true);
  assert.equal(removed.overview.exports.files, 1);
  assert.equal(removed.overview.exports.bytes, 17);
});

test('批量删除在总览刷新失败时仍返回已删除结果', t => {
  const { home, store, id } = fixture(t);
  const exports = join(home, 'exports', id);
  mkdirSync(exports, { recursive: true });
  const target = join(exports, 'manual-overview.txt');
  writeFileSync(target, Buffer.alloc(23, 8));
  const overview = storageOverview(store, home);
  const item = overview.exports.items.find(entry => entry.path.endsWith('/manual-overview.txt'));
  assert.ok(item);
  let removed;
  const restoreOverview = failStorageOverview(store);
  try {
    removed = deleteStorageEntries(store, home, {
      items: [{
        area: 'exports',
        path: item.path,
        expectedBytes: item.bytes,
        expectedModifiedAt: item.modifiedAt,
      }],
    });
  } finally {
    restoreOverview();
  }
  assert.equal(removed.status, 'completed');
  assert.equal(removed.removedEntries, 1);
  assert.equal(removed.removedFiles, 1);
  assert.equal(removed.removedBytes, 23);
  assert.equal(removed.overview, null);
  assert.equal(removed.items[0].status, 'removed');
  assert.equal(existsSync(target), false);
  assert.equal(storageOverview(store, home).exports.files, 0);
});

test('运行时存储删除接口校验文件快照并返回更新后的用量', async t => {
  const { home, store, id } = fixture(t);
  const exports = join(home, 'exports', id);
  mkdirSync(exports, { recursive: true });
  const report = join(exports, '待删除.txt');
  writeFileSync(report, 'runtime delete');
  store.close();
  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  const headers = { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' };
  try {
    const overview = await (await fetch(runtime.config.baseUrl + '/app/storage/overview', { headers })).json();
    const item = overview.data.exports.items[0];
    assert.equal(item.name, '待删除.txt');
    const stale = await fetch(runtime.config.baseUrl + '/app/storage/delete', {
      method: 'POST', headers,
      body: JSON.stringify({ area: 'exports', path: item.path, expectedBytes: item.bytes + 1, expectedModifiedAt: item.modifiedAt }),
    });
    assert.equal(stale.status, 409);
    assert.equal(existsSync(report), true);
    const removed = await fetch(runtime.config.baseUrl + '/app/storage/delete', {
      method: 'POST', headers,
      body: JSON.stringify({ area: 'exports', path: item.path, expectedBytes: item.bytes, expectedModifiedAt: item.modifiedAt }),
    });
    const result = await removed.json();
    assert.equal(removed.status, 200, JSON.stringify(result));
    assert.equal(result.data.removedBytes, item.bytes);
    assert.equal(result.data.overview.exports.bytes, 0);
    assert.equal(existsSync(report), false);
  } finally {
    await runtime.close();
  }
});

test('运行时批量存储删除接口在任一快照过期时保持全部文件不变', async t => {
  const { home, store, id } = fixture(t);
  const exports = join(home, 'exports', id);
  mkdirSync(exports, { recursive: true });
  const first = join(exports, '甲.txt');
  const second = join(exports, '乙.txt');
  writeFileSync(first, 'first');
  writeFileSync(second, 'second');
  store.close();
  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  const headers = { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' };
  try {
    const overview = await (await fetch(runtime.config.baseUrl + '/app/storage/overview', { headers })).json();
    const items = overview.data.exports.items.map(item => ({
      area: 'exports', path: item.path, expectedBytes: item.bytes, expectedModifiedAt: item.modifiedAt,
    }));
    assert.equal(items.length, 2);
    const stale = await fetch(runtime.config.baseUrl + '/app/storage/delete-batch', {
      method: 'POST', headers,
      body: JSON.stringify({ items: [{ ...items[0], expectedBytes: items[0].expectedBytes + 1 }, items[1]] }),
    });
    assert.equal(stale.status, 409);
    assert.equal(existsSync(first), true);
    assert.equal(existsSync(second), true);
    const removed = await fetch(runtime.config.baseUrl + '/app/storage/delete-batch', {
      method: 'POST', headers, body: JSON.stringify({ items }),
    });
    const result = await removed.json();
    assert.equal(removed.status, 200, JSON.stringify(result));
    assert.equal(result.data.status, 'completed');
    assert.equal(result.data.removedEntries, 2);
    assert.equal(result.data.failedEntries, 0);
    assert.equal(result.data.removedFiles, 2);
    assert.equal(result.data.overview.exports.bytes, 0);
    assert.equal(existsSync(first), false);
    assert.equal(existsSync(second), false);
  } finally {
    await runtime.close();
  }
});

test('文件保留策略在单项拒绝访问时记录部分完成、成功数量和逐项结果', t => {
  if (process.platform === 'win32' ||
      (typeof process.getuid === 'function' && process.getuid() === 0)) {
    return t.skip('仅验证非 root 的 POSIX 目录权限');
  }
  const { home, store, id } = fixture(t);
  const exportRoot = join(home, 'exports', id);
  const lockedFolder = join(exportRoot, 'locked');
  mkdirSync(lockedFolder, { recursive: true });
  const first = join(exportRoot, 'a-first.xlsx');
  const second = join(lockedFolder, 'b-second.xlsx');
  writeFileSync(first, Buffer.alloc(29, 1));
  writeFileSync(second, Buffer.alloc(37, 2));
  ageFile(first, 50);
  ageFile(second, 40);
  const saved = manageStorageRetention(store, home, {
    action: 'save',
    policy: {
      attachments: { enabled: false, maxAgeDays: 0, maxBytes: 0 },
      exports: { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      autoEnabled: false,
      intervalHours: 24,
      totalMaxBytes: 0,
    },
  });
  assert.equal('run' in saved, false);
  assert.equal(saved.areas.exports.eligibleFiles, 2);
  let checks = 0;
  let locked = false;
  let result;
  try {
    result = runStorageRetentionPolicy(store, home, {
      action: 'run', trigger: 'manual', plan: saved.plan,
    }, () => {
      checks++;
      // 第 6 次校验位于完整预检之后、第一项删除之前，用来模拟扫描成功后目录写权限被收回。
      if (checks === 6) {
        chmodSync(lockedFolder, 0o500);
        locked = true;
      }
    });
  } finally {
    if (locked) chmodSync(lockedFolder, 0o700);
  }
  assert.ok(checks >= 6);
  assert.equal(result.run.status, 'partial');
  assert.equal(result.run.removedEntries, 1);
  assert.equal(result.run.failedEntries, 1);
  assert.equal(result.run.removedFiles, 1);
  assert.equal(result.run.removedBytes, 29);
  assert.match(result.run.message, /部分完成/u);
  assert.deepEqual(result.run.items.map(item => ({
    path: item.path, status: item.status, removedBytes: item.removedBytes,
  })), [
    { path: first.replace(home + '/exports/', ''), status: 'removed', removedBytes: 29 },
    { path: second.replace(home + '/exports/', ''), status: 'failed', removedBytes: 0 },
  ]);
  assert.equal(existsSync(first), false);
  assert.equal(existsSync(second), true);
  assert.equal(result.overview.exports.files, 1);
  assert.equal(result.overview.exports.bytes, 37);
  const stored = storageRetentionPolicy(store);
  assert.equal(stored.lastResult.status, 'partial');
  assert.equal(stored.lastResult.removedEntries, 1);
  assert.equal(stored.lastResult.failedEntries, 1);
  assert.equal(stored.history[0].status, 'partial');
  assert.equal(stored.history[0].removedEntries, 1);
  assert.equal(stored.history[0].failedEntries, 1);
  assert.equal(stored.history[0].items.length, 2);
  assert.equal(stored.history[0].items[0].status, 'removed');
  assert.equal(stored.history[0].items[1].status, 'failed');
  assert.match(stored.history[0].items[1].error, /权限不足/u);
});

test('保留策略清理后总览不可用仍保存完成状态和逐项结果', t => {
  const { home, store, id } = fixture(t);
  const exportRoot = join(home, 'exports', id);
  mkdirSync(exportRoot, { recursive: true });
  const target = join(exportRoot, 'retention-overview.txt');
  writeFileSync(target, Buffer.alloc(37, 9));
  ageFile(target, 50);
  const saved = manageStorageRetention(store, home, {
    action: 'save',
    policy: {
      attachments: { enabled: false, maxAgeDays: 0, maxBytes: 0 },
      exports: { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      autoEnabled: false,
      intervalHours: 24,
      totalMaxBytes: 0,
    },
  });
  assert.equal('run' in saved, false);
  let result;
  const restoreOverview = failStorageOverview(store);
  try {
    result = runStorageRetentionPolicy(store, home, {
      action: 'run',
      trigger: 'manual',
      plan: saved.plan,
    });
  } finally {
    restoreOverview();
  }
  assert.equal(result.overview, null);
  assert.equal(result.run.status, 'cleaned');
  assert.equal(result.run.removedEntries, 1);
  assert.equal(result.run.failedEntries, 0);
  assert.equal(result.run.removedFiles, 1);
  assert.equal(result.run.removedBytes, 37);
  assert.equal(result.run.items[0].status, 'removed');
  assert.equal(existsSync(target), false);
  const stored = storageRetentionPolicy(store);
  assert.equal(stored.lastResult.status, 'cleaned');
  assert.equal(stored.lastResult.removedEntries, 1);
  assert.equal(stored.lastResult.failedEntries, 0);
  assert.equal(stored.lastResult.removedBytes, 37);
  assert.equal(stored.lastResult.items[0].status, 'removed');
  assert.equal(stored.history[0].status, 'cleaned');
  assert.equal(storageOverview(store, home).exports.files, 0);
});

test('运行时提醒接口核对签名并持久化渠道历史', async t => {
  const { home, store } = fixture(t);
  const project = mkdtempSync(join(tmpdir(), 'creaone-reminder-project-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const workspace = store.createWorkspace({ name: '提醒记录', kind: 'coding', rootPath: project });
  const session = store.createSession({ workspaceId: workspace.id, title: '提醒会话' });
  const snapshots = new Snapshots(store, home);
  const first = snapshots.write(session.id, 'turn1', workspace.rootPath, 'warn.bin', Buffer.from('old'));
  snapshots.write(session.id, 'turn2', workspace.rootPath, 'warn.bin', Buffer.from('new'));
  store.run("UPDATE file_snapshots SET created_at='2020-01-01T00:00:00Z' WHERE id=?", first.id);
  store.run('INSERT OR REPLACE INTO version_retention VALUES(?,1,0)', session.id);
  store.close();
  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  const headers = { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' };
  try {
    const preview = await (await fetch(runtime.config.baseUrl + '/sessions/' + session.id + '/versions/storage', {
      method: 'POST', headers, body: JSON.stringify({ action: 'preview', scope: 'all' }),
    })).json();
    assert.equal(preview.data.reminder.kind, 'eligible');
    const recorded = await (await fetch(runtime.config.baseUrl + '/app/storage/reminders', {
      method: 'POST', headers,
      body: JSON.stringify({ signature: preview.data.reminder.signature, channel: 'system' }),
    })).json();
    assert.equal(recorded.code, 0);
    assert.equal(recorded.data.channel, 'system');
    const stale = await (await fetch(runtime.config.baseUrl + '/app/storage/reminders', {
      method: 'POST', headers,
      body: JSON.stringify({ signature: '0'.repeat(64), channel: 'in-app' }),
    })).json();
    assert.equal(stale.code, 40901);
    const after = await (await fetch(runtime.config.baseUrl + '/sessions/' + session.id + '/versions/storage', {
      method: 'POST', headers, body: JSON.stringify({ action: 'preview', scope: 'all' }),
    })).json();
    assert.equal(after.data.reminderHistory.length, 1);
    assert.equal(after.data.reminderHistory[0].channel, 'system');
  } finally {
    await runtime.close();
  }
});

test('运行时保留策略接口支持预览、保存和手动确认清理', async t => {
  const { home, store, id } = fixture(t);
  const exportFolder = join(home, 'exports', id);
  mkdirSync(exportFolder, { recursive: true });
  const oldUnused = join(exportFolder, '待清理.xlsx');
  writeFileSync(oldUnused, Buffer.alloc(31, 1));
  ageFile(oldUnused, 45);
  const oldReferenced = join(exportFolder, '受保护.xlsx');
  writeFileSync(oldReferenced, Buffer.alloc(29, 2));
  ageFile(oldReferenced, 50);
  store.run('INSERT INTO file_moves(id,session_id,origin,destination,created_at) VALUES(?,?,?,?,?)',
    'runtime-move', id, join(exportFolder, '原文件.xlsx'), oldReferenced, new Date().toISOString());
  store.close();

  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  const headers = { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' };
  const request = async (body) => {
    const response = await fetch(runtime.config.baseUrl + '/app/storage/retention', {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { response, body: await response.json() };
  };
  try {
    assert.equal((await fetch(runtime.config.baseUrl + '/app/storage/retention')).status, 401);
    const initial = await request();
    assert.equal(initial.response.status, 200);
    assert.equal(initial.body.data.policy.exports.enabled, false);
    assert.equal(initial.body.data.areas.exports.files, 2);
    const policy = {
      attachments: { enabled: false, maxAgeDays: 30, maxBytes: 0 },
      exports: { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      autoEnabled: false,
      intervalHours: 24,
    };
    const preview = await request({ action: 'preview', policy });
    assert.equal(preview.response.status, 200);
    assert.equal(preview.body.data.areas.exports.eligibleFiles, 1);
    assert.equal(preview.body.data.areas.exports.protectedFiles, 1);
    assert.equal(existsSync(oldUnused), true);
    const saved = await request({ action: 'save', policy });
    assert.equal(saved.response.status, 200);
    assert.equal(saved.body.data.areas.exports.preview[0].name, '待清理.xlsx');
    assert.equal(existsSync(oldUnused), true);
    const cleaned = await request({
      action: 'run', trigger: 'manual', plan: saved.body.data.plan,
    });
    assert.equal(cleaned.response.status, 200);
    assert.equal(cleaned.body.data.run.status, 'cleaned');
    assert.equal(cleaned.body.data.run.removedEntries, 1);
    assert.equal(existsSync(oldUnused), false);
    assert.equal(existsSync(oldReferenced), true);
    const after = await request();
    assert.equal(after.body.data.policy.history[0].status, 'cleaned');
    assert.equal(after.body.data.areas.exports.eligibleFiles, 0);
  } finally {
    await runtime.close();
  }
});

test('运行时重启后在空闲时按计划自动清理并记录系统执行历史', async t => {
  const { home, id, store } = fixture(t);
  const exportFolder = join(home, 'exports', id);
  mkdirSync(exportFolder, { recursive: true });
  const oldUnused = join(exportFolder, '自动清理.xlsx');
  writeFileSync(oldUnused, Buffer.alloc(24, 2));
  ageFile(oldUnused, 45);
  const oldReferenced = join(exportFolder, '自动保留.xlsx');
  writeFileSync(oldReferenced, Buffer.alloc(28, 3));
  ageFile(oldReferenced, 50);
  store.run('INSERT INTO file_moves(id,session_id,origin,destination,created_at) VALUES(?,?,?,?,?)',
    'schedule-move', id, join(exportFolder, '自动保留-原始.xlsx'), oldReferenced, new Date().toISOString());
  manageStorageRetention(store, home, {
    action: 'save',
    policy: {
      attachments: { enabled: false, maxAgeDays: 30, maxBytes: 0 },
      exports: { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      autoEnabled: true,
      intervalHours: 24,
    },
  });
  const row = store.get("SELECT value_json AS value FROM app_settings WHERE key='storage_retention'");
  const stored = JSON.parse(row.value);
  stored.nextRunAt = new Date(Date.now() - 5_000).toISOString();
  store.run("UPDATE app_settings SET value_json=? WHERE key='storage_retention'", JSON.stringify(stored));
  store.close();

  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  const headers = { Authorization: 'Bearer ' + runtime.config.token };
  try {
    let result;
    for (let attempt = 0; attempt < 240; attempt++) {
      const response = await fetch(runtime.config.baseUrl + '/app/storage/retention', { headers });
      if (response.status === 200) {
        const body = await response.json();
        if (body.data.policy.lastResult?.trigger === 'schedule') {
          result = body.data;
          break;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(result, '自动清理未在预期时间内完成');
    assert.equal(result.policy.lastResult.status, 'cleaned');
    assert.equal(result.policy.lastResult.removedEntries, 1);
    assert.equal(result.areas.exports.eligibleFiles, 0);
    assert.equal(existsSync(oldUnused), false);
    assert.equal(existsSync(oldReferenced), true);
    assert.ok(Date.parse(result.policy.nextRunAt) > Date.now());
  } finally {
    await runtime.close();
  }
  const verified = new Store(home);
  try {
    const record = verified.get(`SELECT trigger,status,removed_entries AS removedEntries
      FROM storage_retention_history ORDER BY rowid DESC LIMIT 1`);
    assert.equal(record.trigger, 'schedule');
    assert.equal(record.status, 'cleaned');
    assert.equal(record.removedEntries, 1);
    const policy = storageRetentionPolicy(verified);
    assert.equal(policy.lastResult.trigger, 'schedule');
    assert.ok(Date.parse(policy.nextRunAt) > Date.now());
  } finally {
    verified.close();
  }
});

test('运行时重启后执行到期的自动重试并在成功后恢复正常周期', async t => {
  const { home, id, store } = fixture(t);
  const exportFolder = join(home, 'exports', id);
  mkdirSync(exportFolder, { recursive: true });
  const target = join(exportFolder, '重试后清理.txt');
  writeFileSync(target, Buffer.alloc(18, 4));
  ageFile(target, 45);
  manageStorageRetention(store, home, {
    action: 'save',
    policy: {
      attachments: { enabled: false, maxAgeDays: 0, maxBytes: 0 },
      exports: { enabled: true, maxAgeDays: 30, maxBytes: 0 },
      autoEnabled: true,
      intervalHours: 24,
      totalMaxBytes: 0,
    },
  });
  const failedAt = Date.now() - 1_000;
  recordStorageRetentionRun(store, 'schedule', 'failed', { message: '文件暂时被占用' }, failedAt);
  const row = store.get("SELECT value_json AS value FROM app_settings WHERE key='storage_retention'");
  const stored = JSON.parse(row.value);
  stored.nextRunAt = new Date(Date.now() - 5_000).toISOString();
  store.run("UPDATE app_settings SET value_json=? WHERE key='storage_retention'", JSON.stringify(stored));
  store.close();

  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  const headers = { Authorization: 'Bearer ' + runtime.config.token };
  try {
    let result;
    for (let attempt = 0; attempt < 240; attempt++) {
      const response = await fetch(runtime.config.baseUrl + '/app/storage/retention', { headers });
      if (response.status === 200) {
        const body = await response.json();
        if (body.data.policy.lastResult?.trigger === 'retry' &&
            body.data.policy.lastResult.status === 'cleaned') {
          result = body.data;
          break;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(result, '自动重试未在预期时间内完成');
    assert.equal(result.policy.retryCount, 0);
    assert.equal(result.policy.nextRetryAt, null);
    assert.equal(existsSync(target), false);
    assert.ok(Date.parse(result.policy.nextRunAt) > Date.now());
  } finally {
    await runtime.close();
  }
});
