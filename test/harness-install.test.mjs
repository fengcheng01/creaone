import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { resolveCliExecutable } from '../src/platform/process.ts';
import { installHarness, npmGlobalExecutableCandidates, parseNpmGlobalPrefix } from '../src/runtime/harnesses/install.ts';
import { startRuntime } from './runtime-test-support.mjs';

const windows = process.platform === 'win32';
const npmCommand = 'npm install -g --force --ignore-scripts --no-audit --no-fund @openai/codex@latest';

test('npm 全局入口按目标平台从同一 prefix 定位，不接受相对目录回退 PATH', () => {
  assert.deepEqual(
    npmGlobalExecutableCandidates('C:\\Users\\tester\\AppData\\Roaming\\npm', 'mimo', 'win32'),
    ['C:\\Users\\tester\\AppData\\Roaming\\npm\\mimo.cmd'],
  );
  assert.deepEqual(
    npmGlobalExecutableCandidates('/opt/node', 'qodercn', 'linux'),
    ['/opt/node/bin/qodercn'],
  );
  assert.deepEqual(npmGlobalExecutableCandidates('/opt/node', 'qoder', 'darwin'), ['/opt/node/bin/qoder']);
  assert.deepEqual(npmGlobalExecutableCandidates('relative/npm', 'mimo', 'win32'), []);
  assert.equal(parseNpmGlobalPrefix('npm warn config\r\nC:\\Users\\tester\\AppData\\Roaming\\npm\r\n', 'win32'),
    'C:\\Users\\tester\\AppData\\Roaming\\npm');
  assert.equal(parseNpmGlobalPrefix('/usr/local\n', 'darwin'), '/usr/local');
  assert.equal(parseNpmGlobalPrefix('relative/path\n', 'linux'), null);
});

test('MiMo 首次下载使用独立超时，失败不进入 ACP，且可被取消', { timeout: 60_000 }, async t => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-mimo-install-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const bin = join(temp, 'bin');
  const global = join(temp, 'global');
  const globalBin = windows ? global : join(global, 'bin');
  const marker = join(temp, 'downloaded');
  const acpCalled = join(temp, 'acp-called');
  mkdirSync(bin);
  mkdirSync(globalBin, { recursive: true });
  fakeCli(bin, 'npm', {
    batch: [`if "%~1"=="prefix" (echo ${global} & exit /b 0)`, 'exit /b 0'],
    posix: [`if [ "$1" = "prefix" ]; then echo "${global}"; exit 0; fi`, 'exit 0'],
  });
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH');
  const originalPath = process.env[pathKey];
  process.env[pathKey] = [bin, originalPath].filter(Boolean).join(delimiter);
  t.after(() => { process.env[pathKey] = originalPath; });

  // 13 秒成功证明首次下载已经和 12 秒 ACP 握手超时分离。
  fakeCli(globalBin, 'mimo', {
    batch: [
      'if not "%~1"=="--version" exit /b 1',
      `if not exist "${marker}" ping -n 14 127.0.0.1 >nul`,
      `if not exist "${marker}" type nul > "${marker}"`,
      'echo mimo-cli 1.4.0',
      'exit /b 0',
    ],
    posix: [
      'if [ "$1" != "--version" ]; then exit 1; fi',
      `if [ ! -e "${marker}" ]; then sleep 13; touch "${marker}"; fi`,
      'echo "mimo-cli 1.4.0"',
    ],
  });
  const installed = await installHarness('mimo-code', AbortSignal.timeout(30_000));
  assert.equal(installed.installed, true);
  assert.match(installed.executablePath, /mimo(?:\.cmd)?$/u);

  // 下载命令确实失败时在安装阶段直接报告，不允许继续运行 ACP。
  fakeCli(globalBin, 'mimo', {
    batch: [
      `if "%~1"=="acp" (echo called > "${acpCalled}" & exit /b 0)`,
      'echo download failed 1>&2',
      'exit /b 1',
    ],
    posix: [
      `if [ "$1" = "acp" ]; then echo called > "${acpCalled}"; exit 0; fi`,
      'echo "download failed" >&2',
      'exit 1',
    ],
  });
  await assert.rejects(installHarness('mimo-code', AbortSignal.timeout(10_000)), /MiMo Code 首次下载失败/u);
  assert.equal(existsSync(acpCalled), false);

  // 超时和外部取消都必须在首次下载命令处结束，不能落入后续 ACP 握手。
  fakeCli(globalBin, 'mimo', {
    batch: [
      `if "%~1"=="acp" (echo called > "${acpCalled}" & exit /b 0)`,
      'ping -n 30 127.0.0.1 >nul',
      'echo mimo-cli 1.4.0',
    ],
    posix: [
      `if [ "$1" = "acp" ]; then echo called > "${acpCalled}"; exit 0; fi`,
      'sleep 30',
      'echo "mimo-cli 1.4.0"',
    ],
  });
  await assert.rejects(installHarness('mimo-code', AbortSignal.timeout(10_000), { mimoFirstRunTimeoutMs: 80 }),
    /MiMo Code 首次下载超时/u);
  const controller = new AbortController();
  const pending = installHarness('mimo-code', controller.signal);
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(existsSync(acpCalled), false);
});

