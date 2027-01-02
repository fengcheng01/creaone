import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
