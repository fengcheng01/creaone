/**
 * CreaOne 统一费用格式化纯工具（零独立重算逻辑，零 React 依赖，可被 Node 单测直接引用）。
 *
 * 所有展示金额必须直接消费后端 TaskBudgetLedger 下发的冻结快照与 MultiCurrencyCostSummary，
 * 前端严禁自行用 token * 单价二次计算费用。
 * 默认全局显示币种为 USD（$），可全局切换为 CNY（¥），原始定价、原始币种与历史账本永久不变。
 */

import type {
  BillingMode,
  CurrencyCostTotals,
  DisplayCurrency,
  ExchangeRateRef,
  ExchangeRateStatus,
  ModelPricingRecord,
  MultiCurrencyCostSummary,
  PricingSource,
  RequestCostStatus,
} from "../types/contract";

export interface CostDisplayContext {
  displayCurrency: DisplayCurrency;
  rates: readonly ExchangeRateRef[];
  rateStatus?: ExchangeRateStatus | null;
}

const DEFAULT_COST_DISPLAY_CONTEXT: CostDisplayContext = {
  displayCurrency: "USD",
  rates: [],
  rateStatus: null,
};

let globalCostDisplayContext: CostDisplayContext = DEFAULT_COST_DISPLAY_CONTEXT;
const contextListeners = new Set<() => void>();

/** 更新全局费用显示上下文（币种与当前有效汇率），并通知所有订阅组件同步重渲染。 */
export function setGlobalCostDisplayContext(next: CostDisplayContext): void {
  globalCostDisplayContext = next;
  for (const listener of contextListeners) listener();
}

/** 读取当前全局费用显示上下文（默认 USD）。 */
export function getGlobalCostDisplayContext(): CostDisplayContext {
  return globalCostDisplayContext;
}

/** 订阅全局费用显示上下文变更（供 useSyncExternalStore 使用）。 */
export function subscribeCostDisplayContext(listener: () => void): () => void {
  contextListeners.add(listener);
  return () => {
    contextListeners.delete(listener);
  };
}

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  USD: "$",
  CNY: "¥",
  RMB: "¥",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
};

function normalizeCurrency(currency: string | undefined): string {
  return (currency || "USD").trim().toUpperCase();
}

/** 格式化单币种金额数字（小额保留 4 位小数；非零极小金额 `< 0.0001` 显示 `<$0.0001` / `<¥0.0001`，绝不误舍为 0）。 */
export function formatCurrencyAmount(amount: number, currency: string): string {
  const code = normalizeCurrency(currency);
  const symbol = CURRENCY_SYMBOLS[code] ?? `${code} `;
  if (!Number.isFinite(amount) || amount === 0) return `${symbol}0.00`;
  const abs = Math.abs(amount);
  if (abs < 0.0001) return `${amount < 0 ? "-" : ""}<${symbol}0.0001`;
  if (abs < 0.01) return `${symbol}${amount.toFixed(4)}`;
  return `${symbol}${amount.toFixed(2)}`;
}

/** 按给定显示上下文尝试将单个金额换算至目标币种；同币种不重复换算，缺汇率返回 null。 */
export function convertAmountForDisplay(
  amount: number,
  fromCurrency: string,
  ctx?: CostDisplayContext,
): { currency: string; amount: number; converted: boolean; rateUsed?: ExchangeRateRef } | null {
  if (!Number.isFinite(amount)) return null;
  const active = ctx ?? globalCostDisplayContext;
  const from = normalizeCurrency(fromCurrency);
  const to = normalizeCurrency(active.displayCurrency);
  if (from === to) return { currency: to, amount, converted: false };
  const rateUsed = active.rates.find(r =>
    normalizeCurrency(r.from) === from &&
    normalizeCurrency(r.to) === to &&
    Number.isFinite(r.rate) && r.rate > 0,
  );
  if (!rateUsed) return null;
  const scaled = Math.round(amount * 100_000_000 * rateUsed.rate) / 100_000_000;
  return { currency: to, amount: scaled, converted: true, rateUsed };
}

/** 格式化单一原始金额（优先按全局显示币种展示，缺汇率时保留原币种绝不伪造）。 */
export function formatDisplayAmount(
  amount: number,
  fromCurrency: string,
  ctx?: CostDisplayContext,
): string {
  const converted = convertAmountForDisplay(amount, fromCurrency, ctx);
  if (!converted) return formatCurrencyAmount(amount, fromCurrency);
  return `${converted.converted ? "≈" : ""}${formatCurrencyAmount(converted.amount, converted.currency)}`;
}

