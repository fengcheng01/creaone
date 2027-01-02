import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createTestRunTempRoot, measureDirectory, removeTestRunTempRoot, testTempEnvironment,
} from './test-temp-root.mjs';
import { trackProcessTree } from './test-process-tree.mjs';

function resolveSpawnCommand(commandArgs) {
  const [command, ...args] = commandArgs;
  if (!/^npm(?:\.cmd)?$/iu.test(command)) return { command, args };
  const npmCli = [
    process.env.npm_execpath,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find(candidate => candidate && existsSync(candidate));
  return npmCli
    ? { command: process.execPath, args: [npmCli, ...args] }
    : { command, args };
}

/**
 * 在唯一隔离临时根目录中执行一条命令。成功、失败、超时或 AbortSignal 取消都会先终止并确认
 * 本次测试归属的进程树全部退出，再统计并删除本次创建的目录；不会触碰同级运行或用户目录。
 */
export async function runCommandWithTempRoot(commandArgs, options = {}) {
  if (!Array.isArray(commandArgs) || commandArgs.length === 0) {
    throw new Error('没有可执行的测试命令');
  }
  const timeoutMs = options.timeoutMs === undefined ? null : Number(options.timeoutMs);
  if (timeoutMs !== null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error('测试命令超时必须为正数');
  }
  const platform = options.platform ?? process.platform;
  const baseEnvironment = options.env ?? process.env;
  const root = createTestRunTempRoot({ env: baseEnvironment, platform });
  const report = options.report ?? (line => console.error(line));
  const spawnCommand = resolveSpawnCommand(commandArgs);
  const signal = options.signal;
  const ownerToken = randomUUID();
  let child;
  let tracker;
  let termination;
  let interrupted = false;
  let timedOut = false;
  let timeoutTimer;
  const startTermination = () => {
    if (!termination && tracker) {
      termination = tracker.terminate();
      termination.catch(() => undefined);
    }
    return termination;
  };
  const requestStop = () => {
    if (interrupted) return;
    interrupted = true;
    startTermination();
  };
  const clearRunState = () => {
    clearTimeout(timeoutTimer);
    signal?.removeEventListener('abort', requestStop);
  };

  try {
    child = spawn(spawnCommand.command, spawnCommand.args, {
      cwd: options.cwd ?? process.cwd(),
      env: testTempEnvironment(root, baseEnvironment, platform, { ownerToken }),
      detached: platform !== 'win32',
      stdio: options.stdio ?? 'inherit',
      windowsHide: true,
    });
    tracker = child.pid ? trackProcessTree(child.pid, { ownerToken }) : null;
    if (signal?.aborted) requestStop();
    else signal?.addEventListener('abort', requestStop, { once: true });
    if (timeoutMs !== null) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        startTermination();
      }, timeoutMs);
    }
    const exit = await new Promise(resolveExit => {
      child.once('error', error => {
        report(`[test-temp] 测试进程启动失败：${error.message}`);
        resolveExit({ code: 1, signal: null });
      });
      child.once('close', (code, exitSignal) => resolveExit({ code, signal: exitSignal }));
    });
    clearRunState();
    await startTermination();
    const usage = measureDirectory(root);
    removeTestRunTempRoot(root);
    const remaining = measureDirectory(root);
    report(
      `[test-temp] files=${usage.files} directories=${usage.directories} bytes=${usage.bytes} ` +
      `remainingFiles=${remaining.files} remainingBytes=${remaining.bytes}`,
    );
    return {
      root,
      exit,
      interrupted,
      timedOut,
      storage: { ...usage, cleaned: true, remaining },
    };
  } catch (error) {
    clearRunState();
    if (tracker) {
      startTermination();
      try {
        await termination;
      } catch {
        throw error;
      }
    }
    removeTestRunTempRoot(root);
    throw error;
  }
}

async function main() {
  const separator = process.argv.indexOf('--');
  const command = separator >= 0 ? process.argv.slice(separator + 1) : [];
  if (!command.length) {
    console.error('用法：node scripts/run-tests-with-temp.mjs -- <测试命令及参数>');
    process.exitCode = 2;
    return;
  }

  const controller = new AbortController();
  let receivedSignal;
  const stop = signal => {
    receivedSignal ??= signal;
    controller.abort();
  };
  const onSigint = () => stop('SIGINT');
  const onSigterm = () => stop('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  try {
    const result = await runCommandWithTempRoot(command, { signal: controller.signal });
    process.exitCode = receivedSignal
      ? (receivedSignal === 'SIGINT' ? 130 : 143)
      : (result.exit.code ?? 1);
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
