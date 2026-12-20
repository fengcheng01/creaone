import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const defaultBuilder = fileURLToPath(new URL('../node_modules/electron-builder/cli.js', import.meta.url));
const instrumentation = pathToFileURL(fileURLToPath(new URL('./packaging-instrumentation.mjs', import.meta.url))).href;

/**
 * 仅清理本次构建对应的子进程树（取消与超时共用）：
 * - Windows：taskkill /pid <pid> /t /f；
 * - POSIX：对本次构建独立进程组 -pid 发送信号，宽限期后升级为 SIGKILL。
 */
export function terminateProcessTree(child, { force = false, graceMs = 1500 } = {}) {
  const pid = child?.pid;
  if (!pid) return () => {};
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/pid', String(pid), '/t', '/f'],
        { stdio: 'ignore', windowsHide: true });
      killer.unref();
    } catch {
      try { child.kill(); } catch { /* 进程可能已退出。 */ }
    }
    return () => {};
  }
  const sendGroup = (sig) => {
    try {
      process.kill(-pid, sig);
      return true;
    } catch {
      try {
        child.kill(sig);
        return true;
      } catch {
        return false;
      }
    }
  };
  if (force) {
    sendGroup('SIGKILL');
    return () => {};
  }
  sendGroup('SIGTERM');
  const killTimer = setTimeout(() => {
    sendGroup('SIGKILL');
  }, Math.max(50, graceMs));
  killTimer.unref?.();
  return () => clearTimeout(killTimer);
}

/** 运行打包子进程，统一处理取消、超时、进程树清理与日志管道关闭。 */
export function runWindowsPackage(options = {}) {
  const {
    cwd = root,
    command = process.execPath,
    args = [defaultBuilder, ...(process.argv.slice(2).length > 0 ? process.argv.slice(2) : ['--win', 'nsis', '--x64', '--publish', 'never'])],
    env = process.env,
    logPath = resolve(root, process.env.CREAONE_PACKAGE_LOG || 'qa-tmp/logs/windows-package.log'),
    timeoutMs = Number(process.env.CREAONE_PACKAGE_TIMEOUT_MS || 45 * 60 * 1000),
    graceMs = 1500,
    withInstrumentation = true,
  } = options;
  const startedAt = performance.now();
  mkdirSync(dirname(logPath), { recursive: true });
  const logFd = openSync(logPath, 'w');
  let fdClosed = false;
  const closeLogFd = () => {
    if (fdClosed) return;
    fdClosed = true;
    closeSync(logFd);
  };
  function record(source, line) {
    if (fdClosed) return;
    const stamped = `${new Date().toISOString()} ${line}`;
    writeSync(logFd, stamped + '\n');
    (source === 'stderr' ? process.stderr : process.stdout).write(stamped + '\n');
  }
  function finish(code, signal) {
    const line = `[creaone-pack] builder exit code=${code} signal=${signal ?? 'null'} durationMs=${Math.round(performance.now() - startedAt)}`;
    record(code === 0 ? 'stdout' : 'stderr', line);
  }

  const nodeOptions = withInstrumentation
    ? [env.NODE_OPTIONS, `--import=${instrumentation}`].filter(Boolean).join(' ')
    : env.NODE_OPTIONS;
  const childEnv = nodeOptions === undefined ? { ...env } : { ...env, NODE_OPTIONS: nodeOptions };
  const child = spawn(command, args, {
    cwd,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    // POSIX 下创建独立进程组，保证取消和超时能精准清理本次构建的全部子孙进程。
    detached: process.platform !== 'win32',
  });
  for (const [stream, name] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
    createInterface({ input: stream, crlfDelay: Infinity }).on('line', line => record(name, line));
  }
  let timedOut = false;
  let forwardedSignal = null;
  let cancelEscalation = () => {};
  const triggerCleanup = (reason, force) => {
    cancelEscalation();
    record('stderr', `[creaone-pack] ${reason}, terminating process tree pid=${child.pid}`);
    cancelEscalation = terminateProcessTree(child, { force, graceMs });
  };
  const validTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 45 * 60 * 1000;
  const timer = setTimeout(() => {
    timedOut = true;
    triggerCleanup(`package timeout after ${timeoutMs}ms`, true);
  }, validTimeout);
  const signalHandlers = [];
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      if (forwardedSignal) return;
      forwardedSignal = signal;
      triggerCleanup(`received signal=${signal}`, false);
    };
    process.once(signal, handler);
    signalHandlers.push([signal, handler]);
  }
  const cleanupListeners = () => {
    clearTimeout(timer);
    cancelEscalation();
    for (const [signal, handler] of signalHandlers) {
      process.removeListener(signal, handler);
    }
  };
  const done = new Promise(resolveDone => {
    child.once('error', error => {
      cleanupListeners();
      record('stderr', `[creaone-pack] failed to start builder: ${error.stack || error.message}`);
      finish(1, null);
      closeLogFd();
      resolveDone({ code: 1, signal: null });
    });
    child.once('close', (code, signal) => {
      cleanupListeners();
      const exitCode = timedOut ? 124 : code ?? 1;
      const finalSignal = forwardedSignal ?? signal;
      finish(exitCode, finalSignal);
      closeLogFd();
      resolveDone({ code: exitCode, signal: finalSignal });
    });
  });
  return { child, done, cancel: (sig = 'SIGTERM') => {
    if (forwardedSignal) return;
    forwardedSignal = sig;
    triggerCleanup(`cancelled by ${sig}`, false);
  } };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { done } = runWindowsPackage();
  void done.then(({ code }) => {
    process.exitCode = code;
  });
}
