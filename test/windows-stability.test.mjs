import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeNodeCli } from './fixtures/node-cli.mjs';
import { removePathWhenReleased, resolveCliExecutable, spawnCliProcess, terminateTree } from '../src/platform/process.ts';

const windowsOnly = { skip: process.platform !== 'win32', timeout: 30_000 };

function waitForFile(path, timeoutMs = 10_000) {
  if (existsSync(path)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const watcher = watch(join(path, '..'), (_event, name) => {
      if (String(name) !== path.split(/[\\/]/u).at(-1) || !existsSync(path)) return;
      cleanup();
      resolve();
    });
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`等待文件事件超时：${path}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      watcher.close();
    };
  });
}

async function waitUntilGone(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') return;
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`进程 ${pid} 在 ${timeoutMs}ms 后仍存活`);
}

test('Windows 子进程树退出、目录句柄释放后才清理，真实泄漏在有限等待后报错', windowsOnly, async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone 进程树 中文 '));
  const work = join(root, '工作 目录');
  mkdirSync(work);
  const parentScript = join(root, 'tree.mjs');
  const pids = join(root, 'pids.json');
  writeFileSync(parentScript, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: ${JSON.stringify(work)}, stdio: 'ignore',
    });
    writeFileSync(${JSON.stringify(pids)}, JSON.stringify({ parent: process.pid, grand: grand.pid }));
    setInterval(() => {}, 1000);
  `);
  const parent = spawn(process.execPath, [parentScript], { cwd: work, stdio: 'ignore', windowsHide: true });
  t.after(async () => {
    await terminateTree(parent.pid).catch(() => {});
    await removePathWhenReleased(root).catch(() => rmSync(root, { recursive: true, force: true }));
  });
  await waitForFile(pids);
  const ids = JSON.parse(readFileSync(pids, 'utf8'));
  await terminateTree(parent.pid);
  await waitUntilGone(ids.grand);
  await removePathWhenReleased(root, { attempts: 100 });
  assert.equal(existsSync(root), false);
});

test('Windows 中文、空格、长路径、大小写、盘符及 .cmd 调用保持同一参数与工作目录', windowsOnly, async t => {
  const root = mkdtempSync(join(tmpdir(), 'CreaOne 中文 空格 '));
  const longDirectory = join(root, ...Array.from({ length: 8 }, (_, index) => `长目录-${index}-${'路径'.repeat(5)}`));
  mkdirSync(longDirectory, { recursive: true });
  const cli = writeNodeCli(longDirectory, 'Agent 工具.cmd', `
    process.stdout.write(JSON.stringify({
      args: process.argv.slice(2),
      cwd: process.cwd(),
      marker: process.env.CREAONE_PATH_MARKER,
    }));
  `);
  assert.match(readFileSync(cli, 'utf8'), /node-cli-[a-f0-9]{12}\.fixture\.cjs/u);
  assert.match(longDirectory, /^[A-Za-z]:\\/u);
  const wrongCase = realpathSync.native(cli).replace(/Agent 工具\.cmd$/u, 'agent 工具.CMD');
  const resolved = await resolveCliExecutable(wrongCase);
  assert.equal(resolved, realpathSync.native(cli));
  const marker = '值 含空格与中文';
  const child = spawnCliProcess(cli, ['参数 一', '--value=中文 路径', longDirectory], {
    cwd: longDirectory,
    env: { ...process.env, CREAONE_PATH_MARKER: marker },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [code] = await onceExit(child);
  assert.equal(code, 0, stderr);
  const observed = JSON.parse(stdout);
  assert.deepEqual(observed.args, ['参数 一', '--value=中文 路径', longDirectory]);
  assert.equal(observed.cwd.toLowerCase(), longDirectory.toLowerCase());
  assert.equal(observed.marker, marker);
  t.after(() => removePathWhenReleased(root));
});

function onceExit(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve([code, signal]));
  });
}
