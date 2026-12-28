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

/** 结合单条启用态、真实命中/到期记录与全局 proactiveEnabled 开关判定展示状态（T09）。 */
export function resolveWatchStatusLabel(
  watch: Pick<AssistantWatch, "enabled" | "stopPolicy" | "rule" | "watchCondition" | "cursorGeneration" | "lastResult">,
  proactiveEnabled: boolean,
  nowMs = Date.now(),
): "运行中" | "全局已暂停" | "已暂停" | "已结束" {
  if (!watch.enabled) {
    const untilRaw = typeof watch.watchCondition?.untilAt === "string" ? watch.watchCondition.untilAt : "";
    const untilMs = untilRaw ? Date.parse(untilRaw) : NaN;
    const isEndedByUntilAt = watch.stopPolicy === "until_at" && Number.isFinite(untilMs) && nowMs >= untilMs;
    const hasTriggeredHit = watch.cursorGeneration > 0
      || Boolean(watch.lastResult && typeof watch.lastResult.outboxId === "string" && watch.lastResult.outboxId.length > 0);
    // 仅建立基线（未命中）后手动暂停应显示「已暂停」，真实命中过才视为「已结束」。
    const isEndedByOnceOnTrigger = watch.stopPolicy === "once_on_trigger" && hasTriggeredHit;
    const runAtRaw = watch.rule && "runAt" in watch.rule && typeof watch.rule.runAt === "string" ? watch.rule.runAt : "";
    const runAtMs = runAtRaw ? Date.parse(runAtRaw) : NaN;
    const isEndedByOnceSchedule = watch.rule?.scheduleType === "once" && (
      hasTriggeredHit
      || watch.lastResult?.status === "failed"
      || (Number.isFinite(runAtMs) && nowMs >= runAtMs)
    );
    return isEndedByOnceOnTrigger || isEndedByOnceSchedule || isEndedByUntilAt ? "已结束" : "已暂停";
  }
  return proactiveEnabled ? "运行中" : "全局已暂停";
}
