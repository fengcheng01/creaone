import { normalizeExplicitReasoningLevels, type ExplicitReasoningLevelValue } from './reasoning-capabilities.ts';
import { parseProviderPricingMetadata, type RawProviderPricingMetadata } from './model-pricing.ts';
import type { ModelsDevCatalogEntry, ModelsDevMatchResult } from './models-dev-match.ts';

export const MAX_CONTEXT_WINDOW_TOKENS = 10_000_000;
export const FALLBACK_CONTEXT_WINDOW = 128_000;
export const MODEL_SPEC_LIBRARY_VERSION = '2026.12.27.1';
export const OFFICIAL_MODEL_SPECS_VERIFIED_AT = '2026-12-27';

export type ContextWindowSource = 'user' | 'discovered' | 'provider' | 'official' | 'models_dev' | 'fallback';
export type ContextBudgetMode = 'total' | 'input';
export type RoutingCapacityConfidence = 'verified' | 'member-minimum' | 'gateway-unverified';

/** 统一模型规格记录身份：稳定绑定供应商/连接 ID 与原始模型 ID，而非单独模型名。 */
export interface ModelSpecIdentity {
  providerId: string;
  connectionId?: string;
  modelId: string;
}

/** 统一字段级解析来源（严格按优先级从高到低排列）。 */
export type ModelSpecFieldSource =
  | 'user_locked'
  | 'verified_runtime'
  | 'provider_api'
  | 'official_spec'
  | 'models_dev'
  | 'provider_default'
  | 'fallback';

/** 字段置信度。 */
export type ModelSpecConfidence = 'verified' | 'high' | 'medium' | 'low' | 'unknown';

/** 单个能力/规格字段的统一解析结果（保留来源、更新时间、置信度、锁定与冲突）。 */
export interface FieldResolution<T> {
  value: T | undefined;
  source: ModelSpecFieldSource;
  updatedAt?: string;
  confidence: ModelSpecConfidence;
  stale?: boolean;
  locked?: boolean;
  detail?: string;
  conflict?: {
    value: T;
    source: ModelSpecFieldSource;
    detail?: string;
  };
}

/** 动态路由组成员能力差异摘要。 */
export interface RoutingMemberCapabilities {
  visionConsistent?: boolean;
  visionMixed?: boolean;
  reasoningMixed?: boolean;
  toolsMixed?: boolean;
  summary?: string;
}

/** 单模型用户手动覆盖与锁定配置。 */
export interface ModelSpecOverrideRecord {
  totalContextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  supportsTools?: boolean;
  supportsStructuredOutput?: boolean;
  supportsReasoning?: boolean;
  reasoningLevels?: ExplicitReasoningLevelValue[];
  /** 已明确锁定的字段集合（同步刷新不得覆盖）。 */
  lockedFields?: string[];
  updatedAt?: string;
}

/** 统一模型能力解析结果。 */
export interface UnifiedModelCapabilities {
  identity: ModelSpecIdentity;
  totalContextWindow: FieldResolution<number>;
  maxInputTokens: FieldResolution<number>;
  maxOutputTokens: FieldResolution<number>;
  /** 真实有效输入上限（严格区分总窗口与纯输入限额，避免重复扣除输出预留）。 */
  effectiveInputLimit: number;
  budgetMode: ContextBudgetMode;
  reasoning: FieldResolution<{ supported: boolean; levels: ExplicitReasoningLevelValue[] }>;
  inputModalities: FieldResolution<string[]>;
  vision: VisionSupportResolution & {
    locked?: boolean;
    conflict?: { support: 'supported' | 'unsupported'; source: ModelSpecFieldSource };
  };
  supportsTools: FieldResolution<boolean>;
  supportsStructuredOutput: FieldResolution<boolean>;
  routingKind?: 'model' | 'auto' | 'group';
  routingCapacityConfidence?: RoutingCapacityConfidence;
  routingMemberCount?: number;
  routingMemberCapabilities?: RoutingMemberCapabilities;
  contextResolution: ContextWindowResolution;
}

export interface ModelConnectionMetadata {
  totalContextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  theoreticalMaxContextWindow?: number;
  routingKind?: 'model' | 'auto' | 'group';
  routingCapacityConfidence?: RoutingCapacityConfidence;
  routingMemberCount?: number;
  routingMemberCapabilities?: RoutingMemberCapabilities;
  /** /models 接口直接声明的图片输入/视觉支持情况。 */
  supportsVision?: boolean;
  inputModalities?: string[];
  outputModalities?: string[];
  supportsTools?: boolean;
  supportsStructuredOutput?: boolean;
  supportsReasoning?: boolean;
  supportedReasoningLevels?: ExplicitReasoningLevelValue[];
  /** 渠道 /models 接口直接返回的原始报价元数据。 */
  providerPricing?: RawProviderPricingMetadata;
}

export interface OfficialModelSpec {
  id: string;
  provider: string;
  totalContextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  /** 官方文档明确标注是否支持图片输入。 */
  supportsVision?: boolean;
  sourceUrl: string;
  verifiedAt: string;
}

export interface ContextWindowResolution {
  tokens: number;
  source: ContextWindowSource;
  detail: string;
  budgetMode?: ContextBudgetMode;
  totalContextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  theoreticalMaxContextWindow?: number;
  effectiveInputLimit?: number;
  estimated?: boolean;
  updatedAt?: string;
  routingCapacityConfidence?: RoutingCapacityConfidence;
  conflict?: { tokens: number; source: Exclude<ContextWindowSource, 'user'> };
}

export interface ResolveContextWindowInput {
  modelId: string;
  userOverride?: number;
  userMaxInputTokens?: number;
  userMaxOutputTokens?: number;
  providerDefault?: number;
  discovered?: number | ModelConnectionMetadata;
  defaultMaxOutputTokens?: number;
  provider?: { name?: string; baseUrl?: string };
  /** models.dev 目录匹配到的参考条目（优先级低于官方静态规格、高于兜底）。 */
  modelsDevEntry?: ModelsDevCatalogEntry;
  /** models.dev 目录更新时间。 */
  modelsDevUpdatedAt?: string;
}

type OfficialSpecSeed = Omit<OfficialModelSpec, 'id' | 'verifiedAt'> & { ids: readonly string[] };

