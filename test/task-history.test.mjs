import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  TASK_HISTORY_PAGE_SIZE, encodeTaskHistoryCursor, parseTaskHistoryCursor,
  taskHistoryCsvHeader, taskHistoryCsvRow, taskHistoryTrend, taskHistoryTrendLayout,
} from '../common/task-history.ts';
import { Store } from '../src/storage/db.ts';
import { saveTaskHistoryCsv } from '../electron/task-history-export.ts';

test('历史 CSV 等待保存选择，取消静默，写入完成才返回路径，错误不报成功', async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-export-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const name = 'creaone-task-history-24h-202612191800.csv';
  const csv = taskHistoryCsvHeader() + '示例\r\n';
  const filePath = join(root, name);
  const choose = Promise.withResolvers();
  const pending = saveTaskHistoryCsv(name, csv, () => choose.promise);
  choose.resolve({ canceled: true, filePath });
  assert.deepEqual(await pending, { saved: false });
  assert.throws(() => readFileSync(filePath), { code: 'ENOENT' });
  const saved = await saveTaskHistoryCsv(name, csv, async () => ({ canceled: false, filePath }));
  assert.deepEqual(saved, { saved: true, filePath });
  assert.equal(readFileSync(filePath, 'utf8'), csv);
  const failed = await saveTaskHistoryCsv(name, csv, async () => ({ canceled: false, filePath: join(root, 'missing', name) }));
  assert.equal(failed.saved, false);
  assert.ok(failed.message);
});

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
  assert.equal(day.query, '');
  assert.equal(day.status, 'all');
  assert.deepEqual(day.counts, { all: 5, completed: 2, failed: 2, interrupted: 0, cancelled: 1 });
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
  const workflowIssues = store.taskHistory('7d', now, undefined, '', 'all', 'workflow');
  assert.deepEqual(workflowIssues.records.map(row => row.turnId), ['flow-halted']);
  const stepIssues = store.taskHistory('7d', now, undefined, '', 'all', 'steps');
  assert.deepEqual(stepIssues.records.map(row => row.turnId), ['limited']);
  assert.equal(week.records.find(row => row.turnId === 'week').promptExcerpt.length, 160);
  assert.match(week.records.find(row => row.turnId === 'week').promptExcerpt, /…$/u);

  const month = store.taskHistory('30d', now);
  assert.equal(month.records.length, 9);
  assert.equal(month.records.find(row => row.turnId === 'flow-interrupted').status, 'interrupted');
  assert.equal(month.records.find(row => row.turnId === 'old').status, 'completed');
});

test('任务历史按稳定游标分页，每页最多 200 条且不重复不遗漏', t => {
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
  assert.equal(history.records.length, TASK_HISTORY_PAGE_SIZE);
  assert.equal(history.truncated, true);
  assert.equal(history.records[0].turnId, 'turn-0');
  assert.equal(history.records.at(-1).turnId, 'turn-199');
  assert.ok(history.nextBefore);
  const cursor = parseTaskHistoryCursor(history.nextBefore);
  assert.deepEqual(cursor, {
    range: '24h',
    at: now,
    updatedAt: history.records.at(-1).updatedAt,
    id: history.records.at(-1).id,
    query: '',
    status: 'all',
    issue: 'all'
  });
  const older = store.taskHistory('24h', cursor.at, cursor);
  assert.equal(older.records.length, 5);
  assert.equal(older.truncated, false);
  assert.equal(older.nextBefore, undefined);
  assert.equal(older.generatedAt, history.generatedAt);
  assert.equal(older.from, history.from);
  const ids = [...history.records, ...older.records].map(row => row.id);
  assert.equal(ids.length, 205);
  assert.equal(new Set(ids).size, 205);
  assert.throws(() => store.taskHistory('7d', cursor.at, cursor), /分页范围不匹配/u);
});