/** 格式化汇率来源中文短标签。 */
export function formatExchangeRateSourceLabel(source: string | undefined): string {
  switch (source) {
    case "manual":
      return "手动覆盖";
    case "live":
      return "在线参考";
    case "cached":
      return "本地缓存";
    case "stale_cache":
      return "过期缓存（待刷新）";
    case "unavailable":
      return "暂无可用汇率";
    default:
      return source || "参考汇率";
  }
}

/** 格式化价格来源中文短标签。 */
export function formatPricingSourceLabel(source: PricingSource | undefined): string {
  switch (source) {
    case "user":
      return "自定义";
    case "provider_quote":
      return "渠道价";
    case "official":
      return "官方参考";
    case "models_dev":
      return "models.dev 参考";
    case "subscription":
      return "订阅制";
    default:
      return "未知";
  }
}

/** 格式化计费模式中文短标签。 */
export function formatBillingModeLabel(mode: BillingMode | undefined): string {
  switch (mode) {
    case "payg":
      return "按量";
    case "free":
      return "免费";
    case "subscription":
      return "订阅/Token Plan";
    case "prepaid":
      return "预付额度";
    default:
      return "未知";
  }
}

/** 格式化模型单价紧凑摘要（供模型清单行展示，每百万 Token；按全局显示币种呈现，tooltip 保留原始定价与来源）。 */
export function formatModelPriceTag(
  pricing: ModelPricingRecord | undefined,
  ctx?: CostDisplayContext,
): {
  label: string;
  tone: "verified" | "reference" | "free" | "subscription" | "unknown";
  tooltip: string;
} {
  if (!pricing || pricing.source === "unknown" || pricing.billingMode === "unknown") {
    return {
      label: "价格未知",
      tone: "unknown",
      tooltip: "暂未获取到该模型的可靠价格，缺失价格绝不当作 0",
    };
  }
  if (pricing.billingMode === "free") {
    return {
      label: "免费",
      tone: "free",
      tooltip: `计费模式：免费 · 来源：${formatPricingSourceLabel(pricing.source)}`,
    };
  }
  const active = ctx ?? globalCostDisplayContext;
  const origCurrency = normalizeCurrency(pricing.currency);
  const targetCurrency = normalizeCurrency(active.displayCurrency);
  const showConverted = origCurrency !== targetCurrency && active.rates.some(r =>
    normalizeCurrency(r.from) === origCurrency && normalizeCurrency(r.to) === targetCurrency && r.rate > 0,
  );
  const fmtUnit = (val: number | undefined) => val !== undefined ? formatCurrencyAmount(val, origCurrency) : "?";
  const fmtDisplayUnit = (val: number | undefined) => val !== undefined ? formatDisplayAmount(val, origCurrency, active) : "?";

  const origIn = fmtUnit(pricing.inputPerMillion);
  const origOut = fmtUnit(pricing.outputPerMillion);
  const inText = showConverted ? fmtDisplayUnit(pricing.inputPerMillion) : origIn;
  const outText = showConverted ? fmtDisplayUnit(pricing.outputPerMillion) : origOut;

  const src = formatPricingSourceLabel(pricing.source);
  const parts = [`原始输入 ${origIn}/M`, `原始输出 ${origOut}/M`];
  if (pricing.cacheReadPerMillion !== undefined) {
    parts.push(`缓存读 ${formatCurrencyAmount(pricing.cacheReadPerMillion, origCurrency)}/M`);
  }
  if (pricing.cacheWritePerMillion !== undefined) {
    parts.push(`缓存写 ${formatCurrencyAmount(pricing.cacheWritePerMillion, origCurrency)}/M`);
  }
  if (showConverted) {
    const rate = active.rates.find(r => normalizeCurrency(r.from) === origCurrency && normalizeCurrency(r.to) === targetCurrency);
    if (rate) {
      parts.push(`显示按 ${origCurrency}→${targetCurrency} = ${rate.rate}（${formatExchangeRateSourceLabel(rate.source)}${rate.effectiveDate ? ` ${rate.effectiveDate}` : ""}）`);
    }
  }
  if (pricing.billingMode === "subscription") {
    return {
      label: `订阅 · 参考 ${inText}/${outText}`,
      tone: "subscription",
      tooltip: `订阅制/Token Plan（按量参考估算，非实际扣费）\n${parts.join(" · ")}\n来源：${src} · 原始币种：${origCurrency}`,
    };
  }
  const tone = pricing.verified ? "verified" : "reference";
  return {
    label: `${inText}/${outText}${pricing.verified ? "" : " 参考"}`,
    tone,
    tooltip: `${parts.join(" · ")}\n来源：${src} · 原始币种：${origCurrency}${pricing.verified ? "" : "（仅供估算参考，非渠道实际账单）"}`,
  };
}

