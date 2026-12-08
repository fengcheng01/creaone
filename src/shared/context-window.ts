/**
 * 模型上下文窗口统一解析器（后端权威实现）。
 * 与渲染端 renderer/src/utils/modelContext.ts 保持同一优先级与逐项规则：
 *   user（用户手动覆盖）> discovered（/v1/models 接口发现）> provider（供应商默认）> builtin（内置型号规则）> fallback（默认估算）。
 * 注意：group/* 路由组不再强制按 1M 显示，未发现真实上报值时按默认估算处理，优先采信用户覆盖与接口真实上报。
 * 仅依赖共享契约类型与常量，可由前后端单元测试交叉导入断言一致。
 */

import { DEFAULT_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW_TOKENS } from './contract.ts';
import type { ContextWindowResolution, ContextWindowSource, ResolveContextWindowInput } from './contract.ts';

export type { ContextWindowResolution, ContextWindowSource, ResolveContextWindowInput };
export { MAX_CONTEXT_WINDOW_TOKENS };

/** 未知模型保守兜底上下文窗口（默认估算） */
export const FALLBACK_CONTEXT_WINDOW = DEFAULT_CONTEXT_WINDOW;

/** 合法数据来源枚举（优先级：user > discovered > provider > builtin > fallback） */
export const CONTEXT_WINDOW_SOURCES = ['user', 'discovered', 'provider', 'builtin', 'fallback'] as const;

/** 发现缓存有效期（与渲染端 v2 缓存一致：30 天） */
export const DISCOVERED_CTX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 内置型号规格表（仅收录明确固定规格型号；已彻底移除 group/* → 1M 强制规则） */
export const BUILTIN_CONTEXT_RULES: ReadonlyArray<{ pattern: RegExp; tokens: number; label: string }> = [
  { pattern: /^(mimo-|glm-5|auto\/)/u, tokens: 256_000, label: 'MiMo / GLM-5 / auto 路由 256K' },
  { pattern: /^claude-/u, tokens: 200_000, label: 'Claude 系列 200K' },
];

/** 校验正安全整数 tokens（拒绝 0、负数、小数、NaN、Infinity 与超限值） */
export function normalizeContextWindowTokens(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  if (value > MAX_CONTEXT_WINDOW_TOKENS) return undefined;
  return value;
}

export function isContextWindowSource(value: unknown): value is ContextWindowSource {
  return typeof value === 'string' && (CONTEXT_WINDOW_SOURCES as readonly string[]).includes(value);
}

/**
 * 统一解析模型上下文窗口（优先级：user > discovered > provider > builtin > fallback）。
 * 返回值携带中文可读来源说明（用户手动覆盖 / 接口发现 / 供应商默认配置 / 内置规则 / 默认估算）。
 * conflict 字段仅保留契约位：新优先级下接口发现已优先于内置规则，不再产生「显示 1M 却采信内置」的误显冲突。
 */
export function resolveContextWindow(input: ResolveContextWindowInput): ContextWindowResolution {
  const userOverride = normalizeContextWindowTokens(input.userOverride);
  if (userOverride !== undefined) return { tokens: userOverride, source: 'user', detail: '用户手动覆盖' };

  const discovered = normalizeContextWindowTokens(input.discovered);
  if (discovered !== undefined) return { tokens: discovered, source: 'discovered', detail: '接口发现（/v1/models）' };

  const providerDefault = normalizeContextWindowTokens(input.providerDefault);
  if (providerDefault !== undefined) return { tokens: providerDefault, source: 'provider', detail: '供应商默认配置' };

  const normalized = (input.modelId ?? '').trim().toLowerCase();
  if (normalized) {
    for (const rule of BUILTIN_CONTEXT_RULES) {
      if (rule.pattern.test(normalized)) return { tokens: rule.tokens, source: 'builtin', detail: '内置规则：' + rule.label };
    }
  }

  return { tokens: FALLBACK_CONTEXT_WINDOW, source: 'fallback', detail: '默认估算（未知模型 128K）' };
}
