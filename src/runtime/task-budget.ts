import { randomUUID } from 'node:crypto';
import type {
  TaskBudgetBreakdownItem,
  TaskBudgetControlMode,
  TaskBudgetDiagnosticsReport,
  TaskBudgetDimension,
  TaskBudgetLimit,
  TaskBudgetSnapshot,
  TaskBudgetStatus,
  TaskCostStatus,
  UsageCacheCoverage,
  UsageCompleteness,
} from '../shared/contract.ts';
import { VERSION } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import {
  addBreakdownToArchivedConversionLedger,
  addBreakdownToCostSummary,
  computeHistoricalConvertedEstimate,
  computeNormalizedRequestCost,
  emptyMultiCurrencyCostSummary,
  mergeMultiCurrencyCostSummaries,
  type ArchivedConversionLedger,
  type ExchangeRateRef,
  type ModelPricingRecord,
  type MultiCurrencyCostSummary,
  type RequestCostBreakdown,
} from '../../common/model-pricing.ts';
import type { PromptCacheDiagnosticsStore } from './prompt-cache-diagnostics.ts';

/** 逻辑任务预算超限错误：本地成本保护拒绝，禁止当作普通失败自动重试或换租约绕过。 */
export class BudgetExhaustedError extends ApiError {
  readonly logicalTaskId: string;
  readonly dimension: TaskBudgetDimension;
  readonly snapshot: TaskBudgetSnapshot;
  readonly relayCode = 'task_budget_exhausted' as const;

  constructor(
    logicalTaskId: string,
    dimension: TaskBudgetDimension,
    snapshot: TaskBudgetSnapshot,
    message: string,
  ) {
    super(42901, message);
    this.name = 'BudgetExhaustedError';
    this.logicalTaskId = logicalTaskId;
    this.dimension = dimension;
    this.snapshot = snapshot;
  }
}

export type TaskBudgetKind = 'chat_simple' | 'chat_standard' | 'workflow' | 'workflow_free';

export type SessionLogicalTaskState = 'active' | 'paused' | 'resumed_after_increase' | 'completed';
export type SessionLogicalTaskSourceKind = 'chat_standard' | 'workflow' | 'dag';

/** 会话级活跃逻辑任务锚点（跨重启持久化，防止续发/增额恢复/编排转对话绕过预算）。 */
export interface SessionLogicalTaskAnchor {
  sessionId: string;
  logicalTaskId: string;
  state: SessionLogicalTaskState;
  sourceKind: SessionLogicalTaskSourceKind;
  updatedAt: string;
}

export interface TaskBudgetContext {
  logicalTaskId: string;
  kind?: TaskBudgetKind;
  sessionId?: string;
  runId?: string;
  rootTurnId?: string;
  turnId?: string;
  taskId?: string;
  stageId?: string;
  phase?: TaskBudgetBreakdownItem['phase'];
  attempt?: number;
  harnessId?: string;
  modelSource?: 'native' | 'creaone';
  providerId?: string;
  connectionId?: string;
  providerName?: string;
  modelId?: string;
  /** 动态路由或网关响应中实际报告的模型 ID。 */
  actualModelId?: string;
  /** 实际连接路由身份，按路由隔离缓存统计与估算。 */
  connectionIdentity?: string;
  controlMode?: TaskBudgetControlMode;
  retryReason?: string;
}

export interface RequestUsageInput {
  requestId?: string;
  /** 本次执行尝试的稳定归属键，用于流式单请求与终态权威汇总对账补差。 */
  turnKey?: string;
  /** 响应中实际报告的模型 ID（用于代理/动态路由精确选价）。 */
  actualModelId?: string;
  source: 'relay' | 'adapter' | 'provider' | 'cli' | 'estimated';
  /** 用量包含本地估算而非供应商实报（禁止标为 provider/exact）。 */
  usageEstimated?: boolean;
  inputTokens?: number;
  uncachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  outputTokens?: number;
  cacheReported?: boolean;
  cacheCreationReported?: boolean;
  outcome?: 'complete' | 'cancelled' | 'error' | 'blocked';
}

export interface ModelPricing {
  /** 每百万普通未命中输入 Token 价格（USD）。 */
  inputPerMillionUsd: number;
  /** 每百万缓存读取 Token 价格（USD）。 */
  cacheReadPerMillionUsd?: number;
  /** 每百万缓存创建 Token 价格（USD）。 */
  cacheCreationPerMillionUsd?: number;
  /** 每百万输出 Token 价格（USD）。 */
  outputPerMillionUsd: number;
}

/**
 * 仅收录可明确核实的基准单价；未知模型严格返回 undefined（不伪造 0）。
 */
export function resolveKnownModelPricing(modelId?: string): ModelPricing | undefined {
  if (!modelId) return undefined;
  const id = modelId.trim().toLowerCase();
  if (!id) return undefined;
  if (id.includes('claude-opus-4') || id.includes('claude-4-opus')) {
    return { inputPerMillionUsd: 15, cacheReadPerMillionUsd: 1.5, cacheCreationPerMillionUsd: 18.75, outputPerMillionUsd: 75 };
  }
  if (id.includes('claude-sonnet-4') || id.includes('claude-3-7-sonnet') || id.includes('claude-3-5-sonnet')) {
    return { inputPerMillionUsd: 3, cacheReadPerMillionUsd: 0.3, cacheCreationPerMillionUsd: 3.75, outputPerMillionUsd: 15 };
  }
  if (id.includes('claude-haiku-4') || id.includes('claude-3-5-haiku')) {
    return { inputPerMillionUsd: 0.8, cacheReadPerMillionUsd: 0.08, cacheCreationPerMillionUsd: 1, outputPerMillionUsd: 4 };
  }
  if (id === 'gpt-4o' || id.startsWith('gpt-4o-2')) {
    return { inputPerMillionUsd: 2.5, cacheReadPerMillionUsd: 1.25, outputPerMillionUsd: 10 };
  }
  if (id.startsWith('gpt-4o-mini')) {
    return { inputPerMillionUsd: 0.15, cacheReadPerMillionUsd: 0.075, outputPerMillionUsd: 0.6 };
  }
  return undefined;
}

/** 计算单次请求的已知费用；单价或必要 Token 字段未知时返回 undefined。 */
export function computeKnownRequestCostUsd(
  pricing: ModelPricing | undefined,
  usage: Pick<RequestUsageInput, 'inputTokens' | 'uncachedInputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens' | 'outputTokens'>,
): number | undefined {
  if (!pricing) return undefined;
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) return undefined;
  const cacheRead = usage.cacheReadInputTokens ?? 0;
  const cacheCreation = usage.cacheCreationInputTokens ?? 0;
  const uncached = usage.uncachedInputTokens ?? Math.max(0, usage.inputTokens - cacheRead - cacheCreation);
  const inputCost = (uncached / 1_000_000) * pricing.inputPerMillionUsd;
  const readCost = (cacheRead / 1_000_000) * (pricing.cacheReadPerMillionUsd ?? pricing.inputPerMillionUsd);
  const writeCost = (cacheCreation / 1_000_000) * (pricing.cacheCreationPerMillionUsd ?? pricing.inputPerMillionUsd);
  const outputCost = (usage.outputTokens / 1_000_000) * pricing.outputPerMillionUsd;
  return inputCost + readCost + writeCost + outputCost;
}

/** 按任务复杂度返回默认预算配置：默认不设累计请求数、累计输入/未命中输入 Token 或费用硬上限，仅统计用量、成本、缓存率与异常预警。 */
export function defaultTaskBudgetLimits(_kind: TaskBudgetKind = 'chat_standard'): TaskBudgetLimit {
  return {
    maxGenerationRequests: null,
    maxTotalInputTokens: null,
    maxUncachedInputTokens: null,
    maxCostUsd: null,
    warningRatio: 0.75,
  };
}

/** 仅用于识别旧版持久化账本中由系统自动写入的默认 Token 硬上限预设（绝不清除用户显式配置）。 */
const LEGACY_DEFAULT_TOKEN_LIMITS: Readonly<Record<TaskBudgetKind, { maxTotalInputTokens: number; maxUncachedInputTokens: number }>> = {
  chat_simple: { maxTotalInputTokens: 6_000_000, maxUncachedInputTokens: 1_500_000 },
  chat_standard: { maxTotalInputTokens: 12_000_000, maxUncachedInputTokens: 2_500_000 },
  workflow: { maxTotalInputTokens: 25_000_000, maxUncachedInputTokens: 6_000_000 },
  workflow_free: { maxTotalInputTokens: 25_000_000, maxUncachedInputTokens: 6_000_000 },
};

/** 异常消耗软预警阈值（仅提醒，绝不触发任务暂停）。 */
const ANOMALY_UNCACHED_TOKEN_THRESHOLD = 3_000_000;
const ANOMALY_LOW_CACHE_HIT_RATE_PERCENT = 20;

export interface PersistedBudgetRequestRecord {
  requestId: string;
  at: string;
  phase?: string;
  stageId?: string;
  harnessId?: string;
  modelSource?: 'native' | 'creaone';
  providerName?: string;
  modelId?: string;
  source: 'relay' | 'adapter' | 'provider' | 'cli' | 'estimated';
  usageEstimated?: boolean;
  inputTokens?: number;
  uncachedInputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  outputTokens?: number;
  cacheReported: boolean;
  knownCostUsd?: number;
  costUnknown?: boolean;
  /** 冻结的请求级费用分项快照（含币种、来源、状态）。 */
  costBreakdown?: RequestCostBreakdown;
  /** 实际报告的模型 ID。 */
  actualModelId?: string;
  outcome: 'complete' | 'cancelled' | 'error' | 'blocked';
  retryReason?: string;
  duplicateSuppressed?: boolean;
}

/** 持久化的单请求已结算状态（支撑跨重启幂等去重、乱序合成回滚与同请求流式快照合并）。 */
export interface PersistedSettledRequestState {
  source: 'relay' | 'adapter' | 'provider' | 'cli' | 'estimated';
  usageEstimated?: boolean;
  turnKey?: string;
  turnId?: string;
  modelId?: string;
  actualModelId?: string;
  isSynthetic?: boolean;
  inputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  costUsd: number;
  costKnown: boolean;
  /** 冻结的价格快照：null 明确表示启动时价格未知（禁止回溯套用新价），undefined 仅用于旧记录兼容。 */
  pricingSnapshot?: ModelPricingRecord | null;
  /** 冻结的请求级费用分项（用于多币种总账与明细严格守恒）。 */
  costBreakdown?: RequestCostBreakdown;
  hasUsage: boolean;
  cacheReported: boolean;
  cacheCreationReported: boolean;
  estimatedFallbackInputTokens: number;
  estimatedFallbackUncachedTokens: number;
  estimatedFallbackCostUsd: number;
  phase: TaskBudgetBreakdownItem['phase'];
  breakdownKey: string;
  updatedAt: string;
}

/** 持久化的轮次终态对账状态（支持正序与乱序：终态先到、明细后到及重放）。 */
export interface PersistedReconciledTurnState {
  inputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  cacheReported?: boolean;
  cacheCreationReported?: boolean;
  countedSyntheticRequest: boolean;
  syntheticRequestId?: string;
  appliedDeltaIn?: number;
  appliedDeltaUncached?: number;
  appliedDeltaRead?: number;
  appliedDeltaCreation?: number;
  appliedDeltaOut?: number;
  appliedDeltaCostUsd?: number;
  deltaBreakdownKey?: string;
  updatedAt: string;
}

/** 持久化的在途请求预留（防止请求在途时进程崩溃重启导致预算穿透，并冻结启动时计价快照）。 */
export interface PersistedInFlightReservation {
  reservationId: string;
  requestId?: string;
  modelId?: string;
  /** 请求启动时冻结的价格快照（null 表示启动时价格未知）。 */
  pricingSnapshot?: ModelPricingRecord | null;
  pricingFrozenAt?: string;
  estimatedInputTokens: number;
  estimatedUncachedTokens: number;
  estimatedCostUsd: number;
  phase: TaskBudgetBreakdownItem['phase'];
  at: string;
}

export interface PersistedTaskBudgetRecord {
  logicalTaskId: string;
  kind: TaskBudgetKind;
  sessionId?: string;
  runId?: string;
  rootTurnId?: string;
  turnIds: string[];
  taskIds: string[];
  agentExecutions: number;
  controlMode: TaskBudgetControlMode;
  limits: TaskBudgetLimit;
  /** 记录哪些上限维度是由用户或显式调用主动配置的（用于区分旧版系统默认值与用户主动预算）。 */
  userConfiguredLimits?: {
    maxTotalInputTokens?: boolean;
    maxUncachedInputTokens?: boolean;
    maxCostUsd?: boolean;
  };
  status: TaskBudgetStatus;
  warningDimensions: TaskBudgetDimension[];
  pauseDimension?: TaskBudgetDimension;
  pauseReason?: string;
  checkpointId?: string;
  requests: number;
  totalInputTokens: number;
  reportedInputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  /** 因上游缺失 usage 而按发送前预估保守计入预算守卫的输入 Token（非真实厂商上报）。 */
  estimatedFallbackInputTokens?: number;
  estimatedFallbackUncachedTokens?: number;
  estimatedFallbackCostUsd?: number;
  /** 是否出现过单价未知的模型请求；为 true 时不声称硬费用上限保证。 */
  unknownPriceSeen?: boolean;
  /** 是否出现过近似估算的输入 Token（非精确 tokenizer 计数）。 */
  estimatedInputSeen?: boolean;
  /** 是否使用过未经实际供应商连接确认的目录参考单价。 */
  unverifiedPricingSeen?: boolean;
  /** 是否使用过未界定输出上限的估算预留；为 true 时仅提供估算保护而非精确费用保证。 */
  estimatedOutputBoundSeen?: boolean;
  /** 按实际模型路由记录真实缓存统计（禁止跨模型/跨路由复用旧命中率）。 */
  routeCacheStats?: Record<string, { reportedRequests: number; reportedInputTokens: number; cacheReadTokens: number }>;
  /** 按币种分桶的权威费用汇总（严格由归档汇总 + 活跃冻结快照聚合，不直接跨币种相加）。 */
  costSummary?: MultiCurrencyCostSummary;
  /** 已从有限 settledRequests 窗口淘汰的历史请求原币种累计汇总（永久保留，绝不因明细淘汰少计）。 */
  archivedCostSummary?: MultiCurrencyCostSummary;
  /** 已淘汰历史请求的阶段级原币种累计汇总（按 breakdownKey 分桶）。 */
  archivedBreakdownCostSummaries?: Record<string, MultiCurrencyCostSummary>;
  /** 已淘汰历史请求的轮次级原币种累计汇总（按 turnId 分桶）。 */
  archivedTurnCostSummaries?: Record<string, MultiCurrencyCostSummary>;
  /** 已淘汰历史请求的冻结汇率换算归档账本（记录级）。 */
  archivedConversionLedger?: ArchivedConversionLedger;
  /** 已淘汰历史请求的冻结汇率换算归档账本（按 breakdownKey 分桶）。 */
  archivedBreakdownConversionLedgers?: Record<string, ArchivedConversionLedger>;
  /** 已淘汰历史请求的冻结汇率换算归档账本（按 turnId 分桶）。 */
  archivedTurnConversionLedgers?: Record<string, ArchivedConversionLedger>;
  /** 已淘汰但仍需幂等去重的历史请求 ID 与来源（轻量映射，防止淘汰后重放重复结算）。 */
  archivedSettledRequestIds?: Record<string, PersistedSettledRequestState['source']>;
  /**
   * 已淘汰出 512 窗口但仍可能收到真实补报或更权威覆盖的历史请求可校正基线（含旧 Token、费用、冻结快照与阶段/轮次归属）。
   * 已达最高权威（relay）且完整已知的请求不再保留基线，仅保留 archivedSettledRequestIds 永久幂等拦截。
   */
  archivedCorrectableRequests?: Record<string, PersistedSettledRequestState>;
  /** 已淘汰非合成请求的按 turnKey 累计 Token（保证 applyReconciledDelta 跨淘汰守恒）。 */
  archivedTurnKeyTotals?: Record<string, {
    inputTokens: number;
    uncachedInputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    outputTokens: number;
  }>;
  knownCostSumUsd: number;
  knownCostRequests: number;
  unknownCostRequests: number;
  usageKnownRequests: number;
  usageUnknownRequests: number;
  reportedCacheRequests: number;
  unreportedCacheRequests: number;
  /** 按阶段持久化的缓存统计计数器，保证跨重启、补报、合成回滚与终态对账后加权缓存命中率不漂移。 */
  breakdownCacheCounters?: Record<string, {
    reportedInputTokens: number;
    reportedCacheRequests: number;
    unreportedCacheRequests: number;
    /** 旧账本升级时若多阶段同时存在已淘汰历史请求且无法从全账本守恒唯一还原，则标记为不完整，永不伪造 complete。 */
    legacyIncomplete?: boolean;
    /** 仅在 legacyIncomplete=true 时使用：与 reportedInputTokens 同口径的可确证缓存读 Token。 */
    trackedCacheReadTokens?: number;
  }>;
  breakdowns: Record<string, TaskBudgetBreakdownItem>;
  increaseHistory: TaskBudgetSnapshot['increaseHistory'];
  recentRequests: PersistedBudgetRequestRecord[];
  settledRequests?: Record<string, PersistedSettledRequestState>;
  reconciledTurns?: Record<string, PersistedReconciledTurnState>;
  inFlightReservations?: PersistedInFlightReservation[];
  updatedAt: string;
  revision: number;
}

export interface TaskBudgetPersistence {
  loadTaskBudgetLedger(logicalTaskId: string): PersistedTaskBudgetRecord | undefined;
  saveTaskBudgetLedger(record: PersistedTaskBudgetRecord): void;
  loadSessionActiveLogicalTask?(sessionId: string): SessionLogicalTaskAnchor | undefined;
  saveSessionActiveLogicalTask?(anchor: SessionLogicalTaskAnchor): void;
  clearSessionActiveLogicalTask?(sessionId: string): void;
}

type ActiveReservation = {
  reservationId: string;
  context: TaskBudgetContext;
  requestId?: string;
  estimatedInputTokens: number;
  estimatedUncachedTokens: number;
  estimatedCostUsd: number;
  /** 请求启动时冻结的价格快照；null 表示启动时未知，undefined 表示无预留路径。 */
  pricingSnapshot?: ModelPricingRecord | null;
  pricingFrozenAt?: string;
  streamInputTokens: number;
  streamUncachedTokens: number;
  streamCacheReadTokens: number;
  streamCacheCreationTokens: number;
  streamOutputTokens: number;
  streamCostUsd: number;
  settled: boolean;
  at: string;
};

export interface TaskBudgetReservation {
  reservationId: string;
  logicalTaskId: string;
  requestId?: string;
  updateStream(usage: Omit<RequestUsageInput, 'source' | 'outcome'>): void;
  settle(usage: RequestUsageInput): void;
  cancel(): void;
}

const MAX_RECENT_REQUESTS = 200;
const MAX_SETTLED_REQUESTS = 512;
const MAX_RECONCILED_TURNS = 128;
/** 结算来源权威度排序：数值越大越权威，低权威重复上报绝不覆盖高权威结果。 */
const SOURCE_AUTHORITY: Record<PersistedSettledRequestState['source'], number> = {
  estimated: 0,
  cli: 1,
  adapter: 2,
  provider: 3,
  relay: 4,
};

/** 判断已淘汰历史请求是否仍需保留可校正基线（未达最高权威终态或含未知/估算/部分字段）。 */
function isCorrectableSettledRequest(state: PersistedSettledRequestState): boolean {
  if (!state.hasUsage || !state.costKnown || state.usageEstimated === true) return true;
  if (state.costBreakdown?.status === 'unknown' || state.costBreakdown?.status === 'partial') return true;
  return SOURCE_AUTHORITY[state.source] < SOURCE_AUTHORITY.relay;
}
const DEFAULT_CONSERVATIVE_OUTPUT_RESERVE = 1024;
/** 字节近似估算（bytes/4）面对中文、JSON 与工具 schema 易低估，发送前按 1.2x 上浮预留。 */
const INPUT_ESTIMATE_SAFETY_FACTOR = 1.2;

