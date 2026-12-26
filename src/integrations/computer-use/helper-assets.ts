import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../../../common/computer-use.ts';
import type { DesktopHelperManifest } from '../../../common/computer-use.ts';
import { desktopError } from './errors.ts';

/** helper 可执行文件的大小上限：超出说明清单指向的不是预期产物。 */
const maxHelperBytes = 64 * 1024 * 1024;

const manifestSchema = z.object({
  version: z.string().min(1).max(64),
  protocolVersion: z.number().int().positive(),
  platform: z.enum(['darwin', 'win32']),
  arch: z.enum(['arm64', 'x64']),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  // 只接受目录内的纯文件名，不允许路径分隔符，避免清单把宿主引到别处。
  file: z.string().min(1).max(128).refine(name => name !== '.' && name !== '..' && !/[\\/:\u0000-\u001f]/u.test(name)),
  license: z.string().min(1).max(128),
  upstream: z.object({ name: z.string().min(1), commit: z.string().min(1), license: z.string().min(1) }).optional(),
}).strict();

export type HelperAssetProblem =
  | { reason: 'unsupported_platform'; detail: string; manifest: null }
  | { reason: 'helper_unavailable'; detail: string; manifest: DesktopHelperManifest | null }
  | { reason: 'helper_mismatch'; detail: string; manifest: DesktopHelperManifest | null };

export type HelperAsset = { manifest: DesktopHelperManifest; command: string };

export function helperAssetError(problem: HelperAssetProblem) {
  return desktopError(problem.reason, problem.detail);
}

/**
 * 定位随安装包提供的 helper：目录、清单、平台、架构、协议版本、版本号与 SHA256 全部核验通过才返回可执行路径。
 * 任何一项不符都只让电脑操作不可用，并说明原因；不回退到 PATH 里的同名程序。
 */
export function locateDesktopHelper(options: {
  resourcesPath: string;
  platform?: NodeJS.Platform;
  arch?: string;
}): HelperAsset | HelperAssetProblem {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform !== 'darwin' && platform !== 'win32') {
    return { reason: 'unsupported_platform', detail: `当前系统 ${platform} 没有电脑操作 helper`, manifest: null };
  }
  if (arch !== 'arm64' && arch !== 'x64') {
    return { reason: 'unsupported_platform', detail: `当前架构 ${arch} 没有电脑操作 helper`, manifest: null };
  }
  if (!isAbsolute(options.resourcesPath)) {
    return { reason: 'helper_unavailable', detail: 'helper 资源目录不是绝对路径', manifest: null };
  }
  const directory = join(options.resourcesPath, 'desktop-helper', `${platform}-${arch}`);
  const readManifest = (): DesktopHelperManifest =>
    manifestSchema.parse(JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')));
  let manifest: DesktopHelperManifest;
  try {
    manifest = readManifest();
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
    return {
      reason: missing ? 'helper_unavailable' : 'helper_mismatch',
      detail: missing ? '安装包内没有电脑操作 helper，或该平台尚未构建' : '电脑操作 helper 清单格式不符',
      manifest: null,
    };
  }
  const mismatch = (detail: string): HelperAssetProblem => ({ reason: 'helper_mismatch', detail, manifest });
  if (manifest.platform !== platform || manifest.arch !== arch) {
    return mismatch('电脑操作 helper 与当前平台或架构不符');
  }
  if (manifest.protocolVersion !== COMPUTER_USE_PROTOCOL_VERSION) {
    return mismatch(`电脑操作协议版本不一致：helper ${manifest.protocolVersion}，宿主 ${COMPUTER_USE_PROTOCOL_VERSION}`);
  }
  if (manifest.version !== COMPUTER_USE_HELPER_VERSION) {
    return mismatch(`电脑操作 helper 版本不一致：${manifest.version}，宿主要求 ${COMPUTER_USE_HELPER_VERSION}`);
  }
  const command = join(directory, manifest.file);
  let size: number;
  try {
    const stats = lstatSync(command);
    // 不接受符号链接：可执行文件必须是安装包内经过摘要核验的普通文件。
    if (!stats.isFile()) return { reason: 'helper_unavailable', detail: '电脑操作 helper 不是普通文件', manifest };
    // 类 Unix 系统上没有任何可执行位时无法启动；Windows NTFS 无 POSIX 可执行位，跨平台测试亦跳过。
    if (process.platform !== 'win32' && platform !== 'win32' && !(stats.mode & 0o111)) {
      return { reason: 'helper_unavailable', detail: '电脑操作 helper 没有可执行权限', manifest };
    }
    size = stats.size;
  } catch {
    return { reason: 'helper_unavailable', detail: '安装包内缺少电脑操作 helper 可执行文件', manifest };
  }
  if (size <= 0 || size > maxHelperBytes) {
    return mismatch('电脑操作 helper 文件大小异常');
  }
  const digest = createHash('sha256').update(readFileSync(command)).digest('hex');
  if (digest !== manifest.sha256) return mismatch('电脑操作 helper 可执行文件摘要与清单不符');
  return { manifest, command };
}

const commonEnvKeys = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TEMP', 'TMP', 'TZ'];
const windowsEnvKeys = [
  'SystemRoot', 'WINDIR', 'SystemDrive', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'USERNAME', 'LOCALAPPDATA', 'APPDATA',
  'PROGRAMDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'HOMEDRIVE', 'HOMEPATH',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
];

/**
 * helper 只拿到运行所需的最小环境变量；其余一律不传，模型密钥与运行时令牌不会进入 helper 进程。
 */
export function helperEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const allowed = platform === 'win32' ? [...commonEnvKeys, ...windowsEnvKeys] : commonEnvKeys;
  const result: Record<string, string> = {};
  for (const key of allowed) {
    const value = env[key];
    if (typeof value === 'string' && value.length > 0) result[key] = value;
  }
  return result;
}
