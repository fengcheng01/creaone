import { estimateTokens, tokenWeight } from '../../common/token-estimate.ts';
export { estimateTokens } from '../../common/token-estimate.ts';
import type { streamText } from 'ai';
import type { HarnessUsage } from './harnesses/types.ts';
import type {
  CacheMetricsSource, CacheUsageBreakdown, ModelMetricPhase, ModelMetricSource, ModelThroughputStats,
  SessionStats, SessionThroughputStats, TurnAverageStats, TurnTelemetrySummary,
} from '../shared/contract.ts';
import type { OfficeTaskIntent, TaskExecutionTier } from './execution-policy.ts';
import {
  buildCacheBreakdown, deriveLegacyCacheBreakdown, emptyCacheBreakdown, mergeCacheBreakdowns,
  mergeRequestUsageRecord, nonNegativeInt, normalizeAiSdkStepUsage, type RequestUsageRecord,
} from './usage-normalize.ts';

type StepResult = Pick<ReturnType<typeof streamText>, 'usage' | 'totalUsage' | 'providerMetadata'>;
type ModelRequestOutcome = 'complete' | 'cancelled' | 'error';

export function validTokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function estimateOutputTokens(characters: number) {
  return Math.ceil(characters / 4);
}

export function tokenRate(tokens: number, durationMs: number) {
  return Math.round(tokens * 10_000 / Math.max(1, durationMs)) / 10;
}

export type ModelMetricEvent =
  | { type: 'start'; requestId: string; source: ModelMetricSource; at?: number }
  | { type: 'output'; requestId: string; at?: number; delta?: string; tokens?: number }
  | {
      type: 'usage';
      requestId: string;
      at?: number;
      source?: CacheMetricsSource;
      outputTokens?: number;
      inputTokens?: number;
      uncachedInputTokens?: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      cacheReported?: boolean;
      cacheCreationReported?: boolean;
      contextTokens?: number;
      contextWindow?: number;
      final?: boolean;
    }
  | { type: 'finish'; requestId: string; at?: number; outcome?: ModelRequestOutcome };

export interface ModelRequestSnapshot extends ModelThroughputStats {
  requestId: string;
  startedAt?: number;
  firstOutputAt?: number;
  lastOutputAt?: number;
  observedTokens: number;
  exactOutput: boolean;
  outcome?: ModelRequestOutcome;
  rollingTokensPerSec?: number;
}

const rollingWindowMs = 3_000;
const rollingMaxSamples = 256;

/**
 * 单次模型请求计量器。首个有效输出增量（正文、思考或工具参数）才记为首 Token；
 * 解码时长取首末有效输出之差，不包含 TTFT、工具执行或请求间等待。
 */
export class ModelRequestMeter {
  readonly requestId: string;
  readonly source: ModelMetricSource;
  readonly startedAt?: number;
  private firstOutputAt?: number;
  private lastOutputAt?: number;
  private observedWeight = 0;
  private exactOutputTokens?: number;
  private outcome?: ModelRequestOutcome;
  private readonly samples: Array<{ at: number; weight: number }> = [];

  constructor(requestId: string, source: ModelMetricSource, startedAt?: number) {
    this.requestId = requestId;
    this.source = source;
    this.startedAt = startedAt;
  }

  private prune(now: number) {
    const cutoff = now - rollingWindowMs;
    while (this.samples.length && this.samples[0].at < cutoff) this.samples.shift();
    while (this.samples.length > rollingMaxSamples) this.samples.shift();
  }

  output(at: number, tokens: number) {
    if (!Number.isFinite(at) || !validTokens(tokens) || tokens <= 0) return;
    this.firstOutputAt ??= at;
    this.lastOutputAt = Math.max(this.lastOutputAt ?? at, at);
    this.observedWeight += tokens;
    this.samples.push({ at, weight: tokens });
    this.prune(at);
  }

  usage(outputTokens: number) {
    if (validTokens(outputTokens)) this.exactOutputTokens = outputTokens;
  }

  finish(outcome: ModelRequestOutcome) {
    this.outcome = outcome;
  }

  private rollingRate(now: number): number | undefined {
    this.prune(now);
    if (!this.samples.length) return undefined;
    if (this.samples.length === 1) {
      const sample = this.samples[0];
      const elapsed = now - sample.at;
      return elapsed >= 250 ? tokenRate(sample.weight, elapsed) : undefined;
    }
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const tokens = this.samples.reduce((sum, sample) => sum + sample.weight, 0);
    return tokens > 0 ? tokenRate(tokens, Math.max(250, last.at - first.at)) : undefined;
  }

  snapshot(now = performance.now()): ModelRequestSnapshot {
    const exactOutput = this.exactOutputTokens !== undefined;
    const observedTokens = this.exactOutputTokens ?? Math.ceil(this.observedWeight);
    const decodeMs = this.firstOutputAt !== undefined && this.lastOutputAt !== undefined
      && this.lastOutputAt > this.firstOutputAt ? this.lastOutputAt - this.firstOutputAt : undefined;
    const completed = this.outcome !== undefined;
    const rollingTokensPerSec = !completed ? this.rollingRate(now) : undefined;
    const tokensPerSec = exactOutput && decodeMs !== undefined
      ? tokenRate(observedTokens, decodeMs)
      : rollingTokensPerSec ?? (decodeMs !== undefined && observedTokens > 0 ? tokenRate(observedTokens, decodeMs) : undefined);
    const ttftMs = this.startedAt !== undefined && this.firstOutputAt !== undefined
      ? Math.max(0, this.firstOutputAt - this.startedAt) : undefined;
    return {
      requestId: this.requestId, startedAt: this.startedAt, firstOutputAt: this.firstOutputAt,
      lastOutputAt: this.lastOutputAt, observedTokens, exactOutput, outcome: this.outcome,
      ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(decodeMs !== undefined ? { decodeMs } : {}),
      outputTokens: observedTokens, estimated: !exactOutput,
      source: this.source, ...(rollingTokensPerSec !== undefined ? { rollingTokensPerSec } : {}),
    };
  }
}

function uniqueSource(sources: Set<ModelMetricSource>): ModelMetricSource {
  if (sources.size === 1) return [...sources][0];
  return sources.size ? 'mixed' : 'provider';
}

/**
 * 一轮内的请求级汇总器。多个请求使用“总输出 Token ÷ 总解码时长”，不会平均各次 TPS。
 * 请求表只保留当前轮数据，并对异常长轮次设置上限；不保存流式增量正文。
 */
export class TurnPerformanceMeter {
  private readonly requests = new Map<string, ModelRequestMeter>();
  private phase: ModelMetricPhase = 'waiting';

  setPhase(phase: ModelMetricPhase) {
    this.phase = phase;
  }

  currentPhase() {
    return this.phase;
  }

  private request(id: string, source: ModelMetricSource = 'adapter', at?: number) {
    let meter = this.requests.get(id);
    if (!meter) {
      meter = new ModelRequestMeter(id, source, at);
      this.requests.set(id, meter);
      if (this.requests.size > 256) {
        const oldest = this.requests.keys().next().value;
        if (oldest !== undefined) this.requests.delete(oldest);
      }
    }
    return meter;
  }

  accept(event: ModelMetricEvent) {
    const at = event.at ?? performance.now();
    if (event.type === 'start') {
      const existing = this.requests.get(event.requestId);
      if (!existing) this.requests.set(event.requestId, new ModelRequestMeter(event.requestId, event.source, at));
      if (this.phase === 'complete') this.phase = 'waiting';
      return;
    }
    const meter = this.request(event.requestId, 'adapter');
    if (event.type === 'output') {
      const tokens = event.delta ? tokenWeight(event.delta) : event.tokens;
      if (tokens !== undefined && tokens > 0) {
        meter.output(at, tokens);
        this.phase = 'decoding';
      }
    } else if (event.type === 'usage') {
      if (event.outputTokens !== undefined) meter.usage(event.outputTokens);
    } else {
      meter.finish(event.outcome ?? 'complete');
      if ([...this.requests.values()].every(request => request.snapshot(at).outcome !== undefined)) {
        this.phase = 'complete';
      }
    }
  }

