import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeTaskNavigationTarget, TaskNavigationState } from '../electron/task-navigation.ts';

test('通知导航目标只保留合法会话、编排和审批标识', () => {
  assert.deepEqual(normalizeTaskNavigationTarget({
    sessionId: 's1', workflowId: 'w1', approvalId: 'a1', dagRunId: 'd1', dagNodeId: 'n1',
    projectTaskId: 'task-1', botId: 'bot-1', title: '不应进入导航',
  }), { sessionId: 's1', projectTaskId: 'task-1', botId: 'bot-1', workflowId: 'w1', approvalId: 'a1',
    dagRunId: 'd1', dagNodeId: 'n1' });
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: 's1', workflowId: '' }), undefined);
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: 's1', approvalId: 9 }), undefined);
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: 's1', dagRunId: '' }), undefined);
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: 's1', dagNodeId: 9 }), undefined);
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: 's1', projectTaskId: '' }), undefined);
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: 's1', botId: 9 }), undefined);
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: '' }), undefined);
  assert.deepEqual(normalizeTaskNavigationTarget(null), undefined);
});

test('窗口未就绪时保留最近通知目标，就绪后只投递一次', () => {
  const navigation = new TaskNavigationState();
  navigation.request({ sessionId: 's1' });
  navigation.request({ sessionId: 's2', workflowId: 'w2' });
  assert.equal(navigation.hasPending, true);
  assert.equal(navigation.take(false), undefined);
  assert.equal(navigation.hasPending, true);
  assert.deepEqual(navigation.take(true), { sessionId: 's2', workflowId: 'w2' });
  assert.equal(navigation.hasPending, false);
  assert.equal(navigation.take(true), undefined);
});

test('无效目标不会覆盖已有待投递目标，清空后可继续接收', () => {
  const navigation = new TaskNavigationState();
  navigation.request({ sessionId: 's1', approvalId: 'a1' });
  navigation.request({ sessionId: '' });
  assert.deepEqual(navigation.take(true), { sessionId: 's1', approvalId: 'a1' });
  navigation.request({ sessionId: 's2' });
  navigation.clear();
  assert.equal(navigation.hasPending, false);
});

test('sessionActivity 保留并发 DAG 多审批目标列表与真实节点标题，不退化为单个 sessionId', async t => {
  const { mkdtempSync, realpathSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createKeychain } = await import('../electron/keychain.ts');
  const { Store } = await import('../src/storage/db.ts');
  const { startRuntime } = await import('./runtime-test-support.mjs');

  const home = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-activity-targets-')));
  const db = new Store(home);
  const session = db.createSession({ workspaceId: db.workspaces()[0].id, title: '并行审批' });
  const now = new Date().toISOString();
  const workflowJson = JSON.stringify({
    engine: 'dag-v1',
    name: '并行审批图',
    nodes: [
      { id: 'node-a', kind: 'approval', title: '确认方案 A' },
      { id: 'node-b', kind: 'approval', title: '确认方案 B' },
    ],
    edges: [],
  });
  const stateJson = JSON.stringify({
    nodes: {
      'node-a': { status: 'awaiting_approval', attempts: [{ id: 'att-a1' }] },
      'node-b': { status: 'awaiting_approval', attempts: [{ id: 'att-b1' }] },
    },
  });
  db.run(
    `INSERT INTO dag_workflow_runs
      (id, session_id, workspace_id, turn_id, graph_id, graph_revision, graph_snapshot_json, prompt, trigger_source, trigger_reason, status, state_json, revision, created_at, updated_at)
     VALUES (?, ?, ?, 'turn-dag-1', 'g1', 1, ?, '任务', 'manual', '测试', 'awaiting_approval', ?, 1, ?, ?)`,
    'run-1', session.id, session.workspaceId, workflowJson, stateJson, now, now
  );
  db.close();

  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [], islandBridgePath: null });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  const res = await fetch(runtime.config.baseUrl + '/activity', {
    headers: { Authorization: 'Bearer ' + runtime.config.token },
  });
  assert.equal(res.status, 200);
  const { data } = await res.json();
  const row = data.find(item => item.sessionId === session.id);
  assert.ok(row);
  assert.equal(row.status, 'pending');
  assert.equal(row.approvalTargets.length, 2);
  assert.deepEqual(
    row.approvalTargets.map(item => [item.dagRunId, item.dagNodeId, item.label]),
    [
      ['run-1', 'node-a', '确认方案 A'],
      ['run-1', 'node-b', '确认方案 B'],
    ]
  );
  assert.notEqual(row.approvalTargets[0].approvalId, row.approvalTargets[1].approvalId);
});

test('ApprovalReminderState 在失焦转最小化/隐藏时共用同一去重状态不误清后台新增审批', async () => {
  const { ApprovalReminderState } = await import('../electron/approval-reminders.ts');
  const reminders = new ApprovalReminderState(['run-1:node-a:att-a1']);
  // 失焦进入后台
  reminders.markHidden();
  // 后台新增并行审批节点 B
  reminders.sync(['run-1:node-a:att-a1', 'run-1:node-b:att-b1'], false);
  assert.equal(reminders.shouldNotify(true, true), true);
  assert.equal(reminders.notificationApprovalId(), 'run-1:node-b:att-b1');
  reminders.acknowledge();
  // 再次同步同一批 ID 不重复提醒
  reminders.sync(['run-1:node-a:att-a1', 'run-1:node-b:att-b1'], false);
  assert.equal(reminders.shouldNotify(true, true), false);
  // 同一节点出现新的审批尝试 attemptId 时重新提醒
  reminders.sync(['run-1:node-a:att-a1', 'run-1:node-b:att-b2'], false);
  assert.equal(reminders.shouldNotify(true, true), true);
  assert.equal(reminders.notificationApprovalId(), 'run-1:node-b:att-b2');
});
