import { accessSync, constants, readFileSync, realpath as realpathCallback, realpathSync, statSync } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expandHostPath, within } from '../../platform/paths.ts';
import {
  agentCliEnvironment, agentCliEnvironmentAsync, cliCandidateEntries, cliCandidateEntriesAsync, refreshAgentCliEnvironment,
  resolveCliExecutable, runProcess, withFsTimeout,
  type AgentCliEnvironmentOptions,
} from '../../platform/process.ts';
import { NATIVE_HARNESS, VERSION } from '../../shared/contract.ts';
import type {
  HarnessCapabilities, HarnessId, HarnessInfo, HarnessModelOption, HarnessRuntimeConfig, UpdateHarnessConfigInput,
} from '../../shared/contract.ts';
import { normalizeContextWindowTokens } from '../../shared/context-window.ts';
import { ApiError } from '../../shared/errors.ts';
import {
  cachedCliLaunchFailure, classifyCliLaunchFailure, cliLaunchFailureReason, forgetCliLaunchFailure,
  rememberCliLaunchFailure, type CliLaunchFailure,
} from './cli-launch.ts';
import { cliVersion, zcodeVersion } from './cli-version.ts';
import { ompForeignPiEntryMessage, ompMessages, ompVersionFromOutput } from './omp-acp.ts';
import type { HarnessAdapter } from './types.ts';

export interface HarnessProbeCacheRecord {
  fingerprint: string;
  /** 纯内存配置指纹（不含磁盘路径/stat），用于窗口恢复时零同步 I/O 秒回缓存。 */
  configFingerprint?: string;
  info: HarnessInfo;
  /** 外部引擎在真实回合中上报的窗口，优先于随后返回的模型清单旧值。 */
  reportedContextWindows?: Record<string, number>;
}

export interface HarnessProbeCache {
  get(id: HarnessId): HarnessProbeCacheRecord | undefined;
  set(id: HarnessId, record: HarnessProbeCacheRecord): void;
  remove?(id: HarnessId): void;
}

export interface HarnessRegistryOptions {
  probeCache?: HarnessProbeCache;
  /** 缓存在此间隔内直接复用，过期后先返回缓存并在后台复检。 */
  refreshAfterMs?: number;
  /** 显式绑定到兼容 CreaOne 模型连接时，不需要 Agent 自己的登录态。 */
  sharedModelReady?: (id: HarnessId, config: UpdateHarnessConfigInput) => boolean;
  /** 异步后台复检最大并发数（默认 3）。 */
  maxProbeConcurrency?: number;
  /** 单步文件探测超时毫秒数（默认 1500ms）。 */
  fsTimeoutMs?: number;
  /** 测试或自定义环境注入：覆盖异步可执行文件解析器。 */
  resolveExecutableAsync?: (id: HarnessId, config?: HarnessRuntimeConfig, options?: AgentCliEnvironmentOptions) => Promise<string | null>;
  /** 后台异步复检完成后，仅在探测摘要实质变化时触发，用于向界面推送最新列表。 */
  onProbed?: (info: HarnessInfo) => void;
}

function harnessProbeSummaryKey(info: HarnessInfo): string {
  return JSON.stringify([
    info.available,
    info.authenticated,
    info.nativeAuthenticated ?? null,
    info.probeStatus ?? null,
    info.version ?? null,
    info.defaultModel ?? '',
    info.executablePath ?? null,
    info.reason ?? null,
    (info.models ?? []).map(model => [
      model.id,
      model.label,
      Boolean(model.isDefault),
      model.contextWindow ?? null,
      model.supportedReasoningLevels ?? null,
    ]),
  ]);
}

const PROBE_CACHE_SCHEMA = 2;
const defaultRefreshAfterMs = 10 * 60_000;
const defaultMaxProbeConcurrency = 3;
const defaultFsTimeoutMs = 1_500;
const realpathNativeAsync = promisify(realpathCallback.native);

/** 路径去重与前缀比对键：Windows 忽略大小写，避免同一文件因盘符/大小写差异生成不同指纹。 */
function pathCompareKey(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, stableValue(item)]));
}

export class HarnessRegistry {
  private readonly installing = new Set<HarnessId>();
  private readonly adapters: Map<HarnessId, HarnessAdapter>;
  private readonly cache = new Map<HarnessId, Promise<HarnessInfo>>();
  private readonly cacheFingerprints = new Map<HarnessId, string>();
  private readonly activeProbes = new Map<HarnessId, {
    promise: Promise<HarnessInfo>;
    adapter: HarnessAdapter;
    fingerprint: string;
  }>();
  private readonly contextWindows = new Map<HarnessId, {
    fingerprint: string;
    defaultModel: string;
    models: Map<string, number>;
    reported: Map<string, number>;
  }>();
  private readonly verifiedExecutables = new Map<HarnessId, { fingerprint: string; path: string }>();
  private readonly pendingPiResolutions = new Map<string, Promise<string | null>>();
  private readonly pendingBackgroundChecks = new Map<HarnessId, Promise<HarnessInfo | undefined>>();
  private readonly probeQueue: Array<() => void> = [];
  private runningProbes = 0;
  private readonly configFor: (id: HarnessId) => HarnessRuntimeConfig;
  private readonly options: HarnessRegistryOptions;
  private readonly shutdown = new AbortController();
  private readonly users = new Map<HarnessAdapter, { count: number; idle: PromiseWithResolvers<void> }>();
  private readonly retiring = new Set<Promise<void>>();

  constructor(
    adapters: HarnessAdapter[],
    configFor: (id: HarnessId) => HarnessRuntimeConfig,
    options: HarnessRegistryOptions = {},
  ) {
    this.adapters = new Map(adapters.map(adapter => [adapter.id, adapter]));
    this.configFor = configFor;
    this.options = options;
  }

  get(id: HarnessId) {
    if (this.installing.has(id)) throw new ApiError(40301, '该引擎正在安装或升级，请稍后再试');
    return this.lookup(id);
  }

  private lookup(id: HarnessId) {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new ApiError(40401, '引擎不存在');
    return adapter;
  }

  has(id: HarnessId) {
    return this.adapters.has(id);
  }

  isInstalling(id: HarnessId) {
    return this.installing.has(id);
  }

  async withInstallation<T>(id: HarnessId, work: () => Promise<T>): Promise<T> {
    if (this.installing.has(id)) {
      throw new ApiError(40901, '该引擎正在安装或升级中，请等待当前操作完成');
    }
    this.get(id);
    this.installing.add(id);
    try {
      return await work();
    } finally {
      this.installing.delete(id);
    }
  }

  register(adapter: HarnessAdapter) {
    if (this.has(adapter.id)) throw new ApiError(40901, '引擎标识已存在');
    this.adapters.set(adapter.id, adapter);
  }

  replace(adapter: HarnessAdapter) {
    const old = this.get(adapter.id);
    this.adapters.set(adapter.id, adapter);
    this.contextWindows.delete(adapter.id);
    this.retire(old);
  }

  unregister(id: HarnessId) {
    const old = this.get(id);
    this.adapters.delete(id);
    this.contextWindows.delete(id);
    try {
      this.options.probeCache?.remove?.(id);
    } catch {
      // 持久化缓存失效失败时仍继续注销引擎。
    }
    this.retire(old);
  }

