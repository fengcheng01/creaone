import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isTaskNotificationQuiet,
  normalizeTaskNotificationSettings,
  TaskReminderState
} from '../electron/task-reminders.ts';
import { TASK_NOTIFICATION_MUTED_SESSION_LIMIT } from '../common/task-notifications.ts';
import { TaskResultTracker } from '../src/runtime/activity-results.ts';

const both = { completed: true, failed: true };

test('后台任务结果只在窗口后台且对应结果开启时进入待提醒队列，并合并完成与失败', () => {
  const reminders = new TaskReminderState();
  const completed = { key: 'turn:1', outcome: 'completed', sessionId: 's1' };
  const failed = { key: 'turn:2', outcome: 'failed', sessionId: 's2' };
  reminders.record(completed, true, both);
  reminders.record(completed, true, both);
  reminders.record(failed, true, both);
  assert.equal(reminders.unseenCount, 2);
  assert.equal(reminders.shouldNotify(true, both), true);
  assert.equal(reminders.shouldNotify(false, both), false);
  assert.equal(reminders.shouldNotify(true, { completed: false, failed: false }), false);
  assert.deepEqual(reminders.notificationContent(), {
    title: 'CreaOne · 后台任务已结束',
    body: '1 个任务已完成，1 个任务执行失败。点击查看详情。',
  });
  assert.equal(reminders.notificationBody(), reminders.notificationContent().body);
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's2' });
  reminders.acknowledge();
  assert.equal(reminders.unseenCount, 0);
  reminders.record(completed, true, both);
  assert.equal(reminders.unseenCount, 0);
});

test('窗口前台、通知关闭或回到工作台后不会补发旧结果', () => {
  const reminders = new TaskReminderState();
  reminders.record({ key: 'focused', outcome: 'completed', sessionId: 's1' }, false, both);
  reminders.record({ key: 'disabled', outcome: 'failed', sessionId: 's2' }, true, { completed: true, failed: false });
  assert.equal(reminders.unseenCount, 0);
  reminders.record({ key: 'background', outcome: 'completed', sessionId: 's1', workflowId: 'w1' }, true, both);
  assert.deepEqual(reminders.notificationContent(), {
    title: 'CreaOne · 任务已完成',
    body: '后台任务已完成，点击查看结果。',
  });
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's1', workflowId: 'w1' });
  reminders.markActive();
  assert.equal(reminders.unseenCount, 0);
  reminders.record({ key: 'failed', outcome: 'failed', sessionId: 's2' }, true, both);
  assert.deepEqual(reminders.notificationContent(), {
    title: 'CreaOne · 任务执行失败',
    body: '后台任务执行失败，点击查看原因。',
  });
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's2' });
  reminders.markActive();
  assert.equal(reminders.unseenCount, 0);
});

test('成功与失败通知分别生效，关闭期间的结果不会在重新开启后补发', () => {
  const reminders = new TaskReminderState();
  const onlyFailed = { completed: false, failed: true };
  reminders.record({ key: 'completed-off', outcome: 'completed', sessionId: 's1' }, true, onlyFailed);
  reminders.record({ key: 'failed-on', outcome: 'failed', sessionId: 's2' }, true, onlyFailed);
  assert.equal(reminders.unseenCount, 1);
  assert.equal(reminders.shouldNotify(true, onlyFailed), true);
  assert.equal(reminders.notificationBody(), '后台任务执行失败，点击查看原因。');

  reminders.record({ key: 'completed-off', outcome: 'completed', sessionId: 's1' }, true, both);
  assert.equal(reminders.unseenCount, 1, '已经按关闭偏好忽略的完成结果不应重新进入队列');
  reminders.record({ key: 'completed-on', outcome: 'completed', sessionId: 's3' }, true, both);
  assert.equal(reminders.unseenCount, 2);
  reminders.retainEnabled(onlyFailed);
  assert.equal(reminders.unseenCount, 1);
  assert.equal(reminders.notificationBody(), '后台任务执行失败，点击查看原因。');
});

