import type { MessageQueue, SessionActivity, TaskHistoryRecord } from "../../../src/shared/contract.ts";

export const TASK_ACTIVITY_POLL_MS = 3000;
export const TASK_ACTIVITY_FALLBACK_POLL_MS = 15000;

/** 任务中心打开时保持实时刷新；桌面端关闭面板后由事件补全，网页端降频兜底。 */
export function taskActivityPollInterval(panelOpen: boolean, hasEventChannel: boolean): number | null {
  if (panelOpen) return TASK_ACTIVITY_POLL_MS;
  return hasEventChannel ? null : TASK_ACTIVITY_FALLBACK_POLL_MS;
}

export const issueLabels: Record<NonNullable<SessionActivity["issue"]>, string> = {
  interrupted: "运行中断", writes: "写入待核对", steps: "达到步数上限", access: "权限或认证",
  timeout: "请求超时", network: "网络连接", quota: "额度或限流", context: "上下文限制",
  workflow: "编排异常", execution: "执行异常"
};

type TaskActivitySearchRow = SessionActivity & {
  session: { title: string; workspaceName: string };
};

function taskSearchTerms(query: string) {
  return query.normalize("NFKC").toLowerCase().split(/\s+/u).filter(Boolean);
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

export function taskBudgets({ usage, status }: SessionActivity) {
  if (!usage || (status !== "running" && status !== "pending")) return [];
  return [
    { name: "时间预算", used: usage.elapsedMs, limit: usage.timeLimitMs },
    { name: "Token 预算", used: usage.inputTokens + usage.outputTokens, limit: usage.tokenLimit }
  ].filter(item => item.limit > 0).map(item => ({
    ...item, percent: Math.floor(item.used / item.limit * 100)
  }));
}

export function queueActivitySummary(row: SessionActivity) {
  if (!row.queueCount) return null;
  const workflows = Math.max(0, Math.min(row.queueCount, row.queueWorkflowCount ?? 0));
  const messages = row.queueCount - workflows;
  const composition = [
    workflows ? `${workflows} 个编排` : "",
    messages ? `${messages} 条消息` : ""
  ].filter(Boolean).join(" · ");
  return {
    label: `${row.queueCount} 条${row.queuePaused ? "已暂停" : "待发送"}`,
    composition,
    reason: row.queuePaused ? (row.queuePausedReason?.trim() || "") : ""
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