  retain(adapter: HarnessAdapter) {
    const usage = this.users.get(adapter) ?? { count: 0, idle: Promise.withResolvers<void>() };
    this.users.set(adapter, usage);
    usage.count++;
    return () => {
      if (--usage.count) return;
      this.users.delete(adapter);
      usage.idle.resolve();
    };
  }

  private retire(adapter: HarnessAdapter) {
    this.cache.delete(adapter.id);
    this.cacheFingerprints.delete(adapter.id);
    this.verifiedExecutables.delete(adapter.id);
    const closed = (this.users.get(adapter)?.idle.promise ?? Promise.resolve())
      .then(() => adapter.close?.()).catch(() => {}).finally(() => this.retiring.delete(closed));
    this.retiring.add(closed);
  }

  private configFingerprint(id: HarnessId, config: HarnessRuntimeConfig) {
    const sharedConfig = config as { sharedConnectionId?: string; sharedModelId?: string };
    const sharedReady = Boolean(sharedConfig.sharedConnectionId && sharedConfig.sharedModelId &&
      this.options.sharedModelReady?.(id, config));
    return JSON.stringify([PROBE_CACHE_SCHEMA, VERSION, process.platform, id, stableValue(config), sharedReady]);
  }

  private get fsTimeoutMs() {
    return this.options.fsTimeoutMs ?? defaultFsTimeoutMs;
  }

  private withProbeSlot<T>(work: () => Promise<T>): Promise<T> {
    const limit = Math.max(1, this.options.maxProbeConcurrency ?? defaultMaxProbeConcurrency);
    return new Promise<T>((resolve, reject) => {
      const start = () => {
        this.runningProbes += 1;
        Promise.resolve().then(work).then(resolve, reject).finally(() => {
          this.runningProbes -= 1;
          const next = this.probeQueue.shift();
          next?.();
        });
      };
      if (this.runningProbes < limit) start();
      else this.probeQueue.push(start);
    });
  }

  private async resolveHarnessExecAsync(
    id: HarnessId,
    config?: HarnessRuntimeConfig,
    options: AgentCliEnvironmentOptions = {},
  ): Promise<string | null> {
    if (this.options.resolveExecutableAsync) {
      return this.options.resolveExecutableAsync(id, config, options);
    }
    return resolveHarnessExecutableAsync(id, config, options, this.fsTimeoutMs);
  }

  private async cacheFingerprintAsync(id: HarnessId, config: HarnessRuntimeConfig): Promise<string> {
    const timeoutMs = this.fsTimeoutMs;
    const executables = id === NATIVE_HARNESS
      ? []
      : this.options.resolveExecutableAsync
        ? [await this.resolveHarnessExecAsync(id, config)].filter((value): value is string => Boolean(value))
        : await resolveHarnessExecutableCandidatesAsync(id, config, {}, timeoutMs);
    const adapter = this.adapters.get(id);
    const nativeConfig = id === NATIVE_HARNESS
      ? ''
      : adapter?.nativeConfigRevisionAsync
        ? await adapter.nativeConfigRevisionAsync(config, timeoutMs)
        : adapter?.nativeConfigRevision?.(config) ?? '';
    const stamps = await Promise.all(executables.map(async executable => {
      try {
        const info = await withFsTimeout(stat(executable), timeoutMs);
        return `${info.size}:${info.mtimeMs}`;
      } catch {
        return 'missing';
      }
    }));
    const sharedConfig = config as { sharedConnectionId?: string; sharedModelId?: string };
    const sharedReady = Boolean(sharedConfig.sharedConnectionId && sharedConfig.sharedModelId &&
      this.options.sharedModelReady?.(id, config));
    return JSON.stringify([
      PROBE_CACHE_SCHEMA, VERSION, process.platform, id, stableValue(config), executables, stamps, nativeConfig, sharedReady,
    ]);
  }

  private cacheFingerprint(id: HarnessId, config: HarnessRuntimeConfig) {
    const executables = id === NATIVE_HARNESS ? [] : resolveHarnessExecutableCandidates(id, config);
    const nativeConfig = id === NATIVE_HARNESS ? '' : this.adapters.get(id)?.nativeConfigRevision?.(config) ?? '';
    const stamps = executables.map(executable => {
      try {
        const info = statSync(executable);
        return `${info.size}:${info.mtimeMs}`;
      } catch {
        return 'missing';
      }
    });
    const sharedConfig = config as { sharedConnectionId?: string; sharedModelId?: string };
    const sharedReady = Boolean(sharedConfig.sharedConnectionId && sharedConfig.sharedModelId &&
      this.options.sharedModelReady?.(id, config));
    // 把完整候选顺序与磁盘状态纳入指纹，首个入口损坏时新增的可用安装路径也会触发复检。
    return JSON.stringify([
      PROBE_CACHE_SCHEMA, VERSION, process.platform, id, stableValue(config), executables, stamps, nativeConfig, sharedReady,
    ]);
  }

  private restoreContextWindowsFromRecord(id: HarnessId, record: HarnessProbeCacheRecord) {
    if (this.contextWindows.has(id)) return;
    this.rememberModelWindows(id, record.info, record.fingerprint);
    const current = this.contextWindows.get(id);
    const legacy = record.reportedContextWindows === undefined;
    const reported = record.reportedContextWindows ?? Object.fromEntries(
      record.info.models.flatMap(model => {
        const tokens = normalizeContextWindowTokens(model.contextWindow);
        return tokens === undefined ? [] : [[model.id, tokens]];
      }),
    );
    for (const [modelId, value] of Object.entries(reported)) {
      const tokens = normalizeContextWindowTokens(value);
      if (tokens !== undefined) current?.reported.set(modelId, tokens);
    }
    if (legacy) {
      try {
        this.options.probeCache?.set(id, { ...record, reportedContextWindows: reported });
      } catch {
        // 旧缓存迁移写入失败时仍保留本次已恢复的窗口信息。
      }
    }
  }

  /** 零同步磁盘 I/O 读取缓存，供窗口恢复和 list() 秒回；拒绝被旧逻辑污染或已标记启动失败的记录。 */
  private persistedFast(id: HarnessId, config = this.configFor(id)): { info: HarnessInfo; fingerprint: string } | undefined {
    try {
      const record = this.options.probeCache?.get(id);
      if (!record || record.info?.id !== id) return;
      if (id !== NATIVE_HARNESS) {
        // 丢弃旧版 schema 写入的 JSON 数组缓存（避免历史 sharedReady 误标就绪记录继续冒充当前状态）。
        if (record.fingerprint.startsWith('[') && !record.fingerprint.startsWith(`[${PROBE_CACHE_SCHEMA},`)) return;
        if ((config as { sharedConnectionId?: string }).sharedConnectionId &&
            record.info.nativeAuthenticated === undefined) return;
        if (record.info.available && record.info.executablePath && cachedCliLaunchFailure(record.info.executablePath)) {
          return;
        }
        if (record.info.available && record.info.probeStatus &&
            ['not_installed', 'path_invalid', 'launch_failed', 'handshake_failed'].includes(record.info.probeStatus)) {
          return;
        }
      }
      if (record.configFingerprint && record.configFingerprint !== this.configFingerprint(id, config)) return;
      this.restoreContextWindowsFromRecord(id, record);
      return { info: this.withKnownContextWindows(id, record.info), fingerprint: record.fingerprint };
    } catch {
      return;
    }
  }

