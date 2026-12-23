/**
 * 多 Agent 协同任务状态归并、进度跟踪与展示辅助纯逻辑工具
 * 无 DOM / React 依赖，供 workbench 状态管理与 Node 单元测试共用
 */

import type {
  AgentTaskMode,
  AgentTaskRecord,
  AgentTaskStatus,
  TaskCompletedPayload,
  TaskDiscardedPayload,
  TaskDispatchedPayload,
  TaskMergedPayload,
  TaskProgressPayload,
  WorktreeReadyPayload
} from "../types/contract.ts";

/** 任务实时进度摘要（源自 task_progress SSE 事件） */
export interface AgentTaskProgressMeta {
  message: string;
  toolName?: string;
  status: AgentTaskStatus;
}

const TERMINAL_TASK_STATUSES = new Set<AgentTaskStatus>([
  "completed",
  "failed",
  "cancelled",
  "merged",
  "discarded"
]);

/** 解析 ISO 时间戳（毫秒） */
function parseTimeMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? 0 : ts;
}

/** 判定任务是否仍处于执行中 */
export function isAgentTaskActive(status: AgentTaskStatus): boolean {
  return status === "queued" || status === "running";
}

/** 判定任务是否包含可预览 Diff 文件 */
export function hasAgentTaskDiffFiles(task: Pick<AgentTaskRecord, "status" | "files">): boolean {
  return (
    (task.status === "completed" || task.status === "merged" || task.status === "discarded") &&
    Array.isArray(task.files) &&
    task.files.length > 0
  );
}

/** 将单个任务按 id 增量归并进任务列表，并保持按 createdAt 倒序 */
export function upsertAgentTask(
  tasks: readonly AgentTaskRecord[],
  nextTask: AgentTaskRecord
): AgentTaskRecord[] {
  const exists = tasks.some((t) => t.id === nextTask.id);
  const merged = exists
    ? tasks.map((t) => (t.id === nextTask.id ? nextTask : t))
    : [nextTask, ...tasks];
  return [...merged].sort((a, b) => parseTimeMs(b.createdAt) - parseTimeMs(a.createdAt));
}

/** 处理 task_dispatched SSE 载荷 */
export function applyTaskDispatched(
  tasks: readonly AgentTaskRecord[],
  payload: TaskDispatchedPayload
): AgentTaskRecord[] {
  return upsertAgentTask(tasks, payload.task);
}

/** 处理 task_completed SSE 载荷 */
export function applyTaskCompleted(
  tasks: readonly AgentTaskRecord[],
  payload: TaskCompletedPayload
): AgentTaskRecord[] {
  return upsertAgentTask(tasks, payload.task);
}

/** 处理 task_merged SSE 载荷 */
export function applyTaskMerged(
  tasks: readonly AgentTaskRecord[],
  payload: TaskMergedPayload
): AgentTaskRecord[] {
  return upsertAgentTask(tasks, payload.task);
}

/** 处理 task_discarded SSE 载荷 */
export function applyTaskDiscarded(
  tasks: readonly AgentTaskRecord[],
  payload: TaskDiscardedPayload
): AgentTaskRecord[] {
  return upsertAgentTask(tasks, payload.task);
}

/** 处理 task_progress SSE 载荷，同时更新进度映射表与非终态任务状态 */
export function applyTaskProgress(
  tasks: readonly AgentTaskRecord[],
  progressMap: Readonly<Record<string, AgentTaskProgressMeta>>,
  payload: TaskProgressPayload
): {
  tasks: AgentTaskRecord[];
  progressMap: Record<string, AgentTaskProgressMeta>;
} {
  const nextProgressMap: Record<string, AgentTaskProgressMeta> = {
    ...progressMap,
    [payload.taskId]: {
      message: payload.message,
      ...(payload.toolName ? { toolName: payload.toolName } : {}),
      status: payload.status
    }
  };

  let changed = false;
  const nextTasks = tasks.map((t) => {
    if (t.id !== payload.taskId) return t;
    // 若任务已进入终态，不让延迟到达的 progress 覆盖终态
    if (TERMINAL_TASK_STATUSES.has(t.status)) return t;
    if (t.status === payload.status) return t;
    changed = true;
    return { ...t, status: payload.status, ...(payload.startedAt ? { startedAt: payload.startedAt } : {}) };
  });

  return {
    tasks: changed ? nextTasks : [...tasks],
    progressMap: nextProgressMap
  };
}

