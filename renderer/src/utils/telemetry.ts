import { estimateTokens } from "../../../common/token-estimate.ts";
/**
 * 会话遥测统计格式化、模型上下文窗口推断与 Magpie 模型展示名称工具函数
 */

import type {
  ChatEntry, SessionStats, ContextWindowResolution,
  MagpieModelItem, MagpieStatusData,
  ModelContextWindowItem,
  ModelProvider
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

  let displayName = modelId;
  let triggerLabel = modelId;

  if (magpieInfo) {
    const cleanName = magpieInfo.displayName?.trim() || modelId;
    displayName = cleanName;
    if (isRoutingGroup) {
      triggerLabel = cleanName.includes("routing group")
        ? cleanName
        : `${cleanName} · routing group`;
    } else {
      triggerLabel = cleanName;
    }
  } else if (isRoutingGroup) {
    const shortGroup = modelId.replace(/^(group|auto)\//, "");
    displayName = shortGroup || modelId;
    triggerLabel = `${displayName} · routing group`;
  }

  const serverItem = serverContextWindowMap?.[key];
  const discovered =
    magpieInfo?.contextWindow ??
    discoveredWindowMap?.[key] ??
    discoveredWindowMap?.[modelId];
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
        ...(serverItem.conflict ? { conflict: serverItem.conflict } : {})
      }
    : resolveContextWindow({
        modelId,
        providerDefault,
        discovered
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