  private isStale(info: HarnessInfo) {
    const checked = Date.parse(info.checkedAt);
    return !Number.isFinite(checked) ||
      Date.now() - checked >= (this.options.refreshAfterMs ?? defaultRefreshAfterMs);
  }

  private scheduleBackgroundVerify(id: HarnessId, cached: { info: HarnessInfo; fingerprint: string }) {
    if (this.pendingBackgroundChecks.has(id) || this.shutdown.signal.aborted) return;
    let task!: Promise<HarnessInfo | undefined>;
    task = this.withProbeSlot(async () => {
      if (this.shutdown.signal.aborted || !this.adapters.has(id)) return undefined;
      const config = this.configFor(id);
      const fingerprint = await this.cacheFingerprintAsync(id, config);
      if (fingerprint === cached.fingerprint && !this.isStale(cached.info)) return undefined;
      const previousKey = harnessProbeSummaryKey(cached.info);
      const next = await this.runProbeWithFingerprint(id, true, fingerprint, config);
      if (next && harnessProbeSummaryKey(next) !== previousKey) {
        try {
          this.options.onProbed?.(next);
        } catch {
          // 推送通知失败不影响已更新的探测缓存。
        }
      }
      return next;
    }).catch(() => undefined).finally(() => {
      if (this.pendingBackgroundChecks.get(id) === task) this.pendingBackgroundChecks.delete(id);
    });
    this.pendingBackgroundChecks.set(id, task);
  }

  /** 同步读取已缓存的探测信息（零磁盘 I/O，不触发新探测），供路由预检读取版本与模型能力。 */
  cachedInfo(id: HarnessId): HarnessInfo | undefined {
    return this.persistedFast(id)?.info;
  }

  /** 优先零同步 I/O 返回上次探测结果，在后台限并发异步核对指纹与新鲜度。 */
  inspect(id: HarnessId): Promise<HarnessInfo> {
    const cached = this.persistedFast(id);
    if (!cached) return this.withProbeSlot(() => this.startProbeAsync(id, false));
    this.scheduleBackgroundVerify(id, cached);
    return Promise.resolve(cached.info);
  }

  private currentProbe(id: HarnessId, adapter = this.lookup(id), fingerprint?: string) {
    const active = this.activeProbes.get(id);
    if (!active || active.adapter !== adapter) return;
    const currentFingerprint = fingerprint ?? this.cacheFingerprint(id, this.configFor(id));
    return active.fingerprint === currentFingerprint ? active.promise : undefined;
  }

  probe(id: HarnessId, force = false): Promise<HarnessInfo> {
    return this.startProbe(id, force);
  }

  /**
   * 优先复用探测阶段已通过 CLI 身份核对的可执行入口（例如 Pi 跳过 PATH 前置 OMP 别名后采纳的官方 Pi），
   * 手动路径或安装器路径仍严格按指定位置解析，并尊重 excludedRoots 工作区排除约束。
   */
  /**
   * 同步获取已完成 CLI 身份核对的可执行入口。
   * 对 Pi 仅命中热缓存时返回，冷启动无缓存或手动/安装器路径返回 null（交由 resolveExecutableAsync 异步核验），绝不同步阻塞事件循环。
   */
  resolveExecutable(
    id: HarnessId,
    config?: HarnessRuntimeConfig,
    options: AgentCliEnvironmentOptions = {},
  ): string | null {
    const effective = config ?? this.configFor(id);
    const hasPinnedPath = Boolean(effective?.executablePath?.trim() || effective?.installedExecutablePath?.trim());
    if (id === 'pi') {
      if (hasPinnedPath) return null;
      const fingerprint = this.cacheFingerprint(id, effective);
      const inMemory = this.verifiedExecutables.get(id);
      const persisted = this.options.probeCache?.get(id);
      const candidate = inMemory?.fingerprint === fingerprint
        ? inMemory.path
        : persisted?.fingerprint === fingerprint && persisted.info.available
          ? persisted.info.executablePath ?? null
          : null;
      if (candidate && !isExcludedPath(candidate, options.excludedRoots)) {
        return canonicalExistingExecutable(candidate);
      }
      return null;
    }
    if (hasPinnedPath) {
      return resolveHarnessExecutable(id, effective, options);
    }
    const fingerprint = this.cacheFingerprint(id, effective);
    const inMemory = this.verifiedExecutables.get(id);
    const persisted = this.options.probeCache?.get(id);
    const candidate = inMemory?.fingerprint === fingerprint
      ? inMemory.path
      : persisted?.fingerprint === fingerprint && persisted.info.available
        ? persisted.info.executablePath ?? null
        : null;
    if (candidate && !isExcludedPath(candidate, options.excludedRoots)) {
      try {
        const resolved = realpathSync.native(candidate);
        if (statSync(resolved).isFile()) return resolved;
      } catch {
        // 缓存路径已失效时回到异步探测，不把未经启动验证的首个候选交给会话。
      }
    }
    return null;
  }

