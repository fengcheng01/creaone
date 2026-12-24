import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import { isLoopbackUrl } from '../shared/contract.ts';
import type {
  AgentModelAuthMode, AgentModelProtocol, ApiType, ContextWindowResolution, HostBridge, Input, ListModelContextWindowsResult, ModelCheckReport,
  ModelContextWindowItem, ModelDiscoverItem, ModelProvider, PublicModelProvider, ReasoningLevel,
} from '../shared/contract.ts';
import { resolveContextWindow as resolveContextWindowResolution } from '../shared/context-window.ts';
import {
  normalizeExplicitReasoningLevels, supportedOpenAiReasoningLevels, supportsAnthropicThinkingModel,
} from '../shared/reasoning-capabilities.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import {
  checkSdkModel, endpointLabel, maskModelCheckSecret, modelCheckClients, modelCheckReport, providerWireProtocol,
  sharedHarnessesForProvider,
} from './model-check.ts';

export function publicProvider({ keyCipher, ...provider }: ModelProvider): PublicModelProvider {
  return { ...provider, hasApiKey: Boolean(keyCipher), maskedKey: keyCipher ? '••••••••' : '' };
}

/** 共享模型连接的实际传输参数覆写（严格按用户确认的地址、协议与认证方式直连）。 */
export interface ModelTransportOverride {
  baseUrl: string;
  protocol: AgentModelProtocol;
  authMode: AgentModelAuthMode;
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

type DiscoveredModel = ModelDiscoverItem & { label: string; ownedBy: string; isRoutingGroup: boolean };

function nonEmptyString(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** 单模型上下文窗口数值解析（显式发现值优先，缺失时按型号规则与默认估算） */
export function resolveContextWindow(modelId: string, explicitWindow?: number) {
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

function deepseekCache(value: unknown) {
  const usage = (value as { usage?: { prompt_cache_hit_tokens?: unknown } } | null)?.usage;
  const count = usage?.prompt_cache_hit_tokens;
  return count === 0 ? count : positiveInteger(count);
}

// 兼容接口的标准用量会丢弃 DeepSeek 的旧版缓存字段，从原始块提取。
const compatibleMetadata = {
  async extractMetadata({ parsedBody }: { parsedBody: unknown }) {
    const count = deepseekCache(parsedBody);
    if (count !== undefined) return { deepseek: { promptCacheHitTokens: count } };
  },
  createStreamExtractor() {
    let count: number | undefined;
    return {
      processChunk(chunk: unknown) { count = deepseekCache(chunk) ?? count; },
      buildMetadata() {
        if (count !== undefined) return { deepseek: { promptCacheHitTokens: count } };
      },
    };
  },
};

export async function discoverModelList(baseUrl: string, apiType: ApiType, key: string | undefined, signal: AbortSignal, usePlaceholder = false) {
  const url = new URL(baseUrl.replace(/\/+$/u, '') + '/models');
  const headers = new Headers({ Accept: 'application/json' });
  if (apiType === 'anthropic') {
    headers.set('anthropic-version', '2023-06-01');
    if (key) headers.set('x-api-key', key);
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
        const contextWindow = positiveInteger(entry.context_window) ?? positiveInteger(entry.context_length) ?? positiveInteger(entry.max_input_tokens);
        const maxOutputTokens = positiveInteger(entry.max_output_tokens) ??
          positiveInteger(entry.max_completion_tokens) ?? positiveInteger(entry.max_tokens);
        models.set(id, { id, label: isSecret(label) ? '' : label, displayName: !displayName || isSecret(displayName) ? id : displayName,
          ownedBy: isSecret(ownedBy) ? '' : ownedBy,
          isRoutingGroup: /^(group|auto)\//u.test(id) || /routing group/iu.test(label),
          contextWindow, maxOutputTokens });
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
  private readonly contextWindows = new Map<string, Map<string, number>>();
  private readonly outputLimits = new Map<string, Map<string, number>>();
  private readonly requestLimiter: ProviderRequestLimiter;

  constructor(store: Store, host: HostBridge, requestConcurrency: Partial<ModelRequestConcurrency> = {}) {
    this.store = store;
    this.host = host;
    this.requestLimiter = new ProviderRequestLimiter(requestConcurrency);
  }

  acquireRequestSlot(providerId: string, kind: ModelRequestSlotKind, signal: AbortSignal) {
    return this.requestLimiter.acquire(providerId, kind, signal);
  }

  select(providerId?: string, modelId?: string): ModelSelection {
    const providers = providerId ? [this.store.provider(providerId)] : this.store.providers();
    const provider = modelId
      ? providers.find(item => item.models.includes(modelId))
      : providers.find(item => !item.isUtility || item.isDefault) ?? providers[0];
    if (!provider) {
      if (modelId) throw new ApiError(40001, '所选供应商未配置该模型');
      throw new ApiError(40001, '请先在设置中添加模型');
    }
    return { id: modelId ?? provider.models[0], provider };
  }

  utility(fallback: ModelSelection): ModelSelection {
    const provider = this.store.providers().find(item => item.isUtility);
    return provider ? { id: provider.models[0], provider } : fallback;
  }

  rememberContextWindows(baseUrl: string, apiType: ApiType, models: ModelDiscoverItem[]) {
    const windows = new Map(models.flatMap(({ id, contextWindow }) => contextWindow === undefined ? [] : [[id, contextWindow]]));
    const outputs = new Map(models.flatMap(({ id, maxOutputTokens }) =>
      maxOutputTokens === undefined ? [] : [[id, maxOutputTokens]]));
    const key = apiType + ':' + baseUrl.replace(/\/+$/u, '');
    this.contextWindows.set(key, windows);
    this.outputLimits.set(key, outputs);
    // 发现值落库持久化，重启后仍保留上次 /v1/models 真实上报值。
    this.store.saveDiscoveredContextWindows(
      apiType, baseUrl, Object.fromEntries(windows), Object.fromEntries(outputs));
  }

  private discoveredWindow(provider: ModelProvider, modelId: string) {
    const key = provider.apiType + ':' + provider.baseUrl.replace(/\/+$/u, '');
    return this.contextWindows.get(key)?.get(modelId) ?? this.store.discoveredContextWindows()[key]?.windows[modelId];
  }

  private discoveredOutputLimit(provider: ModelProvider, modelId: string) {
    const key = provider.apiType + ':' + provider.baseUrl.replace(/\/+$/u, '');
    return this.outputLimits.get(key)?.get(modelId) ??
      this.store.discoveredContextWindows()[key]?.outputLimits[modelId];
  }

  /** 统一解析单模型上下文窗口（用户覆盖 > 发现缓存 > 供应商默认 > 内置规则 > 默认估算），携带来源说明 */
  resolveContextWindow({ id, provider }: ModelSelection): ContextWindowResolution {
    const overrides = this.store.modelContextOverrides()[provider.id] ?? {};
    return resolveContextWindowResolution({
      modelId: id, userOverride: overrides[id], providerDefault: overrides['*'], discovered: this.discoveredWindow(provider, id),
    });
  }

  contextWindow(selection: ModelSelection) {
    return this.resolveContextWindow(selection).tokens;
  }

  /** 设置页模型上下文窗口完整解析列表（含 providerId::* 星号覆盖项） */
  listContextWindows(): ListModelContextWindowsResult {
    const overrides = this.store.modelContextOverrides();
    const items: ModelContextWindowItem[] = [];
    for (const provider of this.store.providers()) {
      const providerOverrides = overrides[provider.id] ?? {};
      for (const modelId of provider.models) {
        items.push({ providerId: provider.id, modelId, ...this.resolveContextWindow({ id: modelId, provider }) });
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
    const discovered = this.discoveredOutputLimit(selection.provider, selection.id);
    const resolved = discovered ?? resolveDefaultMaxOutputTokens({ ...selection, protocol });
    return resolved === undefined ? undefined : Math.min(resolved, this.contextWindow(selection));
  }

  connect({ id, provider, transport }: ModelSelection): LanguageModel {
    if (transport) {
      const baseURL = transport.baseUrl.replace(/\/+$/u, '');
      const apiKey = provider.keyCipher ? this.host.decrypt(provider.keyCipher)
        : isLoopbackUrl(transport.baseUrl) || provider.id === 'magpie-router' ? 'magpie' : undefined;
      if (transport.protocol === 'anthropic-messages') {
        if (transport.authMode === 'bearer') {
          return createAnthropic({ baseURL, authToken: apiKey ?? 'local-no-key' })(id);
        }
        return createAnthropic({ baseURL, apiKey: apiKey ?? 'local-no-key' })(id);
      }
      if (transport.protocol === 'openai-responses') {
        if (transport.authMode !== 'bearer') {
          throw new ApiError(40910, '该共享模型连接的协议或认证方式暂不支持润色直连，请配置辅助小模型或更换兼容连接', 'polish_utility_required');
        }
        return createOpenAI({ baseURL, apiKey: apiKey ?? 'local-no-key' }).responses(id);
      }
      if (transport.protocol === 'openai-chat-completions') {
        if (transport.authMode !== 'bearer') {
          throw new ApiError(40910, '该共享模型连接的协议或认证方式暂不支持润色直连，请配置辅助小模型或更换兼容连接', 'polish_utility_required');
        }
        return createOpenAICompatible({
          name: 'creaone', baseURL, apiKey, includeUsage: true, metadataExtractor: compatibleMetadata,
        }).chatModel(id);
      }
      throw new ApiError(40910, '该共享模型连接的协议或认证方式暂不支持润色直连，请配置辅助小模型或更换兼容连接', 'polish_utility_required');
    }

    const baseURL = provider.baseUrl.replace(/\/+$/u, '');
    const apiKey = provider.keyCipher ? this.host.decrypt(provider.keyCipher)
      : isLoopbackUrl(provider.baseUrl) || provider.id === 'magpie-router' ? 'magpie' : undefined;
    // 禁止 SDK 隐式拾取宿主环境中的供应商凭证。
    if (provider.apiType === 'anthropic') return createAnthropic({ baseURL, apiKey: apiKey ?? 'local-no-key' })(id);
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
    this.rememberContextWindows(baseUrl, apiType, models);
    return { models: models.map(({ id, displayName, ownedBy, isRoutingGroup, contextWindow, maxOutputTokens }) => ({
      id, displayName, ...(ownedBy && { ownedBy }), ...(isRoutingGroup && { isRoutingGroup }),
      contextWindow, maxOutputTokens,
    })) };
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
}
