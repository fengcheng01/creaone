import { lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { ApiError } from '../shared/errors.ts';

function currentUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? '';
  }
}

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

export function hostHomeDirectory(): string {
  const home = homedir();
  try {
    return realpathSync.native(home);
  } catch {
    return home;
  }
}

export function isSystemOrHomeDirectory(dir: string): boolean {
  const target = resolve(dir);
  return !relative(parse(target).root, target) || !relative(homedir(), target) || !relative(hostHomeDirectory(), target);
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

export function expandHostPath(input: string): string {
  const home = /^(?:~|\$(?:HOME|USERPROFILE)|\$env:(?:HOME|USERPROFILE)|\$\{(?:env:)?(?:HOME|USERPROFILE)\}|%HOMEDRIVE%%HOMEPATH%|%(?:USERPROFILE|HOMEPATH)%)(?=$|[\\/])/iu.exec(input);
  if (home) return homedir() + input.slice(home[0].length);
  const tildeUser = /^~([A-Za-z0-9_.-]+)(?=$|[\\/])/u.exec(input);
  const current = tildeUser ? currentUsername() : '';
  if (tildeUser && current && (process.platform === 'win32'
    ? tildeUser[1].toLowerCase() === current.toLowerCase()
    : tildeUser[1] === current)) {
    return homedir() + input.slice(tildeUser[0].length);
  }
  return input;
}

/** 解析已存在的上级目录，保留尚未创建的路径段。 */
export function realHostPath(target: string): string {
  let current = target;
  for (;;) {
    try {
      return resolve(realpathSync.native(current), relative(current, target));
    } catch (error) {
      const parent = dirname(current);
      if (parent === current || !['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      current = parent;
    }
  }
}

const extraRuntimeDirs = new Set<string>();

/** 注册额外的运行时受保护目录（例如 Electron 的 userData 目录）。 */
export function registerProtectedRuntimeDir(dir: string) {
  if (dir && dir.trim()) extraRuntimeDirs.add(resolve(dir));
}

export function hostPathProtection(target: string, protectedHome: string, worktreeRoot?: string): 'runtime' | 'credential' | undefined {
  const runtime = [protectedHome, join(homedir(), '.creaone'), ...extraRuntimeDirs];
  const credentials = [
    ...['.ssh', '.aws', '.kube', '.gnupg'].map(name => join(homedir(), name)),
    join(homedir(), '.docker', 'config.json'),
    join(homedir(), '.npmrc'),
    join(homedir(), '.netrc'),
    join(homedir(), '.git-credentials'),
  ];
  if (process.platform === 'win32') {
    credentials.push(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'config'));
  } else {
    credentials.push('/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/sudoers.d');
  }
  const canonical = (path: string) => {
    try { return realHostPath(path); } catch { return path; }
  };
  const real = canonical(target);
  const matches = (paths: string[]) => paths.some(path => within(path, target) || within(path, real) || within(canonical(path), real));
  if (matches(credentials)) return 'credential';
  if (matches(runtime)) {
    const pool = join(protectedHome, 'worktrees');
    const inWorktree = worktreeRoot && within(pool, worktreeRoot) && within(worktreeRoot, target) &&
      within(worktreeRoot, real) && !relative(worktreeRoot, real).split(sep).some(part => /^\.git$/iu.test(part));
    if (!inWorktree) return 'runtime';
  }
}

export function resolveHostPath(root: string | null, input: string, {
  allowMissing = false, allowOutside = false, protectedHome = dataHome(), rejectLinks = false, worktreeRoot,
}: { allowMissing?: boolean; allowOutside?: boolean; protectedHome?: string; rejectLinks?: boolean; worktreeRoot?: string } = {}) {
  const denied = () => new ApiError(40301, '目标路径未授权或受安全护栏保护');
  if ((root === null ? !allowOutside : !root) || !input || input.includes('\0')) throw denied();
  const expanded = expandHostPath(input);
  const target = resolve(root ?? homedir(), expanded);
  if (hostPathProtection(target, protectedHome, worktreeRoot)) throw denied();
  const workspaceHome = root && worktreeRoot && within(worktreeRoot, root) ? undefined : protectedHome;
  if (root && (!allowOutside || within(root, target))) {
    return { target: workspacePath(root, expanded, allowMissing, workspaceHome), outsideWorkspace: false };
  }
  // 验证原始路径段，并检查现存目标及上级目录的真实路径。
  if ((process.platform !== 'win32' && expanded.includes('\\')) ||
      (process.platform === 'win32' && (/^[A-Za-z]:(?![\\/])/u.test(expanded) || /^[\\/]{2}[?.][\\/]/u.test(expanded) ||
        expanded.slice(parse(expanded).root.length).split(/[\\/]/u).some(part => part && part !== '.' && part !== '..' && !isPortablePathSegment(part))))) {
    throw denied();
  }
  let info;
  let canonical: string;
  try {
    // 系统配置的用户主目录可指向联接点，其下的路径段仍按原有规则拒绝链接。
    const home = homedir();
    const absolute = root === null && within(home, target) ? resolve(hostHomeDirectory(), relative(home, target)) : target;
    canonical = realHostPath(absolute);
    if (hostPathProtection(canonical, protectedHome, worktreeRoot) || (rejectLinks && relative(absolute, canonical) !== '')) throw denied();
    if (rejectLinks && fileInfo(absolute)?.isSymbolicLink()) throw denied();
    info = fileInfo(canonical);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') throw new ApiError(40401, '目标路径的上级目录不存在');
    throw denied();
  }
  if (!info && !allowMissing) throw new ApiError(40401, '目标文件或目录不存在');
  if (info && (!info.isDirectory() && (!info.isFile() || info.nlink > 1))) throw denied();
  if (root && within(root, canonical)) return { target: workspacePath(root, canonical, allowMissing, workspaceHome), outsideWorkspace: false };
  return { target: canonical, outsideWorkspace: true };
}

export function sessionFileTarget(rootPath: string | null, home: string, sessionId: string, input: string) {
  const denied = () => new ApiError(40301, '只能访问当前工作空间或本会话导出目录中的文件');
  if (!isPortablePathSegment(sessionId) || sessionId.length > 128 || !input || input.length > 4096) throw denied();
  const path = input.replaceAll('\\', '/');
  if (path.startsWith('//') || /[\x00-\x1f]/u.test(path) || path.split('/').includes('..') ||
      (process.platform === 'win32' ? path.replace(/^[A-Za-z]:\//u, '') : path).includes(':')) throw denied();
  if (!rootPath) {
    // 个人会话的导出目录也可能被整个移走，从仍在的应用目录校验每一级。
    const folder = join(home, 'exports', sessionId);
    const target = workspacePath(home, isAbsolute(path) ? path : join(folder, path), true);
    if (!within(folder, target)) throw denied();
    return target;
  }
  const target = workspacePath(rootPath, path, true, home);
  if (hostPathProtection(target, home)) throw denied();
  return target;
}

export function resolveSessionFile(rootPath: string | null, home: string, sessionId: string, input: string) {
  const target = sessionFileTarget(rootPath, home, sessionId, input);
  const stat = fileInfo(target);
  if (!stat?.isFile()) throw new ApiError(40401, '文件不存在或已移动');
  return { target, stat };
}
