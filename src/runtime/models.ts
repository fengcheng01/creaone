import { createHash } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import { isLoopbackUrl } from '../shared/contract.ts';
import type {
  AgentModelAuthMode, AgentModelProtocol, ApiType, ContextWindowResolution, HostBridge, Input, ListModelContextWindowsResult, ModelCheckReport,
  ModelCheckTarget, ModelConnectionMetadata, ModelContextWindowItem, ModelDiscoverItem, ModelProvider, PublicModelProvider, ReasoningLevel,
  StoredVisionCapabilityRecord, UtilityModelAvailability, UtilityModelCandidate, UtilityModelTarget, VisionCheckReport,
} from '../shared/contract.ts';
import {
  DISCOVERED_CTX_TTL_MS, parseDiscoveredModelMetadata, resolveContextWindow as resolveContextWindowResolution,
} from '../shared/context-window.ts';
import { resolveModelVisionSupport, type VisionSupportResolution } from '../../common/model-specs.ts';
import {
  normalizeExplicitReasoningLevels, supportedOpenAiReasoningLevels, supportsAnthropicThinkingModel,
} from '../shared/reasoning-capabilities.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import {
  checkSdkModel, endpointLabel, maskModelCheckSecret, modelCheckClients, modelCheckReport, providerWireProtocol,
  sharedHarnessesForProvider,
} from './model-check.ts';
import { buildVisionCheckReport, checkSdkVision, maskVisionCheckSecret } from './vision-check.ts';
import { sanitizeRawUsageObject, type SanitizedRawUsageObject } from './usage-normalize.ts';

export function publicProvider({ keyCipher, ...provider }: ModelProvider): PublicModelProvider {
  return { ...provider, hasApiKey: Boolean(keyCipher), maskedKey: keyCipher ? '••••••••' : '' };
}

/** 共享模型连接的实际传输参数覆写（严格按用户确认的地址、协议与认证方式直连）。 */
export interface ModelTransportOverride {
  baseUrl: string;
  protocol: AgentModelProtocol;
  upstreamProtocol?: AgentModelProtocol;
  authMode: AgentModelAuthMode;
  connectionId?: string;
  connectionRevision?: string;
}

export interface ModelSelection {
  id: string;
  provider: ModelProvider;
  /** 若存在则覆盖供应商的 baseUrl 与 apiType，绝不静默改走关联供应商地址或换协议。 */
  transport?: ModelTransportOverride;
}

export type ModelRequestSlotKind = 'foreground' | 'background';
export interface ModelRequestConcurrency {
  total: number;
  background: number;
}

const defaultModelRequestConcurrency: ModelRequestConcurrency = { total: 4, background: 3 };

type SlotState = {
  active: number;
  backgroundActive: number;
  waiters: Array<{
    kind: ModelRequestSlotKind;
    signal: AbortSignal;
    resolve: (release: () => void) => void;
    reject: (reason: unknown) => void;
    abort: () => void;
  }>;
};

/** 按供应商限制模型请求；后台任务最多占用 total - 1，始终给主对话保留一个请求名额。 */
export class ProviderRequestLimiter {
  private readonly states = new Map<string, SlotState>();
  readonly limits: ModelRequestConcurrency;

  constructor(limits: Partial<ModelRequestConcurrency> = {}) {
    const total = Math.max(1, Math.floor(limits.total ?? defaultModelRequestConcurrency.total));
    this.limits = {
      total,
      background: Math.max(1, Math.min(total - 1 || 1, Math.floor(limits.background ?? defaultModelRequestConcurrency.background))),
    };
  }

  acquire(providerId: string, kind: ModelRequestSlotKind, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const state = this.states.get(providerId) ?? { active: 0, backgroundActive: 0, waiters: [] };
      this.states.set(providerId, state);
      const waiter = {
        kind, signal, resolve, reject,
        abort: () => {
          const index = state.waiters.indexOf(waiter);
          if (index >= 0) state.waiters.splice(index, 1);
          reject(signal.reason);
          this.gc(providerId, state);
        },
      };
      state.waiters.push(waiter);
      signal.addEventListener('abort', waiter.abort, { once: true });
      this.drain(providerId, state);
    });
  }

  private canStart(state: SlotState, kind: ModelRequestSlotKind) {
    if (state.active >= this.limits.total) return false;
    return kind === 'foreground' || state.backgroundActive < this.limits.background;
  }

  private drain(providerId: string, state: SlotState) {
    for (;;) {
      // 等待中的主对话优先使用释放出的名额，避免被新派发的后台任务插队。
      let index = state.waiters.findIndex(waiter => waiter.kind === 'foreground' && this.canStart(state, waiter.kind));
      if (index < 0) index = state.waiters.findIndex(waiter => waiter.kind === 'background' && this.canStart(state, waiter.kind));
      if (index < 0) break;
      const [waiter] = state.waiters.splice(index, 1);
      waiter.signal.removeEventListener('abort', waiter.abort);
      state.active += 1;
      if (waiter.kind === 'background') state.backgroundActive += 1;
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        state.active = Math.max(0, state.active - 1);
        if (waiter.kind === 'background') state.backgroundActive = Math.max(0, state.backgroundActive - 1);
        this.drain(providerId, state);
        this.gc(providerId, state);
      });
    }
    this.gc(providerId, state);
  }

  private gc(providerId: string, state: SlotState) {
    if (!state.active && !state.waiters.length) this.states.delete(providerId);
  }
}

/**
 * 将「思考等级」映射为 AI SDK 的 providerOptions。
 * - OpenAI 系列：按具体模型能力返回 reasoningEffort（不支持的模型与未知模型返回 undefined）
 * - Anthropic：thinking.budgetTokens（仅对明确的思考型模型启用，避免不支持的模型报错）
 * - OpenAI Compatible：仅在模型配置明确声明该档位时发送 reasoning_effort，否则自动忽略
 */
export function reasoningProviderOptions(selection: ModelSelection, level?: ReasoningLevel): Record<string, Record<string, unknown>> | undefined {
  if (!level || level === 'auto') return undefined;
  const effort = level === 'high' ? 'high' : level === 'medium' ? 'medium' : 'low';
  if (selection.provider.apiType === 'openai') {
    if (!supportedOpenAiReasoningLevels(selection.id, 'openai-chat-completions').includes(effort)) {
      return undefined;
    }
    return { openai: { reasoningEffort: effort } };
  }
  if (selection.provider.apiType === 'anthropic') {
    if (!supportsAnthropicThinkingModel(selection.id)) return undefined;
    const budgetTokens = level === 'high' ? 8000 : level === 'medium' ? 3000 : 1024;
    return { anthropic: { thinking: { type: 'enabled', budgetTokens } } };
  }
  if (selection.provider.apiType === 'openai-compatible') {
    const configured = normalizeExplicitReasoningLevels(selection.provider.reasoningModels?.[selection.id]?.levels);
    if (!configured.includes(effort)) return undefined;
    return { creaone: { reasoningEffort: effort } };
  }
  return undefined;
}