  snapshot(now = performance.now()): ModelThroughputStats | undefined {
    if (!this.requests.size) return undefined;
    const snapshots = [...this.requests.values()].map(meter => meter.snapshot(now));
    const active = snapshots.find(snapshot => snapshot.outcome === undefined && snapshot.observedTokens > 0);
    const withDecode = snapshots.filter(snapshot => snapshot.decodeMs !== undefined && snapshot.outputTokens !== undefined);
    const source = uniqueSource(new Set(snapshots.map(snapshot => snapshot.source ?? 'adapter')));
    const estimated = snapshots.some(snapshot => snapshot.estimated);
    const outputTokens = snapshots.reduce((sum, snapshot) => sum + (snapshot.outputTokens ?? 0), 0);
    const decodedOutputTokens = withDecode.reduce((sum, snapshot) => sum + (snapshot.outputTokens ?? 0), 0);
    const decodeMs = withDecode.reduce((sum, snapshot) => sum + (snapshot.decodeMs ?? 0), 0);
    const aggregateRate = decodeMs > 0 && decodedOutputTokens > 0 ? tokenRate(decodedOutputTokens, decodeMs) : undefined;
    // 解码中的新请求尚无可用速率时，不把上一请求的精确汇总冒充当前速度。
    const tokensPerSec = active ? active.rollingTokensPerSec : aggregateRate;
    const latestTtft = [...snapshots].reverse().find(snapshot => snapshot.ttftMs !== undefined)?.ttftMs;
    return {
      ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
      ...(latestTtft !== undefined ? { ttftMs: latestTtft } : {}),
      ...(outputTokens > 0 ? { outputTokens } : {}),
      ...(decodeMs > 0 ? { decodeMs } : {}),
      requestCount: snapshots.length, estimated, source,
      phase: active ? 'decoding' : this.phase,
    };
  }
}

export function turnAverageStats(outputTokens: number, elapsedMs: number, estimated = false): TurnAverageStats | undefined {
  if (!validTokens(outputTokens) || outputTokens <= 0) return undefined;
  const elapsed = Math.max(1, elapsedMs);
  return { tokensPerSec: tokenRate(outputTokens, elapsed), outputTokens, elapsedMs: elapsed, estimated };
}

export function throughputStats(
  model: ModelThroughputStats | undefined,
  turnAverage: TurnAverageStats | undefined,
  phase?: ModelMetricPhase,
): SessionThroughputStats | undefined {
  if (!model && !turnAverage) return undefined;
  return { ...(model ? { model } : {}), ...(turnAverage ? { turnAverage } : {}),
    ...(phase ?? model?.phase ? { phase: phase ?? model?.phase } : {}) };
}

/** 从 AI SDK usage 与厂商 providerMetadata 中提取显式上报的推理 Token；未上报或适配器默认补零时返回 undefined。 */
export function extractReasoningTokens(
  usage: { reasoningTokens?: unknown; outputTokenDetails?: { reasoningTokens?: unknown } } | undefined,
  metadata: Record<string, Record<string, unknown> | undefined> | undefined,
): number | undefined {
  const routerUsage = metadata?.openrouter?.usage as { completion_tokens_details?: { reasoning_tokens?: unknown } } | undefined;
  const candidate = [
    usage?.reasoningTokens,
    usage?.outputTokenDetails?.reasoningTokens,
    metadata?.openai?.reasoningTokens,
    metadata?.deepseek?.reasoningTokens,
    routerUsage?.completion_tokens_details?.reasoning_tokens,
  ].find((value): value is number => validTokens(value) && value > 0);
  return candidate;
}

// 同一时刻只记一次，人工等待优先，其次是验证和工具，最后才是包住工具回调的 SDK 流。
const phasePriority = ['approvalWaitMs', 'handoffMs', 'validationMs', 'toolDurationMs',
  'retryMs', 'modelRequestMs', 'providerWaitMs', 'setupMs'] as const;
type Phase = typeof phasePriority[number];

export type ToolTiming = ReturnType<TurnDiagnosticsMeter['beginTool']>;

/**
 * 单轮诊断性能计量器：
 * 精确拆分准备、模型首字/解码、工具、审批等待与验证耗时，并记录模型请求数、工具调用/失败/重试次数、
 * 进度干预次数及本轮独立 Token 明细（绝不与会话累计混淆，未上报指标保持 null）。
 */
export class TurnDiagnosticsMeter {
  readonly taskTier: TaskExecutionTier;
  readonly officeIntent?: OfficeTaskIntent;
  readonly startedAt: number;
  private readonly clock: () => number;
  private readonly active = new Map<Phase, number>();
  private readonly durations = {
    setupMs: 0, modelRequestMs: 0, providerWaitMs: 0, approvalWaitMs: 0, handoffMs: 0,
    toolDurationMs: 0, validationMs: 0, retryMs: 0,
  };
  private cursor = 0;
  private queueWaitMs = 0;
  private skillMatchMs = 0;
  private memoryQueryMs = 0;
  private toolBuildMs = 0;
  private contextAssemblyMs = 0;
  private approvals = 0;
  private desktopActions = 0;
  private desktopScreenshots = 0;
  private modelRequests = 0;
  private toolCalls = 0;
  private toolFailures = 0;
  private retries = 0;
  private inputTokens = 0;
  private uncachedInputTokens = 0;
  private cachedInputTokens = 0;
  private cacheCreationInputTokens = 0;
  private cacheCreationReported = false;
  private cache = emptyCacheBreakdown();
  private outputTokens = 0;
  private reasoningTokens: number | null = null;
  private estimated = false;

  constructor(
    taskTier: TaskExecutionTier,
    officeIntent?: OfficeTaskIntent,
    startedAt?: number,
    clock: () => number = () => performance.now(),
  ) {
    this.taskTier = taskTier;
    this.officeIntent = officeIntent;
    this.clock = clock;
    this.startedAt = startedAt ?? this.clock();
  }

  private advance(now: number) {
    // 先舍入相对时间戳再作差，避免多段毫秒取整后超过墙钟跨度。
    const next = Math.max(this.cursor, Math.round(now - this.startedAt));
    const phase = phasePriority.find(key => this.active.has(key));
    if (phase) this.durations[phase] += next - this.cursor;
    this.cursor = next;
  }

  begin(phase: Phase, now = this.clock()) {
    this.advance(now);
    this.active.set(phase, (this.active.get(phase) ?? 0) + 1);
    let ended = false;
    return (end = this.clock()) => {
      if (ended) return;
      ended = true;
      this.advance(end);
      const remaining = this.active.get(phase)! - 1;
      if (remaining) this.active.set(phase, remaining);
      else this.active.delete(phase);
    };
  }

  recordQueueWait(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.queueWaitMs += durationMs;
  }

  recordProviderWait(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.durations.providerWaitMs += Math.round(durationMs);
  }

  recordSetup(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.durations.setupMs += Math.round(durationMs);
  }

  recordSkillMatch(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.skillMatchMs += Math.round(durationMs);
  }

  recordMemoryQuery(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.memoryQueryMs += Math.round(durationMs);
  }

  recordToolBuild(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.toolBuildMs += Math.round(durationMs);
  }

  recordContextAssembly(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.contextAssemblyMs += Math.round(durationMs);
  }

  recordApprovalWait(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.durations.approvalWaitMs += Math.round(durationMs);
  }