test('合并通知优先定位最近失败任务，没有失败时定位最近结束任务', () => {
  const reminders = new TaskReminderState();
  reminders.record({ key: 'ok', outcome: 'completed', sessionId: 's1' }, true, both);
  reminders.record({ key: 'failed', outcome: 'failed', sessionId: 's2', workflowId: 'w2' }, true, both);
  reminders.record({ key: 'ok2', outcome: 'completed', sessionId: 's3' }, true, both);
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's2', workflowId: 'w2' });
  reminders.acknowledge();
  reminders.record({ key: 'ok3', outcome: 'completed', sessionId: 's4' }, true, both);
  reminders.record({ key: 'ok4', outcome: 'completed', sessionId: 's5', workflowId: 'w5' }, true, both);
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's5', workflowId: 'w5' });
});

test('通知偏好只接受两个布尔字段，缺失或错误类型会被拒绝', () => {
  assert.deepEqual(normalizeTaskNotificationSettings({ completed: true, failed: false }),
    { completed: true, failed: false });
  assert.equal(normalizeTaskNotificationSettings({ completed: true }), undefined);
  assert.equal(normalizeTaskNotificationSettings({ completed: 1, failed: false }), undefined);
  assert.equal(normalizeTaskNotificationSettings(null), undefined);
  assert.equal(normalizeTaskNotificationSettings([]), undefined);
});

test('勿扰时段支持同日与跨午夜，开始和结束相同时不静默', () => {
  const at = (hour, minute) => new Date(2026, 11, 16, hour, minute);
  const day = {
    ...both,
    quietHours: { enabled: true, start: '13:00', end: '14:00' },
  };
  assert.equal(isTaskNotificationQuiet(day, at(12, 59)), false);
  assert.equal(isTaskNotificationQuiet(day, at(13, 0)), true);
  assert.equal(isTaskNotificationQuiet(day, at(13, 59)), true);
  assert.equal(isTaskNotificationQuiet(day, at(14, 0)), false);

  const night = {
    ...both,
    quietHours: { enabled: true, start: '22:30', end: '06:15' },
  };
  assert.equal(isTaskNotificationQuiet(night, at(22, 29)), false);
  assert.equal(isTaskNotificationQuiet(night, at(22, 30)), true);
  assert.equal(isTaskNotificationQuiet(night, at(0, 0)), true);
  assert.equal(isTaskNotificationQuiet(night, at(6, 14)), true);
  assert.equal(isTaskNotificationQuiet(night, at(6, 15)), false);

  assert.equal(isTaskNotificationQuiet({
    ...both,
    quietHours: { enabled: true, start: '08:00', end: '08:00' },
  }, at(8, 0)), false);
  assert.equal(isTaskNotificationQuiet({
    ...both,
    quietHours: { enabled: false, start: '13:00', end: '14:00' },
  }, at(13, 30)), false);
});

test('勿扰期间的结果被记录为已处理，时段结束后不会补发旧结果', () => {
  const reminders = new TaskReminderState();
  const quiet = {
    ...both,
    quietHours: { enabled: true, start: '13:00', end: '14:00' },
  };
  const duringQuiet = new Date(2026, 11, 16, 13, 30);
  const afterQuiet = new Date(2026, 11, 16, 14, 30);
  const result = { key: 'turn:quiet', outcome: 'completed', sessionId: 's1' };

  reminders.record(result, true, quiet, duringQuiet);
  assert.equal(reminders.unseenCount, 0);
  reminders.record(result, true, { ...both, quietHours: { ...quiet.quietHours, enabled: false } }, afterQuiet);
  assert.equal(reminders.unseenCount, 0);
});

