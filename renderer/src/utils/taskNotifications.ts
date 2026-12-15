import type {
  TaskNotificationQuietHours,
  TaskNotificationSettings
} from "../../../src/shared/contract.ts";

export const TASK_NOTIFICATION_COMPLETED_KEY = "creaone.notifyTaskCompleted";
export const TASK_NOTIFICATION_FAILED_KEY = "creaone.notifyTaskFailed";
export const LEGACY_TASK_NOTIFICATION_KEY = "creaone.notifyTaskResults";
export const TASK_NOTIFICATION_QUIET_ENABLED_KEY = "creaone.notifyTaskQuietEnabled";
export const TASK_NOTIFICATION_QUIET_START_KEY = "creaone.notifyTaskQuietStart";
export const TASK_NOTIFICATION_QUIET_END_KEY = "creaone.notifyTaskQuietEnd";
export const DEFAULT_TASK_QUIET_HOURS: TaskNotificationQuietHours = {
  enabled: false,
  start: "22:00",
  end: "08:00",
};

type PreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function clock(value: string | null, fallback: string) {
  return value && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value) ? value : fallback;
}

/** 读取成功、失败与勿扰时段偏好，并把旧版合并开关迁移为两类都开启或关闭。 */
export function readTaskNotificationSettings(storage: PreferenceStorage = localStorage): TaskNotificationSettings {
  try {
    const legacy = storage.getItem(LEGACY_TASK_NOTIFICATION_KEY) === "1";
    const completed = storage.getItem(TASK_NOTIFICATION_COMPLETED_KEY);
    const failed = storage.getItem(TASK_NOTIFICATION_FAILED_KEY);
    return {
      completed: completed === null ? legacy : completed === "1",
      failed: failed === null ? legacy : failed === "1",
      quietHours: {
        enabled: storage.getItem(TASK_NOTIFICATION_QUIET_ENABLED_KEY) === "1",
        start: clock(storage.getItem(TASK_NOTIFICATION_QUIET_START_KEY), DEFAULT_TASK_QUIET_HOURS.start),
        end: clock(storage.getItem(TASK_NOTIFICATION_QUIET_END_KEY), DEFAULT_TASK_QUIET_HOURS.end),
      },
    };
  } catch {
    return {
      completed: false,
      failed: false,
      quietHours: { ...DEFAULT_TASK_QUIET_HOURS },
    };
  }
}

/** 保存拆分后的开关与勿扰时段，并移除旧版合并键，避免再次升级时覆盖用户选择。 */
export function writeTaskNotificationSettings(
  settings: TaskNotificationSettings,
  storage: PreferenceStorage = localStorage,
) {
  try {
    storage.setItem(TASK_NOTIFICATION_COMPLETED_KEY, settings.completed ? "1" : "0");
    storage.setItem(TASK_NOTIFICATION_FAILED_KEY, settings.failed ? "1" : "0");
    const quietHours = settings.quietHours ?? DEFAULT_TASK_QUIET_HOURS;
    storage.setItem(TASK_NOTIFICATION_QUIET_ENABLED_KEY, quietHours.enabled ? "1" : "0");
    storage.setItem(TASK_NOTIFICATION_QUIET_START_KEY, quietHours.start);
    storage.setItem(TASK_NOTIFICATION_QUIET_END_KEY, quietHours.end);
    storage.removeItem(LEGACY_TASK_NOTIFICATION_KEY);
  } catch {
    // 本地存储不可用时仍允许当前会话使用通知，重启后恢复默认值。
  }
}
