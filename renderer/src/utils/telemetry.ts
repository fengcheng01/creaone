import { estimateTokens } from "../../../common/token-estimate.ts";
/**
 * 会话遥测统计格式化、模型上下文窗口推断与 Magpie 模型展示名称工具函数
 */

import type {
  CacheMetricsSource, CacheUsageBreakdown, ChatEntry, SessionStats, ContextWindowResolution,
  MagpieModelItem, MagpieStatusData,
  ModelContextWindowItem,
  ModelProvider,
  SessionThroughputStats
} from "../types/contract.ts";
import {
  formatContextWindowTokens,
  resolveContextWindow
} from "./modelContext.ts";

/** 模型选项展示元数据 */
export interface ModelOptionMeta {
  key: string;
  providerId: string;
  providerName: string;
  modelId: string;
  displayName: string;
  triggerLabel: string;
  isRoutingGroup: boolean;
  isMagpieProvider: boolean;
  contextWindow: number;
  contextWindowTag: string;
  contextResolution: ContextWindowResolution;
  offlineEstimated?: boolean;
}

/** 构造模型选项唯一键 */
export function buildModelOptionKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

/** 根据模型 ID 或发现值推断上下文窗口上限（委托统一解析器，接口发现优先于内置规则） */
export function resolveModelContextWindow(modelId: string, explicitWindow?: number): number {
  return resolveContextWindow({
    modelId,
    discovered: explicitWindow
  }).tokens;
}

/** 展示与阈值提醒统一使用后端实际预算；旧会话没有输入预算时回退到总窗口。 */
export function effectiveContextBudget(stats: Pick<SessionStats, "contextWindow" | "contextInputLimit">): number {
  if (typeof stats.contextInputLimit === "number" && Number.isFinite(stats.contextInputLimit) && stats.contextInputLimit > 0) {
    return stats.contextInputLimit;
  }
  return stats.contextWindow > 0 ? stats.contextWindow : 0;
}

/** 将上下文窗口数值格式化为简短标签（例如 128K、200K、1M；0 返回 —） */
export function formatContextWindowTag(tokens: number): string {
  return formatContextWindowTokens(tokens);
}

/** 将累计 Token 数量格式化为紧凑遥测字符串（例如 842、34.8K、1.2M） */
export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1000000) {
    const m = tokens / 1000000;
    return m >= 10 ? `${Math.round(m)}M` : `${m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return k >= 100 ? `${Math.round(k)}K` : `${k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(tokens));
}

/** 格式化生成速率显示 */
export function formatTokensPerSec(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return "0";
  if (rate >= 100) return String(Math.round(rate));
  return rate.toFixed(1).replace(/\.0$/, "");
}

function formatDuration(milliseconds: number | undefined): string {
  if (milliseconds === undefined || !Number.isFinite(milliseconds)) return "—";
  if (milliseconds < 1000) return `${Math.max(1, Math.round(milliseconds))}ms`;
  return `${(milliseconds / 1000).toFixed(milliseconds < 10_000 ? 1 : 0)}s`;
}

function throughputSourceLabel(throughput: SessionThroughputStats | undefined): string {
  const source = throughput?.model?.source;
  const estimated = throughput?.model?.estimated === true;
  if (source === "provider") return `CreaOne 内置模型 · ${estimated ? "流式估算" : "上游用量"}`;
  if (source === "relay") return `CreaOne 模型 Relay · ${estimated ? "流式估算" : "上游用量"}`;
  if (source === "adapter") return `Agent 原生事件${estimated ? " · 流式估算" : ""}`;
  if (source === "mixed") return "本地滚动估算";
  return "尚无模型级数据";
}

export interface ResolvedSessionRateTelemetry {
  throughput?: SessionThroughputStats;
  serverTokensPerSec: number;
  rateEstimated: boolean;
}

/**
 * 运行中只读取当前轮实时快照；快照尚未到达时保持等待态，不回退到已落定的上一轮速度。
 * 非运行状态才使用会话统计中的最终速度，累计用量始终由调用方单独读取。
 */
