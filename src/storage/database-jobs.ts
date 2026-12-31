import { Worker } from 'node:worker_threads';
import type { ArtifactPreview, Input, VersionDiffCellChange, VersionDiffExportField } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';

export type DatabaseJob =
  | { type: 'versionStorage'; sessionId: string; input: Input<'versionStorage'> }
  | { type: 'versionMove'; sessionId: string; input: Input<'versionMove'> }
  | { type: 'page'; sessionId: string; kind: 'args' | 'output' | 'diff' | 'table'; id: string; query: string; large?: boolean }
  | { type: 'versions'; sessionId: string; path: string }
  | { type: 'compare'; base?: string; sessionId: string; path: string; version: string;
      sheet?: string; page?: number; pageSize?: number }
  | { type: 'diffCsv' | 'diffCopy'; base?: string; sessionId: string; path: string; version: string;
      currentHash: string; versionHash: string; sheet?: string; query?: string;
      fields?: VersionDiffExportField[]; kinds?: VersionDiffCellChange[] }
  | { type: 'versionBytes'; sessionId: string; path: string; version: string }
  | { type: 'sourceTurn'; sessionId: string; turnId: string }
  | { type: 'history'; sessionId: string; before?: number; compact: boolean }
  | { type: 'turnActivity'; sessionId: string; turnId: string; offset: number; limit: number }
  | { type: 'files' | 'sourceIndex'; sessionId: string }
  | { type: 'deliverableLookup'; sessionId: string; input: string }
  | { type: 'search'; workspaceId?: string; query: string }
  | { type: 'stats' | 'compact' | 'storageOverview' | 'storageReminder' | 'index' | 'prepare' }
  | { type: 'storageDelete'; area: 'attachments' | 'exports'; path: string;
      expectedBytes: number; expectedModifiedAt: string }
  | { type: 'storageDeleteBatch'; items: Array<{
      area: 'attachments' | 'exports'; path: string;
      expectedBytes: number; expectedModifiedAt: string;
    }> }
  | { type: 'storageRetention'; input: Input<'storageRetention'> }
  | { type: 'storageReminderRecord'; signature: string; channel: 'in-app' | 'system' };

type Reply = { deferred?: boolean; preview?: ArtifactPreview; result?: unknown; error?: Pick<ApiError, 'code' | 'message'> };
type Request = {
  job: DatabaseJob;
  preview?: (value: ArtifactPreview) => void;
  key?: string;
  first?: boolean;
  flag?: Int32Array;
  resolve(value: unknown): void;
  reject(error: Error): void;
};

/** 超过 16 MiB 的日志或 Diff 预览改用单路，避免两份顺序扫描同时持有大量临时窗口。 */
export const LARGE_PREVIEW_BYTES = 16 * 1024 * 1024;

/** 权威声明写任务集合（供调度互斥与 Worker 重试规则共用）。 */
export const WRITE_JOB_TYPES = new Set<DatabaseJob['type']>([
  'index', 'sourceIndex', 'compact', 'storageDelete', 'storageDeleteBatch',
  'storageRetention', 'storageReminderRecord', 'versionStorage', 'versionMove',
]);

/** 严禁在 SQLITE_BUSY 时整作业盲重放的写任务集合（内部自行做三阶段幂等重试）。 */
export const NON_REPLAYABLE_WRITE_JOB_TYPES = new Set<DatabaseJob['type']>([
  'versionStorage',
]);

function isWriteJob(job: DatabaseJob): boolean {
  return WRITE_JOB_TYPES.has(job.type);
}

// 每个线程只派发一个任务。队列留在主进程，先空闲的线程可以直接领取下一份产物。
class Lane {
  private worker?: Worker;
  private idle?: NodeJS.Timeout;
  current?: Request;
  readonly tailKeys = new Set<string>();

  get warm() {
    return !!this.worker;
  }

