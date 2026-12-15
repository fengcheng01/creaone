import type {
  TaskNavigationTarget,
  TaskNotificationQuietHours,
  TaskNotificationSettings
} from '../src/shared/contract.ts';

export type TaskReminderOutcome = 'completed' | 'failed';
export interface TaskReminderRecord extends TaskNavigationTarget {
  key: string;
  outcome: TaskReminderOutcome;
}

function normalizeClock(value: unknown) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value) ? value : undefined;
}

function normalizeQuietHours(value: unknown): TaskNotificationQuietHours | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.enabled !== 'boolean') return undefined;
  const start = normalizeClock(record.start);
  const end = normalizeClock(record.end);
  if (!start || !end) return undefined;
  return { enabled: record.enabled, start, end };
}

/** 校验界面传入的成功、失败与勿扰时段偏好，旧版两项设置仍然兼容。 */
export function normalizeTaskNotificationSettings(value: unknown): TaskNotificationSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.completed !== 'boolean' || typeof record.failed !== 'boolean') return undefined;
  if (record.quietHours === undefined) return { completed: record.completed, failed: record.failed };
  const quietHours = normalizeQuietHours(record.quietHours);
  if (!quietHours) return undefined;
  return { completed: record.completed, failed: record.failed, quietHours };
}

function outcomeEnabled(outcome: TaskReminderOutcome, settings: TaskNotificationSettings) {
  return outcome === 'failed' ? settings.failed : settings.completed;
}

function clockMinutes(value: string) {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

/** 按主进程本地时间判断是否处于任务结果勿扰时段，开始与结束相同视为未生效。 */
export function isTaskNotificationQuiet(
  settings: TaskNotificationSettings,
  now: Date = new Date(),
) {
  const quietHours = settings.quietHours;
  if (!quietHours?.enabled) return false;
  const start = clockMinutes(quietHours.start);
  const end = clockMinutes(quietHours.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false;
  const current = now.getHours() * 60 + now.getMinutes();
  return start < end
    ? current >= start && current < end
    : current >= start || current < end;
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

  record(
    record: TaskReminderRecord,
    background: boolean,
    settings: TaskNotificationSettings,
    now: Date = new Date(),
  ) {
    if (this.seen.has(record.key) || this.unseen.has(record.key)) return;
    this.remember(record.key);
    if (!background || !outcomeEnabled(record.outcome, settings) || isTaskNotificationQuiet(settings, now)) return;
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

  /** 关闭提醒或进入勿扰时段后，丢弃不再应发送的待提醒结果。 */
  retainEnabled(settings: TaskNotificationSettings, now: Date = new Date()) {
    const quiet = isTaskNotificationQuiet(settings, now);
    for (const [key, entry] of this.unseen) {
      if (quiet || !outcomeEnabled(entry.outcome, settings)) this.unseen.delete(key);
    }
  }

  shouldNotify(background: boolean, settings: TaskNotificationSettings, now: Date = new Date()) {
    if (!background || this.unseen.size === 0 || isTaskNotificationQuiet(settings, now)) return false;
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
