import type { CacheMetricsSource, CacheUsageBreakdown } from '../../shared/contract.ts';
import { buildCacheBreakdown, nonNegativeInt, type RequestUsageRecord } from '../usage-normalize.ts';

/**
 * OMP RPC 的 Usage 语义（与 OpenAI Chat 的 prompt_tokens 口径不同）：
 * - input：本轮未命中缓存的普通输入，不含 cacheRead / cacheWrite；
 * - cacheRead / cacheWrite：独立上报的缓存读取与缓存创建；
 * - 总输入 = input + cacheRead + cacheWrite；
 * - reasoningTokens 只是输出的细分，不重复计入输出，也不改变输入口径；
 * - cacheReadMissing=true：供应商省略了 cacheRead，此时 0 不是已观测的未命中；
 * - tokensMissing=true：token 与 cost 都是未知（不是 0）。
 */
export interface OmpUsageCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

/** OMP 上报的费用快照，仅作为引擎自报参考；CreaOne 账本仍按冻结价格快照核算。 */
export interface OmpReportedCost extends OmpUsageCost {
  reported: true;
  currency: 'USD';
  source: 'omp-reported';
}

export interface OmpNormalizedUsage {
  /** 总输入（普通输入 + 缓存读取 + 缓存创建）；cacheReadMissing 时为已知部分。 */
  inputTokens?: number;
  uncachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  contextTokens?: number;
  cacheReported: boolean;
  cacheCreationReported?: boolean;
  tokensMissing: boolean;
  cacheReadMissing: boolean;
  cost?: OmpReportedCost;
  requestUsage: RequestUsageRecord;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export const OMP_USAGE_SOURCE: CacheMetricsSource = 'omp';

/** 解析 OMP Usage.cost；只有完整、有限的非负数值才视为已上报。 */
export function normalizeOmpCost(raw: unknown, tokensMissing = false): OmpReportedCost | undefined {
  if (tokensMissing) return undefined;
  const cost = asObject(raw);
  if (!cost) return undefined;
  const input = nonNegativeNumber(cost.input);
  const output = nonNegativeNumber(cost.output);
  const cacheRead = nonNegativeNumber(cost.cacheRead);
  const cacheWrite = nonNegativeNumber(cost.cacheWrite);
  const total = nonNegativeNumber(cost.total);
  if (input === undefined || output === undefined || cacheRead === undefined ||
      cacheWrite === undefined || total === undefined) return undefined;
  return { input, output, cacheRead, cacheWrite, total, reported: true, currency: 'USD', source: 'omp-reported' };
}

/**
 * 把 OMP 单条 AssistantMessage.usage 归一化为 CreaOne 请求级用量。
 * 未上报的字段保持缺省；绝不把 cacheReadMissing / tokensMissing 当作真实 0。
 */
export function normalizeOmpMessageUsage(
  raw: unknown,
  requestId: string,
  options: { contextWindow?: number } = {},
): OmpNormalizedUsage {
  const usage = asObject(raw);
  if (!usage) {
    const requestUsage: RequestUsageRecord = {
      requestId,
      source: OMP_USAGE_SOURCE,
      cacheReported: false,
      ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
      final: true,
    };
    return { cacheReported: false, tokensMissing: true, cacheReadMissing: false, requestUsage };
  }

  const tokensMissing = usage.tokensMissing === true;
  const cacheReadMissing = usage.cacheReadMissing === true;
  if (tokensMissing) {
    // 供应商没有上报 token 数：token 与 cost 都是未知，不能生成 0 值请求记录。
    const requestUsage: RequestUsageRecord = {
      requestId,
      source: OMP_USAGE_SOURCE,
      cacheReported: false,
      ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
      final: true,
    };
    return { cacheReported: false, tokensMissing: true, cacheReadMissing, requestUsage };
  }

  const uncached = nonNegativeInt(usage.input);
  const rawCacheRead = nonNegativeInt(usage.cacheRead);
  const rawCacheWrite = nonNegativeInt(usage.cacheWrite);
  const cacheReadReported = !cacheReadMissing && rawCacheRead !== undefined;
  const cacheCreationReported = rawCacheWrite !== undefined;
  const cacheRead = cacheReadReported ? rawCacheRead : undefined;
  const cacheWrite = cacheCreationReported ? rawCacheWrite : undefined;

  const inputTokens = uncached !== undefined
    ? uncached + (cacheRead ?? 0) + (cacheWrite ?? 0)
    : undefined;
  const outputTokens = nonNegativeInt(usage.output);
  const reasoningTokens = nonNegativeInt(usage.reasoningTokens);
  const explicitContext = nonNegativeInt(usage.contextTokens);
  const contextTokens = explicitContext ??
    (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  const cost = normalizeOmpCost(usage.cost, false);

  const requestUsage: RequestUsageRecord = {
    requestId,
    source: OMP_USAGE_SOURCE,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(uncached !== undefined ? { uncachedInputTokens: uncached } : {}),
    ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheCreationInputTokens: cacheWrite, cacheCreationReported: true } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    cacheReported: cacheReadReported,
    ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
    final: true,
  };

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(uncached !== undefined ? { uncachedInputTokens: uncached } : {}),
    ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheCreationInputTokens: cacheWrite } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    cacheReported: cacheReadReported,
    ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
    tokensMissing: false,
    cacheReadMissing,
    ...(cost !== undefined ? { cost } : {}),
    requestUsage,
  };
}