  /**
   * 异步解析可执行入口；对 Pi 在未命中热缓存或指定手动/安装器路径时通过异步子进程核验 CLI 身份，
   * 并按指纹与 excludedRoots 合并并发请求，避免阻塞事件循环且不放松身份检查。
   */
  async resolveExecutableAsync(
    id: HarnessId,
    config?: HarnessRuntimeConfig,
    options: AgentCliEnvironmentOptions = {},
    signal?: AbortSignal,
  ): Promise<string | null> {
    signal?.throwIfAborted();
    const effective = config ?? this.configFor(id);
    const hasPinnedPath = Boolean(effective?.executablePath?.trim() || effective?.installedExecutablePath?.trim());
    if (id !== 'pi') {
      if (hasPinnedPath) return this.resolveExecutable(id, effective, options);
      const cached = this.resolveExecutable(id, effective, options);
      if (cached) return cached;
      await this.probe(id);
      signal?.throwIfAborted();
      return this.resolveExecutable(id, effective, options);
    }
    if (!hasPinnedPath) {
      const cached = this.resolveExecutable(id, effective, options);
      if (cached) return cached;
    }
    const fingerprint = this.cacheFingerprint(id, effective);
    const excludedKey = JSON.stringify((options.excludedRoots ?? []).map(root => {
      try { return realpathSync.native(root); } catch { return resolve(root); }
    }).sort());
    const key = `${fingerprint}::${excludedKey}`;
    let pending = this.pendingPiResolutions.get(key);
    if (!pending) {
      pending = resolveVerifiedPiExecutable(effective, options, this.shutdown.signal)
        .then(verified => {
          if (verified && !hasPinnedPath) {
            this.verifiedExecutables.set(id, { fingerprint, path: verified });
          }
          return verified;
        })
        .finally(() => {
          if (this.pendingPiResolutions.get(key) === pending) {
            this.pendingPiResolutions.delete(key);
          }
        });
      this.pendingPiResolutions.set(key, pending);
    }
    if (!signal) return pending;
    return await new Promise<string | null>((resolvePromise, rejectPromise) => {
      const onAbort = () => rejectPromise(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolvePromise(value);
        },
        error => {
          signal.removeEventListener('abort', onAbort);
          rejectPromise(error);
        },
      );
    });
  }

  /**
   * 异步解析可执行入口并返回探测状态；当引擎已找到但启动失败、握手失败或路径失效时，
   * 抛出包含真实诊断原因的 ApiError，绝不统一误报「未找到可用的引擎程序」。
   */
  async resolveLaunchTargetAsync(
    id: HarnessId,
    config?: HarnessRuntimeConfig,
    options: AgentCliEnvironmentOptions = {},
    signal?: AbortSignal,
  ): Promise<{ executablePath: string; info?: HarnessInfo }> {
    signal?.throwIfAborted();
    const effective = config ?? this.configFor(id);
    if (id === 'pi') {
      const resolved = await this.resolveExecutableAsync(id, effective, options, signal);
      if (!resolved) {
        const manual = effective?.executablePath?.trim();
        throw new ApiError(40001, manual ? `配置的 Pi 路径不存在或不可执行：${manual}` : '未找到可用的引擎程序，请检查引擎设置');
      }
      return { executablePath: resolved };
    }
    const manual = effective?.executablePath?.trim();
    if (manual) {
      if (isExcludedPath(expandHostPath(manual), options.excludedRoots)) {
        throw new ApiError(40001, `配置的引擎路径位于当前工作区内，已按安全策略排除：${manual}`);
      }
      const manualResolved = this.resolveExecutable(id, effective, options);
      if (!manualResolved) {
        throw new ApiError(40001, `配置的引擎路径不存在或不可执行：${manual}`);
      }
    }
    const fingerprint = await this.cacheFingerprintAsync(id, effective);
    const inMemory = this.verifiedExecutables.get(id);
    const cachedInfo = this.cachedInfo(id);
    const rawVerifiedPath = inMemory?.fingerprint === fingerprint
      ? inMemory.path
      : cachedInfo?.available && cachedInfo.executablePath &&
          this.options.probeCache?.get(id)?.fingerprint === fingerprint
        ? cachedInfo.executablePath
        : null;
    const verifiedPath = rawVerifiedPath ? canonicalExistingExecutable(rawVerifiedPath) : null;
    if (verifiedPath && !isExcludedPath(verifiedPath, options.excludedRoots) && !cachedCliLaunchFailure(verifiedPath)) {
      return { executablePath: verifiedPath, info: cachedInfo };
    }
    const probed = await this.probe(id, true);
    signal?.throwIfAborted();
    if (!probed.available) {
      throw new ApiError(40001, probed.reason || '引擎启动或握手失败，请检查引擎设置');
    }
    // 严格复用 resolveExecutable 的规范化与工作区排除校验，禁止直接回退到未经校验的 probed.executablePath。
    const verified = this.resolveExecutable(id, effective, options);
    if (!verified) {
      if (probed.executablePath && isExcludedPath(probed.executablePath, options.excludedRoots)) {
        throw new ApiError(40001, '检测到的引擎程序位于当前工作区内，已按安全策略排除，请在设置中指定工作区外的可执行路径');
      }
      throw new ApiError(40001, probed.reason || '未找到可用的引擎程序，请检查引擎设置');
    }
    return { executablePath: verified, info: probed };
  }

  /** 用户显式重新检测：先强制刷新 macOS 的 npm 前缀，再绕过探测缓存。 */
  refreshProbe(id: HarnessId): Promise<HarnessInfo> {
    const forgetCurrentCandidates = () => {
      for (const candidate of resolveHarnessExecutableCandidates(id, this.configFor(id))) {
        forgetCliLaunchFailure(candidate);
      }
    };
    forgetCurrentCandidates();
    if (process.platform !== 'darwin') return this.startProbe(id, true);
    return refreshAgentCliEnvironment({ force: true }).then(() => {
      forgetCurrentCandidates();
      return this.startProbe(id, true);
    });
  }

  private async startProbeAsync(id: HarnessId, force: boolean): Promise<HarnessInfo> {
    const config = this.configFor(id);
    const fingerprint = await this.cacheFingerprintAsync(id, config);
    return this.runProbeWithFingerprint(id, force, fingerprint, config);
  }

  private startProbe(id: HarnessId, force: boolean): Promise<HarnessInfo> {
    const config = this.configFor(id);
    const fingerprint = this.cacheFingerprint(id, config);
    return this.runProbeWithFingerprint(id, force, fingerprint, config);
  }

  private runProbeWithFingerprint(
    id: HarnessId,
    force: boolean,
    fingerprint: string,
    config = this.configFor(id),
  ): Promise<HarnessInfo> {
    const adapter = this.lookup(id);
    const cached = !force && this.cache.get(id);
    if (cached && this.cacheFingerprints.get(id) === fingerprint) return cached;
    // 首次直接探测前也先恢复上次已确认的实时上报值，避免新进程用旧清单覆盖它。
    this.persistedFast(id, config);
    let pending!: Promise<HarnessInfo>;
    pending = adapter.probe(config, this.shutdown.signal)
      .then(async info => {
        const current = this.cache.get(id);
        const sameRequest = current === pending;
        const sameAdapter = this.adapters.get(id) === adapter;
        const latestConfig = this.configFor(id);
        const sameConfig = (await this.cacheFingerprintAsync(id, latestConfig)) === fingerprint;
        if (!sameRequest || !sameAdapter || !sameConfig) {
          if (current && !sameRequest) return current;
          if (sameAdapter && this.adapters.has(id)) return this.startProbeAsync(id, true);
          return info;
        }
        const sharedConfig = config as { sharedConnectionId?: string; sharedModelId?: string };
        const sharedReady = Boolean(sharedConfig.sharedConnectionId && sharedConfig.sharedModelId &&
          this.options.sharedModelReady?.(id, config));
        // 共享模型仅能替代原生账号登录态，绝不能覆盖未安装、路径失效、启动失败、ACP 握手失败或审批绕过。
        const canApplySharedReady = Boolean(
          info.available &&
          !info.capabilities?.writesBypassApproval &&
          sharedReady,
        );
        const nativeAuthenticated = info.nativeAuthenticated ?? info.authenticated;
        const resolved = {
          ...info, kind: info.kind ?? adapter.kind ?? 'builtin' as const,
          nativeAuthenticated,
          ...(canApplySharedReady ? {
            authenticated: true,
            reason: null,
            probeStatus: 'ready' as const,
          } : {}),
          ...(sharedConfig.sharedConnectionId ? {
            sharedConnectionId: sharedConfig.sharedConnectionId,
            sharedModelId: sharedConfig.sharedModelId ?? '',
          } : {}),
        };
        this.rememberModelWindows(id, resolved, fingerprint);
        if (resolved.available && resolved.executablePath) {
          this.verifiedExecutables.set(id, { fingerprint, path: resolved.executablePath });
        } else {
          this.verifiedExecutables.delete(id);
        }
        const enriched = this.withKnownContextWindows(id, resolved);
        if (id !== NATIVE_HARNESS && this.options.probeCache) {
          try {
            const previous = this.options.probeCache.get(id);
            const reportedContextWindows = previous?.fingerprint === fingerprint
              ? previous.reportedContextWindows
              : undefined;
            this.options.probeCache.set(id, {
              fingerprint,
              configFingerprint: this.configFingerprint(id, config),
              info: enriched,
              reportedContextWindows: reportedContextWindows ?? {},
            });
          } catch {
            // 缓存写入失败不影响本轮探测结果。
          }
        }
        return enriched;
      });
    this.cache.set(id, pending);
    this.cacheFingerprints.set(id, fingerprint);
    this.activeProbes.set(id, { promise: pending, adapter, fingerprint });
    void pending.then(() => {
      if (this.activeProbes.get(id)?.promise === pending) this.activeProbes.delete(id);
    }, () => {
      if (this.activeProbes.get(id)?.promise === pending) this.activeProbes.delete(id);
      if (this.cache.get(id) === pending) {
        this.cache.delete(id);
        this.cacheFingerprints.delete(id);
      }
    });
    return pending;
  }

  private rememberModelWindows(id: HarnessId, info: HarnessInfo, fingerprint = this.cacheFingerprint(id, this.configFor(id))) {
    const existing = this.contextWindows.get(id);
    const current = existing?.fingerprint === fingerprint
      ? existing
      : { fingerprint, defaultModel: '', models: new Map<string, number>(), reported: new Map<string, number>() };
    if (info.defaultModel) current.defaultModel = info.defaultModel;
    if (Array.isArray(info.models)) {
      for (const model of info.models) {
        const contextWindow = normalizeContextWindowTokens(model.contextWindow);
        if (contextWindow !== undefined) current.models.set(model.id, contextWindow);
      }
    }
    this.contextWindows.set(id, current);
  }

  private withKnownContextWindows(id: HarnessId, info: HarnessInfo): HarnessInfo {
    const known = this.contextWindows.get(id);
    if ((!known?.models.size && !known?.reported.size) || !Array.isArray(info.models)) return info;
    let changed = false;
    const models = info.models.map(model => {
      const contextWindow = known.reported.get(model.id) ??
        normalizeContextWindowTokens(model.contextWindow) ??
        known.models.get(model.id);
      if (contextWindow === undefined || contextWindow === model.contextWindow) return model;
      changed = true;
      return { ...model, contextWindow };
    });
    const listed = new Set(models.map(model => model.id));
    for (const [modelId, contextWindow] of known.models) {
      if (listed.has(modelId)) continue;
      changed = true;
      models.push({ id: modelId, label: modelId, contextWindow });
    }
    return changed ? { ...info, models } : info;
  }

  rememberContextWindow(id: HarnessId, modelId: string, contextWindow: unknown) {
    const tokens = normalizeContextWindowTokens(contextWindow);
    if (!modelId || tokens === undefined) return;
    const fingerprint = this.cacheFingerprint(id, this.configFor(id));
    const existing = this.contextWindows.get(id);
    const current = existing?.fingerprint === fingerprint
      ? existing
      : { fingerprint, defaultModel: '', models: new Map<string, number>(), reported: new Map<string, number>() };
    current.models.set(modelId, tokens);
    current.reported.set(modelId, tokens);
    this.contextWindows.set(id, current);
    try {
      const record = this.options.probeCache?.get(id);
      if (!record || record.info?.id !== id ||
        record.fingerprint !== this.cacheFingerprint(id, this.configFor(id))) return;
      let found = false;
      const models = record.info.models.map(model => {
        if (model.id !== modelId) return model;
        found = true;
        return { ...model, contextWindow: tokens };
      });
      if (!found) models.push({ id: modelId, label: modelId, contextWindow: tokens });
      this.options.probeCache?.set(id, {
        ...record,
        info: { ...record.info, models },
        reportedContextWindows: {
          ...record.reportedContextWindows,
          [modelId]: tokens,
        },
      });
    } catch {
      // 引擎已经上报的窗口仍保留在本次运行内，缓存写入失败不影响下一轮。
    }
  }

  modelContextWindow(id: HarnessId, modelId?: string, providerId?: string): { modelId: string; tokens: number } | undefined {
    const adapter = this.lookup(id);
    const entry = this.contextWindows.get(id);
    const cached = entry?.fingerprint === this.cacheFingerprint(id, this.configFor(id)) ? entry : undefined;
    const resolvedModelId = modelId || cached?.defaultModel || '';
    const local = normalizeContextWindowTokens(adapter.contextWindow?.(resolvedModelId || undefined, providerId));
    const tokens = (resolvedModelId ? cached?.reported.get(resolvedModelId) : undefined) ??
      local ?? (resolvedModelId ? cached?.models.get(resolvedModelId) : undefined);
    return tokens !== undefined && tokens > 0 ? { modelId: resolvedModelId, tokens } : undefined;
  }

  ids() {
    return [...this.adapters.keys()];
  }

  list() {
    void refreshAgentCliEnvironment();
    return Promise.all([...this.adapters.keys()].map(id => this.inspect(id)));
  }

  /** 等待已过期、指纹变更或缺失的探测完成；全部走异步指纹与限并发队列，并复用进行中的后台复检。 */
  listFresh() {
    return refreshAgentCliEnvironment().then(() =>
      Promise.all([...this.adapters.keys()].map(async id => {
        const background = this.pendingBackgroundChecks.get(id);
        if (background) {
          const updated = await background;
          if (updated) return updated;
        }
        return this.withProbeSlot(async () => {
          const config = this.configFor(id);
          const fingerprint = await this.cacheFingerprintAsync(id, config);
          const cached = this.persistedFast(id, config);
          if (cached && cached.fingerprint === fingerprint && !this.isStale(cached.info)) return cached.info;
          const adapter = this.lookup(id);
          return this.currentProbe(id, adapter, fingerprint) ?? this.runProbeWithFingerprint(id, true, fingerprint, config);
        });
      })));
  }

  // 检查更新不为每个已连接的 ACP 引擎重复创建会话。实际路径或版本变动时再刷新连接状态。
  async version(id: HarnessId) {
    const info = await this.probe(id);
    if (id.startsWith('acp-')) return info.presetId && info.presetId !== 'custom' ? this.startProbeAsync(id, true) : info;
    if (!Object.hasOwn(BUILTIN_COMMANDS, id)) return info;
    const path = await this.resolveHarnessExecAsync(id, this.configFor(id));
    if (path !== info.executablePath) return this.startProbeAsync(id, true);
    const signal = this.shutdown.signal;
    let version: string | null = null;
    if (id === 'zcode') version = await zcodeVersion(process.env, signal);
    else if (path) {
      try {
        const cliEnv = await agentCliEnvironmentAsync(process.env, {}, this.fsTimeoutMs);
        const result = await runProcess(path, ['--version'], homedir(), signal, 3500, cliEnv);
        if (result.exitCode === 0) {
          const combined = result.stdout + '\n' + result.stderr;
          version = id === 'omp' ? ompVersionFromOutput(combined) : cliVersion(combined);
        }
      } catch {
        signal.throwIfAborted();
      }
    }
    return version === info.version ? info : this.startProbeAsync(id, true);
  }

  versions() {
    return Promise.all([...this.adapters.keys()].filter(id => id !== NATIVE_HARNESS).map(id => this.version(id)));
  }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled([...this.cache.values(), ...this.retiring, ...[...this.adapters.values()].map(adapter => adapter.close?.())]);
  }
}