type DiscoveredModel = ModelDiscoverItem & {
  label: string;
  ownedBy: string;
  isRoutingGroup: boolean;
  metadata: ModelConnectionMetadata;
};

function nonEmptyString(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** 单模型上下文窗口数值解析（连接上报、精确官方规格、未知兜底）。 */
export function resolveContextWindow(modelId: string, explicitWindow?: number | ModelConnectionMetadata) {
  return resolveContextWindowResolution({ modelId, discovered: explicitWindow }).tokens;
}

/** 解析 Anthropic 协议下显式传给 AI SDK 的最大输出 token 上限，避免未知模型回退 4096 截断 */
export function resolveDefaultMaxOutputTokens({
  id, provider, protocol,
}: {
  id: string; provider: Pick<ModelProvider, 'apiType'>; protocol?: AgentModelProtocol;
}): number | undefined {
  const resolvedProtocol = protocol ??
    (provider.apiType === 'anthropic' ? 'anthropic-messages' : undefined);
  if (resolvedProtocol !== 'anthropic-messages') return undefined;
  const modelId = id.trim();
  if (/^claude-3-(?:haiku|opus|sonnet)(?:[-@]|$)/iu.test(modelId)) return 4096;
  if (/^claude-3-5-/iu.test(modelId)) return 8192;
  return 16384;
}

/** 按 DNS 标签边界严格匹配域名或子域名，防止子串伪造。 */
function matchesDomain(hostname: string, domain: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/u, '');
  return normalized === domain || normalized.endsWith('.' + domain);
}

/** 判定供应商地址是否属于 MiniMax 官方域名（严格按域名边界校验，不依赖名称或模型名猜测）。 */
export function isMiniMaxProvider(provider?: { name?: string; baseUrl?: string }): boolean {
  if (!provider?.baseUrl) return false;
  let host = '';
  try { host = new URL(provider.baseUrl).hostname; } catch { return false; }
  return matchesDomain(host, 'minimaxi.com') || matchesDomain(host, 'minimax.io');
}

/** 判定是否属于可信的本地 Magpie 路由（与 Models.discover 口径一致）。 */
function isTrustedMagpieRoute(selection: Pick<ModelSelection, 'provider' | 'transport'>, baseUrl: string): boolean {
  if (selection.provider.id === 'magpie-router') return true;
  if (!isLoopbackUrl(baseUrl)) return false;
  try { return new URL(baseUrl).port === '3425'; } catch { return false; }
}

const minimaxDeepSeekFlashRoutePattern = /^(?:remote-magpie\/)?minimax(?:-[a-z0-9-]+)?\/deepseek-flash$/u;

/**
 * 判定目标是否属于经 Anthropic Messages 协议调用的 MiniMax 托管 DeepSeek-Flash。
 * 绝不仅凭模型名匹配 DeepSeek 官方端点、任意公网网关或原生 MiniMax 模型。
 */
export function isMiniMaxHostedDeepSeekFlash(
  selection: Pick<ModelSelection, 'id' | 'provider' | 'transport'>,
): boolean {
  const protocol = selection.transport?.protocol
    ?? (selection.provider.apiType === 'anthropic' ? 'anthropic-messages' : undefined);
  if (protocol !== 'anthropic-messages') return false;
  const effectiveBaseUrl = selection.transport?.baseUrl ?? selection.provider.baseUrl;
  const normalizedId = selection.id.trim().toLowerCase();
  if (minimaxDeepSeekFlashRoutePattern.test(normalizedId)) {
    return isTrustedMagpieRoute(selection, effectiveBaseUrl);
  }
  if (normalizedId !== 'deepseek-flash') return false;
  return isMiniMaxProvider({ baseUrl: effectiveBaseUrl });
}

/**
 * 将 JSON Schema 正则 pattern 中未转义且非八进制序列的 `\0` 规范化为 `\x00`，
 * 避免 MiniMax 托管的 DeepSeek-Flash 返回 HTTP 400 (2013)；保留字面量 `\\0`。
 */
export function normalizeJsonSchemaPatternNullEscape(pattern: string): string {
  if (!pattern.includes('\\0')) return pattern;
  let result = '';
  let changed = false;
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\') {
      let slashCount = 0;
      while (i + slashCount < pattern.length && pattern[i + slashCount] === '\\') {
        slashCount++;
      }
      const next = pattern[i + slashCount];
      const afterNext = pattern[i + slashCount + 1];
      const isOctalFollow = afterNext !== undefined && afterNext >= '0' && afterNext <= '7';
      if (slashCount % 2 === 1 && next === '0' && !isOctalFollow) {
        result += pattern.slice(i, i + slashCount - 1) + '\\x00';
        changed = true;
        i += slashCount + 1;
        continue;
      }
      result += pattern.slice(i, i + slashCount);
      i += slashCount;
      continue;
    }
    result += ch;
    i++;
  }
  return changed ? result : pattern;
}

const MAX_SCHEMA_SANITIZE_DEPTH = 32;

const SINGLE_SUBSCHEMA_KEYS = new Set([
  'additionalProperties', 'additionalItems', 'contains', 'propertyNames', 'not',
  'if', 'then', 'else', 'unevaluatedItems', 'unevaluatedProperties', 'contentSchema',
]);
const ARRAY_SUBSCHEMA_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
const MAP_SUBSCHEMA_KEYS = new Set(['properties', '$defs', 'definitions', 'dependentSchemas']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeSubschemaArray(
  items: unknown[], seen: WeakSet<object>, depth: number,
): { value: unknown[]; changed: boolean } {
  let changed = false;
  const next = items.map(item => {
    if (!isPlainObject(item)) return item;
    const res = sanitizeJsonSchemaPatterns(item, seen, depth);
    if (res.changed) changed = true;
    return res.value;
  });
  return changed ? { value: next, changed: true } : { value: items, changed: false };
}

function sanitizeSubschemaMap(
  map: Record<string, unknown>, seen: WeakSet<object>, depth: number,
): { value: Record<string, unknown>; changed: boolean } {
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [propKey, propSchema] of Object.entries(map)) {
    if (isPlainObject(propSchema)) {
      const res = sanitizeJsonSchemaPatterns(propSchema, seen, depth);
      next[propKey] = res.value;
      if (res.changed) changed = true;
    } else {
      next[propKey] = propSchema;
    }
  }
  return changed ? { value: next, changed: true } : { value: map, changed: false };
}

