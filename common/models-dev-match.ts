/**
 * models.dev 动态规格库结构规范化与精确匹配纯逻辑。
 *
 * 设计参考：https://github.com/xinghe-labs/pi-model-config（MIT License）
 * 本模块仅包含纯数据解析与安全匹配逻辑，零网络/文件依赖，不将 Pi 插件作为运行时依赖。
 */

import type { ModelPricingRecord } from './model-pricing.ts';

/** 规整后的单个 models.dev 模型条目。 */
export interface ModelsDevCatalogEntry {
  providerKey: string;
  providerName: string;
  id: string;
  name?: string;
  family?: string;
  totalContextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  supportsReasoning?: boolean;
  supportsTools?: boolean;
  supportsStructuredOutput?: boolean;
  supportsVision?: boolean;
  inputModalities?: string[];
  outputModalities?: string[];
  status?: 'alpha' | 'beta' | 'deprecated';
  pricing?: ModelPricingRecord;
}

/** 规整后的 models.dev 厂商节点。 */
export interface ModelsDevProviderBucket {
  id: string;
  name: string;
  apiBaseUrl?: string;
  models: Record<string, ModelsDevCatalogEntry>;
}

/** 落盘缓存的精简规整 catalog 文档。 */
export interface ModelsDevCatalogDocument {
  schemaVersion: 1;
  source: string;
  version: string;
  fetchedAt: string;
  etag?: string;
  providerCount: number;
  modelCount: number;
  providers: Record<string, ModelsDevProviderBucket>;
}

export type ModelsDevMatchConfidence = 'exact_provider' | 'official_alias' | 'unique_cross_provider';

export interface ModelsDevMatchResult {
  entry: ModelsDevCatalogEntry;
  confidence: ModelsDevMatchConfidence;
  matchedProviderKey: string;
  matchedModelId: string;
  /** 是否与当前供应商域名/名称明确对应（非代理/聚合匹配）。 */
  isDirectProviderMatch: boolean;
  detail: string;
}

const MAX_SAFE_TOKENS = 10_000_000;

function positiveSafeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const rounded = Math.trunc(value);
  if (rounded <= 0 || rounded > MAX_SAFE_TOKENS) return undefined;
  return rounded;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  return list.length ? [...new Set(list)] : undefined;
}

/**
 * 将原始 https://models.dev/api.json 解析并校验为精简规整结构。
 * 返回 undefined 表示结构非法或为空目录（禁止覆盖已有有效缓存）。
 */
