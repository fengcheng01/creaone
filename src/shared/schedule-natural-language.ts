import {
  nextScheduleDue, zonedDateTimeToIso, type ScheduleRule,
} from './project-control.ts';

export interface ScheduleDraftPreview {
  input: {
    jobKind: 'general';
    enabled: boolean;
    prompt: string;
    template: string;
    targetRef: string;
    fetchBeforeRun: boolean;
    deliveryMode: 'origin_chat' | 'run_record';
    notifyPolicy: 'always' | 'on_anomaly';
    timezone: string;
    catchUpPolicy: 'latest';
    rule: ScheduleRule;
  };
  preview: {
    nextDueAt: string | null;
    timezone: string;
    task: string;
    destination: string;
    reportPolicy: string;
    authorization: string;
    confirmationRequired: true;
  };
}

const weekdays: Record<string, number> = {
  日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6,
};

function localDateParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)?.value ?? 0);
  return { year: value('year'), month: value('month'), day: value('day') };
}

const chineseDigits: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function parseNumber(value: string): number | null {
  if (/^\d+$/u.test(value)) return Number(value);
  if (value.includes('十')) {
    const parts = value.split('十');
    if (parts.length !== 2) return null;
    const [tensRaw, onesRaw] = parts;
    const tens = tensRaw ? chineseDigits[tensRaw] : 1;
    const ones = onesRaw ? chineseDigits[onesRaw] : 0;
    if (tens === undefined || tens < 1 || tens > 5 || ones === undefined) return null;
    return tens * 10 + ones;
  }
  if (value.length === 1) return chineseDigits[value] ?? null;
  let result = '';
  for (const char of value) {
    const digit = chineseDigits[char];
    if (digit === undefined) return null;
    result += String(digit);
  }
  return Number(result);
}

