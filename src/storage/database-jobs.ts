import { Worker } from 'node:worker_threads';
import type { ArtifactPreview } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';

export type DatabaseJob =
  | { type: 'page'; sessionId: string; kind: 'args' | 'output' | 'diff' | 'table'; id: string; query: string }
  | { type: 'search'; workspaceId?: string; query: string }
  | { type: 'stats' | 'compact' | 'index' };

type Reply = { preview?: ArtifactPreview; result?: unknown; error?: Pick<ApiError, 'code' | 'message'> };
type Request = {
  job: DatabaseJob;
  preview?: (value: ArtifactPreview) => void;
  key?: string;
  flag?: Int32Array;
  resolve(value: unknown): void;
  reject(error: Error): void;
};

// 每个线程只派发一个任务。队列留在主进程，先空闲的线程可以直接领取下一份产物。
class Lane {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  current?: Request;

  run(home: string, request: Request, done: () => void) {
    clearTimeout(this.idle);
    this.current = request;
    try {
      if (!this.worker) {
        const url = new URL(import.meta.url.endsWith('.ts') ? './database-worker.ts' : './database-worker.js', import.meta.url);
        const worker = this.worker = new Worker(url, { workerData: home });
        const stopped = (error: Error) => {
          if (this.worker !== worker) return;
          this.worker = undefined;
          this.current?.reject(error);
          if (this.current) done();
        };
        worker.on('error', stopped);
        worker.on('exit', () => stopped(new Error('数据库工作线程已停止')));
        worker.on('message', ({ result, error, preview }: Reply) => {
          if (this.worker !== worker || !this.current) return;
          // 首屏到达后保留任务及其取消信号，直到完整索引已提交或失败。
          if (preview) {
            try { this.current.preview?.(preview); }
            catch (cause) {
              if (this.current.flag) Atomics.store(this.current.flag, 0, 1);
              this.current.reject(cause as Error);
            }
            return;
          }
          if (error) this.current.reject(new ApiError(error.code, error.message));
          else this.current.resolve(result);
          done();
        });
      }
      this.worker.postMessage({ job: request.job, flag: request.flag, progressive: !!request.preview });
    } catch (error) {
      request.reject(error as Error);
      done();
    }
  }

  release(timeout = 45_000) {
    this.current = undefined;
    this.idle = setTimeout(() => { void this.close(); }, timeout).unref();
  }

  async close() {
    clearTimeout(this.idle);
    const worker = this.worker;
    if (!worker) return;
    this.worker = undefined;
    await new Promise<void>(resolve => {
      worker.once('exit', () => resolve());
      worker.postMessage(null);
    });
  }
}

export class DatabaseJobs {
  private readonly home: string;
  private readonly search = new Lane();
  private readonly index = new Lane();
  private readonly previews = [new Lane(), new Lane()];
  private readonly pending: Request[] = [];
  private readonly outstanding = new Set<Promise<unknown>>();
  private closed = false;

  constructor(home: string) {
    this.home = home;
  }

  get foregroundBusy() {
    return !!this.search.current || this.previews.some(p => p.current !== undefined);
  }

  // 同一份产物的不同页、筛选和排序共享一次分块。用独立线程处理搜索和索引。
  private dispatch() {
    if (this.search.current?.job.type === 'compact') return;
    for (let i = 0; i < this.pending.length;) {
      const request = this.pending[i];
      let lane: Lane | undefined;
      if (request.job.type === 'compact') {
        // 整理之前等旧任务结束，整理之后才能开始新的查询和缓存写入。
        if (i || this.foregroundBusy || this.index.current) return;
        lane = this.search;
      } else if (request.job.type === 'index') {
        if (!this.index.current && !this.foregroundBusy) lane = this.index;
      } else if (request.job.type === 'page') {
        if (!this.previews.some(p => p.current?.key === request.key)) {
          lane = this.previews.find(p => !p.current);
        }
      } else if (!this.search.current) lane = this.search;
      if (!lane) { i++; continue; }
      this.pending.splice(i, 1);
      lane.run(this.home, request, () => {
        lane.release(lane === this.index ? 3000 : undefined);
        this.dispatch();
      });
      if (request.job.type === 'compact') return;
    }
  }

  async run(job: DatabaseJob, signal?: AbortSignal, preview?: Request['preview']) {
    if (this.closed) throw new Error('数据库工作线程已停止');
    signal?.throwIfAborted();
    let key: string | undefined;
    if (job.type === 'page') {
      const params = new URLSearchParams(job.query);
      key = JSON.stringify([job.sessionId, job.kind, job.id,
        job.kind === 'diff' ? [params.get('source'), params.get('path')] : null]);
    }
    // 第一个槽取消整个请求，第二个槽只要求索引线程在当前记录结束后让出资源。
    const activeIndex = this.index.current?.flag;
    if (activeIndex && job.type !== 'index') Atomics.store(activeIndex, 1, 1);
    const flag = signal || preview || job.type === 'index' ? new Int32Array(new SharedArrayBuffer(8)) : undefined;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const request = { job, key, flag, resolve, reject, preview };
    const abort = () => {
      const i = this.pending.indexOf(request);
      if (i >= 0) {
        this.pending.splice(i, 1);
        reject(signal?.reason);
        this.dispatch();
      } else if (flag) Atomics.store(flag, 0, 1);
    };
    signal?.addEventListener('abort', abort, { once: true });
    this.outstanding.add(promise);
    this.pending.push(request);
    this.dispatch();
    try { return await promise; } finally {
      this.outstanding.delete(promise);
      signal?.removeEventListener('abort', abort);
    }
  }

  async close() {
    this.closed = true;
    await Promise.allSettled(this.outstanding);
    await Promise.all([this.search, this.index, ...this.previews].map(lane => lane.close()));
  }
}
