import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  COMPUTER_USE_LIMITS, COMPUTER_USE_PROTOCOL_VERSION,
} from '../../../common/computer-use.ts';
import type { DesktopDriverEvent, DesktopDriverInfo } from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import { redactSensitiveText } from '../../shared/redaction.ts';
import { desktopError } from './errors.ts';
import {
  DESKTOP_RPC_METHODS, encodeRpcMessage, handshakeMatches, isDesktopRpcMethod, parseRpcLine,
  wireInitializeParamsSchema, wireInitializeResultSchema, wireNotificationSchema,
} from './protocol.ts';

/**
 * 原生 helper 驱动：启动独立子进程，经 stdio 传输按行分隔的 JSON-RPC。
 * - 只发送白名单内的方法；不提供通用命令执行；
 * - 标准输出只传协议，stderr 脱敏截断后交给诊断日志；
 * - 设超时、消息大小上限与崩溃隔离：helper 退出后在途请求一律按「已写出、结果未知」失败。
 */
export interface NativeHelperDriverOptions {
  command: string;
  args?: readonly string[];
  /** 已经过滤的最小环境变量；调用方不得把模型密钥或运行时令牌放进来。 */
  env: Readonly<Record<string, string>>;
  hostVersion: string;
  onEvent: (event: DesktopDriverEvent & { driverGeneration: number; at: string }) => void;
  onLog?: (line: string) => void;
}

interface Pending {
  id: number;
  method: string;
  written: boolean;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: NodeJS.Timeout;
  onAbort?: () => void;
  signal?: AbortSignal;
}

function marked(error: ApiError, written: boolean): ApiError {
  return Object.assign(error, { written });
}

export class NativeHelperDriver {
  private readonly options: NativeHelperDriverOptions;
  private child?: ChildProcess;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private stderrLine = '';
  private stopping = false;
  private heartbeat?: NodeJS.Timeout;
  private info?: DesktopDriverInfo;
  private starting?: Promise<DesktopDriverInfo>;
  private logWindow = { at: 0, count: 0 };
  private generation = 0;

  constructor(options: NativeHelperDriverOptions) {
    this.options = options;
  }

  get running(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
  }

  get driverInfo(): DesktopDriverInfo | undefined {
    return this.info;
  }

