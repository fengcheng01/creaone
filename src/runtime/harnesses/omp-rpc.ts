import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { spawnCliProcess, terminateTree } from '../../platform/process.ts';
import { stopCli } from './jsonrpc-stdio.ts';
import { object, string } from './types.ts';

export type OmpRpcErrorKind =
  | 'launch_failed'
  | 'handshake'
  | 'unsupported'
  | 'protocol'
  | 'disconnected'
  | 'response'
  | 'timeout'
  | 'aborted'
  | 'closed';

export class OmpRpcError extends Error {
  readonly kind: OmpRpcErrorKind;
  readonly command?: string;
  readonly code?: string;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  /** 进程 stderr 尾部（已脱敏截断），供诊断附加，不含用户正文。 */
  readonly stderr?: string;

  constructor(
    kind: OmpRpcErrorKind,
    message: string,
    options: {
      command?: string; code?: string; cause?: unknown; exitCode?: number | null;
      signal?: string | null; stderr?: string;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'OmpRpcError';
    this.kind = kind;
    if (options.command !== undefined) this.command = options.command;
    if (options.code !== undefined) this.code = options.code;
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
    if (options.exitCode !== undefined) this.exitCode = options.exitCode;
    if (options.signal !== undefined) this.signal = options.signal;
    if (options.stderr !== undefined) this.stderr = options.stderr;
  }
}

export interface OmpReadyFrame {
  type: 'ready';
  protocolVersion: number;
  supportedProtocolVersions: number[];
  maxFrameBytes: number;
  maxReassembledFrameBytes: number;
  supportsBashExcludeFromContext?: boolean;
  raw: Record<string, unknown>;
}

export interface OmpNegotiationResult {
  version: number;
  degraded: boolean;
  reason?: string;
}

export interface OmpRpcClientOptions {
  executable: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxReassembledFrameBytes?: number;
  redactSecrets?: readonly string[];
  onEvent?: (event: Record<string, unknown>) => void | Promise<void>;
  onDisconnect?: (error: OmpRpcError) => void;
}

type PendingRequest = {
  command: string;
  resolve: (data: unknown) => void;
  reject: (error: OmpRpcError) => void;
  timer?: NodeJS.Timeout;
  removeAbort?: () => void;
};

type PendingChunk = {
  chunkId: string;
  count: number;
  byteLength: number;
  nextIndex: number;
  chunks: Buffer[];
  receivedBytes: number;
};

const DEFAULT_READY_TIMEOUT_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REASSEMBLED_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_INPUT_LINE_BYTES = 64 * 1024 * 1024;
const MIN_CHUNK_BYTE_LENGTH = 1024 * 1024;
const MAX_CHUNK_DATA_BYTES = 256 * 1024;
const MAX_CHUNK_COUNT = 4096;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonObject(text: string, context: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new OmpRpcError('protocol', `OMP RPC ${context}不是合法 JSON`, { cause: error });
  }
  if (!isPlainObject(parsed)) {
    throw new OmpRpcError('protocol', `OMP RPC ${context}不是 JSON 对象`);
  }
  return parsed;
}

