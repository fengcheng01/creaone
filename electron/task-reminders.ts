export type TaskReminderOutcome = 'completed' | 'failed';

/** 后台结果只保留尚未展示的结束事件，避免重复事件、重复投递和回到工作台后的误提醒。 */
export class TaskReminderState {
  private readonly seen = new Set<string>();
  private readonly unseen = new Map<string, TaskReminderOutcome>();

  private remember(key: string) {
    this.seen.add(key);
    if (this.seen.size <= 256) return;
    const oldest = this.seen.values().next().value;
    if (oldest !== undefined) this.seen.delete(oldest);
  }

  record(key: string, outcome: TaskReminderOutcome, background: boolean, enabled: boolean) {
    if (this.seen.has(key) || this.unseen.has(key)) return;
    this.remember(key);
    if (background && enabled) this.unseen.set(key, outcome);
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
    for (const outcome of this.unseen.values()) {
      if (outcome === 'failed') failed += 1;
    }
    const completed = this.unseen.size - failed;
    if (failed && completed) return '后台任务有完成和失败，请打开任务中心查看。';
    if (failed) return '后台任务执行失败，请打开任务中心查看。';
    return '后台任务已完成，请打开任务中心查看。';
  }

  acknowledge() {
    this.unseen.clear();
  }

  get unseenCount() {
    return this.unseen.size;
  }
}
