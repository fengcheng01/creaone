import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createTestRunTempRoot, measureDirectory, removeTestRunTempRoot, testTempEnvironment,
} from './test-temp-root.mjs';

const defaultFileTimeoutMs = 180_000;
const defaultConcurrency = 4;
const defaultHeartbeatMs = 15_000;
const outputTailLimit = 64 * 1024;

function positiveInteger(value, name) {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`${name} 必须为正整数`);
  }
  return number;
}

function appendTail(current, chunk) {
  const next = current + String(chunk);
  return next.length > outputTailLimit ? next.slice(-outputTailLimit) : next;
}

function wait(milliseconds) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds));
}

function processStillRunning(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function normalizeProcess(record) {
  return {
    pid: Number(record.PID ?? record.pid ?? record.ProcessId),
    parentPid: Number(record.PPID ?? record.ppid ?? record.ParentProcessId),
    processGroupId: Number(record.PGID ?? record.pgid ?? 0),
    state: String(record.STAT ?? record.stat ?? ''),
    elapsed: String(record.ELAPSED ?? record.etime ?? ''),
    command: String(record.COMMAND ?? record.CommandLine ?? record.command ?? record.Name ?? ''),
  };
}

function processSnapshot() {
  if (process.platform === 'win32') {
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine |',
      'ConvertTo-Json -Compress',
    ].join(' ');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.status !== 0 || !result.stdout.trim()) return [];
    try {
      const parsed = JSON.parse(result.stdout);
      return (Array.isArray(parsed) ? parsed : [parsed]).map(normalizeProcess);
    } catch {
      return [];
    }
  }
  const result = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,etime=,command='], {
    encoding: 'utf8',
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) return [];
  return result.stdout.split(/\r?\n/u).flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/u);
    return match ? [normalizeProcess({
      pid: match[1],
      ppid: match[2],
      pgid: match[3],
      stat: match[4],
      etime: match[5],
      command: match[6],
    })] : [];
  });
}

function descendantsOf(rootPid, processGroupId = null) {
  if (!rootPid) return [];
  const all = processSnapshot();
  const selected = new Set([rootPid]);
  if (processGroupId) {
    for (const item of all) {
      if (item.processGroupId === processGroupId) selected.add(item.pid);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of all) {
      if (!selected.has(item.pid) && selected.has(item.parentPid)) {
        selected.add(item.pid);
        changed = true;
      }
    }
  }
  return all.filter(item => selected.has(item.pid));
}

function signalProcess(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error;
  }
}

async function waitForTrackedProcesses(records, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const snapshot = processSnapshot();
    const current = new Map(snapshot.map(record => [record.pid, record]));
    const alive = records.filter(record => {
      const latest = current.get(record.pid);
      if (latest) return !latest.state.startsWith('Z');
      return processStillRunning(record.pid);
    });
    if (!alive.length || Date.now() >= deadline) return alive;
    await wait(50);
  }
}

export async function terminateProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    const initial = descendantsOf(pid);
    if (processStillRunning(pid) && !initial.some(record => record.pid === pid)) {
      throw new Error(`无法读取测试进程树：pid=${pid}`);
    }
    if (!initial.length) return;
    spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    for (const record of initial) {
      if (record.pid === pid) continue;
      spawnSync('taskkill.exe', ['/PID', String(record.pid), '/F'], {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      });
    }
    const alive = await waitForTrackedProcesses(initial, 2_000);
    if (alive.length) {
      throw new Error(`测试进程树未退出：pid=${alive.map(record => record.pid).join(',')}`);
    }
    return;
  }

  const initial = descendantsOf(pid);
  if (processStillRunning(pid) && !initial.some(record => record.pid === pid)) {
    throw new Error(`无法读取测试进程树：pid=${pid}`);
  }
  if (!initial.length) return;

  const processGroupId = initial.find(record => record.pid === pid)?.processGroupId;
  const ownsProcessGroup = processGroupId === pid;
  const known = new Map();
  const stop = records => {
    for (const record of records) {
      if (known.has(record.pid)) continue;
      known.set(record.pid, record);
      signalProcess(record.pid, 'SIGSTOP');
    }
  };

  // 先停住根进程，再逐层冻结后代，避免收集期间继续派生并脱离父进程关系。
  stop(initial.filter(record => record.pid === pid));
  stop(initial);
  let stableRounds = 0;
  while (stableRounds < 3) {
    const before = known.size;
    stop(descendantsOf(pid, ownsProcessGroup ? pid : null));
    stableRounds = known.size === before ? stableRounds + 1 : 0;
    await wait(20);
  }

  const tracked = [...known.values()];
  for (const record of tracked) signalProcess(record.pid, 'SIGTERM');
  for (const record of tracked) signalProcess(record.pid, 'SIGCONT');

  let alive = await waitForTrackedProcesses(tracked, 1_000);
  if (alive.length) {
    for (const record of tracked) signalProcess(record.pid, 'SIGKILL');
    alive = await waitForTrackedProcesses(tracked, 2_000);
  }
  if (alive.length) {
    const survivors = alive.map(record => record.pid).join(',') || String(pid);
    throw new Error(`测试进程树未退出：pid=${survivors}`);
  }
}

