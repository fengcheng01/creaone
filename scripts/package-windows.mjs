import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const builder = fileURLToPath(new URL('../node_modules/electron-builder/cli.js', import.meta.url));
const instrumentation = pathToFileURL(fileURLToPath(new URL('./packaging-instrumentation.mjs', import.meta.url))).href;
const logPath = resolve(root, process.env.CREAONE_PACKAGE_LOG || 'qa-tmp/logs/windows-package.log');
const timeoutMs = Number(process.env.CREAONE_PACKAGE_TIMEOUT_MS || 45 * 60 * 1000);
const startedAt = performance.now();
const args = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ['--win', 'nsis', '--x64', '--publish', 'never'];

mkdirSync(dirname(logPath), { recursive: true });
const logFd = openSync(logPath, 'w');
function record(source, line) {
  const stamped = `${new Date().toISOString()} ${line}`;
  writeSync(logFd, stamped + '\n');
  (source === 'stderr' ? process.stderr : process.stdout).write(stamped + '\n');
}
function finish(code, signal) {
  const line = `[creaone-pack] builder exit code=${code} signal=${signal ?? 'null'} durationMs=${Math.round(performance.now() - startedAt)}`;
  record(code === 0 ? 'stdout' : 'stderr', line);
}

const nodeOptions = [process.env.NODE_OPTIONS, `--import=${instrumentation}`].filter(Boolean).join(' ');
const child = spawn(process.execPath, [builder, ...args], {
  cwd: root,
  env: { ...process.env, NODE_OPTIONS: nodeOptions },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
for (const [stream, name] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
  createInterface({ input: stream, crlfDelay: Infinity }).on('line', line => record(name, line));
}
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  record('stderr', `[creaone-pack] package timeout after ${timeoutMs}ms pid=${child.pid}`);
  if (process.platform === 'win32') {
    spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
  } else {
    child.kill('SIGKILL');
  }
}, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 45 * 60 * 1000);
let forwardedSignal = null;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    forwardedSignal = signal;
    record('stderr', `[creaone-pack] received signal=${signal}, forwarding`);
    try { child.kill(signal); } catch { /* Child already exited. */ }
  });
}
child.once('error', error => {
  clearTimeout(timer);
  record('stderr', `[creaone-pack] failed to start builder: ${error.stack || error.message}`);
  finish(1, null);
  closeSync(logFd);
  process.exit(1);
});
child.once('close', (code, signal) => {
  clearTimeout(timer);
  finish(timedOut ? 124 : code ?? 1, forwardedSignal ?? signal);
  closeSync(logFd);
  process.exitCode = timedOut ? 124 : code ?? 1;
});
