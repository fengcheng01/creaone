import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { Role, StreamEvents } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';
import type { DatabaseWriteOp } from './database-write-worker.ts';

function sessionIdOfWriteOp(op: DatabaseWriteOp): string | undefined {
  switch (op.type) {
    case 'appendEvent':
    case 'commitTurnEvents':
    case 'recoverTurnError':
    case 'commitUserMessage':
    case 'releaseHandoffSelections':
    case 'assignSessionTitle':
    case 'assignProvisionalSessionTitle':
    case 'finalizeSessionTitle':
    case 'completeAgentTask':
    case 'markHandoffDelivered':
    case 'saveHarnessBinding':
    case 'saveSessionCompaction':
    case 'editReview':
      return op.sessionId;
    case 'saveTaskUsage':
      return op.usage.sessionId;
    case 'saveTaskBudgetLedger':
      return op.record.sessionId;
    case 'saveSessionActiveLogicalTask':
      return op.anchor.sessionId;
    case 'updateSession':
    case 'deleteSession':
      return op.id;
    default:
      return undefined;
  }
}

function turnIdOfWriteOp(op: DatabaseWriteOp): string | undefined {
  if (op.type === 'appendEvent') {
    if (typeof op.turnId === 'string' && op.turnId) return op.turnId;
    const payload = op.payload as { turnId?: unknown };
    return typeof payload?.turnId === 'string' && payload.turnId ? payload.turnId : undefined;
  }
  if (op.type === 'markHandoffDelivered') return op.turnId;
  // saveTaskUsage 遥测有独立 deferred 重试；commitTurnEvents 由终态调用方直接 await。
  return undefined;
}

type TurnCommit = Extract<DatabaseWriteOp, { type: 'commitTurnEvents' }>;
type TurnFailure = StreamEvents['turn_error'];
type TurnRecovery = Extract<DatabaseWriteOp, { type: 'recoverTurnError' }>;

type TurnWriteRecord = {
  op: DatabaseWriteOp;
  eventType: string;
  eventId?: string;
  promise: Promise<unknown>;
  settled: boolean;
  error?: Error;
};

export interface DatabaseWriterOptions {
  /** Worker 连接内部忙等待超时（毫秒），默认 50ms，配合异步指数退避避免锁阻塞。 */
  busyTimeoutMs?: number;
  /** 单次写操作在遇到 SQLITE_BUSY 时的最长异步等待上限（毫秒），默认 10_000ms。 */
  maxWaitMs?: number;
  /** Worker 明确报告正在等待外部 SQLite 写锁时触发；不是固定延迟猜测。 */
  onBusy?: (event: { id: number; op: string; attempt: number; delayMs: number }) => void;
}

type PendingWrite = {
  id: number;
  op: DatabaseWriteOp;
  resolve(value: unknown): void;
  reject(error: Error): void;
};

type WriteReply = {
  kind?: 'reply' | 'busy';
  id: number;
  op?: string;
  attempt?: number;
  delayMs?: number;
  result?: unknown;
  error?: Pick<ApiError, 'code' | 'message'>;
};

/**
 * 专用 SQLite 写入 Worker 队列。
 * 同一时刻仅派发一笔写事务，遇到跨连接写锁时在 Worker 线程内异步指数退避重试，
 * 避免 Electron 主进程事件循环停顿，且 close() 会等待所有排队写入完成。
 */
export class DatabaseWriter {
  private readonly home: string;
  private readonly options: DatabaseWriterOptions;
  private worker?: Worker;
  private current?: PendingWrite;
  private readonly queue: PendingWrite[] = [];
  private readonly pendingBySession = new Map<string, Set<Promise<unknown>>>();
  private readonly turnWrites = new Map<string, TurnWriteRecord[]>();
  private readonly sessionErrors = new Map<string, Error>();
  private readonly retries = new Map<NodeJS.Timeout, () => void>();
  private readonly idleWaiters = new Set<() => void>();
  private nextId = 1;
  private closed = false;
  private closing?: Promise<void>;

