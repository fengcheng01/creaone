import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-history-snapshot-'));
  const store = new Store(home);
  const writer = new DatabaseSync(join(home, 'creaone.sqlite'));
  writer.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
  t.after(() => {
    if (store.db.isOpen) store.close();
    if (writer.isOpen) writer.close();
    rmSync(home, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: 'personal', title: '快照隔离' });
  return { store, writer, sessionId: session.id };
}

function appendRaw(writer, sessionId, role, type, payload) {
  const seq = writer.prepare(
    'SELECT coalesce(max(seq),0)+1 AS seq FROM events WHERE session_id=?',
  ).get(sessionId).seq;
  writer.prepare(`INSERT INTO events(id,session_id,seq,role,type,payload_json,created_at)
    VALUES(?,?,?,?,?,?,?)`).run(
    randomUUID(), sessionId, seq, role, type, JSON.stringify(payload), new Date().toISOString(),
  );
}

/**
 * 在读取连接上临时遮蔽 event_turn_index，让第一条读取查询在扫描期间通过另一连接提交写入。
 * 用于确定性地覆盖“统计查询与正文查询之间发生提交”的时序，而不是靠压测碰运气。
 */
function installConcurrentCommit(store, onFirstRead) {
  let fired = false;
  store.db.function('creaone_test_turn_index_barrier', () => {
    if (!fired) {
      fired = true;
      onFirstRead();
    }
    return 0;
  });
  store.db.exec(`CREATE TEMP VIEW event_turn_index AS
    SELECT event_id, session_id, seq, type, turn_id, failed
    FROM main.event_turn_index
    WHERE creaone_test_turn_index_barrier() = 0`);
}

test('历史分页的轮次统计与正文读取共享同一只读快照', t => {
  const { store, writer, sessionId } = fixture(t);
  store.transaction(() => {
    store.append(sessionId, 'user', 'user_message', { turnId: 'turn-old', content: '旧问题' });
    store.append(sessionId, 'assistant', 'assistant_message', { turnId: 'turn-old', content: '旧回答' });
    store.append(sessionId, 'system', 'turn_completed', { turnId: 'turn-old' });
  });
  installConcurrentCommit(store, () => {
    writer.exec('BEGIN IMMEDIATE');
    appendRaw(writer, sessionId, 'user', 'user_message', { turnId: 'turn-new', content: '并发追加的新问题' });
    appendRaw(writer, sessionId, 'assistant', 'assistant_message', { turnId: 'turn-new', content: '并发追加的新回答' });
    writer.exec('COMMIT');
  });

  const page = store.historyPage(sessionId, undefined, true);
  assert.deepEqual(page.events.map(event => event.payload.turnId), ['turn-old', 'turn-old', 'turn-old']);
  assert.equal(page.deferredActivityTurns, undefined);

  const next = store.historyPage(sessionId, undefined, true);
  assert.deepEqual(next.events.map(event => event.payload.turnId), [
    'turn-old', 'turn-old', 'turn-old', 'turn-new', 'turn-new',
  ]);
});

test('活动明细分页的 total、hasMore 与事件行来自同一只读快照', t => {
  const { store, writer, sessionId } = fixture(t);
  const turnId = 'turn-activity';
  store.transaction(() => {
    store.append(sessionId, 'user', 'user_message', { turnId, content: '检查活动分页' });
    for (let step = 1; step <= 40; step++) {
      const callId = `call-${step}`;
      store.append(sessionId, 'assistant', 'tool_call', {
        turnId, callId, toolName: 'read_file', args: { path: `file-${step}.ts` },
      });
      store.append(sessionId, 'tool', 'tool_result', {
        turnId, callId, toolName: 'read_file', ok: true, output: '日志'.repeat(80),
      });
    }
  });
  installConcurrentCommit(store, () => {
    writer.exec('BEGIN IMMEDIATE');
    appendRaw(writer, sessionId, 'assistant', 'tool_call', {
      turnId, callId: 'call-late', toolName: 'read_file', args: { path: 'late.ts' },
    });
    appendRaw(writer, sessionId, 'tool', 'tool_result', {
      turnId, callId: 'call-late', toolName: 'read_file', ok: true, output: '最后一步已完成',
    });
    appendRaw(writer, sessionId, 'system', 'turn_completed', { turnId });
    writer.exec('COMMIT');
  });

  const page = store.turnActivityPage(sessionId, turnId, 0, 200);
  assert.equal(page.total, 80);
  assert.equal(page.events.length, 80);
  assert.equal(page.hasMore, false);
  assert.equal(page.events.some(event => event.payload.callId === 'call-late'), false);

  const next = store.turnActivityPage(sessionId, turnId, 0, 200);
  assert.equal(next.total, 82);
  assert.equal(next.events.length, 82);
  assert.equal(next.hasMore, false);
  assert.equal(next.events.filter(event => event.payload.callId === 'call-late').length, 2);
});
