import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { trackProcessTree } from './test-process-tree.mjs';
import {
  createTestRunTempRoot, measureDirectory, removeTestRunTempRoot, testTempEnvironment,
} from './test-temp-root.mjs';

export { terminateProcessTree } from './test-process-tree.mjs';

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
  const ownerToken = randomUUID();
  const childEnvironment = { ...process.env };
  delete childEnvironment.NODE_TEST_IPC;
  const child = spawn(process.execPath, ['--import', preloadUrl, resolve(root, file)], {
    cwd: root,
    env: testTempEnvironment(tempRoot, {
      ...childEnvironment,
      NODE_TEST_CONTEXT: 'creaone-full-tests',
      NO_COLOR: '1',
      FORCE_COLOR: '0',
    }, process.platform, { ownerToken }),
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  const tracker = child.pid ? trackProcessTree(child.pid, { ownerToken }) : null;
  onStart(file, child.pid, tracker);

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
      clearTimeout(timeoutTimer);
      clearTimeout(forceFinishTimer);
      terminationWork ??= tracker?.terminate() ?? Promise.resolve();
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
      if (finished || settling) return;
      timedOut = true;
      processes = tracker.records().slice(0, 80);
      console.error(
        `[full-tests] TIMEOUT ${file} after ${timeoutMs}ms; pid=${child.pid}; collecting diagnostics`,
      );
      terminationWork = (async () => {
        diagnostic = await requestDiagnostic(child);
        await tracker.terminate();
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
      active.set(file, { started: performance.now(), pid: null, tracker: null });
      const result = await runOneFile(file, {
        root: normalizedRoot,
        timeoutMs,
        preloadUrl,
        tempRoot,
        onStart: (_file, pid, tracker) => {
          const current = active.get(file);
          if (current) {
            current.pid = pid;
            current.tracker = tracker;
          }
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
      .map(item => item.tracker)
      .filter(Boolean)
      .map(tracker => tracker.terminate()));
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
