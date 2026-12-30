/**
 * CreaOne 统一模型价格与费用估算纯逻辑模块。
 *
 * 设计参考：https://github.com/xinghe-labs/pi-model-config（MIT License）
 * 的分层来源解析理念。本模块为 CreaOne 原生零依赖实现，不引入任何 Pi 插件运行时依赖。
 *
 * Copyright (c) 2026 CreaOne
 * Reference concept inspired by pi-model-config (MIT License):
 *   Permission is hereby granted, free of charge, to any person obtaining a copy
 *   of this software and associated documentation files (the "Software"), to deal
 *   in the Software without restriction, including without limitation the rights
 *   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 *   copies of the Software, subject to the following conditions:
 *   The above copyright notice and this permission notice shall be included in all
 *   copies or substantial portions of the Software.
 */

/** 价格来源枚举：严格区分渠道明确报价、用户设置、官方参考价、models.dev 参考价、订阅与未知。 */
export type PricingSource =
  | 'user'
  | 'provider_quote'
  | 'official'
  | 'models_dev'
  | 'subscription'
  | 'unknown';

/** 计费模式枚举。 */
export type BillingMode = 'payg' | 'free' | 'subscription' | 'prepaid' | 'unknown';

/** 按上下文输入 Token 区间定义的阶梯费率（每百万 Token 单价）。 */
export interface PricingTier {
  /** 区间起始输入 Token（含）。 */
  minInputTokens: number;
  /** 区间结束输入 Token（含）；为 null/undefined 表示无上限。 */
  maxInputTokens?: number | null;
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion?: number;
  cacheWritePerMillion?: number;
  /** 该阶梯下缓存写入费用是否已包含在 inputPerMillion 中。 */
  cacheWriteIncludedInInput?: boolean;
}

/** 渠道 `/models` 接口直接返回的原始报价元数据（用于解析 OpenRouter / 网关自报价格）。 */
export interface RawProviderPricingMetadata {
  currency?: string;
  billingMode?: BillingMode;
  inputPerMillion?: number;
  outputPerMillion?: number;
  cacheReadPerMillion?: number;
  cacheWritePerMillion?: number;
  cacheWriteIncludedInInput?: boolean;
  tiers?: PricingTier[];
  note?: string;
}

/** 统一模型价格记录（与模型规格共享 identity，但独立管理、分来源、分生效时间）。 */
export interface ModelPricingRecord {
  /** ISO 币种代码（如 USD、CNY）。 */
  currency: string;
  /** 计费模式。 */
  billingMode: BillingMode;
  /** 每百万未缓存输入 Token 单价。 */
  inputPerMillion?: number;
  /** 每百万输出 Token 单价。 */
  outputPerMillion?: number;
  /** 每百万缓存读取 Token 单价。 */
  cacheReadPerMillion?: number;
  /** 每百万缓存写入/创建 Token 单价。 */
  cacheWritePerMillion?: number;
  /** 为 true 时表示缓存创建已包含在输入单价内，禁止重复加收。 */
  cacheWriteIncludedInInput?: boolean;
  /** 阶梯价格（按总输入 Token 区间匹配）。 */
  tiers?: PricingTier[];
  /** 价格来源。 */
  source: PricingSource;
  /** 是否经过实际渠道报价确认或用户明确设定（参考价一律为 false）。 */
  verified: boolean;
  /** 生效时间（ISO 字符串）。 */
  effectiveFrom?: string;
  /** 用户是否锁定该价格（同步刷新不会覆盖）。 */
  locked?: boolean;
  /** 记录更新时间（ISO 字符串）。 */
  updatedAt?: string;
  /** 说明备注或参考来源 URL。 */
  note?: string;
}

/** 显式汇率参考信息（仅在明确提供汇率、时间与来源时用于换算估算）。 */
export interface ExchangeRateRef {
  from: string;
  to: string;
  rate: number;
  updatedAt: string;
  source: string;
  /** 汇率生效日期（YYYY-MM-DD）。 */
  effectiveDate?: string;
  /** 是否已超出正常缓存 TTL 处于宽限期。 */
  stale?: boolean;
}

/** 单次请求的费用明细状态。 */
export type RequestCostStatus =
  | 'exact'
  | 'estimated'
  | 'partial'
  | 'unknown'
  | 'free'
  | 'subscription_reference';

/** 单次请求费用分项结果（作为账本冻结快照永久保留）。 */
export interface RequestCostBreakdown {
  currency: string;
  /** 已知合计金额；完全未知时为 null，绝不把未知伪造为 0。 */
  total: number | null;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  status: RequestCostStatus;
  billingMode: BillingMode;
  source: PricingSource;
  verified: boolean;
  /** 实际命中的阶梯区间。 */
  tierApplied?: { minInputTokens: number; maxInputTokens?: number | null };
  /** 缺失的关键用量或价格字段列表，便于向用户说明“至少 X”的原因。 */
  missingFields?: string[];
  /** 用量本身包含本地估算（非供应商实报），禁止标为 exact。 */
  usageEstimated?: boolean;
  /** 保守预算估计（仅作内部风控参考，绝不混入展示账本 total / byCurrency）。 */
  conservativeEstimate?: number;
  /** 请求结算时刻冻结的汇率快照（用于历史跨币种可重复换算，绝不修改原始币种金额）。 */
  exchangeRatesSnapshot?: ExchangeRateRef[];
}

/** 单币种费用累计分桶。 */
export interface CurrencyCostTotals {
  currency: string;
  total: number;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  knownRequests: number;
  partialRequests: number;
  freeRequests: number;
  subscriptionReferenceRequests: number;
  sources: PricingSource[];
  hasEstimated: boolean;
  hasSubscriptionReference: boolean;
  /** 为 true 表示仍有未完整计算的部分，total 仅为已知下界（至少 X）。 */
  incomplete: boolean;
}

/** 按明确汇率换算后的估算总额（仅参考展示，绝不替换原始分币种明细）。 */
export interface ConvertedCostEstimate {
  currency: string;
  total: number;
  estimated: true;
  ratesUsed: ExchangeRateRef[];
  unconvertedCurrencies?: string[];
  /** 换算汇率依据：历史请求冻结快照 / 当前参考汇率 / 混合。 */
  rateBasis?: 'historical_snapshot' | 'current_reference' | 'mixed';
}

/** 多币种费用汇总（严格禁止将不同币种直接相加）。 */
export interface MultiCurrencyCostSummary {
  byCurrency: Record<string, CurrencyCostTotals>;
  /** 价格完全未知的请求数。 */
  unknownRequests: number;
  /** 仅提供部分字段（已知下界）的请求数。 */
  partialRequests: number;
  /** 是否存在估算来源（官方参考/models.dev 参考）。 */
  hasEstimated: boolean;
  /** 是否存在订阅制/Token Plan 参考估值（须提示“按量参考估算，非实际扣费”）。 */
  hasSubscriptionReference: boolean;
  /** 总体费用状态。 */
  status: RequestCostStatus;
  /** 是否为流式暂估（未收到最终确认 usage）。 */
  provisional?: boolean;
  /** 仅在明确提供汇率时产生的参考换算值。 */
  convertedEstimate?: ConvertedCostEstimate;
}