test('启用勿扰会清理尚未发送的提醒，其他结果仍可在时段外等待', () => {
  const reminders = new TaskReminderState();
  const morning = new Date(2026, 11, 16, 10, 0);
  const night = new Date(2026, 11, 16, 23, 0);
  const quiet = {
    ...both,
    quietHours: { enabled: true, start: '22:00', end: '08:00' },
  };
  reminders.record({ key: 'pending', outcome: 'completed', sessionId: 's1' }, true, both, morning);
  assert.equal(reminders.unseenCount, 1);
  reminders.retainEnabled(quiet, night);
  assert.equal(reminders.unseenCount, 0);
  assert.equal(reminders.shouldNotify(true, quiet, night), false);
  const beforeQuiet = new Date(2026, 11, 16, 21, 0);
  reminders.record({ key: 'daytime', outcome: 'failed', sessionId: 's2' }, true, quiet, beforeQuiet);
  assert.equal(reminders.unseenCount, 1);
  assert.equal(reminders.shouldNotify(true, quiet, beforeQuiet), true);
});

test('勿扰设置会严格校验开关与 HH:mm，旧版两项设置继续兼容', () => {
  assert.deepEqual(normalizeTaskNotificationSettings({
    completed: true,
    failed: false,
    quietHours: { enabled: true, start: '22:30', end: '06:15' },
  }), {
    completed: true,
    failed: false,
    quietHours: { enabled: true, start: '22:30', end: '06:15' },
  });
  assert.equal(normalizeTaskNotificationSettings({
    completed: true,
    failed: false,
    quietHours: { enabled: true, start: '24:00', end: '06:15' },
  }), undefined);
  assert.equal(normalizeTaskNotificationSettings({
    completed: true,
    failed: false,
    quietHours: { enabled: 'yes', start: '22:30', end: '06:15' },
  }), undefined);
  assert.equal(normalizeTaskNotificationSettings({
    completed: true,
    failed: false,
    quietHours: null,
  }), undefined);
});

test('会话单独静音只忽略该会话的结果，重新启用后不会补发旧结果', () => {
  const reminders = new TaskReminderState();
  const muted = { ...both, mutedSessionIds: ['s2'] };
  reminders.record({ key: 'muted', outcome: 'completed', sessionId: 's2' }, true, muted);
  assert.equal(reminders.unseenCount, 0);
  reminders.record({ key: 'muted', outcome: 'completed', sessionId: 's2' }, true, both);
  assert.equal(reminders.unseenCount, 0, '恢复会话通知后不应补发已经处理过的结果');

  reminders.record({ key: 'visible', outcome: 'failed', sessionId: 's1' }, true, muted);
  assert.equal(reminders.unseenCount, 1);
  assert.equal(reminders.notificationBody(), '后台任务执行失败，点击查看原因。');
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's1' });
});

test('静音会话会清理其待发结果，其他会话仍可合并提醒', () => {
  const reminders = new TaskReminderState();
  reminders.record({ key: 's1', outcome: 'completed', sessionId: 's1' }, true, both);
  reminders.record({ key: 's2', outcome: 'failed', sessionId: 's2' }, true, both);
  assert.equal(reminders.unseenCount, 2);
  const muted = { ...both, mutedSessionIds: ['s2'] };
  reminders.retainEnabled(muted);
  assert.equal(reminders.unseenCount, 1);
  assert.equal(reminders.shouldNotify(true, muted), true);
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's1' });
});

test('会话静音列表去重并限制数量，非法输入会被拒绝', () => {
  assert.deepEqual(normalizeTaskNotificationSettings({
    completed: true,
    failed: true,
    mutedSessionIds: ['s1', 's2', 's1'],
  }), {
    completed: true,
    failed: true,
    mutedSessionIds: ['s1', 's2'],
  });
  assert.equal(normalizeTaskNotificationSettings({
    completed: true,
    failed: true,
    mutedSessionIds: 's1',
  }), undefined);
  assert.equal(normalizeTaskNotificationSettings({
    completed: true,
    failed: true,
    mutedSessionIds: ['s1', 2],
  }), undefined);
  assert.equal(normalizeTaskNotificationSettings({
    completed: true,
    failed: true,
    mutedSessionIds: Array.from({ length: TASK_NOTIFICATION_MUTED_SESSION_LIMIT + 1 }, (_, i) => 's' + i),
  }), undefined);
  assert.equal(normalizeTaskNotificationSettings({
    completed: true,
    failed: true,
    mutedSessionIds: ['x'.repeat(257)],
  }), undefined);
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
  }), { key: 'turn:t2', outcome: 'completed', sessionId: 's1' });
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