function sanitizePatternProperties(
  map: Record<string, unknown>, seen: WeakSet<object>, depth: number,
): { value: Record<string, unknown>; changed: boolean } {
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [rawKey, propSchema] of Object.entries(map)) {
    const normalizedKey = normalizeJsonSchemaPatternNullEscape(rawKey);
    // 改写后的正则键若与原对象其他既有键冲突，保守保留原键以免覆盖定义。
    const targetKey = normalizedKey !== rawKey && !Object.hasOwn(map, normalizedKey) && !Object.hasOwn(next, normalizedKey)
      ? normalizedKey
      : rawKey;
    if (targetKey !== rawKey) changed = true;
    if (isPlainObject(propSchema)) {
      const res = sanitizeJsonSchemaPatterns(propSchema, seen, depth);
      next[targetKey] = res.value;
      if (res.changed) changed = true;
    } else {
      next[targetKey] = propSchema;
    }
  }
  return changed ? { value: next, changed: true } : { value: map, changed: false };
}

/**
 * 仅沿 JSON Schema 语法树遍历真正的正则节点与子模式位置，
 * 绝不触碰 const、enum、default、examples、description、title 或自定义数据字段。
 */
function sanitizeJsonSchemaPatterns(
  schema: Record<string, unknown>, seen: WeakSet<object>, depth: number,
): { value: Record<string, unknown>; changed: boolean } {
  if (depth > MAX_SCHEMA_SANITIZE_DEPTH || seen.has(schema)) {
    return { value: schema, changed: false };
  }
  seen.add(schema);
  try {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(schema)) {
      if (key === 'pattern' && typeof entry === 'string') {
        const normalized = normalizeJsonSchemaPatternNullEscape(entry);
        next[key] = normalized;
        if (normalized !== entry) changed = true;
      } else if (SINGLE_SUBSCHEMA_KEYS.has(key) && isPlainObject(entry)) {
        const res = sanitizeJsonSchemaPatterns(entry, seen, depth + 1);
        next[key] = res.value;
        if (res.changed) changed = true;
      } else if (ARRAY_SUBSCHEMA_KEYS.has(key) && Array.isArray(entry)) {
        const res = sanitizeSubschemaArray(entry, seen, depth + 1);
        next[key] = res.value;
        if (res.changed) changed = true;
      } else if (MAP_SUBSCHEMA_KEYS.has(key) && isPlainObject(entry)) {
        const res = sanitizeSubschemaMap(entry, seen, depth + 1);
        next[key] = res.value;
        if (res.changed) changed = true;
      } else if (key === 'items') {
        if (isPlainObject(entry)) {
          const res = sanitizeJsonSchemaPatterns(entry, seen, depth + 1);
          next[key] = res.value;
          if (res.changed) changed = true;
        } else if (Array.isArray(entry)) {
          const res = sanitizeSubschemaArray(entry, seen, depth + 1);
          next[key] = res.value;
          if (res.changed) changed = true;
        } else {
          next[key] = entry;
        }
      } else if (key === 'dependencies' && isPlainObject(entry)) {
        const res = sanitizeSubschemaMap(entry, seen, depth + 1);
        next[key] = res.value;
        if (res.changed) changed = true;
      } else if (key === 'patternProperties' && isPlainObject(entry)) {
        const res = sanitizePatternProperties(entry, seen, depth + 1);
        next[key] = res.value;
        if (res.changed) changed = true;
      } else {
        next[key] = entry;
      }
    }
    return changed ? { value: next, changed: true } : { value: schema, changed: false };
  } finally {
    seen.delete(schema);
  }
}

/**
 * 清洗发往 MiniMax 托管 DeepSeek-Flash 的 Anthropic 请求体：
 * 1. 移除工具上的非标准扩展字段 `eager_input_streaming`；
 * 2. 规范化工具 `input_schema` 内嵌套 `pattern` 中的 `\0` 转义为 `\x00`。
 * 不修改 `max_tokens`、`thinking`、`output_config`、`tool_choice`、`messages`、`system`。
 */
export function sanitizeMiniMaxDeepSeekFlashAnthropicBody(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.tools)) return body;
  let changed = false;
  const nextTools = body.tools.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const toolRecord = item as Record<string, unknown>;
    const hasEagerStreaming = Object.hasOwn(toolRecord, 'eager_input_streaming');
    const schemaResult = isPlainObject(toolRecord.input_schema)
      ? sanitizeJsonSchemaPatterns(toolRecord.input_schema, new WeakSet(), 0)
      : { value: toolRecord.input_schema, changed: false };
    if (!hasEagerStreaming && !schemaResult.changed) return item;
    changed = true;
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(toolRecord)) {
      if (key === 'eager_input_streaming') continue;
      copy[key] = key === 'input_schema' ? schemaResult.value : entry;
    }
    return copy;
  });
  return changed ? { ...body, tools: nextTools } : body;
}

/**
 * 为 MiniMax 托管 DeepSeek-Flash 包装 fetch，仅改写出站 JSON 请求体中的工具兼容字段；
 * 禁止记录请求头、API Key 或请求正文。
 */
export function createMiniMaxDeepSeekFlashFetch(baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method?.toUpperCase();
    const rawBody = init?.body;
    if ((!method || method === 'POST') && typeof rawBody === 'string') {
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const sanitized = sanitizeMiniMaxDeepSeekFlashAnthropicBody(parsed as Record<string, unknown>);
          if (sanitized !== parsed) {
            return baseFetch(input, { ...init, body: JSON.stringify(sanitized) });
          }
        }
      } catch { /* 非 JSON 请求体原样透传 */ }
    }
    return baseFetch(input, init);
  };
}

function deepseekCache(value: unknown) {
  const usage = (value as { usage?: { prompt_cache_hit_tokens?: unknown } } | null)?.usage;
  const count = usage?.prompt_cache_hit_tokens;
  return count === 0 ? count : positiveInteger(count);
}