// 假 npm 与假 codex：只回显固定输出，不联网、不改动全局包。目录里出现 fail 标记时 npm 以非零退出。
function fakeCli(directory, name, lines) {
  const file = join(directory, windows ? name + '.cmd' : name);
  const source = windows ? ['@echo off', ...lines.batch].join('\r\n') + '\r\n' : ['#!/bin/sh', ...lines.posix].join('\n') + '\n';
  writeFileSync(file, source, { mode: 0o755 });
  if (!windows) chmodSync(file, 0o755);
}

test('引擎一键安装只执行固定的 npm 命令，按目标可执行文件是否就位判定结果', { timeout: 60_000 }, async t => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-harness-install-')));
  const bin = join(temp, 'bin');
  const global = join(temp, 'global');
  const globalBin = windows ? global : join(global, 'bin');
  const empty = join(temp, 'empty');
  mkdirSync(bin);
  mkdirSync(globalBin, { recursive: true });
  mkdirSync(empty);
  const fallbackEnv = { ...process.env, PATH: '' };
  const finderNpm = process.platform === 'darwin' ? resolveCliExecutable('npm', '', fallbackEnv) : null;
  const finderCodex = process.platform === 'darwin' ? resolveCliExecutable('codex', '', fallbackEnv) : null;
  const marker = join(bin, 'fail');
  fakeCli(bin, 'npm', {
    batch: [
      `if "%~1"=="prefix" (echo ${global} & exit /b 0)`,
      'echo npm warn deprecated',
      `if exist "${marker}" (echo npm error 403 Forbidden & exit /b 1)`,
      'exit /b 0',
    ],
    posix: [
      `if [ "$1" = "prefix" ]; then echo "${global}"; exit 0; fi`,
      'echo "npm warn deprecated"',
      `if [ -e "${marker}" ]; then echo "npm error 403 Forbidden" >&2; exit 1; fi`,
    ],
  });
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(temp, { recursive: true, force: true });
  });
  runtime = await startRuntime({ host: createKeychain(), home: join(temp, 'data') });
  const api = async (path, body, method = 'POST') => (await fetch(runtime.config.baseUrl + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
  })).json();
  // 安装逻辑按 PATH 查找 npm 与目标引擎：请求期间把 PATH 指向临时目录，结果不受本机已装工具影响。
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH');
  const originalPath = process.env[pathKey];
  const install = async (id, body = {}, searchPath = bin) => {
    process.env[pathKey] = searchPath;
    try {
      return await api('/harnesses/' + id + '/install', body);
    } finally {
      process.env[pathKey] = originalPath;
    }
  };

  assert.equal((await install('creaone-native')).code, 40001);
  assert.equal((await install('missing')).code, 40401);
  assert.equal((await install('codex', { package: 'anything' })).code, 40001);
  // macOS 安装版会按 Finder 启动场景补入 Homebrew 等系统目录；本机存在这些 npm 时，
  // 空 PATH 不再代表“未安装 npm”，也不能让测试调用真实全局安装。
  if (!finderNpm) {
    const noNpm = await install('codex', {}, empty);
    assert.equal(noNpm.code, 40001);
    assert.equal(noNpm.message, '未找到 npm，请先安装 Node.js / npm 后再试');
  }

  // npm 正常结束但目标可执行文件没有出现：如实报告未安装。
  const absent = await install('codex');
  assert.equal(absent.code, 0, absent.message);
  assert.deepEqual(absent.data.result, { installed: false, command: npmCommand, output: 'npm warn deprecated', executablePath: null });
  assert.equal(absent.data.harness.id, 'codex');
  if (finderCodex) assert.equal(absent.data.harness.executablePath, finderCodex);
  else assert.equal(absent.data.harness.available, false);

  // npm 失败且目标未就位：以安装失败返回，并带上输出末尾作为原因。
  writeFileSync(marker, '');
  const failed = await install('codex');
  assert.equal(failed.code, 50001);
  assert.match(failed.message, /^安装失败：[\s\S]*403 Forbidden$/u);
  rmSync(marker);

  // 目标可执行文件就位即视为成功，同时返回可执行路径与重新探测出的引擎状态。
  // PATH 中的旧同名入口故意保留，安装器仍必须选择实际 npm 全局目录里的新版本。
  fakeCli(bin, 'codex', { batch: ['echo codex-cli 0.1.0'], posix: ['echo "codex-cli 0.1.0"'] });
  fakeCli(globalBin, 'codex', { batch: ['echo codex-cli 0.50.0'], posix: ['echo "codex-cli 0.50.0"'] });
  const done = await install('codex');
  assert.equal(done.code, 0, done.message);
  assert.equal(done.data.result.installed, true);
  assert.equal(done.data.result.command, npmCommand);
  assert.equal(done.data.result.executablePath, realpathSync.native(join(globalBin, windows ? 'codex.cmd' : 'codex')));
  assert.equal(done.data.harness.id, 'codex');
  assert.equal(done.data.harness.available, true);
  assert.equal(done.data.harness.version, '0.50.0');

  // 重启后 PATH 仍不包含 npm 全局目录，也必须继续使用安装器保存的绝对入口。
  await runtime.close();
  process.env[pathKey] = empty;
  try {
    runtime = await startRuntime({ host: createKeychain(), home: join(temp, 'data') });
    const persisted = await api('/harnesses', undefined, 'GET');
    assert.equal(persisted.data.find(item => item.id === 'codex').version, '0.50.0');
    assert.equal(persisted.data.find(item => item.id === 'codex').executablePath,
      realpathSync.native(join(globalBin, windows ? 'codex.cmd' : 'codex')));
  } finally {
    process.env[pathKey] = originalPath;
  }

  // 用户手动指定的旧入口优先级更高；再次一键安装不能把配置覆盖成自动安装路径。
  const manualPath = realpathSync.native(join(bin, windows ? 'codex.cmd' : 'codex'));
  const manual = await api('/harnesses/codex/config', { executablePath: manualPath }, 'PATCH');
  assert.equal(manual.data.executablePath, manualPath);
  const reinstalled = await install('codex');
  assert.equal(reinstalled.data.result.executablePath,
    realpathSync.native(join(globalBin, windows ? 'codex.cmd' : 'codex')));
  assert.equal(reinstalled.data.harness.executablePath, manualPath);
  assert.equal(reinstalled.data.harness.version, '0.1.0');

  // Qoder 的 npm 兼容包依赖 postinstall，安装白名单单独放行脚本，其他引擎仍保持禁用。
  fakeCli(globalBin, 'qoder', { batch: ['echo qoder-cli 1.1.112'], posix: ['echo "qoder-cli 1.1.112"'] });
  const qoder = await install('qoder');
  assert.equal(qoder.code, 0, qoder.message);
  assert.equal(qoder.data.result.installed, true);
  assert.equal(qoder.data.result.command, 'npm install -g --force --no-audit --no-fund @qoder-ai/qodercli@latest');
  assert.equal(qoder.data.result.executablePath, realpathSync.native(join(globalBin, windows ? 'qoder.cmd' : 'qoder')));

  fakeCli(globalBin, 'qodercn', {
    batch: ['echo qoder-cn-cli 1.2.0'],
    posix: ['echo "qoder-cn-cli 1.2.0"'],
  });
  const qoderCn = await install('qoder-cn');
  assert.equal(qoderCn.code, 0, qoderCn.message);
  assert.equal(qoderCn.data.result.installed, true);
  assert.equal(qoderCn.data.result.command, 'npm install -g --force --no-audit --no-fund @qodercn-ai/qoderclicn@latest');
  assert.equal(qoderCn.data.result.executablePath,
    realpathSync.native(join(globalBin, windows ? 'qodercn.cmd' : 'qodercn')));
  assert.equal(qoderCn.data.harness.id, 'qoder-cn');

  // 清除手动路径后，后续重装失败必须保留安装器上次验证成功的自动入口。
  const automatic = await api('/harnesses/codex/config', { executablePath: '' }, 'PATCH');
  assert.equal(automatic.code, 0, automatic.message);
  assert.equal(automatic.data.executablePath, realpathSync.native(join(globalBin, windows ? 'codex.cmd' : 'codex')));
  writeFileSync(marker, 'failed');
  assert.equal((await install('codex')).code, 50001, '旧版本仍在时，安装失败不能报成功');
  process.env[pathKey] = empty;
  try {
    const afterFailure = await api('/harnesses', undefined, 'GET');
    const preserved = afterFailure.data.find(item => item.id === 'codex');
    assert.equal(preserved.available, true);
    assert.equal(preserved.version, '0.50.0');
    assert.equal(preserved.executablePath,
      realpathSync.native(join(globalBin, windows ? 'codex.cmd' : 'codex')));
  } finally {
    process.env[pathKey] = originalPath;
  }
  assert.equal((await api('/harnesses/codex/upgrade', { command: 'anything' })).code, 40001);
  assert.equal(process.env[pathKey], originalPath);
});

