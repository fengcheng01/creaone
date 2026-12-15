import { estimateTokens, tokenWeight } from '../../common/token-estimate.ts';
export { estimateTokens } from '../../common/token-estimate.ts';
import type { streamText } from 'ai';
import type { HarnessUsage } from './harnesses/types.ts';
import type { SessionStats } from '../shared/contract.ts';

type StepResult = Pick<ReturnType<typeof streamText>, 'usage' | 'totalUsage' | 'providerMetadata'>;

function validTokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function estimateOutputTokens(characters: number) {
  return Math.ceil(characters / 4);
}

export function tokenRate(tokens: number, durationMs: number) {
  return Math.round(tokens * 10_000 / Math.max(1, durationMs)) / 10;
}

export async function collectStepStats(
  stats: SessionStats, result: StepResult, generatedCharacters: number, generationMs: number,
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
    tokensPerSec: outputTokens > 0 ? tokenRate(outputTokens, generationMs) : stats.tokensPerSec,
    cacheHitRate: cumulativeInput > 0 ? Math.min(100, Math.round(cumulativeCache / cumulativeInput * 100)) : 0,
  };
}

/** 每个引擎恢复自己的会话上下文。累计用量与步数仍按整个会话统计。 */
export function switchStats(stats: SessionStats, from: string, to: string): SessionStats {
  if (from === to) return stats;
  const { lastContextTokens, contextWindow, contextWindowSource, tokensPerSec, contextEstimated, rateEstimated, windowModelId } = stats;
  const otherContexts = { ...stats.otherContexts, [from]: {
    lastContextTokens, contextWindow, contextWindowSource, tokensPerSec, contextEstimated, rateEstimated, windowModelId,
  } };
  const restored = Object.hasOwn(otherContexts, to) ? otherContexts[to] : undefined;
  delete otherContexts[to];
  return { ...stats, otherContexts, lastContextTokens: 0, contextWindow: 0, tokensPerSec: 0,
    contextWindowSource: undefined, contextEstimated: undefined, rateEstimated: undefined, windowModelId: undefined, ...restored };
}

export class ExternalMeter {
  private readonly start = Date.now();
  private readonly calls = new Set<string>();
  private readonly usage: HarnessUsage = {};
  private output = 0;
  private input = 0;
  private previousContext = 0;

  begin(prompt: string, previousContext: number) {
    this.input = estimateTokens(prompt);
    this.previousContext = previousContext;
  }

  tool(callId: string) { this.calls.add(callId); }

  append(delta: string) {
    // 累计分数，避免流式英文单字符被逐块向上取整。
    this.output += tokenWeight(delta);
  }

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
    const input = usage.inputTokens ?? this.input;
    const output = usage.outputTokens ?? Math.ceil(this.output);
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
      rateEstimated: usage.outputTokens === undefined,
      tokensPerSec: tokenRate(output, Math.max(250, Date.now() - this.start)),
    };
  }
}
