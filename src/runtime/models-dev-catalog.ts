/**
 * models.dev 动态规格库缓存与同步服务。
 *
 * 设计参考：https://github.com/xinghe-labs/pi-model-config（MIT License）
 * 的目录缓存、负缓存退避与原子写入设计。本模块不将 Pi 插件作为运行时依赖，
 * 且严禁向 models.dev 发送任何用户 API Key 或敏感凭据。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  matchModelsDevEntry,
  parseModelsDevApiJson,
  type ModelsDevCatalogDocument,
  type ModelsDevMatchResult,
} from '../../common/models-dev-match.ts';

export const DEFAULT_MODELS_DEV_URL = 'https://models.dev/api.json';
/** 默认成功目录缓存 12 小时（符合 6–24 小时建议窗口）。 */
export const DEFAULT_MODELS_DEV_TTL_MS = 12 * 60 * 60 * 1000;
/** 失败后的有界指数退避窗口（1m → 5m → 15m → 60m）。 */
const BACKOFF_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
const DEFAULT_CLOSE_GRACE_MS = 250;

export interface ModelsDevCatalogStatus {
  source: string;
  available: boolean;
  version: string | null;
  fetchedAt: string | null;
  providerCount: number;
  modelCount: number;
  stale: boolean;
  refreshing: boolean;
  lastError: string | null;
  nextRetryAt: string | null;
}

export interface ModelsDevCatalogOptions {
  /** 缓存文件完整路径（默认为 <home>/cache/models-dev-catalog.json）。 */
  cachePath?: string;
  /** 目录地址（测试可注入本地模拟服务地址）。 */
  url?: string;
  /** 成功缓存有效时长（毫秒），默认 12 小时。 */
  ttlMs?: number;
  /** 请求超时时长（毫秒），默认 15 秒。 */
  timeoutMs?: number;
  /** 可注入自定义 fetch（测试模拟网络成功/失败/超时/并发）。 */
  fetchFn?: typeof fetch;
  /** 可注入时钟函数（测试 TTL 与退避）。 */
  now?: () => number;
  /** 关闭时等待在途任务收敛的最长时间，超时后不阻塞运行时退出。 */
  closeGraceMs?: number;
}

/** 原子写入 JSON 文件（先写临时文件再 rename，防止中断或空数据破坏有效缓存）。 */
function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  renameSync(tmpPath, filePath);
}

/**
 * 管理 models.dev/api.json 的本地精简缓存、异步预热、并发合并与失败退避。
 */
export class ModelsDevCatalog {
  private readonly cachePath: string;
  private readonly url: string;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly closeGraceMs: number;

  private catalog: ModelsDevCatalogDocument | undefined;
  private loadedFromDisk = false;
  private inFlight: Promise<ModelsDevCatalogStatus> | undefined;
  private closing: Promise<void> | undefined;
  private state: 'open' | 'closing' | 'closed' = 'open';
  private generation = 0;
  private activeController: AbortController | undefined;
  private cancelTimeout: (() => void) | undefined;
  private lastError: string | null = null;
  private consecutiveFailures = 0;
  private nextRetryAtMs = 0;

  constructor(homeDir: string, options: ModelsDevCatalogOptions = {}) {
    this.cachePath = options.cachePath ?? join(homeDir, 'cache', 'models-dev-catalog.json');
    this.url = options.url ?? DEFAULT_MODELS_DEV_URL;
    this.ttlMs = Math.max(60_000, options.ttlMs ?? DEFAULT_MODELS_DEV_TTL_MS);
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.closeGraceMs = Math.max(0, options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS);
  }

  /** 按需懒加载磁盘有效缓存（校验失败时安全忽略，绝不崩溃）。 */
  private ensureLoadedFromDisk(): void {
    if (this.loadedFromDisk) return;
    this.loadedFromDisk = true;
    try {
      if (!existsSync(this.cachePath)) return;
      const raw = JSON.parse(readFileSync(this.cachePath, 'utf8')) as Partial<ModelsDevCatalogDocument>;
      if (
        raw &&
        raw.schemaVersion === 1 &&
        typeof raw.fetchedAt === 'string' &&
        raw.providers &&
        typeof raw.providers === 'object' &&
        !Array.isArray(raw.providers) &&
        typeof raw.providerCount === 'number' && raw.providerCount > 0 &&
        typeof raw.modelCount === 'number' && raw.modelCount > 0
      ) {
        this.catalog = raw as ModelsDevCatalogDocument;
      }
    } catch {
      // 损坏缓存忽略，等待后台刷新重建
    }
  }

  /** 计算当前缓存是否已过期。 */
  private isStale(): boolean {
    if (!this.catalog) return true;
    const fetchedMs = Date.parse(this.catalog.fetchedAt);
    if (!Number.isFinite(fetchedMs)) return true;
    return this.now() - fetchedMs >= this.ttlMs;
  }

  /** 启动时异步预热（绝不阻塞应用启动，离线环境静默复用缓存）。 */
  warmUp(): void {
    if (this.state !== 'open') return;
    this.ensureLoadedFromDisk();
    if (!this.isStale()) return;
    if (this.now() < this.nextRetryAtMs) return;
    void this.refresh({ force: false }).catch(() => {
      // 预热错误仅记录到状态字段，不影响主流程或离线使用
    });
  }

  /** 获取当前已加载的内存有效目录（未加载时从磁盘读取）。 */
  getCatalog(): ModelsDevCatalogDocument | undefined {
    this.ensureLoadedFromDisk();
    return this.catalog;
  }

