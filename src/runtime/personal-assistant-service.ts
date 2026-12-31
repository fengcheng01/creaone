import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  resolveAssistantAuthoritativeEngine,
  type AssistantActionDraft,
  type AssistantDraftConfirm,
  type AssistantDraftConfirmResult,
  type AssistantDraftCreate,
  type AssistantEngineSpec,
  type AssistantMemory,
  type AssistantMemoryCreate,
  type AssistantMemoryPatch,
  type AssistantProfile,
  type AssistantProfilePatch,
  type AssistantProjectTaskCreate,
  type AssistantRunningEngine,
  type AssistantTopic,
  type AssistantUpdatedPayload,
  type AssistantUsageSummary,
  type AssistantWatch,
  type AssistantWatchCreate,
  type AssistantWatchPatch,
  type AssistantWatchTriggerResult,
} from '../shared/personal-assistant.ts';
import { nextScheduleDue } from '../shared/project-control.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { detectGitRepo, git } from '../storage/git-checkpoints.ts';
import { isProvenPrestartNoModelOutcome, PersonalAssistantRepository } from '../storage/personal-assistant-repository.ts';

/** 后台文件探针最大有界读取字节数（256KB）。 */
const MAX_FILE_PROBE_BYTES = 256 * 1024;
/** 后台网络探针最大有界响应字节数（64KB）。 */
const MAX_HTTP_PROBE_BYTES = 64 * 1024;
/** 自动记忆整理默认周期（6 小时）。 */
export const DEFAULT_MEMORY_UPKEEP_INTERVAL_MS = 6 * 60 * 60_000;
/** 调度器异常重试默认基础退避与最大退避（毫秒）。 */
const DEFAULT_SCHEDULER_RETRY_BASE_MS = 100;
const DEFAULT_SCHEDULER_RETRY_MAX_MS = 60_000;

/** 调度器异常诊断事件（供宿主日志记录或测试断言）。 */
export interface AssistantSchedulerErrorEvent {
  phase: 'start' | 'watch_tick' | 'memory_upkeep' | 'reschedule';
  error: unknown;
  message: string;
  consecutiveFailures: number;
  backoffMs: number;
  at: string;
}

/** 条件探针或检查轮次的结构化输出。 */
export interface WatchProbeOutcome {
  status?: 'normal' | 'anomaly' | 'reminder' | 'failed';
  matched: boolean;
  anomaly?: boolean;
  summary: string;
  error?: string;
  evidence?: Record<string, unknown>;
  newCondition?: Record<string, unknown>;
  /** 若该轮次用量已由运行时 TaskUsageTracker 真实上报，避免调度器重复记账。 */
  usageTrackedByRuntime?: boolean;
  /** 仅在启动真实模型/轮次之前即被拦截失败时为 true，允许安全豁免 pending 预占。 */
  noModelExecution?: boolean;
  /** N02：已预绑定 turnId 但 started.ready 在启动前拒绝，允许安全豁免并清理未启动轮次绑定。 */
  prestartFailed?: boolean;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    calls?: number;
    durationMs?: number;
    costUsd?: number | null;
  };
}

export interface WatchCancelledRunRef {
  runId: string;
  taskId: string | null;
  sessionId: string | null;
  queueItemId: string | null;
}

export interface PersonalAssistantServiceOptions {
  store: Store;
  /** 可选时钟注入（默认系统时钟），便于假时钟精准测试调度/补偿/跨日重置。 */
  now?: () => Date;
  /** 可选单调时钟注入（默认 performance.now），用于进程内耗时与墙钟回拨检测。 */
  monotonicNow?: () => number;
  /** 可选自动记忆整理触发间隔（毫秒，默认 6 小时）。 */
  memoryUpkeepIntervalMs?: number;
  /** 停机中止信号。 */
  signal?: AbortSignal;
  /** 全局 SSE 轻量通知广播（仅携带实体 ID 与动作，不含正文或密钥）。 */
  broadcast?: (payload: AssistantUpdatedPayload) => void;
  /** 产生新的 execution_outbox（守望通知或交办任务）后立即唤醒投递服务。 */
  onOutboxCreated?: () => void;
  /** 撤销授权后联动失效内存缓存、通知路由层并清理助手已排队队列项。 */
  onWorkspaceRevoked?: (
    workspaceIds: string[],
    detail: { clearedBindingSessionIds: string[]; cancelledRuns: WatchCancelledRunRef[] },
  ) => void;
  /** 可选自定义轻量条件探针（缺省使用内置文件/Git/HTTP/任务状态探针）。 */
  probeRunner?: (
    watch: AssistantWatch,
    ctx: { now: Date; scheduledFor: string; workspaceRootPath: string | null },
  ) => Promise<WatchProbeOutcome>;
  /** 受限完整轮次检查执行器（由 server.ts 真实装配至 Agent 引擎链路）。 */
  fullTurnRunner?: (
    watch: AssistantWatch,
    ctx: {
      now: Date;
      scheduledFor: string;
      workspaceRootPath: string | null;
      /** K04：启动真实运行时轮次后立即回传 sessionId/turnId，持久绑定计划时点与运行轮次。 */
      onRuntimeTurnStarted?: (info: { sessionId: string; turnId: string }) => void;
    },
  ) => Promise<WatchProbeOutcome>;
  /** 校验并规范化助手底座配置（禁止无效自由文本模型与空厂商共享连接）。 */
  validateEngineSpec?: (spec: AssistantEngineSpec) => AssistantEngineSpec;
  /** 读取指定助手话题当前正在执行轮次的真实底座快照。 */
  getRunningEngine?: (sessionId: string) => AssistantRunningEngine | null;
  /** 可选调度异常诊断回调（未提供时输出 console.error）。 */
  onSchedulerError?: (event: AssistantSchedulerErrorEvent) => void;
  /** 可选调度异常指数退避基础间隔（毫秒，默认 100）。 */
  schedulerRetryBaseMs?: number;
  /** 可选调度异常指数退避最大间隔（毫秒，默认 60000）。 */
  schedulerRetryMaxMs?: number;
}

/** 校验目标路径严格位于指定根目录内部（禁止逃逸）。 */
function isStrictlyWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * 安全解析守望目标文件路径：
 * 彻底禁止绝对路径与 `..` 逃逸；必须绑定已授权工作区根，且解析符号链接后仍严格位于工作区内。
 */
function resolveAuthorizedProbeFile(rawPath: string, workspaceRootPath: string | null): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || !workspaceRootPath) return null;
  if (isAbsolute(trimmed)) return null;
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync.native(workspaceRootPath);
  } catch {
    return null;
  }
  const full = resolve(canonicalRoot, trimmed);
  if (!isStrictlyWithinRoot(canonicalRoot, full)) return null;
  if (existsSync(full)) {
    try {
      const canonicalFile = realpathSync.native(full);
      return isStrictlyWithinRoot(canonicalRoot, canonicalFile) ? canonicalFile : null;
    } catch {
      return null;
    }
  }
  // 目标文件尚不存在时，仍校验最近存在的父目录真实路径没有符号链接逃逸。
  let cursor = dirname(full);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
  try {
    const canonicalParent = realpathSync.native(cursor);
    if (canonicalParent !== canonicalRoot && !isStrictlyWithinRoot(canonicalRoot, canonicalParent)) {
      return null;
    }
  } catch {
    return null;
  }
  return full;
}

/** 有界读取 UTF-8 文件内容（超过上限抛错，避免 OOM）。 */
function readFileBounded(filePath: string, maxBytes: number): string {
  const stat = statSync(filePath);
  if (!stat.isFile()) throw new Error('目标路径不是常规文件');
  if (stat.size > maxBytes) throw new Error(`文件体积超过有界读取上限（${Math.round(maxBytes / 1024)}KB）`);
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(stat.size);
    const bytesRead = readSync(fd, buffer, 0, stat.size, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** 安全读取嵌套 JSON 路径（如 "data.version"）。 */
function readJsonPath(value: unknown, path: string): unknown {
  let cursor = value;
  for (const part of path.split('.').map(s => s.trim()).filter(Boolean)) {
    if (!cursor || typeof cursor !== 'object' || !(part in cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1';
}

function isBlockedMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '0.0.0.0'
    || lower.startsWith('169.254.')
    || lower.startsWith('fe80:')
    || lower.startsWith('[fe80:');
}

/** 校验网络探针 URL 是否处于明确授权的目标列表中并满足协议与 SSRF 护栏。 */
function validateHttpProbeTarget(rawUrl: string, condition: Record<string, unknown>): {
  ok: true; url: URL;
} | {
  ok: false; reason: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'HTTP 探针 URL 格式无效' };
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    return { ok: false, reason: 'HTTP 探针禁止访问链路本地或元数据地址' };
  }
  const allowInsecureLocalhost = condition.allowInsecureLocalhost === true;
  if (parsed.protocol === 'http:') {
    if (!allowInsecureLocalhost || !isLocalhostHostname(parsed.hostname)) {
      return { ok: false, reason: 'HTTP 探针默认仅允许 HTTPS 目标（仅显式允许的本地回环地址可使用 HTTP）' };
    }
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `HTTP 探针不支持协议：${parsed.protocol}` };
  }
  const allowedHost = typeof condition.allowedHost === 'string' && condition.allowedHost.trim()
    ? condition.allowedHost.trim().toLowerCase()
    : '';
  const allowedOrigins = Array.isArray(condition.allowedOrigins)
    ? condition.allowedOrigins
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map(v => v.trim().toLowerCase().replace(/\/+$/u, ''))
    : [];
  if (!allowedHost && allowedOrigins.length === 0) {
    return { ok: false, reason: 'HTTP 探针缺少明确授权的目标（allowedHost 或 allowedOrigins）' };
  }
  const hostMatch = allowedHost ? parsed.host.toLowerCase() === allowedHost || parsed.hostname.toLowerCase() === allowedHost : false;
  const originMatch = allowedOrigins.includes(parsed.origin.toLowerCase());
  if (!hostMatch && !originMatch) {
    return { ok: false, reason: `目标 ${parsed.origin} 不在守望显式授权目标列表内` };
  }
  return { ok: true, url: parsed };
}

/** 流式有界读取 HTTP 响应体，超过上限立即取消流。 */
async function readResponseBounded(res: Response, maxBytes: number): Promise<{
  ok: true; text: string;
} | {
  ok: false; reason: string;
}> {
  const contentLength = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, reason: `响应体声明长度（${contentLength}B）超过有界上限（${maxBytes}B）` };
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, reason: `响应体超过有界上限（${maxBytes}B）` };
    }
    return { ok: true, text };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: `响应体超过有界上限（${maxBytes}B），已中止读取` };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks, total).toString('utf8') };
}

function localDay(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? '01';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** I07：进程内兜底缓存（当 saveWatchOccurrenceEvaluated 本身写入失败时防止同进程重复调用探针）。 */
type CachedWatchEvaluation = {
  watchId: string;
  expectedRevision: number;
  scheduledFor: string;
  observedAt: string;
  outcome: WatchProbeOutcome;
  runtimeSessionId?: string | null;
  runtimeTurnId?: string | null;
  usage: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    costUsd?: number | null;
    _usageDay?: string;
    _usageTimezone?: string;
  };
};

function isWatchConcurrencyError(error: unknown): boolean {
  return error instanceof ApiError && (error.code === 40401 || error.code === 40901);
}

/**
 * V2.1 全局唯一长期个人助手领域服务。
 * 统一负责免打扰分级执行、单事务幂等确认、预算/频率门禁、
 * 真实守望/周期调度与条件探针、并发安全原子通知投递、自动定期记忆整理与授权撤销联动。
 */
export class PersonalAssistantService {
  readonly store: Store;
  readonly repository: PersonalAssistantRepository;
  private readonly now: () => Date;
  private readonly monotonicNow: () => number;
  private lastWallMs: number | null = null;
  private lastMonoMs: number | null = null;
  private readonly memoryUpkeepIntervalMs: number;
  private readonly signal?: AbortSignal;
  private readonly broadcast?: (payload: AssistantUpdatedPayload) => void;
  private readonly onOutboxCreated?: () => void;
  private readonly onWorkspaceRevoked?: PersonalAssistantServiceOptions['onWorkspaceRevoked'];
  private readonly probeRunner?: PersonalAssistantServiceOptions['probeRunner'];
  private readonly fullTurnRunner?: PersonalAssistantServiceOptions['fullTurnRunner'];
  private readonly validateEngineSpec?: PersonalAssistantServiceOptions['validateEngineSpec'];
  private readonly getRunningEngine?: PersonalAssistantServiceOptions['getRunningEngine'];
  private readonly onSchedulerError?: PersonalAssistantServiceOptions['onSchedulerError'];
  private readonly schedulerRetryBaseMs: number;
  private readonly schedulerRetryMaxMs: number;
  /** 记录当前活跃的完整轮次守望检查会话，以便 task_usage 准确计为 kind='watch'。 */
  /** I07：当 saveWatchOccurrenceEvaluated 写盘失败时暂存的同进程兜底评估结果（上限 256 FIFO）。 */
  private readonly inMemoryEvaluatedOccurrences = new Map<string, CachedWatchEvaluation>();
  /** K04/K08：记录正在异步执行 evaluateWatch 的 occurrenceKey，防止被后台旧账收口误标记 abandoned。 */
  private readonly inFlightOccurrenceKeys = new Set<string>();
  private readonly watchCheckSessions = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly onAbort = () => { this.dispose(); };
  private consecutiveSchedulerFailures = 0;
  private lastSchedulerError: AssistantSchedulerErrorEvent | null = null;
  private ticking = false;
  private tickAgain = false;
  private disposed = false;

