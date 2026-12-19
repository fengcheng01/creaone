import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APPROVAL_NOTIFICATION_KEY,
  DEFAULT_TASK_QUIET_HOURS,
  LEGACY_TASK_NOTIFICATION_KEY,
  readApprovalNotificationEnabled,
  readTaskNotificationSettings,
  TASK_NOTIFICATION_COMPLETED_KEY,
  TASK_NOTIFICATION_FAILED_KEY,
  TASK_NOTIFICATION_MUTED_SESSIONS_KEY,
  TASK_NOTIFICATION_QUIET_ENABLED_KEY,
  TASK_NOTIFICATION_QUIET_END_KEY,
  TASK_NOTIFICATION_QUIET_START_KEY,
  writeTaskNotificationSettings,
} from '../src/utils/taskNotifications.ts';

function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    value(key) { return this.getItem(key); },
  };
}

test('未设置时三类系统通知默认开启，保存的关闭与勿扰偏好不被覆盖', () => {
  const fresh = storage();
  assert.equal(readApprovalNotificationEnabled(fresh), true);
  assert.deepEqual(readTaskNotificationSettings(fresh), {
    completed: true, failed: true, quietHours: DEFAULT_TASK_QUIET_HOURS, mutedSessionIds: [],
  });

  const saved = storage({
    [APPROVAL_NOTIFICATION_KEY]: '0',
    [TASK_NOTIFICATION_COMPLETED_KEY]: '0',
    [TASK_NOTIFICATION_FAILED_KEY]: '0',
    [TASK_NOTIFICATION_QUIET_ENABLED_KEY]: '1',
    [TASK_NOTIFICATION_MUTED_SESSIONS_KEY]: '["s1"]',
  });
  assert.equal(readApprovalNotificationEnabled(saved), false);
  assert.deepEqual(readTaskNotificationSettings(saved), {
    completed: false, failed: false, quietHours: { ...DEFAULT_TASK_QUIET_HOURS, enabled: true },
    mutedSessionIds: ['s1'],
  });
});

test('旧版合并开关会迁移为成功与失败分别开启或关闭', () => {
  const legacyOn = storage({ [LEGACY_TASK_NOTIFICATION_KEY]: '1' });
  assert.deepEqual(readTaskNotificationSettings(legacyOn), {
    completed: true, failed: true, quietHours: DEFAULT_TASK_QUIET_HOURS, mutedSessionIds: [],
  });

  const legacyOff = storage({ [LEGACY_TASK_NOTIFICATION_KEY]: '0' });
  assert.deepEqual(readTaskNotificationSettings(legacyOff), {
    completed: false, failed: false, quietHours: DEFAULT_TASK_QUIET_HOURS, mutedSessionIds: [],
  });
});

test('新拆分键优先于旧版值，未设置的一类继续沿用旧版选择', () => {
  const current = storage({
    [LEGACY_TASK_NOTIFICATION_KEY]: '1',
    [TASK_NOTIFICATION_COMPLETED_KEY]: '0',
  });
  assert.deepEqual(readTaskNotificationSettings(current), {
    completed: false, failed: true, quietHours: DEFAULT_TASK_QUIET_HOURS, mutedSessionIds: [],
  });
  assert.deepEqual(readTaskNotificationSettings(storage({ [TASK_NOTIFICATION_FAILED_KEY]: '1' })),
    { completed: true, failed: true, quietHours: DEFAULT_TASK_QUIET_HOURS, mutedSessionIds: [] });
  assert.deepEqual(readTaskNotificationSettings(storage({ [TASK_NOTIFICATION_COMPLETED_KEY]: 'other' })),
    { completed: false, failed: true, quietHours: DEFAULT_TASK_QUIET_HOURS, mutedSessionIds: [] });
});