test('任务历史首屏只返回 200 条时，汇总与趋势仍覆盖完整筛选结果', t => {
  const store = fixture(t);
  const session = store.createSession({ workspaceId: 'personal', title: '完整历史统计' });
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const expectedRecords = [];
  store.transaction(() => {
    for (let index = 0; index < 205; index++) {
      const turnId = 'summary-' + index;
      const type = index === 2 ? 'turn_error' : 'turn_completed';
      const payload = type === 'turn_error'
        ? { message: '权限不足' }
        : { finishReason: index === 4 ? 'aborted' : 'stop' };
      const prompt = (index % 10 === 0 ? 'Maven ' : '') + '任务 ' + index;
      const taskUsage = index === 0 || index === 1 || index === 5 ? undefined
        : index === 2 ? usage(9000, 10, 5, 2, 1)
          : index === 3 ? usage(5000, 100, 20, 3)
            : index === 4 ? usage(3000, 7, 3, 1)
              : usage(index * 100, 10, 5, 1);
      const updatedAt = new Date(now - index * 6 * 60 * 1000).toISOString();
      appendTurn(store, session.id, turnId, prompt, type, payload,
        now - index * 6 * 60 * 1000, taskUsage);
      expectedRecords.push({
        status: index === 2 ? 'failed' : index === 4 ? 'cancelled' : 'completed',
        updatedAt,
        ...(taskUsage ? { usage: taskUsage } : {})
      });
    }
    store.run('INSERT INTO task_usage(session_id,turn_id,usage_json) VALUES (?,?,?)',
      session.id, 'summary-1', 'not-json');
    store.run('INSERT INTO task_usage(session_id,turn_id,usage_json) VALUES (?,?,?)',
      session.id, 'summary-5', '[]');
  });

  const durations = [5000, ...Array.from({ length: 199 }, (_, index) => (index + 6) * 100)]
    .sort((left, right) => left - right);
  const expectedMedian = (durations[99] + durations[100]) / 2;
  const history = store.taskHistory('24h', now);
  assert.equal(history.records.length, TASK_HISTORY_PAGE_SIZE);
  assert.equal(history.truncated, true);
  assert.deepEqual(history.counts, {
    all: 205, completed: 203, failed: 1, interrupted: 0, cancelled: 1
  });
  assert.deepEqual(history.summary, {
    total: 205,
    completed: 203,
    failed: 1,
    interrupted: 0,
    cancelled: 1,
    successRate: 203 / 204 * 100,
    measured: 202,
    calls: 205,
    tokens: 3130,
    partial: true,
    medianMs: expectedMedian
  });
  const layout = taskHistoryTrendLayout('24h', now);
  assert.deepEqual(history.trend.map(point => ({
    key: point.key, label: point.label, startAt: point.startAt, endAt: point.endAt
  })), layout.buckets.map(({ key, label, startAt, endAt }) => ({
    key, label, startAt, endAt
  })));
  assert.deepEqual(history.trend.map(point => point.taskCount), [4, 40, 40, 40, 40, 41]);
  assert.equal(history.trend.reduce((sum, point) => sum + point.taskCount, 0), 205);
  assert.equal(history.trend.reduce((sum, point) => sum + point.completed, 0), 203);
  assert.equal(history.trend.reduce((sum, point) => sum + point.failed, 0), 1);
  assert.equal(history.trend.reduce((sum, point) => sum + point.cancelled, 0), 1);
  assert.equal(history.trend.reduce((sum, point) => sum + point.tokens, 0), 3130);
  assert.deepEqual(history.trend, taskHistoryTrend(expectedRecords, '24h', now));

  const failed = store.taskHistory('24h', now, undefined, '', 'failed');
  assert.deepEqual(failed.counts, history.counts);
  assert.equal(failed.records.length, 1);
  assert.deepEqual(failed.summary, {
    total: 1,
    completed: 0,
    failed: 1,
    interrupted: 0,
    cancelled: 0,
    successRate: 0,
    measured: 1,
    calls: 2,
    tokens: 15,
    partial: true,
    medianMs: null
  });
  assert.equal(failed.trend.reduce((sum, point) => sum + point.taskCount, 0), 1);
  assert.equal(failed.trend.reduce((sum, point) => sum + point.failed, 0), 1);
  assert.equal(failed.trend.reduce((sum, point) => sum + point.completed, 0), 0);

  const searched = store.taskHistory('24h', now, undefined, 'maven');
  assert.equal(searched.records.length, 21);
  assert.equal(searched.truncated, false);
  assert.deepEqual(searched.summary, {
    total: 21,
    completed: 21,
    failed: 0,
    interrupted: 0,
    cancelled: 0,
    successRate: 100,
    measured: 20,
    calls: 20,
    tokens: 300,
    partial: false,
    medianMs: 10500
  });
  assert.equal(searched.trend.reduce((sum, point) => sum + point.taskCount, 0), 21);
  assert.ok(searched.trend.some(point => point.taskCount > 0));

  const empty = store.taskHistory('24h', now, undefined, 'maven', 'failed');
  assert.deepEqual(empty.counts, {
    all: 21, completed: 21, failed: 0, interrupted: 0, cancelled: 0
  });
  assert.equal(empty.records.length, 0);
  assert.deepEqual(empty.summary, {
    total: 0,
    completed: 0,
    failed: 0,
    interrupted: 0,
    cancelled: 0,
    successRate: null,
    measured: 0,
    calls: 0,
    tokens: 0,
    partial: false,
    medianMs: null
  });
  assert.equal(empty.trend.reduce((sum, point) => sum + point.taskCount, 0), 0);
});

