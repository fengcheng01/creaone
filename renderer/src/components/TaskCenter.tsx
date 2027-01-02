import { readHistoryPrompt } from "../utils/historyPrompt";
import { MAX_PERSIST_DRAFT_TEXT_LENGTH } from "../utils/composerDraft";
import { focusAdjacentButton } from "../utils/buttonNavigation";
import { isolatedValue } from "../utils/chartDisplay";
import { formatMultiCurrencyCostSummary, hasCostSummaryData } from "../utils/costFormat";
import { useCostDisplay } from "../hooks/useCostDisplay";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";
import { Select } from "./ui/Select";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { confirmAction } from "../utils/appDialog";
import {
  AlertCircle, ArrowDown, ArrowLeft, ArrowUp, ArrowUpRight, Bell, BellOff, CheckCheck, ChevronDown, ChevronUp, Download, EyeOff, History, ListOrdered, ListTodo,
  ClipboardList, Pause, Pencil, Play, RotateCw, Search, Undo2, X
} from "lucide-react";
import { ProjectTasksPane } from "./ProjectTasksPane";
import type {
  Input, MessageQueue, MessageQueueItem, PendingApprovalTarget, SessionActivity, TaskHistory, TaskHistoryRange, TaskHistoryRecord,
  TaskHistoryIssue, TaskHistoryStatus, TaskNotificationQuietHours, TaskNotificationSettings
} from "../types/contract";
import {
  TASK_HISTORY_EXPORT_MAX_BYTES,
  TASK_HISTORY_EXPORT_MAX_RECORDS,
  normalizeTaskHistoryQuery,
  taskHistoryIssues,
  taskHistoryRanges,
  type TaskHistoryTrendPoint
} from "../../../common/task-history";
import { apiClient } from "../api/client";
import { rememberTaskFocus } from "../utils/taskFocus";
import {
  confirmLeaveStudio as confirmRegisteredLeaveStudio,
  hasStudioLeaveHandler,
} from "../utils/studioLeaveGuard";
import { useWorkbench } from "../stores/workbench";
import { useWorkbenchWindowState } from "../stores/workbenchVisibility";
import { formatStepTime } from "../utils/chatUi";
import {
  queueItemEditText,
  queueItemKindLabel,
  queueItemMeta,
  queueItemTitle
} from "../utils/messageQueue";
import { resolveWorkflowCurrentPhaseLabel } from "../utils/orchestration";
import {
  DISMISSED_TASK_ATTENTION_KEY,
  appendTaskHistoryPage,
  canDismissTaskAttention,
  classifyTaskHistoryError,
  dismissTaskAttention,
  filterTaskActivities,
  filterTaskByStatus,
  isAbortError,
  isTaskAttentionDismissed,
  needsTaskAttention,
  pruneDismissedTaskAttention,
  readDismissedTaskAttention,
  restoreTaskAttention,
  taskActionLabel,
  filterTaskHistoryRecords,
  issueLabels,
  queueActionMeta,
  queueActivityPatch,
  queueActivitySummary,
  reconcileTaskHistory,
  summarizeActivity,
  taskHistoryExportName,
  taskHistoryFilterCountState,
  taskHistoryMatchesFilters,
  taskStatusLabels,
  taskActivityPollInterval,
  triggerCsvDownload,
  writeDismissedTaskAttention,
  type DismissedTaskAttention,
  type TaskHistoryLoadState
} from "../utils/taskActivity";
import {
  countAttentionBuckets,
  createAttentionOrderTracker,
  formatAttentionSummary,
  selectPendingAttentionItems,
  type PendingAttentionItem,
} from "../utils/attentionQueue";
import { cancelDockApprovalFocus, requestDockApprovalFocus } from "../utils/approvalDecision";
import {
  APPROVAL_NOTIFICATION_KEY,
  DEFAULT_TASK_QUIET_HOURS,
  TASK_NOTIFICATION_MUTED_SESSION_LIMIT,
  readApprovalNotificationEnabled,
  readTaskNotificationSettings,
  writeTaskNotificationSettings
} from "../utils/taskNotifications";
import { confirmLeaveDagStudio } from "../utils/dagStudioNavigation";
import { TaskNavigationQueue } from "../utils/taskNavigation";
import "../styles/tasks.css";

type Status = SessionActivity["status"];
const labels = taskStatusLabels;
const order = Object.keys(labels) as Status[];
type TaskCenterView = "cards" | "current" | "history";
type TaskFocusTarget = {
  fromList?: boolean;
  isReturningToSource?: boolean;
  /** 返回原会话动作的来源快照：仅在返回导航被取消或失败时恢复入口，正常完成后不保留，避免循环。 */
  restorableSource?: { id: string; title: string; scrollTop: number };
  sessionId: string;
  sourceSessionId?: string;
  sourceScrollTop?: number;
  projectTaskId?: string;
  botId?: string;
  approvalId?: string;
  workflowId?: string;
  dagRunId?: string;
  dagNodeId?: string;
  navigationRequestId?: number;
  status?: Status;
  recoveryCount?: number;
  queueCount?: number;
};
type PendingTaskNavigation = { requestId: number; target: TaskFocusTarget };

const tokenExplanation = "按任务累计模型上报的输入和输出，输入可能包含系统提示和上下文。缓存按引擎上报口径计入，此处不单列。";

function UsageDetail({ usage }: { usage: NonNullable<SessionActivity["usage"]> }) {
  const costDisplay = useCostDisplay();
  const { inputTokens, outputTokens, calls, elapsedMs, partialCalls } = usage;
  const costText = hasCostSummaryData(usage.costSummary)
    ? formatMultiCurrencyCostSummary(usage.costSummary, costDisplay)
    : undefined;
  return <span title={tokenExplanation}>
    {formatStepTime(elapsedMs)} · {calls} 次调用 · {(inputTokens + outputTokens).toLocaleString()} Token
    （输入 {inputTokens.toLocaleString()} · 输出 {outputTokens.toLocaleString()}{partialCalls ? ` · ${partialCalls} 次上报不完整` : ""}）
    {costText ? ` · 费用 ${costText}` : ""}
  </span>;
}

function HistoryTrend({ points }: { points: TaskHistoryTrendPoint[] }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const time = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset"
  });
  const width = 600, height = 78, left = 10, right = 10, top = 10, bottom = 8;
  const innerWidth = width - left - right;
  const innerHeight = height - top - bottom;
  const step = innerWidth / points.length;
  const barWidth = Math.min(16, step * 0.3);
  const rates = points.map(point => point.successRate);
  const active = Math.min(hovered ?? focused ?? points.length - 1, points.length - 1);
  const maxDuration = Math.max(1, ...points.map(point => point.medianMs ?? 0));
  const x = (index: number) => left + step * (index + 0.5);
  const durationY = (value: number) => height - bottom - value / maxDuration * innerHeight;
  const successY = (value: number) => top + (1 - value / 100) * innerHeight;
  const details = points.map(point => `${time.format(new Date(point.startAt))} – ${time.format(new Date(point.endAt))} · ${point.taskCount} 项 · ` +
    `成功率 ${point.successRate === null ? "—" : Math.round(point.successRate) + "%"} · ` +
    `耗时中位数 ${point.medianMs === null ? "—" : formatStepTime(point.medianMs)}`);
  return (
    <section className="task-trend" aria-label="执行效率趋势">
      <div className="task-trend-head">
        <strong>执行趋势</strong>
        <span><i aria-hidden="true" />成功率 <b aria-hidden="true" />完成耗时中位数 · 横轴为区间起点</span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true" onMouseLeave={() => setHovered(null)}>
        <line className="task-trend-guide" x1={left} x2={width - right}
          y1={successY(50)} y2={successY(50)} />
        {points.map((point, index) => point.medianMs === null ? null : (
          <rect key={"bar-" + point.key} className="task-trend-bar"
            x={x(index) - barWidth / 2} width={barWidth}
            y={durationY(point.medianMs)} height={Math.max(2, height - bottom - durationY(point.medianMs))}
            rx={4}>
            <title>{`${point.label}：${point.taskCount} 项，耗时中位数 ${formatStepTime(point.medianMs)}`}</title>
          </rect>
        ))}
        {points.slice(1).map((point, index) => {
          const previous = points[index];
          if (previous.successRate === null || point.successRate === null) return null;
          const y1 = successY(previous.successRate), y2 = successY(point.successRate);
          const mid = x(index) + step / 2;
          return <path key={"line-" + point.key} className="task-trend-line"
            d={`M ${x(index)} ${y1} C ${mid} ${y1} ${mid} ${y2} ${x(index + 1)} ${y2}`} />;
        })}
        {(hovered ?? focused) !== null && (
          <line className="task-trend-guide vertical" x1={x(active)} x2={x(active)} y1={top} y2={height - bottom} />
        )}
        {points.map((point, index) => point.successRate === null ||
          (index !== active && !isolatedValue(rates, index)) ? null : (
          <circle key={"dot-" + point.key} className="task-trend-dot"
            cx={x(index)} cy={successY(point.successRate)} r={3}>
            <title>{`${point.label}：成功率 ${Math.round(point.successRate)}%`}</title>
          </circle>
        ))}
        {points.map((point, index) => (
          <rect key={point.key} x={left + step * index} width={step} height={height}
            fill="transparent"
            onMouseEnter={() => setHovered(index)} />
        ))}
      </svg>
      <ol style={{ gridTemplateColumns: `repeat(${points.length}, minmax(0, 1fr))` }}>
        {points.map((point, index) => (
          <li key={point.key} tabIndex={0} aria-label={details[index]}
            onMouseEnter={() => setHovered(index)} onMouseLeave={() => setHovered(null)}
            onFocus={() => setFocused(index)} onBlur={() => setFocused(null)}>
            <span>{point.label}</span><small>{point.taskCount ? `${point.taskCount} 项` : "—"}</small>
          </li>
        ))}
      </ol>
      <div className="task-trend-detail">{details[active]}</div>
    </section>
  );
}

const ActivityContext = createContext<{
  bySession: Map<string, SessionActivity>;
  visibleRows: SessionActivity[];
  dismissed: DismissedTaskAttention;
  stale: boolean;
  pendingItems: PendingAttentionItem[];
  returnSession?: string | null;
  sourceSession: { id: string; title: string; scrollTop: number } | null;
  open: () => void;
  openFilter: (filter: Status | "all" | "attention") => void;
  jumpPending: (item: PendingAttentionItem, specificTarget?: PendingApprovalTarget) => void;
  returnToSource: () => void;
  page: React.ReactNode;
}>({
  bySession: new Map(),
  visibleRows: [],
  dismissed: {},
  stale: false,
  pendingItems: [],
  sourceSession: null,
  open: () => {},
  openFilter: () => {},
  jumpPending: () => {},
  returnToSource: () => {},
  page: null,
});

