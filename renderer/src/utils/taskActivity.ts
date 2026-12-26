import {
  TASK_HISTORY_PAGE_SIZE, taskHistoryCsv, taskHistorySearchTerms, taskIssueLabels
} from "../../../common/task-history.ts";
import type {
  MessageQueue, SessionActivity, TaskHistory, TaskHistoryIssue, TaskHistoryRange, TaskHistoryRecord, TaskHistoryStatus
} from "../types/contract";

export type TaskHistoryLoadState = "idle" | "loading" | "ready" | "error" | "timeout";

/** 判断已加载的历史快照是否与当前界面筛选条件完全一致。 */
export function taskHistoryMatchesFilters(
  history: TaskHistory | null,
  range: TaskHistoryRange,
  query: string,
  status: TaskHistoryStatus | "all",
  issue: TaskHistoryIssue | "all"
): history is TaskHistory {
  return Boolean(
    history && history.range === range && history.query === query
    && history.status === status && history.issue === issue
  );
}

/** 识别调用方主动取消产生的错误，便于与真实失败或超时区分。 */
export function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "name" in error && (error as { name?: unknown }).name === "AbortError");
}

/** 将历史请求错误映射为明确的超时或失败状态及中文说明。 */
export function classifyTaskHistoryError(error: unknown): { state: "timeout" | "error"; message: string } {
  const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
  const status = error && typeof error === "object" && "status" in error ? (error as { status?: unknown }).status : undefined;
  const name = error && typeof error === "object" && "name" in error ? (error as { name?: unknown }).name : undefined;
  const rawMessage = error instanceof Error ? error.message.trim() : "";
  const timedOut = code === 50401 || status === 408 || name === "TimeoutError" || /超时|timeout/iu.test(rawMessage);
  if (timedOut) {
    return {
      state: "timeout",
      message: rawMessage || "读取任务历史超时，请检查本地运行状态后重试"
    };
  }
  return {
    state: "error",
    message: rawMessage || "暂时无法读取任务历史，请稍后重试"
  };
}

/** 决定历史状态筛选项的计数呈现方式：未知数量绝不渲染为 0。 */
export function taskHistoryFilterCountState(
  matchingHistory: TaskHistory | null,
  loadState: TaskHistoryLoadState,
  online: boolean
): "loading" | "unavailable" | "ready" {
  if (matchingHistory) return "ready";
  if (!online || loadState === "error" || loadState === "timeout") return "unavailable";
  return "loading";
}

export const TASK_ACTIVITY_POLL_MS = 3000;
export const TASK_ACTIVITY_FALLBACK_POLL_MS = 15000;

/** 任务中心打开时保持实时刷新；桌面端关闭面板后由事件补全，网页端降频兜底。 */
export function taskActivityPollInterval(panelOpen: boolean, hasEventChannel: boolean): number | null {
  if (panelOpen) return TASK_ACTIVITY_POLL_MS;
  return hasEventChannel ? null : TASK_ACTIVITY_FALLBACK_POLL_MS;
}

export const issueLabels = taskIssueLabels;
export { taskHistoryCsv };

export const taskStatusLabels: Record<SessionActivity["status"], string> = {
  pending: "待确认", running: "运行中", paused: "已暂停", interrupted: "已中断",
  failed: "失败", completed: "已完成", cancelled: "已取消"
};

/** 每个会话只占一项，优先定位需要用户决定的操作。 */
export function taskActionLabel(row: Pick<SessionActivity, "status" | "recoveryCount">) {
  if (row.status === "pending") return "去确认";
  if (row.recoveryCount) return "去核对";
  if (row.status === "interrupted") return "查看中断";
  if (row.status === "failed") return "查看原因";
  return null;
}

type TaskActivitySearchRow = SessionActivity & {
  session: { title: string; workspaceName: string };
};

function taskSearchTerms(query: string) {
  return taskHistorySearchTerms(query);
}

function taskSearchMatches(terms: readonly string[], values: ReadonlyArray<string | undefined>) {
  const text = values.filter(Boolean).join("\n").normalize("NFKC").toLowerCase();
  return terms.every(term => text.includes(term));
}

/** 任务中心的会话搜索，多个关键词需要同时命中。 */
export function filterTaskActivities(query: string, rows: readonly TaskActivitySearchRow[]) {
  const terms = taskSearchTerms(query);
  if (!terms.length) return rows;
  return rows.filter(row => taskSearchMatches(terms, [
    row.session.title,
    row.session.workspaceName,
    row.workflowId,
    row.queuePausedReason,
    row.issue ? issueLabels[row.issue] : undefined
  ]));
}

/** 历史任务还会匹配需求摘要，便于从已结束内容中定位原任务。 */
export function filterTaskHistory(query: string, rows: readonly TaskHistoryRecord[]) {
  const terms = taskSearchTerms(query);
  if (!terms.length) return rows;
  return rows.filter(row => taskSearchMatches(terms, [
    row.sessionTitle,
    row.workspaceName,
    row.promptExcerpt,
    row.workflowId,
    row.issue ? issueLabels[row.issue] : undefined
  ]));
}

