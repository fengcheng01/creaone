/**
 * 对话消息卡片与流式活动子组件（自 ChatStage.tsx 拆离）
 */

import brandIcon from "../../../../build/icon.png";
import React, { memo, useEffect, useMemo, useState } from "react";
import {
  Bot, Check, CirclePause, Copy, CornerUpLeft, LoaderCircle, Quote, RotateCcw
} from "lucide-react";
import { useHistoryState } from "./HistoryState";
import { TurnActivity } from "./TurnActivity";
import { UsageBadge } from "../UsageBadge";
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
import { CodeQuoteLink } from "../Deliverable";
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
import { describeStreamRate, formatCompactTokens } from "../../utils/telemetry";
import {
  copyTextToClipboard,
  replyEndTime,
  splitAssistantOutput,
  partitionApprovals,
  settleEndedTurnTraces,
  summarizeTrace
} from "../../utils/chatUi";
import { AgentTaskCardsBlock } from "./AgentTasks";
import type { ChatFeed } from "../../stores/chatFeed";
import { useSessionTelemetry } from "../../stores/streamRate";
import { approvalButtonLabel } from "../../utils/approvals";

/** 模型 TPS/TTFT 与整轮平均分开显示；详情只在悬浮或点击后展开，不增加常驻行。 */
export const StreamRateReadout = memo(function StreamRateReadout({
  sessionId,
  isStreaming,
  isStopping,
  serverTokensPerSec,
  rateEstimated,
  throughput
}: {
  sessionId: string | null;
  isStreaming: boolean;
  isStopping?: boolean;
  serverTokensPerSec: number;
  rateEstimated?: boolean;
  throughput?: SessionThroughputStats;
}) {
  const live = useSessionTelemetry(isStreaming ? sessionId : null)?.throughput;
  const effective = live ?? throughput;
  const { compact, detail } = describeStreamRate({
    throughput: effective,
    isStreaming,
    isStopping,
    serverTokensPerSec,
    rateEstimated
  });

  return (
    <details className="telemetry-rate-details" title={detail}>
      <summary className={isStreaming ? "telemetry-rate-live" : ""}>{compact}</summary>
      <span className="telemetry-rate-detail-panel" role="tooltip">
        {detail.split("\n").map((line, index) => <span key={index}>{line}</span>)}
      </span>
    </details>
  );
});

