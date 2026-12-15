import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, History, ListTodo, Pause, Play, X } from "lucide-react";
import type { SessionActivity, TaskHistory, TaskHistoryRange, TaskHistoryRecord } from "../../../src/shared/contract.ts";
import {
  summarizeTaskHistory,
  taskHistoryRanges,
  taskHistoryTrend,
  type TaskHistoryTrendPoint
} from "../../../common/task-history";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import { formatStepTime } from "../utils/chatUi";
import { resolveWorkflowCurrentPhaseLabel } from "../utils/orchestration";
import {
  issueLabels,
  queueActionMeta,
  queueActivitySummary,
  summarizeActivity,
  taskActivityPollInterval,
  taskBudgets
} from "../utils/taskActivity";
import "../styles/tasks.css";

type Status = SessionActivity["status"];
const labels = {
  pending: "待确认", running: "运行中", paused: "已暂停", interrupted: "已中断",
  failed: "失败", completed: "已完成", cancelled: "已取消"
};
const order = Object.keys(labels) as Status[];
const notificationKey = "creaone.notifyApprovals";
type TaskCenterView = "current" | "history";

function HistoryTrend({ points }: { points: TaskHistoryTrendPoint[] }) {
  const width = 600, height = 78, left = 10, right = 10, top = 10, bottom = 8;
  const innerWidth = width - left - right;
  const innerHeight = height - top - bottom;
  const step = innerWidth / points.length;
  const barWidth = Math.min(28, step * 0.38);
  const maxDuration = Math.max(1, ...points.map(point => point.medianMs ?? 0));
  const x = (index: number) => left + step * (index + 0.5);
  const durationY = (value: number) => height - bottom - value / maxDuration * innerHeight;
  const successY = (value: number) => top + (1 - value / 100) * innerHeight;
  const description = points.map(point => `${point.label} ${point.taskCount} 项，` +
    `成功率 ${point.successRate === null ? "无" : Math.round(point.successRate) + "%"}，` +
    `耗时中位数 ${point.medianMs === null ? "无" : formatStepTime(point.medianMs)}`).join("；");
  return (
    <section className="task-trend" aria-label="执行效率趋势">
      <div className="task-trend-head">
        <strong>执行效率趋势</strong>
        <span>成功率折线 · 耗时柱</span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={description}>
        <line className="task-trend-guide" x1={left} x2={width - right}
          y1={successY(50)} y2={successY(50)} />
        {points.map((point, index) => point.medianMs === null ? null : (
          <rect key={"bar-" + point.key} className="task-trend-bar"
            x={x(index) - barWidth / 2} width={barWidth}
            y={durationY(point.medianMs)} height={Math.max(2, height - bottom - durationY(point.medianMs))}
            rx={3}>
            <title>{`${point.label}：${point.taskCount} 项，耗时中位数 ${formatStepTime(point.medianMs)}`}</title>
          </rect>
        ))}
        {points.slice(1).map((point, index) => {
          const previous = points[index];
          if (previous.successRate === null || point.successRate === null) return null;
          return <line key={"line-" + point.key} className="task-trend-line"
            x1={x(index)} x2={x(index + 1)}
            y1={successY(previous.successRate)} y2={successY(point.successRate)} />;
        })}
        {points.map((point, index) => point.successRate === null ? null : (
          <circle key={"dot-" + point.key} className="task-trend-dot"
            cx={x(index)} cy={successY(point.successRate)} r={3}>
            <title>{`${point.label}：成功率 ${Math.round(point.successRate)}%`}</title>
          </circle>
        ))}
      </svg>
      <ol style={{ gridTemplateColumns: `repeat(${points.length}, minmax(0, 1fr))` }}>
        {points.map(point => (
          <li key={point.key} title={point.medianMs === null ? "没有已完成且记录耗时的任务"
            : `耗时中位数 ${formatStepTime(point.medianMs)}`}>
            <span>{point.label}</span><small>{point.taskCount ? `${point.taskCount} 项` : "—"}</small>
          </li>
        ))}
      </ol>
    </section>
  );
}

const ActivityContext = createContext<{
  bySession: Map<string, SessionActivity>;
  stale: boolean;
  open: () => void;
}>({ bySession: new Map(), stale: false, open: () => {} });

export function confirmLeaveStudio() {
  return !document.querySelector('.studio-root[data-unsaved="true"]') ||
    window.confirm("编排有尚未保存的修改。确定放弃修改并离开吗？");
}

