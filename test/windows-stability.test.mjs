import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { writeNodeCli } from './fixtures/node-cli.mjs';
import { removePathWhenReleased, resolveCliExecutable, spawnCliProcess, terminateTree } from '../src/platform/process.ts';

const windowsOnly = { skip: process.platform !== 'win32', timeout: 30_000 };

function waitForJsonFile(path, timeoutMs = 10_000) {
  const tryRead = () => {
    if (!existsSync(path)) return { ready: false, retrySoon: false };
    try {
      const raw = readFileSync(path, 'utf8');
      if (raw.trim() === '') return { ready: false, retrySoon: true };
      return { ready: true, value: JSON.parse(raw) };
    } catch (error) {
      // Windows 下文件刚创建、重命名或被短暂占用时允许等待后续事件或短间隔重试
      if (error instanceof SyntaxError || ['ENOENT', 'EBUSY', 'EPERM', 'EACCES'].includes(error?.code)) {
        return { ready: false, retrySoon: true };
      }
      throw error;
    }
  };
  const initial = tryRead();
  if (initial.ready) return Promise.resolve(initial.value);
  const targetName = basename(path).toLowerCase();
  return new Promise((resolve, reject) => {
    let settled = false;
    let retryTimer;
    const cleanup = () => {
      clearTimeout(timer);
      if (retryTimer) clearTimeout(retryTimer);
      watcher.close();
    };
    const check = () => {
      if (settled) return;
      let result;
      try {
        result = tryRead();
      } catch (error) {
        settled = true;
        cleanup();
        reject(error);
        return;
      }
      if (result.ready) {
        settled = true;
        cleanup();
        resolve(result.value);
        return;
      }
      if (result.retrySoon && !retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          check();
        }, 20);
      }
    };
    const watcher = watch(dirname(path), (_event, name) => {
      if (name != null && String(name).toLowerCase() !== targetName) return;
      check();
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`等待完整 JSON 文件超时：${path}`));
    }, timeoutMs);
    // 建立监听后立即复检，消除 existsSync 与 watch 之间的竞态窗口
    check();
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
  const pidsTmp = join(root, 'pids.json.tmp');
  writeFileSync(parentScript, `
    import { spawn } from 'node:child_process';
    import { renameSync, writeFileSync } from 'node:fs';
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: ${JSON.stringify(work)}, stdio: 'ignore',
    });
    writeFileSync(${JSON.stringify(pidsTmp)}, JSON.stringify({ parent: process.pid, grand: grand.pid }));
    renameSync(${JSON.stringify(pidsTmp)}, ${JSON.stringify(pids)});
    setInterval(() => {}, 1000);
  `);
  const parent = spawn(process.execPath, [parentScript], { cwd: work, stdio: 'ignore', windowsHide: true });
  t.after(async () => {
    await terminateTree(parent.pid).catch(() => {});
    await removePathWhenReleased(root).catch(() => rmSync(root, { recursive: true, force: true }));
  });
  const ids = await waitForJsonFile(pids);
  assert.equal(Number.isInteger(ids?.parent) && ids.parent > 0, true);
  assert.equal(Number.isInteger(ids?.grand) && ids.grand > 0, true);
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