const modelSpecSeeds: readonly OfficialSpecSeed[] = [
  {
    ids: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
    provider: 'OpenAI', totalContextWindow: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000, supportsVision: true,
    sourceUrl: 'https://developers.openai.com/api/docs/models.md',
  },
  {
    ids: ['gpt-5.4'],
    provider: 'OpenAI', totalContextWindow: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000, supportsVision: true,
    sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.4.md',
  },
  {
    ids: ['gpt-5.4-mini'],
    provider: 'OpenAI', totalContextWindow: 400_000, maxInputTokens: 272_000, maxOutputTokens: 128_000, supportsVision: true,
    sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.4-mini.md',
  },
  {
    ids: ['gpt-5.2'],
    provider: 'OpenAI', totalContextWindow: 400_000, maxInputTokens: 272_000, maxOutputTokens: 128_000, supportsVision: true,
    sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-5.2.md',
  },
  {
    ids: ['gpt-4.1', 'gpt-4.1-mini'],
    provider: 'OpenAI', totalContextWindow: 1_047_576, maxOutputTokens: 32_768, supportsVision: true,
    sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-4.1.md',
  },
  {
    ids: ['gpt-4o', 'gpt-4o-mini'],
    provider: 'OpenAI', totalContextWindow: 128_000, maxOutputTokens: 16_384, supportsVision: true,
    sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-4o.md',
  },
  {
    ids: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'],
    provider: 'Anthropic', totalContextWindow: 1_000_000, maxOutputTokens: 128_000, supportsVision: true,
    sourceUrl: 'https://platform.claude.com/docs/en/models/overview',
  },
  {
    ids: ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-5'],
    provider: 'Anthropic', totalContextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true,
    sourceUrl: 'https://platform.claude.com/docs/en/about-claude/models/overview',
  },
  {
    ids: ['claude-3-5-haiku-latest', 'claude-3-5-sonnet-latest'],
    provider: 'Anthropic', totalContextWindow: 200_000, maxOutputTokens: 8_192,
    sourceUrl: 'https://platform.claude.com/docs/en/about-claude/models/overview',
  },
  {
    ids: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
    provider: 'Xiaomi', totalContextWindow: 1_048_576, maxOutputTokens: 131_072, supportsVision: true,
    sourceUrl: 'https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/multimodal-understanding/image-understanding',
  },
  {
    ids: ['minimax-m4', 'minimax-m4-highspeed'],
    provider: 'MiniMax', totalContextWindow: 1_000_000, maxOutputTokens: 262_144, supportsVision: true,
    sourceUrl: 'https://platform.minimax.io/docs/guides/text-models-matrix.md',
  },
  {
    ids: ['minimax-m3.1-flash'],
    provider: 'MiniMax', totalContextWindow: 1_000_000, maxOutputTokens: 524_288, supportsVision: true,
    sourceUrl: 'https://platform.minimax.io/docs/guides/text-models-matrix.md',
  },
  {
    ids: ['minimax-m3'],
    provider: 'MiniMax', totalContextWindow: 1_000_000, maxOutputTokens: 524_288, supportsVision: true,
    sourceUrl: 'https://platform.minimax.io/docs/guides/text-models-matrix.md',
  },
  {
    ids: ['deepseek-flash'],
    provider: 'DeepSeek', totalContextWindow: 1_048_576, maxOutputTokens: 393_216, supportsVision: true,
    sourceUrl: 'https://api-docs.deepseek.com/api/list-models.md',
  },
  {
    ids: ['deepseek-v4-pro'],
    provider: 'DeepSeek', totalContextWindow: 1_048_576, maxOutputTokens: 393_216, supportsVision: false,
    sourceUrl: 'https://api-docs.deepseek.com/api/list-models.md',
  },
  {
    ids: ['deepseek-flash'],
    provider: 'MiniMax', totalContextWindow: 1_000_000, supportsVision: true,
    sourceUrl: 'https://platform.minimax.io/docs/guides/text-models-matrix.md',
  },
  {
    ids: ['glm-5'],
    provider: 'Z.AI', totalContextWindow: 204_800, maxInputTokens: 204_800, maxOutputTokens: 131_072, supportsVision: false,
    sourceUrl: 'https://docs.z.ai/guides/llm/glm-5',
  },
  {
    ids: ['qwen3.5-27b'],
    provider: 'Alibaba Cloud', totalContextWindow: 262_144, maxInputTokens: 260_096, maxOutputTokens: 65_536, supportsVision: true,
    sourceUrl: 'https://help.aliyun.com/en/model-studio/qwen3-5-27b',
  },
  {
    ids: ['qwen3.5-flash'],
    provider: 'Alibaba Cloud', totalContextWindow: 1_000_000, maxInputTokens: 991_808, maxOutputTokens: 65_536, supportsVision: true,
    sourceUrl: 'https://help.aliyun.com/en/model-studio/qwen3-5-flash',
  },
  {
    ids: ['qwen3.5-plus'],
    provider: 'Alibaba Cloud', totalContextWindow: 1_000_000, maxInputTokens: 991_808, maxOutputTokens: 65_536, supportsVision: true,
    sourceUrl: 'https://help.aliyun.com/en/model-studio/qwen3-5-plus',
  },
  {
    ids: ['qwen-max'],
    provider: 'Alibaba Cloud', totalContextWindow: 32_768, maxInputTokens: 30_720, maxOutputTokens: 8_192, supportsVision: false,
    sourceUrl: 'https://help.aliyun.com/en/model-studio/qwen-max',
  },
  {
    ids: ['kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'],
    provider: 'Moonshot AI', totalContextWindow: 1_048_576, supportsVision: true,
    sourceUrl: 'https://platform.kimi.ai/docs/pricing/chat',
  },
];

const officialSpecCandidates: OfficialModelSpec[] = modelSpecSeeds.flatMap(seed => seed.ids.map(id => ({
    id,
    provider: seed.provider,
    ...(seed.totalContextWindow !== undefined ? { totalContextWindow: seed.totalContextWindow } : {}),
    ...(seed.maxInputTokens !== undefined ? { maxInputTokens: seed.maxInputTokens } : {}),
    ...(seed.maxOutputTokens !== undefined ? { maxOutputTokens: seed.maxOutputTokens } : {}),
    ...(seed.supportsVision !== undefined ? { supportsVision: seed.supportsVision } : (
      id === 'claude-3-5-sonnet-latest' ? { supportsVision: true }
        : id === 'claude-3-5-haiku-latest' ? { supportsVision: false }
          : {}
    )),
    sourceUrl: seed.sourceUrl,
    verifiedAt: OFFICIAL_MODEL_SPECS_VERIFIED_AT,
  } satisfies OfficialModelSpec)));

const officialSpecsById = new Map<string, OfficialModelSpec[]>();
for (const spec of officialSpecCandidates) {
  const key = spec.id.toLowerCase();
  const list = officialSpecsById.get(key) ?? [];
  list.push(spec);
  officialSpecsById.set(key, list);
}

export const OFFICIAL_MODEL_SPECS: ReadonlyMap<string, OfficialModelSpec> = new Map(
  [...officialSpecsById].map(([id, specs]) => [id, specs[0]]),
);

const providerHostFragments: Record<string, readonly string[]> = {
  'minimax': ['minimax.io', 'minimaxi.com'],
  'deepseek': ['deepseek.com'],
  'openai': ['openai.com'],
  'anthropic': ['anthropic.com', 'claude.com'],
  'xiaomi': ['mi.com', 'xiaomimimo.com'],
  'alibaba cloud': ['aliyun.com', 'dashscope'],
  'moonshot ai': ['moonshot.cn', 'kimi.ai', 'kimi.com'],
  'z.ai': ['z.ai', 'bigmodel.cn'],
};

function officialSpecFor(modelId: string, provider?: { name?: string; baseUrl?: string }) {
  const candidates = officialSpecsById.get(modelId);
  if (!candidates?.length) return undefined;
  if (!provider) return candidates.length === 1 ? candidates[0] : undefined;
  let host = '';
  try { host = new URL(provider.baseUrl ?? '').hostname.toLowerCase(); } catch { /* 非法地址按名称匹配 */ }
  const name = (provider.name ?? '').toLowerCase();
  const matched = candidates.find(spec => {
    const knownName = spec.provider.toLowerCase();
    if (name.includes(knownName)) return true;
    const fragments = providerHostFragments[knownName] ?? [];
    return fragments.some(fragment => host.includes(fragment));
  });
  return matched ?? (candidates.length === 1 ? candidates[0] : undefined);
}

export function normalizeContextWindowTokens(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  if (value > MAX_CONTEXT_WINDOW_TOKENS) return undefined;
  return value;
}

