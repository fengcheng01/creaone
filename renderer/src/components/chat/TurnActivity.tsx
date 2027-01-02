import React, { memo, useMemo } from "react";
import {
  CircleCheck, CircleAlert, CirclePause, Globe, LoaderCircle, ChevronDown, MonitorSmartphone, Plug, ShieldAlert,
  TriangleAlert, Zap
} from "lucide-react";
import { ToolDetail } from "../ArtifactDetail";
import { FileLink } from "../Deliverable";
import { MarkdownRenderer } from "../MarkdownRenderer";
import { Elapsed } from "./Elapsed";
import { FloatingTooltip } from "../ui/FloatingTooltip";
import { useHistoryState } from "./HistoryState";
import { ReasoningText } from "./ReasoningText";
import { apiClient } from "../../api/client";
import type {
  ChatEntry, DeliverableContext, DesktopActionPhase, LoadedSkillNotice, SessionEventRecord,
} from "../../types/contract";
import { DESKTOP_CAPABILITY_KIND_LABELS, summarizeComputerUseTurn } from "../../utils/computerUse";
import { projectEventsToChatEntries } from "../../utils/harness";
import { resolveActivityPagination } from "../../utils/activityPagination";
import {
  formatResolvedApprovalsSummary, resolveApprovalStatusLabel, summarizeTrace, recoveryDraft,
  formatStepTime, toolAction, summarizeToolArgs, type PartitionedApprovals
} from "../../utils/chatUi";
import { shouldFollowChatBottom } from "../../utils/chatScroll";
import { activityRows, groupReadActivity } from "../../utils/turnActivity";
import {
  describeMcpCapabilitySource,
  describeSkillCapabilityOrigin,
  resolveLiveActivityPreview,
  resolveStepCapability,
  summarizeTurnCapabilities
} from "../../utils/turnCapabilities";
import { useThrottledValue } from "../../hooks/useThrottledValue";
import { isReducedMotionPreferred, useAnimatedPresence } from "../../hooks/useAnimatedPresence";

interface Props {
  header?: React.ReactNode;
  id: string;
  sessionId?: string;
  sourceCall?: string;
  harnessId?: string;
  trace: ReturnType<typeof summarizeTrace>;
  progress: string;
  reasoning?: string;
  points: ChatEntry["activity"];
  approvals: PartitionedApprovals;
  deferredActivity?: ChatEntry["deferredActivity"];
  loadedSkills?: LoadedSkillNotice[];
  start?: string;
  end?: string;
  live: boolean;
  failed: boolean;
  stopping: boolean;
  answering: boolean;
  fileContext: DeliverableContext;
  onLinkError: (message: string) => void;
  onDraftRecovery?: (text: string) => void;
  desktopLiveState?: {
    actionPhase?: DesktopActionPhase;
    missingPermission?: boolean;
    handoffRequired?: boolean;
  };
}

const pageSize = 40;

interface PanelProps {
  id: string;
  recent: boolean;
  rows: ReturnType<typeof activityRows>;
  compactReads: boolean;
  historyLimit: number;
  setLimit: (limit: number) => void;
  header: React.ReactNode;
  children: (row: PanelProps["rows"][number]) => React.ReactNode;
}

// 先保留当前页，在 DOM 更新前确认仍贴底才移动窗口。上滚和增量同帧时，scroll 事件可能尚未派发。
class ActivityPanel extends React.Component<PanelProps, { first: number; count: number }, boolean> {
  private readonly panel = React.createRef<HTMLDivElement>();
  state = { first: Math.max(0, this.props.rows.length - pageSize), count: pageSize };

  private get first() {
    if (!this.props.recent) return 0;
    return Math.min(this.state.first, Math.max(0, this.props.rows.length - this.state.count));
  }

  private atBottom() {
    const node = this.panel.current!;
    return shouldFollowChatBottom(node.scrollHeight - node.scrollTop - node.clientHeight);
  }

  getSnapshotBeforeUpdate(previous: PanelProps) {
    return this.props.recent && previous.rows !== this.props.rows && this.atBottom();
  }

  componentDidMount() {
    if (this.props.recent) this.follow();
  }

  componentDidUpdate(_previous: PanelProps, _state: unknown, atBottom: boolean) {
    if (atBottom) this.latest();
  }

  private follow = () => {
    const node = this.panel.current!;
    node.scrollTop = node.scrollHeight;
  };

  private latest(count = this.state.count) {
    const first = Math.max(0, this.props.rows.length - count);
    if (first === this.state.first && count === this.state.count) this.follow();
    else this.setState({ first, count }, this.follow);
  }

  private onScroll = () => {
    if (this.first + this.state.count < this.props.rows.length && this.atBottom()) this.latest();
  };