export function useSessionActivity(sessionId: string) {
  return useContext(ActivityContext).bySession.get(sessionId);
}

export function SessionStatus({ id, time }: { id: string; time: string }) {
  const { bySession, stale } = useContext(ActivityContext);
  const state = bySession.get(id)?.status;
  return !stale && state && !["completed", "cancelled"].includes(state)
    ? <span className={`session-time task-state ${state}`}>{labels[state]}</span>
    : <span className="session-time">{time}</span>;
}

export function TaskButton({ compact = false }: { compact?: boolean }) {
  const { bySession, stale, open } = useContext(ActivityContext);
  const rows = Array.from(bySession.values());
  const pending = rows.filter((row) => row.status === "pending").length;
  const recovery = rows.reduce((sum, row) => sum + (row.recoveryCount || 0), 0);
  const paused = rows.filter((row) => row.queuePaused).length;
  const running = rows.filter((row) => row.status === "running").length;
  return (
    <button className={compact ? "icon-btn task-compact" : "task-open"} onClick={open}
      aria-label="任务中心" title="任务中心" aria-haspopup="dialog">
      <ListTodo size={16} />{!compact && "任务中心"}
      <span aria-live="polite">
        {stale ? "未同步" : pending ? <b className="task-state pending">{pending} 待确认</b>
          : recovery ? <b className="task-state pending">{recovery} 待核对</b>
          : running ? <b className="task-state running">{running} 运行中</b>
          : paused ? <b className="task-state paused">{paused} 已暂停</b> : null}
      </span>
    </button>
  );
}

