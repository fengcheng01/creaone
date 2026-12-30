/**
 * 对话消息卡片与流式活动子组件（自 ChatStage.tsx 拆离）
 */

import brandIcon from "../../../../build/icon.png";
import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { computeFloatingTooltipPosition } from "../../utils/floatingTooltip";
import {
  Activity, ArrowDown, ChevronDown, Check, CirclePause, Copy, CornerUpLeft, FileDiff, LoaderCircle, Quote, RotateCcw, ShieldAlert, Table2, X
} from "lucide-react";
import { requestDockApprovalFocus } from "../../utils/approvalDecision";
import type { TurnEvidenceSummary } from "../../utils/turnEvidence";
import { useHistoryState } from "./HistoryState";
import { TurnActivity } from "./TurnActivity";
import { UsageBadge } from "../UsageBadge";
import {
  formatCurrencyAmount,
  formatExchangeRateSourceLabel,
  formatFooterCostChip,
  formatMultiCurrencyCostSummary,
  formatPricingSourceLabel,
  hasCostSummaryData,
  resolveConvertedDisplayTotal,
  resolveEffectiveTurnCostSummary,
} from "../../utils/costFormat";
import { useCostDisplay } from "../../hooks/useCostDisplay";
import { useAnimatedPresence } from "../../hooks/useAnimatedPresence";
import {
  resolveSceneMeta,
  type AgentTaskRecord,
  type ApprovalCardItem,
  type ChatEntry,
  type HarnessInfo,
  type SessionStats,
  type SessionThroughputStats,
  type SceneConfig
} from "../../types/contract";
import { replyFileCandidate } from "../../utils/replyFile";
import { CodeQuoteLink, ReplyFile } from "../Deliverable";
import { ApprovalApplicants } from "../ApprovalApplicants";
import { AnswerProse } from "../MarkdownRenderer";
import { parseCodeQuoteReference } from "../../utils/codeQuote";
import { parseMessageQuoteBlocks } from "../../utils/messageQuote";
import {
  resolveHarnessDisplayMeta,
  resolveHarnessSwitchResultLabel
} from "../../utils/harness";
import {
  canAllowSessionForApproval,
  resolveSessionGrantLabel
} from "../../utils/permissions";
import {
  describeCacheTelemetry,
  describeStreamRate,
  formatCompactCacheLabel,
  formatCompactSpeedLabel,
  formatCompactTokens,
  resolveSessionCacheBreakdown,
  resolveSessionRateTelemetry,
} from "../../utils/telemetry";
import {
  copyTextToClipboard,
  replyEndTime,
  splitAssistantOutput,
  partitionApprovals,
  settleEndedTurnTraces,
  turnErrorCategoryLabel,
  summarizeTrace
} from "../../utils/chatUi";
import { AgentTaskCardsBlock } from "./AgentTasks";
import type { ChatFeed } from "../../stores/chatFeed";
import { useSessionTelemetry } from "../../stores/streamRate";
import { approvalButtonLabel } from "../../utils/approvals";

/** 模型 TPS/TTFT 与整轮平均分开显示；详情只在悬浮或点击后展开，不增加常驻行。 */
export const StreamRateReadout = memo(function StreamRateReadout({
  isStreaming,
  isStopping,
  serverTokensPerSec,
  rateEstimated,
  throughput,
  usageDetail
}: {
  isStreaming: boolean;
  isStopping?: boolean;
  serverTokensPerSec: number;
  rateEstimated?: boolean;
  throughput?: SessionThroughputStats;
  usageDetail: string;
}) {
  const { compact, detail } = describeStreamRate({
    throughput,
    isStreaming,
    isStopping,
    serverTokensPerSec,
    rateEstimated
  });

  const [rate, latency] = compact.split(" · ");
  const previous = !isStreaming && !isStopping && rate.endsWith("tok/s");
  return (
    <details className="telemetry-rate-details">
      <summary className={isStreaming ? "telemetry-rate-live" : ""} title="查看会话用量">
        <Activity size={14} aria-hidden />
        <strong>{previous ? "上轮 " + rate.replace(/^本轮/u, "") : rate}</strong>
        {latency && <span className="telemetry-latency"> · {latency}</span>}
        <ChevronDown size={12} aria-hidden />
      </summary>
      <span className="telemetry-rate-detail-panel" role="tooltip">
        <strong>会话用量</strong>
        <span>{usageDetail}</span>
        {detail.split("\n").map((line, index) => <span key={index}>{line}</span>)}
      </span>
    </details>
  );
});

