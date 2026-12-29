import { z } from 'zod';
import { scheduleRuleSchema, type ScheduleRule } from './project-control.ts';

/** 个人助手全局唯一单例标识。 */
export const ASSISTANT_PROFILE_ID = 'default' as const;

/** 权限上限枚举：只读保护或标准审批。 */
export const assistantPermissionCapSchema = z.enum(['read_only', 'standard']);
export type AssistantPermissionCap = z.infer<typeof assistantPermissionCapSchema>;

/** 预算超限处理策略：阻止所有新任务，或仅暂停主动守望与记忆整理。 */
export const assistantBudgetActionSchema = z.enum(['block_new', 'pause_proactive']);
export type AssistantBudgetAction = z.infer<typeof assistantBudgetActionSchema>;

/** 话题类型：home 为长期主对话（全局唯一），extra 为独立话题。 */
export const assistantTopicKindSchema = z.enum(['home', 'extra']);
export type AssistantTopicKind = z.infer<typeof assistantTopicKindSchema>;

/** 记忆类别：规则、事实、项目经验。 */
export const assistantMemoryKindSchema = z.enum(['rule', 'fact', 'experience']);
export type AssistantMemoryKind = z.infer<typeof assistantMemoryKindSchema>;

/** 守望/计划类型：条件守望或周期检查。 */
export const assistantWatchKindSchema = z.enum(['watch', 'periodic']);
export type AssistantWatchKind = z.infer<typeof assistantWatchKindSchema>;

/** 停止策略：手动暂停、命中一次即停、到期自动停止。 */
export const assistantStopPolicySchema = z.enum(['manual', 'once_on_trigger', 'until_at']);
export type AssistantStopPolicy = z.infer<typeof assistantStopPolicySchema>;

/** 检查模式：极简无历史只读探针，或完整上下文轮次。 */
export const assistantCheckModeSchema = z.enum(['lightweight_probe', 'full_turn']);
export type AssistantCheckMode = z.infer<typeof assistantCheckModeSchema>;

/** 通知策略：始终汇报或仅异常/命中时汇报。 */
export const assistantNotifyPolicySchema = z.enum(['always', 'on_anomaly']);
export type AssistantNotifyPolicy = z.infer<typeof assistantNotifyPolicySchema>;

/** 草案类型与状态枚举。 */
export const assistantDraftKindSchema = z.enum(['watch', 'periodic', 'project_task']);
export type AssistantDraftKind = z.infer<typeof assistantDraftKindSchema>;

export const assistantDraftStatusSchema = z.enum(['pending', 'confirmed', 'cancelled', 'expired']);
export type AssistantDraftStatus = z.infer<typeof assistantDraftStatusSchema>;

/** 引擎配置引用（用于话题临时覆盖与待生效切换）。 */
export const assistantEngineSpecSchema = z.object({
  harnessId: z.string().trim().min(1).max(120),
  providerId: z.string().trim().max(120).default(''),
  modelId: z.string().trim().max(200).default(''),
  modelSource: z.enum(['default', 'native', 'creaone']).default('default'),
});
export type AssistantEngineSpec = z.infer<typeof assistantEngineSpecSchema>;

/** 个人助手配置更新入参（带 CAS 乐观锁）。 */
export const assistantProfilePatchSchema = z.object({
  expectedRevision: z.number().int().min(1).optional(),
  name: z.string().trim().min(1).max(60).optional(),
  avatar: z.string().trim().max(200).optional(),
  stylePrompt: z.string().trim().max(2000).optional(),
  defaultHarnessId: z.string().trim().min(1).max(120).optional(),
  defaultProviderId: z.string().trim().max(120).optional(),
  defaultModelId: z.string().trim().max(200).optional(),
  defaultModelSource: z.enum(['default', 'native', 'creaone']).optional(),
  defaultReasoning: z.enum(['auto', 'low', 'medium', 'high']).optional(),
  permissionCap: assistantPermissionCapSchema.optional(),
  authorizedWorkspaceIds: z.array(z.string().trim().min(1).max(256)).max(100).optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  dailyTokenBudget: z.number().int().min(1000).nullable().optional(),
  dailyCallBudget: z.number().int().min(1).nullable().optional(),
  dailyDurationMsBudget: z.number().int().min(1000).nullable().optional(),
  dailyCostBudgetUsd: z.number().min(0.01).nullable().optional(),
  budgetExceededAction: assistantBudgetActionSchema.optional(),
  proactiveDailyCap: z.number().int().min(0).max(500).optional(),
  memoryUpkeepDailyCap: z.number().int().min(0).max(100).optional(),
  ambientMemoryEnabled: z.boolean().optional(),
  proactiveEnabled: z.boolean().optional(),
  memoryUpkeepEnabled: z.boolean().optional(),
});
export type AssistantProfilePatch = z.infer<typeof assistantProfilePatchSchema>;