/** 用于费用计算的归一化用量入参（与 usage-normalize.ts 严格对齐）。 */
export interface PricingUsageInput {
  inputTokens?: number;
  uncachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  outputTokens?: number;
  cacheReported?: boolean;
  cacheCreationReported?: boolean;
  /** 用量包含本地估算而非供应商实报，费用结果不得标记为 exact。 */
  usageEstimated?: boolean;
}

/** 校验非负有限数字（允许 0，排除 NaN / Infinity / 负数）。 */
function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 校验并规整 ISO 币种代码。 */
export function normalizeCurrencyCode(raw: unknown, fallback = 'USD'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim().toUpperCase();
  if (/^[A-Z]{3}$/u.test(trimmed)) return trimmed;
  if (trimmed === 'RMB' || trimmed === '¥' || trimmed === '￥') return 'CNY';
  if (trimmed === '$') return 'USD';
  if (trimmed === '€') return 'EUR';
  return fallback;
}

/** 金额按微单位四舍五入（避免浮点累计尾差），并保留极小非零金额至 8 位小数以免误舍为 0。 */
export function roundCostAmount(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const micro = Math.round(value * 1_000_000) / 1_000_000;
  if (micro === 0 && Math.abs(value) > 0) {
    return Math.round(value * 100_000_000) / 100_000_000;
  }
  return micro;
}

/** 构造 USD 与 CNY 双向精确汇率引用（绝不写死来源或伪造时间戳）。 */
export function buildBidirectionalUsdCnyRates(
  usdToCnyRate: number,
  meta: { updatedAt: string; source: string; effectiveDate?: string; stale?: boolean },
): ExchangeRateRef[] {
  if (!Number.isFinite(usdToCnyRate) || usdToCnyRate <= 0) return [];
  const roundedForward = Math.round(usdToCnyRate * 1_000_000) / 1_000_000;
  const roundedReverse = Math.round((1 / usdToCnyRate) * 1_000_000) / 1_000_000;
  const base = {
    updatedAt: meta.updatedAt,
    source: meta.source,
    ...(meta.effectiveDate ? { effectiveDate: meta.effectiveDate } : {}),
    ...(meta.stale ? { stale: true } : {}),
  };
  return [
    { from: 'USD', to: 'CNY', rate: roundedForward, ...base },
    { from: 'CNY', to: 'USD', rate: roundedReverse, ...base },
  ];
}

/** 使用显式汇率换算单个金额；同币种原样返回绝不重复换算，缺汇率返回 null。 */
export function convertSingleAmount(
  amount: number,
  fromCurrency: string,
  toCurrency: string,
  rates: readonly ExchangeRateRef[],
): { amount: number; rateUsed?: ExchangeRateRef } | null {
  if (!Number.isFinite(amount)) return null;
  const from = normalizeCurrencyCode(fromCurrency, 'USD');
  const to = normalizeCurrencyCode(toCurrency, 'USD');
  if (from === to) return { amount: roundCostAmount(amount) };
  const direct = rates.find(r =>
    normalizeCurrencyCode(r.from) === from &&
    normalizeCurrencyCode(r.to) === to &&
    Number.isFinite(r.rate) && r.rate > 0,
  );
  if (!direct) return null;
  // 定点整数缩放避免浮点乘法误差。
  const scaled = Math.round(amount * 100_000_000 * direct.rate) / 100_000_000;
  return { amount: roundCostAmount(scaled), rateUsed: direct };
}

/** 规整阶梯费率数组并按 minInputTokens 升序排序。 */
export function normalizePricingTiers(raw: unknown): PricingTier[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned: PricingTier[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const minInputTokens = nonNegativeFinite(obj.minInputTokens);
    const inputPerMillion = nonNegativeFinite(obj.inputPerMillion);
    const outputPerMillion = nonNegativeFinite(obj.outputPerMillion);
    if (minInputTokens === undefined || inputPerMillion === undefined || outputPerMillion === undefined) continue;
    const maxRaw = obj.maxInputTokens;
    const maxInputTokens = maxRaw === null || maxRaw === undefined ? null : nonNegativeFinite(maxRaw);
    if (maxInputTokens !== null && maxInputTokens !== undefined && maxInputTokens < minInputTokens) continue;
    const cacheReadPerMillion = nonNegativeFinite(obj.cacheReadPerMillion);
    const cacheWritePerMillion = nonNegativeFinite(obj.cacheWritePerMillion);
    cleaned.push({
      minInputTokens: Math.trunc(minInputTokens),
      ...(maxInputTokens !== undefined ? { maxInputTokens: maxInputTokens === null ? null : Math.trunc(maxInputTokens) } : {}),
      inputPerMillion,
      outputPerMillion,
      ...(cacheReadPerMillion !== undefined ? { cacheReadPerMillion } : {}),
      ...(cacheWritePerMillion !== undefined ? { cacheWritePerMillion } : {}),
      ...(typeof obj.cacheWriteIncludedInInput === 'boolean' ? { cacheWriteIncludedInInput: obj.cacheWriteIncludedInInput } : {}),
    });
  }
  if (!cleaned.length) return undefined;
  cleaned.sort((a, b) => a.minInputTokens - b.minInputTokens);
  return cleaned;
}

/** 从供应商原始价格字段构建报价记录（例如 OpenRouter 每 token 字符串单价）。 */
export function parseProviderPricingMetadata(raw: unknown): RawProviderPricingMetadata | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const pricingObj = (obj.pricing && typeof obj.pricing === 'object' && !Array.isArray(obj.pricing))
    ? obj.pricing as Record<string, unknown>
    : obj;

  const parsePerTokenToPerMillion = (value: unknown): number | undefined => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return roundCostAmount(value * 1_000_000);
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return undefined;
      const num = Number(trimmed);
      if (Number.isFinite(num) && num >= 0) return roundCostAmount(num * 1_000_000);
    }
    return undefined;
  };

  // 优先识别显式 perMillion 字段，其次识别 OpenRouter 等 per-token 字段。
  const inputPerMillion = nonNegativeFinite(pricingObj.inputPerMillion ?? pricingObj.input_per_million)
    ?? parsePerTokenToPerMillion(pricingObj.prompt);
  const outputPerMillion = nonNegativeFinite(pricingObj.outputPerMillion ?? pricingObj.output_per_million)
    ?? parsePerTokenToPerMillion(pricingObj.completion);
  const cacheReadPerMillion = nonNegativeFinite(pricingObj.cacheReadPerMillion ?? pricingObj.cache_read_per_million)
    ?? parsePerTokenToPerMillion(pricingObj.input_cache_read ?? pricingObj.cache_read);
  const cacheWritePerMillion = nonNegativeFinite(pricingObj.cacheWritePerMillion ?? pricingObj.cache_write_per_million)
    ?? parsePerTokenToPerMillion(pricingObj.input_cache_write ?? pricingObj.cache_write);
  const tiers = normalizePricingTiers(pricingObj.tiers);

  if (
    inputPerMillion === undefined &&
    outputPerMillion === undefined &&
    cacheReadPerMillion === undefined &&
    cacheWritePerMillion === undefined &&
    !tiers
  ) {
    return undefined;
  }

  const currency = normalizeCurrencyCode(pricingObj.currency, 'USD');
  const isFree =
    inputPerMillion === 0 &&
    outputPerMillion === 0 &&
    (cacheReadPerMillion === undefined || cacheReadPerMillion === 0) &&
    (cacheWritePerMillion === undefined || cacheWritePerMillion === 0) &&
    !tiers;

  return {
    currency,
    billingMode: isFree ? 'free' : 'payg',
    ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
    ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
    ...(cacheReadPerMillion !== undefined ? { cacheReadPerMillion } : {}),
    ...(cacheWritePerMillion !== undefined ? { cacheWritePerMillion } : {}),
    ...(typeof pricingObj.cacheWriteIncludedInInput === 'boolean'
      ? { cacheWriteIncludedInInput: pricingObj.cacheWriteIncludedInInput }
      : {}),
    ...(tiers ? { tiers } : {}),
    ...(typeof pricingObj.note === 'string' && pricingObj.note.trim() ? { note: pricingObj.note.trim().slice(0, 160) } : {}),
  };
}

