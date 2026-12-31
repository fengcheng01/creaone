import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { access, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, extname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expandHostPath, within } from './paths.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;
const HEAD_BYTES = 8 * 1024;
const TAIL_BYTES = MAX_OUTPUT_BYTES - HEAD_BYTES;
const truncationMarker = Buffer.from('\n... [日志已截断，已保留首部与尾部] ...\n');
const windows = process.platform === 'win32';

export type AgentCliEnvironmentOptions = {
  platform?: NodeJS.Platform;
  home?: string;
  /** 解析命令时排除的工作区目录，避免从项目目录启动同名程序。 */
  excludedRoots?: readonly string[];
  /** 额外候选目录（仅补充已存在的绝对路径）。 */
  extraDirs?: readonly string[];
};

const npmPrefixTtlMs = 30_000;
const npmPrefixTimeoutMs = 1_500;
const agentNpmBinCache = new Map<string, { bin: string | null; expiresAt: number }>();
const npmPrefixRefresh = new Map<string, Promise<void>>();

function environmentPath(env: NodeJS.ProcessEnv) {
  return Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
}

function agentCliHome(env: NodeJS.ProcessEnv, options: AgentCliEnvironmentOptions) {
  return options.home ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? homedir();
}

function canonicalExistingDirectory(directory: string | null | undefined): string | null {
  if (!directory || !isAbsolute(directory)) return null;
  try {
    if (!statSync(directory).isDirectory()) return null;
    return realpathSync.native(directory);
  } catch {
    return null;
  }
}

/** 为单次异步文件探测附加限时保护，避免慢磁盘/休眠盘/网络盘长期挂起探测任务。 */
export function withFsTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('文件探测超时')), timeoutMs);
    timer.unref?.();
    work.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

async function canonicalExistingDirectoryAsync(
  directory: string | null | undefined,
  timeoutMs = 1_500,
): Promise<string | null> {
  if (!directory || !isAbsolute(directory)) return null;
  try {
    const info = await withFsTimeout(stat(directory), timeoutMs);
    if (!info.isDirectory()) return null;
    return await withFsTimeout(realpath(directory), timeoutMs);
  } catch {
    return null;
  }
}

/** 异步版本的 agentCliEnvironment：在 macOS 上通过异步限时 stat/realpath 补全常见目录。 */
export async function agentCliEnvironmentAsync(
  env: NodeJS.ProcessEnv = process.env,
  options: AgentCliEnvironmentOptions = {},
  timeoutMs = 1_500,
): Promise<NodeJS.ProcessEnv> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return env;
  const home = agentCliHome(env, options);
  const excluded: string[] = [];
  for (const value of (options.excludedRoots ?? []).filter(isAbsolute)) {
    const resolved = resolvePath(value);
    try {
      excluded.push(await withFsTimeout(realpath(resolved), timeoutMs));
    } catch {
      excluded.push(resolved);
    }
  }
  const directories: string[] = [];
  const seen = new Set<string>();
  const add = async (raw: string) => {
    const value = raw.replace(/^"|"$/gu, '').trim();
    if (!value || !isAbsolute(value)) return;
    const normalized = await canonicalExistingDirectoryAsync(resolvePath(value), timeoutMs);
    if (!normalized) return;
    if (excluded.some(root => within(root, normalized))) return;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    directories.push(normalized);
  };
  for (const entry of environmentPath(env).split(delimiter)) await add(entry);
  const npmBin = agentNpmBinCache.get(home)?.bin ?? null;
  const fallback = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    npmBin,
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    ...(options.extraDirs ?? []),
  ];
  for (const directory of fallback) await add(directory ?? '');
  return { ...env, PATH: directories.join(delimiter) };
}

const ISOLATED_BASE_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
  'TEMP', 'TMP', 'TMPDIR', 'LANG', 'APPDATA', 'LOCALAPPDATA', 'SHELL',
  'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'USER', 'LOGNAME',
  'HOMEDRIVE', 'HOMEPATH', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  // 代理与证书变量：确保企业网络/代理环境下子进程可用。
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
]);

