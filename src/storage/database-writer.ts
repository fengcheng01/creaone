import { Worker } from 'node:worker_threads';
import { ApiError } from '../shared/errors.ts';
import type { DatabaseWriteOp } from './database-write-worker.ts';

export interface DatabaseWriterOptions {
  /** Worker 连接内部忙等待超时（毫秒），默认 50ms，配合异步指数退避避免锁阻塞。 */
  busyTimeoutMs?: number;
  /** 单次写操作在遇到 SQLITE_BUSY 时的最长异步等待上限（毫秒），默认 10_000ms。 */
  maxWaitMs?: number;
}

type PendingWrite = {
  id: number;
  op: DatabaseWriteOp;
  resolve(value: unknown): void;
  reject(error: Error): void;
};

type WriteReply = {
  id: number;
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
      if (!this.closed) {
        this.pump();
      } else {
        while (this.queue.length > 0) this.queue.shift()?.reject(error);
      }
    };
    worker.on('error', failed);
    worker.on('exit', () => failed(new Error('数据库写入线程已停止')));
    worker.on('message', (reply: WriteReply) => {
      if (this.worker !== worker || !this.current || reply.id !== this.current.id) return;
      const done = this.current;
      this.current = undefined;
      if (reply.error) done.reject(new ApiError(reply.error.code, reply.error.message));
      else done.resolve(reply.result);
      this.pump();
    });
    return worker;
  }

  private pump(): void {
    if (this.current || this.queue.length === 0) return;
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

  /** 将写操作加入 FIFO 串行队列并异步等待落盘结果。 */
  run<T = unknown>(op: DatabaseWriteOp, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error('数据库写入线程已关闭'));
    signal?.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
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
  }

  /** 等待所有在途与排队写入完成后关闭 Worker，确保不丢数据。 */
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true;
      while (this.current || this.queue.length > 0) {
        await new Promise<void>(resolve => setTimeout(resolve, 10));
      }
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
