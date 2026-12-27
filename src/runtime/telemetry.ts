import { estimateTokens, tokenWeight } from '../../common/token-estimate.ts';
export { estimateTokens } from '../../common/token-estimate.ts';
import type { streamText } from 'ai';
import type { HarnessUsage } from './harnesses/types.ts';
import type {
  ModelMetricPhase, ModelMetricSource, ModelThroughputStats, SessionStats, SessionThroughputStats,
  TurnAverageStats, TurnTelemetrySummary,
} from '../shared/contract.ts';
import type { OfficeTaskIntent, TaskExecutionTier } from './execution-policy.ts';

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
  | { type: 'usage'; requestId: string; at?: number; outputTokens: number }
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
      meter.usage(event.outputTokens);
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
  'retryMs', 'modelRequestMs', 'setupMs'] as const;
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
  private readonly active = new Map<Phase, number>();
  private readonly durations = {
    setupMs: 0, modelRequestMs: 0, approvalWaitMs: 0, handoffMs: 0, toolDurationMs: 0, validationMs: 0, retryMs: 0,
  };
  private cursor = 0;
  private approvals = 0;
  private desktopActions = 0;
  private desktopScreenshots = 0;
  private modelRequests = 0;
  private toolCalls = 0;
  private toolFailures = 0;
  private retries = 0;
  private inputTokens = 0;
  private cachedInputTokens = 0;
  private outputTokens = 0;
  private reasoningTokens: number | null = null;
  private estimated = false;

  constructor(taskTier: TaskExecutionTier, officeIntent?: OfficeTaskIntent, startedAt = performance.now()) {
    this.taskTier = taskTier;
    this.officeIntent = officeIntent;
    this.startedAt = startedAt;
  }

  private advance(now: number) {
    // 先舍入相对时间戳再作差，避免多段毫秒取整后超过墙钟跨度。
    const next = Math.max(this.cursor, Math.round(now - this.startedAt));
    const phase = phasePriority.find(key => this.active.has(key));
    if (phase) this.durations[phase] += next - this.cursor;
    this.cursor = next;
  }

  begin(phase: Phase, now = performance.now()) {
    this.advance(now);
    this.active.set(phase, (this.active.get(phase) ?? 0) + 1);
    let ended = false;
    return (end = performance.now()) => {
      if (ended) return;
      ended = true;
      this.advance(end);
      const remaining = this.active.get(phase)! - 1;
      if (remaining) this.active.set(phase, remaining);
      else this.active.delete(phase);
    };
  }

  beginModelRequest(retry: boolean, now = performance.now()) {
    this.modelRequests++;
    if (retry) this.retries++;
    return this.begin(retry ? 'retryMs' : 'modelRequestMs', now);
  }

  beginTool(name: string, retry = false, started = performance.now()) {
    this.toolCalls++;
    if (retry) this.retries++;
    const validation = name === 'office_verify_docx' || name === 'run_project_action' || name === 'desktop_wait';
    const end = this.begin(validation ? 'validationMs' : retry ? 'retryMs' : 'toolDurationMs', started);
    // 单条回执只扣自己的人工等待，不能拿整个轮次的并行等待作差。
    let waitingMs = 0;
    const wait = (phase: 'approvalWaitMs' | 'handoffMs') => {
      const start = performance.now();
      const stop = this.begin(phase, start);
      return () => {
        const now = performance.now();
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
      elapsedMs: () => Math.max(0, Math.round(performance.now() - started - waitingMs)),
      finish: (ok: boolean, now = performance.now()) => {
        if (!ok) this.toolFailures++;
        end(now);
      },
    };
  }

  recordStepTokens(tokens: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    estimated?: boolean;
  }) {
    if (validTokens(tokens.inputTokens)) this.inputTokens += tokens.inputTokens;
    if (validTokens(tokens.cachedInputTokens)) this.cachedInputTokens += tokens.cachedInputTokens;
    if (validTokens(tokens.outputTokens)) this.outputTokens += tokens.outputTokens;
    if (tokens.reasoningTokens !== undefined && validTokens(tokens.reasoningTokens)) {
      this.reasoningTokens = (this.reasoningTokens ?? 0) + tokens.reasoningTokens;
    }
    if (tokens.estimated) this.estimated = true;
  }

  snapshot(options: {
    now?: number;
    progressInterventions: number;
    lastContextTokens: number;
    model?: ModelThroughputStats;
  }): TurnTelemetrySummary {
    this.advance(options.now ?? performance.now());
    return {
      taskTier: this.taskTier,
      ...(this.officeIntent ? { officeIntent: this.officeIntent } : {}),
      totalElapsedMs: this.cursor,
      ...this.durations,
      approvals: this.approvals,
      desktopActions: this.desktopActions,
      desktopScreenshots: this.desktopScreenshots,
      modelRequests: this.modelRequests,
      toolCalls: this.toolCalls,
      toolFailures: this.toolFailures,
      retries: this.retries,
      progressInterventions: options.progressInterventions,
      ttftMs: options.model?.ttftMs !== undefined ? Math.round(options.model.ttftMs) : null,
      modelDecodeMs: options.model?.decodeMs !== undefined ? Math.round(options.model.decodeMs) : null,
      tokens: {
        inputTokens: this.inputTokens,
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
    cachedInputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
    estimated?: boolean;
  }) => void,
): Promise<SessionStats> {
  const [usage, totalUsage, metadata] = await Promise.all([result.usage, result.totalUsage, result.providerMetadata]);
  const inputTokens = [usage.inputTokens, totalUsage.inputTokens].find(validTokens) ?? 0;
  const reportedOutput = [usage.outputTokens, totalUsage.outputTokens].find(validTokens);
  const outputTokens = reportedOutput ?? estimateOutputTokens(generatedCharacters);
  const routerUsage = metadata?.openrouter?.usage as { prompt_tokens_details?: { cached_tokens?: unknown } } | undefined;
  // 部分适配器会把缺失的缓存用量归零，继续检查厂商字段。
  const cachedInputTokens = [
    usage.cachedInputTokens, usage.inputTokenDetails?.cacheReadTokens,
    metadata?.anthropic?.cacheReadInputTokens, metadata?.openai?.cachedPromptTokens,
    metadata?.deepseek?.promptCacheHitTokens, routerUsage?.prompt_tokens_details?.cached_tokens,
    totalUsage.cachedInputTokens, totalUsage.inputTokenDetails?.cacheReadTokens,
  ].find((value): value is number => validTokens(value) && value > 0) ?? 0;
  const reasoningTokens = extractReasoningTokens(
    usage as { reasoningTokens?: unknown; outputTokenDetails?: { reasoningTokens?: unknown } },
    metadata as Record<string, Record<string, unknown> | undefined> | undefined,
  );
  onStepTokens?.({
    inputTokens,
    cachedInputTokens,
    outputTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    estimated: reportedOutput === undefined,
  });
  const cumulativeInput = stats.inputTokens + inputTokens;
  const cumulativeOutput = stats.outputTokens + outputTokens;
  const cumulativeCache = stats.cachedInputTokens + cachedInputTokens;
  return {
    ...stats, inputTokens: cumulativeInput, outputTokens: cumulativeOutput, cachedInputTokens: cumulativeCache,
    totalTokens: cumulativeInput + cumulativeOutput, lastContextTokens: inputTokens + outputTokens,
    tokensPerSec: stats.tokensPerSec,
    ...(throughput ? { throughput } : {}),
    cacheHitRate: cumulativeInput > 0 ? Math.min(100, Math.round(cumulativeCache / cumulativeInput * 100)) : 0,
  };
}

