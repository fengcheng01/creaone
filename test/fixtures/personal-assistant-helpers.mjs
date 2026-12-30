import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { normalizeComparableWorktreePath } from '../../src/storage/git-worktrees.ts';

export function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'creaone-pa-v2-'));
}

/** 清理临时目录，对 Windows 上句柄刚关闭后的瞬态 EPERM/EBUSY 做有界重试（不替代显式 close）。 */
export function removeTempDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function listRegisteredWorktreePaths(repoDir) {
  const output = execFileSync('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  return output
    .split(/\r?\n/u)
    .filter(line => line.startsWith('worktree '))
    .map(line => normalizeComparableWorktreePath(line.slice('worktree '.length).trim()));
}

export function hasRegisteredWorktree(repoDir, targetPath) {
  return listRegisteredWorktreePaths(repoDir).includes(normalizeComparableWorktreePath(targetPath));
}

export function withPrependedPath(baseEnv, dir) {
  const next = { ...baseEnv };
  const pathKeys = Object.keys(next).filter(key => key.toUpperCase() === 'PATH');
  const existing = pathKeys.map(key => next[key]).find(Boolean) ?? '';
  for (const key of pathKeys) delete next[key];
  next[process.platform === 'win32' ? 'Path' : 'PATH'] = [dir, existing].filter(Boolean).join(delimiter);
  return next;
}