  recordTool(durationMs: number, ok: boolean, isValidation = false) {
    this.toolCalls++;
    if (!ok) this.toolFailures++;
    if (Number.isFinite(durationMs) && durationMs > 0) {
      const duration = Math.round(durationMs);
      if (isValidation) this.durations.validationMs += duration;
      else this.durations.toolDurationMs += duration;
    }
  }

  recordToolSummary(calls: number, failures: number, durationMs: number, validationMs = 0) {
    const normalizedCalls = Math.max(0, Math.trunc(calls));
    this.toolCalls += normalizedCalls;
    this.toolFailures += Math.max(0, Math.min(normalizedCalls, Math.trunc(failures)));
    if (Number.isFinite(durationMs) && durationMs > 0) {
      const duration = Math.round(durationMs);
      const validation = Number.isFinite(validationMs)
        ? Math.min(duration, Math.max(0, Math.round(validationMs))) : 0;
      // validationMs 是工具总耗时的子集；转存时拆成互斥阶段，避免和 totalElapsedMs 重复相加。
      this.durations.toolDurationMs += duration - validation;
      this.durations.validationMs += validation;
    }
  }

  recordModelRequest() {
    this.modelRequests++;
  }

  recordRetry() {
    this.retries++;
  }

  beginModelRequest(retry: boolean, now = this.clock()) {
    this.modelRequests++;
    if (retry) this.retries++;
    return this.begin(retry ? 'retryMs' : 'modelRequestMs', now);
  }

  beginTool(name: string, retry = false, started = this.clock()) {
    this.toolCalls++;
    if (retry) this.retries++;
    const validation = name === 'office_verify_docx' || name === 'run_project_action' || name === 'desktop_wait';
    const end = this.begin(validation ? 'validationMs' : retry ? 'retryMs' : 'toolDurationMs', started);
    // 单条回执只扣自己的人工等待，不能拿整个轮次的并行等待作差。
    let waitingMs = 0;
    const wait = (phase: 'approvalWaitMs' | 'handoffMs') => {
      const start = this.clock();
      const stop = this.begin(phase, start);
      return () => {
        const now = this.clock();
        waitingMs += now - start;
        stop(now);
      };
    };
    return {
      onPending: () => { this.approvals++; return wait('approvalWaitMs'); },
      onHandoff: () => wait('handoffMs'),
      onValidation: () => this.begin('validationMs'),
      onAction: () => { this.desktopActions++; },
      onScreenshot: () => { this.desktopScreenshots++; },
      elapsedMs: () => Math.max(0, Math.round(this.clock() - started - waitingMs)),
      finish: (ok: boolean, now = this.clock()) => {
        if (!ok) this.toolFailures++;
        end(now);
      },
    };
  }

  recordStepTokens(tokens: {
    inputTokens: number;
    uncachedInputTokens?: number;
    cachedInputTokens: number;
    cacheCreationInputTokens?: number;
    cacheReported?: boolean;
    cacheCreationReported?: boolean;
    cache?: CacheUsageBreakdown;
    source?: CacheMetricsSource;
    outputTokens: number;
    reasoningTokens?: number;
    estimated?: boolean;
  }) {
    const input = validTokens(tokens.inputTokens) ? tokens.inputTokens : 0;
    const cached = validTokens(tokens.cachedInputTokens) ? tokens.cachedInputTokens : 0;
    const creation = tokens.cacheCreationInputTokens !== undefined && validTokens(tokens.cacheCreationInputTokens)
      ? tokens.cacheCreationInputTokens
      : 0;
    const uncached = tokens.uncachedInputTokens !== undefined && validTokens(tokens.uncachedInputTokens)
      ? tokens.uncachedInputTokens
      : Math.max(0, input - cached - creation);
    this.inputTokens += input;
    this.uncachedInputTokens += uncached;
    this.cachedInputTokens += cached;
    this.cacheCreationInputTokens += creation;
    if (tokens.cacheCreationReported) this.cacheCreationReported = true;
    if (tokens.cache) {
      this.cache = mergeCacheBreakdowns(this.cache, tokens.cache);
      if (tokens.cache.cacheCreationReported) this.cacheCreationReported = true;
    } else if (input > 0 || tokens.cacheReported || tokens.cacheCreationReported) {
      const reported = tokens.cacheReported === true || cached > 0;
      const stepCache: CacheUsageBreakdown = reported
        ? {
            coverage: 'complete',
            totalInputTokens: input,
            reportedInputTokens: input,
            unreportedInputTokens: 0,
            cacheReadTokens: cached,
            cacheCreationTokens: creation,
            uncachedInputTokens: uncached,
            ...(tokens.cacheCreationReported ? { cacheCreationReported: true } : {}),
            hitRate: input > 0 ? Math.min(100, Math.round((cached / input) * 100)) : null,
            reportedRequests: 1,
            unreportedRequests: 0,
            ...(tokens.source ? { source: tokens.source } : {}),
          }
        : {
            coverage: 'unknown',
            totalInputTokens: input,
            reportedInputTokens: 0,
            unreportedInputTokens: input,
            cacheReadTokens: 0,
            cacheCreationTokens: tokens.cacheCreationReported ? creation : 0,
            uncachedInputTokens: Math.max(0, input - (tokens.cacheCreationReported ? creation : 0)),
            ...(tokens.cacheCreationReported ? { cacheCreationReported: true } : {}),
            hitRate: null,
            reportedRequests: 0,
            unreportedRequests: 1,
            ...(tokens.source ? { source: tokens.source } : {}),
          };
      this.cache = mergeCacheBreakdowns(this.cache, stepCache);
    }
    if (validTokens(tokens.outputTokens)) this.outputTokens += tokens.outputTokens;
    if (tokens.reasoningTokens !== undefined && validTokens(tokens.reasoningTokens)) {
      this.reasoningTokens = (this.reasoningTokens ?? 0) + tokens.reasoningTokens;
    }
    if (tokens.estimated) this.estimated = true;
  }

  snapshot(options: {
    now?: number;
    progressInterventions: number;
    contextGrowthObservations?: number;
    lastContextTokens: number;
    model?: ModelThroughputStats;
    firstOutputAt?: number;
    modelRequestsReported?: boolean;
  }): TurnTelemetrySummary {
    this.advance(options.now ?? this.clock());
    const runtimeElapsedMs = this.cursor;
    const queueWaitMs = Math.round(this.queueWaitMs);
    const categorizedMs = phasePriority.reduce((sum, phase) => sum + this.durations[phase], 0);
    const firstTokenLatencyMs = options.firstOutputAt === undefined
      ? null
      : Math.max(0, Math.round(this.queueWaitMs + options.firstOutputAt - this.startedAt));
    return {
      taskTier: this.taskTier,
      ...(this.officeIntent ? { officeIntent: this.officeIntent } : {}),
      queueWaitMs,
      firstTokenLatencyMs,
      totalElapsedMs: queueWaitMs + runtimeElapsedMs,
      ...this.durations,
      unclassifiedMs: Math.max(0, runtimeElapsedMs - categorizedMs),
      skillMatchMs: this.skillMatchMs,
      memoryQueryMs: this.memoryQueryMs,
      toolBuildMs: this.toolBuildMs,
      contextAssemblyMs: this.contextAssemblyMs,
      approvals: this.approvals,
      desktopActions: this.desktopActions,
      desktopScreenshots: this.desktopScreenshots,
      modelRequests: this.modelRequests,
      modelRequestsReported: options.modelRequestsReported ?? true,
      toolCalls: this.toolCalls,
      toolFailures: this.toolFailures,
      retries: this.retries,
      progressInterventions: options.progressInterventions,
      contextGrowthObservations: options.contextGrowthObservations ?? 0,
      ttftMs: options.model?.ttftMs !== undefined ? Math.round(options.model.ttftMs) : null,
      modelDecodeMs: options.model?.decodeMs !== undefined ? Math.round(options.model.decodeMs) : null,
      tokens: {
        inputTokens: this.inputTokens,
        ...(this.inputTokens > 0 || this.cache.reportedRequests > 0 || this.cache.unreportedRequests > 0 || this.cacheCreationReported
          ? {
              uncachedInputTokens: this.uncachedInputTokens,
              ...(this.cacheCreationReported ? { cacheCreationInputTokens: this.cacheCreationInputTokens } : {}),
              cache: this.cache,
            }
          : {}),
        cachedInputTokens: this.cachedInputTokens,
        outputTokens: this.outputTokens,
        reasoningTokens: this.reasoningTokens,
        totalTokens: this.inputTokens + this.outputTokens,
        lastContextTokens: options.lastContextTokens,
        estimated: this.estimated,
      },
    };
  }
}