/** 每个引擎恢复自己的会话上下文。累计用量与步数仍按整个会话统计。 */
export function switchStats(stats: SessionStats, from: string, to: string): SessionStats {
  if (from === to) return stats;
  const {
    lastContextTokens, contextWindow, contextWindowSource, tokensPerSec, contextEstimated, rateEstimated,
    windowModelId, throughput,
  } = stats;
  const otherContexts = { ...stats.otherContexts, [from]: {
    lastContextTokens, contextWindow, contextWindowSource, tokensPerSec, contextEstimated, rateEstimated,
    windowModelId, throughput,
  } };
  const restored = Object.hasOwn(otherContexts, to) ? otherContexts[to] : undefined;
  delete otherContexts[to];
  return { ...stats, otherContexts, lastContextTokens: 0, contextWindow: 0, tokensPerSec: 0,
    contextWindowSource: undefined, contextEstimated: undefined, rateEstimated: undefined, windowModelId: undefined,
    throughput: restored?.throughput, ...restored };
}

export class ExternalMeter {
  private readonly start = Date.now();
  private readonly calls = new Set<string>();
  private readonly activeTools = new Set<string>();
  private readonly usage: HarnessUsage = {};
  private readonly performance = new TurnPerformanceMeter();
  private output = 0;
  private input = 0;
  private previousContext = 0;