/** 格式化单币种汇总条目（仅当确有 >0 的已知确定费用且另有未知部分时才显示“至少 X”）。 */
function formatBucketAmount(bucket: CurrencyCostTotals, hasUnknownElsewhere: boolean): string {
  const amt = formatCurrencyAmount(bucket.total, bucket.currency);
  if (bucket.incomplete || hasUnknownElsewhere) {
    return bucket.total > 0 ? `至少 ${amt}` : "部分未知";
  }
  return amt;
}

/** 检查多币种汇总是否包含任何已记录的请求（含免费/参考/已知）。 */
export function hasCostSummaryData(summary: MultiCurrencyCostSummary | undefined | null): boolean {
  if (!summary) return false;
  return Object.keys(summary.byCurrency).length > 0 || summary.unknownRequests > 0 || summary.partialRequests > 0;
}

/** 清除统计快照中残留的上一轮费用汇总（保留会话累计及其他字段），供新轮次启动时调用。 */
export function clearTurnCostFromStats<T extends { turnCostSummary?: MultiCurrencyCostSummary }>(stats: T): T {
  if (!("turnCostSummary" in stats) || stats.turnCostSummary === undefined) return stats;
  const next = { ...stats };
  delete next.turnCostSummary;
  return next;
}

/**
 * 解析界面实际可展示的本轮费用汇总：
 * 流式阶段若后端尚未推送本轮新统计，严禁把上一轮 turnCostSummary 当成本轮。
 */
export function resolveEffectiveTurnCostSummary(params: {
  stats?: { turnCostSummary?: MultiCurrencyCostSummary };
  isStreaming: boolean;
  currentTurnStatsAvailable?: boolean;
}): MultiCurrencyCostSummary | undefined {
  if (params.isStreaming && !params.currentTurnStatsAvailable) return undefined;
  return params.stats?.turnCostSummary;
}

/**
 * 根据显示上下文计算目标显示币种下的换算聚合结果（仅展示层使用，绝不改写原始 summary.byCurrency）。
 * - 若有后端预计算的同目标币种 convertedEstimate 且无新手动汇率覆盖，优先复用；
 * - 若原币种全部等于目标币种，直接返回原值不触发换算；
 * - 缺汇率时返回 unconvertedCurrencies，绝不伪造换算值。
 */
