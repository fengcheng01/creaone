import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runWindowsPackage } from '../scripts/package-windows.mjs';

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

async function waitForPidFile(pidFile, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(value) && value > 0) return value;
    } catch {
      // 等待子脚本写入孙进程 PID。
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('等待孙进程 PID 超时');
}

async function waitUntilDead(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

test('合成用例：打包取消与超时均清理本次构建进程树，无孙进程继续占用日志管道', {
  skip: process.platform === 'win32',
  timeout: 15_000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-pack-cleanup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const builderScript = join(dir, 'fake-builder.mjs');
  // 模拟构建脚本派生持有 stdout/stderr 管道且长期存活的孙进程。
  writeFileSync(builderScript, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const pidFile = process.argv[2];
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => console.log("holding-pipe"), 1000)'], {
      stdio: 'inherit',
    });
    writeFileSync(pidFile, String(grand.pid));
    console.log('builder-started');
    setInterval(() => {}, 1000);
  `);

  // 场景 1：SIGTERM 取消后清理整个进程树并立即结束日志管道。
  const cancelPidFile = join(dir, 'cancel.pid');
  const cancelLog = join(dir, 'cancel.log');
  const cancelled = runWindowsPackage({
    cwd: dir,
    command: process.execPath,
    args: [builderScript, cancelPidFile],
    logPath: cancelLog,
    timeoutMs: 10_000,
    graceMs: 150,
    withInstrumentation: false,
  });
  const cancelGrandPid = await waitForPidFile(cancelPidFile);
  assert.equal(isAlive(cancelGrandPid), true);
  cancelled.cancel('SIGTERM');
  const cancelResult = await cancelled.done;
  assert.equal(cancelResult.signal, 'SIGTERM');
  assert.equal(await waitUntilDead(cancelGrandPid), true, '取消后孙进程仍存活占用日志管道');
  assert.match(readFileSync(cancelLog, 'utf8'), /received|cancelled/);

  // 场景 2：超时后强制清理整个进程树并返回退出码 124。
  const timeoutPidFile = join(dir, 'timeout.pid');
  const timeoutLog = join(dir, 'timeout.log');
  const timedOut = runWindowsPackage({
    cwd: dir,
    command: process.execPath,
    args: [builderScript, timeoutPidFile],
    logPath: timeoutLog,
    timeoutMs: 400,
    graceMs: 100,
    withInstrumentation: false,
  });
  const timeoutGrandPid = await waitForPidFile(timeoutPidFile);
  assert.equal(isAlive(timeoutGrandPid), true);
  const timeoutResult = await timedOut.done;
  assert.equal(timeoutResult.code, 124);
  assert.equal(await waitUntilDead(timeoutGrandPid), true, '超时后孙进程仍存活占用日志管道');
  assert.match(readFileSync(timeoutLog, 'utf8'), /package timeout/);
});
