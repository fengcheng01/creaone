import { spawn } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';

// Windows 每次快照都要启动 PowerShell；并发全量测试时高频扫描会挤占被测进程的 CPU。
// POSIX 的 ps 成本较低，Windows 保留首次立即扫描，之后降低轮询频率。
const defaultPollMs = process.platform === 'win32' ? 2_000 : 200;
const processSnapshotTimeoutMs = 5_000;
const maxProcessSnapshotBytes = 8 * 1024 * 1024;

export const WINDOWS_PROCESS_SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "Get-CimInstance -ClassName Win32_Process " +
    "-Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate | " +
    "Select-Object ProcessId,ParentProcessId,Name,CommandLine," +
    "@{Name='START';Expression={ if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' } }} | " +
    "ConvertTo-Json -Compress",
].join('; ');

export const WINDOWS_PROCESS_TERMINATION_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class CreaOneVerifiedProcess {",
  "  private const uint PROCESS_TERMINATE = 0x0001;",
  "  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;",
  "  private const uint SYNCHRONIZE = 0x00100000;",
  "  private const uint WAIT_OBJECT_0 = 0;",
  "  private const uint WAIT_TIMEOUT = 258;",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  private struct FileTime { public uint Low; public uint High; }",
  "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
  "  private static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);",
  "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
  "  [return: MarshalAs(UnmanagedType.Bool)]",
  "  private static extern bool GetProcessTimes(IntPtr handle, out FileTime creation,",
  "    out FileTime exit, out FileTime kernel, out FileTime user);",
  "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
  "  [return: MarshalAs(UnmanagedType.Bool)]",
  "  private static extern bool TerminateProcess(IntPtr handle, uint exitCode);",
  "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
  "  private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);",
  "  [DllImport(\"kernel32.dll\", SetLastError = true)]",
  "  [return: MarshalAs(UnmanagedType.Bool)]",
  "  private static extern bool CloseHandle(IntPtr handle);",
  "  public static string TerminateIfMatched(int processId, long expectedStartTime, int waitMilliseconds) {",
  "    IntPtr handle = OpenProcess(",
  "      PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, false, processId);",
  "    if (handle == IntPtr.Zero) return \"error:OpenProcess:\" + Marshal.GetLastWin32Error();",
  "    try {",
  "      FileTime creation;",
  "      FileTime exit;",
  "      FileTime kernel;",
  "      FileTime user;",
  "      if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user))",
  "        return \"error:GetProcessTimes:\" + Marshal.GetLastWin32Error();",
  "      long actualStartTime = ((long)creation.High << 32) | creation.Low;",
  "      if (actualStartTime != expectedStartTime) return \"identity-mismatch\";",
  "      uint initialWait = WaitForSingleObject(handle, 0);",
  "      if (initialWait == WAIT_OBJECT_0) return \"terminated\";",
  "      if (initialWait == 0xffffffff)",
  "        return \"error:WaitForSingleObject:\" + Marshal.GetLastWin32Error();",
  "      if (!TerminateProcess(handle, 1))",
  "        return \"error:TerminateProcess:\" + Marshal.GetLastWin32Error();",
  "      uint waitResult = WaitForSingleObject(handle, (uint)waitMilliseconds);",
  "      if (waitResult == WAIT_OBJECT_0) return \"terminated\";",
  "      if (waitResult == WAIT_TIMEOUT) return \"termination-pending\";",
  "      return \"error:WaitForSingleObject:\" + Marshal.GetLastWin32Error();",
  "    } finally {",
  "      CloseHandle(handle);",
  "    }",
  "  }",
  "}",
  "'@",
  "$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json",
  "$results = @()",
  "foreach ($target in $payload.targets) {",
  "try {",
  "$expectedOffset = [DateTimeOffset]::Parse([string]$target.startTime)",
  "$expectedFileTime = $expectedOffset.UtcDateTime.ToFileTimeUtc()",
  "$outcome = [CreaOneVerifiedProcess]::TerminateIfMatched(" +
    "[int]$target.pid, [long]$expectedFileTime, 2000)",
  "if ($outcome.StartsWith('error:')) {",
  "$results += [pscustomobject]@{pid=[int]$target.pid;outcome='error';" +
    "message=$outcome.Substring(6)}",
  "} else {",
  "$results += [pscustomobject]@{pid=[int]$target.pid;outcome=$outcome}",
  "}",
  "} catch {",
  "$results += [pscustomobject]@{pid=[int]$target.pid;outcome='error';message=$_.Exception.Message}",
  "}",
  "}",
  "foreach ($result in $results) {[Console]::Out.WriteLine(($result | ConvertTo-Json -Compress))}",
].join('\n');

