import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LEGACY_TASK_NOTIFICATION_KEY,
  readTaskNotificationSettings,
  TASK_NOTIFICATION_COMPLETED_KEY,
  TASK_NOTIFICATION_FAILED_KEY,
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

test('旧版合并开关会迁移为成功与失败分别开启或关闭', () => {
  const legacyOn = storage({ [LEGACY_TASK_NOTIFICATION_KEY]: '1' });
  assert.deepEqual(readTaskNotificationSettings(legacyOn), { completed: true, failed: true });

  const legacyOff = storage({ [LEGACY_TASK_NOTIFICATION_KEY]: '0' });
  assert.deepEqual(readTaskNotificationSettings(legacyOff), { completed: false, failed: false });
});

test('新拆分键优先于旧版值，未设置的一类继续沿用旧版选择', () => {
  const current = storage({
    [LEGACY_TASK_NOTIFICATION_KEY]: '1',
    [TASK_NOTIFICATION_COMPLETED_KEY]: '0',
  });
  assert.deepEqual(readTaskNotificationSettings(current), { completed: false, failed: true });
  assert.deepEqual(readTaskNotificationSettings(storage({ [TASK_NOTIFICATION_FAILED_KEY]: '1' })),
    { completed: false, failed: true });
  assert.deepEqual(readTaskNotificationSettings(storage({ [TASK_NOTIFICATION_COMPLETED_KEY]: 'other' })),
    { completed: false, failed: false });
});

test('保存拆分后的偏好并移除旧版键，存储异常时安全回退', () => {
  const current = storage({ [LEGACY_TASK_NOTIFICATION_KEY]: '1' });
  writeTaskNotificationSettings({ completed: false, failed: true }, current);
  assert.equal(current.value(TASK_NOTIFICATION_COMPLETED_KEY), '0');
  assert.equal(current.value(TASK_NOTIFICATION_FAILED_KEY), '1');
  assert.equal(current.value(LEGACY_TASK_NOTIFICATION_KEY), null);

  const broken = {
    getItem() { throw new Error('storage unavailable'); },
    setItem() { throw new Error('storage unavailable'); },
    removeItem() { throw new Error('storage unavailable'); },
  };
  assert.deepEqual(readTaskNotificationSettings(broken), { completed: false, failed: false });
  assert.doesNotThrow(() => writeTaskNotificationSettings({ completed: true, failed: true }, broken));
});