/** 构造未知价格占位记录。 */
export function unknownModelPricing(currency = 'USD', note?: string): ModelPricingRecord {
  return {
    currency: normalizeCurrencyCode(currency, 'USD'),
    billingMode: 'unknown',
    source: 'unknown',
    verified: false,
    ...(note ? { note } : {}),
  };
}

/** 判断价格来源是否属于可核实的渠道明确报价或用户设置。 */
export function isVerifiedPricingSource(source: PricingSource): boolean {
  return source === 'user' || source === 'provider_quote';
}

/** 判断是否为动态路由组模型（未明确报价时禁止套用其他模型价格）。 */
function isDynamicRoutingModelId(modelId?: string, routingKind?: 'model' | 'auto' | 'group'): boolean {
  if (routingKind === 'auto' || routingKind === 'group') return true;
  const id = (modelId ?? '').trim().toLowerCase();
  return id.startsWith('auto/') || id.startsWith('group/');
}

/** 已验证官方静态参考价（仅作参考估算，代理渠道使用时 verified 恒为 false）。 */
const OFFICIAL_REFERENCE_PRICING: ReadonlyArray<{
  match: (normalizedId: string) => boolean;
  pricing: Omit<ModelPricingRecord, 'source' | 'verified'>;
}> = [
  {
    match: id => id.includes('claude-opus-4') || id.includes('claude-4-opus'),
    pricing: { currency: 'USD', billingMode: 'payg', inputPerMillion: 15, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75, outputPerMillion: 75 },
  },
  {
    match: id => id.includes('claude-sonnet-4') || id.includes('claude-3-7-sonnet') || id.includes('claude-3-5-sonnet'),
    pricing: { currency: 'USD', billingMode: 'payg', inputPerMillion: 3, cacheReadPerMillion: 0.3, cacheWritePerMillion: 3.75, outputPerMillion: 15 },
  },
  {
    match: id => id.includes('claude-haiku-4') || id.includes('claude-3-5-haiku'),
    pricing: { currency: 'USD', billingMode: 'payg', inputPerMillion: 0.8, cacheReadPerMillion: 0.08, cacheWritePerMillion: 1, outputPerMillion: 4 },
  },
  {
    match: id => id === 'gpt-4o' || id.startsWith('gpt-4o-2'),
    pricing: { currency: 'USD', billingMode: 'payg', inputPerMillion: 2.5, cacheReadPerMillion: 1.25, outputPerMillion: 10 },
  },
  {
    match: id => id.startsWith('gpt-4o-mini'),
    pricing: { currency: 'USD', billingMode: 'payg', inputPerMillion: 0.15, cacheReadPerMillion: 0.075, outputPerMillion: 0.6 },
  },
  {
    match: id => id === 'gpt-4.1',
    pricing: { currency: 'USD', billingMode: 'payg', inputPerMillion: 2, cacheReadPerMillion: 0.5, outputPerMillion: 8 },
  },
  {
    match: id => id === 'gpt-4.1-mini',
    pricing: { currency: 'USD', billingMode: 'payg', inputPerMillion: 0.4, cacheReadPerMillion: 0.1, outputPerMillion: 1.6 },
  },
];

/** 查找内置官方静态参考价（仅返回参考估算，绝不冒充代理渠道实际扣费）。 */
export function resolveOfficialReferencePricing(modelId?: string): ModelPricingRecord | undefined {
  if (!modelId) return undefined;
  const id = modelId.trim().toLowerCase();
  if (!id || isDynamicRoutingModelId(id)) return undefined;
  const hit = OFFICIAL_REFERENCE_PRICING.find(entry => entry.match(id));
  if (!hit) return undefined;
  return {
    ...hit.pricing,
    source: 'official',
    verified: false,
    note: '内置官方参考价（估算，非渠道实际账单）',
  };
}

export interface ResolveModelPricingInput {
  modelId?: string;
  routingKind?: 'model' | 'auto' | 'group';
  /** 用户手动设置/锁定的价格配置。 */
  userPricing?: Partial<ModelPricingRecord> & { currency?: string; billingMode?: BillingMode };
  /** 当前渠道 API 返回的明确报价。 */
  providerQuote?: RawProviderPricingMetadata;
  /** 官方静态参考价（缺省时自动查阅 BUILT-IN 列表）。 */
  officialPricing?: ModelPricingRecord;
  /** models.dev 目录匹配到的参考价。 */
  modelsDevPricing?: ModelPricingRecord;
  /** 当前供应商是否为官方直连（仅官方直连且非代理时才提高参考置信度；参考价仍保持 verified: false）。 */
  isOfficialProvider?: boolean;
}

/**
 * 统一解析模型价格：
 * 优先级：用户明确设置/锁定 > 当前渠道可信报价 > 已验证官方参考价 > models.dev 参考价 > 未知。
 *
 * 严格约束：
 * - 不将官方参考价当成代理渠道实际扣费（verified=false）；
 * - 不将缺失价格当作 0；
 * - 动态路由组（group/*、auto/*）无渠道明确报价且无用户设置时严格返回 unknown；
 * - 订阅制/Token Plan 若配置了参考单价，仍保留 billingMode='subscription'，计算结果标注 subscription_reference。
 */
