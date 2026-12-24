import type { ScheduleRule } from "../types/contract";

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
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let candidate = wall - offsetAt(new Date(wall), timeZone);
  candidate = wall - offsetAt(new Date(candidate), timeZone);
  return new Date(candidate);
}

/** 渲染端预览用：计算 IANA 时区下的下一次本地计划时间，不依赖机器本地时区。 */
export function nextScheduleDuePreview(rule: ScheduleRule, timeZone: string, after: Date): string {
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
