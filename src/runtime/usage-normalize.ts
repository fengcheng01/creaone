import type {
  AgentModelProtocol,
  CacheMetricsSource,
  CacheUsageBreakdown,
  SessionStats,
  UsageCacheCoverage,
} from '../shared/contract.ts';

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

/** 仅接受有限且非负的安全整数；允许 0，绝不把未上报(undefined)当成 0。 */
export function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/** 仅接受有限且非负的数值（兼容非整数场景下的兜底读取，落统计时仍需谨慎）。 */
function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 单次模型请求归一化后的用量快照。 */
export interface NormalizedUsageSnapshot {
  /** 总输入 Token = 普通输入 + 缓存读取 + 缓存创建。 */
  inputTokens?: number;
  /** 未命中且未写入缓存的普通输入 Token。 */
  uncachedInputTokens?: number;
  /** 缓存读取 Token；未上报时为 undefined。 */
  cacheReadInputTokens?: number;
  /** 缓存创建/写入 Token；未上报时为 undefined。 */
  cacheCreationInputTokens?: number;
  /** 输出 Token（不含未单独拆分时的估算）。 */
  outputTokens?: number;
  /** 显式上报的推理 Token（仅透传，不改变输入口径）。 */
  reasoningTokens?: number;
  /** 最近一次请求的上下文占用（总输入 + 输出）。 */
  contextTokens?: number;
  /** 是否明确上报了至少一个缓存字段（read 或 creation/write）。 */
  cacheReported: boolean;
  /** 是否明确上报了缓存创建/写入字段。 */
  cacheCreationReported?: boolean;
}

/** 请求级缓存与用量记录，供各引擎与 Relay 按 requestId 去重聚合。 */
export interface RequestUsageRecord extends NormalizedUsageSnapshot {
  requestId: string;
  source: CacheMetricsSource;
  contextWindow?: number;
  final?: boolean;
}

/** 仅允许 JSON 数值与嵌套对象，满足 AI SDK SharedV3ProviderMetadata 类型约束。 */
export type SanitizedRawUsageValue = number | { [key: string]: SanitizedRawUsageValue };
export type SanitizedRawUsageObject = { [key: string]: SanitizedRawUsageValue };

/** 仅提取可安全保存/透传的白名单数字字段，绝不保存请求正文或凭据。 */
export function sanitizeRawUsageObject(raw: unknown): SanitizedRawUsageObject | undefined {
  const usage = asObject(raw);
  if (!usage) return undefined;
  const result: SanitizedRawUsageObject = {};
  for (const key of [
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'input_tokens',
    'output_tokens',
    'prompt_cache_hit_tokens',
    'prompt_cache_miss_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
    'cacheReadInputTokens',
    'cacheCreationInputTokens',
    'cached_tokens',
    'cache_write_tokens',
    'cachedInputTokens',
  ] as const) {
    const value = nonNegativeInt(usage[key]);
    if (value !== undefined) result[key] = value;
  }
  const promptDetails = asObject(usage.prompt_tokens_details);
  if (promptDetails) {
    const details: SanitizedRawUsageObject = {};
    for (const key of ['cached_tokens', 'cache_write_tokens', 'cache_creation_tokens'] as const) {
      const value = nonNegativeInt(promptDetails[key]);
      if (value !== undefined) details[key] = value;
    }
    if (Object.keys(details).length) result.prompt_tokens_details = details;
  }
  const inputDetails = asObject(usage.input_tokens_details);
  if (inputDetails) {
    const details: SanitizedRawUsageObject = {};
    for (const key of ['cached_tokens', 'cache_write_tokens', 'cache_creation_tokens'] as const) {
      const value = nonNegativeInt(inputDetails[key]);
      if (value !== undefined) details[key] = value;
    }
    if (Object.keys(details).length) result.input_tokens_details = details;
  }
  const completionDetails = asObject(usage.completion_tokens_details);
  if (completionDetails) {
    const reasoning = nonNegativeInt(completionDetails.reasoning_tokens);
    if (reasoning !== undefined) result.completion_tokens_details = { reasoning_tokens: reasoning };
  }
  return Object.keys(result).length ? result : undefined;
}

/**
 * 统一解析各协议原生 usage 字段。
 * - Anthropic Messages：`input_tokens` 不含缓存，总输入 = `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`。
 * - OpenAI Chat / DeepSeek / Magpie / OpenRouter：`prompt_tokens` 已含缓存，普通输入 = `prompt_tokens - cached - cache_write`。
 * - OpenAI Responses：`input_tokens` 已含缓存，普通输入 = `input_tokens - cached - cache_write`。
 * - 缺失缓存字段时严格保持 `cacheReported: false`、`cacheReadInputTokens: undefined`，绝不按 0 处理。
 */
