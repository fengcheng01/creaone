import type { TaskNotificationSettings } from "../../../src/shared/contract.ts";

export const TASK_NOTIFICATION_COMPLETED_KEY = "creaone.notifyTaskCompleted";
export const TASK_NOTIFICATION_FAILED_KEY = "creaone.notifyTaskFailed";
export const LEGACY_TASK_NOTIFICATION_KEY = "creaone.notifyTaskResults";

type PreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** 读取成功与失败通知偏好，并把旧版合并开关迁移为两类都开启或关闭。 */
export function readTaskNotificationSettings(storage: PreferenceStorage = localStorage): TaskNotificationSettings {
  try {
    const legacy = storage.getItem(LEGACY_TASK_NOTIFICATION_KEY) === "1";
    const completed = storage.getItem(TASK_NOTIFICATION_COMPLETED_KEY);
    const failed = storage.getItem(TASK_NOTIFICATION_FAILED_KEY);
    return {
      completed: completed === null ? legacy : completed === "1",
      failed: failed === null ? legacy : failed === "1",
    };
  } catch {
    return { completed: false, failed: false };
  }
}

/** 保存拆分后的两个开关，并移除旧版合并键，避免再次升级时覆盖用户选择。 */
export function writeTaskNotificationSettings(
  settings: TaskNotificationSettings,
  storage: PreferenceStorage = localStorage,
) {
  try {
    storage.setItem(TASK_NOTIFICATION_COMPLETED_KEY, settings.completed ? "1" : "0");
    storage.setItem(TASK_NOTIFICATION_FAILED_KEY, settings.failed ? "1" : "0");
    storage.removeItem(LEGACY_TASK_NOTIFICATION_KEY);
  } catch {
    // 本地存储不可用时仍允许当前会话使用通知，重启后恢复默认值。
  }
}
