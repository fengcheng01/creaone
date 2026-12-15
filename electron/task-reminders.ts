import type { TaskNavigationTarget } from '../src/shared/contract.ts';

export type TaskReminderOutcome = 'completed' | 'failed';
export interface TaskReminderRecord extends TaskNavigationTarget {
  key: string;
  outcome: TaskReminderOutcome;
}

/** 后台结果只保留尚未展示的结束事件，避免重复事件、重复投递和回到工作台后的误提醒。 */
export class TaskReminderState {
  private readonly seen = new Set<string>();
  private readonly unseen = new Map<string, TaskReminderRecord>();

  private remember(key: string) {
    this.seen.add(key);
    if (this.seen.size <= 256) return;
    const oldest = this.seen.values().next().value;
    if (oldest !== undefined) this.seen.delete(oldest);
  }

  record(record: TaskReminderRecord, background: boolean, enabled: boolean) {
    if (this.seen.has(record.key) || this.unseen.has(record.key)) return;
    this.remember(record.key);
    if (!background || !enabled) return;
    this.unseen.set(record.key, {
      key: record.key,
      outcome: record.outcome,
      sessionId: record.sessionId,
      ...(record.workflowId ? { workflowId: record.workflowId } : {}),
      ...(record.approvalId ? { approvalId: record.approvalId } : {}),
    });
  }

  /** 用户回到工作台时丢弃尚未展示的后台结果。 */
  markActive() {
    this.unseen.clear();
  }

  shouldNotify(background: boolean, enabled: boolean) {
    return background && enabled && this.unseen.size > 0;
  }

  notificationBody() {
    let failed = 0;
    for (const entry of this.unseen.values()) {
      if (entry.outcome === 'failed') failed += 1;
    }
    const completed = this.unseen.size - failed;
    if (failed && completed) return '后台任务有完成和失败，请打开任务中心查看。';
    if (failed) return '后台任务执行失败，请打开任务中心查看。';
    return '后台任务已完成，请打开任务中心查看。';
  }

  acknowledge() {
    this.unseen.clear();
  }

  /** 合并通知优先跳到最近一次失败任务，其次跳到最近一次结束任务。 */
  notificationTarget(): TaskNavigationTarget | undefined {
    let latest: TaskNavigationTarget | undefined;
    let latestFailed: TaskNavigationTarget | undefined;
    for (const entry of this.unseen.values()) {
      const target: TaskNavigationTarget = {
        sessionId: entry.sessionId,
        ...(entry.workflowId ? { workflowId: entry.workflowId } : {}),
        ...(entry.approvalId ? { approvalId: entry.approvalId } : {}),
      };
      latest = target;
      if (entry.outcome === 'failed') latestFailed = target;
    }
    return latestFailed ?? latest;
  }

  get unseenCount() {
    return this.unseen.size;
  }
}