function wait(milliseconds) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds));
}

function normalizeProcess(record) {
  return {
    pid: Number(record.PID ?? record.pid ?? record.ProcessId),
    parentPid: Number(record.PPID ?? record.ppid ?? record.ParentProcessId),
    processGroupId: Number(record.PGID ?? record.pgid ?? 0),
    state: String(record.STAT ?? record.stat ?? ''),
    elapsed: String(record.ELAPSED ?? record.etime ?? ''),
    startTime: String(record.START ?? record.start ?? record.CreationDate ?? '').replace(/\s+/gu, ' ').trim(),
    command: String(record.COMMAND ?? record.CommandLine ?? record.command ?? record.Name ?? ''),
  };
}

export function runProcessCommand(command, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? processSnapshotTimeoutMs;
  const maxBytes = options.maxBytes ?? maxProcessSnapshotBytes;
  const input = options.input;
  return new Promise(resolveResult => {
    const child = spawn(command, args, {
      env: options.env ?? process.env,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveResult(result);
    };
    const append = (current, chunk) => {
      if (current.length + chunk.length > maxBytes) {
        child.kill();
        finish(null);
        return current;
      }
      return current + chunk;
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      if (!settled) stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', chunk => {
      if (!settled) stderr = append(stderr, chunk);
    });
    child.once('error', () => finish(null));
    child.once('close', (status, signal) => finish({
      status: status ?? (signal ? null : 1),
      signal: signal ?? null,
      stdout,
      stderr,
    }));
    timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, timeoutMs);
    if (input !== undefined) child.stdin?.end(input);
  });
}

async function processSnapshot() {
  if (process.platform === 'win32') {
    const result = await runProcessCommand(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SNAPSHOT_SCRIPT],
    );
    if (!result || result.status !== 0 || !result.stdout.trim()) return null;
    try {
      const parsed = JSON.parse(result.stdout);
      return (Array.isArray(parsed) ? parsed : [parsed]).map(normalizeProcess);
    } catch {
      return null;
    }
  }
  const result = await runProcessCommand('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,etime=,lstart=,command='], {
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (!result || result.status !== 0) return null;
  return result.stdout.split(/\r?\n/u).flatMap(line => {
    const match = line.match(
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/u,
    );
    return match ? [normalizeProcess({
      pid: match[1],
      ppid: match[2],
      pgid: match[3],
      stat: match[4],
      etime: match[5],
      start: match[6],
      command: match[7],
    })] : [];
  });
}

