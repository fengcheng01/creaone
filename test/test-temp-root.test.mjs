import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runCommandWithTempRoot } from '../scripts/run-tests-with-temp.mjs';
import {
  WINDOWS_PROCESS_SNAPSHOT_SCRIPT, WINDOWS_PROCESS_TERMINATION_SCRIPT,
  runProcessCommand, selectWindowsTerminationTargets,
} from '../scripts/test-process-tree.mjs';
import {
  createTestRunTempRoot, measureDirectory, removeTestRunTempRoot, resolveTestTempBase, testTempEnvironment,
} from '../scripts/test-temp-root.mjs';

test('测试临时根目录按平台读取配置，CI 只使用 Runner 临时目录', () => {
  assert.equal(resolveTestTempBase({
    platform: 'darwin',
    env: { TMPDIR: '/Volumes/fast-disk/creaone-tmp' },
    fallback: '/fallback',
  }), '/Volumes/fast-disk/creaone-tmp');
  assert.equal(resolveTestTempBase({
    platform: 'darwin',
    env: { CI: 'true', RUNNER_TEMP: '/runner/tmp', TMPDIR: '/external/ignored' },
    fallback: '/fallback',
  }), '/runner/tmp');
  assert.equal(resolveTestTempBase({
    platform: 'win32',
    env: { TEMP: 'D:\\runner-temp', TMPDIR: 'C:\\ignored' },
    fallback: 'C:\\fallback',
  }), 'D:\\runner-temp');
  const windowsEnvironment = testTempEnvironment('D:\\isolated-run', {
    TEMP: 'C:\\old-temp',
    TMP: 'C:\\old-tmp',
  }, 'win32');
  assert.equal(windowsEnvironment.TEMP, 'D:\\isolated-run');
  assert.equal(windowsEnvironment.TMP, 'D:\\isolated-run');
  assert.equal(windowsEnvironment.CREAONE_TEST_TMP_ROOT, 'D:\\isolated-run');
  const ownedEnvironment = testTempEnvironment('/isolated-run', {}, 'darwin', { ownerToken: 'fixture-owner' });
  assert.equal(ownedEnvironment.CREAONE_TEST_PROCESS_OWNER, 'fixture-owner');
});