export async function collectStepStats(
  stats: SessionStats, result: StepResult, generatedCharacters: number, _generationMs: number,
  throughput?: SessionThroughputStats,
  onStepTokens?: (tokens: {
    inputTokens: number;
    uncachedInputTokens?: number;
    cachedInputTokens: number;
    cacheCreationInputTokens?: number;
    cacheReported?: boolean;
    cacheCreationReported?: boolean;
    cache?: CacheUsageBreakdown;
    source?: CacheMetricsSource;
    outputTokens: number;
    reasoningTokens?: number;
    inputReported?: boolean;
    outputReported?: boolean;
    estimated?: boolean;
  }) => void,
  options?: { requestId?: string; source?: CacheMetricsSource },
): Promise<SessionStats> {
  const [usage, totalUsage, metadata] = await Promise.all([result.usage, result.totalUsage, result.providerMetadata]);
  const reportedInput = [usage.inputTokens, totalUsage.inputTokens].find(validTokens);
  const inputTokens = reportedInput ?? 0;
  const reportedOutput = [usage.outputTokens, totalUsage.outputTokens].find(validTokens);
  const outputTokens = reportedOutput ?? estimateOutputTokens(generatedCharacters);
  const normalized = normalizeAiSdkStepUsage(
    usage as Parameters<typeof normalizeAiSdkStepUsage>[0],
    totalUsage as Parameters<typeof normalizeAiSdkStepUsage>[1],
    metadata as Record<string, Record<string, unknown> | undefined> | undefined,
  );
  const cachedInputTokens = normalized.cacheReported ? (normalized.cacheReadInputTokens ?? 0) : 0;
  const cacheCreationTokens = normalized.cacheCreationReported ? (normalized.cacheCreationInputTokens ?? 0) : 0;
  const uncachedInputTokens = normalized.uncachedInputTokens ?? Math.max(0, inputTokens - cachedInputTokens - cacheCreationTokens);
  const stepSource = options?.source ?? 'provider';
  const stepCache: CacheUsageBreakdown = inputTokens > 0 || normalized.cacheReported || normalized.cacheCreationReported
    ? (normalized.cacheReported
      ? {
          coverage: 'complete',
          totalInputTokens: inputTokens,
          reportedInputTokens: inputTokens,
          unreportedInputTokens: 0,
          cacheReadTokens: cachedInputTokens,
          cacheCreationTokens,
          uncachedInputTokens,
          ...(normalized.cacheCreationReported ? { cacheCreationReported: true } : {}),
          hitRate: inputTokens > 0 ? Math.min(100, Math.round((cachedInputTokens / inputTokens) * 100)) : null,
          reportedRequests: 1,
          unreportedRequests: 0,
          source: stepSource,
        }
      : {
          coverage: 'unknown',
          totalInputTokens: inputTokens,
          reportedInputTokens: 0,
          unreportedInputTokens: inputTokens,
          cacheReadTokens: 0,
          cacheCreationTokens: normalized.cacheCreationReported ? cacheCreationTokens : 0,
          uncachedInputTokens: Math.max(0, inputTokens - (normalized.cacheCreationReported ? cacheCreationTokens : 0)),
          ...(normalized.cacheCreationReported ? { cacheCreationReported: true } : {}),
          hitRate: null,
          reportedRequests: 0,
          unreportedRequests: 1,
          source: stepSource,
        })
    : emptyCacheBreakdown(stepSource);
  const reasoningTokens = extractReasoningTokens(
    usage as { reasoningTokens?: unknown; outputTokenDetails?: { reasoningTokens?: unknown } },
    metadata as Record<string, Record<string, unknown> | undefined> | undefined,
  );
  onStepTokens?.({
    inputTokens,
    uncachedInputTokens,
    cachedInputTokens,
    ...(normalized.cacheCreationReported ? { cacheCreationInputTokens: cacheCreationTokens, cacheCreationReported: true } : {}),
    cacheReported: normalized.cacheReported,
    cache: stepCache,
    source: stepSource,
    outputTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    inputReported: reportedInput !== undefined,
    outputReported: reportedOutput !== undefined,
    estimated: reportedOutput === undefined || reportedInput === undefined,
  });
  const baseCache = deriveLegacyCacheBreakdown(stats);
  const mergedCache = mergeCacheBreakdowns(baseCache, stepCache);
  const cumulativeInput = stats.inputTokens + inputTokens;
  const cumulativeOutput = stats.outputTokens + outputTokens;
  const cumulativeCache = mergedCache.cacheReadTokens;
  const cacheCreationInputTokens = mergedCache.cacheCreationReported
    ? mergedCache.cacheCreationTokens
    : stats.cacheCreationInputTokens;
  return {
    ...stats, inputTokens: cumulativeInput, outputTokens: cumulativeOutput, cachedInputTokens: cumulativeCache,
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    cacheReported: mergedCache.coverage !== 'unknown',
    ...(mergedCache.reportedRequests > 0 || mergedCache.unreportedRequests > 0 || stats.cache ? { cache: mergedCache } : {}),
    totalTokens: cumulativeInput + cumulativeOutput, lastContextTokens: inputTokens + outputTokens,
    tokensPerSec: stats.tokensPerSec,
    ...(throughput ? { throughput } : {}),
    cacheHitRate: mergedCache.hitRate ?? 0,
  };
}

/** 每个引擎恢复自己的会话上下文。累计用量与步数仍按整个会话统计。 */
export function switchStats(stats: SessionStats, from: string, to: string): SessionStats {
  if (from === to) return stats;
  const {
    lastContextTokens, contextWindow, contextWindowSource, tokensPerSec, contextEstimated, rateEstimated,
    windowModelId, throughput, contextUsage,
  } = stats;
  const otherContexts = { ...stats.otherContexts, [from]: {
    lastContextTokens, contextWindow, contextWindowSource, tokensPerSec, contextEstimated, rateEstimated,
    windowModelId, throughput, contextUsage,
  } };
  const restored = Object.hasOwn(otherContexts, to) ? otherContexts[to] : undefined;
  delete otherContexts[to];
  return { ...stats, otherContexts, lastContextTokens: 0, contextWindow: 0, tokensPerSec: 0,
    contextWindowSource: undefined, contextEstimated: undefined, rateEstimated: undefined, windowModelId: undefined, contextUsage: undefined,
    throughput: restored?.throughput, ...restored };
}

const maxTrackedUsageRequests = 256;

interface AggregatedTurnUsage {
  inputTokens?: number;
  uncachedInputTokens: number;
  outputTokens?: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheCreationReported: boolean;
  cache: CacheUsageBreakdown;
  contextTokens?: number;
  contextWindow?: number;
}

class BoundedRequestUsageStore {
  private readonly records = new Map<string, RequestUsageRecord>();
  private overflowCache = emptyCacheBreakdown();
  private overflowOutputTokens = 0;
  private hasOverflowOutput = false;
  private latestContextTokens?: number;
  private latestContextWindow?: number;

