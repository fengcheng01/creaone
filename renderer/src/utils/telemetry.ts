/**
 * 会话遥测统计格式化、模型上下文窗口推断与 Magpie 模型展示名称工具函数
 */

import type { MagpieModelItem, ModelProvider } from "../types/contract";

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
}

/** 构造模型选项唯一键 */
export function buildModelOptionKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

/** 根据模型 ID 或显式值推断上下文窗口上限（与后端 src/runtime/models.ts 规则逐项对齐） */
export function resolveModelContextWindow(modelId: string, explicitWindow?: number): number {
  if (typeof explicitWindow === "number" && Number.isSafeInteger(explicitWindow) && explicitWindow > 0) {
    return explicitWindow;
  }
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return 128_000;
  if (/^group\//u.test(normalized)) return 1_000_000;
  if (/^(mimo-|glm-5|auto\/)/u.test(normalized)) return 256_000;
  if (/^claude-/u.test(normalized)) return 200_000;
  return 128_000;
}

/** 将上下文窗口数值格式化为简短标签（例如 128K、200K、1M） */
export function formatContextWindowTag(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "128K";
  if (tokens >= 1000000) {
    const m = tokens / 1000000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1000) {
    const k = Math.round(tokens / 1000);
    return `${k}K`;
  }
  return String(tokens);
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

/** 生成单个模型的展示元数据（友好显示 Magpie 路由组名称与上下文窗口） */
export function resolveModelOptionMeta(
  provider: ModelProvider,
  modelId: string,
  magpieMap: Map<string, MagpieModelItem>,
  discoveredWindowMap?: Record<string, number>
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

  const explicitWindow =
    magpieInfo?.contextWindow ??
    discoveredWindowMap?.[key] ??
    discoveredWindowMap?.[modelId];
  const contextWindow = resolveModelContextWindow(modelId, explicitWindow);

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
    contextWindowTag: formatContextWindowTag(contextWindow)
  };
}
