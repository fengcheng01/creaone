/**
 * 对话消息卡片与流式活动子组件（自 ChatStage.tsx 拆离）
 */

import brandIcon from "../../../../build/icon.png";
import React, { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  Brain, Check, CircleCheck, CircleAlert, CirclePause, Copy, ListPlus, LoaderCircle,
  ChevronDown, ChevronUp, Quote, RefreshCw, RotateCcw, ShieldCheck, ShieldAlert
} from "lucide-react";
import { ToolDetail } from "../ArtifactDetail";
import { UsageBadge } from "../UsageBadge";
import { apiClient } from "../../api/client";
import {
  resolveSceneMeta,
  type AgentTaskRecord,
  type ApprovalCardItem,
  type ChatEntry,
  type HarnessInfo,
  type SceneConfig,
  type SessionHandoffAttachment,
  type SessionHandoffCard,
  type SessionHandoffCodeReference,
  type SessionHandoffExcerpt,
  type SessionHandoffSelection
} from "../../types/contract";
import { CodeQuoteLink, FileLink } from "../Deliverable";
import { ApprovalApplicants } from "../ApprovalApplicants";
import { AnswerProse, MarkdownRenderer } from "../MarkdownRenderer";
import { parseCodeQuoteReference } from "../../utils/codeQuote";
import { parseMessageQuoteBlocks } from "../../utils/messageQuote";
import {
  resolveHandoffModeLabel,
  resolveHarnessDisplayMeta
} from "../../utils/harness";
import {
  canAllowSessionForApproval,
  resolveSessionGrantLabel
} from "../../utils/permissions";
import { formatCompactTokens, formatTokensPerSec } from "../../utils/telemetry";
import {
  copyTextToClipboard,
  splitAssistantOutput,
  formatCharCount,
  formatResolvedApprovalsSummary,
  partitionApprovals,
  resolveApprovalStatusLabel,
  settleEndedTurnTraces,
  summarizeTrace,
  recoveryDraft,
  formatStepTime,
  toolAction,
  summarizeToolArgs
} from "../../utils/chatUi";
import {
  hasAgentTaskDiffFiles,
  isAgentTaskActive,
  resolveAgentTaskModeLabel,
  resolveAgentTaskRoleLabel,
  resolveAgentTaskStatusMeta,
  summarizeAgentTaskFiles,
  type AgentTaskProgressMeta
} from "../../utils/agentTasks";
import { useLocalStreamRate } from "../../stores/streamRate";
import { approvalButtonLabel } from "../../utils/approvals";

