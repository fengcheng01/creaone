import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { buildBidirectionalUsdCnyRates } from '../../common/model-pricing.ts';
import type { CostDisplayConfig, ExchangeRateStatus } from '../shared/contract.ts';

/** 默认公开无密钥参考汇率源（Frankfurter / ECB 每日参考汇率），支持通过 CREAONE_EXCHANGE_RATE_URL 覆盖。 */
const DEFAULT_EXCHANGE_RATE_URL = 'https://api.frankfurter.app/latest?from=USD&to=CNY';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const STALE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const BACKOFF_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
const DEFAULT_CLOSE_GRACE_MS = 250;

interface PersistedExchangeRateCache {
  usdToCny: number;
  fetchedAt: string;
  effectiveDate: string;
  source: string;
}

export interface ExchangeRateServiceOptions {
  homeDir: string;
  url?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  closeGraceMs?: number;
}

/**
 * 汇率参考缓存服务（架构对齐 ModelsDevCatalog）：
 * - 磁盘原子缓存 `<home>/cache/exchange-rates.json`，12h TTL，7 天内标为 stale 宽限可用；
 * - 超过 7 天宽限期或缓存缺失时返回 unavailable（绝不写死假汇率冒充实时汇率）；
 * - 支持并发请求去重、失败指数退避、超时保护与手动覆盖优先；
 * - 绝不在每次模型请求或每次 UI 渲染时发起网络请求。
 */
export class ExchangeRateService {
  private readonly cachePath: string;
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly closeGraceMs: number;
  private cache: PersistedExchangeRateCache | null = null;
  private inFlight: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  private state: 'open' | 'closing' | 'closed' = 'open';
  private generation = 0;
  private activeController: AbortController | null = null;
  private cancelTimeout: (() => void) | null = null;
  private failureCount = 0;
  private nextRetryAt = 0;
  private lastError: string | null = null;
  private justFetchedLive = false;

  constructor(options: ExchangeRateServiceOptions) {
    this.cachePath = join(options.homeDir, 'cache', 'exchange-rates.json');
    this.url = (options.url ?? process.env.CREAONE_EXCHANGE_RATE_URL ?? DEFAULT_EXCHANGE_RATE_URL).trim();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = Math.max(1, options.timeoutMs ?? FETCH_TIMEOUT_MS);
    this.closeGraceMs = Math.max(0, options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS);
    this.loadCacheFromDisk();
  }

  private loadCacheFromDisk(): void {
    try {
      const raw = JSON.parse(readFileSync(this.cachePath, 'utf8')) as Partial<PersistedExchangeRateCache>;
      if (
        typeof raw.usdToCny === 'number' && Number.isFinite(raw.usdToCny) && raw.usdToCny > 0 &&
        typeof raw.fetchedAt === 'string' && raw.fetchedAt &&
        typeof raw.effectiveDate === 'string' && raw.effectiveDate &&
        typeof raw.source === 'string' && raw.source
      ) {
        this.cache = {
          usdToCny: raw.usdToCny,
          fetchedAt: raw.fetchedAt,
          effectiveDate: raw.effectiveDate,
          source: raw.source,
        };
      }
    } catch {
      this.cache = null;
    }
  }

