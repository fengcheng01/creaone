import { z } from 'zod';

const id = z.string().trim().min(1).max(256);
const text = (max: number) => z.string().trim().min(1).max(max);
const isoDate = z.string().datetime({ offset: true });
const stringList = z.array(id).max(128).default([]);
const ianaTimezone = text(80).refine(value => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}, '请输入有效的 IANA 时区');

/** 全局 SSE 轻量通知：仅带实体标识与动作，前端据此做防抖局部刷新，不携带配置正文。 */
export interface ProjectControlUpdatedPayload {
  entity: 'bot' | 'schedule' | 'memory' | 'task' | 'run' | 'roundtable';
  action: 'created' | 'updated' | 'archived' | 'deleted' | 'status_changed';
  id: string;
  workspaceId?: string;
  botId?: string;
  taskId?: string;
  roundtableId?: string;
  roundId?: string;
  revision?: number;
  at: string;
}

export const permissionCapSchema = z.enum(['read_only', 'standard']);
export type PermissionCap = z.infer<typeof permissionCapSchema>;

export const botKindSchema = z.enum(['project', 'personal']);
export type BotKind = z.infer<typeof botKindSchema>;

export const jobKindSchema = z.enum(['incremental_review', 'regression', 'weekly_report', 'general']);
export type JobKind = z.infer<typeof jobKindSchema>;

export const executionTriggerSchema = z.enum(['chat', 'task', 'manual', 'scheduled', 'review']);
export type ExecutionTrigger = z.infer<typeof executionTriggerSchema>;

export const botSessionKindSchema = z.enum(['home', 'task', 'run', 'extra', 'roundtable']);
export type BotSessionKind = z.infer<typeof botSessionKindSchema>;

export const projectTaskStatusSchema = z.enum([
  'todo', 'queued', 'in_progress', 'waiting_approval', 'pending_acceptance', 'done', 'failed', 'cancelled',
  'stopping_for_reassign',
]);
export type ProjectTaskStatus = z.infer<typeof projectTaskStatusSchema>;

export const executionRunStatusSchema = z.enum([
  'pending', 'queued', 'running', 'waiting_approval', 'stopping_for_reassign', 'succeeded', 'failed', 'cancelled',
  'skipped', 'interrupted', 'needs_review',
]);
export type ExecutionRunStatus = z.infer<typeof executionRunStatusSchema>;

export const acceptanceStatusSchema = z.enum(['unverified', 'verified', 'waived']);
export type AcceptanceStatus = z.infer<typeof acceptanceStatusSchema>;

export const acceptanceCriterionSchema = z.object({
  id,
  text: text(2_000),
  required: z.boolean().default(true),
  status: acceptanceStatusSchema.default('unverified'),
  evidenceRefs: z.array(text(2_048)).max(64).default([]),
  verifiedAt: isoDate.optional(),
  waivedReason: text(2_000).optional(),
  waivedBy: text(256).optional(),
}).superRefine((item, ctx) => {
  if (item.status === 'verified' && item.evidenceRefs.length === 0) {
    ctx.addIssue({ code: 'custom', path: ['evidenceRefs'], message: '实测通过必须附证据引用' });
  }
  if (item.status === 'waived' && (!item.waivedReason || !item.waivedBy)) {
    ctx.addIssue({ code: 'custom', path: ['waivedReason'], message: '显式豁免必须记录理由和操作人' });
  }
});
export type AcceptanceCriterion = z.infer<typeof acceptanceCriterionSchema>;

