import type { TaskNavigationTarget } from '../src/shared/contract.ts';

function id(value: unknown) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
}

/** 校验主进程或 IPC 传入的导航目标，只保留会话、编排和审批标识。 */
export function normalizeTaskNavigationTarget(value: unknown): TaskNavigationTarget | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const sessionId = id(record.sessionId);
  if (!sessionId) return undefined;
  const workflowId = record.workflowId === undefined ? undefined : id(record.workflowId);
  if (record.workflowId !== undefined && !workflowId) return undefined;
  const approvalId = record.approvalId === undefined ? undefined : id(record.approvalId);
  if (record.approvalId !== undefined && !approvalId) return undefined;
  const dagRunId = record.dagRunId === undefined ? undefined : id(record.dagRunId);
  if (record.dagRunId !== undefined && !dagRunId) return undefined;
  const dagNodeId = record.dagNodeId === undefined ? undefined : id(record.dagNodeId);
  if (record.dagNodeId !== undefined && !dagNodeId) return undefined;
  const projectTaskId = record.projectTaskId === undefined ? undefined : id(record.projectTaskId);
  if (record.projectTaskId !== undefined && !projectTaskId) return undefined;
  const botId = record.botId === undefined ? undefined : id(record.botId);
  if (record.botId !== undefined && !botId) return undefined;
  return {
    sessionId,
    ...(projectTaskId ? { projectTaskId } : {}),
    ...(botId ? { botId } : {}),
    ...(workflowId ? { workflowId } : {}),
    ...(approvalId ? { approvalId } : {}),
    ...(dagRunId ? { dagRunId } : {}),
    ...(dagNodeId ? { dagNodeId } : {}),
  };
}

/** 窗口销毁或页面尚未加载完成时保留最近一次通知目标，加载后再交给渲染层。 */
export class TaskNavigationState {
  private pending: TaskNavigationTarget | undefined;

  request(value: unknown) {
    const target = normalizeTaskNavigationTarget(value);
    if (target) this.pending = target;
  }

  take(ready: boolean) {
    if (!ready || !this.pending) return undefined;
    const target = this.pending;
    this.pending = undefined;
    return target;
  }

  clear() {
    this.pending = undefined;
  }

  get hasPending() {
    return this.pending !== undefined;
  }
}