export function resolveSessionRateTelemetry({
  isStreaming,
  live,
  fallback
}: {
  isStreaming: boolean;
  live?: {
    throughput?: SessionThroughputStats;
    stats?: Pick<SessionStats, "tokensPerSec" | "rateEstimated">;
  };
  fallback: Pick<SessionStats, "tokensPerSec" | "rateEstimated" | "throughput">;
}): ResolvedSessionRateTelemetry {
  if (isStreaming) {
    return {
      ...(live?.throughput ? { throughput: live.throughput } : {}),
      // 结构化实时数据存在时不再混用旧版 tokensPerSec，避免详情里残留上一轮平均。
      serverTokensPerSec: live?.throughput ? 0 : live?.stats?.tokensPerSec ?? 0,
      rateEstimated: live?.throughput ? false : live?.stats?.rateEstimated ?? false
    };
  }
  return {
    ...(fallback.throughput ? { throughput: fallback.throughput } : {}),
    serverTokensPerSec: fallback.tokensPerSec || 0,
    rateEstimated: fallback.rateEstimated === true
  };
}

function cacheSourceLabel(source: CacheMetricsSource | undefined, harness: string): string {
  if (source === "provider") return "CreaOne 内置模型上游用量";
  if (source === "relay") return "CreaOne 本机模型 Relay";
  if (source === "claude-code") return "Claude Code 原生事件";
  if (source === "codex") return "Codex 原生事件";
  if (source === "pi") return "Pi 原生事件";
  if (source === "acp") return "ACP 引擎原生事件";
  if (source === "mixed") return "多来源汇总";
  if (harness === "creaone-native") return "CreaOne 内置模型";
  if (harness === "claude-code") return "Claude Code";
  if (harness === "codex") return "Codex";
  if (harness === "pi") return "Pi";
  return harness ? `外部引擎（${harness}）` : "未知来源";
}

function emptyFrontendCacheBreakdown(): CacheUsageBreakdown {
  return {
    coverage: "unknown",
    totalInputTokens: 0,
    reportedInputTokens: 0,
    unreportedInputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    uncachedInputTokens: 0,
    hitRate: null,
    reportedRequests: 0,
    unreportedRequests: 0
  };
}

/** 解析会话级缓存统计明细（优先后端结构化 cache，兼容旧数据库记录）。 */
export function resolveSessionCacheBreakdown(stats: SessionStats): CacheUsageBreakdown {
  if (stats.cache) return stats.cache;
  const input = Number.isFinite(stats.inputTokens) && stats.inputTokens > 0 ? stats.inputTokens : 0;
  const cached = Number.isFinite(stats.cachedInputTokens) && stats.cachedInputTokens > 0 ? stats.cachedInputTokens : 0;
  const creation = typeof stats.cacheCreationInputTokens === "number" &&
    Number.isFinite(stats.cacheCreationInputTokens) &&
    stats.cacheCreationInputTokens > 0
    ? stats.cacheCreationInputTokens
    : 0;
  const creationReported = stats.cacheCreationInputTokens !== undefined;
  const reported = stats.cacheReported === true || cached > 0;
  if (!reported) {
    if (input <= 0 && !creationReported) return emptyFrontendCacheBreakdown();
    return {
      coverage: "unknown",
      totalInputTokens: input,
      reportedInputTokens: 0,
      unreportedInputTokens: input,
      cacheReadTokens: 0,
      cacheCreationTokens: creationReported ? creation : 0,
      uncachedInputTokens: Math.max(0, input - (creationReported ? creation : 0)),
      ...(creationReported ? { cacheCreationReported: true } : {}),
      hitRate: null,
      reportedRequests: 0,
      unreportedRequests: input > 0 || creationReported ? 1 : 0
    };
  }
  const hitRate = input > 0 ? Math.min(100, Math.round((cached / input) * 100)) : null;
  const reportedRequests = input > 0 || cached > 0 ? 1 : 0;
  return {
    coverage: reportedRequests > 0 ? "complete" : "unknown",
    totalInputTokens: input,
    reportedInputTokens: input,
    unreportedInputTokens: 0,
    cacheReadTokens: cached,
    cacheCreationTokens: creation,
    uncachedInputTokens: Math.max(0, input - cached - creation),
    ...(creationReported ? { cacheCreationReported: true } : {}),
    hitRate,
    reportedRequests,
    unreportedRequests: 0
  };
}

export interface CacheTelemetryDisplay {
  state: "hit" | "zero" | "partial" | "pending" | "unreported";
  compactLabel: string;
  highlightHit: boolean;
  tooltip: string;
  sessionLine: string;
  turnLine: string | null;
  coverageLabel: string;
  sourceLabel: string;
}

