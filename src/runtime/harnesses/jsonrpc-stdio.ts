import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { terminateTree } from '../../platform/process.ts';
import { ApiError, providerFailure } from '../../shared/errors.ts';
import { object } from './types.ts';

type Params = Record<string, unknown>;
type Id = string | number;
const disconnected = () => new ApiError(50001, '引擎进程连接已中断，请重试本轮请求');

export async function stopCli(child: ChildProcessWithoutNullStreams) {
  child.stdin.destroy();
  try {
    // 父进程可能先退出，仍需回收它启动的后代进程。
    if (child.pid) await terminateTree(child.pid);
  } catch {
    try { child.kill('SIGKILL'); } catch { /* 忽略已退出进程。 */ }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* 兜底确保直属子进程退出。 */ }
    }
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

export class JsonRpcStdio {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly versionField: object;
  private readonly pending = new Map<Id, (error: unknown, value?: unknown) => void>();
  private nextId = 0;
  private closing?: Promise<void>;
  private stopped = false;

  constructor(child: ChildProcessWithoutNullStreams, handlers: {
    notify: (method: string, params: Params) => void;
    request: (method: string, params: Params) => Promise<unknown>;
    closed: (error: Error) => void;
  }, jsonrpc = true) {
    this.child = child;
    this.versionField = jsonrpc ? { jsonrpc: '2.0' } : {};
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const closed = () => {
      if (this.stopped) return;
      this.stopped = true;
      lines.close();
      const error = disconnected();
      for (const settle of this.pending.values()) settle(error);
      handlers.closed(error);
      void this.close();
    };
    child.stderr.on('error', () => {});
    child.stderr.resume();
    child.on('error', closed);
    child.on('exit', closed);
    child.on('close', closed);
    child.stdin.on('error', closed);
    child.stdout.on('error', closed);
    lines.on('error', closed);
    lines.on('line', line => {
      if (this.stopped || !line.trim()) return;
      let message: Params;
      try {
        message = object(JSON.parse(line));
      } catch {
        return;
      }
      const { id, method, result, error, params } = message;
      const requestId = typeof id === 'number' || typeof id === 'string' ? id : undefined;
      if (typeof method === 'string') {
        if (requestId === undefined) {
          handlers.notify(method, object(params));
        } else {
          void Promise.resolve().then(() => handlers.request(method, object(params))).then(
            result => this.write({ id: requestId, result }),
            () => this.write({ id: requestId, error: { code: -32601, message: '不支持该请求或请求已结束' } }),
          ).catch(closed);
        }
      } else if (requestId !== undefined) {
        this.pending.get(requestId)?.(error
          ? providerFailure(error, '引擎拒绝请求，请检查模型、会话和引擎配置') : null, result);
      }
    });
  }

  get alive() { return !this.stopped; }

  private write(message: object) {
    const stdin = this.child.stdin;
    if (this.stopped || !stdin.writable) throw disconnected();
    stdin.write(JSON.stringify({ ...this.versionField, ...message }) + '\n');
  }

  notify(method: string, params?: object) {
    this.write({ method, params });
  }

  request(method: string, params?: object, signal?: AbortSignal, timeoutMs = 15_000) {
    signal?.throwIfAborted();
    return new Promise<unknown>((resolve, reject) => {
      const id = ++this.nextId;
      const settle = (error: unknown, value?: unknown) => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () => settle(signal?.reason ?? disconnected());
      const timer = setTimeout(() => settle(new ApiError(50001, '等待引擎响应超时')), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(id, settle);
      try {
        this.write({ id, method, params });
      } catch (error) {
        settle(error);
      }
    });
  }

  close() {
    if (!this.closing) {
      this.stopped = true;
      for (const settle of this.pending.values()) settle(disconnected());
      this.closing = stopCli(this.child);
    }
    return this.closing;
  }
}