export function parseModelsDevApiJson(
  raw: unknown,
  meta: { source?: string; fetchedAt?: string; etag?: string; version?: string } = {},
): ModelsDevCatalogDocument | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const root = raw as Record<string, unknown>;
  const providers: Record<string, ModelsDevProviderBucket> = {};
  let providerCount = 0;
  let modelCount = 0;
  const fetchedAt = meta.fetchedAt ?? new Date().toISOString();

  for (const [rawProviderKey, rawProvider] of Object.entries(root)) {
    if (!rawProvider || typeof rawProvider !== 'object' || Array.isArray(rawProvider)) continue;
    const prov = rawProvider as Record<string, unknown>;
    const rawModels = prov.models;
    if (!rawModels || typeof rawModels !== 'object' || Array.isArray(rawModels)) continue;

    const providerKey = rawProviderKey.trim().toLowerCase();
    if (!providerKey) continue;
    const providerName = typeof prov.name === 'string' && prov.name.trim() ? prov.name.trim() : rawProviderKey.trim();
    const apiBaseUrl = typeof prov.api === 'string' && prov.api.trim() ? prov.api.trim() : undefined;
    const models: Record<string, ModelsDevCatalogEntry> = {};

    for (const [rawModelKey, rawModel] of Object.entries(rawModels as Record<string, unknown>)) {
      if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) continue;
      const m = rawModel as Record<string, unknown>;
      const modelId = (typeof m.id === 'string' && m.id.trim() ? m.id.trim() : rawModelKey.trim());
      if (!modelId) continue;

      const limit = (m.limit && typeof m.limit === 'object' && !Array.isArray(m.limit))
        ? m.limit as Record<string, unknown>
        : undefined;
      const modalities = (m.modalities && typeof m.modalities === 'object' && !Array.isArray(m.modalities))
        ? m.modalities as Record<string, unknown>
        : undefined;
      const cost = (m.cost && typeof m.cost === 'object' && !Array.isArray(m.cost))
        ? m.cost as Record<string, unknown>
        : undefined;

      const inputModalities = stringList(modalities?.input);
      const outputModalities = stringList(modalities?.output);
      const supportsVision = inputModalities
        ? inputModalities.includes('image') || inputModalities.includes('vision')
        : undefined;

      let pricing: ModelPricingRecord | undefined;
      if (cost) {
        const inputPerMillion = nonNegativeNumber(cost.input);
        const outputPerMillion = nonNegativeNumber(cost.output);
        const cacheReadPerMillion = nonNegativeNumber(cost.cache_read);
        const cacheWritePerMillion = nonNegativeNumber(cost.cache_write);
        if (
          inputPerMillion !== undefined ||
          outputPerMillion !== undefined ||
          cacheReadPerMillion !== undefined ||
          cacheWritePerMillion !== undefined
        ) {
          const isFree =
            inputPerMillion === 0 &&
            outputPerMillion === 0 &&
            (cacheReadPerMillion === undefined || cacheReadPerMillion === 0) &&
            (cacheWritePerMillion === undefined || cacheWritePerMillion === 0);
          pricing = {
            currency: 'USD',
            billingMode: isFree ? 'free' : 'payg',
            ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
            ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
            ...(cacheReadPerMillion !== undefined ? { cacheReadPerMillion } : {}),
            ...(cacheWritePerMillion !== undefined ? { cacheWritePerMillion } : {}),
            source: 'models_dev',
            verified: false,
            updatedAt: fetchedAt,
            note: `models.dev 参考价（${providerName}，非渠道实际扣费）`,
          };
        }
      }

      const rawStatus = typeof m.status === 'string' ? m.status.trim().toLowerCase() : '';
      const status = rawStatus === 'alpha' || rawStatus === 'beta' || rawStatus === 'deprecated'
        ? rawStatus
        : undefined;

      const entry: ModelsDevCatalogEntry = {
        providerKey,
        providerName,
        id: modelId,
        ...(typeof m.name === 'string' && m.name.trim() ? { name: m.name.trim() } : {}),
        ...(typeof m.family === 'string' && m.family.trim() ? { family: m.family.trim() } : {}),
        ...(positiveSafeInt(limit?.context) !== undefined ? { totalContextWindow: positiveSafeInt(limit?.context) } : {}),
        ...(positiveSafeInt(limit?.input) !== undefined ? { maxInputTokens: positiveSafeInt(limit?.input) } : {}),
        ...(positiveSafeInt(limit?.output) !== undefined ? { maxOutputTokens: positiveSafeInt(limit?.output) } : {}),
        ...(typeof m.reasoning === 'boolean' ? { supportsReasoning: m.reasoning } : {}),
        ...(typeof m.tool_call === 'boolean' ? { supportsTools: m.tool_call } : {}),
        ...(typeof m.structured_output === 'boolean' ? { supportsStructuredOutput: m.structured_output } : {}),
        ...(supportsVision !== undefined ? { supportsVision } : {}),
        ...(inputModalities ? { inputModalities } : {}),
        ...(outputModalities ? { outputModalities } : {}),
        ...(status ? { status } : {}),
        ...(pricing ? { pricing } : {}),
      };

      models[modelId.toLowerCase()] = entry;
      modelCount += 1;
    }

    if (Object.keys(models).length > 0) {
      providers[providerKey] = {
        id: providerKey,
        name: providerName,
        ...(apiBaseUrl ? { apiBaseUrl } : {}),
        models,
      };
      providerCount += 1;
    }
  }

  if (providerCount === 0 || modelCount === 0) return undefined;
  return {
    schemaVersion: 1,
    source: meta.source ?? 'https://models.dev/api.json',
    version: meta.version ?? fetchedAt.slice(0, 10),
    fetchedAt,
    ...(meta.etag ? { etag: meta.etag } : {}),
    providerCount,
    modelCount,
    providers,
  };
}