const BUILTIN_COMMANDS: Record<string, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  pi: 'pi',
  omp: 'omp',
  'deepseek-harness': 'dsh',
  opencode: 'opencode',
  'mimo-code': 'mimo',
  antigravity: 'agy',
  qoder: 'qoder',
  'qoder-cn': 'qodercn',
  zcode: 'acp-extension-zcode',
};

/**
 * OMP 安装目录里的全部候选入口。Windows 安装版可能只提供 %LOCALAPPDATA%\omp\pi.cmd 一类别名，
 * PATH 上没有 omp 命令。只认目录名为 omp 的安装目录，不拿 PATH 上任意 pi 当 OMP；
 * 这样找到的入口是否真的是 Oh My Pi，由探测用 --version（omp/<版本>）确认。只读检查，不改 PATH。
 * 同步与异步实现保持完全一致的枚举顺序、过滤与去重口径，确保探测与启动缓存指纹一致。
 */
function ompInstallDirEntries(
  env: NodeJS.ProcessEnv = process.env,
  excludedRoots?: readonly string[],
): string[] {
  const isWindows = process.platform === 'win32';
  const entries = isWindows
    ? ['omp.exe', 'omp.cmd', 'omp.bat', 'pi.exe', 'pi.cmd', 'pi.bat']
    : ['omp', 'pi', 'omp.exe', 'omp.cmd', 'omp.bat', 'pi.exe', 'pi.cmd', 'pi.bat'];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const base of [env.LOCALAPPDATA, env.APPDATA]) {
    if (!base) continue;
    for (const name of entries) {
      const candidate = join(base, 'omp', name);
      try {
        const file = realpathSync.native(candidate);
        if (isWindows && !/\.(?:exe|cmd|bat)$/iu.test(file)) continue;
        if (isExcludedPath(file, excludedRoots)) continue;
        if (!statSync(file).isFile()) continue;
        accessSync(file, isWindows ? constants.F_OK : constants.X_OK);
        const key = pathCompareKey(file);
        if (!seen.has(key)) {
          seen.add(key);
          result.push(file);
        }
      } catch {
        // 下一个候选。
      }
    }
  }
  return result;
}

