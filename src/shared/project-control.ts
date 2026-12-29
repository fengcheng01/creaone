import { z } from 'zod';

const id = z.string().trim().min(1).max(256);
const text = (max: number) => z.string().trim().min(1).max(max);
const isoDate = z.string().datetime({ offset: true });

/** 全局 SSE 轻量通知：仅带实体标识与动作，前端据此做防抖局部刷新，不携带配置正文。 */
export interface ProjectControlUpdatedPayload {
  entity: 'task' | 'run';
  action: 'created' | 'updated' | 'archived' | 'deleted' | 'status_changed';
  id: string;
  workspaceId?: string;
  taskId?: string;
  revision?: number;
  at: string;
}

export const permissionCapSchema = z.enum(['read_only', 'standard']);
export type PermissionCap = z.infer<typeof permissionCapSchema>;

export const jobKindSchema = z.enum(['incremental_review', 'regression', 'weekly_report', 'general', 'watch_trigger']);
export type JobKind = z.infer<typeof jobKindSchema>;

export const executionTriggerSchema = z.enum(['chat', 'task', 'manual', 'review', 'assistant', 'watch']);
export type ExecutionTrigger = z.infer<typeof executionTriggerSchema>;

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

/** 调度规则 Schema（供 V2.1 个人助手条件守望与周期计划复用）。 */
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
  return {
    year: value('year'), month: value('month'), day: value('day'),
    hour: value('hour'), minute: value('minute'), second: value('second'),
  };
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

const CURSOR_PREFIX = 'v1:';

/** 将时间与记录 ID 编码为版本化复合分页游标，避免同毫秒记录漏项或重复。 */
export function encodeProjectControlCursor(timestamp: string, idValue: string): string {
  const payload = Buffer.from(JSON.stringify([timestamp, idValue]), 'utf8').toString('base64url');
  return `${CURSOR_PREFIX}${payload}`;
}

/** 解码版本化复合游标。 */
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
  assigneeKind: z.enum(['none', 'agent']).default('none'),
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
  assigneeKind: z.enum(['agent']),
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
  assigneeKind: z.enum(['agent']).optional(),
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

export interface ExecutionRun {
  id: string;
  taskId: string | null;
  watchId: string | null;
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
  worktreeBranch?: string | null;
  worktreeBaseTree?: string | null;
  worktreeRepoId?: string | null;
  worktreeInstanceId?: string | null;
  worktreeEphemeral: boolean;
  baseSha: string | null;
  targetSha: string | null;
  updatesScheduleCursor: boolean;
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
  assigneeKind: 'none' | 'agent';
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
  kind: 'execution' | 'notification';
  payload: Record<string, unknown>;
  state: 'pending' | 'dispatching' | 'dispatched' | 'failed' | 'ambiguous' | 'cancelled';
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
  receipt: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** 记忆注入预算快照类型（供前端兼容与预算组件展示）。 */
export interface MemoryBudgetBucket {
  used: number;
  cap: number;
}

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