export function resolveConvertedDisplayTotal(
  summary: MultiCurrencyCostSummary,
  ctx?: CostDisplayContext,
): {
  currency: string;
  total: number;
  converted: boolean;
  unconvertedCurrencies: string[];
  ratesUsed: ExchangeRateRef[];
  rateBasis?: "historical_snapshot" | "current_reference" | "mixed";
} {
  const active = ctx ?? globalCostDisplayContext;
  const target = normalizeCurrency(active.displayCurrency);
  const buckets = Object.values(summary.byCurrency);
  if (!buckets.length) {
    return { currency: target, total: 0, converted: false, unconvertedCurrencies: [], ratesUsed: [] };
  }
  const allSameCurrency = buckets.every(b => normalizeCurrency(b.currency) === target);
  if (allSameCurrency) {
    const scaled = buckets.reduce((sum, b) => sum + Math.round(b.total * 100_000_000), 0);
    return { currency: target, total: scaled / 100_000_000, converted: false, unconvertedCurrencies: [], ratesUsed: [] };
  }
  // 优先保留后端按每笔请求冻结汇率快照聚合的结果（historical_snapshot / mixed），严禁被现时汇率改写历史金额。
  if (
    summary.convertedEstimate &&
    normalizeCurrency(summary.convertedEstimate.currency) === target &&
    (summary.convertedEstimate.rateBasis === "historical_snapshot" ||
      summary.convertedEstimate.rateBasis === "mixed")
  ) {
    return {
      currency: target,
      total: summary.convertedEstimate.total,
      converted: summary.convertedEstimate.ratesUsed.length > 0,
      unconvertedCurrencies: summary.convertedEstimate.unconvertedCurrencies ?? [],
      ratesUsed: summary.convertedEstimate.ratesUsed,
      rateBasis: summary.convertedEstimate.rateBasis,
    };
  }
  // 仅当无匹配目标币种的历史快照聚合结果时（如纯无快照旧记录或刚切换显示币种），才使用当前参考汇率换算预览。
  if (active.rates.length > 0) {
    let scaledTotal = 0;
    const ratesUsed: ExchangeRateRef[] = [];
    const unconvertedCurrencies: string[] = [];
    for (const bucket of buckets) {
      const code = normalizeCurrency(bucket.currency);
      if (code === target) {
        scaledTotal += Math.round(bucket.total * 100_000_000);
        continue;
      }
      const direct = active.rates.find(r =>
        normalizeCurrency(r.from) === code &&
        normalizeCurrency(r.to) === target &&
        Number.isFinite(r.rate) && r.rate > 0,
      );
      if (direct) {
        scaledTotal += Math.round(bucket.total * direct.rate * 100_000_000);
        ratesUsed.push(direct);
      } else {
        unconvertedCurrencies.push(code);
      }
    }
    if (ratesUsed.length > 0 || unconvertedCurrencies.length < buckets.length) {
      return {
        currency: target,
        total: scaledTotal / 100_000_000,
        converted: ratesUsed.length > 0,
        unconvertedCurrencies,
        ratesUsed,
        rateBasis: "current_reference",
      };
    }
  }
  if (summary.convertedEstimate && normalizeCurrency(summary.convertedEstimate.currency) === target) {
    return {
      currency: target,
      total: summary.convertedEstimate.total,
      converted: summary.convertedEstimate.ratesUsed.length > 0,
      unconvertedCurrencies: summary.convertedEstimate.unconvertedCurrencies ?? [],
      ratesUsed: summary.convertedEstimate.ratesUsed,
      rateBasis: summary.convertedEstimate.rateBasis,
    };
  }
  return {
    currency: target,
    total: 0,
    converted: false,
    unconvertedCurrencies: buckets.map(b => normalizeCurrency(b.currency)).filter(c => c !== target),
    ratesUsed: [],
  };
}

/** 格式化多币种费用汇总紧凑文本（遵循全局显示币种，无可用汇率时保留原币种绝不直接相加）。 */
export function formatMultiCurrencyCostSummary(
  summary: MultiCurrencyCostSummary | undefined | null,
  ctx?: CostDisplayContext,
): string {
  if (!summary || !hasCostSummaryData(summary)) return "未知";
  const buckets = Object.values(summary.byCurrency);
  if (!buckets.length) return "未知";

  const hasUnknown = summary.unknownRequests > 0;
  const hasIncomplete = buckets.some(b => b.incomplete) || hasUnknown;
  if (summary.status === "free") return "免费";

  const active = ctx ?? globalCostDisplayContext;
  const resolved = resolveConvertedDisplayTotal(summary, active);
  const canShowPrimaryConverted = resolved.converted && resolved.unconvertedCurrencies.length === 0;

  let currencyText: string;
  if (canShowPrimaryConverted) {
    const convAmt = formatCurrencyAmount(resolved.total, resolved.currency);
    currencyText = hasIncomplete
      ? (resolved.total > 0 ? `至少 ≈${convAmt}` : "部分未知")
      : `≈${convAmt}`;
  } else {
    currencyText = buckets
      .map(b => formatBucketAmount(b, hasUnknown))
      .join(" + ");
  }

  const tags: string[] = [];
  if (summary.provisional) tags.push("暂估");
  if (summary.hasSubscriptionReference) tags.push("按量参考估算，非实际扣费");
  else if (summary.hasEstimated) tags.push("估算");
  else if (summary.status === "partial") tags.push("部分未知");

  if (!canShowPrimaryConverted && summary.convertedEstimate && resolved.ratesUsed.length === 0 && !active.rates.length) {
    const conv = formatCurrencyAmount(summary.convertedEstimate.total, summary.convertedEstimate.currency);
    tags.push(`折合约 ${conv} 估算`);
  } else if (
    !canShowPrimaryConverted &&
    resolved.unconvertedCurrencies.length > 0 &&
    active.rates.length === 0 &&
    (active.rateStatus?.unavailable === true || active.displayCurrency === "CNY")
  ) {
    tags.push(`待换算为 ${active.displayCurrency}`);
  }

  return tags.length ? `${currencyText}（${tags.join(" · ")}）` : currencyText;
}

