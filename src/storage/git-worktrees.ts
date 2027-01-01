import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileInfo, hostPathProtection, within, workspacePath } from '../platform/paths.ts';
import { ApiError } from '../shared/errors.ts';
import type {
  FileConflictConfirmation, FileConflictPreview, FileConflictPreviewData, MergeFileState,
} from '../shared/contract.ts';
import {
  captureTree, changedFiles, detectGitRepo, ensureRepoIdentity, entries, git, readRepoIdentity, resolveGitCommonDir,
} from './git-checkpoints.ts';
export { ensureRepoIdentity, readRepoIdentity, resolveGitCommonDir };
import { readFileState, replaceFile } from './snapshots.ts';
import { conflictPreview, fileConflictConfirmationMatches } from './file-conflict-preview.ts';

function mergeConflictPreview(files: FileConflictPreview[]): FileConflictPreviewData {
  return {
    kind: 'worktree_merge',
    currentLabel: '主工作区当前内容',
    incomingLabel: 'Worktree 待合入内容',
    files,
  };
}
const conflict = (files: FileConflictPreview[] = []) => new ApiError(
  40901,
  '主工作区存在冲突文件，是否确认强制覆盖合并？',
  undefined,
  files.length ? mergeConflictPreview(files) : undefined,
);
const denied = () => new ApiError(40301, '工作树目标路径包含链接、Git 元数据或未授权的文件');
const text = (bytes: Buffer) => bytes.toString('utf8').trim();
const maxFileBytes = 128 * 1024 * 1024;

function segment(id: string) {
  if (!/^[a-z0-9_-]+$/iu.test(id)) throw new ApiError(40001, '工作树标识无效');
  return id;
}

/** 仓库内相对路径的固定格式：不允许绝对路径、上级跳转、Git 元数据目录与反斜杠。 */
function relativeKey(path: string) {
  if (isAbsolute(path) || path.split('/').some(part => !part || part === '.' || part === '..' || /^\.git$/iu.test(part)) ||
      path.includes('\\')) {
    throw denied();
  }
  return path;
}