/** 厂商域名与名称到 models.dev providerKey 的映射表。 */
const PROVIDER_HOST_TO_KEYS: ReadonlyArray<{ hosts: readonly string[]; names: readonly string[]; keys: readonly string[] }> = [
  { hosts: ['api.openai.com', 'openai.com'], names: ['openai'], keys: ['openai'] },
  { hosts: ['api.anthropic.com', 'anthropic.com', 'claude.com'], names: ['anthropic', 'claude'], keys: ['anthropic'] },
  { hosts: ['generativelanguage.googleapis.com', 'aiplatform.googleapis.com'], names: ['google', 'gemini'], keys: ['google'] },
  { hosts: ['api.deepseek.com', 'deepseek.com'], names: ['deepseek'], keys: ['deepseek'] },
  { hosts: ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com', 'aliyun.com'], names: ['alibaba', 'dashscope', 'qwen'], keys: ['alibaba', 'alibaba-cn'] },
  { hosts: ['api.moonshot.cn', 'api.moonshot.ai', 'kimi.ai', 'kimi.com'], names: ['moonshot', 'kimi'], keys: ['moonshotai', 'moonshotai-cn'] },
  { hosts: ['api.minimax.io', 'api.minimaxi.com', 'minimax.io', 'minimaxi.com'], names: ['minimax'], keys: ['minimax', 'minimax-cn'] },
  { hosts: ['api.z.ai', 'open.bigmodel.cn', 'z.ai', 'bigmodel.cn'], names: ['z.ai', 'zhipu', 'glm'], keys: ['zai', 'zhipuai'] },
  { hosts: ['api.xiaomimimo.com', 'mimo.mi.com', 'xiaomimimo.com'], names: ['xiaomi', 'mimo'], keys: ['xiaomi', 'mimo'] },
  { hosts: ['openrouter.ai'], names: ['openrouter'], keys: ['openrouter'] },
  { hosts: ['api.x.ai', 'x.ai'], names: ['xai', 'grok'], keys: ['xai'] },
  { hosts: ['api.mistral.ai', 'mistral.ai'], names: ['mistral'], keys: ['mistral'] },
];

/**
 * 可信官方模型别名（仅限厂商确认指向同一基础模型的别名）。
 * 严禁包含 preview / thinking / exp / beta / 量化 / 代理变体。
 */
const TRUSTED_OFFICIAL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'claude-3-5-sonnet-latest': ['claude-3-5-sonnet-20241022'],
  'claude-3-5-haiku-latest': ['claude-3-5-haiku-20241022'],
  'claude-3-7-sonnet-latest': ['claude-3-7-sonnet-20250219'],
};

/** 判定是否为动态路由/聚合模型 ID（严禁在 models.dev 中猜匹配）。 */
function isAggregateOrDynamicModelId(normalizedId: string): boolean {
  return normalizedId.startsWith('auto/')
    || normalizedId.startsWith('group/')
    || normalizedId === 'openrouter/auto'
    || normalizedId === 'auto';
}

/** 判定是否属于带特殊变体标记的模型 ID（禁止剥离后缀粗暴归并到基础模型）。 */
export function hasSpecialVariantMarker(normalizedId: string): boolean {
  return /(?:^|[-/:])(?:preview|thinking|reasoning|exp|experimental|beta|alpha|ft|fine-?tune|gguf|awq|gptq|fp8|fp4|int4|int8|q[2-8](?:_[a-z0-9]+)?)(?:$|[-/:_])|^ft:/iu.test(normalizedId);
}

/** 识别供应商对应的 models.dev provider key 候选列表。 */
export function inferModelsDevProviderKeys(provider?: {
  id?: string;
  name?: string;
  baseUrl?: string;
  apiType?: string;
}): { keys: string[]; isKnownOfficialHost: boolean } {
  if (!provider) return { keys: [], isKnownOfficialHost: false };
  let host = '';
  try {
    if (provider.baseUrl) host = new URL(provider.baseUrl).hostname.toLowerCase();
  } catch { /* 忽略非法 URL */ }
  const name = (provider.name ?? '').trim().toLowerCase();
  const id = (provider.id ?? '').trim().toLowerCase();
  const keys = new Set<string>();
  let isKnownOfficialHost = false;

  for (const mapping of PROVIDER_HOST_TO_KEYS) {
    const hostHit = Boolean(host && mapping.hosts.some(h => host === h || host.endsWith('.' + h)));
    if (hostHit) {
      isKnownOfficialHost = true;
      for (const k of mapping.keys) keys.add(k);
    }
  }

  // 若域名未命中官方域名，仅在没有明显第三方代理域名时按名称辅助匹配；官方域名标记保持 false。
  if (!isKnownOfficialHost) {
    for (const mapping of PROVIDER_HOST_TO_KEYS) {
      const nameHit = mapping.names.some(n => name.includes(n) || id === n);
      if (nameHit) {
        for (const k of mapping.keys) keys.add(k);
      }
    }
  }

  return { keys: [...keys], isKnownOfficialHost };
}

