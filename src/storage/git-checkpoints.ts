import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileInfo, hostPathProtection, isPortablePathSegment, within } from '../platform/paths.ts';
import { cliCommand, resolveCliExecutable } from '../platform/process.ts';
import type {
  FileConflictConfirmation, FileConflictPreview, FileConflictPreviewData, GitCheckpointFile, HarnessId, RevertCheckpointResult,
  RevertSkippedFile,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { CheckpointRecord, Store } from './db.ts';
import { readFileState, replaceFile } from './snapshots.ts';
import { conflictPreview, fileConflictConfirmationCovers } from './file-conflict-preview.ts';

const maxBlob = 128 * 1024 * 1024;
const previewLimit = 16_000;
const defaultPreviewBudgetMs = 10_000;
const previewOmitted = '变更文件较多，已省略差异预览';
function rollbackConflictPreview(files: FileConflictPreview[]): FileConflictPreviewData {
  return {
    kind: 'rollback',
    currentLabel: '当前磁盘内容',
    incomingLabel: '确认回滚后将写入',
    files,
  };
}
const conflict = (files: FileConflictPreview[] = []) => new ApiError(
  40901,
  '文件已被外部修改，是否确认覆盖回滚？',
  undefined,
  files.length ? rollbackConflictPreview(files) : undefined,
);
function gitFailure(error?: unknown, operation = 'Git 检查点操作') {
  let detail = '';
  if (error !== undefined) {
    const record = error && typeof error === 'object'
      ? error as { code?: unknown; killed?: unknown; signal?: unknown } : {};
    if (record.code === 'ETIMEDOUT' || record.killed === true) detail = '（操作超时）';
    else if (typeof record.code === 'number') detail = '（退出码 ' + record.code + '）';
    else if (typeof record.code === 'string' && record.code) detail = '（' + record.code + '）';
    else if (typeof record.signal === 'string' && record.signal) detail = '（被 ' + record.signal + ' 中止）';
    else detail = '（子进程异常）';
  }
  return new ApiError(50001, operation + '失败' + detail + '，请检查仓库状态、Git 配置和文件占用后重试');
}
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
let gitExecutable: string | undefined;
const findGit = () => gitExecutable ??= resolveCliExecutable('git') ?? undefined;
type InFlightRepositoryProbe = {
  epoch: number;
  promise: Promise<string | null>;
};
let repositoryProbeEpoch = 0;
const repositoryProbes = new Map<string, InFlightRepositoryProbe>();

function gitArgs(args: string[]) {
  return ['--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false',
    '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'), ...args];
}

function gitLaunch(executable: string, args: string[]) {
  return cliCommand(executable, gitArgs(args));
}

function repositoryCacheKey(root: string) {
  try {
    return realpathSync.native(root);
  } catch {
    return resolve(root);
  }
}

export type GitRepoProbeResult = {
  status: number | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  error?: unknown;
};

type GitMarkerInspection =
  | { kind: 'broken'; message: string }
  | { kind: 'present_intact' }
  | { kind: 'none' };

/**
 * T02/跨平台：当 `git rev-parse --show-toplevel` 返回退出码 128 时，沿父目录核查 `.git` 元数据本身。
 * 区分「真正无仓库的普通目录」「主仓库移动/失效导致失联或损坏的 `.git` 标记」与「完好仓库因其他原因失败」，
 * 不再依赖各平台、各版本 Git 的英文 stderr 子串。
 */
function inspectGitMarker(root: string): GitMarkerInspection {
  const detachedMsg = (candidate: string) =>
    `发现失联的 Git 工作树元数据（${candidate}），其指向的主仓库目录不存在或不可访问，请先修复该工作树`;
  const corruptMsg = (candidate: string) =>
    `发现损坏或不完整的 .git 元数据（${candidate}），无法确认仓库状态，请先修复后再执行`;

  let dir = resolve(root);
  while (true) {
    const candidate = join(dir, '.git');
    try {
      const linkStat = lstatSync(candidate);
      let stat = linkStat;
      if (linkStat.isSymbolicLink()) {
        try {
          stat = statSync(candidate);
        } catch {
          return { kind: 'broken', message: `发现损坏或悬空的 .git 符号链接（${candidate}），请先修复仓库元数据` };
        }
      }
      if (stat.isFile()) {
        let firstLine = '';
        try {
          firstLine = (readFileSync(candidate, 'utf8').slice(0, 512).split(/\r?\n/u)[0] ?? '');
        } catch {
          return { kind: 'broken', message: `发现无法读取的 .git 文件（${candidate}），请先修复仓库元数据` };
        }
        const match = /^\s*gitdir\s*:\s*(.*)$/iu.exec(firstLine);
        if (!match) {
          return { kind: 'broken', message: `发现格式无效的 .git 文件（${candidate}），请先修复仓库元数据` };
        }
        const rawTarget = (match[1] ?? '').trim();
        if (!rawTarget) {
          return { kind: 'broken', message: detachedMsg(candidate) };
        }
        const resolvedGitDir = isAbsolute(rawTarget) ? rawTarget : resolve(dir, rawTarget);
        try {
          if (!statSync(resolvedGitDir).isDirectory()) {
            return { kind: 'broken', message: detachedMsg(candidate) };
          }
        } catch {
          return { kind: 'broken', message: detachedMsg(candidate) };
        }
        // worktree 管理目录通常带有 commondir 指向主仓库；若存在且目标失效同样判定为失联工作树。
        const commonDirFile = join(resolvedGitDir, 'commondir');
        let commonRaw: string | null = null;
        try {
          commonRaw = (readFileSync(commonDirFile, 'utf8').slice(0, 512).split(/\r?\n/u)[0] ?? '').trim();
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            return { kind: 'broken', message: detachedMsg(candidate) };
          }
        }
        if (commonRaw !== null) {
          if (!commonRaw) {
            return { kind: 'broken', message: detachedMsg(candidate) };
          }
          const resolvedCommon = isAbsolute(commonRaw) ? commonRaw : resolve(resolvedGitDir, commonRaw);
          try {
            if (!statSync(resolvedCommon).isDirectory()) {
              return { kind: 'broken', message: detachedMsg(candidate) };
            }
          } catch {
            return { kind: 'broken', message: detachedMsg(candidate) };
          }
        }
        return { kind: 'present_intact' };
      }
      if (stat.isDirectory()) {
        try {
          statSync(join(candidate, 'HEAD'));
        } catch {
          return { kind: 'broken', message: corruptMsg(candidate) };
        }
        return { kind: 'present_intact' };
      }
      return { kind: 'broken', message: corruptMsg(candidate) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return {
          kind: 'broken',
          message: `无法检查 .git 元数据（${candidate}：${code ?? '权限或文件系统异常'}），已阻断派发以保护工作区`,
        };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return { kind: 'none' };
    dir = parent;
  }
}

/**
 * 写入链路使用严格探测：只有确认不在 Git 工作区时才返回 null，
 * 超时、子进程异常、失联工作树、损坏元数据或无法规范化仓库路径必须显式失败，不能伪装成“普通目录”。
 */
export function resolveGitRepoProbe(root: string | null, result: GitRepoProbeResult): string | null {
  if (!root) return null;
  if (result.error !== undefined) throw gitFailure(result.error, 'Git 仓库探测');
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? '');
    if (result.status === 128) {
      const marker = inspectGitMarker(root);
      if (marker.kind === 'broken') {
        throw new ApiError(50001, `Git 仓库探测失败：${marker.message}`);
      }
      if (/not a git repository:\s*\(null\)/iu.test(stderr)) {
        throw new ApiError(50001, 'Git 仓库探测失败：检测到失联的 Git 工作树元数据（gitdir 无效），请先修复后再执行');
      }
      if (marker.kind === 'present_intact') {
        throw gitFailure({ code: 128 }, 'Git 仓库探测');
      }
      if (/not a git repository|must be run in a work tree|not a git work tree/iu.test(stderr)) {
        return null;
      }
      throw gitFailure({ code: 128 }, 'Git 仓库探测');
    }
    throw gitFailure(result.status === null ? undefined : { code: result.status }, 'Git 仓库探测');
  }
  try {
    const repo = realpathSync.native(String(result.stdout ?? '').replace(/\r?\n$/u, ''));
    return within(repo, repositoryCacheKey(root)) ? repo : null;
  } catch (error) {
    throw gitFailure(error, 'Git 仓库探测');
  }
}