function target(root: string, path: string) {
  relativeKey(path);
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
type TreeEntry = { mode: string; hash: string };

function same(a: FileState, b: FileState) {
  return !a || !b ? a === b : a.mode === b.mode && a.bytes.equals(b.bytes);
}

/** 将路径归一化以便跨软链接（如 macOS /var ↔ /private/var）及 Windows 大小写准确比对。 */
export function normalizeComparableWorktreePath(targetPath: string): string {
  const abs = resolve(targetPath);
  let normalized = abs;
  try {
    normalized = realpathSync.native(abs);
  } catch {
    let current = dirname(abs);
    let suffix = relative(current, abs);
    while (current && current !== dirname(current)) {
      try {
        normalized = join(realpathSync.native(current), suffix);
        break;
      } catch {
        current = dirname(current);
        suffix = relative(current, abs);
      }
    }
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

const WORKTREE_IDENTITY_FILE = 'creaone-worktree-id';

/** P01/P02：单棵工作树私有身份标记（保存在 .git/worktrees/<name>/ 内，不污染工作区文件与 refs/creaone/worktrees/）。 */
export interface WorktreeIdentityMarker {
  version: 1;
  instanceId: string;
  repoId: string | null;
  worktreePath: string;
  branch: string | null;
  detached: boolean;
}

/** P01/P02：读取单棵工作树专属 Git 管理目录内的身份标记。 */
export function readWorktreeIdentity(adminDir: string): WorktreeIdentityMarker | null {
  try {
    const file = join(adminDir, WORKTREE_IDENTITY_FILE);
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<WorktreeIdentityMarker>;
    if (
      parsed.version !== 1
      || typeof parsed.instanceId !== 'string'
      || !parsed.instanceId
      || typeof parsed.worktreePath !== 'string'
      || !parsed.worktreePath
      || typeof parsed.detached !== 'boolean'
    ) {
      return null;
    }
    return {
      version: 1,
      instanceId: parsed.instanceId,
      repoId: typeof parsed.repoId === 'string' && parsed.repoId ? parsed.repoId : null,
      worktreePath: parsed.worktreePath,
      branch: typeof parsed.branch === 'string' && parsed.branch ? parsed.branch : null,
      detached: parsed.detached,
    };
  } catch {
    return null;
  }
}

/** P01/P02：写入单棵工作树专属 Git 管理目录内的身份标记（位于 .git/worktrees/<name>/）。 */
export function writeWorktreeIdentity(adminDir: string, marker: WorktreeIdentityMarker): void {
  const file = join(adminDir, WORKTREE_IDENTITY_FILE);
  writeFileSync(file, `${JSON.stringify(marker)}\n`, { encoding: 'utf8', mode: 0o600 });
}

/** P01/P02：严格核验双向指针并一次性返回 adminDir、commonDir、repoId 与单树 identity marker。 */
export function resolveWorktreeAdminLink(path: string): {
  adminDir: string;
  commonDir: string;
  repoId: string | null;
  marker: WorktreeIdentityMarker | null;
} | null {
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
    if (relative(join(common, 'worktrees'), dirname(admin))) return null;
    return {
      adminDir: admin,
      commonDir: common,
      repoId: readRepoIdentity(common),
      marker: readWorktreeIdentity(admin),
    };
  } catch {
    return null;
  }
}

/** 仅依据双向指针定位工作树所属原仓库的 common git dir（不触碰其他工作树）。 */
export function resolveWorktreeCommonDir(path: string): string | null {
  return resolveWorktreeAdminLink(path)?.commonDir ?? null;
}

/**
 * M02：仅定向删除目标 worktreePath 对应的单一 .git/worktrees/<entry> 登记目录。
 * 绝不执行全仓 `git worktree prune`，确保同仓库暂时离线/未挂载或锁定的其他工作树完好无损。
 */
export async function pruneSingleWorktreeAdminEntry(
  commonDir: string,
  targetWorktreePath: string,
): Promise<boolean> {
  const worktreesDir = join(commonDir, 'worktrees');
  if (!existsSync(worktreesDir)) return false;
  const targetComparable = normalizeComparableWorktreePath(targetWorktreePath);
  let removed = false;
  for (const entry of readdirSync(worktreesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const entryDir = join(worktreesDir, entry.name);
    const gitdirFile = join(entryDir, 'gitdir');
    if (!existsSync(gitdirFile)) continue;
    try {
      const raw = readFileSync(gitdirFile, 'utf8').trimEnd();
      if (!raw) continue;
      const resolvedGitdir = resolve(entryDir, raw);
      if (basename(resolvedGitdir) !== '.git') continue;
      if (normalizeComparableWorktreePath(dirname(resolvedGitdir)) !== targetComparable) continue;
      await rm(entryDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed = true;
    } catch {
      // 单条元数据损坏或暂不可读时跳过，不波及其他工作树。
    }
  }
  return removed;
}

/** Q01：明确区分工作树清理结果，防止将「无法核实/身份不符跳过」误判为已清理并清空恢复记录。 */
export type WorktreeCleanupStatus = 'cleaned' | 'already_absent' | 'unverifiable' | 'blocked';

export interface WorktreeOwnershipOptions {
  expectedRepoId?: string | null;
  expectedWorktreeId?: string | null;
  strictDirectoryOwnership?: boolean;
  expectedDetached?: boolean;
  requireRepoWhenAbsent?: boolean;
  throwOnUnverifiable?: boolean;
}

export class GitWorktrees {
  private readonly pool: string;
  private readonly home: string;

  constructor(home: string) {
    this.home = home;
    this.pool = join(home, 'worktrees');
  }

  /** P07a：在单次 Git 引用事务中原子创建任务分支与基线锚点；任一冲突/锁占用零残留。 */
  private async createBranchAndBaseAtomic(repoRoot: string, branch: string, baseRef: string, commit: string): Promise<void> {
    const tx = `start\ncreate refs/heads/${branch} ${commit}\ncreate ${baseRef} ${commit}\nprepare\ncommit\n`;
    await git(repoRoot, ['update-ref', '--stdin'], { input: Buffer.from(tx, 'utf8') });
  }

  /** Q02：仅回滚本次引用事务创建且未被改指/未检出的分支与基线锚点，绝不触碰任何磁盘目录。 */
  private async rollbackCreatedRefsOnly(
    repoRoot: string,
    branch: string,
    baseRef: string,
    expectedCommit: string,
  ): Promise<void> {
    let checkedOutElsewhere = false;
    try {
      const wtList = (await git(repoRoot, ['worktree', 'list', '--porcelain'])).toString('utf8');
      const needle = `branch refs/heads/${branch}`;
      checkedOutElsewhere = wtList.split(/\r?\n/u).some(line => line.trim() === needle);
    } catch {
      checkedOutElsewhere = true;
    }
    if (!checkedOutElsewhere) {
      await git(repoRoot, ['update-ref', '-d', `refs/heads/${branch}`, expectedCommit], { allowFailure: true });
    }
    const afterBranch = text(await git(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}`], { allowFailure: true }));
    if (!afterBranch) {
      await git(repoRoot, ['update-ref', '-d', baseRef, expectedCommit], { allowFailure: true });
    }
  }

  /** Q02：仅在 git worktree add 成功返回后（后续写标记失败时）正面核验确系本次新建树再清理目录与单条管理项。 */
  private async rollbackJustAddedWorktree(
    repoRoot: string,
    commonDir: string | null,
    worktreePath: string,
    expectedBranch: string | null,
    expectedCommit: string,
  ): Promise<void> {
    if (!commonDir || !existsSync(worktreePath)) return;
    const link = resolveWorktreeAdminLink(worktreePath);
    if (!link || normalizeComparableWorktreePath(link.commonDir) !== normalizeComparableWorktreePath(commonDir)) {
      return;
    }
    // 若已写入其他身份标记，说明目录已被其他操作接管，严禁误删。
    if (link.marker) return;
    const symRef = text(await git(worktreePath, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }));
    const headOid = text(await git(worktreePath, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }));
    if (expectedBranch) {
      if (symRef !== `refs/heads/${expectedBranch}` || headOid !== expectedCommit) return;
    } else if (symRef || headOid !== expectedCommit) {
      return;
    }
    await git(repoRoot, ['worktree', 'remove', '--force', '--force', '--', worktreePath], { allowFailure: true });
    if (existsSync(worktreePath)) {
      await rm(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    }
    if (existsSync(commonDir)) {
      await pruneSingleWorktreeAdminEntry(commonDir, worktreePath).catch(() => false);
    }
  }

  async createWorktree(repoRoot: string, sessionId: string, taskId: string, homeDir = this.home) {
    if (resolve(homeDir) !== resolve(this.home) || detectGitRepo(repoRoot) !== repoRoot) throw denied();
    if (within(repoRoot, this.pool)) throw new ApiError(40301, '运行时工作树目录必须位于主仓库之外');
    const worktreePath = join(this.pool, segment(sessionId), segment(taskId));
    const worktreeBranch = 'creaone/wt/' + taskId.slice(0, 8);
    const baseRef = this.baseRef(worktreePath);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    workspacePath(this.home, relative(this.home, worktreePath), true);
    mkdirSync(dirname(worktreePath), { recursive: true, mode: 0o700 });
    workspacePath(this.home, relative(this.home, worktreePath), true);
    if (existsSync(worktreePath)) throw new ApiError(40301, '派单工作树目录已存在');
    const baseTree = await captureTree(repoRoot, repoRoot, { fromCurrentIndex: true });
    const head = text(await git(repoRoot, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }));
    const commit = text(await git(repoRoot, ['-c', 'user.name=CreaOne', '-c', 'user.email=worktree@creaone.local',
      '-c', 'commit.gpgSign=false', 'commit-tree', baseTree, ...(head ? ['-p', head] : []), '-m', 'CreaOne 派单工作树基线']));
    const commonDir = await resolveGitCommonDir(repoRoot);
    const worktreeRepoId = commonDir ? ensureRepoIdentity(commonDir) : null;
    const worktreeInstanceId = randomUUID();
    let refsCommitted = false;
    let worktreeAdded = false;
    try {
      // P07a：单事务原子创建分支与基线锚点；既有同名分支或任意引用锁冲突直接失败且零残留。
      await this.createBranchAndBaseAtomic(repoRoot, worktreeBranch, baseRef, commit);
      refsCommitted = true;
      await git(repoRoot, ['worktree', 'add', '--', worktreePath, worktreeBranch]);
      worktreeAdded = true;
      const link = resolveWorktreeAdminLink(worktreePath);
      if (!link) throw new ApiError(50001, '无法解析新建工作树的 Git 管理目录');
      writeWorktreeIdentity(link.adminDir, {
        version: 1,
        instanceId: worktreeInstanceId,
        repoId: worktreeRepoId,
        worktreePath: normalizeComparableWorktreePath(worktreePath),
        branch: worktreeBranch,
        detached: false,
      });
      return { worktreePath, worktreeBranch, baseTree, worktreeRepoId, worktreeInstanceId };
    } catch (error) {
      // Q02：仅当 git worktree add 本身已成功返回时，才允许正面核验并清理刚建目录；
      // 并发期间出现的普通目录或同仓 detached 树绝不触碰。
      if (worktreeAdded) {
        await this.rollbackJustAddedWorktree(repoRoot, commonDir, worktreePath, worktreeBranch, commit);
      }
      if (refsCommitted) {
        await this.rollbackCreatedRefsOnly(repoRoot, worktreeBranch, baseRef, commit);
      }
      throw error;
    }
  }

  /**
   * 为指定提交创建版本隔离 Worktree。它不提供文件系统只读保障；真正的只读约束由
   * permissionCap 与引擎沙箱强制执行。该工作树不创建分支，任务结束后直接清理。
   */
  async createDetachedWorktree(repoRoot: string, sessionId: string, taskId: string, targetSha: string) {
    if (resolve(repoRoot) === resolve(this.pool) || within(repoRoot, this.pool) ||
        detectGitRepo(repoRoot) !== repoRoot) throw denied();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(targetSha)) {
      throw new ApiError(40001, '审查目标必须是完整的提交 SHA');
    }
    const worktreePath = join(this.pool, segment(sessionId), segment(taskId));
    mkdirSync(dirname(worktreePath), { recursive: true, mode: 0o700 });
    workspacePath(this.home, relative(this.home, worktreePath), true);
    if (existsSync(worktreePath)) throw new ApiError(40301, '审查工作树目录已存在');
    const commonDir = await resolveGitCommonDir(repoRoot);
    const worktreeRepoId = commonDir ? ensureRepoIdentity(commonDir) : null;
    const worktreeInstanceId = randomUUID();
    let worktreeAdded = false;
    try {
      await git(repoRoot, ['worktree', 'add', '--detach', '--', worktreePath, targetSha]);
      worktreeAdded = true;
      const link = resolveWorktreeAdminLink(worktreePath);
      if (!link) throw new ApiError(50001, '无法解析新建审查工作树的 Git 管理目录');
      writeWorktreeIdentity(link.adminDir, {
        version: 1,
        instanceId: worktreeInstanceId,
        repoId: worktreeRepoId,
        worktreePath: normalizeComparableWorktreePath(worktreePath),
        branch: null,
        detached: true,
      });
      return { worktreePath, worktreeBranch: '', baseTree: targetSha, worktreeRepoId, worktreeInstanceId };
    } catch (error) {
      if (worktreeAdded) {
        await this.rollbackJustAddedWorktree(repoRoot, commonDir, worktreePath, null, targetSha);
      }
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

  private candidateRef(path: string) {
    return 'refs/creaone/worktrees/' + segment(basename(dirname(path))) + '/' + segment(basename(path)) + '/candidate';
  }

  private baseRef(path: string) {
    return 'refs/creaone/worktree-bases/' + segment(basename(dirname(path))) + '/' + segment(basename(path));
  }

  private async agentCandidateTree(repoRoot: string, worktreePath: string) {
    // 任务完成时由 diffWorktree 写入的引用，等于 Agent 收尾那一刻的工作树内容。
    this.pathInPool(worktreePath);
    return text(await git(repoRoot, ['rev-parse', '--verify', this.readyRef(worktreePath)], { allowFailure: true })) || null;
  }

  /**
   * 只读预览：工作树当前内容相对基线的改动，以及 Agent 原候选的树；不更新任何引用。
   * `tree` 是这一次读取到的内容，之后的预览与送审都以它为准，不再读第二次。
   */
  async previewWorktree(repoRoot: string, worktreePath: string, baseTree: string) {
    const tree = await this.worktreeTree(worktreePath, baseTree);
    const agentTree = await this.agentCandidateTree(repoRoot, worktreePath);
    return { tree, agentTree, files: await changedFiles(worktreePath, baseTree, tree, '二进制文件，可采纳工作树版本') };
  }

  /**
   * 候选树：在给定的树对象上去掉被排除的试改文件、把指定文件换回 Agent 原候选的版本。
   * 只在临时索引里基于树对象计算，不读取工作树，所以读取之后才写入磁盘的内容进不了候选。
   */
  async candidateTree(repoRoot: string, tree: string, overrides: ReadonlyArray<{ path: string; entry: TreeEntry | null }>) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tree)) throw denied();
    if (!overrides.length) return tree;
    const directory = mkdtempSync(join(tmpdir(), 'creaone-draft-'));
    const options = { index: join(directory, 'index') };
    try {
      await git(repoRoot, ['read-tree', tree], options);
      for (const { path, entry } of overrides) {
        const key = relativeKey(path);
        if (!entry) {
          await git(repoRoot, ['update-index', '--force-remove', '--', key], options);
          continue;
        }
        // 排除项来自已登记的候选，这里只接受普通文件对象，不接受其它模式或畸形标识。
        if (!/^100(?:644|755)$/u.test(entry.mode) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(entry.hash)) throw denied();
        await git(repoRoot, ['update-index', '--add', '--cacheinfo', entry.mode + ',' + entry.hash + ',' + key], options);
      }
      return (await git(repoRoot, ['write-tree'], options)).toString('utf8').trim();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  /** 按送审时记录的排除项，用工作树此刻的内容重算候选；用来发现送审之后工作树又有变化。 */
  private async currentCandidateTree(repoRoot: string, worktreePath: string, baseTree: string,
    overrides: ReadonlyArray<{ path: string; entry: TreeEntry | null }>) {
    return this.candidateTree(repoRoot, await this.worktreeTree(worktreePath, baseTree), overrides);
  }

  /** 把冻结的候选树登记到工作树的候选引用：Git 不会回收它，重启后仍能按原样采纳。 */
  async markCandidate(repoRoot: string, worktreePath: string, candidateTree: string) {
    this.pathInPool(worktreePath);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(candidateTree)) throw denied();
    await git(repoRoot, ['update-ref', this.candidateRef(worktreePath), candidateTree]);
  }

  /** 任务完成时登记的 Agent 候选树（diffWorktree 写入的引用）；没有改动时为 null。 */
  readyTree(repoRoot: string, worktreePath: string) {
    return this.agentCandidateTree(repoRoot, worktreePath);
  }

  /** 两棵树之间有差异的路径：只比对树对象，不读取工作树，供采纳前复核冻结的真实 Diff。 */
  async changedPaths(repoRoot: string, beforeTree: string, afterTree: string) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(beforeTree) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(afterTree)) throw denied();
    const [before, after] = await Promise.all([entries(repoRoot, beforeTree), entries(repoRoot, afterTree)]);
    return [...new Set([...before.keys(), ...after.keys()])].filter(path => {
      const original = before.get(path), next = after.get(path);
      return original?.hash !== next?.hash || original?.mode !== next?.mode;
    });
  }

  async diffWorktree(worktreePath: string, baseTree: string) {
    const after = await this.worktreeTree(worktreePath, baseTree);
    const files = await changedFiles(worktreePath, baseTree, after, '二进制文件，可采纳工作树版本');
    if (files.length) await git(worktreePath, ['update-ref', this.readyRef(worktreePath), after]);
    return files;
  }

  /**
   * 仅预览合并将写入的目标文件与预期落盘状态，绝不修改主工作区磁盘。
   * 供合并锁内核对既有检查点（区分已回滚可复用与已落盘仅缺凭证）。
   */
  async inspectMergePlan(repoRoot: string, worktreePath: string, baseTree: string, options: {
    scope?: string; expectedFiles?: string[];
    candidate?: { tree: string; overrides: ReadonlyArray<{ path: string; entry: TreeEntry | null }> };
  } = {}) {
    if (detectGitRepo(repoRoot) !== repoRoot) throw denied();
    const after = options.candidate
      ? await this.currentCandidateTree(repoRoot, worktreePath, baseTree, options.candidate.overrides)
      : await this.worktreeTree(worktreePath, baseTree);
    if (options.candidate) {
      if (after !== options.candidate.tree) {
        throw new ApiError(40001, '试改在送审后又有变化，无法采纳：请重新预览并送审');
      }
    } else {
      const ready = text(await git(repoRoot, ['rev-parse', '--verify', this.readyRef(worktreePath)], { allowFailure: true }));
      if ((ready && ready !== after) || (options.expectedFiles && !ready)) throw new ApiError(40001, '工作树改动已变化，无法采纳');
    }
    const [beforeEntries, afterEntries] = await Promise.all([entries(repoRoot, baseTree), entries(repoRoot, after)]);
    const files = [...new Set([...beforeEntries.keys(), ...afterEntries.keys()])].filter(path => {
      const before = beforeEntries.get(path), next = afterEntries.get(path);
      return before?.hash !== next?.hash || before?.mode !== next?.mode;
    });
    if (!files.length || (options.expectedFiles && (files.length !== options.expectedFiles.length ||
      !options.expectedFiles.every(path => files.includes(path))))) {
      throw new ApiError(40001, '工作树改动已变化，无法采纳');
    }
    const items: Array<{
      key: string; path: string; old: FileState; next: FileState; expectedState: MergeFileState;
      matchesTarget: boolean; matchesBase: boolean;
    }> = [];
    for (const key of files) {
      const path = target(repoRoot, key);
      target(worktreePath, key);
      if (!within(options.scope ?? repoRoot, path) || hostPathProtection(path, this.home)) throw denied();
      const original = beforeEntries.get(key);
      const worker = afterEntries.get(key);
      if ([original, worker].some(entry => entry && !/^100(?:644|755)$/u.test(entry.mode))) throw denied();
      const old = state(path);
      const next: FileState = worker ? {
        bytes: await git(repoRoot, ['cat-file', '--filters', '--path=' + key, worker.hash]),
        mode: worker.mode === '100755' ? 0o755 : 0o644,
      } : null;
      const matchesTarget = next === null
        ? old === null
        : Boolean(old && old.bytes.equals(next.bytes) && (process.platform === 'win32' || (old.mode & 0o100) === (next.mode & 0o100)));
      const actual = old && !matchesTarget
        ? text(await git(repoRoot, ['hash-object', '--path=' + key, '--stdin'], { input: old.bytes }))
        : undefined;
      const modeChanged = old && original && process.platform !== 'win32' && !matchesTarget &&
        Boolean(old.mode & 0o100) !== (original.mode === '100755');
      const matchesBase = !matchesTarget && (actual || undefined) === original?.hash && !modeChanged;
      const expectedState: MergeFileState = next ? {
        path: key, state: 'file', size: next.bytes.length,
        sha256: createHash('sha256').update(next.bytes).digest('hex'),
        mode: matchesTarget && old ? old.mode : next.mode,
      } : { path: key, state: 'missing' };
      items.push({ key, path, old, next, expectedState, matchesTarget, matchesBase });
    }
    return {
      files, items,
      allMatchTarget: items.every(item => item.matchesTarget),
      conflicts: items.filter(item => !item.matchesTarget && !item.matchesBase)
        .map(item => conflictPreview(item.key, item.old, item.next)),
    };
  }

  async mergeWorktree(repoRoot: string, worktreePath: string, baseTree: string, force: boolean, options: {
    prepare?: (plan: ReadonlyArray<{ path: string; old: FileState; next: FileState }>) => void;
    scope?: string; expectedFiles?: string[];
    finalize?: (files: string[], expectedStates: MergeFileState[]) => Promise<void>;
    /** P1-2：合并异常回滚后逐项核实磁盘是否精确回到原状态并上报结果。 */
    onRollback?: (report: { complete: boolean; items: Array<{ key: string; path: string; restored: boolean }> }) => void;
    confirmation?: FileConflictConfirmation;
    /**
     * 试改送审后的候选：采纳只认送审时冻结的内容，被排除的试改文件不进入主工作区。
     * 登记引用仍指向 Agent 原候选，所以这里不再拿它比对当前内容。
     */
    candidate?: { tree: string; overrides: ReadonlyArray<{ path: string; entry: TreeEntry | null }> };
  } = {}) {
    if (detectGitRepo(repoRoot) !== repoRoot) throw denied();
    // 试改送审后的候选只认冻结的树；这里用磁盘上的当前内容重算一遍只是为了发现送审之后的变化，
    // 实际合入的内容始终取自冻结的树对象。
    const after = options.candidate
      ? await this.currentCandidateTree(repoRoot, worktreePath, baseTree, options.candidate.overrides)
      : await this.worktreeTree(worktreePath, baseTree);
    if (options.candidate) {
      if (after !== options.candidate.tree) {
        throw new ApiError(40001, '试改在送审后又有变化，无法采纳：请重新预览并送审');
      }
    } else {
      const ready = text(await git(repoRoot, ['rev-parse', '--verify', this.readyRef(worktreePath)], { allowFailure: true }));
      if ((ready && ready !== after) || (options.expectedFiles && !ready)) throw new ApiError(40001, '工作树改动已变化，无法采纳');
    }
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
    const conflicts: FileConflictPreview[] = [];
    for (const key of files) {
      const path = target(repoRoot, key);
      target(worktreePath, key);
      if (!within(options.scope ?? repoRoot, path) || hostPathProtection(path, this.home)) throw denied();
      const original = beforeEntries.get(key);
      const worker = afterEntries.get(key);
      if ([original, worker].some(entry => entry && !/^100(?:644|755)$/u.test(entry.mode))) throw denied();
      const old = state(path);
      const next = worker ? {
        bytes: await git(repoRoot, ['cat-file', '--filters', '--path=' + key, worker.hash]),
        mode: worker.mode === '100755' ? 0o755 : 0o644,
      } : null;
      const matchesTarget = next === null
        ? old === null
        : Boolean(old && old.bytes.equals(next.bytes) &&
          (process.platform === 'win32' || (old.mode & 0o100) === (next.mode & 0o100)));
      const actual = old && text(await git(repoRoot, ['hash-object', '--path=' + key, '--stdin'], { input: old.bytes }));
      const modeChanged = old && original && process.platform !== 'win32' &&
        Boolean(old.mode & 0o100) !== (original.mode === '100755');
      if (!matchesTarget && ((actual || undefined) !== original?.hash || modeChanged)) {
        conflicts.push(conflictPreview(key, old, next));
      }
      plan.push({ key, path, old, next });
    }
    if (conflicts.length && (!force || !fileConflictConfirmationMatches(options.confirmation, conflicts))) {
      throw conflict(conflicts);
    }
    const created = new Set<string>();
    const replacements = plan.filter(item => item.next && info(item.path)?.isDirectory()).map(item => item.path);
    const clearEmpty = (path: string) => {
      for (let parent = dirname(path); replacements.some(dir => parent !== dir && within(dir, parent)); parent = dirname(parent)) {
        try { rmdirSync(parent); } catch { break; }
      }
    };
    const apply = (path: string, next: FileState, preserveMode = false) => {
      if (!next) {
        if (info(path)?.isFile()) rmSync(path, { force: true });
      } else {
        if (info(path)?.isDirectory()) rmdirSync(path);
        const first = mkdirSync(dirname(path), { recursive: true });
        if (first) for (let dir = dirname(path); within(first, dir); dir = dirname(dir)) created.add(dir);
        replaceFile(path, next, undefined, { preserveMode });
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
      for (const [index, item] of plan.entries()) {
        const path = target(repoRoot, item.key);
        if (!same(state(path), item.old)) {
          throw conflict([conflictPreview(item.key, state(path), item.next)]);
        }
        apply(path, item.next);
        applied.push(item);
        // 新建文件遵循进程 umask，同步更新预期状态为真实落盘权限，避免非默认 umask 下 DAG 核对必败。
        if (item.next) {
          const actualMode = state(path)?.mode;
          if (actualMode !== undefined && expectedStates[index].state === 'file') {
            expectedStates[index] = { ...expectedStates[index], mode: actualMode };
          }
        }
        if (!item.next) clearEmpty(path);
      }
      await options.finalize?.(files, expectedStates);
    } catch (error) {
      const cleanupCreated = () => {
        for (const dir of [...created].sort((a, b) => b.length - a.length)) {
          try { rmdirSync(dir); } catch { /* 保留已有内容的目录。 */ }
        }
      };
      cleanupCreated();
      for (const item of applied.reverse()) {
        try {
          const path = target(repoRoot, item.key);
          const current = state(path);
          // 回滚被删/修改文件时精确恢复原文件权限，且每项后清理已空目录防止 ENOTEMPTY 中断。
          if (item.next ? current?.bytes.equals(item.next.bytes) : !current) apply(path, item.old, true);
          cleanupCreated();
        } catch {
          // 单项回滚失败不阻断其余文件还原。
        }
      }
      cleanupCreated();
      if (applied.length && options.onRollback) {
        const items = applied.map(item => {
          const path = target(repoRoot, item.key);
          const restored = same(state(path), item.old);
          return { key: item.key, path, restored };
        });
        options.onRollback({ complete: items.every(item => item.restored), items });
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

  /** M02：仅定向清除目标路径对应的单一 Git worktree 登记目录（绝不执行全仓 prune）。 */
  async removeWorktreeRegistration(repoOrCommonDir: string, worktreePath: string, isGitDir = false): Promise<boolean> {
    const path = this.pathInPool(worktreePath);
    let commonDir: string | null = null;
    if (isGitDir) {
      commonDir = resolve(repoOrCommonDir);
    } else {
      const raw = (await git(repoOrCommonDir, ['rev-parse', '--git-common-dir'])).toString('utf8').trim();
      if (raw) commonDir = resolve(repoOrCommonDir, raw);
    }
    if (!commonDir || !existsSync(commonDir)) return false;
    return pruneSingleWorktreeAdminEntry(commonDir, path);
  }

  /** Q01：只读核验目标工作树的完整单树归属与可清理状态（不执行任何删除动作）。 */
  async inspectWorktreeOwnership(
    repoRoot: string | null,
    worktreePath: string,
    branch?: string | null,
    options?: WorktreeOwnershipOptions,
  ): Promise<
    | {
        ok: true;
        pathExists: boolean;
        common: string | null;
        commonDir: string | null;
        repo: string | null;
        normalizedBranch: string | null;
      }
    | {
        ok: false;
        status: 'blocked' | 'unverifiable';
        reason: string;
      }
  > {
    const path = this.pathInPool(worktreePath);
    const normalizedBranch = typeof branch === 'string' && branch.trim() ? branch.trim() : null;
    if (normalizedBranch && !/^creaone\/wt\/[a-z0-9_-]{1,8}$/iu.test(normalizedBranch)) {
      return { ok: false, status: 'blocked', reason: '工作树分支标识不合法，已保留目录' };
    }
    const repo = repoRoot && detectGitRepo(repoRoot) === repoRoot && repoRoot !== path ? repoRoot : null;
    const pathExists = existsSync(path);
    const link = pathExists ? resolveWorktreeAdminLink(path) : null;
    const common = link?.commonDir ?? null;
    const repoCommon = repo ? await resolveGitCommonDir(repo) : null;
    const commonDir: string | null = common ?? repoCommon;

    if (pathExists) {
      if (!link || !common || !existsSync(common)) {
        return { ok: false, status: 'blocked', reason: '临时工作树目录指针失效或已被其他目录替换，已保留目录待人工核对' };
      }
      const marker = link.marker;
      if (!marker) {
        return { ok: false, status: 'blocked', reason: '临时工作树目录缺少 CreaOne 工作树归属标记，已保留目录待人工核对' };
      }
      if (normalizeComparableWorktreePath(marker.worktreePath) !== normalizeComparableWorktreePath(path)) {
        return { ok: false, status: 'blocked', reason: '临时工作树归属标记路径与目标目录不一致，已保留目录待人工核对' };
      }
      const actualRepoId = readRepoIdentity(common);
      if (marker.repoId && actualRepoId !== marker.repoId) {
        return { ok: false, status: 'blocked', reason: '临时工作树所属仓库与建树时的原仓库身份不一致，已保留目录' };
      }
      if (options?.expectedRepoId) {
        if (actualRepoId !== options.expectedRepoId || marker.repoId !== options.expectedRepoId) {
          return { ok: false, status: 'blocked', reason: '临时工作树目录所属仓库与建树时的原仓库身份不一致，已保留目录' };
        }
      } else if (options?.strictDirectoryOwnership) {
        if (!repoCommon || normalizeComparableWorktreePath(common) !== normalizeComparableWorktreePath(repoCommon)) {
          return { ok: false, status: 'blocked', reason: '临时工作树目录所属仓库与当前仓库不一致，已保留目录' };
        }
      }
      if (options?.expectedWorktreeId && marker.instanceId !== options.expectedWorktreeId) {
        return { ok: false, status: 'blocked', reason: '临时工作树实例身份与运行记录不一致，已保留目录待人工核对' };
      }
      const wantDetached = options?.expectedDetached === true || !normalizedBranch;
      if (wantDetached) {
        if (!marker.detached || marker.branch !== null) {
          return { ok: false, status: 'blocked', reason: '目标工作树并非预期的分离头指针复验树，已保留目录待人工核对' };
        }
        const symRef = text(await git(path, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }));
        if (symRef) {
          return { ok: false, status: 'blocked', reason: `目标工作树当前检出分支 ${symRef}（非分离头指针），已保留目录待人工核对` };
        }
      } else {
        if (marker.detached || marker.branch !== normalizedBranch) {
          return { ok: false, status: 'blocked', reason: '目标工作树分支归属与运行记录不一致，已保留目录待人工核对' };
        }
        const symRef = text(await git(path, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }));
        if (symRef !== `refs/heads/${normalizedBranch}`) {
          return { ok: false, status: 'blocked', reason: `目标工作树当前 HEAD（${symRef || 'detached'}）与预期分支不符，已保留目录待人工核对` };
        }
      }
      return { ok: true, pathExists: true, common, commonDir, repo, normalizedBranch };
    }

    if (repo) {
      if (options?.expectedRepoId) {
        if (!commonDir || readRepoIdentity(commonDir) !== options.expectedRepoId) {
          return { ok: false, status: 'unverifiable', reason: '当前仓库与建树时的原仓库身份不一致，保留路径待原仓库恢复' };
        }
      } else if (options?.strictDirectoryOwnership) {
        try {
          const target = normalizeComparableWorktreePath(path);
          const out = (await git(repo, ['worktree', 'list', '--porcelain'])).toString('utf8');
          const registered = out.split(/\r?\n/u).some(line => (
            line.startsWith('worktree ')
            && normalizeComparableWorktreePath(line.slice('worktree '.length).trim()) === target
          ));
          if (!registered) {
            return { ok: false, status: 'unverifiable', reason: '缺少原仓库身份标记且当前仓库未登记该工作树，保留路径待原仓库恢复' };
          }
        } catch {
          return { ok: false, status: 'unverifiable', reason: '读取 Git 工作树列表失败且缺少原仓库身份标记，保留路径待核验' };
        }
      }
      return { ok: true, pathExists: false, common: null, commonDir, repo, normalizedBranch };
    }

    if (options?.requireRepoWhenAbsent) {
      return { ok: false, status: 'unverifiable', reason: '原 Git 仓库不可用，无法核验工作树登记是否已清理' };
    }
    return { ok: true, pathExists: false, common: null, commonDir: null, repo: null, normalizedBranch };
  }

  async removeWorktree(
    repoRoot: string | null,
    worktreePath: string,
    branch?: string | null,
    options?: WorktreeOwnershipOptions,
  ): Promise<WorktreeCleanupStatus> {
    const path = this.pathInPool(worktreePath);
    const expectedBranch = 'creaone/wt/' + basename(path).slice(0, 8);
    // Q01：删除动作前再次做完整只读归属核验，防止预检与删除之间发生替换。
    const check = await this.inspectWorktreeOwnership(repoRoot, path, branch, options);
    if (!check.ok) {
      if (check.status === 'blocked' || options?.throwOnUnverifiable) {
        throw new ApiError(40901, check.reason);
      }
      console.warn('[GitWorktrees] 跳过清理：无法核验原仓库归属', {
        worktreePath: path,
        expectedRepoId: options?.expectedRepoId ?? null,
        reason: check.reason,
      });
      return 'unverifiable';
    }
    const { pathExists, common, commonDir, repo, normalizedBranch } = check;
    if (!pathExists && !repo) {
      try { rmdirSync(dirname(path)); } catch { /* 同会话可能还有其他工作树。 */ }
      return 'already_absent';
    }
    const cwd = common ?? repo;
    const gitDir = common ? ['--git-dir', common] : [];

    // M07/N03：只有严格证明归属且拿到 expectedBranchOldOid 时，才允许通过 CAS 原子删除分支。
    let expectedBranchOldOid: string | null = null;
    if (cwd && normalizedBranch && normalizedBranch === expectedBranch) {
      if (pathExists && common) {
        try {
          const symRef = text(await git(path, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }));
          if (symRef === `refs/heads/${normalizedBranch}`) {
            const oid = text(await git(path, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }));
            if (oid) expectedBranchOldOid = oid;
          }
        } catch {
          expectedBranchOldOid = null;
        }
      } else if (!pathExists) {
        // N03：目录已消失时必须核验专属基线锚点 baseRef 与当前分支指向完全一致；缺失或已改指一律保留分支。
        const baseOid = text(await git(cwd, [...gitDir, 'rev-parse', '--verify', this.baseRef(path)], { allowFailure: true }));
        const currentOid = text(await git(cwd, [...gitDir, 'rev-parse', '--verify', `refs/heads/${normalizedBranch}`], { allowFailure: true }));
        if (baseOid && currentOid && baseOid === currentOid) {
          expectedBranchOldOid = baseOid;
        } else if (currentOid) {
          console.warn('[GitWorktrees] 跳过删除分支：缺少原仓库基线归属依据或分支已改指其他提交', {
            worktreePath: path,
            branch: normalizedBranch,
            baseOid: baseOid || null,
            currentOid,
          });
        }
      }
    }

    if (cwd && existsSync(path)) {
      await git(cwd, [...gitDir, 'worktree', 'remove', '--force', '--force', '--', path], { allowFailure: true });
    }
    await rm(this.pathInPool(path), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    if (cwd) {
      // M02：只定向清除当前目标 worktreePath 对应的单一管理目录，彻底禁止全仓 git worktree prune。
      if (commonDir && existsSync(commonDir)) {
        await pruneSingleWorktreeAdminEntry(commonDir, path);
      }
      let branchDeleteBlocked = false;
      let branchDeleteError: string | null = null;
      if (expectedBranchOldOid && normalizedBranch) {
        // M07/N03/O08：确认没有其他工作树仍检出该分支后，使用 update-ref -d <ref> <oldOid> 原子 CAS 删除；
        // 若发生引用锁冲突导致删除失败且分支仍指向原提交，保留 baseRef 供解锁后重试。
        let branchCheckedOutElsewhere = false;
        try {
          const wtList = (await git(cwd, [...gitDir, 'worktree', 'list', '--porcelain'])).toString('utf8');
          const needle = `branch refs/heads/${normalizedBranch}`;
          for (const line of wtList.split(/\r?\n/u)) {
            if (line.trim() === needle) {
              branchCheckedOutElsewhere = true;
              break;
            }
          }
        } catch {
          branchCheckedOutElsewhere = true;
        }
        if (!branchCheckedOutElsewhere) {
          try {
            await git(cwd, [...gitDir, 'update-ref', '-d', `refs/heads/${normalizedBranch}`, expectedBranchOldOid]);
          } catch (err) {
            const afterOid = text(await git(cwd, [...gitDir, 'rev-parse', '--verify', `refs/heads/${normalizedBranch}`], { allowFailure: true }));
            if (afterOid && afterOid === expectedBranchOldOid) {
              branchDeleteBlocked = true;
              branchDeleteError = err instanceof Error ? err.message : String(err);
            }
          }
        } else {
          // A-4：分支仍被其他工作树检出时专属引用与基线锚点会被保留，必须显式报错而不能静默返回 cleaned。
          branchDeleteBlocked = true;
          branchDeleteError = '分支仍被其他工作树检出';
        }
      }
      // P07b/A-4：逐一以旧值 CAS 删除专属引用并核验是否残留，锁冲突或 OID 变化时显式抛 40901 保留重试记录。
      const refErrors: string[] = [];
      const deleteRefAndVerify = async (refName: string) => {
        const beforeOid = text(await git(cwd, [...gitDir, 'rev-parse', '--verify', refName], { allowFailure: true }));
        if (!beforeOid) return;
        try {
          await git(cwd, [...gitDir, 'update-ref', '-d', refName, beforeOid]);
        } catch (err) {
          const afterOid = text(await git(cwd, [...gitDir, 'rev-parse', '--verify', refName], { allowFailure: true }));
          if (afterOid && afterOid === beforeOid) {
            refErrors.push(`${refName}: ${err instanceof Error ? err.message : String(err)}`);
          } else if (afterOid && afterOid !== beforeOid) {
            refErrors.push(`${refName}: 引用已指向新对象，已拒绝误删`);
          }
        }
      };
      let baseDeleteFailed = false;
      if (!branchDeleteBlocked) {
        const beforeBaseErrCount = refErrors.length;
        await deleteRefAndVerify(this.baseRef(path));
        baseDeleteFailed = refErrors.length > beforeBaseErrCount;
      }
      // R01：仅当任务分支与基线锚点均已无锁冲突删除后，才移除 readyRef/candidateRef，
      // 确保任一引用锁冲突期间仍保留未采纳成果快照供重试或恢复核对。
      if (!branchDeleteBlocked && !baseDeleteFailed) {
        await deleteRefAndVerify(this.readyRef(path));
        await deleteRefAndVerify(this.candidateRef(path));
      }
      try { rmdirSync(dirname(path)); } catch { /* 同会话可能还有其他工作树。 */ }
      if (branchDeleteBlocked && branchDeleteError) {
        throw new ApiError(40901, `任务分支 ${normalizedBranch} 因引用锁冲突暂无法删除，已保留基线锚点待重试：${branchDeleteError}`);
      }
      if (refErrors.length > 0) {
        throw new ApiError(40901, `工作树专属引用因引用锁冲突暂无法删除，已保留重试记录：${refErrors.join('; ')}`);
      }
      return pathExists ? 'cleaned' : 'already_absent';
    }
    try { rmdirSync(dirname(path)); } catch { /* 同会话可能还有其他工作树。 */ }
    return pathExists ? 'cleaned' : 'already_absent';
  }

  async removeTaskRemainder(repoRoot: string | null, sessionId: string, taskId: string) {
    const path = this.pathInPool(join(this.pool, segment(sessionId), segment(taskId)));
    if (existsSync(path)) await this.removeWorktree(repoRoot, path, 'creaone/wt/' + taskId.slice(0, 8));
  }

  async cleanupSession(
    sessionId: string,
    trees: Array<{
      repoRoot: string | null;
      worktreePath: string;
      worktreeBranch: string | null;
      expectedRepoId?: string | null;
      expectedWorktreeId?: string | null;
      expectedDetached?: boolean;
    }>,
    _repoRoot: string | null = null,
  ) {
    const sessionPath = join(this.pool, segment(sessionId));
    const handledPaths = new Set<string>();
    for (const tree of trees) {
      if (relative(sessionPath, dirname(tree.worktreePath))) throw denied();
      handledPaths.add(normalizeComparableWorktreePath(tree.worktreePath));
      await this.removeWorktree(tree.repoRoot, tree.worktreePath, tree.worktreeBranch, {
        expectedRepoId: tree.expectedRepoId ?? null,
        expectedWorktreeId: tree.expectedWorktreeId ?? null,
        expectedDetached: tree.expectedDetached ?? !tree.worktreeBranch,
      });
    }
    workspacePath(this.home, relative(this.home, sessionPath), true);
    // P02：目录扫描发现的未知/未登记子目录绝不盲目当成 Worker 残留删除，仅报告并保留现场供人工核对。
    if (fileInfo(sessionPath)?.isDirectory()) {
      for (const entry of readdirSync(sessionPath, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const entryPath = join(sessionPath, entry.name);
        if (!handledPaths.has(normalizeComparableWorktreePath(entryPath))) {
          console.warn('[GitWorktrees] 保留未登记的会话工作树目录，请人工核对后再清理', {
            sessionId,
            worktreePath: entryPath,
          });
        }
      }
    }
    try { rmdirSync(sessionPath); } catch { /* 目录不存在或仍有受保护目录/登记项。 */ }
  }

  /** R01：仅当会话工作树目录为空时移除空目录；发现未知子目录仅告警保留现场。 */
  cleanupEmptySessionDir(sessionId: string): void {
    const sessionPath = join(this.pool, segment(sessionId));
    workspacePath(this.home, relative(this.home, sessionPath), true);
    if (fileInfo(sessionPath)?.isDirectory()) {
      for (const entry of readdirSync(sessionPath, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        console.warn('[GitWorktrees] 保留未登记的会话工作树目录，请人工核对后再清理', {
          sessionId,
          worktreePath: join(sessionPath, entry.name),
        });
      }
    }
    try { rmdirSync(sessionPath); } catch { /* 目录不存在或仍有受保护目录/登记项。 */ }
  }
}