/**
 * Antigravity（agy）默认安装目录的全部候选入口。Windows 官方安装器默认放在 %LOCALAPPDATA%\agy\bin\agy.exe，
 * 未及时刷新 PATH 时作为回退检测；保留手动路径优先，只读检查且不改 PATH。
 */
function agyInstallDirEntries(
  env: NodeJS.ProcessEnv = process.env,
  excludedRoots?: readonly string[],
): string[] {
  const isWindows = process.platform === 'win32';
  const entries = isWindows
    ? ['agy.exe', 'agy.cmd', 'agy.bat']
    : ['agy', 'agy.exe', 'agy.cmd', 'agy.bat'];
  const base = env.LOCALAPPDATA;
  if (!base) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const name of entries) {
    const candidate = join(base, 'agy', 'bin', name);
    try {
      const file = realpathSync.native(candidate);
      if (isWindows && !/\.(?:exe|cmd|bat)$/iu.test(file)) continue;
      if (isExcludedPath(file, excludedRoots)) continue;
      if (!statSync(file).isFile()) continue;
      accessSync(file, isWindows ? constants.F_OK : constants.X_OK);
      const key = pathCompareKey(file);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(file);
      }
    } catch {
      // 下一个候选。
    }
  }
  return result;
}

function isExcludedPath(candidate: string, excludedRoots?: readonly string[]): boolean {
  return (excludedRoots ?? []).some(root => {
    try {
      return within(realpathSync.native(root), realpathSync.native(candidate));
    } catch {
      return within(resolve(root), resolve(candidate));
    }
  });
}

function canonicalExistingExecutable(candidate: string): string | null {
  const expanded = expandHostPath(candidate);
  if (!isAbsolute(expanded)) return null;
  const isWindows = process.platform === 'win32';
  try {
    const file = realpathSync.native(expanded);
    if (isWindows && !/^(?:\.exe|\.cmd|\.bat)$/iu.test(extname(file))) return null;
    if (!statSync(file).isFile()) return null;
    accessSync(file, isWindows ? constants.F_OK : constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

function installedChannelMatcher(installedPath: string): ((candidate: string) => boolean) | null {
  const normalized = pathCompareKey(installedPath.replaceAll('\\', '/'));
  const brew = /^(.*)\/(cellar|caskroom)\/([^/]+)\//iu.exec(normalized);
  if (brew) {
    const root = `${brew[1]}/${brew[2]}/${brew[3]}/`;
    return candidate => pathCompareKey(candidate.replaceAll('\\', '/')).startsWith(root);
  }
  const npm = /^(.*\/node_modules\/)((?:@[^/]+\/)?[^/]+)\//iu.exec(normalized);
  if (npm) {
    const root = `${npm[1]}${npm[2]}/`;
    return candidate => pathCompareKey(candidate.replaceAll('\\', '/')).startsWith(root);
  }
  return null;
}

function collectPiCandidates(
  config?: HarnessRuntimeConfig,
  options: AgentCliEnvironmentOptions = {},
): { manual: boolean; candidates: string[] } {
  const manualPath = config?.executablePath?.trim() || config?.installedExecutablePath?.trim() || '';
  const manual = Boolean(manualPath);
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (raw: string | null) => {
    if (!raw) return;
    const file = canonicalExistingExecutable(raw);
    const key = file ? pathCompareKey(file) : '';
    if (!file || isExcludedPath(file, options.excludedRoots) || seen.has(key)) return;
    seen.add(key);
    candidates.push(file);
  };
  if (manual) {
    addCandidate(resolveCliExecutable('pi', manualPath, process.env, options));
  } else {
    for (const entry of cliCandidateEntries('pi', process.env, options)) addCandidate(entry);
  }
  return { manual, candidates };
}

/** 仅检查磁盘上是否存在可用的 Pi 候选文件（零子进程），用于同步派单快速判定未安装。 */
export function hasPiExecutableCandidate(
  config?: HarnessRuntimeConfig,
  options: AgentCliEnvironmentOptions = {},
): boolean {
  return collectPiCandidates(config, options).candidates.length > 0;
}

/**
 * 异步解析并核验官方 Pi 可执行文件身份，确保冷启动（无 probe 缓存）与手动路径场景都绝不误启 Oh My Pi 别名，且不阻塞事件循环。
 * 手动路径或安装器路径只校验该单一路径，不静默换路径；自动解析按 PATH 顺序跳过 OMP 别名。
 */
export async function resolveVerifiedPiExecutable(
  config?: HarnessRuntimeConfig,
  options: AgentCliEnvironmentOptions = {},
  signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  const { manual, candidates } = collectPiCandidates(config, options);
  if (!candidates.length) return null;

  const env = agentCliEnvironment(process.env, options);
  const stepSignal = signal ?? AbortSignal.timeout(3500);
  let foreignVersion: string | null = null;
  let unverifiedCandidate: string | null = null;
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    let output = '';
    try {
      const result = await runProcess(candidate, ['--version'], homedir(), stepSignal, 3500, env);
      if (result.exitCode === 0) output = result.stdout.trim() || result.stderr.trim();
    } catch {
      signal?.throwIfAborted();
      output = '';
    }
    if (!output) {
      unverifiedCandidate ??= candidate;
      continue;
    }
    const ompVersion = ompVersionFromOutput(output);
    if (ompVersion) {
      foreignVersion ??= ompVersion;
      if (manual) throw new ApiError(40001, ompMessages.piEntryIsOmp);
      continue;
    }
    return candidate;
  }
  if (foreignVersion) {
    throw new ApiError(40001, manual ? ompMessages.piEntryIsOmp : ompForeignPiEntryMessage(foreignVersion));
  }
  if (unverifiedCandidate) {
    throw new ApiError(40001, '已找到 Pi 可执行文件但无法确认 CLI 身份，请检查运行环境或重新安装官方 Pi');
  }
  return null;
}

async function ompInstallDirEntriesAsync(
  env: NodeJS.ProcessEnv = process.env,
  excludedRoots?: readonly string[],
  timeoutMs = 1_500,
): Promise<string[]> {
  const isWindows = process.platform === 'win32';
  const entries = isWindows
    ? ['omp.exe', 'omp.cmd', 'omp.bat', 'pi.exe', 'pi.cmd', 'pi.bat']
    : ['omp', 'pi', 'omp.exe', 'omp.cmd', 'omp.bat', 'pi.exe', 'pi.cmd', 'pi.bat'];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const base of [env.LOCALAPPDATA, env.APPDATA]) {
    if (!base) continue;
    for (const name of entries) {
      const candidate = join(base, 'omp', name);
      try {
        const file = await withFsTimeout(realpathNativeAsync(candidate), timeoutMs);
        if (isWindows && !/\.(?:exe|cmd|bat)$/iu.test(file)) continue;
        if (isExcludedPath(file, excludedRoots)) continue;
        const info = await withFsTimeout(stat(file), timeoutMs);
        if (!info.isFile()) continue;
        await withFsTimeout(access(file, isWindows ? constants.F_OK : constants.X_OK), timeoutMs);
        const key = pathCompareKey(file);
        if (!seen.has(key)) {
          seen.add(key);
          result.push(file);
        }
      } catch {
        // 超时或不可访问，继续下一个候选。
      }
    }
  }
  return result;
}

async function agyInstallDirEntriesAsync(
  env: NodeJS.ProcessEnv = process.env,
  excludedRoots?: readonly string[],
  timeoutMs = 1_500,
): Promise<string[]> {
  const isWindows = process.platform === 'win32';
  const entries = isWindows
    ? ['agy.exe', 'agy.cmd', 'agy.bat']
    : ['agy', 'agy.exe', 'agy.cmd', 'agy.bat'];
  const base = env.LOCALAPPDATA;
  if (!base) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const name of entries) {
    const candidate = join(base, 'agy', 'bin', name);
    try {
      const file = await withFsTimeout(realpathNativeAsync(candidate), timeoutMs);
      if (isWindows && !/\.(?:exe|cmd|bat)$/iu.test(file)) continue;
      if (isExcludedPath(file, excludedRoots)) continue;
      const info = await withFsTimeout(stat(file), timeoutMs);
      if (!info.isFile()) continue;
      await withFsTimeout(access(file, isWindows ? constants.F_OK : constants.X_OK), timeoutMs);
      const key = pathCompareKey(file);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(file);
      }
    } catch {
      // 超时或不可访问，继续下一个候选。
    }
  }
  return result;
}

