import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-history-'));
  const db = new Store(home);
  const workspaceId = db.workspaces()[0].id;
  const { id } = db.createSession({ workspaceId });
  const other = db.createSession({ workspaceId }).id;
  t.after(() => {
    if (db.db.isOpen) db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const append = (from, to) => db.transaction(() => {
    for (let i = from; i <= to; i++) {
      const turnId = 'turn-' + i;
      db.append(id, 'user', 'user_message', { turnId, content: '问题' + i });
      db.append(id, 'system', 'turn_started', { turnId });
      if (i === 26) {
        for (let j = 0; j < 200; j++) db.append(id, 'tool', 'tool_result', { turnId, toolName: 'read_file', output: '长输出' });
        db.append(id, 'system', 'approval_required', { turnId, approvalId: 'approval' });
        db.append(id, 'system', 'approval_resolved', { turnId, approvalId: 'approval', decision: 'allow_once' });
      }
      db.append(id, 'assistant', 'assistant_message', { turnId, content: '回复' + i });
      db.append(id, 'system', 'turn_completed', { turnId, finishReason: 'stop' });
    }
  });
  return { home, db, id, other, append };
}

test('历史分页按用户轮次取整，长轮审批不拆分，追加新消息不改变既有游标', t => {
  const { db, id, append } = fixture(t);
  assert.deepEqual(db.historyPage(id), { before: null, events: [], context: [] });
  db.append(id, 'system', 'harness_switched', { toHarness: 'creaone-native' });
  append(1, 24);
  assert.equal(db.historyPage(id).before, null);
  append(25, 49);
  const all = db.events(id);
  const latest = db.historyPage(id);
  assert.equal(latest.events[0].payload.turnId, 'turn-26');
  assert.equal(latest.events.filter(e => e.payload.turnId === 'turn-26').length, 206);
  append(50, 52);
  const middle = db.historyPage(id, latest.before);
  const oldest = db.historyPage(id, middle.before);
  assert.equal(oldest.before, null);
  assert.deepEqual([...oldest.events, ...middle.events, ...latest.events], all);
  assert.equal(db.events(id).length, all.length + 12);
});

test('最新页保留工作面板依赖及已编辑评审，不携带旧正文和无关工具输出', t => {
  const { db, id, append } = fixture(t);
  const payload = { kind: 'review', title: '验收', summary: '', items: [{ id: 'a', level: '边界', text: '重试', done: false }] };
  const checklistId = db.append(id, 'tool', 'artifact_preview', { kind: 'review', payload });
  db.editReview(id, { op: 'set', checklistId, itemId: 'a', done: true });
  db.append(id, 'tool', 'tool_result', { toolName: 'run_project_action', ok: true });
  db.append(id, 'tool', 'tool_result', { toolName: 'read_file', output: '不可见内容' });
  db.append(id, 'tool', 'snapshot_created', { snapshot: { filePath: 'a.txt' } });
  db.append(id, 'system', 'session_compacted', { summaryText: '摘要' });
  append(1, 60);
  const { context, events } = db.historyPage(id);
  assert.deepEqual(context.map(e => e.type), ['artifact_preview', 'tool_result', 'snapshot_created', 'session_compacted']);
  assert.equal(context[0].payload.eventId, checklistId);
  assert.equal(context[0].payload.payload.items[0].done, true);
  assert.equal(context[1].payload.toolName, 'run_project_action');
  assert.equal(JSON.stringify({ context, events }).includes('长输出'), false);
  assert.equal(db.events(id)[0].payload.payload.items[0].done, false);
});

test('历史接口校验授权、会话和游标，并保持全量 events 接口兼容', async t => {
  const { db, id, home, other, append } = fixture(t);
  append(1, 25);
  for (const turnId of ['turn-1', 'turn-25']) {
    db.run('INSERT INTO task_usage VALUES(?,?,?)', id, turnId, JSON.stringify({ sessionId: id, turnId, revision: 1 }));
  }
  db.append(id, 'assistant', 'tool_call', { turnId: 'turn-25', callId: 'call-25', toolName: 'read_file', args: {} });
  db.append(id, 'tool', 'tool_result', { turnId: 'turn-25', callId: 'call-25', toolName: 'read_file', ok: true, output: '完成' });
  const count = db.workbenchEvents(id).length;
  db.close();
  const runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
  const historyPage = Store.prototype.historyPage;
  const turnActivityPage = Store.prototype.turnActivityPage;
  try {
    Store.prototype.historyPage = () => { throw new Error('历史查询不应在 Electron 主线程同步执行'); };
    Store.prototype.turnActivityPage = () => { throw new Error('活动明细查询不应在 Electron 主线程同步执行'); };
    const url = runtime.config.baseUrl + '/sessions/';
    const read = async path => (await fetch(url + path, { headers: { Authorization: 'Bearer ' + runtime.config.token } })).json();
    assert.equal((await fetch(url + id + '/history')).status, 401);
    const page = (await read(id + '/history')).data;
    const older = (await read(id + '/history?before=' + page.before)).data;
    assert.equal(older.events.length + page.events.length, count);
    assert.deepEqual(page.usage.map(item => item.turnId), ['turn-25']);
    assert.deepEqual(older.usage.map(item => item.turnId), ['turn-1']);
    assert.equal((await read(id + '/events')).data.length, count);
    assert.equal((await read(other + '/history?before=' + page.before)).code, 40001);
    const activity = (await read(id + '/turn-activity?turnId=turn-25&offset=0&limit=25')).data;
    assert.equal(activity.total, 2);
    assert.equal(activity.events.length, 2);
    assert.equal(activity.hasMore, false);
    for (const bad of ['', '0', '2', '-1', '9999999999999999999', 'abc']) {
      assert.equal((await read(id + '/history?before=' + bad)).code, 40001);
    }
  } finally {
    Store.prototype.historyPage = historyPage;
    Store.prototype.turnActivityPage = turnActivityPage;
    await runtime.close();
  }
});
