import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileInfo } from '../platform/paths.ts';
import type { WorkflowWorkspaceFingerprint } from '../shared/contract.ts';

const execFileAsync = promisify(execFile);

const gitKeyConfigBasenames = new Set([
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts',
  'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'tsconfig.json',
  'Cargo.toml', 'go.mod', 'pyproject.toml', 'requirements.txt',
]);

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

function isWithinRoot(root: string, target: string) {
  return target === root || target.startsWith(root + '/') || target.startsWith(root + '\\');
}

export type WorkspaceFingerprintCapture =
  | { fingerprint: WorkflowWorkspaceFingerprint; reason?: string }
  | { fingerprint?: undefined; reason: string };

/**
 * 基于 Git 可信基线捕获可验证快照（诚实边界：仅覆盖 Git 追踪文件、隐藏标记文件、暂存区、全层级关键配置与显式依赖改动，
 * 不等同全盘未追踪生成目录字节扫描）：
 * - 通过 `git ls-files -v -z` 强制检测 `--assume-unchanged`（小写标志）与 `--skip-worktree`（`S` 标志）并强制计算真实磁盘 SHA-256；
 * - 通过 `git write-tree` 纳入暂存区（index）树摘要；
 * - 对全部已追踪文件做路径防逃逸与 `lstat` 元数据校验（size/mtimeNs/ctimeNs/mode），
 *   对全层级子模块关键构建配置文件及 `extraRequiredFiles`（即使命中 `.gitignore`）强制计算真实 SHA-256；
 * - 校验 `realpath` 防符号链接逃逸，读前读后双 `stat` 保障快照稳定性。
 */
