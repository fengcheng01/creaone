import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText } from 'ai';
import type { LanguageModel } from 'ai';
import { DEFAULT_CONTEXT_WINDOW, isLoopbackUrl } from '../shared/contract.ts';
import type { ApiType, HostBridge, Input, ModelDiscoverItem, ModelProvider } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';

export function publicProvider({ keyCipher, ...provider }: ModelProvider) {
  return { ...provider, hasApiKey: Boolean(keyCipher), maskedKey: keyCipher ? '••••••••' : '' };
}

interface ModelSelection {
  id: string;
  provider: ModelProvider;
}

type DiscoveredModel = ModelDiscoverItem & { label: string; ownedBy: string; isRoutingGroup: boolean };

function nonEmptyString(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function resolveContextWindow(modelId: string, explicitWindow?: number) {
  const id = modelId.toLowerCase();
  return positiveInteger(explicitWindow)
    ?? (/^group\//u.test(id) ? 1_000_000
      : /^(mimo-|glm-5|auto\/)/u.test(id) ? 256_000
      : /^claude-/u.test(id) ? 200_000
      : DEFAULT_CONTEXT_WINDOW);
}

/** 解析 Anthropic 协议下显式传给 AI SDK 的最大输出 token 上限，避免未知模型回退 4096 截断 */
export function resolveDefaultMaxOutputTokens({
  id, provider,
}: { id: string; provider: Pick<ModelProvider, 'apiType'> }): number | undefined {
  if (provider.apiType !== 'anthropic') return undefined;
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
        models.set(id, { id, label: isSecret(label) ? '' : label, displayName: !displayName || isSecret(displayName) ? id : displayName,
          ownedBy: isSecret(ownedBy) ? '' : ownedBy,
          isRoutingGroup: /^(group|auto)\//u.test(id) || /routing group/iu.test(label), contextWindow });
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

  constructor(store: Store, host: HostBridge) {
    this.store = store;
    this.host = host;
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
    this.contextWindows.set(apiType + ':' + baseUrl.replace(/\/+$/u, ''), windows);
  }

  contextWindow({ id, provider }: ModelSelection) {
    const key = provider.apiType + ':' + provider.baseUrl.replace(/\/+$/u, '');
    return resolveContextWindow(id, this.contextWindows.get(key)?.get(id));
  }

  maxOutputTokens(selection: ModelSelection) {
    return resolveDefaultMaxOutputTokens(selection);
  }

  connect({ id, provider }: ModelSelection): LanguageModel {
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
    return { models: models.map(({ id, displayName, ownedBy, isRoutingGroup, contextWindow }) => ({
      id, displayName, ...(ownedBy && { ownedBy }), ...(isRoutingGroup && { isRoutingGroup }), contextWindow,
    })) };
  }

  async test(providerId: string, modelId: string | undefined, signal: AbortSignal) {
    const selection = this.select(providerId, modelId);
    const start = Date.now();
    try {
      const { text } = await generateText({
        model: this.connect(selection), prompt: '请回复 pong。', maxOutputTokens: 64,
        maxRetries: 0, abortSignal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
      const secret = selection.provider.keyCipher ? this.host.decrypt(selection.provider.keyCipher) : undefined;
      return { ok: Boolean(text.trim()), latencyMs: Date.now() - start,
        replyPreview: (secret ? text.replaceAll(secret, '••••••••') : text).trim().slice(0, 160) };
    } catch {
      throw new ApiError(50001, '模型连通测试失败，请检查地址、模型名称和密钥');
    }
  }
}