  begin(prompt: string, previousContext: number) {
    this.input = estimateTokens(prompt);
    this.previousContext = previousContext;
  }

  tool(callId: string) {
    this.calls.add(callId);
    this.activeTools.add(callId);
  }

  toolDone(callId: string) {
    this.activeTools.delete(callId);
  }

  hasActiveTools() {
    return this.activeTools.size > 0;
  }

  append(delta: string) {
    // 累计分数，避免流式英文单字符被逐块向上取整。
    this.output += tokenWeight(delta);
    this.performance.setPhase('decoding');
  }

  metric(event: ModelMetricEvent) { this.performance.accept(event); }

  phase(phase: ModelMetricPhase) { this.performance.setPhase(phase); }

  report(snapshot: HarnessUsage) {
    for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'contextTokens', 'contextWindow'] as const) {
      const value = snapshot[key];
      if (validTokens(value) && Number.isSafeInteger(value) && (value > 0 || key === 'cachedInputTokens' ||
        (key === 'outputTokens' && snapshot.inputTokens))) this.usage[key] = value;
    }
  }

  reportedUsage() {
    const { inputTokens, outputTokens } = this.usage;
    return { inputTokens, outputTokens };
  }

  snapshot(base: SessionStats, modelId: string, completed = false): SessionStats {
    const usage = this.usage;
    const model = this.performance.snapshot();
    const input = usage.inputTokens ?? this.input;
    const modelOutput = model?.outputTokens && model.outputTokens > 0 ? model.outputTokens : undefined;
    const output = usage.outputTokens ?? modelOutput ?? Math.ceil(this.output);
    const outputEstimated = usage.outputTokens === undefined &&
      (modelOutput === undefined || model?.estimated !== false);
    const elapsedMs = Math.max(1, Date.now() - this.start);
    const phase = completed ? 'complete' : this.performance.currentPhase();
    if (model) model.phase = phase;
    const throughput = throughputStats(model, turnAverageStats(output, elapsedMs, outputEstimated), phase);
    const inputTokens = base.inputTokens + input;
    const outputTokens = base.outputTokens + output;
    const cachedInputTokens = base.cachedInputTokens + (usage.cachedInputTokens ?? 0);
    const window = usage.contextWindow ?? (base.windowModelId === modelId ? base.contextWindow : 0);
    return {
      ...base, rounds: base.rounds + Number(completed), steps: base.steps + this.calls.size,
      inputTokens, outputTokens, cachedInputTokens, totalTokens: inputTokens + outputTokens,
      usageEstimated: !!base.usageEstimated || usage.inputTokens === undefined || usage.outputTokens === undefined,
      cacheReported: usage.cachedInputTokens !== undefined,
      cacheHitRate: inputTokens ? Math.min(100, Math.round(cachedInputTokens / inputTokens * 100)) : 0,
      lastContextTokens: usage.contextTokens ?? this.previousContext + this.input + Math.ceil(this.output),
      contextEstimated: usage.contextTokens === undefined, contextWindow: window, windowModelId: modelId,
      contextWindowSource: window ? 'discovered' : undefined,
      rateEstimated: outputEstimated,
      tokensPerSec: tokenRate(output, elapsedMs),
      ...(throughput ? { throughput } : {}),
    };
  }
}