export function resolveModelPricing(input: ResolveModelPricingInput): ModelPricingRecord {
  // 1. 用户明确设置 / 锁定
  if (input.userPricing) {
    const u = input.userPricing;
    const billingMode: BillingMode = u.billingMode ?? 'payg';
    const currency = normalizeCurrencyCode(u.currency, 'USD');
    const hasRates =
      nonNegativeFinite(u.inputPerMillion) !== undefined ||
      nonNegativeFinite(u.outputPerMillion) !== undefined ||
      nonNegativeFinite(u.cacheReadPerMillion) !== undefined ||
      nonNegativeFinite(u.cacheWritePerMillion) !== undefined ||
      Boolean(u.tiers?.length);
    if (billingMode === 'free') {
      return {
        currency,
        billingMode: 'free',
        inputPerMillion: 0,
        outputPerMillion: 0,
        cacheReadPerMillion: 0,
        cacheWritePerMillion: 0,
        source: 'user',
        verified: true,
        ...(u.locked !== undefined ? { locked: u.locked } : { locked: true }),
        ...(u.effectiveFrom ? { effectiveFrom: u.effectiveFrom } : {}),
        ...(u.updatedAt ? { updatedAt: u.updatedAt } : {}),
        ...(u.note ? { note: u.note } : { note: '用户标记为免费' }),
      };
    }
    if (billingMode === 'subscription') {
      return {
        currency,
        billingMode: 'subscription',
        ...(nonNegativeFinite(u.inputPerMillion) !== undefined ? { inputPerMillion: u.inputPerMillion } : {}),
        ...(nonNegativeFinite(u.outputPerMillion) !== undefined ? { outputPerMillion: u.outputPerMillion } : {}),
        ...(nonNegativeFinite(u.cacheReadPerMillion) !== undefined ? { cacheReadPerMillion: u.cacheReadPerMillion } : {}),
        ...(nonNegativeFinite(u.cacheWritePerMillion) !== undefined ? { cacheWritePerMillion: u.cacheWritePerMillion } : {}),
        ...(typeof u.cacheWriteIncludedInInput === 'boolean' ? { cacheWriteIncludedInInput: u.cacheWriteIncludedInInput } : {}),
        ...(u.tiers?.length ? { tiers: normalizePricingTiers(u.tiers) } : {}),
        source: 'subscription',
        verified: false,
        ...(u.locked !== undefined ? { locked: u.locked } : { locked: true }),
        ...(u.effectiveFrom ? { effectiveFrom: u.effectiveFrom } : {}),
        ...(u.updatedAt ? { updatedAt: u.updatedAt } : {}),
        note: u.note || '订阅制/Token Plan（按量参考估算，非实际扣费）',
      };
    }
    if (hasRates) {
      return {
        currency,
        billingMode,
        ...(nonNegativeFinite(u.inputPerMillion) !== undefined ? { inputPerMillion: u.inputPerMillion } : {}),
        ...(nonNegativeFinite(u.outputPerMillion) !== undefined ? { outputPerMillion: u.outputPerMillion } : {}),
        ...(nonNegativeFinite(u.cacheReadPerMillion) !== undefined ? { cacheReadPerMillion: u.cacheReadPerMillion } : {}),
        ...(nonNegativeFinite(u.cacheWritePerMillion) !== undefined ? { cacheWritePerMillion: u.cacheWritePerMillion } : {}),
        ...(typeof u.cacheWriteIncludedInInput === 'boolean' ? { cacheWriteIncludedInInput: u.cacheWriteIncludedInInput } : {}),
        ...(u.tiers?.length ? { tiers: normalizePricingTiers(u.tiers) } : {}),
        source: 'user',
        verified: true,
        ...(u.locked !== undefined ? { locked: u.locked } : { locked: true }),
        ...(u.effectiveFrom ? { effectiveFrom: u.effectiveFrom } : {}),
        ...(u.updatedAt ? { updatedAt: u.updatedAt } : {}),
        ...(u.note ? { note: u.note } : {}),
      };
    }
  }

  // 2. 当前渠道明确报价
  if (input.providerQuote) {
    const q = input.providerQuote;
    const hasRates =
      nonNegativeFinite(q.inputPerMillion) !== undefined ||
      nonNegativeFinite(q.outputPerMillion) !== undefined ||
      nonNegativeFinite(q.cacheReadPerMillion) !== undefined ||
      nonNegativeFinite(q.cacheWritePerMillion) !== undefined ||
      Boolean(q.tiers?.length);
    if (hasRates || q.billingMode === 'free') {
      return {
        currency: normalizeCurrencyCode(q.currency, 'USD'),
        billingMode: q.billingMode ?? 'payg',
        ...(nonNegativeFinite(q.inputPerMillion) !== undefined ? { inputPerMillion: q.inputPerMillion } : {}),
        ...(nonNegativeFinite(q.outputPerMillion) !== undefined ? { outputPerMillion: q.outputPerMillion } : {}),
        ...(nonNegativeFinite(q.cacheReadPerMillion) !== undefined ? { cacheReadPerMillion: q.cacheReadPerMillion } : {}),
        ...(nonNegativeFinite(q.cacheWritePerMillion) !== undefined ? { cacheWritePerMillion: q.cacheWritePerMillion } : {}),
        ...(typeof q.cacheWriteIncludedInInput === 'boolean' ? { cacheWriteIncludedInInput: q.cacheWriteIncludedInInput } : {}),
        ...(q.tiers?.length ? { tiers: normalizePricingTiers(q.tiers) } : {}),
        source: 'provider_quote',
        verified: true,
        note: q.note || '渠道接口明确报价',
      };
    }
  }

  // 动态路由组无用户设置与渠道报价时严格返回未知，避免套用其它模型费率。
  if (isDynamicRoutingModelId(input.modelId, input.routingKind)) {
    return unknownModelPricing('USD', '动态路由模型未上报渠道报价，实际路由模型未知');
  }

  // 3. 已验证官方静态参考价
  const official = input.officialPricing ?? resolveOfficialReferencePricing(input.modelId);
  if (official && official.source !== 'unknown') {
    return {
      ...official,
      source: 'official',
      verified: false,
      note: input.isOfficialProvider
        ? (official.note || '官方参考价（估算，请以官方账单为准）')
        : '官方参考价（当前为非官方/代理渠道，仅供估算参考）',
    };
  }

  // 4. models.dev 参考价
  if (input.modelsDevPricing && input.modelsDevPricing.source !== 'unknown') {
    return {
      ...input.modelsDevPricing,
      source: 'models_dev',
      verified: false,
      note: input.isOfficialProvider
        ? (input.modelsDevPricing.note || 'models.dev 参考价（估算）')
        : 'models.dev 参考价（当前渠道报价未知，仅供估算参考）',
    };
  }

  return unknownModelPricing();
}