export async function captureGitWorkspaceFingerprint(
  rootPath: string | null,
  options: { extraRequiredFiles?: string[] } = {},
): Promise<WorkspaceFingerprintCapture> {
  if (!rootPath) return { reason: '未配置工作区目录' };
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  let repoRoot = '';
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: rootPath, env: gitEnv, timeout: 10_000, maxBuffer: 2 * 1024 * 1024,
    });
    repoRoot = stdout.trim();
  } catch {
    return { reason: '当前目录不是可用的 Git 工作区' };
  }
  if (!repoRoot) return { reason: '无法定位 Git 仓库根目录' };

  const resolvedRoot = resolve(repoRoot);
  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch {
    return { reason: '无法解析 Git 仓库根目录真实路径' };
  }

  let head = 'UNBORN';
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
      cwd: rootPath, env: gitEnv, timeout: 10_000, maxBuffer: 1024 * 1024,
    });
    head = stdout.trim() || 'UNBORN';
  } catch {
    head = 'UNBORN';
  }

  // 纳入暂存区（index）树对象，确保仅改动暂存区也会被立即检出。
  let indexTree = 'INDEX_UNAVAILABLE';
  try {
    const { stdout } = await execFileAsync('git', ['write-tree'], {
      cwd: rootPath, env: gitEnv, timeout: 15_000, maxBuffer: 1024 * 1024,
    });
    indexTree = stdout.trim() || 'INDEX_EMPTY';
  } catch {
    indexTree = 'INDEX_UNAVAILABLE';
  }

  let statusRaw = '';
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'],
      { cwd: rootPath, env: gitEnv, timeout: 20_000, maxBuffer: 16 * 1024 * 1024 },
    );
    statusRaw = stdout;
  } catch {
    return { reason: '读取 Git 工作区状态失败' };
  }

  // 使用 `git ls-files -v -z` 识别所有 assume-unchanged（小写标志）与 skip-worktree（S 标志）的已追踪文件。
  let lsFilesRaw = '';
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '-v', '-z', '--', '.'],
      { cwd: rootPath, env: gitEnv, timeout: 20_000, maxBuffer: 32 * 1024 * 1024 },
    );
    lsFilesRaw = stdout;
  } catch {
    return { reason: '读取 Git 追踪文件清单失败' };
  }

  const summary = createHash('sha256');
  summary.update(`git-baseline-v2\0${head}\0${indexTree}\n`);

  const forceHashFiles = new Map<string, string>();
  const trackedMetaFiles = new Map<string, string>();

  const statusTokens = statusRaw.split('\0').filter(Boolean);
  for (let i = 0; i < statusTokens.length; i++) {
    const entry = statusTokens[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const relPath = entry.slice(3);
    forceHashFiles.set(relPath, `status:${code}`);
    if (code.includes('R') || code.includes('C')) {
      const prevPath = statusTokens[++i];
      if (prevPath) forceHashFiles.set(prevPath, `status:${code}:from`);
    }
  }

  const lsTokens = lsFilesRaw.split('\0').filter(Boolean);
  for (const entry of lsTokens) {
    if (entry.length < 3 || entry[1] !== ' ') continue;
    const flag = entry[0];
    const relPath = entry.slice(2);
    const isAssumeUnchanged = flag >= 'a' && flag <= 'z';
    const isSkipWorktree = flag === 'S';
    const isKeyConfig = gitKeyConfigBasenames.has(basename(relPath));
    if (isAssumeUnchanged || isSkipWorktree) {
      // 对被隐藏变更标志覆盖的文件强制读取磁盘真实内容算 SHA-256，堵死绕过。
      forceHashFiles.set(relPath, `hidden-flag:${flag}`);
    } else if (isKeyConfig) {
      if (!forceHashFiles.has(relPath)) forceHashFiles.set(relPath, `cfg:${flag}`);
    } else if (!forceHashFiles.has(relPath)) {
      trackedMetaFiles.set(relPath, flag);
    }
  }

  for (const rawExtra of options.extraRequiredFiles ?? []) {
    const cleaned = rawExtra.trim().replaceAll('\\', '/').replace(/^\.\/+/u, '');
    if (!cleaned) continue;
    if (!forceHashFiles.has(cleaned)) {
      forceHashFiles.set(cleaned, 'explicit');
    }
    trackedMetaFiles.delete(cleaned);
  }

  const sortedForcePaths = [...forceHashFiles.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sortedForcePaths.length > workspaceFingerprintLimits.files) {
    return { reason: `Git 变更、隐藏标志与关键配置超过 ${workspaceFingerprintLimits.files} 个文件的核验上限` };
  }

  let files = 0;
  let bytes = 0;

  for (const relPath of sortedForcePaths) {
    const code = forceHashFiles.get(relPath)!;
    const target = resolve(resolvedRoot, relPath);
    if (!isWithinRoot(resolvedRoot, target)) {
      return { reason: '检测到越界工作区路径，无法安全核验' };
    }
    let st;
    try {
      st = await lstat(target, { bigint: true });
    } catch {
      summary.update(`missing\0${code}\0${relPath}\n`);
      files += 1;
      continue;
    }
    if (st.isSymbolicLink()) {
      let link = '';
      let linkTarget = '';
      try {
        link = await readlink(target);
        linkTarget = await realpath(target);
      } catch {
        return { reason: `存在无法解析或目标失效的符号链接：${relPath}` };
      }
      if (!isWithinRoot(realRoot, linkTarget)) {
        return { reason: `检测到指向仓库外部的符号链接：${relPath}` };
      }
      summary.update(`link\0${code}\0${relPath}\0${link}\0${linkTarget}\n`);
      files += 1;
      continue;
    }
    if (!st.isFile()) {
      return { reason: `Git 核验路径包含无法核验的特殊文件：${relPath}` };
    }
    let targetReal: string;
    try {
      targetReal = await realpath(target);
    } catch {
      return { reason: `无法解析工作区文件真实路径：${relPath}` };
    }
    if (!isWithinRoot(realRoot, targetReal)) {
      return { reason: `检测到逃逸出仓库根目录的文件路径：${relPath}` };
    }
    const sizeNum = Number(st.size);
    bytes += sizeNum;
    files += 1;
    if (bytes > workspaceFingerprintLimits.bytes) {
      return { reason: `Git 变更与强制核验文件体积超过 ${Math.floor(workspaceFingerprintLimits.bytes / 1024 / 1024)} MiB 上限` };
    }
    const digest = await digestRegularFile(target, sizeNum);
    if (!digest) return { reason: `存在无法读取或读取期间发生变化的工作区文件：${relPath}` };
    summary.update(`file\0${code}\0${relPath}\0${(digest.mode & 0o7777).toString(8)}\0${digest.size}\0${digest.sha256}\n`);
  }

  // 对其余全部已追踪文件核验 lstat 元数据与符号链接边界（无需全盘读字节即可及时检出 assume-unchanged/外部修改/替换）。
  const sortedMetaPaths = [...trackedMetaFiles.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const relPath of sortedMetaPaths) {
    const flag = trackedMetaFiles.get(relPath)!;
    const target = resolve(resolvedRoot, relPath);
    if (!isWithinRoot(resolvedRoot, target)) {
      return { reason: '检测到越界已追踪路径，无法安全核验' };
    }
    let st;
    try {
      st = await lstat(target, { bigint: true });
    } catch {
      summary.update(`meta-missing\0${flag}\0${relPath}\n`);
      continue;
    }
    if (st.isSymbolicLink()) {
      let link = '';
      let linkTarget = '';
      try {
        link = await readlink(target);
        linkTarget = await realpath(target);
      } catch {
        return { reason: `存在无法解析的已追踪符号链接：${relPath}` };
      }
      if (!isWithinRoot(realRoot, linkTarget)) {
        return { reason: `检测到指向仓库外部的已追踪符号链接：${relPath}` };
      }
      summary.update(`meta-link\0${flag}\0${relPath}\0${link}\0${linkTarget}\n`);
      continue;
    }
    if (!st.isFile()) {
      return { reason: `已追踪路径包含无法核验的特殊文件：${relPath}` };
    }
    summary.update(`meta\0${flag}\0${relPath}\0${st.mode}\0${st.size}\0${st.mtimeNs}\0${st.ctimeNs}\n`);
  }

  return {
    fingerprint: {
      digest: summary.digest('hex'),
      files,
      bytes,
    },
  };
}