/** 独立订阅实时流式估算速率，避免每 280ms 触发整个工作台与对话列表重渲染。 */
export const StreamRateReadout = memo(function StreamRateReadout({
  sessionId,
  isStreaming,
  serverTokensPerSec,
  rateEstimated
}: {
  sessionId: string | null;
  isStreaming: boolean;
  serverTokensPerSec: number;
  rateEstimated?: boolean;
}) {
  const localRate = useLocalStreamRate(isStreaming ? sessionId : null);
  const effectiveRate = isStreaming && localRate > 0 ? localRate : serverTokensPerSec;
  const showEstimated = (isStreaming && localRate > 0) || Boolean(rateEstimated);
  return (
    <span className={isStreaming ? "telemetry-rate-live" : ""}>
      {effectiveRate > 0 ? (showEstimated ? "≈" : "") + formatTokensPerSec(effectiveRate) : "—"} tok/s
    </span>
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
  const [expanded, setExpanded] = useState(false);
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

type HandoffCandidate =
  | { kind: "attachment"; item: SessionHandoffAttachment }
  | { kind: "excerpt"; item: SessionHandoffExcerpt; excerpt: string }
  | { kind: "code"; item: SessionHandoffCodeReference };

function handoffSelectionKindLabel(kind: SessionHandoffSelection["kind"]) {
  if (kind === "attachment") return "附件";
  if (kind === "code") return "代码引用";
  return "摘录";
}

function formatHandoffBytes(size: number) {
  if (!Number.isFinite(size) || size <= 0) return "";
  if (size >= 1024 * 1024) return (size / 1024 / 1024).toFixed(1) + " MB";
  if (size >= 1024) return Math.round(size / 1024) + " KB";
  return Math.round(size) + " B";
}

/** 引擎切换时间线分隔卡组件，可展开查看并明确确认要交接的旧附件、历史摘录或代码引用 */
export const HarnessSwitchedCard: React.FC<{
  entry: ChatEntry;
  harnesses: HarnessInfo[];
  sessionId?: string;
  streaming?: boolean;
  onNotice?: (text: string, kind?: "info" | "error") => void;
}> = memo(function HarnessSwitchedCard({ entry, harnesses, sessionId, streaming, onNotice }) {
  const sw = entry.harnessSwitch;
  const [expanded, setExpanded] = useState(false);
  const [card, setCard] = useState<SessionHandoffCard | null>(null);
  const [tab, setTab] = useState<"attachments" | "excerpts" | "code">("attachments");
  const [candidate, setCandidate] = useState<HandoffCandidate | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const loadCard = useCallback(async () => {
    if (!sessionId || !sw) return;
    setLoading(true);
    setError(null);
    try {
      setCard(await apiClient.getHandoffCard(sessionId, sw.toHarness));
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法读取交接卡");
    } finally {
      setLoading(false);
    }
  }, [sessionId, sw]);

  useEffect(() => {
    if (!expanded) return;
    void loadCard();
  }, [expanded, streaming, loadCard]);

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
  const handoff = resolveHandoffModeLabel(sw.handoffMode);
  const pendingCount = card?.pending.length ?? 0;
  const recentExcerpts = card ? card.excerpts.slice(-30).reverse() : [];
  const recentCodeReferences = card ? card.codeReferences.slice(-30).reverse() : [];

  const confirmCandidate = async () => {
    if (!sessionId || !candidate || busy) return;
    setBusy(true);
    setConfirmError(null);
    try {
      let next: SessionHandoffCard;
      if (candidate.kind === "attachment") {
        next = await apiClient.confirmHandoffSelection(sessionId, {
          harnessId: sw.toHarness,
          kind: "attachment",
          sourceSeq: candidate.item.seq,
          attachmentId: candidate.item.attachmentId ?? candidate.item.id
        });
      } else if (candidate.kind === "excerpt") {
        next = await apiClient.confirmHandoffSelection(sessionId, {
          harnessId: sw.toHarness,
          kind: "excerpt",
          sourceSeq: candidate.item.seq,
          excerpt: candidate.excerpt.trim()
        });
      } else {
        next = await apiClient.confirmHandoffSelection(sessionId, {
          harnessId: sw.toHarness,
          kind: "code",
          sourceSeq: candidate.item.seq,
          referenceId: candidate.item.id
        });
      }
      setCard(next);
      setCandidate(null);
      onNotice?.("已确认交接内容，将在下一条目标引擎消息送达后标记为已交接", "info");
    } catch (err) {
      const message = err instanceof Error ? err.message : "确认交接内容失败";
      setConfirmError(message);
      onNotice?.(message, "error");
    } finally {
      setBusy(false);
    }
  };

  const cancelSelection = async (id: string) => {
    if (!sessionId || busy) return;
    setBusy(true);
    setConfirmError(null);
    try {
      setCard(await apiClient.cancelHandoffSelection(sessionId, {
        harnessId: sw.toHarness,
        id
      }));
      setCandidate(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : "取消交接内容失败";
      setConfirmError(message);
      onNotice?.(message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="msg-row anim-in">
      <div className="harness-switch-divider" title={handoff.desc}>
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
          <div className="harness-switch-actions">
            <span className="harness-handoff-pill" title={handoff.desc}>
              {handoff.label}
            </span>
            {sessionId && (
              <button
                type="button"
                className={`harness-handoff-open ${expanded ? "open" : ""}`}
                aria-expanded={expanded}
                aria-label={`查看${toMeta.shortLabel}交接卡`}
                onClick={() => setExpanded((value) => !value)}
              >
                交接卡{pendingCount > 0 ? ` · ${pendingCount}` : ""}
                {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
            )}
          </div>
        </div>
        {sw.handoffMode !== "none" && (
          <span className="harness-handoff-detail">{handoff.desc}</span>
        )}
        {expanded && sessionId && (
          <section className="harness-handoff-card" aria-label="交接卡">
            <div className="handoff-card-head">
              <div>
                <strong>交给 {toMeta.name}</strong>
                <p>默认只发送引擎切换摘要，不重传旧附件全文或整份代码文件。只有这里明确确认的项目，才会随下一条目标引擎消息交接。</p>
              </div>
              <button
                type="button"
                className="handoff-icon-btn"
                title="刷新交接卡"
                aria-label="刷新交接卡"
                disabled={loading || busy}
                onClick={() => void loadCard()}
              >
                <RefreshCw size={13} className={loading ? "spin" : ""} />
              </button>
            </div>

            {error && !card && (
              <div className="handoff-card-error">
                <span>{error}</span>
                <button type="button" onClick={() => void loadCard()}>重试</button>
              </div>
            )}
            {loading && !card && (
              <div className="handoff-card-loading"><LoaderCircle size={14} className="spin" /> 正在整理历史附件、摘录与代码引用…</div>
            )}

            {card && (
              <>
                {pendingCount > 0 && (
                  <div className="handoff-pending-block">
                    <div className="handoff-pending-title">已确认，等待送达</div>
                    {card.pending.map((item) => (
                      <div key={item.id} className="handoff-pending-item">
                        <div>
                          <strong>{handoffSelectionKindLabel(item.kind)} · {item.label}</strong>
                          <small>{item.status === "sending"
                            ? "已随消息发出，正在等待接收确认"
                            : item.preview || "等待随下一条消息交接"}</small>
                        </div>
                        <button
                          type="button"
                          disabled={busy || item.status === "sending"}
                          onClick={() => void cancelSelection(item.id)}
                        >
                          {item.status === "sending" ? "已发出" : "取消"}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="handoff-tabs" role="tablist" aria-label="交接待选类型">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "attachments"}
                    className={tab === "attachments" ? "active" : ""}
                    onClick={() => { setTab("attachments"); setCandidate(null); setConfirmError(null); }}
                  >
                    旧附件 {card.attachments.length}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "excerpts"}
                    className={tab === "excerpts" ? "active" : ""}
                    onClick={() => { setTab("excerpts"); setCandidate(null); setConfirmError(null); }}
                  >
                    历史摘录 {card.excerpts.length}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "code"}
                    className={tab === "code" ? "active" : ""}
                    onClick={() => { setTab("code"); setCandidate(null); setConfirmError(null); }}
                  >
                    代码引用 {card.codeReferences.length}
                  </button>
                </div>

                {tab === "attachments" && (
                  card.attachments.length ? (
                    <div className="handoff-candidate-list" role="list">
                      {[...card.attachments].reverse().map((item) => {
                        const selected = candidate?.kind === "attachment" && candidate.item.id === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="listitem"
                            className={`handoff-candidate ${selected ? "selected" : ""}`}
                            onClick={() => {
                              setCandidate({ kind: "attachment", item });
                              setConfirmError(null);
                            }}
                          >
                            <span className="handoff-candidate-title">
                              第 {item.round} 轮 · {item.sourceLabel ? `${item.sourceLabel} · ` : ""}{item.name}
                            </span>
                            <span className="handoff-candidate-meta">
                              {[item.kind === "image" ? "图片" : "文件", item.mime, formatHandoffBytes(item.size)].filter(Boolean).join(" · ")}
                            </span>
                            {item.sourcePrompt && (
                              <span className="handoff-candidate-source">来源：{item.sourcePrompt}</span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="handoff-empty">当前会话还没有可交接的旧附件。</div>
                  )
                )}

                {tab === "excerpts" && (
                  recentExcerpts.length ? (
                    <>
                      {card.excerpts.length > recentExcerpts.length && (
                        <div className="handoff-list-note">仅显示最近 {recentExcerpts.length} 条摘录</div>
                      )}
                      <div className="handoff-candidate-list" role="list">
                        {recentExcerpts.map((item) => {
                          const selected = candidate?.kind === "excerpt" && candidate.item.id === item.id;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              role="listitem"
                              className={`handoff-candidate excerpt ${selected ? "selected" : ""}`}
                              onClick={() => {
                                setCandidate({ kind: "excerpt", item, excerpt: item.content });
                                setConfirmError(null);
                              }}
                            >
                              <span className="handoff-candidate-title">
                                第 {item.round} 轮 · {item.sourceLabel ?? (item.role === "assistant" ? "助手" : "你")}
                              </span>
                              <span className="handoff-excerpt-text">
                                {item.content}
                                {item.truncated && <span aria-hidden="true">…</span>}
                              </span>
                              {item.truncated && (
                                <span className="handoff-candidate-meta">
                                  仅显示前 {item.content.length} 字符 · 原文 {item.fullLength} 字符
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  ) : (
                    <div className="handoff-empty">当前会话还没有可交接的历史摘录。</div>
                  )
                )}

                {tab === "code" && (
                  recentCodeReferences.length ? (
                    <>
                      {card.codeReferences.length > recentCodeReferences.length && (
                        <div className="handoff-list-note">仅显示最近 {recentCodeReferences.length} 条代码引用</div>
                      )}
                      <div className="handoff-candidate-list" role="list">
                        {recentCodeReferences.map((item) => {
                          const selected = candidate?.kind === "code" && candidate.item.id === item.id;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              role="listitem"
                              className={`handoff-candidate code ${selected ? "selected" : ""}`}
                              onClick={() => {
                                setCandidate({ kind: "code", item });
                                setConfirmError(null);
                              }}
                            >
                              <span className="handoff-candidate-title">
                                第 {item.round} 轮 · {item.sourceLabel ?? (item.role === "assistant" ? "助手" : "你")}
                              </span>
                              <span className="handoff-code-reference">
                                {item.reference}{item.language ? ` · ${item.language}` : ""}
                              </span>
                              <span className="handoff-code-excerpt">{item.excerpt}</span>
                              {item.truncated && (
                                <span className="handoff-candidate-meta">
                                  仅显示前 {item.excerpt.length} 字符 · 原文 {item.fullLength} 字符
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  ) : (
                    <div className="handoff-empty">当前会话还没有可交接的代码引用。</div>
                  )
                )}

                {candidate && (
                  <div className="handoff-confirm-box">
                    {candidate.kind === "attachment" && (
                      <strong>
                        确认交接第 {candidate.item.round} 轮{candidate.item.sourceLabel ? `「${candidate.item.sourceLabel}」` : ""}附件「{candidate.item.name}」？
                      </strong>
                    )}
                    {candidate.kind === "excerpt" && (
                      <strong>
                        确认交接第 {candidate.item.round} 轮{candidate.item.sourceLabel ? `「${candidate.item.sourceLabel}」` : ""}摘录？
                      </strong>
                    )}
                    {candidate.kind === "code" && (
                      <strong>
                        确认交接第 {candidate.item.round} 轮代码引用「{candidate.item.reference}」？
                      </strong>
                    )}
                    {candidate.kind === "excerpt" && (
                      <textarea
                        rows={4}
                        maxLength={4000}
                        aria-label="待交接历史摘录"
                        value={candidate.excerpt}
                        disabled={busy}
                        onChange={(event) => {
                          setCandidate({ ...candidate, excerpt: event.target.value });
                          setConfirmError(null);
                        }}
                      />
                    )}
                    {candidate.kind === "code" && (
                      <>
                        <span className="handoff-code-reference">
                          {candidate.item.reference}{candidate.item.language ? ` · ${candidate.item.language}` : ""}
                        </span>
                        <pre className="handoff-code-preview">{candidate.item.excerpt}</pre>
                        <small>
                          来源：第 {candidate.item.round} 轮 · {candidate.item.sourceLabel ?? (candidate.item.role === "assistant" ? "助手" : "你")}。
                          只交接这段代码摘录，不读取或重传整份文件。
                          {candidate.item.truncated ? ` 原文共 ${candidate.item.fullLength} 字符，当前仅显示前 ${candidate.item.excerpt.length} 字符。` : ""}
                        </small>
                      </>
                    )}
                    {candidate.kind === "attachment" && candidate.item.sourcePrompt && (
                      <small>来源：{candidate.item.sourcePrompt}</small>
                    )}
                    {confirmError && <div className="handoff-card-error">{confirmError}</div>}
                    <div className="handoff-confirm-actions">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setCandidate(null);
                          setConfirmError(null);
                        }}
                      >
                        取消选择
                      </button>
                      <button
                        type="button"
                        className="handoff-confirm-primary"
                        disabled={busy || (candidate.kind === "excerpt" && !candidate.excerpt.trim())}
                        onClick={() => void confirmCandidate()}
                      >
                        {busy ? "确认中…" : "确认交给目标 Agent"}
                      </button>
                    </div>
                    <small>确认项会保存到目标引擎的待交接状态，只有在目标引擎确认收到下一条消息后才标记为已交接。</small>
                  </div>
                )}
              </>
            )}
          </section>
        )}
      </div>
    </div>
  );
});

/** 多 Agent 协同任务卡片列表组件 */
export const AgentTaskCardsBlock: React.FC<{
  tasks: AgentTaskRecord[];
  harnesses: HarnessInfo[];
  taskProgressMap: Record<string, AgentTaskProgressMeta>;
  title?: string;
  onCancelTask: (taskId: string) => Promise<boolean>;
  onViewDiff: () => void;
}> = ({ tasks, harnesses, taskProgressMap, title, onCancelTask, onViewDiff }) => {
  const [cancellingIds, setCancellingIds] = useState<Record<string, boolean>>({});
  const [expandedSummaryIds, setExpandedSummaryIds] = useState<Record<string, boolean>>({});

  if (tasks.length === 0) return null;

  const activeCount = tasks.filter((t) => isAgentTaskActive(t.status)).length;

  return (
    <div className="agent-tasks-section">
      <div className="agent-tasks-header">
        <span>
          ⚡ {title || "多 Agent 协同任务"}（{tasks.length}）
        </span>
        {activeCount > 0 && (
          <span className="agent-tasks-running-count">{activeCount} 项进行中</span>
        )}
      </div>
      <div className="agent-tasks-list">
        {tasks.map((task) => {
          const workerMeta = resolveHarnessDisplayMeta(task.workerHarness, harnesses);
          const statusMeta = resolveAgentTaskStatusMeta(task.status);
          const modeLabel = resolveAgentTaskModeLabel(task.mode, Boolean(task.worktreeBranch));
          const progress = taskProgressMap[task.id];
          const fileStats = summarizeAgentTaskFiles(task);
          const active = isAgentTaskActive(task.status);
          const canViewDiff = hasAgentTaskDiffFiles(task);
          const isCancelling = Boolean(cancellingIds[task.id]);
          const summaryText = task.summary?.trim() || "";
          const isLongSummary = summaryText.length > 140 || summaryText.includes("\n");
          const summaryExpanded = Boolean(expandedSummaryIds[task.id]);

          return (
            <div key={task.id} className={`agent-task-card tone-${statusMeta.tone}`}>
              <div className="agent-task-head">
                <div className="agent-task-title-wrap">
                  <strong className="agent-task-role">{resolveAgentTaskRoleLabel(task.role)}</strong>
                  <span className={`harness-badge tone-${workerMeta.badgeTone}`}>
                    {workerMeta.shortLabel}
                  </span>
                  <span className="agent-task-mode">{modeLabel}</span>
                  {task.modelId && <span className="agent-task-model">{task.modelId}</span>}
                </div>
                <span className={`agent-task-status tone-${statusMeta.tone}`}>
                  {statusMeta.label}
                </span>
              </div>

              {task.worktreeBranch && (
                <div className="agent-task-branch">
                  <span>Worktree 分支：</span>
                  <code>{task.worktreeBranch}</code>
                </div>
              )}

              {active && (
                <div className="agent-task-progress">
                  <span className="agent-task-dot" />
                  <span>
                    {progress?.toolName ? `[${progress.toolName}] ` : ""}
                    {progress?.message || (task.status === "queued" ? "等待调度执行…" : "正在协同执行中…")}
                  </span>
                </div>
              )}

              {fileStats.filesCount > 0 && (
                <div className="agent-task-files-stat">
                  <span>改动 {fileStats.filesCount} 个文件</span>
                  <span className="add">+{fileStats.additions}</span>
                  <span className="del">-{fileStats.deletions}</span>
                </div>
              )}

              {task.errorMessage && (
                <div className="agent-task-error">异常：{task.errorMessage}</div>
              )}

              {summaryText && (
                <div className="agent-task-summary">
                  <div className="agent-task-summary-head">
                    <span>结果摘要</span>
                    {isLongSummary && (
                      <button
                        type="button"
                        className="trace-args-toggle"
                        onClick={() =>
                          setExpandedSummaryIds((prev) => ({
                            ...prev,
                            [task.id]: !prev[task.id]
                          }))
                        }
                      >
                        {summaryExpanded ? "收起 ▾" : "展开全文 ▸"}
                      </button>
                    )}
                  </div>
                  <div className={`agent-task-summary-body ${isLongSummary && !summaryExpanded ? "clamped" : ""}`}>
                    {summaryText}
                  </div>
                </div>
              )}

              {(active || canViewDiff) && (
                <div className="agent-task-actions">
                  {active && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      style={{ padding: "2px 9px", fontSize: 11 }}
                      disabled={isCancelling}
                      onClick={async () => {
                        setCancellingIds((prev) => ({ ...prev, [task.id]: true }));
                        try {
                          await onCancelTask(task.id);
                        } finally {
                          setCancellingIds((prev) => ({ ...prev, [task.id]: false }));
                        }
                      }}
                    >
                      {isCancelling ? "中止中…" : "中止"}
                    </button>
                  )}
                  {canViewDiff && (
                    <button
                      type="button"
                      className="btn btn-subtle"
                      style={{ padding: "2px 9px", fontSize: 11 }}
                      onClick={onViewDiff}
                    >
                      查看 Diff
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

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
          {!budget && <code style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}> · {approval.toolName}</code>}
        </span>
        <span className={`risk-pill ${isL3 && !budget ? "high" : ""}`}>{budget ? "预算确认" : badgeText}</span>
      </div>

      {approval.detail && (
        <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>{approval.detail}</div>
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
                style={{ fontSize: 12, padding: "5px 8px", flex: 1 }}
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
  taskProgressMap: Record<string, AgentTaskProgressMeta>;
  streamingBusy: boolean;
  stopping: boolean;
  isLatest?: boolean;
  onDraftRecovery?: (text: string) => void;
  onContinueSteps: () => void;
  onCopyReply?: (text: string) => void;
  onRetryReply?: (entryId: string) => void;
  onLinkError: (msg: string) => void;
  onQuoteReply: (text: string) => void;
  onResolveApproval: (approvalId: string, decision: "allow_once" | "allow_session" | "reject", reason?: string) => Promise<void>;
  onCancelTask: (taskId: string) => Promise<boolean>;
  onViewDiff: () => void;
}> = memo(function AssistantMessageCard({
  sourceCall,
  sessionId,
  entry,
  scenes,
  harnesses,
  tasks,
  taskProgressMap,
  streamingBusy,
  stopping,
  isLatest = false,
  onDraftRecovery,
  onContinueSteps,
  onCopyReply,
  onRetryReply,
  onLinkError,
  onQuoteReply,
  onResolveApproval,
  onCancelTask,
  onViewDiff
}) {
  const [panel, setPanel] = useState<"reasoning" | "trace" | "approvals" | "progress" | null>(sourceCall ? "trace" : null);
  const panelId = React.useId();
  const [detail, setDetail] = useState<{ callId: string; field: "args" | "output" } | null>(null);
  const [copiedReply, setCopiedReply] = useState(false);
  const copyTimerRef = React.useRef<number | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const harnessMeta = useMemo(
    () => resolveHarnessDisplayMeta(entry.harnessId, harnesses),
    [entry.harnessId, harnesses]
  );

  const [issuesOnly, setIssuesOnly] = useState(false);
  const { pending: pendingApprovals, resolved: resolvedApprovals, counts: resolvedCounts } = useMemo(
    () => partitionApprovals(entry.approvals),
    [entry.approvals]
  );
  const waiting = pendingApprovals.length > 0;
  const hasRejected = resolvedCounts.rejected + resolvedCounts.timedOut + resolvedCounts.cancelled > 0;
  const settledEntry = useMemo(
    () => (entry.finishReason || entry.errorMessage ? settleEndedTurnTraces(entry) : entry),
    [entry]
  );
  const trace = useMemo(
    () => summarizeTrace(settledEntry.toolCalls, settledEntry.subagents, waiting),
    [settledEntry.toolCalls, settledEntry.subagents, waiting]
  );
  const StateIcon = trace?.state === "running" ? LoaderCircle : trace?.state === "waiting" ? ShieldAlert
    : trace?.state === "error" ? CircleAlert : trace?.state === "interrupted" ? CirclePause : CircleCheck;
  const { progress, answer } = useMemo(() => splitAssistantOutput(entry), [entry]);
  const thinking = entry.isStreaming && !stopping && !entry.content && !trace && !waiting;
  const showActivity = stopping || (entry.isStreaming && !waiting && trace?.state !== "running" && !(thinking && entry.reasoning));
  const resolvedApprovalsSummary = useMemo(
    () => formatResolvedApprovalsSummary(resolvedApprovals, resolvedCounts),
    [resolvedApprovals, resolvedCounts]
  );

  return (
    <div className="msg-row anim-in" data-message-id={entry.id}>
      <div className="msg-assistant">
        <div className="msg-head">
          <img className="agent-avatar" alt="" src={brandIcon} />
          <strong>{harnessMeta.id === "creaone-native" ? "CreaOne" : harnessMeta.shortLabel}</strong>
          {entry.scene && <span>· {resolveSceneMeta(entry.scene, scenes).label}</span>}
          {entry.modelId && <span style={{ fontFamily: "var(--font-mono)" }}>· {entry.modelId}</span>}
          {entry.turnId && <UsageBadge turnId={entry.turnId} />}
        </div>
        {entry.instructions?.map(item => (
          <details className="turn-instruction" key={item.id}>
            <summary><strong>你的本轮补充</strong><span>{item.content}</span></summary>
            <p>{item.content}</p>
          </details>
        ))}

        {(progress || entry.reasoning || trace || resolvedApprovals.length > 0) && (
          <div className="activity-group">
            <div className="activity-buttons">
              {entry.reasoning && (
                <button type="button" className={`reasoning-toggle${thinking ? " thinking" : ""}`}
                  aria-expanded={panel === "reasoning"} aria-controls={panel === "reasoning" ? panelId : undefined}
                  onClick={() => setPanel(panel === "reasoning" ? null : "reasoning")}>
                  <Brain size={15} />
                  {thinking ? "思考中" : "思考过程"}
                  <span className="activity-meta">{formatCharCount(entry.reasoning.length)}</span>
                  <ChevronDown className="activity-chevron" size={14} />
                </button>
              )}
              {trace && (
                <button type="button" className={`trace-summary ${trace.state}`} aria-live="polite"
                  aria-expanded={panel === "trace"} aria-controls={panel === "trace" ? panelId : undefined}
                  onClick={() => {
                    setIssuesOnly(false);
                    setPanel(panel === "trace" ? null : "trace");
                  }}>
                  <StateIcon className="activity-icon" size={15} />
                  <span className="activity-title" title={trace.label}>{trace.label}</span>
                  {trace.details && <span className="activity-meta">{trace.details}</span>}
                  {trace.marks.length > 1 && (
                    <span aria-hidden="true" className="trace-marks">
                      {trace.marks.map((status, i) => <i key={i} className={status} />)}
                    </span>
                  )}
                  <ChevronDown className="activity-chevron" size={14} />
                </button>
              )}
              {progress && <button type="button" className="reasoning-toggle"
                aria-expanded={panel === "progress"} aria-controls={panel === "progress" ? panelId : undefined}
                onClick={() => setPanel(panel === "progress" ? null : "progress")}>
                <ListPlus size={15} />执行进度
                <span className="activity-meta">{formatCharCount(progress.length)}</span>
                <ChevronDown className="activity-chevron" size={14} />
              </button>}
              {resolvedApprovals.length > 0 && (
                <button type="button" className="approval-history-summary"
                  title={resolvedApprovalsSummary} aria-label={resolvedApprovalsSummary}
                  aria-expanded={panel === "approvals"} aria-controls={panel === "approvals" ? panelId : undefined}
                  onClick={() => setPanel(panel === "approvals" ? null : "approvals")}>
                  {hasRejected ? <ShieldAlert size={15} color="var(--amber)" /> : <ShieldCheck size={15} />}
                  审批记录 {resolvedApprovals.length}
                  <ChevronDown className="activity-chevron" size={14} />
                </button>
              )}
            </div>
            {panel === "progress" && progress && <div id={panelId} className="msg-prose progress-prose">
              <MarkdownRenderer files fileContext={{ messageId: entry.messageEventId, turnId: entry.turnId }} content={progress} onLinkError={onLinkError} />
            </div>}
            {/* 执行中把最新一段思考实时露出来：DeepSeek 等外部引擎把叙述写在 reasoning 通道，
                否则整轮只剩「正在执行命令」，看不到任何流式文字。 */}
            {entry.isStreaming && !entry.content && entry.reasoning && panel !== "reasoning" && (
              <div className="thinking-live" aria-live="polite">
                <Brain size={14} className="thinking-live-icon" aria-hidden="true" />
                <span className="thinking-live-text">{reasoningTail(entry.reasoning)}</span>
              </div>
            )}
            {panel === "approvals" && resolvedApprovals.length > 0 && (
              <div className="approval-history-list" id={panelId}>
                {resolvedApprovals.map((appr) => {
                  const isAllowed = appr.status === "allow_once" || appr.status === "allow_session";
                  const statusLabel = resolveApprovalStatusLabel(appr.status, appr.expired, appr.resolutionReason);
                  return (
                    <div
                      key={appr.approvalId}
                      className={`approval-history-item ${isAllowed ? "done" : "rejected"}`}
                    >
                      <div className="approval-history-row">
                        <span className="approval-history-title">
                          {appr.title || "操作风险审批"} ·{" "}
                          <code>{appr.toolName}</code>
                        </span>
                        <span className={`risk-pill ${isAllowed ? "ok" : "no"}`}>
                          {statusLabel}
                        </span>
                      </div>
                      {appr.commandOrPath && (
                        <div className="approval-history-target" title={appr.commandOrPath}>
                          {appr.commandOrPath}
                        </div>
                      )}
                      {appr.guardrailReason && (
                        <div className="approval-history-guardrail">
                          🛡 {appr.guardrailReason}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {panel === "reasoning" && entry.reasoning && (
              <div id={panelId} className="reasoning-text">{entry.reasoning}</div>
            )}
            {panel === "trace" && trace && (
              <div id={panelId} className="trace-body">
                <div className="trace-heading">
                  <strong>执行时间线 · {trace.steps.length} 步</strong>
                  {trace.issues > 0 && (
                    <button type="button" aria-pressed={issuesOnly}
                      onClick={() => setIssuesOnly(!issuesOnly)}>只看异常 · {trace.issues}</button>
                  )}
                </div>
                {(trace.timing || (trace.issues > 0 && onDraftRecovery)) && (
                  <div className="trace-analysis">
                    {trace.timing && (
                      <span title="仅统计已上报耗时的结束步骤，并行和嵌套步骤可能重叠">
                        {trace.timing.count} 步累计 {formatStepTime(trace.timing.totalMs)}
                        {trace.timing.count > 1 && <> · 最慢为第 {trace.timing.longestStep} 步（{formatStepTime(trace.timing.longestMs)}）</>}
                      </span>
                    )}
                    {trace.issues > 0 && onDraftRecovery && (
                      <button type="button" title="将异常步骤追加到输入框，确认后再发送"
                        onClick={() => onDraftRecovery(recoveryDraft(trace.steps))}>拟定恢复指令</button>
                    )}
                  </div>
                )}
                {trace.steps.map((step, index) => {
                  if (issuesOnly && trace.issues && step.status !== "error" && step.status !== "interrupted") return null;
                  const number = <span className="trace-number">第 {index + 1} 步</span>;
                  if ("subagentId" in step) {
                    const label = { running: "调研中", interrupted: "已中断", error: "异常", done: "已完成" }[step.status];
                    return (
                      <div key={`agent-${step.subagentId}`} className={`trace-step-wrap ${step.status}`}>
                        <div className="trace-step">
                          {number}
                          <span className="badge sub">子代理</span>
                          <span className={`badge ${step.status === "error" ? "fail" : step.status}`}>{label}</span>
                          <strong>{step.role}</strong>
                          {typeof step.durationMs === "number" && <span className="time">{formatStepTime(step.durationMs)}</span>}
                        </div>
                        {step.task && <div className="subagent-task-line">任务 · {step.task}</div>}
                        {step.summary && <div className="subagent-summary-line">结论 · {step.summary}</div>}
                      </div>
                    );
                  }
                  const tool = step;
                  const isSubagentTool = tool.toolName === "spawn_subagent";
                  const isWorkBrowserHostTrace = tool.toolName === "creaone_work_browser_trace" &&
                    tool.callId.startsWith("creaone-work-browser:");
                  const isWorkBrowser = isWorkBrowserHostTrace ||
                    (entry.harnessId === "creaone-native" && /^browser_(?:open|observe|read|scroll_to|act|request_human_handoff)$/u.test(tool.toolName));
                  const browserOutcomeUnknown = isWorkBrowserHostTrace && tool.summary?.endsWith(" · 结果待确认");
                  const badgeClass = browserOutcomeUnknown ? "badge" :
                    tool.status === "running"
                      ? "badge running"
                      : tool.status === "error"
                        ? "badge fail"
                        : "badge";
                  const statusLabel = browserOutcomeUnknown ? "待确认" :
                    tool.status === "interrupted" ? "已中断" : tool.status === "running" ? "执行中" : tool.status === "error" ? "失败" : tool.riskLevel;
                  const argPreview = summarizeToolArgs(tool.args);
                  const filePath = tool.status === "done" && tool.ok !== false &&
                    ["write_file", "patch_file", "office_export_spreadsheet", "office_export_word"].includes(tool.toolName) &&
                    typeof tool.args.path === "string" && tool.args.path;
                  const hasArgs = tool.argsRef || Object.keys(tool.args).length > 0;
                  const argsExpanded = detail?.callId === tool.callId && detail.field === "args";
                  const outputExpanded = detail?.callId === tool.callId && detail.field === "output";
                  return (
                    <div
                      key={`tool-${tool.callId}`}
                      className={`trace-step-wrap ${browserOutcomeUnknown ? "done" : tool.status}${sourceCall === tool.callId ? " source-step" : ""}`}
                    >
                      <div className="trace-step">
                        {number}
                        <span className={badgeClass}>{statusLabel}</span>
                        {isSubagentTool && <span className="badge sub">Subagent</span>}
                        <strong
                          style={{ color: "var(--text-primary)" }}
                          title={tool.toolName}
                        >
                          {isWorkBrowser ? "CreaOne 工作浏览器" : toolAction(tool.toolName)}
                        </strong>
                        {tool.summary && tool.summary !== "操作完成" && <span>{tool.summary}</span>}
                        {!argsExpanded && filePath ? <FileLink path={filePath} /> : !argsExpanded && argPreview && (
                          <span className="trace-args-preview" title={argPreview}>
                            {argPreview}
                          </span>
                        )}
                        {(["args", "output"] as const).map(field => {
                          if (field === "args" ? !hasArgs : !tool.outputRef && tool.output == null) return null;
                          const open = field === "args" ? argsExpanded : outputExpanded;
                          const label = field === "args" ? "参数" : "输出";
                          return (
                            <button key={field} type="button" className="trace-args-toggle" aria-expanded={open}
                              onClick={() => setDetail(open ? null : { callId: tool.callId, field })}>
                              {open ? "收起" + label : label + " ▸"}
                            </button>
                          );
                        })}
                        {typeof tool.durationMs === "number" && (
                          <span className="time">{formatStepTime(tool.durationMs)}</span>
                        )}
                      </div>
                      {detail?.callId === tool.callId && (
                        <ToolDetail key={detail.field} sessionId={sessionId} field={detail.field}
                          eventId={argsExpanded ? tool.argsRef : tool.outputRef} inline={argsExpanded ? tool.args : tool.output} />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 多 Agent 协同任务卡片列表 */}
        {tasks.length > 0 && (
          <AgentTaskCardsBlock
            tasks={tasks}
            harnesses={harnesses}
            taskProgressMap={taskProgressMap}
            onCancelTask={onCancelTask}
            onViewDiff={onViewDiff}
          />
        )}

        {/* 正文文本渲染（全功能 GFM Markdown） */}
        {answer && (
          <AnswerProse content={answer} fileContext={{ messageId: entry.messageEventId, turnId: entry.turnId }} streaming={entry.isStreaming && !stopping} onLinkError={onLinkError} onQuote={onQuoteReply} />
        )}

        {showActivity && (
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
                style={{ padding: "4px 10px", fontSize: 11.5 }}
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
                style={{ padding: "4px 10px", fontSize: 11.5 }}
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

/** 取思考内容最后一段作为实时预览，让外部引擎执行期间也能看到流式文字。 */
export function reasoningTail(text: string, limit = 180): string {
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const tail = lines.at(-1) ?? text.trim();
  return tail.length > limit ? "…" + tail.slice(-limit) : tail;
}

export function LiveActivity({ label }: { label: string }) {
  return (
    <div className="chat-running-row" role="status" aria-live="polite">
      <span aria-hidden="true" className="activity-dots"><i /><i /><i /></span>
      {label}
    </div>
  );
}