export type IsolatedAgentEnvOptions = {
  /** 额外允许透传的环境变量名（大小写不敏感）。 */
  allowKeys?: readonly string[];
  /** 额外允许透传的环境变量前缀（大小写不敏感）。 */
  allowPrefixes?: readonly string[];
  /** 显式覆盖写入的键值对（不受白名单过滤影响）。 */
  overrides?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
};

/**
 * 构造隔离的 Agent 子进程环境：仅透传基础系统/代理/证书变量与显式允许键，
 * 在 Windows 下执行大小写不敏感去重合并，防止无关宿主密钥泄露给子进程。
 */
export function buildIsolatedAgentEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: IsolatedAgentEnvOptions = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const allowKeys = new Set((options.allowKeys ?? []).map(key => key.toUpperCase()));
  const allowPrefixes = (options.allowPrefixes ?? []).map(prefix => prefix.toUpperCase());
  const isAllowed = (key: string) => {
    const upper = key.toUpperCase();
    if (ISOLATED_BASE_ENV_KEYS.has(upper) || upper.startsWith('LC_')) return true;
    if (allowKeys.has(upper)) return true;
    return allowPrefixes.some(prefix => upper.startsWith(prefix));
  };
  const result: NodeJS.ProcessEnv = {};
  const windowsKeys = new Map<string, string>();
  const assign = (key: string, value: string | undefined) => {
    if (value === undefined) return;
    if (platform === 'win32') {
      const upper = key.toUpperCase();
      const prevKey = windowsKeys.get(upper);
      if (prevKey && prevKey !== key) delete result[prevKey];
      windowsKeys.set(upper, key);
    }
    result[key] = value;
  };
  for (const [key, value] of Object.entries(baseEnv)) {
    if (isAllowed(key)) assign(key, value);
  }
  for (const [key, value] of Object.entries(options.overrides ?? {})) {
    assign(key, value);
  }
  return result;
}

/**
 * 桌面端从 Finder / Dock 启动时拿不到登录 shell 的 PATH。仅用于 Agent 子进程环境：
 * 保留应用继承的 PATH，按优先级补充 macOS 常见且实际存在的绝对目录并去重。
 * 不修改 process.env，也不从工作区目录解析命令；其他平台原样返回。
 */
export function agentCliEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options: AgentCliEnvironmentOptions = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return env;
  const home = agentCliHome(env, options);
  const excluded = (options.excludedRoots ?? []).filter(isAbsolute).map((value) => {
    const resolved = resolvePath(value);
    try {
      return realpathSync.native(resolved);
    } catch {
      return resolved;
    }
  });
  const directories: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const value = raw.replace(/^"|"$/gu, '').trim();
    if (!value || !isAbsolute(value)) return;
    const normalized = canonicalExistingDirectory(resolvePath(value));
    if (!normalized) return;
    if (excluded.some(root => within(root, normalized))) return;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    directories.push(normalized);
  };
  for (const entry of environmentPath(env).split(delimiter)) add(entry);

  const npmBin = agentNpmBinCache.get(home)?.bin ?? null;
  const fallback = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    npmBin,
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    ...(options.extraDirs ?? []),
  ];
  for (const directory of fallback) add(directory ?? '');
  return { ...env, PATH: directories.join(delimiter) };
}

function parseMacNpmPrefix(stdout: string) {
  for (const raw of stdout.split(/\r?\n/u).reverse()) {
    const candidate = raw.trim().replace(/^"(.*)"$/u, '$1');
    if (candidate && isAbsolute(candidate)) return candidate;
  }
  return null;
}