export function TaskSourceReturn({ sessionId }: { sessionId?: string }) {
  const { sourceSession, returnToSource } = useContext(ActivityContext);
  return sourceSession && sourceSession.id !== sessionId ? (
    <button type="button" className="task-return" onClick={returnToSource}>
      <ArrowLeft size={14} />返回「{sourceSession.title}」
    </button>
  ) : null;
}

export function useTaskActivityState() {
  return useContext(ActivityContext);
}

/** 任务中心作为主工作区视图时由该组件承载，与弹窗共享同一份活动状态。 */
export function TaskCenterMainView() {
  const { page } = useContext(ActivityContext);
  return <section className="task-main-view" aria-label="任务中心">{page}</section>;
}

export async function confirmLeaveStudio(): Promise<boolean> {
  if (!document.querySelector('.studio-root[data-unsaved="true"]')) return true;
  if (hasStudioLeaveHandler()) return confirmRegisteredLeaveStudio();
  return confirmAction({
    title: "放弃未保存的修改？",
    description: "编排有尚未保存的修改。确定放弃修改并离开吗？",
    confirmLabel: "放弃并离开",
    cancelLabel: "继续编辑",
    tone: "danger",
  });
}

async function confirmLeaveBeforeNavigation(): Promise<boolean> {
  if (!(await confirmLeaveDagStudio())) return false;
  return confirmLeaveStudio();
}

export function useSessionActivity(sessionId: string) {
  return useContext(ActivityContext).bySession.get(sessionId);
}

export function SessionStatus({ id, time }: { id: string; time: string }) {
  const { bySession, dismissed, stale } = useContext(ActivityContext);
  const activity = bySession.get(id);
  const state = activity?.status;
  // 已忽略的终态异常恢复显示相对时间，避免左侧会话列表持续提示旧故障。
  const hideStatus = activity ? isTaskAttentionDismissed(activity, dismissed) : false;
  return !stale && state && !hideStatus && !["completed", "cancelled"].includes(state)
    ? <span className={`session-time task-state ${state}`}>{labels[state]}</span>
    : <span className="session-time">{time}</span>;
}

export function TaskReturn({ sessionId }: { sessionId?: string }) {
  const { returnSession, open } = useContext(ActivityContext);
  return sessionId && sessionId === returnSession
    ? <button type="button" className="task-return" onClick={open}><ArrowLeft size={14} />返回任务中心</button>
    : null;
}

export function TaskButton({ compact = false }: { compact?: boolean }) {
  const { visibleRows, dismissed, stale, openFilter } = useContext(ActivityContext);
  const counts = countAttentionBuckets(visibleRows.filter((row) => needsTaskAttention(row, dismissed)));
  const attention = counts.pending + counts.failed + counts.verify + counts.interrupted;
  const summary = formatAttentionSummary(counts);
  const paused = visibleRows.filter((row) => row.queuePaused).length;
  const running = visibleRows.filter((row) => row.status === "running").length;
  return (
    <button className={compact ? "icon-btn task-compact" : "task-open"} onClick={() => openFilter("attention")}
      aria-label="任务中心" title="任务中心" aria-haspopup="dialog">
      <ListTodo size={16} />{!compact && "任务中心"}
      <span aria-live="polite" title={compact && summary ? summary : undefined}>
        {stale ? "未同步" : summary
          ? <b className="task-state pending" title={`共 ${attention} 个会话需处理`}>{compact ? `${attention} 需处理` : summary}</b>
          : attention ? <b className="task-state pending">{attention} 需处理</b>
          : running ? <b className="task-state running">{running} 运行中</b>
          : paused ? <b className="task-state paused">{paused} 已暂停</b> : null}
      </span>
    </button>
  );
}

function HistoryReuse({ row, openChat }: { row: TaskHistoryRecord; openChat: () => void }) {
  const { pushToast, fillEmptyDraft } = useWorkbench();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const { id, sessionId, turnId, workflowId } = row;
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setText("");
    void readHistoryPrompt(apiClient, row, controller.signal).then(value => {
      if (!controller.signal.aborted) setText(value);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "读取失败");
    });
    return () => controller.abort();
  }, [id, sessionId, turnId, workflowId, attempt]);

  const reuse = () => {
    if (!fillEmptyDraft(sessionId, text)) {
      pushToast("原会话不可用或已有草稿，请复制原文后手动合并", "info");
      return;
    }
    openChat();
  };
  return <section className="history-reuse" aria-label="复用需求">
    {error ? <div role="alert">{error} <button type="button" className="btn btn-subtle"
      onClick={() => setAttempt(n => n + 1)}>重试</button></div>
      : !text ? <span role="status">正在读取需求原文…</span> : <>
        <p>仅复用文字，不带入原任务附件或执行配置。填入后可编辑，不会自动发送。</p>
        <textarea readOnly aria-label="需求原文" rows={5} value={text} />
        <div>
          <button type="button" className="btn btn-subtle" onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              pushToast("已复制需求原文");
            } catch { pushToast("复制失败，请手动选择原文复制", "error"); }
          }}>复制原文</button>
          {text.length <= MAX_PERSIST_DRAFT_TEXT_LENGTH
            ? <button type="button" className="btn btn-accent" onClick={reuse}>填入原会话草稿</button>
            : <span>原文较长，请复制后分段使用</span>}
        </div>
      </>}
  </section>;
}