const botProfileFields = z.object({
  kind: botKindSchema.default('project'),
  name: text(128),
  avatar: z.string().trim().max(512).optional(),
  purpose: z.string().trim().max(2_000).default(''),
  /** 项目专家必须绑定工作空间；个人助理只在个人空间运行。 */
  workspaceId: id.optional(),
  /** 个人助理获准访问的项目工作空间；每个新会话仍须明确选择，不继承其他 Bot 权限。 */
  authorizedWorkspaceIds: stringList,
  preferredHarnessId: id.default('creaone-native'),
  providerId: z.string().max(256).default(''),
  modelId: z.string().max(256).default(''),
  modelSource: z.enum(['default', 'native', 'creaone']).default('default'),
  reasoning: z.enum(['auto', 'low', 'medium', 'high']).default('auto'),
  skillIds: stringList,
  collaborationMode: z.enum(['auto', 'single', 'parallel']).default('auto'),
  allowedHarnesses: stringList,
  maxConcurrency: z.number().int().min(1).max(16).default(1),
  permissionCap: permissionCapSchema.default('read_only'),
  autoCreateTaskCards: z.boolean().default(false),
  toolPolicyId: z.string().trim().max(128).default(''),
  timezone: ianaTimezone.default('UTC'),
  dailyTokenBudget: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
  dailyCallBudget: z.number().int().min(1).max(1_000_000).nullable().optional(),
  dailyDurationMsBudget: z.number().int().min(1).max(86_400_000).nullable().optional(),
  dailyCostBudgetUsd: z.number().min(0.0001).max(1_000_000).nullable().optional(),
  budgetExceededAction: z.enum(['block_new', 'pause_schedules', 'stop_active']).default('block_new'),
  enabled: z.boolean().default(true),
});
export const botProfileSchema = botProfileFields.superRefine((value, ctx) => {
  if (value.kind === 'project' && !value.workspaceId) {
    ctx.addIssue({ code: 'custom', path: ['workspaceId'], message: '项目专家必须绑定工作空间' });
  }
  if (value.kind === 'personal' && value.workspaceId && value.workspaceId !== 'personal') {
    ctx.addIssue({ code: 'custom', path: ['workspaceId'], message: '个人助理必须使用个人空间，项目访问请显式授权' });
  }
  if (value.kind === 'project' && value.authorizedWorkspaceIds.length > 0) {
    ctx.addIssue({ code: 'custom', path: ['authorizedWorkspaceIds'], message: '项目专家只能访问绑定的工作空间' });
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value.timezone }).format();
  } catch {
    ctx.addIssue({ code: 'custom', path: ['timezone'], message: '请输入有效的 IANA 时区' });
  }
});
export type CreateBotInput = z.input<typeof botProfileSchema>;
export const botProfilePatchSchema = z.object({
  kind: botKindSchema.optional(),
  name: text(128).optional(),
  avatar: z.string().trim().max(512).optional(),
  purpose: z.string().trim().max(2_000).optional(),
  workspaceId: id.optional(),
  authorizedWorkspaceIds: z.array(id).max(128).optional(),
  preferredHarnessId: id.optional(),
  providerId: z.string().max(256).optional(),
  modelId: z.string().max(256).optional(),
  modelSource: z.enum(['default', 'native', 'creaone']).optional(),
  reasoning: z.enum(['auto', 'low', 'medium', 'high']).optional(),
  skillIds: z.array(id).max(128).optional(),
  collaborationMode: z.enum(['auto', 'single', 'parallel']).optional(),
  allowedHarnesses: z.array(id).max(128).optional(),
  maxConcurrency: z.number().int().min(1).max(16).optional(),
  permissionCap: permissionCapSchema.optional(),
  autoCreateTaskCards: z.boolean().optional(),
  toolPolicyId: z.string().trim().max(128).optional(),
  timezone: ianaTimezone.optional(),
  dailyTokenBudget: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
  dailyCallBudget: z.number().int().min(1).max(1_000_000).nullable().optional(),
  dailyDurationMsBudget: z.number().int().min(1).max(86_400_000).nullable().optional(),
  dailyCostBudgetUsd: z.number().min(0.0001).max(1_000_000).nullable().optional(),
  budgetExceededAction: z.enum(['block_new', 'pause_schedules', 'stop_active']).optional(),
  enabled: z.boolean().optional(),
}).refine(
  value => Object.values(value).some(item => item !== undefined),
  '至少提供一个待更新字段',
);
export type UpdateBotInput = z.infer<typeof botProfilePatchSchema>;