/** 新建话题入参。 */
export const assistantTopicCreateSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  workspaceId: z.string().trim().min(1).max(256).nullable().optional(),
});
export type AssistantTopicCreate = z.infer<typeof assistantTopicCreateSchema>;

/** 切换话题引擎入参（区分本话题待生效队列与立即覆盖）。 */
export const assistantTopicEnginePatchSchema = z.object({
  scope: z.enum(['topic', 'default']).default('topic'),
  engine: assistantEngineSpecSchema,
});
export type AssistantTopicEnginePatch = z.infer<typeof assistantTopicEnginePatchSchema>;

/** 创建记忆入参。 */
export const assistantMemoryCreateSchema = z.object({
  kind: assistantMemoryKindSchema,
  scope: z.string().trim().min(1).max(256).default('personal'),
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(20_000),
  pinned: z.boolean().default(false),
  sourceTopicId: z.string().trim().min(1).max(256).nullable().optional(),
  sourceTurnId: z.string().trim().min(1).max(256).nullable().optional(),
  confidence: z.number().min(0).max(1).default(1),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
});
export type AssistantMemoryCreate = z.infer<typeof assistantMemoryCreateSchema>;

/** 更新记忆入参（强制 expectedRevision CAS）。 */
export const assistantMemoryPatchSchema = z.object({
  expectedRevision: z.number().int().min(1),
  kind: assistantMemoryKindSchema.optional(),
  scope: z.string().trim().min(1).max(256).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  content: z.string().trim().min(1).max(20_000).optional(),
  pinned: z.boolean().optional(),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
});
export type AssistantMemoryPatch = z.infer<typeof assistantMemoryPatchSchema>;

/** 创建守望/周期计划入参（直接执行路径同样强制幂等键）。 */
export const assistantWatchCreateSchema = z.object({
  kind: assistantWatchKindSchema.default('watch'),
  title: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(20_000),
  workspaceId: z.string().trim().min(1).max(256).nullable().optional(),
  originTopicId: z.string().trim().min(1).max(256).nullable().optional(),
  rule: scheduleRuleSchema,
  timezone: z.string().trim().min(1).max(80).default('Asia/Shanghai'),
  stopPolicy: assistantStopPolicySchema.default('manual'),
  watchCondition: z.record(z.string(), z.unknown()).default({}),
  checkMode: assistantCheckModeSchema.default('lightweight_probe'),
  notifyPolicy: assistantNotifyPolicySchema.default('on_anomaly'),
  catchUpPolicy: z.enum(['skip', 'latest']).default('latest'),
  enabled: z.boolean().default(true),
  idempotencyKey: z.string().trim().min(1).max(256).optional(),
});
export type AssistantWatchCreate = z.infer<typeof assistantWatchCreateSchema>;

/** 更新守望/周期计划入参。 */
export const assistantWatchPatchSchema = z.object({
  expectedRevision: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  prompt: z.string().trim().min(1).max(20_000).optional(),
  workspaceId: z.string().trim().min(1).max(256).nullable().optional(),
  rule: scheduleRuleSchema.optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  stopPolicy: assistantStopPolicySchema.optional(),
  watchCondition: z.record(z.string(), z.unknown()).optional(),
  checkMode: assistantCheckModeSchema.optional(),
  notifyPolicy: assistantNotifyPolicySchema.optional(),
  catchUpPolicy: z.enum(['skip', 'latest']).optional(),
  enabled: z.boolean().optional(),
});
export type AssistantWatchPatch = z.infer<typeof assistantWatchPatchSchema>;