test('npm 网络超时后自动换源重试，全部失败时给出可读的网络提示', { timeout: 60_000 }, async t => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-npm-fallback-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const bin = join(temp, 'bin');
  const global = join(temp, 'global');
  const globalBin = windows ? global : join(global, 'bin');
  mkdirSync(bin);
  mkdirSync(globalBin, { recursive: true });
  fakeCli(globalBin, 'pi', { batch: ['echo pi 1.10.0'], posix: ['echo "pi 1.10.0"'] });
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH');
  const originalPath = process.env[pathKey];
  process.env[pathKey] = [bin, originalPath].filter(Boolean).join(delimiter);
  t.after(() => { process.env[pathKey] = originalPath; });

  // 默认源连接超时后换到国内镜像重试，命令记录实际使用的源。
  fakeCli(bin, 'npm', {
    batch: [
      'if "%~1"=="config" (echo https://registry.npmjs.org/ & exit /b 0)',
      `if "%~1"=="prefix" (echo ${global} & exit /b 0)`,
      'if "%~1"=="install" (',
      '  echo %* | findstr /C:"--registry=https://registry.npmmirror.com" >nul',
      '  if not errorlevel 1 exit /b 0',
      '  echo npm error code ETIMEDOUT 1>&2',
      '  exit /b 1',
      ')',
      'exit /b 0',
    ],
    posix: [
      'if [ "$1" = "config" ]; then echo "https://registry.npmjs.org/"; exit 0; fi',
      `if [ "$1" = "prefix" ]; then echo "${global}"; exit 0; fi`,
      'if [ "$1" = "install" ]; then',
      '  case " $* " in *" --registry=https://registry.npmmirror.com "*) exit 0;; esac',
      '  echo "npm error code ETIMEDOUT" >&2',
      '  exit 1',
      'fi',
      'exit 0',
    ],
  });
  const installed = await installHarness('pi', AbortSignal.timeout(30_000));
  assert.equal(installed.installed, true);
  assert.equal(installed.command,
    'npm install -g --force --ignore-scripts --no-audit --no-fund @earendil-works/pi-coding-agent@latest ' +
    '--registry=https://registry.npmmirror.com');
  assert.match(installed.executablePath, /pi(?:\.cmd)?$/u);

  // 用户已配置镜像源时，超时后改回官方源，不把请求重复打到同一地址。
  fakeCli(bin, 'npm', {
    batch: [
      'if "%~1"=="config" (echo https://registry.npmmirror.com/ & exit /b 0)',
      `if "%~1"=="prefix" (echo ${global} & exit /b 0)`,
      'if "%~1"=="install" (',
      '  echo %* | findstr /C:"--registry=https://registry.npmjs.org" >nul',
      '  if not errorlevel 1 exit /b 0',
      '  echo npm error code ETIMEDOUT 1>&2',
      '  exit /b 1',
      ')',
      'exit /b 0',
    ],
    posix: [
      'if [ "$1" = "config" ]; then echo "https://registry.npmmirror.com/"; exit 0; fi',
      `if [ "$1" = "prefix" ]; then echo "${global}"; exit 0; fi`,
      'if [ "$1" = "install" ]; then',
      '  case " $* " in *" --registry=https://registry.npmjs.org "*) exit 0;; esac',
      '  echo "npm error code ETIMEDOUT" >&2',
      '  exit 1',
      'fi',
      'exit 0',
    ],
  });
  const official = await installHarness('pi', AbortSignal.timeout(30_000));
  assert.equal(official.installed, true);
  assert.match(official.command, /--registry=https:\/\/registry\.npmjs\.org$/u);

  // 两个源都超时时，错误开头直接说明网络原因和已尝试的源，而不是只丢一整段 npm 警告。
  fakeCli(bin, 'npm', {
    batch: [
      'if "%~1"=="config" (echo https://registry.npmjs.org/ & exit /b 0)',
      'echo npm warn using --force Recommended protections disabled. 1>&2',
      'echo npm error code ETIMEDOUT 1>&2',
      'exit /b 1',
    ],
    posix: [
      'if [ "$1" = "config" ]; then echo "https://registry.npmjs.org/"; exit 0; fi',
      'echo "npm warn using --force Recommended protections disabled." >&2',
      'echo "npm error code ETIMEDOUT" >&2',
      'exit 1',
    ],
  });
  await assert.rejects(installHarness('pi', AbortSignal.timeout(30_000)), error => {
    assert.equal(error.code, 50001);
    assert.match(error.message,
      /^安装失败：访问 npm 源超时（ETIMEDOUT）（已尝试 https:\/\/registry\.npmjs\.org、https:\/\/registry\.npmmirror\.com）/u);
    return true;
  });
});
