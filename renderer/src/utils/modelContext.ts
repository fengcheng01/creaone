/**
 * 渲染端模型上下文窗口统一解析器（与后端 src/shared/context-window.ts 规则逐项对齐）
 * 仅依赖类型导入，可直接由 Node 单元测试加载验证前后端一致性
 */

import type { ContextWindowResolution, ContextWindowSource, HarnessModelOption } from "../types/contract.ts";

export type { ContextWindowResolution, ContextWindowSource };

/** 未知模型保守兜底上下文窗口 */
export const FALLBACK_CONTEXT_WINDOW = 128_000;

/** 允许设置的上下文窗口上限 */
export const MAX_CONTEXT_WINDOW_TOKENS = 10_000_000;

/** v2 本地发现缓存键（替代旧 creaone.discoveredContextWindows，绝不迁移旧污染值） */
export const DISCOVERED_CTX_V2_STORAGE_KEY = "creaone.discoveredContextWindows.v2";

/** v2 发现缓存有效期（30 天） */
export const DISCOVERED_CTX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 内置模型上下文窗口规格表（仅收录明确固定规格型号，不强行覆盖 group/* 路由组） */
export const BUILTIN_CONTEXT_RULES: ReadonlyArray<{
  pattern: RegExp;
  tokens: number;
  label: string;
}> = [
  { pattern: /^(mimo-|glm-5|auto\/)/u, tokens: 256_000, label: "MiMo / GLM-5 / auto 路由 256K" },
  { pattern: /^claude-/u, tokens: 200_000, label: "Claude 系列 200K" }
];

export interface ResolveContextWindowInput {
  modelId: string;
  /** 单模型用户手动覆盖（最高优先级） */
  userOverride?: number;
  /** 供应商默认（对未命中用户覆盖与接口发现的模型生效） */
  providerDefault?: number;
  /** /v1/models 接口发现上报值（优先于内置规则） */
  discovered?: number;
}

export interface DiscoveredContextCacheEntryV2 {
  tokens: number;
  at: number;
  baseUrl: string;
}

/** 校验正安全整数（拒绝 0、负数、小数、NaN、Infinity 与超限值） */
function normalizePositiveTokens(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return undefined;
  }
  if (value > MAX_CONTEXT_WINDOW_TOKENS) {
    return undefined;
  }
  return value;
}

/**
 * 统一解析模型上下文窗口（优先级：user > discovered > provider > builtin > fallback）
 * 优先采信用户手动覆盖与接口真实上报（/v1/models），不再对 group/* 强制 1M
 */
export function resolveContextWindow(input: ResolveContextWindowInput): ContextWindowResolution {
  const userOverride = normalizePositiveTokens(input.userOverride);
  if (userOverride !== undefined) {
    return {
      tokens: userOverride,
      source: "user",
      detail: "用户手动覆盖"
    };
  }

  const discovered = normalizePositiveTokens(input.discovered);
  if (discovered !== undefined) {
    return {
      tokens: discovered,
      source: "discovered",
      detail: "接口发现（/v1/models）"
    };
  }

  const providerDefault = normalizePositiveTokens(input.providerDefault);
  if (providerDefault !== undefined) {
    return {
      tokens: providerDefault,
      source: "provider",
      detail: "供应商默认配置"
    };
  }

  const normalized = (input.modelId ?? "").trim().toLowerCase();
  if (normalized) {
    for (const rule of BUILTIN_CONTEXT_RULES) {
      if (rule.pattern.test(normalized)) {
        return {
          tokens: rule.tokens,
          source: "builtin",
          detail: `内置规则：${rule.label}`
        };
      }
    }
  }

  return {
    tokens: FALLBACK_CONTEXT_WINDOW,
    source: "fallback",
    detail: "默认估算（未知模型 128K）"
  };
}

/** 将引擎实际上报的窗口写回当前模型清单，后续会话无需重新退回默认猜测。 */
export function withReportedModelContextWindow(
  models: HarnessModelOption[],
  modelId: string,
  contextWindow: unknown
): HarnessModelOption[] {
  const tokens = normalizePositiveTokens(contextWindow);
  if (!modelId || tokens === undefined) return models;
  let found = false;
  const next = models.map(model => {
    if (model.id !== modelId) return model;
    found = true;
    return model.contextWindow === tokens ? model : { ...model, contextWindow: tokens };
  });
  return found ? next : [...next, { id: modelId, label: modelId, contextWindow: tokens }];
}

/** 将上下文窗口数值格式化为紧凑标签（0 或非法值返回 "—" 而非伪造 128K） */
export function formatContextWindowTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "—";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = Math.round(tokens / 1_000);
    return `${k}K`;
  }
  return String(Math.round(tokens));
}