export function detectGitRepoStrict(root: string | null): string | null {
  if (!root) return null;
  const executable = findGit();
  if (!executable) throw gitFailure({ code: 'ENOENT' }, 'Git 仓库探测');
  const launch = gitLaunch(executable, ['rev-parse', '--show-toplevel']);
  const result = spawnSync(launch.executable, launch.args, {
    cwd: root, env: { ...gitEnv, LC_ALL: 'C', LANG: 'C' }, encoding: 'utf8', timeout: 3000, windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  return resolveGitRepoProbe(root, result);
}

function numericProcessExitCode(error: unknown) {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : null;
}

export function detectGitRepoStrictAsync(root: string | null, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  if (!root) return Promise.resolve(null);
  const executable = findGit();
  if (!executable) return Promise.reject(gitFailure({ code: 'ENOENT' }, 'Git 仓库探测'));
  return new Promise((resolveProbe, rejectProbe) => {
    const launch = gitLaunch(executable, ['rev-parse', '--show-toplevel']);
    execFile(launch.executable, launch.args, {
      cwd: root, env: { ...gitEnv, LC_ALL: 'C', LANG: 'C' },
      encoding: 'utf8', timeout: 10_000, windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments,
      ...(signal && { signal }),
    }, (error, stdout, stderr) => {
      if (signal?.aborted) {
        rejectProbe(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      try {
        const exitCode = numericProcessExitCode(error);
        resolveProbe(resolveGitRepoProbe(root, {
          status: error ? exitCode : 0, stdout, stderr,
          ...(!exitCode && error && { error }),
        }));
      } catch (failure) {
        rejectProbe(failure);
      }
    });
  });
}

export function detectGitRepo(root: string | null): string | null {
  try {
    return detectGitRepoStrict(root);
  } catch {
    return null;
  }
}

function probeGitRepo(root: string): Promise<string | null> {
  const executable = findGit();
  if (!executable) return Promise.resolve(null);
  return new Promise(resolveProbe => {
    const launch = gitLaunch(executable, ['rev-parse', '--show-toplevel']);
    execFile(launch.executable, launch.args, {
      cwd: root, env: gitEnv, encoding: 'utf8', timeout: 3000, windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    }, (error, stdout) => {
      if (error) {
        resolveProbe(null);
        return;
      }
      try {
        const repo = realpathSync.native(stdout.replace(/\r?\n$/u, ''));
        resolveProbe(within(repo, root) ? repo : null);
      } catch {
        resolveProbe(null);
      }
    });
  });
}

function waitForRepositoryProbe(promise: Promise<string | null>, signal?: AbortSignal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<string | null>((resolveWait, rejectWait) => {
    const abort = () => rejectWait(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', abort);
        resolveWait(value);
      },
      error => {
        signal.removeEventListener('abort', abort);
        rejectWait(error);
      },
    );
  });
}

/**
 * 只读路径使用的仓库定位：只保留同一代次内的并发探测合并，不跨请求复用完成结果；
 * 失效后新调用不会接上旧代次的在途探测。写入、提交、合并和回滚前仍实时调用 detectGitRepo()。
 */
export async function detectGitRepoAsync(root: string | null, signal?: AbortSignal): Promise<string | null> {
  if (!root) return null;
  const key = repositoryCacheKey(root);
  const epoch = repositoryProbeEpoch;
  let entry = repositoryProbes.get(key);
  if (!entry || entry.epoch !== epoch) {
    const created: InFlightRepositoryProbe = {
      epoch,
      promise: probeGitRepo(key).finally(() => {
        if (repositoryProbes.get(key) === created) repositoryProbes.delete(key);
      }),
    };
    entry = created;
    repositoryProbes.set(key, created);
  }
  return waitForRepositoryProbe(entry.promise, signal);
}

export function invalidateGitRepoMetadata(root?: string | null) {
  repositoryProbeEpoch += 1;
  if (root === undefined) {
    repositoryProbes.clear();
    return;
  }
  if (!root) return;
  const key = repositoryCacheKey(root);
  for (const probeKey of [...repositoryProbes.keys()]) {
    if (probeKey === key || within(key, probeKey)) {
      repositoryProbes.delete(probeKey);
    }
  }
}

export function git(cwd: string, args: string[], options: {
  index?: string; input?: Buffer; allowFailure?: boolean; preview?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv;
} = {}) {
  const executable = findGit();
  if (!executable) throw gitFailure();
  return new Promise<Buffer>((resolve, reject) => {
    const env = { ...gitEnv, ...(options.env ?? {}), ...(options.index ? { GIT_INDEX_FILE: options.index } : {}) };
    const launch = gitLaunch(executable, args);
    const child = execFile(launch.executable, launch.args, {
      cwd, env, encoding: 'buffer', maxBuffer: options.preview ? previewLimit : maxBlob,
      timeout: options.timeoutMs ?? 60_000, windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments,
    }, (error, stdout) => {
      if (!error || (options.preview && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) resolve(stdout);
      else if (options.allowFailure && typeof error.code === 'number') resolve(Buffer.alloc(0));
      else reject(gitFailure(error));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(options.input);
  });
}

const gitText = async (cwd: string, args: string[]) => (await git(cwd, args)).toString('utf8').trim();

export async function gitStatus(cwd: string) {
  return (await git(cwd, ['--no-optional-locks', 'status', '--short', '--untracked-files=all', '--', '.'], { preview: true }))
    .toString('utf8').trimEnd();
}

function refPrefix(sessionId: string) {
  if (!/^[a-z0-9_-]+$/iu.test(sessionId)) throw new ApiError(40001, '会话标识无效');
  return 'refs/creaone/checkpoints/' + sessionId + '/';
}

export async function captureTree(repo: string, scope: string, {
  fromCurrentIndex = false, includeFiles = [],
}: { fromCurrentIndex?: boolean; includeFiles?: string[] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-index-'));
  const options = { index: join(directory, 'index') };
  let failure: unknown;
  let failureOperation = 'Git 工作区快照';
  let tree: string | undefined;
  try {
    if (fromCurrentIndex) {
      // 保留已暂存文件的跟踪状态，随后用磁盘上的最新内容更新临时索引。
      const currentIndex = await gitText(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
      try {
        const source = fileInfo(currentIndex);
        copyFileSync(currentIndex, options.index);
        // Git 用索引时间识别同一时间粒度内的等长改写。复制会刷新时间，导致 Git 误信旧 stat 缓存。
        if (source) utimesSync(options.index, source.atime, Math.floor(source.mtimeMs / 1000));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (!fileInfo(options.index)) {
      const head = await git(repo, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
      if (head.length) await git(repo, ['read-tree', head.toString('utf8').trim()], options);
    }
    await git(scope, ['add', '-A', '--', '.'], options);
    if (includeFiles.length) {
      await git(repo, ['add', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        ...options, input: Buffer.from(includeFiles.join('\0') + '\0'),
      });
    }
    tree = (await git(repo, ['write-tree'], options)).toString('utf8').trim();
  } catch (error) {
    failure = error;
  }
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    if (failure === undefined) {
      failure = error;
      failureOperation = 'Git 临时索引清理';
    }
  }
  if (failure !== undefined) throw failure instanceof ApiError ? failure : gitFailure(failure, failureOperation);
  return tree!;
}

type Entry = { mode: string; hash: string };

export async function entries(repo: string, tree: string) {
  const output = (await git(repo, ['ls-tree', '-rz', tree])).toString('utf8');
  const result = new Map<string, Entry>();
  for (const row of output.split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t');
    const [mode, , hash] = row.slice(0, tab).split(' ');
    result.set(row.slice(tab + 1), { mode, hash });
  }
  return result;
}

export async function changedFiles(repo: string, beforeTree: string, afterTree: string,
  binaryMessage = '二进制文件，已保存可回滚检查点',
  { previewBudgetMs = defaultPreviewBudgetMs }: { previewBudgetMs?: number } = {}): Promise<GitCheckpointFile[]> {
  const diff = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv'];
  const results = await Promise.all([
    git(repo, [...diff, '--numstat', '-z', beforeTree, afterTree]), entries(repo, beforeTree), entries(repo, afterTree),
  ]);
  const [stats, before, after] = results;
  const files: GitCheckpointFile[] = [];
  const started = Date.now();
  let overBudget = false;
  for (const row of stats.toString('utf8').split('\0').filter(Boolean)) {
    const [added, removed] = row.split('\t', 2);
    const filePath = row.slice(added.length + removed.length + 2);
    const binary = added === '-';
    // 每个文件的差异预览单独起一个 git 进程：改动文件很多时按总耗时封顶，超出部分只保留增删统计。
    // 回滚依据的是树哈希，不依赖预览文本。
    const patch = binary ? binaryMessage : overBudget ? previewOmitted
      : (await git(repo, [...diff, '-U3', beforeTree, afterTree, '--', filePath], { preview: true })).toString('utf8');
    overBudget ||= Date.now() - started > previewBudgetMs;
    files.push({
      filePath, isNew: !before.has(filePath), isDeleted: !after.has(filePath), additions: binary ? 0 : Number(added),
      deletions: binary ? 0 : Number(removed), diffText: patch.length >= 12_000 ? patch.slice(0, 12_000) + '\n… 差异已截断' : patch,
      reverted: false,
    });
  }
  return files;
}

type FileState = { bytes: Buffer; mode: number; link?: true } | null;
export type CheckpointOwnership = {
  filePath: string;
  afterHash?: string;
  writes?: Array<{
    beforeHash: string;
    afterHash: string;
    beforeMode: number | null;
    afterMode: number | null;
  }>;
};
export type RevertCompanion = {
  revertedFiles: string[];
  skippedFiles: RevertSkippedFile[];
  revertedIds?: string[];
  apply(): void;
  rollback(): void;
  commit(): void;
};

function safeTarget(repo: string, scope: string, filePath: string, home: string) {
  const target = resolve(repo, filePath);
  const parts = filePath.split('/');
  if (isAbsolute(filePath) || !within(scope, target) || parts.some(part =>
    !part || /^\.\.?$/u.test(part) || /^\.git$/iu.test(part) || part.includes('\\') ||
    (process.platform === 'win32' && !isPortablePathSegment(part)))) {
    throw new ApiError(40301, '目标路径未授权或受安全护栏保护');
  }
  if (hostPathProtection(target, home)) throw new ApiError(40301, '目标路径未授权或受安全护栏保护');
  let dir = repo;
  for (const part of relative(repo, dirname(target)).split(sep).filter(Boolean)) {
    dir = join(dir, part);
    const info = fileInfo(dir);
    if (!info) break;
    if (info.isSymbolicLink() || relative(dir, realpathSync.native(dir))) {
      throw new ApiError(40301, '检查点目标的上级路径包含链接');
    }
    if (!info.isDirectory()) break;
  }
  return target;
}

function fileState(path: string): FileState {
  const info = pathInfo(path);
  if (info?.isSymbolicLink()) return { bytes: readlinkSync(path, { encoding: 'buffer' }), mode: 0, link: true };
  return !info || info.isDirectory() ? null : readFileState(path, maxBlob);
}

function pathInfo(path: string) {
  try {
    return fileInfo(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
  }
}

function sameState(a: FileState, b: FileState, checkMode = true) {
  return !a || !b ? a === b : a.link === b.link && (!checkMode || a.mode === b.mode) && a.bytes.equals(b.bytes);
}

const fileDigest = (state: FileState) =>
  state ? createHash('sha256').update(state.bytes).digest('hex') : '';

function recordedMode(state: FileState) {
  return state ? state.link ? null : state.mode : null;
}

async function treeFileState(repo: string, filePath: string, entry?: Entry): Promise<FileState> {
  if (!entry || entry.mode === '160000') return null;
  const link = entry.mode === '120000' ? true as const : undefined;
  const bytes = await git(repo, ['cat-file', ...(link ? ['blob'] : ['--filters', '--path=' + filePath]),
    entry.hash]);
  return {
    bytes,
    mode: link ? 0 : entry.mode === '100755' ? 0o755 : 0o644,
    ...(link ? { link } : {}),
  };
}

function applyFile(path: string, state: FileState, created: Set<string>) {
  const info = pathInfo(path);
  if (!state) {
    if (info && !info.isDirectory()) rmSync(path, { force: true });
    return;
  }
  if (info?.isDirectory()) rmdirSync(path);
  const first = mkdirSync(dirname(path), { recursive: true });
  if (first) {
    for (let dir = dirname(path); within(first, dir); dir = dirname(dir)) created.add(dir);
  }
  if (state.link) {
    const temporary = path + '.creaone-' + randomUUID();
    try {
      symlinkSync(state.bytes.toString('utf8'), temporary);
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  } else {
    replaceFile(path, state, undefined, { preserveMode: true });
  }
}

function restoredMode(originalExecutable: boolean, current: FileState, exact?: number | null) {
  if (typeof exact === 'number') return exact;
  // 旧检查点只记录 Git 可执行位。保留当前更细的权限宽度，只调整可执行位，
  // 避免把 0600、0640 等文件扩大到 0644/0755。
  if (current && !current.link) {
    return originalExecutable
      ? current.mode | ((current.mode & 0o444) >> 2)
      : current.mode & ~0o111;
  }
  return originalExecutable ? 0o755 : 0o644;
}

export type MergeCheckpointInspection =
  | { action: 'fresh' }
  | { action: 'reuse'; checkpoint: CheckpointRecord }
  | { action: 'reconcile_only'; checkpoint: CheckpointRecord }
  | { action: 'new_attempt'; previousCheckpoint: CheckpointRecord; attemptKey: string };

export class GitCheckpoints {
  private readonly store: Store;
  private readonly home: string;

  constructor(store: Store, home = join(tmpdir(), 'creaone-protected-runtime')) {
    this.store = store;
    this.home = home;
  }

  private captureCheckpointTree(repoRoot: string, scope: string, mergeFiles: string[]) {
    // 采纳改动的文件即使匹配忽略规则，也需要保存合并前后的内容以支持回滚。
    const includeFiles = mergeFiles.filter(path => pathInfo(safeTarget(repoRoot, scope, path, this.home))?.isFile());
    return captureTree(repoRoot, scope, { includeFiles });
  }

  async captureBefore(sessionId: string, turnId: string, harnessId: HarnessId, repoRoot: string, scope = repoRoot, mergeFiles: string[] = []) {
    if (!/^[a-z0-9_-]+$/iu.test(turnId)) throw new ApiError(40001, '轮次标识无效');
    const beforeRef = refPrefix(sessionId) + turnId + '/before';
    return this.captureBeforeAtRef(sessionId, turnId, harnessId, repoRoot, scope, mergeFiles, beforeRef);
  }

  /** 使用独立引用与独立 turnId 键创建新尝试检查点（保留旧引用，仍保留零 OID 新建 CAS）。 */
  async captureBeforeAttempt(
    sessionId: string,
    turnId: string,
    attemptKey: string,
    harnessId: HarnessId,
    repoRoot: string,
    scope = repoRoot,
    mergeFiles: string[] = [],
  ) {
    if (!/^[a-z0-9_-]+$/iu.test(turnId) || !/^[a-z0-9_-]+$/iu.test(attemptKey)) {
      throw new ApiError(40001, '轮次或尝试标识无效');
    }
    const beforeRef = `${refPrefix(sessionId)}${turnId}/attempts/${attemptKey}/before`;
    const attemptTurnId = `${turnId}__attempt_${attemptKey}`;
    return this.captureBeforeAtRef(sessionId, attemptTurnId, harnessId, repoRoot, scope, mergeFiles, beforeRef);
  }

  private async captureBeforeAtRef(
    sessionId: string,
    turnId: string,
    harnessId: HarnessId,
    repoRoot: string,
    scope: string,
    mergeFiles: string[],
    beforeRef: string,
  ) {
    const beforeTree = await this.captureCheckpointTree(repoRoot, scope, mergeFiles);
    // A-4：严格零 OID 新建 CAS，防止静默覆写同名既有检查点引用。
    const zeroOid = '0'.repeat(beforeTree.length);
    await git(repoRoot, ['update-ref', beforeRef, beforeTree, zeroOid]);
    const commonDir = await resolveGitCommonDir(repoRoot);
    const repoId = commonDir ? ensureRepoIdentity(commonDir) : null;
    const row: CheckpointRecord = {
      id: randomUUID(), sessionId, turnId, harnessId, repoRoot, repoId, beforeRef, beforeTree,
      afterRef: null, afterTree: null, files: [], reverted: false, createdAt: new Date().toISOString(),
    };
    try {
      this.store.insertCheckpoint(row);
      return row;
    } catch (error) {
      try {
        await git(repoRoot, ['update-ref', '-d', beforeRef, beforeTree]);
      } catch {
        // 清理失败不得覆盖原始数据库写入错误，残留引用交由后续恢复流程核对。
      }
      throw error;
    }
  }

  /**
   * P1-1：合并重试前在仓库写锁内核对既有检查点、Git 引用、仓库身份与当前工作区状态。
   * 绝不删除旧引用，绝不弱化 Git CAS 校验；任何不一致或未知状态均抛明确冲突提示。
   */
  async inspectMergeCheckpoint(params: {
    sessionId: string;
    taskId: string;
    repoRoot: string;
    scope: string;
    expectedFiles: string[];
    allFilesMatchTarget: boolean;
    rollbackVerified?: boolean;
    unverifiedRollbackFiles?: string[];
  }): Promise<MergeCheckpointInspection> {
    const {
      sessionId, taskId, repoRoot, scope, expectedFiles, allFilesMatchTarget,
      rollbackVerified = false, unverifiedRollbackFiles = [],
    } = params;
    const primaryBeforeRef = refPrefix(sessionId) + taskId + '/before';
    const existingRecords = this.store.taskCheckpoints(sessionId, taskId);
    const presentPrimaryOid = (await git(repoRoot, ['rev-parse', '--verify', primaryBeforeRef], { allowFailure: true }))
      .toString('utf8').trim();
    const commonDir = await resolveGitCommonDir(repoRoot);
    const currentRepoId = commonDir ? ensureRepoIdentity(commonDir) : null;

    if (!existingRecords.length) {
      if (presentPrimaryOid) {
        throw new ApiError(
          40901,
          `检查点引用 ${primaryBeforeRef} 已存在，但数据库中缺少对应记录，请核对待合并文件：${expectedFiles.join('、') || '（无）'}`,
        );
      }
      return { action: 'fresh' };
    }

    // 校验所有历史检查点的归属、仓库身份及 Git 引用完整性（绝不覆写或弱化旧值校验）。
    for (const record of existingRecords) {
      const validTurn = record.turnId === taskId || record.turnId.startsWith(`${taskId}__attempt_`);
      if (record.sessionId !== sessionId || !validTurn) {
        throw new ApiError(40901, '既有检查点记录归属与当前会话或任务不一致，已拒绝重试合并');
      }
      if (record.repoId && currentRepoId && record.repoId !== currentRepoId) {
        throw new ApiError(40901, '目标仓库身份已变化，无法安全复用既有检查点，请人工核对仓库与文件现场');
      }
      const histBeforeOid = (await git(repoRoot, ['rev-parse', '--verify', record.beforeRef], { allowFailure: true }))
        .toString('utf8').trim();
      if (!histBeforeOid) {
        throw new ApiError(
          40901,
          `既有检查点引用 ${record.beforeRef} 已丢失，无法证明基线一致，请人工核对文件：${expectedFiles.join('、')}`,
        );
      }
      if (histBeforeOid !== record.beforeTree) {
        throw new ApiError(
          40901,
          `既有检查点引用 ${record.beforeRef} 已被改指（当前与记录不一致），已保留现场待核对`,
        );
      }
      if (record.afterTree && record.afterRef) {
        const histAfterOid = (await git(repoRoot, ['rev-parse', '--verify', record.afterRef], { allowFailure: true }))
          .toString('utf8').trim();
        if (!histAfterOid || histAfterOid !== record.afterTree) {
          throw new ApiError(
            40901,
            `既有检查点引用 ${record.afterRef} 已被改指或丢失，已保留现场待核对：${expectedFiles.join('、')}`,
          );
        }
      }
    }

    const latest = existingRecords.at(-1)!;
    const afterRef = latest.beforeRef.replace(/before$/u, 'after');
    const presentAfterOid = (await git(repoRoot, ['rev-parse', '--verify', afterRef], { allowFailure: true }))
      .toString('utf8').trim();
    const currentTree = await this.captureCheckpointTree(repoRoot, scope, expectedFiles);

    if (latest.afterTree) {
      // 检查点已完成：
      // 1) 磁盘与 afterTree 及目标内容完全一致 → 仅补齐缺失任务凭证；
      if (currentTree === latest.afterTree && allFilesMatchTarget) {
        return { action: 'reconcile_only', checkpoint: latest };
      }
      // 2) 磁盘回到 beforeTree、after 引用与记录一致且写入日志证明完整回滚 → 保留旧检查点，允许创建独立重试尝试。
      if (currentTree === latest.beforeTree && presentAfterOid === latest.afterTree && rollbackVerified) {
        return {
          action: 'new_attempt',
          previousCheckpoint: latest,
          attemptKey: String(existingRecords.length + 1),
        };
      }
      const detail = unverifiedRollbackFiles.length
        ? `（回滚未确认文件：${unverifiedRollbackFiles.join('、')}）`
        : '（缺少完整的回滚日志证据或存在用户后续修改）';
      throw new ApiError(
        40901,
        `任务存在已完成的检查点记录但磁盘状态不匹配${detail}，请人工核对文件：${expectedFiles.join('、')}`,
      );
    }

    if (presentAfterOid && allFilesMatchTarget && currentTree === presentAfterOid) {
      return { action: 'reconcile_only', checkpoint: latest };
    }
    if (presentAfterOid && presentAfterOid !== currentTree) {
      throw new ApiError(
        40901,
        `既有检查点 after 引用 ${afterRef} 与当前工作区不一致，已保留现场待核对：${expectedFiles.join('、')}`,
      );
    }
    if (currentTree === latest.beforeTree) {
      return { action: 'reuse', checkpoint: latest };
    }
    if (allFilesMatchTarget) {
      return { action: 'reconcile_only', checkpoint: latest };
    }
    throw new ApiError(
      40901,
      `工作区与既有检查点基线不一致（可能存在未完成的回滚、部分落盘或用户后续编辑），已保留现场，请核对文件：${expectedFiles.join('、')}`,
    );
  }

  async captureAfter(record: CheckpointRecord, scope = record.repoRoot, mergeFiles: string[] = [],
    ownership?: CheckpointOwnership[]) {
    const { id, repoRoot, beforeRef, beforeTree } = record;
    const afterRef = beforeRef.replace(/before$/u, 'after');
    let wroteAfterRef = false;
    let afterTreeWritten: string | null = null;
    let completed = false;
    let hasChanges = false;
    try {
      const afterTree = await this.captureCheckpointTree(repoRoot, scope, mergeFiles);
      if (beforeTree !== afterTree) {
        const files = await changedFiles(repoRoot, beforeTree, afterTree);
        if (ownership !== undefined) await this.annotateOwnership(
          repoRoot, scope, files, ownership, beforeTree);
        if (files.length) {
          hasChanges = true;
          const presentAfterOid = (await git(repoRoot, ['rev-parse', '--verify', afterRef], { allowFailure: true }))
            .toString('utf8').trim();
          if (presentAfterOid && presentAfterOid !== afterTree) {
            throw new ApiError(40901, `检查点引用 ${afterRef} 已存在且指向其他对象，已保留现场待核对`);
          }
          if (!presentAfterOid) {
            const zeroOid = '0'.repeat(afterTree.length);
            await git(repoRoot, ['update-ref', afterRef, afterTree, zeroOid]);
            wroteAfterRef = true;
            afterTreeWritten = afterTree;
          }
          const persisted = this.store.completeCheckpoint(id, afterRef, afterTree, files);
          completed = true;
          return persisted;
        }
      }
      // 仅在正常无变更收尾时以旧值 CAS 清理 beforeRef 与 DB 占位记录。
      if (!hasChanges) {
        // 引用删除失败时必须保留 DB 占位记录作为可重试依据，且原样上报异常。
        await git(repoRoot, ['update-ref', '-d', beforeRef, beforeTree]);
        this.store.deleteCheckpoint(id);
      }
    } catch (error) {
      // A-4：异常路径绝不销毁 beforeRef 与 DB 记录，也不覆盖原始异常；仅清理未落库的 afterRef。
      if (!completed && wroteAfterRef && afterTreeWritten) {
        try {
          await git(repoRoot, ['update-ref', '-d', afterRef, afterTreeWritten]);
        } catch {
          // 保留原始异常供上层报告。
        }
      }
      throw error;
    }
  }

  private async annotateOwnership(repoRoot: string, scope: string, files: GitCheckpointFile[],
    ownership: CheckpointOwnership[], beforeTree: string) {
    const roots = new Map(ownership.map(item => {
      const absolute = resolve(scope, item.filePath);
      const repoPath = within(repoRoot, absolute) ? relative(repoRoot, absolute).split(sep).join('/') : item.filePath;
      return [repoPath, item] as const;
    }));
    const before = await entries(repoRoot, beforeTree);
    for (const file of files) {
      const proof = roots.get(file.filePath);
      if (!proof) {
        file.ownership = 'unowned';
        continue;
      }
      const writes = proof.writes ?? [];
      const expectedAfter = proof.afterHash ?? writes.at(-1)?.afterHash;
      if (expectedAfter === undefined) {
        // 外部引擎只申报“可能写过”不能证明当前内容确实来自本轮。缺少写后摘要时保留文件，
        // 等用户核对差异后再明确选择逐文件恢复。
        file.ownership = 'unverified';
        file.ownershipDetail = 'missing_after_digest';
        continue;
      }
      try {
        const target = safeTarget(repoRoot, scope, file.filePath, this.home);
        const state = fileState(target);
        const baseline = await treeFileState(repoRoot, file.filePath, before.get(file.filePath));
        const chainMatches = !writes.length || fileDigest(baseline) === writes[0].beforeHash &&
          writes.every((write, index) => index === 0 || writes[index - 1].afterHash === write.beforeHash);
        const modesMatch = process.platform === 'win32' || !writes.length ||
          writes.every((write, index) => {
            if (index === 0) return true;
            return writes[index - 1].afterMode === write.beforeMode;
          }) && writes.at(-1)?.afterMode === recordedMode(state);
        const contentMatches = fileDigest(state) === expectedAfter;
        const confirmed = chainMatches && contentMatches && modesMatch;
        file.ownership = confirmed ? 'confirmed' : 'changed';
        if (!confirmed) {
          file.ownershipDetail = !chainMatches ? 'write_chain_changed'
            : !contentMatches ? 'content_changed' : 'permission_changed';
        }
        if (confirmed && writes.length) {
          file.modeBefore = writes[0].beforeMode;
          file.modeAfter = writes.at(-1)!.afterMode;
        }
      } catch {
        file.ownership = 'changed';
        file.ownershipDetail = 'verification_failed';
      }
    }
  }

  coversPath(record: CheckpointRecord, scope: string, target: string) {
    if (!within(scope, target)) return false;
    const executable = findGit();
    if (!executable) return false;
    const path = relative(record.repoRoot, target).split(sep).join('/');
    const run = (args: string[]) => {
      const launch = gitLaunch(executable, args);
      return spawnSync(launch.executable, launch.args, {
        cwd: record.repoRoot, env: gitEnv, stdio: 'ignore', timeout: 3000, windowsHide: true,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
      }).status;
    };
    const ignored = run(['check-ignore', '--no-index', '-q', '--', path]);
    return ignored === 1 || ignored === 0 && run(['cat-file', '-e', record.beforeTree + ':' + path]) === 0;
  }

  async drop(record: CheckpointRecord) {
    const current = this.store.checkpoint(record.id);
    if (!current) return;
    // A-4：已落盘完成的检查点拒绝通过常规 drop() 误删。
    if (current.afterTree) return;
    const refs: Array<[string, string]> = [];
    if (current.beforeRef && current.beforeTree) refs.push([current.beforeRef, current.beforeTree]);
    const refErrors: string[] = [];
    for (const [ref, expectedOid] of refs) {
      const presentOid = (await git(current.repoRoot, ['rev-parse', '--verify', ref], { allowFailure: true })).toString('utf8').trim();
      if (!presentOid) continue;
      if (presentOid !== expectedOid) {
        refErrors.push(`${ref}: 当前 OID 与记录不一致，已拒绝误删新引用`);
        continue;
      }
      try {
        await git(current.repoRoot, ['update-ref', '-d', ref, expectedOid]);
      } catch (err) {
        const afterOid = (await git(current.repoRoot, ['rev-parse', '--verify', ref], { allowFailure: true })).toString('utf8').trim();
        if (afterOid === expectedOid) {
          refErrors.push(`${ref}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    if (refErrors.length > 0) {
      throw new ApiError(40901, `检查点引用删除失败，已保留记录待重试：${refErrors.join('; ')}`);
    }
    this.store.deleteCheckpoint(current.id);
  }

  /**
   * 合并失败后的安全清理：只有当前工作树与捕获的 beforeTree 完全一致（已证实无需恢复）
   * 且引用仍指向原树时才允许删除引用与 DB 记录。写库失败、回滚不完整、引用被改指或
   * 归属不明时一律保留记录，不得仅凭“合并尚未完成”推定可以清理。
   */
  async releaseUnchanged(record: CheckpointRecord, scope = record.repoRoot, mergeFiles: string[] = []): Promise<boolean> {
    const current = this.store.checkpoint(record.id);
    if (!current) return false;
    if (current.afterTree) return false;
    let currentTree: string;
    try {
      currentTree = await this.captureCheckpointTree(current.repoRoot, scope, mergeFiles);
    } catch {
      return false;
    }
    if (currentTree !== current.beforeTree) return false;
    if (current.beforeRef && current.beforeTree) {
      const presentOid = (await git(current.repoRoot, ['rev-parse', '--verify', current.beforeRef], { allowFailure: true }))
        .toString('utf8').trim();
      if (presentOid && presentOid !== current.beforeTree) {
        throw new ApiError(40901, `检查点引用 ${current.beforeRef} 当前 OID 与记录不一致，已保留记录待核对`);
      }
      if (presentOid === current.beforeTree) {
        await git(current.repoRoot, ['update-ref', '-d', current.beforeRef, current.beforeTree]);
      }
    }
    this.store.deleteCheckpoint(current.id);
    return true;
  }

  async revertFile(checkpointId: string, filePath: string, force: boolean,
    confirmation?: FileConflictConfirmation) {
    const record = this.store.checkpoint(checkpointId);
    if (!record?.afterTree) throw new ApiError(40401, '检查点不存在');
    return this.revert(record, filePath, force, undefined, confirmation);
  }

  async revertTurn(sessionId: string, turnId: string, force: boolean, companion?: RevertCompanion,
    confirmation?: FileConflictConfirmation) {
    const record = this.store.taskCheckpoints(sessionId, turnId).filter(item => item.afterTree).at(-1)
      ?? this.store.turnCheckpoint(sessionId, turnId);
    if (!record) throw new ApiError(40401, '该轮次没有检查点');
    return this.revert(record, undefined, force, companion, confirmation);
  }

  private async revert(record: CheckpointRecord, filePath: string | undefined, force: boolean,
    companion?: RevertCompanion, confirmation?: FileConflictConfirmation): Promise<RevertCheckpointResult> {
    if (filePath !== undefined && !record.files.some(file => file.filePath === filePath)) throw new ApiError(40401, '检查点文件不存在');
    const active = record.files.filter(file => !file.reverted && (filePath === undefined || file.filePath === filePath));
    const skippedFiles: RevertSkippedFile[] = [];
    const result = { reverted: false, checkpointId: record.id, ...(filePath !== undefined && { filePath }),
      revertedFiles: [] as string[], ...(skippedFiles.length ? { skippedFiles } : {}) };
    if (!active.length) {
      if (!companion) return { ...result, reverted: true };
      try {
        companion.apply();
        this.store.transaction(() => companion.commit());
      } catch (error) {
        companion.rollback();
        throw error;
      }
      return {
        ...result, reverted: companion.revertedFiles.length > 0, revertedFiles: companion.revertedFiles,
        ...(companion.skippedFiles.length ? { skippedFiles: companion.skippedFiles, partial: true } : {}),
      };
    }
    const repo = record.repoRoot;
    const scope = this.store.workspace(this.store.session(record.sessionId).workspaceId).rootPath;
    if (!scope || detectGitRepo(scope) !== repo) throw new ApiError(40301, '工作区仓库已变更，无法回滚检查点');
    const [before, after] = await Promise.all([entries(repo, record.beforeTree), entries(repo, record.afterTree!)]);
    const plan: { key: string; path: string; current: FileState; next: FileState }[] = [];
    const conflicts: FileConflictPreview[] = [];
    for (const file of active) {
      const key = file.filePath;
      // 旧版本检查点没有 ownership 字段，无法确认文件是否混有用户后续编辑。默认保守保留，
      // 由用户核对差异后通过 force 逐文件覆盖，不能沿用旧版直接回滚行为。
      const ownership = file.ownership ?? 'unverified';
      // 整轮强制只处理写入证据已确认的文件。检查点生成前已被手改（changed）、无归属、
      // 缺少证据或旧记录都必须由用户明确选中该文件后再覆盖，不能在整轮请求中一并恢复。
      if (ownership !== 'confirmed' && !(force && filePath !== undefined)) {
        const detail = file.ownershipDetail ?? (file.ownership === undefined
          ? 'legacy_snapshot_lacks_evidence' : undefined);
        skippedFiles.push({ filePath: key, reason: ownership, ...(detail ? { detail } : {}) });
        continue;
      }
      const path = safeTarget(repo, scope, key, this.home);
      const current = fileState(path);
      const expected = after.get(key);
      const original = before.get(key);
      if (expected?.mode === '160000' || original?.mode === '160000') throw new ApiError(40301, '检查点无法回滚 Git 子模块');
      const link = original?.mode === '120000' ? true as const : undefined;
      const next = original ? {
        bytes: await git(repo, link ? ['cat-file', 'blob', original.hash]
          : ['cat-file', '--filters', '--path=' + key, original.hash]),
        mode: restoredMode(original.mode === '100755', current, file.modeBefore), link,
      } : null;
      const permissionConflict = process.platform !== 'win32' && typeof file.modeAfter === 'number' &&
        (!current || current.link || current.mode !== file.modeAfter);
      const actual = current?.link ? createHash(expected?.hash.length === 64 ? 'sha256' : 'sha1')
        .update('blob ' + current.bytes.length + '\0').update(current.bytes).digest('hex')
        : current ? (await git(repo, ['hash-object', '--path=' + key, '--stdin'], { input: current.bytes })).toString('utf8').trim() : undefined;
      const contentConflict = actual !== expected?.hash || Boolean(current?.link) !== (expected?.mode === '120000');
      const unconfirmedOwnership = ownership !== 'confirmed' && filePath !== undefined;
      if (permissionConflict || contentConflict || unconfirmedOwnership) {
        conflicts.push(conflictPreview(key, current, next));
      }
      plan.push({ key, path, current, next });
    }
    const allConflicts = [...new Map([
      ...conflicts,
      ...(companion?.skippedFiles ?? []).flatMap(item => item.reason === 'conflict' && item.conflict ? [item.conflict] : []),
    ].map(item => [item.filePath, item] as const)).values()];
    if (allConflicts.length && (!force || !fileConflictConfirmationCovers(confirmation, allConflicts))) {
      throw conflict(allConflicts);
    }
    if (!plan.length) {
      if (!companion) {
        return { ...result, ...(skippedFiles.length ? { skippedFiles, partial: true } : {}) };
      }
      try {
        companion.apply();
        this.store.transaction(() => companion.commit());
      } catch (error) {
        companion.rollback();
        throw error;
      }
      const allSkipped = [...skippedFiles, ...companion.skippedFiles];
      return {
        ...result, reverted: companion.revertedFiles.length > 0, revertedFiles: companion.revertedFiles,
        ...(allSkipped.length ? { skippedFiles: allSkipped, partial: true } : {}),
      };
    }
    // 先删再写，允许整轮恢复普通文件与目录之间的变换。
    plan.sort((a, b) => Number(Boolean(a.next)) - Number(Boolean(b.next)) || b.path.length - a.path.length);
    const replacements = plan.filter(item => item.next && pathInfo(item.path)?.isDirectory()).map(item => item.path);
    const applied: typeof plan = [];
    const created = new Set<string>();
    let companionApplied = false;
    try {
      if (companion) {
        companion.apply();
        companionApplied = true;
      }
      this.store.transaction(() => {
        for (const item of plan) {
          const path = safeTarget(repo, scope, item.key, this.home);
          const current = fileState(path);
          if (!sameState(current, item.current)) {
            const preview = current?.link || item.next?.link ? [] : [conflictPreview(item.key, current, item.next)];
            throw new ApiError(40901, '文件已被外部修改，是否确认覆盖回滚？' + item.key, undefined,
              preview.length ? rollbackConflictPreview(preview) : undefined);
          }
          applyFile(path, item.next, created);
          applied.push(item);
          if (!item.next) {
            for (let parent = dirname(path); replacements.some(dir => parent !== dir && within(dir, parent)); parent = dirname(parent)) {
              try {
                rmdirSync(parent);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
                break;
              }
            }
          }
        }
        const reverted = new Set(plan.map(item => item.key));
        this.store.updateCheckpointReverts(record.id, record.files.map(file =>
          reverted.has(file.filePath) ? { ...file, reverted: true } : file));
        companion?.commit();
      });
    } catch (error) {
      const cleanupCreated = () => {
        for (const dir of [...created].sort((a, b) => b.length - a.length)) {
          try { rmdirSync(dir); } catch { /* 保留已有内容的目录。 */ }
        }
      };
      // 先逆序删除新建的空目录再逐个还原，避免「文件↔多级目录」互换时 ENOTEMPTY 中断回滚。
      cleanupCreated();
      for (const item of applied.reverse()) {
        try {
          const path = safeTarget(repo, scope, item.key, this.home);
          if (sameState(fileState(path), item.next, false)) applyFile(path, item.current, created);
          cleanupCreated();
        } catch {
          // 单项回滚失败不阻断其余文件与 companion 的回滚。
        }
      }
      cleanupCreated();
      if (companionApplied) {
        try { companion!.rollback(); } catch { /* 保留原始异常。 */ }
      }
      if ((error as NodeJS.ErrnoException).code === 'ENOTEMPTY' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') throw conflict();
      throw error;
    }
    const allSkipped = [...skippedFiles, ...(companion?.skippedFiles ?? [])];
    return {
      ...result, reverted: true, revertedFiles: [...plan.map(item => item.key), ...(companion?.revertedFiles ?? [])],
      ...(allSkipped.length ? { skippedFiles: allSkipped, partial: true } : {}),
    };
  }

  async cleanupSession(sessionId: string, workspaceRoot?: string | null) {
    const records = this.store.checkpointRecords(sessionId);
    const roots = new Set(records.map(record => record.repoRoot));
    const workspaceRepo = workspaceRoot && detectGitRepo(workspaceRoot);
    if (workspaceRepo) roots.add(workspaceRepo);
    for (const repo of roots) {
      await this.cleanupSessionRepo(sessionId, repo);
    }
  }

  /** R01/S01/S02：按单仓库定向清理指定会话的检查点引用；离线、身份不匹配或身份未知且无匹配引用时返回 'unverifiable' 以保留队列记录。 */
  async cleanupSessionRepo(
    sessionId: string,
    repoRoot: string,
    options?: { expectedRepoId?: string | null; requireRepoIdentity?: boolean },
  ): Promise<CheckpointCleanupStatus> {
    if (detectGitRepo(repoRoot) !== repoRoot) return 'unverifiable';
    if (options?.expectedRepoId) {
      const commonDir = await resolveGitCommonDir(repoRoot);
      if (!commonDir || readRepoIdentity(commonDir) !== options.expectedRepoId) {
        return 'unverifiable';
      }
    }
    const refs = await gitText(repoRoot, ['for-each-ref', '--format=%(refname)', refPrefix(sessionId)]);
    if (!refs) {
      if (options?.requireRepoIdentity && !options.expectedRepoId) return 'unverifiable';
      return 'cleaned';
    }
    await git(repoRoot, ['update-ref', '--stdin'], { input: Buffer.from(refs.split('\n').map(ref => 'delete ' + ref + '\n').join('')) });
    return 'cleaned';
  }
}

/** 检查指定仓库当前是否真实存在该会话的检查点引用（用于存量无 repoId 记录防误绑替换仓库）。 */
export async function hasSessionCheckpointRefs(sessionId: string, repoRoot: string): Promise<boolean> {
  if (detectGitRepo(repoRoot) !== repoRoot) return false;
  const refs = await gitText(repoRoot, ['for-each-ref', '--format=%(refname)', refPrefix(sessionId)]);
  return Boolean(refs);
}

const REPO_IDENTITY_FILE = 'creaone-repo-id';

/** S01：检查点清理结果（区分已清理/确认无引用 与 仓库离线或身份不符）。 */
export type CheckpointCleanupStatus = 'cleaned' | 'unverifiable';

/** 通过 git rev-parse --git-common-dir 解析仓库的绝对 common dir（无 allowFailure，失败返回 null）。 */
export async function resolveGitCommonDir(repoRoot: string): Promise<string | null> {
  try {
    const raw = (await git(repoRoot, ['rev-parse', '--git-common-dir'])).toString('utf8').trim();
    return raw ? resolve(repoRoot, raw) : null;
  } catch {
    return null;
  }
}

/** 只读读取原仓库私有身份标记（位于 .git/ 下，绝不会被 git clone 复制）。 */
export function readRepoIdentity(commonDir: string): string | null {
  try {
    const file = join(commonDir, REPO_IDENTITY_FILE);
    if (!existsSync(file)) return null;
    const value = readFileSync(file, 'utf8').trim();
    return value || null;
  } catch {
    return null;
  }
}

/** 确保原仓库存在唯一的私有身份标记（wx 原子创建，防止并发覆盖）。 */
export function ensureRepoIdentity(commonDir: string): string | null {
  const existing = readRepoIdentity(commonDir);
  if (existing) return existing;
  try {
    const file = join(commonDir, REPO_IDENTITY_FILE);
    const created = randomUUID();
    writeFileSync(file, `${created}\n`, { encoding: 'utf8', flag: 'wx' });
    return created;
  } catch {
    return readRepoIdentity(commonDir);
  }
}
