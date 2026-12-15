import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';

function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-task-history-')));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return store;
}

const usage = (elapsedMs, inputTokens, outputTokens, calls = 1, partialCalls = 0) => ({
  elapsedMs, inputTokens, outputTokens, calls, partialCalls, tokenLimit: 0, timeLimitMs: 0
});

function appendTurn(store, sessionId, turnId, content, type, payload, at, taskUsage) {
  store.append(sessionId, 'user', 'user_message', { turnId, content });
  const id = store.append(sessionId, 'system', type, { turnId, ...payload });
  store.run('UPDATE events SET created_at=? WHERE id=?', new Date(at).toISOString(), id);
  if (taskUsage) {
    store.run('INSERT INTO task_usage(session_id,turn_id,usage_json) VALUES (?,?,?)',
      sessionId, turnId, JSON.stringify({ sessionId, turnId, ...taskUsage }));
  }
}

test('任务历史按范围汇总已结束对话与编排，排除工作流重复终态和原始错误文本', t => {
  const store = fixture(t);
  const session = store.createSession({ workspaceId: 'personal', title: '历史任务' });
  const other = store.createSession({ workspaceId: 'personal', title: '编排历史' });
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const ago = hours => now - hours * 60 * 60 * 1000;
  appendTurn(store, session.id, 'done', '  修复   登录问题\n并补充测试  ', 'turn_completed',
    { finishReason: 'stop' }, ago(10), usage(5000, 100, 200, 2));
  appendTurn(store, session.id, 'timeout', '请求接口', 'turn_error',
    { message: '连接超时 /private/key' }, ago(3));
  appendTurn(store, session.id, 'cancelled', '中止任务', 'turn_completed',
    { finishReason: 'aborted' }, ago(1));
  appendTurn(store, session.id, 'limited', '继续执行', 'turn_completed',
    { finishReason: 'stop', stepLimitReached: true }, ago(5));
  appendTurn(store, session.id, 'week', '两天前的任务'.repeat(30), 'turn_completed',
    { finishReason: 'stop' }, ago(48), usage(1000, 10, 20));
  appendTurn(store, session.id, 'old', '更早的任务', 'turn_completed',
    { finishReason: 'stop' }, ago(240), usage(1000, 10, 20));

  const completed = store.createWorkflowRun({
    sessionId: other.id, workspaceId: 'personal', turnId: 'flow-done', mode: 'full',
    prompt: '完成编排交付', status: 'planning', currentPhase: 'planning',
    maxRounds: 2, profileSnapshot: {}
  });
  store.updateWorkflowRun(completed.id, { status: 'completed', round: 2 });
  store.run('UPDATE workflow_runs SET updated_at=? WHERE id=?', new Date(ago(4)).toISOString(), completed.id);
  store.append(other.id, 'system', 'turn_completed', { turnId: 'flow-done', finishReason: 'stop' });
  store.run('INSERT OR REPLACE INTO task_usage(session_id,turn_id,usage_json) VALUES (?,?,?)',
    other.id, 'flow-done', JSON.stringify({ sessionId: other.id, turnId: 'flow-done', ...usage(9000, 500, 700, 3) }));

  const halted = store.createWorkflowRun({
    sessionId: other.id, workspaceId: 'personal', turnId: 'flow-halted', mode: 'full',
    prompt: '触发熔断', status: 'planning', currentPhase: 'planning',
    maxRounds: 1, profileSnapshot: {}
  });
  store.updateWorkflowRun(halted.id, { status: 'halted', errorMessage: '重复问题终止' });
  store.run('UPDATE workflow_runs SET updated_at=? WHERE id=?', new Date(ago(26)).toISOString(), halted.id);

  const interrupted = store.createWorkflowRun({
    sessionId: other.id, workspaceId: 'personal', turnId: 'flow-interrupted', mode: 'full',
    prompt: '异常退出', status: 'planning', currentPhase: 'planning',
    maxRounds: 1, profileSnapshot: {}
  });
  store.updateWorkflowRun(interrupted.id, {
    status: 'cancelled', errorMessage: '运行时退出，流水线已中止'
  });
  store.run('UPDATE workflow_runs SET updated_at=? WHERE id=?', new Date(ago(480)).toISOString(), interrupted.id);

  const day = store.taskHistory('24h', now);
  assert.equal(day.from, new Date(ago(24)).toISOString());
  assert.equal(day.truncated, false);
  assert.deepEqual(day.records.map(row => row.turnId).sort(), ['cancelled', 'done', 'flow-done', 'limited', 'timeout']);
  const done = day.records.find(row => row.turnId === 'done');
  assert.equal(done.status, 'completed');
  assert.equal(done.promptExcerpt, '修复 登录问题 并补充测试');
  assert.equal(done.sessionTitle, '历史任务');
  assert.deepEqual(done.usage, usage(5000, 100, 200, 2));
  assert.equal(day.records.find(row => row.turnId === 'timeout').issue, 'timeout');
  assert.equal(day.records.find(row => row.turnId === 'limited').issue, 'steps');
  assert.equal(day.records.find(row => row.turnId === 'cancelled').status, 'cancelled');
  const flow = day.records.find(row => row.turnId === 'flow-done');
  assert.deepEqual([flow.workflowId, flow.workflowStatus, flow.round, flow.promptExcerpt],
    [completed.id, 'completed', 2, '完成编排交付']);
  assert.equal(day.records.filter(row => row.turnId === 'flow-done').length, 1);
  assert.equal(JSON.stringify(day).includes('/private/key'), false);

  const week = store.taskHistory('7d', now);
  assert.deepEqual(week.records.map(row => row.turnId).sort(),
    ['cancelled', 'done', 'flow-done', 'flow-halted', 'limited', 'timeout', 'week']);
  const weekFlow = week.records.find(row => row.turnId === 'flow-halted');
  assert.deepEqual([weekFlow.status, weekFlow.workflowStatus, weekFlow.issue], ['failed', 'halted', 'workflow']);
  assert.equal(week.records.find(row => row.turnId === 'week').promptExcerpt.length, 160);
  assert.match(week.records.find(row => row.turnId === 'week').promptExcerpt, /…$/u);

  const month = store.taskHistory('30d', now);
  assert.equal(month.records.length, 9);
  assert.equal(month.records.find(row => row.turnId === 'flow-interrupted').status, 'interrupted');
  assert.equal(month.records.find(row => row.turnId === 'old').status, 'completed');
});

test('任务历史最多返回最近 200 条并标记截断', t => {
  const store = fixture(t);
  const session = store.createSession({ workspaceId: 'personal', title: '批量历史' });
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  store.transaction(() => {
    for (let index = 0; index < 205; index++) {
      appendTurn(store, session.id, 'turn-' + index, '任务 ' + index, 'turn_completed',
        { finishReason: 'stop' }, now - index * 1000);
    }
  });
  const history = store.taskHistory('24h', now);
  assert.equal(history.records.length, 200);
  assert.equal(history.truncated, true);
  assert.equal(history.records[0].turnId, 'turn-0');
  assert.equal(history.records.at(-1).turnId, 'turn-199');
});