function finitePositiveInteger(value: unknown): number | undefined {
  return normalizeContextWindowTokens(value);
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** 解析明确带单位（k/m）或千分位分隔的 Token 计数字符串；裸数字字符串与非法值仍返回 undefined。 */
export function normalizeTokenUnitString(value: unknown): number | undefined {
  if (typeof value === 'number') return normalizeContextWindowTokens(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // 千分位格式如 "200,000"
  if (/^\d{1,3}(?:,\d{3})+$/u.test(trimmed)) {
    return normalizeContextWindowTokens(Number(trimmed.replace(/,/gu, '')));
  }
  // 显式单位如 "128k" / "128K" / "1M" / "1.5m"
  const unitMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*([km])$/iu);
  if (!unitMatch) return undefined;
  const numeric = Number(unitMatch[1]);
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  const multiplier = unitMatch[2].toLowerCase() === 'm' ? 1_000_000 : 1_024;
  return normalizeContextWindowTokens(Math.round(numeric * multiplier));
}

function firstPositive(records: readonly Record<string, unknown>[], keys: readonly string[]) {
  for (const record of records) {
    for (const key of keys) {
      const raw = record[key];
      const value = finitePositiveInteger(raw);
      if (value !== undefined) return value;
      // 仅对明确带有 k/m 单位或千分位的字符串进行规范化，不接受裸数字字符串以防误吞异常字段。
      if (typeof raw === 'string' && /[km,]$/iu.test(raw.trim()) || (typeof raw === 'string' && /^\d{1,3}(?:,\d{3})+$/u.test(raw.trim()))) {
        const parsedUnit = normalizeTokenUnitString(raw);
        if (parsedUnit !== undefined) return parsedUnit;
      }
    }
  }
  return undefined;
}

/** 总窗口模式下为输出预留空间；输入限额模式已经是纯输入预算，不得再次扣除输出。 */
export function inputCapacityForTotalWindow(totalWindow: number, maxOutputTokens?: number) {
  const normalized = normalizeContextWindowTokens(totalWindow);
  if (normalized === undefined) return 0;
  const reserve = Math.min(
    normalizeContextWindowTokens(maxOutputTokens) ?? 8_192,
    Math.max(256, Math.floor(normalized * 0.2)),
  );
  return Math.max(1, normalized - reserve);
}

function metadataContainers(raw: Record<string, unknown>): Record<string, unknown>[] {
  const nested = ['limits', 'limit', 'metadata', 'model_info', 'modelInfo', 'capabilities', 'capability', 'top_provider', 'details']
    .map(key => objectRecord(raw[key]))
    .filter((item): item is Record<string, unknown> => Boolean(item));
  return [raw, ...nested];
}

function parseStringArrayField(containers: readonly Record<string, unknown>[], keys: readonly string[]): string[] | undefined {
  for (const container of containers) {
    for (const key of keys) {
      const value = container[key];
      if (!Array.isArray(value)) continue;
      const list = value
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim().toLowerCase())
        .filter(Boolean);
      if (list.length > 0) return [...new Set(list)];
    }
  }
  return undefined;
}

function parseBooleanField(containers: readonly Record<string, unknown>[], keys: readonly string[]): boolean | undefined {
  for (const container of containers) {
    for (const key of keys) {
      const value = container[key];
      if (typeof value === 'boolean') return value;
    }
  }
  return undefined;
}

function parseDiscoveredModalities(raw: Record<string, unknown>, containers: readonly Record<string, unknown>[]) {
  let inputModalities = parseStringArrayField(containers, ['input_modalities', 'inputModalities']);
  let outputModalities = parseStringArrayField(containers, ['output_modalities', 'outputModalities']);
  const modalities = objectRecord(raw.modalities);
  if (!inputModalities && modalities && Array.isArray(modalities.input)) {
    const normalized = modalities.input.filter((item): item is string => typeof item === 'string').map(item => item.trim().toLowerCase()).filter(Boolean);
    if (normalized.length > 0) inputModalities = [...new Set(normalized)];
  }
  if (!outputModalities && modalities && Array.isArray(modalities.output)) {
    const normalized = modalities.output.filter((item): item is string => typeof item === 'string').map(item => item.trim().toLowerCase()).filter(Boolean);
    if (normalized.length > 0) outputModalities = [...new Set(normalized)];
  }
  const architecture = objectRecord(raw.architecture);
  if (architecture && typeof architecture.modality === 'string' && architecture.modality.includes('->')) {
    const [inPart, outPart] = architecture.modality.split('->');
    if (!inputModalities) {
      const parsed = inPart.split('+').map(item => item.trim().toLowerCase()).filter(Boolean);
      if (parsed.length > 0) inputModalities = [...new Set(parsed)];
    }
    if (!outputModalities && outPart) {
      const parsed = outPart.split('+').map(item => item.trim().toLowerCase()).filter(Boolean);
      if (parsed.length > 0) outputModalities = [...new Set(parsed)];
    }
  }
  // Ollama /api/show capabilities 字符串数组（如 ["completion", "vision", "tools", "thinking"]）
  const rawCaps = raw.capabilities;
  const ollamaCaps = Array.isArray(rawCaps)
    ? rawCaps.filter((item): item is string => typeof item === 'string').map(item => item.trim().toLowerCase())
    : undefined;
  return { inputModalities, outputModalities, ollamaCaps };
}

function summarizeRoutingMemberCapabilities(parsedMembers: readonly ModelConnectionMetadata[]): RoutingMemberCapabilities | undefined {
  if (!parsedMembers.length) return undefined;
  const visionValues = parsedMembers.map(m => m.supportsVision);
  const allVisionKnown = visionValues.every((v): v is boolean => typeof v === 'boolean');
  const someVisionTrue = visionValues.some(v => v === true);
  const someVisionFalse = visionValues.some(v => v === false);
  const visionMixed = someVisionTrue && someVisionFalse;
  const visionConsistent = allVisionKnown && !visionMixed;

  const reasoningValues = parsedMembers.map(m => m.supportsReasoning);
  const reasoningMixed = reasoningValues.some(v => v === true) && reasoningValues.some(v => v === false);

  const toolsValues = parsedMembers.map(m => m.supportsTools);
  const toolsMixed = toolsValues.some(v => v === true) && toolsValues.some(v => v === false);

  const parts: string[] = [];
  if (visionMixed) parts.push('视觉能力不一致');
  else if (!allVisionKnown) parts.push('部分成员视觉未声明');
  if (reasoningMixed) parts.push('推理能力不一致');
  if (toolsMixed) parts.push('工具调用不一致');

  return {
    visionConsistent,
    visionMixed,
    reasoningMixed,
    toolsMixed,
    ...(parts.length ? { summary: parts.join('、') } : {}),
  };
}

function routingKindFor(id: string, raw: Record<string, unknown>): 'model' | 'auto' | 'group' | undefined {
  if (id.startsWith('group/')) return 'group';
  if (id.startsWith('auto/')) return 'auto';
  const value = raw.routing_kind ?? raw.routingKind ?? raw.kind;
  if (typeof value === 'string' && ['model', 'auto', 'group', 'routing_group', 'auto_route'].includes(value)) {
    return value === 'auto' || value === 'auto_route' ? 'auto' : value === 'model' ? 'model' : 'group';
  }
  return undefined;
}

function explicitRoutingGuarantee(raw: Record<string, unknown>) {
  const routing = objectRecord(raw.routing);
  const candidates = [raw, ...(routing ? [routing] : [])];
  return candidates.some(record => {
    const values = [
      record.routing_context_guaranteed,
      record.routingCapacityGuaranteed,
      record.capacity_guaranteed,
      record.selects_by_request_length,
    ];
    return values.some(value => value === true || value === 1 || value === 'true');
  });
}

function routingMembers(raw: Record<string, unknown>): Record<string, unknown>[] | undefined {
  const routing = objectRecord(raw.routing);
  const candidate = raw.members ?? raw.routing_members ?? routing?.members;
  if (!Array.isArray(candidate)) return undefined;
  const members = candidate
    .map(objectRecord)
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .filter(item => item.failover_eligible !== false && item.eligible !== false && item.enabled !== false);
  return members.length ? members : undefined;
}

function metadataInputCapacity(metadata: ModelConnectionMetadata) {
  if (metadata.totalContextWindow !== undefined) {
    const totalInput = inputCapacityForTotalWindow(metadata.totalContextWindow, metadata.maxOutputTokens);
    return metadata.maxInputTokens !== undefined ? Math.min(totalInput, metadata.maxInputTokens) : totalInput;
  }
  return metadata.maxInputTokens;
}