async function discoverNpmPrefixBin(
  env: NodeJS.ProcessEnv,
  options: AgentCliEnvironmentOptions & { home: string },
) {
  const cached = agentNpmBinCache.get(options.home);
  if (cached && cached.expiresAt > Date.now()) return;
  const base = await agentCliEnvironmentAsync(env, options);
  const npm = await resolveCliExecutableAsync('npm', '', base, options);
  if (!npm) {
    agentNpmBinCache.set(options.home, { bin: null, expiresAt: Date.now() + npmPrefixTtlMs });
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), npmPrefixTimeoutMs);
  timer.unref();
  try {
    const result = await runProcess(npm, ['prefix', '-g'], options.home, controller.signal,
      npmPrefixTimeoutMs, base);
    const prefix = result.exitCode === 0 ? parseMacNpmPrefix(result.stdout) : null;
    const bin = await canonicalExistingDirectoryAsync(prefix ? join(prefix, 'bin') : null);
    agentNpmBinCache.set(options.home, {
      bin,
      expiresAt: Date.now() + npmPrefixTtlMs,
    });
  } catch {
    agentNpmBinCache.set(options.home, {
      bin: cached?.bin ?? null,
      expiresAt: Date.now() + npmPrefixTtlMs,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 限时读取 `npm prefix -g` 以支持非默认全局前缀。结果按 home 缓存并合并并发调用；
 * 不启动交互式 shell。非 macOS 不做任何事。
 */
export function refreshAgentCliEnvironment(
  options: AgentCliEnvironmentOptions & { env?: NodeJS.ProcessEnv; force?: boolean } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return Promise.resolve();
  const env = options.env ?? process.env;
  const home = agentCliHome(env, options);
  if (options.force) agentNpmBinCache.delete(home);
  const running = npmPrefixRefresh.get(home);
  if (running) return running;
  const pending = discoverNpmPrefixBin(env, { ...options, home })
    .finally(() => { if (npmPrefixRefresh.get(home) === pending) npmPrefixRefresh.delete(home); });
  npmPrefixRefresh.set(home, pending);
  return pending;
}

/** 安装器拿到 npm 实际前缀后立即登记，安装后的复检即可直接复用。 */
export function rememberAgentNpmPrefix(
  prefix: string,
  env: NodeJS.ProcessEnv = process.env,
  options: AgentCliEnvironmentOptions = {},
) {
  if ((options.platform ?? process.platform) !== 'darwin' || !isAbsolute(prefix)) return;
  const bin = canonicalExistingDirectory(join(prefix, 'bin'));
  if (!bin) return;
  agentNpmBinCache.set(agentCliHome(env, options), { bin, expiresAt: Date.now() + npmPrefixTtlMs });
}

const windowsTreeFallback = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class CreaOneProcessTree {
    private const uint SnapshotProcesses = 2;
    private const uint TerminateAndSynchronize = 0x00100001;
    private const int NoMoreFiles = 18;
    private const int InvalidParameter = 87;
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Entry {
        public uint Size, Usage, Pid;
        public IntPtr Heap;
        public uint Module, Threads, Parent;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Executable;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

    public static void Stop(uint root) {
        var children = new Dictionary<uint, List<uint>>();
        var snapshot = CreateToolhelp32Snapshot(SnapshotProcesses, 0);
        if (snapshot == new IntPtr(-1)) throw new Win32Exception();
        try {
            var entry = new Entry { Size = (uint)Marshal.SizeOf(typeof(Entry)) };
            if (!Process32FirstW(snapshot, ref entry)) throw new Win32Exception();
            do {
                if (!children.ContainsKey(entry.Parent)) children.Add(entry.Parent, new List<uint>());
                children[entry.Parent].Add(entry.Pid);
            } while (Process32NextW(snapshot, ref entry));
            if (Marshal.GetLastWin32Error() != NoMoreFiles) throw new Win32Exception();
        } finally { CloseHandle(snapshot); }

        var pending = new Queue<uint>();
        var seen = new HashSet<uint>();
        pending.Enqueue(root);
        while (pending.Count > 0) {
            uint pid = pending.Dequeue();
            if (!seen.Add(pid)) continue;
            var process = OpenProcess(TerminateAndSynchronize, false, pid);
            if (process != IntPtr.Zero) {
                try {
                    bool terminated = TerminateProcess(process, 1);
                    int error = terminated ? 0 : Marshal.GetLastWin32Error();
                    if (WaitForSingleObject(process, 2000) != 0) {
                        if (!terminated) throw new Win32Exception(error);
                        throw new TimeoutException();
                    }
                } finally { CloseHandle(process); }
            } else if (Marshal.GetLastWin32Error() != InvalidParameter) throw new Win32Exception();
            List<uint> descendants;
            if (children.TryGetValue(pid, out descendants)) foreach (uint child in descendants) pending.Enqueue(child);
        }
    }
}
'@
`;

function runTreeCleanup(executable: string, args: string[], timeoutMs = 5_000): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    const helper = spawn(executable, args, { stdio: 'ignore', windowsHide: true });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try { helper.kill('SIGKILL'); } catch { /* 清理超时强杀辅助进程。 */ }
      finish(false);
    }, timeoutMs);
    timer.unref();
    helper.once('error', () => finish(false));
    helper.once('close', code => finish(code === 0));
  });
}

export async function terminateTree(pid: number): Promise<void> {
  if (!windows) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    return;
  }
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  if (await runTreeCleanup(join(system, 'taskkill.exe'), ['/pid', String(pid), '/T', '/F'], 5_000)) return;
  // 受限运行环境可能拒绝 taskkill 的进程查询，改用本机 Toolhelp 快照。
  const script = `${windowsTreeFallback}\n[CreaOneProcessTree]::Stop(${pid})`;
  const powershell = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  if (!await runTreeCleanup(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], 8_000)) {
    throw new Error('无法清理子进程树');
  }
}

interface ProcessResult {
  stdout: string;
  stderr: string;
  combinedOutput?: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  truncated: boolean;
  treeTerminated: boolean | null;
}

interface OutputChunk {
  bytes: Buffer;
  target: Buffer[];
}

function headTailCapture() {
  const head: Buffer[] = [];
  const tail: (OutputChunk | undefined)[] = [];
  let headRemaining = HEAD_BYTES;
  let tailSize = 0;
  let first = 0;
  let truncated = false;
  return {
    collect(target: Buffer[], chunk: Buffer) {
      const headLength = Math.min(headRemaining, chunk.length);
      if (headLength) {
        const bytes = chunk.subarray(0, headLength);
        target.push(bytes);
        head.push(bytes);
      }
      headRemaining -= headLength;
      const bytes = chunk.subarray(headLength);
      if (!bytes.length) return;
      tail.push({ bytes, target });
      tailSize += bytes.length;
      while (tailSize > TAIL_BYTES) {
        const excess = tailSize - TAIL_BYTES;
        const oldest = tail[first]!;
        if (oldest.bytes.length > excess) {
          oldest.bytes = oldest.bytes.subarray(excess);
          tailSize -= excess;
        } else {
          tailSize -= oldest.bytes.length;
          tail[first++] = undefined;
        }
        truncated = true;
      }
      if (first > 1024 || first * 2 >= tail.length) {
        tail.splice(0, first);
        first = 0;
      }
    },
    finish() {
      if (truncated) {
        tail[first]!.target.push(truncationMarker);
        head.push(truncationMarker);
      }
      for (let i = first; i < tail.length; i++) {
        const { target, bytes } = tail[i]!;
        target.push(bytes);
        head.push(bytes);
      }
      return { truncated, combinedOutput: Buffer.concat(head).toString('utf8') };
    },
  };
}

/** 只在可信 PATH 项中查找可执行文件，避免从工作空间当前目录启动程序。 */
export function findExecutable(name: string, excludedRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  for (const directory of path.split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    try {
      const file = realpathSync.native(join(directory, name));
      if (!within(excludedRoot, file) && statSync(file).isFile()) return file;
    } catch {
      // 继续寻找 PATH 中的下一项。
    }
  }
  const error = new Error('未找到可用的终端程序') as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  throw error;
}

/**
 * 一个命令名在当前环境里的全部候选入口（PATH 目录 × 平台可执行后缀），不做存在性过滤。
 * 供探测在第一个入口是其它程序（如 OMP 占用 pi 名）时继续往后找官方入口。
 */
export function cliCandidateEntries(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  options: AgentCliEnvironmentOptions = {},
): string[] {
  const commandPath = expandHostPath(name);
  if (!commandPath || /[\\/]/u.test(commandPath)) return [];
  const path = environmentPath(agentCliEnvironment(env, options));
  const suffixes = windows && !/\.(?:exe|cmd|bat)$/iu.test(commandPath)
    ? [commandPath + '.exe', commandPath + '.cmd', commandPath + '.bat'] : [commandPath];
  return path.split(delimiter)
    .map(directory => directory.replace(/^"|"$/gu, ''))
    .filter(isAbsolute).flatMap(directory => suffixes.map(file => join(directory, file)));
}

export function resolveCliExecutable(
  name: string,
  configuredPath = '',
  env: NodeJS.ProcessEnv = process.env,
  options: AgentCliEnvironmentOptions = {},
): string | null {
  const commandPath = expandHostPath(name);
  const configured = expandHostPath(configuredPath) || (isAbsolute(commandPath) ? commandPath : '');
  if (!configured && /[\\/]/u.test(name)) return null;
  const candidates = configured ? [configured] : cliCandidateEntries(name, env, options);
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue;
    try {
      const file = realpathSync.native(candidate);
      if (windows && !/^(?:\.exe|\.cmd|\.bat)$/iu.test(extname(file))) continue;
      if (!statSync(file).isFile()) continue;
      accessSync(file, windows ? constants.F_OK : constants.X_OK);
      return file;
    } catch {
      // 继续查找下一个可执行文件。
    }
  }
  return null;
}

/** 异步枚举命令在 PATH 中的候选入口（不阻塞主进程）。 */
export async function cliCandidateEntriesAsync(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  options: AgentCliEnvironmentOptions = {},
  timeoutMs = 1_500,
): Promise<string[]> {
  const commandPath = expandHostPath(name);
  if (!commandPath || /[\\/]/u.test(commandPath)) return [];
  const resolvedEnv = await agentCliEnvironmentAsync(env, options, timeoutMs);
  const path = environmentPath(resolvedEnv);
  const suffixes = windows && !/\.(?:exe|cmd|bat)$/iu.test(commandPath)
    ? [commandPath + '.exe', commandPath + '.cmd', commandPath + '.bat'] : [commandPath];
  return path.split(delimiter)
    .map(directory => directory.replace(/^"|"$/gu, ''))
    .filter(isAbsolute).flatMap(directory => suffixes.map(file => join(directory, file)));
}

/** 异步限时解析 CLI 可执行文件，慢磁盘/网络盘超时时跳过该候选而不卡住事件循环。 */
export async function resolveCliExecutableAsync(
  name: string,
  configuredPath = '',
  env: NodeJS.ProcessEnv = process.env,
  options: AgentCliEnvironmentOptions = {},
  timeoutMs = 1_500,
): Promise<string | null> {
  const commandPath = expandHostPath(name);
  const configured = expandHostPath(configuredPath) || (isAbsolute(commandPath) ? commandPath : '');
  if (!configured && /[\\/]/u.test(name)) return null;
  const candidates = configured ? [configured] : await cliCandidateEntriesAsync(name, env, options, timeoutMs);
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue;
    try {
      const file = await withFsTimeout(realpath(candidate), timeoutMs);
      if (windows && !/^(?:\.exe|\.cmd|\.bat)$/iu.test(extname(file))) continue;
      const info = await withFsTimeout(stat(file), timeoutMs);
      if (!info.isFile()) continue;
      await withFsTimeout(access(file, windows ? constants.F_OK : constants.X_OK), timeoutMs);
      return file;
    } catch {
      // 超时或不可访问时跳过当前候选。
    }
  }
  return null;
}

export function isWindowsBatch(executable: string) {
  return windows && /\.(?:cmd|bat)$/iu.test(executable);
}

export function cliCommand(executable: string, args: string[]) {
  if (!isWindowsBatch(executable)) return { executable, args, windowsVerbatimArguments: false };
  // 批处理 shim 会再次解析 %*，用户对话需走 stdin。拒绝会改变批处理解析的引号和变量展开。
  const quote = (value: string) => {
    if (/["%!\r\n\0]/u.test(value)) throw new Error('批处理入口参数包含不安全字符，请配置原生可执行文件');
    return '"' + value.replace(/\\+$/u, suffix => suffix + suffix) + '"';
  };
  return {
    executable: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', '"' + [executable, ...args].map(quote).join(' ') + '"'],
    windowsVerbatimArguments: true,
  };
}

export function spawnCliProcess(executable: string, args: string[], options: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  excludedRoots?: readonly string[];
} = {}) {
  const command = cliCommand(executable, args);
  // Agent 适配器都走这里：补全后的 PATH 随子进程生效，不改动 Electron 自身的 process.env。
  const sourceEnv = options.env ?? process.env;
  const excludedRoots = [...(options.excludedRoots ?? [])];
  const cwd = options.cwd && isAbsolute(options.cwd) ? resolvePath(options.cwd) : null;
  const homePath = resolvePath(agentCliHome(sourceEnv, {}));
  const home = canonicalExistingDirectory(homePath) ?? homePath;
  if (cwd && cwd !== home && cwd !== resolvePath('/')) excludedRoots.push(cwd);
  const env = agentCliEnvironment(sourceEnv, { excludedRoots });
  const processOptions = {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
  };
  return spawn(command.executable, command.args, {
    ...processOptions, env, detached: !windows, windowsHide: true,
    windowsVerbatimArguments: command.windowsVerbatimArguments, stdio: 'pipe',
  });
}

/**
 * Windows 子进程树退出与目录句柄释放不是同一个内核事件。仅对 EPERM/EBUSY 做有界等待，
 * 到达上限仍失败则保留原错误，绝不把真实目录句柄泄漏重试成“清理成功”。
 */
export async function removePathWhenReleased(path: string, options: { attempts?: number; delayMs?: number } = {}) {
  const attempts = Math.max(1, Math.trunc(options.attempts ?? 30));
  const waitMs = Math.max(10, Math.trunc(options.delayMs ?? 100));
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(code || '') || attempt >= attempts) throw error;
      await delay(waitMs);
    }
  }
}

export function runProcess(
  executable: string, args: string[], cwd: string, signal: AbortSignal, timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
  options?: { outputPolicy?: 'head' | 'head_tail' },
): Promise<ProcessResult> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const command = cliCommand(executable, args);
    const child = spawn(command.executable, command.args, {
      cwd, env, detached: !windows, windowsHide: true, windowsVerbatimArguments: command.windowsVerbatimArguments,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const headTail = options?.outputPolicy === 'head_tail' ? headTailCapture() : undefined;
    let remaining = MAX_OUTPUT_BYTES;
    let truncated = false;
    let timedOut = false;
    let termination: Promise<void> | undefined;
    let treeTerminated: boolean | null = null;
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      if (headTail) return headTail.collect(chunks, chunk);
      const length = Math.min(remaining, chunk.length);
      if (length) chunks.push(chunk.subarray(0, length));
      remaining -= length;
      truncated ||= length < chunk.length;
    };
    const stop = () => {
      if (child.pid && !termination) {
        termination = terminateTree(child.pid).then(
          () => { treeTerminated = true; },
          () => {
            treeTerminated = false;
            child.kill('SIGKILL');
            child.stdout.destroy();
            child.stderr.destroy();
          },
        );
      }
    };
    const abort = () => stop();
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.once('error', error => {
      cleanup();
      reject(error);
    });
    child.once('close', async (exitCode, exitSignal) => {
      cleanup();
      await termination;
      if (signal.aborted) reject(signal.reason);
      else {
        const capture = headTail?.finish() ?? { truncated };
        resolve({
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          exitCode, signal: exitSignal, timedOut, treeTerminated, ...capture,
        });
      }
    });
  });
}

/** 初始化 UTF-8 后运行调用方已校验的 PowerShell 脚本。 */
export async function runWindowsScript(
  script: string, cwd: string, signal: AbortSignal, timeoutMs: number, env?: NodeJS.ProcessEnv,
) {
  const source = [
    '& "$env:SystemRoot\\System32\\chcp.com" 65001 | Out-Null',
    '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$OutputEncoding = [Console]::OutputEncoding',
    script,
  ].join('\n');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')];
  try {
    return await runProcess(findExecutable('pwsh.exe', cwd, env), args, cwd, signal, timeoutMs, env);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    let executable: string;
    try {
      executable = findExecutable('powershell.exe', cwd, env);
    } catch {
      executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      if (within(cwd, executable)) throw error;
    }
    return runProcess(executable, args, cwd, signal, timeoutMs, env);
  }
}