/** 轮次、步数、用量和缓存共同订阅遥测 store，只重渲染这一小段底栏。 */
export const SessionStatsReadout = memo(function SessionStatsReadout({
  sessionId,
  isStreaming,
  isStopping,
  fallbackStats,
  harness
}: {
  sessionId: string | null;
  isStreaming: boolean;
  isStopping: boolean;
  fallbackStats: SessionStats;
  harness: string;
}) {
  const live = useSessionTelemetry(isStreaming ? sessionId : null);
  const stats = live?.stats ?? fallbackStats;
  const cacheHitPercent = Math.max(0, Math.min(100, Math.round(stats.cacheHitRate)));
  const cacheReported = harness === "creaone-native"
    ? stats.cachedInputTokens > 0
    : stats.cacheReported === true;
  return (
    <>
      <div className="telemetry-item" title="本轮/会话轮次、工具或推理步数，以及按单次模型请求计算的生成速度">
        <span className={`telemetry-dot ${isStreaming ? "live" : ""}`} aria-hidden="true" />
        <span className="telemetry-session-count">{stats.rounds} 轮 {stats.steps} 步</span>
        <span className="telemetry-sep telemetry-session-count">·</span>
        <StreamRateReadout
          sessionId={sessionId}
          isStreaming={isStreaming}
          isStopping={isStopping}
          serverTokensPerSec={stats.tokensPerSec}
          rateEstimated={stats.rateEstimated}
          throughput={live?.throughput ?? stats.throughput}
        />
      </div>

      <span className="telemetry-divider telemetry-secondary" aria-hidden="true" />

      <span
        className="telemetry-item telemetry-usage"
        title={`累计输入 ${stats.inputTokens.toLocaleString()} · 累计输出 ${stats.outputTokens.toLocaleString()} · ` +
          (cacheReported ? `缓存命中 ${stats.cachedInputTokens.toLocaleString()} (${cacheHitPercent}%)` : "缓存命中：引擎未上报")}
      >
        <span>{stats.usageEstimated ? "≈" : ""}{stats.totalTokens ? formatCompactTokens(stats.totalTokens) : "—"} tok</span>
        <span className="telemetry-sep telemetry-cache">·</span>
        <span className={`telemetry-cache ${cacheReported && cacheHitPercent > 0 ? "hit" : ""}`}>
          {cacheReported ? `缓存命中 ${cacheHitPercent}%` : "缓存命中 —"}
        </span>
      </span>
    </>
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

/** 单个待确认 L2 / L3 风险审批卡片（同时供助手消息卡片与流水线孤立审批区复用） */
export const PendingApprovalCard: React.FC<{
  approval: Pick<
    ApprovalCardItem,
    | "approvalId"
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
  onResolveApproval: (
    approvalId: string,
    decision: "allow_once" | "allow_session" | "reject",
    reason?: string
  ) => Promise<void>;
}> = ({ approval, badgeText, submitting, onResolveApproval }) => {
  const budget = approval.budget;
  const isL3 = approval.riskLevel === "L3";
  const [rejectReason, setRejectReason] = useState("");
  const [reasonOpen, setReasonOpen] = useState(false);
  const [pendingDecision, setPendingDecision] = useState<"allow_once" | "allow_session" | "reject" | null>(null);
  const reasonInputRef = React.useRef<HTMLInputElement>(null);
  const decide = (decision: "allow_once" | "allow_session" | "reject", reason?: string) => {
    setPendingDecision(decision);
    void onResolveApproval(approval.approvalId, decision, reason).finally(() => {
      setPendingDecision((prev) => (prev === decision ? null : prev));
    });
  };
  return (
    <div className={`approval-card ${isL3 && !budget ? "risk-l3" : ""}`} id={`approval-${approval.approvalId}`} tabIndex={-1}>
      <div className="approval-top">
        <span>
          {approval.title || "操作风险审批"}
          {!budget && <code style={{ fontFamily: "var(--font-mono)", fontSize: "var(--ui-font-detail)" }}> · {approval.toolName}</code>}
        </span>
        <span className={`risk-pill ${isL3 && !budget ? "high" : ""}`}>{budget ? "预算确认" : badgeText}</span>
      </div>

      {approval.detail && (
        <div style={{ fontSize: "var(--ui-font-sm)", color: "var(--text-secondary)" }}>{approval.detail}</div>
      )}

      <ApprovalApplicants applicants={approval.applicants} />

      {approval.guardrailReason && (
        <div className="approval-guardrail-note">
          <span>🛡 安全护栏触发：</span>
          <span>{approval.guardrailReason}</span>
        </div>
      )}

      {approval.commandOrPath && <div className="cmd-box">{approval.commandOrPath}</div>}

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="approval-actions">
          <button
            type="button"
            className="btn btn-accent"
            disabled={submitting}
            onClick={() => decide("allow_once")}
          >
            {submitting && pendingDecision === "allow_once" && <LoaderCircle className="spin" size={13} />}
            {approvalButtonLabel("allow_once", approval.applicants, { budget })}
          </button>
          {canAllowSessionForApproval(approval) && (
            <button
              type="button"
              className="btn btn-subtle"
              disabled={submitting}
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
            disabled={submitting}
            onClick={() => decide("reject", rejectReason.trim() || undefined)}
          >
            {submitting && pendingDecision === "reject" && <LoaderCircle className="spin" size={13} />}
            {approvalButtonLabel("reject", approval.applicants, { budget })}
          </button>
          {!budget && (
            <button
              type="button"
              className="approval-reason-toggle"
              aria-expanded={reasonOpen}
              disabled={submitting}
              onClick={() => {
                setReasonOpen((prev) => {
                  const next = !prev;
                  if (next) window.setTimeout(() => reasonInputRef.current?.focus(), 160);
                  return next;
                });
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
                style={{ fontSize: "var(--ui-font-sm)", padding: "5px 8px", flex: 1 }}
                placeholder="可选：填写给 Agent 的调整说明，Enter 直接拒绝…"
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && !submitting) {
                    e.preventDefault();
                    decide("reject", rejectReason.trim() || undefined);
                  }
                }}
                disabled={submitting || !reasonOpen}
                tabIndex={reasonOpen ? 0 : -1}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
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
  onDraftRecovery?: (text: string) => void;
  onContinueSteps: () => void;
  onCopyReply?: (text: string) => void;
  onRetryReply?: (entryId: string) => void;
  onLinkError: (msg: string) => void;
  onQuoteReply: (text: string) => void;
  onReplyTo?: () => void;
  onResolveApproval: (approvalId: string, decision: "allow_once" | "allow_session" | "reject", reason?: string) => Promise<void>;
  onCancelTask: (taskId: string) => Promise<boolean>;
  onViewDiff: () => void;
  /** Bot 会话归属投影：存在时以自定义 Bot 身份作主作者，引擎与模型放次级信息；普通项目对话保持原样。 */
  botAuthor?: { id: string; name: string; avatar?: string };
  /** 主 Agent 提前退出后，对指定轮次发起收口汇总；引用保持稳定。 */
  onSummarize?: (turnId: string) => Promise<boolean>;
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
  onDraftRecovery,
  onContinueSteps,
  onCopyReply,
  onRetryReply,
  onLinkError,
  onQuoteReply,
  onReplyTo,
  onResolveApproval,
  onCancelTask,
  onViewDiff,
  botAuthor,
  onSummarize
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

  return (
    <div className="msg-row anim-in" data-message-id={entry.id}>
      <div className="msg-assistant">
        <div className="msg-head">
          {botAuthor ? (
            <>
              <span className="bot-msg-avatar" aria-hidden="true">
                {botAuthor.avatar?.trim() ? botAuthor.avatar.trim().slice(0, 2) : <Bot size={13} />}
              </span>
              <strong>{botAuthor.name}</strong>
              <span className="bot-msg-tag">Bot</span>
              <span className="bot-msg-engine">
                · {harnessMeta.id === "creaone-native" ? "CreaOne 内置" : harnessMeta.shortLabel}
              </span>
            </>
          ) : (
            <>
              <img className="agent-avatar" alt="" src={brandIcon} />
              <strong>{harnessMeta.id === "creaone-native" ? "CreaOne" : harnessMeta.shortLabel}</strong>
            </>
          )}
          {!botAuthor && entry.scene && <span>· {resolveSceneMeta(entry.scene, scenes).label}</span>}
          {entry.modelId && <span style={{ fontFamily: "var(--font-mono)" }}>· {entry.modelId}</span>}
          {entry.turnId && <UsageBadge turnId={entry.turnId} />}
        </div>
        {entry.instructions?.map(item => (
          <details className="turn-instruction" key={item.id}>
            <summary><strong>你的本轮补充</strong><span>{item.content}</span></summary>
            <p>{item.content}</p>
          </details>
        ))}

        {hasActivity && <TurnActivity id={entry.id} sourceCall={sourceCall} sessionId={sessionId}
          harnessId={entry.harnessId} trace={trace} progress={progress} reasoning={entry.reasoning}
          points={entry.activity} approvals={approvals} start={entry.createdAt} end={entry.endedAt}
          deferredActivity={entry.deferredActivity} loadedSkills={entry.loadedSkills}
          live={!!entry.isStreaming} failed={!!entry.errorMessage} stopping={stopping} answering={!!answer}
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
            onResolveApproval={onResolveApproval}
            summarizeTurnId={entry.turnId}
            onSummarize={onSummarize}
          />
        )}

        {/* 正文文本渲染（全功能 GFM Markdown） */}
        {answer && (
          <AnswerProse content={answer} fileContext={fileContext} stateKey={entry.id} streaming={entry.isStreaming} onLinkError={onLinkError} onQuote={onQuoteReply} />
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

        {/* 错误与中断反馈（旧中断轮无法精确续跑，仅最新中断轮展示继续生成按钮） */}
        {entry.errorMessage && <div className="error-banner">执行异常：{entry.errorMessage}</div>}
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

        {/* 待确认的 L2 / L3 风险审批交互卡片（置于正文与提示下方，避免被历史审批遮挡） */}
        {pendingApprovals.map((appr: ApprovalCardItem, idx) => (
          <PendingApprovalCard
            key={appr.approvalId}
            approval={appr}
            badgeText={
              pendingApprovals.length > 1
                ? `${appr.riskLevel} 待确认 ${idx + 1}/${pendingApprovals.length}`
                : `${appr.riskLevel} 等待确认`
            }
            submitting={Boolean(appr.submitting)}
            onResolveApproval={onResolveApproval}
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
