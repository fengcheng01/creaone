import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import { expandHostPath, within } from './paths.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;
const HEAD_BYTES = 8 * 1024;
const TAIL_BYTES = MAX_OUTPUT_BYTES - HEAD_BYTES;
const truncationMarker = Buffer.from('\n... [日志已截断，已保留首部与尾部] ...\n');
const windows = process.platform === 'win32';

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

export function resolveCliExecutable(name: string, configuredPath = '', env: NodeJS.ProcessEnv = process.env): string | null {
  const commandPath = expandHostPath(name);
  const configured = expandHostPath(configuredPath) || (isAbsolute(commandPath) ? commandPath : '');
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  if (!configured && /[\\/]/u.test(name)) return null;
  const names = windows && !/\.(?:exe|cmd|bat)$/iu.test(name) ? [name + '.exe', name + '.cmd', name + '.bat'] : [name];
  const candidates = configured ? [configured] : path.split(delimiter)
    .map(directory => directory.replace(/^"|"$/gu, ''))
    .filter(isAbsolute).flatMap(directory => names.map(file => join(directory, file)));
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

export function isWindowsBatch(executable: string) {
  return windows && /\.(?:cmd|bat)$/iu.test(executable);
}

function cliCommand(executable: string, args: string[]) {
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

export function spawnCliProcess(executable: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const command = cliCommand(executable, args);
  return spawn(command.executable, command.args, {
    ...options, detached: !windows, windowsHide: true, windowsVerbatimArguments: command.windowsVerbatimArguments, stdio: 'pipe',
  });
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
    child.once('close', async exitCode => {
      cleanup();
      await termination;
      if (signal.aborted) reject(signal.reason);
      else {
        const capture = headTail?.finish() ?? { truncated };
        resolve({
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          exitCode, timedOut, treeTerminated, ...capture,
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