function requestDiagnostic(child, timeoutMs = 1_500) {
  if (!child.connected) return Promise.resolve(null);
  const requestId = `${child.pid}-${Date.now()}`;
  return new Promise(resolvePromise => {
    const timer = setTimeout(() => {
      child.off('message', onMessage);
      resolvePromise(null);
    }, timeoutMs);
    const onMessage = message => {
      if (message?.type !== 'full-test-diagnostics' || message.requestId !== requestId) return;
      clearTimeout(timer);
      child.off('message', onMessage);
      resolvePromise(message.diagnostic || null);
    };
    child.on('message', onMessage);
    try {
      child.send({ type: 'diagnose', requestId });
    } catch {
      clearTimeout(timer);
      child.off('message', onMessage);
      resolvePromise(null);
    }
  });
}

export function discoverTestFiles(root) {
  return readdir(join(root, 'test'))
    .then(entries => entries
      .filter(name => name.endsWith('.test.mjs'))
      .sort((left, right) => left.localeCompare(right))
      .map(name => `test/${name}`));
}

async function runOneFile(file, options) {
  const {
    root,
    timeoutMs,
    preloadUrl,
    tempRoot,
    onStart,
  } = options;
  const startedAt = new Date();
  const started = performance.now();
  const childEnvironment = { ...process.env };
  delete childEnvironment.NODE_TEST_IPC;
  const child = spawn(process.execPath, ['--import', preloadUrl, resolve(root, file)], {
    cwd: root,
    env: testTempEnvironment(tempRoot, {
      ...childEnvironment,
      NODE_TEST_CONTEXT: 'creaone-full-tests',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    }),
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  onStart(file, child.pid);

  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let diagnostic = null;
  let processes = [];
  let finished = false;
  let settling = false;
  let terminationWork = null;
  let forceFinishTimer;

  child.stdout.on('data', chunk => { stdout = appendTail(stdout, chunk); });
  child.stderr.on('data', chunk => { stderr = appendTail(stderr, chunk); });

  return new Promise((resolvePromise, rejectPromise) => {
    const finish = async (exitCode, signal, spawnError) => {
      if (finished || settling) return;
      settling = true;
      try {
        await terminationWork;
      } catch (error) {
        finished = true;
        clearTimeout(timeoutTimer);
        clearTimeout(forceFinishTimer);
        rejectPromise(error);
        return;
      }
      finished = true;
      clearTimeout(timeoutTimer);
      clearTimeout(forceFinishTimer);
      const durationMs = Math.round(performance.now() - started);
      const status = timedOut
        ? 'timeout'
        : spawnError
          ? 'error'
          : exitCode === 0
            ? 'passed'
            : 'failed';
      const result = {
        file,
        status,
        exitCode,
        signal: signal || null,
        durationMs,
        startedAt: startedAt.toISOString(),
        completedAt: new Date().toISOString(),
        outputTail: [stdout, stderr].filter(Boolean).join('\n').slice(-outputTailLimit),
        diagnostic,
        processes,
      };
      if (status !== 'passed') {
        console.error(`\n[full-tests] ${status.toUpperCase()} ${file} after ${durationMs}ms`);
        if (result.outputTail) {
          console.error(`----- ${file} output tail -----`);
          console.error(result.outputTail);
          console.error(`----- end ${file} output tail -----`);
        }
        if (diagnostic) {
          console.error(`[full-tests] diagnostic ${file} ${JSON.stringify(diagnostic)}`);
        }
        if (processes.length) {
          console.error(`[full-tests] process tree ${file} ${JSON.stringify(processes)}`);
        }
      } else {
        console.log(`[full-tests] PASS ${file} ${durationMs}ms`);
      }
      resolvePromise(result);
    };

    const timeoutTimer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      processes = descendantsOf(child.pid).slice(0, 80);
      console.error(
        `[full-tests] TIMEOUT ${file} after ${timeoutMs}ms; pid=${child.pid}; collecting diagnostics`,
      );
      terminationWork = (async () => {
        diagnostic = await requestDiagnostic(child);
        await terminateProcessTree(child.pid);
      })();
      void terminationWork.then(() => {
        if (finished) return;
        forceFinishTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          void finish(null, 'SIGKILL');
        }, 5_000);
      }).catch(error => {
        if (settling || finished) return;
        finished = true;
        clearTimeout(timeoutTimer);
        clearTimeout(forceFinishTimer);
        rejectPromise(error);
      });
    }, timeoutMs);

    child.on('error', error => { void finish(null, null, error); });
    child.on('close', (exitCode, signal) => { void finish(exitCode, signal); });
  });
}