/** 是否含有可用于统计的 token/缓存信号（全未知的记录不进入缓存分母）。 */
export function ompUsageHasSignal(usage: OmpNormalizedUsage) {
  return usage.tokensMissing !== true && (
    usage.inputTokens !== undefined || usage.outputTokens !== undefined ||
    usage.cacheReported || Boolean(usage.cacheCreationReported)
  );
}

/** 单条 OMP 请求的缓存命中率（0-100 一位小数，不做整数四舍五入）。 */
export function ompCacheHitRatePercent(record: Pick<
  RequestUsageRecord,
  'cacheReported' | 'cacheReadInputTokens' | 'inputTokens'
>): number | null {
  if (!record.cacheReported) return null;
  const total = nonNegativeInt(record.inputTokens);
  if (total === undefined || total <= 0) return null;
  const read = nonNegativeInt(record.cacheReadInputTokens) ?? 0;
  return Math.min(100, Math.round((read / total) * 1000) / 10);
}

/** 用统一缓存明细生成单条记录的结构化缓存统计。 */
export function buildOmpCacheBreakdown(record: RequestUsageRecord): CacheUsageBreakdown {
  return buildCacheBreakdown([record], OMP_USAGE_SOURCE);
}

export interface OmpSessionStatsLike {
  sessionId?: string;
  tokens?: {
    input?: unknown;
    output?: unknown;
    reasoning?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    total?: unknown;
  };
  cost?: unknown;
  tokensMissingCalls?: unknown;
}

export interface OmpSessionStatsDelta {
  /** false 表示会话被重置/滚动，累计值回退，本次无法给出可靠差值。 */
  comparable: boolean;
  sessionId?: string;
  inputTokens: number;
  uncachedInputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  tokensMissingCalls: number;
  cost: number;
}

/**
 * 可选校准：从 get_session_stats 的累计值做前后差值，按请求身份并入已有 message_end 统计时
 * 只能使用增量，绝不能把整轮/整个会话累计直接当作本轮 authoritative，否则会重复计入历史与子代理。
 */
export function diffOmpSessionStats(
  previous: OmpSessionStatsLike | undefined,
  current: OmpSessionStatsLike,
): OmpSessionStatsDelta {
  const pick = (stats: OmpSessionStatsLike | undefined) => ({
    input: nonNegativeInt(stats?.tokens?.input) ?? 0,
    output: nonNegativeInt(stats?.tokens?.output) ?? 0,
    reasoning: nonNegativeInt(stats?.tokens?.reasoning) ?? 0,
    cacheRead: nonNegativeInt(stats?.tokens?.cacheRead) ?? 0,
    cacheWrite: nonNegativeInt(stats?.tokens?.cacheWrite) ?? 0,
    missing: nonNegativeInt(stats?.tokensMissingCalls) ?? 0,
    cost: nonNegativeNumber(stats?.cost) ?? 0,
  });
  const before = pick(previous);
  const after = pick(current);
  const sessionChanged = Boolean(previous?.sessionId && current.sessionId && previous.sessionId !== current.sessionId);
  const regressed = after.input < before.input || after.output < before.output ||
    after.reasoning < before.reasoning || after.cacheRead < before.cacheRead || after.cacheWrite < before.cacheWrite ||
    after.missing < before.missing || after.cost < before.cost;
  if (!previous || sessionChanged || regressed) {
    // 首次采样、会话切换或累计值回退（重置/滚动）：按当前累计值给出完整快照，并标明不可比较。
    const totalInput = after.input + after.cacheRead + after.cacheWrite;
    return {
      comparable: false,
      ...(current.sessionId ? { sessionId: current.sessionId } : {}),
      inputTokens: totalInput,
      uncachedInputTokens: after.input,
      cacheReadInputTokens: after.cacheRead,
      cacheCreationInputTokens: after.cacheWrite,
      outputTokens: after.output,
      reasoningTokens: after.reasoning,
      tokensMissingCalls: after.missing,
      cost: after.cost,
    };
  }
  const dInput = after.input - before.input;
  const dCacheRead = after.cacheRead - before.cacheRead;
  const dCacheWrite = after.cacheWrite - before.cacheWrite;
  return {
    comparable: true,
    ...(current.sessionId ? { sessionId: current.sessionId } : {}),
    inputTokens: dInput + dCacheRead + dCacheWrite,
    uncachedInputTokens: dInput,
    cacheReadInputTokens: dCacheRead,
    cacheCreationInputTokens: dCacheWrite,
    outputTokens: after.output - before.output,
    reasoningTokens: after.reasoning - before.reasoning,
    tokensMissingCalls: after.missing - before.missing,
    cost: after.cost - before.cost,
  };
}