test('保存拆分后的偏好与勿扰时段并移除旧版键，存储异常时安全回退', () => {
  const current = storage({ [LEGACY_TASK_NOTIFICATION_KEY]: '1' });
  writeTaskNotificationSettings({
    completed: false,
    failed: true,
    quietHours: { enabled: true, start: '23:30', end: '06:45' },
    mutedSessionIds: ['s1', 's2'],
  }, current);
  assert.equal(current.value(TASK_NOTIFICATION_COMPLETED_KEY), '0');
  assert.equal(current.value(TASK_NOTIFICATION_FAILED_KEY), '1');
  assert.equal(current.value(TASK_NOTIFICATION_QUIET_ENABLED_KEY), '1');
  assert.equal(current.value(TASK_NOTIFICATION_QUIET_START_KEY), '23:30');
  assert.equal(current.value(TASK_NOTIFICATION_QUIET_END_KEY), '06:45');
  assert.equal(current.value(TASK_NOTIFICATION_MUTED_SESSIONS_KEY), '["s1","s2"]');
  assert.equal(current.value(LEGACY_TASK_NOTIFICATION_KEY), null);

  const broken = {
    getItem() { throw new Error('storage unavailable'); },
    setItem() { throw new Error('storage unavailable'); },
    removeItem() { throw new Error('storage unavailable'); },
  };
  assert.equal(readApprovalNotificationEnabled(broken), false);
  assert.deepEqual(readTaskNotificationSettings(broken), {
    completed: false, failed: false, quietHours: DEFAULT_TASK_QUIET_HOURS, mutedSessionIds: [],
  });
  assert.doesNotThrow(() => writeTaskNotificationSettings({ completed: true, failed: true }, broken));
});

test('勿扰时段读取有效时间，缺失或无效值回退默认，旧调用仍写入默认值', () => {
  const current = storage({
    [TASK_NOTIFICATION_QUIET_ENABLED_KEY]: '1',
    [TASK_NOTIFICATION_QUIET_START_KEY]: '23:30',
    [TASK_NOTIFICATION_QUIET_END_KEY]: '06:45',
  });
  assert.deepEqual(readTaskNotificationSettings(current).quietHours, {
    enabled: true, start: '23:30', end: '06:45',
  });
  assert.deepEqual(readTaskNotificationSettings(storage({
    [TASK_NOTIFICATION_QUIET_START_KEY]: '25:00',
    [TASK_NOTIFICATION_QUIET_END_KEY]: 'bad',
  })).quietHours, DEFAULT_TASK_QUIET_HOURS);

  const legacyCaller = storage();
  writeTaskNotificationSettings({ completed: true, failed: false }, legacyCaller);
  assert.equal(legacyCaller.value(TASK_NOTIFICATION_QUIET_ENABLED_KEY), '0');
  assert.equal(legacyCaller.value(TASK_NOTIFICATION_QUIET_START_KEY), DEFAULT_TASK_QUIET_HOURS.start);
  assert.equal(legacyCaller.value(TASK_NOTIFICATION_QUIET_END_KEY), DEFAULT_TASK_QUIET_HOURS.end);
});

test('会话静音列表限制长度、去重并容错损坏数据，旧调用不会清除已有静音', () => {
  const many = Array.from({ length: 300 }, (_, index) => 's' + index);
  const current = storage({
    [TASK_NOTIFICATION_MUTED_SESSIONS_KEY]: JSON.stringify(['s1', 's2', 's1', '', 3, 'x'.repeat(257), ...many]),
  });
  const muted = readTaskNotificationSettings(current).mutedSessionIds;
  assert.deepEqual(muted.slice(0, 2), ['s1', 's2']);
  assert.equal(muted.length, 256);
  assert.deepEqual(readTaskNotificationSettings(storage({
    [TASK_NOTIFICATION_MUTED_SESSIONS_KEY]: '{bad json',
  })).mutedSessionIds, []);

  const legacyCaller = storage({
    [TASK_NOTIFICATION_MUTED_SESSIONS_KEY]: '["existing"]',
  });
  writeTaskNotificationSettings({ completed: true, failed: false }, legacyCaller);
  assert.equal(legacyCaller.value(TASK_NOTIFICATION_MUTED_SESSIONS_KEY), '["existing"]');
});