export function TaskCenter({ children }: { children: React.ReactNode }) {
  const { runtimeStatus, runtimeBaseUrl, sessions, activeSession, pendingApprovals, loadingSessionData,
    selectSession, openOrchestratorStudio, setMainView, pushToast, rightCollapsed, setRightTab, toggleRightPanel } = useWorkbench();
  const [rows, setRows] = useState<SessionActivity[]>([]);
  const [stale, setStale] = useState(false);
  const [visible, setVisible] = useState(false);
  const [view, setView] = useState<TaskCenterView>("current");
  const [filter, setFilter] = useState<Status | "all">("all");
  const [range, setRange] = useState<TaskHistoryRange>("7d");
  const [history, setHistory] = useState<TaskHistory | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyStale, setHistoryStale] = useState(false);
  const [queueBusy, setQueueBusy] = useState<string | null>(null);
  const [notify, setNotify] = useState(() => localStorage.getItem(notificationKey) === "1");
  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  const [target, setTarget] = useState<SessionActivity | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const lastPending = useRef(new Set<string>());
  const online = runtimeStatus === "online";

  useEffect(() => {
    const syncVisibility = () => setPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);

  useEffect(() => {
    void window.creaoneHost?.setApprovalNotifications?.(notify).catch(() => false);
  }, [notify]);

  useEffect(() => {
    if (!online) {
      setRows([]);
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
        const next = await apiClient.listActivity(visible);
        if (disposed) return;
        setStale(false);
        setRows((prev) => JSON.stringify(next) === JSON.stringify(prev) ? prev : next);
        const ids = next.filter((r) => r.status === "pending").flatMap((r) =>
          r.approvalIds.length ? r.approvalIds : [r.workflowId ?? r.sessionId]);
        const fresh = ids.some((id) => !lastPending.current.has(id));
        lastPending.current = new Set(ids);
        if (fresh && notify && !document.hasFocus() && document.visibilityState !== "hidden") {
          const sent = await window.creaoneHost?.notifyApproval?.().catch(() => false);
          if (!sent && !disposed) pushToast("未能发送桌面通知，请检查系统通知设置", "error");
        }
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
    const pollMs = taskActivityPollInterval(visible, Boolean(unsubscribeActivity));
    const timer = pollMs === null ? undefined : window.setInterval(() => void refresh(), pollMs);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      if (timer !== undefined) clearInterval(timer);
      unsubscribeActivity?.();
      window.removeEventListener("focus", refresh);
    };
  }, [online, runtimeBaseUrl, visible, pageVisible, notify, pendingApprovals, pushToast]);

  useEffect(() => {
    if (!visible || view !== "history" || !online || !pageVisible) return;
    let disposed = false;
    let running = false;
    const refresh = async (initial = false) => {
      if (disposed || running) return;
      running = true;
      if (initial) setHistoryLoading(true);
      try {
        const next = await apiClient.taskHistory(range);
        if (disposed) return;
        setHistoryStale(false);
        setHistory(previous => previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
      } catch {
        if (!disposed) setHistoryStale(true);
      } finally {
        running = false;
        if (!disposed && initial) setHistoryLoading(false);
      }
    };
    void refresh(true);
    const timer = window.setInterval(() => void refresh(), 5000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [visible, view, online, pageVisible, runtimeBaseUrl, range]);

  const bySession = useMemo(() => new Map(rows.map((r) => [r.sessionId, r])), [rows]);
  const sorted = useMemo(() => {
    const index = new Map(sessions.map((s) => [s.id, s]));
    return rows.flatMap((r) => {
      const session = index.get(r.sessionId);
      return session ? [{ ...r, session }] : [];
    }).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.updatedAt.localeCompare(a.updatedAt));
  }, [rows, sessions]);
  const historyRows = history?.records ?? [];
  const activeRows: ReadonlyArray<SessionActivity | TaskHistoryRecord> = view === "history" ? historyRows : sorted;
  const shownCurrent = filter === "all" ? sorted : sorted.filter((r) => r.status === filter);
  const shownHistory = filter === "all" ? historyRows : historyRows.filter((r) => r.status === filter);
  const summary = view === "current" && visible && online && !stale ? summarizeActivity(shownCurrent) : null;
  const historySummary = view === "history" && history ? summarizeTaskHistory(historyRows) : null;
  const trend = useMemo(() => history?.records.length
    ? taskHistoryTrend(history.records, history.range, Date.parse(history.generatedAt))
    : [], [history]);

  useEffect(() => {
    if (visible) dialog.current?.showModal();
    else dialog.current?.close();
  }, [visible]);

  useEffect(() => {
    if (!target || loadingSessionData) return;
    setTarget(null);
    if (target.sessionId !== activeSession?.id) return;
    const approvalId = target.approvalIds[0];
    if (approvalId) {
      const card = document.getElementById("approval-" + approvalId);
      if (card) {
        card.focus({ preventScroll: true });
        card.scrollIntoView({ block: "center" });
      } else pushToast("该操作已结束或过期，请查看会话最新状态", "info");
    } else if (target.status === "interrupted" && (target.recoveryCount || !target.workflowId)) {
      setRightTab("diff");
      if (rightCollapsed) toggleRightPanel();
    } else if (target.workflowId && !target.queueCount) {
      openOrchestratorStudio("runtime", null, target.workflowId);
    }
  }, [target, loadingSessionData, activeSession?.id, openOrchestratorStudio, pushToast, rightCollapsed, setRightTab, toggleRightPanel]);

  const jump = async (row: SessionActivity) => {
    if (!confirmLeaveStudio()) return;
    setVisible(false);
    setMainView("chat");
    await selectSession(row.sessionId);
    setTarget(row);
  };

  const jumpHistory = async (row: TaskHistoryRecord) => {
    if (!confirmLeaveStudio()) return;
    setVisible(false);
    setMainView("chat");
    await selectSession(row.sessionId);
    if (row.workflowId) openOrchestratorStudio("runtime", null, row.workflowId);
  };

  const toggleQueue = async (row: SessionActivity) => {
    const action = queueActionMeta(row, Boolean(queueBusy));
    if (!action || action.disabled || row.queueRevision === undefined) return;
    setQueueBusy(row.sessionId);
    try {
      const next = await apiClient.editQueue(row.sessionId, action.op === "pause"
        ? { op: "pause", revision: row.queueRevision }
        : { op: "resume", revision: row.queueRevision });
      const refreshed = await apiClient.listActivity(visible).catch(() => null);
      if (refreshed) {
        setRows(previous => JSON.stringify(previous) === JSON.stringify(refreshed) ? previous : refreshed);
        setStale(false);
      } else {
        setRows(previous => previous.map(item => item.sessionId !== row.sessionId ? item : {
          ...item,
          queueCount: next.items.length,
          queueRevision: next.revision,
          queuePaused: Boolean(next.paused),
          queueWorkflowCount: next.items.filter(entry => entry.kind === "workflow").length,
          ...(next.paused ? { queuePausedReason: next.paused } : { queuePausedReason: undefined })
        }));
      }
      pushToast(action.op === "pause" ? "已暂停后台队列" : "已继续后台队列");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新后台队列失败", "error");
      try {
        setRows(await apiClient.listActivity(visible));
        setStale(false);
      } catch {
        setStale(true);
      }
    } finally {
      setQueueBusy(null);
    }
  };

  return (
    <ActivityContext.Provider value={{ bySession, stale: stale || !online, open: () => {
      setView("current");
      setFilter("all");
      setVisible(true);
    } }}>
      {children}
      <dialog className="task-dialog" aria-label="任务中心" ref={dialog} onCancel={() => setVisible(false)}
        onClick={(e) => { if (e.target === dialog.current) setVisible(false); }}>
        {visible && <div>
          <header>
            <h2>任务中心</h2>
            <button className="icon-btn" aria-label="关闭任务中心" onClick={() => setVisible(false)}><X size={17} /></button>
          </header>
          <div className="task-view-tabs" role="group" aria-label="任务中心视图">
            <button aria-pressed={view === "current"}
              onClick={() => { setView("current"); setFilter("all"); }}>
              <ListTodo size={14} />最近任务
            </button>
            <button aria-pressed={view === "history"}
              onClick={() => { setView("history"); setFilter("all"); }}>
              <History size={14} />历史与趋势
            </button>
          </div>
          {view === "history" && (
            <div className="task-history-controls">
              <div role="group" aria-label="历史时间范围">
                {taskHistoryRanges.map(item => (
                  <button key={item.id} aria-pressed={range === item.id} onClick={() => {
                    if (range === item.id) return;
                    setRange(item.id);
                    setHistory(null);
                    setHistoryStale(false);
                  }}>{item.label}</button>
                ))}
              </div>
              {historyLoading && <span role="status">正在读取…</span>}
              {(historyStale || !online) && <span className="task-history-warning" role="status">
                {!online ? "连接已断开，显示上次结果" : "同步失败，显示上次结果"}
              </span>}
            </div>
          )}
          <nav aria-label="筛选任务">
            {(["all", ...order] as const).map((key) => (
              <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
                {key === "all" ? "全部" : labels[key]} {key === "all" ? activeRows.length
                  : activeRows.filter(r => r.status === key).length}
              </button>
            ))}
          </nav>
          {summary && summary.measured > 0 && (
            <div className="task-metrics" aria-label="筛选结果用量">
              <span>有记录的会话<strong>{summary.measured} / {shownCurrent.length}</strong></span>
              <span>模型调用<strong>{summary.calls.toLocaleString()} 次</strong></span>
              <span>{summary.partial ? "已上报 Token（部分）" : "已上报 Token"}<strong>{summary.tokens.toLocaleString()}</strong></span>
              <span title={`按 ${summary.completed} 个已完成任务统计`}>完成耗时中位数
                <strong>{summary.median === null ? "—" : formatStepTime(summary.median)}</strong>
              </span>
            </div>
          )}
          {view === "history" && historySummary && (
            <div className="task-metrics task-history-metrics" aria-label="历史执行效率">
              <span>已完成 / 任务数<strong>{historySummary.completed} / {historySummary.total}</strong></span>
              <span title="取消的任务不计入成功率">成功率
                <strong>{historySummary.successRate === null ? "—" : `${Math.round(historySummary.successRate)}%`}</strong>
              </span>
              <span title={`按 ${historySummary.completed} 个已完成任务统计`}>完成耗时中位数
                <strong>{historySummary.medianMs === null ? "—" : formatStepTime(historySummary.medianMs)}</strong>
              </span>
              <span>模型调用<strong>{historySummary.calls.toLocaleString()} 次</strong></span>
              <span>{historySummary.partial ? "已上报 Token（部分）" : "已上报 Token"}
                <strong>{historySummary.tokens.toLocaleString()}</strong>
              </span>
            </div>
          )}
          {view === "history" && history && (
            trend.length
              ? <HistoryTrend points={trend} />
              : <p className="task-trend-empty">所选范围暂无已结束任务，完成或中断一次任务后会显示执行趋势。</p>
          )}
          <div className="task-rows">
            {view === "current" ? (
              stale || !online ? <p>暂时无法同步，连接恢复后将自动更新。</p>
                : shownCurrent.length === 0 ? <p>{filter === "all" ? "发送第一条消息后，可在这里跟踪进度。" : "没有符合条件的任务"}</p>
                : shownCurrent.map((r) => {
                  const queue = queueActivitySummary(r);
                  const action = queueActionMeta(r, Boolean(queueBusy));
                  return (
                    <div key={r.sessionId} className="task-row-shell">
                      <button className="task-row" onClick={() => void jump(r)}>
                        <span className={`task-state ${r.status}`}>{labels[r.status]}</span>
                        <span>
                          <strong>{r.session.title}</strong>
                          <small>{r.session.workspaceName} · {r.approvalIds.length ? `${r.approvalIds.length} 项操作待确认`
                            : r.recoveryCount ? `${r.recoveryCount} 项写入待核对`
                            : r.workflowId ? resolveWorkflowCurrentPhaseLabel(r.workflowStatus) + (r.round ? ` · 第 ${r.round} 轮` : "")
                            : r.activeWorkers ? `${r.activeWorkers} 个协同任务` : "对话"}
                            {queue ? ` · ${queue.label}${queue.composition ? `（${queue.composition}）` : ""}` : null}</small>
                          {queue?.reason && <span className="task-queue-reason" title={queue.reason}>{queue.reason}</span>}
                          {(r.issue || r.usage) && <span className="task-detail">
                            {r.issue && <em>{issueLabels[r.issue]}</em>}
                            {r.usage && <span>{formatStepTime(r.usage.elapsedMs)} · {r.usage.calls} 次调用 · {(r.usage.inputTokens + r.usage.outputTokens).toLocaleString()} Token{r.usage.partialCalls ? "（部分）" : ""}</span>}
                          </span>}
                          {taskBudgets(r).map(({ name, percent }) => (
                            <span className="task-budget" key={name}>
                              {name}<progress aria-label={name} value={Math.min(percent, 100)} max={100} />{percent}%
                            </span>
                          ))}
                        </span>
                        <time dateTime={r.updatedAt}>{new Date(r.updatedAt).toLocaleString("zh-CN", {
                          month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
                        })}</time>
                        <ArrowUpRight size={15} />
                      </button>
                      {action && <button type="button" className={`task-queue-action ${r.queuePaused ? "paused" : ""}`}
                        disabled={action.disabled} title={action.title}
                        aria-label={`${action.label}：${r.session.title}`}
                        onClick={() => void toggleQueue(r)}>
                        {action.op === "resume" ? <Play size={13} /> : <Pause size={13} />}
                        <span>{queueBusy === r.sessionId ? "更新中…" : action.label}</span>
                      </button>}
                    </div>
                  );
                })
            ) : !online && !history ? <p>连接运行时后可读取任务历史。</p>
              : historyLoading && !history ? <p>正在读取任务历史…</p>
              : historyStale && !history ? <p>暂时无法读取任务历史，稍后会自动重试。</p>
              : shownHistory.length === 0 ? <p>{filter === "all"
                ? "所选时间范围没有已结束的任务。" : "没有符合筛选条件的历史任务。"}</p>
              : shownHistory.map((r) => {
                const title = r.promptExcerpt || r.sessionTitle;
                const context = r.workflowId
                  ? r.workflowStatus === "halted" ? "编排已熔断"
                    : r.workflowStatus === "cancelled" ? "编排已取消" : "编排任务"
                  : "对话";
                return (
                  <button key={r.id} className="task-row" onClick={() => void jumpHistory(r)}>
                    <span className={`task-state ${r.status}`}>{labels[r.status]}</span>
                    <span>
                      <strong>{title}</strong>
                      <small>{r.sessionTitle === title ? r.workspaceName : `${r.sessionTitle} · ${r.workspaceName}`}
                        {" · "}{context}{r.round ? ` · 第 ${r.round} 轮` : ""}</small>
                      {(r.issue || r.usage) && <span className="task-detail">
                        {r.issue && <em>{issueLabels[r.issue]}</em>}
                        {r.usage && <span>{formatStepTime(r.usage.elapsedMs)} · {r.usage.calls} 次调用 · {(r.usage.inputTokens + r.usage.outputTokens).toLocaleString()} Token{r.usage.partialCalls ? "（部分）" : ""}</span>}
                      </span>}
                    </span>
                    <time dateTime={r.updatedAt}>{new Date(r.updatedAt).toLocaleString("zh-CN", {
                      month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
                    })}</time>
                    <ArrowUpRight size={15} />
                  </button>
                );
              })}
          </div>
          <footer>
            <span>{view === "current" ? "每个会话显示最近一次任务"
              : history?.truncated ? "仅保留所选范围内最近 200 条已结束任务"
                : "仅统计所选范围内已结束任务"}</span>
            {window.creaoneHost?.notifyApproval && <label>
              <input type="checkbox" checked={notify} onChange={(event) => {
                setNotify(event.target.checked);
                localStorage.setItem(notificationKey, event.target.checked ? "1" : "0");
              }} />后台待确认时发送桌面通知
            </label>}
          </footer>
        </div>}
      </dialog>
    </ActivityContext.Provider>
  );
}