export const botMemoryKindSchema = z.enum(['rule', 'fact', 'experience', 'ephemeral']);
export type BotMemoryKind = z.infer<typeof botMemoryKindSchema>;
export const botMemorySchema = z.object({
  workspaceId: id,
  kind: botMemoryKindSchema,
  title: text(256),
  content: text(32_000),
  verified: z.boolean().default(false),
  sourceSessionId: id.nullable().optional(),
  sourceTurnId: id.nullable().optional(),
  sourceTaskId: id.nullable().optional(),
  sourceCommit: z.string().trim().max(128).nullable().optional(),
  enabled: z.boolean().default(true),
  pinned: z.boolean().default(false),
  obsolete: z.boolean().default(false),
  archived: z.boolean().default(false),
});
export type CreateBotMemoryInput = z.input<typeof botMemorySchema>;
export const botMemoryPatchSchema = z.object({
  workspaceId: id.optional(),
  kind: botMemoryKindSchema.optional(),
  title: text(256).optional(),
  content: text(32_000).optional(),
  verified: z.boolean().optional(),
  sourceSessionId: id.nullable().optional(),
  sourceTurnId: id.nullable().optional(),
  sourceTaskId: id.nullable().optional(),
  sourceCommit: z.string().trim().max(128).nullable().optional(),
  enabled: z.boolean().optional(),
  pinned: z.boolean().optional(),
  obsolete: z.boolean().optional(),
  archived: z.boolean().optional(),
}).refine(
  value => Object.values(value).some(item => item !== undefined),
  '至少提供一个待更新字段',
);

export const scheduleRuleSchema = z.discriminatedUnion('scheduleType', [
  z.strictObject({ scheduleType: z.literal('daily'), time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u) }),
  z.strictObject({
    scheduleType: z.literal('weekdays'),
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u),
  }),
  z.strictObject({
    scheduleType: z.literal('weekly'),
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u),
    weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7).refine(
      values => new Set(values).size === values.length,
      '每周运行日不能重复',
    ),
  }),
  z.strictObject({ scheduleType: z.literal('once'), runAt: isoDate }),
  z.strictObject({
    scheduleType: z.literal('interval'),
    everyMinutes: z.number().int().min(1).max(525_600),
    startAt: isoDate.optional(),
  }),
]);
export type ScheduleRule = z.infer<typeof scheduleRuleSchema>;

function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(part => part.type === type)?.value ?? 0);
  return { year: value('year'), month: value('month'), day: value('day'),
    hour: value('hour'), minute: value('minute'), second: value('second') };
}

function offsetAt(date: Date, timeZone: string) {
  const value = zonedParts(date, timeZone);
  return Date.UTC(value.year, value.month - 1, value.day, value.hour, value.minute, value.second) -
    Math.floor(date.getTime() / 1000) * 1000;
}

