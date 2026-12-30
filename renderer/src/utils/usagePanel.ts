/**
 * 任务用量与预算面板视图模型（纯函数、零 React 依赖，可被 Node 单测直接复用）。
 *
 * 严格口径约定：
 * 1. 当存在任务预算账本快照（budget）时，顶部累计区与预算进度条一律以 budget.used / limits / remaining 为唯一权威来源，
 *    严禁使用单轮 row.inputTokens + row.outputTokens 冒充任务累计；
 * 2. 本轮用量与来源明细单独归入「本轮用量与来源」，并显式标明统计范围；
 * 3. 缓存命中率严格区分「未上报」（null / unknown）、真实「0.0%」与「部分可观测」（partial）；
 * 4. 费用沿用 costFormat.ts（USD 默认、CNY 可选、历史冻结汇率快照），未知单价明确显示原因，绝不显示虚假的 $0；
 * 5. 预算进度条数值全部直接消费账本字段，绝不从百分比反推金额或 Token。
 */

import type {
  TaskBudgetBreakdownItem,
  TaskBudgetDimension,
  TaskBudgetSnapshot,
  TaskCostStatus,
  TaskUsage,
  UsageCacheCoverage,
  UsageSource,
} from "../types/contract";
import {
  formatDisplayAmount,
  formatMultiCurrencyCostSummary,
  hasCostSummaryData,
  type CostDisplayContext,
} from "./costFormat.ts";

export const USAGE_SOURCE_LABELS: Record<UsageSource, string> = {
  main: "主对话",
  subagent: "只读子代理",
  worker: "协同与编排",
  compaction: "自动压缩",
  external: "外部引擎",
};

export const USAGE_PHASE_LABELS: Record<TaskBudgetBreakdownItem["phase"], string> = {
  planning: "规划",
  implementing: "实现",
  fixing: "返工",
  reviewing: "审测",
  followup: "续发",
  compaction: "上下文压缩",
  failed_attempt: "失败尝试",
  main: "主对话",
  other: "其他",
};

const SOURCE_ORDER: UsageSource[] = ["main", "subagent", "worker", "compaction", "external"];

function trimDecimalZeros(value: string): string {
  return value.replace(/\.0+$/u, "").replace(/(\.\d*[1-9])0+$/u, "$1");
}

/** 格式化紧凑数值（保留用于主指标与进度条，精确千分位通过 Tooltip 展示）。 */
export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs < 1_000) return `${sign}${Math.round(abs).toLocaleString()}`;
  if (abs < 1_000_000) return `${sign}${trimDecimalZeros((abs / 1_000).toFixed(1))}K`;
  if (abs < 1_000_000_000) return `${sign}${trimDecimalZeros((abs / 1_000_000).toFixed(2))}M`;
  return `${sign}${trimDecimalZeros((abs / 1_000_000_000).toFixed(2))}B`;
}

/** 拆分紧凑数值的数字与单位，便于主指标用小字号呈现 K/M/B。 */
export function splitCompactNumber(value: number): { num: string; unit: string } {
  const formatted = formatCompactNumber(value);
  const match = formatted.match(/^(-?[\d.,]+)([KMB])$/u);
  if (!match) return { num: formatted, unit: "" };
  return { num: match[1], unit: match[2] };
}

/** 格式化紧凑执行耗时（如 <1s / 45s / 6m 22s / 1h 12m）。 */
export function formatCompactDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1_000) return "<1s";
  const sec = Math.floor(ms / 1_000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return `${min}m ${remSec}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h ${remMin}m`;
}