async function canonicalHarnessCandidate(
  raw: string,
  options: AgentCliEnvironmentOptions,
  timeoutMs: number,
  requireExecutable: boolean,
): Promise<string | null> {
  const candidate = expandHostPath(raw.trim());
  if (!candidate || !isAbsolute(candidate)) return null;
  try {
    const file = await withFsTimeout(realpathNativeAsync(candidate), timeoutMs);
    if (process.platform === 'win32' && !/^(?:\.exe|\.cmd|\.bat)$/iu.test(extname(file))) return null;
    if (isExcludedPath(file, options.excludedRoots)) return null;
    const info = await withFsTimeout(stat(file), timeoutMs);
    if (!info.isFile()) return null;
    if (requireExecutable) {
      await withFsTimeout(access(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK), timeoutMs);
    }
    return file;
  } catch {
    return null;
  }
}

/**
 * 按实际启动顺序枚举所有安装入口。自动探测会保留 PATH 中后续候选和产品专属安装目录；
 * 手动路径与安装器确认的入口仍只返回指定的单一路径，绝不静默切换到同名旧程序。
 */
export async function resolveHarnessExecutableCandidatesAsync(
  id: HarnessId,
  config?: HarnessRuntimeConfig,
  options: AgentCliEnvironmentOptions = {},
  timeoutMs = 1_500,
  requireExecutable = true,
): Promise<string[]> {
  const command = config?.command ?? BUILTIN_COMMANDS[id] ?? id;
  const manual = config?.executablePath?.trim();
  if (manual) {
    const resolved = await canonicalHarnessCandidate(manual, options, timeoutMs, requireExecutable);
    return resolved ? [resolved] : [];
  }
  const installed = config?.installedExecutablePath?.trim();
  let matchesInstalledChannel: ((candidate: string) => boolean) | null = null;
  if (installed) {
    const resolved = await canonicalHarnessCandidate(installed, options, timeoutMs, requireExecutable);
    if (resolved) return isExcludedPath(resolved, options.excludedRoots) ? [] : [resolved];
    // 安装器保存的旧版本目录在渠道升级后可能被移除；只允许在相同渠道内重新定位。
    matchesInstalledChannel = installedChannelMatcher(installed);
    if (!matchesInstalledChannel) return [];
  }
  const commandPath = expandHostPath(command);
  const entries = isAbsolute(commandPath)
    ? [commandPath]
    : await cliCandidateEntriesAsync(command, process.env, options, timeoutMs);
  if (command === 'omp') {
    entries.push(...await ompInstallDirEntriesAsync(process.env, options.excludedRoots, timeoutMs));
  } else if (command === 'agy') {
    entries.push(...await agyInstallDirEntriesAsync(process.env, options.excludedRoots, timeoutMs));
  }
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const candidate = await canonicalHarnessCandidate(entry, options, timeoutMs, requireExecutable);
    if (!candidate || isExcludedPath(candidate, options.excludedRoots) ||
      (matchesInstalledChannel && !matchesInstalledChannel(candidate))) continue;
    const key = pathCompareKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(candidate);
  }
  return resolved;
}

export async function resolveHarnessExecutableAsync(
  id: HarnessId,
  config?: HarnessRuntimeConfig,
  options: AgentCliEnvironmentOptions = {},
  timeoutMs = 1_500,
): Promise<string | null> {
  return (await resolveHarnessExecutableCandidatesAsync(id, config, options, timeoutMs))[0] ?? null;
}

export function resolveHarnessExecutableCandidates(
  id: HarnessId,
  config?: HarnessRuntimeConfig,
  options: AgentCliEnvironmentOptions = {},
): string[] {
  const command = config?.command ?? BUILTIN_COMMANDS[id] ?? id;
  // 手动路径始终固定；安装器入口失效时只允许在同一安装渠道内重新定位，不切换同名旧程序。
  const manual = config?.executablePath?.trim();
  if (manual) {
    const file = canonicalExistingExecutable(manual);
    return file && !isExcludedPath(file, options.excludedRoots) ? [file] : [];
  }
  const installed = config?.installedExecutablePath?.trim();
  let matchesInstalledChannel: ((candidate: string) => boolean) | null = null;
  if (installed) {
    const file = canonicalExistingExecutable(installed);
    if (file) return isExcludedPath(file, options.excludedRoots) ? [] : [file];
    matchesInstalledChannel = installedChannelMatcher(installed);
    if (!matchesInstalledChannel) return [];
  }
  const commandPath = expandHostPath(command);
  const entries = isAbsolute(commandPath)
    ? [commandPath]
    : cliCandidateEntries(command, process.env, options);
  if (command === 'omp') {
    entries.push(...ompInstallDirEntries(process.env, options.excludedRoots));
  } else if (command === 'agy') {
    entries.push(...agyInstallDirEntries(process.env, options.excludedRoots));
  }
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const file = canonicalExistingExecutable(entry);
    if (!file || isExcludedPath(file, options.excludedRoots) ||
      (matchesInstalledChannel && !matchesInstalledChannel(file))) continue;
    const key = pathCompareKey(file);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(file);
  }
  return candidates;
}