test('主 Agent 提前退出：轮次结果等本轮 Worker 全部落定后只汇总一次，任一失败按失败', () => {
  const tracker = new TaskResultTracker();
  const dispatch = (taskId, turnId = 't1') => tracker.accept('task_dispatched', { sessionId: 's1', turnId, task: { id: taskId } });
  const complete = (taskId, status, turnId = 't1') => tracker.accept('task_completed', {
    sessionId: 's1', turnId, task: { id: taskId, status },
  });
  const ended = { sessionId: 's1', turnId: 't1', finishReason: 'stop', awaitingWorkers: true, unfinishedTaskCount: 2 };
  assert.equal(dispatch('w1'), undefined);
  assert.equal(dispatch('w2'), undefined);
  assert.equal(tracker.accept('turn_completed', ended), undefined, 'Worker 仍在运行时不得把轮次报成已完成');
  assert.equal(tracker.accept('turn_completed', ended), undefined, '重复的终态事件不重复处理');
  assert.equal(tracker.accept('turn_error', { sessionId: 's1', turnId: 't1', code: 50001, message: '收尾错误' }), undefined);
  assert.equal(complete('w1', 'completed'), undefined, '仍有 Worker 未落定，继续等待');
  // 另一轮次的 Worker 各自计数：那一轮的主 Agent 还没结束，Worker 落定不产生信号。
  assert.equal(dispatch('w9', 't2'), undefined);
  assert.equal(complete('w9', 'failed', 't2'), undefined);
  assert.deepEqual(complete('w2', 'completed'), { key: 'turn:t1', outcome: 'completed', sessionId: 's1' },
    '最后一个 Worker 落定后汇总且只汇总一次');
  assert.equal(complete('w2', 'completed'), undefined, '重复的 Worker 终态不再汇总');
  assert.equal(tracker.accept('turn_completed', ended), undefined);

  // 任一 Worker 失败：即使主 Agent 正常结束也按失败汇总。
  const failedWorker = new TaskResultTracker();
  failedWorker.accept('task_dispatched', { sessionId: 's1', turnId: 't3', task: { id: 'w1' } });
  failedWorker.accept('task_dispatched', { sessionId: 's1', turnId: 't3', task: { id: 'w2' } });
  assert.equal(failedWorker.accept('turn_completed', { sessionId: 's1', turnId: 't3', finishReason: 'stop', awaitingWorkers: true }), undefined);
  assert.equal(failedWorker.accept('task_completed', { sessionId: 's1', turnId: 't3', task: { id: 'w1', status: 'failed' } }), undefined);
  assert.deepEqual(failedWorker.accept('task_completed', { sessionId: 's1', turnId: 't3', task: { id: 'w2', status: 'completed' } }),
    { key: 'turn:t3', outcome: 'failed', sessionId: 's1' });
  // 主轮在异步落盘期间，Worker 可以全部先于 turn_completed 落定。
  // 终态仍携带 awaitingWorkers，说明主 Agent 退出时确实尚未收齐，失败不能被提前删除。
  const settledBeforeTerminal = new TaskResultTracker();
  settledBeforeTerminal.accept('task_dispatched', { sessionId: 's1', turnId: 't7', task: { id: 'bad' } });
  settledBeforeTerminal.accept('task_dispatched', { sessionId: 's1', turnId: 't7', task: { id: 'slow' } });
  assert.equal(settledBeforeTerminal.accept('task_completed', {
    sessionId: 's1', turnId: 't7', task: { id: 'bad', status: 'failed' },
  }), undefined);
  assert.equal(settledBeforeTerminal.accept('task_completed', {
    sessionId: 's1', turnId: 't7', task: { id: 'slow', status: 'completed' },
  }), undefined);
  assert.deepEqual(settledBeforeTerminal.accept('turn_completed', {
    sessionId: 's1', turnId: 't7', finishReason: 'stop', awaitingWorkers: true,
  }), { key: 'turn:t7', outcome: 'failed', sessionId: 's1' },
  '主轮退出时尚有 Worker，随后全部落定的失败仍必须进入最终汇总');
  // 主轮结束前就已失败的 Worker 同样计入：提前退出的主 Agent 没有汇总过这次失败。
  const earlyFailure = new TaskResultTracker();
  earlyFailure.accept('task_dispatched', { sessionId: 's1', turnId: 't6', task: { id: 'bad' } });
  earlyFailure.accept('task_dispatched', { sessionId: 's1', turnId: 't6', task: { id: 'slow' } });
  assert.equal(earlyFailure.accept('task_completed', { sessionId: 's1', turnId: 't6', task: { id: 'bad', status: 'failed' } }), undefined);
  assert.equal(earlyFailure.accept('turn_completed', { sessionId: 's1', turnId: 't6', finishReason: 'stop', awaitingWorkers: true }), undefined);
  assert.deepEqual(earlyFailure.accept('task_completed', { sessionId: 's1', turnId: 't6', task: { id: 'slow', status: 'completed' } }),
    { key: 'turn:t6', outcome: 'failed', sessionId: 's1' });
  // 主 Agent 自身失败（不可恢复错误或步数耗尽）：有 Worker 在运行时等落定，没有时立即按失败汇总。
  const failedMaster = new TaskResultTracker();
  failedMaster.accept('task_dispatched', { sessionId: 's1', turnId: 't4', task: { id: 'w1' } });
  assert.equal(failedMaster.accept('turn_error', { sessionId: 's1', turnId: 't4', code: 50001, message: '失败' }), undefined);
  assert.deepEqual(failedMaster.accept('task_completed', { sessionId: 's1', turnId: 't4', task: { id: 'w1', status: 'completed' } }),
    { key: 'turn:t4', outcome: 'failed', sessionId: 's1' });
  assert.deepEqual(failedMaster.accept('turn_completed', { sessionId: 's1', turnId: 't5', finishReason: 'stop', stepLimitReached: true }),
    { key: 'turn:t5', outcome: 'completed', sessionId: 's1' });
});

