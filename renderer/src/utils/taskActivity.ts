import type { SessionActivity } from "../../../src/shared/contract.ts";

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
