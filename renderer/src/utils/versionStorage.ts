import type { VersionStorageSchedule } from "../types/contract";

export type VersionScheduleInput = Pick<
  VersionStorageSchedule,
  "enabled" | "mode" | "intervalHours" | "dailyTime" | "timeZone" | "quotaOnly" | "notify"
>;

/** 只提交可写策略字段，避免把上次运行结果等只读状态回传给严格校验的接口。 */
export function buildVersionScheduleInput(
  current: VersionStorageSchedule,
  patch: Partial<VersionStorageSchedule>,
): VersionScheduleInput {
  return {
    enabled: patch.enabled ?? current.enabled,
    mode: patch.mode ?? current.mode,
    intervalHours: patch.intervalHours ?? current.intervalHours,
    dailyTime: patch.dailyTime ?? current.dailyTime,
    timeZone: patch.timeZone ?? current.timeZone,
    quotaOnly: patch.quotaOnly ?? current.quotaOnly,
    notify: patch.notify ?? current.notify,
  };
}