function stripAnsi(text: string) {
  return text.replace(/\u001B\[[0-?]*[ -/]*[@-~]/gu, '');
}

/**
 * OMP 原生 RPC 传输客户端（`omp --mode rpc`）。
 * 负责：ready 握手、v1/v2 协议协商、JSONL 分帧、v2 rpc_chunk 重组与严格校验、
 * 请求 ID 并发关联、超时/退出/断开清理与有界 stderr 诊断。
 */
export class OmpRpcClient {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly signal?: AbortSignal;
  private readonly readyTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxReassembledFrameBytes: number;
  private readonly redactSecrets: string[];
  private readonly onEvent?: OmpRpcClientOptions['onEvent'];
  private readonly onDisconnect?: OmpRpcClientOptions['onDisconnect'];

  private child?: ChildProcessWithoutNullStreams;
  private readyInfoValue?: OmpReadyFrame;
  private readyDeferred = Promise.withResolvers<OmpReadyFrame>();
  private readySettled = false;
  private sequence = 0;
  private pending = new Map<string, PendingRequest>();
  private outputBuffer: Buffer = Buffer.alloc(0);
  private pendingChunk?: PendingChunk;
  private stderrBuffer = '';
  private stderrDecoder = new StringDecoder('utf8');
  private stderrFlushed = false;
  private exitFallbackTimer?: NodeJS.Timeout;
  private fatalError?: OmpRpcError;
  private closing = false;
  private closePromise?: Promise<void>;
  private disconnectedNotified = false;
  private readyTimer?: NodeJS.Timeout;
  private negotiatedVersion = 1;
  private serverV2 = false;
  private exitCode: number | null | undefined;
  private exitSignal: string | null | undefined;

  constructor(options: OmpRpcClientOptions) {
    this.executable = options.executable;
    this.args = options.args ?? [];
    this.cwd = options.cwd;
    this.env = options.env;
    this.signal = options.signal;
    this.readyTimeoutMs = Math.max(1, options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
    this.requestTimeoutMs = Number.isFinite(options.requestTimeoutMs)
      ? Math.max(0, Math.trunc(options.requestTimeoutMs!))
      : Math.max(1, DEFAULT_REQUEST_TIMEOUT_MS);
    this.maxReassembledFrameBytes = Math.max(1, options.maxReassembledFrameBytes ?? DEFAULT_MAX_REASSEMBLED_FRAME_BYTES);
    this.redactSecrets = (options.redactSecrets ?? [])
      .map(secret => secret.trim())
      .filter(secret => secret.length >= 6);
    this.onEvent = options.onEvent;
    this.onDisconnect = options.onDisconnect;
    // start() 可能因同步启动失败而尚未把 ready promise 交给调用方；先挂兜底避免 unhandledRejection。
    void this.readyDeferred.promise.catch(() => {});
  }

  get readyInfo() {
    return this.readyInfoValue;
  }

  get protocolVersion() {
    return this.negotiatedVersion;
  }

  get ready() {
    return Boolean(this.readyInfoValue && !this.fatalError && !this.closing);
  }

  get alive() {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null &&
      !this.fatalError && !this.closing);
  }

  stderrSummary(maxLength = 2000) {
    let text = stripAnsi(this.stderrBuffer);
    for (const secret of this.redactSecrets) {
      text = text.split(secret).join('[REDACTED]');
    }
    text = text.replace(/\s+/gu, ' ').trim();
    return text.length > maxLength ? text.slice(-maxLength) : text;
  }

  /**
   * 启动进程并等待第一帧 ready。
   * 只有在收到格式合法的 ready 帧后才 resolve；退出、超时、非法首帧或中止都会清理进程。
   */
  start(): Promise<OmpReadyFrame> {
    if (this.child) return Promise.reject(new OmpRpcError('protocol', 'OMP RPC 客户端已经启动'));
    if (this.signal?.aborted) {
      return Promise.reject(new OmpRpcError('aborted', 'OMP RPC 启动已中止', { cause: this.signal.reason }));
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnCliProcess(this.executable, [...this.args], {
        cwd: this.cwd,
        ...(this.env ? { env: this.env } : {}),
      });
    } catch (error) {
      const failure = new OmpRpcError('launch_failed', '无法启动 OMP RPC 进程', { cause: error });
      this.fail(failure);
      return Promise.reject(failure);
    }
    this.child = child;
    this.readyTimer = setTimeout(() => {
      this.fail(new OmpRpcError('handshake', `等待 OMP RPC ready 超时（${Math.round(this.readyTimeoutMs / 1000)} 秒）`, {
        stderr: this.stderrSummary(),
      }));
    }, this.readyTimeoutMs);
    this.readyTimer.unref?.();

    const onAbort = () => {
      this.fail(new OmpRpcError('aborted', 'OMP RPC 已中止', { cause: this.signal?.reason }), true);
    };
    this.signal?.addEventListener('abort', onAbort, { once: true });
    this.removeAbort = () => this.signal?.removeEventListener('abort', onAbort);

    child.once('error', error => {
      this.fail(new OmpRpcError('launch_failed', `无法启动 OMP RPC 进程：${error.message}`, {
        cause: error, stderr: this.stderrSummary(),
      }));
    });
    child.stdin.on('error', error => {
      this.fail(new OmpRpcError('disconnected', `OMP RPC 输入通道异常：${error.message}`, {
        cause: error, stderr: this.stderrSummary(),
      }));
    });
    child.stdout.on('error', error => {
      this.fail(new OmpRpcError('disconnected', `OMP RPC 输出通道异常：${error.message}`, {
        cause: error, stderr: this.stderrSummary(),
      }));
    });
    child.stderr.on('error', () => {});
    child.stderr.on('data', chunk => {
      const text = typeof chunk === 'string' ? chunk : this.stderrDecoder.write(chunk);
      this.stderrBuffer = (this.stderrBuffer + text).slice(-16_384);
    });
    child.stderr.once('end', () => this.flushStderr());
    child.stdout.on('data', chunk => {
      this.consume(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    });
    child.once('exit', (code, signal) => {
      this.exitCode = code;
      this.exitSignal = signal;
      if (this.closing || this.fatalError) return;
      // close 在 stdout/stderr 均结束后才触发，是读取完整 stderr 尾部的权威事件。
      // exit 时先回收仍占用管道的后代；只有异常清理失败才在 5 秒后强制关闭管道。
      if (child.pid) void terminateTree(child.pid).catch(() => {
        try { child.kill('SIGKILL'); } catch { /* 进程可能已经退出。 */ }
      }).finally(() => {
        if (this.closing || this.fatalError) return;
        this.exitFallbackTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          this.onProcessClosed('进程退出后管道未能正常结束');
        }, 5_000);
        this.exitFallbackTimer.unref?.();
      });
    });
    child.once('close', () => {
      if (this.exitFallbackTimer) {
        clearTimeout(this.exitFallbackTimer);
        this.exitFallbackTimer = undefined;
      }
      this.onProcessClosed('连接已关闭');
    });
    return this.readyDeferred.promise;
  }

  private removeAbort?: () => void;

  private flushStderr() {
    if (this.stderrFlushed) return;
    this.stderrFlushed = true;
    this.stderrBuffer = (this.stderrBuffer + this.stderrDecoder.end()).slice(-16_384);
  }

  private onProcessClosed(reason: string) {
    if (this.closing || this.fatalError) return;
    this.flushStderr();
    const code = this.exitCode ?? null;
    const signal = this.exitSignal ?? null;
    if (!this.readySettled) {
      this.fail(new OmpRpcError('handshake', `OMP RPC 进程在 ready 前退出（code=${code} signal=${signal}）：${reason}`, {
        exitCode: code, signal, stderr: this.stderrSummary(),
      }));
    } else {
      this.fail(new OmpRpcError('disconnected', `OMP RPC 进程已断开（code=${code} signal=${signal}）：${reason}`, {
        exitCode: code, signal, stderr: this.stderrSummary(),
      }));
    }
  }

  /**
   * 与服务器协商协议版本。服务器支持 v2 时优先协商 v2；协商被拒绝时安全降级到 v1，
   * 只有服务器完全不支持公共版本时才失败。
   */
  async negotiateProtocol(preferred = 2): Promise<OmpNegotiationResult> {
    const ready = this.readyInfoValue;
    if (!ready) throw new OmpRpcError('handshake', 'OMP RPC 尚未 ready，无法协商协议');
    const serverSupported = ready.supportedProtocolVersions;
    if (ready.protocolVersion >= 2 && !serverSupported.includes(1)) {
      this.negotiatedVersion = 2;
      this.serverV2 = true;
      return { version: 2, degraded: false };
    }
    if (preferred === 2 && serverSupported.includes(2) && ready.protocolVersion !== 2) {
      try {
        const response = await this.request('negotiate_protocol', { protocolVersion: 2 }, { timeoutMs: this.requestTimeoutMs });
        const data = object(response);
        if (data.protocolVersion === 2) {
          this.negotiatedVersion = 2;
          this.serverV2 = true;
          return { version: 2, degraded: false };
        }
        if (serverSupported.includes(1)) {
          this.negotiatedVersion = 1;
          return { version: 1, degraded: true, reason: '协商响应未确认 v2，已使用 v1' };
        }
        throw new OmpRpcError('unsupported', 'OMP RPC 未确认可用的协议版本');
      } catch (error) {
        if (error instanceof OmpRpcError && error.kind === 'response') {
          if (serverSupported.includes(1) || ready.protocolVersion === 1) {
            this.negotiatedVersion = 1;
            return { version: 1, degraded: true, reason: error.message };
          }
        }
        throw error;
      }
    }
    if (serverSupported.includes(1) || ready.protocolVersion === 1) {
      const degraded = preferred === 2 && ready.protocolVersion < 2 && !serverSupported.includes(2);
      this.negotiatedVersion = 1;
      // 服务器已经直接以 v2 启动时，后续才可能发送 rpc_chunk。
      if (ready.protocolVersion >= 2) {
        this.negotiatedVersion = 2;
        this.serverV2 = true;
      }
      return degraded
        ? { version: this.negotiatedVersion, degraded: true, reason: 'OMP 仅支持协议 v1，已降级' }
        : { version: this.negotiatedVersion, degraded: false };
    }
    if (ready.protocolVersion >= 2) {
      this.negotiatedVersion = 2;
      this.serverV2 = true;
      return { version: 2, degraded: false };
    }
    throw new OmpRpcError('unsupported', 'OMP RPC 没有双方都支持的协议版本');
  }

  /** 发送单条命令并等待对应 id 的 response。返回 response.data。 */
  request(
    command: string,
    params: Record<string, unknown> = {},
    options: { id?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    this.ensureWritable();
    const id = options.id ?? `req_${++this.sequence}`;
    if (this.pending.has(id)) return Promise.reject(new OmpRpcError('protocol', `OMP RPC 请求 ID 重复：${id}`));
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    const frame: Record<string, unknown> = { ...params, type: command, id };
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = { command, resolve, reject };
      const cleanup = () => {
        if (pending.timer) clearTimeout(pending.timer);
        pending.removeAbort?.();
        this.pending.delete(id);
      };
      const fail = (error: OmpRpcError) => {
        cleanup();
        reject(error);
      };
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          fail(new OmpRpcError('timeout', `OMP RPC 命令 ${command} 超时（${Math.round(timeoutMs / 1000)} 秒）`, {
            command, stderr: this.stderrSummary(),
          }));
        }, timeoutMs);
        pending.timer.unref?.();
      }
      if (options.signal) {
        if (options.signal.aborted) {
          cleanup();
          reject(new OmpRpcError('aborted', `OMP RPC 命令 ${command} 已中止`, { command, cause: options.signal.reason }));
          return;
        }
        const onAbort = () => fail(new OmpRpcError('aborted', `OMP RPC 命令 ${command} 已中止`, {
          command, cause: options.signal?.reason,
        }));
        options.signal.addEventListener('abort', onAbort, { once: true });
        pending.removeAbort = () => options.signal?.removeEventListener('abort', onAbort);
      }
      this.pending.set(id, pending);
      void this.writeFrame(frame).then(undefined, error => {
        if (this.pending.get(id) !== pending) return;
        fail(error instanceof OmpRpcError ? error : new OmpRpcError('disconnected', 'OMP RPC 写入失败', { cause: error }));
      });
    });
  }

  /** 发送无需 response 的帧（extension_ui_response / host_tool_result 等）。 */
  async send(frame: Record<string, unknown>) {
    this.ensureWritable();
    await this.writeFrame(frame);
  }

  private ensureWritable() {
    if (this.closing) throw new OmpRpcError('closed', 'OMP RPC 连接已关闭');
    if (this.fatalError) throw this.fatalError;
    if (!this.child || !this.ready) throw new OmpRpcError('handshake', 'OMP RPC 尚未 ready');
  }

  private async writeFrame(frame: Record<string, unknown>) {
    const child = this.child;
    if (!child || child.stdin.destroyed || child.stdin.writableEnded) {
      throw new OmpRpcError('disconnected', 'OMP RPC 输入通道已关闭');
    }
    const line = JSON.stringify(frame) + '\n';
    const bytes = Buffer.byteLength(line);
    if (bytes > MAX_INPUT_LINE_BYTES) {
      throw new OmpRpcError('protocol', `OMP RPC 输入帧过大（${bytes} 字节，上限 ${MAX_INPUT_LINE_BYTES}）`);
    }
    await new Promise<void>((resolve, reject) => {
      try {
        child.stdin.write(line, error => {
          if (error) {
            reject(new OmpRpcError('disconnected', `OMP RPC 写入失败：${error.message}`, {
              cause: error, stderr: this.stderrSummary(),
            }));
          } else resolve();
        });
      } catch (error) {
        reject(new OmpRpcError('disconnected', 'OMP RPC 写入失败', { cause: error, stderr: this.stderrSummary() }));
      }
    });
  }

  private consume(chunk: Buffer) {
    if (this.fatalError || this.closing) return;
    this.outputBuffer = this.outputBuffer.length ? Buffer.concat([this.outputBuffer, chunk]) : chunk;
    try {
      let offset = 0;
      for (;;) {
        const newline = this.outputBuffer.indexOf(0x0a, offset);
        if (newline < 0) break;
        const lineBuffer = this.outputBuffer.subarray(offset, newline);
        offset = newline + 1;
        if (lineBuffer.length === 0) continue;
        if (lineBuffer.length > this.maxReassembledFrameBytes) {
          throw new OmpRpcError('protocol', `OMP RPC 输出帧超过上限（${lineBuffer.length} 字节）`);
        }
        this.handleLine(lineBuffer);
        if (this.fatalError || this.closing) break;
      }
      if (offset > 0) this.outputBuffer = this.outputBuffer.subarray(offset);
      if (!this.fatalError && !this.closing && this.outputBuffer.length > this.maxReassembledFrameBytes) {
        throw new OmpRpcError('protocol', `OMP RPC 未分帧输出超过上限（${this.outputBuffer.length} 字节）`);
      }
    } catch (error) {
      this.fail(error instanceof OmpRpcError ? error : new OmpRpcError('protocol', 'OMP RPC 输出解析失败', { cause: error }));
    }
  }

  private decodeStrictUtf8(buffer: Buffer, context: string) {
    try {
      return utf8.decode(buffer);
    } catch (error) {
      throw new OmpRpcError('protocol', `OMP RPC ${context}不是合法 UTF-8`, { cause: error });
    }
  }

  private handleLine(lineBuffer: Buffer) {
    const line = this.decodeStrictUtf8(lineBuffer, '输出帧');
    const frame = parseJsonObject(line, '输出帧');
    if (frame.type === 'rpc_chunk') {
      this.handleChunk(frame);
      return;
    }
    if (this.pendingChunk) {
      throw new OmpRpcError('protocol', 'OMP RPC 分块帧序列被其他帧打断');
    }
    this.dispatch(frame);
  }

  private handleChunk(frame: Record<string, unknown>) {
    if (!this.serverV2) {
      throw new OmpRpcError('protocol', 'OMP RPC 在协议 v2 协商前收到 rpc_chunk');
    }
    const chunkId = string(frame.chunkId);
    const index = frame.index;
    const count = frame.count;
    const byteLength = frame.byteLength;
    const data = frame.data;
    if (!chunkId || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 ||
        typeof count !== 'number' || !Number.isSafeInteger(count) || count < 2 || count > MAX_CHUNK_COUNT ||
        typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < MIN_CHUNK_BYTE_LENGTH ||
        byteLength > this.maxReassembledFrameBytes ||
        typeof data !== 'string' || !data || data.length % 4 !== 0 || !BASE64_RE.test(data)) {
      throw new OmpRpcError('protocol', 'OMP RPC rpc_chunk 帧元数据或 base64 非法');
    }
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_CHUNK_DATA_BYTES || bytes.toString('base64') !== data) {
      throw new OmpRpcError('protocol', 'OMP RPC rpc_chunk 数据不是精确 base64 或超过分块上限');
    }
    let pending = this.pendingChunk;
    if (!pending) {
      if (index !== 0) throw new OmpRpcError('protocol', 'OMP RPC rpc_chunk 首个分块 index 必须为 0');
      pending = { chunkId, count, byteLength, nextIndex: 0, chunks: [], receivedBytes: 0 };
      this.pendingChunk = pending;
    } else if (pending.chunkId !== chunkId || pending.count !== count || pending.byteLength !== byteLength) {
      throw new OmpRpcError('protocol', 'OMP RPC rpc_chunk 分块序列元数据不一致');
    }
    if (index !== pending.nextIndex) {
      throw new OmpRpcError('protocol', `OMP RPC rpc_chunk index 顺序错误：期望 ${pending.nextIndex}，收到 ${index}`);
    }
    pending.chunks.push(bytes);
    pending.receivedBytes += bytes.length;
    pending.nextIndex += 1;
    if (pending.receivedBytes > pending.byteLength) {
      throw new OmpRpcError('protocol', 'OMP RPC rpc_chunk 重组数据超过声明长度');
    }
    if (pending.nextIndex < pending.count) return;
    this.pendingChunk = undefined;
    if (pending.receivedBytes !== pending.byteLength) {
      throw new OmpRpcError('protocol', `OMP RPC rpc_chunk 重组长度不符：声明 ${pending.byteLength}，实际 ${pending.receivedBytes}`);
    }
    const joined = Buffer.concat(pending.chunks, pending.receivedBytes);
    const text = this.decodeStrictUtf8(joined, '重组输出帧');
    const reassembled = parseJsonObject(text, '重组输出帧');
    if (reassembled.type === 'rpc_chunk') {
      throw new OmpRpcError('protocol', 'OMP RPC 重组帧不能仍是 rpc_chunk');
    }
    this.dispatch(reassembled);
  }

  private dispatch(frame: Record<string, unknown>) {
    if (!this.readySettled) {
      if (frame.type !== 'ready') {
        throw new OmpRpcError('handshake', 'OMP RPC 首帧不是 ready', { stderr: this.stderrSummary() });
      }
      const info = this.parseReady(frame);
      this.readyInfoValue = info;
      this.readySettled = true;
      this.negotiatedVersion = info.protocolVersion;
      this.serverV2 = info.protocolVersion >= 2;
      if (this.readyTimer) {
        clearTimeout(this.readyTimer);
        this.readyTimer = undefined;
      }
      this.readyDeferred.resolve(info);
      return;
    }

    if (frame.type === 'response') {
      const rawId = frame.id;
      const id = typeof rawId === 'string' ? rawId : typeof rawId === 'number' ? String(rawId) : undefined;
      if (id !== undefined) {
        const pending = this.pending.get(id);
        if (pending) {
          if (pending.timer) clearTimeout(pending.timer);
          pending.removeAbort?.();
          this.pending.delete(id);
          if (frame.success === true) {
            // 服务端在成功响应后立即切到 v2 编码；同一 stdout chunk 的后续行可能马上是 rpc_chunk，
            // 因此必须在 resolve 触发微任务前就允许分块帧，不能等 negotiateProtocol 的 await 继续执行。
            if (pending.command === 'negotiate_protocol' && object(frame.data).protocolVersion === 2) {
              this.serverV2 = true;
              this.negotiatedVersion = 2;
            }
            pending.resolve(frame.data);
          } else {
            pending.reject(new OmpRpcError('response', string(frame.error) || `OMP 拒绝了命令：${pending.command}`, {
              command: pending.command,
              ...(typeof frame.code === 'string' ? { code: frame.code } : {}),
              stderr: this.stderrSummary(),
            }));
          }
        }
      }
    }

    if (this.onEvent) {
      try {
        const result = this.onEvent(frame);
        if (result && typeof (result as Promise<void>).then === 'function') {
          void Promise.resolve(result).catch(error => {
            this.fail(new OmpRpcError('protocol', 'OMP RPC 事件处理失败', { cause: error }));
          });
        }
      } catch (error) {
        throw new OmpRpcError('protocol', 'OMP RPC 事件处理失败', { cause: error });
      }
    }
  }

  private parseReady(frame: Record<string, unknown>): OmpReadyFrame {
    if (frame.protocolVersion !== undefined && positiveInteger(frame.protocolVersion) === undefined) {
      throw new OmpRpcError('protocol', 'OMP RPC ready 帧的 protocolVersion 非法');
    }
    const protocolVersion = positiveInteger(frame.protocolVersion) ?? 1;
    const rawSupported = Array.isArray(frame.supportedProtocolVersions)
      ? frame.supportedProtocolVersions.map(positiveInteger).filter((value): value is number => value !== undefined)
      : [protocolVersion];
    const supportedProtocolVersions = [...new Set(rawSupported)].sort((left, right) => left - right);
    if (!supportedProtocolVersions.length || !supportedProtocolVersions.some(version => version === 1 || version === 2)) {
      throw new OmpRpcError('unsupported', 'OMP RPC ready 帧未声明可支持的协议版本');
    }
    const maxReassembledFrameBytes = positiveInteger(frame.maxReassembledFrameBytes) ?? DEFAULT_MAX_REASSEMBLED_FRAME_BYTES;
    const maxFrameBytes = positiveInteger(frame.maxFrameBytes) ?? 1024 * 1024;
    if (maxReassembledFrameBytes > DEFAULT_MAX_REASSEMBLED_FRAME_BYTES) {
      throw new OmpRpcError('unsupported', 'OMP RPC 声明的重组帧上限超过客户端安全上限');
    }
    return {
      type: 'ready',
      protocolVersion,
      supportedProtocolVersions,
      maxFrameBytes,
      maxReassembledFrameBytes,
      supportsBashExcludeFromContext: frame.supportsBashExcludeFromContext === true,
      raw: frame,
    };
  }

  private fail(error: OmpRpcError, kill = true) {
    if (this.fatalError || this.closing) return;
    this.fatalError = error;
    this.removeAbort?.();
    if (this.exitFallbackTimer) {
      clearTimeout(this.exitFallbackTimer);
      this.exitFallbackTimer = undefined;
    }
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
    }
    if (!this.readySettled) {
      this.readySettled = true;
      this.readyDeferred.reject(error);
    }
    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.removeAbort?.();
      this.pending.delete(id);
      pending.reject(error);
    }
    if (this.pendingChunk) this.pendingChunk = undefined;
    if (kill && this.child && this.child.exitCode === null && this.child.signalCode === null) {
      try { this.child.kill('SIGKILL'); } catch { /* 进程可能已退出。 */ }
      if (this.child.pid) void terminateTree(this.child.pid).catch(() => {});
    }
    if (!this.disconnectedNotified && this.onDisconnect && this.readyInfoValue) {
      this.disconnectedNotified = true;
      try { this.onDisconnect(error); } catch { /* 断开回调失败不覆盖原始连接错误。 */ }
    }
  }

  /** 停止进程并清理全部待处理请求与计时器；可重复调用。 */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
    }
    if (this.exitFallbackTimer) {
      clearTimeout(this.exitFallbackTimer);
      this.exitFallbackTimer = undefined;
    }
    this.removeAbort?.();
    const error = new OmpRpcError('closed', 'OMP RPC 连接已关闭');
    if (!this.readySettled) {
      this.readySettled = true;
      this.readyDeferred.reject(error);
    }
    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.removeAbort?.();
      this.pending.delete(id);
      pending.reject(error);
    }
    this.pendingChunk = undefined;
    const child = this.child;
    this.closePromise = (async () => {
      if (child) {
        try { await stopCli(child); } catch { /* 清理失败不覆盖主流程结果。 */ }
      }
    })();
    return this.closePromise;
  }
}