  private earlier = (event: React.MouseEvent<HTMLButtonElement>) => {
    const node = event.currentTarget.nextElementSibling;
    const panel = this.panel.current!;
    if (!node) return;
    const relativeTop = () => node.getBoundingClientRect().top - panel.getBoundingClientRect().top;
    const top = relativeTop();
    const added = Math.min(pageSize, this.first);
    this.setState({ first: this.first - added, count: this.state.count + added }, () => {
      if (panel.contains(node)) panel.scrollTop += relativeTop() - top;
    });
  };

  render() {
    const { id, recent, rows, historyLimit, setLimit, header, children: renderRow } = this.props;
    const first = this.first;
    const endIndex = recent ? first + this.state.count : historyLimit;
    const remaining = rows.length - endIndex;
    return (
      <div className="trace-body" id={id} ref={this.panel} onScroll={recent ? this.onScroll : undefined}>
        {header}
        {first > 0 && <button type="button" className="trace-args-toggle trace-earlier"
          onClick={this.earlier}>显示更早的 {Math.min(pageSize, first)} 条 · 共 {first} 条未显示</button>}
        {this.props.compactReads ? groupReadActivity(rows.slice(first, endIndex)).map(group =>
          group.tool && group.rows.length >= 3 ? (
            <details key={group.rows[0].key} className="trace-read-group">
              <summary>{toolAction(group.tool)} · {group.rows.length} 次成功</summary>
              {group.rows.map(renderRow)}
            </details>
          ) : group.rows.map(renderRow)
        ) : rows.slice(first, endIndex).map(renderRow)}
        {remaining > 0 && (recent
          ? <button type="button" className="trace-args-toggle" onClick={() => this.latest(pageSize)}>回到最新活动</button>
          : <button type="button" className="trace-args-toggle"
              onClick={() => setLimit(endIndex + pageSize)}>再显示 {Math.min(pageSize, remaining)} 条 · 剩余 {remaining} 条</button>
        )}
      </div>
    );
  }
}