// 兼容接口的标准用量会丢弃 DeepSeek 的旧版缓存字段，并把缺失缓存字段默认归零；
// 这里提取白名单数值型原始 usage 供遥测层精确区分真实 0% 与未上报。
const compatibleMetadata = {
  async extractMetadata({ parsedBody }: { parsedBody: unknown }) {
    const count = deepseekCache(parsedBody);
    const rawUsage = sanitizeRawUsageObject((parsedBody as { usage?: unknown } | null)?.usage);
    if (count === undefined && !rawUsage) return undefined;
    return {
      ...(count !== undefined ? { deepseek: { promptCacheHitTokens: count } } : {}),
      ...(rawUsage ? { creaone: { rawUsage } } : {}),
    };
  },
  createStreamExtractor() {
    let count: number | undefined;
    let rawUsage: SanitizedRawUsageObject | undefined;
    return {
      processChunk(chunk: unknown) {
        count = deepseekCache(chunk) ?? count;
        rawUsage = sanitizeRawUsageObject((chunk as { usage?: unknown } | null)?.usage) ?? rawUsage;
      },
      buildMetadata() {
        if (count === undefined && !rawUsage) return undefined;
        return {
          ...(count !== undefined ? { deepseek: { promptCacheHitTokens: count } } : {}),
          ...(rawUsage ? { creaone: { rawUsage } } : {}),
        };
      },
    };
  },
};