/** 按总输入 Token 匹配适用的阶梯费率（无阶梯时返回基础费率）。 */
export function selectPricingTier(
  pricing: ModelPricingRecord,
  totalInputTokens?: number,
): {
  inputPerMillion?: number;
  outputPerMillion?: number;
  cacheReadPerMillion?: number;
  cacheWritePerMillion?: number;
  cacheWriteIncludedInInput?: boolean;
  tierApplied?: { minInputTokens: number; maxInputTokens?: number | null };
} {
  if (!pricing.tiers?.length || totalInputTokens === undefined) {
    return {
      inputPerMillion: pricing.inputPerMillion,
      outputPerMillion: pricing.outputPerMillion,
      cacheReadPerMillion: pricing.cacheReadPerMillion,
      cacheWritePerMillion: pricing.cacheWritePerMillion,
      cacheWriteIncludedInInput: pricing.cacheWriteIncludedInInput,
    };
  }
  const matched = pricing.tiers.find(tier => {
    const geMin = totalInputTokens >= tier.minInputTokens;
    const leMax = tier.maxInputTokens === null || tier.maxInputTokens === undefined
      ? true
      : totalInputTokens <= tier.maxInputTokens;
    return geMin && leMax;
  });
  if (!matched) {
    return {
      inputPerMillion: pricing.inputPerMillion,
      outputPerMillion: pricing.outputPerMillion,
      cacheReadPerMillion: pricing.cacheReadPerMillion,
      cacheWritePerMillion: pricing.cacheWritePerMillion,
      cacheWriteIncludedInInput: pricing.cacheWriteIncludedInInput,
    };
  }
  return {
    inputPerMillion: matched.inputPerMillion,
    outputPerMillion: matched.outputPerMillion,
    cacheReadPerMillion: matched.cacheReadPerMillion ?? pricing.cacheReadPerMillion,
    cacheWritePerMillion: matched.cacheWritePerMillion ?? pricing.cacheWritePerMillion,
    cacheWriteIncludedInInput: matched.cacheWriteIncludedInInput ?? pricing.cacheWriteIncludedInInput,
    tierApplied: {
      minInputTokens: matched.minInputTokens,
      ...(matched.maxInputTokens !== undefined ? { maxInputTokens: matched.maxInputTokens } : {}),
    },
  };
}

/**
 * 基于单次请求的归一化 usage 计算精确分项费用。
 *
 * 严格遵循防重复计费与防伪造原则：
 * - 费用 = 未缓存输入计费 + 输出计费 + 缓存读计费 + 独立计价的缓存写计费；
 * - 若 cacheWriteIncludedInInput=true，绝不重复加收缓存写费用；
 * - 缓存读取未上报时保持未猜测状态；
 * - 缺失价格或必要字段时返回 partial（已知下界）或 unknown，绝不当作 0；
 * - 订阅制/Token Plan 若有参考单价，状态标记为 subscription_reference。
 */
export function computeNormalizedRequestCost(
  pricing: ModelPricingRecord | undefined,
  usage: PricingUsageInput,
): RequestCostBreakdown {
  if (!pricing || pricing.source === 'unknown' || pricing.billingMode === 'unknown') {
    return {
      currency: pricing?.currency ?? 'USD',
      total: null,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      status: 'unknown',
      billingMode: pricing?.billingMode ?? 'unknown',
      source: pricing?.source ?? 'unknown',
      verified: false,
      missingFields: ['pricing'],
    };
  }

  if (pricing.billingMode === 'free') {
    return {
      currency: pricing.currency,
      total: 0,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      status: 'free',
      billingMode: 'free',
      source: pricing.source,
      verified: pricing.verified,
    };
  }

  const totalInput = nonNegativeFinite(usage.inputTokens);
  const output = nonNegativeFinite(usage.outputTokens);
  const cacheRead = usage.cacheReported ? (nonNegativeFinite(usage.cacheReadInputTokens) ?? 0) : 0;
  const cacheCreation = usage.cacheCreationReported ? (nonNegativeFinite(usage.cacheCreationInputTokens) ?? 0) : 0;
  const uncachedInput = nonNegativeFinite(usage.uncachedInputTokens) ?? (
    totalInput !== undefined ? Math.max(0, totalInput - cacheRead - cacheCreation) : undefined
  );

  const tier = selectPricingTier(pricing, totalInput);
  const missingFields: string[] = [];

  let inputCost = 0;
  let cacheReadCost = 0;
  let cacheWriteCost = 0;
  let outputCost = 0;
  let conservativeExtra = 0;
  let knownNonZeroItemCount = 0;
  let hasAnyZeroPricedComponent = false;

  // 1. 未缓存普通输入
  if (uncachedInput !== undefined && tier.inputPerMillion !== undefined) {
    const c = (uncachedInput / 1_000_000) * tier.inputPerMillion;
    inputCost = c;
    if (uncachedInput > 0) knownNonZeroItemCount += 1;
    else hasAnyZeroPricedComponent = true;
  } else if (uncachedInput === undefined) {
    missingFields.push('inputTokens');
  } else if (tier.inputPerMillion === undefined) {
    missingFields.push('inputPerMillion');
  }

  // 2. 缓存读取：缺失缓存读单价时绝不按普通输入价回退计入展示账本 total！
  if (usage.cacheReported && cacheRead > 0) {
    if (tier.cacheReadPerMillion !== undefined) {
      cacheReadCost = (cacheRead / 1_000_000) * tier.cacheReadPerMillion;
      knownNonZeroItemCount += 1;
    } else {
      missingFields.push('cacheReadPerMillion');
      if (tier.inputPerMillion !== undefined) {
        conservativeExtra += (cacheRead / 1_000_000) * tier.inputPerMillion;
      }
    }
  } else if (usage.cacheReported && cacheRead === 0 && tier.cacheReadPerMillion !== undefined) {
    hasAnyZeroPricedComponent = true;
  }

  // 3. 缓存写入/创建：仅当明确声明 cacheWriteIncludedInInput 或提供 cacheWritePerMillion 时计入展示账本；
  // 缺失独立单价时绝不猜测回退计入 inputCost/total！
  if (usage.cacheCreationReported && cacheCreation > 0) {
    if (tier.cacheWriteIncludedInInput) {
      if (tier.inputPerMillion !== undefined) {
        inputCost += (cacheCreation / 1_000_000) * tier.inputPerMillion;
        knownNonZeroItemCount += 1;
      } else {
        missingFields.push('inputPerMillion');
      }
    } else if (tier.cacheWritePerMillion !== undefined) {
      cacheWriteCost = (cacheCreation / 1_000_000) * tier.cacheWritePerMillion;
      knownNonZeroItemCount += 1;
    } else {
      missingFields.push('cacheWritePerMillion');
      if (tier.inputPerMillion !== undefined) {
        conservativeExtra += (cacheCreation / 1_000_000) * tier.inputPerMillion;
      }
    }
  } else if (usage.cacheCreationReported && cacheCreation === 0 && tier.cacheWritePerMillion !== undefined) {
    hasAnyZeroPricedComponent = true;
  }

  // 4. 输出 Token
  if (output !== undefined && tier.outputPerMillion !== undefined) {
    const c = (output / 1_000_000) * tier.outputPerMillion;
    outputCost = c;
    if (output > 0) knownNonZeroItemCount += 1;
    else hasAnyZeroPricedComponent = true;
  } else if (output === undefined) {
    missingFields.push('outputTokens');
  } else if (tier.outputPerMillion === undefined) {
    missingFields.push('outputPerMillion');
  }

  const rInput = roundCostAmount(inputCost);
  const rRead = roundCostAmount(cacheReadCost);
  const rWrite = roundCostAmount(cacheWriteCost);
  const rOutput = roundCostAmount(outputCost);
  const knownSum = roundCostAmount(rInput + rRead + rWrite + rOutput);
  const conservativeEstimate = conservativeExtra > 0 ? roundCostAmount(knownSum + conservativeExtra) : undefined;

  // 若存在缺价/缺用量且没有任何确有已知单价的 >0 子项，则严格返回 unknown / total: null，绝不输出虚假下界！
  if (missingFields.length > 0 && knownNonZeroItemCount === 0) {
    return {
      currency: pricing.currency,
      total: null,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      status: 'unknown',
      billingMode: pricing.billingMode,
      source: pricing.source,
      verified: pricing.verified,
      ...(tier.tierApplied ? { tierApplied: tier.tierApplied } : {}),
      missingFields,
      ...(conservativeEstimate !== undefined ? { conservativeEstimate } : {}),
    };
  }

  if (knownNonZeroItemCount === 0 && !hasAnyZeroPricedComponent) {
    return {
      currency: pricing.currency,
      total: null,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      status: 'unknown',
      billingMode: pricing.billingMode,
      source: pricing.source,
      verified: pricing.verified,
      ...(tier.tierApplied ? { tierApplied: tier.tierApplied } : {}),
      missingFields,
      ...(conservativeEstimate !== undefined ? { conservativeEstimate } : {}),
    };
  }

  const total = knownSum;

  const usageEstimated = usage.usageEstimated === true;
  let status: RequestCostStatus;
  if (pricing.billingMode === 'subscription') {
    status = 'subscription_reference';
  } else if (missingFields.length > 0) {
    status = 'partial';
  } else if (pricing.verified && !usageEstimated) {
    status = 'exact';
  } else {
    status = 'estimated';
  }

  return {
    currency: pricing.currency,
    total,
    inputCost: rInput,
    outputCost: rOutput,
    cacheReadCost: rRead,
    cacheWriteCost: rWrite,
    status,
    billingMode: pricing.billingMode,
    source: pricing.source,
    verified: pricing.verified,
    ...(tier.tierApplied ? { tierApplied: tier.tierApplied } : {}),
    ...(missingFields.length > 0 ? { missingFields } : {}),
    ...(usageEstimated ? { usageEstimated: true } : {}),
    ...(conservativeEstimate !== undefined ? { conservativeEstimate } : {}),
  };
}