/** 创建持久化待确认草案入参。 */
export const assistantDraftCreateSchema = z.object({
  topicId: z.string().trim().min(1).max(256).nullable().optional(),
  originMessageId: z.string().trim().min(1).max(256).nullable().optional(),
  workspaceId: z.string().trim().min(1).max(256).nullable().optional(),
  draftKind: assistantDraftKindSchema,
  title: z.string().trim().min(1).max(256),
  summary: z.string().trim().max(2000).default(''),
  payload: z.record(z.string(), z.unknown()).default({}),
  idempotencyKey: z.string().trim().min(1).max(256),
  expiresAt: z.string().datetime({ offset: true }).optional(),
});
export type AssistantDraftCreate = z.infer<typeof assistantDraftCreateSchema>;

/** 确认持久化草案入参（支持显式选择目标项目，带 CAS 版本）。 */
export const assistantDraftConfirmSchema = z.object({
  expectedRevision: z.number().int().min(1).optional(),
  workspaceId: z.string().trim().min(1).max(256).nullable().optional(),
  payloadOverride: z.record(z.string(), z.unknown()).optional(),
});
export type AssistantDraftConfirm = z.infer<typeof assistantDraftConfirmSchema>;

/** 取消草案入参。 */
export const assistantDraftCancelSchema = z.object({
  expectedRevision: z.number().int().min(1).optional(),
});

/** 直接创建项目任务入参（必须显式指定目标项目，严禁盲猜）。 */
export const assistantProjectTaskCreateSchema = z.object({
  workspaceId: z.string().trim().min(1).max(256),
  topicId: z.string().trim().min(1).max(256).nullable().optional(),
  title: z.string().trim().min(1).max(256),
  description: z.string().trim().max(50_000).default(''),
  idempotencyKey: z.string().trim().min(1).max(256),
  autoStart: z.boolean().default(true),
  harnessId: z.string().trim().min(1).max(128).optional(),
  providerId: z.string().trim().max(256).optional(),
  modelId: z.string().trim().max(256).optional(),
  modelSource: z.enum(['default', 'native', 'creaone']).optional(),
  reasoning: z.enum(['auto', 'low', 'medium', 'high']).optional(),
});
export type AssistantProjectTaskCreate = z.infer<typeof assistantProjectTaskCreateSchema>;