/** 处理 worktree_ready SSE 载荷，补全任务关联分支名称 */
export function applyWorktreeReady(
  tasks: readonly AgentTaskRecord[],
  payload: WorktreeReadyPayload
): AgentTaskRecord[] {
  let changed = false;
  const next = tasks.map((t) => {
    if (t.id !== payload.taskId) return t;
    if (t.worktreeBranch === payload.worktreeBranch) return t;
    changed = true;
    return { ...t, worktreeBranch: payload.worktreeBranch };
  });
  return changed ? next : [...tasks];
}

/** 解析任务状态中文标签与语义色调 */
export function resolveAgentTaskStatusMeta(status: AgentTaskStatus): {
  label: string;
  tone: "queued" | "running" | "completed" | "failed" | "cancelled" | "merged" | "discarded";
} {
  switch (status) {
    case "queued":
      return { label: "排队中", tone: "queued" };
    case "running":
      return { label: "执行中", tone: "running" };
    case "completed":
      return { label: "已完成", tone: "completed" };
    case "failed":
      return { label: "已失败", tone: "failed" };
    case "cancelled":
      return { label: "已中止", tone: "cancelled" };
    case "merged":
      return { label: "已合并", tone: "merged" };
    case "discarded":
      return { label: "已丢弃", tone: "discarded" };
  }
}

/** 解析任务执行模式中文标签 */
export function resolveAgentTaskModeLabel(mode: AgentTaskMode, hasWorktree: boolean): string {
  if (mode === "read_only") return "只读协作";
  return hasWorktree ? "独立 Worktree" : "工作区写入";
}

/** 汇总单任务改动文件的增删行统计 */
export function summarizeAgentTaskFiles(task: Pick<AgentTaskRecord, "files">): {
  filesCount: number;
  additions: number;
  deletions: number;
} {
  const files = task.files ?? [];
  return {
    filesCount: files.length,
    additions: files.reduce((sum, f) => sum + (Number(f.additions) || 0), 0),
    deletions: files.reduce((sum, f) => sum + (Number(f.deletions) || 0), 0)
  };
}

export function resolveAgentTaskRoleLabel(role: string): string {
  return role === "unified" ? "统一实现" : role;
}

/** 格式化中止协同任务的反馈提示文案（ISS-001：依据后端 cancelled 真值区分已中止与已结束） */
export function formatCancelTaskFeedback(
  task: Pick<AgentTaskRecord, "role">,
  cancelled: boolean
): string {
  const roleName = resolveAgentTaskRoleLabel((task.role || "").trim()) || "协同任务";
  return cancelled
    ? `已中止协同任务「${roleName}」`
    : `协同任务「${roleName}」已结束，无需中止`;
}

/** 分组内各状态的任务数（同一任务只计入一个状态，等待审批优先于运行中）。 */
export interface AgentTaskGroupSummary {
  total: number;
  /** 已完成或已采纳。 */
  completed: number;
  running: number;
  queued: number;
  waitingApproval: number;
  failed: number;
  cancelled: number;
  discarded: number;
  /** 真实 Diff 含超出声明范围文件的任务数。 */
  outOfScope: number;
}

/** 汇总一组任务的状态计数；waitingTaskIds 为当前挂起等待人工审批的任务。 */
export function summarizeAgentTaskGroup(
  tasks: readonly AgentTaskRecord[],
  waitingTaskIds: Iterable<string> = []
): AgentTaskGroupSummary {
  const waiting = new Set(waitingTaskIds);
  const summary: AgentTaskGroupSummary = {
    total: tasks.length, completed: 0, running: 0, queued: 0, waitingApproval: 0,
    failed: 0, cancelled: 0, discarded: 0, outOfScope: 0
  };
  for (const task of tasks) {
    if (waiting.has(task.id) && isAgentTaskActive(task.status)) summary.waitingApproval += 1;
    else if (task.status === "running") summary.running += 1;
    else if (task.status === "queued") summary.queued += 1;
    else if (task.status === "completed" || task.status === "merged") summary.completed += 1;
    else if (task.status === "failed") summary.failed += 1;
    else if (task.status === "cancelled") summary.cancelled += 1;
    else if (task.status === "discarded") summary.discarded += 1;
    if (resolveAgentTaskOutOfScope(task).length) summary.outOfScope += 1;
  }
  return summary;
}