/** 统一生成底部遥测栏缓存状态文案与悬浮详情，严格区分真实 0%、部分上报、统计中与未上报。 */
export function describeCacheTelemetry({
  stats,
  isStreaming,
  harness,
  currentTurnStatsAvailable = true
}: {
  stats: SessionStats;
  isStreaming: boolean;
  harness: string;
  currentTurnStatsAvailable?: boolean;
}): CacheTelemetryDisplay {
  const sessionCache = resolveSessionCacheBreakdown(stats);
  const turnTokens = isStreaming && !currentTurnStatsAvailable ? undefined : stats.lastTurnTelemetry?.tokens;
  const turnCache = turnTokens?.cache;
  const sourceLabel = cacheSourceLabel(sessionCache.source ?? turnCache?.source, harness);

  let state: CacheTelemetryDisplay["state"];
  let compactLabel: string;
  let highlightHit = false;

  if (sessionCache.coverage === "complete" && sessionCache.hitRate !== null) {
    if (sessionCache.hitRate > 0) {
      state = "hit";
      compactLabel = `缓存命中 ${sessionCache.hitRate}%`;
      highlightHit = true;
    } else {
      state = "zero";
      compactLabel = "缓存命中 0%";
    }
  } else if (sessionCache.coverage === "partial" && sessionCache.hitRate !== null) {
    state = "partial";
    compactLabel = `缓存命中 ${sessionCache.hitRate}%（部分上报）`;
    highlightHit = sessionCache.hitRate > 0;
  } else if (isStreaming) {
    state = "pending";
    compactLabel = "缓存统计中";
  } else {
    state = "unreported";
    compactLabel = "缓存未上报";
  }

  const totalRequests = sessionCache.reportedRequests + sessionCache.unreportedRequests;
  const coverageLabel = sessionCache.coverage === "complete"
    ? `完整上报（${sessionCache.reportedRequests} 次模型请求）`
    : sessionCache.coverage === "partial"
      ? `部分上报（已上报 ${sessionCache.reportedInputTokens.toLocaleString()} / 总输入 ${sessionCache.totalInputTokens.toLocaleString()}，${sessionCache.reportedRequests}/${totalRequests} 次请求；未知部分未按未命中计入）`
      : isStreaming
        ? "等待上游返回缓存用量"
        : sessionCache.cacheCreationReported
          ? "未上报缓存读取（仅上报缓存创建，命中率未知）"
          : "未上报（厂商或引擎未提供缓存字段）";

  const sessionCreationText = sessionCache.cacheCreationReported
    ? sessionCache.cacheCreationTokens.toLocaleString()
    : "未上报";
  const sessionReadText = sessionCache.coverage !== "unknown" && sessionCache.hitRate !== null
    ? `${sessionCache.cacheReadTokens.toLocaleString()} (${sessionCache.hitRate}%${sessionCache.coverage === "partial" ? " · 部分上报" : ""})`
    : "未上报";
  const sessionLine =
    `会话累计：输入 ${stats.inputTokens.toLocaleString()}` +
    ` · 缓存读取 ${sessionReadText}` +
    ` · 缓存创建 ${sessionCreationText}` +
    ` · 输出 ${stats.outputTokens.toLocaleString()}`;

  let turnLine: string | null = null;
  if (turnTokens) {
    if (isStreaming && turnCache && turnCache.reportedRequests === 0 && turnCache.unreportedRequests === 0) {
      turnLine = "当前轮：统计中（尚未收到本轮模型用量）";
    } else if (turnCache) {
      const turnCreationText = turnCache.cacheCreationReported
        ? turnCache.cacheCreationTokens.toLocaleString()
        : "未上报";
      const turnReadText = turnCache.coverage !== "unknown" && turnCache.hitRate !== null
        ? `${turnCache.cacheReadTokens.toLocaleString()} (${turnCache.hitRate}%${turnCache.coverage === "partial" ? " · 部分上报" : ""})`
        : "未上报";
      turnLine =
        `${isStreaming ? "当前轮" : "最近一轮"}：输入 ${turnTokens.inputTokens.toLocaleString()}` +
        ` · 缓存读取 ${turnReadText}` +
        ` · 缓存创建 ${turnCreationText}` +
        ` · 输出 ${turnTokens.outputTokens.toLocaleString()}`;
    } else {
      turnLine =
        `${isStreaming ? "当前轮" : "最近一轮"}：输入 ${turnTokens.inputTokens.toLocaleString()}` +
        ` · 缓存读取 ${turnTokens.cachedInputTokens.toLocaleString()}` +
        ` · 缓存创建 未上报` +
        ` · 输出 ${turnTokens.outputTokens.toLocaleString()}`;
    }
  } else if (isStreaming) {
    turnLine = "当前轮：统计中（尚未收到本轮模型用量）";
  }

  const tooltip = [
    turnLine,
    sessionLine,
    `统计覆盖：${coverageLabel}`,
    `数据来源：${sourceLabel}`,
    "注：累计 Token 仅反映上下文与缓存命中统计，不等同于单次上下文占用或实际计费 Token。"
  ].filter(Boolean).join("\n");

  return {
    state,
    compactLabel,
    highlightHit,
    tooltip,
    sessionLine,
    turnLine,
    coverageLabel,
    sourceLabel
  };
}