test('同时间戳的对话与编排跨页顺序稳定，损坏或跨范围游标会被拒绝', t => {
  const store = fixture(t);
  const session = store.createSession({ workspaceId: 'personal', title: '同刻任务' });
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  const at = now - 60_000;
  store.transaction(() => {
    for (let index = 0; index < 105; index++) {
      appendTurn(store, session.id, 'turn-' + index, '对话 ' + index, 'turn_completed',
        { finishReason: 'stop' }, at);
    }
    for (let index = 0; index < 205; index++) {
      store.append(session.id, 'system', 'turn_completed', { turnId: 'turn-0', finishReason: 'stop' });
    }
    store.run('UPDATE events SET created_at=? WHERE session_id=? AND json_extract(payload_json, \'$.turnId\')=? AND type=\'turn_completed\'',
      new Date(at).toISOString(), session.id, 'turn-0');
    for (let index = 0; index < 105; index++) {
      const run = store.createWorkflowRun({
        sessionId: session.id, workspaceId: 'personal', turnId: 'flow-' + index, mode: 'full',
        prompt: '编排 ' + index, status: 'planning', currentPhase: 'planning',
        maxRounds: 1, profileSnapshot: {}
      });
      store.updateWorkflowRun(run.id, { status: 'completed' });
      store.run('UPDATE workflow_runs SET updated_at=? WHERE id=?', new Date(at).toISOString(), run.id);
    }
  });

  const first = store.taskHistory('24h', now);
  assert.equal(first.records.length, TASK_HISTORY_PAGE_SIZE);
  assert.equal(first.truncated, true);
  const cursor = parseTaskHistoryCursor(first.nextBefore);
  assert.ok(cursor);
  const older = store.taskHistory('24h', cursor.at, cursor);
  assert.equal(first.records.length + older.records.length, 210);
  assert.equal(older.truncated, false);
  const ids = [...first.records, ...older.records].map(row => row.id);
  assert.equal(new Set(ids).size, 210);
  for (let index = 1; index < first.records.length; index++) {
    const previous = first.records[index - 1];
    const current = first.records[index];
    assert.ok(previous.updatedAt > current.updatedAt
      || (previous.updatedAt === current.updatedAt && previous.id > current.id));
  }

  assert.equal(parseTaskHistoryCursor('not-json'), null);
  assert.equal(parseTaskHistoryCursor(JSON.stringify({ ...cursor, range: '90d' })), null);
  assert.equal(parseTaskHistoryCursor(JSON.stringify({ ...cursor, id: '' })), null);
  assert.equal(parseTaskHistoryCursor(JSON.stringify({ ...cursor, at: 'now' })), null);
  assert.equal(parseTaskHistoryCursor(JSON.stringify({ ...cursor, at: 1e20 })), null);
  assert.equal(parseTaskHistoryCursor(JSON.stringify({ ...cursor, status: 'running' })), null);
  assert.equal(parseTaskHistoryCursor(JSON.stringify({ ...cursor, issue: 'unknown' })), null);
  assert.equal(parseTaskHistoryCursor(JSON.stringify({ ...cursor, query: 'x'.repeat(81) })), null);
  assert.equal(parseTaskHistoryCursor(encodeTaskHistoryCursor({ ...cursor, id: 'x'.repeat(513) })), null);
  const legacyCursor = { ...cursor };
  delete legacyCursor.issue;
  assert.equal(parseTaskHistoryCursor(JSON.stringify(legacyCursor)).issue, 'all');
});