  constructor(options: PersonalAssistantServiceOptions) {
    this.store = options.store;
    this.repository = new PersonalAssistantRepository(options.store);
    this.now = options.now ?? (() => new Date());
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.memoryUpkeepIntervalMs = Math.max(1_000, options.memoryUpkeepIntervalMs ?? DEFAULT_MEMORY_UPKEEP_INTERVAL_MS);
    this.signal = options.signal;
    this.broadcast = options.broadcast;
    this.onOutboxCreated = options.onOutboxCreated;
    this.onWorkspaceRevoked = options.onWorkspaceRevoked;
    this.probeRunner = options.probeRunner;
    this.fullTurnRunner = options.fullTurnRunner;
    this.validateEngineSpec = options.validateEngineSpec;
    this.getRunningEngine = options.getRunningEngine;
    this.onSchedulerError = options.onSchedulerError;
    this.schedulerRetryBaseMs = Math.max(10, options.schedulerRetryBaseMs ?? DEFAULT_SCHEDULER_RETRY_BASE_MS);
    this.schedulerRetryMaxMs = Math.max(this.schedulerRetryBaseMs, options.schedulerRetryMaxMs ?? DEFAULT_SCHEDULER_RETRY_MAX_MS);
    if (this.signal?.aborted) {
      this.disposed = true;
    } else if (this.signal) {
      this.signal.addEventListener('abort', this.onAbort, { once: true });
    }
  }

  /** 追踪在途异步调度任务，保证 close() 返回前所有数据库回调均已完全结束。 */
  private trackActiveTask<T>(promise: Promise<T>): Promise<T> {
    const tracked: Promise<void> = promise.then(() => undefined, () => undefined).finally(() => {
      this.activeTasks.delete(tracked);
    });
    this.activeTasks.add(tracked);
    return promise;
  }

  /** 为话题补齐真实运行中快照与下一轮权威底座。 */
  private enrichTopic(topic: AssistantTopic, profile?: AssistantProfile): AssistantTopic {
    const p = profile ?? this.repository.getProfile();
    return {
      ...topic,
      runningEngine: this.getRunningEngine?.(topic.sessionId) ?? null,
      nextEngine: resolveAssistantAuthoritativeEngine(p, topic),
    };
  }

  /** 运行态或队列底座变化时，仅对助手话题广播轻量更新通知。 */
  notifyTopicRuntimeChanged(sessionId: string): void {
    if (!this.repository.getTopic(sessionId)) return;
    this.emit({ entity: 'topic', action: 'updated', id: sessionId, topicId: sessionId });
  }

  /** 对外广播全局轻量元数据更新事件（复用 streams.broadcastGlobal）。 */
  emitGlobalEvent(payload: Omit<AssistantUpdatedPayload, 'at'>): void {
    this.emit(payload);
  }

  /** 注册正在执行完整轮次守望检查的隔离会话 ID。 */
  registerWatchCheckSession(sessionId: string): void {
    this.watchCheckSessions.add(sessionId);
  }

  /** 注销完整轮次守望检查会话 ID。 */
  unregisterWatchCheckSession(sessionId: string): void {
    this.watchCheckSessions.delete(sessionId);
  }

  private emit(payload: Omit<AssistantUpdatedPayload, 'at'>) {
    this.broadcast?.({ ...payload, at: this.now().toISOString() });
  }

  /** 获取调度器当前健康与定时器状态快照。 */
  getSchedulerStatus(): {
    timerArmed: boolean;
    consecutiveFailures: number;
    lastError: AssistantSchedulerErrorEvent | null;
  } {
    return {
      timerArmed: Boolean(this.timer),
      consecutiveFailures: this.consecutiveSchedulerFailures,
      lastError: this.lastSchedulerError,
    };
  }

  private computeRetryBackoffMs(failures: number): number {
    const exp = Math.min(10, Math.max(0, failures - 1));
    return Math.min(this.schedulerRetryMaxMs, this.schedulerRetryBaseMs * 2 ** exp);
  }