/** 创建空的多币种费用汇总对象。 */
export function emptyMultiCurrencyCostSummary(): MultiCurrencyCostSummary {
  return {
    byCurrency: {},
    unknownRequests: 0,
    partialRequests: 0,
    hasEstimated: false,
    hasSubscriptionReference: false,
    status: 'unknown',
  };
}

/** 重新计算多币种汇总的顶层状态。 */
function finalizeMultiCurrencySummary(summary: MultiCurrencyCostSummary): MultiCurrencyCostSummary {
  const buckets = Object.values(summary.byCurrency);
  if (!buckets.length) {
    summary.status = 'unknown';
    return summary;
  }
  const hasAnyPaidOrRef = buckets.some(b => b.knownRequests > 0 || b.subscriptionReferenceRequests > 0);
  const hasAnyFree = buckets.some(b => b.freeRequests > 0);
  const hasAnyPartial = summary.partialRequests > 0 || buckets.some(b => b.incomplete);
  const hasUnknown = summary.unknownRequests > 0;

  if (!hasAnyPaidOrRef && hasAnyFree && !hasUnknown && !hasAnyPartial) {
    summary.status = 'free';
  } else if (hasUnknown || hasAnyPartial) {
    summary.status = 'partial';
  } else if (summary.hasSubscriptionReference && !buckets.some(b => b.knownRequests > b.subscriptionReferenceRequests)) {
    summary.status = 'subscription_reference';
  } else if (summary.hasEstimated) {
    summary.status = 'estimated';
  } else {
    summary.status = 'exact';
  }
  return summary;
}

/** 将一条请求级费用明细并入多币种汇总（严格分币种累计，绝不跨币种相加）。 */
export function addBreakdownToCostSummary(
  summary: MultiCurrencyCostSummary,
  breakdown: RequestCostBreakdown,
  multiplier: 1 | -1 = 1,
): MultiCurrencyCostSummary {
  if (breakdown.status === 'unknown' || breakdown.total === null) {
    summary.unknownRequests = Math.max(0, summary.unknownRequests + multiplier);
    return finalizeMultiCurrencySummary(summary);
  }
  const currency = normalizeCurrencyCode(breakdown.currency, 'USD');
  let bucket = summary.byCurrency[currency];
  if (!bucket) {
    if (multiplier < 0) return finalizeMultiCurrencySummary(summary);
    bucket = {
      currency,
      total: 0,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      knownRequests: 0,
      partialRequests: 0,
      freeRequests: 0,
      subscriptionReferenceRequests: 0,
      sources: [],
      hasEstimated: false,
      hasSubscriptionReference: false,
      incomplete: false,
    };
    summary.byCurrency[currency] = bucket;
  }

  bucket.inputCost = Math.max(0, roundCostAmount(bucket.inputCost + multiplier * breakdown.inputCost));
  bucket.outputCost = Math.max(0, roundCostAmount(bucket.outputCost + multiplier * breakdown.outputCost));
  bucket.cacheReadCost = Math.max(0, roundCostAmount(bucket.cacheReadCost + multiplier * breakdown.cacheReadCost));
  bucket.cacheWriteCost = Math.max(0, roundCostAmount(bucket.cacheWriteCost + multiplier * breakdown.cacheWriteCost));
  bucket.total = Math.max(0, roundCostAmount(bucket.total + multiplier * breakdown.total));
  bucket.knownRequests = Math.max(0, bucket.knownRequests + multiplier);

  if (breakdown.status === 'free') {
    bucket.freeRequests = Math.max(0, bucket.freeRequests + multiplier);
  }
  if (breakdown.status === 'partial') {
    bucket.partialRequests = Math.max(0, bucket.partialRequests + multiplier);
    summary.partialRequests = Math.max(0, summary.partialRequests + multiplier);
  }
  if (breakdown.status === 'estimated' || breakdown.usageEstimated === true) {
    bucket.hasEstimated = bucket.hasEstimated || multiplier > 0;
    summary.hasEstimated = summary.hasEstimated || multiplier > 0;
  }
  if (breakdown.status === 'subscription_reference') {
    bucket.subscriptionReferenceRequests = Math.max(0, bucket.subscriptionReferenceRequests + multiplier);
    bucket.hasSubscriptionReference = bucket.subscriptionReferenceRequests > 0;
    summary.hasSubscriptionReference = Object.values(summary.byCurrency).some(b => b.hasSubscriptionReference);
  }
  if (multiplier > 0 && !bucket.sources.includes(breakdown.source)) {
    bucket.sources.push(breakdown.source);
  }
  bucket.incomplete = bucket.partialRequests > 0;
  if (multiplier < 0 && bucket.knownRequests === 0 && bucket.total === 0) {
    delete summary.byCurrency[currency];
  }
  return finalizeMultiCurrencySummary(summary);
}