/** 状态筛选用于列表和搜索计数，避免搜索框沿用筛选前的命中数。 */
export function filterTaskByStatus<T extends { status: SessionActivity["status"] }>(
  rows: readonly T[],
  status: SessionActivity["status"] | "all"
): readonly T[] {
  return status === "all" ? rows : rows.filter(row => row.status === status);
}

export function taskHistoryExportName(range: TaskHistoryRange, generatedAt: string) {
  const timestamp = Date.parse(generatedAt);
  const date = Number.isFinite(timestamp) ? new Date(timestamp) : new Date();
  const stamp = date.toISOString().slice(0, 16).replace(/[-:T]/gu, "").slice(0, 12);
  return `creaone-task-history-${range}-${stamp}.csv`;
}

/** 通过 Blob 下载当前筛选结果，不写入工作区或项目目录。 */
export function triggerCsvDownload(filename: string, csv: string): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") return false;
  const safeName = filename.trim() || `creaone-task-history-${Date.now()}.csv`;
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = safeName.endsWith(".csv") ? safeName : `${safeName}.csv`;
  link.style.display = "none";
  document.body.appendChild(link);
  try {
    link.click();
    return true;
  } finally {
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }
}

function sortTaskHistory(records: readonly TaskHistoryRecord[]) {
  return [...records].sort((left, right) => {
    const leftAt = Date.parse(left.updatedAt);
    const rightAt = Date.parse(right.updatedAt);
    const byTime = (Number.isFinite(rightAt) ? rightAt : 0) - (Number.isFinite(leftAt) ? leftAt : 0);
    if (byTime) return byTime;
    return left.id === right.id ? 0 : left.id < right.id ? 1 : -1;
  });
}

function sameTaskHistoryView(left: TaskHistory, right: TaskHistory) {
  return left.range === right.range && left.query === right.query
    && left.status === right.status && left.issue === right.issue;
}

function taskHistoryTotal(history: TaskHistory) {
  return history.status === "all" ? history.counts.all : history.counts[history.status];
}

/** 去重合并后已经覆盖当前筛选总数时，结束分页并丢弃遗留游标。 */
function completeTaskHistory(history: TaskHistory): TaskHistory {
  if (!history.truncated && !history.nextBefore) return history;
  if (history.records.length < taskHistoryTotal(history)) return history;
  const complete: TaskHistory = { ...history, truncated: false };
  delete complete.nextBefore;
  return complete;
}

/** 按服务端查询边界与会话集合清理已缓存的历史记录。 */
export function filterTaskHistoryRecords(
  records: readonly TaskHistoryRecord[],
  from: string,
  generatedAt: string,
  sessionIds?: ReadonlySet<string>
): TaskHistoryRecord[] {
  const lower = Date.parse(from);
  const upper = Date.parse(generatedAt);
  if (!Number.isFinite(lower) || !Number.isFinite(upper)) return sessionIds
    ? records.filter(record => sessionIds.has(record.sessionId))
    : [...records];
  return records.filter(record => {
    const updatedAt = Date.parse(record.updatedAt);
    return Number.isFinite(updatedAt) && updatedAt >= lower && updatedAt <= upper
      && (!sessionIds || sessionIds.has(record.sessionId));
  });
}

/** 把下一页更早的历史追加到当前列表，保留当前范围的统计时间锚点。 */
export function appendTaskHistoryPage(
  current: TaskHistory,
  page: TaskHistory,
  sessionIds?: ReadonlySet<string>
): TaskHistory {
  if (!sameTaskHistoryView(current, page)) return page;
  const currentRecords = filterTaskHistoryRecords(
    current.records, current.from, current.generatedAt, sessionIds
  );
  const seen = new Set(currentRecords.map(record => record.id));
  const pageRecords = filterTaskHistoryRecords(
    page.records, current.from, current.generatedAt, sessionIds
  );
  const records = [
    ...currentRecords,
    ...pageRecords.filter(record => !seen.has(record.id))
  ];
  const next: TaskHistory = {
    range: current.range,
    from: current.from,
    generatedAt: current.generatedAt,
    query: current.query,
    status: current.status,
    issue: current.issue,
    counts: page.counts,
    summary: current.summary,
    trend: current.trend,
    truncated: page.truncated,
    records
  };
  if (page.nextBefore) next.nextBefore = page.nextBefore;
  return completeTaskHistory(next);
}

/**
 * 后台刷新第一页时保留仍有效的旧记录。
 * 完整结果直接替换；仍需分页且页面没有重叠时回到最新一页。
 */
