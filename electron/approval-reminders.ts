/** 只跟踪“隐藏期间新出现且尚未提醒”的审批，避免每次运行时事件重复弹窗。 */
export class ApprovalReminderState {
  private known: Set<string>;
  private unseen = new Set<string>();

  constructor(initialIds: Iterable<string> = []) {
    this.known = new Set(initialIds);
  }

  /** 同步当前待审批集合。可见时到达的审批视为已经看到，不进入后台提醒队列。 */
  sync(currentIds: Iterable<string>, visible: boolean) {
    const current = new Set(currentIds);
    if (visible) {
      this.known = current;
      this.unseen.clear();
      return;
    }
    for (const id of current) {
      if (!this.known.has(id)) this.unseen.add(id);
    }
    for (const id of [...this.unseen]) {
      if (!current.has(id)) this.unseen.delete(id);
    }
    this.known = current;
  }

  /** 用户重新看到工作台时丢弃尚未展示的后台提醒。 */
  markVisible() {
    this.unseen.clear();
  }

  /** 窗口刚隐藏时，隐藏前已经待确认的审批不当作后台新提醒。 */
  markHidden() {
    this.unseen.clear();
  }

  shouldNotify(hidden: boolean, notificationsEnabled: boolean) {
    return hidden && notificationsEnabled && this.unseen.size > 0;
  }

  /** 一条系统通知可以合并多个新审批；确认派出后清空，已有 ID 仍不会重复提醒。 */
  acknowledge() {
    this.unseen.clear();
  }

  /** 合并通知优先定位最近一条尚未处理的审批。 */
  notificationApprovalId() {
    return [...this.unseen].at(-1);
  }

  get unseenCount() {
    return this.unseen.size;
  }
}