/** 轮次、步数、速度、缓存与费用合并为单行摘要按钮，点击向上展开明细浮层。 */
export const SessionStatsReadout = memo(function SessionStatsReadout({
  sessionId,
  isStreaming,
  isStopping,
  fallbackStats,
  harness,
  contextSummaryText
}: {
  sessionId: string | null;
  isStreaming: boolean;
  isStopping: boolean;
  fallbackStats: SessionStats;
  harness: string;
  contextSummaryText?: string;
}) {
  const live = useSessionTelemetry(isStreaming ? sessionId : null);
  const costDisplay = useCostDisplay();
  const stats = live?.stats ?? fallbackStats;
  const rateTelemetry = resolveSessionRateTelemetry({ isStreaming, live, fallback: stats });
  const cacheDisplay = describeCacheTelemetry({
    stats, isStreaming, harness,
    currentTurnStatsAvailable: live?.currentTurnStatsAvailable === true
  });
  const speed = formatCompactSpeedLabel({
    throughput: rateTelemetry.throughput,
    isStreaming,
    isStopping,
    serverTokensPerSec: rateTelemetry.serverTokensPerSec,
    rateEstimated: rateTelemetry.rateEstimated,
  });
  const compactCache = formatCompactCacheLabel(cacheDisplay, stats);
  const cacheBreakdown = resolveSessionCacheBreakdown(stats);
  const [detailOpen, setDetailOpen] = useState(false);
  const detailPresence = useAnimatedPresence(detailOpen, 115);
  const [popoverStyle, setPopoverStyle] = useState<React.CSSProperties | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = `telemetry-detail-${sessionId ?? "default"}`;

  // 切换会话时自动收起明细浮层
  useEffect(() => {
    setDetailOpen(false);
  }, [sessionId]);

  // Portal 固定定位并监听尺寸/视口变化，避免被 .composer-wrap 容器裁切或遮挡。
  useLayoutEffect(() => {
    if (!detailOpen) {
      setPopoverStyle(null);
      return;
    }
    const updatePosition = () => {
      const anchor = anchorRef.current;
      const pop = popoverRef.current;
      if (!anchor || !pop) return;
      const anchorRect = anchor.getBoundingClientRect();
      const popRect = pop.getBoundingClientRect();
      const pos = computeFloatingTooltipPosition({
        triggerRect: {
          left: anchorRect.left,
          top: anchorRect.top,
          right: anchorRect.right,
          bottom: anchorRect.bottom,
          width: anchorRect.width,
          height: anchorRect.height,
        },
        tooltipSize: {
          width: Math.ceil(pop.offsetWidth || popRect.width || 376),
          height: Math.ceil(pop.offsetHeight || popRect.height || 260),
        },
        viewport: {
          width: window.visualViewport?.width ?? window.innerWidth,
          height: window.visualViewport?.height ?? window.innerHeight,
        },
        obstacleRects: [],
        gap: 8,
        margin: 10,
        preferredPlacement: "top",
      });
      setPopoverStyle({
        position: "fixed",
        left: Math.round(pos.left),
        top: Math.round(pos.top),
        bottom: "auto",
        right: "auto",
        maxHeight: pos.maxHeight,
        zIndex: 630,
      });
    };
    updatePosition();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updatePosition) : null;
    if (anchorRef.current) ro?.observe(anchorRef.current);
    if (popoverRef.current) ro?.observe(popoverRef.current);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    window.visualViewport?.addEventListener("resize", updatePosition);
    window.visualViewport?.addEventListener("scroll", updatePosition);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      window.visualViewport?.removeEventListener("resize", updatePosition);
      window.visualViewport?.removeEventListener("scroll", updatePosition);
    };
  }, [detailOpen]);

  // 展开状态下支持点击外部或按 Escape 收起浮层
  useEffect(() => {
    if (!detailOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (anchorRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setDetailOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        const focusInside = popoverRef.current?.contains(document.activeElement);
        setDetailOpen(false);
        if (focusInside) anchorRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [detailOpen]);

  // 流式阶段若后端尚未推送本轮新统计，严禁把上一轮 turnCostSummary 当成本轮。
  const effectiveTurnCost = resolveEffectiveTurnCostSummary({
    stats,
    isStreaming,
    currentTurnStatsAvailable: live?.currentTurnStatsAvailable === true,
  });
  const costChip = formatFooterCostChip(effectiveTurnCost, stats.sessionCostSummary, { streaming: isStreaming, displayContext: costDisplay });
  const sessionBuckets = stats.sessionCostSummary ? Object.values(stats.sessionCostSummary.byCurrency) : [];
  const primarySources = Array.from(new Set(sessionBuckets.flatMap(b => b.sources))).map(formatPricingSourceLabel);
  const resolvedDisplay = stats.sessionCostSummary ? resolveConvertedDisplayTotal(stats.sessionCostSummary, costDisplay) : null;
  const currencyList = sessionBuckets.map(b => b.currency);
  const headerBadge = hasCostSummaryData(stats.sessionCostSummary) || hasCostSummaryData(effectiveTurnCost)
    ? [
        effectiveTurnCost?.hasSubscriptionReference || stats.sessionCostSummary?.hasSubscriptionReference
          ? "订阅参考"
          : (costChip.isEstimated || stats.sessionCostSummary?.hasEstimated ? "估算" : (primarySources.join("/") || "计价")),
        costDisplay.displayCurrency,
        currencyList.length && (currencyList.length > 1 || currencyList[0] !== costDisplay.displayCurrency)
          ? `原 ${currencyList.join("/")}`
          : "",
      ].filter(Boolean).join(" · ")
    : "费用未知";
  const summaryTooltip = [
    `${speed.detailLabel} · ${cacheDisplay.compactLabel}`,
    `本轮费用：${hasCostSummaryData(effectiveTurnCost) ? formatMultiCurrencyCostSummary(isStreaming && effectiveTurnCost ? { ...effectiveTurnCost, provisional: true } : effectiveTurnCost, costDisplay) : (isStreaming ? "计费中…" : "未知")}`,
    `会话累计：${formatMultiCurrencyCostSummary(stats.sessionCostSummary, costDisplay)}`,
    `执行：${stats.rounds} 轮 ${stats.steps} 步`,
    ...(contextSummaryText ? [`上下文：${contextSummaryText}`] : []),
    "点击展开完整用量与费用明细",
  ].join("\n");
  const ttftMs = rateTelemetry.throughput?.model?.ttftMs;
  const hitRateText = cacheBreakdown.coverage !== "unknown" && cacheBreakdown.hitRate !== null
    ? `${cacheBreakdown.hitRate}%${cacheBreakdown.coverage === "partial" ? "（部分）" : ""}`
    : (isStreaming ? "统计中" : "未知");
  const cacheReadText = cacheBreakdown.coverage !== "unknown"
    ? formatCompactTokens(cacheBreakdown.cacheReadTokens)
    : "未上报";
  const cacheWriteText = cacheBreakdown.cacheCreationReported
    ? formatCompactTokens(cacheBreakdown.cacheCreationTokens)
    : "未上报";
  const tokenPrefix = stats.usageEstimated ? "≈" : "";
  const showEstimatedUsageNote = Boolean(
    stats.usageEstimated ||
    effectiveTurnCost?.hasEstimated ||
    stats.sessionCostSummary?.hasEstimated,
  );
  const showSubscriptionNote = Boolean(
    effectiveTurnCost?.hasSubscriptionReference ||
    stats.sessionCostSummary?.hasSubscriptionReference,
  );

  return (
    <div className="telemetry-summary-anchor" ref={anchorRef}>
      <button
        type="button"
        className={`telemetry-summary-trigger ${detailOpen ? "is-open" : ""}`}
        data-testid="session-cost-pill"
        aria-expanded={detailOpen}
        aria-haspopup="dialog"
        aria-controls={detailOpen ? popoverId : undefined}
        title={summaryTooltip}
        onClick={() => setDetailOpen(open => !open)}
      >
        <Activity
          size={13}
          aria-hidden
          className={`telemetry-speed-icon ${speed.live ? "is-live" : ""}`}
        />
        <span
          className={`telemetry-speed ${speed.live ? "is-live" : ""}`}
          data-testid="telemetry-speed"
        >
          {speed.text}
        </span>
        <span className="telemetry-dot telemetry-cache-part" aria-hidden>·</span>
        <span className={`telemetry-cache telemetry-cache-part ${cacheDisplay.highlightHit ? "hit" : ""} ${cacheDisplay.state}`}>
          {compactCache}
        </span>
        <span className="telemetry-dot" aria-hidden>·</span>
        <span className={`telemetry-cost-chip ${costChip.tone}`}>
          {costChip.text}
        </span>
        <ChevronDown
          size={12}
          aria-hidden
          className={`telemetry-chevron ${detailOpen ? "open" : ""}`}
        />
      </button>

      {detailPresence.mounted && typeof document !== "undefined" && createPortal(
        <div
          ref={popoverRef}
          id={popoverId}
          className="telemetry-detail-popover telemetry-rate-detail-panel"
          data-state={detailPresence.state}
          role="dialog"
          aria-label="用量与费用明细"
          data-testid="telemetry-detail-popover"
          style={popoverStyle ?? { position: "fixed", left: -9999, top: -9999, zIndex: 630 }}
        >
          <div className="telemetry-pop-head">
            <div className="telemetry-pop-title">
              <strong>用量与费用</strong>
              <small>{headerBadge}</small>
            </div>
            <button
              type="button"
              className="telemetry-pop-close"
              aria-label="关闭用量明细"
              onClick={() => setDetailOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          <div className="telemetry-pop-costs">
            <div>
              <span>本轮费用</span>
              <strong>
                {hasCostSummaryData(effectiveTurnCost)
                  ? formatMultiCurrencyCostSummary(isStreaming && effectiveTurnCost ? { ...effectiveTurnCost, provisional: true } : effectiveTurnCost, costDisplay)
                  : (isStreaming ? "计费中…" : "未知")}
              </strong>
            </div>
            <div>
              <span>会话累计</span>
              <strong>{formatMultiCurrencyCostSummary(stats.sessionCostSummary, costDisplay)}</strong>
            </div>
          </div>

          {sessionBuckets.length > 0 && (
            <div className="telemetry-pop-table-wrap">
              <table className="telemetry-pop-table">
                <thead>
                  <tr><th>币种</th><th>输入</th><th>输出</th><th>缓存读</th><th>缓存写</th><th>小计</th><th>来源</th></tr>
                </thead>
                <tbody>
                  {sessionBuckets.map(bucket => (
                    <tr key={bucket.currency}>
                      <td>{bucket.currency}</td>
                      <td>{formatCurrencyAmount(bucket.inputCost, bucket.currency)}</td>
                      <td>{formatCurrencyAmount(bucket.outputCost, bucket.currency)}</td>
                      <td>{formatCurrencyAmount(bucket.cacheReadCost, bucket.currency)}</td>
                      <td>{formatCurrencyAmount(bucket.cacheWriteCost, bucket.currency)}</td>
                      <td>
                        {bucket.incomplete
                          ? (bucket.total > 0 ? `至少 ${formatCurrencyAmount(bucket.total, bucket.currency)}` : "部分未知")
                          : formatCurrencyAmount(bucket.total, bucket.currency)}
                      </td>
                      <td>{bucket.sources.map(formatPricingSourceLabel).join(" / ") || "未知"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="telemetry-pop-grid">
            <div><span>输入</span><b>{stats.inputTokens > 0 ? `${tokenPrefix}${formatCompactTokens(stats.inputTokens)}` : "—"}</b></div>
            <div><span>输出</span><b>{stats.outputTokens > 0 ? `${tokenPrefix}${formatCompactTokens(stats.outputTokens)}` : "—"}</b></div>
            <div><span>缓存读取</span><b className={cacheDisplay.highlightHit ? "hit" : undefined}>{cacheReadText}</b></div>
            <div><span>缓存写入</span><b>{cacheWriteText}</b></div>
            <div><span>命中率</span><b>{hitRateText}</b></div>
            <div><span>累计 Token</span><b>{stats.totalTokens > 0 ? `${tokenPrefix}${formatCompactTokens(stats.totalTokens)}` : "—"}</b></div>
            <div><span>生成速度</span><b>{speed.detailLabel}</b></div>
            <div><span>执行</span><b>{stats.rounds} 轮 {stats.steps} 步</b></div>
            {ttftMs !== undefined && (
              <div><span>首字延迟</span><b>{ttftMs >= 1000 ? `${(ttftMs / 1000).toFixed(2)}s` : `${Math.round(ttftMs)}ms`}</b></div>
            )}
          </div>

          <div className="telemetry-pop-footnote">
            {resolvedDisplay && resolvedDisplay.ratesUsed.length > 0 && (
              <div>
                显示币种：{costDisplay.displayCurrency}（换算汇率：
                {resolvedDisplay.ratesUsed
                  .map(r => `${r.from}→${r.to} = ${r.rate} · ${formatExchangeRateSourceLabel(r.source)}${r.effectiveDate ? ` · ${r.effectiveDate}` : ""}${r.stale ? "（过期缓存）" : ""}`)
                  .join("；")}
                {resolvedDisplay.rateBasis === "historical_snapshot"
                  ? " · 历史冻结快照"
                  : resolvedDisplay.rateBasis === "mixed"
                    ? " · 含历史快照与当前参考"
                    : resolvedDisplay.rateBasis === "current_reference"
                      ? " · 当前换算参考"
                      : ""}）
              </div>
            )}
            {resolvedDisplay && resolvedDisplay.unconvertedCurrencies.length > 0 && (
              <div>
                未换算币种：{resolvedDisplay.unconvertedCurrencies.join(" / ")}（暂无可用汇率，保留原始币种金额不伪造换算）。
              </div>
            )}
            {contextSummaryText && <div>上下文 {contextSummaryText}</div>}
            <div>
              汇总自统一任务账本的冻结价格快照；原始币种金额永久保留，多币种绝不直接相加。
              {showSubscriptionNote ? "订阅制按量参考估算，非实际扣费。" : (showEstimatedUsageNote ? "含估算用量或参考单价，非实际账单。" : "估算金额不等同于渠道实际账单。")}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
});

/** 将普通文本中的行内反引号片段转为 <code> 元素渲染 */
function renderInlineCodeText(text: string): React.ReactNode {
  const parts = text.split(/(`[^`\n]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      const value = part.slice(1, -1);
      const reference = parseCodeQuoteReference(value);
      return reference
        ? <CodeQuoteLink key={idx} reference={reference} />
        : <code key={idx}>{value}</code>;
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

/** 用户消息中发送前选择的 Agent 回复，在时间线里继续显示为只读引用卡片。 */
export function UserMessageContent({ content }: { content: string }) {
  const parsed = useMemo(() => parseMessageQuoteBlocks(content), [content]);
  if (parsed.quotes.length === 0) {
    return <div className="msg-user-text">{renderInlineCodeText(content)}</div>;
  }
  return (
    <div className="msg-user-content">
      <div className="msg-user-quotes" role="group" aria-label={`引用 Agent 回复 ${parsed.quotes.length} 段`}>
        {parsed.quotes.map((quote, index) => (
          <blockquote className="msg-user-quote" key={index}>
            <div className="msg-user-quote-head">
              <Quote size={13} aria-hidden />
              <span>引用 Agent 回复</span>
              {quote.truncated && <span className="msg-user-quote-truncated">已截断</span>}
            </div>
            <p>{quote.text}</p>
          </blockquote>
        ))}
      </div>
      {parsed.body && (
        <div className="msg-user-text">{renderInlineCodeText(parsed.body)}</div>
      )}
    </div>
  );
}

/** 会话压缩摘要分割卡片组件（区分自动换窗摘要与手动 /compact 压缩） */
export const CompactedSummaryCard: React.FC<{ entry: ChatEntry }> = memo(function CompactedSummaryCard({ entry }) {
  const [expanded, setExpanded] = useHistoryState("compact-" + entry.id, false);
  const isAuto = Boolean(entry.compactAuto);

  return (
    <div className="msg-row anim-in">
      <div className={`compact-divider ${isAuto ? "auto" : ""}`}>
        <div className="compact-divider-head">
          <div className="compact-divider-title">
            <span className={`compact-badge ${isAuto ? "auto" : ""}`}>
              {isAuto ? "⚡ 自动换窗摘要（≥75% 触发）" : "🗜 手动 /compact 压缩"}
            </span>
            <span className="compact-meta">
              {typeof entry.compactedCount === "number"
                ? `已浓缩 ${entry.compactedCount} 条早期消息`
                : "较早历史已浓缩为结构化摘要"}
              {typeof entry.compactedBeforeSeq === "number"
                ? ` · 游标 #${entry.compactedBeforeSeq}`
                : ""}
              {typeof entry.contextTokensAfter === "number"
                ? ` · 当前约 ${formatCompactTokens(entry.contextTokensAfter)} tok`
                : ""}
            </span>
          </div>
          {entry.content && (
            <button
              type="button"
              className="compact-toggle-btn"
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? "收起摘要 ▴" : "查看摘要 ▾"}
            </button>
          )}
        </div>
        {entry.content && (
          <div className={`compact-summary-body ${expanded ? "expanded" : ""}`}>
            {entry.content}
          </div>
        )}
      </div>
    </div>
  );
});

/** 引擎切换时间线分隔条：选择阶段只提示已选择，送达结果事件到达后再显示真实衔接结果 */
export const HarnessSwitchedCard: React.FC<{
  entry: ChatEntry;
  harnesses: HarnessInfo[];
}> = memo(function HarnessSwitchedCard({ entry, harnesses }) {
  const sw = entry.harnessSwitch;

  if (!sw) {
    return (
      <div className="msg-row anim-in">
        <div className="harness-switch-divider">
          <span>{entry.content}</span>
        </div>
      </div>
    );
  }

  const fromMeta = resolveHarnessDisplayMeta(sw.fromHarness, harnesses);
  const toMeta = resolveHarnessDisplayMeta(sw.toHarness, harnesses);
  const receiverChanged = sw.receiverChanged === true;
  const display = resolveHarnessSwitchResultLabel(sw, harnesses);

  return (
    <div className="msg-row anim-in">
      <div className="harness-switch-divider" title={display.detail}>
        <div className="harness-switch-main">
          <div className="harness-switch-left">
            <span className="harness-switch-badge">{receiverChanged ? "⇄ 接收方变更" : "⇄ 引擎切换"}</span>
            <span className="harness-switch-flow">
              {receiverChanged ? (
                <span className={`harness-badge tone-${toMeta.badgeTone}`}>{toMeta.shortLabel} · 新接收方</span>
              ) : (
                <>
                  <span className={`harness-badge tone-${fromMeta.badgeTone}`}>{fromMeta.shortLabel}</span>
                  <span className="harness-switch-arrow">→</span>
                  <span className={`harness-badge tone-${toMeta.badgeTone}`}>{toMeta.shortLabel}</span>
                </>
              )}
            </span>
            {sw.modelId && <span className="harness-switch-model">{sw.modelId}</span>}
          </div>
          <span className={`harness-handoff-pill tone-${display.outcome}`} title={display.detail}>
            {display.label}
          </span>
        </div>
      </div>
    </div>
  );
});

/** 单个待确认 L2 / L3 风险审批卡片：只在底部审批停靠区挂载可交互实例。 */
export const PendingApprovalCard: React.FC<{
  approval: Pick<
    ApprovalCardItem,
    | "approvalId"
    | "callId"
    | "toolName"
    | "riskLevel"
    | "title"
    | "detail"
    | "commandOrPath"
    | "budget"
    | "guardrailReason"
    | "allowSession"
    | "sessionGrantLabel"
    | "applicants"
  >;
  badgeText: string;
  submitting: boolean;
  scopeLabel?: string;
  onResolveApproval: (
    approvalId: string,
    decision: "allow_once" | "allow_session" | "reject",
    reason?: string
  ) => Promise<void>;
}> = ({ approval, badgeText, submitting, scopeLabel, onResolveApproval }) => {
  const budget = approval.budget;
  const isL3 = approval.riskLevel === "L3";
  const decisionLockRef = React.useRef(false);
  const [rejectReason, setRejectReason] = useState("");
  const [reasonOpen, setReasonOpen] = useState(false);
  const [pendingDecision, setPendingDecision] = useState<"allow_once" | "allow_session" | "reject" | null>(null);
  const reasonInputRef = React.useRef<HTMLInputElement>(null);
  const decide = (decision: "allow_once" | "allow_session" | "reject", reason?: string) => {
    if (submitting || decisionLockRef.current) return;
    decisionLockRef.current = true;
    setPendingDecision(decision);
    void onResolveApproval(approval.approvalId, decision, reason).finally(() => {
      decisionLockRef.current = false;
      setPendingDecision((prev) => (prev === decision ? null : prev));
    });
  };
  useEffect(() => {
    if (!submitting) decisionLockRef.current = false;
  }, [submitting]);
  const workingDirectory = approval.applicants?.length === 1
    ? approval.applicants[0].cwd
    : scopeLabel;
  const scopeText = budget
    ? "预算额度调整 · 追加额度后任务继续执行"
    : approval.allowSession
      ? `本次决定作用于当前申请${workingDirectory ? ` · 目录 ${workingDirectory}` : ""}`
      : `仅授权这一次操作${workingDirectory ? ` · 目录 ${workingDirectory}` : ""}`;

  return (
    <section
      className={`approval-card approval-card-dock ${isL3 && !budget ? "risk-l3" : ""}`}
      id={`approval-${approval.approvalId}`}
      data-approval-id={approval.approvalId}
      tabIndex={-1}
      aria-label={`待确认操作：${approval.title || approval.toolName}`}
      aria-busy={submitting || undefined}
    >
      <div className="approval-top">
        <span className="approval-title">
          <ShieldAlert size={15} aria-hidden="true" />
          {approval.title || "操作风险审批"}
          {!budget && <code style={{ fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-detail)" }}> · {approval.toolName}</code>}
        </span>
        <span className={`risk-pill ${isL3 && !budget ? "high" : ""}`}>{budget ? "预算确认" : badgeText}</span>
      </div>

      {approval.detail && (
        <div className="approval-detail">{approval.detail}</div>
      )}

      <ApprovalApplicants applicants={approval.applicants} />

      {approval.guardrailReason && (
        <div className="approval-guardrail-note">
          <span>🛡 安全护栏触发：</span>
          <span>{approval.guardrailReason}</span>
        </div>
      )}

      {approval.commandOrPath && <div className="cmd-box">{approval.commandOrPath}</div>}
      <div className="approval-scope-note">{scopeText}</div>

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="approval-actions">
          <button
            type="button"
            className="btn btn-accent"
            disabled={submitting || pendingDecision !== null}
            onClick={() => decide("allow_once")}
          >
            {submitting && pendingDecision === "allow_once" && <LoaderCircle className="spin" size={13} />}
            {submitting && pendingDecision === "allow_once"
              ? "提交中…"
              : approvalButtonLabel("allow_once", approval.applicants, { budget })}
          </button>
          {canAllowSessionForApproval(approval) && (
            <button
              type="button"
              className="btn btn-subtle"
              disabled={submitting || pendingDecision !== null}
              onClick={() => decide("allow_session")}
            >
              {submitting && pendingDecision === "allow_session" && <LoaderCircle className="spin" size={13} />}
              {approvalButtonLabel("allow_session", approval.applicants, {
                sessionGrantLabel: resolveSessionGrantLabel(approval),
              })}
            </button>
          )}
          <button
            type="button"
            className="btn btn-danger"
            disabled={submitting || pendingDecision !== null}
            onClick={() => decide("reject", rejectReason.trim() || undefined)}
          >
            {submitting && pendingDecision === "reject" && <LoaderCircle className="spin" size={13} />}
            {submitting && pendingDecision === "reject"
              ? "提交中…"
              : approvalButtonLabel("reject", approval.applicants, { budget })}
          </button>
          {!budget && (
            <button
              type="button"
              className="approval-reason-toggle"
              aria-expanded={reasonOpen}
              disabled={submitting || pendingDecision !== null}
              onClick={() => {
                const next = !reasonOpen;
                setReasonOpen(next);
                if (next) window.setTimeout(() => reasonInputRef.current?.focus(), 160);
              }}
            >
              {reasonOpen ? "收起说明" : "附说明"}
            </button>
          )}
        </div>
        {!budget && (
          <div className={`approval-reason-drawer ${reasonOpen ? "open" : ""}`}>
            <div>
              <input
                ref={reasonInputRef}
                type="text"
                className="form-input"
                aria-label="拒绝调整说明"
                style={{ fontSize: "var(--ui-font-sm)", padding: "5px 8px", flex: 1 }}
                placeholder="可选：填写给 Agent 的调整说明，点击「拒绝」提交"
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                onKeyDown={(e) => {
                  // 审批提交必须由明确按钮触发；Enter 只换行外不授权也不直接拒绝。
                  if (e.key === "Enter") {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }}
                disabled={submitting || pendingDecision !== null || !reasonOpen}
                tabIndex={reasonOpen ? 0 : -1}
              />
            </div>
          </div>
        )}
      </div>
    </section>
  );
};

/** 原消息位置的只读审批锚点，绝不渲染重复按钮，避免同一 approvalId 出现多个提交入口。 */
export const ApprovalHistoryAnchor: React.FC<{
  approval: ApprovalCardItem;
  activeInDock?: boolean;
  positionText?: string;
  onLocateApproval?: (approvalId: string) => void;
}> = ({ approval, activeInDock = false, positionText, onLocateApproval }) => {
  if (approval.status === "pending") {
    return (
      <div className="approval-history-anchor pending" id={`approval-anchor-${approval.approvalId}`}>
        <ShieldAlert size={14} aria-hidden="true" />
        <span className="grow">
          已申请 · {approval.title || approval.toolName}
          {positionText ? <small>{positionText}</small> : null}
        </span>
        {activeInDock && onLocateApproval && (
          <button type="button" className="btn btn-subtle btn-sm" onClick={() => onLocateApproval(approval.approvalId)}>
            查看当前审批 <ArrowDown size={13} aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }
  return null;
};

const noSubscription = () => () => {};

/**
 * 单个助手轮次卡片组件。记忆化：流式输出时只有内容变化的那一张重渲染，历史消息整段跳过；
 * 传给它的回调与数组因此都必须保持引用稳定。
 */
export const AssistantMessageCard: React.FC<{
  sourceCall?: string;
  sessionId?: string;
  entry: ChatEntry;
  scenes: SceneConfig[];
  harnesses: HarnessInfo[];
  tasks: AgentTaskRecord[];
  feed?: ChatFeed;
  onStreamLayout?: () => void;
  streamingBusy: boolean;
  stopping: boolean;
  isLatest?: boolean;
  showReplyFile?: boolean;
  onDraftRecovery?: (text: string) => void;
  onContinueSteps: () => void;
  onCopyReply?: (text: string) => void;
  onRetryReply?: (entryId: string) => void;
  onLinkError: (msg: string) => void;
  onQuoteReply: (text: string) => void;
  onReplyTo?: () => void;
  onCancelTask: (taskId: string) => Promise<boolean>;
  onViewDiff: () => void;
  /** 当前仍在底部审批停靠区中的 approvalId 集合；历史消息只渲染只读锚点。 */
  dockApprovalIds: ReadonlySet<string>;
  turnEvidence?: { summary: TurnEvidenceSummary; tableTitle?: string };
  onOpenTurnDiff?: (turnId: string, options?: { source?: "main" | "worktree"; groupKey?: string }) => void;
  onOpenTurnTable?: (turnId: string) => void;
  /** 主 Agent 提前退出后，对指定轮次发起收口汇总；引用保持稳定。 */
  onSummarize?: (turnId: string) => Promise<boolean>;
  /** 打开与助手通知/交付关联的项目任务。 */
  onOpenAssistantTask?: (taskId: string) => void;
  /** 仅流式轮次透传的电脑操作精简实时状态。 */
  desktopLiveState?: {
    actionPhase?: import("../../types/contract").DesktopActionPhase;
    missingPermission?: boolean;
    handoffRequired?: boolean;
  };
}> = memo(function AssistantMessageCard({
  sourceCall,
  sessionId,
  entry: initial,
  scenes,
  harnesses,
  tasks,
  feed,
  onStreamLayout,
  streamingBusy,
  stopping,
  isLatest = false,
  showReplyFile = false,
  onDraftRecovery,
  onContinueSteps,
  onCopyReply,
  onRetryReply,
  onLinkError,
  onQuoteReply,
  onReplyTo,
  onCancelTask,
  onViewDiff,
  dockApprovalIds,
  turnEvidence,
  onOpenTurnDiff,
  onOpenTurnTable,
  onSummarize,
  onOpenAssistantTask,
  desktopLiveState
}) {
  const entry = React.useSyncExternalStore(feed?.subscribe ?? noSubscription,
    () => feed?.current.find(item => item.id === initial.id) ?? initial);
  React.useLayoutEffect(() => {
    if (entry.isStreaming && entry !== initial) onStreamLayout?.();
  }, [entry, initial, onStreamLayout]);
  const endTime = replyEndTime(entry);
  const [copiedReply, setCopiedReply] = useState(false);
  const copyTimerRef = React.useRef<number | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const harnessMeta = useMemo(
    () => resolveHarnessDisplayMeta(entry.harnessId, harnesses),
    [entry.harnessId, harnesses]
  );

  const approvals = useMemo(() => partitionApprovals(entry.approvals), [entry.approvals]);
  const pendingApprovals = approvals.pending;
  const waiting = pendingApprovals.length > 0;
  const settledEntry = useMemo(
    () => (entry.finishReason || entry.errorMessage ? settleEndedTurnTraces(entry) : entry),
    [entry]
  );
  const trace = useMemo(
    () => summarizeTrace(settledEntry.toolCalls, settledEntry.subagents, waiting),
    [settledEntry.toolCalls, settledEntry.subagents, waiting]
  );
  const { progress, answer } = useMemo(() => splitAssistantOutput(entry), [entry]);
  const fileContext = useMemo(() => ({ messageId: entry.messageEventId, turnId: entry.turnId }),
    [entry.messageEventId, entry.turnId]);
  const hasActivity = Boolean(
    progress || entry.reasoning || trace || entry.approvals.length || entry.deferredActivity || entry.loadedSkills?.length
  );

  const candidate = useMemo(() => showReplyFile && !sourceCall ? replyFileCandidate(answer, entry) : undefined,
    [showReplyFile, sourceCall, answer, entry]);
  const sceneLabel = entry.scene ? resolveSceneMeta(entry.scene, scenes).label : undefined;
  const inlineHeader = hasActivity && !entry.isStreaming && !entry.instructions?.length;
  const header = (
    <div className="msg-head">
      <img className="agent-avatar" alt="" src={brandIcon} />
      <strong>{harnessMeta.id === "creaone-native" ? "CreaOne" : harnessMeta.shortLabel}</strong>
      {(sceneLabel || entry.modelId) && <details className="msg-engine">
        <summary title="查看场景和模型" aria-label="查看场景和模型"><ChevronDown size={14} /></summary>
        <span>{[sceneLabel, entry.modelId].filter(Boolean).join(" · ")}</span>
      </details>}
      {entry.turnId && <UsageBadge turnId={entry.turnId} />}
    </div>
  );

  return (
    <div className="msg-row anim-in" data-message-id={entry.id}>
      <div className="msg-assistant" data-latest={isLatest || undefined}>
        {!inlineHeader && header}
        {entry.instructions?.map(item => (
          <details className="turn-instruction" key={item.id}>
            <summary><strong>你的本轮补充</strong><span>{item.content}</span></summary>
            <p>{item.content}</p>
          </details>
        ))}

        {hasActivity && <TurnActivity header={inlineHeader ? header : undefined} id={entry.id} sourceCall={sourceCall} sessionId={sessionId}
          harnessId={entry.harnessId} trace={trace} progress={progress} reasoning={entry.reasoning}
          points={entry.activity} approvals={approvals} start={entry.createdAt} end={entry.endedAt}
          deferredActivity={entry.deferredActivity} loadedSkills={entry.loadedSkills}
          live={!!entry.isStreaming} failed={!!entry.errorMessage} stopping={stopping} answering={!!answer}
          desktopLiveState={entry.isStreaming ? desktopLiveState : undefined}
          fileContext={fileContext} onLinkError={onLinkError} onDraftRecovery={onDraftRecovery} />}

        {/* 多 Agent 协同任务卡片列表 */}
        {tasks.length > 0 && (
          <AgentTaskCardsBlock
            tasks={tasks}
            harnesses={harnesses}
            approvals={entry.approvals}
            turnEnded={Boolean(entry.finishReason || entry.errorMessage)}
            masterExitedEarly={Boolean(entry.awaitingWorkers)}
            onCancelTask={onCancelTask}
            onViewDiff={onViewDiff}
            summarizeTurnId={entry.turnId}
            onSummarize={onSummarize}
          />
        )}

        {/* 正文文本渲染（全功能 GFM Markdown） */}
        {answer && (
          <AnswerProse content={answer} fileContext={fileContext} stateKey={entry.id} streaming={entry.isStreaming} onLinkError={onLinkError} onQuote={onQuoteReply} />
        )}

        {candidate && sessionId && <ReplyFile key={JSON.stringify([sessionId, entry.id, candidate.path])}
          sessionId={sessionId} context={fileContext} candidate={candidate} onLayout={onStreamLayout} />}

        {/* 本轮证据直达：只显示与当前 turnId 精确匹配的记录，预览与落盘分别表达 */}
        {!sourceCall && entry.turnId && turnEvidence && (
          <div className="turn-evidence-row" aria-label="本轮变更与产物预览">
            {turnEvidence.summary.diffFileCount > 0 && (
              <button
                type="button"
                className="turn-evidence-btn"
                onClick={() => onOpenTurnDiff?.(entry.turnId!)}
              >
                <FileDiff size={13} aria-hidden="true" />
                {turnEvidence.summary.mainGroupCount > 1 ? (
                  <span>本轮变更 · {turnEvidence.summary.mainRecordCount} 条记录 · {turnEvidence.summary.mainGroupCount} 组</span>
                ) : <>
                  <span>本轮变更 · {turnEvidence.summary.diffFileCount} 个文件</span>
                  <span className="turn-evidence-stat">
                    <b className="add">+{turnEvidence.summary.additions}</b>
                    <b className="del">−{turnEvidence.summary.deletions}</b>
                  </span>
                </>}
              </button>
            )}
            {turnEvidence.summary.worktreeGroups.map(wt => (
              <button
                key={wt.key}
                type="button"
                className="turn-evidence-btn is-worktree"
                title="隔离 Worktree 中的改动，尚未合并进主工作区"
                onClick={() => onOpenTurnDiff?.(entry.turnId!, { source: "worktree", groupKey: wt.key })}
              >
                <FileDiff size={13} aria-hidden="true" />
                <span>隔离 Worktree{wt.label ? `（${wt.label}）` : ""} · {wt.fileCount} 文件（未并入主目录）</span>
              </button>
            ))}
            {turnEvidence.summary.tableCount > 0 && (
              <button
                type="button"
                className="turn-evidence-btn"
                title="打开本轮生成的表格预览（不代表已导出落盘）"
                onClick={() => onOpenTurnTable?.(entry.turnId!)}
              >
                <Table2 size={13} aria-hidden="true" />
                <span>
                  {turnEvidence.summary.tableCount > 1
                    ? `${turnEvidence.summary.tableCount} 份表格预览`
                    : `表格预览${turnEvidence.tableTitle ? `「${turnEvidence.tableTitle}」` : ""}`}
                </span>
                <span className="turn-evidence-tag">预览</span>
              </button>
            )}
          </div>
        )}

        {!hasActivity && (stopping || entry.isStreaming) && (
          <LiveActivity label={stopping ? "正在停止，等待当前操作收尾" : entry.content ? "正在生成回复" : "思考中"} />
        )}

        {/* 兼容旧记录中的安全步数提示与一键继续（仅最新轮展示通用续跑入口） */}
        {entry.stepLimitReached && !entry.isStreaming && (
          <div className="step-limit-banner">
            <span>
              ⚡ 上一轮达到安全执行步数上限，以上为阶段性汇总结果。
            </span>
            {isLatest && (
              <button
                type="button"
                className="btn btn-subtle"
                style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                disabled={streamingBusy}
                onClick={onContinueSteps}
              >
                ▶ 继续执行剩余步骤
              </button>
            )}
          </div>
        )}

        {/* 错误与中断反馈：展示分类原因与安全原地恢复入口（不要求重新输入，副作用/未知结果防盲目重放） */}
        {entry.errorMessage && !entry.isStreaming && (
          <div className="error-banner" role="alert">
            <div style={{ display: "flex", flexDirection: "column", gap: 6, width: "100%" }}>
              <div>
                <strong>{turnErrorCategoryLabel(entry)}：</strong>
                <span>{entry.errorMessage}</span>
                {entry.autoRetried && (
                  <span style={{ opacity: 0.78, marginLeft: 6 }}>（已自动重试 1 次）</span>
                )}
              </div>
              {(entry.outcomeStatus === "outcome_unknown" || entry.sideEffectsObserved || entry.recoveryMode === "resume_or_inspect") && (
                <div style={{ fontSize: "var(--ui-font-detail)", opacity: 0.85 }}>
                  提示：本轮可能已执行写文件、命令或外部操作，请先核对工作区状态，避免重复执行。
                </div>
              )}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 2 }}>
                {(entry.outcomeStatus === "outcome_unknown" || entry.sideEffectsObserved || entry.recoveryMode === "resume_or_inspect") ? (
                  <>
                    <button
                      type="button"
                      className="btn btn-subtle"
                      style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                      disabled={streamingBusy}
                      onClick={onContinueSteps}
                    >
                      基于会话继续
                    </button>
                    {onRetryReply && (
                      <button
                        type="button"
                        className="btn btn-subtle"
                        style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                        disabled={streamingBusy}
                        title="仅在确认未生效或可重复执行时使用"
                        onClick={() => onRetryReply(entry.id)}
                      >
                        <RotateCcw size={12} style={{ marginRight: 4 }} />
                        仍要重发原消息
                      </button>
                    )}
                  </>
                ) : onRetryReply ? (
                  <button
                    type="button"
                    className="btn btn-subtle"
                    style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                    disabled={streamingBusy}
                    onClick={() => onRetryReply(entry.id)}
                  >
                    <RotateCcw size={12} style={{ marginRight: 4 }} />
                    重试原消息
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        )}
        {entry.finishReason === "aborted" && !entry.isStreaming && (
          <div className="aborted-banner" role="status">
            <span className="aborted-banner-copy">
              <CirclePause size={14} aria-hidden="true" />
              当前回复已中断，已保留以上内容
            </span>
            {isLatest && (
              <button
                type="button"
                className="btn btn-subtle"
                style={{ padding: "4px 10px", fontSize: "var(--ui-font-detail)" }}
                disabled={streamingBusy}
                onClick={onContinueSteps}
              >
                继续生成
              </button>
            )}
          </div>
        )}

        {!entry.isStreaming && !sourceCall && entry.assistantMeta && (entry.assistantMeta.taskId || entry.assistantMeta.evidence != null) && (
          <div className="pa-message-meta" style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6, fontSize: "var(--ui-font-xs)" }}>
            {entry.assistantMeta.taskId && onOpenAssistantTask && (
              <div>
                <button
                  type="button"
                  className="btn btn-subtle"
                  onClick={() => onOpenAssistantTask(entry.assistantMeta!.taskId!)}
                >
                  查看任务
                </button>
              </div>
            )}
            {entry.assistantMeta.evidence != null && (
              <details className="pa-message-evidence">
                <summary style={{ cursor: "pointer", opacity: 0.75 }}>查看证据</summary>
                <pre style={{ margin: "6px 0 0", padding: 8, overflow: "auto", maxHeight: 220, borderRadius: 6, background: "var(--surface-subtle, rgba(127,127,127,0.08))" }}>
                  {typeof entry.assistantMeta.evidence === "string"
                    ? entry.assistantMeta.evidence
                    : JSON.stringify(entry.assistantMeta.evidence, null, 2)}
                </pre>
              </details>
            )}
          </div>
        )}

        {/* 助手消息底部轻操作条（显式水平单行不折行） */}
        {!entry.isStreaming && !sourceCall && answer && (
          <div className={`msg-assistant-actions ${isLatest ? "latest" : ""}`} role="group" aria-label="回复操作">
            <button
              type="button"
              className={`msg-assistant-action-btn ${copiedReply ? "copied" : ""}`}
              title="复制回复全文"
              onClick={() => {
                void copyTextToClipboard(answer).then((ok) => {
                  if (!ok) {
                    onLinkError("复制失败，请手动选中文本复制");
                    return;
                  }
                  setCopiedReply(true);
                  onCopyReply?.(answer);
                  if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                  copyTimerRef.current = window.setTimeout(() => setCopiedReply(false), 1600);
                });
              }}
            >
              {copiedReply ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedReply ? "已复制" : "复制"}</span>
            </button>
            <button
              type="button"
              className="msg-assistant-action-btn"
              title="引用此回复到输入框"
              onClick={() => onQuoteReply(answer)}
            >
              <Quote size={13} />
              <span>引用</span>
            </button>
            {onReplyTo && (
              <button
                type="button"
                className="msg-assistant-action-btn"
                title="引用这条回复并紧接着继续发消息"
                onClick={onReplyTo}
              >
                <CornerUpLeft size={13} />
                <span>回复</span>
              </button>
            )}
            {onRetryReply && (
              <button
                type="button"
                className="msg-assistant-action-btn"
                title="使用上一条提问重新生成"
                disabled={streamingBusy}
                onClick={() => onRetryReply(entry.id)}
              >
                <RotateCcw size={13} />
                <span>重试</span>
              </button>
            )}
            {endTime && (
              <time className="reply-end-time" dateTime={entry.endedAt}
                tabIndex={0} aria-label={endTime.label} data-full={endTime.label}>
                {endTime.clock}
              </time>
            )}
          </div>
        )}

        {/* 原消息位置只保留只读定位锚点，可提交的审批卡统一挂在底部审批停靠区 */}
        {pendingApprovals.map((appr: ApprovalCardItem) => (
          <ApprovalHistoryAnchor
            key={appr.approvalId}
            approval={appr}
            activeInDock={dockApprovalIds.has(appr.approvalId)}
            positionText={dockApprovalIds.has(appr.approvalId) ? "当前在输入区上方等待确认" : "正在核对或已移至底部审批区"}
            onLocateApproval={requestDockApprovalFocus}
          />
        ))}
      </div>
    </div>
  );
});

export function LiveActivity({ label }: { label: string }) {
  return (
    <div className="chat-running-row" role="status" aria-live="polite">
      <span aria-hidden="true" className="activity-dots"><i /><i /><i /></span>
      {label}
    </div>
  );
}
