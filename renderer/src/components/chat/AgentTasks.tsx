import React, { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChevronDown, Square } from "lucide-react";
import type { AgentTaskRecord, ApprovalCardItem, HarnessInfo, WorkflowStageRecord } from "../../types/contract";
import type { TaskProgress } from "../../stores/taskProgress";
import { resolveHarnessDisplayMeta } from "../../utils/harness";
import { approvalButtonLabel } from "../../utils/approvals";
import { shouldFollowChatBottom } from "../../utils/chatScroll";
import { mergeDiffTimeline } from "../../utils/diffTimeline";
import {
  approvalBelongsToTask, computeGroupActiveSpan, computeGroupWallClockSpan, formatElapsedDuration,
  formatUsageSummary, isAgentTaskActive, isAgentTaskMergeBlocked, resolveAgentTaskGroupHeadline,
  resolveAgentTaskGroupView, resolveAgentTaskModeLabel, resolveAgentTaskOutOfScope, resolveAgentTaskRoleLabel,
  resolveAgentTaskStatusMeta
} from "../../utils/agentTasks";
import { DiffDetail } from "../ArtifactDetail";
import { useHistoryState } from "./HistoryState";
import { Elapsed } from "./Elapsed";

export const TaskContext = React.createContext<{
  progress: TaskProgress;
  waiting: Map<string, string | undefined>;
  stages: Map<string, WorkflowStageRecord>;
} | null>(null);

export type ResolveTaskApproval = (
  approvalId: string,
  decision: "allow_once" | "allow_session" | "reject",
  reason?: string
) => Promise<void>;

interface Props {
  tasks: AgentTaskRecord[];
  harnesses: HarnessInfo[];
  title?: string;
  /** 所在轮次的审批事件流（含已决），按子 Agent 过滤后用于「审批记录」子标签。 */
  approvals?: readonly ApprovalCardItem[];
  /** 该轮主 Agent 已结束；决定后台运行态与汇总入口。 */
  turnEnded?: boolean;
  /** 主 Agent 结束时仍有未完成子 Agent：全部落定后提供「让主 Agent 汇总结果」。 */
  masterExitedEarly?: boolean;
  /** 汇总入口所属轮次；回调必须保持引用稳定，历史消息卡片才能跳过重渲染。 */
  summarizeTurnId?: string;
  onCancelTask: (taskId: string) => Promise<boolean>;
  onViewDiff: () => void;
  onResolveApproval?: ResolveTaskApproval;
  onSummarize?: (turnId: string) => Promise<boolean>;
}

type DetailTab = "log" | "usage" | "approvals" | "diff";