  record(incoming: RequestUsageRecord) {
    if (!incoming.requestId) return;
    const prev = this.records.get(incoming.requestId);
    const merged = mergeRequestUsageRecord(prev, incoming);
    this.records.set(incoming.requestId, merged);
    if (merged.contextTokens !== undefined) this.latestContextTokens = merged.contextTokens;
    if (merged.contextWindow !== undefined) this.latestContextWindow = merged.contextWindow;
    while (this.records.size > maxTrackedUsageRequests) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.records.get(oldestKey)!;
      this.records.delete(oldestKey);
      this.overflowCache = mergeCacheBreakdowns(this.overflowCache, buildCacheBreakdown([oldest], oldest.source));
      if (oldest.outputTokens !== undefined) {
        this.overflowOutputTokens += oldest.outputTokens;
        this.hasOverflowOutput = true;
      }
    }
  }

  hasEffectiveData(): boolean {
    if (this.overflowCache.reportedRequests > 0 || this.overflowCache.unreportedRequests > 0 || this.hasOverflowOutput) {
      return true;
    }
    for (const record of this.records.values()) {
      if (record.inputTokens !== undefined || record.outputTokens !== undefined || record.cacheReported) return true;
    }
    return false;
  }

  contextTokens() {
    return this.latestContextTokens;
  }

  contextWindow() {
    return this.latestContextWindow;
  }

  summarize(fallbackSource?: CacheMetricsSource): AggregatedTurnUsage {
    const activeBreakdown = buildCacheBreakdown(this.records.values(), fallbackSource);
    const cache = mergeCacheBreakdowns(this.overflowCache, activeBreakdown);
    let outputSum = this.overflowOutputTokens;
    let hasOutput = this.hasOverflowOutput;
    let hasInput = this.overflowCache.totalInputTokens > 0 ||
      this.overflowCache.reportedRequests > 0 ||
      this.overflowCache.unreportedRequests > 0;
    for (const record of this.records.values()) {
      if (record.outputTokens !== undefined) {
        outputSum += record.outputTokens;
        hasOutput = true;
      }
      if (record.inputTokens !== undefined) hasInput = true;
    }
    return {
      ...(hasInput ? { inputTokens: cache.totalInputTokens } : {}),
      uncachedInputTokens: cache.uncachedInputTokens,
      ...(hasOutput ? { outputTokens: outputSum } : {}),
      cacheReadTokens: cache.cacheReadTokens,
      cacheCreationTokens: cache.cacheCreationTokens,
      cacheCreationReported: Boolean(cache.cacheCreationReported),
      cache,
      ...(this.latestContextTokens !== undefined ? { contextTokens: this.latestContextTokens } : {}),
      ...(this.latestContextWindow !== undefined ? { contextWindow: this.latestContextWindow } : {}),
    };
  }
}

/**
 * 轮次级用量聚合器：
 * - 按 requestId 去重合并，处理重复流式帧、多块 assistant、重试与并发请求；
 * - 当存在本机 Relay 上游观测时优先使用 Relay 汇总，绝不与适配器/result 重复相加；
 * - 当无 Relay 而有终态 authoritative（如 Claude Code result / ACP promptResult）时校准替换实时累计。
 */
export class TurnUsageAggregator {
  private readonly relay = new BoundedRequestUsageStore();
  private readonly adapter = new BoundedRequestUsageStore();
  private authoritative?: HarnessUsage;
  private legacy?: HarnessUsage;
  private latestContextTokens?: number;
  private latestContextWindow?: number;

  recordRequest(record: RequestUsageRecord) {
    if (record.contextTokens !== undefined) this.latestContextTokens = record.contextTokens;
    if (record.contextWindow !== undefined) this.latestContextWindow = record.contextWindow;
    if (record.source === 'relay') this.relay.record(record);
    else this.adapter.record(record);
  }

  setAuthoritative(snapshot: HarnessUsage) {
    this.authoritative = { ...this.authoritative, ...snapshot };
    if (snapshot.contextTokens !== undefined) this.latestContextTokens = snapshot.contextTokens;
    if (snapshot.contextWindow !== undefined) this.latestContextWindow = snapshot.contextWindow;
  }

  updateLegacy(snapshot: HarnessUsage) {
    const next: HarnessUsage = { ...this.legacy };
    for (const key of [
      'inputTokens', 'uncachedInputTokens', 'outputTokens',
      'cachedInputTokens', 'cacheCreationInputTokens', 'contextTokens', 'contextWindow',
    ] as const) {
      const value = nonNegativeInt(snapshot[key]);
      if (value === undefined) continue;
      if (value > 0 || key === 'cachedInputTokens' || key === 'cacheCreationInputTokens' ||
        (key === 'outputTokens' && (snapshot.inputTokens ?? next.inputTokens))) {
        next[key] = value;
      }
    }
    if (snapshot.cacheReported !== undefined) next.cacheReported = snapshot.cacheReported;
    if (snapshot.cacheCreationReported !== undefined) next.cacheCreationReported = snapshot.cacheCreationReported;
    if (next.contextTokens !== undefined) this.latestContextTokens = next.contextTokens;
    if (next.contextWindow !== undefined) this.latestContextWindow = next.contextWindow;
    this.legacy = next;
  }

  private singleSnapshotSummary(snapshot: HarnessUsage, fallbackSource?: CacheMetricsSource): AggregatedTurnUsage {
    const input = nonNegativeInt(snapshot.inputTokens);
    const output = nonNegativeInt(snapshot.outputTokens);
    const rawRead = nonNegativeInt(snapshot.cachedInputTokens);
    const rawCreation = nonNegativeInt(snapshot.cacheCreationInputTokens);
    const cacheCreationReported = snapshot.cacheCreationReported === true || rawCreation !== undefined;
    // 缓存读取与缓存创建独立判定：仅上报缓存创建不能将读取记为 0%。
    const cacheReported = snapshot.cacheReported === true || rawRead !== undefined;
    const read = cacheReported ? (rawRead ?? 0) : 0;
    const creation = cacheCreationReported ? (rawCreation ?? 0) : 0;
    const totalInput = input ?? (cacheReported || cacheCreationReported ? read + creation : undefined);
    const clampedRead = totalInput !== undefined ? Math.min(read, totalInput) : read;
    const clampedCreation = totalInput !== undefined ? Math.min(creation, Math.max(0, totalInput - clampedRead)) : creation;
    const uncached = nonNegativeInt(snapshot.uncachedInputTokens) ??
      (totalInput !== undefined ? Math.max(0, totalInput - clampedRead - clampedCreation) : 0);
    const cache: CacheUsageBreakdown = totalInput !== undefined && (totalInput > 0 || cacheReported || cacheCreationReported)
      ? (cacheReported
        ? {
            coverage: 'complete',
            totalInputTokens: totalInput,
            reportedInputTokens: totalInput,
            unreportedInputTokens: 0,
            cacheReadTokens: clampedRead,
            cacheCreationTokens: clampedCreation,
            uncachedInputTokens: uncached,
            ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
            hitRate: totalInput > 0 ? Math.min(100, Math.round((clampedRead / totalInput) * 100)) : null,
            reportedRequests: 1,
            unreportedRequests: 0,
            ...(fallbackSource ? { source: fallbackSource } : {}),
          }
        : {
            coverage: 'unknown',
            totalInputTokens: totalInput,
            reportedInputTokens: 0,
            unreportedInputTokens: totalInput,
            cacheReadTokens: 0,
            cacheCreationTokens: clampedCreation,
            uncachedInputTokens: uncached,
            ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
            hitRate: null,
            reportedRequests: 0,
            unreportedRequests: 1,
            ...(fallbackSource ? { source: fallbackSource } : {}),
          })
      : emptyCacheBreakdown(fallbackSource);
    return {
      ...(totalInput !== undefined ? { inputTokens: totalInput } : {}),
      uncachedInputTokens: uncached,
      ...(output !== undefined ? { outputTokens: output } : {}),
      cacheReadTokens: cache.cacheReadTokens,
      cacheCreationTokens: cache.cacheCreationTokens,
      cacheCreationReported: Boolean(cache.cacheCreationReported),
      cache,
      ...(this.latestContextTokens !== undefined ? { contextTokens: this.latestContextTokens } : {}),
      ...(this.latestContextWindow !== undefined ? { contextWindow: this.latestContextWindow } : {}),
    };
  }