/**
 * 计算发送前保守费用上界：
 * - 输入单价取普通输入、缓存写入、缓存读取三者最高值（把缓存创建溢价如 1.25x 完整纳入预留）；
 * - 非精确输入 Token（近似估算）按 1.2x 安全系数上浮，避免估小穿透费用上限。
 */
function computeConservativeReserveCostUsd(
  pricing: ModelPricing,
  params: {
    estimatedInputTokens: number;
    estimatedUncachedTokens: number;
    conservativeOutputTokens: number;
    inputTokenExact: boolean;
  },
): number {
  const worstInputPerMillion = Math.max(
    pricing.inputPerMillionUsd,
    pricing.cacheCreationPerMillionUsd ?? 0,
    pricing.cacheReadPerMillionUsd ?? 0,
  );
  const baseInput = Math.max(0, params.estimatedInputTokens, params.estimatedUncachedTokens);
  const guardedInput = params.inputTokenExact ? baseInput : Math.ceil(baseInput * INPUT_ESTIMATE_SAFETY_FACTOR);
  return (guardedInput / 1_000_000) * worstInputPerMillion +
    (Math.max(0, params.conservativeOutputTokens) / 1_000_000) * pricing.outputPerMillionUsd;
}

function routeCacheKey(ctx: TaskBudgetContext): string {
  return [ctx.harnessId ?? '', ctx.modelSource ?? '', ctx.providerName ?? '', ctx.modelId ?? '', ctx.connectionIdentity ?? ''].join('|');
}

const dimensionLabels: Record<TaskBudgetDimension, string> = {
  requests: '生成请求次数',
  total_input_tokens: '累计输入 Token',
  uncached_input_tokens: '未命中缓存输入 Token',
  cost_usd: '已知费用(USD)',
};

