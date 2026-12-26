import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { DesktopDriverEvent, DesktopHostBridge, DesktopHostStatus } from '../src/shared/contract.ts';
import { COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { desktopError } from '../src/integrations/computer-use/errors.ts';
import { helperAssetError, helperEnvironment, locateDesktopHelper } from '../src/integrations/computer-use/helper-assets.ts';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { DESKTOP_RPC_METHODS, wirePermissionsResultSchema } from '../src/integrations/computer-use/protocol.ts';

type DriverEvent = DesktopDriverEvent & { driverGeneration: number; at: string };
type Permissions = DesktopHostStatus['permissions'];

const unknownPermissions = (): Permissions => ({ accessibility: null, screenRecording: null, inputObservation: null });
const maxLogLines = 30;

/** 只保留最近若干行诊断输出的小环；驱动层已做脱敏与截断。 */
class RingLog {
  private readonly lines: string[] = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  push(line: string) {
    this.lines.push(line);
    if (this.lines.length > this.limit) this.lines.splice(0, this.lines.length - this.limit);
  }

  values(): string[] {
    return [...this.lines];
  }
}

/**
 * 电脑操作宿主桥：按需启动随安装包提供的原生 helper。
 * 清单、版本、协议、平台、架构与 SHA256 全部核验通过才会启动；核验失败只让这项能力不可用，不影响应用启动。
 * 普通对话不会调用 start：helper 不运行，也没有任何截图或辅助功能访问。
 */
export function createDesktopHost(options: {
  resourcesPath: string;
  hostVersion: string;
  env?: NodeJS.ProcessEnv;
}): DesktopHostBridge {
  const listeners = new Set<(event: DriverEvent) => void>();
  const log = new RingLog(maxLogLines);
  let driver: NativeHelperDriver | undefined;
  let permissions: Permissions = unknownPermissions();
  // status() 仅做轻量元数据缓存避免频繁同步重算全量 SHA256；start() 始终强制重新核验。
  let cachedAsset: {
    resourcesPath: string;
    manifestPath: string;
    manifestSize: number;
    manifestMtimeMs: number;
    binSize: number;
    binMtimeMs: number;
    asset: ReturnType<typeof locateDesktopHelper>;
  } | undefined;

  const locate = () => locateDesktopHelper({ resourcesPath: options.resourcesPath });
  const locateForStatus = () => {
    const manifestPath = join(options.resourcesPath, 'desktop-helper', `${process.platform}-${process.arch}`, 'manifest.json');
    if (cachedAsset && cachedAsset.resourcesPath === options.resourcesPath
        && cachedAsset.manifestPath === manifestPath && !('reason' in cachedAsset.asset)) {
      try {
        const mStat = lstatSync(manifestPath);
        const bStat = lstatSync(cachedAsset.asset.command);
        if (mStat.isFile() && bStat.isFile()
            && mStat.size === cachedAsset.manifestSize && mStat.mtimeMs === cachedAsset.manifestMtimeMs
            && bStat.size === cachedAsset.binSize && bStat.mtimeMs === cachedAsset.binMtimeMs) {
          return cachedAsset.asset;
        }
      } catch {
        // 文件变更或不可读取时回退完整核验。
      }
    }
    const asset = locate();
    if (!('reason' in asset)) {
      try {
        const mStat = lstatSync(manifestPath);
        const bStat = lstatSync(asset.command);
        cachedAsset = {
          resourcesPath: options.resourcesPath,
          manifestPath,
          manifestSize: mStat.size,
          manifestMtimeMs: mStat.mtimeMs,
          binSize: bStat.size,
          binMtimeMs: bStat.mtimeMs,
          asset,
        };
      } catch {
        cachedAsset = undefined;
      }
    } else {
      cachedAsset = undefined;
    }
    return asset;
  };
  const emit = (event: DriverEvent) => {
    if (event.type === 'permission_changed') permissions = event.permissions;
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* 订阅方的异常不影响 helper 事件继续分发。 */ }
    }
  };

  return {
    async status(): Promise<DesktopHostStatus> {
      const info = driver?.driverInfo;
      const base = {
        helperVersion: info?.helperVersion ?? null, protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
        arch: info?.arch ?? null, running: driver?.running ?? false,
        driverGeneration: info?.driverGeneration ?? 0, permissions,
      };
      const asset = locateForStatus();
      // 清单核验失败时仍返回状态，设置页据此说明这项能力为何不可用。
      return 'reason' in asset
        ? { ...base, available: false, reason: asset.reason, detail: asset.detail,
          ...(asset.manifest ? { helperVersion: asset.manifest.version } : {}) }
        : { ...base, available: true, helperVersion: info?.helperVersion ?? asset.manifest.version, arch: info?.arch ?? asset.manifest.arch };
    },

    async start(signal) {
      const asset = locate();
      if ('reason' in asset) throw helperAssetError(asset);
      if (!driver) {
        driver = new NativeHelperDriver({
          command: asset.command, env: helperEnvironment(options.env ?? process.env),
          hostVersion: options.hostVersion, onEvent: emit,
          onLog: line => log.push('[desktop-helper] ' + line),
        });
      }
      return driver.start(signal);
    },

    async stop() {
      await driver?.stop();
    },

    async request<T>(method: string, params: unknown, request?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
      if (!driver) throw desktopError('driver_unavailable');
      const result = await driver.request<T>(method, params, request);
      // 权限状态只在显式查询时更新；设置页据此提示用户，不代表已通过任何授权。
      if (method === DESKTOP_RPC_METHODS.permissions) {
        const parsed = wirePermissionsResultSchema.safeParse(result);
        if (parsed.success) permissions = parsed.data;
      }
      return result;
    },

    onEvent(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    recentLog() {
      return log.values();
    },
  };
}
