import { z } from 'zod';

const id = z.string().trim().min(1).max(256);
const text = (max: number) => z.string().trim().min(1).max(max);
const isoDate = z.string().datetime({ offset: true });
const stringList = z.array(id).max(128).default([]);

/** 全局 SSE 轻量通知：仅带实体标识与动作，前端据此做防抖局部刷新，不携带配置正文。 */
export interface ProjectControlUpdatedPayload {
  entity: 'bot' | 'schedule' | 'memory' | 'task' | 'run';
  action: 'created' | 'updated' | 'archived' | 'deleted' | 'status_changed';
  id: string;
  workspaceId?: string;
  botId?: string;
  taskId?: string;
  at: string;
}

export const permissionCapSchema = z.enum(['read_only', 'standard']);
export type PermissionCap = z.infer<typeof permissionCapSchema>;

export const jobKindSchema = z.enum(['incremental_review', 'regression', 'weekly_report', 'general']);
export type JobKind = z.infer<typeof jobKindSchema>;

export const executionTriggerSchema = z.enum(['chat', 'task', 'manual', 'scheduled', 'review']);
export type ExecutionTrigger = z.infer<typeof executionTriggerSchema>;

export const botSessionKindSchema = z.enum(['home', 'task', 'run', 'extra']);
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

export const botProfileSchema = z.object({
  name: text(128),
  avatar: z.string().trim().max(512).optional(),
  purpose: z.string().trim().max(2_000).default(''),
  workspaceId: id,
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
  enabled: z.boolean().default(true),
});
export type CreateBotInput = z.input<typeof botProfileSchema>;
export const botProfilePatchSchema = botProfileSchema.partial().refine(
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
});
export type CreateBotMemoryInput = z.input<typeof botMemorySchema>;
export const botMemoryPatchSchema = botMemorySchema.partial().refine(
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
  const wall = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let candidate = wall - offsetAt(new Date(wall), timeZone);
  candidate = wall - offsetAt(new Date(candidate), timeZone);
  return new Date(candidate);
}

/** 计算 IANA 时区下的下一次本地计划时间；不依赖服务器本地时区。 */
export function nextScheduleDue(rule: ScheduleRule, timeZone: string, after: Date): string {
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
  timezone: text(80).refine(value => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
      return true;
    } catch {
      return false;
    }
  }, '请输入有效的 IANA 时区'),
  catchUpPolicy: z.enum(['latest', 'skip']).default('latest'),
  rule: scheduleRuleSchema,
}).superRefine((value, ctx) => {
  if (value.enabled && value.jobKind === 'incremental_review' && !value.targetRef) {
    ctx.addIssue({ code: 'custom', path: ['targetRef'], message: '增量审查必须指定目标分支' });
  }
});
export type BotScheduleInput = z.input<typeof botScheduleSchema>;
export const botSchedulePatchSchema = z.object({
  enabled: z.boolean().optional(),
  prompt: text(100_000).optional(),
  template: z.string().trim().max(100_000).optional(),
  targetRef: z.string().trim().max(256).optional(),
  fetchBeforeRun: z.boolean().optional(),
  timezone: text(80).optional(),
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
  acceptanceCriteria: z.array(acceptanceCriterionSchema).max(100).default([]),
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
  acceptanceCriteria: z.array(acceptanceCriterionSchema).max(100).optional(),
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
  })).max(100).default([]),
});
export type AcceptProjectTaskInput = z.input<typeof projectTaskAcceptSchema>;

export const projectTaskEventKindSchema = z.enum([
  'created', 'assigned', 'started', 'queued', 'approval', 'progress', 'verification', 'rework', 'completed', 'failed',
  'cancelled', 'reassigned', 'comment',
]);
export type ProjectTaskEventKind = z.infer<typeof projectTaskEventKindSchema>;

export interface BotProfile {
  id: string;
  name: string;
  avatar: string;
  purpose: string;
  workspaceId: string;
  workspaceName?: string;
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
  notifyState: 'pending' | 'notified' | 'silent';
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
  payload: Record<string, unknown>;
  state: 'pending' | 'dispatching' | 'dispatched' | 'failed' | 'ambiguous';
  attempts: number;
  lastError: string | null;
  receipt: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}
