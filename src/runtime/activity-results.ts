import { activeWorkflowStatuses } from '../shared/contract.ts';
import type { StreamEvents, WorkflowRunStatus } from '../shared/contract.ts';

export interface TaskResultSignal {
  key: string;
  outcome: 'completed' | 'failed';
  sessionId: string;
  workflowId?: string;
  projectTaskId?: string;
  botId?: string;
}

const activeWorkflow = new Set<WorkflowRunStatus>(activeWorkflowStatuses);
const maxFinishedTurns = 512;

/** 每个父轮次的后台 Worker 的落定情况；全部落定且主轮已结束后移除。 */
interface TurnWorkers {
  /** 尚未落定的任务号。 */
  pending: Set<string>;
  /** 本轮已有 Worker 失败。 */
  failed: boolean;
  /** 主 Agent 已结束而在等 Worker：最后一个 Worker 落定时要发出的轮次结果。 */
  deferred?: TaskResultSignal;
  /** 用户已停止整个会话：本轮 Worker 随后落定不汇总，也不产生结果信号。 */
  stopped?: boolean;
}

/**
 * 从运行时事件中提取真正结束的后台任务，避免把中间阶段、重复终态和主动停止当成完成。
 * 主 Agent 提前退出而后台 Worker 仍在运行时，轮次结果先挂起，等本轮 Worker 全部落定后再汇总：
 * 主 Agent 没能等到 Worker 就退出，因此主 Agent 失败或本轮任一 Worker 失败都按失败，其余按主 Agent 的结果；
 * 主 Agent 自己等到 Worker 落定后才结束的轮次仍以主 Agent 的结果为准。每个轮次只产生一次结果信号。
 */
export class TaskResultTracker {
  private readonly finishedTurns = new Set<string>();
  private readonly activeWorkflows = new Map<string, number>();
  private readonly turnWorkers = new Map<string, TurnWorkers>();
  private workflowSequence = 0;

  private turnKey(sessionId: string, turnId: string) {
    return sessionId + '/' + turnId;
  }

  /**
   * 用户停止整个会话：撤销这个会话所有等待汇总的轮次结果。被取消的 Worker 随后落定时不产生结果信号，
   * 与主动停止的轮次一样不提醒；只取消单个 Worker 不走这里，其余 Worker 落定后照常汇总。
   */
  stopSession(sessionId: string) {
    const prefix = sessionId + '/';
    for (const [key, workers] of this.turnWorkers) {
      if (!key.startsWith(prefix)) continue;
      workers.stopped = true;
      workers.deferred = undefined;
    }
  }

  /** 主轮结束：本轮仍有未落定的 Worker 时先挂起，最后一个 Worker 落定时再汇总。 */
  private settleTurn(
    sessionId: string,
    turnId: string,
    outcome: 'completed' | 'failed',
    awaitingWorkers: boolean,
  ): TaskResultSignal | undefined {
    const key = this.turnKey(sessionId, turnId);
    const signal: TaskResultSignal = { key: 'turn:' + turnId, outcome, sessionId };
    const workers = this.turnWorkers.get(key);
    if (!workers?.pending.size) {
      this.turnWorkers.delete(key);
      return awaitingWorkers && workers?.failed ? { ...signal, outcome: 'failed' } : signal;
    }
    // 用户已停止：本轮不再汇总，等 Worker 落定后静默清理。
    if (workers.stopped) return undefined;
    workers.deferred = signal;
    workers.failed ||= outcome === 'failed';
    return undefined;
  }

  /** Worker 落定：本轮 Worker 全部落定后清理记录；轮次已在等待汇总时在此汇总一次。 */
  private settleWorker(sessionId: string, turnId: string, taskId: string, status: string): TaskResultSignal | undefined {
    const key = this.turnKey(sessionId, turnId);
    const workers = this.turnWorkers.get(key);
    if (!workers?.pending.delete(taskId)) return undefined;
    workers.failed ||= status === 'failed';
    if (workers.pending.size) return undefined;
    if (workers.deferred) {
      this.turnWorkers.delete(key);
      return workers.failed ? { ...workers.deferred, outcome: 'failed' } : workers.deferred;
    }
    // 主轮终态在异步落盘后才发布。Worker 可能恰好在这段窗口内全部落定，
    // 此时必须保留失败结果，供随后带有 awaitingWorkers 标记的主轮终态汇总。
    if (workers.stopped) this.turnWorkers.delete(key);
    return undefined;
  }

  private rememberFinishedTurn(turnId: string) {
    this.finishedTurns.add(turnId);
    if (this.finishedTurns.size <= maxFinishedTurns) return;
    const oldest = this.finishedTurns.values().next().value;
    if (oldest !== undefined) this.finishedTurns.delete(oldest);
  }

  accept(type: keyof StreamEvents, data: StreamEvents[keyof StreamEvents]): TaskResultSignal | undefined {
    if (type === 'turn_completed') {
      const event = data as StreamEvents['turn_completed'];
      if (this.finishedTurns.has(event.turnId)) return undefined;
      this.rememberFinishedTurn(event.turnId);
      if (event.finishReason === 'aborted') return undefined;
      return this.settleTurn(
        event.sessionId,
        event.turnId,
        event.stepLimitReached ? 'failed' : 'completed',
        event.awaitingWorkers === true,
      );
    }
    if (type === 'turn_error') {
      const event = data as StreamEvents['turn_error'];
      if (event.recoverable || this.finishedTurns.has(event.turnId)) return undefined;
      this.rememberFinishedTurn(event.turnId);
      return this.settleTurn(event.sessionId, event.turnId, 'failed', false);
    }
    if (type === 'task_dispatched') {
      const event = data as StreamEvents['task_dispatched'];
      const key = this.turnKey(event.sessionId, event.turnId);
      // 轮次已在等待汇总时迟到的派单同样计入，避免汇总后又冒出仍在运行的 Worker。
      let workers = this.turnWorkers.get(key);
      if (!workers) this.turnWorkers.set(key, workers = { pending: new Set(), failed: false });
      workers.pending.add(event.task.id);
      return undefined;
    }
    if (type === 'task_completed') {
      const event = data as StreamEvents['task_completed'];
      return this.settleWorker(event.sessionId, event.turnId, event.task.id, event.task.status);
    }
    if (type !== 'workflow_updated') return undefined;
    const { run } = data as StreamEvents['workflow_updated'];
    if (activeWorkflow.has(run.status)) {
      if (!this.activeWorkflows.has(run.id)) this.activeWorkflows.set(run.id, ++this.workflowSequence);
      return undefined;
    }
    const attempt = this.activeWorkflows.get(run.id);
    this.activeWorkflows.delete(run.id);
    if (attempt === undefined) return undefined;
    const key = 'workflow:' + run.id + ':' + attempt;
    if (run.status === 'completed') return { key, outcome: 'completed', sessionId: run.sessionId, workflowId: run.id };
    if (run.status === 'failed' || run.status === 'halted') {
      return { key, outcome: 'failed', sessionId: run.sessionId, workflowId: run.id };
    }
    return undefined;
  }
}
