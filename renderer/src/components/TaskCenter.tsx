import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, ListTodo, X } from "lucide-react";
import type { SessionActivity } from "../../../src/shared/contract.ts";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import { formatStepTime } from "../utils/chatUi";
import { resolveWorkflowCurrentPhaseLabel } from "../utils/orchestration";
import { issueLabels, summarizeActivity, taskBudgets } from "../utils/taskActivity";
import "../styles/tasks.css";

type Status = SessionActivity["status"];
const labels = {
  pending: "待确认", running: "运行中", paused: "已暂停", interrupted: "已中断",
  failed: "失败", completed: "已完成", cancelled: "已取消"
};
const order = Object.keys(labels) as Status[];
const notificationKey = "creaone.notifyApprovals";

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
  const [filter, setFilter] = useState<Status | "all">("all");
  const [notify, setNotify] = useState(() => localStorage.getItem(notificationKey) === "1");
  const [target, setTarget] = useState<SessionActivity | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const lastPending = useRef(new Set<string>());
  const online = runtimeStatus === "online";

  useEffect(() => {
    if (!online) {
      setRows([]);
      return;
    }
    let disposed = false;
    let running = false;
    const refresh = async () => {
      if (disposed || running) return;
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
        if (fresh && notify && !document.hasFocus()) {
          const sent = await window.creaoneHost?.notifyApproval?.().catch(() => false);
          if (!sent && !disposed) pushToast("未能发送桌面通知，请检查系统通知设置", "error");
        }
      } catch {
        if (!disposed) setStale(true);
      } finally {
        running = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 3000);
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [online, runtimeBaseUrl, visible, notify, pendingApprovals, pushToast]);

  const bySession = useMemo(() => new Map(rows.map((r) => [r.sessionId, r])), [rows]);
  const sorted = useMemo(() => {
    const index = new Map(sessions.map((s) => [s.id, s]));
    return rows.flatMap((r) => {
      const session = index.get(r.sessionId);
      return session ? [{ ...r, session }] : [];
    }).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || b.updatedAt.localeCompare(a.updatedAt));
  }, [rows, sessions]);
  const shown = filter === "all" ? sorted : sorted.filter((r) => r.status === filter);
  const summary = visible && online && !stale ? summarizeActivity(shown) : null;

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

  return (
    <ActivityContext.Provider value={{ bySession, stale: stale || !online, open: () => {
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
          <nav aria-label="筛选任务">
            {(["all", ...order] as const).map((key) => (
              <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
                {key === "all" ? "全部" : labels[key]} {key === "all" ? sorted.length : sorted.filter((r) => r.status === key).length}
              </button>
            ))}
          </nav>
          {summary && summary.measured > 0 && (
            <div className="task-metrics" aria-label="筛选结果用量">
              <span>有记录的会话<strong>{summary.measured} / {shown.length}</strong></span>
              <span>模型调用<strong>{summary.calls.toLocaleString()} 次</strong></span>
              <span>{summary.partial ? "已上报 Token（部分）" : "已上报 Token"}<strong>{summary.tokens.toLocaleString()}</strong></span>
              <span title={`按 ${summary.completed} 个已完成任务统计`}>完成耗时中位数
                <strong>{summary.median === null ? "—" : formatStepTime(summary.median)}</strong>
              </span>
            </div>
          )}
          <div className="task-rows">
            {stale || !online ? <p>暂时无法同步，连接恢复后将自动更新。</p>
              : shown.length === 0 ? <p>{filter === "all" ? "发送第一条消息后，可在这里跟踪进度。" : "没有符合条件的任务"}</p>
              : shown.map((r) => (
                <button key={r.sessionId} className="task-row" onClick={() => void jump(r)}>
                  <span className={`task-state ${r.status}`}>{labels[r.status]}</span>
                  <span>
                    <strong>{r.session.title}</strong>
                    <small>{r.session.workspaceName} · {r.approvalIds.length ? `${r.approvalIds.length} 项操作待确认`
                      : r.recoveryCount ? `${r.recoveryCount} 项写入待核对`
                      : r.workflowId ? resolveWorkflowCurrentPhaseLabel(r.workflowStatus) + (r.round ? ` · 第 ${r.round} 轮` : "")
                      : r.activeWorkers ? `${r.activeWorkers} 个协同任务` : "对话"}
                      {r.queueCount ? ` · ${r.queueCount} 条${r.queuePaused ? "已暂停" : "待发送"}` : null}</small>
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
              ))}
          </div>
          <footer>
            <span>每个会话显示最近一次任务</span>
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