/** 合并两份多币种费用汇总（严格分币种相加）。 */
export function mergeMultiCurrencyCostSummaries(
  left: MultiCurrencyCostSummary | undefined,
  right: MultiCurrencyCostSummary | undefined,
): MultiCurrencyCostSummary {
  const result = emptyMultiCurrencyCostSummary();
  for (const part of [left, right]) {
    if (!part) continue;
    result.unknownRequests += part.unknownRequests;
    result.partialRequests += part.partialRequests;
    result.hasEstimated = result.hasEstimated || part.hasEstimated;
    result.hasSubscriptionReference = result.hasSubscriptionReference || part.hasSubscriptionReference;
    result.provisional = result.provisional || part.provisional;
    for (const [currency, bucket] of Object.entries(part.byCurrency)) {
      const target = result.byCurrency[currency] ??= {
        currency,
        total: 0,
        inputCost: 0,
        outputCost: 0,
        cacheReadCost: 0,
        cacheWriteCost: 0,
        knownRequests: 0,
        partialRequests: 0,
        freeRequests: 0,
        subscriptionReferenceRequests: 0,
        sources: [],
        hasEstimated: false,
        hasSubscriptionReference: false,
        incomplete: false,
      };
      target.total = roundCostAmount(target.total + bucket.total);
      target.inputCost = roundCostAmount(target.inputCost + bucket.inputCost);
      target.outputCost = roundCostAmount(target.outputCost + bucket.outputCost);
      target.cacheReadCost = roundCostAmount(target.cacheReadCost + bucket.cacheReadCost);
      target.cacheWriteCost = roundCostAmount(target.cacheWriteCost + bucket.cacheWriteCost);
      target.knownRequests += bucket.knownRequests;
      target.partialRequests += bucket.partialRequests;
      target.freeRequests += bucket.freeRequests;
      target.subscriptionReferenceRequests += bucket.subscriptionReferenceRequests;
      target.hasEstimated = target.hasEstimated || bucket.hasEstimated;
      target.hasSubscriptionReference = target.hasSubscriptionReference || bucket.hasSubscriptionReference;
      target.incomplete = target.incomplete || bucket.incomplete;
      for (const s of bucket.sources) {
        if (!target.sources.includes(s)) target.sources.push(s);
      }
    }
  }
  return finalizeMultiCurrencySummary(result);
}

/**
 * 仅在调用方提供了明确汇率、时间和来源时，为多币种汇总附带换算参考总额（始终标记 estimated=true）。
 * - 原币种等于目标币种时绝不重复换算；
 * - 多币种各自按有效汇率换算后使用定点整数缩放累加，杜绝浮点累计误差；
 * - 缺少汇率的币种绝不硬算，列在 unconvertedCurrencies 中。
 */
export function attachConvertedCostEstimate(
  summary: MultiCurrencyCostSummary,
  targetCurrency: string,
  rates: readonly ExchangeRateRef[],
  options?: { rateBasis?: 'historical_snapshot' | 'current_reference' | 'mixed' },
): MultiCurrencyCostSummary {
  const target = normalizeCurrencyCode(targetCurrency, 'USD');
  const currencies = Object.keys(summary.byCurrency);
  if (!currencies.length) return summary;
  let scaledTotal = 0;
  const used: ExchangeRateRef[] = [];
  const unconverted: string[] = [];
  for (const currency of currencies) {
    const bucket = summary.byCurrency[currency];
    if (currency === target) {
      scaledTotal += Math.round(bucket.total * 100_000_000);
      continue;
    }
    const direct = rates.find(r =>
      normalizeCurrencyCode(r.from) === currency &&
      normalizeCurrencyCode(r.to) === target &&
      Number.isFinite(r.rate) && r.rate > 0,
    );
    if (direct) {
      scaledTotal += Math.round(bucket.total * direct.rate * 100_000_000);
      used.push(direct);
    } else {
      unconverted.push(currency);
    }
  }
  return {
    ...summary,
    convertedEstimate: {
      currency: target,
      total: roundCostAmount(scaledTotal / 100_000_000),
      estimated: true,
      ratesUsed: used,
      ...(unconverted.length ? { unconvertedCurrencies: unconverted } : {}),
      ...(options?.rateBasis ? { rateBasis: options.rateBasis } : {}),
    },
  };
}

/** 已归档历史请求的按目标显示币种冻结汇率聚合桶（与有限明细窗口解耦，O(1) 体积）。 */
export interface ArchivedConversionBucket {
  /** 按结算时冻结汇率换算后的目标币种累加总额（定点 1e8 缩放防浮点累计误差）。 */
  snapshotConvertedTotal: number;
  /** 参与冻结快照换算的去重汇率列表（上限保留 32 条代表汇率，防极端长任务膨胀）。 */
  snapshotRatesUsed: ExchangeRateRef[];
  /** 结算时缺少目标币种冻结快照的原币种累加总额（展示时走 fallbackRates 并标 current_reference/mixed）。 */
  fallbackSourceTotals: Record<string, number>;
  /** 原币种本身就是目标币种的已归档累加总额（绝不重复换算）。 */
  nativeTargetTotal: number;
  /** 是否存在与目标币种不同的已归档有金额请求。 */
  sawForeignCurrency: boolean;
}

export type ArchivedConversionLedger = Record<string, ArchivedConversionBucket>;

const MAX_ARCHIVED_SNAPSHOT_RATES = 32;

function exchangeRateKey(rate: ExchangeRateRef): string {
  return `${normalizeCurrencyCode(rate.from)}->${normalizeCurrencyCode(rate.to)}:${rate.rate}:${rate.effectiveDate ?? ''}:${rate.source}`;
}

/**
 * 将一条被淘汰出有限明细窗口的历史请求并入或扣减自冻结汇率归档账本（原地更新并返回）。
 * - multiplier=1：归档并入；multiplier=-1：归档请求收到补报或更权威覆盖时先撤销旧值再并入新值；
 * - 原币种等于目标币种时累加到 nativeTargetTotal，绝不重复换算；
 * - 异币种有冻结快照时立即按冻结汇率定点累加到 snapshotConvertedTotal，后续现时汇率变化永不改写；
 * - 异币种无冻结快照时累加原币种到 fallbackSourceTotals，展示时再按 fallbackRates 换算并标注 mixed/current_reference。
 */