  private saveCacheToDisk(entry: PersistedExchangeRateCache): void {
    if (this.state !== 'open') return;
    try {
      mkdirSync(dirname(this.cachePath), { recursive: true });
      const tmp = `${this.cachePath}.${process.pid}.${this.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(entry, null, 2), 'utf8');
      renameSync(tmp, this.cachePath);
    } catch {
      // 缓存写盘失败不影响内存中已取得的汇率，也不阻塞 Agent。
    }
  }

  /** 启动时异步预热（不阻塞主流程启动）。 */
  warmUp(): void {
    if (this.state !== 'open') return;
    if (!this.isCacheFresh() && this.now() >= this.nextRetryAt) {
      void this.refresh(false).catch(() => undefined);
    }
  }

  private isCacheFresh(): boolean {
    if (!this.cache) return false;
    const fetchedMs = Date.parse(this.cache.fetchedAt);
    return Number.isFinite(fetchedMs) && this.now() - fetchedMs <= CACHE_TTL_MS;
  }

  /** 触发在线参考汇率刷新（force=true 忽略 TTL 和退避间隔）。 */
  async refresh(force = true): Promise<void> {
    if (this.state !== 'open') return;
    if (!this.url) {
      this.lastError = '未配置汇率参考源';
      return;
    }
    if (!force && this.isCacheFresh()) return;
    if (!force && this.now() < this.nextRetryAt) return;
    if (this.inFlight) return this.inFlight;

    const run = (async () => {
      const generation = this.generation;
      const isCurrent = () => this.state === 'open' && this.generation === generation;
      const controller = new AbortController();
      this.activeController = controller;
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      this.cancelTimeout = () => clearTimeout(timer);
      try {
        const res = await this.fetchImpl(this.url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        if (!res.ok) {
          throw new Error(`汇率服务返回 HTTP ${res.status}`);
        }
        const json = await res.json() as {
          rates?: { CNY?: unknown };
          date?: unknown;
          base?: unknown;
        };
        if (!isCurrent()) return;
        if (json?.base !== undefined && json.base !== 'USD') {
          throw new Error('汇率响应的基准货币不是 USD');
        }
        const rawRate = json?.rates?.CNY;
        if (typeof rawRate !== 'number' || !Number.isFinite(rawRate) || rawRate <= 0 || rawRate > 1000) {
          throw new Error('汇率响应缺少有效的 USD→CNY 数值');
        }
        const effectiveDate = typeof json.date === 'string' && /^\d{4}-\d{2}-\d{2}/u.test(json.date)
          ? json.date.slice(0, 10)
          : new Date(this.now()).toISOString().slice(0, 10);
        const hostname = (() => {
          try {
            return new URL(this.url).hostname;
          } catch {
            return 'exchange-rate-api';
          }
        })();
        const next: PersistedExchangeRateCache = {
          usdToCny: rawRate,
          fetchedAt: new Date(this.now()).toISOString(),
          effectiveDate,
          source: hostname,
        };
        if (!isCurrent()) return;
        this.cache = next;
        this.justFetchedLive = true;
        this.failureCount = 0;
        this.nextRetryAt = 0;
        this.lastError = null;
        this.saveCacheToDisk(next);
      } catch (error) {
        if (!isCurrent()) return;
        const delay = BACKOFF_STEPS_MS[Math.min(this.failureCount, BACKOFF_STEPS_MS.length - 1)];
        this.failureCount += 1;
        this.nextRetryAt = this.now() + delay;
        this.lastError = error instanceof Error ? error.message.slice(0, 120) : '获取参考汇率失败';
      } finally {
        clearTimeout(timer);
        if (this.activeController === controller) {
          this.activeController = null;
          this.cancelTimeout = null;
        }
      }
    })();

    // 先保存最终 Promise 引用，确保无论是成功还是失败都能精确清理 inFlight，支持后续强制刷新与重试。
    const task: Promise<void> = run.finally(() => {
      if (this.inFlight === task) this.inFlight = null;
    });
    this.inFlight = task;
    return task;
  }

  /** 幂等关闭：取消在途刷新，有界等待，迟到响应不得更新内存或写盘。 */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.state = 'closing';
    this.generation += 1;
    this.activeController?.abort();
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
      if (pending && this.inFlight === pending) this.inFlight = null;
    })();
    return this.closing;
  }

  /** 按当前用户配置解析生效汇率状态（手动覆盖 > 有效缓存 > 宽限期过期缓存 > 不可用）。 */
  getStatus(config: CostDisplayConfig): ExchangeRateStatus {
    if (config.exchangeRateMode === 'manual' && typeof config.manualUsdToCnyRate === 'number' && config.manualUsdToCnyRate > 0) {
      const updatedAt = new Date(this.now()).toISOString();
      const effectiveDate = updatedAt.slice(0, 10);
      return {
        mode: 'manual',
        source: 'manual',
        updatedAt,
        effectiveDate,
        stale: false,
        unavailable: false,
        lastError: null,
        rates: buildBidirectionalUsdCnyRates(config.manualUsdToCnyRate, {
          updatedAt,
          effectiveDate,
          source: 'manual',
        }),
      };
    }

    if (this.cache) {
      const fetchedMs = Date.parse(this.cache.fetchedAt);
      const ageMs = Number.isFinite(fetchedMs) ? this.now() - fetchedMs : Number.POSITIVE_INFINITY;
      if (ageMs <= CACHE_TTL_MS) {
        return {
          mode: config.exchangeRateMode,
          source: this.justFetchedLive ? 'live' : 'cached',
          updatedAt: this.cache.fetchedAt,
          effectiveDate: this.cache.effectiveDate,
          stale: false,
          unavailable: false,
          lastError: this.lastError,
          rates: buildBidirectionalUsdCnyRates(this.cache.usdToCny, {
            updatedAt: this.cache.fetchedAt,
            effectiveDate: this.cache.effectiveDate,
            source: this.cache.source,
          }),
        };
      }
      if (ageMs <= STALE_GRACE_MS) {
        return {
          mode: config.exchangeRateMode,
          source: 'stale_cache',
          updatedAt: this.cache.fetchedAt,
          effectiveDate: this.cache.effectiveDate,
          stale: true,
          unavailable: false,
          lastError: this.lastError,
          rates: buildBidirectionalUsdCnyRates(this.cache.usdToCny, {
            updatedAt: this.cache.fetchedAt,
            effectiveDate: this.cache.effectiveDate,
            source: this.cache.source,
            stale: true,
          }),
        };
      }
    }

    return {
      mode: config.exchangeRateMode,
      source: 'unavailable',
      updatedAt: this.cache?.fetchedAt ?? null,
      effectiveDate: this.cache?.effectiveDate ?? null,
      stale: Boolean(this.cache),
      unavailable: true,
      lastError: this.lastError ?? (this.cache ? '缓存汇率已超过 7 天有效期，请刷新或手动设置' : '暂无可用参考汇率，请刷新或手动设置'),
      rates: [],
    };
  }
}