export function resolveHarnessExecutable(
  id: HarnessId,
  config?: HarnessRuntimeConfig,
  options: AgentCliEnvironmentOptions = {},
) {
  return resolveHarnessExecutableCandidates(id, config, options)[0] ?? null;
}

export function modelOptions(models: HarnessModelOption[], defaultModel: string) {
  const byId = new Map(models.map(model => [model.id, model]));
  if (defaultModel && !byId.has(defaultModel)) byId.set(defaultModel, { id: defaultModel, label: defaultModel });
  return [...byId.values()].map(model => ({ ...model, isDefault: model.id === defaultModel }));
}

export function hasCredentials(filename: string, matches: (auth: Record<string, unknown>) => boolean) {
  try {
    const parsed = JSON.parse(readFileSync(filename, 'utf8').replace(/^\uFEFF/u, ''));
    return Boolean(parsed && typeof parsed === 'object' && matches(parsed));
  } catch {
    return false;
  }
}

/** 异步限时读取凭据文件，避免后台探测在慢磁盘上阻塞主进程事件循环。 */
export async function hasCredentialsAsync(
  filename: string,
  matches: (auth: Record<string, unknown>) => boolean,
  timeoutMs = defaultFsTimeoutMs,
): Promise<boolean> {
  try {
    const raw = await withFsTimeout(readFile(filename, 'utf8'), timeoutMs);
    const parsed = JSON.parse(raw.replace(/^\uFEFF/u, ''));
    return Boolean(parsed && typeof parsed === 'object' && matches(parsed));
  } catch {
    return false;
  }
}

export interface CliIdentityCheck {
  /** 入口的 --version 输出显示它是其它引擎时返回提示文案；undefined 表示身份正常。 */
  foreign: (rawVersionOutput: string) => string | undefined;
  /** 未配置手动路径而入口是其它引擎时，继续尝试的候选（可返回全部候选，这里会跳过已试过的）。 */
  moreCandidates?: () => Promise<string[]>;
  /** 所有入口都是其它引擎时的最终提示；缺省沿用第一条提示。 */
  foreignOnly?: () => string;
}

export async function probeCli(
  adapter: { id: HarnessId; name: string; capabilities: HarnessCapabilities }, command: string,
  config: HarnessRuntimeConfig, authenticated: boolean, signal: AbortSignal, identity?: CliIdentityCheck,
  timeoutMs = defaultFsTimeoutMs,
): Promise<HarnessInfo> {
  const configuredPath = config.executablePath ?? '';
  const manual = Boolean(config.executablePath?.trim());
  const pinned = Boolean(config.executablePath?.trim() || config.installedExecutablePath?.trim());
  const candidates = await resolveHarnessExecutableCandidatesAsync(
    adapter.id, { ...config, command }, {}, timeoutMs, false,
  );
  let output = '';
  let emptyCandidate: string | null = null;
  let foreignReason: string | undefined;
  let adopted: string | null = null;
  const failedCandidates: Array<{ target: string; failure: CliLaunchFailure; priority: number }> = [];
  const rememberFailure = (target: string, failure: CliLaunchFailure) => {
    const priority = failure.kind === 'security' ? 5
      : failure.kind === 'permission' ? 4
        : failure.kind === 'environment' ? 3
          : failure.kind === 'timeout' ? 2 : 1;
    failedCandidates.push({ target, failure, priority });
  };
  const failedCandidate = () => failedCandidates.reduce<(typeof failedCandidates)[number] | null>(
    (best, entry) => (!best || entry.priority > best.priority ? entry : best), null,
  );
  const inspect = async (target: string): Promise<boolean> => {
    const cachedFailure = cachedCliLaunchFailure(target);
    if (cachedFailure) {
      output = '';
      rememberFailure(target, cachedFailure);
      return false;
    }
    try {
      const cliEnv = await agentCliEnvironmentAsync(process.env, {}, timeoutMs);
      const result = await runProcess(target, ['--version'], homedir(), signal, 3500, cliEnv);
      if (result.exitCode === 0) {
        output = result.stdout.trim() || result.stderr.trim();
        if (!output) emptyCandidate ??= target;
        forgetCliLaunchFailure(target);
        return Boolean(output);
      }
      output = '';
      const failure = classifyCliLaunchFailure(result) ?? {
        kind: 'unknown', detail: '', exitCode: result.exitCode, signal: result.signal,
      };
      rememberCliLaunchFailure(target, failure);
      rememberFailure(target, failure);
      return false;
    } catch (error) {
      signal.throwIfAborted();
      output = '';
      const failure = classifyCliLaunchFailure({ error }) ?? {
        kind: 'unknown', detail: error instanceof Error ? error.message : String(error),
      };
      rememberCliLaunchFailure(target, failure);
      rememberFailure(target, failure);
      return false;
    }
  };
  const seen = new Set(candidates);
  const extend = async () => {
    if (!identity?.moreCandidates || pinned) return;
    for (const next of await identity.moreCandidates()) {
      const key = await canonicalHarnessCandidate(next, {}, timeoutMs, false);
      if (!key) continue;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(key);
    }
  };
  await extend();
  for (const candidate of candidates) {
    if (!await inspect(candidate)) continue;
    const foreign = identity?.foreign(output);
    if (foreign !== undefined) {
      foreignReason ??= foreign;
      // 手动路径不静默换：如实报告选错了引擎，由用户切换或改路径。
      if (manual) break;
      continue;
    }
    adopted = candidate;
    break;
  }
  const failed = failedCandidate();
  const executablePath = adopted ?? (pinned ? candidates[0] ?? null : failed?.target ?? emptyCandidate);
  const defaultModel = config.defaultModel ?? '';
  return {
    id: adapter.id, name: adapter.name, capabilities: adapter.capabilities, executablePath, configuredPath, defaultModel,
    available: Boolean(adopted), authenticated, version: adopted ? cliVersion(output) : null,
    reason: adopted
      ? (!authenticated ? '未检测到引擎登录态' : null)
      : foreignReason !== undefined
        ? manual ? foreignReason
          : failed ? cliLaunchFailureReason(failed.failure)
          : identity?.foreignOnly?.() ?? foreignReason
        : !executablePath ? '未找到可执行文件，请安装引擎或设置路径'
        : failed ? cliLaunchFailureReason(failed.failure)
        : emptyCandidate ? '无法运行引擎，请检查可执行文件'
        : !authenticated ? '未检测到引擎登录态' : null,
    models: modelOptions([], defaultModel), checkedAt: new Date().toISOString(),
  };
}

export function engineConfigFile(envKey: string, directory: string, file: string) {
  return resolve(process.env[envKey] || resolve(homedir(), directory), file);
}
