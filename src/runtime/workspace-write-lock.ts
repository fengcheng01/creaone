import { ApiError } from '../shared/errors.ts';

type Holder =
  | { sessionId: string; token: string; kind: 'turn' }
  | { sessionId: string; token: string; kind: 'session' }
  | { sessionId: string; token: string; kind: 'worker' };

type Waiter = {
  sessionId: string;
  token: string;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
};

type State = {
  holders: Map<string, Holder>;
  waiters: Waiter[];
};

const busy = () => new ApiError(40301,
  '该工作区已有进行中的写入、轮次、回滚或尚未确认退出的停止任务。请等待其结束；若持续占用，请重启应用清理残留进程后再试');

/**
 * 协调同一工作区的普通轮次、独占回滚和直接写入 Worker。多个会话的普通轮次可以并行；
 * 整轮回滚等待所有轮次与 Worker 结束，不同会话派出的直接写入 Worker 之间串行。
 * Worker 不受普通轮次阻挡，避免两个会话各自在父轮次里等待自己的 Worker 时形成等待环。
 */
export class WorkspaceWriteLock {
  private readonly states = new Map<string, State>();

  private state(key: string) {
    let state = this.states.get(key);
    if (!state) {
      state = { holders: new Map(), waiters: [] };
      this.states.set(key, state);
    }
    return state;
  }

  private canAcquire(state: State, kind: Holder['kind']) {
    const holders = [...state.holders.values()];
    if (!holders.length) return true;
    if (kind === 'turn') return holders.every(holder => holder.kind === 'turn');
    if (kind === 'session') return false;
    return !holders.some(holder => holder.kind === 'worker' || holder.kind === 'session');
  }

  private hold(key: string, sessionId: string, token: string, kind: Holder['kind']) {
    const state = this.state(key);
    if (!this.canAcquire(state, kind)) throw busy();
    if (state.holders.has(token)) throw new ApiError(40301, '该工作区写入请求已在执行');
    state.holders.set(token, { sessionId, token, kind });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      state.holders.delete(token);
      this.pump(key);
      if (!state.holders.size && !state.waiters.length) this.states.delete(key);
    };
  }

  /** 普通会话轮次可与其他会话并行；回滚或直接写入 Worker 占用时立即拒绝。 */
  acquireTurn(key: string, sessionId: string, token: string) {
    return this.hold(key, sessionId, token, 'turn');
  }

  /** 整轮恢复与单目标写入使用独占权，遇到任何进行中的轮次即返回。 */
  acquireSession(key: string, sessionId: string, token: string) {
    return this.hold(key, sessionId, token, 'session');
  }

  /** 编排 Worker 可以等待其他写入结束；等待期间取消会立刻移除排队项。 */
  acquireWorker(key: string, sessionId: string, token: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new ApiError(40301, '等待工作区写入权已取消'));
    const state = this.state(key);
    if (this.canAcquire(state, 'worker')) return Promise.resolve(this.hold(key, sessionId, token, 'worker'));
    return new Promise((resolve, reject) => {
      const remove = () => {
        const index = state.waiters.indexOf(waiter);
        if (index >= 0) state.waiters.splice(index, 1);
        signal?.removeEventListener('abort', onAbort);
        if (!state.holders.size && !state.waiters.length) this.states.delete(key);
      };
      const onAbort = () => {
        remove();
        reject(signal?.reason ?? new ApiError(40301, '等待工作区写入权已取消'));
      };
      const waiter: Waiter = { sessionId, token, resolve, reject, cleanup: remove };
      state.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private pump(key: string) {
    const state = this.states.get(key);
    if (!state) return;
    const index = state.waiters.findIndex(() => this.canAcquire(state, 'worker'));
    if (index < 0) return;
    const [waiter] = state.waiters.splice(index, 1);
    waiter.cleanup();
    try {
      waiter.resolve(this.hold(key, waiter.sessionId, waiter.token, 'worker'));
    } catch (error) {
      waiter.reject(error);
      this.pump(key);
    }
  }
}
