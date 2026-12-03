import { lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ApiError } from '../shared/errors.ts';

export function dataHome(): string {
  return resolve(process.env.CREAONE_HOME || join(homedir(), '.creaone'));
}

export function canonicalDirectory(path: string): string {
  if (path && isAbsolute(path)) {
    try {
      const canonical = realpathSync.native(path);
      if (statSync(canonical).isDirectory()) return canonical;
    } catch {
      // 对调用方统一返回参数校验失败。
    }
  }
  throw new ApiError(40001, '工作空间路径必须是本机存在的绝对目录');
}

export function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

export function fileInfo(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

export function isPortablePathSegment(value: string): boolean {
  return Boolean(value && value !== '.' && value !== '..' &&
    !/[\\/<>:"|?*\x00-\x1f]|[. ]$/u.test(value) &&
    !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(value));
}

/** 从授权根逐段验证，避免通过链接、设备文件或 Windows 别名绕过边界。 */
export function workspacePath(root: string | null, input: string, allowMissing = false, protectedHome?: string): string {
  const denied = () => new ApiError(40301, '工作空间路径未授权或越界');
  if (!root || !input || input.includes('\0')) throw denied();
  const parts = input.split(/[\\/]/u);
  if (parts.includes('..') || (process.platform !== 'win32' && input.includes('\\'))) throw denied();
  const windowsDrive = /^[A-Za-z]:$/u;
  if (process.platform === 'win32' && (input.startsWith('\\\\?\\') || input.startsWith('\\\\.\\') ||
      parts.some((part, i) => part && part !== '.' && !(i === 0 && windowsDrive.test(part)) && (
        /[<>:"|?*\x00-\x1f]|[. ]$/u.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part)
      )))) throw denied();
  if (process.platform === 'win32' && /^[A-Za-z]:(?![\\/])/u.test(input)) throw denied();
  const target = resolve(root, input);
  if (!within(root, target) || (protectedHome && within(protectedHome, target))) throw denied();
  try {
    if (relative(root, realpathSync.native(root)) !== '') throw denied();
  } catch {
    throw denied();
  }
  let current = root;
  for (const segment of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, segment);
    const info = fileInfo(current);
    if (!info) {
      if (allowMissing) return target;
      throw new ApiError(40401, '工作空间文件或目录不存在');
    }
    if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1) ||
        (!info.isDirectory() && !info.isFile()) ||
        relative(current, realpathSync.native(current)) !== '') throw denied();
    if (!info.isDirectory() && current !== target) {
      throw new ApiError(40401, '工作空间文件的上级目录不存在');
    }
  }
  return target;
}
