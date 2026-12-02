import { readdirSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { fileInfo, within, workspacePath } from '../platform/paths.ts';
import { findExecutable, runProcess, runWindowsScript } from '../platform/process.ts';
import { ApiError } from '../shared/errors.ts';
import type { Risk } from '../shared/contract.ts';
import { readFileState } from '../storage/snapshots.ts';
import type { FileTools } from './fs-tools.ts';

const readOnly = new Set(['git status', 'git diff', 'git log', 'ls', 'dir', 'pwd', 'node -v', 'npm -v']);
const gitArgs = new Map([
  ['git status', ['status', '--untracked-files=no', '--ignore-submodules=all']],
  ['git diff', ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all']],
  ['git log', ['log', '-20', '--oneline']],
  ['git show', ['show', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all']],
]);

export const shellInput = z.object({
  command: z.string().trim().min(1).max(4096),
  timeoutMs: z.number().int().min(100).max(120_000).optional(),
});

export function shellRisk(command: string): Risk {
  return readOnly.has(command.trim()) ? 'L1' : 'L3';
}

/** 只运行实现过的命令，审批不会解除工作空间边界。 */
export async function runShell(
  { command, timeoutMs = 15_000 }: z.infer<typeof shellInput>,
  root: string, protectedHome: string, files: FileTools, signal: AbortSignal,
) {
  signal.throwIfAborted();
  workspacePath(root, '.', false, protectedHome);
  const format = (stdout: string, truncated = false) => ({ exitCode: 0, stdout, stderr: '', timedOut: false, truncated });
  if (command === 'pwd') return format(root + '\n');
  if (command === 'ls' || command === 'dir') {
    const { entries, truncated } = files.list({ limit: 300 });
    return format(entries.map(entry => entry.name).join('\n'), truncated);
  }
  if (command === 'node -v') {
    if (process.platform === 'win32') return runWindowsScript('[Console]::WriteLine(' + "'" + process.version + "')", root, signal, timeoutMs);
    return format(process.version + '\n');
  }
  if (command === 'npm -v') {
    const env = shellEnvironment(root);
    if (process.platform === 'win32') return runWindowsScript('npm.cmd --global --version; exit $LASTEXITCODE', root, signal, timeoutMs, env);
    return runProcess(findExecutable('npm', root, env), ['--global', '--version'], root, signal, timeoutMs, env);
  }

  const args = gitArgs.get(command);
  if (args) {
    if (within(root, protectedHome)) throw new ApiError(40301, '当前工作空间包含运行时数据，不能调用 Git');
    checkGitRepository(root, protectedHome);
    const env = shellEnvironment(root);
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_DIR: join(root, '.git'), GIT_WORK_TREE: root,
    });
    return runProcess(findExecutable(process.platform === 'win32' ? 'git.exe' : 'git', root, env),
      ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false',
      '-c', 'core.untrackedCache=false', '-c', 'color.ui=false', ...args], root, signal, timeoutMs, env);
  }

  const read = /^(?:cat|type) (?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|<>]+))$/u.exec(command);
  if (read) {
    const result = files.read({ path: read[1] ?? read[2] ?? read[3] });
    return format(result.content, result.truncated);
  }
  throw new ApiError(40301, '该命令超出受控终端支持范围');
}

function shellEnvironment(root: string): NodeJS.ProcessEnv {
  // 排除工作空间内的可执行文件目录和可能改变命令行为的 Git、npm、Node 环境变量。
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(systemroot|windir|comspec|temp|tmp|lang|lc_ctype)$/iu.test(key)) env[key] = value;
  }
  const path = process.env.PATH ?? '';
  env.PATH = path.split(delimiter).filter(part => isAbsolute(part) && !within(root, part)).join(delimiter);
  env.NPM_CONFIG_USERCONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.NPM_CONFIG_GLOBALCONFIG = env.NPM_CONFIG_USERCONFIG;
  return env;
}

function checkGitRepository(root: string, protectedHome: string) {
  const denied = () => new ApiError(40301, '仅支持元数据完整位于工作空间内的普通 Git 仓库');
  const git = workspacePath(root, '.git', false, protectedHome);
  if (!fileInfo(git)?.isDirectory()) throw denied();
  const pending = [git];
  let scanned = 0;
  while (pending.length) {
    for (const entry of readdirSync(pending.pop()!, { withFileTypes: true })) {
      const file = join(entry.parentPath, entry.name);
      if (++scanned > 30_000 || ['alternates', 'http-alternates', 'commondir', 'config.worktree'].includes(entry.name)) throw denied();
      workspacePath(root, file, false, protectedHome);
      if (entry.isDirectory()) pending.push(file);
    }
  }
  const config = readFileState(workspacePath(root, '.git/config', false, protectedHome))?.bytes.toString('utf8') ?? '';
  const allowed = /^(?:\[(?:core|user|remote|branch)(?: "[^"\\]+")?\]|\[(?:init)\]|\s*[A-Za-z][A-Za-z0-9-]*\s*=[^\r\n]*|[ \t]*(?:[#;].*)?)$/iu;
  if (config.split(/\r?\n/u).some(line => !allowed.test(line) || /\\\s*$/u.test(line) ||
      /^\s*(?:worktree|attributesfile|hookspath|excludesfile|sshcommand|fsmonitor|promisor|partialclonefilter)\s*=/iu.test(line))) {
    throw denied();
  }
}
