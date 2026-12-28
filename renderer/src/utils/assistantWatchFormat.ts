/**
 * 个人助手守望与周期提醒时间格式化与状态文案工具（R09）。
 * 严禁直接截断 UTC ISO 字符串误导用户；统一按 watch.timezone 格式化并显式标注时区，
 * 并结合全局 proactiveEnabled 开关区分「全局已暂停」「已暂停」「已结束」「运行中」。
 */

import type { AssistantWatch } from "../types/contract";

/** 按指定 IANA 时区将 ISO 时间戳格式化为 `YYYY-MM-DD HH:mm (timeZone)`；时区非法时回退 UTC。 */
export function formatWatchNextDue(nextDueAt: string | null | undefined, timeZone?: string | null): string {
  if (!nextDueAt) return "";
  const ms = Date.parse(nextDueAt);
  if (!Number.isFinite(ms)) return "";
  const candidateTz = (timeZone ?? "").trim() || "UTC";
  let effectiveTz = candidateTz;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: effectiveTz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    effectiveTz = "UTC";
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  }
  const parts = formatter.formatToParts(new Date(ms));
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${pick("year")}-${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")} (${effectiveTz})`;
}

/** 结合单条启用态、停止策略与全局 proactiveEnabled 开关判定展示状态。 */
export function resolveWatchStatusLabel(
  watch: Pick<AssistantWatch, "enabled" | "stopPolicy" | "rule" | "watchCondition" | "cursorGeneration" | "lastResult">,
  proactiveEnabled: boolean,
  nowMs = Date.now(),
): "运行中" | "全局已暂停" | "已暂停" | "已结束" {
  if (!watch.enabled) {
    const untilRaw = typeof watch.watchCondition?.untilAt === "string" ? watch.watchCondition.untilAt : "";
    const untilMs = untilRaw ? Date.parse(untilRaw) : NaN;
    const isEndedByUntilAt = watch.stopPolicy === "until_at" && Number.isFinite(untilMs) && nowMs >= untilMs;
    const isEndedByOnce =
      (watch.stopPolicy === "once_on_trigger" || watch.rule?.scheduleType === "once")
      && (watch.cursorGeneration > 0 || Boolean(watch.lastResult));
    return isEndedByOnce || isEndedByUntilAt ? "已结束" : "已暂停";
  }
  return proactiveEnabled ? "运行中" : "全局已暂停";
}