function parseClock(text: string): string | null {
  const match = /(凌晨|早上|上午|中午|下午|晚上)?\s*(\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*(?:[:：]\s*(\d{1,2})|点\s*(?:半|(\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*分?)?)/u.exec(text);
  if (!match) return null;
  let hour = parseNumber(match[2]);
  if (hour === null) return null;
  if (match[1] === '凌晨' && hour === 12) hour = 0;
  if ((match[1] === '下午' || match[1] === '晚上') && hour < 12) hour += 12;
  if (match[1] === '中午' && hour > 0 && hour < 11) hour += 12;
  if (!Number.isInteger(hour) || hour > 23) return null;
  const minute = match[3] ? parseNumber(match[3]) : match[0].includes('半') ? 30
    : match[4] ? parseNumber(match[4]) : 0;
  if (minute === null) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function addLocalDays(parts: { year: number; month: number; day: number }, days: number) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function parseIsoOccurrence(text: string, timeZone: string): string | null {
  const match = /\b(20\d{2})-(\d{2})-(\d{2})[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?\b/iu.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? 0);
  const millisecond = Number((match[7] ?? '').padEnd(3, '0') || 0);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (month < 1 || month > 12 || calendar.getUTCFullYear() !== year
      || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day
      || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  const time = `${String(hour).padStart(2, '0')}:${match[5]}:${String(second).padStart(2, '0')}`;
  if (match[8]) {
    const zone = match[8].toUpperCase() === 'Z'
      ? 'Z' : match[8].replace(/^([+-]\d{2})(\d{2})$/u, '$1:$2');
    const parsed = Date.parse(`${date}T${time}.${String(millisecond).padStart(3, '0')}${zone}`);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  try {
    return new Date(Date.parse(zonedDateTimeToIso(
      year, month, day, `${String(hour).padStart(2, '0')}:${match[5]}`, timeZone,
    )) + second * 1_000 + millisecond).toISOString();
  } catch {
    return null;
  }
}

/**
 * 只解析明确的汇报策略，供创建与修改计划共用，避免两处规则漂移。
 */
export function scheduleNotifyPolicyFromText(text: string): 'always' | 'on_anomaly' | undefined {
  const normalized = text.trim();
  if (/(?:仅(?:在)?异常|只在异常|有异常才(?:通知|告诉我)|发现异常才|异常才通知|异常通知|有变化才|无变化不通知|only\s+(?:on\s+)?anomal)/iu
    .test(normalized)) return 'on_anomaly';
  if (/(?:每次汇报|每次通知|都通知|always)/iu.test(normalized)) return 'always';
  return undefined;
}

/**
 * 仅识别明确的自然语言计划表达并生成待确认草稿；不调用模型，也不保存任何数据。
 * 无法确定时间时返回 null，由上层要求用户补充而不是猜测。
 */
export function draftScheduleFromText(
  text: string, timeZone: string, now = new Date(),
): ScheduleDraftPreview | null {
  const normalized = text.trim().replace(/\s+/gu, ' ');
  if (!normalized) return null;
  let rule: ScheduleRule | null = null;
  const interval = /每\s*(\d+)\s*(分钟|小时|天)\s*(?:一次|执行|检查|提醒|运行)?/u.exec(normalized)
    ?? /every\s+(\d+)\s*(minute|hour|day)s?/iu.exec(normalized);
  if (interval) {
    const multiplier = /分钟|minute/iu.test(interval[2]) ? 1 : /小时|hour/iu.test(interval[2]) ? 60 : 1_440;
    rule = { scheduleType: 'interval', everyMinutes: Number(interval[1]) * multiplier };
  } else if (/每(?:小时|个小时)/u.test(normalized)) {
    rule = { scheduleType: 'interval', everyMinutes: 60 };
  }
  if (!rule) {
    const weekly = /每(?:周|星期)([日天一二三四五六])(.*)/u.exec(normalized);
    const time = parseClock(weekly?.[2] ?? normalized);
    if (weekly && time && weekly[1] in weekdays) {
      rule = { scheduleType: 'weekly', weekdays: [weekdays[weekly[1]]], time };
    } else {
      const workday = /(?:每个?工作日|周一到周五|周一至周五)(.*)/u.exec(normalized);
      const workTime = parseClock(workday?.[1] ?? normalized);
      if (workday && workTime) {
        rule = { scheduleType: 'weekdays', time: workTime };
      } else {
        const daily = /(?:每天|每日|daily)(.*)/iu.exec(normalized);
        const dailyTime = parseClock(daily?.[1] ?? normalized);
        if (daily && dailyTime) rule = { scheduleType: 'daily', time: dailyTime };
      }
    }
  }
  if (!rule) {
    const relative = /(?<!每)\s*(\d+|[零〇一二两三四五六七八九十]{1,3})\s*(分钟|小时|天)\s*(?:以)?后/u.exec(normalized);
    const amount = relative ? parseNumber(relative[1]) : null;
    const relativeMs = amount === null ? null
      : relative?.[2] === '分钟' ? amount * 60_000
        : relative?.[2] === '小时' ? amount * 60 * 60_000 : amount * 24 * 60 * 60_000;
    const once = /(今天|明天|后天)\s*(.*)/u.exec(normalized);
    const time = parseClock(once?.[2] ?? normalized);
    const iso = parseIsoOccurrence(normalized, timeZone);
    if (relativeMs !== null && relativeMs > 0) {
      rule = { scheduleType: 'once', runAt: new Date(now.getTime() + relativeMs).toISOString() };
    } else if (once && time) {
      const offset = once[1] === '今天' ? 0 : once[1] === '明天' ? 1 : 2;
      const target = addLocalDays(localDateParts(now, timeZone), offset);
      rule = {
        scheduleType: 'once',
        runAt: zonedDateTimeToIso(target.year, target.month, target.day, time, timeZone),
      };
    } else if (iso) {
      rule = { scheduleType: 'once', runAt: iso };
    }
  }
  if (!rule) return null;
  const notifyPolicy = scheduleNotifyPolicyFromText(normalized) ?? 'always';
  const deliveryMode = /(?:回到|发到|投递到).{0,12}(?:原对话|原聊天|这个对话|当前会话)/u.test(normalized)
    ? 'origin_chat' as const : 'run_record' as const;
  const input = {
    jobKind: 'general' as const,
    enabled: true,
    prompt: normalized,
    template: '',
    targetRef: '',
    fetchBeforeRun: false,
    deliveryMode,
    notifyPolicy,
    timezone: timeZone,
    catchUpPolicy: 'latest' as const,
    rule,
  };
  return {
    input,
    preview: {
      nextDueAt: nextScheduleDue(rule, timeZone, now),
      timezone: timeZone,
      task: normalized,
      destination: deliveryMode === 'origin_chat' ? '当前助手对话' : '独立运行记录',
      reportPolicy: notifyPolicy === 'on_anomaly' ? '仅异常通知' : '每次汇报',
      authorization: '沿用个人助手当前授权范围、引擎、模型与权限上限；高风险操作仍需单独确认。',
      confirmationRequired: true,
    },
  };
}
