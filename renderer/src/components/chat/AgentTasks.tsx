import React, { memo, useCallback, useContext, useMemo, useState, useSyncExternalStore } from "react";
import { ChevronDown } from "lucide-react";
import type { AgentTaskRecord, HarnessInfo, WorkflowStageRecord } from "../../types/contract";
import type { TaskProgress } from "../../stores/taskProgress";
import { resolveHarnessDisplayMeta } from "../../utils/harness";
import { shouldFollowChatBottom } from "../../utils/chatScroll";
import { mergeDiffTimeline } from "../../utils/diffTimeline";
import {
  isAgentTaskActive, resolveAgentTaskModeLabel, resolveAgentTaskRoleLabel, resolveAgentTaskStatusMeta
} from "../../utils/agentTasks";
import { DiffDetail } from "../ArtifactDetail";
import { useHistoryState } from "./HistoryState";
import { Elapsed } from "./Elapsed";

export const TaskContext = React.createContext<{
  progress: TaskProgress;
  waiting: Map<string, string | undefined>;
  stages: Map<string, WorkflowStageRecord>;
} | null>(null);

interface Props {
  tasks: AgentTaskRecord[];
  harnesses: HarnessInfo[];
  title?: string;
  onCancelTask: (taskId: string) => Promise<boolean>;
  onViewDiff: () => void;
}

export const AgentTaskCardsBlock = memo(function AgentTaskCardsBlock({ tasks, title, ...props }: Props) {
  const context = useContext(TaskContext);
  const active = tasks.filter(t => isAgentTaskActive(t.status)).length;
  if (!tasks.length || !context) return null;
  return (
    <section className="agent-tasks-section">
      <div className="agent-tasks-header">
        <span>{title || "协同任务"} · {tasks.length}</span>
        {active > 0 && <span className="agent-tasks-running-count">{active} 项进行中</span>}
      </div>
      <div className="agent-tasks-list">
        {tasks.map(task => <TaskRow key={task.id} {...props} task={task}
          progress={context.progress} waiting={context.waiting.has(task.id)} requestedAt={context.waiting.get(task.id)}
          stage={context.stages.get(task.id)} />)}
      </div>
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

const TaskRow = memo(function TaskRow({ task, stage, waiting, requestedAt, progress, harnesses, onCancelTask, onViewDiff }:
  Omit<Props, "tasks" | "title"> & {
    task: AgentTaskRecord; stage?: WorkflowStageRecord; waiting: boolean; requestedAt?: string; progress: TaskProgress;
  }) {
  const [expanded, setExpanded] = useHistoryState("task-" + task.id, false);
  const [file, setFile] = useHistoryState("diff-" + task.id, "");
  const [cancelling, setCancelling] = useState(false);
  const subscribe = useCallback((notify: () => void) => progress.subscribe(task.id, notify), [progress, task.id]);
  const current = useSyncExternalStore(subscribe, () => progress.read(task.id));
  const worker = resolveHarnessDisplayMeta(task.workerHarness, harnesses);
  const active = isAgentTaskActive(task.status);
  const queued = task.status === "queued";
  const status = active && waiting ? { tone: "queued", label: "等待审批" } : resolveAgentTaskStatusMeta(task.status);
  const step = active ? current?.message || stage?.traces?.at(-1)?.title || task.taskPrompt
    : task.errorMessage || task.summary || task.taskPrompt;
  const diffs = useMemo(() => expanded ? mergeDiffTimeline([], [], {}, [task]).items : [], [expanded, task]);
  return (
    <div className="agent-task-row">
      <button type="button" className="agent-task-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <strong title={task.role}>{resolveAgentTaskRoleLabel(task.role)}</strong>
        <span className="task-worker">{worker.shortLabel}</span>
        <span className="task-step" title={step}>{active && current?.toolName && current.toolName + " · "}{step}</span>
        <span className={`agent-task-status tone-${status.tone}`}>{status.label}</span>
        <Elapsed start={active && waiting ? requestedAt : queued ? task.createdAt : task.startedAt} end={task.finishedAt} live={active} />
        <span>{task.files.length} 个文件</span>
        <ChevronDown className="activity-chevron" size={13} />
      </button>
      {task.errorMessage && <div className="agent-task-error">{task.errorMessage}</div>}
      {expanded && <div className="task-body">
        <div>{resolveAgentTaskModeLabel(task.mode, !!task.worktreeBranch)}{task.modelId && " · " + task.modelId} {task.worktreeBranch}</div>
        <p>{task.taskPrompt}</p>
        {task.summary && <p>{task.summary}</p>}
        {stage?.output || current?.log.length ? <>
          <strong>最近输出</strong>
          <TaskLog text={stage?.output || current?.log.join("\n") || ""} offset={stage?.output ? undefined : current?.logOffset} />
        </> : <span>暂无输出日志</span>}
        {diffs.map(item => <div key={item.key}>
          <button type="button" className="trace-args-toggle" aria-expanded={file === item.filePath}
            onClick={() => setFile(file === item.filePath ? "" : item.filePath)}>
            {item.filePath} · +{item.additions} / −{item.deletions}
          </button>
          {file === item.filePath && <DiffDetail sessionId={task.sessionId} item={item} />}
        </div>)}
        <div className="agent-task-actions">
          {active && <button type="button" className="btn btn-danger" disabled={cancelling} onClick={async () => {
            setCancelling(true);
            try { await onCancelTask(task.id); } finally { setCancelling(false); }
          }}>{cancelling ? "中止中…" : "中止"}</button>}
          {diffs.length > 0 && <button type="button" className="btn btn-subtle" onClick={onViewDiff}>打开 Diff 面板</button>}
        </div>
      </div>}
    </div>
  );
});
