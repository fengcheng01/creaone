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
