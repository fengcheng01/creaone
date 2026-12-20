import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeTaskNavigationTarget, TaskNavigationState } from '../electron/task-navigation.ts';

test('通知导航目标只保留合法会话、编排和审批标识', () => {
  assert.deepEqual(normalizeTaskNavigationTarget({
    sessionId: 's1', workflowId: 'w1', approvalId: 'a1', dagRunId: 'd1', dagNodeId: 'n1', title: '不应进入导航',
  }), { sessionId: 's1', workflowId: 'w1', approvalId: 'a1', dagRunId: 'd1', dagNodeId: 'n1' });
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: 's1', workflowId: '' }), undefined);
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: 's1', approvalId: 9 }), undefined);
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: 's1', dagRunId: '' }), undefined);
  assert.deepEqual(normalizeTaskNavigationTarget({ sessionId: 's1', dagNodeId: 9 }), undefined);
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