/** 生成底栏紧凑读数和悬浮/点击详情；模型 TPS/TTFT 与整轮墙钟平均始终分开展示。 */
export function describeStreamRate({
  throughput,
  isStreaming,
  isStopping,
  serverTokensPerSec = 0,
  rateEstimated = false
}: {
  throughput?: SessionThroughputStats;
  isStreaming: boolean;
  isStopping?: boolean;
  serverTokensPerSec?: number;
  rateEstimated?: boolean;
}): { compact: string; detail: string } {
  const model = throughput?.model;
  const phase = isStopping ? "stopped" : throughput?.phase ?? model?.phase;
  const modelRate = model?.tokensPerSec;
  const turnRate = throughput?.turnAverage?.tokensPerSec ??
    (serverTokensPerSec > 0 ? serverTokensPerSec : undefined);
  const turnEstimated = throughput?.turnAverage?.estimated ?? rateEstimated;

  let compact: string;
  if (isStopping) compact = "正在停止…";
  else if (phase === "stopped") compact = "已停止";
  else if (isStreaming && phase === "tool") compact = "工具执行中";
  else if (isStreaming && phase === "waiting") compact = "等待首字…";
  else if (modelRate !== undefined && modelRate > 0) {
    const ttft = model?.ttftMs !== undefined ? ` · 首字 ${formatDuration(model.ttftMs)}` : "";
    compact = `${model?.estimated ? "≈" : ""}${formatTokensPerSec(modelRate)} tok/s${ttft}`;
  } else if (turnRate !== undefined && turnRate > 0) {
    compact = `${turnEstimated ? "本轮≈" : "本轮平均 "}${formatTokensPerSec(turnRate)} tok/s`;
  } else compact = isStreaming ? "等待首字…" : "—";

  const detail = [
    modelRate !== undefined && modelRate > 0
      ? `模型速度：${model?.estimated ? "≈" : ""}${formatTokensPerSec(modelRate)} tok/s` +
        (model?.outputTokens !== undefined ? ` · ${model.outputTokens.toLocaleString()} 输出 Token` : "") +
        (model?.decodeMs !== undefined ? ` / ${formatDuration(model.decodeMs)} 解码` : "")
      : "模型速度：—（缺少请求级输出与解码时长）",
    model?.ttftMs !== undefined ? `首 Token：${formatDuration(model.ttftMs)}` : "首 Token：—（无可靠请求起点）",
    turnRate !== undefined && turnRate > 0
      ? `本轮平均：${turnEstimated ? "≈" : ""}${formatTokensPerSec(turnRate)} tok/s` +
        (throughput?.turnAverage?.outputTokens !== undefined
          ? ` · ${throughput.turnAverage.outputTokens.toLocaleString()} / ${formatDuration(throughput.turnAverage.elapsedMs)}` : "")
      : "本轮平均：—",
    model?.requestCount ? `请求数：${model.requestCount}` : "",
    `数据来源：${throughputSourceLabel(throughput)}`,
    model?.estimated || (!model && turnEstimated)
      ? "≈ 为字符/tokenizer 2–3 秒有界窗口估算，请求结束后由上游精确用量校正。"
      : ""
  ].filter(Boolean).join("\n");
  return { compact, detail };
}