/** 格式化完整中文耗时（供 Tooltip 与无障碍文本使用）。 */
export function formatVerboseDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1_000) return "<1 秒";
  const sec = Math.floor(ms / 1_000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return `${min} 分 ${remSec} 秒`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr} 小时 ${remMin} 分 ${remSec} 秒`;
}

/** 拆分费用文本中的括号注释，避免三列主指标被长状态说明挤爆换行。 */
function splitCostText(raw: string): { primary: string; qualifier: string | null } {
  const match = raw.match(/^(.*?)（([^）]+)）$/u);
  if (!match) return { primary: raw, qualifier: null };
  return { primary: match[1].trim(), qualifier: match[2].trim() };
}

function resolveCacheDisplay(params: {
  rate: number | null | undefined;
  coverage?: UsageCacheCoverage;
  cacheReadTokens?: number;
  reportedInputTokens?: number;
  cacheCreationTokens?: number;
  scopeLabel: string;
}): {
  display: string;
  num: string;
  unit: string;
  tone: "green" | "neutral" | "muted";
  partial: boolean;
  tooltip: string;
} {
  const { rate, coverage, cacheReadTokens, reportedInputTokens, cacheCreationTokens, scopeLabel } = params;
  if (rate === null || rate === undefined || coverage === "unknown") {
    return {
      display: "未上报",
      num: "未上报",
      unit: "",
      tone: "muted",
      partial: false,
      tooltip: `${scopeLabel}：上游未上报缓存字段，不按 0% 统计`,
    };
  }
  const fixed = rate.toFixed(1);
  const partial = coverage === "partial";
  const parts: string[] = [];
  if (cacheReadTokens !== undefined && reportedInputTokens !== undefined) {
    parts.push(`缓存读 ${cacheReadTokens.toLocaleString()} / 已上报输入 ${reportedInputTokens.toLocaleString()} tok`);
  }
  if (cacheCreationTokens !== undefined && cacheCreationTokens > 0) {
    parts.push(`缓存写 ${cacheCreationTokens.toLocaleString()} tok`);
  }
  if (rate === 0) {
    return {
      display: "0.0%",
      num: "0.0",
      unit: "%",
      tone: "neutral",
      partial,
      tooltip: `${scopeLabel}：上游实报 0% 缓存命中${parts.length ? `（${parts.join(" · ")}）` : ""}${partial ? " · 部分请求未上报缓存" : ""}`,
    };
  }
  return {
    display: `${fixed}%`,
    num: fixed,
    unit: "%",
    tone: rate >= 50 ? "green" : "neutral",
    partial,
    tooltip: `${scopeLabel}：仅统计上游真实上报字段${parts.length ? `（${parts.join(" · ")}）` : ""}${partial ? " · 部分请求未上报缓存" : ""}`,
  };
}

function resolveCostDisplay(params: {
  summary?: TaskUsage["costSummary"];
  knownCostUsd?: number | null;
  status: TaskCostStatus;
  displayContext?: CostDisplayContext;
  unknownReason: string;
}): {
  label: string;
  rawText: string;
  primaryText: string;
  qualifier: string | null;
  isUnknown: boolean;
  tone: "normal" | "muted";
  tooltip: string;
} {
  const { summary, knownCostUsd, status, displayContext, unknownReason } = params;
  const label = status === "exact" ? "已确认费用" : "估算费用";
  if (hasCostSummaryData(summary)) {
    const raw = formatMultiCurrencyCostSummary(summary, displayContext);
    if (raw === "未知") {
      return {
        label,
        rawText: "未知",
        primaryText: "未知",
        qualifier: null,
        isUnknown: true,
        tone: "muted",
        tooltip: unknownReason,
      };
    }
    const { primary, qualifier } = splitCostText(raw);
    const rateBasis = summary?.convertedEstimate?.rateBasis;
    const hasConvertedEstimate = Boolean(summary?.convertedEstimate && summary.convertedEstimate.ratesUsed.length > 0);
    const rateHint = rateBasis === "historical_snapshot"
      ? " · 按历史冻结汇率快照换算"
      : rateBasis === "mixed"
        ? " · 含现时参考汇率换算（旧记录部分缺少历史汇率快照）"
        : rateBasis === "current_reference"
          ? " · 按当前参考汇率换算预览（非历史冻结汇率）"
          : "";
    const needsReferenceTag = hasConvertedEstimate
      && (rateBasis === "current_reference" || rateBasis === "mixed")
      && !raw.includes("参考汇率");
    const displayRaw = needsReferenceTag
      ? (qualifier
        ? `${primary}（${qualifier} · ${rateBasis === "mixed" ? "含参考汇率" : "参考汇率"}）`
        : `${primary}（${rateBasis === "mixed" ? "含参考汇率" : "参考汇率"}）`)
      : raw;
    const displayQualifier = needsReferenceTag
      ? (qualifier ? `${qualifier} · ${rateBasis === "mixed" ? "含参考汇率" : "参考汇率"}` : (rateBasis === "mixed" ? "含参考汇率" : "参考汇率"))
      : qualifier;
    return {
      label,
      rawText: displayRaw,
      primaryText: primary,
      qualifier: displayQualifier,
      isUnknown: false,
      tone: "normal",
      tooltip: `${displayRaw}${rateHint}`,
    };
  }
  if (status === "unknown" || knownCostUsd === null || knownCostUsd === undefined) {
    return {
      label,
      rawText: "未知",
      primaryText: "未知",
      qualifier: null,
      isUnknown: true,
      tone: "muted",
      tooltip: unknownReason,
    };
  }
  const formatted = formatDisplayAmount(knownCostUsd, "USD", displayContext);
  const raw = status === "partial"
    ? `约 ${formatted}（部分估算）`
    : status === "estimated"
      ? `约 ${formatted}（参考单价）`
      : formatted;
  const { primary, qualifier } = splitCostText(raw);
  return {
    label,
    rawText: raw,
    primaryText: primary,
    qualifier,
    isUnknown: false,
    tone: "normal",
    tooltip: raw,
  };
}

function buildSubtitle(
  scope: "task_ledger" | "turn_only",
  breakdowns: readonly TaskBudgetBreakdownItem[] | undefined,
): string {
  if (scope === "turn_only") return "单轮记录 · 未关联任务账本";
  if (!breakdowns || breakdowns.length === 0) return "任务累计 · 权威预算账本";
  const uniquePhases: string[] = [];
  for (const item of breakdowns) {
    const label = USAGE_PHASE_LABELS[item.phase] ?? item.phase;
    if (!uniquePhases.includes(label)) uniquePhases.push(label);
  }
  if (uniquePhases.length === 1) return `任务累计 · ${uniquePhases[0]}`;
  if (uniquePhases.length === 2) return `任务累计 · ${uniquePhases[0]}及${uniquePhases[1]}`;
  return `任务累计 · ${uniquePhases[0]}等 ${uniquePhases.length} 类阶段`;
}

/** 根据快照时间戳决定是否优先采用本地刚刷新返回的预算快照。 */
export function resolveActiveBudgetSnapshot(
  rowBudget: TaskBudgetSnapshot | undefined,
  overrideBudget: TaskBudgetSnapshot | null | undefined,
): TaskBudgetSnapshot | undefined {
  if (!overrideBudget) return rowBudget;
  if (!rowBudget) return overrideBudget;
  if (overrideBudget.logicalTaskId !== rowBudget.logicalTaskId) return rowBudget;
  const rowTs = Date.parse(rowBudget.updatedAt);
  const overTs = Date.parse(overrideBudget.updatedAt);
  if (Number.isFinite(rowTs) && Number.isFinite(overTs) && overTs < rowTs) {
    return rowBudget;
  }
  return overrideBudget;
}

export interface UsageBudgetBarView {
  dimension: TaskBudgetDimension;
  label: string;
  usedText: string;
  limitText: string;
  remainingText: string;
  percent: number;
  status: "normal" | "warning" | "danger";
  fillTone: "accent" | "green" | "amber" | "red";
  ariaValueNow: number;
  ariaValueMax: number;
  tooltip: string;
}

export interface UsageRiskNoticeView {
  key: string;
  severity: "warning" | "danger";
  lead?: string;
  text: string;
}

export interface UsagePhaseItemView {
  key: string;
  phaseTitle: string;
  modelDisplay: string;
  modelTitle: string;
  agentApi: string;
  inputCompact: string;
  inputTitle: string;
  uncachedCompact: string;
  uncachedTitle: string;
  outputCompact: string;
  outputTitle: string;
  cacheDisplay: string;
  cacheTone: "green" | "neutral" | "muted";
  cachePartial: boolean;
  cacheTooltip: string;
  costText: string;
  costIsUnknown: boolean;
  costTooltip: string;
  incomplete: boolean;
}

export interface UsageSourceItemView {
  key: UsageSource;
  label: string;
  calls: number;
  inputText: string;
  outputText: string;
  partial: boolean;
}

export interface UsagePanelViewModel {
  scope: "task_ledger" | "turn_only";
  subtitle: string;
  isPaused: boolean;
  /** 是否已由用户配置任意一项有效硬上限；为 false 时不显示虚假剩余额度或进度条。 */
  limitsConfigured: boolean;
  /** 当前已设置的费用预算上限（USD，未设置则为 null）。 */
  maxCostUsd: number | null;
  controlModeLabel: string | null;
  controlModeBadge: { text: string; tone: "amber" | "green" | "neutral"; tooltip: string } | null;
  badge: {
    text: string;
    durationText: string;
    tone: "normal" | "warning" | "paused";
    tooltip: string;
  };
  summary: {
    inputTokens: number;
    inputParts: { num: string; unit: string };
    inputTooltip: string;
    outputTokens: number;
    totalTokens: number;
    uncachedInputTokens: number | null;
    uncachedText: string;
    uncachedTooltip: string;
    cache: ReturnType<typeof resolveCacheDisplay>;
    cost: ReturnType<typeof resolveCostDisplay>;
    durationCompact: string;
    durationVerbose: string;
    durationLabel: string;
    agentExecutions: number | null;
    generationRequests: number | null;
    usageIncomplete: boolean;
  };
  budgetBars: UsageBudgetBarView[];
  riskNotices: UsageRiskNoticeView[];
  phases: UsagePhaseItemView[];
  currentTurn: {
    summaryEnd: string;
    scopeHint: string;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    calls: number;
    partialCalls: number;
    sources: UsageSourceItemView[];
  };
}

/**
 * 构建任务用量与预算面板的完整视图模型。
 * 确保顶部累计区、预算进度条、阶段明细与本轮用量区各归其位、口径完全一致。
 */
export function buildUsagePanelViewModel(
  row: TaskUsage,
  options: {
    elapsedMs: number;
    stopping?: boolean;
    costDisplay?: CostDisplayContext;
    budgetOverride?: TaskBudgetSnapshot | null;
  },
): UsagePanelViewModel {
  const { elapsedMs, stopping = false, costDisplay, budgetOverride } = options;
  const budget = resolveActiveBudgetSnapshot(row.budget, budgetOverride);
  const scope: "task_ledger" | "turn_only" = budget ? "task_ledger" : "turn_only";
  const isPaused = budget?.status === "paused";
  const breakdowns = row.breakdowns ?? [];

  const turnInput = row.inputTokens;
  const turnOutput = row.outputTokens;
  const turnTotal = turnInput + turnOutput;

  // 严格区分权威任务累计与单轮用量
  const inputTokens = budget ? budget.used.totalInputTokens : turnInput;
  const outputTokens = budget ? budget.used.outputTokens : turnOutput;
  const totalTokens = inputTokens + outputTokens;
  const uncachedInputTokens = budget
    ? budget.used.uncachedInputTokens
    : (row.uncachedInputTokens ?? null);
  const agentExecutions = budget
    ? budget.used.agentExecutions
    : (row.agentExecutions ?? null);
  const generationRequests = budget
    ? budget.used.generationRequests
    : (row.generationRequests ?? null);
  const costStatus: TaskCostStatus = budget?.used.costStatus ?? row.costStatus ?? "unknown";
  const cacheRate = budget ? budget.used.cacheHitRate : row.cacheHitRate;
  const cacheCoverage: UsageCacheCoverage | undefined = budget?.used.cacheCoverage;

  const estimatedNote = budget?.used.estimatedTokensIncluded
    ? `\n含缺失 usage 保守估算守卫 ${budget.used.estimatedTokensIncluded.toLocaleString()} tok（非厂商实报）`
    : "";
  const inputTooltip = `${scope === "task_ledger" ? "任务累计" : "本轮记录"}：输入 ${inputTokens.toLocaleString()} tok · 输出 ${outputTokens.toLocaleString()} tok · 总计 ${totalTokens.toLocaleString()} tok${estimatedNote}`;

  const uncachedText = uncachedInputTokens === null ? "未上报" : formatCompactNumber(uncachedInputTokens);
  const uncachedTooltip = uncachedInputTokens === null
    ? "未上报未命中缓存输入 Token"
    : `未命中输入 ${uncachedInputTokens.toLocaleString()} tok`;

  const cache = resolveCacheDisplay({
    rate: cacheRate,
    coverage: cacheCoverage,
    cacheReadTokens: budget?.used.cacheReadTokens ?? row.cacheReadTokens,
    reportedInputTokens: budget?.used.reportedInputTokens,
    cacheCreationTokens: budget?.used.cacheCreationTokens ?? row.cacheCreationTokens,
    scopeLabel: scope === "task_ledger" ? "任务累计" : "本轮记录",
  });

  const unknownCostReason = costStatus === "unknown"
    ? (budget?.controlMode === "advisory_stream"
      ? "当前模型暂无可用单价，且原生直连不保证费用硬上限"
      : "当前模型暂无可用单价，缺失价格不按 $0 计费")
    : "费用信息暂不可用";
  const cost = resolveCostDisplay({
    summary: budget?.used.costSummary ?? row.costSummary,
    knownCostUsd: budget?.used.knownCostUsd ?? row.knownCostUsd,
    status: costStatus,
    displayContext: costDisplay,
    unknownReason: unknownCostReason,
  });

  const durationCompact = formatCompactDuration(elapsedMs);
  const durationVerbose = formatVerboseDuration(elapsedMs);

  // Badge 触发器文本：与面板累计口径一致
  const badgeTokenText = stopping
    ? "正在停止"
    : isPaused
      ? "预算已暂停"
      : totalTokens > 0
        ? `${totalTokens < 10_000 ? totalTokens.toLocaleString() : formatCompactNumber(totalTokens)} tok`
        : row.running
          ? "统计中"
          : row.partialCalls
            ? "用量未上报"
            : "0 tok";
  const hasWarning = Boolean(budget && (budget.status === "warning" || budget.warningDimensions.length > 0));
  const badgeTone: UsagePanelViewModel["badge"]["tone"] = isPaused ? "paused" : hasWarning ? "warning" : "normal";
  const badgeTooltip = scope === "task_ledger"
    ? `任务累计：输入 ${inputTokens.toLocaleString()} · 输出 ${outputTokens.toLocaleString()} · 总计 ${totalTokens.toLocaleString()} tok｜本轮 ${turnTotal.toLocaleString()} tok`
    : `本轮用量：输入 ${turnInput.toLocaleString()} · 输出 ${turnOutput.toLocaleString()} · 总计 ${turnTotal.toLocaleString()} tok`;

  // 控制模式标签与徽章
  const limitsConfigured = Boolean(
    budget && (
      budget.limitsConfigured ?? (
        (budget.limits.maxTotalInputTokens !== null && budget.limits.maxTotalInputTokens > 0) ||
        (budget.limits.maxUncachedInputTokens !== null && budget.limits.maxUncachedInputTokens > 0) ||
        (budget.limits.maxCostUsd !== null && budget.limits.maxCostUsd !== undefined && budget.limits.maxCostUsd > 0)
      )
    ),
  );
  const maxCostUsd = budget?.limits.maxCostUsd && budget.limits.maxCostUsd > 0 ? budget.limits.maxCostUsd : null;
  const controlModeLabel = budget
    ? limitsConfigured
      ? (budget.controlMode === "enforced_pre_request" ? "逐请求发送前硬保护" : "流式事后预警")
      : "未设置预算（仅统计与预警）"
    : null;
  const controlModeBadge = budget
    ? !limitsConfigured
      ? {
          text: "仅统计",
          tone: "neutral" as const,
          tooltip: "未设置任务预算硬上限，仅统计用量、成本、缓存命中率与异常消耗预警，不会自动暂停任务",
        }
      : budget.controlMode === "enforced_pre_request"
        ? {
            text: budget.hardCostGuaranteed ? "硬保护" : "部分硬保护",
            tone: budget.hardCostGuaranteed ? ("green" as const) : ("amber" as const),
            tooltip: budget.hardCostGuaranteed
              ? "逐请求发送前硬保护，已确认费率与费用上限"
              : "逐请求发送前保证已设置的预算上限，费用按参考单价或未知单价保护",
          }
        : {
            text: "事后预警",
            tone: "amber" as const,
            tooltip: "原生直连，仅支持流式事后预警，不保证硬费用上限",
          }
    : null;

  // 预算细进度条：仅展示用户或系统明确设置的非 null 正数上限维度，绝不显示虚假剩余额度或进度条
  const budgetBars: UsageBudgetBarView[] = [];
  if (budget) {
    const warnRatio = budget.limits.warningRatio ?? 0.75;
    const makeBar = (
      dimension: TaskBudgetDimension,
      label: string,
      used: number,
      limit: number,
      remaining: number,
      defaultTone: "accent" | "green",
      formatter: (n: number) => string,
      exactFormatter: (n: number) => string,
    ): UsageBudgetBarView => {
      const guardedConsumed = limit > 0 ? Math.max(used, Math.max(0, limit - remaining)) : used;
      const ratio = limit > 0 ? guardedConsumed / limit : 0;
      const percent = limit > 0 ? Math.min(100, Math.max(0, ratio * 100)) : 0;
      const isDanger = budget.pauseDimension === dimension || (limit > 0 && (used >= limit || remaining <= 0));
      const isWarning = !isDanger && (budget.warningDimensions.includes(dimension) || (limit > 0 && ratio >= warnRatio));
      const status: UsageBudgetBarView["status"] = isDanger ? "danger" : isWarning ? "warning" : "normal";
      const fillTone: UsageBudgetBarView["fillTone"] = isDanger ? "red" : isWarning ? "amber" : defaultTone;
      const guardGapNote = guardedConsumed > used ? "（剩余已扣除保守估算或在途预留）" : "";
      return {
        dimension,
        label,
        usedText: formatter(used),
        limitText: formatter(limit),
        remainingText: formatter(remaining),
        percent,
        status,
        fillTone,
        ariaValueNow: Math.round(used),
        ariaValueMax: Math.round(limit),
        tooltip: `已用 ${exactFormatter(used)} / 上限 ${exactFormatter(limit)}，剩余 ${exactFormatter(remaining)}${guardGapNote}`,
      };
    };

    if (
      budget.limits.maxTotalInputTokens !== null &&
      budget.limits.maxTotalInputTokens > 0 &&
      budget.remaining.totalInputTokens !== null
    ) {
      budgetBars.push(
        makeBar(
          "total_input_tokens",
          "输入 Token",
          budget.used.totalInputTokens,
          budget.limits.maxTotalInputTokens,
          budget.remaining.totalInputTokens,
          "accent",
          formatCompactNumber,
          n => `${n.toLocaleString()} tok`,
        ),
      );
    }

    if (
      budget.limits.maxUncachedInputTokens !== null &&
      budget.limits.maxUncachedInputTokens > 0 &&
      budget.remaining.uncachedInputTokens !== null
    ) {
      budgetBars.push(
        makeBar(
          "uncached_input_tokens",
          "未命中输入",
          budget.used.uncachedInputTokens,
          budget.limits.maxUncachedInputTokens,
          budget.remaining.uncachedInputTokens,
          "green",
          formatCompactNumber,
          n => `${n.toLocaleString()} tok`,
        ),
      );
    }

    if (
      budget.limits.maxCostUsd !== null &&
      budget.limits.maxCostUsd !== undefined &&
      budget.limits.maxCostUsd > 0 &&
      budget.used.knownCostUsd !== null &&
      budget.remaining.costUsd !== null
    ) {
      budgetBars.push(
        makeBar(
          "cost_usd",
          costStatus === "exact" ? "已确认费用上限" : "参考费用上限",
          budget.used.knownCostUsd,
          budget.limits.maxCostUsd,
          budget.remaining.costUsd,
          "accent",
          n => formatDisplayAmount(n, "USD", costDisplay),
          n => formatDisplayAmount(n, "USD", costDisplay),
        ),
      );
    }
  }

  // 风险提示（仅实际风险才使用橙色 / 红色）
  const riskNotices: UsageRiskNoticeView[] = [];
  if (budget) {
    if (budget.status === "paused") {
      riskNotices.push({
        key: "paused",
        severity: "danger",
        lead: "已暂停",
        text: budget.pauseReason ?? "任务已达到预算保护上限，增加预算后可从检查点恢复执行。",
      });
    }
    if (budget.anomalyWarnings?.length) {
      budget.anomalyWarnings.forEach((warning, idx) => {
        riskNotices.push({
          key: `anomaly-${idx}`,
          severity: "warning",
          text: warning,
        });
      });
    }
    if (limitsConfigured && !budget.hardCostGuaranteed) {
      if (budget.controlMode === "advisory_stream") {
        riskNotices.push({
          key: "hard-cost",
          severity: "warning",
          ...(costStatus === "unknown"
            ? { lead: "单价未知", text: "原生直连不保证费用硬上限。" }
            : { text: "原生直连仅支持事后预警，不保证费用硬上限。" }),
        });
      } else if (costStatus === "unknown") {
        riskNotices.push({
          key: "hard-cost",
          severity: "warning",
          lead: "单价未知",
          text: "无法精确计价，仅保证已设置的 Token 预算上限。",
        });
      } else {
        riskNotices.push({
          key: "hard-cost",
          severity: "warning",
          text: "费用基于参考单价或保守估算，非账单级硬费用保证。",
        });
      }
    }
    if (budget.used.estimatedTokensIncluded && budget.used.estimatedTokensIncluded > 0) {
      riskNotices.push({
        key: "estimated-guard",
        severity: "warning",
        lead: "含估算守卫",
        text: `部分请求缺失上游 usage，已保守计入 ${formatCompactNumber(budget.used.estimatedTokensIncluded)} tok。`,
      });
    }
    if (budget.used.unreconciledInFlightRequests && budget.used.unreconciledInFlightRequests > 0) {
      riskNotices.push({
        key: "inflight-stale",
        severity: "warning",
        lead: "待对账",
        text: `存在 ${budget.used.unreconciledInFlightRequests} 笔重启后尚未对账的在途预留请求。`,
      });
    }
  }

  // 阶段与尝试明细
  const phases: UsagePhaseItemView[] = breakdowns.map(item => {
    const phaseTitle = `${USAGE_PHASE_LABELS[item.phase] ?? item.phase}${item.attempt && item.attempt > 1 ? ` #${item.attempt}` : ""}`;
    const modelDisplay = item.modelId || "未知模型";
    const modelTitle = [item.providerName, item.modelId].filter(Boolean).join(" · ") || "未知模型";
    const phaseCache = resolveCacheDisplay({
      rate: item.cacheHitRate,
      coverage: item.cacheCoverage,
      cacheReadTokens: item.cacheReadTokens,
      reportedInputTokens: item.reportedInputTokens,
      cacheCreationTokens: item.cacheCreationTokens,
      scopeLabel: phaseTitle,
    });
    const phaseCost = resolveCostDisplay({
      summary: item.costSummary,
      knownCostUsd: item.knownCostUsd,
      status: item.costStatus,
      displayContext: costDisplay,
      unknownReason: "该阶段模型暂无可用单价，缺失价格不按 $0 计费",
    });
    return {
      key: item.key,
      phaseTitle,
      modelDisplay,
      modelTitle,
      agentApi: `${item.agentExecutions} / ${item.generationRequests}`,
      inputCompact: formatCompactNumber(item.inputTokens),
      inputTitle: `输入 ${item.inputTokens.toLocaleString()} tok · 输出 ${item.outputTokens.toLocaleString()} tok`,
      uncachedCompact: formatCompactNumber(item.uncachedInputTokens),
      uncachedTitle: `未命中输入 ${item.uncachedInputTokens.toLocaleString()} tok`,
      outputCompact: formatCompactNumber(item.outputTokens),
      outputTitle: `输出 ${item.outputTokens.toLocaleString()} tok`,
      cacheDisplay: phaseCache.display,
      cacheTone: phaseCache.tone,
      cachePartial: phaseCache.partial,
      cacheTooltip: phaseCache.tooltip,
      costText: phaseCost.rawText,
      costIsUnknown: phaseCost.isUnknown,
      costTooltip: phaseCost.tooltip,
      incomplete: item.usageCompleteness !== "complete",
    };
  });

  // 本轮用量与来源（与任务累计区显式隔离）
  const sources: UsageSourceItemView[] = [];
  for (const key of SOURCE_ORDER) {
    const part = row.sources[key];
    if (!part) continue;
    const allMissing = part.partialCalls === part.calls && !part.inputTokens && !part.outputTokens;
    sources.push({
      key,
      label: USAGE_SOURCE_LABELS[key],
      calls: part.calls,
      inputText: allMissing ? "—" : part.inputTokens.toLocaleString(),
      outputText: allMissing ? "—" : part.outputTokens.toLocaleString(),
      partial: part.partialCalls > 0,
    });
  }
  const summaryEnd = sources.length === 0
    ? "无记录"
    : sources.length === 1
      ? sources[0].label
      : `${sources[0].label}等 ${sources.length} 类`;
  const differsFromTask = scope === "task_ledger" && (turnInput !== inputTokens || turnOutput !== outputTokens);
  const scopeHint = differsFromTask
    ? "以下仅统计当前单轮用量，任务累计见顶部账本。"
    : scope === "task_ledger"
      ? "当前仅含单轮数据，与任务累计账本一致。"
      : "当前记录未关联任务预算账本，仅展示本轮数据。";

  return {
    scope,
    subtitle: buildSubtitle(scope, breakdowns),
    isPaused,
    limitsConfigured,
    maxCostUsd,
    controlModeLabel,
    controlModeBadge,
    badge: {
      text: badgeTokenText,
      durationText: durationCompact,
      tone: badgeTone,
      tooltip: badgeTooltip,
    },
    summary: {
      inputTokens,
      inputParts: splitCompactNumber(inputTokens),
      inputTooltip,
      outputTokens,
      totalTokens,
      uncachedInputTokens,
      uncachedText,
      uncachedTooltip,
      cache,
      cost,
      durationCompact,
      durationVerbose,
      durationLabel: stopping ? "本轮已冻结耗时" : "本轮执行耗时",
      agentExecutions,
      generationRequests,
      usageIncomplete: budget ? budget.used.usageCompleteness !== "complete" : row.partialCalls > 0,
    },
    budgetBars,
    riskNotices,
    phases,
    currentTurn: {
      summaryEnd,
      scopeHint,
      inputTokens: turnInput,
      outputTokens: turnOutput,
      totalTokens: turnTotal,
      calls: row.calls,
      partialCalls: row.partialCalls,
      sources,
    },
  };
}
