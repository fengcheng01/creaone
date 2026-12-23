import type {
  TaskNavigationTarget,
  TaskNotificationQuietHours,
  TaskNotificationSettings
} from '../src/shared/contract.ts';
import {
  TASK_NOTIFICATION_MUTED_SESSION_LIMIT,
  TASK_NOTIFICATION_SESSION_ID_LENGTH
} from '../common/task-notifications.ts';

export type TaskReminderOutcome = 'completed' | 'failed';
export interface TaskReminderRecord extends TaskNavigationTarget {
  key: string;
  outcome: TaskReminderOutcome;
}
export interface TaskNotificationContent {
  title: string;
  body: string;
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

function normalizeMutedSessionIds(value: unknown): string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > TASK_NOTIFICATION_MUTED_SESSION_LIMIT) return undefined;
  const muted = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !item || item.length > TASK_NOTIFICATION_SESSION_ID_LENGTH) return undefined;
    muted.add(item);
  }
  return [...muted];
}

/** 校验成功、失败、勿扰时段与会话静音偏好，旧版设置字段仍然兼容。 */
export function normalizeTaskNotificationSettings(value: unknown): TaskNotificationSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.completed !== 'boolean' || typeof record.failed !== 'boolean') return undefined;
  const quietHours = record.quietHours === undefined
    ? undefined
    : normalizeQuietHours(record.quietHours);
  if (record.quietHours !== undefined && !quietHours) return undefined;
  const mutedSessionIds = normalizeMutedSessionIds(record.mutedSessionIds);
  if (!mutedSessionIds) return undefined;
  return {
    completed: record.completed,
    failed: record.failed,
    ...(quietHours ? { quietHours } : {}),
    ...(record.mutedSessionIds === undefined ? {} : { mutedSessionIds }),
  };
}

function outcomeEnabled(outcome: TaskReminderOutcome, settings: TaskNotificationSettings) {
  return outcome === 'failed' ? settings.failed : settings.completed;
}

function sessionMuted(sessionId: string, settings: TaskNotificationSettings) {
  return settings.mutedSessionIds?.includes(sessionId) ?? false;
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
    if (!background || !outcomeEnabled(record.outcome, settings) ||
        isTaskNotificationQuiet(settings, now) || sessionMuted(record.sessionId, settings)) return;
    this.unseen.set(record.key, {
      key: record.key,
      outcome: record.outcome,
      sessionId: record.sessionId,
      ...(record.projectTaskId ? { projectTaskId: record.projectTaskId } : {}),
      ...(record.botId ? { botId: record.botId } : {}),
      ...(record.workflowId ? { workflowId: record.workflowId } : {}),
      ...(record.approvalId ? { approvalId: record.approvalId } : {}),
    });
  }

  /** 用户回到工作台时丢弃尚未展示的后台结果。 */
  markActive() {
    this.unseen.clear();
  }

  /** 关闭提醒、进入勿扰时段或静音会话后，丢弃不再应发送的待提醒结果。 */
  retainEnabled(settings: TaskNotificationSettings, now: Date = new Date()) {
    const quiet = isTaskNotificationQuiet(settings, now);
    for (const [key, entry] of this.unseen) {
      if (quiet || !outcomeEnabled(entry.outcome, settings) || sessionMuted(entry.sessionId, settings)) {
        this.unseen.delete(key);
      }
    }
  }

  shouldNotify(background: boolean, settings: TaskNotificationSettings, now: Date = new Date()) {
    if (!background || this.unseen.size === 0 || isTaskNotificationQuiet(settings, now)) return false;
    for (const entry of this.unseen.values()) {
      if (outcomeEnabled(entry.outcome, settings) && !sessionMuted(entry.sessionId, settings)) return true;
    }
    return false;
  }

  notificationContent(): TaskNotificationContent {
    let failed = 0;
    for (const entry of this.unseen.values()) {
      if (entry.outcome === 'failed') failed += 1;
    }
    const completed = this.unseen.size - failed;
    if (failed && completed) {
      return {
        title: 'CreaOne · 后台任务已结束',
        body: `${completed} 个任务已完成，${failed} 个任务执行失败。点击查看详情。`,
      };
    }
    if (failed) {
      return {
        title: 'CreaOne · 任务执行失败',
        body: failed === 1 ? '后台任务执行失败，点击查看原因。' : `${failed} 个后台任务执行失败，点击查看原因。`,
      };
    }
    return {
      title: 'CreaOne · 任务已完成',
      body: completed === 1 ? '后台任务已完成，点击查看结果。' : `${completed} 个后台任务已完成，点击查看结果。`,
    };
  }

  notificationBody() {
    return this.notificationContent().body;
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
        ...(entry.projectTaskId ? { projectTaskId: entry.projectTaskId } : {}),
        ...(entry.botId ? { botId: entry.botId } : {}),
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