test('轮次结果在 Worker 已全部落定或没有任何 Worker 时立即汇总；用户取消 Worker 不改写主 Agent 的结果', () => {
  const tracker = new TaskResultTracker();
  // 事件里带着未完成数，但运行时没有任何登记中的 Worker：立即按主轮结果汇总，不无限等待。
  assert.deepEqual(tracker.accept('turn_completed', {
    sessionId: 's1', turnId: 't1', finishReason: 'stop', awaitingWorkers: true, unfinishedTaskCount: 1,
  }), { key: 'turn:t1', outcome: 'completed', sessionId: 's1' });
  // Worker 先于主 Agent 落定：主轮结束时立即汇总，不被残留记录拖住。
  tracker.accept('task_dispatched', { sessionId: 's1', turnId: 't2', task: { id: 'w1' } });
  assert.equal(tracker.accept('task_completed', { sessionId: 's1', turnId: 't2', task: { id: 'w1', status: 'failed' } }), undefined,
    '主 Agent 尚未结束时 Worker 失败不单独产生轮次信号');
  assert.deepEqual(tracker.accept('turn_completed', { sessionId: 's1', turnId: 't2', finishReason: 'stop' }),
    { key: 'turn:t2', outcome: 'completed', sessionId: 's1' }, '主 Agent 自己收口并汇总过的轮次按主轮结果');
  // 没有未完成标记但仍有 Worker 在运行：同样等待，不提前报完成。
  tracker.accept('task_dispatched', { sessionId: 's1', turnId: 't3', task: { id: 'w1' } });
  assert.equal(tracker.accept('turn_completed', { sessionId: 's1', turnId: 't3', finishReason: 'stop' }), undefined);
  assert.deepEqual(tracker.accept('task_completed', { sessionId: 's1', turnId: 't3', task: { id: 'w1', status: 'cancelled' } }),
    { key: 'turn:t3', outcome: 'completed', sessionId: 's1' });
  // 主动停止的轮次照旧不提醒，其 Worker 随后落定也不产生信号。
  tracker.accept('task_dispatched', { sessionId: 's1', turnId: 't4', task: { id: 'w1' } });
  assert.equal(tracker.accept('turn_completed', { sessionId: 's1', turnId: 't4', finishReason: 'aborted' }), undefined);
  assert.equal(tracker.accept('task_completed', { sessionId: 's1', turnId: 't4', task: { id: 'w1', status: 'cancelled' } }), undefined);
});

