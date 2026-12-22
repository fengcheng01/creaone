import compatibility from '../release-compatibility.json' with { type: 'json' };

export const MACOS_MINIMUM_SYSTEM_VERSION = compatibility.macOS.minimumSystemVersion;

const systemVersionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?$/u;

export type MacOSVersionParts = readonly [bigint, bigint, bigint];

export interface MacOSCompatibility {
  supported: boolean;
  currentVersion: string | null;
  minimumVersion: string;
  reason: string | null;
}

export function parseMacOSVersion(value: unknown): MacOSVersionParts | null {
  if (typeof value !== 'string') return null;
  const match = systemVersionPattern.exec(value);
  if (!match) return null;
  return [BigInt(match[1]), BigInt(match[2]), BigInt(match[3] ?? '0')];
}

export function compareMacOSVersions(left: MacOSVersionParts, right: MacOSVersionParts) {
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  }
  return 0;
}

export function evaluateMacOSCompatibility(
  currentVersion: unknown,
  minimumVersion: string = MACOS_MINIMUM_SYSTEM_VERSION,
): MacOSCompatibility {
  const minimum = parseMacOSVersion(minimumVersion);
  if (!minimum) {
    return {
      supported: false,
      currentVersion: null,
      minimumVersion,
      reason: 'macOS 最低版本配置无效，已阻止更新。',
    };
  }
  const current = parseMacOSVersion(currentVersion);
  if (!current) {
    return {
      supported: false,
      currentVersion: null,
      minimumVersion,
      reason: `无法确认当前 macOS 版本，已阻止更新。请升级到 macOS ${minimumVersion} 或更高版本，或继续使用当前版本。`,
    };
  }
  if (compareMacOSVersions(current, minimum) < 0) {
    return {
      supported: false,
      currentVersion: String(currentVersion),
      minimumVersion,
      reason: `此更新需要 macOS ${minimumVersion} 或更高版本；当前系统为 ${currentVersion}。请升级 macOS，或继续使用当前版本。`,
    };
  }
  return { supported: true, currentVersion: String(currentVersion), minimumVersion, reason: null };
}

