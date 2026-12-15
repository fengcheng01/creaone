import type { TaskNavigationTarget, TaskNotificationSettings } from '../src/shared/contract.ts';

export type TaskReminderOutcome = 'completed' | 'failed';
export interface TaskReminderRecord extends TaskNavigationTarget {
  key: string;
  outcome: TaskReminderOutcome;
}

/** 校验界面传入的成功与失败通知偏好，缺失字段或非布尔值都视为无效。 */
export function normalizeTaskNotificationSettings(value: unknown): TaskNotificationSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.completed !== 'boolean' || typeof record.failed !== 'boolean') return undefined;
  return { completed: record.completed, failed: record.failed };
}

function outcomeEnabled(outcome: TaskReminderOutcome, settings: TaskNotificationSettings) {
  return outcome === 'failed' ? settings.failed : settings.completed;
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

  record(record: TaskReminderRecord, background: boolean, settings: TaskNotificationSettings) {
    if (this.seen.has(record.key) || this.unseen.has(record.key)) return;
    this.remember(record.key);
    if (!background || !outcomeEnabled(record.outcome, settings)) return;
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

  /** 关闭某一类提醒后，丢弃尚未发送的同类结果，不影响仍启用的另一类。 */
  retainEnabled(settings: TaskNotificationSettings) {
    for (const [key, entry] of this.unseen) {
      if (!outcomeEnabled(entry.outcome, settings)) this.unseen.delete(key);
    }
  }

  shouldNotify(background: boolean, settings: TaskNotificationSettings) {
    if (!background || this.unseen.size === 0) return false;
    for (const entry of this.unseen.values()) {
      if (outcomeEnabled(entry.outcome, settings)) return true;
    }
    return false;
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