export function reconcileTaskHistory(
  current: TaskHistory | null,
  newest: TaskHistory,
  sessionIds?: ReadonlySet<string>
): TaskHistory {
  if (!current || !sameTaskHistoryView(current, newest) || !newest.truncated
    || current.records.length <= TASK_HISTORY_PAGE_SIZE) {
    return completeTaskHistory(newest);
  }
  const newestIds = new Set(newest.records.map(record => record.id));
  const currentRecords = filterTaskHistoryRecords(
    current.records, newest.from, newest.generatedAt, sessionIds
  );
  if (!currentRecords.some(record => newestIds.has(record.id))) return completeTaskHistory(newest);
  const older = currentRecords.filter(record => !newestIds.has(record.id));
  const records = sortTaskHistory([...newest.records, ...older]);
  const next: TaskHistory = {
    range: newest.range,
    from: newest.from,
    generatedAt: newest.generatedAt,
    query: newest.query,
    status: newest.status,
    issue: newest.issue,
    counts: newest.counts,
    summary: newest.summary,
    trend: newest.trend,
    truncated: true,
    records
  };
  if (records.length >= taskHistoryTotal(next)) return completeTaskHistory(next);
  const nextBefore = current.nextBefore ?? newest.nextBefore;
  if (nextBefore) next.nextBefore = nextBefore;
  return next;
}

export function summarizeActivity(rows: readonly SessionActivity[]) {
  const elapsed: number[] = [];
  let calls = 0, tokens = 0, partial = false, measured = 0;
  for (const { usage, status } of rows) {
    if (!usage) continue;
    measured++;
    calls += usage.calls;
    tokens += usage.inputTokens + usage.outputTokens;
    if (usage.partialCalls) partial = true;
    if (status === "completed" && Number.isFinite(usage.elapsedMs)) elapsed.push(usage.elapsedMs);
  }
  elapsed.sort((a, b) => a - b);
  const mid = Math.floor(elapsed.length / 2);
  const median = elapsed.length ? (elapsed[mid] + elapsed[Math.floor((elapsed.length - 1) / 2)]) / 2 : null;
  return { calls, tokens, partial, measured, median, completed: elapsed.length };
}

export function queueActivitySummary(row: SessionActivity) {
  if (!row.queueCount) return null;
  const workflows = Math.max(0, Math.min(row.queueCount, row.queueWorkflowCount ?? 0));
  const messages = row.queueCount - workflows;
  const composition = [
    workflows ? `${workflows} 个编排` : "",
    messages ? `${messages} 条消息` : ""
  ].filter(Boolean).join(" · ");
  const workflowActive = row.workflowStatus === "planning"
    || row.workflowStatus === "awaiting_approval"
    || row.workflowStatus === "implementing"
    || row.workflowStatus === "reviewing"
    || row.workflowStatus === "fixing";
  const waitingReason = !row.queuePaused && row.status === "pending"
    ? row.approvalIds.length
      ? `等待处理 ${row.approvalIds.length} 项审批后开始`
      : "等待处理审批后开始"
    : !row.queuePaused && row.status === "running"
      ? row.activeWorkers
        ? `${workflowActive ? "等待当前编排的" : "等待"} ${row.activeWorkers} 个协同任务结束`
        : workflowActive
          ? "等待当前编排结束后开始"
          : "等待当前轮结束后开始"
      : !row.queuePaused && row.status === "interrupted" && row.recoveryCount
        ? "等待核对当前写入后开始"
        : !row.queuePaused
          ? "等待可用执行时机"
          : "";
  return {
    label: `${row.queueCount} 条${row.queuePaused ? "已暂停" : "待发送"}`,
    composition,
    reason: row.queuePaused ? (row.queuePausedReason?.trim() || "") : waitingReason
  };
}

export function queueActivityPatch(queue: MessageQueue): Pick<SessionActivity,
  "queueCount" | "queueRevision" | "queuePaused" | "queuePausedReason" | "queueWorkflowCount"> {
  return {
    queueCount: queue.items.length,
    queueRevision: queue.revision,
    queuePaused: Boolean(queue.paused),
    queuePausedReason: queue.paused ?? undefined,
    queueWorkflowCount: queue.items.filter(item => item.kind === "workflow").length
  };
}

export function queueActionMeta(row: SessionActivity, busy = false) {
  if (!row.queueCount) return null;
  if (row.queuePaused) {
    const approvalBlocked = row.status === "pending" || row.approvalIds.length > 0;
    const instructionBlocked = row.queuePausedReason?.includes("本轮补充未送达") ?? false;
    return {
      op: "resume" as const,
      label: "继续队列",
      disabled: busy || approvalBlocked || instructionBlocked || row.queueRevision === undefined,
      title: approvalBlocked ? "请先处理待确认操作"
        : instructionBlocked ? "请先在会话中转为排队或撤回"
          : row.queuePausedReason?.trim() || "继续执行该会话的待发队列"
    };
  }
  return {
    op: "pause" as const,
    label: "暂停队列",
    disabled: busy || row.queueRevision === undefined,
    title: busy ? "正在更新队列" : "暂停该会话的后续待发项"
  };
}