export function addBreakdownToArchivedConversionLedger(
  ledger: ArchivedConversionLedger,
  breakdown: RequestCostBreakdown,
  defaultTargetCurrencies: readonly string[] = ['USD', 'CNY'],
  multiplier: 1 | -1 = 1,
): ArchivedConversionLedger {
  if (breakdown.total === null || !Number.isFinite(breakdown.total)) return ledger;
  const srcCurrency = normalizeCurrencyCode(breakdown.currency, 'USD');
  const targets = new Set<string>(defaultTargetCurrencies.map(c => normalizeCurrencyCode(c, 'USD')));
  for (const r of breakdown.exchangeRatesSnapshot ?? []) {
    targets.add(normalizeCurrencyCode(r.to, 'USD'));
  }

  for (const target of targets) {
    let bucket = ledger[target];
    if (!bucket) {
      if (multiplier < 0) continue;
      bucket = {
        snapshotConvertedTotal: 0,
        snapshotRatesUsed: [],
        fallbackSourceTotals: {},
        nativeTargetTotal: 0,
        sawForeignCurrency: false,
      };
      ledger[target] = bucket;
    }
    if (srcCurrency === target) {
      const scaled = Math.round(bucket.nativeTargetTotal * 100_000_000) + multiplier * Math.round(breakdown.total * 100_000_000);
      bucket.nativeTargetTotal = Math.max(0, roundCostAmount(scaled / 100_000_000));
      continue;
    }
    const snapRate = breakdown.exchangeRatesSnapshot?.find(r =>
      normalizeCurrencyCode(r.from) === srcCurrency &&
      normalizeCurrencyCode(r.to) === target &&
      Number.isFinite(r.rate) && r.rate > 0,
    );
    if (snapRate) {
      const scaled = Math.round(bucket.snapshotConvertedTotal * 100_000_000) + multiplier * Math.round(breakdown.total * snapRate.rate * 100_000_000);
      bucket.snapshotConvertedTotal = Math.max(0, roundCostAmount(scaled / 100_000_000));
      if (multiplier > 0) {
        const key = exchangeRateKey(snapRate);
        if (bucket.snapshotRatesUsed.length < MAX_ARCHIVED_SNAPSHOT_RATES && !bucket.snapshotRatesUsed.some(r => exchangeRateKey(r) === key)) {
          bucket.snapshotRatesUsed.push({ ...snapRate });
        }
      } else if (bucket.snapshotConvertedTotal === 0) {
        bucket.snapshotRatesUsed = [];
      }
    } else {
      const prev = bucket.fallbackSourceTotals[srcCurrency] ?? 0;
      const scaled = Math.round(prev * 100_000_000) + multiplier * Math.round(breakdown.total * 100_000_000);
      const next = Math.max(0, roundCostAmount(scaled / 100_000_000));
      if (next > 0) {
        bucket.fallbackSourceTotals[srcCurrency] = next;
      } else {
        delete bucket.fallbackSourceTotals[srcCurrency];
      }
    }
    if (multiplier > 0) {
      bucket.sawForeignCurrency = true;
    } else {
      bucket.sawForeignCurrency = bucket.snapshotConvertedTotal > 0 || Object.keys(bucket.fallbackSourceTotals).length > 0;
    }
  }
  return ledger;
}

/**
 * 基于每笔请求结算时冻结的 exchangeRatesSnapshot 逐笔换算并聚合为目标显示币种估算值。
 * - 先合并已归档历史请求（archivedLedgers），再叠加仍在有限明细窗口内的请求（breakdowns）；
 * - 同币种请求直接定点累加，绝不重复换算；
 * - 异币种请求优先采用其冻结快照汇率（historical_snapshot），仅无快照时回退到 fallbackRates（current_reference）；
 * - 两者同时出现标记为 mixed；缺失任何可用汇率的币种列入 unconvertedCurrencies，绝不伪造金额。
 * - 若集合中不存在与目标币种不同的已定额请求，则返回 undefined。
 */
export function computeHistoricalConvertedEstimate(
  breakdowns: ReadonlyArray<RequestCostBreakdown>,
  targetCurrency: string,
  fallbackRates?: readonly ExchangeRateRef[],
  archivedLedgers?: ReadonlyArray<ArchivedConversionLedger | undefined>,
): MultiCurrencyCostSummary['convertedEstimate'] | undefined {
  const target = normalizeCurrencyCode(targetCurrency, 'USD');
  let scaledTotal = 0;
  let sawForeignCurrency = false;
  let usedSnapshot = false;
  let usedFallback = false;
  const ratesUsed: ExchangeRateRef[] = [];
  const rateKeys = new Set<string>();
  const unconverted = new Set<string>();

  const pushRate = (rate: ExchangeRateRef) => {
    const key = exchangeRateKey(rate);
    if (!rateKeys.has(key)) {
      rateKeys.add(key);
      ratesUsed.push(rate);
    }
  };

  for (const ledger of archivedLedgers ?? []) {
    const bucket = ledger?.[target];
    if (!bucket) continue;
    if (bucket.nativeTargetTotal > 0) {
      scaledTotal += Math.round(bucket.nativeTargetTotal * 100_000_000);
    }
    if (bucket.sawForeignCurrency) sawForeignCurrency = true;
    if (bucket.snapshotRatesUsed.length > 0 || bucket.snapshotConvertedTotal > 0) {
      scaledTotal += Math.round(bucket.snapshotConvertedTotal * 100_000_000);
      usedSnapshot = true;
      for (const r of bucket.snapshotRatesUsed) pushRate(r);
    }
    for (const [rawSrc, amount] of Object.entries(bucket.fallbackSourceTotals)) {
      if (!Number.isFinite(amount) || amount <= 0) continue;
      const srcCurrency = normalizeCurrencyCode(rawSrc, 'USD');
      const fbRate = fallbackRates?.find(r =>
        normalizeCurrencyCode(r.from) === srcCurrency &&
        normalizeCurrencyCode(r.to) === target &&
        Number.isFinite(r.rate) && r.rate > 0,
      );
      if (fbRate) {
        scaledTotal += Math.round(amount * fbRate.rate * 100_000_000);
        usedFallback = true;
        pushRate(fbRate);
      } else {
        unconverted.add(srcCurrency);
      }
    }
  }

  for (const b of breakdowns) {
    if (b.total === null || !Number.isFinite(b.total)) continue;
    const srcCurrency = normalizeCurrencyCode(b.currency, 'USD');
    if (srcCurrency === target) {
      scaledTotal += Math.round(b.total * 100_000_000);
      continue;
    }
    sawForeignCurrency = true;
    const snapRate = b.exchangeRatesSnapshot?.find(r =>
      normalizeCurrencyCode(r.from) === srcCurrency &&
      normalizeCurrencyCode(r.to) === target &&
      Number.isFinite(r.rate) && r.rate > 0,
    );
    if (snapRate) {
      scaledTotal += Math.round(b.total * snapRate.rate * 100_000_000);
      usedSnapshot = true;
      pushRate(snapRate);
      continue;
    }
    const fbRate = fallbackRates?.find(r =>
      normalizeCurrencyCode(r.from) === srcCurrency &&
      normalizeCurrencyCode(r.to) === target &&
      Number.isFinite(r.rate) && r.rate > 0,
    );
    if (fbRate) {
      scaledTotal += Math.round(b.total * fbRate.rate * 100_000_000);
      usedFallback = true;
      pushRate(fbRate);
    } else {
      unconverted.add(srcCurrency);
    }
  }

  if (!sawForeignCurrency) return undefined;
  if (ratesUsed.length === 0 && unconverted.size === 0) return undefined;
  const rateBasis: 'historical_snapshot' | 'current_reference' | 'mixed' | undefined =
    usedSnapshot && usedFallback
      ? 'mixed'
      : usedSnapshot
        ? 'historical_snapshot'
        : usedFallback
          ? 'current_reference'
          : undefined;
  return {
    currency: target,
    total: roundCostAmount(scaledTotal / 100_000_000),
    estimated: true,
    ratesUsed,
    ...(unconverted.size > 0 ? { unconvertedCurrencies: [...unconverted] } : {}),
    ...(rateBasis ? { rateBasis } : {}),
  };
}
