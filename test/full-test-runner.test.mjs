import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { discoverTestFiles, runFullTests } from '../scripts/run-full-tests.mjs';

test('全量测试逐文件隔离，失败与挂起文件保留输出、心跳和资源诊断', { timeout: 20_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-full-tests-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'test'));
  mkdirSync(join(root, 'scripts'));
  writeFileSync(
    join(root, 'scripts', 'full-test-diagnostic-preload.mjs'),
    readFileSync(new URL('../scripts/full-test-diagnostic-preload.mjs', import.meta.url)),
  );
  writeFileSync(
    join(root, 'scripts', 'test-temp-root.mjs'),
    readFileSync(new URL('../scripts/test-temp-root.mjs', import.meta.url)),
  );
  writeFileSync(join(root, 'test', '01-pass.test.mjs'), [
    "import test from 'node:test';",
    "test('passed file', () => {});",
  ].join('\n'));
  writeFileSync(join(root, 'test', '02-fail.test.mjs'), [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "test('expected failure', () => assert.fail('intentional full-test failure'));",
  ].join('\n'));
  writeFileSync(join(root, 'test', '03-hang.test.mjs'), [
    "import test from 'node:test';",
    "test('hung file', { timeout: 60_000 }, async () => {",
    '  setInterval(() => {}, 1000);',
    '  await new Promise(() => {});',
    '});',
  ].join('\n'));
  const files = await discoverTestFiles(root);
  assert.deepEqual(files, [
    'test/01-pass.test.mjs',
    'test/02-fail.test.mjs',
    'test/03-hang.test.mjs',
  ]);
  const reportPath = join(root, 'report.json');
  const report = await runFullTests({
    root,
    files,
    timeoutMs: 1_200,
    concurrency: 2,
    heartbeatMs: 100,
    reportPath,
  });
  assert.equal(report.status, 'failed');
  assert.deepEqual(report.totals, { files: 3, passed: 1, failed: 1, timeout: 1, error: 0 });
  assert.equal(report.files.find(item => item.file.endsWith('01-pass.test.mjs')).status, 'passed');
  const failed = report.files.find(item => item.file.endsWith('02-fail.test.mjs'));
  assert.equal(failed.status, 'failed');
  assert.match(failed.outputTail, /intentional full-test failure/u);
  const timeout = report.files.find(item => item.file.endsWith('03-hang.test.mjs'));
  assert.equal(timeout.status, 'timeout');
  assert.ok(timeout.diagnostic, '超时文件应返回 Worker/定时器等活动资源诊断');
  assert.ok(
    timeout.diagnostic.activeResources.includes('Timeout')
      || timeout.diagnostic.activeHandles.some(handle => handle.type === 'Timeout'),
    JSON.stringify(timeout.diagnostic),
  );
  assert.ok(JSON.parse(readFileSync(reportPath, 'utf8')).files.some(item => item.status === 'timeout'));
  assert.equal(report.tempStorage.cleaned, true);
  assert.deepEqual(report.tempStorage.remaining, { directories: 0, files: 0, bytes: 0 });
});

test('单文件正常、失败和超时都会确认独立子进程退出后再清理临时目录', { timeout: 20_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-full-tree-'));
  const tempBase = join(root, 'temp');
  mkdirSync(join(root, 'test'));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(tempBase);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, 'scripts', 'full-test-diagnostic-preload.mjs'),
    readFileSync(new URL('../scripts/full-test-diagnostic-preload.mjs', import.meta.url)),
  );
  writeFileSync(
    join(root, 'scripts', 'test-temp-root.mjs'),
    readFileSync(new URL('../scripts/test-temp-root.mjs', import.meta.url)),
  );
  writeFileSync(join(root, 'detached-child.cjs'), [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const tempRoot = process.env.CREAONE_TEST_TMP_ROOT;',
    "process.on('SIGTERM', () => {});",
    "fs.writeFileSync(process.env.CREAONE_TEST_CHILD_READY, String(process.pid));",
    'setInterval(() => {',
    '  if (fs.existsSync(tempRoot)) return;',
    '  fs.mkdirSync(tempRoot, { recursive: true });',
    "  fs.writeFileSync(path.join(tempRoot, 'late-artifact.bin'), Buffer.alloc(31));",
    "  fs.writeFileSync(process.env.CREAONE_TEST_LATE_MARKER, 'late-write');",
    '}, 100);',
  ].join('\n'));
  for (const [name, body] of [
    ['normal', ''],
    ['failed', "throw new Error('intentional detached-child failure');"],
  ]) {
    writeFileSync(join(root, 'test', `${name}.test.mjs`), [
      "import { spawn } from 'node:child_process';",
      "import test from 'node:test';",
      "import { fileURLToPath } from 'node:url';",
      `test('${name} file leaves a detached child', () => {`,
      "  const child = spawn(process.execPath, [fileURLToPath(new URL('../detached-child.cjs', import.meta.url))], {",
      "    detached: true, stdio: 'ignore', env: process.env,",
      '  });',
      '  child.unref();',
      body,
      '});',
    ].filter(Boolean).join('\n'));
  }
  writeFileSync(join(root, 'test', 'hang.test.mjs'), [
    "import { spawn } from 'node:child_process';",
    "import { existsSync } from 'node:fs';",
    "import test from 'node:test';",
    "import { fileURLToPath } from 'node:url';",
    "test('spawns an independent child and hangs', { timeout: 60_000 }, async () => {",
    "  const child = spawn(process.execPath, [fileURLToPath(new URL('../detached-child.cjs', import.meta.url))], {",
    "    detached: true, stdio: 'ignore', env: process.env,",
    '  });',
    '  child.unref();',
    '  while (!existsSync(process.env.CREAONE_TEST_CHILD_READY)) {',
    '    await new Promise(resolve => setTimeout(resolve, 10));',
    '  }',
    '  setInterval(() => {}, 1000);',
    '  await new Promise(() => {});',
    '});',
  ].join('\n'));

  const previousEnvironment = {
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    RUNNER_TEMP: process.env.RUNNER_TEMP,
  };
  process.env.TMPDIR = tempBase;
  process.env.TEMP = tempBase;
  process.env.TMP = tempBase;
  delete process.env.RUNNER_TEMP;
  const lateMarker = join(root, 'late-marker.txt');
  const childReady = join(root, 'child-ready.txt');
  process.env.CREAONE_TEST_LATE_MARKER = lateMarker;
  process.env.CREAONE_TEST_CHILD_READY = childReady;
  let report;
  try {
    report = await runFullTests({
      root,
      files: ['test/normal.test.mjs', 'test/failed.test.mjs', 'test/hang.test.mjs'],
      timeoutMs: 1_000,
      concurrency: 3,
      heartbeatMs: 100,
    });
  } finally {
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    delete process.env.CREAONE_TEST_LATE_MARKER;
    delete process.env.CREAONE_TEST_CHILD_READY;
  }

  assert.deepEqual(report.totals, { files: 3, passed: 1, failed: 1, timeout: 1, error: 0 });
  assert.equal(existsSync(childReady), true);
  assert.equal(report.tempStorage.cleaned, true);
  assert.deepEqual(report.tempStorage.remaining, { directories: 0, files: 0, bytes: 0 });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(existsSync(lateMarker), false, '清理后仍有独立子进程存活并写入');
  assert.deepEqual(readdirSync(tempBase), []);
});