function zonedDate(year: number, month: number, day: number, time: string, timeZone: string) {
  const [hour, minute] = time.split(':').map(Number);
  if (![year, month, day, hour, minute].every(Number.isInteger)
      || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new RangeError('无效的本地日期时间');
  }
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (month < 1 || month > 12 || calendar.getUTCFullYear() !== year
      || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    throw new RangeError('无效的本地日期');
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
  // 夏令时跳过的本地时间落在空档：顺延到跳转后的首个有效时刻，绝不回退到跳转前。
  const afterGap = candidates.find(candidate => {
    const resolved = localWall(candidate);
    return resolved > wall && resolved - wall <= 3 * 60 * 60_000;
  });
  if (afterGap) return afterGap;
  throw new RangeError('该时区无法解析此本地日期时间');
}

export function zonedDateTimeToIso(
  year: number, month: number, day: number, time: string, timeZone: string,
) {
  return zonedDate(year, month, day, time, timeZone).toISOString();
}

/** 判断两条调度规则在语义上是否等价（周几去重排序后比较，时间按绝对毫秒比较）。 */
export function isSameScheduleRule(left: ScheduleRule, right: ScheduleRule): boolean {
  if (left.scheduleType !== right.scheduleType) return false;
  switch (left.scheduleType) {
    case 'daily':
    case 'weekdays':
      return left.time === (right as typeof left).time;
    case 'weekly': {
      const other = right as typeof left;
      if (left.time !== other.time) return false;
      const a = [...new Set(left.weekdays)].sort((x, y) => x - y);
      const b = [...new Set(other.weekdays)].sort((x, y) => x - y);
      return a.length === b.length && a.every((day, idx) => day === b[idx]);
    }
    case 'once':
      return Date.parse(left.runAt) === Date.parse((right as typeof left).runAt);
    case 'interval': {
      const other = right as typeof left;
      if (left.everyMinutes !== other.everyMinutes) return false;
      const leftStart = left.startAt ? Date.parse(left.startAt) : null;
      const rightStart = other.startAt ? Date.parse(other.startAt) : null;
      return leftStart === rightStart;
    }
  }
}

/**
 * 更新定时计划时决定新的 nextDueAt：
 * 仅修改文案、通知等非调度字段且计划仍保持启用时，保留原定触发锚点，不因保存时刻推迟计划。
 */
export function resolveUpdatedScheduleNextDue(
  current: Pick<BotSchedule, 'enabled' | 'timezone' | 'normalizedRule' | 'nextDueAt'>,
  next: { enabled: boolean; timezone: string; rule: ScheduleRule },
  nowDate: Date,
): string | null {
  if (!next.enabled) return null;
  if (
    current.enabled
    && current.nextDueAt
    && current.timezone === next.timezone
    && isSameScheduleRule(current.normalizedRule, next.rule)
  ) {
    return current.nextDueAt;
  }
  return nextScheduleDue(next.rule, next.timezone, nowDate);
}

const CURSOR_PREFIX = 'v1:';

/** 将时间与记录 ID 编码为版本化复合分页游标，避免同毫秒记录漏项或重复。 */
export function encodeProjectControlCursor(timestamp: string, idValue: string): string {
  const payload = Buffer.from(JSON.stringify([timestamp, idValue]), 'utf8').toString('base64url');
  return `${CURSOR_PREFIX}${payload}`;
}

/**
 * 解码版本化复合游标：
 * - 非法 `v1:` 游标抛错，供上层返回 40001；
 * - 旧版非 `v1:` 纯时间游标无法还原 ID，返回 null 让旧列表安全回退首屏。
 */
export function decodeProjectControlCursor(before: string): { timestamp: string; id: string } | null {
  if (!before.startsWith(CURSOR_PREFIX)) return null;
  const raw = before.slice(CURSOR_PREFIX.length);
  if (!raw) throw new Error('无效的分页游标');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new Error('无效的分页游标');
  }
  if (
    !Array.isArray(parsed)
    || parsed.length !== 2
    || typeof parsed[0] !== 'string'
    || typeof parsed[1] !== 'string'
    || !parsed[0]
    || !parsed[1]
  ) {
    throw new Error('无效的分页游标');
  }
  return { timestamp: parsed[0], id: parsed[1] };
}

const uniqueById = <T extends { id: string }>(items: T[]) =>
  new Set(items.map(item => item.id)).size === items.length;