  summarize(): AggregatedTurnUsage {
    const contextWindow = this.latestContextWindow ??
      this.authoritative?.contextWindow ??
      this.legacy?.contextWindow ??
      this.adapter.contextWindow() ??
      this.relay.contextWindow();
    const contextTokens = this.relay.contextTokens() ?? this.latestContextTokens ?? this.adapter.contextTokens();

    // 1. 若有本机 Relay 的请求级上游观测，优先采用 Relay，避免与适配器或 result 重复加总。
    if (this.relay.hasEffectiveData()) {
      const relaySummary = this.relay.summarize('relay');
      return {
        ...relaySummary,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      };
    }

    // 2. 若有整轮终态权威汇总（如 Claude Code result / ACP promptResult），逐字段校准实时累计：
    //    - 权威快照明确提供的字段以权威值为准（绝不用 Math.max 保留旧值）；
    //    - 权威快照缺失的缓存字段保留已确认的实时数据并如实标注覆盖范围。
    if (this.authoritative) {
      const authRaw = this.authoritative;
      if (!this.adapter.hasEffectiveData()) {
        const auth = this.singleSnapshotSummary(authRaw);
        return {
          ...auth,
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        };
      }

      const adapterSummary = this.adapter.summarize();
      const adapterCache = adapterSummary.cache;
      const authInput = nonNegativeInt(authRaw.inputTokens);
      const authOutput = nonNegativeInt(authRaw.outputTokens);
      const authHasCacheRead = authRaw.cacheReported === true || nonNegativeInt(authRaw.cachedInputTokens) !== undefined;
      const authCacheRead = authHasCacheRead ? (nonNegativeInt(authRaw.cachedInputTokens) ?? 0) : undefined;
      const authHasCacheCreation = authRaw.cacheCreationReported === true ||
        nonNegativeInt(authRaw.cacheCreationInputTokens) !== undefined;
      const authCacheCreation = authHasCacheCreation ? (nonNegativeInt(authRaw.cacheCreationInputTokens) ?? 0) : undefined;

      const outputTokens = authOutput ?? adapterSummary.outputTokens;
      const cacheCreationReported = authHasCacheCreation ? true : adapterSummary.cacheCreationReported;
      const rawCreation = authHasCacheCreation ? authCacheCreation! : adapterSummary.cacheCreationTokens;
      const source = adapterCache.source;

      // 情况 A：权威终态明确提供了缓存读取字段 -> 直接采用权威值，绝不用 Math.max 覆盖
      if (authHasCacheRead) {
        const totalInput = authInput ?? adapterSummary.inputTokens ?? (authCacheRead! + (cacheCreationReported ? rawCreation : 0));
        let reportedInputTokens: number;
        let unreportedInputTokens: number;
        let coverage: CacheUsageBreakdown['coverage'];
        let reportedRequests: number;
        let unreportedRequests: number;

        if (adapterCache.coverage === 'partial') {
          // 保留逐请求已确认的 partial 覆盖，但缓存读取值严格取权威值 authCacheRead
          reportedInputTokens = Math.min(totalInput, Math.max(adapterCache.reportedInputTokens, authCacheRead!));
          unreportedInputTokens = Math.max(0, totalInput - reportedInputTokens);
          coverage = unreportedInputTokens > 0 || adapterCache.unreportedRequests > 0 ? 'partial' : 'complete';
          reportedRequests = Math.max(1, adapterCache.reportedRequests);
          unreportedRequests = coverage === 'partial' ? Math.max(1, adapterCache.unreportedRequests) : 0;
        } else {
          reportedInputTokens = totalInput;
          unreportedInputTokens = 0;
          coverage = 'complete';
          reportedRequests = Math.max(1, adapterCache.reportedRequests);
          unreportedRequests = 0;
        }

        const cacheReadTokens = Math.min(authCacheRead!, reportedInputTokens);
        const cacheCreationTokens = cacheCreationReported
          ? Math.min(rawCreation, Math.max(0, totalInput - cacheReadTokens))
          : 0;
        const uncachedInputTokens = Math.max(0, totalInput - cacheReadTokens - cacheCreationTokens);
        const calibratedCache: CacheUsageBreakdown = {
          coverage,
          totalInputTokens: totalInput,
          reportedInputTokens,
          unreportedInputTokens,
          cacheReadTokens,
          cacheCreationTokens,
          uncachedInputTokens,
          ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
          hitRate: reportedInputTokens > 0 ? Math.min(100, Math.round((cacheReadTokens / reportedInputTokens) * 100)) : null,
          reportedRequests,
          unreportedRequests,
          ...(source ? { source } : {}),
        };
        return {
          inputTokens: totalInput,
          uncachedInputTokens,
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          cacheReadTokens,
          cacheCreationTokens,
          cacheCreationReported,
          cache: calibratedCache,
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        };
      }

      // 情况 B：权威终态缺失缓存读取字段 -> 若实时已确认缓存读取则保留并标注覆盖范围，绝不归零退回未知
      if (adapterCache.coverage !== 'unknown') {
        const isOnlyUncachedInput = authInput !== undefined &&
          authInput < adapterCache.reportedInputTokens &&
          authRaw.uncachedInputTokens !== undefined &&
          authRaw.uncachedInputTokens === authInput;
        const totalInput = authInput === undefined
          ? (adapterSummary.inputTokens ?? adapterCache.totalInputTokens)
          : isOnlyUncachedInput
            ? authInput + adapterCache.cacheReadTokens + (cacheCreationReported ? rawCreation : 0)
            : authInput;

        let reportedInputTokens: number;
        let cacheReadTokens: number;
        let unreportedInputTokens: number;
        let coverage: CacheUsageBreakdown['coverage'];
        let reportedRequests: number;
        let unreportedRequests: number;

        if (totalInput >= adapterCache.reportedInputTokens) {
          reportedInputTokens = adapterCache.reportedInputTokens;
          cacheReadTokens = Math.min(adapterCache.cacheReadTokens, reportedInputTokens);
          unreportedInputTokens = Math.max(0, totalInput - reportedInputTokens);
          coverage = unreportedInputTokens > 0 || adapterCache.unreportedRequests > 0 ? 'partial' : 'complete';
          reportedRequests = adapterCache.reportedRequests;
          unreportedRequests = coverage === 'partial'
            ? Math.max(adapterCache.unreportedRequests, unreportedInputTokens > 0 ? 1 : 0)
            : 0;
        } else {
          reportedInputTokens = totalInput;
          cacheReadTokens = Math.min(adapterCache.cacheReadTokens, totalInput);
          unreportedInputTokens = 0;
          coverage = adapterCache.unreportedRequests > 0 ? 'partial' : 'complete';
          reportedRequests = adapterCache.reportedRequests;
          unreportedRequests = adapterCache.unreportedRequests;
        }

        const cacheCreationTokens = cacheCreationReported
          ? Math.min(rawCreation, Math.max(0, totalInput - cacheReadTokens))
          : 0;
        const uncachedInputTokens = Math.max(0, totalInput - cacheReadTokens - cacheCreationTokens);
        const calibratedCache: CacheUsageBreakdown = {
          coverage,
          totalInputTokens: totalInput,
          reportedInputTokens,
          unreportedInputTokens,
          cacheReadTokens,
          cacheCreationTokens,
          uncachedInputTokens,
          ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
          hitRate: reportedInputTokens > 0 ? Math.min(100, Math.round((cacheReadTokens / reportedInputTokens) * 100)) : null,
          reportedRequests,
          unreportedRequests,
          ...(source ? { source } : {}),
        };
        return {
          inputTokens: totalInput,
          uncachedInputTokens,
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          cacheReadTokens,
          cacheCreationTokens,
          cacheCreationReported,
          cache: calibratedCache,
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        };
      }

      // 实时与终态均未上报缓存读取：保持 unknown，同时独立保留已上报的缓存创建数据
      const totalInput = authInput ?? adapterSummary.inputTokens;
      const cacheCreationTokens = cacheCreationReported
        ? (totalInput !== undefined ? Math.min(rawCreation, totalInput) : rawCreation)
        : 0;
      const uncachedInputTokens = totalInput !== undefined ? Math.max(0, totalInput - cacheCreationTokens) : 0;
      const unknownCache: CacheUsageBreakdown = {
        coverage: 'unknown',
        totalInputTokens: totalInput ?? 0,
        reportedInputTokens: 0,
        unreportedInputTokens: totalInput ?? 0,
        cacheReadTokens: 0,
        cacheCreationTokens,
        uncachedInputTokens,
        ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
        hitRate: null,
        reportedRequests: 0,
        unreportedRequests: (totalInput ?? 0) > 0 || cacheCreationReported ? Math.max(1, adapterCache.unreportedRequests) : 0,
        ...(source ? { source } : {}),
      };
      return {
        ...(totalInput !== undefined ? { inputTokens: totalInput } : {}),
        uncachedInputTokens,
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        cacheReadTokens: 0,
        cacheCreationTokens,
        cacheCreationReported,
        cache: unknownCache,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      };
    }

    // 3. 实时阶段：按逐请求去重汇总展示。
    if (this.adapter.hasEffectiveData()) {
      const adapterSummary = this.adapter.summarize();
      return {
        ...adapterSummary,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      };
    }

    // 4. 兼容旧式直接调用 report({ inputTokens, outputTokens, cachedInputTokens })。
    if (this.legacy) {
      const legacySummary = this.singleSnapshotSummary(this.legacy);
      return {
        ...legacySummary,
        ...(contextTokens !== undefined ? { contextTokens } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      };
    }

    return {
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      cacheCreationReported: false,
      cache: emptyCacheBreakdown(),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    };
  }
}

export class ExternalMeter {
  private readonly start = Date.now();
  private readonly runStartedAt: number;
  private readonly queueWaitMs: number;
  private readonly taskTier: TaskExecutionTier;
  private readonly officeIntent?: OfficeTaskIntent;
  private readonly calls = new Set<string>();
  private readonly completedTools = new Set<string>();
  private readonly activeTools = new Set<string>();
  private readonly activeToolStarts = new Map<string, number>();
  private readonly relayRequestIds = new Set<string>();
  private readonly adapterRequestIds = new Set<string>();
  private readonly usageAggregator = new TurnUsageAggregator();
  private readonly performance = new TurnPerformanceMeter();
  private readonly relayPerformance = new TurnPerformanceMeter();
  private output = 0;
  private input = 0;
  private previousContext = 0;
  private setupMs = 0;
  private skillMatchMs = 0;
  private memoryQueryMs = 0;
  private contextAssemblyMs = 0;
  private setupRecorded = false;
  private toolCalls = 0;
  private toolFailures = 0;
  private toolDurationMs = 0;
  private validationMs = 0;
  private approvalWaitMs = 0;
  private handoffMs = 0;
  private providerWaitMs = 0;
  private desktopActions = 0;
  private desktopScreenshots = 0;
  private approvals = 0;
  private firstOutputAt?: number;

