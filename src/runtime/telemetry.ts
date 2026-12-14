import type { streamText } from 'ai';
import type { SessionStats } from '../shared/contract.ts';

type StepResult = Pick<ReturnType<typeof streamText>, 'usage' | 'totalUsage' | 'providerMetadata'>;

function validTokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function estimateOutputTokens(characters: number) {
  return Math.ceil(characters / 4);
}

/**
 * 按字符估算 token 数，供不上报用量的外部引擎（ACP）使用：
 * 中日韩字符约 1 字符 1 token，其余按 4 字符 1 token。
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const char of text) if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}/u.test(char)) cjk += 1;
  return cjk + Math.ceil(Math.max(0, text.length - cjk) / 4);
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