/** 计算下一次计划时间；日历计划按 IANA 时区解释，间隔与一次性计划按绝对时间计算。 */
export function nextScheduleDue(rule: ScheduleRule, timeZone: string, after: Date): string | null {
  if (rule.scheduleType === 'once') {
    return Date.parse(rule.runAt) > after.getTime() ? new Date(rule.runAt).toISOString() : null;
  }
  if (rule.scheduleType === 'interval') {
    const intervalMs = rule.everyMinutes * 60_000;
    const start = rule.startAt ? Date.parse(rule.startAt) : after.getTime() + intervalMs;
    if (!Number.isFinite(start)) throw new Error('无效的间隔计划起始时间');
    if (start > after.getTime()) return new Date(start).toISOString();
    return new Date(start + Math.floor((after.getTime() - start) / intervalMs + 1) * intervalMs).toISOString();
  }
  const base = zonedParts(after, timeZone);
  for (let offset = 0; offset <= 10; offset += 1) {
    const date = new Date(Date.UTC(base.year, base.month - 1, base.day + offset));
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const weekday = date.getUTCDay();
    const allowed = rule.scheduleType === 'daily'
      || (rule.scheduleType === 'weekdays' && weekday >= 1 && weekday <= 5)
      || (rule.scheduleType === 'weekly' && rule.weekdays.includes(weekday));
    if (!allowed) continue;
    const candidate = zonedDate(year, month, day, rule.time, timeZone);
    if (candidate.getTime() > after.getTime()) return candidate.toISOString();
  }
  throw new Error('无法计算下一次计划时间');
}
export const botScheduleSchema = z.object({
  jobKind: jobKindSchema.default('general'),
  enabled: z.boolean().default(false),
  prompt: text(100_000),
  template: z.string().trim().max(100_000).default(''),
  targetRef: z.string().trim().max(256).default(''),
  fetchBeforeRun: z.boolean().default(false),
  /** 个人助理可为单条计划显式选择已授权的项目工作空间；缺省沿用 Bot 主空间。 */
  workspaceId: id.optional(),
  deliveryMode: z.enum(['origin_chat', 'run_record']).default('run_record'),
  /** 原始 Bot 对话 ID；只允许绑定到该 Bot，避免计划结果投递到其他身份或工作空间。 */
  originSessionId: id.nullable().optional(),
  notifyPolicy: z.enum(['always', 'on_anomaly']).default('always'),
  timezone: ianaTimezone,
  catchUpPolicy: z.enum(['latest', 'skip']).default('latest'),
  rule: scheduleRuleSchema,
}).superRefine((value, ctx) => {
  if (value.enabled && value.jobKind === 'incremental_review' && !value.targetRef) {
    ctx.addIssue({ code: 'custom', path: ['targetRef'], message: '增量审查必须指定目标分支' });
  }
  if (value.deliveryMode === 'origin_chat' && !value.originSessionId) {
    ctx.addIssue({ code: 'custom', path: ['originSessionId'], message: '投递到原对话时必须指定该 Bot 的会话' });
  }
});
export type BotScheduleInput = z.input<typeof botScheduleSchema>;
export const botSchedulePatchSchema = z.object({
  enabled: z.boolean().optional(),
  prompt: text(100_000).optional(),
  template: z.string().trim().max(100_000).optional(),
  targetRef: z.string().trim().max(256).optional(),
  fetchBeforeRun: z.boolean().optional(),
  workspaceId: id.optional(),
  deliveryMode: z.enum(['origin_chat', 'run_record']).optional(),
  originSessionId: id.nullable().optional(),
  notifyPolicy: z.enum(['always', 'on_anomaly']).optional(),
  timezone: ianaTimezone.optional(),
  catchUpPolicy: z.enum(['latest', 'skip']).optional(),
  jobKind: jobKindSchema.optional(),
  rule: scheduleRuleSchema.optional(),
  /** 重写基准：将 last_successful_cursor 显式置回 NULL，下次增量审查重新建立基准。 */
  resetCursor: z.boolean().optional(),
}).refine(value => Object.values(value).some(item => item !== undefined), '至少提供一个待更新字段');