/** 返回来源中文短标签 */
export function formatContextWindowSourceLabel(source: ContextWindowSource): string {
  switch (source) {
    case "user":
      return "手动覆盖";
    case "builtin":
      return "内置规则";
    case "provider":
      return "供应商默认";
    case "discovered":
      return "接口发现";
    case "fallback":
      return "默认估算";
  }
}

/** 返回模型下拉列表徽标（明确展示数据来源：手动 / 发现 / 供应商 / 内置 / 估算） */
export function formatContextWindowBadge(
  source: ContextWindowSource
): { text: string; tone: ContextWindowSource } {
  switch (source) {
    case "user":
      return { text: "手动", tone: "user" };
    case "discovered":
      return { text: "发现", tone: "discovered" };
    case "provider":
      return { text: "默认", tone: "provider" };
    case "builtin":
      return { text: "内置", tone: "builtin" };
    case "fallback":
      return { text: "估算", tone: "fallback" };
  }
}

/** 构造统一可读上下文窗口 tooltip 文案 */
export function formatContextWindowTooltip(
  resolution: ContextWindowResolution,
  options?: { offlineEstimated?: boolean }
): string {
  const tag = formatContextWindowTokens(resolution.tokens);
  const lines = [
    `上下文窗口：${tag}${options?.offlineEstimated ? "（离线估算）" : ""}`,
    `来源：${resolution.detail}`
  ];
  if (resolution.conflict) {
    const conflictTag = formatContextWindowTokens(resolution.conflict.tokens);
    lines.push(`（发现值 ${conflictTag} 与规格不一致，已采用 ${tag}）`);
  }
  return lines.join("\n");
}

/** 校验设置页手动覆盖输入（留空或 0 表示恢复自动） */
export function parseContextWindowOverrideInput(
  raw: string
): { ok: true; tokens: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, tokens: 0 };
  }
  if (!/^\d+$/u.test(trimmed)) {
    return { ok: false, error: "请输入正整数 tokens（留空则恢复自动）" };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 0 || num > MAX_CONTEXT_WINDOW_TOKENS) {
    return { ok: false, error: `取值范围须为 0 ~ ${MAX_CONTEXT_WINDOW_TOKENS.toLocaleString()}` };
  }
  return { ok: true, tokens: num };
}

/** 解析 v2 本地发现缓存（自动剔除过期项与非法值） */
export function parseDiscoveredContextCacheV2(
  raw: string | null,
  now = Date.now()
): Record<string, DiscoveredContextCacheEntryV2> {
  if (!raw || typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean: Record<string, DiscoveredContextCacheEntryV2> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const obj = val as Record<string, unknown>;
      const tokens = normalizePositiveTokens(obj.tokens);
      const at = typeof obj.at === "number" && Number.isFinite(obj.at) ? obj.at : 0;
      const baseUrl = typeof obj.baseUrl === "string" ? obj.baseUrl : "";
      if (tokens === undefined || at <= 0) continue;
      if (now - at > DISCOVERED_CTX_TTL_MS) continue;
      clean[key] = { tokens, at, baseUrl };
    }
    return clean;
  } catch {
    return {};
  }
}

/** 序列化 v2 本地发现缓存（写入前过滤过期条目） */
export function serializeDiscoveredContextCacheV2(
  cache: Record<string, DiscoveredContextCacheEntryV2>,
  now = Date.now()
): string {
  const clean: Record<string, DiscoveredContextCacheEntryV2> = {};
  for (const [key, entry] of Object.entries(cache)) {
    const tokens = normalizePositiveTokens(entry?.tokens);
    if (tokens === undefined) continue;
    if (typeof entry.at !== "number" || !Number.isFinite(entry.at) || entry.at <= 0) continue;
    if (now - entry.at > DISCOVERED_CTX_TTL_MS) continue;
    clean[key] = {
      tokens,
      at: Math.floor(entry.at),
      baseUrl: typeof entry.baseUrl === "string" ? entry.baseUrl : ""
    };
  }
  return JSON.stringify(clean);
}

/** 从 v2 发现缓存提取 key -> tokens 映射 */
export function extractDiscoveredContextMap(
  cache: Record<string, DiscoveredContextCacheEntryV2>
): Record<string, number> {
  const map: Record<string, number> = {};
  for (const [key, entry] of Object.entries(cache)) {
    const tokens = normalizePositiveTokens(entry?.tokens);
    if (tokens !== undefined) {
      map[key] = tokens;
    }
  }
  return map;
}
