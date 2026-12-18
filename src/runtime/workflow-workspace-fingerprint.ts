import { createHash } from 'node:crypto';
import { open, readdir, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileInfo } from '../platform/paths.ts';
import type { WorkflowWorkspaceFingerprint } from '../shared/contract.ts';

const fingerprintChunkSize = 1024 * 1024;
const workspaceFingerprintIgnored = new Set([
  '.git', 'node_modules', '.orchestrator', '.creaone',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.cache', 'coverage', '.nyc_output', '.DS_Store', 'Thumbs.db',
]);
const workspaceFingerprintLimits = { files: 8_000, bytes: 256 * 1024 * 1024 };

async function digestOpenFile(handle: Awaited<ReturnType<typeof open>>, expectedSize?: number) {
  const before = await handle.stat({ bigint: true });
  if (!before.isFile()) return null;
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(fingerprintChunkSize);
  let size = 0n;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (!bytesRead) break;
    size += BigInt(bytesRead);
    hash.update(buffer.subarray(0, bytesRead));
  }
  const after = await handle.stat({ bigint: true });
  if (size !== before.size || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.mode !== after.mode ||
      (expectedSize !== undefined && size !== BigInt(expectedSize))) return null;
  return { size: Number(size), mode: Number(before.mode), sha256: hash.digest('hex') };
}

export async function digestRegularFile(target: string, expectedSize?: number) {
  try {
    const handle = await open(target, 'r');
    try {
      return await digestOpenFile(handle, expectedSize);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export type WorkspaceFingerprintCapture =
  | { fingerprint: WorkflowWorkspaceFingerprint; reason?: string }
  | { fingerprint?: undefined; reason: string };

/**
 * 汇总工作区源文件的路径、类型与内容摘要，用于判断验证和审测所对应的文件是否仍一致。
 * 跳过依赖和运行时目录；超出扫描上限或遇到无法读取的条目时返回可持久化的具体原因。
 */
export async function captureWorkspaceFingerprint(rootPath: string | null): Promise<WorkspaceFingerprintCapture> {
  if (!rootPath) return { reason: '未配置工作区目录' };
  const summary = createHash('sha256');
  let files = 0;
  let bytes = 0;
  const walk = async (directory: string, prefix: string): Promise<string | undefined> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return '存在无法读取的工作区目录';
    }
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      if (workspaceFingerprintIgnored.has(entry.name) && (entry.isDirectory() || entry.isSymbolicLink() ||
          entry.name === '.git' || entry.name === '.DS_Store' || entry.name === 'Thumbs.db')) continue;
      const relative = prefix ? prefix + '/' + entry.name : entry.name;
      const target = join(directory, entry.name);
      if (entry.isDirectory()) {
        const failure = await walk(target, relative);
        if (failure) return failure;
      } else if (entry.isSymbolicLink()) {
        let link;
        try {
          link = await readlink(target);
        } catch {
          return '存在无法读取的符号链接';
        }
        files += 1;
        if (files > workspaceFingerprintLimits.files) {
          return `超过 ${workspaceFingerprintLimits.files} 个文件的扫描上限`;
        }
        summary.update('link\0' + relative + '\0' + link + '\n');
      } else if (entry.isFile()) {
        const info = fileInfo(target);
        if (!info || !info.isFile()) return '存在无法读取的工作区文件';
        bytes += info.size;
        files += 1;
        if (files > workspaceFingerprintLimits.files) {
          return `超过 ${workspaceFingerprintLimits.files} 个文件的扫描上限`;
        }
        if (bytes > workspaceFingerprintLimits.bytes) {
          return `超过 ${Math.floor(workspaceFingerprintLimits.bytes / 1024 / 1024)} MiB 的扫描上限`;
        }
        const digest = await digestRegularFile(target, info.size);
        if (!digest) return '存在无法读取或读取期间发生变化的工作区文件';
        summary.update('file\0' + relative + '\0' + (digest.mode & 0o7777).toString(8) + '\0' +
          digest.size + '\0' + digest.sha256 + '\n');
      } else {
        return '工作区包含无法核验的特殊文件';
      }
    }
    return undefined;
  };
  const failure = await walk(rootPath, '');
  return failure ? { reason: failure } : {
    fingerprint: {
      digest: summary.digest('hex'),
      files,
      bytes,
    }
  };
}