test('停止整个会话：撤销等待汇总的轮次结果，被取消的 Worker 落定不再产生信号；其他会话与单独取消不受影响', () => {
  const tracker = new TaskResultTracker();
  const dispatch = (taskId, turnId, sessionId = 's1') => tracker.accept('task_dispatched', { sessionId, turnId, task: { id: taskId } });
  const complete = (taskId, status, turnId, sessionId = 's1') => tracker.accept('task_completed', {
    sessionId, turnId, task: { id: taskId, status },
  });
  const ended = (turnId, sessionId = 's1') => tracker.accept('turn_completed', {
    sessionId, turnId, finishReason: 'stop', awaitingWorkers: true,
  });
  // s1 的主 Agent 提前退出、两个 Worker 在等汇总；s2 是另一个会话的同样状态。
  dispatch('w1', 't1');
  dispatch('w2', 't1');
  dispatch('w9', 't9', 's2');
  assert.equal(ended('t1'), undefined);
  assert.equal(ended('t9', 's2'), undefined);
  tracker.stopSession('s1');
  // 用户停止后被取消的 Worker 陆续落定：不产生任何结果信号。
  assert.equal(complete('w1', 'cancelled', 't1'), undefined);
  assert.equal(complete('w2', 'cancelled', 't1'), undefined, '最后一个 Worker 落定也不汇总');
  assert.equal(tracker.accept('turn_completed', { sessionId: 's1', turnId: 't1', finishReason: 'stop' }), undefined, '重复终态仍不重复');
  // 其他会话不受影响：它的 Worker 落定后照常汇总。
  assert.deepEqual(complete('w9', 'completed', 't9', 's2'), { key: 'turn:t9', outcome: 'completed', sessionId: 's2' });
  // 主 Agent 仍在运行时停止：它随后结束也不再汇总。
  const running = new TaskResultTracker();
  running.accept('task_dispatched', { sessionId: 's1', turnId: 't2', task: { id: 'w1' } });
  running.stopSession('s1');
  assert.equal(running.accept('turn_completed', { sessionId: 's1', turnId: 't2', finishReason: 'stop', awaitingWorkers: true }), undefined);
  assert.equal(running.accept('task_completed', { sessionId: 's1', turnId: 't2', task: { id: 'w1', status: 'cancelled' } }), undefined);
  // 只取消单个 Worker 不等于停止整轮：其余 Worker 落定后照常按主 Agent 的结果汇总一次。
  const single = new TaskResultTracker();
  single.accept('task_dispatched', { sessionId: 's1', turnId: 't3', task: { id: 'w1' } });
  single.accept('task_dispatched', { sessionId: 's1', turnId: 't3', task: { id: 'w2' } });
  assert.equal(single.accept('turn_completed', { sessionId: 's1', turnId: 't3', finishReason: 'stop', awaitingWorkers: true }), undefined);
  assert.equal(single.accept('task_completed', { sessionId: 's1', turnId: 't3', task: { id: 'w1', status: 'cancelled' } }), undefined);
  assert.deepEqual(single.accept('task_completed', { sessionId: 's1', turnId: 't3', task: { id: 'w2', status: 'completed' } }),
    { key: 'turn:t3', outcome: 'completed', sessionId: 's1' });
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

test('Bot 与任务卡的后台结果通知保留精确跳转目标', () => {
  const reminders = new TaskReminderState();
  reminders.record(
    { key: 'turn:bot', outcome: 'completed', sessionId: 's-bot', projectTaskId: 't1', botId: 'b1' },
    true,
    both,
  );
  assert.deepEqual(reminders.notificationTarget(), { sessionId: 's-bot', projectTaskId: 't1', botId: 'b1' });
});
