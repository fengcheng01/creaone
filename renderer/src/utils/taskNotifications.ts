import {
  TASK_NOTIFICATION_MUTED_SESSION_LIMIT,
  TASK_NOTIFICATION_SESSION_ID_LENGTH
} from "../../../common/task-notifications.ts";
import type { TaskNotificationQuietHours, TaskNotificationSettings } from "../../../src/shared/contract.ts";

export { TASK_NOTIFICATION_MUTED_SESSION_LIMIT } from "../../../common/task-notifications.ts";

export const APPROVAL_NOTIFICATION_KEY = "creaone.notifyApprovals";
export const TASK_NOTIFICATION_COMPLETED_KEY = "creaone.notifyTaskCompleted";
export const TASK_NOTIFICATION_FAILED_KEY = "creaone.notifyTaskFailed";
export const LEGACY_TASK_NOTIFICATION_KEY = "creaone.notifyTaskResults";
export const TASK_NOTIFICATION_QUIET_ENABLED_KEY = "creaone.notifyTaskQuietEnabled";
export const TASK_NOTIFICATION_QUIET_START_KEY = "creaone.notifyTaskQuietStart";
export const TASK_NOTIFICATION_QUIET_END_KEY = "creaone.notifyTaskQuietEnd";
export const TASK_NOTIFICATION_MUTED_SESSIONS_KEY = "creaone.notifyTaskMutedSessions";
export const DEFAULT_TASK_QUIET_HOURS: TaskNotificationQuietHours = {
  enabled: false,
  start: "22:00",
  end: "08:00",
};

type PreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function clock(value: string | null, fallback: string) {
  return value && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value) ? value : fallback;
}

function readMutedSessionIds(value: string | null) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    const muted = new Set<string>();
    for (const item of parsed) {
      if (muted.size >= TASK_NOTIFICATION_MUTED_SESSION_LIMIT) break;
      if (typeof item === "string" && item && item.length <= TASK_NOTIFICATION_SESSION_ID_LENGTH) muted.add(item);
    }
    return [...muted];
  } catch {
    return [];
  }
}

/** 未设置时默认开启；显式关闭和无法读取存储时都不发通知。 */
export function readApprovalNotificationEnabled(storage: PreferenceStorage = localStorage): boolean {
  try {
    const value = storage.getItem(APPROVAL_NOTIFICATION_KEY);
    return value === null || value === "1";
  } catch {
    return false;
  }
}

/** 读取成功、失败、勿扰时段与会话静音偏好，并迁移旧版合并开关。 */
export function readTaskNotificationSettings(storage: PreferenceStorage = localStorage): TaskNotificationSettings {
  try {
    const legacy = storage.getItem(LEGACY_TASK_NOTIFICATION_KEY);
    const fallback = legacy === null || legacy === "1";
    const completed = storage.getItem(TASK_NOTIFICATION_COMPLETED_KEY);
    const failed = storage.getItem(TASK_NOTIFICATION_FAILED_KEY);
    return {
      completed: completed === null ? fallback : completed === "1",
      failed: failed === null ? fallback : failed === "1",
      quietHours: {
        enabled: storage.getItem(TASK_NOTIFICATION_QUIET_ENABLED_KEY) === "1",
        start: clock(storage.getItem(TASK_NOTIFICATION_QUIET_START_KEY), DEFAULT_TASK_QUIET_HOURS.start),
        end: clock(storage.getItem(TASK_NOTIFICATION_QUIET_END_KEY), DEFAULT_TASK_QUIET_HOURS.end),
      },
      mutedSessionIds: readMutedSessionIds(storage.getItem(TASK_NOTIFICATION_MUTED_SESSIONS_KEY)),
    };
  } catch {
    return {
      completed: false,
      failed: false,
      quietHours: { ...DEFAULT_TASK_QUIET_HOURS },
      mutedSessionIds: [],
    };
  }
}

/** 保存拆分后的开关、勿扰时段与会话静音，并移除旧版合并键。 */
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
    if (settings.mutedSessionIds !== undefined) {
      const muted = [...new Set(settings.mutedSessionIds)]
        .filter(item => item && item.length <= TASK_NOTIFICATION_SESSION_ID_LENGTH)
        .slice(0, TASK_NOTIFICATION_MUTED_SESSION_LIMIT);
      storage.setItem(TASK_NOTIFICATION_MUTED_SESSIONS_KEY, JSON.stringify(muted));
    }
    storage.removeItem(LEGACY_TASK_NOTIFICATION_KEY);
  } catch {
    // 本地存储不可用时仍允许当前会话使用通知，但不保证重启后保留。
  }
}