export const projectTaskCreateSchema = z.object({
  workspaceId: id,
  title: text(256),
  description: z.string().trim().max(100_000).default(''),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  dueAt: isoDate.optional(),
  acceptanceCriteria: z.array(acceptanceCriterionSchema).max(100)
    .refine(uniqueById, '验收条件编号不能重复').default([]),
  sourceKind: z.string().trim().max(64).default('manual'),
  sourceRef: z.string().trim().max(512).default(''),
  parentId: id.nullable().optional(),
  dedupeKey: z.string().trim().max(512).optional(),
  assigneeKind: z.enum(['none', 'agent', 'bot']).default('none'),
  assigneeId: z.string().trim().max(256).nullable().optional(),
  linkedSessionId: id.nullable().optional(),
  harnessId: z.string().trim().max(128).optional(),
  modelId: z.string().trim().max(256).optional(),
  providerId: z.string().trim().max(256).optional(),
  modelSource: z.enum(['default', 'native', 'creaone']).optional(),
  reasoning: z.enum(['auto', 'low', 'medium', 'high']).optional(),
});
export type CreateProjectTaskInput = z.input<typeof projectTaskCreateSchema>;
export const projectTaskPatchSchema = z.object({
  title: text(256).optional(),
  description: z.string().trim().max(100_000).optional(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
  dueAt: isoDate.nullable().optional(),
  acceptanceCriteria: z.array(acceptanceCriterionSchema).max(100)
    .refine(uniqueById, '验收条件编号不能重复').optional(),
}).refine(value => Object.values(value).some(item => item !== undefined), '至少提供一个待更新字段');

const requestFields = {
  requestId: id,
  expectedRevision: z.number().int().positive(),
};
export const projectTaskStartSchema = z.object(requestFields);
export const projectTaskAssignSchema = z.object({
  ...requestFields,
  assigneeKind: z.enum(['agent', 'bot']),
  assigneeId: z.string().trim().max(256).nullable().default(null),
  linkedSessionId: id.nullable().optional(),
  harnessId: z.string().trim().max(128).optional(),
  modelId: z.string().trim().max(256).optional(),
  providerId: z.string().trim().max(256).optional(),
  modelSource: z.enum(['default', 'native', 'creaone']).optional(),
  reasoning: z.enum(['auto', 'low', 'medium', 'high']).optional(),
});
export type AssignProjectTaskInput = z.input<typeof projectTaskAssignSchema>;
export const projectTaskReassignSchema = projectTaskAssignSchema.extend({
  stopTimeoutMs: z.number().int().min(100).max(120_000).default(15_000),
});
export const projectTaskVerifySchema = z.object({
  ...requestFields,
  targetSha: z.string().trim().regex(/^[a-f0-9]{7,64}$/iu).optional(),
  targetRef: z.string().trim().max(256).optional(),
  assigneeKind: z.enum(['agent', 'bot']).optional(),
  assigneeId: z.string().trim().max(256).nullable().optional(),
  linkedSessionId: id.nullable().optional(),
});
export const projectTaskReworkSchema = z.object({
  ...requestFields,
  reason: text(4_000),
});
export const projectTaskCancelSchema = z.object({
  ...requestFields,
  reason: z.string().trim().max(4_000).default('用户取消'),
});
export const projectTaskArchiveSchema = z.object({
  expectedRevision: z.number().int().positive(),
});
export const botArchiveSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
});
export const projectTaskAcceptSchema = z.object({
  ...requestFields,
  resolutions: z.array(z.object({
    id,
    status: z.enum(['verified', 'waived']),
    evidenceRefs: z.array(text(2_048)).max(64).default([]),
    waivedReason: text(2_000).optional(),
    waivedBy: text(256).optional(),
  })).max(100).refine(uniqueById, '验收决议编号不能重复').default([]),
});
export type AcceptProjectTaskInput = z.input<typeof projectTaskAcceptSchema>;

export const projectTaskEventKindSchema = z.enum([
  'created', 'assigned', 'started', 'queued', 'approval', 'progress', 'verification', 'rework', 'completed', 'failed',
  'cancelled', 'reassigned', 'comment',
]);
export type ProjectTaskEventKind = z.infer<typeof projectTaskEventKindSchema>;

export interface BotProfile {
  id: string;
  kind: BotKind;
  name: string;
  avatar: string;
  purpose: string;
  workspaceId: string;
  workspaceName?: string;
  authorizedWorkspaceIds: string[];
  preferredHarnessId: string;
  providerId: string;
  modelId: string;
  modelSource: 'default' | 'native' | 'creaone';
  reasoning: 'auto' | 'low' | 'medium' | 'high';
  skillIds: string[];
  collaborationMode: 'auto' | 'single' | 'parallel';
  allowedHarnesses: string[];
  maxConcurrency: number;
  permissionCap: PermissionCap;
  autoCreateTaskCards: boolean;
  toolPolicyId: string;
  timezone: string;
  dailyTokenBudget?: number;
  dailyCallBudget?: number;
  dailyDurationMsBudget?: number;
  dailyCostBudgetUsd?: number;
  budgetExceededAction: 'block_new' | 'pause_schedules' | 'stop_active';
  enabled: boolean;
  revision: number;
  homeSessionId?: string;
  scheduleState: 'none' | 'enabled' | 'paused';
  activeRunCount: number;
  /** 只读投影：已有会话/记忆或活跃执行时，工作空间不可再修改。 */
  workspaceLocked?: boolean;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
}