/** 精简底栏单行速度标签：生成中显实时，结束显上轮平均，无数据绝不伪造 0。 */
export function formatCompactSpeedLabel({
  throughput,
  isStreaming,
  isStopping,
  serverTokensPerSec = 0,
  rateEstimated = false,
}: {
  throughput?: SessionThroughputStats;
  isStreaming: boolean;
  isStopping?: boolean;
  serverTokensPerSec?: number;
  rateEstimated?: boolean;
}): { text: string; live: boolean; hasValue: boolean; detailLabel: string } {
  const model = throughput?.model;
  const phase = isStopping ? "stopped" : throughput?.phase ?? model?.phase;
  const modelRate = model?.tokensPerSec;
  const turnRate = throughput?.turnAverage?.tokensPerSec ??
    (serverTokensPerSec > 0 ? serverTokensPerSec : undefined);
  const turnEstimated = throughput?.turnAverage?.estimated ?? rateEstimated;

  if (isStopping) {
    return { text: "正在停止…", live: false, hasValue: false, detailLabel: "正在停止…" };
  }
  if (phase === "stopped" && isStreaming) {
    return { text: "已停止", live: false, hasValue: false, detailLabel: "已停止" };
  }
  if (isStreaming && phase === "tool") {
    return { text: "工具执行中", live: true, hasValue: false, detailLabel: "工具执行中" };
  }
  if (isStreaming && phase === "waiting") {
    return { text: "等待首字…", live: true, hasValue: false, detailLabel: "等待首字…" };
  }
  if (modelRate !== undefined && modelRate > 0) {
    const value = `${model?.estimated ? "≈" : ""}${formatTokensPerSec(modelRate)} tok/s`;
    return {
      text: value,
      live: isStreaming,
      hasValue: true,
      detailLabel: `${isStreaming ? "实时" : "上轮"} ${value}`,
    };
  }
  if (turnRate !== undefined && turnRate > 0) {
    const value = `${turnEstimated ? "≈" : ""}${formatTokensPerSec(turnRate)} tok/s`;
    return {
      text: value,
      live: isStreaming,
      hasValue: true,
      detailLabel: `${isStreaming ? "本轮" : "上轮平均"} ${value}`,
    };
  }
  return isStreaming
    ? { text: "等待首字…", live: true, hasValue: false, detailLabel: "等待首字…" }
    : { text: "—", live: false, hasValue: false, detailLabel: "—" };
}

/** 精简底栏单行缓存命中标签：未知绝不伪造 0%。 */
export function formatCompactCacheLabel(cacheDisplay: CacheTelemetryDisplay, stats?: SessionStats): string {
  const rate = resolveSessionCacheBreakdown(stats ?? ({ inputTokens: 0, cachedInputTokens: 0 } as SessionStats)).hitRate;
  if (cacheDisplay.state === "hit" && rate !== null) return `命中 ${rate}%`;
  if (cacheDisplay.state === "zero") return "命中 0%";
  if (cacheDisplay.state === "partial" && rate !== null) return `命中 ${rate}%`;
  if (cacheDisplay.state === "pending") return "命中统计中";
  return "命中未知";
}

/** 判断供应商是否指向本地 Magpie 网关 */
export function isMagpieModelProvider(provider: Pick<ModelProvider, "id" | "baseUrl">): boolean {
  return (
    provider.id === "magpie-router" ||
    provider.baseUrl.includes("127.0.0.1:3425") ||
    provider.baseUrl.includes("localhost:3425")
  );
}

/** 本机没有安装、没有显式配置、网关未在线且没有已保存 Magpie 供应商时，不展示 Magpie 入口。 */
export function shouldShowMagpie(
  status: Pick<MagpieStatusData, "installed" | "configured" | "online"> | null,
  hasSavedProvider: boolean
): boolean {
  return hasSavedProvider || Boolean(status?.installed || status?.configured || status?.online);
}

