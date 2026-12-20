export type ApprovalLoadState = "idle" | "loading" | "ready" | "error";

export interface ApprovalSnapshotToken {
  sessionId: string;
  request: number;
  revision: number;
}

export interface ApprovalLoadTicket {
  sessionId: string;
  request: number;
}

export interface ApprovalSnapshotSyncOptions<T> {
  sessionId: string;
  activeSessionId: () => string | null;
  load: (sessionId: string) => Promise<T>;
  apply: (snapshot: T) => void;
}

export interface ApprovalSyncOutcome {
  applied: boolean;
  stale: boolean;
  request: number;
}

interface SnapshotFlight {
  pending: boolean;
  latestTicket: number;
  promise: Promise<ApprovalSyncOutcome>;
}

interface SessionLoadTrack {
  state: ApprovalLoadState;
  latestRequest: number;
  appliedRequest: number;
}

/**
 * 协调待审批列表的 REST 快照与 SSE 增量，并统一维护同一会话的审批加载请求代次。
 * - 审批事件会使已发起的读取失效；同一修订下只允许最后一次读取落状态，避免旧空结果覆盖新审批；
 * - 旧请求失败、延迟重试失败或其他慢面板完成后，都不能把更新的 ready 改回 error。
 */
export class ApprovalSnapshotCoordinator {
  private request = 0;
  private revision = 0;
  private loadSeq = 0;
  private flights = new Map<string, SnapshotFlight>();
  private loadTracks = new Map<string, SessionLoadTrack>();

  private ensureTrack(sessionId: string): SessionLoadTrack {
    let track = this.loadTracks.get(sessionId);
    if (!track) {
      track = { state: "idle", latestRequest: 0, appliedRequest: 0 };
      this.loadTracks.set(sessionId, track);
    }
    return track;
  }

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

  beginLoad(sessionId: string, options?: { forceLoading?: boolean }): ApprovalLoadTicket {
    const track = this.ensureTrack(sessionId);
    const request = ++this.loadSeq;
    track.latestRequest = request;
    if (options?.forceLoading || track.state !== "ready") {
      track.state = "loading";
    }
    return { sessionId, request };
  }

  markLoadReady(sessionId: string, request?: number) {
    const track = this.ensureTrack(sessionId);
    if (request !== undefined && request < track.appliedRequest) return;
    track.appliedRequest = Math.max(track.appliedRequest, request ?? track.latestRequest);
    track.state = "ready";
  }

  canMarkError(sessionId: string, activeSessionId: string | null, request: number): boolean {
    if (sessionId !== activeSessionId) return false;
    const track = this.loadTracks.get(sessionId);
    if (!track) return false;
    // 更新的请求已经成功收敛到 ready，或已有更新的在途请求，则旧失败不得倒退状态。
    if (track.state === "ready") return false;
    if (request < track.latestRequest) return false;
    return true;
  }

  markLoadError(sessionId: string, activeSessionId: string | null, request: number): boolean {
    if (!this.canMarkError(sessionId, activeSessionId, request)) return false;
    const track = this.ensureTrack(sessionId);
    track.state = "error";
    return true;
  }

  getLoadState(sessionId: string): ApprovalLoadState {
    return this.loadTracks.get(sessionId)?.state ?? "idle";
  }

  resetSessionLoad(sessionId?: string) {
    if (sessionId === undefined) {
      this.loadTracks.clear();
      return;
    }
    this.loadTracks.delete(sessionId);
  }

  /**
   * 同一会话只保留一个在途补拉，并返回精确的代次结果，供调用方判定是否允许进入 error。
   * 当多个调用方合并进同一在途请求时，失败退出仅由最新代次拿到 stale: false 并接管有界重试。
   */
  syncWithOutcome<T>(options: ApprovalSnapshotSyncOptions<T>): Promise<ApprovalSyncOutcome> {
    const ticket = this.beginLoad(options.sessionId);
    const existing = this.flights.get(options.sessionId);
    if (existing) {
      existing.pending = true;
      existing.latestTicket = Math.max(existing.latestTicket, ticket.request);
      return existing.promise.then((outcome) => ({
        ...outcome,
        stale: outcome.stale || outcome.request !== ticket.request,
      }));
    }

    const flight: SnapshotFlight = {
      pending: true,
      latestTicket: ticket.request,
      promise: Promise.resolve({ applied: false, stale: false, request: ticket.request }),
    };
    this.flights.set(options.sessionId, flight);
    flight.promise = (async () => {
      let applied = false;
      let failureRetryUsed = false;
      let lastRequest = ticket.request;
      try {
        while (flight.pending) {
          if (options.activeSessionId() !== options.sessionId) {
            return { applied, stale: true, request: Math.max(lastRequest, flight.latestTicket) };
          }
          flight.pending = false;
          const token = this.beginSnapshot(options.sessionId);
          lastRequest = this.ensureTrack(options.sessionId).latestRequest;
          let snapshot: T;
          try {
            snapshot = await options.load(options.sessionId);
          } catch {
            if (flight.pending && !failureRetryUsed && options.activeSessionId() === options.sessionId) {
              failureRetryUsed = true;
              continue;
            }
            const settledRequest = Math.max(lastRequest, flight.latestTicket);
            const stale = !this.canMarkError(options.sessionId, options.activeSessionId(), settledRequest);
            return { applied, stale, request: settledRequest };
          }
          if (!this.accepts(token, options.activeSessionId())) {
            if (options.activeSessionId() !== options.sessionId) {
              return { applied, stale: true, request: Math.max(lastRequest, flight.latestTicket) };
            }
            flight.pending = true;
            continue;
          }
          this.markLoadReady(options.sessionId, lastRequest);
          options.apply(snapshot);
          applied = true;
        }
        return { applied, stale: false, request: Math.max(lastRequest, flight.latestTicket) };
      } finally {
        if (this.flights.get(options.sessionId) === flight) {
          this.flights.delete(options.sessionId);
        }
      }
    })();
    return flight.promise.then((outcome) => ({
      ...outcome,
      stale: outcome.stale || outcome.request !== ticket.request,
    }));
  }

  /**
   * 同一会话只保留一个在途补拉。快照因新事件或新请求作废时，合并安排一次重拉。
   * 若重拉期间再次变化，会在返回后继续收敛到最新修订；切换会话后旧请求直接停止。
   */
  sync<T>(options: ApprovalSnapshotSyncOptions<T>): Promise<boolean> {
    return this.syncWithOutcome(options).then((outcome) => outcome.applied);
  }
}