async function ownerProcessIds(ownerToken) {
  if (!ownerToken || process.platform === 'win32') return new Set();
  const marker = `CREAONE_TEST_PROCESS_OWNER=${ownerToken}`;
  if (process.platform === 'linux') {
    const pids = (await readdir('/proc', { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && /^\d+$/u.test(entry.name))
      .map(entry => Number(entry.name));
    const owned = new Set();
    // /proc 的 environ 是进程自身仍持有的原始环境，不受父进程退出、进程树断开或
    // ps 输出格式影响。分批异步读取，既准确又不会用同步扫描阻塞测试事件循环。
    for (let index = 0; index < pids.length; index += 64) {
      await Promise.all(pids.slice(index, index + 64).map(async pid => {
        try {
          const environment = await readFile(`/proc/${pid}/environ`, 'utf8');
          if (environment.split('\0').includes(marker)) owned.add(pid);
        } catch {
          // 进程可能在扫描期间退出；其余权限或短生命周期进程不构成本次测试归属。
        }
      }));
    }
    return owned;
  }
  const script = [
    'IFS= read -r marker;',
    'ps eww -axo pid=,command=',
    '| grep -F -- "$marker"',
    "| awk '{print $1}'",
    '|| true',
  ].join(' ');
  const result = await runProcessCommand('sh', ['-c', script], {
    input: `${marker}\n`,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (!result || result.status !== 0) return new Set();
  return new Set(result.stdout.split(/\r?\n/u).flatMap(line => {
    const match = line.match(/^\s*(\d+)\b/u);
    return match ? [Number(match[1])] : [];
  }));
}

function sameProcess(expected, current) {
  if (!expected || !current || expected.pid !== current.pid) return false;
  if (expected.startTime || current.startTime) return expected.startTime === current.startTime;
  return expected.command === current.command;
}

function processIsAlive(record) {
  return Boolean(record && !record.state.startsWith('Z'));
}

function signalProcess(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }
}

function liveRecords(snapshot, tracked) {
  const current = new Map(snapshot.map(record => [record.pid, record]));
  return [...tracked.values()]
    .flatMap(expected => {
      const record = current.get(expected.pid);
      return sameProcess(expected, record) && processIsAlive(record) ? [record] : [];
    });
}

function processIdentityKey(record) {
  return `${record.pid}:${record.startTime}`;
}

export function selectWindowsTerminationTargets(snapshot, tracked) {
  return liveRecords(snapshot, tracked);
}

function relatedProcesses(snapshot, roots, processGroups) {
  const selected = new Set(roots.map(record => record.pid));
  const activeGroups = new Set(roots
    .map(record => record.processGroupId)
    .filter(groupId => processGroups.has(groupId)));
  let changed = true;
  while (changed) {
    changed = false;
    for (const record of snapshot) {
      if (selected.has(record.pid)) continue;
      if (selected.has(record.parentPid) || activeGroups.has(record.processGroupId)) {
        selected.add(record.pid);
        if (processGroups.has(record.processGroupId)) activeGroups.add(record.processGroupId);
        changed = true;
      }
    }
  }
  return snapshot.filter(record => selected.has(record.pid));
}

async function waitForTrackedExit(snapshotFn, tracked, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const snapshot = await snapshotFn();
    if (!snapshot) {
      if (Date.now() >= deadline) return { alive: [...tracked.values()], unreadable: true };
    } else {
      const alive = liveRecords(snapshot, tracked);
      if (!alive.length) return { alive: [], unreadable: false };
      if (Date.now() >= deadline) return { alive, unreadable: false };
    }
    await wait(process.platform === 'win32' ? 200 : 50);
  }
}

/**
 * 从测试命令启动开始记录它创建的所有进程。记录同时保存 PID 和启动时间，
 * 因此主进程先退出后仍能找到被重新托管的子进程，也不会误杀复用同一 PID 的其他进程。
 */
export function trackProcessTree(rootPid, options = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    throw new Error(`无效的测试进程 PID：${String(rootPid)}`);
  }
  const pollMs = Number.isInteger(options.pollMs) && options.pollMs > 0
    ? options.pollMs
    : defaultPollMs;
  const ownerToken = typeof options.ownerToken === 'string' && options.ownerToken
    ? options.ownerToken
    : null;
  const tracked = new Map();
  const processGroups = new Set();
  let rootIdentity = null;
  let termination = null;
  let timer = null;
  let pollInFlight = false;
  let refreshChain = Promise.resolve();

  const currentRoot = snapshot => snapshot.find(record => record.pid === rootPid);
  const refreshOnce = async ({ scanOwner = false } = {}) => {
    const [snapshot, ownedPids] = await Promise.all([
      processSnapshot(),
      scanOwner ? ownerProcessIds(ownerToken) : Promise.resolve(new Set()),
    ]);
    if (!snapshot) return null;
    if (!rootIdentity) {
      const root = currentRoot(snapshot);
      if (root) {
        rootIdentity = root;
        tracked.set(root.pid, root);
        if (root.processGroupId === root.pid) processGroups.add(root.processGroupId);
      }
    }
    const roots = [];
    const currentRootRecord = currentRoot(snapshot);
    if (rootIdentity) {
      if (sameProcess(rootIdentity, currentRootRecord) && processIsAlive(currentRootRecord)) {
        roots.push(currentRootRecord);
      } else if (!currentRootRecord) {
        roots.push(...snapshot.filter(record =>
          record.parentPid === rootPid && processIsAlive(record)));
      }
    } else if (!currentRootRecord) {
      // Windows 会在父进程退出后保留 ParentProcessId。若父进程在首次快照前已退出，
      // 仍要从这些直接子进程接续追踪，避免遗漏已经脱离原父子树的测试子进程。
      roots.push(...snapshot.filter(record =>
        record.parentPid === rootPid && processIsAlive(record)));
    }
    for (const expected of tracked.values()) {
      if (expected.pid === rootPid) continue;
      const current = snapshot.find(record => record.pid === expected.pid);
      if (sameProcess(expected, current) && processIsAlive(current)) roots.push(current);
    }
    for (const record of snapshot) {
      if (ownedPids.has(record.pid) && processIsAlive(record)) roots.push(record);
    }
    for (const record of relatedProcesses(snapshot, roots, processGroups)) {
      if (!tracked.has(record.pid)) tracked.set(record.pid, record);
    }
    return snapshot;
  };
  const refresh = (options = {}) => {
    const next = refreshChain
      .catch(() => undefined)
      .then(() => refreshOnce(options));
    refreshChain = next.catch(() => undefined);
    return next;
  };

  const startTimer = () => {
    const poll = () => {
      if (pollInFlight || termination) return;
      pollInFlight = true;
      void refresh()
        .catch(() => undefined)
        .finally(() => {
          pollInFlight = false;
        });
    };
    // Windows 的 WMI 快照成本高；短测试退出时还会做一次权威终结扫描，
    // 因此后台轮询从首个完整间隔开始，不为每个短文件额外启动 PowerShell。
    if (process.platform !== 'win32') poll();
    timer = setInterval(poll, pollMs);
    timer.unref?.();
  };

  const terminate = () => {
    if (termination) return termination;
    termination = (async () => {
      try {
        const initial = await refresh({ scanOwner: true });
        if (!initial) throw new Error(`无法读取测试进程树：pid=${rootPid}`);
        const live = liveRecords(initial, tracked);
        if (!live.length) return;

        const terminationFailures = new Map();
        const terminateVerifiedHandles = async records => {
          const confirmed = new Set();
          const targets = records.map(record => ({
            pid: record.pid,
            startTime: record.startTime,
          }));
          const result = await runProcessCommand(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_TERMINATION_SCRIPT],
            { input: JSON.stringify({ targets }), timeoutMs: 10_000 },
          );
          if (!result || result.status !== 0) {
            terminationFailures.set(records.map(record => record.pid).join(','), {
              status: result?.status ?? null,
              signal: result?.signal ?? null,
              error: result?.stderr?.trim().slice(0, 500) || '命令超时或未返回结果',
            });
            return confirmed;
          }
          let outcomes;
          try {
            outcomes = result.stdout.split(/\r?\n/u)
              .filter(line => line.trim())
              .map(line => JSON.parse(line));
          } catch {
            terminationFailures.set(records.map(record => record.pid).join(','), {
              status: result.status,
              signal: result.signal,
              error: `无法解析终止结果：${result.stdout.trim().slice(0, 500)}`,
            });
            return confirmed;
          }
          for (const outcome of outcomes) {
            if (outcome.outcome !== 'terminated') {
              terminationFailures.set(String(outcome.pid), {
                status: result.status,
                signal: null,
                error: outcome.message || outcome.outcome,
              });
              continue;
            }
            for (const record of records) {
              if (record.pid === Number(outcome.pid)) confirmed.add(processIdentityKey(record));
            }
          }
          return confirmed;
        };
        const terminateWindowsTree = async () => {
          const confirmed = new Set();
          let pending = selectWindowsTerminationTargets(initial, tracked);
          for (let attempt = 0; attempt < 4; attempt++) {
            if (!pending.length) return;
            for (const key of await terminateVerifiedHandles(pending)) confirmed.add(key);
            await wait(50);
            const current = await refresh({ scanOwner: true });
            if (!current) throw new Error(`无法读取测试进程树：pid=${rootPid}`);
            pending = selectWindowsTerminationTargets(current, tracked)
              .filter(record => !confirmed.has(processIdentityKey(record)));
          }
          if (!pending.length) return;
          const survivors = pending.map(record => record.pid).join(',') || String(rootPid);
          const failures = [...terminationFailures.entries()]
            .map(([pid, failure]) =>
              `pid=${pid}:status=${failure.status ?? 'null'}/signal=${failure.signal ?? 'null'}:${failure.error}`)
            .join('; ');
          throw new Error(
            `测试进程树未退出：pid=${survivors}${failures ? `；终止诊断=${failures}` : ''}`,
          );
        };
        const reapLateOwnedProcesses = async () => {
          for (let attempt = 0; attempt < 3; attempt++) {
            const snapshot = await refresh({ scanOwner: true });
            if (!snapshot) throw new Error(`无法读取测试进程树：pid=${rootPid}`);
            const late = liveRecords(snapshot, tracked);
            if (!late.length) return;

            if (process.platform === 'win32') {
              await terminateVerifiedHandles(late);
              const result = await waitForTrackedExit(processSnapshot, tracked, 2_000);
              if (result.alive.length || result.unreadable) {
                const survivors = result.alive.map(record => record.pid).join(',')
                  || String(rootPid);
                throw new Error(`测试进程树未退出：pid=${survivors}`);
              }
              continue;
            }

            const lateStopped = new Map();
            const stopLate = records => {
              for (const record of records) {
                if (lateStopped.has(record.pid)) continue;
                lateStopped.set(record.pid, record);
                signalProcess(record.pid, 'SIGSTOP');
              }
            };
            const parentFirst = [...late].sort((left, right) =>
              left.parentPid === right.pid ? 1 : right.parentPid === left.pid ? -1 : 0);
            stopLate(parentFirst);
            let stableRounds = 0;
            while (stableRounds < 3) {
              const before = lateStopped.size;
              const current = await refresh({ scanOwner: true });
              if (!current) throw new Error(`无法读取测试进程树：pid=${rootPid}`);
              stopLate(relatedProcesses(
                current,
                liveRecords(current, tracked),
                processGroups,
              ));
              stableRounds = lateStopped.size === before ? stableRounds + 1 : 0;
              await wait(20);
            }

            for (const record of lateStopped.values()) signalProcess(record.pid, 'SIGKILL');
            const result = await waitForTrackedExit(processSnapshot, tracked, 2_000);
            if (result.alive.length || result.unreadable) {
              const survivors = result.alive.map(record => record.pid).join(',')
                || String(rootPid);
              throw new Error(`测试进程树未退出：pid=${survivors}`);
            }
          }
          throw new Error(`测试进程树仍有归属进程存活：pid=${rootPid}`);
        };

        if (process.platform === 'win32') {
          await terminateWindowsTree();
          return;
        }

        const stopped = new Map();
        const stop = records => {
          for (const record of records) {
            if (stopped.has(record.pid)) continue;
            stopped.set(record.pid, record);
            signalProcess(record.pid, 'SIGSTOP');
          }
        };
        const parentFirst = [...live].sort((left, right) =>
          left.parentPid === right.pid ? 1 : right.parentPid === left.pid ? -1 : 0);
        stop(parentFirst);
        let stableRounds = 0;
        while (stableRounds < 3) {
          const before = stopped.size;
          const snapshot = await refresh();
          if (!snapshot) throw new Error(`无法读取测试进程树：pid=${rootPid}`);
          stop(relatedProcesses(snapshot, liveRecords(snapshot, tracked), processGroups));
          stableRounds = stopped.size === before ? stableRounds + 1 : 0;
          await wait(20);
        }

        for (const record of stopped.values()) signalProcess(record.pid, 'SIGTERM');
        for (const record of stopped.values()) signalProcess(record.pid, 'SIGCONT');
        let result = await waitForTrackedExit(processSnapshot, stopped, 1_000);
        if (result.alive.length) {
          await refresh();
          for (const record of stopped.values()) signalProcess(record.pid, 'SIGKILL');
          result = await waitForTrackedExit(processSnapshot, stopped, 2_000);
        }
        if (result.alive.length || result.unreadable) {
          const survivors = result.alive.map(record => record.pid).join(',') || String(rootPid);
          throw new Error(`测试进程树未退出：pid=${survivors}`);
        }
        await reapLateOwnedProcesses();
      } finally {
        clearInterval(timer);
      }
    })();
    return termination;
  };

  startTimer();
  return {
    terminate,
    records: () => [...tracked.values()],
  };
}

export async function terminateProcessTree(pid) {
  if (!pid) return;
  await trackProcessTree(pid).terminate();
}