/** 把毫秒格式化为紧凑耗时：59 秒、1 分 12 秒、1 小时 3 分。 */
export function formatElapsedDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes} 分 ${totalSeconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** 任务的时间区间（毫秒）：排队中的任务尚未开始，返回 null。 */
function taskIntervalMs(task: AgentTaskRecord, nowMs: number): [number, number] | null {
  const start = parseTimeMs(task.startedAt) || parseTimeMs(task.createdAt);
  if (!start || task.status === "queued") return null;
  const end = parseTimeMs(task.finishedAt) || (isAgentTaskActive(task.status) ? nowMs : start);
  return end < start ? [start, start] : [start, end];
}

/**
 * 分组主计时：首个任务启动到最后一个任务完成的真实墙钟总跨度，
 * 包含任务间隔、依赖等待与审批等待；仍有任务在跑时计到当前时刻。
 */
export function computeGroupWallClockSpan(tasks: readonly AgentTaskRecord[], nowMs = Date.now()): number {
  const starts = tasks.map((task) => parseTimeMs(task.startedAt) || parseTimeMs(task.createdAt)).filter((value) => value > 0);
  if (!starts.length) return 0;
  const start = Math.min(...starts);
  const finished = tasks.map((task) => parseTimeMs(task.finishedAt)).filter((value) => value > 0);
  const active = tasks.some((task) => isAgentTaskActive(task.status));
  const end = active || !finished.length ? nowMs : Math.max(...finished);
  return Math.max(0, end - start);
}

/**
 * 辅助指标「活跃耗时」：至少有一个 Worker 正在执行的时间区间并集，
 * 并行任务不叠加，也不替代主计时。
 */
export function computeGroupActiveSpan(tasks: readonly AgentTaskRecord[], nowMs = Date.now()): number {
  const intervals = tasks
    .map((task) => taskIntervalMs(task, nowMs))
    .filter((interval): interval is [number, number] => interval !== null)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let current: [number, number] | null = null;
  for (const interval of intervals) {
    if (!current) {
      current = [...interval] as [number, number];
      continue;
    }
    if (interval[0] <= current[1]) current[1] = Math.max(current[1], interval[1]);
    else {
      total += current[1] - current[0];
      current = [...interval] as [number, number];
    }
  }
  if (current) total += current[1] - current[0];
  return total;
}

/** 分组头文案：`3 个子 Agent · 2 完成 · 1 运行中 ｜ 59 秒`，按优先级列出等待审批、失败等状态。 */
export function resolveAgentTaskGroupHeadline(summary: AgentTaskGroupSummary, wallClockMs: number): string {
  const parts: string[] = [];
  if (summary.waitingApproval) parts.push(`${summary.waitingApproval} 等待审批`);
  if (summary.running) parts.push(`${summary.running} 运行中`);
  if (summary.completed) parts.push(`${summary.completed} 完成`);
  if (summary.queued) parts.push(`${summary.queued} 排队`);
  if (summary.failed) parts.push(`${summary.failed} 失败`);
  if (summary.cancelled) parts.push(`${summary.cancelled} 已中止`);
  if (summary.discarded && !summary.completed && !summary.running && !summary.queued) parts.push(`${summary.discarded} 已丢弃`);
  const duration = wallClockMs > 0 ? ` ｜ ${formatElapsedDuration(wallClockMs)}` : "";
  return `${summary.total} 个子 Agent${parts.length ? " · " + parts.join(" · ") : ""}${duration}`;
}

/** 单任务用量摘要：输入 / 输出 / 缓存命中 Token 与调用次数。 */
export function formatUsageSummary(usage: AgentTaskRecord["usage"]): string {
  if (!usage) return "暂无用量";
  const parts: string[] = [];
  if (typeof usage.inputTokens === "number") parts.push(`输入 ${usage.inputTokens.toLocaleString()}`);
  if (typeof usage.outputTokens === "number") parts.push(`输出 ${usage.outputTokens.toLocaleString()}`);
  if (typeof usage.cachedInputTokens === "number") parts.push(`缓存命中 ${usage.cachedInputTokens.toLocaleString()}`);
  if (typeof usage.calls === "number") parts.push(`${usage.calls} 次调用`);
  return parts.join(" · ") || "暂无用量";
}

/** 真实 Diff 中超出声明范围的文件；旧记录没有该字段时按空处理。 */
export function resolveAgentTaskOutOfScope(task: Pick<AgentTaskRecord, "outOfScopeFiles">): string[] {
  return Array.isArray(task.outOfScopeFiles) ? task.outOfScopeFiles : [];
}

/** 越界改动默认阻断采纳；只有记录被服务端清空后才允许继续。 */
export function isAgentTaskMergeBlocked(task: Pick<AgentTaskRecord, "outOfScopeFiles" | "status">): boolean {
  return resolveAgentTaskOutOfScope(task).length > 0 && task.status === "completed";
}

/** 审批记录是否属于某个子 Agent：按 Worker 工具调用标识或申请人匹配。 */
export function approvalBelongsToTask(
  approval: { callId?: string; applicants?: ReadonlyArray<{ taskId?: string }> },
  taskId: string
): boolean {
  if (typeof approval.callId === "string" && approval.callId.startsWith(`${taskId}:`)) return true;
  return Boolean(approval.applicants?.some((applicant) => applicant.taskId === taskId));
}

export interface BackgroundWorkerState {
  /** 仍在排队或运行的 Worker 数。 */
  activeCount: number;
  /** 主 Agent 已结束而 Worker 仍在运行：会话处于后台运行态。 */
  awaitingWorkers: boolean;
  /** 主 Agent 已结束且全部 Worker 到达终态：可以发起收口汇总。 */
  readyToSummarize: boolean;
}

/**
 * 以服务端任务记录推导后台 Worker 状态：`turnEnded` 表示该轮主 Agent 已结束。
 * 不依赖前端的乐观标记，终态、计数与汇总入口都以这里的任务状态为准。
 */
export function resolveBackgroundWorkerState(
  tasks: readonly AgentTaskRecord[],
  turnEnded: boolean
): BackgroundWorkerState {
  const activeCount = tasks.filter((task) => isAgentTaskActive(task.status)).length;
  return {
    activeCount,
    awaitingWorkers: turnEnded && activeCount > 0,
    readyToSummarize: turnEnded && tasks.length > 0 && activeCount === 0
  };
}

/**
 * 「停止全部」要停止的后台任务所属的轮次：带着它调用整轮停止接口，迟到的停止请求就不会波及后来启动的轮次。
 * 主 Agent 仍在生成或没有后台任务时返回 null，此时没有整轮停止入口。
 */
export function resolveBackgroundStopTurnId(tasks: readonly AgentTaskRecord[], turnEnded: boolean): string | null {
  if (!turnEnded) return null;
  return tasks.find((task) => isAgentTaskActive(task.status))?.parentTurnId ?? null;
}

/** 分组卡片第一层的展示规则；折叠状态只由用户手动选择覆盖。 */
export interface AgentTaskGroupView {
  summary: AgentTaskGroupSummary;
  /** 存在运行、等待审批或失败任务时默认展开行列表，全部落定后收起为单行摘要。 */
  expandedByDefault: boolean;
  /** 主 Agent 已结束而 Worker 仍在后台运行。 */
  awaitingWorkers: boolean;
  /** 主 Agent 提前退出且全部落定：显示「让主 Agent 汇总结果」。 */
  showSummarize: boolean;
}

export function resolveAgentTaskGroupView(
  tasks: readonly AgentTaskRecord[],
  waitingTaskIds: Iterable<string>,
  options: { turnEnded: boolean; masterExitedEarly: boolean }
): AgentTaskGroupView {
  const summary = summarizeAgentTaskGroup(tasks, waitingTaskIds);
  const background = resolveBackgroundWorkerState(tasks, options.turnEnded);
  return {
    summary,
    expandedByDefault: background.activeCount > 0 || summary.waitingApproval > 0 || summary.failed > 0,
    awaitingWorkers: background.awaitingWorkers,
    // 主 Agent 正常等待子 Agent 后再结束的轮次已经自行汇总，不提供重复的汇总入口。
    showSummarize: background.readyToSummarize && options.masterExitedEarly
  };
}
