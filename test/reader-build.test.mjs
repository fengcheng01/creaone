import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  WINDOWS_BUILD_BATCH, runWindowsBuildBatch, windowsBuildBatch, windowsCompilerArgs, windowsCompilerSetup,
} from '../scripts/build-reader.mjs';

const notWindows = process.platform !== 'win32';

test('Windows reader 批处理检查 vcvars 退出码并转义路径中的百分号', () => {
  const script = windowsBuildBatch('C:\\VS\\vcvars64.bat', ['/I', 'C:\\100% dir', 'C:\\source file.c']);
  assert.ok(script.includes('call "C:\\VS\\vcvars64.bat" >nul'));
  assert.ok(script.includes('if errorlevel 1 exit /b %errorlevel%'));
  assert.ok(script.includes('"C:\\100%% dir"'));
  assert.ok(script.includes('"C:\\source file.c"'));
});

test('Windows reader 在干净环境选择 vcvars 批处理，预加载 MSVC 时才直接使用 cl.exe', t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-reader-setup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vcvars = join(root, 'vcvars64.bat');
  writeFileSync(vcvars, '@echo off\r\nexit /b 0\r\n');
  const clean = { CREAONE_WINDOWS_VCVARS64: vcvars };
  assert.deepEqual(windowsCompilerSetup(clean), { direct: false, vcvars });
  assert.deepEqual(windowsCompilerSetup({ ...clean, VCToolsInstallDir: 'C:\\VS\\', INCLUDE: 'C:\\SDK' }), { direct: true });
});

test('Windows reader 编译参数启用 MSVC 的 C11 原子支持', () => {
  const args = windowsCompilerArgs('C:\\build', 'C:\\source\\artifact-reader.c', 'C:\\build\\artifact-reader.dll');
  assert.ok(args.includes('/std:c11'));
  assert.ok(args.includes('/experimental:c11atomics'));
});

test('Windows reader 在干净环境经 cmd.exe 初始化 MSVC 并传递编译参数', { skip: notWindows }, t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-reader-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'build dir');
  const bin = join(root, 'tool chain');
  const include = join(root, 'include dir');
  mkdirSync(dir);
  mkdirSync(bin);
  mkdirSync(include);
  const log = join(root, 'fake-cl.log');
  const vcvars = join(root, 'fake vcvars.cmd');
  writeFileSync(vcvars, [
    '@echo off',
    'set "FAKE_VCVARS=initialized"',
    'set "PATH=' + bin + ';%PATH%"',
    'exit /b 0',
    '',
  ].join('\r\n'));
  writeFileSync(join(bin, 'fake-cl.cmd'), [
    '@echo off',
    '> "' + log + '" echo VCVARS=%FAKE_VCVARS%',
    '>> "' + log + '" echo ARGS=%*',
    'exit /b 0',
    '',
  ].join('\r\n'));
  const env = { ...process.env };
  for (const name of ['VCToolsInstallDir', 'INCLUDE', 'LIB', 'LIBPATH', 'VCINSTALLDIR', 'VSINSTALLDIR']) delete env[name];
  const output = join(dir, 'artifact-reader.dll');
  const compilerArgs = ['/nologo', '/LD', '/O2', '/std:c11', '/W4', '/I', include, join(dir, 'source file.c'),
    '/link', '/OUT:' + output];

  const batch = runWindowsBuildBatch(vcvars, compilerArgs, dir, { compiler: 'fake-cl.cmd', env });
  assert.equal(batch, join(dir, WINDOWS_BUILD_BATCH));
  const lines = readFileSync(log, 'utf8').trim().split(/\r?\n/u);
  assert.equal(lines[0], 'VCVARS=initialized');
  assert.match(lines[1], /^ARGS=/u);
  for (const arg of ['/nologo', '/LD', '/O2', '/std:c11', '/W4', include, join(dir, 'source file.c'), '/link', '/OUT:' + output]) {
    assert.ok(lines[1].includes('"' + arg + '"'), '应把编译参数完整传给 cl.exe：' + arg);
  }
});

test('Windows reader 批处理初始化失败时返回非零退出码', { skip: notWindows }, t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-reader-build-fail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vcvars = join(root, 'fail vcvars.cmd');
  writeFileSync(vcvars, '@echo off\r\nexit /b 5\r\n');
  assert.throws(
    () => runWindowsBuildBatch(vcvars, ['/nologo'], root),
    error => error.status === 5,
  );
});