/** 在同一个 bucket 内先精确匹配、再匹配可信官方别名（不剥离 preview/thinking/量化后缀）。 */
function matchInBucket(
  bucket: ModelsDevProviderBucket,
  normalizedId: string,
): { entry: ModelsDevCatalogEntry; alias: boolean } | undefined {
  const exact = bucket.models[normalizedId];
  if (exact) return { entry: exact, alias: false };
  const aliases = TRUSTED_OFFICIAL_ALIASES[normalizedId];
  if (aliases) {
    for (const aliasId of aliases) {
      const hit = bucket.models[aliasId];
      if (hit) return { entry: hit, alias: true };
    }
  }
  return undefined;
}

/** 检查两个跨厂商候选的规格是否存在冲突；有冲突则拒绝跨厂商猜测匹配。 */
function entriesAreCompatible(a: ModelsDevCatalogEntry, b: ModelsDevCatalogEntry): boolean {
  return a.totalContextWindow === b.totalContextWindow
    && a.maxOutputTokens === b.maxOutputTokens
    && a.supportsVision === b.supportsVision
    && a.supportsReasoning === b.supportsReasoning;
}

/**
 * 在规整后的 models.dev 目录中安全匹配模型规格与参考价。
 *
 * 严格防护：
 * 1. 跳过 auto/*、group/*、openrouter/auto 等动态路由与聚合模型；
 * 2. 禁止将 preview、thinking、量化、专供或代理变体归并到无后缀基础模型；
 * 3. 同名模型在不同厂商规格不同时，不跨厂商错配。
 */
export function matchModelsDevEntry(input: {
  modelId: string;
  provider?: { id?: string; name?: string; baseUrl?: string; apiType?: string };
  catalog: ModelsDevCatalogDocument | undefined;
}): ModelsDevMatchResult | undefined {
  const { catalog } = input;
  if (!catalog) return undefined;
  const normalizedId = (input.modelId ?? '').trim().toLowerCase();
  if (!normalizedId || isAggregateOrDynamicModelId(normalizedId)) return undefined;

  const { keys: providerKeys, isKnownOfficialHost } = inferModelsDevProviderKeys(input.provider);

  // 1. 优先在识别出的厂商范围内做精确 ID 或可信官方别名匹配
  for (const key of providerKeys) {
    const bucket = catalog.providers[key];
    if (!bucket) continue;
    const matched = matchInBucket(bucket, normalizedId);
    if (matched) {
      return {
        entry: matched.entry,
        confidence: matched.alias ? 'official_alias' : 'exact_provider',
        matchedProviderKey: key,
        matchedModelId: matched.entry.id,
        isDirectProviderMatch: isKnownOfficialHost,
        detail: matched.alias
          ? `models.dev 可信官方别名匹配：${bucket.name} / ${matched.entry.id}`
          : `models.dev 厂商精确匹配：${bucket.name} / ${matched.entry.id}`,
      };
    }
  }

  // 若已明确识别到官方/专用厂商域名但该厂商目录下无此模型，拒绝跨厂商误配同名模型（如 DeepSeek vs MiniMax）。
  if (isKnownOfficialHost) return undefined;

  // 含特殊变体标记（preview / thinking / 量化等）的模型禁止跨厂商模糊回退
  if (hasSpecialVariantMarker(normalizedId)) return undefined;

  // 2. 非官方域名且未锁定厂商时，仅当跨厂商精确 ID 匹配唯一或所有命中规格完全一致才返回
  const crossHits: Array<{ key: string; bucket: ModelsDevProviderBucket; entry: ModelsDevCatalogEntry }> = [];
  for (const [key, bucket] of Object.entries(catalog.providers)) {
    // 排除聚合商作为跨厂商参考默认值，避免代理参数污染官方定义
    if (key === 'openrouter') continue;
    const exact = bucket.models[normalizedId];
    if (exact) crossHits.push({ key, bucket, entry: exact });
  }
  if (crossHits.length === 0) return undefined;
  if (crossHits.length > 1) {
    const first = crossHits[0].entry;
    const allConsistent = crossHits.every(hit => entriesAreCompatible(first, hit.entry));
    if (!allConsistent) return undefined;
  }

  const chosen = crossHits[0];
  return {
    entry: chosen.entry,
    confidence: 'unique_cross_provider',
    matchedProviderKey: chosen.key,
    matchedModelId: chosen.entry.id,
    isDirectProviderMatch: false,
    detail: `models.dev 跨厂商精确匹配（参考）：${chosen.bucket.name} / ${chosen.entry.id}`,
  };
}