export async function discoverModelList(
  baseUrl: string,
  apiType: ApiType,
  key: string | undefined,
  signal: AbortSignal,
  usePlaceholder = false,
  authMode?: AgentModelAuthMode,
) {
  const url = new URL(baseUrl.replace(/\/+$/u, '') + '/models');
  const headers = new Headers({ Accept: 'application/json' });
  if (apiType === 'anthropic') {
    headers.set('anthropic-version', '2023-06-01');
    if (authMode === 'bearer') {
      if (key || usePlaceholder) headers.set('Authorization', 'Bearer ' + (key || 'magpie'));
    } else if (key) {
      headers.set('x-api-key', key);
    }
  } else if (key || usePlaceholder) headers.set('Authorization', 'Bearer ' + (key || 'magpie'));
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const models = new Map<string, DiscoveredModel>();
  const cursors = new Set<string>();
  const isSecret = (text: string) => Boolean(key && text.includes(key));
  try {
    for (;;) {
      const response = await fetch(url, { headers, signal: requestSignal, redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 || response.status === 405) throw new ApiError(40001, '该供应商不支持自动列举模型，请手动填写模型 ID');
        if (response.status === 401 || response.status === 403) throw new ApiError(40001, '模型列表鉴权失败，请检查密钥');
        throw new ApiError(40001, `模型列表请求失败（HTTP ${response.status}）`);
      }
      const body = await response.json() as { data?: unknown; has_more?: unknown; last_id?: unknown } | null;
      if (!Array.isArray(body?.data)) throw new ApiError(40001, '供应商返回的模型列表格式无效');
      for (const entry of body.data) {
        if (!entry || typeof entry !== 'object') continue;
        const id = nonEmptyString(entry.id);
        if (!id || isSecret(id) || models.has(id)) continue;
        const label = nonEmptyString(entry.magpie_label) || nonEmptyString(entry.label);
        const displayName = nonEmptyString(entry.display_name) || nonEmptyString(entry.displayName) || nonEmptyString(entry.name) || label;
        const ownedBy = nonEmptyString(entry.owned_by) || nonEmptyString(entry.ownedBy);
        const metadata = parseDiscoveredModelMetadata(entry);
        const routingKind = metadata.routingKind ?? (/^group\//u.test(id) ? 'group' : /^auto\//u.test(id) ? 'auto' : 'model');
        const contextWindow = metadata.totalContextWindow ?? metadata.maxInputTokens;
        const maxOutputTokens = metadata.maxOutputTokens;
        models.set(id, { id, label: isSecret(label) ? '' : label, displayName: !displayName || isSecret(displayName) ? id : displayName,
          ownedBy: isSecret(ownedBy) ? '' : ownedBy,
          isRoutingGroup: /^(group|auto)\//u.test(id) || /routing group/iu.test(label),
          routingKind, contextWindow, maxInputTokens: metadata.maxInputTokens, maxOutputTokens,
          theoreticalMaxContextWindow: metadata.theoreticalMaxContextWindow,
          routingCapacityConfidence: metadata.routingCapacityConfidence, metadata });
      }
      if (apiType !== 'anthropic' || body.has_more !== true) break;
      const cursor = nonEmptyString(body.last_id);
      if (!cursor || cursors.has(cursor)) throw new ApiError(40001, '供应商返回的模型列表分页无效');
      cursors.add(cursor);
      url.searchParams.set('after_id', cursor);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(40001, requestSignal.aborted ? '模型列表请求已中止或超时' : '无法读取模型列表，请检查供应商地址和网络连接');
  }
  return [...models.values()];
}

export class Models {
  private readonly store: Store;
  private readonly host: HostBridge;
  private readonly pendingDiscovery = new Map<string, {
    at: number;
    baseUrl: string;
    models: Record<string, ModelConnectionMetadata>;
  }>();
  private readonly requestLimiter: ProviderRequestLimiter;
  private sharedUtilityResolver?: (
    connectionId: string,
    modelId: string,
  ) => { selection?: ModelSelection; availability?: UtilityModelAvailability; detail?: string };

  constructor(store: Store, host: HostBridge, requestConcurrency: Partial<ModelRequestConcurrency> = {}) {
    this.store = store;
    this.host = host;
    this.requestLimiter = new ProviderRequestLimiter(requestConcurrency);
  }

  acquireRequestSlot(providerId: string, kind: ModelRequestSlotKind, signal: AbortSignal) {
    return this.requestLimiter.acquire(providerId, kind, signal);
  }

  setSharedUtilityResolver(resolver: NonNullable<Models['sharedUtilityResolver']>) {
    this.sharedUtilityResolver = resolver;
  }

  select(providerId?: string, modelId?: string): ModelSelection {
    const providers = providerId ? [this.store.provider(providerId)] : this.store.providers();
    const provider = modelId
      ? providers.find(item => item.models.includes(modelId))
      : providers.find(item => item.isDefault) ?? providers[0];
    if (!provider) {
      if (modelId) throw new ApiError(40001, '所选供应商未配置该模型');
      throw new ApiError(40001, '请先在设置中添加模型');
    }
    return { id: modelId ?? provider.models[0], provider };
  }

  /** 所有辅助任务共用的唯一入口；未配置或失效时返回 undefined，绝不退回任意供应商。 */
  utility(): ModelSelection | undefined {
    return this.resolveUtility().selection;
  }

  private credentialFingerprint(provider: Pick<ModelProvider, 'keyCipher'>) {
    if (!provider.keyCipher) return 'no-key';
    try {
      return createHash('sha256').update(JSON.stringify(['credential', this.host.decrypt(provider.keyCipher)]))
        .digest('hex').slice(0, 24);
    } catch {
      return createHash('sha256').update(JSON.stringify(['cipher', provider.keyCipher]))
        .digest('hex').slice(0, 24);
    }
  }

  private rawCredentialFingerprint(key: string | undefined) {
    return key
      ? createHash('sha256').update(JSON.stringify(['credential', key])).digest('hex').slice(0, 24)
      : 'no-key';
  }

  private defaultAuthMode(apiType: ApiType): AgentModelAuthMode {
    return apiType === 'anthropic' ? 'x-api-key' : 'bearer';
  }

  private connectionCacheKey({
    providerId, protocol, baseUrl, authMode, credential, connectionId = 'provider', revision = 'provider',
  }: {
    providerId: string;
    protocol: string;
    baseUrl: string;
    authMode: string;
    credential: string;
    connectionId?: string;
    revision?: string;
  }) {
    const fingerprint = createHash('sha256').update(JSON.stringify([
      providerId, connectionId, protocol, authMode, baseUrl.replace(/\/+$/u, ''), credential, revision,
    ])).digest('hex');
    return `v2:${providerId}:${fingerprint}`;
  }

  private pendingDiscoveryKey(protocol: string, baseUrl: string, key: string | undefined) {
    return createHash('sha256').update(JSON.stringify([
      protocol, baseUrl.replace(/\/+$/u, ''), this.rawCredentialFingerprint(key),
    ])).digest('hex');
  }

  private pendingKeyExpired(entry: { at: number }) {
    return Date.now() - entry.at > DISCOVERED_CTX_TTL_MS;
  }

  rememberContextWindows(
    baseUrl: string,
    apiType: ApiType,
    models: ModelDiscoverItem[],
    options: {
      providerId?: string;
      key?: string;
      connectionId?: string;
      protocol?: AgentModelProtocol;
      authMode?: AgentModelAuthMode;
      connectionRevision?: string;
    } = {},
  ) {
    const metadata = Object.fromEntries(models.flatMap(model => {
      const value = model.metadata ?? {
        ...(model.contextWindow !== undefined ? { totalContextWindow: model.contextWindow } : {}),
        ...(model.maxInputTokens !== undefined ? { maxInputTokens: model.maxInputTokens } : {}),
        ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
        ...(model.theoreticalMaxContextWindow !== undefined
          ? { theoreticalMaxContextWindow: model.theoreticalMaxContextWindow } : {}),
        ...(model.routingKind ? { routingKind: model.routingKind } : {}),
        ...(model.routingCapacityConfidence
          ? { routingCapacityConfidence: model.routingCapacityConfidence } : {}),
        ...(typeof model.supportsVision === 'boolean' ? { supportsVision: model.supportsVision } : {}),
      };
      return Object.keys(value).length ? [[model.id, value]] : [];
    }));
    if (options.providerId) {
      const key = this.connectionCacheKey({
        providerId: options.providerId,
        connectionId: options.connectionId
          ?? (options.providerId === 'magpie-router' ? 'magpie-router' : 'provider'),
        protocol: options.protocol ?? apiType,
        authMode: options.authMode ?? this.defaultAuthMode(apiType),
        baseUrl,
        credential: this.rawCredentialFingerprint(options.key),
        revision: options.connectionRevision ?? 'provider',
      });
      this.store.saveModelConnectionSpecs(key, baseUrl, metadata);
      return;
    }
    const pendingKey = this.pendingDiscoveryKey(apiType, baseUrl, options.key);
    this.pendingDiscovery.set(pendingKey, { at: Date.now(), baseUrl, models: metadata });
  }

  adoptPendingDiscovery(providerId: string) {
    const provider = this.store.provider(providerId);
    let key: string | undefined;
    if (provider.keyCipher) {
      try { key = this.host.decrypt(provider.keyCipher); } catch { return; }
    }
    const pendingKey = this.pendingDiscoveryKey(provider.apiType, provider.baseUrl, key);
    const pending = this.pendingDiscovery.get(pendingKey);
    if (!pending) return;
    this.pendingDiscovery.delete(pendingKey);
    if (this.pendingKeyExpired(pending)) return;
    const cacheKey = this.connectionCacheKey({
      providerId: provider.id,
      connectionId: provider.id === 'magpie-router' ? 'magpie-router' : 'provider',
      protocol: provider.apiType,
      authMode: this.defaultAuthMode(provider.apiType),
      baseUrl: provider.baseUrl,
      credential: this.credentialFingerprint(provider),
    });
    this.store.saveModelConnectionSpecs(cacheKey, provider.baseUrl, pending.models);
  }

  private connectionCacheKeyForSelection({ provider, transport }: ModelSelection) {
    return this.connectionCacheKey({
      providerId: provider.id,
      connectionId: transport?.connectionId ?? (provider.id === 'magpie-router' ? 'magpie-router' : 'provider'),
      protocol: transport?.protocol ?? provider.apiType,
      authMode: transport?.authMode ?? this.defaultAuthMode(provider.apiType),
      baseUrl: transport?.baseUrl ?? provider.baseUrl,
      credential: this.credentialFingerprint(provider),
      revision: transport?.connectionRevision ?? 'provider',
    });
  }

  private discoveredMetadata(selection: ModelSelection): ModelConnectionMetadata | undefined {
    const key = this.connectionCacheKeyForSelection(selection);
    return this.store.modelConnectionSpecs()[key]?.models[selection.id];
  }

  /** 统一解析单模型规格（手动覆盖 > 当前连接元数据 > 供应商默认 > 官方规格 > 保守兜底）。 */
  resolveContextWindow(selection: ModelSelection): ContextWindowResolution {
    const { id, provider } = selection;
    const overrides = this.store.modelContextOverrides()[provider.id] ?? {};
    return resolveContextWindowResolution({
      modelId: id, userOverride: overrides[id], providerDefault: overrides['*'],
      discovered: this.discoveredMetadata(selection),
      provider: { name: provider.name, baseUrl: selection.transport?.baseUrl ?? provider.baseUrl },
      defaultMaxOutputTokens: resolveDefaultMaxOutputTokens({
        ...selection,
        protocol: selection.transport?.protocol,
      }),
    });
  }

  contextWindow(selection: ModelSelection) {
    return this.resolveContextWindow(selection).tokens;
  }

  visionCacheKeyForSelection({ provider, transport }: ModelSelection) {
    const connectionId = transport?.connectionId ?? (provider.id === 'magpie-router' ? 'magpie-router' : 'provider');
    const protocol = transport?.protocol ?? providerWireProtocol(provider.apiType);
    const upstreamProtocol = transport?.upstreamProtocol ?? protocol;
    const authMode = transport?.authMode ?? this.defaultAuthMode(provider.apiType);
    const baseUrl = (transport?.baseUrl ?? provider.baseUrl).replace(/\/+$/u, '');
    const revision = transport?.connectionRevision ?? 'provider';
    const credential = this.credentialFingerprint(provider);
    const fingerprint = createHash('sha256').update(JSON.stringify([
      provider.id, connectionId, protocol, upstreamProtocol, authMode, baseUrl, credential, revision,
    ])).digest('hex').slice(0, 32);
    return `v1:${provider.id}:${connectionId}:${fingerprint}`;
  }

  /** 将确定的视觉验证结论（supported/unsupported）持久化写入连接级隔离缓存。 */
  recordVisionVerification(
    selection: ModelSelection,
    input: { support: 'supported' | 'unsupported'; source: 'verified_test' | 'runtime_feedback'; detail: string; verifiedAt?: string },
  ): StoredVisionCapabilityRecord {
    const protocol = selection.transport?.protocol ?? providerWireProtocol(selection.provider.apiType);
    const upstreamProtocol = selection.transport?.upstreamProtocol;
    const baseUrl = selection.transport?.baseUrl ?? selection.provider.baseUrl;
    const record: StoredVisionCapabilityRecord = {
      support: input.support,
      source: input.source,
      verifiedAt: input.verifiedAt ?? new Date().toISOString(),
      protocol,
      ...(upstreamProtocol && upstreamProtocol !== protocol ? { upstreamProtocol } : {}),
      endpoint: endpointLabel(baseUrl),
      detail: input.detail,
    };
    const key = this.visionCacheKeyForSelection(selection);
    this.store.saveModelVisionCapability(key, baseUrl, selection.id, record);
    return record;
  }

  /** 记录供应商在真实调用中反馈的图片输入能力（如 unsupported_vision），按连接级隔离持久化。 */
  markVisionSupport(providerId: string, modelId: string, supported: boolean, selection?: ModelSelection): void {
    if (!providerId || !modelId) return;
    let resolved = selection;
    if (!resolved) {
      try {
        resolved = { id: modelId, provider: this.store.provider(providerId) };
      } catch {
        return;
      }
    }
    this.recordVisionVerification(resolved, {
      support: supported ? 'supported' : 'unsupported',
      source: 'runtime_feedback',
      detail: supported ? '运行时已验证支持图片输入' : '供应商返回不支持图片输入',
    });
  }

  /** 统一解析单个模型是否支持图片输入：有效真实验证结果 > /models 声明 > 官方规格 > 保守型号推断 > unknown。 */
  resolveVisionSupport(selection: ModelSelection): VisionSupportResolution {
    const cacheKey = this.visionCacheKeyForSelection(selection);
    const stored = this.store.modelVisionCapabilities()[cacheKey]?.models[selection.id];
    return resolveModelVisionSupport({
      modelId: selection.id,
      discovered: this.discoveredMetadata(selection),
      provider: { name: selection.provider.name, baseUrl: selection.transport?.baseUrl ?? selection.provider.baseUrl },
      ...(stored ? {
        verified: {
          support: stored.support,
          source: stored.source,
          verifiedAt: stored.verifiedAt,
          detail: stored.detail,
        },
      } : {}),
    });
  }

  resolveUtilityTarget(target: UtilityModelTarget): {
    selection?: ModelSelection;
    availability: UtilityModelAvailability;
    detail: string;
    providerName?: string;
  } {
    let provider: ModelProvider;
    try {
      provider = this.store.provider(target.providerId);
    } catch {
      return { availability: 'provider_missing', detail: '已选辅助模型的供应商已删除，请重新选择' };
    }
    if (!provider.models.includes(target.modelId)) {
      return {
        availability: 'model_missing',
        detail: '已选辅助模型不在该供应商当前模型列表中，请重新选择',
        providerName: provider.name,
      };
    }
    if (target.connectionId) {
      if (!this.sharedUtilityResolver) {
        return {
          availability: 'connection_missing',
          detail: '共享连接不可用，请重新选择辅助模型',
          providerName: provider.name,
        };
      }
      const resolved = this.sharedUtilityResolver(target.connectionId, target.modelId);
      if (resolved.selection
          && resolved.selection.provider.id === target.providerId
          && resolved.selection.id === target.modelId) {
        return {
          selection: resolved.selection,
          availability: 'ready',
          detail: '已绑定共享连接与具体模型',
          providerName: provider.name,
        };
      }
      if (resolved.selection) {
        return {
          availability: 'connection_missing',
          detail: '已选共享连接现在指向其他供应商或模型，请重新选择辅助模型',
          providerName: provider.name,
        };
      }
      return {
        availability: resolved.availability ?? 'connection_missing',
        detail: resolved.detail ?? '共享连接已失效或当前协议不支持辅助模型直连，请重新选择',
        providerName: provider.name,
      };
    }
    if (provider.keyCipher) {
      try {
        this.host.decrypt(provider.keyCipher);
      } catch {
        return {
          availability: 'credential_unreadable',
          detail: '无法读取辅助模型连接的密钥，请在模型服务中重新保存',
          providerName: provider.name,
        };
      }
    } else if (!isLoopbackUrl(provider.baseUrl) && provider.id !== 'magpie-router') {
      return {
        availability: 'credential_missing',
        detail: '辅助模型连接缺少 API Key，请重新配置',
        providerName: provider.name,
      };
    }
    return {
      selection: { id: target.modelId, provider },
      availability: 'ready',
      detail: '已绑定具体供应商与模型',
      providerName: provider.name,
    };
  }

  resolveUtility(): {
    target: UtilityModelTarget | null;
    selection?: ModelSelection;
    availability: UtilityModelAvailability;
    detail: string;
    providerName?: string;
  } {
    const target = this.store.utilityModelSelection();
    if (!target) {
      return {
        target: null,
        availability: 'unconfigured',
        detail: '尚未选择全局辅助模型',
      };
    }
    return { target, ...this.resolveUtilityTarget(target) };
  }

  listDirectUtilityCandidates(): UtilityModelCandidate[] {
    return this.store.providers().flatMap(provider => {
      if (!provider.keyCipher && !isLoopbackUrl(provider.baseUrl) && provider.id !== 'magpie-router') return [];
      return provider.models.map(modelId => {
        const selection = { id: modelId, provider };
        return {
          target: { providerId: provider.id, modelId },
          providerName: provider.name,
          kind: 'provider' as const,
          context: this.resolveContextWindow(selection),
          vision: this.resolveVisionSupport(selection),
        };
      });
    });
  }

  /** 设置页模型上下文窗口完整解析列表（含 providerId::* 星号覆盖项） */
  listContextWindows(): ListModelContextWindowsResult {
    const overrides = this.store.modelContextOverrides();
    const items: ModelContextWindowItem[] = [];
    for (const provider of this.store.providers()) {
      const providerOverrides = overrides[provider.id] ?? {};
      for (const modelId of provider.models) {
        const selection = { id: modelId, provider };
        items.push({
          providerId: provider.id,
          modelId,
          ...this.resolveContextWindow(selection),
          vision: this.resolveVisionSupport(selection),
        });
      }
      if (providerOverrides['*'] !== undefined) {
        items.push({ providerId: provider.id, modelId: '*', ...resolveContextWindowResolution({ modelId: '*', providerDefault: providerOverrides['*'] }) });
      }
    }
    return { items };
  }

  /** 写入或清除（tokens=0 恢复自动解析）单模型上下文窗口手动覆盖，并返回最新解析结果 */
  setContextWindowOverride(providerId: string, modelId: string, tokens: number): ModelContextWindowItem {
    const provider = this.store.provider(providerId);
    if (modelId !== '*' && !provider.models.includes(modelId)) throw new ApiError(40001, '所选供应商未配置该模型');
    this.store.setModelContextOverride(providerId, modelId, tokens);
    const overrides = this.store.modelContextOverrides()[providerId] ?? {};
    return modelId === '*'
      ? { providerId, modelId, ...resolveContextWindowResolution({ modelId: '*', providerDefault: overrides['*'] }) }
      : { providerId, modelId, ...this.resolveContextWindow({ id: modelId, provider }) };
  }

  maxOutputTokens(selection: ModelSelection, protocol?: AgentModelProtocol) {
    const spec = this.resolveContextWindow(selection);
    const resolved = spec.maxOutputTokens ?? resolveDefaultMaxOutputTokens({ ...selection, protocol });
    if (resolved === undefined) return undefined;
    return spec.budgetMode === 'total' ? Math.min(resolved, spec.tokens) : resolved;
  }

  connect({ id, provider, transport }: ModelSelection): LanguageModel {
    if (transport) {
      const baseURL = transport.baseUrl.replace(/\/+$/u, '');
      const apiKey = provider.keyCipher ? this.host.decrypt(provider.keyCipher)
        : isLoopbackUrl(transport.baseUrl) || provider.id === 'magpie-router' ? 'magpie' : undefined;
      if (transport.protocol === 'anthropic-messages') {
        const compatFetch = isMiniMaxHostedDeepSeekFlash({ id, provider, transport })
          ? createMiniMaxDeepSeekFlashFetch()
          : undefined;
        if (transport.authMode === 'bearer') {
          return createAnthropic({ baseURL, authToken: apiKey ?? 'local-no-key', ...(compatFetch ? { fetch: compatFetch } : {}) })(id);
        }
        return createAnthropic({ baseURL, apiKey: apiKey ?? 'local-no-key', ...(compatFetch ? { fetch: compatFetch } : {}) })(id);
      }
      if (transport.protocol === 'openai-responses') {
        if (transport.authMode !== 'bearer') {
          throw new ApiError(40910, '该共享模型连接的协议或认证方式暂不支持润色直连，请配置全局辅助模型或更换兼容连接', 'polish_utility_required');
        }
        return createOpenAI({ baseURL, apiKey: apiKey ?? 'local-no-key' }).responses(id);
      }
      if (transport.protocol === 'openai-chat-completions') {
        if (transport.authMode !== 'bearer') {
          throw new ApiError(40910, '该共享模型连接的协议或认证方式暂不支持润色直连，请配置全局辅助模型或更换兼容连接', 'polish_utility_required');
        }
        return createOpenAICompatible({
          name: 'creaone', baseURL, apiKey, includeUsage: true, metadataExtractor: compatibleMetadata,
        }).chatModel(id);
      }
      throw new ApiError(40910, '该共享模型连接的协议或认证方式暂不支持润色直连，请配置全局辅助模型或更换兼容连接', 'polish_utility_required');
    }

    const baseURL = provider.baseUrl.replace(/\/+$/u, '');
    const apiKey = provider.keyCipher ? this.host.decrypt(provider.keyCipher)
      : isLoopbackUrl(provider.baseUrl) || provider.id === 'magpie-router' ? 'magpie' : undefined;
    // 禁止 SDK 隐式拾取宿主环境中的供应商凭证。
    if (provider.apiType === 'anthropic') {
      const compatFetch = isMiniMaxHostedDeepSeekFlash({ id, provider })
        ? createMiniMaxDeepSeekFlashFetch()
        : undefined;
      return createAnthropic({ baseURL, apiKey: apiKey ?? 'local-no-key', ...(compatFetch ? { fetch: compatFetch } : {}) })(id);
    }
    if (provider.apiType === 'openai') return createOpenAI({ baseURL, apiKey: apiKey ?? 'local-no-key' }).chat(id);
    return createOpenAICompatible({
      name: 'creaone', baseURL, apiKey, includeUsage: true, metadataExtractor: compatibleMetadata,
    }).chatModel(id);
  }

  async discover(input: Input<'modelDiscover'>, signal: AbortSignal) {
    const saved = input.providerId ? this.store.provider(input.providerId) : undefined;
    const baseUrl = input.baseUrl ?? saved?.baseUrl;
    const apiType = input.apiType ?? saved?.apiType;
    if (!baseUrl || !apiType) throw new ApiError(40001, '请填写供应商地址和接口类型');
    let key = input.apiKey;
    if (!key && saved?.keyCipher) {
      if (new URL(baseUrl).origin !== new URL(saved.baseUrl).origin || apiType !== saved.apiType) {
        throw new ApiError(40001, '供应商地址或接口类型已变更，请重新填写密钥');
      }
      try { key = this.host.decrypt(saved.keyCipher); } catch {
        throw new ApiError(40001, '无法读取已保存的密钥，请重新填写');
      }
    }
    // 免密本机地址可以接收空认证头，Magpie 路由使用占位密钥。
    const usePlaceholder = saved?.id === 'magpie-router' || (new URL(baseUrl).port === '3425' && isLoopbackUrl(baseUrl));
    const models = await discoverModelList(baseUrl, apiType, key, signal, usePlaceholder);
    this.rememberContextWindows(baseUrl, apiType, models, { providerId: saved?.id, key });
    return { models: models.map(({
      id, displayName, ownedBy, isRoutingGroup, routingKind, contextWindow, maxInputTokens, maxOutputTokens,
      theoreticalMaxContextWindow, routingCapacityConfidence, metadata,
    }) => ({
      id, displayName, ...(ownedBy && { ownedBy }), ...(isRoutingGroup && { isRoutingGroup }),
      ...(routingKind ? { routingKind } : {}), contextWindow,
      ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(theoreticalMaxContextWindow !== undefined ? { theoreticalMaxContextWindow } : {}),
      ...(routingCapacityConfidence ? { routingCapacityConfidence } : {}),
      ...(typeof metadata?.supportsVision === 'boolean' ? { supportsVision: metadata.supportsVision } : {}),
    })) };
  }

  /** 共享连接按其自身协议、地址、认证和连接版本发现规格，绝不回退到关联供应商地址。 */
  async discoverConnection(input: {
    providerId: string;
    connectionId: string;
    connectionRevision: string;
    protocol: AgentModelProtocol;
    authMode: AgentModelAuthMode;
    baseUrl: string;
  }, signal: AbortSignal) {
    const provider = this.store.provider(input.providerId);
    const key = provider.keyCipher ? this.host.decrypt(provider.keyCipher) : undefined;
    if (!key && !isLoopbackUrl(input.baseUrl)) {
      throw new ApiError(40001, '该连接缺少 API Key，无法读取模型规格');
    }
    const apiType: ApiType = input.protocol === 'anthropic-messages' ? 'anthropic' : 'openai-compatible';
    const models = await discoverModelList(
      input.baseUrl, apiType, key, signal, isLoopbackUrl(input.baseUrl), input.authMode,
    );
    this.rememberContextWindows(input.baseUrl, apiType, models, {
      providerId: provider.id,
      key,
      connectionId: input.connectionId,
      protocol: input.protocol,
      authMode: input.authMode,
      connectionRevision: input.connectionRevision,
    });
    return models;
  }

  /**
   * 用户点选后的模型验真：与正式对话相同的 SDK 链路，分别报告连接可达、流式有效与工具调用有效。
   * 只发固定的测试提示和无副作用的工具定义；失败按类别返回，供应商原始报文与密钥不进入结果。
   */
  async test(providerId: string, modelId: string | undefined, signal: AbortSignal): Promise<ModelCheckReport> {
    const selection = this.select(providerId, modelId);
    const { provider } = selection;
    const outcome = await checkSdkModel(this.connect(selection), signal);
    const secret = provider.keyCipher ? this.host.decrypt(provider.keyCipher) : undefined;
    return modelCheckReport(maskModelCheckSecret(outcome, secret), {
      kind: 'provider', id: provider.id, protocol: providerWireProtocol(provider.apiType), modelId: selection.id,
      endpoint: endpointLabel(provider.baseUrl),
    }, modelCheckClients(sharedHarnessesForProvider(provider)));
  }

  private async testVisionSelection(
    selection: ModelSelection,
    target: ModelCheckTarget,
    signal: AbortSignal,
  ): Promise<VisionCheckReport> {
    const { provider } = selection;
    // 检测开始前冻结连接与凭据身份，避免检测期间更换密钥/地址/协议后把旧结果写入新缓存。
    const initialCacheKey = this.visionCacheKeyForSelection(selection);
    const initialSecret = provider.keyCipher ? this.host.decrypt(provider.keyCipher) : undefined;
    const outcome = await checkSdkVision(this.connect(selection), signal);
    const masked = maskVisionCheckSecret(outcome, initialSecret);

    let latestSelection: ModelSelection | undefined;
    if (selection.transport?.connectionId) {
      const resolved = this.resolveUtilityTarget({
        providerId: provider.id,
        modelId: selection.id,
        connectionId: selection.transport.connectionId,
      });
      if (resolved.selection && resolved.availability === 'ready') {
        latestSelection = resolved.selection;
      }
    } else {
      try {
        latestSelection = this.select(provider.id, selection.id);
      } catch {
        latestSelection = undefined;
      }
    }
    const latestCacheKey = latestSelection ? this.visionCacheKeyForSelection(latestSelection) : null;
    if (latestCacheKey !== initialCacheKey) {
      return buildVisionCheckReport({
        status: 'unknown',
        support: 'unknown',
        message: '检测期间模型连接或密钥配置已变更，旧检测结果已丢弃，请重新检测',
        latencyMs: masked.latencyMs,
      }, target, false);
    }

    let persisted = false;
    if (masked.status === 'supported' || masked.status === 'unsupported') {
      this.recordVisionVerification(latestSelection!, {
        support: masked.status,
        source: 'verified_test',
        detail: masked.message,
      });
      persisted = true;
    }
    return buildVisionCheckReport(masked, target, persisted);
  }

  /**
   * 独立的图片理解能力检测：仅发送程序合成测试图，不读屏幕/本地文件/会话内容。
   * 只有明确判定 supported 或 unsupported 时才持久化写入连接级缓存；
   * 鉴权失败、限流、网络异常、超时等错误绝不写入不支持。
   */
  async testVision(providerId: string, modelId: string | undefined, signal: AbortSignal): Promise<VisionCheckReport> {
    const selection = this.select(providerId, modelId);
    const { provider } = selection;
    return this.testVisionSelection(selection, {
      kind: 'provider',
      id: provider.id,
      protocol: providerWireProtocol(provider.apiType),
      modelId: selection.id,
      endpoint: endpointLabel(provider.baseUrl),
    }, signal);
  }

  /**
   * 按全局辅助模型与 Computer Use 实际使用的直连 selection 执行合成图视觉检测，
   * 确保写入的缓存身份与 resolveUtilityTarget / resolveVisionSupport 读取身份完全一致。
   */
  async testUtilityVision(target: UtilityModelTarget, signal: AbortSignal): Promise<VisionCheckReport> {
    const resolved = this.resolveUtilityTarget(target);
    if (!resolved.selection || resolved.availability !== 'ready') {
      throw new ApiError(40001, resolved.detail);
    }
    const selection = resolved.selection;
    const checkTarget: ModelCheckTarget = target.connectionId && selection.transport
      ? {
        kind: 'agent_connection',
        id: target.connectionId,
        protocol: selection.transport.protocol,
        modelId: selection.id,
        endpoint: endpointLabel(selection.transport.baseUrl),
      }
      : {
        kind: 'provider',
        id: selection.provider.id,
        protocol: providerWireProtocol(selection.provider.apiType),
        modelId: selection.id,
        endpoint: endpointLabel(selection.provider.baseUrl),
      };
    return this.testVisionSelection(selection, checkTarget, signal);
  }
}
