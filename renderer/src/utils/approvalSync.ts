export interface ApprovalSnapshotToken {
  sessionId: string;
  request: number;
  revision: number;
}

export interface ApprovalSnapshotSyncOptions<T> {
  sessionId: string;
  activeSessionId: () => string | null;
  load: (sessionId: string) => Promise<T>;
  apply: (snapshot: T) => void;
}

interface SnapshotFlight {
  pending: boolean;
  promise: Promise<boolean>;
}

/**
 * 协调待审批列表的 REST 快照与 SSE 增量。
 * 审批事件会使已发起的读取失效；同一修订下只允许最后一次读取落状态，避免旧空结果覆盖新审批。
 */
export class ApprovalSnapshotCoordinator {
  private request = 0;
  private revision = 0;
  private flights = new Map<string, SnapshotFlight>();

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

  /**
   * 同一会话只保留一个在途补拉。快照因新事件或新请求作废时，合并安排一次重拉。
   * 若重拉期间再次变化，会在返回后继续收敛到最新修订；切换会话后旧请求直接停止。
   */
  sync<T>(options: ApprovalSnapshotSyncOptions<T>): Promise<boolean> {
    const existing = this.flights.get(options.sessionId);
    if (existing) {
      existing.pending = true;
      return existing.promise;
    }

    const flight: SnapshotFlight = { pending: true, promise: Promise.resolve(false) };
    this.flights.set(options.sessionId, flight);
    flight.promise = (async () => {
      let applied = false;
      let failureRetryUsed = false;
      try {
        while (flight.pending) {
          if (options.activeSessionId() !== options.sessionId) return applied;
          flight.pending = false;
          const token = this.beginSnapshot(options.sessionId);
          let snapshot: T;
          try {
            snapshot = await options.load(options.sessionId);
          } catch {
            if (flight.pending && !failureRetryUsed && options.activeSessionId() === options.sessionId) {
              failureRetryUsed = true;
              continue;
            }
            return applied;
          }
          if (!this.accepts(token, options.activeSessionId())) {
            if (options.activeSessionId() !== options.sessionId) return applied;
            flight.pending = true;
            continue;
          }
          options.apply(snapshot);
          applied = true;
        }
        return applied;
      } finally {
        if (this.flights.get(options.sessionId) === flight) {
          this.flights.delete(options.sessionId);
        }
      }
    })();
    return flight.promise;
  }
}