  /** 查询动态规格库当前状态。 */
  status(): ModelsDevCatalogStatus {
    this.ensureLoadedFromDisk();
    return {
      source: this.url,
      available: Boolean(this.catalog),
      version: this.catalog?.version ?? null,
      fetchedAt: this.catalog?.fetchedAt ?? null,
      providerCount: this.catalog?.providerCount ?? 0,
      modelCount: this.catalog?.modelCount ?? 0,
      stale: this.isStale(),
      refreshing: this.state === 'open' && Boolean(this.inFlight),
      lastError: this.lastError,
      nextRetryAt: this.nextRetryAtMs > this.now() ? new Date(this.nextRetryAtMs).toISOString() : null,
    };
  }

  /**
   * 刷新 models.dev 目录。
   * - 并发多次刷新自动合并为单一请求；
   * - force=false 时尊重成功缓存 TTL 与失败负缓存退避；
   * - 失败或返回空/畸形数据时保留上次有效缓存，绝不覆盖。
   */
  refresh(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<ModelsDevCatalogStatus> {
    if (this.state !== 'open') return Promise.resolve(this.status());
    this.ensureLoadedFromDisk();
    const force = options.force === true;
    if (this.inFlight) return this.inFlight;
    if (!force) {
      if (this.catalog && !this.isStale()) {
        return Promise.resolve(this.status());
      }
      if (this.now() < this.nextRetryAtMs) {
        return Promise.resolve(this.status());
      }
    }

    const task = this.fetchAndPersist(options.signal)
      .finally(() => {
        if (this.inFlight === task) this.inFlight = undefined;
      });
    this.inFlight = task;
    return task;
  }

  private async fetchAndPersist(externalSignal?: AbortSignal): Promise<ModelsDevCatalogStatus> {
    const generation = this.generation;
    const isCurrent = () => this.state === 'open' && this.generation === generation;
    const controller = new AbortController();
    this.activeController = controller;
    const timer = setTimeout(() => controller.abort(new Error('models.dev 请求超时')), this.timeoutMs);
    this.cancelTimeout = () => clearTimeout(timer);
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, controller.signal])
      : controller.signal;

    try {
      // 严禁向第三方目录服务附带任何 Authorization / x-api-key 请求头。
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (this.catalog?.etag) headers['If-None-Match'] = this.catalog.etag;

      const response = await this.fetchFn(this.url, { method: 'GET', headers, signal });
      if (!isCurrent()) return this.status();
      if (response.status === 304 && this.catalog) {
        const refreshedDoc: ModelsDevCatalogDocument = {
          ...this.catalog,
          fetchedAt: new Date(this.now()).toISOString(),
        };
        atomicWriteJson(this.cachePath, refreshedDoc);
        this.catalog = refreshedDoc;
        this.lastError = null;
        this.consecutiveFailures = 0;
        this.nextRetryAtMs = 0;
        return this.status();
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const rawJson: unknown = await response.json();
      if (!isCurrent()) return this.status();
      const etag = response.headers.get('etag') || undefined;
      const fetchedAt = new Date(this.now()).toISOString();
      const parsed = parseModelsDevApiJson(rawJson, {
        source: this.url,
        fetchedAt,
        etag,
        version: etag ? etag.replace(/"/gu, '').slice(0, 32) : fetchedAt.slice(0, 10),
      });
      if (!parsed) {
        throw new Error('目录响应结构无效或为空，已保留上次有效缓存');
      }
      // 写盘与内存提交在同一同步段内完成；关闭或在途期间导航只可能发生在前面的 await。
      if (!isCurrent()) return this.status();
      atomicWriteJson(this.cachePath, parsed);
      this.catalog = parsed;
      this.lastError = null;
      this.consecutiveFailures = 0;
      this.nextRetryAtMs = 0;
      return this.status();
    } catch (error) {
      if (!isCurrent()) return this.status();
      const idx = Math.min(this.consecutiveFailures, BACKOFF_STEPS_MS.length - 1);
      const backoffMs = BACKOFF_STEPS_MS[idx];
      this.consecutiveFailures += 1;
      this.nextRetryAtMs = this.now() + backoffMs;
      this.lastError = error instanceof Error ? error.message.slice(0, 160) : '网络错误';
      return this.status();
    } finally {
      clearTimeout(timer);
      if (this.activeController === controller) {
        this.activeController = undefined;
        this.cancelTimeout = undefined;
      }
    }
  }

  /**
   * 关闭服务并取消在途刷新。等待有上限，网络忽略 AbortSignal 时也不会阻塞退出；
   * 迟到响应由 generation/state 双重检查丢弃，不能再更新内存或创建缓存文件。
   */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.state = 'closing';
    this.generation += 1;
    this.activeController?.abort(new Error('models.dev 服务已关闭'));
    this.cancelTimeout?.();
    const pending = this.inFlight;
    this.closing = (async () => {
      if (pending) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          pending.catch(() => undefined),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, this.closeGraceMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      this.state = 'closed';
      if (pending && this.inFlight === pending) this.inFlight = undefined;
    })();
    return this.closing;
  }

  /** 在当前有效目录中安全匹配指定模型。 */
  matchModel(input: {
    modelId: string;
    provider?: { id?: string; name?: string; baseUrl?: string; apiType?: string };
  }): ModelsDevMatchResult | undefined {
    this.ensureLoadedFromDisk();
    return matchModelsDevEntry({
      modelId: input.modelId,
      provider: input.provider,
      catalog: this.catalog,
    });
  }
}