export function normalizeRawUsage(
  raw: unknown,
  protocol: AgentModelProtocol | 'auto' = 'auto',
): NormalizedUsageSnapshot {
  const usage = asObject(raw);
  if (!usage) return { cacheReported: false };

  const promptDetails = asObject(usage.prompt_tokens_details);
  const inputDetails = asObject(usage.input_tokens_details);
  const completionDetails = asObject(usage.completion_tokens_details);
  const outputDetails = asObject(usage.output_tokens_details);

  const isAnthropicStyle = protocol === 'anthropic-messages' || (
    protocol === 'auto' &&
    usage.prompt_tokens === undefined &&
    usage.input_tokens !== undefined &&
    inputDetails === undefined &&
    promptDetails === undefined &&
    usage.prompt_cache_hit_tokens === undefined
  );

  if (isAnthropicStyle) {
    const uncached = nonNegativeInt(usage.input_tokens);
    const rawCacheRead = nonNegativeInt(usage.cache_read_input_tokens);
    const rawCacheCreation = nonNegativeInt(usage.cache_creation_input_tokens);
    const outputTokens = nonNegativeInt(usage.output_tokens);
    const reasoningTokens = nonNegativeInt(outputDetails?.thinking_tokens) ?? nonNegativeInt(outputDetails?.reasoning_tokens);
    const cacheCreationReported = rawCacheCreation !== undefined;
    // 缓存读取与缓存创建独立判定：仅上报 cache_creation 不能证明 cache_read 为 0。
    const cacheReported = rawCacheRead !== undefined;
    const cacheRead = rawCacheRead;
    const inputTokens = uncached !== undefined
      ? uncached + (cacheRead ?? 0) + (rawCacheCreation ?? 0)
      : undefined;
    const contextTokens = inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined;
    return {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(uncached !== undefined ? { uncachedInputTokens: uncached } : {}),
      ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
      ...(rawCacheCreation !== undefined ? { cacheCreationInputTokens: rawCacheCreation } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      cacheReported,
      ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
    };
  }

  const isResponsesStyle = protocol === 'openai-responses' || (
    protocol === 'auto' && usage.prompt_tokens === undefined && inputDetails !== undefined
  );

  const totalInput = isResponsesStyle
    ? (nonNegativeInt(usage.input_tokens) ?? nonNegativeInt(usage.prompt_tokens))
    : (nonNegativeInt(usage.prompt_tokens) ?? nonNegativeInt(usage.input_tokens));
  const outputTokens = isResponsesStyle
    ? (nonNegativeInt(usage.output_tokens) ?? nonNegativeInt(usage.completion_tokens))
    : (nonNegativeInt(usage.completion_tokens) ?? nonNegativeInt(usage.output_tokens));
  const reasoningTokens = nonNegativeInt(completionDetails?.reasoning_tokens) ??
    nonNegativeInt(outputDetails?.reasoning_tokens);

  const rawCacheRead =
    nonNegativeInt(promptDetails?.cached_tokens) ??
    nonNegativeInt(inputDetails?.cached_tokens) ??
    nonNegativeInt(usage.prompt_cache_hit_tokens) ??
    nonNegativeInt(usage.cache_read_input_tokens);
  const rawCacheCreation =
    nonNegativeInt(promptDetails?.cache_write_tokens) ??
    nonNegativeInt(promptDetails?.cache_creation_tokens) ??
    nonNegativeInt(inputDetails?.cache_write_tokens) ??
    nonNegativeInt(inputDetails?.cache_creation_tokens) ??
    nonNegativeInt(usage.cache_creation_input_tokens);

  const cacheCreationReported = rawCacheCreation !== undefined;
  // 缓存读取与缓存创建独立判定：仅上报 cache_write 不能证明 cached_tokens 为 0。
  const cacheReported = rawCacheRead !== undefined;
  let cacheRead = rawCacheRead;
  let cacheCreation = rawCacheCreation;

  if (totalInput !== undefined) {
    if (cacheRead !== undefined && cacheRead > totalInput) cacheRead = totalInput;
    if (cacheCreation !== undefined && (cacheRead ?? 0) + cacheCreation > totalInput) {
      cacheCreation = Math.max(0, totalInput - (cacheRead ?? 0));
    }
  }
  const uncached = totalInput !== undefined
    ? Math.max(0, totalInput - (cacheRead ?? 0) - (cacheCreation ?? 0))
    : undefined;
  const contextTokens = totalInput !== undefined && outputTokens !== undefined
    ? totalInput + outputTokens
    : undefined;

  return {
    ...(totalInput !== undefined ? { inputTokens: totalInput } : {}),
    ...(uncached !== undefined ? { uncachedInputTokens: uncached } : {}),
    ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheCreation !== undefined ? { cacheCreationInputTokens: cacheCreation } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    cacheReported,
    ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
  };
}

/** 合并同一 Anthropic 请求的 message_start 与 message_delta 用量（delta 未覆盖的字段保留 start 值）。 */
export function mergeNormalizedUsage(
  previous: NormalizedUsageSnapshot | undefined,
  incoming: NormalizedUsageSnapshot,
  isAnthropicPartialDelta = false,
): NormalizedUsageSnapshot {
  if (!previous) return incoming;
  const cacheCreationReported = Boolean(previous.cacheCreationReported || incoming.cacheCreationReported);
  const cacheReported = previous.cacheReported || incoming.cacheReported;
  const cacheReadInputTokens = incoming.cacheReadInputTokens ?? previous.cacheReadInputTokens;
  const cacheCreationInputTokens = incoming.cacheCreationInputTokens ?? previous.cacheCreationInputTokens;
  const uncachedInputTokens = isAnthropicPartialDelta
    ? (incoming.uncachedInputTokens ?? previous.uncachedInputTokens)
    : (incoming.uncachedInputTokens ?? previous.uncachedInputTokens);
  const inputTokens = isAnthropicPartialDelta && uncachedInputTokens !== undefined
    ? uncachedInputTokens + (cacheReadInputTokens ?? 0) + (cacheCreationInputTokens ?? 0)
    : (incoming.inputTokens ?? previous.inputTokens);
  const outputTokens = incoming.outputTokens ?? previous.outputTokens;
  const reasoningTokens = incoming.reasoningTokens ?? previous.reasoningTokens;
  const contextTokens = inputTokens !== undefined && outputTokens !== undefined
    ? inputTokens + outputTokens
    : (incoming.contextTokens ?? previous.contextTokens);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    cacheReported,
    ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
  };
}

