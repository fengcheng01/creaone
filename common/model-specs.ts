export const MAX_CONTEXT_WINDOW_TOKENS = 10_000_000;
export const FALLBACK_CONTEXT_WINDOW = 128_000;
export const MODEL_SPEC_LIBRARY_VERSION = '2026.12.27.1';
export const OFFICIAL_MODEL_SPECS_VERIFIED_AT = '2026-12-27';

export type ContextWindowSource = 'user' | 'discovered' | 'provider' | 'official' | 'fallback';
export type ContextBudgetMode = 'total' | 'input';
export type RoutingCapacityConfidence = 'verified' | 'member-minimum' | 'gateway-unverified';

export interface ModelConnectionMetadata {
  totalContextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  theoreticalMaxContextWindow?: number;
  routingKind?: 'model' | 'auto' | 'group';
  routingCapacityConfidence?: RoutingCapacityConfidence;
  routingMemberCount?: number;
  /** /models 接口直接声明的图片输入/视觉支持情况。 */
  supportsVision?: boolean;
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
  conflict?: { tokens: number; source: Exclude<ContextWindowSource, 'user' | 'official'> };
}

export interface ResolveContextWindowInput {
  modelId: string;
  userOverride?: number;
  providerDefault?: number;
  discovered?: number | ModelConnectionMetadata;
  defaultMaxOutputTokens?: number;
  provider?: { name?: string; baseUrl?: string };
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

function firstPositive(records: readonly Record<string, unknown>[], keys: readonly string[]) {
  for (const record of records) {
    for (const key of keys) {
      const value = finitePositiveInteger(record[key]);
      if (value !== undefined) return value;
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
  const nested = ['limits', 'metadata', 'model_info', 'modelInfo', 'capabilities', 'capability']
    .map(key => objectRecord(raw[key]))
    .filter((item): item is Record<string, unknown> => Boolean(item));
  return [raw, ...nested];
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
  const metadata: ModelConnectionMetadata = {
    ...(sanitizedTotal !== undefined ? { totalContextWindow: sanitizedTotal } : {}),
    ...(sanitizedInput !== undefined ? { maxInputTokens: sanitizedInput } : {}),
    ...(sanitizedOutput !== undefined ? { maxOutputTokens: sanitizedOutput } : {}),
    ...(sanitizedTheoretical !== undefined ? { theoreticalMaxContextWindow: sanitizedTheoretical } : {}),
    ...(routingKind ? { routingKind } : {}),
    ...(supportsVision !== undefined ? { supportsVision } : {}),
  };
  if (routingKind !== 'model' && routingKind !== undefined) {
    const members = routingMembers(raw);
    const guaranteed = explicitRoutingGuarantee(raw);
    if (guaranteed) {
      metadata.routingCapacityConfidence = 'verified';
    } else if (members) {
      const parsedMembers = members.map(member => parseDiscoveredModelMetadata(member));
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
  if (typeof value.supportsVision === 'boolean') normalized.supportsVision = value.supportsVision;
  return normalized;
}

function effectiveInputLimit(
  tokens: number,
  budgetMode: ContextBudgetMode,
  source: ContextWindowSource,
  metadata: ModelConnectionMetadata | undefined,
  official: OfficialModelSpec | undefined,
  defaultMaxOutputTokens: number | undefined,
) {
  if (budgetMode === 'input') return tokens;
  const maxOutput = metadata?.maxOutputTokens ?? official?.maxOutputTokens ?? defaultMaxOutputTokens;
  const capacity = inputCapacityForTotalWindow(tokens, maxOutput);
  // 只有同一优先级来源声明的输入限额才能约束有效预算；用户覆盖与供应商默认不再被低级规格或旧接口值压低。
  const declaredInput = source === 'discovered'
    ? metadata?.maxInputTokens
    : source === 'official' ? official?.maxInputTokens : undefined;
  return Math.min(capacity, declaredInput ?? capacity);
}

function resolution(
  tokens: number,
  source: ContextWindowSource,
  detail: string,
  budgetMode: ContextBudgetMode,
  metadata: ModelConnectionMetadata | undefined,
  official: OfficialModelSpec | undefined,
  estimated: boolean,
  defaultMaxOutputTokens: number | undefined,
  extra: Partial<ContextWindowResolution> = {},
): ContextWindowResolution {
  const maxOutputTokens = metadata?.maxOutputTokens ?? official?.maxOutputTokens;
  const declaredInput = source === 'discovered'
    ? metadata?.maxInputTokens
    : source === 'official' ? official?.maxInputTokens : undefined;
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
      tokens, budgetMode, source, metadata, official, defaultMaxOutputTokens,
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
  const normalizedId = (input.modelId ?? '').trim().toLowerCase();
  const official = normalizedId ? officialSpecFor(normalizedId, input.provider) : undefined;
  const userOverride = normalizeContextWindowTokens(input.userOverride);
  if (userOverride !== undefined) {
    return resolution(userOverride, 'user', '用户手动覆盖', 'total', metadata, official, false, defaultMaxOutputTokens);
  }
  if (metadata.totalContextWindow !== undefined) {
    return resolution(
      metadata.totalContextWindow,
      'discovered',
      `接口上报（/models）${routingNote(metadata)}`,
      'total',
      metadata,
      official,
      false,
      defaultMaxOutputTokens,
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
      false,
      defaultMaxOutputTokens,
    );
  }
  const providerDefault = normalizeContextWindowTokens(input.providerDefault);
  if (providerDefault !== undefined) {
    return resolution(
      providerDefault, 'provider', '供应商默认配置', 'total', metadata, official, false, defaultMaxOutputTokens,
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
      false,
      defaultMaxOutputTokens,
    );
  }
  return resolution(
    FALLBACK_CONTEXT_WINDOW, 'fallback', '规格未知 · 临时预算 128K', 'total', metadata, official, true,
    defaultMaxOutputTokens,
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

export type VisionSupportSource = 'verified' | 'discovered' | 'official' | 'heuristic' | 'unknown';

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
  if (normalizedId && KNOWN_VISION_MODEL_PATTERN.test(normalizedId)) {
    return { support: 'supported', source: 'heuristic', detail: '按型号族保守推断支持图片输入' };
  }
  if (normalizedId && KNOWN_TEXT_ONLY_MODEL_PATTERN.test(normalizedId)) {
    return { support: 'unsupported', source: 'heuristic', detail: '按型号族保守推断仅支持文本输入' };
  }
  return { support: 'unknown', source: 'unknown', detail: '暂无法确认该模型是否支持图片输入' };
}
