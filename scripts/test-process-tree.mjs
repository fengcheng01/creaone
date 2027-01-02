import { spawnSync } from 'node:child_process';

const defaultPollMs = 200;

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

function processSnapshot() {
  if (process.platform === 'win32') {
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine," +
        "@{Name='START';Expression={$_.CreationDate.ToUniversalTime().ToString('o')}} |",
      'ConvertTo-Json -Compress',
    ].join(' ');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.status !== 0 || !result.stdout.trim()) return null;
    try {
      const parsed = JSON.parse(result.stdout);
      return (Array.isArray(parsed) ? parsed : [parsed]).map(normalizeProcess);
    } catch {
      return null;
    }
  }
  const result = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,etime=,lstart=,command='], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.status !== 0) return null;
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

function ownerProcessIds(ownerToken) {
  if (!ownerToken || process.platform === 'win32') return new Set();
  const marker = `CREAONE_TEST_PROCESS_OWNER=${ownerToken}`;
  const script = [
    'IFS= read -r marker;',
    'ps eww -axo pid=,command=',
    '| grep -F -- "$marker"',
    "| awk '{print $1}'",
    '|| true',
  ].join(' ');
  const result = spawnSync('sh', ['-c', script], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
    input: `${marker}\n`,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.status !== 0) return new Set();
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
    const snapshot = snapshotFn();
    if (!snapshot) {
      if (Date.now() >= deadline) return { alive: [...tracked.values()], unreadable: true };
    } else {
      const alive = liveRecords(snapshot, tracked);
      if (!alive.length) return { alive: [], unreadable: false };
      if (Date.now() >= deadline) return { alive, unreadable: false };
    }
    await wait(50);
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

  const currentRoot = snapshot => snapshot.find(record => record.pid === rootPid);
  const refresh = ({ scanOwner = false } = {}) => {
    const snapshot = processSnapshot();
    if (!snapshot) return null;
    const ownedPids = scanOwner ? ownerProcessIds(ownerToken) : new Set();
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

  const startTimer = () => {
    refresh();
    timer = setInterval(refresh, pollMs);
    timer.unref?.();
  };

  const terminate = () => {
    if (termination) return termination;
    termination = (async () => {
      try {
        const initial = refresh({ scanOwner: true });
        if (!initial) throw new Error(`无法读取测试进程树：pid=${rootPid}`);
        const live = liveRecords(initial, tracked);
        if (!live.length) return;

        const taskkill = (pid, tree = false) => spawnSync('taskkill.exe', [
          '/PID', String(pid), ...(tree ? ['/T'] : []), '/F',
        ], {
          encoding: 'utf8',
          timeout: 10_000,
          windowsHide: true,
        });
        const reapLateOwnedProcesses = async () => {
          for (let attempt = 0; attempt < 3; attempt++) {
            const snapshot = refresh({ scanOwner: true });
            if (!snapshot) throw new Error(`无法读取测试进程树：pid=${rootPid}`);
            const late = liveRecords(snapshot, tracked);
            if (!late.length) return;

            if (process.platform === 'win32') {
              if (late.some(record => record.pid === rootPid)) taskkill(rootPid, true);
              for (const record of late) {
                if (record.pid !== rootPid) taskkill(record.pid);
              }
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
              const current = refresh({ scanOwner: true });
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
          if (live.some(record => record.pid === rootPid)) taskkill(rootPid, true);
          for (const record of live) {
            if (record.pid !== rootPid) taskkill(record.pid);
          }
          const result = await waitForTrackedExit(processSnapshot, tracked, 2_000);
          if (result.alive.length || result.unreadable) {
            const survivors = result.alive.map(record => record.pid).join(',') || String(rootPid);
            throw new Error(`测试进程树未退出：pid=${survivors}`);
          }
          await reapLateOwnedProcesses();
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
          const snapshot = refresh();
          if (!snapshot) throw new Error(`无法读取测试进程树：pid=${rootPid}`);
          stop(relatedProcesses(snapshot, liveRecords(snapshot, tracked), processGroups));
          stableRounds = stopped.size === before ? stableRounds + 1 : 0;
          await wait(20);
        }

        for (const record of stopped.values()) signalProcess(record.pid, 'SIGTERM');
        for (const record of stopped.values()) signalProcess(record.pid, 'SIGCONT');
        let result = await waitForTrackedExit(processSnapshot, stopped, 1_000);
        if (result.alive.length) {
          refresh();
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
