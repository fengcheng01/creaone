import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileInfo, hostPathProtection, within, workspacePath } from '../platform/paths.ts';
import { ApiError } from '../shared/errors.ts';
import type { MergeFileState } from '../shared/contract.ts';
import { captureTree, changedFiles, detectGitRepo, entries, git } from './git-checkpoints.ts';
import { readFileState, replaceFile } from './snapshots.ts';

const conflict = () => new ApiError(40901, '主工作区存在冲突文件，是否确认强制覆盖合并？');
const denied = () => new ApiError(40301, '工作树目标路径包含链接、Git 元数据或未授权的文件');
const text = (bytes: Buffer) => bytes.toString('utf8').trim();
const maxFileBytes = 128 * 1024 * 1024;

function segment(id: string) {
  if (!/^[a-z0-9_-]+$/iu.test(id)) throw new ApiError(40001, '工作树标识无效');
  return id;
}

function target(root: string, path: string) {
  if (isAbsolute(path) || path.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/iu.test(part)) ||
      path.includes('\\')) {
    throw denied();
  }
  // 上级是待删除文件时，先校验已存在的路径，应用时再验证完整路径。
  try {
    return workspacePath(root, path, true);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== 40401) throw error;
    return resolve(root, path);
  }
}

function info(path: string) {
  try {
    return fileInfo(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
  }
}

function state(path: string) {
  const entry = info(path);
  if (entry && !entry.isFile() && !entry.isDirectory()) throw denied();
  return entry?.isFile() ? readFileState(path, maxFileBytes) : null;
}

type FileState = ReturnType<typeof state>;

function same(a: FileState, b: FileState) {
  return !a || !b ? a === b : a.mode === b.mode && a.bytes.equals(b.bytes);
}

function worktreeCommonDir(path: string) {
  const pointer = join(path, '.git');
  try {
    if (!fileInfo(pointer)?.isFile()) return null;
    const stored = /^gitdir: (.+)$/u.exec(readFileSync(pointer, 'utf8').trimEnd())?.[1];
    if (!stored) return null;
    const admin = realpathSync.native(resolve(path, stored));
    const back = realpathSync.native(resolve(admin, readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd()));
    if (relative(back, pointer)) return null;
    const common = realpathSync.native(resolve(admin, readFileSync(join(admin, 'commondir'), 'utf8').trimEnd()));
    // 双向指针与 Git 工作树的固定布局必须同时匹配，避免误删其他仓库的引用。
    return relative(join(common, 'worktrees'), dirname(admin)) ? null : common;
  } catch {
    return null;
  }
}

export class GitWorktrees {
  private readonly pool: string;
  private readonly home: string;

  constructor(home: string) {
    this.home = home;
    this.pool = join(home, 'worktrees');
  }

  async createWorktree(repoRoot: string, sessionId: string, taskId: string, homeDir = this.home) {
    if (resolve(homeDir) !== resolve(this.home) || detectGitRepo(repoRoot) !== repoRoot) throw denied();
    if (within(repoRoot, this.pool)) throw new ApiError(40301, '运行时工作树目录必须位于主仓库之外');
    const worktreePath = join(this.pool, segment(sessionId), segment(taskId));
    const worktreeBranch = 'creaone/wt/' + taskId.slice(0, 8);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    workspacePath(this.home, relative(this.home, worktreePath), true);
    mkdirSync(dirname(worktreePath), { recursive: true, mode: 0o700 });
    workspacePath(this.home, relative(this.home, worktreePath), true);
    if (existsSync(worktreePath)) throw new ApiError(40301, '派单工作树目录已存在');
    const baseTree = await captureTree(repoRoot, repoRoot, { fromCurrentIndex: true });
    const head = text(await git(repoRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }));
    const commit = text(await git(repoRoot, ['-c', 'user.name=CreaOne', '-c', 'user.email=worktree@creaone.local',
      '-c', 'commit.gpgSign=false', 'commit-tree', baseTree, ...(head ? ['-p', head] : []), '-m', 'CreaOne 派单工作树基线']));
    let branchCreated = false;
    try {
      await git(repoRoot, ['branch', worktreeBranch, commit]);
      branchCreated = true;
      await git(repoRoot, ['worktree', 'add', '--', worktreePath, worktreeBranch]);
      return { worktreePath, worktreeBranch, baseTree };
    } catch (error) {
      if (branchCreated) await this.removeWorktree(repoRoot, worktreePath, worktreeBranch);
      throw error;
    }
  }

  private pathInPool(path: string) {
    const parts = relative(this.pool, path).split(/[\\/]/u);
    if (!within(this.pool, path) || parts.length !== 2 || parts.some(part => !/^[a-z0-9_-]+$/iu.test(part))) throw denied();
    return workspacePath(this.home, relative(this.home, path), true);
  }

  private async worktreeTree(path: string, baseTree: string) {
    if (detectGitRepo(this.pathInPool(path)) !== path || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(baseTree)) throw denied();
    return captureTree(path, path, { fromCurrentIndex: true });
  }

  private readyRef(path: string) {
    return 'refs/creaone/worktrees/' + segment(basename(dirname(path))) + '/' + segment(basename(path)) + '/ready';
  }

  async diffWorktree(worktreePath: string, baseTree: string) {
    const after = await this.worktreeTree(worktreePath, baseTree);
    const files = await changedFiles(worktreePath, baseTree, after, '二进制文件，可采纳工作树版本');
    if (files.length) await git(worktreePath, ['update-ref', this.readyRef(worktreePath), after]);
    return files;
  }

  async mergeWorktree(repoRoot: string, worktreePath: string, baseTree: string, force: boolean, options: {
    prepare?: (plan: ReadonlyArray<{ path: string; old: FileState; next: FileState }>) => void;
    scope?: string; expectedFiles?: string[];
    finalize?: (files: string[], expectedStates: MergeFileState[]) => Promise<void>;
  } = {}) {
    if (detectGitRepo(repoRoot) !== repoRoot) throw denied();
    const after = await this.worktreeTree(worktreePath, baseTree);
    const ready = text(await git(repoRoot, ['rev-parse', '--verify', this.readyRef(worktreePath)], { allowFailure: true }));
    if ((ready && ready !== after) || (options.expectedFiles && !ready)) throw new ApiError(40001, '工作树改动已变化，无法采纳');
    const [beforeEntries, afterEntries] = await Promise.all([entries(repoRoot, baseTree), entries(repoRoot, after)]);
    const files = [...new Set([...beforeEntries.keys(), ...afterEntries.keys()])].filter(path => {
      const before = beforeEntries.get(path), next = afterEntries.get(path);
      return before?.hash !== next?.hash || before?.mode !== next?.mode;
    });
    if (!files.length || (options.expectedFiles && (files.length !== options.expectedFiles.length ||
      !options.expectedFiles.every(path => files.includes(path))))) {
      throw new ApiError(40001, '工作树改动已变化，无法采纳');
    }
    const plan: { key: string; path: string; old: FileState; next: FileState }[] = [];
    for (const key of files) {
      const path = target(repoRoot, key);
      target(worktreePath, key);
      if (!within(options.scope ?? repoRoot, path) || hostPathProtection(path, this.home)) throw denied();
      const original = beforeEntries.get(key);
      const worker = afterEntries.get(key);
      if ([original, worker].some(entry => entry && !/^100(?:644|755)$/u.test(entry.mode))) throw denied();
      const old = state(path);
      if (!force) {
        const actual = old && text(await git(repoRoot, ['hash-object', '--path=' + key, '--stdin'], { input: old.bytes }));
        const modeChanged = old && original && process.platform !== 'win32' &&
          Boolean(old.mode & 0o100) !== (original.mode === '100755');
        if ((actual || undefined) !== original?.hash || modeChanged) throw conflict();
      }
      const next = worker ? {
        bytes: await git(repoRoot, ['cat-file', '--filters', '--path=' + key, worker.hash]),
        mode: worker.mode === '100755' ? 0o755 : 0o644,
      } : null;
      plan.push({ key, path, old, next });
    }
    const created = new Set<string>();
    const replacements = plan.filter(item => item.next && info(item.path)?.isDirectory()).map(item => item.path);
    const clearEmpty = (path: string) => {
      for (let parent = dirname(path); replacements.some(dir => parent !== dir && within(dir, parent)); parent = dirname(parent)) {
        try { rmdirSync(parent); } catch { break; }
      }
    };
    const apply = (path: string, next: FileState) => {
      if (!next) {
        if (info(path)?.isFile()) rmSync(path, { force: true });
      } else {
        if (info(path)?.isDirectory()) rmdirSync(path);
        const first = mkdirSync(dirname(path), { recursive: true });
        if (first) for (let dir = dirname(path); within(first, dir); dir = dirname(dir)) created.add(dir);
        replaceFile(path, next);
      }
    };
    plan.sort((a, b) => Number(Boolean(a.next)) - Number(Boolean(b.next)) || b.path.length - a.path.length);
    const expectedStates: MergeFileState[] = plan.map(item => item.next ? {
      path: item.key, state: 'file', size: item.next.bytes.length,
      sha256: createHash('sha256').update(item.next.bytes).digest('hex'), mode: item.next.mode,
    } : { path: item.key, state: 'missing' });
    options.prepare?.(plan);
    const applied: typeof plan = [];
    try {
      for (const item of plan) {
        const path = target(repoRoot, item.key);
        if (!same(state(path), item.old)) throw conflict();
        apply(path, item.next);
        applied.push(item);
        if (!item.next) clearEmpty(path);
      }
      await options.finalize?.(files, expectedStates);
    } catch (error) {
      for (const item of applied.reverse()) {
        const path = target(repoRoot, item.key);
        const current = state(path);
        if (item.next ? current?.bytes.equals(item.next.bytes) : !current) apply(path, item.old);
      }
      for (const dir of [...created].sort((a, b) => b.length - a.length)) {
        try { rmdirSync(dir); } catch { /* 保留已有内容的目录。 */ }
      }
      if (['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw conflict();
      throw error;
    }
    const branch = 'creaone/wt/' + basename(worktreePath).slice(0, 8);
    try { await this.removeWorktree(repoRoot, worktreePath, branch); }
    catch (error) {
      if (!options.finalize) throw error;
      // HTTP 合并已保存恢复检查点，会话删除时会重试清理。
    }
    return files;
  }

  async removeWorktree(repoRoot: string | null, worktreePath: string, branch: string) {
    const path = this.pathInPool(worktreePath);
    if (!/^creaone\/wt\/[a-z0-9_-]{1,8}$/iu.test(branch)) throw denied();
    const repo = repoRoot && detectGitRepo(repoRoot) === repoRoot && repoRoot !== path ? repoRoot : null;
    // 已登记的工作树可能还在，但工作区路径已指向另一个仓库。
    const common = worktreeCommonDir(path);
    const cwd = common ?? repo;
    const gitDir = common ? ['--git-dir', common] : [];
    if (cwd) {
      await git(cwd, [...gitDir, 'worktree', 'remove', '--force', '--force', '--', path], { allowFailure: true });
    }
    const prune = common && existsSync(path);
    await rm(this.pathInPool(path), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    if (cwd) {
      if (prune) await git(cwd, [...gitDir, 'worktree', 'prune', '--expire', 'now'], { allowFailure: true });
      await git(cwd, [...gitDir, 'update-ref', '-d', this.readyRef(path)], { allowFailure: true });
      await git(cwd, [...gitDir, 'branch', '-D', '--', branch], { allowFailure: true });
    }
    try { rmdirSync(dirname(path)); } catch { /* 同会话可能还有其他工作树。 */ }
  }

  async removeTaskRemainder(repoRoot: string | null, sessionId: string, taskId: string) {
    const path = this.pathInPool(join(this.pool, segment(sessionId), segment(taskId)));
    if (existsSync(path)) await this.removeWorktree(repoRoot, path, 'creaone/wt/' + taskId.slice(0, 8));
  }

  async cleanupSession(sessionId: string, trees: { repoRoot: string | null; worktreePath: string; worktreeBranch: string }[],
    repoRoot: string | null = null) {
    const sessionPath = join(this.pool, segment(sessionId));
    for (const tree of trees) {
      if (relative(sessionPath, dirname(tree.worktreePath))) throw denied();
      await this.removeWorktree(tree.repoRoot, tree.worktreePath, tree.worktreeBranch);
    }
    workspacePath(this.home, relative(this.home, sessionPath), true);
    if (fileInfo(sessionPath)?.isDirectory()) {
      for (const entry of readdirSync(sessionPath, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[a-z0-9_-]+$/iu.test(entry.name)) await this.removeTaskRemainder(repoRoot, sessionId, entry.name);
      }
    }
    try { rmdirSync(sessionPath); } catch { /* 目录不存在或仍有登记项。 */ }
  }
}
