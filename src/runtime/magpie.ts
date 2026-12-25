import { schemas } from '../shared/contract.ts';
import type { HostBridge, Input, MagpieModelItem, MagpieStatusData } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { discoverModelList, publicProvider } from './models.ts';
import type { Models } from './models.ts';
import { detectMagpieInstallation } from './magpie-install.ts';

const defaultUrl = 'http://127.0.0.1:3425';
const defaultRefreshAfterMs = 30_000;

function urls(value = process.env.CREAONE_MAGPIE_URL || defaultUrl) {
  const parsed = schemas.magpieSync.shape.baseUrl.safeParse(value);
  if (!parsed.success || !parsed.data) throw new ApiError(40001, 'Magpie 地址必须是无凭证的 HTTP 或 HTTPS 地址');
  const dashboardUrl = parsed.data.replace(/\/+$/u, '').replace(/\/v1$/u, '');
  return { dashboardUrl, baseUrl: dashboardUrl + '/v1' };
}

interface CachedMagpieStatus extends Omit<MagpieStatusData, 'checkedAt' | 'stale' | 'refreshing'> {
  checkedAtMs: number;
}

export interface MagpieStatusMonitorOptions {
  /** 缓存在此间隔内直接复用，过期后先返回上次结果并在后台复检。 */
  refreshAfterMs?: number;
  now?: () => number;
  /** 测试或宿主可替换模型读取，状态缓存与并发合并仍由监控器统一处理。 */
  probe?: (baseUrl: string, signal: AbortSignal) => Promise<MagpieModelItem[]>;
  /** 测试可替换本机安装探测，避免依赖运行测试的机器环境。 */
  detectInstalled?: () => boolean;
}

/**
 * 缓存本机 Magpie 探测结果并合并同一地址的并发请求。
 * 过期缓存用于立即展示，手动探测通过 force 等待真实结果；后台复检仍只保留一路请求。
 */
export class MagpieStatusMonitor {
  private readonly registry: Models;
  private readonly refreshAfterMs: number;
  private readonly now: () => number;
  private readonly probeModels?: MagpieStatusMonitorOptions['probe'];
  private readonly detectInstalled: () => boolean;
  private readonly shutdown = new AbortController();
  private readonly cache = new Map<string, CachedMagpieStatus>();
  private readonly pending = new Map<string, Promise<MagpieStatusData>>();

  constructor(registry: Models, options: MagpieStatusMonitorOptions = {}) {
    this.registry = registry;
    this.refreshAfterMs = options.refreshAfterMs ?? defaultRefreshAfterMs;
    this.now = options.now ?? Date.now;
    this.probeModels = options.probe;
    this.detectInstalled = options.detectInstalled ?? detectMagpieInstallation;
  }

  private addressKey() {
    try {
      const addresses = urls();
      return addresses.baseUrl + '\n' + addresses.dashboardUrl;
    } catch {
      return 'invalid:' + (process.env.CREAONE_MAGPIE_URL ?? '');
    }
  }

  private present(cached: CachedMagpieStatus, stale: boolean, refreshing: boolean): MagpieStatusData {
    return {
      ...cached,
      models: [...cached.models],
      checkedAt: new Date(cached.checkedAtMs).toISOString(),
      stale,
      refreshing,
    };
  }

  private async probe(): Promise<CachedMagpieStatus> {
    const installed = this.detectInstalled();
    const configured = Boolean(process.env.CREAONE_MAGPIE_URL?.trim());
    let addresses = urls(defaultUrl);
    try {
      addresses = urls();
      const models = this.probeModels
        ? await this.probeModels(addresses.baseUrl, this.shutdown.signal)
        : await discoverModelList(addresses.baseUrl, 'openai-compatible', undefined, this.shutdown.signal, true);
      this.registry.rememberContextWindows(addresses.baseUrl, 'openai-compatible', models, {
        providerId: 'magpie-router',
      });
      return { ...addresses, installed, configured, online: true, error: null, models, checkedAtMs: this.now() };
    } catch (error) {
      return {
        ...addresses,
        installed,
        configured,
        online: false,
        error: error instanceof ApiError ? error.message : 'Magpie 网关不可用',
        models: [],
        checkedAtMs: this.now(),
      };
    }
  }

  private refresh(key: string): Promise<MagpieStatusData> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    let pending: Promise<MagpieStatusData>;
    pending = this.probe()
      .then(cached => {
        this.cache.set(key, cached);
        return this.present(cached, false, false);
      });
    this.pending.set(key, pending);
    const clear = () => {
      if (this.pending.get(key) === pending) this.pending.delete(key);
    };
    void pending.then(clear, clear);
    return pending;
  }

  /** force=true 用于用户手动探测；普通读取优先复用缓存，过期时立即返回上次结果。 */
  status(force = false): Promise<MagpieStatusData> {
    const key = this.addressKey();
    const cached = this.cache.get(key);
    if (!cached || force) return this.refresh(key);
    const stale = this.now() - cached.checkedAtMs >= this.refreshAfterMs;
    if (stale && !this.pending.has(key)) void this.refresh(key);
    return Promise.resolve(this.present(cached, stale, this.pending.has(key)));
  }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled([...this.pending.values()]);
  }
}

export function syncToStore(store: Store, host: HostBridge, input: Input<'magpieSync'>) {
  return publicProvider(store.saveProvider({
    ...input, baseUrl: urls(input.baseUrl).baseUrl, name: 'Magpie 本地路由', apiType: 'openai-compatible', apiKey: '',
  }, host, 'magpie-router'));
}
