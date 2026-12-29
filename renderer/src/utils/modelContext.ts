import {
  FALLBACK_CONTEXT_WINDOW,
  MAX_CONTEXT_WINDOW_TOKENS,
  normalizeContextWindowTokens,
  resolveContextWindow,
} from "../../../common/model-specs.ts";
import type {
  ContextWindowResolution,
  ContextWindowSource,
  HarnessModelOption,
} from "../types/contract.ts";

export {
  FALLBACK_CONTEXT_WINDOW,
  MAX_CONTEXT_WINDOW_TOKENS,
  resolveContextWindow,
};
export type { ContextWindowResolution, ContextWindowSource };

export const DISCOVERED_CTX_V2_STORAGE_KEY = "creaone.discoveredContextWindows.v2";
export const DISCOVERED_CTX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface DiscoveredContextCacheEntryV2 {
  tokens: number;
  at: number;
  baseUrl: string;
}

export function withReportedModelContextWindow(
  models: HarnessModelOption[],
  modelId: string,
  contextWindow: unknown
): HarnessModelOption[] {
  const tokens = normalizeContextWindowTokens(contextWindow);
  if (!modelId || tokens === undefined) return models;
  let found = false;
  const next = models.map(model => {
    if (model.id !== modelId) return model;
    found = true;
    return model.contextWindow === tokens ? model : { ...model, contextWindow: tokens };
  });
  return found ? next : [...next, { id: modelId, label: modelId, contextWindow: tokens }];
}

export function formatContextWindowTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "—";
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return Number.isInteger(millions) ? `${millions}M` : `${millions.toFixed(1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(Math.round(tokens));
}

export function formatContextWindowSourceLabel(source: ContextWindowSource): string {
  switch (source) {
    case "user":
      return "手动覆盖";
    case "provider":
      return "供应商配置";
    case "discovered":
      return "接口上报";
    case "official":
      return "官方规格";
    case "models_dev":
      return "models.dev 参考";
    case "fallback":
      return "未知 · 估算";
  }
}

export function formatContextWindowBadge(
  source: ContextWindowSource
): { text: string; tone: ContextWindowSource } {
  switch (source) {
    case "user":
      return { text: "手动", tone: "user" };
    case "discovered":
      return { text: "接口", tone: "discovered" };
    case "provider":
      return { text: "配置", tone: "provider" };
    case "official":
      return { text: "官方", tone: "official" };
    case "models_dev":
      return { text: "参考", tone: "models_dev" };
    case "fallback":
      return { text: "估算", tone: "fallback" };
  }
}

export function formatContextWindowTooltip(
  resolution: ContextWindowResolution,
  options?: { offlineEstimated?: boolean }
): string {
  const tag = formatContextWindowTokens(resolution.tokens);
  const lines = [
    `${resolution.budgetMode === "input" ? "最大输入" : "上下文窗口"}：${tag}${options?.offlineEstimated ? "（离线估算）" : ""}`,
    `来源：${resolution.detail}`,
  ];
  if (resolution.maxInputTokens !== undefined) {
    lines.push(`最大输入：${formatContextWindowTokens(resolution.maxInputTokens)}`);
  }
  if (
    resolution.effectiveInputLimit !== undefined
    && resolution.effectiveInputLimit !== resolution.tokens
  ) {
    lines.push(`有效输入预算：${formatContextWindowTokens(resolution.effectiveInputLimit)}`);
  }
  if (resolution.maxOutputTokens !== undefined) {
    lines.push(`最大输出：${formatContextWindowTokens(resolution.maxOutputTokens)}`);
  }
  if (
    resolution.theoreticalMaxContextWindow !== undefined
    && resolution.theoreticalMaxContextWindow !== resolution.tokens
  ) {
    lines.push(`理论最大窗口：${formatContextWindowTokens(resolution.theoreticalMaxContextWindow)}（不覆盖当前有效限制）`);
  }
  if (resolution.routingCapacityConfidence === "gateway-unverified") {
    lines.push("路由容量由网关上报，未独立验证");
  }
  if (resolution.updatedAt) lines.push(`更新时间：${resolution.updatedAt}`);
  if (resolution.conflict) {
    lines.push(`发现值 ${formatContextWindowTokens(resolution.conflict.tokens)} 与规格不一致，已采用 ${tag}`);
  }
  return lines.join("\n");
}

export function parseContextWindowOverrideInput(
  raw: string
): { ok: true; tokens: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, tokens: 0 };
  if (!/^\d+$/u.test(trimmed)) return { ok: false, error: "请输入正整数 tokens（留空则恢复自动）" };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_CONTEXT_WINDOW_TOKENS) {
    return { ok: false, error: `取值范围须为 0 ~ ${MAX_CONTEXT_WINDOW_TOKENS.toLocaleString()}` };
  }
  return { ok: true, tokens: value };
}

export function parseDiscoveredContextCacheV2(
  raw: string | null,
  now = Date.now()
): Record<string, DiscoveredContextCacheEntryV2> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean: Record<string, DiscoveredContextCacheEntryV2> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      const tokens = normalizeContextWindowTokens(entry.tokens);
      const at = typeof entry.at === "number" && Number.isFinite(entry.at) ? entry.at : 0;
      if (tokens === undefined || at <= 0 || now - at > DISCOVERED_CTX_TTL_MS) continue;
      clean[key] = {
        tokens,
        at,
        baseUrl: typeof entry.baseUrl === "string" ? entry.baseUrl : "",
      };
    }
    return clean;
  } catch {
    return {};
  }
}

export function serializeDiscoveredContextCacheV2(
  cache: Record<string, DiscoveredContextCacheEntryV2>,
  now = Date.now()
): string {
  const clean: Record<string, DiscoveredContextCacheEntryV2> = {};
  for (const [key, entry] of Object.entries(cache)) {
    const tokens = normalizeContextWindowTokens(entry?.tokens);
    if (tokens === undefined || !Number.isFinite(entry.at) || entry.at <= 0) continue;
    if (now - entry.at > DISCOVERED_CTX_TTL_MS) continue;
    clean[key] = { tokens, at: Math.floor(entry.at), baseUrl: entry.baseUrl || "" };
  }
  return JSON.stringify(clean);
}

export function extractDiscoveredContextMap(
  cache: Record<string, DiscoveredContextCacheEntryV2>
): Record<string, number> {
  return Object.fromEntries(
    Object.entries(cache).flatMap(([key, entry]) => {
      const tokens = normalizeContextWindowTokens(entry.tokens);
      return tokens === undefined ? [] : [[key, tokens]];
    })
  );
}
