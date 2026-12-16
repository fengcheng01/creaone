export interface ApprovalSnapshotToken {
  sessionId: string;
  request: number;
  revision: number;
}

/**
 * 协调待审批列表的 REST 快照与 SSE 增量。
 * 审批事件会使已发起的读取失效；同一修订下只允许最后一次读取落状态，避免旧空结果覆盖新审批。
 */
export class ApprovalSnapshotCoordinator {
  private request = 0;
  private revision = 0;

  markChanged() {
    this.revision += 1;
    this.request += 1;
  }

  beginSnapshot(sessionId: string): ApprovalSnapshotToken {
    this.request += 1;
    return { sessionId, request: this.request, revision: this.revision };
  }

  accepts(token: ApprovalSnapshotToken, activeSessionId: string | null) {
    return token.sessionId === activeSessionId
      && token.request === this.request
      && token.revision === this.revision;
  }
}