export function TaskCenter({ children }: { children: React.ReactNode }) {
  const { mainView, runtimeStatus, runtimeBaseUrl, sessions, activeSession, loadingSessionData,
    selectSession, openOrchestratorStudio, openDagStudio, setMainView, pushToast, rightCollapsed, setRightTab,
    toggleRightPanel } = useWorkbench();
  const [rows, setRows] = useState<SessionActivity[]>([]);
  const [activitySyncedAt, setActivitySyncedAt] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<DismissedTaskAttention>(() => readDismissedTaskAttention());
  const [stale, setStale] = useState(false);
  const [reuseId, setReuseId] = useState<string | null>(null);
  const [visible, setVisible] = useState(false);
  const [view, setView] = useState<TaskCenterView>("current");
  const taskTabsRef = useRef<HTMLDivElement>(null);
  const taskIndicator = useSlidingIndicator(
    taskTabsRef,
    'button[aria-pressed="true"]',
    [view, visible, mainView],
  );
  const [filter, setFilter] = useState<Status | "all" | "attention">("all");
  const [returnSession, setReturnSession] = useState<string | null>(null);
  const [sourceSession, setSourceSession] = useState<{ id: string; title: string; scrollTop: number } | null>(null);
  const [search, setSearch] = useState("");
  const [range, setRange] = useState<TaskHistoryRange>("7d");
  const historyRangeRef = useRef<HTMLDivElement>(null);
  const historyRangeIndicator = useSlidingIndicator(
    historyRangeRef,
    'button[aria-pressed="true"]',
    [range, view],
  );
  const [historyIssueFilter, setHistoryIssueFilter] = useState<TaskHistoryIssue | "all">("all");
  const [historyQuery, setHistoryQuery] = useState("");
  const [history, setHistory] = useState<TaskHistory | null>(null);
  const [historyLoadState, setHistoryLoadState] = useState<TaskHistoryLoadState>("idle");
  const [historyError, setHistoryError] = useState("");
  const [historyRetryNonce, setHistoryRetryNonce] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [historyExporting, setHistoryExporting] = useState(false);
  const [savedHistory, setSavedHistory] = useState("");
  const [exportError, setExportError] = useState("");
  const [historyStale, setHistoryStale] = useState(false);
  const [expandedQueue, setExpandedQueue] = useState<string | null>(null);
  const [queueDetail, setQueueDetail] = useState<MessageQueue | null>(null);
  const [queueDetailLoading, setQueueDetailLoading] = useState(false);
  const [queueDetailError, setQueueDetailError] = useState<string | null>(null);
  const [queueBusy, setQueueBusy] = useState<{ sessionId: string; action: string } | null>(null);
  const [queueEditing, setQueueEditing] = useState<{ sessionId: string; itemId: string; content: string } | null>(null);
  const [notify, setNotify] = useState(() => readApprovalNotificationEnabled());
  const [taskNotify, setTaskNotify] = useState<TaskNotificationSettings>(() => readTaskNotificationSettings());
  const [notificationSupported, setNotificationSupported] = useState<boolean | null>(() =>
    window.creaoneHost?.notificationStatus ? null : window.creaoneHost?.notifyTest ? true : null);
  const [testingNotification, setTestingNotification] = useState(false);
  const windowState = useWorkbenchWindowState();
  const pageVisible = windowState === "visible";
  const [target, setTarget] = useState<TaskFocusTarget | null>(null);
  const [navigationTarget, setNavigationTarget] = useState<PendingTaskNavigation | null>(null);
  const navigationQueue = useRef(new TaskNavigationQueue<TaskFocusTarget>());
  const navigationRequestId = useRef(0);
  const attentionOrderRef = useRef(createAttentionOrderTracker());
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const dialog = useRef<HTMLDialogElement>(null);
  const expandedQueueRef = useRef<string | null>(null);
  const queueRequest = useRef(0);
  const historyRequestId = useRef(0);
  const historyAbortRef = useRef<AbortController | null>(null);
  const historyMoreRequest = useRef(0);
  const historyMoreAbortRef = useRef<AbortController | null>(null);
  const pendingScrollRestoreRef = useRef<{ sessionId: string; scrollTop: number; expiresAt: number } | null>(null);
  const staleApprovalFallbackTimersRef = useRef<number[]>([]);
  const clearStaleApprovalFallbacks = useCallback(() => {
    for (const timer of staleApprovalFallbackTimersRef.current) window.clearTimeout(timer);
    staleApprovalFallbackTimersRef.current = [];
  }, []);
  useEffect(() => () => clearStaleApprovalFallbacks(), [clearStaleApprovalFallbacks]);
  const historyExportRequestId = useRef(0);
  const historyExportAbortRef = useRef<AbortController | null>(null);
  const queueBusyRef = useRef(false);
  const activityLoadedRef = useRef(false);
  const taskCenterOpen = visible || mainView === "tasks";
  useEffect(() => {
    if (!taskCenterOpen || view !== "history") setReuseId(null);
  }, [taskCenterOpen, view]);
  const historySessionIds = useMemo(() => new Set(sessions.map(session => session.id)), [sessions]);
  const historySessionIdsRef = useRef<ReadonlySet<string>>(historySessionIds);
  historySessionIdsRef.current = historySessionIds;
  const historySessionKey = useMemo(
    () => [...historySessionIds].sort().join("\u0000"),
    [historySessionIds]
  );
  const online = runtimeStatus === "online";
  const normalizedHistorySearch = normalizeTaskHistoryQuery(search);
  const historyStatusFilter: TaskHistoryStatus | "all" =
    filter === "completed" || filter === "failed" || filter === "interrupted" || filter === "cancelled"
      ? filter
      : "all";

  useEffect(() => {
    const timer = window.setTimeout(
      () => setHistoryQuery(normalizedHistorySearch),
      normalizedHistorySearch ? 180 : 0
    );
    return () => window.clearTimeout(timer);
  }, [normalizedHistorySearch]);

  useEffect(() => {
    if (!online) return;
    setHistory(current => {
      if (!current) return current;
      const records = filterTaskHistoryRecords(
        current.records, current.from, current.generatedAt, historySessionIdsRef.current
      );
      return records.length === current.records.length ? current : { ...current, records };
    });
  }, [online, historySessionKey]);

  useEffect(() => {
    void window.creaoneHost?.setApprovalNotifications?.(notify).catch(() => false);
  }, [notify]);

  useEffect(() => {
    void window.creaoneHost?.setTaskNotifications?.(taskNotify).catch(() => false);
  }, [taskNotify]);

  useEffect(() => {
    if (!window.creaoneHost?.notificationStatus) return;
    let disposed = false;
    void window.creaoneHost.notificationStatus().then(value => {
      if (!disposed) setNotificationSupported(value.supported);
    }).catch(() => {
      if (!disposed) setNotificationSupported(false);
    });
    return () => { disposed = true; };
  }, []);

  const updateDismissed = useCallback((updater: (current: DismissedTaskAttention) => DismissedTaskAttention) => {
    setDismissed((current) => {
      const next = updater(current);
      if (next !== current) writeDismissedTaskAttention(next);
      return next;
    });
  }, []);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === DISMISSED_TASK_ATTENTION_KEY || event.key === null) {
        setDismissed(readDismissedTaskAttention());
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    if (!online) {
      // 保留最近一次成功同步的任务快照；界面会明确标为离线结果，连接恢复后自动替换。
      if (activityLoadedRef.current) setStale(true);
      return;
    }
    // 窗口隐藏后不拉取完整活动列表；待审批提醒改由主进程按运行时事件独立发送。
    if (!pageVisible) return;
    let disposed = false;
    let running = false;
    let queued = false;
    const refresh = async () => {
      if (disposed) return;
      if (running) {
        queued = true;
        return;
      }
      running = true;
      try {
        const next = await apiClient.listActivity(taskCenterOpen);
        if (disposed) return;
        activityLoadedRef.current = true;
        setStale(false);
        setActivitySyncedAt(new Date().toISOString());
        setRows((prev) => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
        updateDismissed((current) => pruneDismissedTaskAttention(current, next));
      } catch {
        if (!disposed) setStale(true);
      } finally {
        running = false;
        if (queued && !disposed) {
          queued = false;
          void refresh();
        }
      }
    };
    void refresh();
    const unsubscribeActivity = window.creaoneHost?.onActivityChanged?.(() => void refresh());
    const pollMs = taskActivityPollInterval(taskCenterOpen, Boolean(unsubscribeActivity));
    const timer = pollMs === null ? undefined : window.setInterval(() => void refresh(), pollMs);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      if (timer !== undefined) clearInterval(timer);
      unsubscribeActivity?.();
      window.removeEventListener("focus", refresh);
    };
  }, [online, runtimeBaseUrl, taskCenterOpen, pageVisible, updateDismissed]);

  const abortHistoryRequests = useCallback(() => {
    historyRequestId.current++;
    historyAbortRef.current?.abort();
    historyAbortRef.current = null;
    historyMoreRequest.current++;
    historyMoreAbortRef.current?.abort();
    historyMoreAbortRef.current = null;
    historyExportRequestId.current++;
    historyExportAbortRef.current?.abort();
    historyExportAbortRef.current = null;
  }, []);

  useEffect(() => {
    if (!taskCenterOpen || view !== "history" || !online || !pageVisible) {
      if (!taskCenterOpen || view !== "history") {
        abortHistoryRequests();
        setHistoryLoading(false);
        setHistoryLoadingMore(false);
        setHistoryExporting(false);
      }
      return;
    }
    historyMoreRequest.current++;
    historyMoreAbortRef.current?.abort();
    historyMoreAbortRef.current = null;
    setHistoryLoadingMore(false);
    let disposed = false;
    let running = false;
    let hasSuccess = false;
    let initialFailed = false;
    const refresh = async (initial = false) => {
      if (disposed || running) return;
      running = true;
      const requestId = ++historyRequestId.current;
      historyAbortRef.current?.abort();
      const controller = new AbortController();
      historyAbortRef.current = controller;
      if (initial) {
        setHistoryLoading(true);
        setHistoryLoadState("loading");
        setHistoryError("");
      }
      try {
        const next = await apiClient.taskHistory(range, {
          query: historyQuery,
          status: historyStatusFilter,
          issue: historyIssueFilter,
          signal: controller.signal
        });
        if (disposed || controller.signal.aborted || historyRequestId.current !== requestId) return;
        hasSuccess = true;
        initialFailed = false;
        setHistoryStale(false);
        setHistoryError("");
        setHistoryLoadState("ready");
        setHistory(previous => {
          const merged = reconcileTaskHistory(previous, next, historySessionIdsRef.current);
          return previous && JSON.stringify(previous) === JSON.stringify(merged) ? previous : merged;
        });
      } catch (error) {
        if (disposed || controller.signal.aborted || historyRequestId.current !== requestId || isAbortError(error)) return;
        const classified = classifyTaskHistoryError(error);
        setHistoryStale(true);
        setHistoryError(classified.message);
        setHistoryLoadState(classified.state);
        if (!hasSuccess) initialFailed = true;
      } finally {
        if (historyAbortRef.current === controller) historyAbortRef.current = null;
        running = false;
        if (!disposed && historyRequestId.current === requestId && initial) {
          setHistoryLoading(false);
        }
      }
    };
    void refresh(true);
    const timer = window.setInterval(() => {
      // 首次加载失败后暂停自动轮询，等待用户点击重试或切换筛选条件。
      if (!initialFailed) void refresh();
    }, 5000);
    const onFocus = () => void refresh(!hasSuccess);
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      historyRequestId.current++;
      historyAbortRef.current?.abort();
      historyAbortRef.current = null;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [taskCenterOpen, view, online, pageVisible, runtimeBaseUrl, range, historyQuery, historyStatusFilter,
    historyIssueFilter, historySessionKey, historyRetryNonce, abortHistoryRequests]);

  const bySession = useMemo(() => new Map(rows.map((r) => [r.sessionId, r])), [rows]);
  const sessionsById = useMemo(() => new Map(sessions.map((s) => [s.id, s])), [sessions]);
  // 入口统计与列表统一只计入当前可见会话，避免残留或隔离会话产生不可处理的幽灵提醒。
  const visibleRows = useMemo(
    () => rows.filter((row) => sessionsById.has(row.sessionId)),
    [rows, sessionsById],
  );
  const pendingItems = useMemo(
    () => selectPendingAttentionItems(rows, sessionsById, attentionOrderRef.current),
    [rows, sessionsById]
  );
  const expandedRevision = expandedQueue ? bySession.get(expandedQueue)?.queueRevision : undefined;
  const applyQueueResult = (sessionId: string, queue: MessageQueue) => {
    setRows(previous => previous.map(item => item.sessionId !== sessionId
      ? item
      : { ...item, ...queueActivityPatch(queue) }));
    setQueueDetail(current => current?.sessionId === sessionId ? queue : current);
    setQueueEditing(current => current?.sessionId === sessionId &&
      !queue.items.some(item => item.id === current.itemId) ? null : current);
    if (!queue.items.length) {
      if (expandedQueueRef.current === sessionId) {
        expandedQueueRef.current = null;
        setExpandedQueue(null);
        setQueueDetail(null);
        setQueueDetailError(null);
      }
    }
  };
  const loadQueueDetail = async (sessionId: string) => {
    const request = ++queueRequest.current;
    setQueueDetailLoading(true);
    setQueueDetailError(null);
    try {
      const next = await apiClient.getQueue(sessionId);
      if (queueRequest.current !== request || expandedQueueRef.current !== sessionId) return;
      setQueueDetail(next);
      setQueueEditing(current => current?.sessionId === sessionId &&
        !next.items.some(item => item.id === current.itemId) ? null : current);
      setRows(previous => previous.map(item => item.sessionId !== sessionId
        ? item
        : { ...item, ...queueActivityPatch(next) }));
      if (!next.items.length) {
        expandedQueueRef.current = null;
        setExpandedQueue(null);
        setQueueDetail(null);
        setQueueEditing(null);
      }
    } catch (error) {
      if (queueRequest.current === request && expandedQueueRef.current === sessionId) {
        setQueueDetailError(error instanceof Error ? error.message : "暂时无法读取队列");
      }
    } finally {
      if (queueRequest.current === request) setQueueDetailLoading(false);
    }
  };
  const resetHistoryView = () => {
    abortHistoryRequests();
    setSavedHistory("");
    setExportError("");
    setHistoryError("");
    setHistoryLoadingMore(false);
    setHistoryExporting(false);
    setHistoryLoading(true);
    setHistoryLoadState("loading");
    setHistory(null);
    setHistoryStale(false);
  };
  const retryHistory = () => {
    setSavedHistory("");
    setExportError("");
    setHistoryError("");
    setHistoryStale(false);
    setHistoryLoading(true);
    setHistoryLoadState("loading");
    setHistoryRetryNonce(value => value + 1);
  };
  const changeSearch = (value: string) => {
    if (view === "history" && normalizeTaskHistoryQuery(value) !== historyQuery) resetHistoryView();
    setSearch(value);
  };
  const loadMoreHistory = async () => {
    const requestedRange = range;
    const requestedQuery = historyQuery;
    const requestedStatus = historyStatusFilter;
    const requestedIssue = historyIssueFilter;
    const current = taskHistoryMatchesFilters(history, requestedRange, requestedQuery, requestedStatus, requestedIssue)
      ? history
      : null;
    const before = current?.nextBefore;
    if (!before || historyLoadingMore) return;
    historyMoreAbortRef.current?.abort();
    const controller = new AbortController();
    historyMoreAbortRef.current = controller;
    const request = ++historyMoreRequest.current;
    setHistoryLoadingMore(true);
    try {
      const page = await apiClient.taskHistory(requestedRange, {
        before, query: requestedQuery, status: requestedStatus, issue: requestedIssue, signal: controller.signal
      });
      if (controller.signal.aborted || historyMoreRequest.current !== request) return;
      setHistory(latest => taskHistoryMatchesFilters(latest, requestedRange, requestedQuery, requestedStatus, requestedIssue)
        && latest.nextBefore === before
        ? appendTaskHistoryPage(latest, page, historySessionIdsRef.current)
        : latest);
    } catch (error) {
      if (controller.signal.aborted || historyMoreRequest.current !== request || isAbortError(error)) return;
      pushToast(classifyTaskHistoryError(error).message, "error");
    } finally {
      if (historyMoreAbortRef.current === controller) historyMoreAbortRef.current = null;
      if (historyMoreRequest.current === request) setHistoryLoadingMore(false);
    }
  };
  const exportHistory = async () => {
    const requestedRange = range;
    const requestedQuery = historyQuery;
    const requestedStatus = historyStatusFilter;
    const requestedIssue = historyIssueFilter;
    const current = taskHistoryMatchesFilters(history, requestedRange, requestedQuery, requestedStatus, requestedIssue)
      ? history
      : null;
    if (!online || historyLoading || historyExporting || !current) return;
    const expected = requestedStatus === "all"
      ? current.counts.all
      : current.counts[requestedStatus];
    if (!expected) return;
    historyExportAbortRef.current?.abort();
    const controller = new AbortController();
    historyExportAbortRef.current = controller;
    const exportId = ++historyExportRequestId.current;
    setHistoryExporting(true);
    setSavedHistory("");
    setExportError("");
    try {
      const exported = await apiClient.exportTaskHistory(requestedRange, {
        query: requestedQuery,
        status: requestedStatus,
        issue: requestedIssue,
        signal: controller.signal
      });
      if (controller.signal.aborted || historyExportRequestId.current !== exportId) return;
      if (!exported.records) {
        setExportError("当前筛选没有可导出的历史任务");
        return;
      }
      const filename = taskHistoryExportName(requestedRange, exported.generatedAt);
      if (!window.creaoneHost?.saveTaskHistory) {
        if (triggerCsvDownload(filename, exported.csv)) {
          setSavedHistory("已请求浏览器下载，请在下载列表确认保存结果");
        } else {
          setExportError("当前环境无法导出历史任务");
        }
        return;
      }
      const result = await window.creaoneHost.saveTaskHistory(filename, exported.csv);
      if (controller.signal.aborted || historyExportRequestId.current !== exportId) return;
      if (!result.saved) {
        if (result.message) setExportError(result.message);
        return;
      }
      const maxMiB = Math.floor(TASK_HISTORY_EXPORT_MAX_BYTES / (1024 * 1024));
      const summary = exported.truncated
        ? `已导出前 ${exported.records} 条历史任务，达到 ${TASK_HISTORY_EXPORT_MAX_RECORDS.toLocaleString()} 条或 ${maxMiB} MiB 上限，请收窄条件后导出其余任务`
        : `已导出全部 ${exported.records} 条历史任务`;
      setSavedHistory(`${summary} · ${result.filePath}`);
    } catch (error) {
      if (controller.signal.aborted || historyExportRequestId.current !== exportId || isAbortError(error)) return;
      setExportError(classifyTaskHistoryError(error).message);
    } finally {
      if (historyExportAbortRef.current === controller) historyExportAbortRef.current = null;
      if (historyExportRequestId.current === exportId) setHistoryExporting(false);
    }
  };
  const cancelHistoryExport = () => {
    if (!historyExporting) return;
    historyExportAbortRef.current?.abort();
    historyExportAbortRef.current = null;
    historyExportRequestId.current++;
    setHistoryExporting(false);
    setSavedHistory("");
    setExportError("已取消本次导出，筛选条件已保留。若系统保存窗口已经打开，请在该窗口取消保存。");
  };
  const closeQueueDetails = () => {
    queueRequest.current++;
    expandedQueueRef.current = null;
    setExpandedQueue(null);
    setQueueDetail(null);
    setQueueDetailError(null);
    setQueueDetailLoading(false);
    setQueueEditing(null);
  };
  const toggleQueueDetails = (row: SessionActivity) => {
    if (expandedQueueRef.current === row.sessionId) {
      closeQueueDetails();
      return;
    }
    queueRequest.current++;
    expandedQueueRef.current = row.sessionId;
    setExpandedQueue(row.sessionId);
    setQueueDetail(null);
    setQueueDetailError(null);
    setQueueDetailLoading(false);
    setQueueEditing(null);
  };

  useEffect(() => {
    if (!taskCenterOpen || !expandedQueue) return;
    if (expandedRevision === undefined) {
      closeQueueDetails();
      return;
    }
    if (queueDetail?.sessionId === expandedQueue && queueDetail.revision >= expandedRevision) return;
    void loadQueueDetail(expandedQueue);
  }, [taskCenterOpen, expandedQueue, expandedRevision, queueDetail?.sessionId, queueDetail?.revision]);

  const sorted = useMemo(() => visibleRows.flatMap((r) => {
    const session = sessionsById.get(r.sessionId);
    return session ? [{ ...r, session }] : [];
  }).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.updatedAt.localeCompare(a.updatedAt)),
  [visibleRows, sessionsById]);
  const matchingHistory = useMemo(
    () => taskHistoryMatchesFilters(history, range, historyQuery, historyStatusFilter, historyIssueFilter)
      ? history
      : null,
    [history, range, historyQuery, historyStatusFilter, historyIssueFilter]
  );
  const historyCountState = taskHistoryFilterCountState(matchingHistory, historyLoadState, online);
  const historyInitialLoading = view === "history" && online && !matchingHistory
    && historyLoadState !== "error" && historyLoadState !== "timeout";
  const historyInitialError = view === "history" && !matchingHistory
    && (historyLoadState === "error" || historyLoadState === "timeout");
  const historyRows = useMemo(() => matchingHistory
    ? filterTaskHistoryRecords(matchingHistory.records, matchingHistory.from, matchingHistory.generatedAt, historySessionIds)
    : [], [matchingHistory, historySessionIds]);
  const searchedCurrent = filterTaskActivities(search, sorted);
  const attention = searchedCurrent.filter((row) => needsTaskAttention(row, dismissed));
  const dismissibleAttention = attention.filter(canDismissTaskAttention);
  const shownCurrent = filter === "attention" ? attention : filterTaskByStatus(searchedCurrent, filter);
  const hasDismissibleRow = shownCurrent.some(canDismissTaskAttention);
  const shownHistory = historyRows;
  const taskFilterCount = (key: typeof filter): number | null => {
    if (key === "attention") return attention.length;
    if (view !== "history") {
      return key === "all" ? searchedCurrent.length
        : searchedCurrent.filter(row => row.status === key).length;
    }
    if (!matchingHistory) return null;
    if (key === "all") return matchingHistory.counts.all;
    if (key === "completed" || key === "failed" || key === "interrupted" || key === "cancelled") {
      return matchingHistory.counts[key];
    }
    return 0;
  };
  const searchMatchCount = view === "history" ? taskFilterCount(filter) : shownCurrent.length;
  const historyExportCount = matchingHistory
    ? historyStatusFilter === "all" ? matchingHistory.counts.all : matchingHistory.counts[historyStatusFilter]
    : 0;
  const historyExportDisabled = !online || historyLoading || historyExporting || !matchingHistory || !historyExportCount;
  const historyExportTitle = !online ? "连接断开时无法导出历史任务"
    : historyInitialLoading ? "正在读取任务历史，请稍候"
      : historyInitialError ? "任务历史加载失败，暂不可导出"
        : !matchingHistory ? "正在切换筛选条件，请稍候"
          : !historyExportCount ? "当前筛选没有可导出的历史任务"
            : historyExporting ? "正在读取完整筛选结果"
              : `导出当前筛选的全部 ${historyExportCount} 条历史任务`;
  const historyTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "本机时区";
  const historyBoundaryFormat = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    hourCycle: "h23", timeZoneName: "shortOffset"
  });
  const summary = view === "current" && taskCenterOpen && online && !stale
    ? summarizeActivity(shownCurrent) : null;
  const historySummary = view === "history" && matchingHistory ? matchingHistory.summary : null;
  const searching = Boolean(search.trim());
  const filterKeys = view === "history"
    ? ["all", "completed", "failed", "interrupted", "cancelled"] as const
    : [...new Set<Status | "all" | "attention">(["attention", "all", "pending", ...order])] as (Status | "all" | "attention")[];
  const trend = matchingHistory?.trend ?? [];

  useEffect(() => {
    if (visible) dialog.current?.showModal();
    else {
      dialog.current?.close();
      if (expandedQueueRef.current) closeQueueDetails();
    }
  }, [visible]);

  /** 统一导航协调入口：系统通知、任务中心列表项、具体审批目标和历史记录共用同一队列与请求 ID。 */
  const enqueueNavigation = useCallback((target: TaskFocusTarget) => {
    const next = navigationQueue.current.enqueue(target);
    if (next) {
      navigationRequestId.current = next.requestId;
      setNavigationTarget(next);
    }
  }, []);

  useEffect(() => {
    const unsubscribe = window.creaoneHost?.onTaskOpen?.((target) => {
      if (target.projectTaskId) {
        rememberTaskFocus(target.projectTaskId);
        window.dispatchEvent(new CustomEvent("creaone:focus-task", { detail: { taskId: target.projectTaskId } }));
        setMainView("tasks");
        return;
      }

      enqueueNavigation(target);
    });
    return () => {
      navigationRequestId.current += 1;
      navigationQueue.current.reset();
      unsubscribe?.();
    };
  }, [enqueueNavigation]);

  useEffect(() => {
    if (!navigationTarget || runtimeStatus !== "online") return;
    const { requestId, target: next } = navigationTarget;
    setNavigationTarget((current) => current?.requestId === requestId ? null : current);
    const queue = navigationQueue.current;
    const isCurrent = () => queue.isCurrent(requestId);
    if (!sessionsRef.current.some((session) => session.id === next.sessionId)) {
      queue.cancel(requestId);
      setSearch("");
      setVisible(true);
      pushToast("通知对应的会话已不存在，已打开任务中心", "info");
      return;
    }
    void (async () => {
      const ok = await confirmLeaveBeforeNavigation();
      if (!ok) {
        const stillCurrent = isCurrent();
        queue.cancel(requestId);
        if (stillCurrent) {
          if (next.restorableSource && sessionsRef.current.some(s => s.id === next.restorableSource!.id)) {
            setSourceSession(next.restorableSource);
          }
          if (pendingScrollRestoreRef.current?.sessionId === next.sessionId) pendingScrollRestoreRef.current = null;
        }
        return;
      }
      if (!isCurrent()) {
        if (next.isReturningToSource) pendingScrollRestoreRef.current = null;
        return;
      }
      setVisible(false);
      setMainView("chat");
      let desired = next;
      for (;;) {
        const queued = queue.takeLatest();
        if (queued) desired = queued;
        if (!sessionsRef.current.some((session) => session.id === desired.sessionId)) {
          queue.cancel(requestId);
          pendingScrollRestoreRef.current = null;
          setSearch("");
          setVisible(true);
          pushToast("通知对应的会话已不存在，已打开任务中心", "info");
          return;
        }
        try {
          await selectSession(desired.sessionId);
        } catch (error) {
          if (!isCurrent()) {
            if (next.isReturningToSource) pendingScrollRestoreRef.current = null;
            return;
          }
          const replacement = queue.takeLatest();
          if (replacement) {
            desired = replacement;
            continue;
          }
          queue.cancel(requestId);
          if (next.restorableSource && sessionsRef.current.some(s => s.id === next.restorableSource!.id)) {
            setSourceSession(next.restorableSource);
          }
          pendingScrollRestoreRef.current = null;
          setSearch("");
          setVisible(true);
          pushToast(error instanceof Error ? error.message : "无法打开通知对应的会话", "error");
          return;
        }
        if (!isCurrent()) return;
        const replacement = queue.takeLatest();
        if (replacement) {
          desired = replacement;
          continue;
        }
        setTarget({
          ...desired,
          navigationRequestId: requestId,
        });
        queue.complete(requestId);
        return;
      }
    })();
  }, [navigationTarget, runtimeStatus, selectSession, setMainView, pushToast]);

  useEffect(() => {
    if (!target || loadingSessionData) return;
    setTarget(null);
    // 先取消上一笔迟到的审批定位重试与兜底提示，确保过期请求绝不抢焦点。
    cancelDockApprovalFocus();
    clearStaleApprovalFallbacks();
    if (target.sessionId !== activeSession?.id) return;
    if (target.navigationRequestId !== undefined && target.navigationRequestId !== navigationRequestId.current) return;
    setReturnSession(target.fromList ? target.sessionId : null);
    if (target.sourceSessionId && target.sourceSessionId !== target.sessionId) {
      const source = sessionsRef.current.find(session => session.id === target.sourceSessionId);
      setSourceSession(source ? {
        id: source.id,
        title: source.title,
        scrollTop: target.sourceScrollTop ?? 0,
      } : null);
    } else {
      setSourceSession(null);
    }
    const approvalId = target.approvalId;
    if (target.dagRunId) {
      openDagStudio({ runId: target.dagRunId, nodeId: target.dagNodeId });
    } else if (approvalId) {
      // 底部停靠区内部会跨会话切换持续定位；若仍未挂载则回退到历史只读锚点。
      requestDockApprovalFocus(approvalId);
      const card = document.getElementById("approval-" + approvalId);
      if (card) {
        card.focus({ preventScroll: true });
        card.scrollIntoView({ block: "center" });
      } else {
        const timer = window.setTimeout(() => {
          if (document.getElementById("approval-" + approvalId)) return;
          const anchor = document.getElementById("approval-anchor-" + approvalId);
          if (anchor) {
            anchor.scrollIntoView({ block: "center" });
          } else {
            pushToast("该操作已结束或过期，请查看会话最新状态", "info");
          }
        }, 3500);
        staleApprovalFallbackTimersRef.current.push(timer);
      }
    } else if (target.recoveryCount || (target.status === "interrupted" && !target.workflowId)) {
      setRightTab("diff");
      if (rightCollapsed) toggleRightPanel();
    } else if (target.workflowId && !target.queueCount) {
      openOrchestratorStudio("runtime", null, target.workflowId);
    }
  }, [target, loadingSessionData, activeSession?.id, openDagStudio, openOrchestratorStudio, pushToast, rightCollapsed,
    setRightTab, toggleRightPanel, clearStaleApprovalFallbacks]);

  const jump = (row: SessionActivity, specific?: PendingApprovalTarget) => {
    const firstTarget = specific ?? row.approvalTargets?.[0];
    enqueueNavigation({
      sessionId: row.sessionId,
      fromList: true,
      approvalId: firstTarget?.approvalId ?? row.approvalIds[0],
      workflowId: firstTarget?.workflowId ?? row.workflowId,
      dagRunId: firstTarget?.dagRunId,
      dagNodeId: firstTarget?.dagNodeId,
      status: row.status,
      recoveryCount: row.recoveryCount,
      queueCount: row.queueCount,
    });
  };

  const jumpHistory = (row: TaskHistoryRecord) => {
    enqueueNavigation({
      sessionId: row.sessionId,
      workflowId: row.workflowId,
    });
  };

  const refreshAfterQueueError = async (sessionId: string) => {
    if (expandedQueueRef.current === sessionId) void loadQueueDetail(sessionId);
    try {
      setRows(await apiClient.listActivity(taskCenterOpen));
      setStale(false);
    } catch {
      setStale(true);
    }
  };

  const changeQueue = async (sessionId: string, change: Input<"queueEdit">, successMessage: string) => {
    if (!online || stale || queueBusyRef.current) return null;
    queueBusyRef.current = true;
    setQueueBusy({ sessionId, action: change.op + ("direction" in change ? `:${change.direction}` : "") });
    try {
      const next = await apiClient.editQueue(sessionId, change);
      applyQueueResult(sessionId, next);
      pushToast(successMessage);
      return next;
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新后台队列失败", "error");
      await refreshAfterQueueError(sessionId);
      return null;
    } finally {
      queueBusyRef.current = false;
      setQueueBusy(null);
    }
  };

  const toggleQueue = async (row: SessionActivity) => {
    const action = queueActionMeta(row, Boolean(queueBusy));
    if (!online || stale || !action || action.disabled || row.queueRevision === undefined || queueBusyRef.current) return;
    queueBusyRef.current = true;
    setQueueBusy({ sessionId: row.sessionId, action: "toggle" });
    try {
      const next = await apiClient.editQueue(row.sessionId, action.op === "pause"
        ? { op: "pause", revision: row.queueRevision }
        : { op: "resume", revision: row.queueRevision });
      applyQueueResult(row.sessionId, next);
      const refreshed = await apiClient.listActivity(taskCenterOpen).catch(() => null);
      if (refreshed) {
        setRows(previous => JSON.stringify(previous) === JSON.stringify(refreshed) ? previous : refreshed);
        setStale(false);
      }
      pushToast(action.op === "pause" ? "已暂停后台队列" : "已继续后台队列");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新后台队列失败", "error");
      await refreshAfterQueueError(row.sessionId);
    } finally {
      queueBusyRef.current = false;
      setQueueBusy(null);
    }
  };

  const beginQueueEdit = async (row: SessionActivity, queue: MessageQueue, item: MessageQueueItem) => {
    if (queueBusyRef.current) return;
    let current = queue;
    if (!current.paused) {
      const paused = await changeQueue(row.sessionId, { op: "pause", revision: current.revision }, "已暂停队列，可编辑待发项");
      if (!paused) return;
      current = paused;
    }
    if (!current.items.some(entry => entry.id === item.id)) {
      pushToast("该队列项已开始或已变化，请重新查看队列", "info");
      return;
    }
    setQueueEditing({ sessionId: row.sessionId, itemId: item.id, content: queueItemEditText(item) });
  };

  const saveQueueEdit = async (queue: MessageQueue) => {
    if (!queueEditing || queueBusy) return;
    const content = queueEditing.content.trim();
    if (!content) return;
    const next = await changeQueue(queueEditing.sessionId, {
      op: "edit", id: queueEditing.itemId, content, revision: queue.revision
    }, "已保存待发内容");
    if (next) setQueueEditing(null);
  };

  const updateTaskNotify = (patch: Partial<TaskNotificationSettings>) => {
    setTaskNotify(current => {
      const next = { ...current, ...patch };
      writeTaskNotificationSettings(next);
      return next;
    });
  };

  const updateTaskQuietHours = (patch: Partial<TaskNotificationQuietHours>) => {
    setTaskNotify(current => {
      const next = {
        ...current,
        quietHours: {
          ...(current.quietHours ?? DEFAULT_TASK_QUIET_HOURS),
          ...patch,
        },
      };
      writeTaskNotificationSettings(next);
      return next;
    });
  };

  const toggleSessionNotification = (sessionId: string) => {
    const current = taskNotify.mutedSessionIds ?? [];
    const muted = current.includes(sessionId);
    if (!muted && current.length >= TASK_NOTIFICATION_MUTED_SESSION_LIMIT) {
      pushToast(`最多可单独静音 ${TASK_NOTIFICATION_MUTED_SESSION_LIMIT} 个会话`, "error");
      return;
    }
    updateTaskNotify({
      mutedSessionIds: muted
        ? current.filter(item => item !== sessionId)
        : [...current, sessionId],
    });
  };

  const sendTestNotification = async () => {
    if (testingNotification) return;
    setTestingNotification(true);
    try {
      const sent = await window.creaoneHost?.notifyTest?.().catch(() => false);
      if (sent) pushToast("已请求系统发送测试通知，请到通知中心确认", "info");
      else pushToast("未能发送桌面通知，请检查系统通知设置", "error");
    } finally {
      setTestingNotification(false);
    }
  };

  const notificationDenied = notificationSupported === true && typeof Notification !== "undefined" &&
    Notification.permission === "denied";
  const notificationHint = notificationSupported === null ? "正在检查系统通知…"
    : notificationSupported === false ? "当前系统不支持系统通知"
      : notificationDenied ? "系统通知权限已被拒绝"
        : "系统支持通知。未收到时，请检查通知权限和勿扰模式。";
  const mutedSessionIds = taskNotify.mutedSessionIds ?? [];

  const dismissAttentionRow = (row: SessionActivity) => {
    if (!canDismissTaskAttention(row)) return;
    let changed = false;
    updateDismissed((current) => {
      const next = dismissTaskAttention(current, [row]);
      changed = next !== current;
      return next;
    });
    if (changed) pushToast("已忽略该异常提醒", "info");
  };

  const restoreAttentionRow = (row: SessionActivity) => {
    let changed = false;
    updateDismissed((current) => {
      const next = restoreTaskAttention(current, row.sessionId);
      changed = next !== current;
      return next;
    });
    if (changed) pushToast("已恢复到需处理", "info");
  };

  const dismissAllAttentionRows = () => {
    const count = dismissibleAttention.length;
    if (!count) return;
    let changed = false;
    updateDismissed((current) => {
      const next = dismissTaskAttention(current, dismissibleAttention);
      changed = next !== current;
      return next;
    });
    if (changed) pushToast(`已忽略 ${count} 条异常提醒`, "info");
  };

  const openTaskCenter = useCallback(() => {
    setView("current");
    if (returnSession !== activeSession?.id) {
      setFilter(online && !stale && sorted.some((row) => needsTaskAttention(row, dismissed)) ? "attention" : "all");
      setSearch("");
    }
    setReturnSession(null);
    setVisible(false);
    setMainView("tasks");
  }, [activeSession?.id, dismissed, online, sorted, stale, returnSession, setMainView]);
  const openTaskCenterFilter = useCallback((nextFilter: Status | "all" | "attention") => {
    setView("current");
    setFilter(nextFilter);
    setSearch("");
    setReturnSession(null);
    setVisible(false);
    setMainView("tasks");
  }, [setMainView]);
  const jumpPending = useCallback((item: PendingAttentionItem, specificTarget?: PendingApprovalTarget) => {
    const { row, session } = item;
    const specific = specificTarget ?? item.target;
    const sourceEl = document.querySelector<HTMLElement>(".chat-scroll");
    enqueueNavigation({
      sessionId: session.id,
      sourceSessionId: activeSession && activeSession.id !== session.id ? activeSession.id : undefined,
      sourceScrollTop: sourceEl?.scrollTop ?? 0,
      approvalId: specific?.approvalId ?? row.approvalIds[0],
      workflowId: specific?.dagRunId ? undefined : (specific?.workflowId ?? row.workflowId),
      dagRunId: specific?.dagRunId,
      dagNodeId: specific?.dagNodeId,
      status: row.status,
      recoveryCount: row.recoveryCount,
      queueCount: row.queueCount,
    });
  }, [activeSession, enqueueNavigation]);
  const returnToSource = useCallback(() => {
    const targetSession = sourceSession;
    if (!targetSession) return;
    // 先立即消费来源记录，避免导航成功后再次设置成「返回当前 B」造成 A↔B 循环。
    // 若用户在离开确认弹窗取消或会话已删除，再恢复原来源记录或安全清空。
    setSourceSession(null);
    if (!sessionsRef.current.some(session => session.id === targetSession.id)) {
      pushToast("原会话已不存在，已留在当前会话", "info");
      return;
    }
    enqueueNavigation({
      sessionId: targetSession.id,
      isReturningToSource: true,
      restorableSource: targetSession,
      fromList: false,
    });
    pendingScrollRestoreRef.current = { sessionId: targetSession.id, scrollTop: targetSession.scrollTop, expiresAt: Date.now() + 5000 };
  }, [enqueueNavigation, pushToast, sourceSession]);

  useEffect(() => {
    const pending = pendingScrollRestoreRef.current;
    if (!pending || loadingSessionData) return;
    if (Date.now() > pending.expiresAt || activeSession?.id !== pending.sessionId) {
      pendingScrollRestoreRef.current = null;
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      const scroller = document.querySelector<HTMLElement>(".chat-scroll");
      if (scroller) scroller.scrollTop = pending.scrollTop;
      pendingScrollRestoreRef.current = null;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [loadingSessionData, activeSession?.id]);
  // 通知深链 / 外部跳转聚焦某个任务卡时，必须切回「任务清单」页签；
  // 否则用户停留在「最近任务」或「历史与趋势」时看不到目标任务卡。
  useEffect(() => {
    const focusTask = () => { setView("cards"); setVisible(false); setMainView("tasks"); };
    window.addEventListener("creaone:focus-task", focusTask);
    return () => window.removeEventListener("creaone:focus-task", focusTask);
  }, [setMainView]);
  const page = (
    <div className="task-page-body">
          <header>
            <h2>任务中心</h2>
            <button className="icon-btn" aria-label="关闭任务中心" title="关闭任务中心"
              onClick={() => { if (mainView === "tasks") setMainView("chat"); else setVisible(false); }}>
              <X size={17} />
            </button>
          </header>
          <div ref={taskTabsRef} className="task-view-tabs crea-sliding-tabs" onKeyDown={focusAdjacentButton} role="group" aria-label="任务中心视图">
            <span
              className={`crea-sliding-indicator${taskIndicator.ready ? " is-ready" : ""}${!taskIndicator.visible ? " is-hidden" : ""}`}
              aria-hidden="true"
              style={{
                "--indicator-x": `${taskIndicator.left}px`,
                "--indicator-w": `${taskIndicator.width}px`,
              } as React.CSSProperties}
            />
            <button aria-pressed={view === "cards"}
              onClick={() => { setView("cards"); setFilter("all"); }}>
              <ClipboardList size={14} />任务清单
            </button>
            <button aria-pressed={view === "current"}
              onClick={() => { setView("current"); setFilter("all"); }}>
              <ListTodo size={14} />最近任务
            </button>
            <button aria-pressed={view === "history"}
              onClick={() => {
                resetHistoryView();
                setView("history");
                setFilter("all");
              }}>
              <History size={14} />历史与趋势
            </button>
          </div>
          {attention.length > 0 && !(view === "current" && filter === "attention") && (
            <div className="task-blocking-banner" role="region" aria-label="需我处理的阻塞任务">
              <div className="task-blocking-copy">
                <span className="task-blocking-pill">需我处理 · {attention.length} 项</span>
                <span className="task-blocking-title">
                  {attention[0]?.session.title || attention[0]?.session.workspaceName || "存在待审批或待核对任务"}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-accent task-blocking-cta"
                onClick={() => {
                  setView("current");
                  setFilter("attention");
                }}
              >
                前往处理 →
              </button>
            </div>
          )}
          {view === "cards" ? <ProjectTasksPane /> : <>
          <div className="task-search">
            <Search size={14} aria-hidden="true" />
            <input type="search" value={search} maxLength={80} aria-label="搜索任务"
              placeholder={view === "history" ? "搜索会话、工作区、任务内容或编排 ID" : "搜索会话、工作区、异常或编排 ID"}
              onChange={(event) => changeSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && search) {
                  event.preventDefault();
                  event.stopPropagation();
                  changeSearch("");
                }
              }} />
            {searching && (
              <span role="status">
                {view === "history" && historyCountState === "loading" ? "正在搜索…"
                  : searchMatchCount === null ? "未加载"
                    : `${searchMatchCount} 个匹配`}
              </span>
            )}
            {search && <button type="button" aria-label="清除任务搜索" title="清除搜索"
              onClick={() => changeSearch("")}><X size={13} /></button>}
          </div>
          {view === "history" && (
            <div className="task-history-controls">
              <div ref={historyRangeRef} className="task-history-ranges crea-sliding-tabs" role="group" aria-label="历史时间范围">
                <span
                  className={`crea-sliding-indicator${historyRangeIndicator.ready ? " is-ready" : ""}${!historyRangeIndicator.visible ? " is-hidden" : ""}`}
                  aria-hidden="true"
                  style={{
                    "--indicator-x": `${historyRangeIndicator.left}px`,
                    "--indicator-w": `${historyRangeIndicator.width}px`,
                  } as React.CSSProperties}
                />
                {taskHistoryRanges.map(item => (
                  <button key={item.id} aria-pressed={range === item.id} onClick={() => {
                    if (range === item.id) return;
                    resetHistoryView();
                    setRange(item.id);
                  }}>{item.label}</button>
                ))}
              </div>
              <label className="task-history-issue">
                <span>异常</span>
                <Select aria-label="按异常分类筛选历史任务" value={historyIssueFilter}
                  onChange={(event) => {
                    const issue = event.target.value as TaskHistoryIssue | "all";
                    if (issue === historyIssueFilter) return;
                    resetHistoryView();
                    setHistoryIssueFilter(issue);
                  }}>
                  <Select.Option value="all">全部</Select.Option>
                  {taskHistoryIssues.map(issue => (
                    <Select.Option key={issue} value={issue}>{issueLabels[issue]}</Select.Option>
                  ))}
                </Select>
              </label>
              <div className="task-history-actions">
                {historyLoading && <span role="status">正在读取…</span>}
                {(historyStale || !online) && matchingHistory && (
                  <span className="task-history-warning" role="status">
                    {!online ? "连接已断开，显示上次结果" : `${historyError || "同步失败"}，显示上次结果`}
                    {online && (
                      <button type="button" className="task-inline-retry" onClick={retryHistory}>
                        <RotateCw size={12} />重试
                      </button>
                    )}
                  </span>
                )}
                <button type="button" className="task-history-export"
                  disabled={historyExportDisabled}
                  aria-label="导出当前筛选的全部历史任务"
                  title={historyExportTitle}
                  onClick={() => void exportHistory()}><Download size={13} />{historyExporting ? "正在导出…" : "导出 CSV"}</button>
                {historyExporting && <button type="button" className="task-inline-retry"
                  disabled={!online} onClick={cancelHistoryExport}>取消导出</button>}
              </div>
            </div>
          )}
          {view === "history" && matchingHistory && (
            <div className="task-history-scope" role="note">
              <span>本机时区 <strong>{historyTimeZone}</strong></span>
              <span>样本 <strong>{historyBoundaryFormat.format(new Date(matchingHistory.from))}</strong>
                {" 至 "}<strong>{historyBoundaryFormat.format(new Date(matchingHistory.generatedAt))}</strong></span>
              <span>范围：当前筛选下的已结束任务{matchingHistory.truncated ? "（结果已截断，可继续加载或收窄条件导出）" : ""}</span>
            </div>
          )}
          {view === "history" && savedHistory && <div role="status" className="task-export-result">{savedHistory}</div>}
          {view === "history" && exportError && <div role="alert" className="task-export-result">{exportError}</div>}
          <nav className="task-filter-bar" aria-label="筛选任务">
            {filterKeys.map((key) => {
              const count = taskFilterCount(key);
              const countMode = view === "history" ? historyCountState : "ready";
              const label = key === "all" ? "全部" : key === "attention" ? "需处理" : labels[key];
              return (
                <button key={key} type="button" className={`task-filter-chip is-${key}`}
                  aria-pressed={filter === key}
                  onClick={() => {
                    if (filter === key) return;
                    if (view === "history") resetHistoryView();
                    setFilter(key);
                  }}>
                  <span className="task-filter-label">{label}</span>
                  <span className={`task-filter-count${countMode === "loading" ? " is-skeleton" : ""}`}
                    aria-label={countMode === "loading" ? "正在统计" : countMode === "unavailable" ? "暂不可用" : undefined}>
                    {countMode === "loading" ? <span className="task-count-skeleton" aria-hidden="true" />
                      : countMode === "unavailable" || count === null ? "—"
                        : count}
                  </span>
                </button>
              );
            })}
            {view === "current" && online && !stale && dismissibleAttention.length > 0 && (
              <button
                type="button"
                className="task-dismiss-all"
                title="忽略当前列表中的全部失败与中断提醒，不删除会话；若有新异常将重新提醒"
                aria-label={`全部忽略当前 ${dismissibleAttention.length} 条可忽略的异常提醒`}
                onClick={dismissAllAttentionRows}
              >
                <CheckCheck size={14} />
                <span>全部忽略（{dismissibleAttention.length}）</span>
              </button>
            )}
          </nav>
          {summary && summary.measured > 0 && (
            <div className="task-metrics" aria-label="筛选结果用量">
              <span>有记录的会话<strong>{summary.measured} / {shownCurrent.length}</strong></span>
              <span>模型调用<strong>{summary.calls.toLocaleString()} 次</strong></span>
              <span title={tokenExplanation}>{summary.partial ? "已上报 Token（部分）" : "已上报 Token"}<strong>{summary.tokens.toLocaleString()}</strong></span>
              <span title={`按 ${summary.completed} 个已完成任务统计`}>完成耗时中位数
                <strong>{summary.median === null ? "—" : formatStepTime(summary.median)}</strong>
              </span>
            </div>
          )}
          {view === "history" && historySummary && (
            <div className="task-metrics task-history-metrics" aria-label="筛选结果历史任务效率">
              <span>已完成 / 任务数<strong>{historySummary.completed} / {historySummary.total}</strong></span>
              <span className="task-success-rate" title="取消的任务不计入成功率">成功率
                <strong>{historySummary.successRate === null ? "—" : `${Math.round(historySummary.successRate)}%`}</strong>
              </span>
              <span title={`按 ${historySummary.completed} 个已完成任务统计`}>完成耗时中位数
                <strong>{historySummary.medianMs === null ? "—" : formatStepTime(historySummary.medianMs)}</strong>
              </span>
              <span>模型调用<strong>{historySummary.calls.toLocaleString()} 次</strong></span>
              <span title={tokenExplanation}>{historySummary.partial ? "已上报 Token（部分）" : "已上报 Token"}
                <strong>{historySummary.tokens.toLocaleString()}</strong>
              </span>
            </div>
          )}
          {view === "current" && (stale || !online) && (
            <div className="task-activity-offline" role="status">
              <span>
                {online
                  ? `同步暂时中断${activitySyncedAt ? `，显示 ${new Date(activitySyncedAt).toLocaleString("zh-CN")} 的上次结果` : ""}`
                  : `连接已断开${activitySyncedAt ? `，显示 ${new Date(activitySyncedAt).toLocaleString("zh-CN")} 的上次结果` : "，尚无可用缓存"}`}
              </span>
              <strong>队列操作已锁定，连接恢复后自动刷新</strong>
            </div>
          )}
          {view === "history" && matchingHistory && (
            trend.some(point => point.taskCount > 0)
              ? <HistoryTrend points={trend} />
              : <p className="task-trend-empty">所选范围暂无已结束任务，完成或中断一次任务后会显示执行趋势。</p>
          )}
          <div className="task-rows">
            {view === "current" ? (
              shownCurrent.length === 0 ? <p>{searching ? "没有符合条件的搜索和筛选结果。"
                  : stale || !online ? "还没有上次同步的任务，连接恢复后会显示最新结果。"
                  : filter === "attention" ? "当前没有需要处理的任务。"
                    : filter === "all" ? "发送第一条消息后，可在这里跟踪进度。" : "没有符合条件的任务"}</p>
                : shownCurrent.map((r) => {
                  const queue = queueActivitySummary(r);
                  const expanded = expandedQueue === r.sessionId;
                  const detail = expanded && queueDetail?.sessionId === r.sessionId ? queueDetail : null;
                  const editingAny = Boolean(queueEditing);
                  const action = queueActionMeta(r, Boolean(queueBusy) || editingAny);
                  const sessionMuted = mutedSessionIds.includes(r.sessionId);
                  const canDismiss = canDismissTaskAttention(r);
                  const rowDismissed = canDismiss && isTaskAttentionDismissed(r, dismissed);
                  return (
                    <div key={r.sessionId} className={`task-row-card${rowDismissed ? " is-dismissed" : ""}`}>
                      <div className="task-row-shell">
                        <button className="task-row" onClick={() => jump(r)}>
                          <span className={`task-state ${r.status}`}>{labels[r.status]}</span>
                          <span>
                            <strong>{r.session.title}</strong>
                            <small>{r.session.workspaceName} · {(r.approvalTargets?.length ?? r.approvalIds.length)
                              ? `${r.approvalTargets?.length ?? r.approvalIds.length} 项操作待确认`
                              : r.recoveryCount ? `${r.recoveryCount} 项写入待核对`
                              : r.workflowId ? resolveWorkflowCurrentPhaseLabel(r.workflowStatus) + (r.round ? ` · 第 ${r.round} 轮` : "")
                              : r.activeWorkers ? `${r.activeWorkers} 个协同任务` : "对话"}
                              {queue ? ` · ${queue.label}${queue.composition ? `（${queue.composition}）` : ""}` : null}</small>
                            {queue?.reason && <span className="task-queue-reason" title={queue.reason}>{queue.reason}</span>}
                            {(rowDismissed || r.issue || r.usage) && <span className="task-detail">
                              {rowDismissed && <span className="task-dismissed-badge">已忽略</span>}
                              {r.issue && <em>{issueLabels[r.issue]}</em>}
                              {r.usage && <UsageDetail usage={r.usage} />}
                            </span>}
                          </span>
                          <time dateTime={r.updatedAt}>{new Date(r.updatedAt).toLocaleString("zh-CN", {
                            month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
                          })}</time>
                          <span className="task-jump">{taskActionLabel(r)}<ArrowUpRight size={15} /></span>
                        </button>
                        {canDismiss ? (rowDismissed ? (
                          <button type="button" className="task-dismiss-action is-dismissed"
                            title="恢复到需处理提醒"
                            aria-label={`恢复异常提醒：${r.session.title}`}
                            onClick={() => restoreAttentionRow(r)}>
                            <Undo2 size={14} /><span>恢复提醒</span>
                          </button>
                        ) : (
                          <button type="button" className="task-dismiss-action"
                            title="忽略此异常提醒（不删除会话；再次异常时重新提醒）"
                            aria-label={`忽略异常提醒：${r.session.title}`}
                            onClick={() => dismissAttentionRow(r)}>
                            <EyeOff size={14} /><span>忽略</span>
                          </button>
                        )) : hasDismissibleRow ? <span className="task-dismiss-spacer" aria-hidden="true" /> : null}
                        {window.creaoneHost?.setTaskNotifications && <button type="button"
                          className={`task-session-notify ${sessionMuted ? "muted" : ""}`}
                          aria-pressed={sessionMuted}
                          aria-label={`${sessionMuted ? "恢复" : "静音"}此会话的任务通知：${r.session.title}`}
                          title={sessionMuted ? "恢复此会话的任务结果通知" : "静音此会话的任务结果通知"}
                          onClick={() => toggleSessionNotification(r.sessionId)}>
                          {sessionMuted ? <BellOff size={15} /> : <Bell size={15} />}
                        </button>}
                        {queue && <button type="button" className="task-queue-toggle"
                          aria-expanded={expanded}
                          aria-controls={`task-queue-${r.sessionId}`}
                          aria-label={`${expanded ? "收起" : "查看"}队列：${r.session.title}`}
                          title={editingAny ? "请先保存或取消当前编辑" : expanded ? "收起待发队列" : "查看并管理待发队列"}
                          disabled={editingAny}
                          onClick={() => toggleQueueDetails(r)}>
                          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                          <span>队列</span>
                        </button>}
                        {action && <button type="button" className={`task-queue-action ${r.queuePaused ? "paused" : ""}`}
                          disabled={!online || stale || action.disabled} title={!online || stale ? "同步后可操作" : editingAny ? "请先保存或取消当前编辑" : action.title}
                          aria-label={`${action.label}：${r.session.title}`}
                          onClick={() => void toggleQueue(r)}>
                          {action.op === "resume" ? <Play size={13} /> : <Pause size={13} />}
                          <span>{queueBusy?.sessionId === r.sessionId && queueBusy.action === "toggle" ? "更新中…" : action.label}</span>
                        </button>}
                      </div>
                      {r.approvalTargets && r.approvalTargets.length > 1 && (
                        <div className="task-approval-targets" role="group" aria-label="待确认目标列表">
                          {r.approvalTargets.map((item) => (
                            <button
                              key={item.approvalId}
                              type="button"
                              className="task-approval-target-btn"
                              onClick={() => jump(r, item)}
                            >
                              <span>{item.label ?? (item.dagNodeId ? `节点 ${item.dagNodeId}` : item.approvalId)}</span>
                              <ArrowUpRight size={13} />
                            </button>
                          ))}
                        </div>
                      )}
                      {expanded && (
                        <section className="task-queue-panel" id={`task-queue-${r.sessionId}`}
                          aria-label={`${r.session.title} 的待发队列`}>
                          <div className="task-queue-panel-head">
                            <span><ListOrdered size={14} /><strong>待发队列</strong></span>
                            <small>{queueDetailLoading ? "正在同步…"
                              : detail?.paused ? (detail.paused === "已手动暂停" ? detail.paused : `已暂停：${detail.paused}`)
                                : "按顺序自动执行"}</small>
                          </div>
                          {queueDetailError && (
                            <div className="task-queue-error" role="status">
                              <span>{queueDetailError}</span>
                              <button type="button" onClick={() => void loadQueueDetail(r.sessionId)}>重试</button>
                            </div>
                          )}
                          {queueDetailLoading && !detail ? <p className="task-queue-state">正在读取队列…</p>
                            : !detail ? (queueDetailError ? null : <p className="task-queue-state">正在读取队列…</p>)
                              : !detail.items.length ? <p className="task-queue-state">队列已清空</p>
                                : (
                                  <ol className="task-queue-list">
                                    {detail.items.map((item, index) => {
                                      const editing = queueEditing?.sessionId === r.sessionId && queueEditing.itemId === item.id;
                                      const title = queueItemTitle(item);
                                      const meta = queueItemMeta(item, detail.paused);
                                      const itemLocked = !online || stale || Boolean(queueBusy) || Boolean(queueEditing);
                                      return (
                                        <li key={item.id} className="task-queue-item">
                                          <span className="task-queue-index">{index + 1}</span>
                                          {editing ? (
                                            <div className="task-queue-editor">
                                              <textarea autoFocus rows={3}
                                                aria-label={`编辑第 ${index + 1} 项`}
                                                maxLength={item.kind === "workflow" || item.kind === "dag" ? 24_000 : 1_000_000}
                                                value={queueEditing.content}
                                                disabled={Boolean(queueBusy)}
                                                onChange={event => setQueueEditing({
                                                  sessionId: r.sessionId, itemId: item.id, content: event.target.value
                                                })}
                                                onKeyDown={event => {
                                                  if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                                                    setQueueEditing(null);
                                                  }
                                                }} />
                                              <div className="task-queue-editor-actions">
                                                <small>{queueEditing.content.length.toLocaleString()} 字符</small>
                                                <button type="button" disabled={Boolean(queueBusy)}
                                                  onClick={() => setQueueEditing(null)}>取消</button>
                                                <button type="button" className="task-queue-save"
                                                  disabled={!online || stale || Boolean(queueBusy) || !queueEditing.content.trim()}
                                                  onClick={() => void saveQueueEdit(detail)}>保存</button>
                                              </div>
                                            </div>
                                          ) : (
                                            <>
                                              <div className="task-queue-item-main">
                                                <div className="task-queue-item-title">
                                                  <span className={`task-queue-kind ${item.kind}`}>{queueItemKindLabel(item)}</span>
                                                  <strong title={title}>{title}</strong>
                                                </div>
                                                {meta && <small>{meta}</small>}
                                              </div>
                                              <div className="task-queue-item-actions">
                                                <button type="button" title="上移" aria-label={`上移第 ${index + 1} 项`}
                                                  disabled={itemLocked || index === 0}
                                                  onClick={() => void changeQueue(r.sessionId, {
                                                    op: "move", id: item.id, direction: "up", revision: detail.revision
                                                  }, "已调整队列顺序")}><ArrowUp size={14} /></button>
                                                <button type="button" title="下移" aria-label={`下移第 ${index + 1} 项`}
                                                  disabled={itemLocked || index === detail.items.length - 1}
                                                  onClick={() => void changeQueue(r.sessionId, {
                                                    op: "move", id: item.id, direction: "down", revision: detail.revision
                                                  }, "已调整队列顺序")}><ArrowDown size={14} /></button>
                                                <button type="button"
                                                  title={detail.paused ? "编辑待发内容" : "暂停队列并编辑待发内容"}
                                                  aria-label={`编辑第 ${index + 1} 项`}
                                                  disabled={itemLocked}
                                                  onClick={() => void beginQueueEdit(r, detail, item)}><Pencil size={14} /></button>
                                                <button type="button" title="撤回待发项"
                                                  aria-label={`撤回第 ${index + 1} 项`}
                                                  disabled={itemLocked}
                                                  onClick={() => void changeQueue(r.sessionId, {
                                                    op: "remove", id: item.id, revision: detail.revision
                                                  }, "已撤回待发项")}><X size={15} /></button>
                                              </div>
                                            </>
                                          )}
                                        </li>
                                      );
                                    })}
                                  </ol>
                                )}
                        </section>
                      )}
                    </div>
                  );
                })
            ) : !online && !matchingHistory ? (
              <div className="task-history-feedback is-offline" role="status">
                <AlertCircle size={18} aria-hidden="true" />
                <strong>暂时无法连接本地运行环境</strong>
                <p>连接恢复后可自动读取任务历史，也可手动重试。</p>
              </div>
            ) : historyInitialLoading ? (
              <div className="task-history-feedback is-loading" role="status" aria-live="polite">
                <RotateCw size={16} className="task-spin" aria-hidden="true" />
                <strong>正在读取任务历史…</strong>
                <p>正在查询所选时间范围内的已结束任务与趋势统计，最长等待 12 秒。</p>
              </div>
            ) : historyInitialError ? (
              <div className="task-history-feedback is-error" role="alert">
                <AlertCircle size={18} aria-hidden="true" />
                <strong>{historyLoadState === "timeout" ? "读取任务历史超时" : "读取任务历史失败"}</strong>
                <p>{historyError || "暂时无法读取任务历史，请稍后重试。"}</p>
                <button type="button" className="task-retry-btn" onClick={retryHistory}>
                  <RotateCw size={13} />重试
                </button>
              </div>
            ) : shownHistory.length === 0 ? <p>{searching || filter !== "all"
              ? "没有符合搜索和筛选条件的历史任务。"
              : "所选时间范围没有已结束的任务。"}</p>
              : shownHistory.map((r) => {
                const title = r.promptExcerpt || r.sessionTitle;
                const context = r.workflowId
                  ? r.workflowStatus === "halted" ? "编排已熔断"
                    : r.workflowStatus === "cancelled" ? "编排已取消" : "编排任务"
                  : "对话";
                return (
                  <div key={JSON.stringify([r.sessionId, r.turnId, r.id])}>
                  <div className="task-row-shell">
                  <button className="task-row" onClick={() => jumpHistory(r)}>
                    <span className={`task-state ${r.status}`}>{labels[r.status]}</span>
                    <span>
                      <strong>{title}</strong>
                      <small>{r.sessionTitle === title ? r.workspaceName : `${r.sessionTitle} · ${r.workspaceName}`}
                        {" · "}{context}{r.round ? ` · 第 ${r.round} 轮` : ""}</small>
                      {(r.issue || r.usage) && <span className="task-detail">
                        {r.issue && <em>{issueLabels[r.issue]}</em>}
                        {r.usage && <UsageDetail usage={r.usage} />}
                      </span>}
                    </span>
                    <time dateTime={r.updatedAt}>{new Date(r.updatedAt).toLocaleString("zh-CN", {
                      month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
                    })}</time>
                    <ArrowUpRight size={15} />
                  </button>
                  <button type="button" className="btn btn-subtle" aria-expanded={reuseId === r.id}
                    onClick={() => setReuseId(current => current === r.id ? null : r.id)}>
                    {reuseId === r.id ? "收起" : "复用"}
                  </button>
                  </div>
                  {reuseId === r.id && <HistoryReuse row={r} openChat={() => {
                    setReuseId(null);
                    enqueueNavigation({ sessionId: r.sessionId });
                  }} />}
                  </div>
                );
              })}
          </div>
          {view === "history" && matchingHistory?.nextBefore && (
            <div className="task-history-more">
              <button type="button" disabled={historyLoadingMore} onClick={() => void loadMoreHistory()}>
                {historyLoadingMore ? "正在加载更早任务…" : "加载更早任务"}
              </button>
            </div>
          )}
          <footer>
            <span>{view === "current" ? "每个会话显示最近一次任务"
              : historyInitialLoading ? "正在读取所选范围的历史任务"
                : historyInitialError ? (historyLoadState === "timeout" ? "任务历史读取超时，请重试" : "任务历史读取失败，请重试")
                  : !matchingHistory ? "连接运行时后可读取任务历史"
                    : !matchingHistory.records.length ? (searching || filter !== "all"
                      ? "当前筛选没有已结束任务" : "所选范围暂无已结束任务")
                      : matchingHistory.truncated ? `已加载当前筛选的 ${matchingHistory.records.length} 条，可继续加载更早记录`
                        : searching || filter !== "all"
                          ? `已显示当前筛选的全部 ${matchingHistory.records.length} 条已结束任务`
                          : `已显示所选范围内全部 ${matchingHistory.records.length} 条已结束任务`}</span>
            {(window.creaoneHost?.setApprovalNotifications || window.creaoneHost?.setTaskNotifications) && (
              <details className="task-notification-disclosure">
                <summary>
                  <span>通知设置</span>
                  <small>
                    审批提醒{notify ? "开" : "关"} · 任务结果{taskNotify.failed || taskNotify.completed ? "开" : "关"}
                  </small>
                </summary>
                <div className="task-notification-panel">
                  <div className="task-notification-options">
                    {window.creaoneHost?.setApprovalNotifications && <label>
                      <input type="checkbox" checked={notify} onChange={(event) => {
                        setNotify(event.target.checked);
                        localStorage.setItem(APPROVAL_NOTIFICATION_KEY, event.target.checked ? "1" : "0");
                      }} />后台待确认时发送桌面通知
                    </label>}
                    {window.creaoneHost?.setTaskNotifications && <label>
                      <input type="checkbox" checked={taskNotify.failed}
                        onChange={(event) => updateTaskNotify({ failed: event.target.checked })} />
                      后台任务失败时发送桌面通知
                    </label>}
                    {window.creaoneHost?.setTaskNotifications && <label>
                      <input type="checkbox" checked={taskNotify.completed}
                        onChange={(event) => updateTaskNotify({ completed: event.target.checked })} />
                      后台任务完成时发送桌面通知
                    </label>}
                    {window.creaoneHost?.setTaskNotifications && <label>
                      <input type="checkbox" checked={taskNotify.quietHours?.enabled ?? false}
                        onChange={(event) => updateTaskQuietHours({ enabled: event.target.checked })} />
                      勿扰时段不发送任务结果通知
                    </label>}
                    {window.creaoneHost?.setTaskNotifications && taskNotify.quietHours?.enabled && (
                      <span className="task-quiet-hours">
                        <input type="time" aria-label="勿扰开始时间" value={taskNotify.quietHours.start}
                          onChange={(event) => {
                            if (/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(event.target.value)) {
                              updateTaskQuietHours({ start: event.target.value });
                            }
                          }} />
                        <span>至</span>
                        <input type="time" aria-label="勿扰结束时间" value={taskNotify.quietHours.end}
                          onChange={(event) => {
                            if (/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(event.target.value)) {
                              updateTaskQuietHours({ end: event.target.value });
                            }
                          }} />
                        <small className={taskNotify.quietHours.start === taskNotify.quietHours.end
                          ? "task-notification-warning" : ""}>
                          {taskNotify.quietHours.start === taskNotify.quietHours.end
                            ? "开始和结束相同，勿扰时段不会生效"
                            : "按本机时间生效，跨午夜可用，静默期间不补发"}
                        </small>
                      </span>
                    )}
                    {window.creaoneHost?.setTaskNotifications && mutedSessionIds.length > 0 && (
                      <button type="button" className="task-notification-clear"
                        onClick={() => updateTaskNotify({ mutedSessionIds: [] })}>
                        清除会话静音（{mutedSessionIds.length}）
                      </button>
                    )}
                  </div>
                  {(window.creaoneHost?.notifyTest || notificationSupported === false) && (
                    <div className="task-notification-actions">
                      <span role="status" className={notificationSupported === false || notificationDenied
                        ? "task-notification-warning" : ""}>{notificationHint}</span>
                      {window.creaoneHost?.notifyTest && <button type="button"
                        disabled={notificationSupported === false || testingNotification}
                        onClick={() => void sendTestNotification()}>
                        {testingNotification ? "发送中…" : "发送测试通知"}
                      </button>}
                    </div>
                  )}
                </div>
              </details>
            )}
          </footer>
          </>}
    </div>
  );
  const activityContextValue = useMemo(() => ({
    bySession,
    visibleRows,
    dismissed,
    stale: stale || !online,
    pendingItems,
    returnSession,
    sourceSession,
    open: openTaskCenter,
    openFilter: openTaskCenterFilter,
    jumpPending,
    returnToSource,
    page,
  }), [bySession, visibleRows, dismissed, stale, online, pendingItems, returnSession, sourceSession, openTaskCenter, openTaskCenterFilter, jumpPending, returnToSource, page]);

  return (
    <ActivityContext.Provider value={activityContextValue}>
      {children}
      <dialog className="task-dialog" aria-label="任务中心" ref={dialog} onCancel={() => setVisible(false)}
        onClick={(e) => { if (e.target === dialog.current) setVisible(false); }}>
        {visible && <div className="task-dialog-body">{page}</div>}
      </dialog>
    </ActivityContext.Provider>
  );
}