/** 个人助手配置实体。 */
export interface AssistantProfile {
  id: typeof ASSISTANT_PROFILE_ID;
  name: string;
  avatar: string;
  stylePrompt: string;
  defaultHarnessId: string;
  defaultProviderId: string;
  defaultModelId: string;
  defaultModelSource: 'default' | 'native' | 'creaone';
  defaultReasoning: 'auto' | 'low' | 'medium' | 'high';
  permissionCap: AssistantPermissionCap;
  authorizedWorkspaceIds: string[];
  timezone: string;
  dailyTokenBudget: number | null;
  dailyCallBudget: number | null;
  dailyDurationMsBudget: number | null;
  dailyCostBudgetUsd: number | null;
  budgetExceededAction: AssistantBudgetAction;
  proactiveDailyCap: number;
  memoryUpkeepDailyCap: number;
  ambientMemoryEnabled: boolean;
  proactiveEnabled: boolean;
  memoryUpkeepEnabled: boolean;
  lastMemoryUpkeepAt: string | null;
  nextMemoryUpkeepAt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** 个人助手当前运行中轮次的真实执行快照（只读计算字段）。 */
export interface AssistantRunningEngine extends AssistantEngineSpec {
  turnId: string;
}

/** 根据助手配置与话题覆盖/待生效队列，计算下一轮将实际执行的权威底座。 */
export function resolveAssistantAuthoritativeEngine(
  profile: Pick<AssistantProfile, 'defaultHarnessId' | 'defaultProviderId' | 'defaultModelId' | 'defaultModelSource'>,
  topic: Pick<AssistantTopic, 'overrideEngine' | 'queuedEngine'> | null,
): AssistantEngineSpec {
  if (topic?.queuedEngine) return topic.queuedEngine;
  if (topic?.overrideEngine) return topic.overrideEngine;
  return {
    harnessId: profile.defaultHarnessId || 'creaone-native',
    providerId: profile.defaultProviderId || '',
    modelId: profile.defaultModelId || '',
    modelSource: profile.defaultModelSource || 'default',
  };
}

/** 个人助手话题实体（关联 sessions）。 */
export interface AssistantTopic {
  sessionId: string;
  topicKind: AssistantTopicKind;
  title: string;
  workspaceId: string | null;
  overrideEngine: AssistantEngineSpec | null;
  queuedEngine: AssistantEngineSpec | null;
  /** 当前运行中轮次的真实执行快照；空闲时为 null。 */
  runningEngine?: AssistantRunningEngine | null;
  /** 最近一次真实已启动轮次的底座；从未执行过为 null。 */
  lastExecutedEngine?: AssistantEngineSpec | null;
  /** 下一轮将实际执行的权威底座（queuedEngine ?? overrideEngine ?? defaultEngine）。 */
  nextEngine?: AssistantEngineSpec;
  createdAt: string;
  updatedAt: string;
}

/** 个人助手记忆实体（单一权威表）。 */
export interface AssistantMemory {
  id: string;
  kind: AssistantMemoryKind;
  scope: string;
  title: string;
  content: string;
  pinned: boolean;
  sourceTopicId: string | null;
  sourceTurnId: string | null;
  confidence: number;
  expiresAt: string | null;
  revision: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 条件守望 / 周期计划实体。 */
export interface AssistantWatch {
  id: string;
  kind: AssistantWatchKind;
  title: string;
  prompt: string;
  workspaceId: string | null;
  originTopicId: string | null;
  rule: ScheduleRule;
  timezone: string;
  stopPolicy: AssistantStopPolicy;
  watchCondition: Record<string, unknown>;
  checkMode: AssistantCheckMode;
  notifyPolicy: AssistantNotifyPolicy;
  catchUpPolicy: 'skip' | 'latest';
  enabled: boolean;
  nextDueAt: string | null;
  cursorGeneration: number;
  lastResult: Record<string, unknown> | null;
  idempotencyKey: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** 持久化待确认草案实体。 */
export interface AssistantActionDraft {
  id: string;
  topicId: string | null;
  originMessageId: string | null;
  workspaceId: string | null;
  draftKind: AssistantDraftKind;
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  status: AssistantDraftStatus;
  revision: number;
  idempotencyKey: string;
  resultEntityKind: 'watch' | 'project_task' | null;
  resultEntityId: string | null;
  executionRunId: string | null;
  outboxId: string | null;
  expiresAt: string;
  createdAt: string;
  resolvedAt: string | null;
}

/** 确认草案的幂等返回结果。 */
export interface AssistantDraftConfirmResult {
  draft: AssistantActionDraft;
  duplicate: boolean;
  watch?: AssistantWatch;
  taskId?: string;
  runId?: string;
  outboxId?: string;
}

/** 条件守望命中原子事务结果。 */
export interface AssistantWatchTriggerResult {
  watch: AssistantWatch;
  triggered: boolean;
  duplicate: boolean;
  stale?: boolean;
  reason?: string;
  runId?: string;
  outboxId?: string;
  stopped: boolean;
}

/** 当日预算与频率用量汇总。 */
export interface AssistantUsageSummary {
  day: string;
  timezone: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  calls: number;
  durationMs: number;
  costUsd: number | null;
  /** 已知部分累计成本下界（不含缺失价格的轮次）。 */
  knownCostUsd?: number;
  /** 是否存在成本未知的轮次；为 true 时 costUsd 保持 null，但 knownCostUsd 仍参与预算超限阻断。 */
  costIncomplete?: boolean;
  /** 来自统一 TaskBudgetLedger 的多币种费用汇总（严格分币种，绝不直接跨币种相加）。 */
  costSummary?: import('../../common/model-pricing.ts').MultiCurrencyCostSummary;
  proactiveRuns: number;
  memoryUpkeepRuns: number;
  exceeded: boolean;
  proactiveCapExceeded: boolean;
  memoryUpkeepCapExceeded: boolean;
  reasons: string[];
}

/** SSE 全局轻量通知载荷（不含正文与密钥）。 */
export interface AssistantUpdatedPayload {
  entity: 'profile' | 'topic' | 'memory' | 'watch' | 'draft' | 'usage';
  action: 'created' | 'updated' | 'deleted' | 'confirmed' | 'cancelled' | 'triggered' | 'revoked';
  id: string;
  topicId?: string;
  workspaceId?: string;
  revision?: number;
  at: string;
}