export async function runFullTests({
  root,
  files,
  timeoutMs = defaultFileTimeoutMs,
  concurrency = defaultConcurrency,
  heartbeatMs = defaultHeartbeatMs,
  reportPath,
  handleSignals = false,
  tempRoot: providedTempRoot,
}) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('没有发现可执行的全量测试文件');
  const normalizedRoot = resolve(root);
  const preloadUrl = pathToFileURL(resolve(normalizedRoot, 'scripts/full-test-diagnostic-preload.mjs')).href;
  const ownsTempRoot = !providedTempRoot;
  const tempRoot = providedTempRoot || createTestRunTempRoot();
  const active = new Map();
  const results = [];
  let nextIndex = 0;
  let completed = 0;
  let interruptedSignal = null;
  let interruptTermination = Promise.resolve();
  const startedAt = new Date();
  const started = performance.now();

  const heartbeat = setInterval(() => {
    const running = [...active].map(([file, info]) =>
      `${file}@${Math.round((performance.now() - info.started) / 1000)}s`);
    console.log(
      `[full-tests] heartbeat ${completed}/${files.length} active=${running.length}` +
      (running.length ? ` ${running.join(',')}` : ''),
    );
  }, heartbeatMs);

  const worker = async () => {
    while (!interruptedSignal && nextIndex < files.length) {
      const index = nextIndex++;
      const file = files[index];
      active.set(file, { started: performance.now(), pid: null });
      const result = await runOneFile(file, {
        root: normalizedRoot,
        timeoutMs,
        preloadUrl,
        tempRoot,
        onStart: (_file, pid) => {
          const current = active.get(file);
          if (current) current.pid = pid;
          console.log(`[full-tests] START ${file} pid=${pid}`);
        },
      });
      active.delete(file);
      results.push(result);
      completed += 1;
    }
  };

  const onInterrupt = signal => {
    if (interruptedSignal) return;
    interruptedSignal = signal;
    console.error(`[full-tests] ${signal}: terminating ${active.size} active test process trees`);
    interruptTermination = Promise.all([...active.values()]
      .map(item => item.pid)
      .filter(Boolean)
      .map(pid => terminateProcessTree(pid)));
  };
  const onSigint = () => onInterrupt('SIGINT');
  const onSigterm = () => onInterrupt('SIGTERM');
  if (handleSignals) {
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  }

  let tempStorage;
  let runError = null;
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, () => worker()));
  } catch (error) {
    runError = error;
  } finally {
    clearInterval(heartbeat);
    if (handleSignals) {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    }
  }
  try {
    await interruptTermination;
  } catch (error) {
    runError ??= error;
  }
  if (runError) throw runError;
  tempStorage = measureDirectory(tempRoot);
  if (ownsTempRoot) removeTestRunTempRoot(tempRoot);
  tempStorage = {
    ...tempStorage,
    cleaned: ownsTempRoot,
    remaining: measureDirectory(tempRoot),
  };

  const counts = {
    passed: results.filter(result => result.status === 'passed').length,
    failed: results.filter(result => result.status === 'failed').length,
    timeout: results.filter(result => result.status === 'timeout').length,
    error: results.filter(result => result.status === 'error').length,
  };
  const report = {
    schemaVersion: 1,
    kind: 'creaone-full-test-diagnostics',
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    status: counts.passed === files.length && !interruptedSignal ? 'passed' : 'failed',
    interruptedSignal,
    timeoutMs,
    concurrency,
    heartbeatMs,
    tempStorage,
    startedAt: startedAt.toISOString(),
    completedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - started),
    totals: {
      files: files.length,
      ...counts,
    },
    files: results.sort((left, right) => left.file.localeCompare(right.file)),
  };
  if (reportPath) {
    const output = resolve(reportPath);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  }
  console.log(
    `[full-tests] SUMMARY files=${files.length} passed=${counts.passed} failed=${counts.failed} ` +
    `timeout=${counts.timeout} error=${counts.error} duration=${report.durationMs}ms ` +
    `tempFiles=${tempStorage.files} tempBytes=${tempStorage.bytes} tempRemaining=${tempStorage.remaining.files}`,
  );
  return report;
}

function parseOptions(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

async function main() {
  const values = parseOptions(process.argv.slice(2));
  const root = resolve(values.root || process.cwd());
  const timeoutMs = positiveInteger(
    values['timeout-ms'] || process.env.CREAONE_TEST_FILE_TIMEOUT_MS || defaultFileTimeoutMs,
    '单文件超时',
  );
  const concurrency = positiveInteger(
    values.concurrency || process.env.CREAONE_TEST_CONCURRENCY || defaultConcurrency,
    '测试并发',
  );
  const heartbeatMs = positiveInteger(
    values['heartbeat-ms'] || process.env.CREAONE_TEST_HEARTBEAT_MS || defaultHeartbeatMs,
    '心跳间隔',
  );
  const files = await discoverTestFiles(root);
  const report = await runFullTests({
    root,
    files,
    timeoutMs,
    concurrency,
    heartbeatMs,
    reportPath: values.report,
    handleSignals: true,
  });
  if (report.status !== 'passed') {
    process.exitCode = report.interruptedSignal === 'SIGINT'
      ? 130
      : report.interruptedSignal === 'SIGTERM'
        ? 143
        : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