  run(home: string, request: Request, done: (deferred?: boolean) => void) {
    clearTimeout(this.idle);
    this.current = request;
    try {
      if (!this.worker) {
        const url = new URL(import.meta.url.endsWith('.ts') ? './database-worker.ts' : './database-worker.js', import.meta.url);
        // 分段解析会产生大量短命字符串。限制预览线程的新生代，及时回收临时窗口。
        this.tailKeys.clear();
        const worker = this.worker = new Worker(url, {
          workerData: home,
          resourceLimits: request.job.type === 'page' || request.job.type === 'index' || request.job.type === 'prepare'
            ? { maxYoungGenerationSizeMb: 4 } : undefined,
        });
        const stopped = (error: Error) => {
          if (this.worker !== worker) return;
          this.worker = undefined;
          this.current?.reject(error);
          if (this.current) done();
        };
        worker.on('error', stopped);
        worker.on('exit', () => stopped(new Error('数据库工作线程已停止')));
        worker.on('message', ({ result, error, preview, deferred }: Reply) => {
          if (this.worker !== worker || !this.current) return;
          if (deferred) {
            done(true);
            return;
          }
          if (preview) {
            const show = this.current.preview;
            this.current.preview = undefined;
            this.current.first = false;
            try { show?.(preview); }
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
    if (!worker) {
      if (this.current) {
        const current = this.current;
        this.current = undefined;
        current.reject(new Error('数据库工作线程已停止'));
      }
      return;
    }
    this.worker = undefined;
    await new Promise<void>(resolve => {
      worker.once('exit', () => resolve());
      worker.postMessage(null);
    });
    if (this.current) {
      const current = this.current;
      this.current = undefined;
      current.reject(new Error('数据库工作线程已停止'));
    }
  }
}

export class DatabaseJobs {
  private readonly home: string;
  private readonly search = new Lane();
  // 两个预览槽和一个后台槽共享已启动的线程。搜索始终保留独立线程。
  private readonly pool = [new Lane(), new Lane(), new Lane()];
  private index?: Lane;
  /** 当前持有写槽的 Lane 与请求，确保同一时刻最多执行一个声明写任务。 */
  private activeWrite?: { lane: Lane; request: Request };
  private readonly pending: Request[] = [];
  private readonly outstanding = new Set<Promise<unknown>>();
  private closed = false;

  constructor(home: string) {
    this.home = home;
  }

  get foregroundBusy() {
    return !!this.search.current || this.pool.some(p => p.current?.job.type === 'page');
  }

  // 只在历史页含折叠的长正文且线程池为空时提前加载读取库，不读取任何正文。
  async preparePreview() {
    if (this.closed || this.pending.length || this.search.current || this.pool.some(p => p.warm)) return;
    await this.run({ type: 'prepare' });
  }

  private available() {
    return this.pool.find(p => !p.current && p.warm) ?? this.pool.find(p => !p.current);
  }

  // 同一份产物的不同页、筛选和排序共享一次分块。
  private dispatch() {
    if (this.search.current?.job.type === 'compact') return;
    let waiting = 0;
    for (let i = 0; i < this.pending.length;) {
      const request = this.pending[i];
      const writing = isWriteJob(request.job);
      // 每次派发前实时检查写槽，防止同一轮循环把 index 与 sourceIndex 同时发往两个线程。
      if (writing && this.activeWrite) { i++; continue; }
      let lane: Lane | undefined;
      if (request.job.type === 'compact') {
        // 整理之前等旧任务结束，整理之后才能开始新的查询和缓存写入。
        if (i || this.pool.some(p => p.current) || this.search.current || this.activeWrite) return;
        lane = this.search;
      } else if (request.job.type === 'prepare') {
        lane = this.available();
      } else if (request.job.type === 'index') {
        if (!this.foregroundBusy && this.index?.current?.job.type !== 'index') {
          lane = this.index?.warm ? this.index : this.available();
          this.index = lane;
        }
      } else if (request.job.type === 'page') {
        const busy = this.pool.filter(p => p.current?.job.type === 'page');
        const largeBusy = busy.filter(p => p.current?.job.type === 'page' && p.current.job.large).length;
        if (!busy.some(p => p.current?.key === request.key)) {
          if (busy.length < 2 && (!request.job.large || largeBusy === 0)) {
            // 同线程正在索引时，等待当前记录结束并让出线程，避免换线程重读整份正文。
            const owner = this.pool.find(p => p.warm && p.tailKeys.has(request.key!));
            if (owner?.current?.job.type !== 'index') lane = owner && !owner.current ? owner : this.available();
          } else if (request.first && !request.job.large) {
            // 同批打开多份产物时，请一个尚未发出首屏的任务先让出线程。
            const donor = busy.filter(p =>
              p.current?.first && p.current.job.type === 'page' && !p.current.job.large)[waiting++]?.current;
            if (donor?.flag) Atomics.store(donor.flag, 1, 1);
          }
        }
      } else if (!this.search.current) lane = this.search;
      if (!lane) { i++; continue; }
      this.pending.splice(i, 1);
      // 同步调用 lane.run 之前先占位写槽，兼容同步抛错触发 finish() 释放。
      if (writing) this.activeWrite = { lane, request };
      lane.run(this.home, request, deferred => this.finish(lane, deferred));
      if (request.job.type === 'compact') return;
    }
  }

  private finish(lane: Lane, deferred?: boolean) {
    const request = lane.current!;
    if (this.activeWrite?.lane === lane) {
      this.activeWrite = undefined;
    }
    if (!deferred && request.key && request.job.type === 'page' && new URLSearchParams(request.job.query).get('page') === 'last') {
      lane.tailKeys.delete(request.key);
      if (lane.tailKeys.size >= 4) lane.tailKeys.delete(lane.tailKeys.values().next().value!);
      lane.tailKeys.add(request.key);
    }
    lane.release(request.job.type === 'index' ? 3000 : request.job.type === 'prepare' ? 15000 : undefined);
    if (deferred) {
      // 首屏已送达。用户随后查看的页面优先于后台补齐缓存，整理仍需等待缓存写入。
      if (request.flag && Atomics.load(request.flag, 0)) request.reject(new ApiError(40901, '请求已取消'));
      else {
        const compact = this.pending.findIndex(item => item.job.type === 'compact');
        const at = compact >= 0 ? compact : this.pending.length;
        this.pending.splice(at, 0, request);
      }
    }
    this.dispatch();
  }

  async run(job: DatabaseJob, signal?: AbortSignal, preview?: Request['preview']) {
    if (this.closed) throw new Error('数据库工作线程已停止');
    signal?.throwIfAborted();
    let key: string | undefined;
    let first = false;
    if (job.type === 'page') {
      const params = new URLSearchParams(job.query);
      const page = params.get('page');
      first = !!preview && (job.kind === 'table'
        ? page === '0' && !params.get('q')?.trim() && !params.has('column')
        : page === '0' || page === 'last');
      key = JSON.stringify([job.sessionId, job.kind, job.id,
        job.kind === 'diff' ? [params.get('source'), params.get('path')] : null]);
    }
    // 第一个槽取消整个请求，第二个槽要求索引在记录结束后、预览在首屏后让出资源。
    const activeIndex = this.index?.current?.job.type === 'index' && this.index.current.flag;
    if (activeIndex && job.type !== 'index') Atomics.store(activeIndex, 1, 1);
    const source = this.search.current;
    if (source?.job.type === 'sourceIndex' && source.flag && job.type !== 'index') Atomics.store(source.flag, 1, 1);
    const flag = signal || preview || job.type === 'index' || job.type === 'sourceIndex' ? new Int32Array(new SharedArrayBuffer(8)) : undefined;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const request = { job, key, flag, resolve, reject, preview, first };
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
    await Promise.all([this.search, ...this.pool].map(lane => lane.close()));
    this.activeWrite = undefined;
  }
}
