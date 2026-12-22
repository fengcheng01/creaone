import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { terminateTree } from '../../platform/process.ts';
import { ApiError, classifyProviderError, providerFailure } from '../../shared/errors.ts';
import { object } from './types.ts';

type Params = Record<string, unknown>;
type Id = string | number;
const maxRpcLineChars = 32 * 1024 * 1024;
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
  /** 按「连续无输出」计时的长请求：收到引擎任意消息就重新计时。 */
  private readonly activity = new Set<() => void>();
  private nextId = 0;
  private closing?: Promise<void>;
  private stopped = false;
  private stderrTail = '';

  constructor(child: ChildProcessWithoutNullStreams, handlers: {
    notify: (method: string, params: Params) => void;
    request: (method: string, params: Params) => Promise<unknown>;
    closed: (error: Error) => void;
  }, jsonrpc = true) {
    this.child = child;
    this.versionField = jsonrpc ? { jsonrpc: '2.0' } : {};
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const stderrDecoder = new StringDecoder('utf8');
    let exitTimer: NodeJS.Timeout | undefined;
    const closed = () => {
      if (exitTimer) {
        clearTimeout(exitTimer);
        exitTimer = undefined;
      }
      if (this.stopped) return;
      this.stopped = true;
      this.stderrTail = (this.stderrTail + stderrDecoder.end()).slice(-2000);
      lines.close();
      const error = disconnected();
      for (const settle of this.pending.values()) settle(error);
      handlers.closed(error);
      void this.close();
    };
    child.stderr.on('error', () => {});
    // 只留尾部供限长、脱敏后的诊断；使用 StringDecoder 避免跨 chunk 截断多字节 UTF-8 字符。
    child.stderr.on('data', chunk => {
      const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      this.stderrTail = (this.stderrTail + text).slice(-2000);
    });
    child.on('error', closed);
    // 监听 close 以排空退出前的尾帧与 stderr；exit 仅挂短兜底定时器防孙进程占用管道拖死。
    child.on('exit', () => {
      if (this.stopped || exitTimer) return;
      exitTimer = setTimeout(closed, 150);
      exitTimer.unref();
    });
    child.on('close', closed);
    child.stdin.on('error', closed);
    child.stdout.on('error', closed);
    lines.on('error', closed);
    lines.on('line', line => {
      if (this.stopped || !line.trim()) return;
      if (line.length > maxRpcLineChars) {
        closed();
        return;
      }
      let message: Params;
      try {
        message = object(JSON.parse(line));
      } catch {
        return;
      }
      const { id, method, result, error, params } = message;
      // 引擎有输出即视为仍在工作，供按 idle 计时的长请求续期。
      for (const listener of this.activity) listener();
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
        const errorCode = error && typeof error === 'object'
          ? (error as Record<string, unknown>).code : undefined;
        let failure: ApiError | null = null;
        if (error) {
          failure = errorCode === -32601
            ? new ApiError(40001, '当前引擎不支持该请求')
            : providerFailure(error, '引擎拒绝请求，请检查模型、会话和引擎配置');
          const detail = error && typeof error === 'object'
            ? (error as Record<string, unknown>).message : undefined;
          // 仅供探测层读取并脱敏展示；常规请求仍只暴露稳定、已分类的 message，避免密钥进入日志。
          if (typeof detail === 'string' && detail) {
            Object.defineProperty(failure, 'rpcDetail', { value: detail, enumerable: false });
          }
          if (typeof errorCode === 'number') {
            Object.defineProperty(failure, 'rpcCode', { value: errorCode, enumerable: false });
          }
          const kind = classifyProviderError(error);
          if (kind) Object.defineProperty(failure, 'providerErrorKind', { value: kind, enumerable: false });
          // JSON-RPC 明确返回错误响应：可以确认请求已被引擎处理并拒绝，不能按「写出后结果未知」处理。
          try {
            Object.defineProperty(failure, 'rpcResponse', { value: true, enumerable: false, configurable: true });
          } catch { /* 冻结的错误对象无法标记。 */ }
        }
        this.pending.get(requestId)?.(failure, result);
      }
    });
  }

  get alive() { return !this.stopped; }

  /** 最近写入标准错误的内容尾部；调用方负责限长与脱敏后再展示。 */
  recentStderr(limit = 400) {
    return this.stderrTail.slice(-Math.max(0, limit));
  }

  /** 错误响应与 stderr 来自独立管道；仅诊断路径短暂等待尾部数据到达。 */
  async recentStderrAfterSettle(limit = 400, settleMs = 100) {
    const deadline = Date.now() + settleMs;
    while (!this.stderrTail && !this.stopped && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return this.recentStderr(limit);
  }

  private write(message: object) {
    const stdin = this.child.stdin;
    if (this.stopped || !stdin.writable) throw disconnected();
    stdin.write(JSON.stringify({ ...this.versionField, ...message }) + '\n');
  }

  notify(method: string, params?: object) {
    this.write({ method, params });
  }

  request(method: string, params?: object, signal?: AbortSignal, timeoutMs = 15_000, idle = false) {
    signal?.throwIfAborted();
    return new Promise<unknown>((resolve, reject) => {
      const id = ++this.nextId;
      const timed = timeoutMs > 0;
      let timer: NodeJS.Timeout | undefined;
      /** 请求是否已成功写入子进程；写入失败与写出后超时/断线的语义不同。 */
      let written = false;
      const timeoutMessage = idle
        ? `等待引擎响应超时：引擎已连续 ${Math.max(1, Math.round(timeoutMs / 60_000))} 分钟没有任何输出`
        : '等待引擎响应超时';
      // idle=true 的请求（如整轮 session/prompt）按「连续无输出」计时：一轮里几十次工具调用本就可能超过
      // 固定时长，只要引擎还在推送消息就继续等，避免长时间正常执行被误判为超时。
      const arm = () => {
        if (!timed) return;
        clearTimeout(timer);
        timer = setTimeout(() => settle(new ApiError(50001, timeoutMessage)), timeoutMs);
      };
      const settle = (error: unknown, value?: unknown) => {
        this.pending.delete(id);
        clearTimeout(timer);
        this.activity.delete(arm);
        signal?.removeEventListener('abort', abort);
        if (error) {
          if (error && typeof error === 'object') {
            try {
              if (!Object.hasOwn(error, 'rpcWritten')) {
                Object.defineProperty(error, 'rpcWritten', { value: written, enumerable: false, configurable: true });
              }
            } catch { /* 冻结的错误对象无法标记。 */ }
          }
          reject(error);
        }
        else resolve(value);
      };
      const abort = () => settle(signal?.reason ?? disconnected());
      if (timed) arm();
      if (idle && timed) this.activity.add(arm);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(id, settle);
      try {
        this.write({ id, method, params });
        written = true;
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
