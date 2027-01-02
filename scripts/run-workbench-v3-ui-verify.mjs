import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeTestRunTempRoot } from './test-temp-root.mjs';

const require = createRequire(import.meta.url);
const electronPath = require('electron');
const homeEnvironment = 'CREAONE_WORKBENCH_V3_HOME';
const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-workbench-v3-ui-')));
const appScript = resolve('scripts/verify-workbench-v3-ui.mjs');
let child;
let receivedSignal = null;

const forwardSignal = signal => {
  receivedSignal ??= signal;
  if (child && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch {
      // 子进程已进入退出路径。
    }
  }
};
const signals = ['SIGINT', 'SIGTERM'];
for (const signal of signals) process.on(signal, forwardSignal);

let exit;
try {
  exit = await new Promise(resolveExit => {
    child = spawn(electronPath, [appScript], {
      env: { ...process.env, [homeEnvironment]: home },
      stdio: 'inherit',
    });
    child.once('error', error => resolveExit({ code: 1, signal: null, error }));
    child.once('close', (code, signal) => resolveExit({ code, signal, error: null }));
  });
} finally {
  for (const signal of signals) process.off(signal, forwardSignal);
}

if (exit.error) {
  console.error(`无法启动 Electron UI 验收：${exit.error.message}`);
  process.exitCode = 1;
} else if (exit.code !== 0) {
  console.error(`Electron UI 验收失败：code=${exit.code ?? 'null'} signal=${exit.signal ?? receivedSignal ?? 'none'}`);
  process.exitCode = exit.code ?? (receivedSignal === 'SIGINT' ? 130 : 143);
}

try {
  // 父进程确认 Electron 及其标准流均已退出后再删除隔离目录，避免 Windows Chromium
  // 文件句柄尚未释放时出现 EPERM；失败仍会保留目录和首个错误。
  removeTestRunTempRoot(home);
} catch (error) {
  console.error(`清理 Electron UI 验证临时目录失败：${home}`, error);
  process.exitCode = 1;
}