test('进程快照命令分隔完整且命令执行不阻塞事件循环', async () => {
  assert.match(WINDOWS_PROCESS_SNAPSHOT_SCRIPT, /\$ErrorActionPreference\s*=\s*'SilentlyContinue';\s*Get-CimInstance/u);
  assert.match(WINDOWS_PROCESS_TERMINATION_SCRIPT, /\$payload\.targets/u);
  assert.match(WINDOWS_PROCESS_TERMINATION_SCRIPT, /OpenProcess/u);
  assert.match(WINDOWS_PROCESS_TERMINATION_SCRIPT, /GetProcessTimes/u);
  assert.match(WINDOWS_PROCESS_TERMINATION_SCRIPT, /TerminateProcess/u);
  assert.match(WINDOWS_PROCESS_TERMINATION_SCRIPT, /CloseHandle/u);
  assert.doesNotMatch(WINDOWS_PROCESS_TERMINATION_SCRIPT, /\.Kill\(\)/u);
  assert.doesNotMatch(WINDOWS_PROCESS_TERMINATION_SCRIPT, /taskkill/iu);
  const source = readFileSync(new URL('../scripts/test-process-tree.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\bspawnSync\b/u, '进程扫描不得使用会阻塞事件循环的同步子进程');

  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 10);
  try {
    const result = await runProcessCommand(process.execPath, [
      '-e', 'setTimeout(() => process.stdout.write("snapshot-ready"), 120)',
    ], { timeoutMs: 2_000 });
    assert.equal(result?.status, 0);
    assert.equal(result?.stdout, 'snapshot-ready');
    assert.ok(ticks >= 3, `异步子进程执行期间事件循环只推进了 ${ticks} 次`);
  } finally {
    clearInterval(timer);
  }
});

test('Windows 终止目标在 PID 被无关进程复用后不会命中新进程', () => {
  const original = {
    pid: 4242, parentPid: 1, processGroupId: 0, state: '',
    startTime: '2027-01-02T10:00:00.100Z', command: 'old-test-worker',
  };
  const sibling = {
    pid: 4243, parentPid: 4242, processGroupId: 0, state: '',
    startTime: '2027-01-02T10:00:00.200Z', command: 'old-detached-worker',
  };
  const reusedPid = {
    ...original,
    startTime: '2027-01-02T10:00:01.100Z',
    command: 'unrelated-user-process',
  };
  const tracked = new Map([[original.pid, original], [sibling.pid, sibling]]);

  assert.deepEqual(
    selectWindowsTerminationTargets([reusedPid, sibling], tracked).map(record => record.pid),
    [sibling.pid],
    '同一 PID 的新进程不能进入终止列表，只有仍匹配原身份的进程可以继续终止',
  );
  assert.deepEqual(
    selectWindowsTerminationTargets([], tracked),
    [],
    '原测试进程已经退出时不会仅凭旧 PID 再次发出终止指令',
  );
  assert.match(WINDOWS_PROCESS_TERMINATION_SCRIPT, /identity-mismatch/u,
    '真实 Windows 终止命令还必须在取得进程句柄后再次核对启动时间');
});

test('Windows 终止命令只终止启动时间匹配的进程句柄', {
  timeout: 15_000,
  skip: process.platform !== 'win32' ? '仅在真实 Windows 进程句柄上验证' : false,
}, async t => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(() => {
    try { child.kill('SIGKILL'); } catch {}
  });

  const snapshotResult = await runProcessCommand(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SNAPSHOT_SCRIPT],
    { timeoutMs: 5_000 },
  );
  assert.equal(snapshotResult?.status, 0);
  const parsedSnapshot = JSON.parse(snapshotResult.stdout);
  const records = Array.isArray(parsedSnapshot) ? parsedSnapshot : [parsedSnapshot];
  const record = records.find(item => Number(item.ProcessId) === child.pid);
  assert.ok(record?.START, '应能从 Windows 进程快照取得子进程创建时间');

  const terminate = startTime => runProcessCommand(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_TERMINATION_SCRIPT],
    { input: JSON.stringify({ targets: [{ pid: child.pid, startTime }] }), timeoutMs: 5_000 },
  );
  const stale = await terminate(new Date(Date.parse(record.START) + 60_000).toISOString());
  assert.equal(stale?.status, 0);
  const staleResult = stale.stdout.trim().split(/\r?\n/u).map(line => JSON.parse(line));
  assert.equal(staleResult[0]?.outcome, 'identity-mismatch');
  assert.doesNotThrow(() => process.kill(child.pid, 0), '创建时间不匹配时不得终止复用 PID 的进程');

  const matched = await terminate(record.START);
  assert.equal(matched?.status, 0);
  const matchedResult = matched.stdout.trim().split(/\r?\n/u).map(line => JSON.parse(line));
  assert.equal(matchedResult[0]?.outcome, 'terminated');
});

