import { ApiError, retryableBlockerError } from '../shared/errors.ts';

type Holder =
  | { sessionId: string; token: string; kind: 'session' }
  | { sessionId: string; token: string; kind: 'worker' };

type Waiter = {
  sessionId: string;
  token: string;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  detachAbort: () => void;
};

type State = {
  holders: Map<string, Holder>;
  waiters: Waiter[];
};

const busy = () => retryableBlockerError(40301,
  '该工作区已有进行中的写入、轮次、回滚或尚未确认退出的停止任务。请等待其结束；若持续占用，请重启应用清理残留进程后再试',
  'workspace_write_busy');

/**
 * 协调直接写入同一工作区的会话和 Worker。普通会话持有外层写入权时，
 * 它派出的直接写入 Worker 可以进入，但同一工作区一次仍只允许一个 Worker 取得写入权。
 */
export class WorkspaceWriteLock {
  private readonly states = new Map<string, State>();
  private readonly onRelease?: () => void;

  constructor(options?: { onRelease?: () => void }) {
    this.onRelease = options?.onRelease;
  }

  private state(key: string) {
    let state = this.states.get(key);
    if (!state) {
      state = { holders: new Map(), waiters: [] };
      this.states.set(key, state);
    }
    return state;
  }

  private canAcquire(state: State, sessionId: string, kind: Holder['kind']) {
    const holders = [...state.holders.values()];
    if (!holders.length) return true;
    if (kind === 'session') return false;
    return !holders.some(holder => holder.kind === 'worker') &&
      holders.every(holder => holder.sessionId === sessionId);
  }

  private pruneState(key: string, state: State) {
    if (this.states.get(key) === state && !state.holders.size && !state.waiters.length) {
      this.states.delete(key);
    }
  }

  private holdInState(key: string, state: State, sessionId: string, token: string, kind: Holder['kind']) {
    if (!this.canAcquire(state, sessionId, kind)) throw busy();
    if (state.holders.has(token)) throw new ApiError(40301, '该工作区写入请求已在执行');
    state.holders.set(token, { sessionId, token, kind });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.holders.delete(token);
      // 先同步把锁交给等待中的 Worker，再异步通知外部唤醒：等待者优先，
      // 被唤醒的队列只能在 Worker 释放后再次尝试，不会抢占。
      this.pump(key, state);
      this.pruneState(key, state);
      if (this.onRelease) {
        const onRelease = this.onRelease;
        queueMicrotask(() => {
          try { onRelease(); } catch { /* 唤醒失败不能影响已完成的释放。 */ }
        });
      }
    };
  }

  private hold(key: string, sessionId: string, token: string, kind: Holder['kind']) {
    const state = this.state(key);
    return this.holdInState(key, state, sessionId, token, kind);
  }

  /** 普通会话轮次和检查点操作不排队，遇到占用立即返回，保持现有交互反馈。 */
  acquireSession(key: string, sessionId: string, token: string) {
    return this.hold(key, sessionId, token, 'session');
  }

  /** 编排 Worker 可以等待其他写入结束；等待期间取消会立刻移除排队项。 */
  acquireWorker(key: string, sessionId: string, token: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new ApiError(40301, '等待工作区写入权已取消'));
    const state = this.state(key);
    if (this.canAcquire(state, sessionId, 'worker')) return Promise.resolve(this.holdInState(key, state, sessionId, token, 'worker'));
    return new Promise((resolve, reject) => {
      const detachAbort = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        const index = state.waiters.indexOf(waiter);
        if (index >= 0) state.waiters.splice(index, 1);
        detachAbort();
        this.pruneState(key, state);
        reject(signal?.reason ?? new ApiError(40301, '等待工作区写入权已取消'));
      };
      const waiter: Waiter = { sessionId, token, resolve, reject, detachAbort };
      state.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private pump(key: string, expectedState?: State) {
    const state = expectedState ?? this.states.get(key);
    if (!state || this.states.get(key) !== state) return;
    const index = state.waiters.findIndex(waiter => this.canAcquire(state, waiter.sessionId, 'worker'));
    if (index < 0) {
      this.pruneState(key, state);
      return;
    }
    const [waiter] = state.waiters.splice(index, 1);
    waiter.detachAbort();
    try {
      // 交接期间复用同一个 state，避免末位等待者被移出时删除映射导致第三方并发进入。
      waiter.resolve(this.holdInState(key, state, waiter.sessionId, waiter.token, 'worker'));
    } catch (error) {
      waiter.reject(error);
      this.pump(key, state);
    }
  }
}
