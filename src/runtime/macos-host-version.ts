import { release as osRelease } from 'node:os';

const darwinReleasePattern = /^([0-9]+)\.([0-9]+)(?:\.([0-9]+))?/u;

/**
 * Electron 主进程使用系统产品版本。纯 Node 测试环境仅对 Darwin 内核版本做严格映射；
 * 无法可靠映射时返回 null，由调用方按失败关闭处理。
 */
export function hostMacOSVersion(): string | null {
  try {
    const electronProcess = process as NodeJS.Process & { getSystemVersion?: () => string };
    if (typeof electronProcess.getSystemVersion === 'function') {
      return String(electronProcess.getSystemVersion());
    }
  } catch {
    return null;
  }
  if (process.platform !== 'darwin') return null;
  const match = darwinReleasePattern.exec(osRelease());
  if (!match) return null;
  const darwinMajor = BigInt(match[1]);
  const darwinMinor = BigInt(match[2]);
  if (darwinMajor < 20n || darwinMinor >= 10n) return null;
  return `${darwinMajor - 9n}.${darwinMinor}.${match[3] ?? '0'}`;
}