test('任务历史可在完整时间范围搜索、统计状态分布并按筛选结果稳定分页', t => {
  const store = fixture(t);
  const session = store.createSession({ workspaceId: 'personal', title: 'Maven 构建历史' });
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  store.transaction(() => {
    for (let index = 0; index < 205; index++) {
      appendTurn(store, session.id, 'maven-' + index, 'Maven 任务 ' + index,
        index === 2 ? 'turn_error' : 'turn_completed',
        index === 2 ? { message: '权限不足' } : { finishReason: 'stop' },
        now - index * 1000);
    }
  });

  const searched = store.taskHistory('24h', now, undefined, 'ＭＡＶＥＮ');
  assert.equal(searched.query, 'MAVEN');
  assert.equal(searched.status, 'all');
  assert.deepEqual(searched.counts, { all: 205, completed: 204, failed: 1, interrupted: 0, cancelled: 0 });
  assert.equal(searched.records.length, TASK_HISTORY_PAGE_SIZE);
  assert.equal(searched.truncated, true);
  const cursor = parseTaskHistoryCursor(searched.nextBefore);
  assert.equal(cursor.query, 'MAVEN');
  assert.equal(cursor.status, 'all');
  const older = store.taskHistory('24h', cursor.at, cursor, cursor.query, cursor.status);
  assert.equal(older.records.length, 5);
  assert.equal(older.truncated, false);
  assert.equal(older.counts.all, 205);
  const ids = [...searched.records, ...older.records].map(row => row.id);
  assert.equal(ids.length, 205);
  assert.equal(new Set(ids).size, 205);
  assert.equal(older.records.at(-1).turnId, 'maven-204');

  const failed = store.taskHistory('24h', now, undefined, 'maven', 'failed');
  assert.deepEqual(failed.counts, searched.counts);
  assert.equal(failed.records.length, 1);
  assert.equal(failed.records[0].turnId, 'maven-2');
  assert.equal(failed.records[0].issue, 'access');

  const byIssue = store.taskHistory('24h', now, undefined, '权限', 'all');
  assert.equal(byIssue.counts.all, 1);
  assert.equal(byIssue.records[0].turnId, 'maven-2');
  const access = store.taskHistory('24h', now, undefined, 'maven', 'all', 'access');
  assert.equal(access.issue, 'access');
  assert.deepEqual(access.counts, { all: 1, completed: 0, failed: 1, interrupted: 0, cancelled: 0 });
  assert.equal(access.records[0].turnId, 'maven-2');
  const network = store.taskHistory('24h', now, undefined, 'maven', 'all', 'network');
  assert.equal(network.counts.all, 0);
  assert.deepEqual(network.records, []);

  assert.throws(() => store.taskHistory('24h', cursor.at, cursor, '不同搜索', 'all'), /筛选条件不匹配/u);
  assert.throws(() => store.taskHistory('24h', cursor.at, cursor, cursor.query, 'failed'), /筛选条件不匹配/u);
  assert.throws(() => store.taskHistory('24h', cursor.at, cursor, cursor.query, 'all', 'access'),
    /筛选条件不匹配/u);
});