  /** 启动或复用 helper，并完成版本握手；协议主版本不一致时拒绝加载。并发调用共享同一次握手。 */
  async start(signal?: AbortSignal): Promise<DesktopDriverInfo> {
    if (this.running && this.info) return this.info;
    if (signal?.aborted) throw marked(desktopError('cancelled'), false);
    if (!this.starting) {
      const pending = this.startOnce().finally(() => {
        if (this.starting === pending) this.starting = undefined;
      });
      this.starting = pending;
    }
    const shared = this.starting;
    if (!signal) return shared;
    return await new Promise<DesktopDriverInfo>((resolve, reject) => {
      const onAbort = () => reject(marked(desktopError('cancelled'), false));
      signal.addEventListener('abort', onAbort, { once: true });
      shared.then(
        info => { signal.removeEventListener('abort', onAbort); resolve(info); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }

  private async startOnce(): Promise<DesktopDriverInfo> {
    if (this.running && this.info) return this.info;
    if (this.child) await this.stop();
    this.generation += 1;
    this.stopping = false;
    this.buffer = Buffer.alloc(0);
    const child = spawn(this.options.command, [...(this.options.args ?? [])], {
      stdio: ['pipe', 'pipe', 'pipe'], env: { ...this.options.env }, windowsHide: true, shell: false,
    });
    this.child = child;
    child.stdout?.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.onStderr(chunk));
    child.stdin?.on('error', () => { /* 写入失败由在途请求与退出事件统一处理 */ });
    child.once('error', () => this.onExit());
    child.once('close', () => this.onExit());
    try {
      const result = await this.write(DESKTOP_RPC_METHODS.initialize, wireInitializeParamsSchema.parse({
        protocolVersion: COMPUTER_USE_PROTOCOL_VERSION, hostVersion: this.options.hostVersion,
        heartbeatMs: COMPUTER_USE_LIMITS.helper.pingIntervalMs, idleExitMs: COMPUTER_USE_LIMITS.helper.idleExitMs,
      }), COMPUTER_USE_LIMITS.helper.handshakeTimeoutMs);
      const parsed = wireInitializeResultSchema.parse(result);
      if (!handshakeMatches(parsed).ok) throw desktopError('helper_mismatch');
      this.info = {
        protocolVersion: parsed.protocolVersion, helperVersion: parsed.helperVersion, platform: parsed.platform,
        arch: parsed.arch, driverGeneration: this.generation, capabilities: parsed.capabilities,
      };
      this.heartbeat = setInterval(() => {
        if (!this.running) return;
        void this.write(DESKTOP_RPC_METHODS.ping, {}, COMPUTER_USE_LIMITS.helper.pingIntervalMs).catch(() => {});
      }, COMPUTER_USE_LIMITS.helper.pingIntervalMs);
      this.heartbeat.unref();
      return this.info;
    } catch (error) {
      await this.kill();
      throw error;
    }
  }

  /** 发送一条协议请求；超时、取消或崩溃时抛出带 written 标记的错误。 */
  async request<T = unknown>(method: string, params: unknown, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    if (!this.running || !this.info) throw marked(desktopError('driver_unavailable'), false);
    return await this.write(method, params,
      options.timeoutMs ?? COMPUTER_USE_LIMITS.helper.requestTimeoutMs, options.signal) as T;
  }

  /**
   * 正常关闭：先结束 stdin 让 helper 释放自己持有的输入状态并退出，
   * 超时后再 SIGTERM、SIGKILL。不释放用户自己持有的状态。
   */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    if (this.running) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 2000);
        child.stdin?.end();
        child.once('close', () => { clearTimeout(timer); resolve(); });
      });
    }
    if (this.running) {
      child.kill('SIGTERM');
      await this.waitForExit(1000);
    }
    if (this.running) child.kill('SIGKILL');
    await this.waitForExit(2000);
    if (this.child === child) this.onExit();
  }

  private async kill(): Promise<void> {
    const child = this.child;
    if (child && this.running) child.kill('SIGKILL');
    await this.waitForExit(2000);
    if (this.child === child) this.onExit();
  }

  private waitForExit(timeoutMs: number): Promise<void> {
    const child = this.child;
    if (!child || !this.running) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(resolve, timeoutMs);
      child.once('close', () => { clearTimeout(timer); resolve(); });
    });
  }

  /** 发送无 id 的单向 JSON-RPC 通知（如协作取消 session/cancel），不阻塞等待回执。 */
  notify(method: string, params: unknown = {}): boolean {
    const child = this.child;
    if (!child?.stdin?.writable || !this.running) return false;
    try {
      const message = encodeRpcMessage({ jsonrpc: '2.0', method, params });
      if (Buffer.byteLength(message) > COMPUTER_USE_LIMITS.helper.maxMessageBytes) return false;
      child.stdin.write(message, () => { /* 通知写入失败不抛出，停机链路仍会兜底核验。 */ });
      return true;
    } catch {
      return false;
    }
  }

  private write(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (!isDesktopRpcMethod(method)) return Promise.reject(marked(desktopError('invalid_request'), false));
    const child = this.child;
    if (!child?.stdin?.writable || !this.running) {
      return Promise.reject(marked(desktopError('driver_unavailable'), false));
    }
    if (signal?.aborted) return Promise.reject(marked(desktopError('cancelled'), false));
    const id = this.nextId++;
    const message = encodeRpcMessage({ jsonrpc: '2.0', id, method, params });
    if (Buffer.byteLength(message) > COMPUTER_USE_LIMITS.helper.maxMessageBytes) {
      return Promise.reject(marked(desktopError('invalid_request', '请求超出协议大小上限'), false));
    }
    return new Promise((resolve, reject) => {
      const settled = { done: false };
      const finish = (run: () => void) => {
        if (settled.done) return;
        settled.done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
        run();
      };
      const cancel = (reason: 'cancelled' | 'timeout') => {
        if (entry.written && method !== DESKTOP_RPC_METHODS.stop) {
          this.notify('session/cancel', { requestId: id });
        }
        finish(() => reject(marked(desktopError(reason), entry.written)));
      };
      const onAbort = () => cancel('cancelled');
      const timer = setTimeout(() => cancel('timeout'), timeoutMs);
      const entry: Pending = { id, method, written: false, resolve, reject, timer, onAbort, signal };
      this.pending.set(id, entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      // 请求一旦交给 stdio，就无法确认 helper 是否处理：之后的失败一律按结果未知处理。
      entry.written = true;
      child.stdin!.write(message, error => {
        if (error) finish(() => reject(marked(desktopError('driver_unavailable'), true)));
      });
    });
  }

  private onStdout(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const index = this.buffer.indexOf(0x0a);
      if (index < 0) break;
      const line = this.buffer.subarray(0, index).toString('utf8');
      this.buffer = this.buffer.subarray(index + 1);
      this.onLine(line);
    }
    if (this.buffer.length > COMPUTER_USE_LIMITS.helper.maxMessageBytes) {
      // 超出大小上限的输出不是协议消息：按崩溃隔离，不尝试解析。
      void this.kill();
    }
  }

  private onLine(line: string): void {
    const message = parseRpcLine(line);
    if (!message) return;
    if ('method' in message) {
      if (message.method !== 'event') return;
      const parsed = wireNotificationSchema.safeParse(message.params);
      if (parsed.success) {
        const event = parsed.data;
        const base = { driverGeneration: this.generation, at: new Date().toISOString() };
        if (event.type === 'window_closed') {
          this.options.onEvent({ type: 'window_closed', window: event.window as never, ...base });
        } else if (event.type === 'permission_changed') {
          if (event.permissions) this.options.onEvent({ type: 'permission_changed', permissions: event.permissions, ...base });
        } else {
          this.options.onEvent({ type: event.type, ...base });
        }
      }
      return;
    }
    if (!('id' in message)) return;
    const pending = this.pending.get(Number(message.id));
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.signal?.removeEventListener('abort', pending.onAbort ?? (() => {}));
    this.pending.delete(pending.id);
    if (message.error) {
      this.log(`rpc error code=${message.error.code} ${message.error.message ?? ''}`);
      pending.reject(Object.assign(new ApiError(50201, '电脑操作原生驱动拒绝了请求'), {
        written: pending.written, rpcCode: message.error.code,
      }));
    } else {
      pending.resolve(message.result);
    }
  }

  private onStderr(chunk: Buffer): void {
    this.stderrLine += chunk.toString('utf8');
    const maxPending = COMPUTER_USE_LIMITS.helper.stderrLineChars * 4;
    for (;;) {
      const index = this.stderrLine.indexOf('\n');
      if (index < 0) break;
      const line = this.stderrLine.slice(0, index);
      this.stderrLine = this.stderrLine.slice(index + 1);
      this.log(line);
    }
    // 防止无换行符的 stderr 持续累积耗尽内存：超过阈值立即截取输出并丢弃超长残留。
    if (this.stderrLine.length > maxPending) {
      this.log(this.stderrLine.slice(0, COMPUTER_USE_LIMITS.helper.stderrLineChars));
      this.stderrLine = '';
    }
  }

  /** 诊断日志：脱敏、截断并限速，不回显窗口内容或凭据。 */
  private log(line: string): void {
    const now = Date.now();
    if (now - this.logWindow.at > 1000) this.logWindow = { at: now, count: 0 };
    this.logWindow.count += 1;
    if (this.logWindow.count > 20) return;
    const text = redactSensitiveText(line).replace(/[\x00-\x1f\x7f]/gu, ' ').slice(0, COMPUTER_USE_LIMITS.helper.stderrLineChars);
    if (text.trim()) this.options.onLog?.(text);
  }

  private onExit(): void {
    const child = this.child;
    this.child = undefined;
    this.info = undefined;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.buffer = Buffer.alloc(0);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener('abort', pending.onAbort ?? (() => {}));
      pending.reject(marked(desktopError('driver_unavailable'), pending.written));
    }
    this.pending.clear();
    if (!child) return;
    // 正常停止、helper 空闲退出或处理完 session/stop 都以 0 退出：只有非零退出或被信号终止才算崩溃。
    this.options.onEvent({
      type: 'driver_stopped', reason: this.stopping || child.exitCode === 0 ? 'shutdown' : 'crashed',
      driverGeneration: this.generation, at: new Date().toISOString(),
    });
  }
}
