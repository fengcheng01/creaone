import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  DesktopDriverEvent, DesktopHostBridge, DesktopHostSigningInfo, DesktopHostStatus,
} from '../src/shared/contract.ts';
import { COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { desktopError } from '../src/integrations/computer-use/errors.ts';
import { helperAssetError, helperEnvironment, locateDesktopHelper } from '../src/integrations/computer-use/helper-assets.ts';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { DESKTOP_RPC_METHODS, wirePermissionsResultSchema } from '../src/integrations/computer-use/protocol.ts';

type DriverEvent = DesktopDriverEvent & { driverGeneration: number; at: string };
type Permissions = DesktopHostStatus['permissions'];

const unknownPermissions = (): Permissions => ({ accessibility: null, screenRecording: null, inputObservation: null });
const maxLogLines = 30;
const EXPECTED_HELPER_IDENTIFIER = 'com.creaone.workbench.desktop-helper';

/** 解析 `codesign -dvv` 的只读诊断输出，纯观测、不修改任何签名或系统设置。 */
function parseCodesignInfo(output: string): {
  identifier: string | null;
  teamId: string | null;
  adhoc: boolean;
  developerId: boolean;
} {
  let identifier: string | null = null;
  let teamId: string | null = null;
  let adhoc = false;
  let developerId = false;
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.startsWith('Identifier=')) {
      const value = line.slice('Identifier='.length).trim();
      identifier = value || null;
    } else if (line.startsWith('TeamIdentifier=')) {
      const value = line.slice('TeamIdentifier='.length).trim();
      teamId = value && value !== 'not set' ? value : null;
    } else if (line.startsWith('Signature=')) {
      if (line.slice('Signature='.length).trim().toLowerCase() === 'adhoc') adhoc = true;
    } else if (line.startsWith('Authority=')) {
      if (line.slice('Authority='.length).trim().startsWith('Developer ID Application:')) developerId = true;
    }
  }
  return { identifier, teamId, adhoc, developerId };
}

/** 对单个 Mach-O 或 `.app` 执行短超时只读签名探测；失败返回 null。 */
function readCodesignInfo(targetPath: string) {
  try {
    // `codesign -dvv` 的签名元数据默认输出到 stderr（且退出码为 0），必须用 spawnSync 合并读取 stdout/stderr。
    const result = spawnSync('/usr/bin/codesign', ['-dvv', targetPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 2000,
    });
    const combined = `${String(result.stdout ?? '')}\n${String(result.stderr ?? '')}`.trim();
    if (!combined.includes('Identifier=') && !combined.includes('Signature=')) return null;
    return parseCodesignInfo(combined);
  } catch {
    return null;
  }
}

function inspectMacSigning(resourcesPath: string, helperCommand: string): DesktopHostSigningInfo {
  const helperInfo = readCodesignInfo(helperCommand);
  const candidateApp = resolve(resourcesPath, '../..');
  const appInfo = candidateApp.endsWith('.app') && existsSync(candidateApp)
    ? readCodesignInfo(candidateApp)
    : null;
  if (!helperInfo) {
    return {
      mode: 'unknown',
      appIdentifier: appInfo?.identifier ?? null,
      helperIdentifier: null,
      teamId: appInfo?.teamId ?? null,
      stableAcrossUpdates: false,
    };
  }
  const bothDeveloperId = Boolean(
    helperInfo.developerId && appInfo?.developerId
    && helperInfo.teamId && appInfo.teamId
    && helperInfo.teamId === appInfo.teamId,
  );
  const stableAcrossUpdates = Boolean(
    bothDeveloperId && helperInfo.identifier === EXPECTED_HELPER_IDENTIFIER,
  );
  const mode: DesktopHostSigningInfo['mode'] = bothDeveloperId
    ? 'developer-id'
    : (helperInfo.adhoc || appInfo?.adhoc) ? 'adhoc' : 'unknown';
  return {
    mode,
    appIdentifier: appInfo?.identifier ?? null,
    helperIdentifier: helperInfo.identifier,
    teamId: bothDeveloperId ? helperInfo.teamId : (helperInfo.teamId ?? appInfo?.teamId ?? null),
    stableAcrossUpdates,
  };
}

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

  let cachedSigning: { command: string; binMtimeMs: number; info: DesktopHostSigningInfo } | undefined;
  const locate = () => locateDesktopHelper({ resourcesPath: options.resourcesPath });
  const signingFor = (command: string, binMtimeMs: number): DesktopHostSigningInfo | undefined => {
    if (process.platform !== 'darwin') return undefined;
    if (cachedSigning && cachedSigning.command === command && cachedSigning.binMtimeMs === binMtimeMs) {
      return cachedSigning.info;
    }
    const info = inspectMacSigning(options.resourcesPath, command);
    cachedSigning = { command, binMtimeMs, info };
    return info;
  };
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
    // helper 退出或崩溃后立即清空旧权限快照，避免设置页继续展示陈旧授权状态。
    if (event.type === 'driver_stopped') permissions = unknownPermissions();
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
      if ('reason' in asset) {
        cachedSigning = undefined;
        return {
          ...base, available: false, reason: asset.reason, detail: asset.detail,
          ...(asset.manifest ? { helperVersion: asset.manifest.version } : {}),
        };
      }
      let binMtimeMs = 0;
      try { binMtimeMs = lstatSync(asset.command).mtimeMs; } catch { binMtimeMs = 0; }
      const signing = signingFor(asset.command, binMtimeMs);
      return {
        ...base,
        available: true,
        helperVersion: info?.helperVersion ?? asset.manifest.version,
        arch: info?.arch ?? asset.manifest.arch,
        ...(signing ? { signing } : {}),
      };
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