test('任务历史 CSV 跨全部分页导出，并按筛选结果和容量上限截断', t => {
  const store = fixture(t);
  const session = store.createSession({ workspaceId: 'personal', title: 'Maven 导出历史' });
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  store.transaction(() => {
    for (let index = 0; index < 205; index++) {
      appendTurn(store, session.id, 'export-' + index, 'Maven 导出任务 ' + index,
        index === 2 ? 'turn_error' : 'turn_completed',
        index === 2 ? { message: '权限不足' } : { finishReason: 'stop' },
        now - index * 1000, index === 0 ? usage(8000, 100, 50, 2) : undefined);
    }
  });

  const all = store.taskHistoryCsv('24h', now, 'maven');
  assert.deepEqual([all.records, all.total, all.truncated], [205, 205, false]);
  assert.equal(all.generatedAt, new Date(now).toISOString());
  assert.equal(all.csv.startsWith('\uFEFF'), true);
  assert.equal(all.csv.startsWith(taskHistoryCsvHeader()), true);
  assert.equal(all.csv.trimEnd().split('\r\n').length, 206);
  assert.match(all.csv, /Maven 导出任务 204/u);
  assert.match(all.csv, /权限或认证/u);
  assert.equal(all.csv.includes('/private/key'), false);

  const failed = store.taskHistoryCsv('24h', now, 'maven', 'failed');
  assert.deepEqual([failed.records, failed.total, failed.truncated], [1, 1, false]);
  assert.match(failed.csv, /Maven 导出任务 2/u);
  assert.match(failed.csv, /权限或认证/u);

  const limited = store.taskHistoryCsv('24h', now, 'maven', 'all', 'all', { maxRecords: 3 });
  assert.deepEqual([limited.records, limited.total, limited.truncated], [3, 205, true]);
  assert.equal(limited.csv.trimEnd().split('\r\n').length, 4);

  const empty = store.taskHistoryCsv('24h', now, 'maven', 'all', 'all', { maxRecords: 0 });
  assert.deepEqual([empty.records, empty.total, empty.truncated], [0, 205, true]);
  assert.equal(empty.csv, taskHistoryCsvHeader());
  assert.throws(() => store.taskHistoryCsv('24h', now, 'maven', 'invalid'), /状态筛选无效/u);
  assert.throws(() => store.taskHistoryCsv('24h', now, 'maven', 'all', 'invalid'), /异常分类筛选无效/u);
  const access = store.taskHistoryCsv('24h', now, 'maven', 'all', 'access');
  assert.deepEqual([access.records, access.total, access.truncated], [1, 1, false]);
  assert.match(access.csv, /Maven 导出任务 2/u);
  assert.match(access.csv, /权限或认证/u);

  const firstRecord = store.taskHistory('24h', now, undefined, 'maven').records[0];
  const headerBytes = Buffer.byteLength(taskHistoryCsvHeader());
  const rowBytes = Buffer.byteLength(taskHistoryCsvRow(firstRecord));
  const byteLimited = store.taskHistoryCsv('24h', now, 'maven', 'all', 'all', {
    maxBytes: headerBytes + rowBytes - 1
  });
  assert.deepEqual([byteLimited.records, byteLimited.total, byteLimited.truncated], [0, 205, true]);
  assert.equal(byteLimited.csv, taskHistoryCsvHeader());
});

test('任务历史 CSV 导出复用单次查询快照并跨多页保持顺序', t => {
  const store = fixture(t);
  const session = store.createSession({ workspaceId: 'personal', title: 'Maven 快照导出历史' });
  const now = Date.parse('2026-12-15T12:00:00.000Z');
  store.transaction(() => {
    for (let index = 0; index < 450; index++) {
      appendTurn(store, session.id, 'snapshot-export-' + index, '快照导出任务 ' + index,
        'turn_completed', { finishReason: 'stop' }, now - index * 1000);
    }
  });
  const originalSnapshot = store.withTaskHistorySnapshot;
  let snapshotBuilds = 0;
  store.withTaskHistorySnapshot = function (...args) {
    snapshotBuilds++;
    return originalSnapshot.apply(this, args);
  };
  const exported = store.taskHistoryCsv('24h', now, 'maven');
  store.withTaskHistorySnapshot = originalSnapshot;
  assert.equal(snapshotBuilds, 1);
  assert.deepEqual([exported.records, exported.total, exported.truncated], [450, 450, false]);
  const lines = exported.csv.trimEnd().split('\r\n');
  assert.equal(lines.length, 451);
  assert.match(lines[1], /快照导出任务 0/u);
  assert.match(lines.at(-1), /快照导出任务 449/u);
});