test('每次运行使用唯一根目录，子环境互相隔离且清理不触碰同级目录', t => {
  const base = mkdtempSync(join(tmpdir(), 'creaone-temp-policy-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const first = createTestRunTempRoot({ env: { TMPDIR: base }, platform: 'darwin' });
  const second = createTestRunTempRoot({ env: { TMPDIR: base }, platform: 'darwin' });
  assert.notEqual(first, second);
  const sibling = join(base, 'still-running');
  mkdirSync(sibling);
  writeFileSync(join(sibling, 'keep.txt'), 'keep');
  writeFileSync(join(first, 'scratch.bin'), Buffer.alloc(17));
  const env = testTempEnvironment(first, {}, 'darwin');
  assert.equal(env.TMPDIR, first);
  assert.equal(env.CREAONE_TEST_TMP_ROOT, first);
  assert.deepEqual(measureDirectory(first), { directories: 0, files: 1, bytes: 17 });
  removeTestRunTempRoot(first);
  assert.equal(existsSync(first), false);
  assert.equal(existsSync(sibling), true);
  removeTestRunTempRoot(second);
});

function isolatedBase(t) {
  const base = mkdtempSync(join(tmpdir(), 'creaone-runner-policy-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const env = { ...process.env, TMPDIR: base, TEMP: base, TMP: base };
  delete env.CI;
  delete env.RUNNER_TEMP;
  return { base, env };
}

function createProbe(base) {
  const script = join(base, 'temp-probe.cjs');
  writeFileSync(script, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const root = process.env.CREAONE_TEST_TMP_ROOT;',
    "fs.writeFileSync(process.env.CREAONE_TEST_MARKER, root);",
    "fs.writeFileSync(path.join(root, 'artifact.bin'), Buffer.alloc(23));",
    "if (process.argv[2] === 'hang') {",
    "  process.on('SIGTERM', () => {});",
    '  setInterval(() => {}, 1000);',
    '} else {',
    '  process.exit(Number(process.argv[2] || 0));',
    '}',
  ].join('\n'));
  return script;
}

function createDetachedChildProbe(base) {
  const script = join(base, 'detached-child-probe.cjs');
  writeFileSync(script, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const root = process.env.CREAONE_TEST_TMP_ROOT;',
    'if (process.argv[2] === "child") {',
    "  process.on('SIGTERM', () => {});",
    "  fs.writeFileSync(process.env.CREAONE_TEST_CHILD_PID, String(process.pid));",
    '  setInterval(() => {',
    '    if (fs.existsSync(root)) return;',
    "    fs.mkdirSync(root, { recursive: true });",
    "    fs.writeFileSync(path.join(root, 'late-artifact.bin'), Buffer.alloc(29));",
    "    fs.writeFileSync(process.env.CREAONE_TEST_LATE_MARKER, 'recreated');",
    '  }, 100);',
    '} else {',
    "  fs.writeFileSync(process.env.CREAONE_TEST_MARKER, root);",
    "  fs.writeFileSync(path.join(root, 'artifact.bin'), Buffer.alloc(23));",
    "  const child = require('node:child_process').spawn(process.execPath, [__filename, 'child'], {",
    "    detached: true, stdio: 'ignore', env: process.env,",
    '  });',
    "  const mode = process.argv[2] || 'hang';",
    "  if (mode.startsWith('exit')) {",
    '    fs.writeFileSync(process.env.CREAONE_TEST_CHILD_PID, String(child.pid));',
    '    child.unref();',
    '    process.exit(Number(mode.slice(4)));',
    '  } else {',
    '    child.unref();',
    "    process.on('SIGTERM', () => {});",
    '    setInterval(() => {}, 1000);',
    '  }',
    '}',
  ].join('\n'));
  return script;
}

function createSignalSpawnProbe(base) {
  const script = join(base, 'signal-spawn-probe.cjs');
  writeFileSync(script, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { spawn } = require('node:child_process');",
    'const root = process.env.CREAONE_TEST_TMP_ROOT;',
    "if (process.argv[2] === 'child') {",
    "  fs.writeFileSync(process.env.CREAONE_TEST_CHILD_PID, String(process.pid));",
    "  process.on('SIGTERM', () => {});",
    '  setInterval(() => {',
    '    if (fs.existsSync(root)) return;',
    "    fs.mkdirSync(root, { recursive: true });",
    "    fs.writeFileSync(path.join(root, 'late-artifact.bin'), Buffer.alloc(31));",
    "    fs.writeFileSync(process.env.CREAONE_TEST_LATE_MARKER, 'recreated');",
    '  }, 50);',
    '} else {',
    '  process.on("SIGTERM", () => {',
    "    const child = spawn(process.execPath, [__filename, 'child'], {",
    "      detached: true, stdio: 'ignore', env: process.env,",
    '    });',
    "    fs.writeFileSync(process.env.CREAONE_TEST_CHILD_PID, String(child.pid));",
    '    child.unref();',
    '    process.exit(0);',
    '  });',
    '  fs.writeFileSync(process.env.CREAONE_TEST_MARKER, root);',
    "  fs.writeFileSync(path.join(root, 'artifact.bin'), Buffer.alloc(29));",
    '  setInterval(() => {}, 1000);',
    '}',
  ].join('\n'));
  return script;
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('等待隔离测试命令启动超时');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('测试命令成功和失败后都清理本次唯一根目录', async t => {
  const { base, env } = isolatedBase(t);
  const script = createProbe(base);
  const marker = join(base, 'marker.txt');
  const commandEnv = { ...env, CREAONE_TEST_MARKER: marker };
  const passed = await runCommandWithTempRoot([process.execPath, script, '0'], { env: commandEnv, report: () => {} });
  const failed = await runCommandWithTempRoot([process.execPath, script, '7'], { env: commandEnv, report: () => {} });
  assert.notEqual(passed.root, failed.root);
  assert.equal(passed.exit.code, 0);
  assert.equal(failed.exit.code, 7);
  for (const result of [passed, failed]) {
    assert.equal(existsSync(result.root), false);
    assert.equal(result.storage.files, 1);
    assert.equal(result.storage.bytes, 23);
    assert.deepEqual(result.storage.remaining, { directories: 0, files: 0, bytes: 0 });
  }
});

test('主动取消会终止忽略 SIGTERM 的测试进程树，再清理目录且保留同级运行', { timeout: 15_000 }, async t => {
  const { base, env } = isolatedBase(t);
  const script = createProbe(base);
  const marker = join(base, 'cancel-marker.txt');
  const sibling = join(base, 'other-running-suite');
  mkdirSync(sibling);
  writeFileSync(join(sibling, 'keep.txt'), 'keep');
  const controller = new AbortController();
  const pending = runCommandWithTempRoot([process.execPath, script, 'hang'], {
    env: { ...env, CREAONE_TEST_MARKER: marker },
    signal: controller.signal,
    report: () => {},
  });
  t.after(async () => {
    controller.abort();
    await pending.catch(() => undefined);
  });
  await waitFor(() => existsSync(marker) && existsSync(join(readFileSync(marker, 'utf8'), 'artifact.bin')));
  const root = readFileSync(marker, 'utf8');
  assert.equal(measureDirectory(root).files, 1);
  controller.abort();
  const result = await pending;
  assert.equal(result.interrupted, true);
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(join(sibling, 'keep.txt')), true);
  assert.deepEqual(result.storage.remaining, { directories: 0, files: 0, bytes: 0 });
});

test('主动取消会追踪并终止独立进程组中的子进程，确认退出后才清理临时目录', { timeout: 15_000 }, async t => {
  const { base, env } = isolatedBase(t);
  const script = createDetachedChildProbe(base);
  const marker = join(base, 'detached-marker.txt');
  const childPidMarker = join(base, 'child-pid.txt');
  const lateMarker = join(base, 'late-marker.txt');
  const controller = new AbortController();
  let childPid;
  const pending = runCommandWithTempRoot([process.execPath, script], {
    env: {
      ...env,
      CREAONE_TEST_MARKER: marker,
      CREAONE_TEST_CHILD_PID: childPidMarker,
      CREAONE_TEST_LATE_MARKER: lateMarker,
    },
    signal: controller.signal,
    report: () => {},
  });
  t.after(async () => {
    controller.abort();
    await pending.catch(() => undefined);
    if (childPid) {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  });
  await waitFor(() => existsSync(marker) && existsSync(childPidMarker));
  const root = readFileSync(marker, 'utf8');
  childPid = Number(readFileSync(childPidMarker, 'utf8'));
  assert.ok(childPid > 0);
  controller.abort();
  const result = await pending;
  assert.equal(result.interrupted, true);
  assert.equal(existsSync(root), false);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(existsSync(lateMarker), false, '独立子进程在清理后仍存活并重建了临时目录');
  assert.equal(existsSync(root), false);
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  assert.deepEqual(result.storage.remaining, { directories: 0, files: 0, bytes: 0 });
});

async function assertDetachedChildCleanedAfterExit(t, exitCode) {
  const { base, env } = isolatedBase(t);
  const script = createDetachedChildProbe(base);
  const marker = join(base, `exit-${exitCode}-marker.txt`);
  const childPidMarker = join(base, `exit-${exitCode}-child-pid.txt`);
  const lateMarker = join(base, `exit-${exitCode}-late-marker.txt`);
  let childPid;
  t.after(() => {
    if (childPid) {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  });

  const result = await runCommandWithTempRoot([process.execPath, script, `exit${exitCode}`], {
    env: {
      ...env,
      CREAONE_TEST_MARKER: marker,
      CREAONE_TEST_CHILD_PID: childPidMarker,
      CREAONE_TEST_LATE_MARKER: lateMarker,
    },
    report: () => {},
  });
  childPid = Number(readFileSync(childPidMarker, 'utf8'));

  assert.equal(result.exit.code, exitCode);
  assert.equal(existsSync(result.root), false);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(existsSync(lateMarker), false, '正常或失败退出后独立子进程重建了临时目录');
  assert.equal(existsSync(result.root), false);
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  assert.deepEqual(result.storage.remaining, { directories: 0, files: 0, bytes: 0 });
}

test('测试命令成功退出时也会回收独立子进程后再清理临时目录', { timeout: 15_000 }, async t => {
  const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  sibling.unref();
  t.after(() => {
    try { sibling.kill('SIGKILL'); } catch {}
  });
  assert.doesNotThrow(() => process.kill(sibling.pid, 0));
  await assertDetachedChildCleanedAfterExit(t, 0);
  assert.doesNotThrow(() => process.kill(sibling.pid, 0), '不得终止本次命令之外的进程');
});

test('测试命令失败退出时也会回收独立子进程后再清理临时目录', { timeout: 15_000 }, async t => {
  await assertDetachedChildCleanedAfterExit(t, 1);
});

test('测试命令超时会回收独立子进程后再清理临时目录', { timeout: 15_000 }, async t => {
  const { base, env } = isolatedBase(t);
  const script = createDetachedChildProbe(base);
  const marker = join(base, 'timeout-marker.txt');
  const childPidMarker = join(base, 'timeout-child-pid.txt');
  const lateMarker = join(base, 'timeout-late-marker.txt');
  let childPid;
  t.after(() => {
    if (childPid) {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  });

  const result = await runCommandWithTempRoot([process.execPath, script, 'hang'], {
    env: {
      ...env,
      CREAONE_TEST_MARKER: marker,
      CREAONE_TEST_CHILD_PID: childPidMarker,
      CREAONE_TEST_LATE_MARKER: lateMarker,
    },
    timeoutMs: 300,
    report: () => {},
  });
  childPid = Number(readFileSync(childPidMarker, 'utf8'));

  assert.equal(result.timedOut, true);
  assert.equal(result.interrupted, false);
  assert.equal(existsSync(result.root), false);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(existsSync(lateMarker), false, '超时后独立子进程重建了临时目录');
  assert.equal(existsSync(result.root), false);
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  assert.deepEqual(result.storage.remaining, { directories: 0, files: 0, bytes: 0 });
});

test('终止回调新建的独立子进程也会在删除目录前按归属标记回收', {
  timeout: 15_000,
  skip: process.platform === 'win32'
    ? 'Windows taskkill /F 不运行 POSIX SIGTERM 回调，独立子进程回收由取消、超时与退出用例覆盖'
    : false,
}, async t => {
  const { base, env } = isolatedBase(t);
  const script = createSignalSpawnProbe(base);
  const marker = join(base, 'signal-spawn-marker.txt');
  const childPidMarker = join(base, 'signal-spawn-child-pid.txt');
  const lateMarker = join(base, 'signal-spawn-late-marker.txt');
  const controller = new AbortController();
  let childPid;
  const pending = runCommandWithTempRoot([process.execPath, script], {
    env: {
      ...env,
      CREAONE_TEST_MARKER: marker,
      CREAONE_TEST_CHILD_PID: childPidMarker,
      CREAONE_TEST_LATE_MARKER: lateMarker,
    },
    signal: controller.signal,
    report: () => {},
  });
  t.after(async () => {
    controller.abort();
    await pending.catch(() => undefined);
    if (childPid) {
      try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  });
  await waitFor(() => existsSync(marker));
  const root = readFileSync(marker, 'utf8');
  controller.abort();
  const result = await pending;
  childPid = Number(readFileSync(childPidMarker, 'utf8'));

  assert.equal(result.interrupted, true);
  assert.equal(existsSync(root), false);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(existsSync(lateMarker), false, '终止回调派生的子进程在清理后重建了临时目录');
  assert.equal(existsSync(root), false);
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  assert.deepEqual(result.storage.remaining, { directories: 0, files: 0, bytes: 0 });
});
