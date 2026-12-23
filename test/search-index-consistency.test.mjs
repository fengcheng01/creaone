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

test('轻量轮次索引随事件写入、更新、删除和会话级联保持同步', t => {
  const { store } = fixture(t);
  const sessionId = store.createSession({ workspaceId: 'personal', title: '轮次索引' }).id;
  const eventId = store.append(sessionId, 'tool', 'tool_result', { turnId: 'turn-a', ok: false });
  const read = () => store.get(
    'SELECT session_id AS sessionId, seq, type, turn_id AS turnId, failed FROM event_turn_index WHERE event_id=?',
    eventId,
  );
  const initial = read();
  assert.deepEqual({ ...initial }, {
    sessionId, seq: initial.seq, type: 'tool_result', turnId: 'turn-a', failed: 1,
  });
  store.run('UPDATE events SET payload_json=? WHERE id=?',
    JSON.stringify({ turnId: 'turn-b', ok: true }), eventId);
  assert.equal(read().turnId, 'turn-b');
  assert.equal(read().failed, 0);
  store.run('UPDATE events SET type=? WHERE id=?', 'tool_call', eventId);
  assert.equal(read().type, 'tool_call');
  store.run('DELETE FROM events WHERE id=?', eventId);
  assert.equal(store.get('SELECT count(*) n FROM event_turn_index WHERE session_id=?', sessionId).n, 0);

  store.append(sessionId, 'user', 'user_message', { turnId: 'turn-c', content: '问题' });
  assert.equal(store.get('SELECT count(*) n FROM event_turn_index WHERE session_id=?', sessionId).n, 1);
  store.deleteSession(sessionId);
  assert.equal(store.get('SELECT count(*) n FROM event_turn_index WHERE session_id=?', sessionId).n, 0);
});

test('旧库启动时为已有事件回填轻量轮次索引且只迁移一次', t => {
  const { home, store } = fixture(t);
  const sessionId = store.createSession({ workspaceId: 'personal', title: '旧库回填' }).id;
  const failedId = store.append(sessionId, 'tool', 'tool_result', { turnId: 'legacy-turn', ok: false });
  const plainId = store.append(sessionId, 'assistant', 'assistant_message', { turnId: 'legacy-turn', content: '完成' });
  store.db.exec(`DELETE FROM event_turn_index;
    DELETE FROM search_index_migrations WHERE name='event-turn-index-v1'`);
  store.close();

  const migrated = new Store(home);
  try {
    assert.deepEqual(
      { ...migrated.get('SELECT turn_id AS turnId, failed FROM event_turn_index WHERE event_id=?', failedId) },
      { turnId: 'legacy-turn', failed: 1 },
    );
    assert.equal(
      migrated.get('SELECT turn_id AS turnId FROM event_turn_index WHERE event_id=?', plainId).turnId,
      'legacy-turn',
    );
    assert.equal(
      migrated.get("SELECT version FROM search_index_migrations WHERE name='event-turn-index-v1'").version,
      1,
    );
  } finally {
    migrated.close();
  }
});
