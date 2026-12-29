/**
 * CreaOne 统一费用格式化纯工具（零独立重算逻辑）。
 *
 * 所有展示金额必须直接消费后端 TaskBudgetLedger 下发的冻结快照与 MultiCurrencyCostSummary，
 * 前端严禁自行用 token * 单价二次计算费用。
 */

import type {
  BillingMode,
  CurrencyCostTotals,
  ModelPricingRecord,
  MultiCurrencyCostSummary,
  PricingSource,
  RequestCostStatus,
} from "../types/contract";

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  USD: "$",
  CNY: "¥",
  RMB: "¥",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
};

/** 格式化单币种金额数字（小额保留 4 位小数，常规保留 2–3 位）。 */
export function formatCurrencyAmount(amount: number, currency: string): string {
  const code = (currency || "USD").trim().toUpperCase();
  const symbol = CURRENCY_SYMBOLS[code] ?? `${code} `;
  if (!Number.isFinite(amount)) return `${symbol}0.00`;
  if (amount === 0) return `${symbol}0.00`;
  if (Math.abs(amount) < 0.01) return `${symbol}${amount.toFixed(4)}`;
  return `${symbol}${amount.toFixed(2)}`;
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

/** 格式化模型单价紧凑摘要（供模型清单行展示，每百万 Token）。 */
export function formatModelPriceTag(pricing: ModelPricingRecord | undefined): {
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
  const currency = pricing.currency || "USD";
  const inText = pricing.inputPerMillion !== undefined ? formatCurrencyAmount(pricing.inputPerMillion, currency) : "?";
  const outText = pricing.outputPerMillion !== undefined ? formatCurrencyAmount(pricing.outputPerMillion, currency) : "?";
  const src = formatPricingSourceLabel(pricing.source);
  const parts = [`输入 ${inText}/M`, `输出 ${outText}/M`];
  if (pricing.cacheReadPerMillion !== undefined) {
    parts.push(`缓存读 ${formatCurrencyAmount(pricing.cacheReadPerMillion, currency)}/M`);
  }
  if (pricing.cacheWritePerMillion !== undefined) {
    parts.push(`缓存写 ${formatCurrencyAmount(pricing.cacheWritePerMillion, currency)}/M`);
  }
  if (pricing.billingMode === "subscription") {
    return {
      label: `订阅 · 参考 ${inText}/${outText}`,
      tone: "subscription",
      tooltip: `订阅制/Token Plan（按量参考估算，非实际扣费）\n${parts.join(" · ")}\n来源：${src}`,
    };
  }
  const tone = pricing.verified ? "verified" : "reference";
  return {
    label: `${inText}/${outText}${pricing.verified ? "" : " 参考"}`,
    tone,
    tooltip: `${parts.join(" · ")}\n来源：${src}${pricing.verified ? "" : "（仅供估算参考，非渠道实际账单）"}`,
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

/** 格式化多币种费用汇总紧凑文本（绝不直接将不同币种相加）。 */
export function formatMultiCurrencyCostSummary(summary: MultiCurrencyCostSummary | undefined | null): string {
  if (!summary || !hasCostSummaryData(summary)) return "未知";
  const buckets = Object.values(summary.byCurrency);
  if (!buckets.length) return "未知";

  const hasUnknown = summary.unknownRequests > 0;
  const isAllFree = summary.status === "free";
  if (isAllFree) return "免费";

  const currencyText = buckets
    .map(b => formatBucketAmount(b, hasUnknown))
    .join(" + ");

  const tags: string[] = [];
  if (summary.provisional) tags.push("暂估");
  if (summary.hasSubscriptionReference) tags.push("按量参考估算，非实际扣费");
  else if (summary.hasEstimated) tags.push("估算");
  else if (summary.status === "partial") tags.push("部分未知");

  if (summary.convertedEstimate) {
    const conv = formatCurrencyAmount(summary.convertedEstimate.total, summary.convertedEstimate.currency);
    tags.push(`折合约 ${conv} 估算`);
  }

  return tags.length ? `${currencyText}（${tags.join(" · ")}）` : currencyText;
}

/** 格式化会话底栏单行金额标签（如：本轮 ¥0.12 · 累计 ¥1.83（估算））。 */
export function formatSessionCostPill(
  turnSummary: MultiCurrencyCostSummary | undefined | null,
  sessionSummary: MultiCurrencyCostSummary | undefined | null,
  options?: { streaming?: boolean },
): { text: string; tone: RequestCostStatus | "empty"; hasData: boolean } {
  const hasTurn = hasCostSummaryData(turnSummary);
  const hasSession = hasCostSummaryData(sessionSummary);
  if (!hasTurn && !hasSession) {
    return { text: "费用未知", tone: "unknown", hasData: false };
  }
  const turnText = hasTurn
    ? formatMultiCurrencyCostSummary(options?.streaming && turnSummary ? { ...turnSummary, provisional: true } : turnSummary)
    : (options?.streaming ? "暂估中" : "—");
  const sessionText = hasSession ? formatMultiCurrencyCostSummary(sessionSummary) : "未知";
  const tone: RequestCostStatus = sessionSummary?.status ?? turnSummary?.status ?? "unknown";
  return {
    text: `本轮 ${turnText} · 累计 ${sessionText}`,
    tone,
    hasData: true,
  };
}

/** 格式化精简底栏的单行本轮费用摘要（如：¥0.88 / ≈¥0.88 / 计费中… / 费用未知）。 */
export function formatFooterCostChip(
  turnSummary: MultiCurrencyCostSummary | undefined | null,
  sessionSummary: MultiCurrencyCostSummary | undefined | null,
  options?: { streaming?: boolean },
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
    const isEstimated = Boolean(
      options?.streaming ||
      turnSummary.provisional ||
      turnSummary.hasEstimated ||
      turnSummary.hasSubscriptionReference ||
      turnSummary.status === "estimated" ||
      turnSummary.status === "subscription_reference",
    );
    const amountText = buckets
      .map(bucket => {
        const amt = formatCurrencyAmount(bucket.total, bucket.currency);
        if (bucket.incomplete || hasUnknown) {
          return bucket.total > 0 ? `至少 ${amt}` : "部分未知";
        }
        return amt;
      })
      .join(" + ");
    const onlyUnknownText = amountText === "部分未知";
    const text = isEstimated && !onlyUnknownText ? `≈${amountText}` : amountText;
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
