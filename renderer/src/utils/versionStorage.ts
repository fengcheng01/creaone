import type { VersionStorageSchedule } from "../types/contract";

export type VersionScheduleInput = Pick<VersionStorageSchedule, "enabled" | "intervalHours" | "quotaOnly" | "notify">;

/** 只提交可写策略字段，避免把上次运行结果等只读状态回传给严格校验的接口。 */
export function buildVersionScheduleInput(
  current: VersionStorageSchedule,
  patch: Partial<VersionStorageSchedule>,
): VersionScheduleInput {
  return {
    enabled: patch.enabled ?? current.enabled,
    intervalHours: patch.intervalHours ?? current.intervalHours,
    quotaOnly: patch.quotaOnly ?? current.quotaOnly,
    notify: patch.notify ?? current.notify,
  };
}