/** 有任务在跑时每秒刷新，驱动分组头主计时。 */
function useTicker(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export const AgentTaskCardsBlock = memo(function AgentTaskCardsBlock({
  tasks, title, approvals, turnEnded = false, masterExitedEarly = false, summarizeTurnId,
  onResolveApproval, onSummarize, ...props
}: Props) {
  const context = useContext(TaskContext);
  const { summary, expandedByDefault, awaitingWorkers, showSummarize: summarizeReady } = useMemo(
    () => resolveAgentTaskGroupView(tasks, context?.waiting.keys() ?? [], { turnEnded, masterExitedEarly }),
    [tasks, context, turnEnded, masterExitedEarly]
  );
  const running = summary.running + summary.waitingApproval + summary.queued > 0;
  // 仍有任务在跑时每秒刷新；全部落定后两个纯函数只取服务端时间戳，不再依赖当前时刻。
  const clock = useTicker(running);
  const wallClockMs = useMemo(() => computeGroupWallClockSpan(tasks, clock), [tasks, clock]);
  const activeSpanMs = useMemo(() => computeGroupActiveSpan(tasks, clock), [tasks, clock]);
  const stateKey = "task-group:" + (title ? "session:" + (tasks[0]?.sessionId ?? "") : tasks[0]?.parentTurnId ?? tasks[0]?.sessionId ?? "");
  // 有运行、等待审批或失败任务时默认展开行列表；全部落定后收起为单行摘要，用户手动选择优先。
  const [collapsed, setCollapsed] = useHistoryState<boolean>(stateKey, !expandedByDefault);
  const touched = useRef(false);
  useEffect(() => { if (!touched.current) setCollapsed(!expandedByDefault); }, [expandedByDefault, setCollapsed]);
  const summarize = useMemo(() => onSummarize && summarizeTurnId ? () => onSummarize(summarizeTurnId) : undefined,
    [onSummarize, summarizeTurnId]);
  if (!tasks.length || !context) return null;
  const showSummarize = summarizeReady && Boolean(summarize);
  return (
    <section className={`agent-tasks-section${expandedByDefault ? " needs-attention" : ""}`} data-testid="agent-tasks-group">
      <button type="button" className="agent-tasks-header" aria-expanded={!collapsed}
        title={`墙钟总跨度 ${formatElapsedDuration(wallClockMs)}（含任务间隔、依赖与审批等待）· 活跃耗时 ${formatElapsedDuration(activeSpanMs)}（区间并集，并行不叠加）`}
        onClick={() => { touched.current = true; setCollapsed(!collapsed); }}>
        <span className="agent-tasks-title">
          {title && <strong>{title} · </strong>}
          <span data-testid="agent-tasks-headline">{resolveAgentTaskGroupHeadline(summary, wallClockMs)}</span>
        </span>
        {awaitingWorkers && <span className="agent-tasks-chip tone-running">主 Agent 已结束 · 后台运行中</span>}
        {showSummarize && <span className="agent-tasks-chip tone-queued">待汇总</span>}
        {summary.outOfScope > 0 && <span className="agent-tasks-chip tone-failed">{summary.outOfScope} 越界</span>}
        <ChevronDown className={`activity-chevron${collapsed ? " is-collapsed" : ""}`} size={13} />
      </button>
      {!collapsed && <div className="agent-tasks-list">
        {tasks.map(task => <TaskRow key={task.id} {...props} task={task} approvals={approvals}
          onResolveApproval={onResolveApproval}
          progress={context.progress} waiting={context.waiting.has(task.id)} requestedAt={context.waiting.get(task.id)}
          stage={context.stages.get(task.id)} />)}
      </div>}
      {showSummarize && <div className="agent-tasks-footer">
        <span>主 Agent 提前结束，{summary.total} 个子 Agent 的结果尚未汇总。</span>
        <button type="button" className="btn btn-accent" data-testid="agent-tasks-summarize" onClick={summarize}>让主 Agent 汇总结果</button>
      </div>}
    </section>
  );
});

type LogProps = { text: string; offset?: number };
type LogSnapshot = "follow" | "start" | number | null;

// 在 React 写入新文本前测量旧视口，即使滚动事件还未派发，也能识别用户是否贴底。
class TaskLog extends React.PureComponent<LogProps> {
  private readonly log = React.createRef<HTMLPreElement>();
  private remainder = 0;

  getSnapshotBeforeUpdate(previous: LogProps): LogSnapshot {
    const node = this.log.current!;
    if (shouldFollowChatBottom(node.scrollHeight - node.clientHeight - node.scrollTop)) return "follow";
    if (previous.offset == null || this.props.offset == null) return null;
    const removed = this.props.offset - previous.offset;
    if (removed <= 0) return null;
    // 首个保留字符与后续可见文本移动相同的距离，直接测量可覆盖换行和不同字号。
    return removed < previous.text.length ? this.charTop(removed) : "start";
  }

  private charTop(offset: number) {
    const node = this.log.current!;
    const range = document.createRange();
    range.setStart(node.firstChild!, offset);
    range.setEnd(node.firstChild!, offset + 1);
    return range.getBoundingClientRect().top - node.getBoundingClientRect().top;
  }

  componentDidMount() {
    const node = this.log.current!;
    node.scrollTop = node.scrollHeight;
  }

  componentDidUpdate(_previous: LogProps, _state: unknown, snapshot: LogSnapshot) {
    if (snapshot === null) return;
    const node = this.log.current!;
    if (typeof snapshot === "number") {
      // Chromium 的 scrollTop 可能取整，保留余数避免连续淘汰时累积偏移。
      const target = Math.max(0, node.scrollTop + this.charTop(0) - snapshot + this.remainder);
      node.scrollTop = target;
      this.remainder = target - node.scrollTop;
    } else {
      this.remainder = 0;
      node.scrollTop = snapshot === "follow" ? node.scrollHeight : 0;
    }
  }

  render() {
    return <pre ref={this.log}>{this.props.text}</pre>;
  }
}

const DETAIL_TABS: readonly { id: DetailTab; label: string }[] = [
  { id: "log", label: "日志" },
  { id: "usage", label: "Token 与工作区" },
  { id: "approvals", label: "审批记录" },
  { id: "diff", label: "文件差异" }
];

const APPROVAL_STATUS_LABEL: Record<ApprovalCardItem["status"], string> = {
  pending: "待确认", allow_once: "已允许", allow_session: "本轮已允许", reject: "已拒绝"
};

const TaskRow = memo(function TaskRow({ task, stage, waiting, requestedAt, progress, harnesses, approvals, onResolveApproval, onCancelTask, onViewDiff }:
  Omit<Props, "tasks" | "title" | "turnEnded" | "masterExitedEarly" | "onSummarize"> & {
    task: AgentTaskRecord; stage?: WorkflowStageRecord; waiting: boolean; requestedAt?: string; progress: TaskProgress;
  }) {
  const [expanded, setExpanded] = useHistoryState("task-" + task.id, false);
  const subscribe = useCallback((notify: () => void) => progress.subscribe(task.id, notify), [progress, task.id]);
  const current = useSyncExternalStore(subscribe, () => progress.read(task.id));
  const worker = resolveHarnessDisplayMeta(task.workerHarness, harnesses);
  const active = isAgentTaskActive(task.status);
  const queued = task.status === "queued";
  const status = active && waiting ? { tone: "queued", label: "等待审批" } : resolveAgentTaskStatusMeta(task.status);
  const step = active ? current?.message || stage?.traces?.at(-1)?.title || task.taskPrompt
    : task.errorMessage || task.summary || task.taskPrompt;
  const outOfScope = resolveAgentTaskOutOfScope(task);
  const diffs = useMemo(() => expanded ? mergeDiffTimeline([], [], {}, [task]).items : [], [expanded, task]);
  const [cancelling, setCancelling] = useState(false);
  return (
    <div className={`agent-task-row${status.tone === "failed" ? " has-error" : ""}`}>
      <div className="agent-task-row-head">
        <button type="button" className="agent-task-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <span className={`agent-task-engine tone-${worker.badgeTone}`} title={worker.name} aria-hidden="true">{worker.shortLabel.slice(0, 1)}</span>
          <strong title={task.role}>{resolveAgentTaskRoleLabel(task.role)}</strong>
          <span className="task-worker">{worker.shortLabel}</span>
          <span className="task-step" title={step}>{active && current?.toolName && current.toolName + " · "}{step}</span>
          <span className={`agent-task-status tone-${status.tone}`}>{status.tone === "running" && <i className="agent-task-pulse" aria-hidden="true" />}{status.label}</span>
          <Elapsed start={active && waiting ? requestedAt : queued ? task.createdAt : task.startedAt} end={task.finishedAt} live={active} />
          <span>{task.files.length} 个文件</span>
          <ChevronDown className="activity-chevron" size={13} />
        </button>
        {active && <button type="button" className="agent-task-stop" title="中止该子 Agent" aria-label={`中止 ${task.role}`} disabled={cancelling}
          onClick={async () => {
            setCancelling(true);
            try { await onCancelTask(task.id); } finally { setCancelling(false); }
          }}><Square size={10} fill="currentColor" /></button>}
      </div>
      {(task.errorMessage || outOfScope.length > 0) && <div className={outOfScope.length ? "agent-task-warning" : "agent-task-error"}>
        {task.errorMessage}
        {outOfScope.length > 0 && `真实 Diff 含 ${outOfScope.length} 个超出声明范围的文件，已阻断采纳合并`}
      </div>}
      {expanded && <TaskDetail task={task} stage={stage} current={current} diffs={diffs} approvals={approvals}
        outOfScope={outOfScope} onResolveApproval={onResolveApproval} onViewDiff={onViewDiff} />}
    </div>
  );
});

const TaskDetail = memo(function TaskDetail({ task, stage, current, diffs, approvals, outOfScope, onResolveApproval, onViewDiff }: {
  task: AgentTaskRecord; stage?: WorkflowStageRecord; current: ReturnType<TaskProgress["read"]>;
  diffs: ReturnType<typeof mergeDiffTimeline>["items"]; approvals?: readonly ApprovalCardItem[]; outOfScope: string[];
  onResolveApproval?: ResolveTaskApproval; onViewDiff: () => void;
}) {
  const [tab, setTab] = useHistoryState<DetailTab>("task-tab-" + task.id, "log");
  const [file, setFile] = useHistoryState("diff-" + task.id, "");
  const [submitting, setSubmitting] = useState<string | null>(null);
  const taskApprovals = useMemo(() => (approvals ?? []).filter(item => approvalBelongsToTask(item, task.id)), [approvals, task.id]);
  const pendingApprovals = taskApprovals.filter(item => item.status === "pending");
  const logText = stage?.output || current?.log.join("\n") || "";
  const mergeBlocked = isAgentTaskMergeBlocked(task);
  const decide = async (approvalId: string, decision: "allow_once" | "allow_session" | "reject") => {
    if (!onResolveApproval) return;
    setSubmitting(approvalId);
    try { await onResolveApproval(approvalId, decision); } finally { setSubmitting(null); }
  };
  return (
    <div className="task-body">
      <div className="agent-task-meta">
        <span>{resolveAgentTaskModeLabel(task.mode, !!task.worktreeBranch)}</span>
        {task.modelId && <span>· {task.modelId}</span>}
        {task.worktreeBranch && <span>· <code>{task.worktreeBranch}</code></span>}
      </div>
      <p className="agent-task-prompt">{task.taskPrompt}</p>
      <div className="agent-task-tabs" role="tablist">
        {DETAIL_TABS.map(item => {
          const count = item.id === "approvals" ? taskApprovals.length : item.id === "diff" ? task.files.length : 0;
          return <button key={item.id} type="button" role="tab" aria-selected={tab === item.id}
            className={`agent-task-tab${tab === item.id ? " is-active" : ""}`} onClick={() => setTab(item.id)}>
            {item.label}{count > 0 && <span className="agent-task-tab-count">{count}</span>}
            {item.id === "approvals" && pendingApprovals.length > 0 && <i className="agent-task-pulse" aria-label={`${pendingApprovals.length} 项待确认`} />}
          </button>;
        })}
      </div>
      <div className="agent-task-tab-panel">
        {tab === "log" && (logText || task.summary ? <>
          {logText && <TaskLog text={logText} offset={stage?.output ? undefined : current?.logOffset} />}
          {task.summary && <p><strong>结果摘要</strong>{task.summary}</p>}
        </> : <span className="agent-task-empty">暂无输出日志</span>)}
        {tab === "usage" && <>
          <dl className="agent-task-kv">
            <dt>Token 用量</dt><dd data-testid="agent-task-usage">{formatUsageSummary(task.usage)}</dd>
            <dt>人工审批</dt><dd>{task.approvalCount ?? 0} 次</dd>
            <dt>执行模式</dt><dd>{resolveAgentTaskModeLabel(task.mode, !!task.worktreeBranch)}</dd>
            <dt>模型</dt><dd>{task.modelId || "跟随引擎默认"}</dd>
            <dt>Worktree</dt><dd>{task.worktreeBranch ? <code>{task.worktreeBranch}</code> : "无（共享工作区）"}</dd>
            <dt>声明范围</dt><dd className="agent-task-scope">{task.fileScope?.length ? task.fileScope.map(path => <code key={path}>{path}</code>) : "未声明"}</dd>
          </dl>
          {outOfScope.length > 0 && <div className="agent-task-warning" role="alert" data-testid="agent-task-out-of-scope">
            <strong>越界改动已阻断采纳合并</strong>
            <span>以下文件不在声明的范围内，需丢弃或重新派单：</span>
            <ul>{outOfScope.map(path => <li key={path}><code>{path}</code></li>)}</ul>
          </div>}
          {task.denialReason === "user_denied" && <div className="agent-task-warning">关键操作被用户拒绝后结束；该操作不会改派其他子 Agent 或由主 Agent 绕过。</div>}
        </>}
        {tab === "approvals" && (taskApprovals.length === 0 ? <span className="agent-task-empty">暂无审批记录</span> :
          taskApprovals.map(item => <div key={item.approvalId} className="agent-task-approval">
            <div className="agent-task-approval-head">
              <span className={`agent-tasks-chip tone-${item.status === "pending" ? "queued" : item.status === "reject" ? "failed" : "completed"}`}>
                {APPROVAL_STATUS_LABEL[item.status] ?? item.status}
              </span>
              <span className="agent-task-approval-risk">{item.riskLevel}</span>
              <strong title={item.detail}>{item.title || item.toolName}</strong>
            </div>
            {(item.commandOrPath || item.detail) && <code className="agent-task-approval-command" title={item.commandOrPath}>{item.commandOrPath || item.detail}</code>}
            {item.guardrailReason && <span className="agent-task-approval-note">{item.guardrailReason}</span>}
            {item.status === "pending" && onResolveApproval && <>
              {(item.applicants?.length ?? 0) > 1 && <span className="agent-task-approval-note">
                同一操作由 {item.applicants!.length} 个子 Agent 合并申请，这里的决定对全部申请者生效。
              </span>}
              <div className="agent-task-approval-actions">
                <button type="button" className="btn btn-subtle" disabled={submitting !== null} onClick={() => void decide(item.approvalId, "reject")}>
                  {approvalButtonLabel("reject", item.applicants)}
                </button>
                {item.allowSession && <button type="button" className="btn btn-subtle" disabled={submitting !== null} onClick={() => void decide(item.approvalId, "allow_session")}>
                  {approvalButtonLabel("allow_session", item.applicants, { sessionGrantLabel: item.sessionGrantLabel })}
                </button>}
                <button type="button" className="btn btn-accent" disabled={submitting !== null} onClick={() => void decide(item.approvalId, "allow_once")}>
                  {submitting === item.approvalId ? "提交中…" : approvalButtonLabel("allow_once", item.applicants)}
                </button>
              </div>
            </>}
            {item.status === "reject" && <span className="agent-task-approval-note">已拒绝的操作不会改派其他子 Agent，也不会由主 Agent 绕过执行。</span>}
          </div>))}
        {tab === "diff" && (diffs.length === 0 ? <span className="agent-task-empty">{task.files.length ? "任务结束后可预览差异" : "没有文件改动"}</span> : <>
          {outOfScope.length > 0 && <div className="agent-task-warning" role="alert">
            <strong>{outOfScope.length} 个文件超出声明范围，已禁用直接采纳</strong>
            <ul>{outOfScope.map(path => <li key={path}><code>{path}</code></li>)}</ul>
          </div>}
          {diffs.map(item => <div key={item.key} className={outOfScope.includes(item.filePath) ? "agent-task-diff is-out-of-scope" : "agent-task-diff"}>
            <button type="button" className="trace-args-toggle" aria-expanded={file === item.filePath}
              onClick={() => setFile(file === item.filePath ? "" : item.filePath)}>
              {item.filePath} · +{item.additions} / −{item.deletions}
            </button>
            {file === item.filePath && <DiffDetail sessionId={task.sessionId} item={item} />}
          </div>)}
          <div className="agent-task-actions">
            <button type="button" className="btn btn-subtle" onClick={onViewDiff}>打开右侧 Diff 面板</button>
          </div>
          {mergeBlocked && <span className="agent-task-approval-note">存在越界文件，Diff 面板中的「采纳合并到主工作区」保持禁用。</span>}
        </>)}
      </div>
    </div>
  );
});