  private reportSchedulerError(
    phase: AssistantSchedulerErrorEvent['phase'],
    error: unknown,
    backoffMs: number,
  ): void {
    if (this.disposed || this.signal?.aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    const event: AssistantSchedulerErrorEvent = {
      phase,
      error,
      message,
      consecutiveFailures: this.consecutiveSchedulerFailures,
      backoffMs,
      at: this.now().toISOString(),
    };
    this.lastSchedulerError = event;
    if (this.onSchedulerError) {
      try {
        this.onSchedulerError(event);
      } catch {
        // 诊断回调自身异常不能阻断后续调度恢复。
      }
      return;
    }
    console.error(`[personal-assistant] 后台调度异常 (${phase}, 连续失败 ${event.consecutiveFailures} 次, ${backoffMs}ms 后重试): ${message}`);
  }

  /** 执行单次完整调度周期：守望与记忆整理相互隔离，异常记录诊断并按指数退避继续重排；关停时严格退出不重排。 */
  private async runScheduledCycle(source: 'start' | 'timer'): Promise<void> {
    if (this.disposed || this.signal?.aborted) return;
    let cycleHadError = false;
    try {
      if (this.getProfile().proactiveEnabled) {
        await this.tickWatches();
      }
    } catch (error) {
      if (this.disposed || this.signal?.aborted) return;
      cycleHadError = true;
      this.consecutiveSchedulerFailures += 1;
      this.reportSchedulerError(
        source === 'start' ? 'start' : 'watch_tick',
        error,
        this.computeRetryBackoffMs(this.consecutiveSchedulerFailures),
      );
    }
    if (this.disposed || this.signal?.aborted) return;
    try {
      this.tickMemoryUpkeep();
    } catch (error) {
      if (this.disposed || this.signal?.aborted) return;
      cycleHadError = true;
      this.consecutiveSchedulerFailures += 1;
      this.reportSchedulerError(
        'memory_upkeep',
        error,
        this.computeRetryBackoffMs(this.consecutiveSchedulerFailures),
      );
    }
    if (this.disposed || this.signal?.aborted) return;
    // H08：必须先执行重排并确认无异常后才归零连续失败计数，确保 reschedule 自身持续失败也能指数退避。
    const rescheduledOk = this.reschedule(
      cycleHadError ? this.computeRetryBackoffMs(this.consecutiveSchedulerFailures) : undefined,
    );
    if (!cycleHadError && rescheduledOk && !this.disposed && !this.signal?.aborted) {
      this.consecutiveSchedulerFailures = 0;
    }
  }

  private armTimer(waitMs: number): void {
    if (this.disposed || this.signal?.aborted) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.signal?.aborted) return;
      void this.trackActiveTask(this.runScheduledCycle('timer'));
    }, waitMs);
    this.timer.unref?.();
  }

  /** 启动守望与自动记忆整理调度器：立即扫描一次到期项，失败时记录诊断并按退避安排后续恢复。 */
  async start(): Promise<void> {
    if (this.disposed || this.signal?.aborted) return;
    await this.trackActiveTask(this.runScheduledCycle('start'));
  }

  /** 停止调度定时器并阻止后续触发。 */
  dispose(): void {
    this.disposed = true;
    this.tickAgain = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.signal?.removeEventListener('abort', this.onAbort);
  }

  /** 停止定时器并等待所有在途异步 tickWatches/定时回调真正结束，关闭前补刷独立恢复证据，确保重启零丢失。 */
  async close(): Promise<void> {
    this.dispose();
    while (this.activeTasks.size > 0) {
      await Promise.allSettled([...this.activeTasks]);
    }
    // Q03：优雅关闭前尽量把内存或独立恢复证据表中未收口的守望证据补刷入槽位表；失败时不阻断关停并保留独立证据供重启恢复。
    try {
      const mergedKeys = new Set<string>(this.inMemoryEvaluatedOccurrences.keys());
      for (const ev of this.repository.listWatchRecoveryEvidence()) {
        mergedKeys.add(ev.occurrenceKey);
      }
      for (const occurrenceKey of mergedKeys) {
        const entry = this.loadCachedEvaluation(occurrenceKey);
        if (!entry) continue;
        this.reconcileSingleCachedEvidence(occurrenceKey, entry);
      }
    } catch { /* 数据库可能已由调用方关闭或仍处于只读/故障态，忽略以不阻断退出 */ }
  }

  /** 根据库内最早到期守望与自动记忆整理槽位重排定时器（R06：全局关闭主动提醒时排除守望，避免空转）。返回是否正常完成排期。 */
  reschedule(minDelayMs?: number): boolean {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed || this.signal?.aborted) return true;
    let waitMs: number | null = null;
    let succeeded = true;
    try {
      const candidates: number[] = [];
      const profile = this.getProfile();
      if (profile.proactiveEnabled) {
        const nextWatch = this.repository.nextWatchDueAt();
        if (nextWatch) {
          const ms = Date.parse(nextWatch);
          if (Number.isFinite(ms)) candidates.push(ms);
        }
      }
      if (profile.memoryUpkeepEnabled && profile.nextMemoryUpkeepAt) {
        const ms = Date.parse(profile.nextMemoryUpkeepAt);
        if (Number.isFinite(ms)) candidates.push(ms);
      }
      if (!candidates.length) {
        if (minDelayMs !== undefined && (profile.proactiveEnabled || profile.memoryUpkeepEnabled)) {
          waitMs = minDelayMs;
        } else {
          return true;
        }
      } else {
        const earliestMs = Math.min(...candidates);
        const normalWaitMs = Math.max(50, Math.min(60_000, earliestMs - this.now().getTime()));
        waitMs = minDelayMs !== undefined ? Math.max(normalWaitMs, minDelayMs) : normalWaitMs;
      }
    } catch (error) {
      if (this.disposed || this.signal?.aborted) return false;
      succeeded = false;
      this.consecutiveSchedulerFailures += 1;
      const backoffMs = this.computeRetryBackoffMs(this.consecutiveSchedulerFailures);
      this.reportSchedulerError('reschedule', error, backoffMs);
      waitMs = backoffMs;
    }
    this.armTimer(waitMs);
    return succeeded;
  }

  getProfile(): AssistantProfile {
    return this.repository.getProfile();
  }

  updateProfile(patch: AssistantProfilePatch): AssistantProfile {
    let nextPatch = patch;
    if (
      this.validateEngineSpec &&
      (patch.defaultHarnessId !== undefined ||
        patch.defaultProviderId !== undefined ||
        patch.defaultModelId !== undefined ||
        patch.defaultModelSource !== undefined)
    ) {
      const current = this.repository.getProfile();
      const candidate: AssistantEngineSpec = {
        harnessId: patch.defaultHarnessId ?? current.defaultHarnessId,
        providerId: patch.defaultProviderId ?? current.defaultProviderId,
        modelId: patch.defaultModelId ?? current.defaultModelId,
        modelSource: patch.defaultModelSource ?? current.defaultModelSource,
      };
      const normalized = this.validateEngineSpec(candidate);
      nextPatch = {
        ...patch,
        defaultHarnessId: normalized.harnessId,
        defaultProviderId: normalized.providerId,
        defaultModelId: normalized.modelId,
        defaultModelSource: normalized.modelSource,
      };
    }
    const result = this.repository.updateProfile(nextPatch, this.now(), this.memoryUpkeepIntervalMs);
    if (result.revokedWorkspaceIds.length > 0 || result.permissionDowngraded) {
      // 数据库撤权清理已在 updateProfile 单事务内完成；此处仅通知内存队列层。
      this.onWorkspaceRevoked?.(result.revokedWorkspaceIds, {
        clearedBindingSessionIds: result.invalidated.clearedBindingSessionIds,
        cancelledRuns: result.invalidated.cancelledRuns,
      });
      this.emit({
        entity: 'profile',
        action: 'revoked',
        id: result.profile.id,
        revision: result.profile.revision,
      });
      this.reschedule();
    } else {
      this.emit({
        entity: 'profile',
        action: 'updated',
        id: result.profile.id,
        revision: result.profile.revision,
      });
      this.reschedule();
    }
    return result.profile;
  }

  getUsage(date?: Date): AssistantUsageSummary {
    return this.repository.getDailyUsageSummary(date ?? this.now());
  }

  /**
   * 按原始调度规则复算下次到期时间：保留 startAt、间隔相位、最近已执行槽位、
   * cooldownUntil 与截止时间；不把未来首次计划提前，也不覆盖并发更新。
   */
  private recomputeWatchDueAt(watch: AssistantWatch, now: Date): string | null | undefined {
    const rule = watch.rule;
    const nowMs = now.getTime();
    const lastResult = watch.lastResult ?? {};
    let anchorMs = nowMs;
    for (const key of ['at', 'scheduledFor'] as const) {
      const raw = lastResult[key];
      if (typeof raw !== 'string') continue;
      const ms = Date.parse(raw);
      if (Number.isFinite(ms)) anchorMs = Math.max(anchorMs, ms);
    }
    const cooldownMs = watch.cooldownUntil ? Date.parse(watch.cooldownUntil) : NaN;
    const untilRaw = typeof watch.watchCondition.untilAt === 'string' ? watch.watchCondition.untilAt : '';
    const untilMs = untilRaw ? Date.parse(untilRaw) : NaN;
    if (rule.scheduleType === 'once') {
      const runAtMs = Date.parse(rule.runAt);
      if (!Number.isFinite(runAtMs)) return undefined;
      if (runAtMs > nowMs) return new Date(runAtMs).toISOString();
      return undefined;
    }
    let candidateMs: number;
    if (rule.scheduleType === 'interval') {
      const intervalMs = Math.max(60_000, Math.round((rule.everyMinutes ?? 1) * 60_000));
      const lastSlotMs = typeof lastResult.scheduledFor === 'string' ? Date.parse(lastResult.scheduledFor) : NaN;
      const createdMs = Date.parse(watch.createdAt);
      const phaseAnchorMs = rule.startAt ? Date.parse(rule.startAt)
        : Number.isFinite(lastSlotMs) ? lastSlotMs
          : Number.isFinite(createdMs) ? createdMs + intervalMs : NaN;
      if (!Number.isFinite(phaseAnchorMs)) return undefined;
      let steps = Math.floor((anchorMs - phaseAnchorMs) / intervalMs) + 1;
      if (steps < 0) steps = 0;
      candidateMs = phaseAnchorMs + steps * intervalMs;
      if (Number.isFinite(cooldownMs) && cooldownMs > candidateMs) {
        candidateMs += Math.ceil((cooldownMs - candidateMs) / intervalMs) * intervalMs;
      }
    } else {
      const after = new Date(Number.isFinite(cooldownMs) && cooldownMs > anchorMs ? cooldownMs - 1 : anchorMs);
      let next: string | null;
      try {
        next = nextScheduleDue(rule, watch.timezone, after);
      } catch {
        return undefined;
      }
      if (!next) return null;
      candidateMs = Date.parse(next);
    }
    if (!Number.isFinite(candidateMs)) return undefined;
    if (Number.isFinite(untilMs)) candidateMs = Math.min(candidateMs, untilMs);
    if (candidateMs <= nowMs) return undefined;
    return new Date(candidateMs).toISOString();
  }

  /** 检测显著墙钟回拨，按原始调度规则复算被推到未来的到期点，不破坏去重记录与冷却。 */
  private detectAndHealClockRollback(now: Date): void {
    const wallMs = now.getTime();
    const monoMs = this.monotonicNow();
    if (this.lastWallMs !== null && this.lastMonoMs !== null) {
      const wallDelta = wallMs - this.lastWallMs;
      const monoDelta = monoMs - this.lastMonoMs;
      const rolledBack = wallDelta < -5_000 || (monoDelta >= 0 && wallDelta < monoDelta - 5_000);
      if (rolledBack) {
        try {
          const profile = this.getProfile();
          if (profile.memoryUpkeepEnabled && profile.nextMemoryUpkeepAt) {
            const upkeepMs = Date.parse(profile.nextMemoryUpkeepAt);
            if (!Number.isFinite(upkeepMs) || upkeepMs > wallMs + this.memoryUpkeepIntervalMs) {
              const lastMs = profile.lastMemoryUpkeepAt ? Date.parse(profile.lastMemoryUpkeepAt) : NaN;
              const anchorMs = Math.max(wallMs, Number.isFinite(lastMs) ? lastMs : wallMs);
              const healedMs = anchorMs + this.memoryUpkeepIntervalMs;
              if (!Number.isFinite(upkeepMs) || healedMs < upkeepMs) {
                this.repository.healMemoryUpkeepSchedule(profile.nextMemoryUpkeepAt, new Date(healedMs).toISOString(), now);
              }
            }
          }
          for (const watch of this.repository.listWatches()) {
            if (!watch.enabled || !watch.nextDueAt) continue;
            const dueMs = Date.parse(watch.nextDueAt);
            if (!Number.isFinite(dueMs) || dueMs <= wallMs) continue;
            const healed = this.recomputeWatchDueAt(watch, now);
            if (!healed || healed === watch.nextDueAt) continue;
            this.repository.healWatchNextDueAt(watch.id, {
              expectedRevision: watch.revision,
              expectedCursorGeneration: watch.cursorGeneration,
              nextDueAt: healed,
              nowDate: now,
            });
          }
        } catch { /* 时钟校准失败不阻断调度主循环 */ }
      }
    }
    this.lastWallMs = wallMs;
    this.lastMonoMs = monoMs;
  }

  /** 将下次到期时间做下界钳制，防止异常间隔配置形成紧密循环。 */
  private clampNextFutureDue(watch: AssistantWatch, candidate: string | null, now: Date): string | null {
    if (watch.rule.scheduleType === 'once') return null;
    if (!candidate) return null;
    const ms = Date.parse(candidate);
    const minFutureMs = now.getTime() + 60_000;
    if (!Number.isFinite(ms) || ms <= now.getTime()) {
      return new Date(minFutureMs).toISOString();
    }
    return candidate;
  }

  /** 判断当前自动调度资格（已彻底移除每日用量与每日次数配额拦截）。 */
  canRunProactive(
    _kind: 'watch' | 'proactive' | 'memory_upkeep' = 'watch',
    _date?: Date,
  ): { allowed: boolean; reason?: string } {
    return { allowed: true };
  }

  /**
   * 消费运行时真实 `task_usage` 事件流，仅将个人助手话题、守望检查会话和助手交办任务的用量写入 `assistant_usage_turns`。
   * 普通项目会话与普通项目任务绝不混入助手预算统计。
   */
  observeTaskUsage(data: unknown): { recorded: boolean; kind?: 'chat' | 'watch' | 'proactive'; exceeded?: boolean } {
    if (!data || typeof data !== 'object') return { recorded: false };
    const payload = data as Record<string, unknown>;
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
    const turnId = typeof payload.turnId === 'string' ? payload.turnId : '';
    if (!sessionId || !turnId) return { recorded: false };

    let kind: 'chat' | 'watch' | 'proactive' | undefined;
    if (this.watchCheckSessions.has(sessionId)) {
      kind = 'watch';
    } else if (this.repository.isWatchOccurrenceRuntimeTurn(sessionId, turnId)) {
      // K04/P1-2：守望会话反注册、业务已结算或守望已删除后，延迟到达的 task_usage 仍按持久绑定精确识别为 watch。
      kind = 'watch';
    } else {
      const existingKind = this.repository.findExistingUsageTurnKind(sessionId, turnId);
      if (existingKind === 'watch' || existingKind === 'proactive' || existingKind === 'chat') {
        kind = existingKind;
      } else if (this.repository.getTopic(sessionId)) {
        kind = 'chat';
      } else {
        const runRow = this.store.get<{ trigger: string }>(
          'SELECT trigger FROM execution_runs WHERE turn_id=? ORDER BY created_at DESC LIMIT 1',
          turnId,
        );
        if (runRow?.trigger === 'watch') kind = 'watch';
        else if (runRow?.trigger === 'assistant') kind = 'proactive';
      }
    }
    if (!kind) return { recorded: false };

    // 优先消费单一 TaskBudgetLedger 下发的多币种 costSummary 与 knownCostUsd，兼容旧版 payload.costUsd。
    const costSummary = (payload.costSummary && typeof payload.costSummary === 'object')
      ? payload.costSummary as import('../../common/model-pricing.ts').MultiCurrencyCostSummary
      : undefined;
    const rawCostUsd = typeof payload.costUsd === 'number' && Number.isFinite(payload.costUsd)
      ? payload.costUsd
      : (typeof payload.knownCostUsd === 'number' && Number.isFinite(payload.knownCostUsd)
        ? payload.knownCostUsd
        : undefined);
    const usage = {
      calls: typeof payload.calls === 'number' && Number.isFinite(payload.calls) ? payload.calls : 0,
      inputTokens: typeof payload.inputTokens === 'number' && Number.isFinite(payload.inputTokens) ? payload.inputTokens : 0,
      outputTokens: typeof payload.outputTokens === 'number' && Number.isFinite(payload.outputTokens) ? payload.outputTokens : 0,
      durationMs: typeof payload.elapsedMs === 'number' && Number.isFinite(payload.elapsedMs) ? payload.elapsedMs : 0,
      ...(rawCostUsd !== undefined ? { costUsd: rawCostUsd } : {}),
      ...(costSummary ? { costSummary } : {}),
    };
    const revision = typeof payload.revision === 'number' && Number.isFinite(payload.revision) ? payload.revision : 1;
    // P1-1/P1-2：同一事务内落盘真实用量并原子将关联守望槽位的 usage_state 置为 recorded。
    this.repository.recordRuntimeTaskUsageAtomic({ sessionId, turnId, kind, usage, revision }, this.now());
    return { recorded: true, kind };
  }

  /**
   * 定期自动记忆整理触发入口（有界、可暂停、幂等、跨重启保持状态）：
   * 仅当 memoryUpkeepEnabled === true 且已到达持久化 next_memory_upkeep_at 时执行。
   */
  tickMemoryUpkeep(): {
    ran: boolean;
    reason?: string;
    duplicate?: boolean;
    expiredDeleted?: number;
    deduplicated?: number;
  } {
    if (this.disposed || this.signal?.aborted) return { ran: false, reason: 'disposed' };
    const profile = this.getProfile();
    if (!profile.memoryUpkeepEnabled) return { ran: false, reason: 'disabled' };
    const now = this.now();
    this.detectAndHealClockRollback(now);
    const nextSlot = profile.nextMemoryUpkeepAt;
    if (!nextSlot) {
      const scheduled = new Date(now.getTime() + this.memoryUpkeepIntervalMs).toISOString();
      this.repository.setMemoryUpkeepSchedule({ nextAt: scheduled }, now);
      return { ran: false, reason: 'scheduled' };
    }
    const dueMs = Date.parse(nextSlot);
    if (!Number.isFinite(dueMs) || now.getTime() < dueMs) {
      return { ran: false, reason: 'not_due' };
    }
    const nextFutureAt = new Date(now.getTime() + this.memoryUpkeepIntervalMs).toISOString();
    const slotKey = `upkeep:${localDay(now, profile.timezone)}:${nextSlot}`;
    const existing = this.store.get<{ turnId: string }>(
      'SELECT turn_id AS turnId FROM assistant_usage_turns WHERE turn_id=? LIMIT 1',
      slotKey,
    );
    if (existing) {
      this.repository.setMemoryUpkeepSchedule({ nextAt: nextFutureAt }, now);
      return { ran: false, duplicate: true, reason: 'already_ran_for_slot' };
    }
    return this.executeMemoryUpkeep(now, slotKey, nextFutureAt);
  }

  /** 手动/即时执行一次有界记忆整理（不套用自动调度间隔、冷却或每日次数限制）。 */
  runMemoryUpkeep(): {
    ran: boolean;
    reason?: string;
    expiredDeleted?: number;
    deduplicated?: number;
  } {
    const profile = this.getProfile();
    if (!profile.memoryUpkeepEnabled) {
      return { ran: false, reason: '记忆自动整理已停用' };
    }
    const now = this.now();
    const nextFutureAt = new Date(now.getTime() + this.memoryUpkeepIntervalMs).toISOString();
    return this.executeMemoryUpkeep(now, `upkeep:${randomUUID()}`, nextFutureAt);
  }

  private executeMemoryUpkeep(now: Date, turnId: string, nextAt: string) {
    const startedMono = this.monotonicNow();
    const result = this.repository.runMemoryUpkeepAtomic(now, { maxBatch: 200, nextAt });
    try { this.repository.pruneSettledWatchOccurrences(now); } catch { /* 清理失败不影响记忆整理主流程 */ }
    const durationMs = Math.max(0, Math.round(this.monotonicNow() - startedMono));
    const home = this.ensureHomeTopic();
    this.repository.recordUsageTurn({
      sessionId: home.sessionId,
      turnId,
      kind: 'memory_upkeep',
      usage: { calls: 1, durationMs },
    }, now);
    if (result.expiredDeleted > 0 || result.deduplicated > 0) {
      this.emit({ entity: 'memory', action: 'updated', id: 'upkeep' });
    }
    return { ran: true, ...result };
  }

  ensureHomeTopic(): AssistantTopic {
    return this.enrichTopic(this.repository.ensureHomeTopic());
  }

  listTopics(): AssistantTopic[] {
    const profile = this.repository.getProfile();
    return this.repository.listTopics().map((topic) => this.enrichTopic(topic, profile));
  }

  getTopic(sessionId: string): AssistantTopic | null {
    const topic = this.repository.getTopic(sessionId);
    return topic ? this.enrichTopic(topic) : null;
  }

  createTopic(title?: string, workspaceId?: string | null): AssistantTopic {
    const topic = this.enrichTopic(this.repository.createTopic(title, workspaceId));
    this.emit({
      entity: 'topic',
      action: 'created',
      id: topic.sessionId,
      topicId: topic.sessionId,
      workspaceId: topic.workspaceId ?? undefined,
    });
    return topic;
  }

  /** 切换底座：区分本话题临时排队覆盖与助手默认底座。 */
  switchEngine(sessionId: string, scope: 'topic' | 'default', engine: AssistantEngineSpec): {
    topic?: AssistantTopic;
    profile?: AssistantProfile;
  } {
    const normalized = this.validateEngineSpec ? this.validateEngineSpec(engine) : engine;
    if (scope === 'default') {
      const profile = this.updateProfile({
        defaultHarnessId: normalized.harnessId,
        defaultProviderId: normalized.providerId,
        defaultModelId: normalized.modelId,
        defaultModelSource: normalized.modelSource,
      });
      const topic = this.repository.getTopic(sessionId);
      return { profile, topic: topic ? this.enrichTopic(topic, profile) : undefined };
    }
    const topic = this.enrichTopic(this.repository.queueTopicEngine(sessionId, normalized));
    this.emit({ entity: 'topic', action: 'updated', id: topic.sessionId, topicId: topic.sessionId });
    return { topic };
  }

  clearTopicEngine(sessionId: string): AssistantTopic {
    const topic = this.enrichTopic(this.repository.clearTopicEngine(sessionId));
    this.emit({ entity: 'topic', action: 'updated', id: topic.sessionId, topicId: topic.sessionId });
    return topic;
  }

  promoteQueuedTopicEngine(sessionId: string): AssistantTopic | null {
    const topic = this.repository.promoteQueuedTopicEngine(sessionId);
    if (topic) {
      this.emit({ entity: 'topic', action: 'updated', id: topic.sessionId, topicId: topic.sessionId });
    }
    return topic;
  }

  listMemories(filters?: { scope?: string; query?: string; includeExpired?: boolean }): AssistantMemory[] {
    return this.repository.listMemories(filters);
  }

  searchMemoriesForContext(input: { workspaceId?: string | null; query?: string; limit?: number }): AssistantMemory[] {
    return this.repository.searchMemoriesForContext(input);
  }

  createMemory(input: AssistantMemoryCreate): AssistantMemory {
    const memory = this.repository.createMemory(input);
    this.emit({ entity: 'memory', action: 'created', id: memory.id, revision: memory.revision });
    return memory;
  }

  updateMemory(id: string, patch: AssistantMemoryPatch): AssistantMemory {
    const memory = this.repository.updateMemory(id, patch);
    this.emit({ entity: 'memory', action: 'updated', id: memory.id, revision: memory.revision });
    return memory;
  }

  deleteMemory(id: string): { id: string } {
    const result = this.repository.deleteMemory(id);
    this.emit({ entity: 'memory', action: 'deleted', id: result.id });
    return result;
  }

  listWatches(): AssistantWatch[] {
    return this.repository.listWatches();
  }

  createWatch(input: AssistantWatchCreate): { watch: AssistantWatch; duplicate: boolean } {
    const result = this.repository.createWatchIdempotent(input, this.now());
    if (!result.duplicate) {
      this.emit({ entity: 'watch', action: 'created', id: result.watch.id, revision: result.watch.revision });
      this.reschedule();
    }
    return result;
  }

  /** Q03：从内存缓存或独立持久化恢复证据表读取守望未收口证据。 */
  private loadCachedEvaluation(occurrenceKey: string): CachedWatchEvaluation | undefined {
    const inMem = this.inMemoryEvaluatedOccurrences.get(occurrenceKey);
    if (inMem) return inMem;
    try {
      const ev = this.repository.getWatchRecoveryEvidence(occurrenceKey);
      if (!ev) return undefined;
      const rawUsage = ev.usage as Partial<CachedWatchEvaluation['usage']> | null;
      return {
        watchId: ev.watchId,
        expectedRevision: ev.watchRevision,
        scheduledFor: ev.scheduledFor,
        observedAt: ev.observedAt,
        outcome: ev.outcome as unknown as WatchProbeOutcome,
        runtimeSessionId: ev.runtimeSessionId,
        runtimeTurnId: ev.runtimeTurnId,
        usage: {
          calls: rawUsage?.calls ?? 1,
          inputTokens: rawUsage?.inputTokens ?? 0,
          outputTokens: rawUsage?.outputTokens ?? 0,
          durationMs: rawUsage?.durationMs ?? 0,
          ...(rawUsage?.costUsd !== undefined ? { costUsd: rawUsage.costUsd } : {}),
          _usageDay: ev.usageDay,
          _usageTimezone: ev.usageTimezone,
        },
      };
    } catch {
      return undefined;
    }
  }

  /** Q03：将内存守望评估证据同步落盘到独立恢复证据表（返回是否落盘成功）。 */
  private persistWatchRecoveryEvidence(occurrenceKey: string, entry: CachedWatchEvaluation): boolean {
    try {
      const evidenceSessionId = typeof entry.outcome.evidence?.sessionId === 'string' && entry.outcome.evidence.sessionId
        ? entry.outcome.evidence.sessionId : null;
      const evidenceTurnId = typeof entry.outcome.evidence?.turnId === 'string' && entry.outcome.evidence.turnId
        ? entry.outcome.evidence.turnId : null;
      const rtSessionId = entry.runtimeSessionId ?? evidenceSessionId;
      const rtTurnId = entry.runtimeTurnId ?? evidenceTurnId;
      const usageTimezone = entry.usage._usageTimezone || this.getProfile().timezone;
      const usageDay = entry.usage._usageDay || localDay(new Date(entry.observedAt), usageTimezone);
      this.repository.upsertWatchRecoveryEvidence({
        occurrenceKey,
        watchId: entry.watchId,
        watchRevision: entry.expectedRevision,
        scheduledFor: entry.scheduledFor,
        observedAt: entry.observedAt,
        usageDay,
        usageTimezone,
        usageTrackedByRuntime: entry.outcome.usageTrackedByRuntime === true,
        noModelExecution: entry.outcome.noModelExecution === true,
        prestartFailed: entry.outcome.prestartFailed === true,
        runtimeSessionId: rtSessionId,
        runtimeTurnId: rtTurnId,
        outcome: entry.outcome as unknown as Record<string, unknown>,
        usage: entry.usage as unknown as Record<string, unknown>,
      }, this.now());
      return true;
    } catch {
      return false;
    }
  }

  /** Q03：单条守望证据的统一补刷与 stale 收口逻辑（供改名/删除、关闭前补刷、重启恢复共用）。 */
  private reconcileSingleCachedEvidence(occurrenceKey: string, entry: CachedWatchEvaluation): {
    deferred: boolean;
    settled: boolean;
  } {
    let persisted: ReturnType<PersonalAssistantRepository['getWatchOccurrence']>;
    try {
      persisted = this.repository.getWatchOccurrence(occurrenceKey);
    } catch {
      return { deferred: true, settled: false };
    }
    if (!persisted || persisted.usageState === 'recorded' || persisted.usageState === 'waived') {
      this.inMemoryEvaluatedOccurrences.delete(occurrenceKey);
      try { this.repository.deleteWatchRecoveryEvidence(occurrenceKey); } catch { /* 忽略次生清理异常 */ }
      return { deferred: false, settled: true };
    }
    const evidenceSessionId = typeof entry.outcome.evidence?.sessionId === 'string' && entry.outcome.evidence.sessionId
      ? entry.outcome.evidence.sessionId : null;
    const evidenceTurnId = typeof entry.outcome.evidence?.turnId === 'string' && entry.outcome.evidence.turnId
      ? entry.outcome.evidence.turnId : null;
    const rtSessionId = persisted.runtimeSessionId ?? entry.runtimeSessionId ?? evidenceSessionId;
    const rtTurnId = persisted.runtimeTurnId ?? entry.runtimeTurnId ?? evidenceTurnId;
    try {
      this.repository.saveWatchOccurrenceEvaluated(occurrenceKey, {
        observedAt: entry.observedAt,
        outcome: entry.outcome as unknown as Record<string, unknown>,
        usage: entry.usage as unknown as Record<string, unknown>,
        runtimeSessionId: rtSessionId,
        runtimeTurnId: rtTurnId,
      }, this.now());
    } catch {
      return { deferred: true, settled: false };
    }
    // 槽位若已因改名/暂停/删除变为 stale，在成功落盘后立即完成最终收口并释放独立证据表。
    let watch: AssistantWatch | null = null;
    try { watch = this.repository.getWatch(persisted.watchId); } catch { /* 忽略 */ }
    const isStale = !watch || !watch.enabled || watch.revision !== persisted.watchRevision;
    if (!isStale) return { deferred: false, settled: false };
    const staleReason = !watch ? 'watch_deleted' : watch.revision !== persisted.watchRevision ? 'watch_revision_changed' : 'watch_paused';
    let refreshed: ReturnType<PersonalAssistantRepository['getWatchOccurrence']>;
    try {
      refreshed = this.repository.getWatchOccurrence(occurrenceKey);
    } catch {
      return { deferred: true, settled: false };
    }
    if (!refreshed || refreshed.usageState === 'recorded' || refreshed.usageState === 'waived') {
      try {
        this.repository.abandonWatchOccurrence(occurrenceKey, staleReason, this.now(), refreshed?.usageState === 'waived' ? 'waived' : 'recorded');
      } catch {
        return { deferred: true, settled: false };
      }
      this.inMemoryEvaluatedOccurrences.delete(occurrenceKey);
      try { this.repository.deleteWatchRecoveryEvidence(occurrenceKey); } catch { /* 忽略 */ }
      return { deferred: false, settled: true };
    }
    if (this.repository.hasRecordedWatchUsage(occurrenceKey, rtSessionId, rtTurnId)) {
      try {
        this.repository.abandonWatchOccurrence(occurrenceKey, staleReason, this.now(), 'recorded');
      } catch {
        return { deferred: true, settled: false };
      }
      this.inMemoryEvaluatedOccurrences.delete(occurrenceKey);
      try { this.repository.deleteWatchRecoveryEvidence(occurrenceKey); } catch { /* 忽略 */ }
      return { deferred: false, settled: true };
    }
    if (isProvenPrestartNoModelOutcome(entry.outcome as unknown as Record<string, unknown>, rtTurnId)) {
      try {
        this.repository.abandonWatchOccurrence(occurrenceKey, staleReason, this.now(), 'waived', Boolean(rtTurnId));
      } catch {
        return { deferred: true, settled: false };
      }
      this.inMemoryEvaluatedOccurrences.delete(occurrenceKey);
      try { this.repository.deleteWatchRecoveryEvidence(occurrenceKey); } catch { /* 忽略 */ }
      return { deferred: false, settled: true };
    }
    if (rtTurnId) {
      try {
        this.repository.abandonWatchOccurrence(occurrenceKey, staleReason, this.now());
      } catch {
        return { deferred: true, settled: false };
      }
      this.inMemoryEvaluatedOccurrences.delete(occurrenceKey);
      try { this.repository.deleteWatchRecoveryEvidence(occurrenceKey); } catch { /* 忽略 */ }
      return { deferred: false, settled: true };
    }
    return { deferred: false, settled: false };
  }

  /**
   * P04/P05/Q03：修改或删除守望前，先尽力把内存及独立证据表中的结果刷入槽位表；
   * 若落盘失败但独立证据表持久化成功，则返回受保护集合供仓储跳过提前 abandon/删除；
   * 若连独立证据表也无法可靠保存，明确抛 40901 阻止丢失记账依据。
   */
  private flushCachedWatchOccurrencesForWatch(watchId: string): Set<string> {
    const deferred = new Set<string>();
    const candidateKeys = new Set<string>();
    for (const [k, entry] of this.inMemoryEvaluatedOccurrences) {
      if (entry.watchId === watchId) candidateKeys.add(k);
    }
    try {
      for (const ev of this.repository.listWatchRecoveryEvidence(watchId)) {
        candidateKeys.add(ev.occurrenceKey);
      }
    } catch { /* 独立表暂时不可读时继续处理内存项 */ }

    for (const occurrenceKey of candidateKeys) {
      const entry = this.loadCachedEvaluation(occurrenceKey);
      if (!entry) continue;
      const res = this.reconcileSingleCachedEvidence(occurrenceKey, entry);
      if (res.deferred) {
        const persistedDurably = this.persistWatchRecoveryEvidence(occurrenceKey, entry);
        if (!persistedDurably) {
          throw new ApiError(40901, '守望记账证据暂无法可靠落盘，请稍后重试修改或删除');
        }
        deferred.add(occurrenceKey);
      }
    }
    return deferred;
  }

  updateWatch(id: string, patch: AssistantWatchPatch): AssistantWatch {
    const deferAbandonOccurrenceKeys = this.flushCachedWatchOccurrencesForWatch(id);
    const watch = this.repository.updateWatch(id, patch, this.now(), { deferAbandonOccurrenceKeys });
    this.emit({ entity: 'watch', action: 'updated', id: watch.id, revision: watch.revision });
    this.reschedule();
    return watch;
  }

  deleteWatch(id: string): { id: string } {
    const deferAbandonOccurrenceKeys = this.flushCachedWatchOccurrencesForWatch(id);
    const result = this.repository.deleteWatch(id, this.now(), { deferAbandonOccurrenceKeys });
    // P04/P05：仅清理已不在保护集且已彻底删除/完成记账的缓存条目，严禁按 watchId 盲删未落盘证据。
    for (const [key, entry] of this.inMemoryEvaluatedOccurrences) {
      if (entry.watchId !== id || deferAbandonOccurrenceKeys.has(key)) continue;
      const latest = this.repository.getWatchOccurrence(key);
      if (!latest || latest.usageState === 'recorded' || latest.usageState === 'waived') {
        this.inMemoryEvaluatedOccurrences.delete(key);
      }
    }
    this.emit({ entity: 'watch', action: 'deleted', id: result.id });
    this.reschedule();
    return result;
  }

  /** 原子触发条件守望命中（同事务生成 execution_runs + outbox + 推进游标 + 停用）。 */
  triggerWatch(watchId: string, input: {
    occurrenceKey: string;
    expectedRevision?: number;
    scheduledFor?: string;
    summary: string;
    evidence?: Record<string, unknown>;
    newCondition?: Record<string, unknown>;
    notifyPayload?: Record<string, unknown>;
  }): AssistantWatchTriggerResult {
    const result = this.repository.triggerWatchAtomic(watchId, input, this.now());
    if (result.triggered) {
      this.emit({ entity: 'watch', action: 'triggered', id: result.watch.id, revision: result.watch.revision });
      this.onOutboxCreated?.();
    }
    this.reschedule();
    return result;
  }

  /** 执行内置真实条件探针或纯提醒检查（严格区分纯提醒与实际检查，严禁伪装失败或异常）。 */
  private async evaluateWatch(
    watch: AssistantWatch,
    ctx: { now: Date; scheduledFor: string; workspaceRootPath: string | null },
    occurrenceKey?: string,
  ): Promise<WatchProbeOutcome> {
    if (watch.checkMode === 'full_turn') {
      if (!this.fullTurnRunner) {
        return {
          status: 'failed',
          matched: false,
          anomaly: false,
          error: '当前运行时未接入受限完整轮次执行器',
          summary: '无法执行完整轮次检查，请核对运行时配置',
        };
      }
      return this.fullTurnRunner(watch, {
        ...ctx,
        ...(occurrenceKey ? {
          onRuntimeTurnStarted: ({ sessionId, turnId }) => {
            try {
              this.repository.bindWatchOccurrenceRuntimeTurn(occurrenceKey, sessionId, turnId, this.now());
            } catch { /* 绑定失败不中断运行，后续评估结果仍携带 evidence.sessionId/turnId 兜底 */ }
          },
        } : {}),
      });
    }
    if (this.probeRunner) {
      return this.probeRunner(watch, ctx);
    }
    const condition = watch.watchCondition ?? {};
    const probeType = typeof condition.probeType === 'string' ? condition.probeType : '';

    // 区分纯定时提醒与需要真实判定异常的周期检查。
    if (!probeType && watch.kind === 'periodic') {
      if (watch.notifyPolicy === 'always' || condition.reminderOnly === true) {
        return {
          status: 'reminder',
          matched: true,
          anomaly: false,
          summary: watch.prompt,
          evidence: { kind: 'reminder', scheduledFor: ctx.scheduledFor },
        };
      }
      return {
        status: 'failed',
        matched: false,
        anomaly: false,
        error: '周期计划设为“仅异常通知”，但未配置条件探针或完整轮次检查',
        summary: '配置缺失，无法判定是否存在异常',
      };
    }

    // 文件存在探针：严格限定在已授权工作区内部，禁止绝对路径与逃逸。
    if (probeType === 'file_exists') {
      if (!watch.workspaceId || !this.repository.isWorkspaceAuthorized(watch.workspaceId)) {
        return { status: 'failed', matched: false, anomaly: false, error: '文件探针必须绑定已授权工作区', summary: '未授权工作区' };
      }
      const target = typeof condition.path === 'string' ? condition.path : '';
      const resolved = resolveAuthorizedProbeFile(target, ctx.workspaceRootPath);
      if (!resolved) {
        return { status: 'failed', matched: false, anomaly: false, error: '文件探针仅允许授权工作区内的相对路径', summary: '路径非法或越界' };
      }
      const exists = existsSync(resolved);
      return {
        status: exists ? 'anomaly' : 'normal',
        matched: exists,
        anomaly: exists,
        summary: exists ? `检测到目标文件已出现：${target}` : `目标文件尚未出现：${target}`,
        evidence: { probeType, path: target, exists },
      };
    }

    // 文件内容匹配探针：有界读取（256KB），严格限定已授权工作区。
    if (probeType === 'file_contains') {
      if (!watch.workspaceId || !this.repository.isWorkspaceAuthorized(watch.workspaceId)) {
        return { status: 'failed', matched: false, anomaly: false, error: '文件探针必须绑定已授权工作区', summary: '未授权工作区' };
      }
      const target = typeof condition.path === 'string' ? condition.path : '';
      const needle = typeof condition.pattern === 'string' ? condition.pattern : '';
      const resolved = resolveAuthorizedProbeFile(target, ctx.workspaceRootPath);
      if (!resolved || !needle) {
        return { status: 'failed', matched: false, anomaly: false, error: '文件内容探针参数不完整或路径越界', summary: '探针参数无效' };
      }
      if (!existsSync(resolved)) {
        return { status: 'normal', matched: false, anomaly: false, summary: `目标文件不存在：${target}` };
      }
      const content = readFileBounded(resolved, MAX_FILE_PROBE_BYTES);
      const matched = condition.isRegex === true
        ? new RegExp(needle, 'u').test(content)
        : content.includes(needle);
      return {
        status: matched ? 'anomaly' : 'normal',
        matched,
        anomaly: matched,
        summary: matched ? `文件 ${target} 已命中条件「${needle}」` : `文件 ${target} 尚未命中条件`,
        evidence: { probeType, path: target, pattern: needle, matched },
      };
    }

    // 文件修改时间变化探针：严格限定已授权工作区。
    if (probeType === 'file_mtime') {
      if (!watch.workspaceId || !this.repository.isWorkspaceAuthorized(watch.workspaceId)) {
        return { status: 'failed', matched: false, anomaly: false, error: '文件探针必须绑定已授权工作区', summary: '未授权工作区' };
      }
      const target = typeof condition.path === 'string' ? condition.path : '';
      const resolved = resolveAuthorizedProbeFile(target, ctx.workspaceRootPath);
      if (!resolved) {
        return { status: 'failed', matched: false, anomaly: false, error: '文件探针仅允许授权工作区内的相对路径', summary: '路径非法或越界' };
      }
      if (!existsSync(resolved)) {
        return { status: 'normal', matched: false, anomaly: false, summary: `目标文件不存在：${target}` };
      }
      const mtimeMs = Math.floor(statSync(resolved).mtimeMs);
      const baseline = typeof condition.baselineMtimeMs === 'number' ? condition.baselineMtimeMs : null;
      if (baseline === null) {
        return {
          status: 'normal',
          matched: false,
          anomaly: false,
          summary: `已建立文件修改时间基线：${target}`,
          newCondition: { ...condition, baselineMtimeMs: mtimeMs },
        };
      }
      const changed = mtimeMs > baseline;
      return {
        status: changed ? 'anomaly' : 'normal',
        matched: changed,
        anomaly: changed,
        summary: changed ? `检测到文件 ${target} 已更新` : `文件 ${target} 未发生变化`,
        evidence: { probeType, path: target, baselineMtimeMs: baseline, mtimeMs },
        newCondition: changed ? { ...condition, baselineMtimeMs: mtimeMs } : undefined,
      };
    }

    // Git 分支/HEAD 变化探针：严格限定已授权工作区。
    if (probeType === 'git_head') {
      if (!watch.workspaceId || !this.repository.isWorkspaceAuthorized(watch.workspaceId) || !ctx.workspaceRootPath) {
        return { status: 'failed', matched: false, anomaly: false, error: 'Git 探针缺少已授权项目根目录', summary: '未授权工作区' };
      }
      const repo = detectGitRepo(ctx.workspaceRootPath);
      if (!repo) return { status: 'failed', matched: false, anomaly: false, error: '目标目录不是有效的 Git 仓库', summary: '无效 Git 仓库' };
      const ref = typeof condition.ref === 'string' && condition.ref.trim() ? condition.ref.trim() : 'HEAD';
      const sha = (await git(repo, ['rev-parse', '--verify', ref])).toString('utf8').trim();
      const lastSha = typeof condition.lastSha === 'string' ? condition.lastSha : null;
      if (!lastSha) {
        return {
          status: 'normal',
          matched: false,
          anomaly: false,
          summary: `已记录 ${ref} 基线提交 ${sha.slice(0, 8)}`,
          newCondition: { ...condition, lastSha: sha },
        };
      }
      const changed = sha !== lastSha;
      return {
        status: changed ? 'anomaly' : 'normal',
        matched: changed,
        anomaly: changed,
        summary: changed ? `检测到 ${ref} 提交更新：${lastSha.slice(0, 8)} → ${sha.slice(0, 8)}` : `${ref} 无新提交`,
        evidence: { probeType, ref, previousSha: lastSha, sha },
        newCondition: changed ? { ...condition, lastSha: sha } : undefined,
      };
    }

    // Git Tag 变化探针（按版本号倒序并支持 knownTags 集合，避免同秒创建的轻量标签排序并列）。
    if (probeType === 'git_tag') {
      if (!watch.workspaceId || !this.repository.isWorkspaceAuthorized(watch.workspaceId) || !ctx.workspaceRootPath) {
        return { status: 'failed', matched: false, anomaly: false, error: 'Git Tag 探针缺少已授权项目根目录', summary: '未授权工作区' };
      }
      const repo = detectGitRepo(ctx.workspaceRootPath);
      if (!repo) return { status: 'failed', matched: false, anomaly: false, error: '目标目录不是有效的 Git 仓库', summary: '无效 Git 仓库' };
      const rawTags = (await git(repo, ['tag', '--sort=-creatordate', '--sort=-v:refname'])).toString('utf8').trim();
      const tags = rawTags ? rawTags.split(/\r?\n/u).map(t => t.trim()).filter(Boolean) : [];
      const latestTag = tags[0] ?? '';
      const lastTag = typeof condition.lastTag === 'string' ? condition.lastTag : null;
      const knownTags = Array.isArray(condition.knownTags)
        ? condition.knownTags.filter((t): t is string => typeof t === 'string')
        : (lastTag ? [lastTag] : null);
      if (knownTags === null) {
        return {
          status: 'normal',
          matched: false,
          anomaly: false,
          summary: latestTag ? `已记录最新标签 ${latestTag}` : '暂无标签，已建立空基线',
          newCondition: { ...condition, lastTag: latestTag, knownTags: tags },
        };
      }
      const knownSet = new Set(knownTags);
      const newTags = tags.filter(t => !knownSet.has(t));
      const changed = newTags.length > 0;
      return {
        status: changed ? 'anomaly' : 'normal',
        matched: changed,
        anomaly: changed,
        summary: changed ? `检测到新发布标签：${newTags.join(', ')}` : '暂无新发布标签',
        evidence: { probeType, previousTag: lastTag, latestTag: newTags[0] ?? latestTag, newTags },
        newCondition: changed ? { ...condition, lastTag: newTags[0] ?? latestTag, knownTags: tags } : undefined,
      };
    }

    // HTTP 状态码 / JSON 字段探针：显式授权目标 + 禁止元数据/重定向逃逸 + 64KB 流式有界读取。
    if (probeType === 'http_status' || probeType === 'http_json') {
      const rawUrl = typeof condition.url === 'string' ? condition.url : '';
      const validated = validateHttpProbeTarget(rawUrl, condition);
      if (!validated.ok) {
        return { status: 'failed', matched: false, anomaly: false, error: validated.reason, summary: validated.reason };
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Math.min(15_000, Math.max(500, Number(condition.timeoutMs ?? 8_000))));
      try {
        const res = await fetch(validated.url, { signal: controller.signal, redirect: 'error' });
        if (probeType === 'http_status') {
          await res.body?.cancel().catch(() => {});
          const expected = typeof condition.expectedStatus === 'number' ? condition.expectedStatus : 200;
          const matched = condition.matchOnMismatch === true ? res.status !== expected : res.status === expected;
          return {
            status: matched ? 'anomaly' : 'normal',
            matched,
            anomaly: matched,
            summary: matched ? `接口 ${validated.url.toString()} 返回状态 ${res.status}（符合守望条件）` : `接口 ${validated.url.toString()} 状态 ${res.status}`,
            evidence: { probeType, url: validated.url.toString(), status: res.status, expectedStatus: expected },
          };
        }
        const bounded = await readResponseBounded(res, MAX_HTTP_PROBE_BYTES);
        if (!bounded.ok) {
          return { status: 'failed', matched: false, anomaly: false, error: bounded.reason, summary: bounded.reason };
        }
        let body: unknown;
        try {
          body = JSON.parse(bounded.text);
        } catch {
          return { status: 'failed', matched: false, anomaly: false, error: 'HTTP 响应体不是有效 JSON', summary: 'JSON 解析失败' };
        }
        const jsonPath = typeof condition.jsonPath === 'string' ? condition.jsonPath : '';
        const actual = jsonPath ? readJsonPath(body, jsonPath) : body;
        const expected = condition.expectedValue;
        const matched = expected !== undefined ? actual === expected : Boolean(actual);
        return {
          status: matched ? 'anomaly' : 'normal',
          matched,
          anomaly: matched,
          summary: matched ? `接口 ${validated.url.toString()} 字段 ${jsonPath || '$'} 命中条件` : `接口 ${validated.url.toString()} 字段未命中条件`,
          evidence: { probeType, url: validated.url.toString(), jsonPath, actual, expected },
        };
      } finally {
        clearTimeout(timeout);
      }
    }

    // 项目任务状态探针：无论 watch.workspaceId 是否为空，目标任务所在工作区均必须处于当前授权白名单。
    if (probeType === 'workspace_task_status') {
      const taskId = typeof condition.taskId === 'string' ? condition.taskId : '';
      const statuses = Array.isArray(condition.statuses)
        ? condition.statuses.filter((s): s is string => typeof s === 'string')
        : ['done', 'failed', 'pending_acceptance'];
      if (!taskId) {
        return { status: 'failed', matched: false, anomaly: false, error: '任务状态探针缺少 taskId', summary: '探针参数无效' };
      }
      const row = this.store.get<{ status: string; title: string; workspaceId: string }>(
        'SELECT status, title, workspace_id AS workspaceId FROM project_tasks WHERE id=? LIMIT 1',
        taskId,
      );
      if (!row) return { status: 'failed', matched: false, anomaly: false, error: `任务不存在：${taskId}`, summary: '目标任务不存在' };
      if (!this.repository.isWorkspaceAuthorized(row.workspaceId)) {
        return { status: 'failed', matched: false, anomaly: false, error: '目标任务所在项目未获授权', summary: '未授权项目任务' };
      }
      if (watch.workspaceId && row.workspaceId !== watch.workspaceId) {
        return { status: 'failed', matched: false, anomaly: false, error: '目标任务不属于守望绑定项目', summary: '跨项目越界拒绝' };
      }
      const matched = statuses.includes(row.status);
      return {
        status: matched ? 'anomaly' : 'normal',
        matched,
        anomaly: matched,
        summary: matched ? `任务「${row.title}」已进入状态：${row.status}` : `任务「${row.title}」当前状态：${row.status}`,
        evidence: { probeType, taskId, status: row.status, expectedStatuses: statuses },
      };
    }

    return {
      status: 'failed',
      matched: false,
      anomaly: false,
      error: probeType ? `不支持的探针类型：${probeType}` : '守望尚未配置可执行的条件探针',
      summary: probeType ? `不支持的探针类型：${probeType}` : '配置缺失',
    };
  }

  /**
   * I06/I07：到期守望/周期计划调度主循环：
   * - 按计划时点通过 assistant_watch_occurrences 持久化推进 claimed -> evaluated -> usage_recorded -> settled；
   * - 故障恢复或服务重启后优先续跑记账与结算，不重跑探针、不丢短暂命中；
   * - 每次结算一律使用当前实时时钟重检 until_at 截止线、开关、授权与版本，过期只停用不发通知。
   */
  async tickWatches(): Promise<{ checked: number; triggered: number; skipped: number; failed: number }> {
    if (this.disposed || this.signal?.aborted) {
      return { checked: 0, triggered: 0, skipped: 0, failed: 0 };
    }
    if (this.ticking) {
      this.tickAgain = true;
      return { checked: 0, triggered: 0, skipped: 0, failed: 0 };
    }
    this.ticking = true;
    return this.trackActiveTask((async () => {
      let checked = 0;
      let triggered = 0;
      let skipped = 0;
      let failed = 0;
      let firstStorageError: unknown;
      const rememberEvaluation = (occurrenceKey: string, entry: CachedWatchEvaluation) => {
        this.inMemoryEvaluatedOccurrences.set(occurrenceKey, entry);
        // Q03：同步尽力落盘至独立恢复证据表，确保关闭/重启/改名/删除均不丢失记账依据。
        this.persistWatchRecoveryEvidence(occurrenceKey, entry);
        if (this.inMemoryEvaluatedOccurrences.size <= 256) return;
        const oldest = this.inMemoryEvaluatedOccurrences.keys().next().value;
        if (oldest !== undefined) this.inMemoryEvaluatedOccurrences.delete(oldest);
      };
      const extractRuntimeTurn = (
        outcome: WatchProbeOutcome,
        persistedRec?: { runtimeSessionId: string | null; runtimeTurnId: string | null } | null,
        cachedRec?: CachedWatchEvaluation | null,
      ): { sessionId: string | null; turnId: string | null } => {
        const evidenceSessionId = typeof outcome.evidence?.sessionId === 'string' && outcome.evidence.sessionId
          ? outcome.evidence.sessionId : null;
        const evidenceTurnId = typeof outcome.evidence?.turnId === 'string' && outcome.evidence.turnId
          ? outcome.evidence.turnId : null;
        return {
          sessionId: persistedRec?.runtimeSessionId ?? cachedRec?.runtimeSessionId ?? evidenceSessionId,
          turnId: persistedRec?.runtimeTurnId ?? cachedRec?.runtimeTurnId ?? evidenceTurnId,
        };
      };
      let budgetStateUncertain = false;
      let deferredDueToUncertainBudget = false;
      let waivedInBatch = false;
      /** K05/K08/P1-2/O03/P04/P05：收口所有已删除、已改版、已暂停或已跨槽位的待恢复守望记录（按独立 usage_state 收口，优先保护未落盘缓存真相）。 */
      const reconcileStaleWatchOccurrences = () => {
        const pendingList = this.repository.listPendingWatchOccurrences();
        for (const occ of pendingList) {
          if (this.disposed || this.signal?.aborted) break;
          if (this.inFlightOccurrenceKeys.has(occ.occurrenceKey)) continue;
          const currentSlotKey = occ.currentNextDueAt
            ? `watch:${occ.watchId}:${occ.currentNextDueAt}:gen${occ.currentCursorGeneration ?? 0}`
            : null;
          const isStale = !occ.watchExists
            || occ.watchRevision !== occ.currentRevision
            || !occ.currentEnabled
            || (currentSlotKey !== null && occ.occurrenceKey !== currentSlotKey);
          if (!isStale) continue;
          const staleReason = !occ.watchExists
            ? 'watch_deleted'
            : occ.watchRevision !== occ.currentRevision
              ? 'watch_revision_changed'
              : !occ.currentEnabled
                ? 'watch_paused'
                : 'watch_slot_superseded';
          const cached = this.loadCachedEvaluation(occ.occurrenceKey);
          let effectivePhase = occ.phase;
          let effectiveUsageState = occ.usageState;
          let effectiveOutcome = (occ.outcome as WatchProbeOutcome | null) ?? cached?.outcome ?? null;
          let effectiveRt = effectiveOutcome
            ? extractRuntimeTurn(effectiveOutcome, occ, cached)
            : { sessionId: occ.runtimeSessionId ?? cached?.runtimeSessionId ?? null, turnId: occ.runtimeTurnId ?? cached?.runtimeTurnId ?? null };
          const tzProfile = this.getProfile().timezone;
          const slotDay = occ.usageDay ?? cached?.usage._usageDay ?? localDay(new Date(occ.observedAt ?? cached?.observedAt ?? occ.createdAt), occ.usageTimezone ?? cached?.usage._usageTimezone ?? tzProfile);

          // P04/P05：先用内存真相补写未落盘的 evaluated 结果或缺失的 runtime_turn_id（同事务校正跨午夜早到快照）。
          if (cached && (effectivePhase === 'claimed' || !occ.outcome || (effectiveRt.turnId && !occ.runtimeTurnId))) {
            const beforeRecordedDay = effectiveRt.turnId
              ? this.repository.getRecordedWatchUsageDay(effectiveRt.sessionId, effectiveRt.turnId)
              : null;
            try {
              this.repository.saveWatchOccurrenceEvaluated(occ.occurrenceKey, {
                observedAt: cached.observedAt,
                outcome: cached.outcome as unknown as Record<string, unknown>,
                usage: cached.usage as unknown as Record<string, unknown>,
                runtimeSessionId: effectiveRt.sessionId,
                runtimeTurnId: effectiveRt.turnId,
              }, this.now());
              const refreshed = this.repository.getWatchOccurrence(occ.occurrenceKey);
              if (refreshed) {
                effectivePhase = refreshed.phase === 'settled' || refreshed.phase === 'abandoned' ? effectivePhase : refreshed.phase;
                effectiveUsageState = refreshed.usageState;
                effectiveOutcome = (refreshed.outcome as WatchProbeOutcome | null) ?? effectiveOutcome;
                effectiveRt = {
                  sessionId: refreshed.runtimeSessionId ?? effectiveRt.sessionId,
                  turnId: refreshed.runtimeTurnId ?? effectiveRt.turnId,
                };
              }
              if (beforeRecordedDay && beforeRecordedDay !== slotDay && effectiveUsageState === 'recorded') {
                // 早到快照已成功从次日校正回领取日，触发本轮补扫以放行受阻的次日一次性计划。
                waivedInBatch = true;
              }
            } catch (error) {
              budgetStateUncertain = true;
              firstStorageError ??= error;
              try {
                this.repository.recordWatchOccurrenceError(
                  occ.occurrenceKey,
                  error instanceof Error ? error.message : String(error),
                  this.now(),
                );
              } catch { /* 忽略次生错误 */ }
              // 严禁丢失缓存或拿 occurrenceKey 记 0-token 替代假账！
              continue;
            }
          } else if (effectiveOutcome?.usageTrackedByRuntime && effectiveRt.turnId && !occ.runtimeTurnId) {
            const beforeRecordedDay = this.repository.getRecordedWatchUsageDay(effectiveRt.sessionId, effectiveRt.turnId);
            try {
              this.repository.bindWatchOccurrenceRuntimeTurn(occ.occurrenceKey, effectiveRt.sessionId, effectiveRt.turnId, this.now());
              const refreshed = this.repository.getWatchOccurrence(occ.occurrenceKey);
              if (refreshed) {
                effectiveUsageState = refreshed.usageState;
                effectiveRt = {
                  sessionId: refreshed.runtimeSessionId ?? effectiveRt.sessionId,
                  turnId: refreshed.runtimeTurnId ?? effectiveRt.turnId,
                };
              }
              if (beforeRecordedDay && beforeRecordedDay !== slotDay && effectiveUsageState === 'recorded') {
                waivedInBatch = true;
              }
            } catch (error) {
              budgetStateUncertain = true;
              firstStorageError ??= error;
              continue;
            }
          }

          if (effectiveUsageState === 'waived') {
            try {
              this.repository.abandonWatchOccurrence(occ.occurrenceKey, staleReason, this.now(), 'waived');
              this.inMemoryEvaluatedOccurrences.delete(occ.occurrenceKey);
              try { this.repository.deleteWatchRecoveryEvidence(occ.occurrenceKey); } catch { /* 忽略 */ }
            } catch (error) {
              firstStorageError ??= error;
            }
            continue;
          }
          const alreadyRecorded = effectiveUsageState === 'recorded'
            || this.repository.hasRecordedWatchUsage(occ.occurrenceKey, effectiveRt.sessionId, effectiveRt.turnId);
          if (alreadyRecorded) {
            try {
              this.repository.abandonWatchOccurrence(occ.occurrenceKey, staleReason, this.now(), 'recorded');
              this.inMemoryEvaluatedOccurrences.delete(occ.occurrenceKey);
              try { this.repository.deleteWatchRecoveryEvidence(occ.occurrenceKey); } catch { /* 忽略 */ }
            } catch (error) {
              firstStorageError ??= error;
            }
            continue;
          }
          // O03/P04：先核实是否正面确证启动前未执行模型，再回退到保留未知轮次预占；豁免写失败时保留证据与缓存等待恢复。
          if (
            (effectivePhase === 'evaluated' || Boolean(cached))
            && isProvenPrestartNoModelOutcome(effectiveOutcome as unknown as Record<string, unknown>, effectiveRt.turnId)
          ) {
            try {
              this.repository.abandonWatchOccurrence(
                occ.occurrenceKey,
                staleReason,
                this.now(),
                'waived',
                Boolean(effectiveRt.turnId),
              );
              this.inMemoryEvaluatedOccurrences.delete(occ.occurrenceKey);
              try { this.repository.deleteWatchRecoveryEvidence(occ.occurrenceKey); } catch { /* 忽略 */ }
              waivedInBatch = true;
            } catch (error) {
              budgetStateUncertain = true;
              firstStorageError ??= error;
              try {
                this.repository.recordWatchOccurrenceError(
                  occ.occurrenceKey,
                  error instanceof Error ? error.message : String(error),
                  this.now(),
                );
              } catch { /* 忽略次生错误 */ }
            }
            continue;
          }
          if (effectiveRt.turnId) {
            try {
              this.repository.abandonWatchOccurrence(occ.occurrenceKey, staleReason, this.now());
              this.inMemoryEvaluatedOccurrences.delete(occ.occurrenceKey);
              try { this.repository.deleteWatchRecoveryEvidence(occ.occurrenceKey); } catch { /* 忽略 */ }
            } catch (error) {
              firstStorageError ??= error;
            }
            continue;
          }
          // P05：已知由真实运行时记账但尚未确定轮次 ID，绝不生成 0-token 的 occurrenceKey 替代假账！
          if (effectiveOutcome?.usageTrackedByRuntime) {
            budgetStateUncertain = true;
            continue;
          }
          const extracted = this.repository.extractOccurrenceUsage(
            { observedAt: occ.observedAt ?? cached?.observedAt ?? null, createdAt: occ.createdAt, usage: occ.usage ?? (cached?.usage as Record<string, unknown> | null) ?? null, outcome: (effectiveOutcome as Record<string, unknown> | null) ?? null },
            tzProfile,
          );
          try {
            const sessionId = this.repository.resolveValidUsageSessionId(occ.originTopicId);
            this.repository.recordUsageTurn({
              sessionId,
              turnId: occ.occurrenceKey,
              kind: 'watch',
              usage: extracted.usage,
              usageDayOverride: { day: extracted.usageDay, timezone: extracted.usageTimezone },
            }, extracted.observedDate);
            this.repository.abandonWatchOccurrence(occ.occurrenceKey, staleReason, this.now(), 'recorded');
            this.inMemoryEvaluatedOccurrences.delete(occ.occurrenceKey);
            try { this.repository.deleteWatchRecoveryEvidence(occ.occurrenceKey); } catch { /* 忽略 */ }
          } catch (error) {
            firstStorageError ??= error;
            try {
              this.repository.recordWatchOccurrenceError(
                occ.occurrenceKey,
                error instanceof Error ? error.message : String(error),
                this.now(),
              );
            } catch { /* 忽略次生错误 */ }
          }
        }
      };
      const runAtomicOp = (occurrenceKey: string, apply: () => { triggered?: boolean; failed?: boolean; skipped?: boolean; abandonedReason?: string }): boolean => {
        try {
          const res = apply();
          this.inMemoryEvaluatedOccurrences.delete(occurrenceKey);
          try { this.repository.deleteWatchRecoveryEvidence(occurrenceKey); } catch { /* 忽略 */ }
          if (res.abandonedReason) {
            try { this.repository.abandonWatchOccurrence(occurrenceKey, res.abandonedReason, this.now()); } catch { /* 忽略次生错误 */ }
          }
          if (res.triggered) triggered += 1;
          else if (res.failed) failed += 1;
          else skipped += 1;
          return true;
        } catch (error) {
          if (isWatchConcurrencyError(error)) {
            this.inMemoryEvaluatedOccurrences.delete(occurrenceKey);
            try {
              this.repository.abandonWatchOccurrence(
                occurrenceKey,
                error instanceof Error ? error.message : String(error),
                this.now(),
              );
            } catch { /* 忽略次生错误 */ }
            skipped += 1;
            return true;
          }
          firstStorageError ??= error;
          try {
            this.repository.recordWatchOccurrenceError(
              occurrenceKey,
              error instanceof Error ? error.message : String(error),
              this.now(),
            );
          } catch { /* 存储异常期间忽略次生错误 */ }
          skipped += 1;
          return false;
        }
      };
      const settleExpiredIfNeeded = (
        watch: AssistantWatch, occurrenceKey: string, nowDate: Date, waiveUsage: boolean, scheduledFor?: string,
      ): boolean => {
        if (watch.stopPolicy !== 'until_at') return false;
        const untilRaw = typeof watch.watchCondition.untilAt === 'string' ? watch.watchCondition.untilAt : '';
        const untilMs = untilRaw ? Date.parse(untilRaw) : NaN;
        if (!Number.isFinite(untilMs) || nowDate.getTime() < untilMs) return false;
        runAtomicOp(occurrenceKey, () => {
          const updated = this.repository.advanceWatchAfterCheck(watch.id, {
            expectedRevision: watch.revision,
            enabled: false,
            nextDueAt: null,
            occurrenceKey,
            ...(scheduledFor ? { scheduledFor } : {}),
            ...(waiveUsage ? { waiveUsage: true } : {}),
            lastResult: { at: nowDate.toISOString(), status: 'expired', summary: '已达截止时间，守望已自动停用' },
            nowDate,
          });
          this.emit({ entity: 'watch', action: 'updated', id: updated.id, revision: updated.revision });
          return { skipped: true };
        });
        return true;
      };
      const settleEvaluatedOutcome = (
        watch: AssistantWatch,
        occurrenceKey: string,
        scheduledFor: string,
        observedAt: string,
        outcome: WatchProbeOutcome,
        waiveUsage = false,
        clearRuntimeTurn = false,
      ) => {
        if (this.disposed || this.signal?.aborted || !this.getProfile().proactiveEnabled) {
          skipped += 1;
          return;
        }
        const settleNow = this.now();
        // I06/P1-1：无论首次结算还是重启/退避恢复，均以当前时钟重检截止线，过期只停用不发通知；已跑探针者不得 waive 用量预占。
        if (settleExpiredIfNeeded(watch, occurrenceKey, settleNow, waiveUsage, scheduledFor)) return;
        const settleNextDue = nextScheduleDue(watch.rule, watch.timezone, settleNow);
        const enrichedEvidence: Record<string, unknown> = {
          ...(outcome.evidence ?? {}),
          observedAt,
          scheduledFor,
        };
        if (outcome.status === 'failed') {
          runAtomicOp(occurrenceKey, () => {
            const failRes = this.repository.recordFailedWatchRunAtomic(watch.id, {
              expectedRevision: watch.revision,
              occurrenceKey,
              scheduledFor,
              error: outcome.error || outcome.summary,
              summary: outcome.summary,
              evidence: enrichedEvidence,
              nextDueAt: settleNextDue,
              nowDate: settleNow,
              ...(waiveUsage ? { waiveUsage: true } : {}),
              ...(clearRuntimeTurn ? { clearRuntimeTurn: true } : {}),
            });
            if (failRes.recorded && failRes.watch) {
              this.emit({ entity: 'watch', action: 'updated', id: failRes.watch.id, revision: failRes.watch.revision });
              return { failed: true };
            }
            return { skipped: true, ...(failRes.stale ? { abandonedReason: 'watch_stale' } : {}) };
          });
          return;
        }
        const shouldNotify = outcome.status === 'reminder'
          || outcome.status === 'anomaly'
          || (watch.notifyPolicy === 'always' && outcome.status === 'normal')
          || (outcome.matched && (watch.notifyPolicy === 'always' || outcome.anomaly === true || watch.kind === 'watch'));
        if (shouldNotify) {
          runAtomicOp(occurrenceKey, () => {
            const res = this.repository.triggerWatchAtomic(watch.id, {
              expectedRevision: watch.revision,
              occurrenceKey,
              scheduledFor,
              summary: outcome.summary,
              evidence: enrichedEvidence,
              newCondition: outcome.newCondition,
            }, settleNow);
            if (res.triggered && res.watch) {
              this.emit({ entity: 'watch', action: 'triggered', id: res.watch.id, revision: res.watch.revision });
              this.onOutboxCreated?.();
              return { triggered: true };
            }
            return {
              skipped: true,
              ...(res.stale && res.reason !== 'proactive_disabled'
                ? { abandonedReason: res.reason ?? 'watch_stale' }
                : {}),
            };
          });
        } else {
          const untilRaw = typeof watch.watchCondition.untilAt === 'string' ? watch.watchCondition.untilAt : '';
          const untilMs = untilRaw ? Date.parse(untilRaw) : NaN;
          const pastUntil = watch.stopPolicy === 'until_at' && Number.isFinite(untilMs)
            && (settleNow.getTime() >= untilMs || (settleNextDue ? Date.parse(settleNextDue) > untilMs : true));
          runAtomicOp(occurrenceKey, () => {
            const updated = this.repository.advanceWatchAfterCheck(watch.id, {
              expectedRevision: watch.revision,
              requireEnabled: true,
              enabled: pastUntil ? false : watch.enabled,
              nextDueAt: pastUntil ? null : settleNextDue,
              newCondition: outcome.newCondition,
              occurrenceKey,
              scheduledFor,
              lastResult: {
                at: settleNow.toISOString(),
                observedAt,
                status: 'checked',
                matched: outcome.matched,
                summary: outcome.summary,
                evidence: enrichedEvidence,
              },
              nowDate: settleNow,
            });
            this.emit({ entity: 'watch', action: 'updated', id: updated.id, revision: updated.revision });
            return { skipped: true };
          });
        }
      };
      const recordUsageThenSettle = (
        watch: AssistantWatch,
        occurrenceKey: string,
        scheduledFor: string,
        observedAt: string,
        outcome: WatchProbeOutcome,
        usage: CachedWatchEvaluation['usage'],
        usageAlreadyRecorded: boolean,
        runtimeSessionId?: string | null,
        runtimeTurnId?: string | null,
      ) => {
        let waiveOnSettle = false;
        let clearRuntimeTurnOnSettle = false;
        if (outcome.usageTrackedByRuntime && !usageAlreadyRecorded) {
          let effectiveSessionId = runtimeSessionId ?? (typeof outcome.evidence?.sessionId === 'string' && outcome.evidence.sessionId ? outcome.evidence.sessionId : null);
          let effectiveTurnId = runtimeTurnId ?? (typeof outcome.evidence?.turnId === 'string' && outcome.evidence.turnId ? outcome.evidence.turnId : null);
          if (!effectiveTurnId) {
            try {
              const latest = this.repository.getWatchOccurrence(occurrenceKey);
              effectiveSessionId ??= latest?.runtimeSessionId ?? null;
              effectiveTurnId ??= latest?.runtimeTurnId ?? null;
            } catch { /* 读取失败时保守保留 pending */ }
          }
          let hasRecorded = false;
          try {
            hasRecorded = this.repository.hasRecordedWatchUsage(occurrenceKey, effectiveSessionId, effectiveTurnId);
          } catch { /* 读取失败时保守保留 pending */ }
          if (hasRecorded) {
            try {
              this.repository.markWatchOccurrenceUsageRecorded(occurrenceKey, this.now());
            } catch { /* 已有真实 assistant_usage_turns，容忍次生状态写错 */ }
          } else if (isProvenPrestartNoModelOutcome(outcome as unknown as Record<string, unknown>, effectiveTurnId)) {
            // M05/N02：仅正面确证启动前未执行模型且无真实用量记录时豁免；豁免写入失败严禁吞错清空 outcome_json。
            waiveOnSettle = true;
            clearRuntimeTurnOnSettle = Boolean(outcome.prestartFailed);
            try {
              this.repository.markWatchOccurrenceUsageWaived(occurrenceKey, this.now(), clearRuntimeTurnOnSettle);
              waivedInBatch = true;
            } catch (error) {
              budgetStateUncertain = true;
              firstStorageError ??= error;
              try {
                this.repository.recordWatchOccurrenceError(
                  occurrenceKey,
                  error instanceof Error ? error.message : String(error),
                  this.now(),
                );
              } catch { /* 忽略次生错误 */ }
              skipped += 1;
              return;
            }
          }
          // 其余情况一律严格保持 usage_state='pending'，等待原子抵扣。
        } else if (!usageAlreadyRecorded && !outcome.usageTrackedByRuntime) {
          try {
            const usageTopicId = this.repository.resolveValidUsageSessionId(watch.originTopicId);
            const profileTz = this.getProfile().timezone;
            const usageTz = usage._usageTimezone || profileTz;
            const usageDay = usage._usageDay || localDay(new Date(observedAt), usageTz);
            const cleanUsage = {
              calls: usage.calls,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              durationMs: usage.durationMs,
              ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
            };
            // J05：锁定原检查发生时的统计日与时区补账，避免跨午夜污染次日额度。
            this.repository.recordUsageTurn({
              sessionId: usageTopicId,
              turnId: occurrenceKey,
              kind: 'watch',
              usage: cleanUsage,
              usageDayOverride: { day: usageDay, timezone: usageTz },
            }, new Date(observedAt));
            this.repository.markWatchOccurrenceUsageRecorded(occurrenceKey, this.now());
          } catch (error) {
            budgetStateUncertain = true;
            firstStorageError ??= error;
            try {
              this.repository.recordWatchOccurrenceError(
                occurrenceKey,
                error instanceof Error ? error.message : String(error),
                this.now(),
              );
            } catch { /* 忽略次生错误 */ }
            skipped += 1;
            return;
          }
        }
        settleEvaluatedOutcome(watch, occurrenceKey, scheduledFor, observedAt, outcome, waiveOnSettle, clearRuntimeTurnOnSettle);
      };
      try {
        do {
          this.tickAgain = false;
          // K05/K08：先收口已删除/已改版/已暂停守望的待补账或待清理旧记录（不受 proactiveEnabled 限制）。
          reconcileStaleWatchOccurrences();
          // P1-05：全局主动提醒关闭时，不启动也不推进任何计划的 next_due_at。
          if (!this.getProfile().proactiveEnabled) break;
          this.detectAndHealClockRollback(this.now());
          const snapshotDue = this.repository.dueWatches(this.now().toISOString());
          for (const candidate of snapshotDue) {
            if (this.disposed || this.signal?.aborted) break;
            // P1-06：每条执行前重新读取最新全局开关、时钟与该守望记录，防止批次内旧快照误执行。
            if (!this.getProfile().proactiveEnabled) break;
            const now = this.now();
            const watch = this.repository.getWatch(candidate.id);
            if (!watch || !watch.enabled || !watch.nextDueAt || Date.parse(watch.nextDueAt) > now.getTime()) {
              skipped += 1;
              continue;
            }
            // 单任务连续失败冷却期内跳过，绝不阻断其他独立计划。
            if (watch.cooldownUntil && Date.parse(watch.cooldownUntil) > now.getTime()) {
              skipped += 1;
              continue;
            }
            const scheduledFor = watch.nextDueAt ?? now.toISOString();
            const occurrenceKey = `watch:${watch.id}:${scheduledFor}:gen${watch.cursorGeneration}`;
            const nextFutureDue = this.clampNextFutureDue(watch, nextScheduleDue(watch.rule, watch.timezone, now), now);

            // I07/J05：先检查是否已有已完成但待补账/待结算的记录；
            // 已发生的消耗必须先按原检查统计日补账，再在 settleEvaluatedOutcome 内按当前时钟重检截止线停用（绝不漏记也绝不发过期通知）。
            const persisted = this.repository.getWatchOccurrence(occurrenceKey);
            const cachedEval = this.loadCachedEvaluation(occurrenceKey);
            if (persisted && persisted.watchRevision === watch.revision) {
              const usageAlreadyRecorded = persisted.usageState === 'recorded' || persisted.usageState === 'waived';
              if (persisted.phase === 'evaluated' || persisted.phase === 'usage_recorded') {
                const recoveredOutcome = persisted.outcome as unknown as WatchProbeOutcome | null;
                if (recoveredOutcome && typeof recoveredOutcome.status === 'string') {
                  const obsAt = persisted.observedAt ?? now.toISOString();
                  const tzNow = this.getProfile().timezone;
                  const rawUsage = persisted.usage as CachedWatchEvaluation['usage'] | null;
                  const recoveredUsage: CachedWatchEvaluation['usage'] = rawUsage
                    ? {
                        calls: rawUsage.calls ?? recoveredOutcome.usage?.calls ?? 1,
                        inputTokens: rawUsage.inputTokens ?? recoveredOutcome.usage?.inputTokens ?? 0,
                        outputTokens: rawUsage.outputTokens ?? recoveredOutcome.usage?.outputTokens ?? 0,
                        durationMs: rawUsage.durationMs ?? recoveredOutcome.usage?.durationMs ?? 0,
                        ...(rawUsage.costUsd !== undefined ? { costUsd: rawUsage.costUsd } : {}),
                        _usageDay: rawUsage._usageDay || localDay(new Date(obsAt), rawUsage._usageTimezone || tzNow),
                        _usageTimezone: rawUsage._usageTimezone || tzNow,
                      }
                    : {
                        calls: recoveredOutcome.usage?.calls ?? 1,
                        inputTokens: recoveredOutcome.usage?.inputTokens ?? 0,
                        outputTokens: recoveredOutcome.usage?.outputTokens ?? 0,
                        durationMs: recoveredOutcome.usage?.durationMs ?? 0,
                        ...(recoveredOutcome.usage?.costUsd !== undefined ? { costUsd: recoveredOutcome.usage.costUsd } : {}),
                        _usageDay: localDay(new Date(obsAt), tzNow),
                        _usageTimezone: tzNow,
                      };
                  const rt = extractRuntimeTurn(recoveredOutcome, persisted, cachedEval);
                  // L04 恢复双保险：结算清空 outcome_json 前，先将从历史 evidence 提取出的轮次持久绑定到槽位。
                  if (rt.turnId && (!persisted.runtimeTurnId || (rt.sessionId && !persisted.runtimeSessionId))) {
                    try {
                      this.repository.bindWatchOccurrenceRuntimeTurn(occurrenceKey, rt.sessionId, rt.turnId, this.now());
                    } catch { /* 绑定失败时保留原 outcome，继续按既有路径处理 */ }
                  }
                  recordUsageThenSettle(
                    watch,
                    occurrenceKey,
                    persisted.scheduledFor,
                    obsAt,
                    recoveredOutcome,
                    recoveredUsage,
                    usageAlreadyRecorded,
                    rt.sessionId,
                    rt.turnId,
                  );
                  continue;
                }
              }
              if (persisted.phase === 'claimed' || (persisted.phase === 'usage_recorded' && !persisted.outcome)) {
                if (cachedEval && cachedEval.expectedRevision === watch.revision) {
                  const rt = extractRuntimeTurn(cachedEval.outcome, persisted, cachedEval);
                  try {
                    this.repository.saveWatchOccurrenceEvaluated(occurrenceKey, {
                      observedAt: cachedEval.observedAt,
                      outcome: cachedEval.outcome as unknown as Record<string, unknown>,
                      usage: cachedEval.usage as unknown as Record<string, unknown>,
                      runtimeSessionId: rt.sessionId,
                      runtimeTurnId: rt.turnId,
                    }, this.now());
                  } catch (error) {
                    budgetStateUncertain = true;
                    firstStorageError ??= error;
                    skipped += 1;
                    continue;
                  }
                  recordUsageThenSettle(
                    watch,
                    occurrenceKey,
                    cachedEval.scheduledFor,
                    cachedEval.observedAt,
                    cachedEval.outcome,
                    cachedEval.usage,
                    usageAlreadyRecorded,
                    rt.sessionId,
                    rt.turnId,
                  );
                  continue;
                }
                // P1-2：重启后仅剩 claimed（或历史旧库无 outcome 的 usage_recorded）：无法确认检查结果，记录失败并推进游标，不再卡在旧时点。
                const unknownMsg = '上次守望检查结果未能落盘，重启后无法确认执行结果，已跳过重复探测';
                runAtomicOp(occurrenceKey, () => {
                  const failRes = this.repository.recordFailedWatchRunAtomic(watch.id, {
                    expectedRevision: watch.revision,
                    occurrenceKey,
                    scheduledFor,
                    error: unknownMsg,
                    summary: unknownMsg,
                    nextDueAt: nextFutureDue,
                    nowDate: now,
                  });
                  if (failRes.recorded && failRes.watch) {
                    this.emit({ entity: 'watch', action: 'updated', id: failRes.watch.id, revision: failRes.watch.revision });
                    return { failed: true };
                  }
                  return { skipped: true };
                });
                continue;
              }
              if (persisted.phase === 'settled') {
                const shouldStop = watch.stopPolicy === 'once_on_trigger';
                runAtomicOp(occurrenceKey, () => {
                  this.repository.advanceWatchAfterCheck(watch.id, {
                    expectedRevision: watch.revision,
                    requireEnabled: true,
                    enabled: shouldStop ? false : watch.enabled,
                    nextDueAt: shouldStop ? null : nextFutureDue,
                    occurrenceKey,
                    scheduledFor,
                    lastResult: { at: now.toISOString(), status: 'deduplicated' },
                    nowDate: now,
                  });
                  return { skipped: true };
                });
                continue;
              }
            } else if (cachedEval && cachedEval.expectedRevision === watch.revision) {
              const rt = extractRuntimeTurn(cachedEval.outcome, undefined, cachedEval);
              try {
                this.repository.claimWatchOccurrence({
                  occurrenceKey,
                  watchId: watch.id,
                  watchRevision: watch.revision,
                  scheduledFor: cachedEval.scheduledFor,
                }, now);
                this.repository.saveWatchOccurrenceEvaluated(occurrenceKey, {
                  observedAt: cachedEval.observedAt,
                  outcome: cachedEval.outcome as unknown as Record<string, unknown>,
                  usage: cachedEval.usage as unknown as Record<string, unknown>,
                  runtimeSessionId: rt.sessionId,
                  runtimeTurnId: rt.turnId,
                }, this.now());
              } catch (error) {
                budgetStateUncertain = true;
                firstStorageError ??= error;
                skipped += 1;
                continue;
              }
              recordUsageThenSettle(
                watch,
                occurrenceKey,
                cachedEval.scheduledFor,
                cachedEval.observedAt,
                cachedEval.outcome,
                cachedEval.usage,
                false,
                rt.sessionId,
                rt.turnId,
              );
              continue;
            }

            // I06：尚未执行探针的守望，最优先实时重检截止时间，过期直接停用，既不跑探针也不记账（waiveUsage=true）。
            if (settleExpiredIfNeeded(watch, occurrenceKey, now, true, scheduledFor)) {
              this.inMemoryEvaluatedOccurrences.delete(occurrenceKey);
              continue;
            }

            // 1. 实时复核授权：撤销后立即停用并记录 skipped。
            if (watch.workspaceId && !this.repository.isWorkspaceAuthorized(watch.workspaceId)) {
              this.inMemoryEvaluatedOccurrences.delete(occurrenceKey);
              runAtomicOp(occurrenceKey, () => {
                const updated = this.repository.advanceWatchAfterCheck(watch.id, {
                  expectedRevision: watch.revision,
                  enabled: false,
                  nextDueAt: null,
                  occurrenceKey,
                  scheduledFor,
                  lastResult: { at: now.toISOString(), status: 'revoked', summary: '项目授权已撤销，已自动暂停' },
                  nowDate: now,
                  skipRun: { occurrenceKey, scheduledFor, reason: 'workspace_authorization_revoked' },
                });
                this.emit({ entity: 'watch', action: 'updated', id: updated.id, revision: updated.revision });
                return { skipped: true };
              });
              continue;
            }

            checked += 1;

            // 2. 补偿策略：skip 跨周期直接跳过；latest 最多补跑 1 次并推进到未来。
            const nextAfterScheduled = nextScheduleDue(watch.rule, watch.timezone, new Date(scheduledFor));
            const missedMultiple = Boolean(nextAfterScheduled && Date.parse(nextAfterScheduled) <= now.getTime());
            if (watch.catchUpPolicy === 'skip' && missedMultiple) {
              runAtomicOp(occurrenceKey, () => {
                this.repository.advanceWatchAfterCheck(watch.id, {
                  expectedRevision: watch.revision,
                  requireEnabled: true,
                  nextDueAt: nextFutureDue,
                  occurrenceKey,
                  scheduledFor,
                  lastResult: { at: now.toISOString(), status: 'skipped_catchup', summary: '错过多个周期，按策略跳过补跑' },
                  nowDate: now,
                  skipRun: { occurrenceKey, scheduledFor, reason: 'catch_up_skip' },
                });
                return { skipped: true };
              });
              continue;
            }

            // 3. 重启幂等检查：相同 occurrenceKey 若已执行过则仅推进 next_due_at，绝不重复触发或重复通知。
            const existingRun = this.store.get<{ id: string }>(
              'SELECT id FROM execution_runs WHERE idempotency_key=? LIMIT 1',
              occurrenceKey,
            );
            if (existingRun) {
              const shouldStop = watch.stopPolicy === 'once_on_trigger';
              runAtomicOp(occurrenceKey, () => {
                this.repository.advanceWatchAfterCheck(watch.id, {
                  expectedRevision: watch.revision,
                  requireEnabled: true,
                  enabled: shouldStop ? false : watch.enabled,
                  nextDueAt: shouldStop ? null : nextFutureDue,
                  occurrenceKey,
                  scheduledFor,
                  lastResult: { at: now.toISOString(), status: 'deduplicated', runId: existingRun.id },
                  nowDate: now,
                });
                return { skipped: true };
              });
              continue;
            }

            // 4. 先持久化领取（claimed），再执行真实探针或受限完整轮次检查（已彻底移除每日预算/次数拦截）。
            let claimedRecord: ReturnType<PersonalAssistantRepository['getWatchOccurrence']> | null = null;
            try {
              const claimed = this.repository.claimWatchOccurrence({
                occurrenceKey,
                watchId: watch.id,
                watchRevision: watch.revision,
                scheduledFor,
              }, now);
              if (!claimed.claimed) {
                skipped += 1;
                continue;
              }
              claimedRecord = claimed.record;
            } catch (error) {
              firstStorageError ??= error;
              skipped += 1;
              continue;
            }

            const wsRow = watch.workspaceId
              ? this.store.get<{ rootPath: string | null }>('SELECT root_path AS rootPath FROM workspaces WHERE id=? LIMIT 1', watch.workspaceId)
              : undefined;
            const startedMono = this.monotonicNow();
            let outcome: WatchProbeOutcome;
            this.inFlightOccurrenceKeys.add(occurrenceKey);
            try {
              outcome = await this.evaluateWatch(watch, {
                now,
                scheduledFor,
                workspaceRootPath: wsRow?.rootPath ?? null,
              }, occurrenceKey);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              outcome = {
                status: 'failed',
                matched: false,
                anomaly: false,
                error: message,
                summary: `检查执行异常：${message}`,
                // M04：full_turn 异常保留 usageTrackedByRuntime 语义，绝不落入轻探针默认 calls:1 假账分支。
                ...(watch.checkMode === 'full_turn' ? { usageTrackedByRuntime: true } : {}),
              };
            } finally {
              this.inFlightOccurrenceKeys.delete(occurrenceKey);
            }
            // 异步检查挂起期间若服务已关停/中止，立即退出，严禁继续访问已关闭的数据库或记账。
            if (this.disposed || this.signal?.aborted) {
              skipped += 1;
              break;
            }
            const durationMs = Math.max(0, Math.round(this.monotonicNow() - startedMono));
            const observedDate = this.now();
            const observedAt = observedDate.toISOString();
            // L06：单次检查的统计日与时区以领取瞬间冻结的值为唯一权威，不因跨午夜或中途改时区漂移。
            const usageTz = claimedRecord?.usageTimezone || this.getProfile().timezone;
            const usageDay = claimedRecord?.usageDay || localDay(observedDate, usageTz);
            const runtimeSessionId = typeof outcome.evidence?.sessionId === 'string' && outcome.evidence.sessionId
              ? outcome.evidence.sessionId : null;
            const runtimeTurnId = typeof outcome.evidence?.turnId === 'string' && outcome.evidence.turnId
              ? outcome.evidence.turnId : null;
            const usageEntry: CachedWatchEvaluation['usage'] = {
              calls: outcome.usage?.calls ?? 1,
              inputTokens: outcome.usage?.inputTokens ?? 0,
              outputTokens: outcome.usage?.outputTokens ?? 0,
              durationMs: outcome.usage?.durationMs ?? durationMs,
              ...(outcome.usage?.costUsd !== undefined ? { costUsd: outcome.usage.costUsd } : {}),
              _usageDay: usageDay,
              _usageTimezone: usageTz,
            };
            // 先缓存到进程内存兜底（一并记录运行时轮次 ID），再立即落盘 evaluated 状态。
            rememberEvaluation(occurrenceKey, {
              watchId: watch.id,
              expectedRevision: watch.revision,
              scheduledFor,
              observedAt,
              outcome,
              runtimeSessionId,
              runtimeTurnId,
              usage: usageEntry,
            });
            try {
              this.repository.saveWatchOccurrenceEvaluated(occurrenceKey, {
                observedAt,
                outcome: outcome as unknown as Record<string, unknown>,
                usage: usageEntry as unknown as Record<string, unknown>,
                runtimeSessionId,
                runtimeTurnId,
              }, this.now());
            } catch (error) {
              budgetStateUncertain = true;
              firstStorageError ??= error;
              skipped += 1;
              continue;
            }

            // 6. 记账（usage_recorded）→ 以当前时钟重检截止线/版本/开关/授权并原子结算（settled）。
            recordUsageThenSettle(
              watch,
              occurrenceKey,
              scheduledFor,
              observedAt,
              outcome,
              usageEntry,
              false,
              runtimeSessionId,
              runtimeTurnId,
            );
          }
          if (deferredDueToUncertainBudget && waivedInBatch && !budgetStateUncertain) {
            // N04：本轮有豁免成功释放额度且此前有计划因预算待核实被暂缓，立即同轮补扫一次。
            deferredDueToUncertainBudget = false;
            waivedInBatch = false;
            this.tickAgain = true;
          }
        } while (this.tickAgain && !this.disposed && !this.signal?.aborted);
      } finally {
        this.ticking = false;
      }
      if (!this.disposed && !this.signal?.aborted) {
        try { this.repository.pruneSettledWatchOccurrences(this.now()); } catch { /* 非致命历史清理异常 */ }
      }
      if (firstStorageError !== undefined && !this.disposed && !this.signal?.aborted) {
        throw firstStorageError;
      }
      return { checked, triggered, skipped, failed };
    })());
  }

  listDrafts(topicId?: string): AssistantActionDraft[] {
    return this.repository.listDrafts(topicId, this.now());
  }

  createDraft(input: AssistantDraftCreate): { draft: AssistantActionDraft; duplicate: boolean } {
    const result = this.repository.createDraft(input);
    if (!result.duplicate) {
      this.emit({
        entity: 'draft',
        action: 'created',
        id: result.draft.id,
        topicId: result.draft.topicId ?? undefined,
        revision: result.draft.revision,
      });
    }
    return result;
  }

  confirmDraft(draftId: string, input?: AssistantDraftConfirm): AssistantDraftConfirmResult {
    const result = this.repository.confirmDraftAtomic(draftId, input, this.now());
    if (!result.duplicate) {
      this.emit({
        entity: 'draft',
        action: 'confirmed',
        id: result.draft.id,
        topicId: result.draft.topicId ?? undefined,
        revision: result.draft.revision,
      });
      if (result.outboxId) this.onOutboxCreated?.();
      if (result.watch) this.reschedule();
    }
    return result;
  }

  cancelDraft(draftId: string, expectedRevision?: number): AssistantActionDraft {
    const draft = this.repository.cancelDraft(draftId, expectedRevision);
    this.emit({
      entity: 'draft',
      action: 'cancelled',
      id: draft.id,
      topicId: draft.topicId ?? undefined,
      revision: draft.revision,
    });
    return draft;
  }

  /**
   * 免打扰直接创建/启动已授权项目任务（同样强制幂等键、预算门禁与最新授权检查）：
   * 目标项目必须显式传入且位于 authorizedWorkspaceIds 内，permissionCap 须为 standard。
   */
  createProjectTaskDirect(input: AssistantProjectTaskCreate): AssistantDraftConfirmResult {
    const result = this.repository.createProjectTaskDirectAtomic(input, this.now());
    if (!result.duplicate) {
      this.emit({
        entity: 'draft',
        action: 'confirmed',
        id: result.draft.id,
        topicId: result.draft.topicId ?? undefined,
        workspaceId: input.workspaceId,
        revision: result.draft.revision,
      });
      if (result.outboxId) this.onOutboxCreated?.();
    }
    return result;
  }

  /** H02/H07：工具入口单事务解析或创建项目任务/草案，按持久状态返回并广播事件。 */
  resolveOrCreateProjectTaskFromTool(
    input: Parameters<PersonalAssistantRepository['resolveOrCreateProjectTaskFromToolAtomic']>[0],
  ) {
    const result = this.repository.resolveOrCreateProjectTaskFromToolAtomic(input, this.now());
    if (!result.duplicate) {
      this.emit({
        entity: 'draft',
        action: (result.status === 'started' || result.status === 'created') ? 'confirmed' : 'created',
        id: result.draft.id,
        topicId: result.draft.topicId ?? undefined,
        ...(result.draft.workspaceId ? { workspaceId: result.draft.workspaceId } : {}),
        revision: result.draft.revision,
      });
      if (result.outboxId) this.onOutboxCreated?.();
    }
    return result;
  }

  /** 生成唯一幂等键辅助函数。 */
  nextIdempotencyKey(prefix: string): string {
    return `${prefix}:${randomUUID()}`;
  }
}
