import { activeWorkflowStatuses } from '../shared/contract.ts';
import type { StreamEvents, WorkflowRunStatus } from '../shared/contract.ts';

export interface TaskResultSignal {
  key: string;
  outcome: 'completed' | 'failed';
  sessionId: string;
  workflowId?: string;
}

const activeWorkflow = new Set<WorkflowRunStatus>(activeWorkflowStatuses);
const maxFinishedTurns = 512;

/** 从运行时事件中提取真正结束的后台任务，避免把中间阶段、重复终态和主动停止当成完成。 */
export class TaskResultTracker {
  private readonly finishedTurns = new Set<string>();
  private readonly activeWorkflows = new Map<string, number>();
  private workflowSequence = 0;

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
      return { key: 'turn:' + event.turnId, outcome: event.stepLimitReached ? 'failed' : 'completed',
        sessionId: event.sessionId };
    }
    if (type === 'turn_error') {
      const event = data as StreamEvents['turn_error'];
      if (event.recoverable || this.finishedTurns.has(event.turnId)) return undefined;
      this.rememberFinishedTurn(event.turnId);
      return { key: 'turn:' + event.turnId, outcome: 'failed', sessionId: event.sessionId };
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