export type WorkspaceEntryState =
  | { kind: 'file'; mode: number; size: number; sha256: string }
  | { kind: 'link'; target: string };

/**
 * P1-3：扫描工作区全部非忽略条目及其真实内容/权限/链接状态（不按扩展名排除 .log）。
 * 仅在 ignoreRuntimeDb=true 时跳过 CreaOne 自身运行库及 WAL/SHM/Journal 文件。
 */
export async function scanWorkspaceFileStates(
  rootPath: string | null,
  options?: { ignoreRuntimeDb?: boolean },
): Promise<{ states: Map<string, WorkspaceEntryState>; reason?: string } | { states?: undefined; reason: string }> {
  if (!rootPath) return { reason: '未配置工作区目录' };
  const states = new Map<string, WorkspaceEntryState>();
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
      if (options?.ignoreRuntimeDb && /^creaone\.sqlite(?:-(?:wal|shm|journal))?$/iu.test(entry.name)) continue;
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
        if (states.size + 1 > workspaceFingerprintLimits.files) {
          return `超过 ${workspaceFingerprintLimits.files} 个文件的扫描上限`;
        }
        states.set(relative, { kind: 'link', target: link });
      } else if (entry.isFile()) {
        const info = fileInfo(target);
        if (!info || !info.isFile()) return '存在无法读取的工作区文件';
        bytes += info.size;
        if (states.size + 1 > workspaceFingerprintLimits.files) {
          return `超过 ${workspaceFingerprintLimits.files} 个文件的扫描上限`;
        }
        if (bytes > workspaceFingerprintLimits.bytes) {
          return `超过 ${Math.floor(workspaceFingerprintLimits.bytes / 1024 / 1024)} MiB 的扫描上限`;
        }
        const digest = await digestRegularFile(target, info.size);
        if (!digest) return '存在无法读取或读取期间发生变化的工作区文件';
        states.set(relative, {
          kind: 'file',
          mode: digest.mode & 0o7777,
          size: digest.size,
          sha256: digest.sha256,
        });
      } else {
        return '工作区包含无法核验的特殊文件';
      }
    }
    return undefined;
  };
  const failure = await walk(rootPath, '');
  if (failure) return { reason: failure };
  return { states };
}

/**
 * P1-3：对指定归属路径集合逐一计算真实磁盘状态摘要（覆盖新增、删除、重命名、内容 SHA-256、权限与链接）。
 * 绝不把范围外无关文件（如无关日志）混入比较结果。
 */
