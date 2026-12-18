import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-search-index-'));
  const store = new Store(home);
  t.after(() => {
    if (store.db.isOpen) store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, store };
}

test('正文更新立即替换 FTS 词项，不重复且保留标题索引', t => {
  const { store } = fixture(t);
  const sessionId = store.createSession({ workspaceId: 'personal', title: '标题保留索引' }).id;
  const eventId = store.append(sessionId, 'assistant', 'assistant_message', { content: '旧正文词' });

  store.run('UPDATE events SET payload_json=? WHERE id=?', JSON.stringify({ content: '新正文词' }), eventId);

  assert.deepEqual(store.sessions('personal', '新正文词').map(session => session.id), [sessionId]);
  assert.deepEqual(store.sessions('personal', '旧正文词'), []);
  assert.deepEqual(store.sessions('personal', '标题保留').map(session => session.id), [sessionId]);
  assert.equal(store.get('SELECT count(*) n FROM events_fts WHERE entry_id=?', eventId).n, 1);
  assert.equal(store.get("SELECT count(*) n FROM events_fts WHERE entry_id='title:' || ?", sessionId).n, 1);
});

test('小日志与大日志互转时 FTS 和日志索引分流不残留重复项', t => {
  const { store } = fixture(t);
  const sessionId = store.createSession({ workspaceId: 'personal', title: '日志分流' }).id;
  const large = '日志填充'.repeat(20_000) + '大日志旧词';
  const eventId = store.append(sessionId, 'tool', 'tool_result', { output: large });
  assert.equal(store.get('SELECT count(*) n FROM events_fts WHERE entry_id=?', eventId).n, 0);
  assert.equal(store.get('SELECT count(*) n FROM log_search WHERE event_id=?', eventId).n, 1);

  store.run('UPDATE events SET payload_json=? WHERE id=?', JSON.stringify({ output: '小日志新词' }), eventId);
  assert.deepEqual(store.sessions('personal', '小日志新词').map(session => session.id), [sessionId]);
  assert.equal(store.get('SELECT count(*) n FROM events_fts WHERE entry_id=?', eventId).n, 1);
  assert.equal(store.get('SELECT count(*) n FROM log_search WHERE event_id=?', eventId).n, 0);

  store.run('UPDATE events SET payload_json=? WHERE id=?', JSON.stringify({ output: large + '再次变大' }), eventId);
  assert.deepEqual(store.sessions('personal', '再次变大').map(session => session.id), [sessionId]);
  assert.equal(store.get('SELECT count(*) n FROM events_fts WHERE entry_id=?', eventId).n, 0);
  assert.equal(store.get('SELECT count(*) n FROM log_search WHERE event_id=?', eventId).n, 1);
});

test('旧库只迁移一次，升级后能搜到新词且旧词消失', t => {
  const { home, store } = fixture(t);
  const sessionId = store.createSession({ workspaceId: 'personal', title: '升级标题可搜' }).id;
  const eventId = store.append(sessionId, 'assistant', 'assistant_message', { content: '升级前旧词' });
  store.db.exec(`DROP TRIGGER events_index_update;
    DROP TRIGGER queue_large_log_update;
    DELETE FROM search_index_migrations WHERE name='events-fts-v1'`);
  store.run('UPDATE events SET payload_json=? WHERE id=?', JSON.stringify({ content: '升级后新词' }), eventId);
  assert.deepEqual(store.sessions('personal', '升级前旧词').map(session => session.id), [sessionId]);
  store.close();

  const started = performance.now();
  const migrated = new Store(home);
  const elapsedMs = performance.now() - started;
  t.diagnostic(`单条旧库 FTS 迁移耗时 ${elapsedMs.toFixed(1)} ms`);
  try {
    assert.deepEqual(migrated.sessions('personal', '升级后新词').map(session => session.id), [sessionId]);
    assert.deepEqual(migrated.sessions('personal', '升级前旧词'), []);
    assert.deepEqual(migrated.sessions('personal', '升级标题可搜').map(session => session.id), [sessionId]);
    assert.equal(migrated.get("SELECT version FROM search_index_migrations WHERE name='events-fts-v1'").version, 1);
    assert.equal(migrated.get('SELECT count(*) n FROM events_fts WHERE entry_id=?', eventId).n, 1);

    migrated.run('INSERT INTO events_fts VALUES (?,?,?)', sessionId, 'migration-probe', '二次启动探针');
  } finally {
    migrated.close();
  }

  const reopened = new Store(home);
  try {
    assert.equal(reopened.get("SELECT count(*) n FROM events_fts WHERE entry_id='migration-probe'").n, 1);
    assert.equal(reopened.get('SELECT count(*) n FROM events_fts WHERE entry_id=?', eventId).n, 1);
    assert.equal(reopened.get("SELECT count(*) n FROM events_fts WHERE entry_id='title:' || ?", sessionId).n, 1);
  } finally {
    reopened.close();
  }
});
