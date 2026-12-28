import type { BotSchedule, ScheduleRule } from "../types/contract";

function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)?.value ?? 0);
  return { year: value("year"), month: value("month"), day: value("day"),
    hour: value("hour"), minute: value("minute"), second: value("second") };
}

function offsetAt(date: Date, timeZone: string) {
  const value = zonedParts(date, timeZone);
  return Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute, value.second) -
    Math.floor(date.getTime() / 1000) * 1000;
}

function zonedDate(year: number, month: number, day: number, time: string, timeZone: string) {
  const [hour, minute] = time.split(":").map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (month < 1 || month > 12 || calendar.getUTCFullYear() !== year
      || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day
      || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new RangeError("无效的本地日期时间");
  }
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offsets = new Set([
    offsetAt(new Date(wall - 24 * 60 * 60_000), timeZone),
    offsetAt(new Date(wall), timeZone),
    offsetAt(new Date(wall + 24 * 60 * 60_000), timeZone),
  ]);
  const candidates = [...offsets]
    .map(offset => new Date(wall - offset))
    .sort((left, right) => left.getTime() - right.getTime());
  const localWall = (date: Date) => {
    const value = zonedParts(date, timeZone);
    return Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute);
  };
  const exact = candidates.find(candidate => localWall(candidate) === wall);
  if (exact) return exact;
  const afterGap = candidates.find(candidate => {
    const resolved = localWall(candidate);
    return resolved > wall && resolved - wall <= 3 * 60 * 60_000;
  });
  if (afterGap) return afterGap;
  throw new RangeError("该时区无法解析此本地日期时间");
}

/** 渲染端比较两条调度规则是否等价，与后端 resolveUpdatedScheduleNextDue 口径一致。 */
export function isSameScheduleRule(left: ScheduleRule, right: ScheduleRule): boolean {
  if (left.scheduleType !== right.scheduleType) return false;
  switch (left.scheduleType) {
    case "daily":
    case "weekdays":
      return left.time === (right as typeof left).time;
    case "weekly": {
      const other = right as typeof left;
      if (left.time !== other.time) return false;
      const a = [...new Set(left.weekdays)].sort((x, y) => x - y);
      const b = [...new Set(other.weekdays)].sort((x, y) => x - y);
      return a.length === b.length && a.every((day, idx) => day === b[idx]);
    }
    case "once":
      return Date.parse(left.runAt) === Date.parse((right as typeof left).runAt);
    case "interval": {
      const other = right as typeof left;
      if (left.everyMinutes !== other.everyMinutes) return false;
      const leftStart = left.startAt ? Date.parse(left.startAt) : null;
      const rightStart = other.startAt ? Date.parse(other.startAt) : null;
      return leftStart === rightStart;
    }
  }
}

/**
 * 编辑计划时的下次运行预览：
 * 仅更改文案/通知等非调度字段且计划仍启用时，沿用原定 nextDueAt。
 */
export function resolveScheduleNextDuePreview(
  schedule: Pick<BotSchedule, "enabled" | "timezone" | "normalizedRule" | "nextDueAt"> | null | undefined,
  draftRule: ScheduleRule,
  timeZone: string,
  enabled: boolean,
  after: Date,
): { nextDueAt: string | null; preserved: boolean } {
  if (!enabled) return { nextDueAt: null, preserved: false };
  if (
    schedule
    && schedule.enabled
    && schedule.nextDueAt
    && schedule.timezone === timeZone
    && isSameScheduleRule(schedule.normalizedRule, draftRule)
  ) {
    return { nextDueAt: schedule.nextDueAt, preserved: true };
  }
  return { nextDueAt: nextScheduleDuePreview(draftRule, timeZone, after), preserved: false };
}

/** 渲染端预览用：计算 IANA 时区下的下一次本地计划时间，不依赖机器本地时区。 */
export function nextScheduleDuePreview(rule: ScheduleRule, timeZone: string, after: Date): string | null {
  if (rule.scheduleType === "once") {
    return Date.parse(rule.runAt) > after.getTime() ? new Date(rule.runAt).toISOString() : null;
  }
  if (rule.scheduleType === "interval") {
    const interval = rule.everyMinutes * 60_000;
    const start = rule.startAt ? Date.parse(rule.startAt) : after.getTime() + interval;
    if (!Number.isFinite(start)) throw new Error("无效的起始时间");
    return new Date(start > after.getTime()
      ? start : start + Math.floor((after.getTime() - start) / interval + 1) * interval).toISOString();
  }
  const base = zonedParts(after, timeZone);
  for (let offset = 0; offset <= 10; offset += 1) {
    const date = new Date(Date.UTC(base.year, base.month - 1, base.day + offset));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const weekday = date.getUTCDay();
    const allowed = rule.scheduleType === "daily"
      || (rule.scheduleType === "weekdays" && weekday >= 1 && weekday <= 5)
      || (rule.scheduleType === "weekly" && rule.weekdays.includes(weekday));
    if (!allowed) continue;
    const candidate = zonedDate(year, month, day, rule.time, timeZone);
    if (candidate.getTime() > after.getTime()) return candidate.toISOString();
  }
  throw new Error("无法计算下一次计划时间");
}