function sanitizeReason(value?: string): string | undefined {
  if (!value) return undefined;
  const cleaned = redactSensitiveText(value).replace(/\s+/gu, ' ').trim();
  return cleaned ? cleaned.slice(0, 240) : undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function computeWeightedHitRate(cacheReadTokens: number, reportedInputTokens: number, reportedRequests: number): number | null {
  if (reportedRequests <= 0 || reportedInputTokens <= 0) return null;
  return Math.min(100, Math.round((cacheReadTokens / reportedInputTokens) * 1000) / 10);
}

function inferSourceKind(logicalTaskId: string, kind?: TaskBudgetKind): SessionLogicalTaskSourceKind {
  if (logicalTaskId.startsWith('workflow:') || kind === 'workflow') return 'workflow';
  if (logicalTaskId.startsWith('dag:') || kind === 'workflow_free') return 'dag';
  return 'chat_standard';
}

function pruneMapObject<T>(obj: Record<string, T>, maxEntries: number) {
  const keys = Object.keys(obj);
  if (keys.length <= maxEntries) return;
  const removeCount = keys.length - maxEntries;
  for (let i = 0; i < removeCount; i++) {
    delete obj[keys[i]];
  }
}

/**
 * CreaOne 统一逻辑任务用量账本与预算熔断管理器：
 * - 同一 logicalTaskId 跨阶段、重试、返工、恢复、切模型、更换 relay 租约与重启累计；
 * - 持久化会话活跃逻辑任务锚点，堵住续发、增额恢复、重启及编排转对话绕过；
 * - 对并发模型请求执行同步原子预留与严格持久化（写库失败立即拒绝发请求）；
 * - 按 requestId 跨重启幂等去重并支持同请求流式快照差值合并，终态汇总仅对账补差；
 * - 缺失 usage 时按发送前预估保守计入预算守卫下界，绝不归 0 放行。
 */
export class TaskBudgetLedger {
  private readonly records = new Map<string, PersistedTaskBudgetRecord>();
  private readonly reservations = new Map<string, ActiveReservation>();
  private readonly sessionAnchors = new Map<string, SessionLogicalTaskAnchor>();
  private readonly persistence?: TaskBudgetPersistence;
  private readonly defaultLimitOverride?: (kind: TaskBudgetKind, modelId?: string) => Partial<TaskBudgetLimit> | undefined;
  private readonly pricingResolver?: (modelId?: string) => ModelPricing | undefined;
  private readonly unifiedPricingResolver?: (ctx: {
    providerId?: string;
    connectionId?: string;
    providerName?: string;
    modelId?: string;
    modelSource?: 'native' | 'creaone';
  }) => ModelPricingRecord | undefined;
  private readonly exchangeRateProvider?: () => readonly ExchangeRateRef[];
  private readonly prefixStore?: PromptCacheDiagnosticsStore;
  private readonly onWarning?: (snapshot: TaskBudgetSnapshot, dimension: TaskBudgetDimension) => void;
  private readonly onPaused?: (snapshot: TaskBudgetSnapshot) => void;
  private readonly persistAsync?: (record: PersistedTaskBudgetRecord) => void;

  constructor(options: {
    persistence?: TaskBudgetPersistence;
    persistAsync?: (record: PersistedTaskBudgetRecord) => void;
    defaultLimitOverride?: (kind: TaskBudgetKind, modelId?: string) => Partial<TaskBudgetLimit> | undefined;
    pricingResolver?: (modelId?: string) => ModelPricing | undefined;
    unifiedPricingResolver?: (ctx: {
      providerId?: string;
      connectionId?: string;
      providerName?: string;
      modelId?: string;
      modelSource?: 'native' | 'creaone';
    }) => ModelPricingRecord | undefined;
    exchangeRateProvider?: () => readonly ExchangeRateRef[];
    prefixStore?: PromptCacheDiagnosticsStore;
    onWarning?: (snapshot: TaskBudgetSnapshot, dimension: TaskBudgetDimension) => void;
    onPaused?: (snapshot: TaskBudgetSnapshot) => void;
  } = {}) {
    this.persistence = options.persistence;
    this.persistAsync = options.persistAsync;
    this.defaultLimitOverride = options.defaultLimitOverride;
    this.pricingResolver = options.pricingResolver;
    this.unifiedPricingResolver = options.unifiedPricingResolver;
    this.exchangeRateProvider = options.exchangeRateProvider;
    this.prefixStore = options.prefixStore;
    this.onWarning = options.onWarning;
    this.onPaused = options.onPaused;
  }

  private normalizeLoadedRecord(record: PersistedTaskBudgetRecord): { record: PersistedTaskBudgetRecord; migrated: boolean } {
    const normalized = structuredClone(record);
    normalized.settledRequests ??= {};
    normalized.reconciledTurns ??= {};
    normalized.inFlightReservations ??= [];
    normalized.estimatedFallbackInputTokens ??= 0;
    normalized.estimatedFallbackUncachedTokens ??= 0;
    normalized.estimatedFallbackCostUsd ??= 0;
    this.initializeLegacyBreakdownCacheCounters(normalized);
    this.initializeLegacyBreakdownConversionLedgers(normalized);
    const reqChanged = this.normalizeLegacyRequestLimitState(normalized);
    const defaultChanged = this.normalizeLegacyDefaultLimitsState(normalized);
    return { record: normalized, migrated: reqChanged || defaultChanged };
  }

  /**
   * 兼容旧账本：
   * - 解除仅因旧版系统默认 Token 硬上限（6M/1.5M、12M/2.5M、25M/6M）导致的限制与暂停；
   * - 保留原任务、检查点、历史费用与缓存统计；
   * - 严禁清除用户明确设置的预算（包括任何 maxCostUsd、非默认预设值或已标记 userConfiguredLimits 的维度）。
   */
  private normalizeLegacyDefaultLimitsState(record: PersistedTaskBudgetRecord): boolean {
    let changed = false;
    const legacy = LEGACY_DEFAULT_TOKEN_LIMITS[record.kind] ?? LEGACY_DEFAULT_TOKEN_LIMITS.chat_standard;
    const userFlags = record.userConfiguredLimits;
    const hasManualInputIncrease = record.increaseHistory.some(item => (item.addedInputTokens ?? 0) > 0);
    const hasManualUncachedIncrease = record.increaseHistory.some(item => (item.addedUncachedInputTokens ?? 0) > 0);

    if (
      !userFlags?.maxTotalInputTokens &&
      !hasManualInputIncrease &&
      record.limits.maxTotalInputTokens === legacy.maxTotalInputTokens
    ) {
      record.limits.maxTotalInputTokens = null;
      changed = true;
    }
    if (
      !userFlags?.maxUncachedInputTokens &&
      !hasManualUncachedIncrease &&
      record.limits.maxUncachedInputTokens === legacy.maxUncachedInputTokens
    ) {
      record.limits.maxUncachedInputTokens = null;
      changed = true;
    }

    if (changed) {
      // 清除已取消的默认维度上的警告
      record.warningDimensions = record.warningDimensions.filter(dim => {
        if (dim === 'total_input_tokens') return record.limits.maxTotalInputTokens !== null && record.limits.maxTotalInputTokens > 0;
        if (dim === 'uncached_input_tokens') return record.limits.maxUncachedInputTokens !== null && record.limits.maxUncachedInputTokens > 0;
        if (dim === 'cost_usd') return record.limits.maxCostUsd !== null && record.limits.maxCostUsd !== undefined && record.limits.maxCostUsd > 0;
        return false;
      });

      const pauseCleared = record.status === 'paused' && (
        (record.pauseDimension === 'total_input_tokens' && record.limits.maxTotalInputTokens === null) ||
        (record.pauseDimension === 'uncached_input_tokens' && record.limits.maxUncachedInputTokens === null)
      );
      if (pauseCleared) {
        const guarded = this.guardedTotals(record);
        const inFlight = this.activeTotals(record);
        const otherExceeded = this.checkDimension(record, {
          requests: guarded.requests + inFlight.requests,
          inputTokens: guarded.inputTokens + inFlight.inputTokens,
          uncachedTokens: guarded.uncachedTokens + inFlight.uncachedTokens,
          costUsd: guarded.costUsd + inFlight.costUsd,
        });
        if (otherExceeded) {
          record.pauseDimension = otherExceeded;
          record.pauseReason = `已达到用户设置的${dimensionLabels[otherExceeded]}硬上限，已停止后续请求并保留当前改动与检查点。`;
        } else {
          record.status = record.warningDimensions.length > 0 ? 'warning' : 'ok';
          record.pauseDimension = undefined;
          record.pauseReason = undefined;
        }
      } else if (record.status === 'warning' && record.warningDimensions.length === 0) {
        record.status = 'ok';
      }
    }
    return changed;
  }

  /**
   * 兼容旧账本：取消固定 API 生成请求次数硬上限，并自动解除仅因 requests 维度造成的暂停；
   * 若仍超出 Token 或费用等真实预算限制，则将 pauseDimension 切换为对应真实超限维度。
   */
  private normalizeLegacyRequestLimitState(record: PersistedTaskBudgetRecord): boolean {
    let changed = false;
    if (record.limits.maxGenerationRequests !== null) {
      record.limits.maxGenerationRequests = null;
      changed = true;
    }
    const filteredWarnings = record.warningDimensions.filter(dim => dim !== 'requests');
    if (filteredWarnings.length !== record.warningDimensions.length) {
      record.warningDimensions = filteredWarnings;
      changed = true;
    }
    if (record.status === 'paused' && record.pauseDimension === 'requests') {
      const guarded = this.guardedTotals(record);
      const inFlight = this.activeTotals(record);
      const otherExceeded = this.checkDimension(record, {
        requests: guarded.requests + inFlight.requests,
        inputTokens: guarded.inputTokens + inFlight.inputTokens,
        uncachedTokens: guarded.uncachedTokens + inFlight.uncachedTokens,
        costUsd: guarded.costUsd + inFlight.costUsd,
      });
      if (otherExceeded) {
        record.pauseDimension = otherExceeded;
        record.pauseReason = `已达到任务级${dimensionLabels[otherExceeded]}硬上限，已停止后续请求并保留当前改动与检查点。`;
      } else {
        record.status = record.warningDimensions.length > 0 ? 'warning' : 'ok';
        record.pauseDimension = undefined;
        record.pauseReason = undefined;
      }
      changed = true;
    }
    return changed;
  }

  private loadRecord(logicalTaskId: string): PersistedTaskBudgetRecord | undefined {
    let record = this.records.get(logicalTaskId);
    if (!record) {
      const loaded = this.persistence?.loadTaskBudgetLedger(logicalTaskId);
      if (loaded) {
        const wasPaused = loaded.status === 'paused';
        const { record: normalized, migrated } = this.normalizeLoadedRecord(loaded);
        record = normalized;
        this.records.set(logicalTaskId, record);
        if (migrated) {
          this.persist(record);
          if (wasPaused && record.status !== 'paused' && record.sessionId) {
            const anchor = this.getSessionAnchor(record.sessionId);
            if (anchor && anchor.logicalTaskId === record.logicalTaskId && anchor.state === 'paused') {
              this.bindSessionLogicalTask(
                record.sessionId,
                record.logicalTaskId,
                'active',
                inferSourceKind(record.logicalTaskId, record.kind),
              );
            }
          }
        }
      }
    }
    return record;
  }

  private getOrCreate(ctx: TaskBudgetContext, limitsOverride?: Partial<TaskBudgetLimit>): PersistedTaskBudgetRecord {
    let record = this.loadRecord(ctx.logicalTaskId);
    if (!record) {
      const kind = ctx.kind ?? (ctx.runId ? (ctx.logicalTaskId.startsWith('dag:') ? 'workflow_free' : 'workflow') : 'chat_standard');
      const base = defaultTaskBudgetLimits(kind);
      const configured = this.defaultLimitOverride?.(kind, ctx.modelId);
      const limits: TaskBudgetLimit = {
        ...base,
        ...(configured ?? {}),
        ...(limitsOverride ?? {}),
        // 已取消任务级固定生成请求次数硬上限，任何覆盖参数均不再重新启用。
        maxGenerationRequests: null,
      };
      const userConfiguredLimits: NonNullable<PersistedTaskBudgetRecord['userConfiguredLimits']> = {};
      if (limitsOverride?.maxTotalInputTokens !== undefined && limitsOverride.maxTotalInputTokens !== null) {
        userConfiguredLimits.maxTotalInputTokens = true;
      } else if (configured?.maxTotalInputTokens !== undefined && configured.maxTotalInputTokens !== null) {
        userConfiguredLimits.maxTotalInputTokens = true;
      }
      if (limitsOverride?.maxUncachedInputTokens !== undefined && limitsOverride.maxUncachedInputTokens !== null) {
        userConfiguredLimits.maxUncachedInputTokens = true;
      } else if (configured?.maxUncachedInputTokens !== undefined && configured.maxUncachedInputTokens !== null) {
        userConfiguredLimits.maxUncachedInputTokens = true;
      }
      if (limitsOverride?.maxCostUsd !== undefined && limitsOverride.maxCostUsd !== null) {
        userConfiguredLimits.maxCostUsd = true;
      } else if (configured?.maxCostUsd !== undefined && configured.maxCostUsd !== null) {
        userConfiguredLimits.maxCostUsd = true;
      }
      record = {
        logicalTaskId: ctx.logicalTaskId,
        kind,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        rootTurnId: ctx.rootTurnId ?? ctx.turnId,
        turnIds: ctx.turnId ? [ctx.turnId] : [],
        taskIds: ctx.taskId ? [ctx.taskId] : [],
        agentExecutions: 0,
        controlMode: ctx.controlMode ?? 'enforced_pre_request',
        limits,
        ...(Object.keys(userConfiguredLimits).length ? { userConfiguredLimits } : {}),
        status: 'ok',
        warningDimensions: [],
        requests: 0,
        totalInputTokens: 0,
        reportedInputTokens: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        estimatedFallbackInputTokens: 0,
        estimatedFallbackUncachedTokens: 0,
        estimatedFallbackCostUsd: 0,
        knownCostSumUsd: 0,
        knownCostRequests: 0,
        unknownCostRequests: 0,
        usageKnownRequests: 0,
        usageUnknownRequests: 0,
        reportedCacheRequests: 0,
        unreportedCacheRequests: 0,
        breakdownCacheCounters: {},
        breakdowns: {},
        increaseHistory: [],
        recentRequests: [],
        settledRequests: {},
        reconciledTurns: {},
        inFlightReservations: [],
        updatedAt: new Date().toISOString(),
        revision: 0,
      };
      this.records.set(ctx.logicalTaskId, record);
    }

    if (ctx.sessionId && !record.sessionId) record.sessionId = ctx.sessionId;
    if (ctx.runId && !record.runId) record.runId = ctx.runId;
    if (ctx.turnId && !record.turnIds.includes(ctx.turnId)) record.turnIds.push(ctx.turnId);
    if (ctx.taskId && !record.taskIds.includes(ctx.taskId)) record.taskIds.push(ctx.taskId);
    if (ctx.controlMode === 'advisory_stream') record.controlMode = 'advisory_stream';
    return record;
  }

  /**
   * 同步严格持久化：写库失败绝不吞错，由调用方负责回滚并阻止上游请求。
   */
  private persistStrict(record: PersistedTaskBudgetRecord) {
    record.revision++;
    record.updatedAt = new Date().toISOString();
    const snapshot = structuredClone(record);
    if (this.persistence) {
      this.persistence.saveTaskBudgetLedger(snapshot);
      return;
    }
    if (this.persistAsync) {
      this.persistAsync(snapshot);
    }
  }

  private persist(record: PersistedTaskBudgetRecord) {
    record.revision++;
    record.updatedAt = new Date().toISOString();
    const snapshot = structuredClone(record);
    if (this.persistence) {
      this.persistence.saveTaskBudgetLedger(snapshot);
      return;
    }
    if (this.persistAsync) {
      this.persistAsync(snapshot);
    }
  }

  /** 读取指定会话当前持久化的活跃逻辑任务锚点。 */
  getSessionAnchor(sessionId: string): SessionLogicalTaskAnchor | undefined {
    const persisted = this.persistence?.loadSessionActiveLogicalTask?.(sessionId);
    if (persisted) {
      this.sessionAnchors.set(sessionId, persisted);
      return persisted;
    }
    return this.sessionAnchors.get(sessionId);
  }

  /** 绑定并同步持久化会话活跃逻辑任务锚点。 */
  bindSessionLogicalTask(
    sessionId: string,
    logicalTaskId: string,
    state: SessionLogicalTaskState,
    sourceKind?: SessionLogicalTaskSourceKind,
  ): SessionLogicalTaskAnchor {
    const prev = this.getSessionAnchor(sessionId);
    const resolvedKind = sourceKind ?? (prev?.logicalTaskId === logicalTaskId ? prev.sourceKind : inferSourceKind(logicalTaskId));
    const anchor: SessionLogicalTaskAnchor = {
      sessionId,
      logicalTaskId,
      state,
      sourceKind: resolvedKind,
      updatedAt: new Date().toISOString(),
    };
    this.sessionAnchors.set(sessionId, anchor);
    this.persistence?.saveSessionActiveLogicalTask?.(anchor);
    return anchor;
  }

  /**
   * 显式结束当前会话的任务关联，使下一条消息开启全新逻辑任务账本；
   * 旧任务账本仍完整保留在 task_budget_ledgers 中供审计与查询（不会重置旧账本）。
   */
  startNewSessionTask(sessionId: string): { previousLogicalTaskId: string | null } {
    const prev = this.getSessionAnchor(sessionId);
    this.sessionAnchors.delete(sessionId);
    this.persistence?.clearSessionActiveLogicalTask?.(sessionId);
    return { previousLogicalTaskId: prev?.logicalTaskId ?? null };
  }

  /**
   * 统一解析某会话本轮消息应归属的逻辑任务 ID：
   * 1. 显式传入 explicitLogicalTaskId -> 严格校验属于当前会话（禁止跨会话引用）；
   * 2. 显式 newTask=true -> 开启新账本（旧账本原样保留，绝不重置）；
   * 3. 否则只要会话存在持久化锚点（无论 active/paused/resumed_after_increase/completed）-> 一律继承原账本，
   *    彻底消除靠中文/英文关键词正则猜测导致的「继续/继续执行/接着做」误重置预算。
   */
  resolveSessionLogicalTask(
    sessionId: string,
    turnId: string,
    options: { content?: string; newTask?: boolean; explicitLogicalTaskId?: string } = {},
  ): { logicalTaskId: string; inherited: boolean; sourceKind: SessionLogicalTaskSourceKind } {
    if (options.explicitLogicalTaskId) {
      const explicitId = options.explicitLogicalTaskId;
      const existing = this.loadRecord(explicitId);
      // 显式续接只接受数据库中真实已存在且归属当前会话的账本；
      // 严禁按会话前缀放行不存在的 ID，防止伪造 ID 绕过暂停。
      if (!existing) {
        throw new ApiError(40401, '指定的逻辑任务账本不存在，无法续接；如需开启新任务请使用明确的新任务入口');
      }
      const anchor = this.getSessionAnchor(sessionId);
      const belongsByPrefix = explicitId.startsWith(`turn:${sessionId}:`);
      const belongsByAnchor = anchor?.logicalTaskId === explicitId;
      if (existing.sessionId && existing.sessionId !== sessionId) {
        throw new ApiError(40301, '指定的逻辑任务账本不属于当前会话，禁止跨会话引用');
      }
      if (!existing.sessionId && !belongsByPrefix && !belongsByAnchor) {
        throw new ApiError(40301, '无法确认该逻辑任务账本归属当前会话，禁止引用');
      }
      return { logicalTaskId: explicitId, inherited: true, sourceKind: inferSourceKind(explicitId, existing.kind) };
    }
    const anchor = this.getSessionAnchor(sessionId);
    const newLogicalId = `turn:${sessionId}:${turnId}`;
    if (!anchor || options.newTask === true) {
      return { logicalTaskId: newLogicalId, inherited: false, sourceKind: 'chat_standard' };
    }
    return {
      logicalTaskId: anchor.logicalTaskId,
      inherited: true,
      sourceKind: anchor.sourceKind,
    };
  }

  /** 在本轮正常结束且未触发预算暂停时，将锚点标记为 completed。 */
  markSessionTaskCompleted(sessionId: string, logicalTaskId: string) {
    const anchor = this.getSessionAnchor(sessionId);
    if (anchor && anchor.logicalTaskId !== logicalTaskId) return;
    const record = this.loadRecord(logicalTaskId);
    if (record?.status === 'paused') {
      this.bindSessionLogicalTask(sessionId, logicalTaskId, 'paused', inferSourceKind(logicalTaskId, record.kind));
      return;
    }
    this.bindSessionLogicalTask(sessionId, logicalTaskId, 'completed', inferSourceKind(logicalTaskId, record?.kind));
  }

  /**
   * 汇总当前在途预留（包含本进程活跃预留 + 崩溃重启后残留于 DB 中的未对账在途预留）。
   */
  private activeTotals(record: PersistedTaskBudgetRecord) {
    let requests = 0;
    let inputTokens = 0;
    let uncachedTokens = 0;
    let costUsd = 0;
    let staleInFlight = 0;
    const seenIds = new Set<string>();
    for (const res of this.reservations.values()) {
      if (res.settled || res.context.logicalTaskId !== record.logicalTaskId) continue;
      seenIds.add(res.reservationId);
      requests += 1;
      inputTokens += Math.max(res.estimatedInputTokens, res.streamInputTokens);
      uncachedTokens += Math.max(res.estimatedUncachedTokens, res.streamUncachedTokens);
      costUsd += Math.max(res.estimatedCostUsd, res.streamCostUsd);
    }
    // 崩溃重启后 DB 中仍保留的在途预留必须计入占用下界，严禁清零穿透上限。
    for (const persisted of record.inFlightReservations ?? []) {
      if (seenIds.has(persisted.reservationId)) continue;
      staleInFlight += 1;
      requests += 1;
      inputTokens += persisted.estimatedInputTokens;
      uncachedTokens += persisted.estimatedUncachedTokens;
      costUsd += persisted.estimatedCostUsd;
    }
    return { requests, inputTokens, uncachedTokens, costUsd, staleInFlight };
  }

  private guardedTotals(record: PersistedTaskBudgetRecord) {
    const estIn = record.estimatedFallbackInputTokens ?? 0;
    const estUncached = record.estimatedFallbackUncachedTokens ?? 0;
    const estCost = record.estimatedFallbackCostUsd ?? 0;
    return {
      requests: record.requests,
      inputTokens: record.totalInputTokens + estIn,
      uncachedTokens: record.uncachedInputTokens + estUncached,
      costUsd: record.knownCostSumUsd + estCost,
      estimatedFallbackInputTokens: estIn,
    };
  }

  private costStatusOf(record: PersistedTaskBudgetRecord): { knownCostUsd: number | null; costStatus: TaskCostStatus } {
    if (record.knownCostRequests <= 0) {
      return { knownCostUsd: null, costStatus: 'unknown' };
    }
    const rounded = Math.round(record.knownCostSumUsd * 1_000_000) / 1_000_000;
    if (record.unknownCostRequests > 0) {
      return { knownCostUsd: rounded, costStatus: 'partial' };
    }
    // 使用内置参考单价目录（非实际连接已确认费率）时必须诚实标记为 estimated，避免误作精确账单。
    if (record.unverifiedPricingSeen || (!this.pricingResolver && !this.unifiedPricingResolver)) {
      return { knownCostUsd: rounded, costStatus: 'estimated' };
    }
    return { knownCostUsd: rounded, costStatus: 'exact' };
  }

  private usageCompletenessOf(record: PersistedTaskBudgetRecord): UsageCompleteness {
    if (record.usageKnownRequests <= 0) return 'unknown';
    return record.usageUnknownRequests > 0 ? 'partial' : 'complete';
  }

  private cacheCoverageOf(record: PersistedTaskBudgetRecord): UsageCacheCoverage {
    if (record.reportedCacheRequests <= 0) return 'unknown';
    return record.unreportedCacheRequests <= 0 ? 'complete' : 'partial';
  }

  /**
   * 发送前未命中输入硬预算预留：一律按冷启动保守估值（100% 未命中）预留，
   * 严禁沿用上一模型或旧路由的历史缓存命中率打折；待结算时按真实 usage 校准并释放差额。
   */
  private estimateUncachedTokens(_record: PersistedTaskBudgetRecord, estimatedInputTokens: number, explicit?: number): number {
    if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
      return Math.max(estimatedInputTokens, Math.trunc(explicit));
    }
    if (estimatedInputTokens <= 0) return 0;
    return estimatedInputTokens;
  }

  /**
   * 解析模型单价并区分来源是否经过实际供应商连接确认：
   * - 外部注入的 pricingResolver 视为已确认费率（verified=true）；
   * - 内置目录 resolveKnownModelPricing 仅作参考估算单价（verified=false）。
   */
  private resolvePricingInfo(modelId?: string): { pricing: ModelPricing; verified: boolean } | undefined {
    const verifiedPricing = this.pricingResolver?.(modelId);
    if (verifiedPricing) return { pricing: verifiedPricing, verified: true };
    const refPricing = resolveKnownModelPricing(modelId);
    if (refPricing) return { pricing: refPricing, verified: false };
    return undefined;
  }

  /**
   * 解析完整的统一模型价格记录（支持多币种、阶梯费率、订阅制、来源与 verified 标注）。
   * 优先级：unifiedPricingResolver > 旧 pricingResolver > 内置参考价 > undefined。
   */
  private resolvePricingRecord(ctx: Pick<TaskBudgetContext, 'providerId' | 'connectionId' | 'providerName' | 'modelId' | 'actualModelId' | 'modelSource'>): ModelPricingRecord | undefined {
    const effectiveModelId = ctx.actualModelId?.trim() || ctx.modelId?.trim();
    if (this.unifiedPricingResolver) {
      const resolved = this.unifiedPricingResolver({
        providerId: ctx.providerId,
        connectionId: ctx.connectionId,
        providerName: ctx.providerName,
        modelId: effectiveModelId,
        modelSource: ctx.modelSource,
      });
      if (resolved) return resolved;
    }
    const legacy = this.resolvePricingInfo(effectiveModelId);
    if (legacy) {
      return {
        currency: 'USD',
        billingMode: 'payg',
        inputPerMillion: legacy.pricing.inputPerMillionUsd,
        outputPerMillion: legacy.pricing.outputPerMillionUsd,
        ...(legacy.pricing.cacheReadPerMillionUsd !== undefined ? { cacheReadPerMillion: legacy.pricing.cacheReadPerMillionUsd } : {}),
        ...(legacy.pricing.cacheCreationPerMillionUsd !== undefined ? { cacheWritePerMillion: legacy.pricing.cacheCreationPerMillionUsd } : {}),
        source: legacy.verified ? 'provider_quote' : 'official',
        verified: legacy.verified,
      };
    }
    return undefined;
  }

  /**
   * 淘汰超出 MAX_SETTLED_REQUESTS 窗口的最早明细，并完整归档其原币种金额、阶段汇总、轮次汇总、
   * 冻结汇率换算结果、turnKey 累计 Token 与幂等去重 ID，确保有限窗口绝不造成历史少计或重复入账。
   */
  private evictOverflowSettledRequests(record: PersistedTaskBudgetRecord): void {
    const settled = record.settledRequests;
    if (!settled) return;
    const keys = Object.keys(settled);
    if (keys.length <= MAX_SETTLED_REQUESTS) return;
    const evictCount = keys.length - MAX_SETTLED_REQUESTS;
    for (let i = 0; i < evictCount; i++) {
      const evictedId = keys[i];
      const evicted = settled[evictedId];
      if (!evicted) continue;

      record.archivedSettledRequestIds ??= {};
      record.archivedSettledRequestIds[evictedId] = evicted.source;
      if (isCorrectableSettledRequest(evicted)) {
        record.archivedCorrectableRequests ??= {};
        record.archivedCorrectableRequests[evictedId] = structuredClone(evicted);
      } else if (record.archivedCorrectableRequests) {
        delete record.archivedCorrectableRequests[evictedId];
      }

      if (evicted.costBreakdown) {
        // 先迁移旧账本已有归档再写入新淘汰明细，确保单/多归档阶段均不丢失旧归档历史。
        this.initializeLegacyBreakdownConversionLedgers(record);

        record.archivedCostSummary ??= emptyMultiCurrencyCostSummary();
        addBreakdownToCostSummary(record.archivedCostSummary, evicted.costBreakdown, 1);

        record.archivedBreakdownCostSummaries ??= {};
        const bArchived = record.archivedBreakdownCostSummaries[evicted.breakdownKey] ?? emptyMultiCurrencyCostSummary();
        addBreakdownToCostSummary(bArchived, evicted.costBreakdown, 1);
        record.archivedBreakdownCostSummaries[evicted.breakdownKey] = bArchived;

        record.archivedBreakdownConversionLedgers ??= {};
        const bLedger = record.archivedBreakdownConversionLedgers[evicted.breakdownKey] ?? {};
        addBreakdownToArchivedConversionLedger(bLedger, evicted.costBreakdown);
        record.archivedBreakdownConversionLedgers[evicted.breakdownKey] = bLedger;

        record.archivedConversionLedger ??= {};
        addBreakdownToArchivedConversionLedger(record.archivedConversionLedger, evicted.costBreakdown);

        if (evicted.turnId) {
          record.archivedTurnCostSummaries ??= {};
          const tArchived = record.archivedTurnCostSummaries[evicted.turnId] ?? emptyMultiCurrencyCostSummary();
          addBreakdownToCostSummary(tArchived, evicted.costBreakdown, 1);
          record.archivedTurnCostSummaries[evicted.turnId] = tArchived;

          record.archivedTurnConversionLedgers ??= {};
          const tLedger = record.archivedTurnConversionLedgers[evicted.turnId] ?? {};
          addBreakdownToArchivedConversionLedger(tLedger, evicted.costBreakdown);
          record.archivedTurnConversionLedgers[evicted.turnId] = tLedger;
        }
      }

      if (!evicted.isSynthetic && evicted.turnKey) {
        record.archivedTurnKeyTotals ??= {};
        const prev = record.archivedTurnKeyTotals[evicted.turnKey] ?? {
          inputTokens: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
        };
        prev.inputTokens += evicted.inputTokens;
        prev.uncachedInputTokens += evicted.uncachedInputTokens;
        prev.cacheReadTokens += evicted.cacheReadTokens;
        prev.cacheCreationTokens += evicted.cacheCreationTokens;
        prev.outputTokens += evicted.outputTokens;
        record.archivedTurnKeyTotals[evicted.turnKey] = prev;
      }

      delete settled[evictedId];
    }
  }

  /**
   * 从已归档历史汇总 + 当前活跃已结算请求的冻结快照严格重算记录级与阶段级多币种费用汇总。
   * 数学上保证总账恒等于全部历史请求之和（含已淘汰出 512 窗口的请求），且改价绝不改变历史金额。
   */
  private recomputeCostSummaries(record: PersistedTaskBudgetRecord): void {
    const totalSummary = record.archivedCostSummary
      ? structuredClone(record.archivedCostSummary)
      : emptyMultiCurrencyCostSummary();
    const byBreakdown = new Map<string, MultiCurrencyCostSummary>();
    if (record.archivedBreakdownCostSummaries) {
      for (const [key, summary] of Object.entries(record.archivedBreakdownCostSummaries)) {
        byBreakdown.set(key, structuredClone(summary));
      }
    }
    const settledList = Object.values(record.settledRequests ?? {});
    for (const s of settledList) {
      if (!s.costBreakdown) continue;
      addBreakdownToCostSummary(totalSummary, s.costBreakdown, 1);
      let bSummary = byBreakdown.get(s.breakdownKey);
      if (!bSummary) {
        bSummary = emptyMultiCurrencyCostSummary();
        byBreakdown.set(s.breakdownKey, bSummary);
      }
      addBreakdownToCostSummary(bSummary, s.costBreakdown, 1);
    }
    // 兼容无冻结快照且无归档汇总的旧历史账本（不伪造扣费，仅在有明细或归档时回写）
    if (record.archivedCostSummary || settledList.some(s => s.costBreakdown)) {
      record.costSummary = totalSummary;
      for (const [key, item] of Object.entries(record.breakdowns)) {
        item.costSummary = byBreakdown.get(key) ?? emptyMultiCurrencyCostSummary();
      }
    }
  }

  /**
   * 基于单一账本汇总指定会话的累计费用与当前轮次费用（严格按币种分桶，绝不跨币种相加）。
   * 若传入 conversion，则按每笔已结算请求冻结的 exchangeRatesSnapshot 逐笔换算并聚合为目标显示币种估算值；
   * 无快照的旧历史数据才回退 fallbackRates 并标注 current_reference，混合则标注 mixed。
   * 若当前轮次尚无已结算请求则返回空汇总，绝不把上一轮当成本轮。
   */
  sessionCostSummary(
    sessionId: string,
    activeTurnId?: string,
    conversion?: { targetCurrency: string; fallbackRates?: readonly ExchangeRateRef[] },
  ): {
    sessionCostSummary: MultiCurrencyCostSummary;
    turnCostSummary: MultiCurrencyCostSummary;
  } {
    const recordsById = new Map<string, PersistedTaskBudgetRecord>();
    const persisted = (this.persistence as { listSessionTaskBudgetLedgers?: (sid: string) => PersistedTaskBudgetRecord[] } | undefined)
      ?.listSessionTaskBudgetLedgers?.(sessionId) ?? [];
    for (const rec of persisted) recordsById.set(rec.logicalTaskId, this.normalizeLoadedRecord(rec).record);
    for (const rec of this.records.values()) {
      if (rec.sessionId === sessionId) recordsById.set(rec.logicalTaskId, rec);
    }

    let sessionSummary = emptyMultiCurrencyCostSummary();
    let turnSummary = emptyMultiCurrencyCostSummary();
    const sessionBreakdowns: RequestCostBreakdown[] = [];
    const turnBreakdowns: RequestCostBreakdown[] = [];
    const sessionArchivedLedgers: Array<ArchivedConversionLedger | undefined> = [];
    const turnArchivedLedgers: Array<ArchivedConversionLedger | undefined> = [];
    for (const rec of recordsById.values()) {
      if (rec.archivedConversionLedger) sessionArchivedLedgers.push(rec.archivedConversionLedger);
      if (rec.costSummary) {
        sessionSummary = mergeMultiCurrencyCostSummaries(sessionSummary, rec.costSummary);
        for (const s of Object.values(rec.settledRequests ?? {})) {
          if (s.costBreakdown) sessionBreakdowns.push(s.costBreakdown);
        }
      } else if (rec.knownCostRequests > 0 && rec.knownCostSumUsd > 0) {
        // 旧记录未含多币种快照时，标记为估算下界 USD（不含历史汇率快照，换算时仅作当前参考）
        const legacyBreakdown: RequestCostBreakdown = {
          currency: 'USD',
          total: Math.round(rec.knownCostSumUsd * 1_000_000) / 1_000_000,
          inputCost: 0,
          outputCost: 0,
          cacheReadCost: 0,
          cacheWriteCost: 0,
          status: rec.unknownCostRequests > 0 ? 'partial' : 'estimated',
          billingMode: 'payg',
          source: 'official',
          verified: false,
        };
        addBreakdownToCostSummary(sessionSummary, legacyBreakdown, 1);
        sessionBreakdowns.push(legacyBreakdown);
      }
      if (activeTurnId) {
        const archivedTurn = rec.archivedTurnCostSummaries?.[activeTurnId];
        if (archivedTurn) {
          turnSummary = mergeMultiCurrencyCostSummaries(turnSummary, archivedTurn);
        }
        if (rec.archivedTurnConversionLedgers?.[activeTurnId]) {
          turnArchivedLedgers.push(rec.archivedTurnConversionLedgers[activeTurnId]);
        }
        for (const s of Object.values(rec.settledRequests ?? {})) {
          if (s.turnId !== activeTurnId) continue;
          if (s.costBreakdown) {
            addBreakdownToCostSummary(turnSummary, s.costBreakdown, 1);
            turnBreakdowns.push(s.costBreakdown);
          }
        }
      }
    }
    if (conversion?.targetCurrency) {
      const sessionConverted = computeHistoricalConvertedEstimate(
        sessionBreakdowns,
        conversion.targetCurrency,
        conversion.fallbackRates,
        sessionArchivedLedgers,
      );
      if (sessionConverted) {
        sessionSummary = { ...sessionSummary, convertedEstimate: sessionConverted };
      }
      const turnConverted = computeHistoricalConvertedEstimate(
        turnBreakdowns,
        conversion.targetCurrency,
        conversion.fallbackRates,
        turnArchivedLedgers,
      );
      if (turnConverted) {
        turnSummary = { ...turnSummary, convertedEstimate: turnConverted };
      }
    }
    return { sessionCostSummary: sessionSummary, turnCostSummary: turnSummary };
  }

  /** 构建对外只读的预算状态快照（可选按每笔请求冻结汇率快照附带目标显示币种换算估算）。 */
  snapshot(
    logicalTaskId: string,
    conversion?: { targetCurrency: string; fallbackRates?: readonly ExchangeRateRef[] },
  ): TaskBudgetSnapshot | undefined {
    const record = this.loadRecord(logicalTaskId);
    if (!record) return undefined;
    const { knownCostUsd, costStatus } = this.costStatusOf(record);
    const maxCost = record.limits.maxCostUsd ?? null;
    const cacheCoverage = this.cacheCoverageOf(record);
    const cacheHitRate = computeWeightedHitRate(
      record.cacheReadTokens,
      record.reportedInputTokens,
      record.reportedCacheRequests,
    );
    const guarded = this.guardedTotals(record);
    const inFlight = this.activeTotals(record);
    const hasVerifiedPricingSource = Boolean(this.pricingResolver || this.unifiedPricingResolver) ||
      (record.requests > 0 && !record.unverifiedPricingSeen);
    const hardCostGuaranteed = record.controlMode === 'enforced_pre_request' &&
      hasVerifiedPricingSource &&
      !record.unknownPriceSeen &&
      !record.unverifiedPricingSeen &&
      !record.estimatedInputSeen &&
      !record.estimatedOutputBoundSeen &&
      record.unknownCostRequests === 0 &&
      record.usageUnknownRequests === 0;
    const budgetGuardKind: TaskBudgetSnapshot['budgetGuardKind'] =
      record.controlMode === 'advisory_stream'
        ? 'advisory_stream'
        : hardCostGuaranteed
          ? 'exact_known_pricing'
          : 'estimated_pre_request';
    const hasConfiguredTokenLimit =
      (record.limits.maxTotalInputTokens !== null && record.limits.maxTotalInputTokens > 0) ||
      (record.limits.maxUncachedInputTokens !== null && record.limits.maxUncachedInputTokens > 0);
    const hasConfiguredCostLimit = maxCost !== null && maxCost > 0;
    const limitsConfigured = hasConfiguredTokenLimit || hasConfiguredCostLimit;
    const anomalyWarnings: string[] = [];
    if (
      !limitsConfigured &&
      record.uncachedInputTokens >= ANOMALY_UNCACHED_TOKEN_THRESHOLD &&
      cacheHitRate !== null &&
      cacheHitRate < ANOMALY_LOW_CACHE_HIT_RATE_PERCENT
    ) {
      anomalyWarnings.push(
        `异常消耗预警（仅提醒不暂停）：当前未命中输入已达 ${record.uncachedInputTokens.toLocaleString()} Token，且缓存命中率仅 ${cacheHitRate.toFixed(1)}%。`,
      );
    }
    return {
      logicalTaskId: record.logicalTaskId,
      status: record.status,
      controlMode: record.controlMode,
      hardCostGuaranteed,
      budgetGuardKind,
      limitsConfigured,
      ...(anomalyWarnings.length ? { anomalyWarnings } : {}),
      limits: { ...record.limits, maxGenerationRequests: null },
      used: {
        agentExecutions: record.agentExecutions,
        generationRequests: record.requests,
        totalInputTokens: record.totalInputTokens,
        reportedInputTokens: record.reportedInputTokens,
        uncachedInputTokens: record.uncachedInputTokens,
        cacheReadTokens: record.cacheReadTokens,
        cacheCreationTokens: record.cacheCreationTokens,
        cacheCoverage,
        cacheHitRate,
        outputTokens: record.outputTokens,
        knownCostUsd,
        costStatus,
        ...(record.costSummary ? {
          costSummary: (() => {
            const cloned = structuredClone(record.costSummary);
            if (conversion?.targetCurrency) {
              const breakdowns = Object.values(record.settledRequests ?? {})
                .map(s => s.costBreakdown)
                .filter((b): b is RequestCostBreakdown => Boolean(b));
              const converted = computeHistoricalConvertedEstimate(
                breakdowns,
                conversion.targetCurrency,
                conversion.fallbackRates,
                [record.archivedConversionLedger],
              );
              if (converted) cloned.convertedEstimate = converted;
            }
            return cloned;
          })(),
        } : {}),
        usageCompleteness: this.usageCompletenessOf(record),
        ...(guarded.estimatedFallbackInputTokens > 0 ? { estimatedTokensIncluded: guarded.estimatedFallbackInputTokens } : {}),
        ...(inFlight.staleInFlight > 0 ? { unreconciledInFlightRequests: inFlight.staleInFlight } : {}),
      },
      remaining: {
        generationRequests: null,
        totalInputTokens: record.limits.maxTotalInputTokens !== null && record.limits.maxTotalInputTokens > 0
          ? Math.max(0, record.limits.maxTotalInputTokens - guarded.inputTokens - inFlight.inputTokens)
          : null,
        uncachedInputTokens: record.limits.maxUncachedInputTokens !== null && record.limits.maxUncachedInputTokens > 0
          ? Math.max(0, record.limits.maxUncachedInputTokens - guarded.uncachedTokens - inFlight.uncachedTokens)
          : null,
        costUsd: maxCost !== null && maxCost > 0 && knownCostUsd !== null
          ? Math.max(0, Math.round((maxCost - guarded.costUsd) * 1_000_000) / 1_000_000)
          : null,
      },
      warningDimensions: record.warningDimensions.filter(dim => dim !== 'requests'),
      ...(record.pauseDimension ? { pauseDimension: record.pauseDimension } : {}),
      ...(record.pauseReason ? { pauseReason: record.pauseReason } : {}),
      ...(record.checkpointId ? { checkpointId: record.checkpointId } : {}),
      increaseHistory: record.increaseHistory.map(item => ({ ...item })),
      updatedAt: record.updatedAt,
    };
  }

  /**
   * 迁移旧账本缺失的阶段级冻结汇率归档账本（确保读、淘汰、补报三条路径都基于完整基线）：
   * - 唯一归档阶段：直接完整复制记录级 archivedConversionLedger，后续新淘汰与补报严格守恒；
   * - 多归档阶段：先计入归属该阶段的 archivedCorrectableRequests 真实冻结快照（确保补报差额抵消守恒），
   *   其余无阶段汇率依据的旧归档金额以无快照合成明细写入 fallbackSourceTotals（诚实标为 mixed / current_reference）。
   */
  private initializeLegacyBreakdownConversionLedgers(record: PersistedTaskBudgetRecord): void {
    const archivedSummaries = record.archivedBreakdownCostSummaries;
    if (!archivedSummaries) return;
    const allKeys = Object.keys(archivedSummaries);
    if (!allKeys.length) return;
    const existingLedgers = record.archivedBreakdownConversionLedgers ?? {};
    const missingKeys = allKeys.filter(key => !existingLedgers[key]);
    if (!missingKeys.length) return;

    record.archivedBreakdownConversionLedgers = existingLedgers;
    if (allKeys.length === 1 && missingKeys.length === 1 && record.archivedConversionLedger) {
      existingLedgers[missingKeys[0]] = structuredClone(record.archivedConversionLedger);
      return;
    }

    const targetCurrencies = [...new Set([
      'USD',
      'CNY',
      ...Object.keys(record.archivedConversionLedger ?? {}),
    ])];
    for (const key of missingKeys) {
      const bLedger: ArchivedConversionLedger = {};
      const coveredScaledByCurrency: Record<string, number> = {};
      for (const req of Object.values(record.archivedCorrectableRequests ?? {})) {
        if (req.breakdownKey !== key || !req.costBreakdown) continue;
        if (req.costBreakdown.total === null || !Number.isFinite(req.costBreakdown.total)) continue;
        addBreakdownToArchivedConversionLedger(bLedger, req.costBreakdown, targetCurrencies, 1);
        const code = (req.costBreakdown.currency || 'USD').trim().toUpperCase();
        coveredScaledByCurrency[code] = (coveredScaledByCurrency[code] ?? 0)
          + Math.round(req.costBreakdown.total * 100_000_000);
      }
      for (const bucket of Object.values(archivedSummaries[key].byCurrency)) {
        const code = (bucket.currency || 'USD').trim().toUpperCase();
        const remScaled = Math.round(bucket.total * 100_000_000) - (coveredScaledByCurrency[code] ?? 0);
        const remTotal = Math.round(remScaled) / 100_000_000;
        if (remTotal <= 0) continue;
        const synthetic: RequestCostBreakdown = {
          currency: bucket.currency,
          total: remTotal,
          inputCost: 0,
          outputCost: 0,
          cacheReadCost: 0,
          cacheWriteCost: 0,
          status: bucket.incomplete ? 'partial' : (bucket.hasEstimated ? 'estimated' : 'exact'),
          billingMode: 'payg',
          source: bucket.sources[0] ?? 'official',
          verified: false,
        };
        addBreakdownToArchivedConversionLedger(bLedger, synthetic, targetCurrencies, 1);
      }
      existingLedgers[key] = bLedger;
    }
  }

  /** 返回按阶段/尝试分组的用量明细（可选附带按请求冻结汇率快照聚合的目标币种估算值）。 */
  breakdowns(
    logicalTaskId: string,
    conversion?: { targetCurrency: string; fallbackRates?: readonly ExchangeRateRef[] },
  ): TaskBudgetBreakdownItem[] {
    const record = this.loadRecord(logicalTaskId);
    if (!record) return [];
    this.initializeLegacyBreakdownConversionLedgers(record);
    const settledList = conversion?.targetCurrency ? Object.values(record.settledRequests ?? {}) : [];
    return Object.values(record.breakdowns).map(item => {
      const cloned: TaskBudgetBreakdownItem = { ...item };
      if (conversion?.targetCurrency && item.costSummary) {
        const costSummary = structuredClone(item.costSummary);
        const itemBreakdowns = settledList
          .filter(s => s.breakdownKey === item.key && s.costBreakdown)
          .map(s => s.costBreakdown!);
        const archivedLedger = record.archivedBreakdownConversionLedgers?.[item.key];
        const converted = computeHistoricalConvertedEstimate(
          itemBreakdowns,
          conversion.targetCurrency,
          conversion.fallbackRates,
          archivedLedger ? [archivedLedger] : undefined,
        );
        if (converted) costSummary.convertedEstimate = converted;
        cloned.costSummary = costSummary;
      }
      return cloned;
    });
  }

  /**
   * 在旧账本加载稳态时一次性兼容初始化缺失的阶段缓存计数器：
   * 1. 活跃窗口完整覆盖（无淘汰遗漏）-> 精确统计；
   * 2. 全账本 100% 上报或 100% 未上报 -> 数学确证；
   * 3. 恰有唯一 1 个缺失阶段且全账本守恒方程自洽 -> 从顶层汇总精确还原（含已淘汰历史）；
   * 4. 多阶段同时存在淘汰遗漏且混合上报/未上报 -> 标记 legacyIncomplete，仅使用同口径可确证分子分母并保留 partial/unknown，绝不伪造完整计数或跳到 100%。
   */
  private initializeLegacyBreakdownCacheCounters(record: PersistedTaskBudgetRecord): void {
    const breakdownEntries = Object.entries(record.breakdowns ?? {});
    if (!breakdownEntries.length) return;
    record.breakdownCacheCounters ??= {};
    const missingKeys = breakdownEntries
      .map(([key]) => key)
      .filter(key => !record.breakdownCacheCounters![key]);
    if (!missingKeys.length) return;

    type ActiveStats = {
      count: number;
      input: number;
      cacheRead: number;
      reportedIn: number;
      reportedRead: number;
      reportedReqs: number;
      unreportedReqs: number;
      reconIn: number;
      reconRead: number;
      reconReportedIn: number;
      reconReportedRead: number;
    };
    const statsByKey = new Map<string, ActiveStats>();
    const getStats = (key: string): ActiveStats => {
      let s = statsByKey.get(key);
      if (!s) {
        s = {
          count: 0, input: 0, cacheRead: 0,
          reportedIn: 0, reportedRead: 0, reportedReqs: 0, unreportedReqs: 0,
          reconIn: 0, reconRead: 0, reconReportedIn: 0, reconReportedRead: 0,
        };
        statsByKey.set(key, s);
      }
      return s;
    };

    for (const s of Object.values(record.settledRequests ?? {})) {
      const st = getStats(s.breakdownKey);
      st.count += 1;
      st.input += s.inputTokens;
      st.cacheRead += s.cacheReadTokens;
      if (s.inputTokens <= 0) continue;
      if (s.cacheReported) {
        st.reportedReqs += 1;
        st.reportedIn += s.inputTokens;
        st.reportedRead += s.cacheReadTokens;
      } else {
        st.unreportedReqs += 1;
      }
    }
    for (const recon of Object.values(record.reconciledTurns ?? {})) {
      if (!recon.deltaBreakdownKey) continue;
      const st = getStats(recon.deltaBreakdownKey);
      const dIn = recon.appliedDeltaIn ?? 0;
      const dRead = recon.appliedDeltaRead ?? 0;
      st.reconIn += dIn;
      st.reconRead += dRead;
      if (recon.cacheReported && dIn > 0) {
        st.reconReportedIn += dIn;
        st.reconReportedRead += dRead;
      }
    }

    const ledgerAllReported = record.requests > 0
      && record.unreportedCacheRequests === 0
      && record.reportedInputTokens === record.totalInputTokens
      && record.reportedCacheRequests === record.requests;
    const ledgerAllUnreported = record.reportedCacheRequests === 0
      && record.reportedInputTokens === 0;

    const unresolved: string[] = [];
    for (const key of missingKeys) {
      const item = record.breakdowns[key];
      const st = getStats(key);
      const fullyCovered = st.count === item.generationRequests
        && st.input + st.reconIn === item.inputTokens
        && st.cacheRead + st.reconRead === item.cacheReadTokens;
      if (fullyCovered) {
        record.breakdownCacheCounters[key] = {
          reportedInputTokens: st.reportedIn + st.reconReportedIn,
          reportedCacheRequests: st.reportedReqs,
          unreportedCacheRequests: st.unreportedReqs,
        };
      } else if (ledgerAllReported) {
        record.breakdownCacheCounters[key] = {
          reportedInputTokens: item.inputTokens,
          reportedCacheRequests: item.generationRequests,
          unreportedCacheRequests: 0,
        };
      } else if (ledgerAllUnreported) {
        record.breakdownCacheCounters[key] = {
          reportedInputTokens: 0,
          reportedCacheRequests: 0,
          unreportedCacheRequests: item.generationRequests,
        };
      } else {
        unresolved.push(key);
      }
    }

    // 尝试用全账本守恒方程唯一还原仅存的 1 个缺失阶段。
    if (unresolved.length === 1) {
      const targetKey = unresolved[0];
      const item = record.breakdowns[targetKey];
      const st = getStats(targetKey);
      const sumAllInput = breakdownEntries.reduce((sum, [, b]) => sum + b.inputTokens, 0);
      const sumAllReqs = breakdownEntries.reduce((sum, [, b]) => sum + b.generationRequests, 0);
      let sumOtherReportedIn = 0;
      let sumOtherReportedReqs = 0;
      let sumOtherUnreportedReqs = 0;
      let othersExact = true;
      for (const [key] of breakdownEntries) {
        if (key === targetKey) continue;
        const c = record.breakdownCacheCounters[key];
        if (!c || c.legacyIncomplete) {
          othersExact = false;
          break;
        }
        sumOtherReportedIn += c.reportedInputTokens;
        sumOtherReportedReqs += c.reportedCacheRequests;
        sumOtherUnreportedReqs += c.unreportedCacheRequests;
      }
      if (othersExact && sumAllInput === record.totalInputTokens && sumAllReqs === record.requests) {
        const remReportedIn = record.reportedInputTokens - sumOtherReportedIn;
        const remReportedReqs = record.reportedCacheRequests - sumOtherReportedReqs;
        const remUnreportedReqs = record.unreportedCacheRequests - sumOtherUnreportedReqs;
        if (
          remReportedIn >= st.reportedIn + st.reconReportedIn
          && remReportedIn <= item.inputTokens
          && remReportedReqs >= st.reportedReqs
          && remUnreportedReqs >= st.unreportedReqs
          && remReportedReqs + remUnreportedReqs <= item.generationRequests
          && item.cacheReadTokens <= remReportedIn
        ) {
          record.breakdownCacheCounters[targetKey] = {
            reportedInputTokens: remReportedIn,
            reportedCacheRequests: remReportedReqs,
            unreportedCacheRequests: remUnreportedReqs,
          };
          unresolved.length = 0;
        }
      }
    }

    // 多阶段同时淘汰且混合上报/未上报：诚实标记不完整，分子分母仅取窗口内同口径可确证值。
    for (const key of unresolved) {
      const st = getStats(key);
      record.breakdownCacheCounters[key] = {
        reportedInputTokens: st.reportedIn + st.reconReportedIn,
        reportedCacheRequests: st.reportedReqs,
        unreportedCacheRequests: st.unreportedReqs,
        legacyIncomplete: true,
        trackedCacheReadTokens: st.reportedRead + st.reconReportedRead,
      };
    }

    for (const key of missingKeys) {
      this.refreshBreakdownCacheMetrics(record, key);
    }
  }

  /**
   * 获取或新建空阶段的持久化缓存计数器（已有旧阶段已在 normalizeLoadedRecord 一次性兼容初始化）。
   */
  private ensureBreakdownCacheCounter(record: PersistedTaskBudgetRecord, breakdownKey: string) {
    record.breakdownCacheCounters ??= {};
    let counter = record.breakdownCacheCounters[breakdownKey];
    if (!counter) {
      counter = { reportedInputTokens: 0, reportedCacheRequests: 0, unreportedCacheRequests: 0 };
      record.breakdownCacheCounters[breakdownKey] = counter;
    }
    return counter;
  }

  /** 按持久化缓存计数器统一刷新阶段明细的 reportedInputTokens、cacheCoverage 与加权 cacheHitRate。 */
  private refreshBreakdownCacheMetrics(record: PersistedTaskBudgetRecord, breakdownKey: string): void {
    const item = record.breakdowns[breakdownKey];
    if (!item) return;
    const counter = this.ensureBreakdownCacheCounter(record, breakdownKey);
    item.reportedInputTokens = counter.reportedInputTokens;
    if (counter.legacyIncomplete) {
      // 旧账本多阶段已淘汰缺失历史依据：永不伪造 complete，分子分母严格同口径避免跳到 100%。
      item.cacheCoverage = counter.reportedCacheRequests <= 0 ? 'unknown' : 'partial';
      item.cacheHitRate = computeWeightedHitRate(
        counter.trackedCacheReadTokens ?? 0,
        counter.reportedInputTokens,
        counter.reportedCacheRequests,
      );
      return;
    }
    item.cacheCoverage = counter.reportedCacheRequests <= 0
      ? 'unknown'
      : counter.unreportedCacheRequests <= 0
        ? 'complete'
        : 'partial';
    item.cacheHitRate = computeWeightedHitRate(
      item.cacheReadTokens,
      counter.reportedInputTokens,
      counter.reportedCacheRequests,
    );
  }

  /** 判断某逻辑任务当前是否已处于预算暂停态（用于派单/续跑前置拦截）。 */
  isPaused(logicalTaskId: string): boolean {
    return this.snapshot(logicalTaskId)?.status === 'paused';
  }

  /** 若已预算暂停则立即抛出 BudgetExhaustedError。 */
  assertNotPaused(logicalTaskId: string) {
    const snap = this.snapshot(logicalTaskId);
    if (snap && snap.status === 'paused') {
      throw new BudgetExhaustedError(
        logicalTaskId,
        snap.pauseDimension ?? 'total_input_tokens',
        snap,
        snap.pauseReason ?? '本次任务预算已耗尽，已暂停后续执行；请确认增加预算后从检查点继续',
      );
    }
  }

  /** 初始化或绑定任务预算上限（仅在尚无记录时生效，重启/重试绝不归零）。 */
  ensureTask(ctx: TaskBudgetContext, limitsOverride?: Partial<TaskBudgetLimit>): TaskBudgetSnapshot {
    const record = this.getOrCreate(ctx, limitsOverride);
    this.persist(record);
    return this.snapshot(ctx.logicalTaskId)!;
  }

  /** 记录一次 Agent 执行（与内部 API 请求次数严格区分）。 */
  recordAgentExecution(ctx: TaskBudgetContext) {
    const record = this.getOrCreate(ctx);
    record.agentExecutions += 1;
    const item = this.ensureBreakdown(record, ctx);
    item.agentExecutions += 1;
    this.persist(record);
  }

  /** 记录可恢复检查点标识。 */
  setCheckpoint(logicalTaskId: string, checkpointId: string) {
    const record = this.loadRecord(logicalTaskId);
    if (!record) return;
    record.checkpointId = checkpointId;
    this.persist(record);
  }

  private ensureBreakdown(record: PersistedTaskBudgetRecord, ctx: TaskBudgetContext): TaskBudgetBreakdownItem {
    const phase = ctx.phase ?? 'main';
    const key = [phase, ctx.stageId ?? '', ctx.attempt ?? 1, ctx.harnessId ?? '', ctx.modelId ?? ''].join('|');
    let item = record.breakdowns[key];
    if (!item) {
      item = {
        key,
        phase,
        ...(ctx.attempt !== undefined ? { attempt: ctx.attempt } : {}),
        ...(ctx.stageId ? { stageId: ctx.stageId } : {}),
        ...(ctx.harnessId ? { harnessId: ctx.harnessId } : {}),
        ...(ctx.modelSource ? { modelSource: ctx.modelSource } : {}),
        ...(ctx.providerName ? { providerName: ctx.providerName } : {}),
        ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
        agentExecutions: 0,
        generationRequests: 0,
        inputTokens: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        cacheHitRate: null,
        knownCostUsd: null,
        costStatus: 'unknown',
        usageCompleteness: 'unknown',
        controlMode: ctx.controlMode ?? record.controlMode,
      };
      record.breakdowns[key] = item;
    }
    return item;
  }

  private checkDimension(
    record: PersistedTaskBudgetRecord,
    projected: { requests: number; inputTokens: number; uncachedTokens: number; costUsd: number },
  ): TaskBudgetDimension | undefined {
    const { limits } = record;
    // 已取消默认请求次数与默认 Token 硬上限；仅当用户明确设置了对应正数上限时才触发拦截。
    if (limits.maxTotalInputTokens !== null && limits.maxTotalInputTokens > 0 && projected.inputTokens > limits.maxTotalInputTokens) {
      return 'total_input_tokens';
    }
    if (limits.maxUncachedInputTokens !== null && limits.maxUncachedInputTokens > 0 && projected.uncachedTokens > limits.maxUncachedInputTokens) {
      return 'uncached_input_tokens';
    }
    if (limits.maxCostUsd !== null && limits.maxCostUsd !== undefined && limits.maxCostUsd > 0 && projected.costUsd > limits.maxCostUsd) {
      return 'cost_usd';
    }
    return undefined;
  }

  private evaluateWarnings(record: PersistedTaskBudgetRecord) {
    const ratio = record.limits.warningRatio ?? 0.75;
    const guarded = this.guardedTotals(record);
    const checks: Array<[TaskBudgetDimension, number, number | null | undefined]> = [
      ['total_input_tokens', guarded.inputTokens, record.limits.maxTotalInputTokens],
      ['uncached_input_tokens', guarded.uncachedTokens, record.limits.maxUncachedInputTokens],
      ['cost_usd', guarded.costUsd, record.limits.maxCostUsd],
    ];
    for (const [dim, used, limit] of checks) {
      if (limit === null || limit === undefined || limit <= 0) continue;
      if (used >= limit * ratio && !record.warningDimensions.includes(dim)) {
        record.warningDimensions.push(dim);
        const snap = this.snapshot(record.logicalTaskId)!;
        this.onWarning?.(snap, dim);
      }
    }
  }

  private pause(record: PersistedTaskBudgetRecord, dimension: TaskBudgetDimension, reason: string) {
    const wasPaused = record.status === 'paused';
    record.status = 'paused';
    record.pauseDimension = dimension;
    record.pauseReason = sanitizeReason(reason);
    this.persist(record);
    if (record.sessionId) {
      this.bindSessionLogicalTask(
        record.sessionId,
        record.logicalTaskId,
        'paused',
        inferSourceKind(record.logicalTaskId, record.kind),
      );
    }
    if (!wasPaused) {
      this.onPaused?.(this.snapshot(record.logicalTaskId)!);
    }
  }

  private pushRecentRequest(record: PersistedTaskBudgetRecord, entry: PersistedBudgetRequestRecord) {
    record.recentRequests.push(entry);
    if (record.recentRequests.length > MAX_RECENT_REQUESTS) {
      record.recentRequests.splice(0, record.recentRequests.length - MAX_RECENT_REQUESTS);
    }
  }

  private removePersistedReservation(record: PersistedTaskBudgetRecord, reservationId: string) {
    if (!record.inFlightReservations?.length) return;
    record.inFlightReservations = record.inFlightReservations.filter(item => item.reservationId !== reservationId);
  }

  /**
   * 同步原子预留一次模型生成请求额度，并严格持久化在途预留记录。
   * - 发送前保守估算未命中输入与已知模型费用，避免硬上限被穿透；
   * - 写库失败立即回滚并抛错阻止上游请求。
   */
  reserveRequest(
    ctx: TaskBudgetContext,
    options: {
      requestId?: string;
      estimatedInputTokens?: number;
      estimatedUncachedTokens?: number;
      estimatedOutputTokens?: number;
      maxOutputTokens?: number;
      /** 是否来自精确 tokenizer 计数；默认 false（近似估算将按保守安全系数上浮并禁用硬保证宣称）。 */
      inputTokenExact?: boolean;
      /** 单价是否来自实际供应商连接的已确认费率；默认 false（参考目录单价仅作估算保护）。 */
      pricingVerified?: boolean;
      limitsOverride?: Partial<TaskBudgetLimit>;
    } = {},
  ): TaskBudgetReservation {
    const record = this.getOrCreate(ctx, options.limitsOverride);
    const estInput = Math.max(0, Math.trunc(options.estimatedInputTokens ?? 0));
    const inputTokenExact = options.inputTokenExact === true;
    if (!inputTokenExact) {
      record.estimatedInputSeen = true;
    }
    // 发送前硬预算一律按冷启动 100% 未命中保守预留，禁止借用旧模型高缓存命中率。
    const estUncached = this.estimateUncachedTokens(record, estInput, options.estimatedUncachedTokens);
    const explicitMaxOut = typeof options.maxOutputTokens === 'number' && Number.isFinite(options.maxOutputTokens) && options.maxOutputTokens > 0
      ? Math.trunc(options.maxOutputTokens)
      : undefined;
    const explicitEstOut = typeof options.estimatedOutputTokens === 'number' && Number.isFinite(options.estimatedOutputTokens) && options.estimatedOutputTokens >= 0
      ? Math.trunc(options.estimatedOutputTokens)
      : undefined;
    const conservativeOutput = explicitMaxOut ?? explicitEstOut ?? DEFAULT_CONSERVATIVE_OUTPUT_RESERVE;
    if (explicitMaxOut === undefined && explicitEstOut === undefined) {
      record.estimatedOutputBoundSeen = true;
    }
    const pricingRecord = this.resolvePricingRecord(ctx);
    // 请求启动时立即冻结价格快照（null 明确表示启动时价格未知）；后续 settle/updateStream/重启恢复一律沿用。
    const frozenSnapshot: ModelPricingRecord | null =
      pricingRecord && pricingRecord.source !== 'unknown'
        ? structuredClone(pricingRecord)
        : null;
    const pricingVerified = options.pricingVerified === true || Boolean(
      frozenSnapshot && frozenSnapshot.verified && frozenSnapshot.billingMode !== 'subscription',
    );
    if (!pricingVerified) {
      record.unverifiedPricingSeen = true;
    }
    // 仅 USD 费率参与既有 USD 硬费用预留；阶梯价取各档最保守最高单价，避免超配穿透上限。
    let pricing: ModelPricing | undefined;
    if (frozenSnapshot && frozenSnapshot.currency === 'USD' && frozenSnapshot.billingMode !== 'unknown') {
      const tiers = frozenSnapshot.tiers?.length ? frozenSnapshot.tiers : [];
      const inRate = Math.max(
        frozenSnapshot.inputPerMillion ?? 0,
        ...tiers.map(t => t.inputPerMillion),
      );
      const outRate = Math.max(
        frozenSnapshot.outputPerMillion ?? 0,
        ...tiers.map(t => t.outputPerMillion),
      );
      const readCandidates = [
        ...(frozenSnapshot.cacheReadPerMillion !== undefined ? [frozenSnapshot.cacheReadPerMillion] : []),
        ...tiers.flatMap(t => t.cacheReadPerMillion !== undefined ? [t.cacheReadPerMillion] : []),
      ];
      const writeCandidates = [
        ...(frozenSnapshot.cacheWritePerMillion !== undefined ? [frozenSnapshot.cacheWritePerMillion] : []),
        ...tiers.flatMap(t => t.cacheWritePerMillion !== undefined ? [t.cacheWritePerMillion] : []),
      ];
      if (frozenSnapshot.billingMode === 'free' || inRate > 0 || outRate > 0 || frozenSnapshot.inputPerMillion !== undefined || frozenSnapshot.outputPerMillion !== undefined) {
        pricing = {
          inputPerMillionUsd: inRate,
          outputPerMillionUsd: outRate,
          ...(readCandidates.length ? { cacheReadPerMillionUsd: Math.max(...readCandidates) } : {}),
          ...(writeCandidates.length ? { cacheCreationPerMillionUsd: Math.max(...writeCandidates) } : {}),
        };
      }
    }
    const estCostUsd = pricing
      ? computeConservativeReserveCostUsd(pricing, {
          estimatedInputTokens: estInput,
          estimatedUncachedTokens: estUncached,
          conservativeOutputTokens: conservativeOutput,
          inputTokenExact,
        })
      : 0;
    if (!pricing) {
      record.unknownPriceSeen = true;
    }

    if (record.status === 'paused') {
      const snap = this.snapshot(record.logicalTaskId)!;
      this.pushRecentRequest(record, {
        requestId: options.requestId ?? `blocked-${randomUUID()}`,
        at: new Date().toISOString(),
        phase: ctx.phase,
        stageId: ctx.stageId,
        harnessId: ctx.harnessId,
        modelSource: ctx.modelSource,
        providerName: ctx.providerName,
        modelId: ctx.modelId,
        source: 'relay',
        cacheReported: false,
        outcome: 'blocked',
        retryReason: ctx.retryReason,
      });
      throw new BudgetExhaustedError(
        record.logicalTaskId,
        record.pauseDimension ?? 'total_input_tokens',
        snap,
        record.pauseReason ?? '本次任务预算已耗尽，已拦截新模型请求；请增加预算后继续',
      );
    }

    const guarded = this.guardedTotals(record);
    const inFlight = this.activeTotals(record);
    const exceeded = this.checkDimension(record, {
      requests: guarded.requests + inFlight.requests + 1,
      inputTokens: guarded.inputTokens + inFlight.inputTokens + estInput,
      uncachedTokens: guarded.uncachedTokens + inFlight.uncachedTokens + estUncached,
      costUsd: guarded.costUsd + inFlight.costUsd + estCostUsd,
    });
    if (exceeded) {
      const reason = `已达到任务级${dimensionLabels[exceeded]}硬上限，已阻止新的模型生成请求并保留当前改动与恢复点。请确认增加预算后继续。`;
      this.pause(record, exceeded, reason);
      this.pushRecentRequest(record, {
        requestId: options.requestId ?? `blocked-${randomUUID()}`,
        at: new Date().toISOString(),
        phase: ctx.phase,
        stageId: ctx.stageId,
        harnessId: ctx.harnessId,
        modelSource: ctx.modelSource,
        providerName: ctx.providerName,
        modelId: ctx.modelId,
        source: 'relay',
        cacheReported: false,
        outcome: 'blocked',
        retryReason: ctx.retryReason,
      });
      throw new BudgetExhaustedError(record.logicalTaskId, exceeded, this.snapshot(record.logicalTaskId)!, reason);
    }

    const reservationId = randomUUID();
    const at = new Date().toISOString();
    const reservation: ActiveReservation = {
      reservationId,
      context: { ...ctx },
      requestId: options.requestId,
      estimatedInputTokens: estInput,
      estimatedUncachedTokens: estUncached,
      estimatedCostUsd: estCostUsd,
      pricingSnapshot: frozenSnapshot,
      pricingFrozenAt: at,
      streamInputTokens: 0,
      streamUncachedTokens: 0,
      streamCacheReadTokens: 0,
      streamCacheCreationTokens: 0,
      streamOutputTokens: 0,
      streamCostUsd: 0,
      settled: false,
      at,
    };

    record.inFlightReservations ??= [];
    const persistedEntry: PersistedInFlightReservation = {
      reservationId,
      ...(options.requestId ? { requestId: options.requestId } : {}),
      ...(ctx.modelId ? { modelId: ctx.modelId } : {}),
      pricingSnapshot: frozenSnapshot ? structuredClone(frozenSnapshot) : null,
      pricingFrozenAt: at,
      estimatedInputTokens: estInput,
      estimatedUncachedTokens: estUncached,
      estimatedCostUsd: estCostUsd,
      phase: ctx.phase ?? 'main',
      at,
    };
    this.reservations.set(reservationId, reservation);
    record.inFlightReservations.push(persistedEntry);
    try {
      this.persistStrict(record);
    } catch (error) {
      // 写库失败立即回滚内存预留并抛出异常，严禁吞错放行上游请求。
      this.reservations.delete(reservationId);
      this.removePersistedReservation(record, reservationId);
      throw new ApiError(
        50001,
        `无法持久化任务预算预留，已阻止模型请求以防预算失控：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return {
      reservationId,
      logicalTaskId: record.logicalTaskId,
      requestId: options.requestId,
      updateStream: usage => {
        if (reservation.settled) return;
        const input = finiteNonNegative(usage.inputTokens);
        const read = finiteNonNegative(usage.cacheReadInputTokens);
        const creation = finiteNonNegative(usage.cacheCreationInputTokens);
        const uncached = finiteNonNegative(usage.uncachedInputTokens) ??
          (input !== undefined ? Math.max(0, input - (read ?? 0) - (creation ?? 0)) : undefined);
        const output = finiteNonNegative(usage.outputTokens);
        if (input !== undefined) reservation.streamInputTokens = Math.max(reservation.streamInputTokens, input);
        if (uncached !== undefined) reservation.streamUncachedTokens = Math.max(reservation.streamUncachedTokens, uncached);
        if (read !== undefined) reservation.streamCacheReadTokens = Math.max(reservation.streamCacheReadTokens, read);
        if (creation !== undefined) reservation.streamCacheCreationTokens = Math.max(reservation.streamCacheCreationTokens, creation);
        if (output !== undefined) reservation.streamOutputTokens = Math.max(reservation.streamOutputTokens, output);
        // 流式阶段严格沿用请求启动时冻结的价格快照，禁止重查最新费率。
        const streamCostResult = computeNormalizedRequestCost(reservation.pricingSnapshot ?? undefined, {
          inputTokens: reservation.streamInputTokens || undefined,
          uncachedInputTokens: reservation.streamUncachedTokens || undefined,
          cacheReadInputTokens: reservation.streamCacheReadTokens || undefined,
          cacheCreationInputTokens: reservation.streamCacheCreationTokens || undefined,
          outputTokens: reservation.streamOutputTokens || undefined,
          cacheReported: Boolean(usage.cacheReported),
          cacheCreationReported: Boolean(usage.cacheCreationReported),
        });
        if (reservation.pricingSnapshot?.currency === 'USD' && streamCostResult.total !== null) {
          reservation.streamCostUsd = Math.max(reservation.streamCostUsd, streamCostResult.total);
        }
        const g = this.guardedTotals(record);
        const liveTotals = this.activeTotals(record);
        const dim = this.checkDimension(record, {
          requests: g.requests + liveTotals.requests,
          inputTokens: g.inputTokens + liveTotals.inputTokens,
          uncachedTokens: g.uncachedTokens + liveTotals.uncachedTokens,
          costUsd: g.costUsd + liveTotals.costUsd,
        });
        if (dim) {
          this.pause(record, dim, `流式用量实时达到任务级${dimensionLabels[dim]}硬上限，已触发预算暂停并禁止后续请求。`);
        }
      },
      settle: usage => {
        if (reservation.settled) return;
        reservation.settled = true;
        this.reservations.delete(reservationId);
        this.removePersistedReservation(record, reservationId);
        // 结算时严格沿用启动时冻结的 pricingSnapshot（含 null 未知态），绝不重新查价。
        const frozenSnap = reservation.pricingSnapshot ?? undefined;
        if (frozenSnap && !frozenSnap.verified) record.unverifiedPricingSeen = true;
        this.commitSettledRequest(record, reservation, usage, undefined, false, Boolean(frozenSnap?.verified));
      },
      cancel: () => {
        if (reservation.settled) return;
        reservation.settled = true;
        this.reservations.delete(reservationId);
        this.removePersistedReservation(record, reservationId);
        this.persist(record);
      },
    };
  }

  /** 精准撤销一条先到的终态合成记录（当同 turnKey 的真实请求明细乱序后到时调用）。 */
  private rollbackSettledSynthetic(record: PersistedTaskBudgetRecord, syntheticId: string) {
    const syn = record.settledRequests?.[syntheticId];
    if (!syn || !syn.isSynthetic) return;
    record.requests = Math.max(0, record.requests - 1);
    if (syn.hasUsage) record.usageKnownRequests = Math.max(0, record.usageKnownRequests - 1);
    else {
      record.usageUnknownRequests = Math.max(0, record.usageUnknownRequests - 1);
      record.estimatedFallbackInputTokens = Math.max(0, (record.estimatedFallbackInputTokens ?? 0) - syn.estimatedFallbackInputTokens);
      record.estimatedFallbackUncachedTokens = Math.max(0, (record.estimatedFallbackUncachedTokens ?? 0) - syn.estimatedFallbackUncachedTokens);
      record.estimatedFallbackCostUsd = Math.max(0, (record.estimatedFallbackCostUsd ?? 0) - syn.estimatedFallbackCostUsd);
    }
    record.totalInputTokens = Math.max(0, record.totalInputTokens - syn.inputTokens);
    record.uncachedInputTokens = Math.max(0, record.uncachedInputTokens - syn.uncachedInputTokens);
    record.cacheReadTokens = Math.max(0, record.cacheReadTokens - syn.cacheReadTokens);
    record.cacheCreationTokens = Math.max(0, record.cacheCreationTokens - syn.cacheCreationTokens);
    record.outputTokens = Math.max(0, record.outputTokens - syn.outputTokens);
    if (syn.inputTokens > 0) {
      if (syn.cacheReported) {
        record.reportedCacheRequests = Math.max(0, record.reportedCacheRequests - 1);
        record.reportedInputTokens = Math.max(0, record.reportedInputTokens - syn.inputTokens);
      } else {
        record.unreportedCacheRequests = Math.max(0, record.unreportedCacheRequests - 1);
      }
    }
    if (syn.costKnown) {
      record.knownCostRequests = Math.max(0, record.knownCostRequests - 1);
      record.knownCostSumUsd = Math.max(0, record.knownCostSumUsd - syn.costUsd);
    } else {
      record.unknownCostRequests = Math.max(0, record.unknownCostRequests - 1);
    }
    const item = record.breakdowns[syn.breakdownKey];
    if (item) {
      if (syn.inputTokens > 0) {
        const bCounter = this.ensureBreakdownCacheCounter(record, syn.breakdownKey);
        if (syn.cacheReported) {
          bCounter.reportedCacheRequests = Math.max(0, bCounter.reportedCacheRequests - 1);
          bCounter.reportedInputTokens = Math.max(0, bCounter.reportedInputTokens - syn.inputTokens);
          if (bCounter.legacyIncomplete) {
            bCounter.trackedCacheReadTokens = Math.max(0, (bCounter.trackedCacheReadTokens ?? 0) - syn.cacheReadTokens);
          }
        } else {
          bCounter.unreportedCacheRequests = Math.max(0, bCounter.unreportedCacheRequests - 1);
        }
      }
      item.generationRequests = Math.max(0, item.generationRequests - 1);
      item.inputTokens = Math.max(0, item.inputTokens - syn.inputTokens);
      item.uncachedInputTokens = Math.max(0, item.uncachedInputTokens - syn.uncachedInputTokens);
      item.cacheReadTokens = Math.max(0, item.cacheReadTokens - syn.cacheReadTokens);
      item.cacheCreationTokens = Math.max(0, item.cacheCreationTokens - syn.cacheCreationTokens);
      item.outputTokens = Math.max(0, item.outputTokens - syn.outputTokens);
      if (syn.costKnown && item.knownCostUsd !== null) {
        const nextCost = Math.max(0, Math.round((item.knownCostUsd - syn.costUsd) * 1_000_000) / 1_000_000);
        item.knownCostUsd = item.generationRequests === 0 && nextCost === 0 ? null : nextCost;
      }
      this.refreshBreakdownCacheMetrics(record, syn.breakdownKey);
    }
    delete record.settledRequests![syntheticId];
    this.recomputeCostSummaries(record);
  }

  /** 回滚某 turnKey 此前已提前应用的终态汇总残差。 */
  private rollbackReconciledDelta(record: PersistedTaskBudgetRecord, turnKey: string) {
    const recon = record.reconciledTurns?.[turnKey];
    if (!recon) return;
    const dIn = recon.appliedDeltaIn ?? 0;
    const dUncached = recon.appliedDeltaUncached ?? 0;
    const dRead = recon.appliedDeltaRead ?? 0;
    const dCreation = recon.appliedDeltaCreation ?? 0;
    const dOut = recon.appliedDeltaOut ?? 0;
    const dCost = recon.appliedDeltaCostUsd ?? 0;
    if (!dIn && !dUncached && !dRead && !dCreation && !dOut && !dCost) return;
    record.totalInputTokens = Math.max(0, record.totalInputTokens - dIn);
    record.uncachedInputTokens = Math.max(0, record.uncachedInputTokens - dUncached);
    record.cacheReadTokens = Math.max(0, record.cacheReadTokens - dRead);
    record.cacheCreationTokens = Math.max(0, record.cacheCreationTokens - dCreation);
    record.outputTokens = Math.max(0, record.outputTokens - dOut);
    if (recon.cacheReported && dIn > 0) {
      record.reportedInputTokens = Math.max(0, record.reportedInputTokens - dIn);
    }
    if (dCost > 0) {
      record.knownCostSumUsd = Math.max(0, record.knownCostSumUsd - dCost);
    }
    if (recon.deltaBreakdownKey && record.breakdowns[recon.deltaBreakdownKey]) {
      const bCounter = recon.cacheReported && dIn > 0
        ? this.ensureBreakdownCacheCounter(record, recon.deltaBreakdownKey)
        : undefined;
      if (bCounter) {
        bCounter.reportedInputTokens = Math.max(0, bCounter.reportedInputTokens - dIn);
        if (bCounter.legacyIncomplete && dRead > 0) {
          bCounter.trackedCacheReadTokens = Math.max(0, (bCounter.trackedCacheReadTokens ?? 0) - dRead);
        }
      }
      const item = record.breakdowns[recon.deltaBreakdownKey];
      item.inputTokens = Math.max(0, item.inputTokens - dIn);
      item.uncachedInputTokens = Math.max(0, item.uncachedInputTokens - dUncached);
      item.cacheReadTokens = Math.max(0, item.cacheReadTokens - dRead);
      item.cacheCreationTokens = Math.max(0, item.cacheCreationTokens - dCreation);
      item.outputTokens = Math.max(0, item.outputTokens - dOut);
      if (dCost > 0 && item.knownCostUsd !== null) {
        item.knownCostUsd = Math.max(0, Math.round((item.knownCostUsd - dCost) * 1_000_000) / 1_000_000);
      }
      if (bCounter) this.refreshBreakdownCacheMetrics(record, recon.deltaBreakdownKey);
    }
    recon.appliedDeltaIn = 0;
    recon.appliedDeltaUncached = 0;
    recon.appliedDeltaRead = 0;
    recon.appliedDeltaCreation = 0;
    recon.appliedDeltaOut = 0;
    recon.appliedDeltaCostUsd = 0;
    recon.deltaBreakdownKey = undefined;
  }

  /** 按真实明细之和与终态权威目标重新应用正向残差（保证正序/乱序严格守恒）。 */
  private applyReconciledDelta(record: PersistedTaskBudgetRecord, ctx: TaskBudgetContext, turnKey: string): boolean {
    const recon = record.reconciledTurns?.[turnKey];
    if (!recon) return false;
    const archivedTurnTotals = record.archivedTurnKeyTotals?.[turnKey];
    let summedIn = archivedTurnTotals?.inputTokens ?? 0;
    let summedUncached = archivedTurnTotals?.uncachedInputTokens ?? 0;
    let summedRead = archivedTurnTotals?.cacheReadTokens ?? 0;
    let summedCreation = archivedTurnTotals?.cacheCreationTokens ?? 0;
    let summedOut = archivedTurnTotals?.outputTokens ?? 0;
    for (const s of Object.values(record.settledRequests ?? {})) {
      if (s.turnKey !== turnKey || s.isSynthetic) continue;
      summedIn += s.inputTokens;
      summedUncached += s.uncachedInputTokens;
      summedRead += s.cacheReadTokens;
      summedCreation += s.cacheCreationTokens;
      summedOut += s.outputTokens;
    }
    const deltaIn = Math.max(0, recon.inputTokens - summedIn);
    const deltaUncached = Math.max(0, recon.uncachedInputTokens - summedUncached);
    const deltaRead = Math.max(0, recon.cacheReadTokens - summedRead);
    const deltaCreation = Math.max(0, recon.cacheCreationTokens - summedCreation);
    const deltaOut = Math.max(0, recon.outputTokens - summedOut);
    if (!deltaIn && !deltaUncached && !deltaRead && !deltaCreation && !deltaOut) return false;

    record.totalInputTokens += deltaIn;
    record.uncachedInputTokens += deltaUncached;
    record.cacheReadTokens += deltaRead;
    record.cacheCreationTokens += deltaCreation;
    record.outputTokens += deltaOut;
    if (recon.cacheReported && deltaIn > 0) {
      record.reportedInputTokens += deltaIn;
    }
    const item = this.ensureBreakdown(record, ctx);
    const bCounter = recon.cacheReported && deltaIn > 0
      ? this.ensureBreakdownCacheCounter(record, item.key)
      : undefined;
    if (bCounter) {
      bCounter.reportedInputTokens += deltaIn;
      if (bCounter.legacyIncomplete && deltaRead > 0) {
        bCounter.trackedCacheReadTokens = Math.max(0, (bCounter.trackedCacheReadTokens ?? 0) + deltaRead);
      }
    }
    item.inputTokens += deltaIn;
    item.uncachedInputTokens += deltaUncached;
    item.cacheReadTokens += deltaRead;
    item.cacheCreationTokens += deltaCreation;
    item.outputTokens += deltaOut;
    if (bCounter) this.refreshBreakdownCacheMetrics(record, item.key);
    const deltaPricing = this.resolvePricingInfo(ctx.modelId);
    if (deltaPricing && !deltaPricing.verified) record.unverifiedPricingSeen = true;
    const deltaCost = computeKnownRequestCostUsd(deltaPricing?.pricing, {
      inputTokens: deltaIn,
      uncachedInputTokens: deltaUncached,
      cacheReadInputTokens: deltaRead,
      cacheCreationInputTokens: deltaCreation,
      outputTokens: deltaOut,
    }) ?? 0;
    if (deltaCost > 0) {
      record.knownCostSumUsd += deltaCost;
      item.knownCostUsd = Math.round(((item.knownCostUsd ?? 0) + deltaCost) * 1_000_000) / 1_000_000;
      const deltaCostStatus: TaskCostStatus = deltaPricing?.verified && !record.unverifiedPricingSeen ? 'exact' : 'estimated';
      if (item.costStatus === 'unknown' || (item.costStatus === 'exact' && deltaCostStatus === 'estimated')) {
        item.costStatus = deltaCostStatus;
      }
    }
    recon.appliedDeltaIn = deltaIn;
    recon.appliedDeltaUncached = deltaUncached;
    recon.appliedDeltaRead = deltaRead;
    recon.appliedDeltaCreation = deltaCreation;
    recon.appliedDeltaOut = deltaOut;
    recon.appliedDeltaCostUsd = deltaCost;
    recon.deltaBreakdownKey = item.key;
    return true;
  }

  private commitSettledRequest(
    record: PersistedTaskBudgetRecord,
    reservation: ActiveReservation,
    usage: RequestUsageInput,
    pricing: ModelPricing | undefined,
    isSynthetic = false,
    pricingVerified = false,
  ) {
    const requestId = usage.requestId ?? reservation.requestId ?? reservation.reservationId;
    record.settledRequests ??= {};
    record.reconciledTurns ??= {};

    // P1-2 乱序保护：真实明细后到时，先撤销此前提前入账的同 turnKey 合成汇总记录与残差，
    // 待真实明细记入后再按「target - sum(真实明细)」精准补差，绝不双计。
    const turnKey = usage.turnKey;
    const prevRecon = turnKey ? record.reconciledTurns[turnKey] : undefined;
    if (!isSynthetic && turnKey && prevRecon) {
      if (prevRecon.countedSyntheticRequest && prevRecon.syntheticRequestId) {
        this.rollbackSettledSynthetic(record, prevRecon.syntheticRequestId);
        prevRecon.countedSyntheticRequest = false;
        prevRecon.syntheticRequestId = undefined;
      }
      this.rollbackReconciledDelta(record, turnKey);
    }

    const existing = record.settledRequests[requestId];
    const archivedBaseline = !existing ? record.archivedCorrectableRequests?.[requestId] : undefined;
    const archivedOnlySource = !existing && !archivedBaseline && record.archivedSettledRequestIds && Object.hasOwn(record.archivedSettledRequestIds, requestId)
      ? record.archivedSettledRequestIds[requestId]
      : undefined;
    const prior = existing ?? archivedBaseline;

    // 1. 已完整归档且不可再校正的历史请求：永久幂等拦截，杜绝重复计费或双计请求次数。
    if (archivedOnlySource !== undefined) {
      this.pushRecentRequest(record, {
        requestId,
        at: new Date().toISOString(),
        phase: reservation.context.phase,
        stageId: reservation.context.stageId,
        harnessId: reservation.context.harnessId,
        modelSource: reservation.context.modelSource,
        providerName: reservation.context.providerName,
        modelId: reservation.context.modelId,
        source: usage.source,
        cacheReported: Boolean(usage.cacheReported),
        outcome: usage.outcome ?? 'complete',
        duplicateSuppressed: true,
      });
      this.persist(record);
      return;
    }

    // 2. 低权威来源重复上报：禁止覆盖更高权威（如 relay/provider）的已有结算。
    if (prior && SOURCE_AUTHORITY[usage.source] < SOURCE_AUTHORITY[prior.source]) {
      this.pushRecentRequest(record, {
        requestId,
        at: new Date().toISOString(),
        phase: reservation.context.phase,
        stageId: reservation.context.stageId,
        harnessId: reservation.context.harnessId,
        modelSource: reservation.context.modelSource,
        providerName: reservation.context.providerName,
        modelId: reservation.context.modelId,
        source: usage.source,
        cacheReported: Boolean(usage.cacheReported),
        outcome: usage.outcome ?? 'complete',
        duplicateSuppressed: true,
      });
      this.persist(record);
      return;
    }

    const input = finiteNonNegative(usage.inputTokens);
    const read = usage.cacheReported ? finiteNonNegative(usage.cacheReadInputTokens) : undefined;
    const creation = usage.cacheCreationReported ? finiteNonNegative(usage.cacheCreationInputTokens) : undefined;
    const uncached = finiteNonNegative(usage.uncachedInputTokens) ??
      (input !== undefined ? Math.max(0, input - (read ?? 0) - (creation ?? 0)) : undefined);
    const output = finiteNonNegative(usage.outputTokens);
    const isEstimatedUsage = usage.source === 'estimated' || usage.usageEstimated === true;
    const isAuthorityUpgrade = Boolean(prior && SOURCE_AUTHORITY[usage.source] > SOURCE_AUTHORITY[prior.source]);
    // 无供应商实报 usage 的纯本地估算结果不计入“已实报”，以完整保留保守预算守卫下界。
    const hasUsage = (input !== undefined || output !== undefined) && !isEstimatedUsage;

    // 重启恢复闭环：若调用方未携带内存预留快照，从持久化在途预留记录中按 requestId 恢复启动时冻结的费率（并清理已结算预留）。
    let recoveredInFlight: PersistedInFlightReservation | undefined;
    if (reservation.pricingSnapshot === undefined && record.inFlightReservations?.length) {
      const idx = record.inFlightReservations.findIndex(item => item.requestId === requestId);
      if (idx >= 0) {
        recoveredInFlight = record.inFlightReservations[idx];
        record.inFlightReservations.splice(idx, 1);
      }
    }
    const inFlightFrozenSnapshot = reservation.pricingSnapshot !== undefined
      ? reservation.pricingSnapshot
      : recoveredInFlight?.pricingSnapshot;
    const launchModelId = (recoveredInFlight?.modelId || reservation.context.modelId || '').trim().toLowerCase();
    const isDynamicLaunchModel = launchModelId.startsWith('auto/') || launchModelId.startsWith('group/');
    const reportedActualModel = usage.actualModelId?.trim() || reservation.context.actualModelId?.trim();
    const effectiveModelId = reportedActualModel || reservation.context.modelId || recoveredInFlight?.modelId;

    // 冻结优先级：
    // 1. 同一 requestId 已结算/已归档基线中已冻结的快照（含显式 null 未知）；
    // 2. 请求启动时预留冻结的快照（仅动态路由 auto/*、group/* 在启动未知且首次报出明确 actualModelId 时允许按实际模型解析一次）；
    // 3. 既无已结算也无在途预留（无预留观察/合成对账）时，按当前上下文解析并冻结。
    let frozenPricingRecord: ModelPricingRecord | null | undefined;
    if (prior && prior.pricingSnapshot !== undefined) {
      frozenPricingRecord = prior.pricingSnapshot;
    } else if (inFlightFrozenSnapshot !== undefined) {
      if (
        inFlightFrozenSnapshot === null &&
        isDynamicLaunchModel &&
        reportedActualModel &&
        reportedActualModel.toLowerCase() !== launchModelId
      ) {
        const resolvedActual = this.resolvePricingRecord({ ...reservation.context, actualModelId: reportedActualModel });
        frozenPricingRecord = resolvedActual && resolvedActual.source !== 'unknown' ? structuredClone(resolvedActual) : null;
      } else {
        frozenPricingRecord = inFlightFrozenSnapshot;
      }
    } else {
      const resolvedNow = this.resolvePricingRecord({ ...reservation.context, actualModelId: reportedActualModel });
      if (resolvedNow && resolvedNow.source !== 'unknown') {
        frozenPricingRecord = structuredClone(resolvedNow);
      } else if (pricing) {
        frozenPricingRecord = {
          currency: 'USD',
          billingMode: 'payg',
          inputPerMillion: pricing.inputPerMillionUsd,
          outputPerMillion: pricing.outputPerMillionUsd,
          ...(pricing.cacheReadPerMillionUsd !== undefined ? { cacheReadPerMillion: pricing.cacheReadPerMillionUsd } : {}),
          ...(pricing.cacheCreationPerMillionUsd !== undefined ? { cacheWritePerMillion: pricing.cacheCreationPerMillionUsd } : {}),
          source: pricingVerified ? 'provider_quote' : 'official',
          verified: pricingVerified,
        };
      } else {
        frozenPricingRecord = null;
      }
    }
    const rawCostBreakdown: RequestCostBreakdown = computeNormalizedRequestCost(frozenPricingRecord ?? undefined, {
      inputTokens: isAuthorityUpgrade ? (input ?? prior?.inputTokens) : (input ?? prior?.inputTokens),
      uncachedInputTokens: isAuthorityUpgrade ? uncached : (uncached ?? prior?.uncachedInputTokens),
      cacheReadInputTokens: isAuthorityUpgrade ? read : (read ?? (prior?.cacheReported ? prior.cacheReadTokens : undefined)),
      cacheCreationInputTokens: isAuthorityUpgrade ? creation : (creation ?? (prior?.cacheCreationReported ? prior.cacheCreationTokens : undefined)),
      outputTokens: isAuthorityUpgrade ? (output ?? prior?.outputTokens) : (output ?? prior?.outputTokens),
      cacheReported: isAuthorityUpgrade ? Boolean(usage.cacheReported) : Boolean(usage.cacheReported || prior?.cacheReported),
      cacheCreationReported: isAuthorityUpgrade ? Boolean(usage.cacheCreationReported) : Boolean(usage.cacheCreationReported || prior?.cacheCreationReported),
      usageEstimated: isEstimatedUsage,
    });
    // 结算时冻结汇率快照（优先沿用已冻结的历史快照，绝不被现时汇率覆盖，也不修改原始币种金额）。
    const frozenRates = prior?.costBreakdown?.exchangeRatesSnapshot
      ?? this.exchangeRateProvider?.()?.map(r => ({ ...r }));
    const costBreakdown: RequestCostBreakdown = frozenRates?.length
      ? { ...rawCostBreakdown, exchangeRatesSnapshot: frozenRates }
      : rawCostBreakdown;
    if ((frozenPricingRecord && !frozenPricingRecord.verified) || isEstimatedUsage) {
      record.unverifiedPricingSeen = true;
    }

    // 兼容旧账本字段：严格基于冻结快照计算，仅 USD 且有确切金额时并入 knownCostSumUsd，绝不回退动态 pricing。
    const cost = frozenPricingRecord && frozenPricingRecord.currency === 'USD' && costBreakdown.total !== null
      ? costBreakdown.total
      : undefined;
    if (!frozenPricingRecord) record.unknownPriceSeen = true;

    const effectivePhase = usage.outcome === 'error' ? 'failed_attempt' : (reservation.context.phase ?? 'main');
    const item = this.ensureBreakdown(record, { ...reservation.context, phase: effectivePhase });

    if (prior) {
      // 同源补报或更权威来源覆盖（支持窗口内明细与已归档基线）：不增加请求次数，按差额精准校正。
      const newInput = isAuthorityUpgrade ? (input ?? prior.inputTokens) : Math.max(prior.inputTokens, input ?? prior.inputTokens);
      const newRead = isAuthorityUpgrade
        ? (usage.cacheReported ? (read ?? 0) : 0)
        : Math.max(prior.cacheReadTokens, read ?? prior.cacheReadTokens);
      const newCreation = isAuthorityUpgrade
        ? (usage.cacheCreationReported ? (creation ?? 0) : 0)
        : Math.max(prior.cacheCreationTokens, creation ?? prior.cacheCreationTokens);
      const newUncached = isAuthorityUpgrade
        ? (uncached ?? Math.max(0, newInput - newRead - newCreation))
        : Math.max(prior.uncachedInputTokens, uncached ?? prior.uncachedInputTokens);
      const newOutput = isAuthorityUpgrade ? (output ?? prior.outputTokens) : Math.max(prior.outputTokens, output ?? prior.outputTokens);
      const newCost = isAuthorityUpgrade ? (cost ?? prior.costUsd) : Math.max(prior.costUsd, cost ?? prior.costUsd);

      const deltaInput = newInput - prior.inputTokens;
      const deltaRead = newRead - prior.cacheReadTokens;
      const deltaCreation = newCreation - prior.cacheCreationTokens;
      const deltaUncached = newUncached - prior.uncachedInputTokens;
      const deltaOutput = newOutput - prior.outputTokens;
      const deltaCost = newCost - prior.costUsd;
      const gainedUsage = !prior.hasUsage && hasUsage;
      const gainedCostKnown = !prior.costKnown && cost !== undefined;
      const gainedCacheReported = !prior.cacheReported && Boolean(usage.cacheReported);
      const breakdownStatusChanged = prior.costBreakdown?.status !== costBreakdown.status;
      const hasMeaningfulChange = isAuthorityUpgrade ||
        deltaInput !== 0 || deltaRead !== 0 || deltaCreation !== 0 ||
        deltaUncached !== 0 || deltaOutput !== 0 || deltaCost !== 0 ||
        gainedUsage || gainedCostKnown || gainedCacheReported || breakdownStatusChanged;

      if (!hasMeaningfulChange) {
        this.pushRecentRequest(record, {
          requestId,
          at: new Date().toISOString(),
          phase: reservation.context.phase,
          stageId: reservation.context.stageId,
          harnessId: reservation.context.harnessId,
          modelSource: reservation.context.modelSource,
          providerName: reservation.context.providerName,
          modelId: reservation.context.modelId,
          source: usage.source,
          cacheReported: Boolean(usage.cacheReported),
          outcome: usage.outcome ?? 'complete',
          duplicateSuppressed: true,
        });
        this.persist(record);
        return;
      }

      const oldBreakdown = prior.costBreakdown ? structuredClone(prior.costBreakdown) : undefined;
      const targetItem = record.breakdowns[prior.breakdownKey] ?? item;

      if (gainedUsage) {
        record.usageUnknownRequests = Math.max(0, record.usageUnknownRequests - 1);
        record.usageKnownRequests += 1;
        record.estimatedFallbackInputTokens = Math.max(0, (record.estimatedFallbackInputTokens ?? 0) - prior.estimatedFallbackInputTokens);
        record.estimatedFallbackUncachedTokens = Math.max(0, (record.estimatedFallbackUncachedTokens ?? 0) - prior.estimatedFallbackUncachedTokens);
        record.estimatedFallbackCostUsd = Math.max(0, (record.estimatedFallbackCostUsd ?? 0) - prior.estimatedFallbackCostUsd);
        prior.estimatedFallbackInputTokens = 0;
        prior.estimatedFallbackUncachedTokens = 0;
        prior.estimatedFallbackCostUsd = 0;
        prior.hasUsage = true;
      }

      const wasCacheReported = prior.cacheReported;
      const prevInputTokens = prior.inputTokens;
      const bCounter = this.ensureBreakdownCacheCounter(record, targetItem.key);

      record.totalInputTokens = Math.max(0, record.totalInputTokens + deltaInput);
      record.uncachedInputTokens = Math.max(0, record.uncachedInputTokens + deltaUncached);
      record.cacheReadTokens = Math.max(0, record.cacheReadTokens + deltaRead);
      record.cacheCreationTokens = Math.max(0, record.cacheCreationTokens + deltaCreation);
      record.outputTokens = Math.max(0, record.outputTokens + deltaOutput);
      if (usage.cacheReported && !prior.cacheReported && newInput > 0) {
        record.reportedCacheRequests += 1;
        record.reportedInputTokens += newInput;
        if (prior.inputTokens > 0) {
          record.unreportedCacheRequests = Math.max(0, record.unreportedCacheRequests - 1);
        }
        prior.cacheReported = true;
      } else if (prior.cacheReported && deltaInput !== 0) {
        record.reportedInputTokens = Math.max(0, record.reportedInputTokens + deltaInput);
      }

      if (usage.cacheReported && !wasCacheReported && newInput > 0) {
        bCounter.reportedCacheRequests += 1;
        bCounter.reportedInputTokens += newInput;
        if (prevInputTokens > 0) {
          bCounter.unreportedCacheRequests = Math.max(0, bCounter.unreportedCacheRequests - 1);
        }
        if (bCounter.legacyIncomplete) {
          bCounter.trackedCacheReadTokens = Math.max(0, (bCounter.trackedCacheReadTokens ?? 0) + newRead);
        }
      } else if (wasCacheReported && deltaInput !== 0) {
        bCounter.reportedInputTokens = Math.max(0, bCounter.reportedInputTokens + deltaInput);
        if (bCounter.legacyIncomplete && deltaRead !== 0) {
          bCounter.trackedCacheReadTokens = Math.max(0, (bCounter.trackedCacheReadTokens ?? 0) + deltaRead);
        }
      } else if (wasCacheReported && bCounter.legacyIncomplete && deltaRead !== 0) {
        bCounter.trackedCacheReadTokens = Math.max(0, (bCounter.trackedCacheReadTokens ?? 0) + deltaRead);
      } else if (!wasCacheReported && !usage.cacheReported && prevInputTokens === 0 && newInput > 0) {
        bCounter.unreportedCacheRequests += 1;
      }

      if (gainedCostKnown) {
        record.unknownCostRequests = Math.max(0, record.unknownCostRequests - 1);
        record.knownCostRequests += 1;
        record.knownCostSumUsd = Math.max(0, record.knownCostSumUsd + (cost ?? 0));
        prior.costKnown = true;
      } else if (prior.costKnown && cost !== undefined && deltaCost !== 0) {
        record.knownCostSumUsd = Math.max(0, record.knownCostSumUsd + deltaCost);
      }

      targetItem.inputTokens = Math.max(0, targetItem.inputTokens + deltaInput);
      targetItem.uncachedInputTokens = Math.max(0, targetItem.uncachedInputTokens + deltaUncached);
      targetItem.cacheReadTokens = Math.max(0, targetItem.cacheReadTokens + deltaRead);
      targetItem.cacheCreationTokens = Math.max(0, targetItem.cacheCreationTokens + deltaCreation);
      targetItem.outputTokens = Math.max(0, targetItem.outputTokens + deltaOutput);
      if (gainedCostKnown || deltaCost !== 0) {
        const appliedCostDelta = gainedCostKnown ? (cost ?? 0) : deltaCost;
        targetItem.knownCostUsd = Math.max(0, Math.round(((targetItem.knownCostUsd ?? 0) + appliedCostDelta) * 1_000_000) / 1_000_000);
        const settledCostStatus: TaskCostStatus = pricingVerified && !record.unverifiedPricingSeen && !isEstimatedUsage ? 'exact' : 'estimated';
        if (targetItem.costStatus === 'unknown' || (targetItem.costStatus === 'exact' && settledCostStatus === 'estimated')) {
          targetItem.costStatus = settledCostStatus;
        }
      }
      this.refreshBreakdownCacheMetrics(record, targetItem.key);
      if (gainedUsage) {
        targetItem.usageCompleteness = record.usageUnknownRequests === 0 ? 'complete' : 'partial';
      }

      prior.source = usage.source;
      prior.inputTokens = newInput;
      prior.uncachedInputTokens = newUncached;
      prior.cacheReadTokens = newRead;
      prior.cacheCreationTokens = newCreation;
      prior.outputTokens = newOutput;
      prior.costUsd = newCost;
      if (prior.pricingSnapshot === undefined) {
        prior.pricingSnapshot = frozenPricingRecord ? structuredClone(frozenPricingRecord) : null;
      }
      // 保留最准确的归属并更新冻结后的费用分项。
      const finalBreakdown = existing ? costBreakdown : (
        oldBreakdown?.exchangeRatesSnapshot?.length && !costBreakdown.exchangeRatesSnapshot?.length
          ? { ...costBreakdown, exchangeRatesSnapshot: oldBreakdown.exchangeRatesSnapshot }
          : costBreakdown
      );
      prior.costBreakdown = finalBreakdown;
      prior.usageEstimated = isEstimatedUsage ? true : undefined;
      if (usage.cacheCreationReported) prior.cacheCreationReported = true;
      if (usage.actualModelId) prior.actualModelId = usage.actualModelId;
      if (reservation.context.turnId && !prior.turnId) prior.turnId = reservation.context.turnId;
      if (usage.turnKey && !prior.turnKey) prior.turnKey = usage.turnKey;
      prior.updatedAt = new Date().toISOString();

      if (!existing && archivedBaseline) {
        // 对位校正归档汇总层（先迁移旧账本阶段换算归档，再严格减旧加新，保证原币种、阶段、轮次与冻结汇率换算全部守恒）。
        this.initializeLegacyBreakdownConversionLedgers(record);
        const targetBreakdownKey = prior.breakdownKey;
        const targetTurnId = prior.turnId;
        if (oldBreakdown) {
          if (record.archivedCostSummary) {
            addBreakdownToCostSummary(record.archivedCostSummary, oldBreakdown, -1);
          }
          if (record.archivedBreakdownCostSummaries?.[targetBreakdownKey]) {
            addBreakdownToCostSummary(record.archivedBreakdownCostSummaries[targetBreakdownKey], oldBreakdown, -1);
          }
          if (record.archivedBreakdownConversionLedgers?.[targetBreakdownKey]) {
            addBreakdownToArchivedConversionLedger(
              record.archivedBreakdownConversionLedgers[targetBreakdownKey],
              oldBreakdown,
              undefined,
              -1,
            );
          }
          if (record.archivedConversionLedger) {
            addBreakdownToArchivedConversionLedger(record.archivedConversionLedger, oldBreakdown, undefined, -1);
          }
          if (targetTurnId) {
            if (record.archivedTurnCostSummaries?.[targetTurnId]) {
              addBreakdownToCostSummary(record.archivedTurnCostSummaries[targetTurnId], oldBreakdown, -1);
            }
            if (record.archivedTurnConversionLedgers?.[targetTurnId]) {
              addBreakdownToArchivedConversionLedger(record.archivedTurnConversionLedgers[targetTurnId], oldBreakdown, undefined, -1);
            }
          }
        }
        record.archivedCostSummary ??= emptyMultiCurrencyCostSummary();
        addBreakdownToCostSummary(record.archivedCostSummary, finalBreakdown, 1);

        record.archivedBreakdownCostSummaries ??= {};
        const bArchived = record.archivedBreakdownCostSummaries[targetBreakdownKey] ?? emptyMultiCurrencyCostSummary();
        addBreakdownToCostSummary(bArchived, finalBreakdown, 1);
        record.archivedBreakdownCostSummaries[targetBreakdownKey] = bArchived;

        record.archivedBreakdownConversionLedgers ??= {};
        const bLedger = record.archivedBreakdownConversionLedgers[targetBreakdownKey] ?? {};
        addBreakdownToArchivedConversionLedger(bLedger, finalBreakdown);
        record.archivedBreakdownConversionLedgers[targetBreakdownKey] = bLedger;

        record.archivedConversionLedger ??= {};
        addBreakdownToArchivedConversionLedger(record.archivedConversionLedger, finalBreakdown);

        if (targetTurnId) {
          record.archivedTurnCostSummaries ??= {};
          const tArchived = record.archivedTurnCostSummaries[targetTurnId] ?? emptyMultiCurrencyCostSummary();
          addBreakdownToCostSummary(tArchived, finalBreakdown, 1);
          record.archivedTurnCostSummaries[targetTurnId] = tArchived;

          record.archivedTurnConversionLedgers ??= {};
          const tLedger = record.archivedTurnConversionLedgers[targetTurnId] ?? {};
          addBreakdownToArchivedConversionLedger(tLedger, finalBreakdown);
          record.archivedTurnConversionLedgers[targetTurnId] = tLedger;
        }

        if (!prior.isSynthetic && prior.turnKey && record.archivedTurnKeyTotals?.[prior.turnKey]) {
          const tTotals = record.archivedTurnKeyTotals[prior.turnKey];
          tTotals.inputTokens = Math.max(0, tTotals.inputTokens + deltaInput);
          tTotals.uncachedInputTokens = Math.max(0, tTotals.uncachedInputTokens + deltaUncached);
          tTotals.cacheReadTokens = Math.max(0, tTotals.cacheReadTokens + deltaRead);
          tTotals.cacheCreationTokens = Math.max(0, tTotals.cacheCreationTokens + deltaCreation);
          tTotals.outputTokens = Math.max(0, tTotals.outputTokens + deltaOutput);
        }

        record.archivedSettledRequestIds ??= {};
        record.archivedSettledRequestIds[requestId] = prior.source;
        if (isCorrectableSettledRequest(prior)) {
          record.archivedCorrectableRequests ??= {};
          record.archivedCorrectableRequests[requestId] = prior;
        } else if (record.archivedCorrectableRequests) {
          delete record.archivedCorrectableRequests[requestId];
        }
      }

      this.recomputeCostSummaries(record);

      this.pushRecentRequest(record, {
        requestId,
        at: prior.updatedAt,
        phase: reservation.context.phase,
        stageId: reservation.context.stageId,
        harnessId: reservation.context.harnessId,
        modelSource: reservation.context.modelSource,
        providerName: reservation.context.providerName,
        modelId: reservation.context.modelId,
        source: usage.source,
        inputTokens: newInput,
        uncachedInputTokens: newUncached,
        cacheReadTokens: newRead,
        cacheCreationTokens: newCreation,
        outputTokens: newOutput,
        cacheReported: prior.cacheReported,
        ...(prior.costKnown ? { knownCostUsd: Math.round(newCost * 1_000_000) / 1_000_000 } : { costUnknown: true }),
        costBreakdown: finalBreakdown,
        outcome: usage.outcome ?? 'complete',
      });
    } else {
      // 新请求首次结算
      record.requests += 1;
      let fallbackIn = 0;
      let fallbackUncached = 0;
      let fallbackCost = 0;
      if (hasUsage) {
        record.usageKnownRequests += 1;
      } else {
        // 真实 usage 缺失：标记未知，同时保守计入发送前预估作为预算守卫下界，杜绝归 0 放行。
        record.usageUnknownRequests += 1;
        fallbackIn = reservation.estimatedInputTokens;
        fallbackUncached = reservation.estimatedUncachedTokens;
        fallbackCost = reservation.estimatedCostUsd;
        record.estimatedFallbackInputTokens = (record.estimatedFallbackInputTokens ?? 0) + fallbackIn;
        record.estimatedFallbackUncachedTokens = (record.estimatedFallbackUncachedTokens ?? 0) + fallbackUncached;
        record.estimatedFallbackCostUsd = (record.estimatedFallbackCostUsd ?? 0) + fallbackCost;
      }

      if (input !== undefined) {
        record.totalInputTokens += input;
        if (usage.cacheReported) {
          record.reportedCacheRequests += 1;
          record.reportedInputTokens += input;
          record.cacheReadTokens += read ?? 0;
        } else {
          record.unreportedCacheRequests += 1;
        }
      }
      if (creation !== undefined) record.cacheCreationTokens += creation;
      if (uncached !== undefined) record.uncachedInputTokens += uncached;
      if (output !== undefined) record.outputTokens += output;

      if (cost !== undefined) {
        record.knownCostSumUsd += cost;
        record.knownCostRequests += 1;
      } else {
        record.unknownCostRequests += 1;
      }

      item.generationRequests += 1;
      if (input !== undefined) item.inputTokens += input;
      if (uncached !== undefined) item.uncachedInputTokens += uncached;
      if (read !== undefined) item.cacheReadTokens += read;
      if (creation !== undefined) item.cacheCreationTokens += creation;
      if (output !== undefined) item.outputTokens += output;
      if (cost !== undefined) {
        item.knownCostUsd = Math.round(((item.knownCostUsd ?? 0) + cost) * 1_000_000) / 1_000_000;
        const settledCostStatus: TaskCostStatus = pricingVerified && !record.unverifiedPricingSeen && !isEstimatedUsage ? 'exact' : 'estimated';
        if (item.costStatus === 'unknown' || (item.costStatus === 'exact' && settledCostStatus === 'estimated')) {
          item.costStatus = settledCostStatus;
        }
      } else if (item.knownCostUsd !== null) {
        item.costStatus = 'partial';
      }
      if (input !== undefined && (input > 0 || usage.cacheReported)) {
        const bCounter = this.ensureBreakdownCacheCounter(record, item.key);
        if (usage.cacheReported) {
          bCounter.reportedCacheRequests += 1;
          bCounter.reportedInputTokens += input;
          if (bCounter.legacyIncomplete) {
            bCounter.trackedCacheReadTokens = Math.max(0, (bCounter.trackedCacheReadTokens ?? 0) + (read ?? 0));
          }
        } else {
          bCounter.unreportedCacheRequests += 1;
        }
        this.refreshBreakdownCacheMetrics(record, item.key);
      }
      if (hasUsage) {
        item.usageCompleteness = item.usageCompleteness === 'partial' ? 'partial' : 'complete';
      } else {
        item.usageCompleteness = item.generationRequests > 1 && item.usageCompleteness === 'complete' ? 'partial' : 'unknown';
      }

      const settledState: PersistedSettledRequestState = {
        source: usage.source,
        ...(isEstimatedUsage ? { usageEstimated: true } : {}),
        ...(usage.turnKey ? { turnKey: usage.turnKey } : {}),
        ...(reservation.context.turnId ? { turnId: reservation.context.turnId } : {}),
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(usage.actualModelId ? { actualModelId: usage.actualModelId } : {}),
        ...(isSynthetic ? { isSynthetic: true } : {}),
        inputTokens: input ?? 0,
        uncachedInputTokens: uncached ?? 0,
        cacheReadTokens: read ?? 0,
        cacheCreationTokens: creation ?? 0,
        outputTokens: output ?? 0,
        costUsd: cost ?? 0,
        costKnown: cost !== undefined,
        pricingSnapshot: frozenPricingRecord ? structuredClone(frozenPricingRecord) : null,
        costBreakdown,
        hasUsage,
        cacheReported: Boolean(usage.cacheReported),
        cacheCreationReported: Boolean(usage.cacheCreationReported),
        estimatedFallbackInputTokens: fallbackIn,
        estimatedFallbackUncachedTokens: fallbackUncached,
        estimatedFallbackCostUsd: fallbackCost,
        phase: effectivePhase,
        breakdownKey: item.key,
        updatedAt: new Date().toISOString(),
      };
      record.settledRequests[requestId] = settledState;
      this.evictOverflowSettledRequests(record);
      this.recomputeCostSummaries(record);

      // 按实际路由隔离记录真实缓存统计
      if (!isSynthetic && usage.cacheReported && input !== undefined) {
        record.routeCacheStats ??= {};
        const rKey = routeCacheKey(reservation.context);
        const rStat = record.routeCacheStats[rKey] ?? { reportedRequests: 0, reportedInputTokens: 0, cacheReadTokens: 0 };
        rStat.reportedRequests += 1;
        rStat.reportedInputTokens += input;
        rStat.cacheReadTokens += read ?? 0;
        record.routeCacheStats[rKey] = rStat;
      }

      this.pushRecentRequest(record, {
        requestId,
        at: settledState.updatedAt,
        phase: reservation.context.phase,
        stageId: reservation.context.stageId,
        harnessId: reservation.context.harnessId,
        modelSource: reservation.context.modelSource,
        providerName: reservation.context.providerName,
        modelId: reservation.context.modelId,
        source: usage.source,
        ...(isEstimatedUsage ? { usageEstimated: true } : {}),
        ...(input !== undefined ? { inputTokens: input } : {}),
        ...(uncached !== undefined ? { uncachedInputTokens: uncached } : {}),
        ...(read !== undefined ? { cacheReadTokens: read } : {}),
        ...(creation !== undefined ? { cacheCreationTokens: creation } : {}),
        ...(output !== undefined ? { outputTokens: output } : {}),
        cacheReported: Boolean(usage.cacheReported),
        ...(cost !== undefined ? { knownCostUsd: Math.round(cost * 1_000_000) / 1_000_000 } : { costUnknown: true }),
        costBreakdown,
        ...(usage.actualModelId ? { actualModelId: usage.actualModelId } : {}),
        outcome: usage.outcome ?? 'complete',
        ...(reservation.context.retryReason ? { retryReason: reservation.context.retryReason } : {}),
      });
    }

    // 真实明细记入后，若此前已收到终态权威汇总，重新应用剩余正向残差（多请求乱序也严格守恒）。
    if (!isSynthetic && turnKey && record.reconciledTurns[turnKey]) {
      this.applyReconciledDelta(record, reservation.context, turnKey);
    }

    this.evaluateWarnings(record);
    const guarded = this.guardedTotals(record);
    const exceeded = this.checkDimension(record, {
      requests: guarded.requests,
      inputTokens: guarded.inputTokens,
      uncachedTokens: guarded.uncachedTokens,
      costUsd: guarded.costUsd,
    });
    if (exceeded && record.status !== 'paused') {
      this.pause(record, exceeded, `任务已达到${dimensionLabels[exceeded]}硬上限，已停止后续请求并保留当前改动与检查点。`);
      return;
    }
    if (record.warningDimensions.length > 0 && record.status === 'ok') {
      record.status = 'warning';
    }
    this.persist(record);
  }

  /**
   * 终态权威汇总对账（支持正序、乱序与跨重启重放）：
   * - 明细先到、终态后到：仅补正向缺口，不增请求次数；
   * - 终态先到、明细后到：先记录带 isSynthetic 标记的合成记录，真实明细到达时自动撤销合成并替换为真实明细 + 剩余残差；
   * - 重复重放：100% 幂等，绝不双计请求数或 Token。
   */
  reconcileTurnUsage(
    ctx: TaskBudgetContext,
    turnKey: string,
    totals: Omit<RequestUsageInput, 'requestId' | 'turnKey'>,
  ): { paused: boolean; error?: BudgetExhaustedError; snapshot: TaskBudgetSnapshot; deltaApplied: boolean } {
    const observedCtx: TaskBudgetContext = {
      ...ctx,
      controlMode: ctx.controlMode ?? 'advisory_stream',
    };
    const record = this.getOrCreate(observedCtx);
    record.settledRequests ??= {};
    record.reconciledTurns ??= {};

    let summedRealCount = 0;
    for (const item of Object.values(record.settledRequests)) {
      if (item.turnKey !== turnKey || item.isSynthetic) continue;
      summedRealCount += 1;
    }

    const prevRecon = record.reconciledTurns[turnKey];
    const targetIn = Math.max(prevRecon?.inputTokens ?? 0, finiteNonNegative(totals.inputTokens) ?? 0);
    const targetRead = Math.max(
      prevRecon?.cacheReadTokens ?? 0,
      totals.cacheReported ? (finiteNonNegative(totals.cacheReadInputTokens) ?? 0) : 0,
    );
    const targetCreation = Math.max(
      prevRecon?.cacheCreationTokens ?? 0,
      totals.cacheCreationReported ? (finiteNonNegative(totals.cacheCreationInputTokens) ?? 0) : 0,
    );
    const targetUncached = Math.max(
      prevRecon?.uncachedInputTokens ?? 0,
      finiteNonNegative(totals.uncachedInputTokens) ?? Math.max(0, targetIn - targetRead - targetCreation),
    );
    const targetOut = Math.max(prevRecon?.outputTokens ?? 0, finiteNonNegative(totals.outputTokens) ?? 0);
    const cacheReported = Boolean(totals.cacheReported || prevRecon?.cacheReported);
    const cacheCreationReported = Boolean(totals.cacheCreationReported || prevRecon?.cacheCreationReported);

    const syntheticId = prevRecon?.syntheticRequestId ?? `${turnKey}:final`;
    let deltaApplied = false;

    if (summedRealCount === 0) {
      // 尚无真实明细到达：创建或更新单条合成记录（isSynthetic: true），绝不新增第 2 次请求。
      const synReservation: ActiveReservation = {
        reservationId: randomUUID(),
        context: observedCtx,
        requestId: syntheticId,
        estimatedInputTokens: 0,
        estimatedUncachedTokens: 0,
        estimatedCostUsd: 0,
        streamInputTokens: 0,
        streamUncachedTokens: 0,
        streamCacheReadTokens: 0,
        streamCacheCreationTokens: 0,
        streamOutputTokens: 0,
        streamCostUsd: 0,
        settled: true,
        at: new Date().toISOString(),
      };
      record.reconciledTurns[turnKey] = {
        inputTokens: targetIn,
        uncachedInputTokens: targetUncached,
        cacheReadTokens: targetRead,
        cacheCreationTokens: targetCreation,
        outputTokens: targetOut,
        cacheReported,
        cacheCreationReported,
        countedSyntheticRequest: true,
        syntheticRequestId: syntheticId,
        updatedAt: new Date().toISOString(),
      };
      pruneMapObject(record.reconciledTurns, MAX_RECONCILED_TURNS);
      const synPricing = this.resolvePricingInfo(observedCtx.modelId);
      if (synPricing && !synPricing.verified) record.unverifiedPricingSeen = true;
      this.commitSettledRequest(
        record,
        synReservation,
        {
          ...totals,
          requestId: syntheticId,
          turnKey,
          inputTokens: targetIn,
          uncachedInputTokens: targetUncached,
          cacheReadInputTokens: targetRead,
          cacheCreationInputTokens: targetCreation,
          outputTokens: targetOut,
          cacheReported,
          cacheCreationReported,
        },
        synPricing?.pricing,
        true,
        Boolean(synPricing?.verified),
      );
      deltaApplied = !prevRecon?.countedSyntheticRequest;
    } else {
      // 已有真实明细：先回滚旧残差，再更新权威目标并重算剩余正向残差。
      if (prevRecon?.countedSyntheticRequest && prevRecon.syntheticRequestId) {
        this.rollbackSettledSynthetic(record, prevRecon.syntheticRequestId);
      }
      this.rollbackReconciledDelta(record, turnKey);
      record.reconciledTurns[turnKey] = {
        inputTokens: targetIn,
        uncachedInputTokens: targetUncached,
        cacheReadTokens: targetRead,
        cacheCreationTokens: targetCreation,
        outputTokens: targetOut,
        cacheReported,
        cacheCreationReported,
        countedSyntheticRequest: false,
        updatedAt: new Date().toISOString(),
      };
      pruneMapObject(record.reconciledTurns, MAX_RECONCILED_TURNS);
      deltaApplied = this.applyReconciledDelta(record, observedCtx, turnKey);
      this.evaluateWarnings(record);
      const guarded = this.guardedTotals(record);
      const exceeded = this.checkDimension(record, {
        requests: guarded.requests,
        inputTokens: guarded.inputTokens,
        uncachedTokens: guarded.uncachedTokens,
        costUsd: guarded.costUsd,
      });
      if (exceeded && record.status !== 'paused') {
        this.pause(record, exceeded, `终态对账用量达到任务级${dimensionLabels[exceeded]}硬上限，已停止后续执行。`);
      } else {
        this.persist(record);
      }
    }

    const snap = this.snapshot(record.logicalTaskId)!;
    if (snap.status === 'paused') {
      return {
        paused: true,
        error: new BudgetExhaustedError(
          record.logicalTaskId,
          snap.pauseDimension ?? 'requests',
          snap,
          snap.pauseReason ?? '外部引擎终态用量已达到任务预算上限',
        ),
        snapshot: snap,
        deltaApplied,
      };
    }
    return { paused: false, snapshot: snap, deltaApplied };
  }

  /**
   * 供外部原生 CLI（绕过本机 Relay）在流式回调中实时入账。
   * 强制标记 controlMode='advisory_stream'，按 requestId 跨重启幂等合并去重。
   */
  recordObservedUsage(
    ctx: TaskBudgetContext,
    usage: RequestUsageInput,
  ): { paused: boolean; error?: BudgetExhaustedError; snapshot: TaskBudgetSnapshot } {
    const observedCtx: TaskBudgetContext = {
      ...ctx,
      controlMode: ctx.controlMode ?? 'advisory_stream',
    };
    const record = this.getOrCreate(observedCtx);
    const requestId = usage.requestId ?? randomUUID();
    const reservation: ActiveReservation = {
      reservationId: randomUUID(),
      context: observedCtx,
      requestId,
      estimatedInputTokens: 0,
      estimatedUncachedTokens: 0,
      estimatedCostUsd: 0,
      streamInputTokens: 0,
      streamUncachedTokens: 0,
      streamCacheReadTokens: 0,
      streamCacheCreationTokens: 0,
      streamOutputTokens: 0,
      streamCostUsd: 0,
      settled: true,
      at: new Date().toISOString(),
    };
    const obsPricing = this.resolvePricingInfo(observedCtx.modelId);
    if (obsPricing && !obsPricing.verified) record.unverifiedPricingSeen = true;
    this.commitSettledRequest(record, reservation, { ...usage, requestId }, obsPricing?.pricing, false, Boolean(obsPricing?.verified));
    const snap = this.snapshot(record.logicalTaskId)!;
    if (snap.status === 'paused') {
      const error = new BudgetExhaustedError(
        record.logicalTaskId,
        snap.pauseDimension ?? 'requests',
        snap,
        snap.pauseReason ?? '外部引擎实时用量已达到任务预算上限，已尽早中止执行并保留当前进度',
      );
      return { paused: true, error, snapshot: snap };
    }
    return { paused: false, snapshot: snap };
  }

  /**
   * 按用户意愿显式设置、修改或清除预算上限（传 null 表示清除该维度硬上限，仅保留统计与预警）。
   */
  configureBudget(
    logicalTaskId: string,
    patch: {
      maxTotalInputTokens?: number | null;
      maxUncachedInputTokens?: number | null;
      maxCostUsd?: number | null;
      reason?: string;
    },
    conversion?: { targetCurrency: string; fallbackRates?: readonly ExchangeRateRef[] },
  ): TaskBudgetSnapshot {
    const record = this.loadRecord(logicalTaskId);
    if (!record) throw new ApiError(40401, '未找到对应的任务预算账本');
    record.userConfiguredLimits ??= {};

    if (patch.maxTotalInputTokens !== undefined) {
      if (patch.maxTotalInputTokens === null) {
        record.limits.maxTotalInputTokens = null;
        delete record.userConfiguredLimits.maxTotalInputTokens;
      } else {
        const val = Math.trunc(patch.maxTotalInputTokens);
        if (!Number.isFinite(val) || val <= 0) throw new ApiError(40001, '累计输入 Token 上限必须为正整数');
        record.limits.maxTotalInputTokens = val;
        record.userConfiguredLimits.maxTotalInputTokens = true;
      }
    }
    if (patch.maxUncachedInputTokens !== undefined) {
      if (patch.maxUncachedInputTokens === null) {
        record.limits.maxUncachedInputTokens = null;
        delete record.userConfiguredLimits.maxUncachedInputTokens;
      } else {
        const val = Math.trunc(patch.maxUncachedInputTokens);
        if (!Number.isFinite(val) || val <= 0) throw new ApiError(40001, '未命中输入 Token 上限必须为正整数');
        record.limits.maxUncachedInputTokens = val;
        record.userConfiguredLimits.maxUncachedInputTokens = true;
      }
    }
    if (patch.maxCostUsd !== undefined) {
      if (patch.maxCostUsd === null) {
        record.limits.maxCostUsd = null;
        delete record.userConfiguredLimits.maxCostUsd;
      } else {
        if (typeof patch.maxCostUsd !== 'number' || !Number.isFinite(patch.maxCostUsd) || patch.maxCostUsd <= 0) {
          throw new ApiError(40001, '费用预算上限必须为正数');
        }
        record.limits.maxCostUsd = Math.round(patch.maxCostUsd * 1_000_000) / 1_000_000;
        record.userConfiguredLimits.maxCostUsd = true;
      }
    }

    const guarded = this.guardedTotals(record);
    const inFlight = this.activeTotals(record);
    const ratio = record.limits.warningRatio ?? 0.75;
    record.warningDimensions = [];
    const checks: Array<[TaskBudgetDimension, number, number | null | undefined]> = [
      ['total_input_tokens', guarded.inputTokens, record.limits.maxTotalInputTokens],
      ['uncached_input_tokens', guarded.uncachedTokens, record.limits.maxUncachedInputTokens],
      ['cost_usd', guarded.costUsd, record.limits.maxCostUsd],
    ];
    for (const [dim, used, limit] of checks) {
      if (limit !== null && limit !== undefined && limit > 0 && used >= limit * ratio) {
        record.warningDimensions.push(dim);
      }
    }
    const stillExceeded = this.checkDimension(record, {
      requests: guarded.requests + inFlight.requests,
      inputTokens: guarded.inputTokens + inFlight.inputTokens,
      uncachedTokens: guarded.uncachedTokens + inFlight.uncachedTokens,
      costUsd: guarded.costUsd + inFlight.costUsd,
    });
    if (!stillExceeded) {
      const wasPaused = record.status === 'paused';
      record.status = record.warningDimensions.length > 0 ? 'warning' : 'ok';
      record.pauseDimension = undefined;
      record.pauseReason = undefined;
      if (wasPaused && record.sessionId) {
        this.bindSessionLogicalTask(
          record.sessionId,
          record.logicalTaskId,
          'resumed_after_increase',
          inferSourceKind(record.logicalTaskId, record.kind),
        );
      }
    } else if (record.status === 'paused') {
      record.pauseDimension = stillExceeded;
      record.pauseReason = `当前已超出用户设置的${dimensionLabels[stillExceeded]}上限，请调整预算后继续。`;
    }
    this.persist(record);
    return this.snapshot(logicalTaskId, conversion)!;
  }

  /**
   * 仅允许在用户明确增加预算后提升硬上限并解除暂停状态。
   * 同步将对应会话锚点写为 resumed_after_increase，后续“继续”必继承原任务账本。
   */
  increaseBudget(
    logicalTaskId: string,
    delta: {
      addedRequests?: number;
      addedInputTokens?: number;
      addedUncachedInputTokens?: number;
      addedCostUsd?: number;
      reason?: string;
    },
    conversion?: { targetCurrency: string; fallbackRates?: readonly ExchangeRateRef[] },
  ): TaskBudgetSnapshot {
    const record = this.loadRecord(logicalTaskId);
    if (!record) throw new ApiError(40401, '未找到对应的任务预算账本');
    const addReq = Math.max(0, Math.trunc(delta.addedRequests ?? 0));
    const addIn = Math.max(0, Math.trunc(delta.addedInputTokens ?? 0));
    const addUncached = Math.max(0, Math.trunc(delta.addedUncachedInputTokens ?? 0));
    const addCost = typeof delta.addedCostUsd === 'number' && Number.isFinite(delta.addedCostUsd) && delta.addedCostUsd > 0
      ? delta.addedCostUsd : 0;
    if (!addReq && !addIn && !addUncached && !addCost) {
      throw new ApiError(40001, '请至少增加一项正数 Token 或费用预算额度后再继续任务');
    }
    if (!addIn && !addUncached && !addCost) {
      if (record.status !== 'paused') {
        return this.snapshot(logicalTaskId, conversion)!;
      }
      throw new ApiError(40001, '已取消固定请求次数上限，请至少增加一项正数 Token 或费用预算额度后再继续任务');
    }
    record.userConfiguredLimits ??= {};
    // 兼容历史入参但不再生效 maxGenerationRequests 累加；原上限为 null 时从当前用量起安全累加并标记为用户配置。
    if (addIn) {
      record.limits.maxTotalInputTokens = (record.limits.maxTotalInputTokens ?? record.totalInputTokens) + addIn;
      record.userConfiguredLimits.maxTotalInputTokens = true;
    }
    if (addUncached) {
      record.limits.maxUncachedInputTokens = (record.limits.maxUncachedInputTokens ?? record.uncachedInputTokens) + addUncached;
      record.userConfiguredLimits.maxUncachedInputTokens = true;
    }
    if (addCost) {
      record.limits.maxCostUsd = (record.limits.maxCostUsd ?? record.knownCostSumUsd) + addCost;
      record.userConfiguredLimits.maxCostUsd = true;
    }
    record.increaseHistory.push({
      at: new Date().toISOString(),
      ...(addIn ? { addedInputTokens: addIn } : {}),
      ...(addUncached ? { addedUncachedInputTokens: addUncached } : {}),
      ...(addCost ? { addedCostUsd: addCost } : {}),
      ...(delta.reason ? { reason: sanitizeReason(delta.reason) } : {}),
    });
    const guarded = this.guardedTotals(record);
    const stillExceeded = this.checkDimension(record, {
      requests: guarded.requests,
      inputTokens: guarded.inputTokens,
      uncachedTokens: guarded.uncachedTokens,
      costUsd: guarded.costUsd,
    });
    if (!stillExceeded) {
      record.status = 'ok';
      record.pauseDimension = undefined;
      record.pauseReason = undefined;
      if (record.sessionId) {
        this.bindSessionLogicalTask(
          record.sessionId,
          record.logicalTaskId,
          'resumed_after_increase',
          inferSourceKind(record.logicalTaskId, record.kind),
        );
      }
    } else {
      record.pauseDimension = stillExceeded;
      record.pauseReason = `增加预算后仍超出${dimensionLabels[stillExceeded]}上限，请继续提高对应额度。`;
    }
    this.persist(record);
    return this.snapshot(logicalTaskId, conversion)!;
  }

  /** 导出脱敏后的成本与缓存前缀诊断 JSON（严禁含 API Key、鉴权头、源码或工具正文）。 */
  exportDiagnostics(logicalTaskId: string, appVersion = VERSION): TaskBudgetDiagnosticsReport | undefined {
    const snap = this.snapshot(logicalTaskId);
    const record = this.loadRecord(logicalTaskId);
    if (!snap || !record) return undefined;
    const prefixEntries = this.prefixStore?.list(logicalTaskId) ?? [];
    return {
      generatedAt: new Date().toISOString(),
      appVersion,
      logicalTaskId: record.logicalTaskId,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      ...(record.runId ? { runId: record.runId } : {}),
      controlMode: record.controlMode,
      status: record.status,
      budget: snap,
      breakdowns: this.breakdowns(logicalTaskId),
      requests: record.recentRequests.map(item => ({
        requestId: item.requestId,
        at: item.at,
        ...(item.phase ? { phase: item.phase } : {}),
        ...(item.stageId ? { stageId: item.stageId } : {}),
        ...(item.harnessId ? { harnessId: item.harnessId } : {}),
        ...(item.modelSource ? { modelSource: item.modelSource } : {}),
        ...(item.modelId ? { modelId: item.modelId } : {}),
        source: item.source,
        ...(item.inputTokens !== undefined ? { inputTokens: item.inputTokens } : {}),
        ...(item.uncachedInputTokens !== undefined ? { uncachedInputTokens: item.uncachedInputTokens } : {}),
        ...(item.cacheReadTokens !== undefined ? { cacheReadTokens: item.cacheReadTokens } : {}),
        ...(item.cacheCreationTokens !== undefined ? { cacheCreationTokens: item.cacheCreationTokens } : {}),
        ...(item.outputTokens !== undefined ? { outputTokens: item.outputTokens } : {}),
        cacheReported: item.cacheReported,
        outcome: item.outcome,
        ...(item.retryReason ? { retryReason: sanitizeReason(item.retryReason) } : {}),
        ...(item.duplicateSuppressed ? { duplicateSuppressed: true } : {}),
      })),
      prefixDiagnostics: prefixEntries.map(item => ({
        requestId: item.requestId,
        at: item.at,
        protocol: item.protocol,
        ...(item.phase ? { phase: item.phase } : {}),
        ...(item.modelId ? { modelId: item.modelId } : {}),
        ...(item.connectionIdentity ? { connectionIdentity: item.connectionIdentity } : {}),
        invalidationReason: item.invalidationReason,
        ...(item.protocolFallback ? { protocolFallback: item.protocolFallback } : {}),
        totalBytes: item.totalBytes,
        stablePrefixBytes: item.stablePrefixBytes,
        simulatedPrefixRatio: item.simulatedPrefixRatio,
        firstDiffSegment: item.firstDiffSegment,
        segmentCount: item.segmentCount,
        hasCacheControl: item.hasCacheControl,
      })),
      continuityEvents: this.prefixStore?.listContinuity(logicalTaskId) ?? [],
      notice: '本报告已脱敏，不含 API Key、鉴权头、源码正文或工具正文；simulatedPrefixRatio 为本地出站前缀模拟比对指标，真实缓存命中率以厂商 usage 上报为准。' +
        (snap.hardCostGuaranteed
          ? ''
          : ' 当前费用保护基于参考单价与发送前保守估算（含缓存写入溢价）或存在未知单价/缺失 usage，不构成账单级精确硬费用保证。'),
    };
  }
}
