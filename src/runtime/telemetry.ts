import { estimateTokens, tokenWeight } from '../../common/token-estimate.ts';
export { estimateTokens } from '../../common/token-estimate.ts';
import type { streamText } from 'ai';
import type { HarnessUsage } from './harnesses/types.ts';
import type {
  ModelMetricPhase, ModelMetricSource, ModelThroughputStats, SessionStats, SessionThroughputStats,
  TurnAverageStats,
} from '../shared/contract.ts';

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

export async function collectStepStats(
  stats: SessionStats, result: StepResult, generatedCharacters: number, _generationMs: number,
  throughput?: SessionThroughputStats,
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
