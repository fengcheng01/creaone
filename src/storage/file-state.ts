import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, linkSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileInfo } from '../platform/paths.ts';
import { ApiError } from '../shared/errors.ts';

export type FileState = { bytes: Buffer; mode: number } | null;
export const hash = (file: FileState) => file ? createHash('sha256').update(file.bytes).digest('hex') : '';
export const maxFileBytes = 2 * 1024 * 1024;

export function readFileState(file: string, limit = maxFileBytes): FileState {
  const info = fileInfo(file);
  if (!info) return null;
  if (!info.isFile() || info.nlink > 1) throw new ApiError(40301, '仅允许操作没有硬链接的普通文件');
  if (info.size > limit) throw new ApiError(40001, '文件超过大小限制');
  const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const fd = openSync(file, flags);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink > 1 || opened.ino !== info.ino || opened.dev !== info.dev) {
      throw new ApiError(40301, '文件在读取前发生变化');
    }
    if (opened.size > limit) throw new ApiError(40001, '文件超过大小限制');
    const buffer = Buffer.allocUnsafe(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
    }
    if (length !== opened.size || fstatSync(fd).mtimeMs !== opened.mtimeMs) {
      throw new ApiError(40901, '文件在读取期间发生变化');
    }
    return { bytes: buffer.subarray(0, length), mode: opened.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

export function replaceFile(path: string, next: FileState, check?: () => void, exclusive = false): void {
  if (!next) {
    check?.();
    rmSync(path, { force: true });
    return;
  }
  const staging = join(dirname(path), '.creaone-' + randomUUID() + '.tmp');
  try {
    writeFileSync(staging, next.bytes, { flag: 'wx', mode: next.mode, flush: true });
    check?.();
    if (exclusive) {
      // 发布完全写好的文件。即使在最后一次校验后出现同名目标，也不能替换。
      try { linkSync(staging, path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ApiError(40901, '目标已存在，请更换文件名');
        throw error;
      }
    } else {
      // writeFileSync 的 mode 会先经过 umask。它适用于新建文件，但替换已有文件时必须
      // 保留调用方明确给出的权限；否则 0664 在 umask 022 下会悄悄退化成 0644。
      if (process.platform !== 'win32' && fileInfo(path)?.isFile()) chmodSync(staging, next.mode);
      renameSync(staging, path);
    }
  } finally {
    rmSync(staging, { force: true });
  }
}
