import assert from 'node:assert/strict';
import test from 'node:test';
import { ApprovalReminderState } from '../electron/approval-reminders.ts';

test('隐藏期间的新审批只提醒一次，已有审批和已解决的审批不会重复弹出', () => {
  const reminders = new ApprovalReminderState(['old']);
  reminders.sync(['old'], false);
  assert.equal(reminders.shouldNotify(true, true), false);

  reminders.sync(['old', 'new'], false);
  assert.equal(reminders.shouldNotify(true, true), true);
  assert.equal(reminders.unseenCount, 1);
  assert.equal(reminders.notificationApprovalId(), 'new');
  reminders.acknowledge();
  assert.equal(reminders.shouldNotify(true, true), false);

  reminders.sync(['old', 'new'], false);
  assert.equal(reminders.shouldNotify(true, true), false);
  reminders.sync(['old'], false);
  reminders.sync(['old', 'new'], false);
  assert.equal(reminders.shouldNotify(true, true), true, '解决后以同一 ID 重新出现仍应按新审批处理');
  assert.equal(reminders.notificationApprovalId(), 'new');
});

test('可见时到达的审批不进入后台提醒，重新显示会丢弃未发出的提醒', () => {
  const reminders = new ApprovalReminderState();
  reminders.sync(['visible'], true);
  assert.equal(reminders.shouldNotify(true, true), false);

  reminders.sync(['visible', 'hidden'], false);
  assert.equal(reminders.shouldNotify(true, true), true);
  assert.equal(reminders.notificationApprovalId(), 'hidden');
  reminders.markVisible();
  assert.equal(reminders.shouldNotify(false, true), false);
  assert.equal(reminders.shouldNotify(true, true), false);
});

test('关闭桌面提醒或没有新审批时不会弹窗，隐藏前已有的待审批会被忽略', () => {
  const reminders = new ApprovalReminderState(['pending-before-hide']);
  reminders.markHidden();
  reminders.sync(['pending-before-hide'], false);
  assert.equal(reminders.shouldNotify(true, false), false);
  assert.equal(reminders.shouldNotify(true, true), false);

  reminders.sync(['pending-before-hide', 'later'], false);
  assert.equal(reminders.shouldNotify(true, false), false);
  assert.equal(reminders.shouldNotify(true, true), true);
});
