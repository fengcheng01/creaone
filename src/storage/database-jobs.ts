import { Worker } from 'node:worker_threads';
import { ApiError } from '../shared/errors.ts';

export type DatabaseJob =
  | { type: 'page'; sessionId: string; kind: 'args' | 'output' | 'diff' | 'table'; id: string; query: string }
  | { type: 'search'; workspaceId?: string; query: string }
  | { type: 'stats' | 'compact' };

type Reply = { id: number; result?: unknown; error?: Pick<ApiError, 'code' | 'message'> };

// 单个按需启动的工作线程串行处理昂贵查询。消息只包含标识和查询条件，不复制原始产物。
export class DatabaseJobs {
  private readonly home: string;
  private worker?: Worker;
  private nextId = 0;
  private readonly waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

  constructor(home: string) {
    this.home = home;
  }

  private start() {
    const url = new URL(import.meta.url.endsWith('.ts') ? './database-worker.ts' : './database-worker.js', import.meta.url);
    const worker = new Worker(url, { workerData: this.home });
    const fail = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      for (const item of this.waiting.values()) item.reject(error);
      this.waiting.clear();
    };
    worker.on('error', fail);
    worker.on('exit', () => fail(new Error('数据库工作线程已停止')));
    worker.on('message', ({ id, result, error }: Reply) => {
      const item = this.waiting.get(id);
      this.waiting.delete(id);
      if (error) item?.reject(new ApiError(error.code, error.message));
      else item?.resolve(result);
    });
    return worker;
  }

  run(job: DatabaseJob) {
    const worker = this.worker ??= this.start();
    const id = ++this.nextId;
    return new Promise<unknown>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      worker.postMessage({ id, job });
    });
  }

  async close() {
    const worker = this.worker;
    if (!worker) return;
    await new Promise<void>(resolve => {
      worker.once('exit', () => resolve());
      worker.postMessage(null);
    });
  }
}