/** 生成单个模型的展示元数据（友好显示 Magpie 路由组名称与带来源的上下文窗口） */
export function resolveModelOptionMeta(
  provider: ModelProvider,
  modelId: string,
  magpieMap: Map<string, MagpieModelItem>,
  discoveredWindowMap?: Record<string, number>,
  serverContextWindowMap?: Record<string, ModelContextWindowItem>,
  offlineEstimated = false
): ModelOptionMeta {
  const key = buildModelOptionKey(provider.id, modelId);
  const isMagpie = isMagpieModelProvider(provider);
  const magpieInfo = isMagpie ? magpieMap.get(modelId) : undefined;
  const isRoutingGroup =
    Boolean(magpieInfo?.isRoutingGroup) ||
    modelId.startsWith("group/") ||
    modelId.startsWith("auto/");

  const stripRoutingGroupSuffix = (raw: string): string => {
    const stripped = raw.replace(/\s*(?:[·•|/-]\s*|\(\s*)?routing\s+group\s*\)?$/iu, "").trim();
    return stripped || raw.trim();
  };

  let displayName = modelId;
  let triggerLabel = modelId;

  if (magpieInfo) {
    const cleanName = stripRoutingGroupSuffix(magpieInfo.displayName?.trim() || modelId);
    displayName = cleanName;
    triggerLabel = cleanName;
  } else if (isRoutingGroup) {
    const shortGroup = modelId.replace(/^(group|auto)\//, "");
    const cleanName = stripRoutingGroupSuffix(shortGroup || modelId);
    displayName = cleanName;
    triggerLabel = cleanName;
  }

  const serverItem = serverContextWindowMap?.[key];
  const discovered = magpieInfo
    ? {
        totalContextWindow: magpieInfo.contextWindow,
        maxInputTokens: magpieInfo.maxInputTokens,
        maxOutputTokens: magpieInfo.maxOutputTokens,
        theoreticalMaxContextWindow: magpieInfo.theoreticalMaxContextWindow,
        routingKind: magpieInfo.routingKind,
        routingCapacityConfidence: magpieInfo.routingCapacityConfidence
      }
    : discoveredWindowMap?.[key] ?? discoveredWindowMap?.[modelId];
  const providerDefaultItem = serverContextWindowMap?.[buildModelOptionKey(provider.id, "*")];
  const providerDefault =
    providerDefaultItem && providerDefaultItem.source === "user"
      ? providerDefaultItem.tokens
      : undefined;

  const contextResolution: ContextWindowResolution = serverItem
    ? {
        tokens: serverItem.tokens,
        source: serverItem.source,
        detail: serverItem.detail,
        budgetMode: serverItem.budgetMode,
        ...(serverItem.totalContextWindow !== undefined ? { totalContextWindow: serverItem.totalContextWindow } : {}),
        ...(serverItem.maxInputTokens !== undefined ? { maxInputTokens: serverItem.maxInputTokens } : {}),
        ...(serverItem.maxOutputTokens !== undefined ? { maxOutputTokens: serverItem.maxOutputTokens } : {}),
        ...(serverItem.theoreticalMaxContextWindow !== undefined
          ? { theoreticalMaxContextWindow: serverItem.theoreticalMaxContextWindow } : {}),
        effectiveInputLimit: serverItem.effectiveInputLimit,
        estimated: serverItem.estimated,
        ...(serverItem.updatedAt ? { updatedAt: serverItem.updatedAt } : {}),
        ...(serverItem.routingCapacityConfidence
          ? { routingCapacityConfidence: serverItem.routingCapacityConfidence } : {}),
        ...(serverItem.conflict ? { conflict: serverItem.conflict } : {})
      }
    : resolveContextWindow({
        modelId,
        providerDefault,
        discovered,
        provider: { name: provider.name, baseUrl: provider.baseUrl }
      });

  const contextWindow = contextResolution.tokens;

  return {
    key,
    providerId: provider.id,
    providerName: provider.name,
    modelId,
    displayName,
    triggerLabel,
    isRoutingGroup,
    isMagpieProvider: isMagpie,
    contextWindow,
    contextWindowTag: formatContextWindowTag(contextWindow),
    contextResolution,
    offlineEstimated: !serverItem && offlineEstimated
  };
}

export function contextPercentLabel(used: number, limit: number) {
  if (!limit || !used) return "—";
  const percent = used * 100 / limit;
  return percent < 1 ? "<1%" : Math.min(100, Math.round(percent)) + "%";
}

// 老版本仅写入轮次。对已加载历史使用文本估算，不改写数据库和预算。
export function recoverLegacyStats(raw: SessionStats, entries: ChatEntry[], harness: string): SessionStats {
  if (harness === "creaone-native" || raw.totalTokens || raw.lastContextTokens || raw.usageEstimated !== undefined) return raw;
  const replies = entries.filter(e => e.role === "assistant" && e.harnessId === harness && e.finishReason === "stop");
  if (!replies.length) return raw;
  const turns = new Set(replies.map(e => e.turnId));
  const inputTokens = entries.reduce((sum, e) => sum + (e.role === "user" && turns.has(e.turnId) ? estimateTokens(e.content) : 0), 0);
  const outputTokens = replies.reduce((sum, e) => sum + estimateTokens(e.content) + estimateTokens(e.reasoning ?? ""), 0);
  const steps = replies.reduce((sum, e) => sum + e.toolCalls.length, 0);
  return { ...raw, steps: Math.max(raw.steps, steps), inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
    usageEstimated: true, contextEstimated: true, lastContextTokens: inputTokens + outputTokens };
}