export function parseDiscoveredModelMetadata(value: unknown): ModelConnectionMetadata {
  const raw = objectRecord(value);
  if (!raw) return {};
  const containers = metadataContainers(raw);
  const totalContextWindow = firstPositive(containers, [
    'context_window', 'contextWindow', 'context_length', 'contextLength', 'context_size', 'contextSize',
    'input_context_window', 'inputContextWindow',
  ]);
  const maxInputTokens = firstPositive(containers, [
    'max_input_tokens', 'maxInputTokens', 'max_input_length', 'maxInputLength', 'input_token_limit', 'inputTokenLimit',
  ]);
  const maxOutputTokens = firstPositive(containers, [
    'max_output_tokens', 'maxOutputTokens', 'max_completion_tokens', 'maxCompletionTokens',
    'output_token_limit', 'outputTokenLimit', 'max_tokens', 'maxTokens',
  ]);
  const theoreticalMaxContextWindow = firstPositive(containers, [
    'max_context_window', 'maxContextWindow', 'theoretical_context_window', 'theoreticalContextWindow',
    'extended_context_window', 'extendedContextWindow',
  ]);
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const routingKind = routingKindFor(id, raw);
  const sanitizedTotal = totalContextWindow;
  const sanitizedInput = maxInputTokens !== undefined && sanitizedTotal !== undefined
    ? Math.min(maxInputTokens, sanitizedTotal) : maxInputTokens;
  const sanitizedOutput = maxOutputTokens !== undefined && sanitizedTotal !== undefined
    ? Math.min(maxOutputTokens, sanitizedTotal) : maxOutputTokens;
  const sanitizedTheoretical = theoreticalMaxContextWindow !== undefined && sanitizedTotal !== undefined &&
      theoreticalMaxContextWindow < sanitizedTotal
    ? undefined : theoreticalMaxContextWindow;
  const supportsVision = parseDiscoveredVisionSupport(raw, containers);
  const { inputModalities, outputModalities, ollamaCaps } = parseDiscoveredModalities(raw, containers);
  const supportedParams = parseStringArrayField(containers, ['supported_parameters', 'supportedParameters']);
  const supportsTools = parseBooleanField(containers, ['supports_tools', 'supportsTools', 'tool_call', 'toolCall', 'function_calling', 'functionCalling'])
    ?? (ollamaCaps ? ollamaCaps.includes('tools') : undefined)
    ?? (supportedParams ? supportedParams.includes('tools') || supportedParams.includes('tool_choice') : undefined);
  const supportsStructuredOutput = parseBooleanField(containers, ['supports_structured_output', 'supportsStructuredOutput', 'structured_output', 'structuredOutput'])
    ?? (supportedParams ? supportedParams.includes('structured_outputs') || supportedParams.includes('response_format') : undefined);
  const supportsReasoning = parseBooleanField(containers, ['supports_reasoning', 'supportsReasoning', 'reasoning', 'thinking'])
    ?? (ollamaCaps ? (ollamaCaps.includes('thinking') || ollamaCaps.includes('reasoning')) : undefined)
    ?? (supportedParams ? supportedParams.includes('reasoning') || supportedParams.includes('include_reasoning') : undefined);
  const rawLevels = parseStringArrayField(containers, ['supported_reasoning_levels', 'supportedReasoningLevels', 'reasoning_levels', 'reasoningLevels']);
  const supportedReasoningLevels = rawLevels ? normalizeExplicitReasoningLevels(rawLevels) : undefined;
  const providerPricing = parseProviderPricingMetadata(raw);

  // Ollama 等以 capabilities 数组声明 vision 时补充 supportsVision
  const resolvedVision = supportsVision ?? (ollamaCaps ? ollamaCaps.includes('vision') : undefined);

  const metadata: ModelConnectionMetadata = {
    ...(sanitizedTotal !== undefined ? { totalContextWindow: sanitizedTotal } : {}),
    ...(sanitizedInput !== undefined ? { maxInputTokens: sanitizedInput } : {}),
    ...(sanitizedOutput !== undefined ? { maxOutputTokens: sanitizedOutput } : {}),
    ...(sanitizedTheoretical !== undefined ? { theoreticalMaxContextWindow: sanitizedTheoretical } : {}),
    ...(routingKind ? { routingKind } : {}),
    ...(resolvedVision !== undefined ? { supportsVision: resolvedVision } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    ...(supportsTools !== undefined ? { supportsTools } : {}),
    ...(supportsStructuredOutput !== undefined ? { supportsStructuredOutput } : {}),
    ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
    ...(supportedReasoningLevels?.length ? { supportedReasoningLevels } : {}),
    ...(providerPricing ? { providerPricing } : {}),
  };
  if (routingKind !== 'model' && routingKind !== undefined) {
    const members = routingMembers(raw);
    const guaranteed = explicitRoutingGuarantee(raw);
    const parsedMembers = members ? members.map(member => parseDiscoveredModelMetadata(member)) : undefined;
    if (parsedMembers) {
      const memberCaps = summarizeRoutingMemberCapabilities(parsedMembers);
      if (memberCaps) metadata.routingMemberCapabilities = memberCaps;
      // 仅当全部成员都明确支持视觉/推理/工具时才保守声明为支持；任一不支持则记为 false；有未知则保持 undefined。
      if (metadata.supportsVision === undefined) {
        if (parsedMembers.every(m => m.supportsVision === true)) metadata.supportsVision = true;
        else if (parsedMembers.some(m => m.supportsVision === false)) metadata.supportsVision = false;
      }
      if (metadata.supportsTools === undefined) {
        if (parsedMembers.every(m => m.supportsTools === true)) metadata.supportsTools = true;
        else if (parsedMembers.some(m => m.supportsTools === false)) metadata.supportsTools = false;
      }
      if (metadata.supportsReasoning === undefined) {
        if (parsedMembers.every(m => m.supportsReasoning === true)) metadata.supportsReasoning = true;
        else if (parsedMembers.some(m => m.supportsReasoning === false)) metadata.supportsReasoning = false;
      }
    }
    if (guaranteed) {
      metadata.routingCapacityConfidence = 'verified';
    } else if (parsedMembers) {
      const memberInputs = parsedMembers.map(metadataInputCapacity);
      const allMembersKnown = memberInputs.every((item): item is number => item !== undefined);
      if (allMembersKnown && memberInputs.length) {
        const gatewayInput = metadataInputCapacity(metadata);
        const memberMinimum = Math.min(...memberInputs, gatewayInput ?? Number.POSITIVE_INFINITY);
        metadata.totalContextWindow = undefined;
        metadata.maxInputTokens = memberMinimum;
        metadata.routingCapacityConfidence = 'member-minimum';
        metadata.routingMemberCount = memberInputs.length;
      } else {
        // 任一成员容量缺失时无法证明最小值安全；保留网关声明并标记未独立验证。
        metadata.routingCapacityConfidence = 'gateway-unverified';
      }
    } else {
      metadata.routingCapacityConfidence = 'gateway-unverified';
    }
  }
  return metadata;
}

function metadataFromInput(value: ResolveContextWindowInput['discovered']): ModelConnectionMetadata {
  if (typeof value === 'number') {
    const totalContextWindow = normalizeContextWindowTokens(value);
    return totalContextWindow === undefined ? {} : { totalContextWindow };
  }
  if (!value || typeof value !== 'object') return {};
  const totalContextWindow = normalizeContextWindowTokens(value.totalContextWindow);
  let maxInputTokens = normalizeContextWindowTokens(value.maxInputTokens);
  let maxOutputTokens = normalizeContextWindowTokens(value.maxOutputTokens);
  let theoreticalMaxContextWindow = normalizeContextWindowTokens(value.theoreticalMaxContextWindow);
  if (totalContextWindow !== undefined) {
    if (maxInputTokens !== undefined) maxInputTokens = Math.min(maxInputTokens, totalContextWindow);
    if (maxOutputTokens !== undefined) maxOutputTokens = Math.min(maxOutputTokens, totalContextWindow);
    if (theoreticalMaxContextWindow !== undefined && theoreticalMaxContextWindow < totalContextWindow) {
      theoreticalMaxContextWindow = undefined;
    }
  }
  const normalized: ModelConnectionMetadata = {
    ...(totalContextWindow !== undefined ? { totalContextWindow } : {}),
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(theoreticalMaxContextWindow !== undefined ? { theoreticalMaxContextWindow } : {}),
  };
  if (value.routingKind) normalized.routingKind = value.routingKind;
  if (value.routingCapacityConfidence) normalized.routingCapacityConfidence = value.routingCapacityConfidence;
  if (value.routingMemberCount !== undefined) normalized.routingMemberCount = value.routingMemberCount;
  if (value.routingMemberCapabilities) normalized.routingMemberCapabilities = value.routingMemberCapabilities;
  if (typeof value.supportsVision === 'boolean') normalized.supportsVision = value.supportsVision;
  if (Array.isArray(value.inputModalities) && value.inputModalities.length) normalized.inputModalities = [...value.inputModalities];
  if (Array.isArray(value.outputModalities) && value.outputModalities.length) normalized.outputModalities = [...value.outputModalities];
  if (typeof value.supportsTools === 'boolean') normalized.supportsTools = value.supportsTools;
  if (typeof value.supportsStructuredOutput === 'boolean') normalized.supportsStructuredOutput = value.supportsStructuredOutput;
  if (typeof value.supportsReasoning === 'boolean') normalized.supportsReasoning = value.supportsReasoning;
  if (Array.isArray(value.supportedReasoningLevels) && value.supportedReasoningLevels.length) {
    normalized.supportedReasoningLevels = normalizeExplicitReasoningLevels(value.supportedReasoningLevels);
  }
  if (value.providerPricing) normalized.providerPricing = value.providerPricing;
  return normalized;
}

function effectiveInputLimit(
  tokens: number,
  budgetMode: ContextBudgetMode,
  source: ContextWindowSource,
  metadata: ModelConnectionMetadata | undefined,
  official: OfficialModelSpec | undefined,
  modelsDevEntry: ModelsDevCatalogEntry | undefined,
  defaultMaxOutputTokens: number | undefined,
  userMaxInputTokens: number | undefined,
  userMaxOutputTokens: number | undefined,
) {
  const maxOutput = userMaxOutputTokens ?? metadata?.maxOutputTokens ?? official?.maxOutputTokens ?? modelsDevEntry?.maxOutputTokens ?? defaultMaxOutputTokens;
  if (budgetMode === 'input') {
    return userMaxInputTokens !== undefined ? Math.min(tokens, userMaxInputTokens) : tokens;
  }
  const capacity = inputCapacityForTotalWindow(tokens, maxOutput);
  // 用户手动锁定的最大输入具有最高优先级；否则仅同一优先级来源声明的输入限额约束有效预算，
  // 避免用户覆盖与供应商默认被低级规格或旧接口值压低。
  if (userMaxInputTokens !== undefined) {
    return Math.min(capacity, userMaxInputTokens);
  }
  const declaredInput = source === 'discovered'
    ? metadata?.maxInputTokens
    : source === 'official'
      ? official?.maxInputTokens
      : source === 'models_dev'
        ? modelsDevEntry?.maxInputTokens
        : undefined;
  return Math.min(capacity, declaredInput ?? capacity);
}

function resolution(
  tokens: number,
  source: ContextWindowSource,
  detail: string,
  budgetMode: ContextBudgetMode,
  metadata: ModelConnectionMetadata | undefined,
  official: OfficialModelSpec | undefined,
  modelsDevEntry: ModelsDevCatalogEntry | undefined,
  estimated: boolean,
  defaultMaxOutputTokens: number | undefined,
  userMaxInputTokens: number | undefined,
  userMaxOutputTokens: number | undefined,
  extra: Partial<ContextWindowResolution> = {},
): ContextWindowResolution {
  const maxOutputTokens = userMaxOutputTokens ?? metadata?.maxOutputTokens ?? official?.maxOutputTokens ?? modelsDevEntry?.maxOutputTokens;
  const declaredInput = userMaxInputTokens ?? (source === 'discovered'
    ? metadata?.maxInputTokens
    : source === 'official'
      ? official?.maxInputTokens
      : source === 'models_dev'
        ? modelsDevEntry?.maxInputTokens
        : undefined);
  const totalContextWindow = budgetMode === 'total' && source !== 'fallback'
    ? (source === 'discovered' ? metadata?.totalContextWindow : tokens)
    : undefined;
  return {
    tokens,
    source,
    detail,
    budgetMode,
    ...(totalContextWindow !== undefined ? { totalContextWindow } : {}),
    ...(declaredInput !== undefined ? { maxInputTokens: declaredInput } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(metadata?.theoreticalMaxContextWindow !== undefined && metadata.theoreticalMaxContextWindow >= tokens
      ? { theoreticalMaxContextWindow: metadata.theoreticalMaxContextWindow } : {}),
    effectiveInputLimit: effectiveInputLimit(
      tokens, budgetMode, source, metadata, official, modelsDevEntry, defaultMaxOutputTokens,
      userMaxInputTokens, userMaxOutputTokens,
    ),
    estimated,
    ...(official?.verifiedAt ? { updatedAt: official.verifiedAt } : {}),
    ...(metadata?.routingCapacityConfidence ? { routingCapacityConfidence: metadata.routingCapacityConfidence } : {}),
    ...extra,
  };
}

function routingNote(metadata: ModelConnectionMetadata | undefined) {
  if (metadata?.routingCapacityConfidence === 'gateway-unverified') return '；网关上报，路由容量未独立验证';
  if (metadata?.routingCapacityConfidence === 'member-minimum') {
    return `；按 ${metadata.routingMemberCount ?? 0} 个可故障转移成员的最小有效输入预算`;
  }
  if (metadata?.routingCapacityConfidence === 'verified') return '；网关声明按请求长度选择可用上游';
  return '';
}

export function resolveContextWindow(input: ResolveContextWindowInput): ContextWindowResolution {
  const metadata = metadataFromInput(input.discovered);
  const defaultMaxOutputTokens = normalizeContextWindowTokens(input.defaultMaxOutputTokens);
  const userMaxInputTokens = normalizeContextWindowTokens(input.userMaxInputTokens);
  const userMaxOutputTokens = normalizeContextWindowTokens(input.userMaxOutputTokens);
  const normalizedId = (input.modelId ?? '').trim().toLowerCase();
  const isDynamic = normalizedId ? isDynamicRoutingModel(normalizedId, metadata) : false;
  const official = normalizedId && !isDynamic ? officialSpecFor(normalizedId, input.provider) : undefined;
  const modelsDevEntry = !isDynamic ? input.modelsDevEntry : undefined;
  const userOverride = normalizeContextWindowTokens(input.userOverride);
  if (userOverride !== undefined) {
    return resolution(userOverride, 'user', '用户手动覆盖', 'total', metadata, official, modelsDevEntry, false,
      defaultMaxOutputTokens, userMaxInputTokens, userMaxOutputTokens);
  }
  if (metadata.totalContextWindow !== undefined) {
    const conflict = official?.totalContextWindow && official.totalContextWindow !== metadata.totalContextWindow
      ? { tokens: official.totalContextWindow, source: 'official' as const }
      : undefined;
    return resolution(
      metadata.totalContextWindow,
      'discovered',
      `接口上报（/models）${routingNote(metadata)}`,
      'total',
      metadata,
      official,
      modelsDevEntry,
      false,
      defaultMaxOutputTokens,
      userMaxInputTokens,
      userMaxOutputTokens,
      conflict ? { conflict } : {},
    );
  }
  if (metadata.maxInputTokens !== undefined) {
    return resolution(
      metadata.maxInputTokens,
      'discovered',
      `接口上报最大输入（/models）${routingNote(metadata)}`,
      'input',
      metadata,
      official,
      modelsDevEntry,
      false,
      defaultMaxOutputTokens,
      userMaxInputTokens,
      userMaxOutputTokens,
    );
  }
  const providerDefault = normalizeContextWindowTokens(input.providerDefault);
  if (providerDefault !== undefined) {
    return resolution(
      providerDefault, 'provider', '供应商默认配置', 'total', metadata, official, modelsDevEntry, false,
      defaultMaxOutputTokens, userMaxInputTokens, userMaxOutputTokens,
    );
  }
  const officialTokens = official?.totalContextWindow ?? official?.maxInputTokens;
  if (officialTokens !== undefined) {
    return resolution(
      officialTokens,
      'official',
      `官方规格：${official!.provider}（${official!.verifiedAt}）`,
      official!.totalContextWindow !== undefined ? 'total' : 'input',
      metadata,
      official,
      modelsDevEntry,
      false,
      defaultMaxOutputTokens,
      userMaxInputTokens,
      userMaxOutputTokens,
    );
  }
  const devTokens = modelsDevEntry?.totalContextWindow ?? modelsDevEntry?.maxInputTokens;
  if (devTokens !== undefined) {
    return resolution(
      devTokens,
      'models_dev',
      `models.dev 规格：${modelsDevEntry!.providerName}`,
      modelsDevEntry!.totalContextWindow !== undefined ? 'total' : 'input',
      metadata,
      official,
      modelsDevEntry,
      false,
      defaultMaxOutputTokens,
      userMaxInputTokens,
      userMaxOutputTokens,
      input.modelsDevUpdatedAt ? { updatedAt: input.modelsDevUpdatedAt } : {},
    );
  }
  return resolution(
    FALLBACK_CONTEXT_WINDOW, 'fallback', '规格未知 · 临时预算 128K', 'total', metadata, official, modelsDevEntry, true,
    defaultMaxOutputTokens, userMaxInputTokens, userMaxOutputTokens,
  );
}

/** 从 /models 返回的常见字段中解析视觉/图片输入支持度；无法明确判断时返回 undefined。 */
function parseDiscoveredVisionSupport(
  raw: Record<string, unknown>,
  containers: readonly Record<string, unknown>[],
): boolean | undefined {
  for (const container of containers) {
    for (const key of ['supports_vision', 'supportsVision', 'vision', 'image_input', 'imageInput', 'multimodal']) {
      const value = container[key];
      if (typeof value === 'boolean') return value;
    }
    const inputModalities = container.input_modalities ?? container.inputModalities;
    if (Array.isArray(inputModalities)) {
      const normalized = inputModalities.filter((item): item is string => typeof item === 'string').map(item => item.toLowerCase());
      if (normalized.length > 0) return normalized.includes('image') || normalized.includes('vision');
    }
  }
  const modalities = objectRecord(raw.modalities);
  if (modalities && Array.isArray(modalities.input)) {
    const normalized = modalities.input.filter((item): item is string => typeof item === 'string').map(item => item.toLowerCase());
    if (normalized.length > 0) return normalized.includes('image') || normalized.includes('vision');
  }
  const architecture = objectRecord(raw.architecture);
  if (architecture && typeof architecture.modality === 'string' && architecture.modality.includes('->')) {
    const inputPart = architecture.modality.split('->')[0].toLowerCase();
    return inputPart.includes('image') || inputPart.includes('vision');
  }
  return undefined;
}

const KNOWN_VISION_MODEL_PATTERN = /(?:^|[/:-])(?:gpt-4o|gpt-4\.1|gpt-5|gpt-6|claude-3-5-sonnet|claude-3-7|claude-(?:opus|sonnet|haiku|fable)-(?:4|5)|gemini-(?:1\.5|2|3)|qwen[^/]*vl|qvq|glm-4[^/]*v|internvl|llava|pixtral|llama-3\.2-[^/]*vision|llama-4)/iu;
const KNOWN_TEXT_ONLY_MODEL_PATTERN = /(?:^|[/:-])(?:deepseek-(?:chat|reasoner|r1|v3|v4-pro|coder)|qwen[^/]*coder|codestral|o1-mini|o3-mini|claude-3-5-haiku)/iu;

export type VisionSupportSource = 'user' | 'verified' | 'discovered' | 'official' | 'models_dev' | 'heuristic' | 'unknown';

export interface VerifiedVisionCapability {
  support: 'supported' | 'unsupported';
  source?: 'verified_test' | 'runtime_feedback';
  verifiedAt?: string;
  detail?: string;
}

export interface VisionSupportResolution {
  support: 'supported' | 'unsupported' | 'unknown';
  source: VisionSupportSource;
  detail: string;
  verifiedAt?: string;
  verificationKind?: 'verified_test' | 'runtime_feedback';
}

function isDynamicRoutingModel(modelId: string, discovered?: ModelConnectionMetadata): boolean {
  return modelId.startsWith('auto/')
    || modelId.startsWith('group/')
    || discovered?.routingKind === 'auto'
    || discovered?.routingKind === 'group';
}

/**
 * 统一解析模型是否支持图片输入：
 * 优先级为 有效真实验证结果 > /models 接口明确声明 > 可信官方规格 > 保守型号推断 > unknown。
 * 对 auto/*、group/* 等动态路由模型跳过官方规格和型号族推断，避免错继承固定型号能力。
 * 不确定时保持 unknown，绝不把未知模型误报为已支持。
 */
export function resolveModelVisionSupport(input: {
  modelId: string;
  discovered?: ModelConnectionMetadata;
  provider?: { name?: string; baseUrl?: string };
  verified?: VerifiedVisionCapability;
  /** models.dev 目录匹配到的参考条目。 */
  modelsDevEntry?: ModelsDevCatalogEntry;
  /** 向后兼容旧调用方的运行时反馈布尔值。 */
  runtimeVerified?: boolean;
}): VisionSupportResolution {
  const verified = input.verified ?? (
    input.runtimeVerified !== undefined
      ? {
        support: input.runtimeVerified ? 'supported' : 'unsupported',
        source: 'runtime_feedback' as const,
      }
      : undefined
  );
  if (verified?.support === 'supported') {
    const kind = verified.source ?? 'verified_test';
    return {
      support: 'supported',
      source: 'verified',
      verificationKind: kind,
      ...(verified.verifiedAt ? { verifiedAt: verified.verifiedAt } : {}),
      detail: verified.detail || (kind === 'runtime_feedback'
        ? '运行时已验证支持图片输入'
        : '合成测试图实测支持图片理解'),
    };
  }
  if (verified?.support === 'unsupported') {
    const kind = verified.source ?? 'runtime_feedback';
    return {
      support: 'unsupported',
      source: 'verified',
      verificationKind: kind,
      ...(verified.verifiedAt ? { verifiedAt: verified.verifiedAt } : {}),
      detail: verified.detail || (kind === 'runtime_feedback'
        ? '供应商返回不支持图片输入'
        : '合成测试图实测不支持图片输入'),
    };
  }
  if (input.discovered?.supportsVision === true) {
    return { support: 'supported', source: 'discovered', detail: '接口声明支持图片输入（/models）' };
  }
  if (input.discovered?.supportsVision === false) {
    return { support: 'unsupported', source: 'discovered', detail: '接口声明仅支持文本输入（/models）' };
  }
  const normalizedId = (input.modelId ?? '').trim().toLowerCase();
  if (normalizedId && isDynamicRoutingModel(normalizedId, input.discovered)) {
    return {
      support: 'unknown',
      source: 'unknown',
      detail: '动态路由或路由组模型未声明且未验证图片能力，不继承固定型号规格',
    };
  }
  const official = normalizedId ? officialSpecFor(normalizedId, input.provider) : undefined;
  if (official?.supportsVision === true) {
    return { support: 'supported', source: 'official', detail: `官方规格支持图片输入：${official.provider}（${official.verifiedAt}）` };
  }
  if (official?.supportsVision === false) {
    return { support: 'unsupported', source: 'official', detail: `官方规格不支持图片输入：${official.provider}（${official.verifiedAt}）` };
  }
  if (input.modelsDevEntry?.supportsVision === true) {
    return { support: 'supported', source: 'models_dev', detail: `models.dev 参考支持图片输入（${input.modelsDevEntry.providerName}）` };
  }
  if (input.modelsDevEntry?.supportsVision === false) {
    return { support: 'unsupported', source: 'models_dev', detail: `models.dev 参考仅支持文本输入（${input.modelsDevEntry.providerName}）` };
  }
  if (normalizedId && KNOWN_VISION_MODEL_PATTERN.test(normalizedId)) {
    return { support: 'supported', source: 'heuristic', detail: '按型号族保守推断支持图片输入' };
  }
  if (normalizedId && KNOWN_TEXT_ONLY_MODEL_PATTERN.test(normalizedId)) {
    return { support: 'unsupported', source: 'heuristic', detail: '按型号族保守推断仅支持文本输入' };
  }
  return { support: 'unknown', source: 'unknown', detail: '暂无法确认该模型是否支持图片输入' };
}

/** 统一规格解析入参。 */
export interface ResolveUnifiedModelSpecInput {
  identity: ModelSpecIdentity;
  provider?: { name?: string; baseUrl?: string; apiType?: string };
  /** 用户手动覆盖与锁定字段。 */
  override?: ModelSpecOverrideRecord;
  /** 旧版上下文覆盖值（兼容回落）。 */
  legacyContextOverride?: number;
  /** 供应商默认上下文窗口（`*` 覆盖）。 */
  providerDefaultContext?: number;
  /** 当前连接默认最大输出上限。 */
  defaultMaxOutputTokens?: number;
  /** 当前连接 /models 发现的元数据。 */
  discovered?: ModelConnectionMetadata;
  /** 当前连接发现元数据时间戳。 */
  discoveredAt?: string;
  /** 当前连接实测或运行时反馈的视觉能力。 */
  verifiedVision?: VerifiedVisionCapability;
  /** models.dev 目录匹配结果。 */
  modelsDevMatch?: ModelsDevMatchResult;
  /** models.dev 目录获取时间。 */
  modelsDevUpdatedAt?: string;
  /** 旧版配置在供应商 reasoningModels 中的推理档位。 */
  legacyReasoningLevels?: readonly string[];
}

function buildField<T>(
  candidates: Array<{
    value: T | undefined;
    source: ModelSpecFieldSource;
    confidence: ModelSpecConfidence;
    updatedAt?: string;
    locked?: boolean;
    detail?: string;
    authoritative?: boolean;
  }>,
  equals: (a: T, b: T) => boolean = (a, b) => JSON.stringify(a) === JSON.stringify(b),
): FieldResolution<T> {
  const present = candidates.filter((c): c is typeof c & { value: T } => c.value !== undefined);
  if (!present.length) {
    return { value: undefined, source: 'fallback', confidence: 'unknown' };
  }
  const winner = present[0];
  // 冲突检查：若其他权威来源（实测 / API / 官方 / models.dev）给出不同值，显式记录 conflict。
  const conflictCandidate = present.slice(1).find(c => c.authoritative && !equals(c.value, winner.value));
  return {
    value: winner.value,
    source: winner.source,
    confidence: winner.confidence,
    ...(winner.updatedAt ? { updatedAt: winner.updatedAt } : {}),
    ...(winner.locked ? { locked: true } : {}),
    ...(winner.detail ? { detail: winner.detail } : {}),
    ...(conflictCandidate ? {
      conflict: {
        value: conflictCandidate.value,
        source: conflictCandidate.source,
        detail: conflictCandidate.detail,
      },
    } : {}),
  };
}

/**
 * 统一解析单个模型的完整规格与能力（严格分字段解析）。
 *
 * 优先级：用户锁定 > 当前连接实测/运行时反馈 > 供应商 API 元数据 > 已验证官方规格 > models.dev 可靠匹配 > 供应商默认和保守推断。
 * - 来源冲突明确记录 conflict，不擅自扩大实际可用容量；
 * - 未知保持 undefined / unknown，绝不替换为 0 或 false；
 * - 动态路由组（auto/*、group/*）不套用固定型号官方规格与 models.dev 规格。
 */
export function resolveUnifiedModelSpec(input: ResolveUnifiedModelSpecInput): UnifiedModelCapabilities {
  const { identity, override, discovered, verifiedVision } = input;
  const normalizedId = identity.modelId.trim().toLowerCase();
  const isDynamic = normalizedId ? isDynamicRoutingModel(normalizedId, discovered) : false;
  const official = normalizedId && !isDynamic ? officialSpecFor(normalizedId, input.provider) : undefined;
  const devEntry = !isDynamic ? input.modelsDevMatch?.entry : undefined;
  const locked = new Set(override?.lockedFields ?? []);

  const userTotalContext = normalizeContextWindowTokens(override?.totalContextWindow ?? input.legacyContextOverride);
  const userMaxInput = normalizeContextWindowTokens(override?.maxInputTokens);
  const userMaxOutput = normalizeContextWindowTokens(override?.maxOutputTokens);

  const totalContextWindow = buildField<number>([
    {
      value: userTotalContext,
      source: 'user_locked',
      confidence: 'verified',
      locked: true,
      updatedAt: override?.updatedAt,
      detail: '用户手动覆盖并锁定',
    },
    {
      value: normalizeContextWindowTokens(discovered?.totalContextWindow),
      source: 'provider_api',
      confidence: discovered?.routingCapacityConfidence === 'gateway-unverified' ? 'low' : 'high',
      updatedAt: input.discoveredAt,
      detail: discovered?.routingCapacityConfidence ? `接口上报${routingNote(discovered)}` : '供应商接口上报',
      authoritative: true,
    },
    {
      value: normalizeContextWindowTokens(input.providerDefaultContext),
      source: 'provider_default',
      confidence: 'medium',
      detail: '供应商默认上下文窗口',
    },
    {
      value: official?.totalContextWindow,
      source: 'official_spec',
      confidence: 'high',
      updatedAt: official?.verifiedAt,
      detail: official ? `官方规格：${official.provider}` : undefined,
      authoritative: true,
    },
    {
      value: devEntry?.totalContextWindow,
      source: 'models_dev',
      confidence: input.modelsDevMatch?.isDirectProviderMatch ? 'high' : 'medium',
      updatedAt: input.modelsDevUpdatedAt,
      detail: input.modelsDevMatch?.detail,
      authoritative: true,
    },
  ]);

  const maxInputTokens = buildField<number>([
    {
      value: userMaxInput,
      source: 'user_locked',
      confidence: 'verified',
      locked: true,
      updatedAt: override?.updatedAt,
      detail: '用户手动覆盖最大输入',
    },
    {
      value: normalizeContextWindowTokens(discovered?.maxInputTokens),
      source: 'provider_api',
      confidence: discovered?.routingCapacityConfidence === 'gateway-unverified' ? 'low' : 'high',
      updatedAt: input.discoveredAt,
      detail: discovered?.routingCapacityConfidence === 'member-minimum'
        ? `按 ${discovered.routingMemberCount ?? 0} 个成员最小有效输入预算`
        : '供应商接口上报最大输入',
      authoritative: true,
    },
    {
      value: official?.maxInputTokens,
      source: 'official_spec',
      confidence: 'high',
      updatedAt: official?.verifiedAt,
      detail: official ? `官方规格最大输入：${official.provider}` : undefined,
      authoritative: true,
    },
    {
      value: devEntry?.maxInputTokens,
      source: 'models_dev',
      confidence: input.modelsDevMatch?.isDirectProviderMatch ? 'high' : 'medium',
      updatedAt: input.modelsDevUpdatedAt,
      detail: input.modelsDevMatch?.detail,
      authoritative: true,
    },
  ]);

  const maxOutputTokens = buildField<number>([
    {
      value: userMaxOutput,
      source: 'user_locked',
      confidence: 'verified',
      locked: true,
      updatedAt: override?.updatedAt,
      detail: '用户手动覆盖最大输出',
    },
    {
      value: normalizeContextWindowTokens(discovered?.maxOutputTokens),
      source: 'provider_api',
      confidence: 'high',
      updatedAt: input.discoveredAt,
      detail: '供应商接口上报最大输出',
      authoritative: true,
    },
    {
      value: official?.maxOutputTokens,
      source: 'official_spec',
      confidence: 'high',
      updatedAt: official?.verifiedAt,
      detail: official ? `官方规格最大输出：${official.provider}` : undefined,
      authoritative: true,
    },
    {
      value: devEntry?.maxOutputTokens,
      source: 'models_dev',
      confidence: input.modelsDevMatch?.isDirectProviderMatch ? 'high' : 'medium',
      updatedAt: input.modelsDevUpdatedAt,
      detail: input.modelsDevMatch?.detail,
      authoritative: true,
    },
    {
      value: normalizeContextWindowTokens(input.defaultMaxOutputTokens),
      source: 'provider_default',
      confidence: 'low',
      detail: '默认输出上限',
    },
  ]);

  const contextResolution = resolveContextWindow({
    modelId: identity.modelId,
    userOverride: userTotalContext,
    userMaxInputTokens: userMaxInput,
    userMaxOutputTokens: userMaxOutput,
    providerDefault: input.providerDefaultContext,
    discovered,
    defaultMaxOutputTokens: normalizeContextWindowTokens(input.defaultMaxOutputTokens),
    provider: input.provider,
    modelsDevEntry: devEntry,
    modelsDevUpdatedAt: input.modelsDevUpdatedAt,
  });

  // 直接复用统一窗口解析的 effectiveInputLimit，确保与运行时 resolveContextWindow 完全一致。
  const effectiveInputLimit = contextResolution.effectiveInputLimit ?? contextResolution.tokens;

  // 视觉能力：用户锁定 > 实测/运行时反馈 > 接口声明 > 官方规格 > models.dev > 启发式 > unknown
  const baseVision = resolveModelVisionSupport({
    modelId: identity.modelId,
    discovered,
    provider: input.provider,
    verified: verifiedVision,
    modelsDevEntry: devEntry,
  });
  let vision: UnifiedModelCapabilities['vision'] = baseVision;
  if (typeof override?.supportsVision === 'boolean') {
    const conflictSupport = baseVision.source !== 'unknown' && baseVision.source !== 'heuristic' &&
      baseVision.support !== 'unknown' &&
      ((override.supportsVision && baseVision.support === 'unsupported') ||
        (!override.supportsVision && baseVision.support === 'supported'))
      ? baseVision.support
      : undefined;
    vision = {
      support: override.supportsVision ? 'supported' : 'unsupported',
      source: 'user',
      locked: locked.has('supportsVision') || true,
      detail: override.supportsVision ? '用户手动声明支持图片输入（非实测验证）' : '用户手动声明仅支持文本输入（非实测验证）',
      ...(conflictSupport ? {
        conflict: {
          support: conflictSupport,
          source: baseVision.source === 'verified' ? 'verified_runtime'
            : baseVision.source === 'discovered' ? 'provider_api'
              : baseVision.source === 'official' ? 'official_spec'
                : 'models_dev',
        },
      } : {}),
    };
  } else if (verifiedVision && (discovered?.supportsVision !== undefined || devEntry?.supportsVision !== undefined)) {
    const declared = discovered?.supportsVision ?? devEntry?.supportsVision;
    if (declared !== undefined && ((declared && verifiedVision.support === 'unsupported') || (!declared && verifiedVision.support === 'supported'))) {
      vision = {
        ...baseVision,
        conflict: {
          support: declared ? 'supported' : 'unsupported',
          source: discovered?.supportsVision !== undefined ? 'provider_api' : 'models_dev',
        },
      };
    }
  }

  const inputModalities = buildField<string[]>([
    {
      value: discovered?.inputModalities?.length ? [...discovered.inputModalities] : undefined,
      source: 'provider_api',
      confidence: 'high',
      updatedAt: input.discoveredAt,
      detail: '供应商接口声明输入模态',
      authoritative: true,
    },
    {
      value: devEntry?.inputModalities?.length ? [...devEntry.inputModalities] : undefined,
      source: 'models_dev',
      confidence: 'medium',
      updatedAt: input.modelsDevUpdatedAt,
      detail: input.modelsDevMatch?.detail,
      authoritative: true,
    },
    {
      value: vision.support === 'supported' ? ['text', 'image']
        : vision.support === 'unsupported' ? ['text'] : undefined,
      source: vision.source === 'verified' ? 'verified_runtime'
        : vision.source === 'official' ? 'official_spec'
          : vision.source === 'discovered' ? 'provider_api'
            : vision.source === 'models_dev' ? 'models_dev'
              : 'fallback',
      confidence: vision.source === 'verified' ? 'verified' : vision.source === 'heuristic' ? 'low' : 'medium',
    },
  ]);

  const userReasoningLevels = override?.reasoningLevels
    ? normalizeExplicitReasoningLevels(override.reasoningLevels)
    : undefined;
  const legacyLevels = input.legacyReasoningLevels
    ? normalizeExplicitReasoningLevels(input.legacyReasoningLevels)
    : undefined;

  const reasoning = buildField<{ supported: boolean; levels: ExplicitReasoningLevelValue[] }>([
    {
      value: override?.supportsReasoning !== undefined || userReasoningLevels?.length
        ? {
          supported: override?.supportsReasoning ?? Boolean(userReasoningLevels?.length),
          levels: override?.supportsReasoning === false ? [] : (userReasoningLevels ?? []),
        }
        : undefined,
      source: 'user_locked',
      confidence: 'verified',
      locked: true,
      updatedAt: override?.updatedAt,
      detail: '用户手动配置推理能力',
    },
    {
      value: legacyLevels?.length ? { supported: true, levels: legacyLevels } : undefined,
      source: 'user_locked',
      confidence: 'verified',
      locked: true,
      detail: '用户已在兼容协议中验证启用推理档位',
    },
    {
      value: discovered?.supportsReasoning !== undefined || discovered?.supportedReasoningLevels?.length
        ? {
          supported: discovered?.supportsReasoning ?? Boolean(discovered?.supportedReasoningLevels?.length),
          levels: discovered?.supportedReasoningLevels ?? [],
        }
        : undefined,
      source: 'provider_api',
      confidence: 'high',
      updatedAt: input.discoveredAt,
      detail: '供应商接口声明推理能力',
      authoritative: true,
    },
    {
      value: devEntry?.supportsReasoning !== undefined
        ? { supported: devEntry.supportsReasoning, levels: [] }
        : undefined,
      source: 'models_dev',
      confidence: input.modelsDevMatch?.isDirectProviderMatch ? 'high' : 'medium',
      updatedAt: input.modelsDevUpdatedAt,
      detail: input.modelsDevMatch?.detail,
      authoritative: true,
    },
  ]);

  const supportsTools = buildField<boolean>([
    {
      value: override?.supportsTools,
      source: 'user_locked',
      confidence: 'verified',
      locked: true,
      updatedAt: override?.updatedAt,
      detail: '用户手动设置工具调用能力',
    },
    {
      value: discovered?.supportsTools,
      source: 'provider_api',
      confidence: 'high',
      updatedAt: input.discoveredAt,
      detail: '供应商接口声明工具调用能力',
      authoritative: true,
    },
    {
      value: devEntry?.supportsTools,
      source: 'models_dev',
      confidence: input.modelsDevMatch?.isDirectProviderMatch ? 'high' : 'medium',
      updatedAt: input.modelsDevUpdatedAt,
      detail: input.modelsDevMatch?.detail,
      authoritative: true,
    },
  ]);

  const supportsStructuredOutput = buildField<boolean>([
    {
      value: override?.supportsStructuredOutput,
      source: 'user_locked',
      confidence: 'verified',
      locked: true,
      updatedAt: override?.updatedAt,
      detail: '用户手动设置结构化输出能力',
    },
    {
      value: discovered?.supportsStructuredOutput,
      source: 'provider_api',
      confidence: 'high',
      updatedAt: input.discoveredAt,
      detail: '供应商接口声明结构化输出能力',
      authoritative: true,
    },
    {
      value: devEntry?.supportsStructuredOutput,
      source: 'models_dev',
      confidence: input.modelsDevMatch?.isDirectProviderMatch ? 'high' : 'medium',
      updatedAt: input.modelsDevUpdatedAt,
      detail: input.modelsDevMatch?.detail,
      authoritative: true,
    },
  ]);

  return {
    identity,
    totalContextWindow,
    maxInputTokens,
    maxOutputTokens,
    effectiveInputLimit,
    budgetMode: contextResolution.budgetMode ?? 'total',
    reasoning,
    inputModalities,
    vision,
    supportsTools,
    supportsStructuredOutput,
    ...(discovered?.routingKind ? { routingKind: discovered.routingKind } : {}),
    ...(discovered?.routingCapacityConfidence ? { routingCapacityConfidence: discovered.routingCapacityConfidence } : {}),
    ...(discovered?.routingMemberCount !== undefined ? { routingMemberCount: discovered.routingMemberCount } : {}),
    ...(discovered?.routingMemberCapabilities ? { routingMemberCapabilities: discovered.routingMemberCapabilities } : {}),
    contextResolution,
  };
}