  constructor(home: string, options: DatabaseWriterOptions = {}) {
    this.home = home;
    this.options = options;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const url = new URL(
      import.meta.url.endsWith('.ts') ? './database-write-worker.ts' : './database-write-worker.js',
      import.meta.url,
    );
    const worker = this.worker = new Worker(url, {
      workerData: {
        home: this.home,
        busyTimeoutMs: this.options.busyTimeoutMs ?? 50,
        maxWaitMs: this.options.maxWaitMs ?? 10_000,
      },
    });
    const failed = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      const inFlight = this.current;
      this.current = undefined;
      inFlight?.reject(error);
      if (!this.current && this.queue.length === 0 && this.worker === undefined) this.notifyIdle();
      if (!this.closed) {
        this.pump();
      } else {
        while (this.queue.length > 0) this.queue.shift()?.reject(error);
        this.notifyIdle();
      }
    };
    worker.on('error', failed);
    worker.on('exit', () => failed(new Error('数据库写入线程已停止')));
    worker.on('message', (reply: WriteReply) => {
      if (reply.kind === 'busy') {
        if (this.current?.id === reply.id) {
          this.options.onBusy?.({
            id: reply.id, op: reply.op || this.current.op.type,
            attempt: reply.attempt || 0, delayMs: reply.delayMs || 0,
          });
        }
        return;
      }
      if (this.worker !== worker || !this.current || reply.id !== this.current.id) return;
      const done = this.current;
      this.current = undefined;
      if (reply.error) done.reject(new ApiError(reply.error.code, reply.error.message));
      else done.resolve(reply.result);
      this.pump();
      if (!this.current && this.queue.length === 0) this.notifyIdle();
    });
    return worker;
  }

  private pump(): void {
    if (this.current || this.queue.length === 0) {
      if (!this.current) this.notifyIdle();
      return;
    }
    const next = this.queue.shift()!;
    this.current = next;
    try {
      const worker = this.ensureWorker();
      worker.postMessage({ id: next.id, op: next.op });
    } catch (error) {
      this.current = undefined;
      next.reject(error as Error);
      this.pump();
    }
  }

  private notifyIdle() {
    if (this.current || this.queue.length > 0) return;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }

  private waitForIdle(): Promise<void> {
    if (!this.current && this.queue.length === 0) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.add(resolve));
  }

  private turnKey(sessionId: string, turnId: string): string {
    return `${sessionId}\0${turnId}`;
  }

  private runInternal<T = unknown>(op: DatabaseWriteOp, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error('数据库写入线程已关闭'));
    signal?.throwIfAborted();
    const sessionId = sessionIdOfWriteOp(op);
    const promise = new Promise<T>((resolve, reject) => {
      const item: PendingWrite = {
        id: this.nextId++,
        op,
        resolve: value => resolve(value as T),
        reject,
      };
      const onAbort = () => {
        const index = this.queue.indexOf(item);
        if (index >= 0) {
          this.queue.splice(index, 1);
          reject(signal?.reason ?? new Error('写入已取消'));
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const wrappedResolve = item.resolve;
      const wrappedReject = item.reject;
      item.resolve = value => {
        signal?.removeEventListener('abort', onAbort);
        wrappedResolve(value);
      };
      item.reject = error => {
        signal?.removeEventListener('abort', onAbort);
        wrappedReject(error);
      };
      this.queue.push(item);
      this.pump();
    });
    if (sessionId) {
      let set = this.pendingBySession.get(sessionId);
      if (!set) {
        set = new Set();
        this.pendingBySession.set(sessionId, set);
      }
      set.add(promise);
      const cleanup = () => {
        const current = this.pendingBySession.get(sessionId);
        current?.delete(promise);
        if (current && current.size === 0) this.pendingBySession.delete(sessionId);
      };
      promise.then(cleanup, error => {
        cleanup();
        this.sessionErrors.set(sessionId, error as Error);
      });
    }
    return promise;
  }

  /** 将写操作加入 FIFO 串行队列并异步等待落盘结果。 */
  run<T = unknown>(op: DatabaseWriteOp, signal?: AbortSignal): Promise<T> {
    const promise = this.runInternal<T>(op, signal);
    const sessionId = sessionIdOfWriteOp(op);
    const turnId = turnIdOfWriteOp(op);
    if (sessionId && turnId) {
      const key = this.turnKey(sessionId, turnId);
      let list = this.turnWrites.get(key);
      if (!list) {
        list = [];
        this.turnWrites.set(key, list);
      }
      const record: TurnWriteRecord = {
        op,
        eventType: op.type === 'appendEvent' ? op.eventType : op.type,
        eventId: op.type === 'appendEvent' ? op.eventId : undefined,
        promise,
        settled: false,
      };
      list.push(record);
      promise.then(
        () => { record.settled = true; },
        error => {
          record.settled = true;
          record.error = error as Error;
        },
      );
    }
    return promise;
  }

  /** 将写操作异步入队而不阻塞当前调用栈（保留 FIFO 顺序）。 */
  enqueue(op: DatabaseWriteOp): Promise<unknown> {
    const persisted = this.run(op);
    persisted.catch(() => {
      // 后台入队错误会在 flush 或 verifyTurnWrites 中被感知，这里防止未处理的拒绝警告。
    });
    return persisted;
  }

  /**
   * 同步分配事件 ID 与时间戳并异步入队写入：SSE 可立即以同一 eventId 推送，
   * 落库在 Worker 线程内按严格 FIFO 顺序完成，不阻塞主进程事件循环。
   */
  enqueueAppend(
    sessionId: string,
    role: Role,
    eventType: string,
    payload: object,
    fixedEventId?: string,
    fixedCreatedAt?: string,
    turnId?: string,
  ): { eventId: string; createdAt: string; persisted: Promise<string> } {
    const eventId = fixedEventId ?? randomUUID();
    const createdAt = fixedCreatedAt ?? new Date().toISOString();
    const inferredTurnId = turnId ?? (
      typeof (payload as { turnId?: unknown }).turnId === 'string'
        ? (payload as { turnId: string }).turnId
        : undefined
    );
    const persisted = this.run<string>({
      type: 'appendEvent',
      sessionId,
      role,
      eventType,
      payload,
      eventId,
      createdAt,
      ...(inferredTurnId ? { turnId: inferredTurnId } : {}),
    });
    persisted.catch(() => {
      // 防未处理拒绝；轮次结束前会由 verifyTurnWrites 汇总并安全重试或上报失败。
    });
    return { eventId, createdAt, persisted };
  }

  /**
   * 汇总指定轮次的全部异步写入结果：等待在途写入完成，对失败项按原顺序做有限次幂等安全重试
   *（依赖 append 的 fixedEventId 去重）。若重试后仍有任何失败，抛出 50001 错误以阻断误报成功终态。
   */
  async verifyTurnWrites(
    sessionId: string,
    turnId: string,
    options: { maxRetries?: number } = {},
  ): Promise<void> {
    const key = this.turnKey(sessionId, turnId);
    const maxRetries = Math.max(0, options.maxRetries ?? 1);
    const records = this.turnWrites.get(key);
    if (!records || records.length === 0) return;

    // 等待全部在途写入（含等待期间新追加的同轮写入）落盘或报错。
    while (true) {
      const pending = records.filter(record => !record.settled).map(record => record.promise);
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }

    let failed = records.filter(record => record.error !== undefined);
    for (let attempt = 0; attempt < maxRetries && failed.length > 0; attempt++) {
      const stillFailed: TurnWriteRecord[] = [];
      for (const record of failed) {
        try {
          await this.runInternal(record.op);
          record.error = undefined;
        } catch (error) {
          record.error = error as Error;
          stillFailed.push(record);
        }
      }
      failed = stillFailed;
    }

    this.turnWrites.delete(key);
    if (failed.length > 0) {
      const types = [...new Set(failed.map(item => item.eventType))].join('、');
      const reason = failed[0].error?.message ?? '未知数据库错误';
      throw new ApiError(50001, `本轮部分事件持久化失败，未能完整保存执行记录（${types}）：${reason}`);
    }
    this.sessionErrors.delete(sessionId);
  }

  /** 正文与终态一起提交。失败后只补写正文和错误，不重放成功状态、用量及外部同步游标。 */
  async commitTurn(
    store: Store, terminal: StreamEvents['turn_completed'] | TurnFailure,
    batch: Omit<TurnCommit, 'type' | 'sessionId'>,
  ): Promise<{ eventId: string; failure?: TurnFailure; createdAt: string }> {
    const { sessionId, turnId } = terminal;
    const createdAt = new Date().toISOString();
    const terminalPayload = { ...terminal, createdAt };
    const eventId = randomUUID();
    const output = batch.events.map(item => ({ ...item, eventId: randomUUID(), createdAt }));
    const end = { role: 'system' as const, createdAt, eventId };
    let failure = 'code' in terminalPayload ? terminalPayload : undefined;
    try {
      await this.run({
        ...batch, type: 'commitTurnEvents', sessionId,
        events: [...output, { ...end, eventType: failure ? 'turn_error' : 'turn_completed', payload: terminalPayload }],
      });
    } catch {
      failure ??= {
        sessionId, turnId, createdAt, code: 50001, message: '本轮最终记录提交失败，请核对执行结果后再继续。',
      };
      const pending = { turnId, createdAt, message: failure.message };
      store.pendingTurnErrors.set(sessionId, pending);
      await this.saveTurnError({
        type: 'recoverTurnError', sessionId, output, failure,
        ...(batch.releaseHandoffSelections ? { releaseHandoffSelections: batch.releaseHandoffSelections } : {}),
        eventId, createdAt,
      }, () => {
        if (store.pendingTurnErrors.get(sessionId) === pending) store.pendingTurnErrors.delete(sessionId);
      });
    }
    return { eventId, failure, createdAt };
  }

  private async saveTurnError(op: TurnRecovery, saved: () => void, delay = 250): Promise<void> {
    try {
      await this.run(op);
      saved();
    } catch {
      if (this.closed) return;
      // 整笔事务仍不可写时退避重试，沿用固定 ID，且不再次广播终态。
      const retry = () => {
        this.retries.delete(timer);
        void this.saveTurnError(op, saved, Math.min(delay * 2, 10_000));
      };
      const timer = setTimeout(retry, delay).unref();
      this.retries.set(timer, retry);
    }
  }

  /** 清理指定轮次的写入跟踪记录，防止长时间运行内存积累。 */
  clearTurnWrites(sessionId: string, turnId: string): void {
    this.turnWrites.delete(this.turnKey(sessionId, turnId));
  }

  /** 等待指定会话（或全部）已在途/排队的写入任务落盘完成，保证读写一致性；可选向上传播失败。 */
  async flush(sessionId?: string, options?: { throwOnError?: boolean }): Promise<void> {
    if (sessionId) {
      while (true) {
        const set = this.pendingBySession.get(sessionId);
        if (!set || set.size === 0) break;
        await Promise.allSettled([...set]);
      }
      if (options?.throwOnError) {
        const error = this.takeSessionError(sessionId);
        if (error) throw error;
      }
      return;
    }
    await this.waitForIdle();
    if (options?.throwOnError && this.sessionErrors.size > 0) {
      const [firstKey, firstError] = this.sessionErrors.entries().next().value as [string, Error];
      this.sessionErrors.delete(firstKey);
      throw firstError;
    }
  }

  /** 取出并清除某会话最近一次后台异步写入失败错误（若有）。 */
  takeSessionError(sessionId: string): Error | undefined {
    const error = this.sessionErrors.get(sessionId);
    if (error) this.sessionErrors.delete(sessionId);
    return error;
  }

  /** 等待所有在途与排队写入完成后关闭 Worker，确保不丢数据。 */
  close(): Promise<void> {
    this.closing ??= (async () => {
      // 退出前将尚在退避的补写立即入队一次。
      for (const [timer, retry] of this.retries) {
        clearTimeout(timer);
        retry();
      }
      this.closed = true;
      await this.waitForIdle();
      const worker = this.worker;
      if (!worker) return;
      this.worker = undefined;
      await new Promise<void>(resolve => {
        worker.once('exit', () => resolve());
        worker.postMessage(null);
      });
    })();
    return this.closing;
  }
}