  constructor(options: {
    startedAt?: number;
    queueWaitMs?: number;
    taskTier?: TaskExecutionTier;
    officeIntent?: OfficeTaskIntent;
    skillMatchMs?: number;
    memoryQueryMs?: number;
  } = {}) {
    this.runStartedAt = options.startedAt ?? performance.now();
    this.queueWaitMs = Math.max(0, options.queueWaitMs ?? 0);
    this.taskTier = options.taskTier ?? 'standard';
    this.officeIntent = options.officeIntent;
    this.skillMatchMs = Math.max(0, options.skillMatchMs ?? 0);
    this.memoryQueryMs = Math.max(0, options.memoryQueryMs ?? 0);
  }

  begin(prompt: string, previousContext: number) {
    this.input = estimateTokens(prompt);
    this.previousContext = previousContext;
  }

  tool(callId: string) {
    if (!this.calls.has(callId)) this.toolCalls++;
    this.calls.add(callId);
    this.activeTools.add(callId);
    this.activeToolStarts.set(callId, performance.now());
  }

  toolDone(callId: string, durationMs = 0, ok = true, isValidation = false) {
    const startedAt = this.activeToolStarts.get(callId);
    const observedDurationMs = startedAt === undefined ? 0 : performance.now() - startedAt;
    this.activeTools.delete(callId);
    this.activeToolStarts.delete(callId);
    if (this.completedTools.has(callId)) return;
    this.completedTools.add(callId);
    if (!ok) this.toolFailures++;
    const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : observedDurationMs;
    if (duration > 0) {
      this.toolDurationMs += duration;
      if (isValidation) this.validationMs += duration;
    }
  }

  hasActiveTools() {
    return this.activeTools.size > 0;
  }

  append(delta: string) {
    // 累计分数，避免流式英文单字符被逐块向上取整。
    this.output += tokenWeight(delta);
    this.performance.setPhase('decoding');
    this.relayPerformance.setPhase('decoding');
  }

  markSetup() {
    if (this.setupRecorded) return;
    this.setupRecorded = true;
    // 顶层耗时分区互斥：准备时间不包含已单独记录的模型名额等待。
    this.setupMs = Math.max(0, performance.now() - this.runStartedAt - this.providerWaitMs);
  }

  markOutput() {
    this.firstOutputAt ??= performance.now();
  }

  approvalWait(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.approvalWaitMs += durationMs;
  }

  recordDesktopTelemetry(event: { actions?: number; screenshots?: number; approvals?: number; handoffMs?: number }) {
    if (event.actions && event.actions > 0) this.desktopActions += Math.trunc(event.actions);
    if (event.screenshots && event.screenshots > 0) this.desktopScreenshots += Math.trunc(event.screenshots);
    if (event.approvals && event.approvals > 0) this.approvals += Math.trunc(event.approvals);
    if (event.handoffMs && event.handoffMs > 0) this.handoffMs += Math.round(event.handoffMs);
  }

  providerWait(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.providerWaitMs += durationMs;
  }

  contextAssembly(durationMs: number) {
    if (Number.isFinite(durationMs) && durationMs > 0) this.contextAssemblyMs += durationMs;
  }