/** 格式化会话底栏单行金额标签（如：本轮 $0.02 · 累计 $0.18（估算））。 */
export function formatSessionCostPill(
  turnSummary: MultiCurrencyCostSummary | undefined | null,
  sessionSummary: MultiCurrencyCostSummary | undefined | null,
  options?: { streaming?: boolean; displayContext?: CostDisplayContext },
): { text: string; tone: RequestCostStatus | "empty"; hasData: boolean } {
  const hasTurn = hasCostSummaryData(turnSummary);
  const hasSession = hasCostSummaryData(sessionSummary);
  if (!hasTurn && !hasSession) {
    return { text: "费用未知", tone: "unknown", hasData: false };
  }
  const turnText = hasTurn
    ? formatMultiCurrencyCostSummary(options?.streaming && turnSummary ? { ...turnSummary, provisional: true } : turnSummary, options?.displayContext)
    : (options?.streaming ? "暂估中" : "—");
  const sessionText = hasSession ? formatMultiCurrencyCostSummary(sessionSummary, options?.displayContext) : "未知";
  const tone: RequestCostStatus = sessionSummary?.status ?? turnSummary?.status ?? "unknown";
  return {
    text: `本轮 ${turnText} · 累计 ${sessionText}`,
    tone,
    hasData: true,
  };
}

/** 格式化精简底栏的单行本轮费用摘要（如：$0.02 / ≈¥0.16 / 计费中… / 费用未知）。 */
export function formatFooterCostChip(
  turnSummary: MultiCurrencyCostSummary | undefined | null,
  sessionSummary: MultiCurrencyCostSummary | undefined | null,
  options?: { streaming?: boolean; displayContext?: CostDisplayContext },
): { text: string; isEstimated: boolean; hasTurnData: boolean; tone: "normal" | "estimated" | "muted" } {
  const hasTurn = hasCostSummaryData(turnSummary);
  const hasSession = hasCostSummaryData(sessionSummary);
  if (options?.streaming && !hasTurn) {
    return { text: "计费中…", isEstimated: false, hasTurnData: false, tone: "muted" };
  }
  if (hasTurn && turnSummary) {
    if (turnSummary.status === "free") {
      return { text: "免费", isEstimated: false, hasTurnData: true, tone: "normal" };
    }
    const buckets = Object.values(turnSummary.byCurrency);
    if (!buckets.length) {
      return { text: "费用未知", isEstimated: false, hasTurnData: false, tone: "muted" };
    }
    const hasUnknown = turnSummary.unknownRequests > 0;
    const hasIncomplete = buckets.some(b => b.incomplete) || hasUnknown;
    const resolved = resolveConvertedDisplayTotal(turnSummary, options?.displayContext);
    const canShowPrimaryConverted = resolved.converted && resolved.unconvertedCurrencies.length === 0;
    const isEstimated = Boolean(
      options?.streaming ||
      canShowPrimaryConverted ||
      turnSummary.provisional ||
      turnSummary.hasEstimated ||
      turnSummary.hasSubscriptionReference ||
      turnSummary.status === "estimated" ||
      turnSummary.status === "subscription_reference",
    );
    let amountText: string;
    if (canShowPrimaryConverted) {
      const amt = formatCurrencyAmount(resolved.total, resolved.currency);
      amountText = hasIncomplete ? (resolved.total > 0 ? `至少 ${amt}` : "部分未知") : amt;
    } else {
      amountText = buckets
        .map(bucket => {
          const amt = formatCurrencyAmount(bucket.total, bucket.currency);
          if (bucket.incomplete || hasUnknown) {
            return bucket.total > 0 ? `至少 ${amt}` : "部分未知";
          }
          return amt;
        })
        .join(" + ");
    }
    const onlyUnknownText = amountText === "部分未知";
    const text = isEstimated && !onlyUnknownText
      ? (amountText.startsWith("至少 ") ? `至少 ≈${amountText.slice(3)}` : `≈${amountText}`)
      : amountText;
    return {
      text,
      isEstimated,
      hasTurnData: true,
      tone: isEstimated || onlyUnknownText ? "estimated" : "normal",
    };
  }
  if (hasSession) {
    // 空闲且无本轮费用时绝不拿累计费用冒充本轮。
    return { text: "本轮 —", isEstimated: false, hasTurnData: false, tone: "muted" };
  }
  return { text: "费用未知", isEstimated: false, hasTurnData: false, tone: "muted" };
}
