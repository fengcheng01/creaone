import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';

const DEFAULT_PREFIX = 'creaone-test-run-';

/**
 * 本地优先使用开发者配置的临时目录；CI 始终落在 Runner 自己的临时目录。
 * POSIX 使用 TMPDIR，Windows 只读取 TEMP/TMP，不依赖 NODE_ENV。
 */
export function resolveTestTempBase({
  env = process.env,
  platform = process.platform,
  fallback = tmpdir(),
} = {}) {
  const pathApi = platform === 'win32' ? win32 : posix;
  const platformTemp = platform === 'win32'
    ? (env.TEMP || env.TMP)
    : env.TMPDIR;
  const configured = env.CI === 'true' || env.CI === '1'
    ? (env.RUNNER_TEMP || platformTemp)
    : platformTemp;
  return pathApi.resolve(configured || fallback);
}

export function createTestRunTempRoot(options = {}) {
  const base = resolveTestTempBase(options);
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, options.prefix || DEFAULT_PREFIX));
}

export function testTempEnvironment(
  root,
  baseEnvironment = process.env,
  platform = process.platform,
  options = {},
) {
  return {
    ...baseEnvironment,
    CREAONE_TEST_TMP_ROOT: root,
    ...(options.ownerToken && { CREAONE_TEST_PROCESS_OWNER: options.ownerToken }),
    ...(platform === 'win32'
      ? { TEMP: root, TMP: root }
      : { TMPDIR: root }),
  };
}

export function measureDirectory(root) {
  if (!existsSync(root)) return { directories: 0, files: 0, bytes: 0 };
  let directories = 0;
  let files = 0;
  let bytes = 0;
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        directories += 1;
        visit(path);
      } else {
        files += 1;
        const stat = lstatSync(path);
        if (!stat.isSymbolicLink()) bytes += stat.size;
      }
    }
  };
  visit(root);
  return { directories, files, bytes };
}

export function removeTestRunTempRoot(root) {
  rmSync(root, {
    recursive: true,
    force: true,
    // Windows 在测试进程退出后仍可能短暂持有日志、数据库或 Chromium 文件句柄。
    // 仅重试文件系统释放窗口，不放宽测试命令自身的超时。
    maxRetries: process.platform === 'win32' ? 20 : 5,
    retryDelay: 100,
  });
}
