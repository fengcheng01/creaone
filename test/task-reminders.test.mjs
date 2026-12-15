import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskReminderState } from '../electron/task-reminders.ts';
import { TaskResultTracker } from '../src/runtime/activity-results.ts';

test('后台任务结果只在窗口后台且开启通知时进入待提醒队列，并合并完成与失败', () => {
  const reminders = new TaskReminderState();
  const completed = { key: 'turn:1', outcome: 'completed', sessionId: 's1' };
  const failed = { key: 'turn:2', outcome: 'failed', sessionId: 's2' };
  reminders.record(completed, true, true);
  reminders.record(completed, true, true);
  reminders.record(failed, true, true);
  assert.equal(reminders.unseenCount, 2);
  assert.equal(reminders.shouldNotify(true, true), true);
  assert.equal(reminders.shouldNotify(false, true), false);
  assert.equal(reminders.shouldNotify(true, false), false);
  assert.equal(reminders.notificationBody(), '后台任务有完成和失败，请打开任务中心查看。');
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's2' });
  reminders.acknowledge();
  assert.equal(reminders.unseenCount, 0);
  reminders.record(completed, true, true);
  assert.equal(reminders.unseenCount, 0);
});

test('窗口前台、通知关闭或回到工作台后不会补发旧结果', () => {
  const reminders = new TaskReminderState();
  reminders.record({ key: 'focused', outcome: 'completed', sessionId: 's1' }, false, true);
  reminders.record({ key: 'disabled', outcome: 'failed', sessionId: 's2' }, true, false);
  assert.equal(reminders.unseenCount, 0);
  reminders.record({ key: 'background', outcome: 'completed', sessionId: 's1', workflowId: 'w1' }, true, true);
  assert.equal(reminders.notificationBody(), '后台任务已完成，请打开任务中心查看。');
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's1', workflowId: 'w1' });
  reminders.markActive();
  assert.equal(reminders.unseenCount, 0);
  reminders.record({ key: 'failed', outcome: 'failed', sessionId: 's2' }, true, true);
  assert.equal(reminders.notificationBody(), '后台任务执行失败，请打开任务中心查看。');
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's2' });
  reminders.markActive();
  assert.equal(reminders.unseenCount, 0);
});

test('合并通知优先定位最近失败任务，没有失败时定位最近结束任务', () => {
  const reminders = new TaskReminderState();
  reminders.record({ key: 'ok', outcome: 'completed', sessionId: 's1' }, true, true);
  reminders.record({ key: 'failed', outcome: 'failed', sessionId: 's2', workflowId: 'w2' }, true, true);
  reminders.record({ key: 'ok2', outcome: 'completed', sessionId: 's3' }, true, true);
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's2', workflowId: 'w2' });
  reminders.acknowledge();
  reminders.record({ key: 'ok3', outcome: 'completed', sessionId: 's4' }, true, true);
  reminders.record({ key: 'ok4', outcome: 'completed', sessionId: 's5', workflowId: 'w5' }, true, true);
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's5', workflowId: 'w5' });
});

test('运行时只把真实结束的轮次和编排转成结果信号，忽略停止、恢复中错误和中间阶段', () => {
  const tracker = new TaskResultTracker();
  assert.deepEqual(tracker.accept('turn_completed', {
    sessionId: 's1', turnId: 't1', finishReason: 'stop'
  }), { key: 'turn:t1', outcome: 'completed', sessionId: 's1' });
  assert.equal(tracker.accept('turn_completed', {
    sessionId: 's1', turnId: 't1', finishReason: 'stop'
  }), undefined);
  assert.deepEqual(tracker.accept('turn_completed', {
    sessionId: 's1', turnId: 't2', finishReason: 'stop', stepLimitReached: true
  }), { key: 'turn:t2', outcome: 'failed', sessionId: 's1' });
  assert.equal(tracker.accept('turn_completed', {
    sessionId: 's1', turnId: 't3', finishReason: 'aborted'
  }), undefined);
  assert.equal(tracker.accept('turn_error', {
    sessionId: 's1', turnId: 't3', code: 50001, message: '停止后的清理错误'
  }), undefined);
  assert.equal(tracker.accept('turn_error', {
    sessionId: 's1', turnId: 't4', code: 50001, message: '可恢复', recoverable: true
  }), undefined);
  assert.deepEqual(tracker.accept('turn_completed', {
    sessionId: 's1', turnId: 't4', finishReason: 'stop'
  }), { key: 'turn:t4', outcome: 'completed', sessionId: 's1' });
  assert.deepEqual(tracker.accept('turn_error', {
    sessionId: 's1', turnId: 't5', code: 50001, message: '失败'
  }), { key: 'turn:t5', outcome: 'failed', sessionId: 's1' });
});

test('编排只从活动态转入终态时产生一次结果信号，重复终态和取消不提醒', () => {
  const tracker = new TaskResultTracker();
  const event = status => ({
    sessionId: 's1', turnId: 't1',
    run: { id: 'w1', sessionId: 's1', turnId: 't1', status }
  });
  assert.equal(tracker.accept('workflow_updated', event('planning')), undefined);
  assert.equal(tracker.accept('workflow_updated', event('implementing')), undefined);
  assert.deepEqual(tracker.accept('workflow_updated', event('completed')),
    { key: 'workflow:w1:1', outcome: 'completed', sessionId: 's1', workflowId: 'w1' });
  assert.equal(tracker.accept('workflow_updated', event('completed')), undefined);
  assert.equal(tracker.accept('workflow_updated', event('planning')), undefined);
  assert.equal(tracker.accept('workflow_updated', event('cancelled')), undefined);
  assert.equal(tracker.accept('workflow_updated', event('planning')), undefined);
  assert.deepEqual(tracker.accept('workflow_updated', event('halted')),
    { key: 'workflow:w1:3', outcome: 'failed', sessionId: 's1', workflowId: 'w1' });
});