/** 合并同一 requestId 的多次上报记录，避免重复帧或增量帧导致重复累加或抹掉已上报缓存。 */
export function mergeRequestUsageRecord(
  previous: RequestUsageRecord | undefined,
  incoming: RequestUsageRecord,
): RequestUsageRecord {
  if (!previous) return { ...incoming };
  const merged = mergeNormalizedUsage(previous, incoming);
  const contextWindow = incoming.contextWindow ?? previous.contextWindow;
  return {
    requestId: previous.requestId,
    source: incoming.source || previous.source,
    ...merged,
    ...(incoming.contextTokens !== undefined && merged.contextTokens === undefined
      ? { contextTokens: incoming.contextTokens }
      : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    final: Boolean(previous.final || incoming.final),
  };
}

type AiSdkUsageLike = {
  inputTokens?: unknown;
  outputTokens?: unknown;
  cachedInputTokens?: unknown;
  inputTokenDetails?: {
    noCacheTokens?: unknown;
    cacheReadTokens?: unknown;
    cacheWriteTokens?: unknown;
  };
  raw?: unknown;
};

/**
 * 归一化 AI SDK 单步 usage：
 * AI SDK 6 的 openai / openai-compatible / anthropic 适配器会把缺失缓存字段补零写入 cachedInputTokens，
 * 因此优先读取 usage.raw / providerMetadata.creaone.rawUsage 还原真实的“已上报 0%”与“未上报”。
 */
export function normalizeAiSdkStepUsage(
  usage: AiSdkUsageLike | undefined,
  totalUsage: AiSdkUsageLike | undefined,
  metadata: Record<string, Record<string, unknown> | undefined> | undefined,
): NormalizedUsageSnapshot {
  const metaCacheRead =
    nonNegativeInt(metadata?.anthropic?.cacheReadInputTokens) ??
    nonNegativeInt(metadata?.openai?.cachedPromptTokens) ??
    nonNegativeInt(metadata?.deepseek?.promptCacheHitTokens);
  const metaCacheCreation = nonNegativeInt(metadata?.anthropic?.cacheCreationInputTokens);

  const finalizeWithMetadata = (base: NormalizedUsageSnapshot): NormalizedUsageSnapshot => {
    const cacheRead = base.cacheReported ? base.cacheReadInputTokens : metaCacheRead;
    const cacheCreation = base.cacheCreationReported ? base.cacheCreationInputTokens : metaCacheCreation;
    const cacheReported = base.cacheReported || metaCacheRead !== undefined;
    const cacheCreationReported = Boolean(base.cacheCreationReported || metaCacheCreation !== undefined);
    const totalInput = base.inputTokens ?? nonNegativeInt(usage?.inputTokens) ?? nonNegativeInt(totalUsage?.inputTokens);
    const uncached = totalInput !== undefined
      ? Math.max(0, totalInput - (cacheRead ?? 0) - (cacheCreation ?? 0))
      : base.uncachedInputTokens;
    return {
      ...base,
      ...(totalInput !== undefined ? { inputTokens: totalInput } : {}),
      ...(uncached !== undefined ? { uncachedInputTokens: uncached } : {}),
      ...(cacheReported && cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
      ...(cacheCreationReported && cacheCreation !== undefined
        ? { cacheCreationInputTokens: cacheCreation, cacheCreationReported: true }
        : {}),
      cacheReported,
    };
  };

  // 1. 优先解析 AI SDK 保留的原始上游 usage 对象；只要存在 raw 就不再穿透到 SDK 补零字段。
  const rawFromUsage = asObject(usage?.raw) ?? asObject(totalUsage?.raw);
  if (rawFromUsage) {
    const normalized = normalizeRawUsage(rawFromUsage, 'auto');
    if (normalized.cacheReported || normalized.cacheCreationReported) {
      return finalizeWithMetadata(normalized);
    }
    if (metaCacheRead === undefined && metaCacheCreation === undefined) {
      return normalized;
    }
  }

  // 2. 其次解析 compatibleMetadata 透传的原始 usage 或厂商显式元数据（允许 0）
  const creaoneRaw = asObject(metadata?.creaone?.rawUsage);
  if (creaoneRaw) {
    const normalized = normalizeRawUsage(creaoneRaw, 'auto');
    if (normalized.cacheReported || normalized.cacheCreationReported) {
      return finalizeWithMetadata(normalized);
    }
    if (metaCacheRead === undefined && metaCacheCreation === undefined) {
      return normalized;
    }
  }

  const openrouterUsage = asObject(metadata?.openrouter?.usage);
  if (openrouterUsage) {
    const normalized = normalizeRawUsage(openrouterUsage, 'auto');
    if (normalized.cacheReported || normalized.cacheCreationReported) {
      return finalizeWithMetadata(normalized);
    }
  }

  if (metaCacheRead !== undefined || metaCacheCreation !== undefined) {
    const totalInput = nonNegativeInt(usage?.inputTokens) ?? nonNegativeInt(totalUsage?.inputTokens);
    const cacheReported = metaCacheRead !== undefined;
    const cacheCreationReported = metaCacheCreation !== undefined;
    const uncached = totalInput !== undefined
      ? Math.max(0, totalInput - (metaCacheRead ?? 0) - (metaCacheCreation ?? 0))
      : undefined;
    return {
      ...(totalInput !== undefined ? { inputTokens: totalInput } : {}),
      ...(uncached !== undefined ? { uncachedInputTokens: uncached } : {}),
      ...(cacheReported ? { cacheReadInputTokens: metaCacheRead } : {}),
      ...(cacheCreationReported ? { cacheCreationInputTokens: metaCacheCreation, cacheCreationReported: true } : {}),
      cacheReported,
    };
  }

  // 3. 没有 raw 和厂商元数据时：只有大于 0 才说明上游真实上报（防止将 SDK 补零误判为真实 0%）
  const positiveCacheRead = [
    usage?.cachedInputTokens,
    usage?.inputTokenDetails?.cacheReadTokens,
    totalUsage?.cachedInputTokens,
    totalUsage?.inputTokenDetails?.cacheReadTokens,
  ].find((value): value is number => {
    const num = nonNegativeNumber(value);
    return num !== undefined && num > 0;
  });
  const positiveCacheWrite = [
    usage?.inputTokenDetails?.cacheWriteTokens,
    totalUsage?.inputTokenDetails?.cacheWriteTokens,
  ].find((value): value is number => {
    const num = nonNegativeNumber(value);
    return num !== undefined && num > 0;
  });

  if (positiveCacheRead !== undefined || positiveCacheWrite !== undefined) {
    const totalInput = nonNegativeInt(usage?.inputTokens) ?? nonNegativeInt(totalUsage?.inputTokens);
    const cacheReported = positiveCacheRead !== undefined;
    const cacheCreationReported = positiveCacheWrite !== undefined;
    const uncached = totalInput !== undefined
      ? Math.max(0, totalInput - (positiveCacheRead ?? 0) - (positiveCacheWrite ?? 0))
      : undefined;
    return {
      ...(totalInput !== undefined ? { inputTokens: totalInput } : {}),
      ...(uncached !== undefined ? { uncachedInputTokens: uncached } : {}),
      ...(cacheReported ? { cacheReadInputTokens: positiveCacheRead } : {}),
      ...(cacheCreationReported ? { cacheCreationInputTokens: positiveCacheWrite, cacheCreationReported: true } : {}),
      cacheReported,
    };
  }

  const totalInput = nonNegativeInt(usage?.inputTokens) ?? nonNegativeInt(totalUsage?.inputTokens);
  return {
    ...(totalInput !== undefined ? { inputTokens: totalInput } : {}),
    ...(totalInput !== undefined ? { uncachedInputTokens: totalInput } : {}),
    cacheReported: false,
  };
}

/** 创建空缓存明细。 */
export function emptyCacheBreakdown(source?: CacheMetricsSource): CacheUsageBreakdown {
  return {
    coverage: 'unknown',
    totalInputTokens: 0,
    reportedInputTokens: 0,
    unreportedInputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    uncachedInputTokens: 0,
    hitRate: null,
    reportedRequests: 0,
    unreportedRequests: 0,
    ...(source ? { source } : {}),
  };
}

function combineCacheSources(
  left?: CacheMetricsSource,
  right?: CacheMetricsSource,
): CacheMetricsSource | undefined {
  if (!left) return right;
  if (!right || left === right) return left;
  return 'mixed';
}

function computeCoverage(reportedRequests: number, unreportedRequests: number): UsageCacheCoverage {
  if (reportedRequests <= 0) return 'unknown';
  return unreportedRequests <= 0 ? 'complete' : 'partial';
}

function computeHitRate(cacheReadTokens: number, reportedInputTokens: number, reportedRequests: number): number | null {
  if (reportedRequests <= 0 || reportedInputTokens <= 0) return null;
  return Math.min(100, Math.round((cacheReadTokens / reportedInputTokens) * 100));
}

/** 由一组已去重的请求级用量记录生成结构化缓存统计明细。 */
export function buildCacheBreakdown(
  records: Iterable<RequestUsageRecord>,
  fallbackSource?: CacheMetricsSource,
): CacheUsageBreakdown {
  let totalInputTokens = 0;
  let reportedInputTokens = 0;
  let unreportedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let uncachedInputTokens = 0;
  let reportedRequests = 0;
  let unreportedRequests = 0;
  let cacheCreationReported = false;
  let source: CacheMetricsSource | undefined;

  for (const record of records) {
    const input = nonNegativeInt(record.inputTokens) ?? 0;
    const hasSignal = input > 0 || record.cacheReported || Boolean(record.cacheCreationReported);
    if (!hasSignal) continue;
    source = combineCacheSources(source, record.source);
    totalInputTokens += input;
    const creation = record.cacheCreationReported ? (nonNegativeInt(record.cacheCreationInputTokens) ?? 0) : 0;
    if (record.cacheCreationReported) {
      cacheCreationReported = true;
      cacheCreationTokens += creation;
    }
    if (record.cacheReported) {
      reportedRequests++;
      reportedInputTokens += input;
      const read = nonNegativeInt(record.cacheReadInputTokens) ?? 0;
      cacheReadTokens += read;
      uncachedInputTokens += nonNegativeInt(record.uncachedInputTokens) ?? Math.max(0, input - read - creation);
    } else {
      unreportedRequests++;
      unreportedInputTokens += input;
      uncachedInputTokens += nonNegativeInt(record.uncachedInputTokens) ?? Math.max(0, input - creation);
    }
  }

  const coverage = computeCoverage(reportedRequests, unreportedRequests);
  return {
    coverage,
    totalInputTokens,
    reportedInputTokens,
    unreportedInputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    uncachedInputTokens,
    ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
    hitRate: computeHitRate(cacheReadTokens, reportedInputTokens, reportedRequests),
    reportedRequests,
    unreportedRequests,
    ...((source ?? fallbackSource) ? { source: source ?? fallbackSource } : {}),
  };
}

/**
 * 合并历史累计缓存明细与本轮增量明细。
 * 当本轮尚无任何请求上报（reportedRequests=0 && unreportedRequests=0）时，原样保留历史明细，
 * 确保新一轮开始执行时绝不会把上一轮已确认的命中率重置为未知。
 */
export function mergeCacheBreakdowns(
  base: CacheUsageBreakdown | undefined,
  delta: CacheUsageBreakdown | undefined,
): CacheUsageBreakdown {
  const hasBase = Boolean(base && (base.reportedRequests > 0 || base.unreportedRequests > 0 || base.totalInputTokens > 0 || base.cacheCreationReported));
  const hasDelta = Boolean(delta && (delta.reportedRequests > 0 || delta.unreportedRequests > 0 || delta.totalInputTokens > 0 || delta.cacheCreationReported));
  if (!hasDelta) return base ? { ...base } : emptyCacheBreakdown(delta?.source);
  if (!hasBase) return { ...delta! };

  const totalInputTokens = base!.totalInputTokens + delta!.totalInputTokens;
  const reportedInputTokens = base!.reportedInputTokens + delta!.reportedInputTokens;
  const unreportedInputTokens = base!.unreportedInputTokens + delta!.unreportedInputTokens;
  const cacheReadTokens = base!.cacheReadTokens + delta!.cacheReadTokens;
  const cacheCreationTokens = base!.cacheCreationTokens + delta!.cacheCreationTokens;
  const uncachedInputTokens = base!.uncachedInputTokens + delta!.uncachedInputTokens;
  const reportedRequests = base!.reportedRequests + delta!.reportedRequests;
  const unreportedRequests = base!.unreportedRequests + delta!.unreportedRequests;
  const cacheCreationReported = Boolean(base!.cacheCreationReported || delta!.cacheCreationReported);
  const source = combineCacheSources(base!.source, delta!.source);
  const coverage = computeCoverage(reportedRequests, unreportedRequests);
  return {
    coverage,
    totalInputTokens,
    reportedInputTokens,
    unreportedInputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    uncachedInputTokens,
    ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
    hitRate: computeHitRate(cacheReadTokens, reportedInputTokens, reportedRequests),
    reportedRequests,
    unreportedRequests,
    ...(source ? { source } : {}),
  };
}

/**
 * 兼容旧版会话记录：若存在结构化 `stats.cache` 直接返回；
 * 否则仅在 `cacheReported === true` 或 `cachedInputTokens > 0` 时视为历史已上报。
 */
export function deriveLegacyCacheBreakdown(
  stats: Pick<
    SessionStats,
    'inputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'cacheReported' | 'cacheHitRate' | 'cache'
  >,
): CacheUsageBreakdown {
  if (stats.cache) return { ...stats.cache };
  const input = nonNegativeInt(stats.inputTokens) ?? 0;
  const cached = nonNegativeInt(stats.cachedInputTokens) ?? 0;
  const creation = nonNegativeInt(stats.cacheCreationInputTokens) ?? 0;
  const creationReported = stats.cacheCreationInputTokens !== undefined;
  const reported = stats.cacheReported === true || cached > 0;
  if (!reported) {
    if (input <= 0 && !creationReported) return emptyCacheBreakdown();
    return {
      coverage: 'unknown',
      totalInputTokens: input,
      reportedInputTokens: 0,
      unreportedInputTokens: input,
      cacheReadTokens: 0,
      cacheCreationTokens: creationReported ? creation : 0,
      uncachedInputTokens: Math.max(0, input - (creationReported ? creation : 0)),
      ...(creationReported ? { cacheCreationReported: true } : {}),
      hitRate: null,
      reportedRequests: 0,
      unreportedRequests: input > 0 || creationReported ? 1 : 0,
    };
  }
  const reportedRequests = input > 0 || cached > 0 ? 1 : 0;
  return {
    coverage: computeCoverage(reportedRequests, 0),
    totalInputTokens: input,
    reportedInputTokens: input,
    unreportedInputTokens: 0,
    cacheReadTokens: cached,
    cacheCreationTokens: creation,
    uncachedInputTokens: Math.max(0, input - cached - creation),
    ...(creationReported ? { cacheCreationReported: true } : {}),
    hitRate: computeHitRate(cached, input, reportedRequests),
    reportedRequests,
    unreportedRequests: 0,
  };
}