export interface BotSessionBinding {
  botId: string;
  sessionId: string;
  kind: BotSessionKind;
  workspaceId: string;
  profileRevision: number;
  createdAt: string;
}

export interface BotMemory {
  id: string;
  botId: string;
  workspaceId: string;
  kind: BotMemoryKind;
  title: string;
  content: string;
  verified: boolean;
  sourceSessionId?: string | null;
  sourceTurnId?: string | null;
  sourceTaskId?: string | null;
  sourceCommit?: string | null;
  enabled: boolean;
  pinned: boolean;
  obsolete: boolean;
  archivedAt?: string | null;
  lastUsedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryBudgetBucket {
  used: number;
  cap: number;
}

/** 记忆注入预算快照：used 为按后端实际裁剪规则注入后的字节数，经验桶 cap 是动态剩余额度。 */
export interface MemoryBudgetSnapshot {
  totalBudget: number;
  totalUsed: number;
  headerBytes: number;
  buckets: {
    user: MemoryBudgetBucket;
    project: MemoryBudgetBucket;
    botRule: MemoryBudgetBucket;
    botExperience: MemoryBudgetBucket;
  };
}

export interface BotSchedule {
  id: string;
  botId: string;
  jobKind: JobKind;
  enabled: boolean;
  prompt: string;
  template: string;
  targetRef: string;
  fetchBeforeRun: boolean;
  workspaceId: string;
  deliveryMode: 'origin_chat' | 'run_record';
  originSessionId: string | null;
  notifyPolicy: 'always' | 'on_anomaly';
  timezone: string;
  catchUpPolicy: 'latest' | 'skip';
  normalizedRule: ScheduleRule;
  nextDueAt: string | null;
  lastSuccessfulCursor: string | null;
  /** 重置游标时递增；旧运行只能在同一代次内推进游标。 */
  cursorGeneration: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ExecutionRun {
  id: string;
  taskId: string | null;
  botId: string | null;
  scheduleId: string | null;
  scheduledFor: string | null;
  trigger: ExecutionTrigger;
  jobKind: JobKind;
  idempotencyKey: string;
  assignmentRevision: number;
  configSnapshot: Record<string, unknown>;
  workspaceId: string;
  sessionId: string | null;
  turnId: string | null;
  queueItemId?: string | null;
  stopRequestedAt?: string | null;
  workflowRunId: string | null;
  dagRunId: string | null;
  worktreeId: string | null;
  worktreePath: string | null;
  worktreeEphemeral: boolean;
  baseSha: string | null;
  targetSha: string | null;
  updatesScheduleCursor: boolean;
  /** 创建 Run 时冻结的计划目标与游标代次，用于终态写回时拒绝过期计划。 */
  scheduleTargetRef?: string | null;
  scheduleCursorGeneration?: number;
  status: ExecutionRunStatus;
  reason: string | null;
  evidenceRefs: string[];
  notifyState: 'pending' | 'notified' | 'silent' | 'failed';
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectTask {
  id: string;
  workspaceId: string;
  workspaceName?: string;
  title: string;
  description: string;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  dueAt: string | null;
  status: ProjectTaskStatus;
  assigneeKind: 'none' | 'agent' | 'bot';
  assigneeId: string | null;
  assigneeName?: string | null;
  activeRunId: string | null;
  linkedSessionId: string | null;
  acceptanceCriteria: AcceptanceCriterion[];
  sourceKind: string;
  sourceRef: string;
  parentId: string | null;
  dedupeKey: string | null;
  hasWaivers: boolean;
  revision: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  runs?: ExecutionRun[];
  events?: ProjectTaskEvent[];
}

export interface ProjectTaskEvent {
  id: string;
  taskId: string;
  kind: ProjectTaskEventKind;
  message: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ExecutionOutboxItem {
  id: string;
  runId: string;
  requestId: string;
  kind: 'execution' | 'schedule_notification';
  payload: Record<string, unknown>;
  state: 'pending' | 'dispatching' | 'dispatched' | 'failed' | 'ambiguous';
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
  receipt: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface BotTemplate {
  id: 'personal-assistant' | 'code-reviewer' | 'project-guardian' | 'office-assistant';
  name: string;
  kind: BotKind;
  purpose: string;
  recommendedSkills: string[];
}

/** 模板只提供职责文案与建议 Skill，不携带引擎授权、项目授权或权限提升。 */
export const BOT_TEMPLATES: readonly BotTemplate[] = [
  {
    id: 'personal-assistant',
    name: '个人助理',
    kind: 'personal',
    purpose: '处理个人偏好、提醒、办公与通用任务；访问项目前由用户明确选择工作空间与范围。',
    recommendedSkills: [],
  },
  {
    id: 'code-reviewer',
    name: '代码审查',
    kind: 'project',
    purpose: '在指定项目中做只读代码审查，提供带文件与行号证据的结论，不直接修改代码。',
    recommendedSkills: ['review-triage-kit'],
  },
  {
    id: 'project-guardian',
    name: '项目守护',
    kind: 'project',
    purpose: '持续检查项目变更、任务与验收状态，只在明确授权范围内分派与汇报。',
    recommendedSkills: ['review-triage-kit'],
  },
  {
    id: 'office-assistant',
    name: '办公助手',
    kind: 'personal',
    purpose: '整理文档、表格与日常办公资料，保留来源与修改记录，不自动获得项目访问权限。',
    recommendedSkills: ['office-suite'],
  },
] as const;

export const botConsultSchema = z.object({
  question: text(20_000),
  callerBotId: id.optional(),
  sourceSessionId: id.optional(),
  workspaceId: id.optional(),
  timeoutMs: z.number().int().min(1_000).max(20_000).default(20_000),
  maxOutputTokens: z.number().int().min(64).max(512).default(256),
});
export type BotConsultInput = z.input<typeof botConsultSchema>;

export interface BotConsultation {
  id: string;
  botId: string;
  callerBotId: string | null;
  sourceSessionId: string | null;
  workspaceId: string;
  question: string;
  answer: string | null;
  providerId: string;
  modelId: string;
  status: 'running' | 'succeeded' | 'failed' | 'timed_out';
  error: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number;
  createdAt: string;
}

export const botDelegateSchema = projectTaskCreateSchema.pick({
  workspaceId: true,
  title: true,
  description: true,
  priority: true,
  dueAt: true,
  acceptanceCriteria: true,
}).extend({
  callerBotId: id,
  sourceSessionId: id.optional(),
  sourceTaskId: id.optional(),
  dedupeKey: z.string().trim().max(512).optional(),
  /** 只有调用方已经获得用户明确授权时才可立即启动；默认只创建任务卡等待宿主确认。 */
  start: z.boolean().default(false),
});
export type BotDelegateInput = z.input<typeof botDelegateSchema>;

export interface BotUsageSummary {
  botId: string;
  day: string;
  timezone: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  cost: {
    amountUsd: number | null;
    status: 'known' | 'unknown';
    unknownRecords: number;
  };
  budgets: {
    tokens: { used: number; limit: number | null; exceeded: boolean };
    calls: { used: number; limit: number | null; exceeded: boolean };
    durationMs: { used: number; limit: number | null; exceeded: boolean };
    costUsd: { used: number | null; limit: number | null; exceeded: boolean | null };
  };
  exceeded: boolean;
  action: BotProfile['budgetExceededAction'];
}

export interface BotMemorySuggestion {
  kind: 'duplicate' | 'obsolete' | 'stale_unverified';
  memoryIds: string[];
  reason: string;
  action: 'review_merge' | 'review_archive' | 'review_verify';
}

export const botScheduleDraftRequestSchema = z.object({
  text: text(100_000),
  timezone: text(80).optional(),
  now: isoDate.optional(),
  originSessionId: id.optional(),
  workspaceId: id.optional(),
});
export type BotScheduleDraftRequest = z.input<typeof botScheduleDraftRequestSchema>;

export interface BotScheduleDraft {
  input: BotScheduleInput;
  preview: {
    nextDueAt: string | null;
    timezone: string;
    task: string;
    destination: '原始 Bot 对话' | '独立运行记录';
    reportPolicy: '每次汇报' | '仅异常通知';
    authorization: string;
    confirmationRequired: true;
  };
}