  metric(event: ModelMetricEvent) {
    const relay = this.isRelayMetric(event);
    if (relay) this.relayRequestIds.add(event.requestId);
    else this.adapterRequestIds.add(event.requestId);
    if (event.type === 'output') this.markOutput();
    if (event.type === 'usage' && (
      event.inputTokens !== undefined ||
      event.cacheReported !== undefined ||
      event.cacheReadInputTokens !== undefined ||
      event.cacheCreationInputTokens !== undefined
    )) {
      this.usageAggregator.recordRequest({
        requestId: event.requestId,
        source: event.source ?? 'acp',
        ...(event.inputTokens !== undefined ? { inputTokens: event.inputTokens } : {}),
        ...(event.uncachedInputTokens !== undefined ? { uncachedInputTokens: event.uncachedInputTokens } : {}),
        ...(event.cacheReadInputTokens !== undefined ? { cacheReadInputTokens: event.cacheReadInputTokens } : {}),
        ...(event.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens: event.cacheCreationInputTokens } : {}),
        ...(event.outputTokens !== undefined ? { outputTokens: event.outputTokens } : {}),
        ...(event.contextTokens !== undefined ? { contextTokens: event.contextTokens } : {}),
        ...(event.contextWindow !== undefined ? { contextWindow: event.contextWindow } : {}),
        cacheReported: Boolean(event.cacheReported || event.cacheReadInputTokens !== undefined),
        ...(event.cacheCreationReported || event.cacheCreationInputTokens !== undefined ? { cacheCreationReported: true } : {}),
        ...(event.final !== undefined ? { final: event.final } : {}),
      });
    }
    (relay ? this.relayPerformance : this.performance).accept(event);
  }

  /** Relay 与原生适配器可能对同一模型请求各报一次（requestId 不同）；Relay 观测存在时由其独占计时与请求计数。 */
  private isRelayMetric(event: ModelMetricEvent): boolean {
    if (event.type === 'start') return event.source === 'relay';
    if (event.type === 'usage' && event.source !== undefined) return event.source === 'relay';
    return this.relayRequestIds.has(event.requestId);
  }

  phase(phase: ModelMetricPhase) {
    this.performance.setPhase(phase);
    this.relayPerformance.setPhase(phase);
  }

  report(snapshot: HarnessUsage) {
    if (snapshot.requestUsage) {
      this.usageAggregator.recordRequest(snapshot.requestUsage);
    }
    if (snapshot.authoritative) {
      this.usageAggregator.setAuthoritative(snapshot);
    } else if (!snapshot.requestUsage) {
      this.usageAggregator.updateLegacy(snapshot);
    } else {
      // requestUsage 存在时仍同步更新上下文窗口与最近上下文
      const ctxOnly: HarnessUsage = {};
      if (snapshot.contextTokens !== undefined) ctxOnly.contextTokens = snapshot.contextTokens;
      if (snapshot.contextWindow !== undefined) ctxOnly.contextWindow = snapshot.contextWindow;
      if (Object.keys(ctxOnly).length) this.usageAggregator.updateLegacy(ctxOnly);
    }
  }

  reportedUsage() {
    const turn = this.usageAggregator.summarize();
    return { inputTokens: turn.inputTokens, outputTokens: turn.outputTokens };
  }

  snapshot(base: SessionStats, modelId: string, completed = false): SessionStats {
    const turn = this.usageAggregator.summarize();
    const relayActive = this.relayRequestIds.size > 0;
    const activePerformance = relayActive ? this.relayPerformance : this.performance;
    const requestIds = relayActive ? this.relayRequestIds : this.adapterRequestIds;
    const model = activePerformance.snapshot();
    const input = turn.inputTokens ?? this.input;
    const modelOutput = model?.outputTokens && model.outputTokens > 0 ? model.outputTokens : undefined;
    const output = turn.outputTokens ?? modelOutput ?? Math.ceil(this.output);
    const outputEstimated = turn.outputTokens === undefined &&
      (modelOutput === undefined || model?.estimated !== false);
    const elapsedMs = Math.max(1, Date.now() - this.start);
    const phase = completed ? 'complete' : activePerformance.currentPhase();
    if (model) model.phase = phase;
    const throughput = throughputStats(model, turnAverageStats(output, elapsedMs, outputEstimated), phase);
    const baseCache = deriveLegacyCacheBreakdown(base);
    // 新一轮尚无任何请求上报时，mergeCacheBreakdowns 原样保留 baseCache，不把历史缓存状态重置为未知。
    const mergedCache = mergeCacheBreakdowns(baseCache, turn.cache);
    const inputTokens = base.inputTokens + input;
    const outputTokens = base.outputTokens + output;
    const cachedInputTokens = mergedCache.cacheReadTokens;
    const cacheCreationInputTokens = mergedCache.cacheCreationReported
      ? mergedCache.cacheCreationTokens
      : base.cacheCreationInputTokens;
    const window = turn.contextWindow ?? (base.windowModelId === modelId ? base.contextWindow : 0);
    const lastContextTokens = turn.contextTokens ?? this.previousContext + this.input + Math.ceil(this.output);
    const diagnostics = new TurnDiagnosticsMeter(this.taskTier, this.officeIntent, this.runStartedAt);
    diagnostics.recordQueueWait(this.queueWaitMs);
    diagnostics.recordSetup(this.setupMs);
    diagnostics.recordSkillMatch(this.skillMatchMs);
    diagnostics.recordMemoryQuery(this.memoryQueryMs);
    diagnostics.recordContextAssembly(this.contextAssemblyMs);
    diagnostics.recordApprovalWait(this.approvalWaitMs);
    diagnostics.recordProviderWait(this.providerWaitMs);
    for (let index = 0; index < requestIds.size; index++) diagnostics.recordModelRequest();
    diagnostics.recordToolSummary(this.toolCalls, this.toolFailures, this.toolDurationMs, this.validationMs);
    diagnostics.recordStepTokens({
      inputTokens: input,
      uncachedInputTokens: turn.cache.reportedRequests > 0 || turn.cache.unreportedRequests > 0 || turn.cache.cacheCreationReported
        ? turn.uncachedInputTokens
        : input,
      cachedInputTokens: turn.cacheReadTokens,
      ...(turn.cacheCreationReported ? { cacheCreationInputTokens: turn.cacheCreationTokens, cacheCreationReported: true } : {}),
      cache: turn.cache,
      outputTokens: output,
      estimated: turn.inputTokens === undefined || turn.outputTokens === undefined,
    });
    const lastTurnTelemetry = {
      ...diagnostics.snapshot({
        progressInterventions: 0,
        lastContextTokens,
        model,
        ...(this.firstOutputAt !== undefined ? { firstOutputAt: this.firstOutputAt } : {}),
        modelRequestsReported: requestIds.size > 0,
      }),
      ...(this.handoffMs > 0 ? { handoffMs: this.handoffMs } : {}),
      ...(this.approvals > 0 ? { approvals: this.approvals } : {}),
      ...(this.desktopActions > 0 || this.desktopScreenshots > 0 || this.approvals > 0 ? {
        desktopActions: this.desktopActions,
        desktopScreenshots: this.desktopScreenshots,
      } : {}),
    };
    const hasCacheBreakdown = mergedCache.reportedRequests > 0 ||
      mergedCache.unreportedRequests > 0 ||
      Boolean(mergedCache.cacheCreationReported) ||
      Boolean(base.cache);
    const executedRound = completed || this.calls.size > 0;
    return {
      ...base, rounds: base.rounds + Number(executedRound), steps: base.steps + this.calls.size,
      inputTokens, outputTokens, cachedInputTokens, totalTokens: inputTokens + outputTokens,
      ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
      usageEstimated: !!base.usageEstimated || turn.inputTokens === undefined || turn.outputTokens === undefined,
      cacheReported: mergedCache.coverage !== 'unknown',
      ...(hasCacheBreakdown ? { cache: mergedCache } : {}),
      cacheHitRate: mergedCache.hitRate ?? 0,
      lastContextTokens,
      contextEstimated: turn.contextTokens === undefined, contextWindow: window, windowModelId: modelId,
      contextWindowSource: window ? 'discovered' : undefined,
      rateEstimated: outputEstimated,
      tokensPerSec: tokenRate(output, elapsedMs),
      ...(throughput ? { throughput } : {}),
      lastTurnTelemetry,
    };
  }
}
