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
import {
  databaseStats, deleteStorageEntries, deleteStorageEntry, storageOverview,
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
  assert.equal(removed.removedEntries, 2);
  assert.equal(removed.removedFiles, 3);
  assert.equal(removed.removedBytes, latestAttachment.bytes + Buffer.byteLength(metaText) + latestExport.bytes);
  assert.equal(existsSync(attachment), false);
  assert.equal(existsSync(meta), false);
  assert.equal(existsSync(report), false);
  assert.equal(existsSync(sibling), true);
  assert.equal(removed.overview.exports.files, 0);
  assert.equal(removed.overview.attachments.files, 1);
  assert.equal(removed.overview.attachments.bytes, 30);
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
    assert.equal(result.data.removedEntries, 2);
    assert.equal(result.data.removedFiles, 2);
    assert.equal(result.data.overview.exports.bytes, 0);
    assert.equal(existsSync(first), false);
    assert.equal(existsSync(second), false);
  } finally {
    await runtime.close();
  }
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