test('任务历史无搜索词按需回填需求摘要，与搜索模式结果一致且覆盖自由编排与空窗口', t => {
  const store = fixture(t);
  const session = store.createSession({ workspaceId: 'personal', title: '回填一致性' });
  const now = Date.parse('2026-12-20T12:00:00.000Z');
  const ago = hours => now - hours * 60 * 60 * 1000;

  // 空数据库下各窗口返回空记录和真实 0 计数
  for (const range of ['24h', '7d', '30d']) {
    const empty = store.taskHistory(range, now);
    assert.deepEqual(empty.counts, { all: 0, completed: 0, failed: 0, interrupted: 0, cancelled: 0 });
    assert.deepEqual(empty.records, []);
    assert.equal(empty.truncated, false);
    const emptyCsv = store.taskHistoryCsv(range, now);
    assert.equal(emptyCsv.records, 0);
    assert.equal(emptyCsv.total, 0);
    assert.equal(emptyCsv.csv, taskHistoryCsvHeader());
  }

  // 写入对话、旧编排与自由编排
  appendTurn(store, session.id, 'turn-a', '关键字对话摘要 ALPHA', 'turn_completed',
    { finishReason: 'stop' }, ago(2), usage(1200, 20, 10));
  const wf = store.createWorkflowRun({
    sessionId: session.id, workspaceId: 'personal', turnId: 'wf-a', mode: 'full',
    prompt: '关键字旧编排摘要 ALPHA', status: 'planning', currentPhase: 'planning',
    maxRounds: 1, profileSnapshot: {}
  });
  store.updateWorkflowRun(wf.id, { status: 'completed' });
  store.run('UPDATE workflow_runs SET updated_at=? WHERE id=?', new Date(ago(3)).toISOString(), wf.id);
  const dagAt = new Date(ago(4)).toISOString();
  store.run(`INSERT INTO dag_workflow_runs(
    id,session_id,workspace_id,turn_id,graph_id,graph_revision,graph_snapshot_json,
    prompt,trigger_source,trigger_reason,status,state_json,error,revision,created_at,updated_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  'dag-a', session.id, 'personal', 'dag-turn-a', 'team', 1, '{}',
  '关键字自由编排摘要 ALPHA', 'manual', 'smoke', 'failed', '{}', '连接超时', 1, dagAt, dagAt);

  const withoutQuery = store.taskHistory('24h', now);
  const withQuery = store.taskHistory('24h', now, undefined, 'ALPHA');
  assert.equal(withoutQuery.records.length, 3);
  assert.deepEqual(withoutQuery.counts, { all: 3, completed: 2, failed: 1, interrupted: 0, cancelled: 0 });
  assert.deepEqual(
    withoutQuery.records.map(r => [r.id, r.promptExcerpt, r.status, r.issue]),
    withQuery.records.map(r => [r.id, r.promptExcerpt, r.status, r.issue])
  );
  assert.equal(withoutQuery.records.find(r => r.id === 'dag-a')?.issue, 'timeout');
  assert.equal(store.taskHistoryCsv('24h', now).csv, store.taskHistoryCsv('24h', now, 'ALPHA').csv);
});

test('圆桌内部成员会话统一排除出会话列表、任务活动、历史统计与 CSV 导出', t => {
  const store = fixture(t);
  const normal = store.createSession({ workspaceId: 'personal', title: '普通会话' });
  const rtSession = store.createSession({ workspaceId: 'personal', title: '[圆桌] 内部成员会话' });
  store.run(
    "INSERT INTO bot_profiles(id,name,workspace_id,created_at,updated_at) VALUES ('bot-rt','审查官','personal',?,?)",
    new Date().toISOString(), new Date().toISOString(),
  );
  store.run(
    "INSERT INTO bot_sessions(bot_id,session_id,kind,workspace_id,profile_revision,created_at) VALUES ('bot-rt',?,'roundtable','personal',1,?)",
    rtSession.id, new Date().toISOString(),
  );
  const now = Date.parse('2026-12-26T12:00:00.000Z');
  const ago = hours => now - hours * 60 * 60 * 1000;

  appendTurn(store, normal.id, 'normal-done', '普通任务', 'turn_completed', { finishReason: 'stop' }, ago(2));
  appendTurn(store, rtSession.id, 'rt-done', '圆桌成功轮次', 'turn_completed', { finishReason: 'stop' }, ago(2));
  appendTurn(store, rtSession.id, 'rt-fail', '圆桌失败轮次', 'turn_error', { message: '模拟失败' }, ago(1));

  assert.equal(store.isRoundtableSession(rtSession.id), true);
  assert.equal(store.isRoundtableSession(normal.id), false);
  assert.deepEqual(store.sessions().map(s => s.id), [normal.id]);
  assert.deepEqual(store.sessionActivity().map(a => a.sessionId), [normal.id]);

  const history = store.taskHistory('7d', now);
  assert.equal(history.summary.total, 1);
  assert.deepEqual(history.counts, { all: 1, completed: 1, failed: 0, interrupted: 0, cancelled: 0 });
  assert.deepEqual(history.records.map(r => r.sessionId), [normal.id]);

  const exported = store.taskHistoryCsv('7d', now);
  assert.equal(exported.records, 1);
  assert.equal(exported.total, 1);
  assert.ok(!exported.csv.includes('[圆桌] 内部成员会话'));
});