export const TurnActivity = memo(function TurnActivity({
  header, id, sessionId, sourceCall, harnessId, trace, progress, reasoning, points, approvals, deferredActivity, loadedSkills, start, end,
  live, failed, stopping, answering, fileContext, onLinkError, onDraftRecovery, desktopLiveState
}: Props) {
  const panelId = React.useId();
  const [expanded, setExpanded] = useHistoryState(id + ":activity", !!sourceCall);
  const panelPresence = useAnimatedPresence(expanded, 165);
  const panelCollapseRef = React.useRef<HTMLDivElement | null>(null);
  const prevExpandedRef = React.useRef(expanded);
  const collapseTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const [issuesOnly, setIssuesOnly] = useHistoryState(id + ":issues", false);
  const [capOnly, setCapOnly] = useHistoryState(id + ":capOnly", false);
  const [limit, setLimit] = useHistoryState(id + ":limit", pageSize);
  const [detail, setDetail] = useHistoryState<{ callId: string; field: "args" | "output" } | null>(id + ":detail", null);
  // 运行中的状态栏高度与展开状态在完成后保持不变，避免正文或用户阅读位置跳动。
  const [streamed, setStreamed] = React.useState(live && !sourceCall);
  const [loadedEvents, setLoadedEvents] = React.useState<SessionEventRecord[]>([]);
  const [loadedOffset, setLoadedOffset] = React.useState(0);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [activityTotal, setActivityTotal] = React.useState<number | null>(null);
  const [activityHasMore, setActivityHasMore] = React.useState(false);
  const hasDeferred = Boolean(deferredActivity && sessionId);
  const loadDeferredBatch = React.useCallback(async (offset: number) => {
    if (!deferredActivity || !sessionId || loadingMore) return;
    setLoadingMore(true);
    setLoadError(null);
    try {
      const page = await apiClient.turnActivityPage(sessionId, deferredActivity.turnId, offset, 80);
      setLoadedEvents(prev => offset === 0 ? page.events : [...prev, ...page.events]);
      setLoadedOffset(offset + page.events.length);
      setActivityTotal(page.total);
      setActivityHasMore(page.hasMore);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "加载活动明细失败");
    } finally {
      setLoadingMore(false);
    }
  }, [deferredActivity, sessionId, loadingMore]);
  React.useEffect(() => {
    if (expanded && hasDeferred && loadedOffset === 0 && !loadingMore && !loadError) {
      void loadDeferredBatch(0);
    }
  }, [expanded, hasDeferred, loadedOffset, loadingMore, loadError, loadDeferredBatch]);
  const effectiveTrace = useMemo(() => {
    if (!hasDeferred || loadedEvents.length === 0) return trace;
    const projected = projectEventsToChatEntries(loadedEvents);
    const mergedCalls = projected.flatMap(entry => entry.toolCalls);
    return summarizeTrace(mergedCalls, [], approvals.pending.length > 0) ?? trace;
  }, [hasDeferred, loadedEvents, trace, approvals.pending.length]);
  React.useEffect(() => {
    if (live && !sourceCall && !streamed) setStreamed(true);
  }, [live, sourceCall, streamed]);
  const waiting = approvals.pending.length > 0;
  const { rejected, timedOut, cancelled } = approvals.counts;
  const denied = rejected + timedOut + cancelled;
  const state = waiting ? "waiting" : failed ? "error" : live ? "running" : effectiveTrace?.state ?? (deferredActivity?.failedSteps ? "done" : "done");
  const hasIssues = Boolean(effectiveTrace?.issues || deferredActivity?.failedSteps);
  const StateIcon = state === "running" ? LoaderCircle : state === "waiting" ? ShieldAlert
    : state === "error" ? CircleAlert : state === "interrupted" ? CirclePause
    : hasIssues ? TriangleAlert : CircleCheck;
  const capabilitySteps = useMemo(() => {
    const base = effectiveTrace?.steps ?? [];
    if (!hasDeferred || loadedEvents.length === 0 || !trace?.steps?.length) return base;
    const seen = new Set(base.map(s => "callId" in s ? s.callId : s.subagentId));
    const extra = trace.steps.filter(s => !seen.has("callId" in s ? s.callId : s.subagentId));
    return extra.length > 0 ? [...base, ...extra] : base;
  }, [effectiveTrace?.steps, hasDeferred, loadedEvents.length, trace?.steps]);
  const computerUseSummary = useMemo(
    () => summarizeComputerUseTurn(capabilitySteps, {
      live,
      waitingApproval: waiting,
      stopping,
      failed,
      missingPermission: Boolean(live && desktopLiveState?.missingPermission),
      handoffRequired: Boolean(live && desktopLiveState?.handoffRequired),
      desktopPhase: live ? desktopLiveState?.actionPhase : undefined,
    }),
    [capabilitySteps, live, waiting, stopping, failed, desktopLiveState?.missingPermission, desktopLiveState?.handoffRequired, desktopLiveState?.actionPhase],
  );
  const label = computerUseSummary.hasComputerUse
    ? computerUseSummary.compactLabel
    : waiting ? "等待审批" : stopping ? "正在停止" : failed ? "执行异常"
      : effectiveTrace?.state === "running" ? effectiveTrace.label : live ? answering ? "正在生成回复" : "思考中"
      : (effectiveTrace?.issues || deferredActivity?.failedSteps) ? "执行有异常" : (effectiveTrace || deferredActivity) ? "执行结束" : "活动记录";
  const counts = effectiveTrace?.counts;
  const displayDoneCount = counts?.done ?? (deferredActivity ? Math.max(0, deferredActivity.totalSteps - deferredActivity.failedSteps) : 0);
  const displayErrorCount = counts?.error ?? (deferredActivity?.failedSteps ?? 0);
  const pinned = !sourceCall && (streamed || live);
  const filtering = issuesOnly && !!(effectiveTrace?.issues);
  const capabilities = useMemo(
    () => summarizeTurnCapabilities(
      capabilitySteps,
      loadedSkills,
      deferredActivity?.capabilities,
      { live: live && loadedEvents.length === 0 }
    ),
    [capabilitySteps, loadedSkills, deferredActivity?.capabilities, live, loadedEvents.length]
  );
  const hasCapabilitySteps = useMemo(
    () => (effectiveTrace?.steps ?? []).some(step => resolveStepCapability(step) !== null),
    [effectiveTrace?.steps]
  );
  const filterCapOnly = capOnly && hasCapabilitySteps;
  const preview = pinned && !expanded && !waiting && !stopping
    ? resolveLiveActivityPreview(effectiveTrace?.steps ?? [], points, reasoning, progress) : null;
  const visiblePreview = useThrottledValue(preview);
  // 仅在用户主动切换 expanded 时执行一次性 165ms 纵向高度过渡；
  // 过渡结束后立即清除内联 height 恢复 auto，避免流式输出和新增工具步骤触发反复高度动画。
  React.useLayoutEffect(() => {
    const clearCollapseTimer = () => {
      if (collapseTimerRef.current !== null) {
        clearTimeout(collapseTimerRef.current);
        collapseTimerRef.current = null;
      }
    };
    if (prevExpandedRef.current === expanded) return;
    prevExpandedRef.current = expanded;
    clearCollapseTimer();
    const el = panelCollapseRef.current;
    if (!el || isReducedMotionPreferred()) {
      if (el) {
        el.classList.remove("is-animating", "is-closing");
        el.style.height = "";
        el.style.opacity = "";
      }
      return;
    }

    const cleanup = () => {
      clearCollapseTimer();
      el.removeEventListener("transitionend", onEnd);
      el.classList.remove("is-animating", "is-closing");
      el.style.height = "";
      el.style.opacity = "";
    };
    const onEnd = (event: TransitionEvent) => {
      if (event.target === el && event.propertyName === "height") cleanup();
    };

    if (expanded) {
      const startH = el.classList.contains("is-animating") ? el.getBoundingClientRect().height : 0;
      el.classList.remove("is-animating", "is-closing");
      el.style.height = "";
      const targetH = el.scrollHeight;
      el.style.height = `${startH}px`;
      el.style.opacity = startH > 0 ? "1" : "0";
      void el.offsetHeight;
      el.classList.add("is-animating");
      el.addEventListener("transitionend", onEnd);
      el.style.height = `${targetH}px`;
      el.style.opacity = "1";
      collapseTimerRef.current = setTimeout(cleanup, 195);
    } else {
      const startH = el.getBoundingClientRect().height;
      el.classList.remove("is-animating", "is-closing");
      el.style.height = `${startH}px`;
      el.style.opacity = "1";
      void el.offsetHeight;
      el.classList.add("is-animating", "is-closing");
      el.style.height = "0px";
      el.style.opacity = "0";
      collapseTimerRef.current = setTimeout(() => {
        collapseTimerRef.current = null;
        el.classList.remove("is-animating", "is-closing");
        el.style.height = "";
        el.style.opacity = "";
      }, 195);
    }
    return () => {
      clearCollapseTimer();
      el.removeEventListener("transitionend", onEnd);
    };
  }, [expanded, panelPresence.mounted]);

  const inferredOnly = points !== undefined && points.length > 0 && points.every(p => p.inferred);
  const grouped = panelPresence.mounted && !live && !!effectiveTrace && inferredOnly && !!(reasoning || progress);
  const rows = useMemo(() => {
    if (!panelPresence.mounted) return [];
    const base = activityRows(effectiveTrace?.steps ?? [], points, grouped ? "" : reasoning ?? "", grouped ? "" : progress, approvals.resolved, filtering);
    if (!filterCapOnly) return base;
    return base.filter(row => row.kind === "step" && resolveStepCapability(row.step) !== null);
  }, [panelPresence.mounted, effectiveTrace, points, reasoning, progress, approvals.resolved, filtering, filterCapOnly, grouped]);
  const sourceIndex = sourceCall ? rows.findIndex(row =>
    row.kind === "step" && "callId" in row.step && row.step.callId === sourceCall) : -1;
  const pagination = resolveActivityPagination(
    deferredActivity, loadedOffset, activityTotal, activityHasMore, effectiveTrace?.steps.length ?? 0,
  );
  const deferredRemaining = pagination.remaining;
  const canLoadMore = pagination.canLoadMore;
  const displayedStepCount = pagination.steps;
  const isPartialCapabilities = Boolean(
    hasDeferred && !deferredActivity?.capabilities && (canLoadMore || loadedEvents.length === 0)
  );
  const showPartialCapabilitiesHint = isPartialCapabilities && (capabilities.hasAny || expanded);
  return (
    <div className="activity-group">
      <div className="activity-buttons">
        {header}
        <button type="button" className={`trace-summary ${state}${state === "done" && hasIssues ? " has-issues" : ""}${pinned ? " is-status-bar" : ""}`} aria-expanded={expanded}
          aria-controls={expanded ? panelId : undefined} onClick={() => setExpanded(!expanded)}>
          <span className="activity-state">
            <span key={`${state}:${stopping ? "stopping" : ""}:${waiting ? "waiting" : ""}`} className="turn-status-swap">
              <StateIcon className="activity-icon" size={15} />
              <span className="activity-title" title={label}>{label}</span>
            </span>
            {!!displayDoneCount && <span className="activity-meta">{displayDoneCount} 步完成</span>}
            {counts && counts.running > 1 && <span>{counts.running} 项并行</span>}
            {!!displayErrorCount && <strong className="activity-failure">{displayErrorCount} 项失败</strong>}
            {!!counts?.interrupted && <strong className="activity-warning">{counts.interrupted} 项中断</strong>}
            {!!denied && <strong className="activity-warning">{denied} 项未获批</strong>}
            <Elapsed start={start} end={end} live={live} />
          </span>
          {pinned && <span className="activity-preview" aria-hidden={expanded || !preview || !visiblePreview}>
            {!expanded && preview && visiblePreview ? (
              visiblePreview.badgeKind === "computer_use" ? (
                <span className="activity-preview-text">{computerUseSummary.compactLabel || "正在操作应用"}</span>
              ) : (
                <>
                  {visiblePreview.badgeKind && visiblePreview.badgeLabel && (
                    <span className={`cap-src-chip ${visiblePreview.badgeKind}`}>
                      {visiblePreview.badgeKind === "work_browser" ? <Globe size={11} />
                        : visiblePreview.badgeKind === "mcp" ? <Plug size={11} /> : <Zap size={11} />}
                      {visiblePreview.badgeLabel}
                    </span>
                  )}
                  <span className="activity-preview-text">{visiblePreview.text}</span>
                </>
              )
            ) : ""}
          </span>}
          {pinned ? <span className="activity-expand">
            {expanded ? "收起" : "展开"}
            <ChevronDown className="activity-chevron" size={14} />
          </span> : <ChevronDown className="activity-chevron" size={14} />}
        </button>
      </div>
      {(capabilities.hasAny || showPartialCapabilitiesHint) && (
        <div className="turn-capabilities" aria-label="本轮使用的 MCP 与技能">
          {capabilities.mcps.map(mcp => {
            const sourceText = describeMcpCapabilitySource(mcp.source);
            const pillKind = mcp.kind ?? "mcp";
            const pillLabel = pillKind === "computer_use"
              ? "CreaOne 电脑操作"
              : pillKind === "work_browser"
                ? "CreaOne 工作浏览器"
                : mcp.source === "external"
                  ? `外部 MCP · ${mcp.server}`
                  : `MCP · ${mcp.server}`;
            const PillIcon = pillKind === "computer_use" ? MonitorSmartphone : pillKind === "work_browser" ? Globe : Plug;
            return (
              <FloatingTooltip
                key={`mcp:${mcp.key}`}
                content={
                  <>
                    <span className="turn-cap-tt-head">
                      <span>{mcp.server}</span>
                      <span>共 {mcp.totalCount} 次</span>
                    </span>
                    <span className="turn-cap-tt-desc">{sourceText}</span>
                    {mcp.tools.map(tool => (
                      <span className="turn-cap-tt-row" key={tool.name}>
                        <span className="mono">{tool.name}</span>
                        <span>×{tool.count}</span>
                      </span>
                    ))}
                  </>
                }
              >
                {triggerProps => (
                  <span
                    {...triggerProps}
                    tabIndex={0}
                    className={`turn-cap-pill ${pillKind}${mcp.active && live ? " is-active" : ""}`}
                  >
                    <PillIcon size={11} aria-hidden="true" />
                    <span>{pillLabel}</span>
                    {mcp.totalCount > 1 && <span className="turn-cap-count">×{mcp.totalCount}</span>}
                  </span>
                )}
              </FloatingTooltip>
            );
          })}
          {capabilities.skills.map(skill => {
            const originText = describeSkillCapabilityOrigin(skill);
            return (
              <FloatingTooltip
                key={skill.key}
                content={
                  <>
                    <span className="turn-cap-tt-head">
                      <span>{skill.name}</span>
                      <span>{skill.origin === "creaone" ? "CreaOne" : "外部引擎"}</span>
                    </span>
                    <span className="turn-cap-tt-desc">{originText}</span>
                    {skill.id && <span className="turn-cap-tt-desc mono">ID: {skill.id}</span>}
                  </>
                }
              >
                {triggerProps => (
                  <span
                    {...triggerProps}
                    tabIndex={0}
                    className={`turn-cap-pill skill${skill.active && live ? " is-active" : ""}`}
                  >
                    <Zap size={11} aria-hidden="true" />
                    <span>Skill · {skill.name}</span>
                    {skill.disambiguator && <span className="turn-cap-id">#{skill.disambiguator}</span>}
                    {skill.status === "prepared" && <span className="turn-cap-count">已准备</span>}
                    {skill.count > 1 && <span className="turn-cap-count">×{skill.count}</span>}
                  </span>
                )}
              </FloatingTooltip>
            );
          })}
          {showPartialCapabilitiesHint && (
            <span
              className="turn-cap-partial"
              title="本轮历史活动记录尚未全部加载，当前仅统计已加载部分"
            >
              已加载部分
            </span>
          )}
        </div>
      )}
      {panelPresence.mounted && <div ref={panelCollapseRef} className="trace-panel-collapse" {...panelPresence.props}>
      <ActivityPanel key={pinned ? String(filtering) : "history"} id={panelId}
        compactReads={!live && !sourceCall && !filtering && !filterCapOnly}
        recent={pinned} rows={rows} historyLimit={Math.max(limit, sourceIndex + 1, loadedEvents.length)} setLimit={setLimit} header={<>
        {computerUseSummary.hasComputerUse && computerUseSummary.toolCount > 0 && (
          <div className="computer-use-summary-strip" role="region" aria-label="电脑操作执行摘要">
            <span className="cu-sum-caps">
              能力：{computerUseSummary.capabilityLabels.join(" · ") || "语义"}
            </span>
            <span className="cu-sum-metrics">
              工具 {computerUseSummary.toolCount} 次
              {" · "}耗时 {formatStepTime(computerUseSummary.durationMs)}
              {" · "}失败 {computerUseSummary.failureCount} 次
              {" · "}截图 {computerUseSummary.screenshotCount} 次
            </span>
          </div>
        )}
        {effectiveTrace && <>
          <div className="trace-heading">
            <strong>执行时间线 · {displayedStepCount} 步</strong>
            <div className="trace-heading-actions">
              {hasCapabilitySteps && (
                <button type="button" aria-pressed={filterCapOnly}
                  onClick={() => {
                    const next = !capOnly;
                    setCapOnly(next);
                    if (next) setIssuesOnly(false);
                  }}>仅 MCP &amp; Skill</button>
              )}
              {effectiveTrace.issues > 0 && (
                <button type="button" aria-pressed={issuesOnly}
                  onClick={() => {
                    const next = !issuesOnly;
                    setIssuesOnly(next);
                    if (next) setCapOnly(false);
                  }}>只看异常 · {effectiveTrace.issues}</button>
              )}
            </div>
          </div>
          {(effectiveTrace.timing || (effectiveTrace.issues > 0 && onDraftRecovery)) && (
            <div className="trace-analysis">
              {effectiveTrace.timing && (
                <span title="仅统计已上报耗时的结束步骤，并行和嵌套步骤可能重叠">
                  {effectiveTrace.timing.count} 步累计 {formatStepTime(effectiveTrace.timing.totalMs)}
                  {effectiveTrace.timing.count > 1 && <> · 最慢为第 {effectiveTrace.timing.longestStep} 步（{formatStepTime(effectiveTrace.timing.longestMs)}）</>}
                </span>
              )}
              {effectiveTrace.issues > 0 && onDraftRecovery && (
                <button type="button" title="将异常步骤追加到输入框，确认后再发送"
                  onClick={() => onDraftRecovery(recoveryDraft(effectiveTrace.steps))}>拟定恢复指令</button>
              )}
            </div>
          )}
        </>}
        {hasDeferred && (loadingMore || loadError || canLoadMore) && (
          <div className="trace-analysis">
            {loadingMore && <span>正在按需加载工具活动明细…</span>}
            {!loadingMore && loadError && (
              <button type="button" className="trace-args-toggle" onClick={() => void loadDeferredBatch(loadedOffset)}>
                加载失败：{loadError}（点击重试）
              </button>
            )}
            {!loadingMore && !loadError && canLoadMore && (
              <button type="button" className="trace-args-toggle" onClick={() => void loadDeferredBatch(loadedOffset)}>
                再加载 {Math.min(80, deferredRemaining)} 条活动记录 · 剩余 {deferredRemaining} 条
              </button>
            )}
          </div>
        )}
        {waiting && <strong className="activity-warning">有 {approvals.pending.length} 项操作等待审批，见下方确认卡片</strong>}
        {approvals.resolved.length > 0 && <div className="trace-analysis">
          {formatResolvedApprovalsSummary(approvals.resolved, approvals.counts)}
        </div>}
        {grouped && !filtering && <section className="trace-grouped">
          <div className="trace-analysis">本轮文字汇总 · 未记录与工具步骤的先后顺序</div>
          {reasoning && <ReasoningText text={reasoning} />}
          {progress && <div className="msg-prose progress-prose">
            <MarkdownRenderer files fileContext={fileContext} stateKey={id + ":progress"} content={progress} onLinkError={onLinkError} />
          </div>}
        </section>}
      </>}>
        {row => {
          if (row.kind === "approval") {
            const appr = row.approval;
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
          }
          if (row.kind !== "step") return row.kind === "reasoning"
            ? <ReasoningText key={row.key} text={row.text} />
            : <div key={row.key} className="msg-prose progress-prose">
                <MarkdownRenderer files fileContext={fileContext} stateKey={id + row.key} content={row.text} onLinkError={onLinkError} />
              </div>;
          const { step, index } = row;
          const number = <span className="trace-number">第 {index + 1} 步</span>;
          if ("subagentId" in step) {
            const label = {
              running: "调研中",
              interrupted: "已中断",
              error: "异常",
              partial: "部分完成",
              done: "已完成",
            }[step.status];
            return (
              <div key={`agent-${step.subagentId}`} className={`trace-step-wrap ${step.status}`}>
                <div className="trace-step">
                  {number}
                  <span className="badge sub">子代理</span>
                  <span className={`badge ${step.status === "error" ? "fail" : step.status === "partial" ? "warn" : step.status}`}>{label}</span>
                  <strong>{step.role}</strong>
                  {typeof step.durationMs === "number" && <span className="time">{formatStepTime(step.durationMs)}</span>}
                </div>
                {step.task && <div className="subagent-task-line">任务 · {step.task}</div>}
                {step.status === "partial" && (
                  <div className="subagent-summary-line">
                    提示 · {step.incompleteReason || "输出未完整生成，以下为已保留的部分结果"}
                  </div>
                )}
                {step.summary && <div className="subagent-summary-line">结论 · {step.summary}</div>}
                {step.summaryTruncated && (
                  <div className="subagent-summary-line">
                    展示摘要已节选（完整结果已保存）
                    {step.result && (
                      <details>
                        <summary>展开完整结果</summary>
                        <pre style={{ whiteSpace: "pre-wrap", marginTop: 4 }}>{step.result}</pre>
                      </details>
                    )}
                  </div>
                )}
              </div>
            );
          }
          const tool = step;
          const isCall = row.part !== "result";
          const isResult = row.part !== "call";
          const isSubagentTool = tool.toolName === "spawn_subagent";
          const isWorkBrowserHostTrace = tool.toolName === "creaone_work_browser_trace" &&
            tool.callId.startsWith("creaone-work-browser:");
          const stepCap = resolveStepCapability(tool);
          const isWorkBrowser = isWorkBrowserHostTrace || stepCap?.kind === "work_browser" ||
            (harnessId === "creaone-native" && /^browser_(?:open|observe|read|scroll_to|act|request_human_handoff)$/u.test(tool.toolName));
          const isComputerUseHostTrace = tool.toolName === "creaone_computer_use_trace" &&
            tool.callId.startsWith("creaone-computer-use:");
          const isComputerUse = isComputerUseHostTrace || stepCap?.kind === "computer_use" ||
            (harnessId === "creaone-native" && tool.toolName.startsWith("desktop_"));
          const isExternalAgentTool = Boolean(harnessId && harnessId !== "creaone-native" &&
            !isWorkBrowser && !isComputerUse && !stepCap && !isSubagentTool);
          const isFastshHostTrace = tool.toolName === "creaone_fastsh_trace";
          // 回执为 unknown 或仅已发出的动作不能显示成执行成功。
          const browserOutcomeUnknown = (isWorkBrowserHostTrace || isComputerUseHostTrace) && tool.summary?.endsWith(" · 结果待确认");
          const stepStopped = tool.status === "interrupted" || Boolean(tool.summary && /用户已停止|已取消/u.test(tool.summary));
          const stepAwaitingApproval = tool.status === "running" && approvals.pending.some(item =>
            item.callId === tool.callId ||
            ((isComputerUse || isWorkBrowser) && item.toolName === tool.toolName));
          const cuFailureReason = tool.execution?.computerUse?.failureReason;
          const stepDispatchedOnly = tool.status === "done" && Boolean(tool.summary && /待核对|待重新观察确认/u.test(tool.summary));
          const errorLabel = cuFailureReason === "scope_mismatch" ? "范围不匹配"
            : cuFailureReason === "precondition_failed" ? "前置条件不成立"
              : cuFailureReason === "unsupported_action" ? "不支持"
                : cuFailureReason === "verification_failed" ? "验证未确认"
                  : cuFailureReason === "approval_denied" || tool.summary?.includes("已拒绝") ? "已拒绝"
                    : cuFailureReason === "not_dispatched" ? "未发出"
                      : cuFailureReason === "stale_observation" ? "目标已变"
                        : cuFailureReason === "action_blocked" ? "已拦截"
                          : "失败";
          const badgeClass = stepAwaitingApproval ? "badge running" :
            browserOutcomeUnknown || stepDispatchedOnly || stepStopped ? "badge" :
              tool.status === "running" ? "badge running" :
                tool.status === "error" ? "badge fail" : "badge";
          const statusLabel = stepAwaitingApproval ? "等待审批" :
            browserOutcomeUnknown ? "待确认" :
              stepStopped ? "用户停止" :
                tool.status === "running" ? "执行中" :
                  tool.status === "error" ? errorLabel :
                    stepDispatchedOnly ? "已发出" :
                      (isComputerUse || isWorkBrowser) ? "执行成功" : tool.riskLevel;
          const argPreview = isCall ? summarizeToolArgs(tool.args) : "";
          const filePath = isResult && tool.status === "done" && tool.ok !== false &&
            ["write_file", "patch_file", "office_export_spreadsheet", "office_export_word", "office_format_docx", "office_edit_pptx", "office_export_pptx", "office_update_spreadsheet"].includes(tool.toolName) &&
            (typeof tool.args.path === "string" && tool.args.path || typeof tool.args.outputPath === "string" && tool.args.outputPath);
          const hasArgs = tool.argsRef || Object.keys(tool.args).length > 0;
          const argsExpanded = detail?.callId === tool.callId && detail.field === "args";
          const outputExpanded = detail?.callId === tool.callId && detail.field === "output";
          const execution = isResult ? tool.execution : undefined;
          const displayDurationMs = isResult && typeof execution?.durationMs === "number"
            ? execution.durationMs
            : tool.durationMs;
          return (
            <div
              key={row.key}
              className={`trace-step-wrap ${browserOutcomeUnknown ? "done" : tool.status}${sourceCall === tool.callId ? " source-step" : ""}`}
            >
              <div className="trace-step">
                {number}
                <span className={badgeClass}>{statusLabel}</span>
                {isSubagentTool && <span className="badge sub">Subagent</span>}
                {stepCap?.kind === "computer_use" && (() => {
                  const capKind = tool.execution?.computerUse?.capability
                    ?? (stepCap.tool === "desktop_screenshot" || stepCap.tool === "desktop_locate" ? "visual" : "semantic");
                  return (
                    <>
                      <span className="badge cap-computer-use" title="CreaOne 电脑操作（经授权桌面窗口）">
                        <MonitorSmartphone size={10} aria-hidden="true" />
                        CreaOne 电脑操作
                      </span>
                      <span className={`badge cap-cu-${capKind}`}>
                        {DESKTOP_CAPABILITY_KIND_LABELS[capKind]}
                      </span>
                    </>
                  );
                })()}
                {stepCap?.kind === "work_browser" && (
                  <span className="badge cap-work-browser" title="CreaOne 内置工作浏览器">
                    <Globe size={10} aria-hidden="true" />
                    CreaOne 工作浏览器
                  </span>
                )}
                {stepCap?.kind === "mcp" && (
                  <span
                    className="badge cap-mcp"
                    title={`${describeMcpCapabilitySource(stepCap.source)}：${stepCap.server}`}
                  >
                    <Plug size={10} aria-hidden="true" />
                    {stepCap.badge}
                  </span>
                )}
                {stepCap?.kind === "skill" && (
                  <span className="badge cap-skill" title="外部引擎 Skill 工具调用">
                    <Zap size={10} aria-hidden="true" />
                    {stepCap.badge}
                  </span>
                )}
                {isExternalAgentTool && (
                  <span className="badge cap-agent" title="外部 Agent 自身工具调用">
                    Agent 工具
                  </span>
                )}
                {execution && (
                  <span
                    className={`badge ${execution.backend === "fastsh" ? "sub" : ""}`}
                    title={typeof execution.durationMs === "number"
                      ? `${execution.backend === "fastsh" ? "fastsh 报告的执行耗时" : "终端执行耗时"}：${execution.durationMs} ms`
                      : undefined}
                  >
                    {execution.backend === "fastsh" ? "fastsh" : "原生终端"}
                  </span>
                )}
                <strong
                  style={{ color: "var(--text-primary)" }}
                  title={tool.toolName}
                >
                  {isWorkBrowser
                    ? "CreaOne 工作浏览器"
                    : isComputerUse
                      ? "电脑操作"
                    : isFastshHostTrace
                      ? "fastsh 终端"
                      : stepCap?.kind === "mcp"
                        ? stepCap.tool
                        : stepCap?.kind === "skill"
                          ? stepCap.name
                          : toolAction(tool.toolName)}
                </strong>
                {!isCall && <span>返回结果</span>}
                {isResult && tool.summary && tool.summary !== "操作完成" && <span>{tool.summary}</span>}
                {!argsExpanded && filePath ? <FileLink path={filePath} /> : !argsExpanded && argPreview && (
                  <span className="trace-args-preview" title={argPreview}>
                    {argPreview}
                  </span>
                )}
                {execution?.commandCount ? <span>{execution.commandCount} 条命令</span> : null}
                {execution?.failedCount ? <span>{execution.failedCount} 项失败</span> : null}
                {execution?.skippedCount ? <span>{execution.skippedCount} 项跳过</span> : null}
                {execution?.fallbackReason && (
                  <span title={execution.fallbackReason}>回退：{execution.fallbackReason}</span>
                )}
                {(["args", "output"] as const).map(field => {
                  if (field === "args" ? !isCall : !isResult) return null;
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
                {isResult && typeof displayDurationMs === "number" && (
                  <span className="time">{formatStepTime(displayDurationMs)}</span>
                )}
              </div>
              {isResult && tool.status === "error" && tool.execution?.computerUse?.recoveryHint && (
                <div className="trace-recovery-hint">
                  建议：{tool.execution.computerUse.recoveryHint}
                </div>
              )}
              {detail?.callId === tool.callId && (argsExpanded ? isCall : isResult) && (
                <ToolDetail key={detail.field} sessionId={sessionId} field={detail.field}
                  eventId={argsExpanded ? tool.argsRef : tool.outputRef} inline={argsExpanded ? tool.args : tool.output} />
              )}
            </div>
          );
        }}
      </ActivityPanel>
      </div>}
    </div>
  );
});