export async function digestScopedWorkspaceFiles(
  rootPath: string | null,
  paths: readonly string[],
): Promise<{ ok: true; digest: string } | { ok: false; reason: string }> {
  if (!rootPath) return { ok: false, reason: '未配置工作区目录' };
  const resolvedRoot = resolve(rootPath);
  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch {
    return { ok: false, reason: '无法解析工作区根目录真实路径' };
  }
  const uniquePaths = [...new Set(paths.map(p => p.replaceAll('\\', '/').replace(/^\.\/+/u, '')).filter(Boolean))]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const summary = createHash('sha256');
  summary.update('scoped-files-v1\n');
  for (const relPath of uniquePaths) {
    const target = resolve(resolvedRoot, relPath);
    if (!isWithinRoot(resolvedRoot, target)) {
      return { ok: false, reason: `检测到越界归属路径：${relPath}` };
    }
    let st;
    try {
      st = await lstat(target, { bigint: true });
    } catch {
      summary.update(`missing\0${relPath}\n`);
      continue;
    }
    if (st.isSymbolicLink()) {
      let link = '';
      let linkTarget = '';
      try {
        link = await readlink(target);
        linkTarget = await realpath(target);
      } catch {
        return { ok: false, reason: `存在无法解析的归属符号链接：${relPath}` };
      }
      if (!isWithinRoot(realRoot, linkTarget)) {
        return { ok: false, reason: `归属符号链接指向工作区外部：${relPath}` };
      }
      summary.update(`link\0${relPath}\0${link}\0${linkTarget}\n`);
      continue;
    }
    if (!st.isFile()) {
      return { ok: false, reason: `归属路径包含无法核验的特殊文件：${relPath}` };
    }
    let targetReal: string;
    try {
      targetReal = await realpath(target);
    } catch {
      return { ok: false, reason: `无法解析归属文件真实路径：${relPath}` };
    }
    if (!isWithinRoot(realRoot, targetReal)) {
      return { ok: false, reason: `归属文件路径逃逸出工作区：${relPath}` };
    }
    const digest = await digestRegularFile(target, Number(st.size));
    if (!digest) return { ok: false, reason: `存在无法读取或读取期间变化的归属文件：${relPath}` };
    summary.update(`file\0${relPath}\0${(digest.mode & 0o7777).toString(8)}\0${digest.size}\0${digest.sha256}\n`);
  }
  return { ok: true, digest: summary.digest('hex') };
}

/**
 * P1-3：采集工作区中关键构建/依赖配置文件的真实内容摘要（不扫描无关日志）。
 */
export async function captureWorkspaceDependencyDigest(
  rootPath: string | null,
): Promise<{ ok: true; digest: string } | { ok: false; reason: string }> {
  if (!rootPath) return { ok: false, reason: '未配置工作区目录' };
  const depPaths: string[] = [];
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
      if (entry.isDirectory()) {
        const failure = await walk(join(directory, entry.name), relative);
        if (failure) return failure;
      } else if ((entry.isFile() || entry.isSymbolicLink()) && gitKeyConfigBasenames.has(entry.name)) {
        depPaths.push(relative);
      }
    }
    return undefined;
  };
  const failure = await walk(rootPath, '');
  if (failure) return { ok: false, reason: failure };
  return digestScopedWorkspaceFiles(rootPath, depPaths);
}

/**
 * 汇总工作区源文件的路径、类型与内容摘要，用于判断验证和审测所对应的文件是否仍一致。
 * 跳过依赖和运行时目录；超出扫描上限或遇到无法读取的条目时返回可持久化的具体原因。
 */
export async function captureWorkspaceFingerprint(
  rootPath: string | null,
  options?: { ignoreRuntimeDb?: boolean },
): Promise<WorkspaceFingerprintCapture> {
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
      // 仅跳过 CreaOne 自身运行库及 WAL/SHM/Journal 文件，不漏检用户业务数据库文件。
      if (options?.ignoreRuntimeDb && /^creaone\.sqlite(?:-(?:wal|shm|journal))?$/iu.test(entry.name)) continue;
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
  if (failure) return { reason: failure };
  return { fingerprint: { digest: summary.digest('hex'), files, bytes } };
}
