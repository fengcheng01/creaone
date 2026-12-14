import type {
  VersionReminderHistoryEntry, VersionScheduleHistoryEntry, VersionScheduleRun,
} from "../../../src/shared/contract.ts";

export type ScheduleHistoryFilter = "all" | VersionScheduleRun["status"] | "retry";
export type ReminderHistoryFilter = "all" | "system" | "in-app";

export function filterScheduleHistory(entries: VersionScheduleHistoryEntry[],
  filter: ScheduleHistoryFilter): VersionScheduleHistoryEntry[] {
  if (filter === "all") return entries;
  if (filter === "retry") return entries.filter(entry => entry.retryAttempt > 0);
  return entries.filter(entry => entry.status === filter);
}

export function filterReminderHistory(entries: VersionReminderHistoryEntry[],
  filter: ReminderHistoryFilter): VersionReminderHistoryEntry[] {
  return filter === "all" ? entries : entries.filter(entry => entry.channel === filter);
}
