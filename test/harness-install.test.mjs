import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from '../src/runtime/server.ts';

const windows = process.platform === 'win32';
const npmCommand = 'npm install -g --force --ignore-scripts --no-audit --no-fund @openai/codex@latest';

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
  const empty = join(temp, 'empty');
  mkdirSync(bin);
  mkdirSync(empty);
  const marker = join(bin, 'fail');
  fakeCli(bin, 'npm', {
    batch: ['echo npm warn deprecated', `if exist "${marker}" (echo npm error 403 Forbidden & exit /b 1)`, 'exit /b 0'],
    posix: ['echo "npm warn deprecated"', `if [ -e "${marker}" ]; then echo "npm error 403 Forbidden" >&2; exit 1; fi`],
  });
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(temp, { recursive: true, force: true });
  });
  runtime = await startRuntime({ host: createKeychain(), home: join(temp, 'data') });
  const api = async (path, body) => (await fetch(runtime.config.baseUrl + path, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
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
  const noNpm = await install('codex', {}, empty);
  assert.equal(noNpm.code, 40001);
  assert.equal(noNpm.message, '未找到 npm，请先安装 Node.js / npm 后再试');

  // npm 正常结束但目标可执行文件没有出现：如实报告未安装。
  const absent = await install('codex');
  assert.equal(absent.code, 0, absent.message);
  assert.deepEqual(absent.data.result, { installed: false, command: npmCommand, output: 'npm warn deprecated', executablePath: null });
  assert.equal(absent.data.harness.id, 'codex');
  assert.equal(absent.data.harness.available, false);

  // npm 失败且目标未就位：以安装失败返回，并带上输出末尾作为原因。
  writeFileSync(marker, '');
  const failed = await install('codex');
  assert.equal(failed.code, 50001);
  assert.match(failed.message, /^安装失败：[\s\S]*403 Forbidden$/u);
  rmSync(marker);

  // 目标可执行文件就位即视为成功，同时返回可执行路径与重新探测出的引擎状态。
  fakeCli(bin, 'codex', { batch: ['echo codex-cli 0.50.0'], posix: ['echo "codex-cli 0.50.0"'] });
  const done = await install('codex');
  assert.equal(done.code, 0, done.message);
  assert.equal(done.data.result.installed, true);
  assert.equal(done.data.result.command, npmCommand);
  assert.equal(done.data.result.executablePath, realpathSync.native(join(bin, windows ? 'codex.cmd' : 'codex')));
  assert.equal(done.data.harness.id, 'codex');
  assert.equal(done.data.harness.available, true);
  assert.equal(done.data.harness.version, '0.50.0');

  // Qoder 的 npm 兼容包依赖 postinstall，安装白名单单独放行脚本，其他引擎仍保持禁用。
  fakeCli(bin, 'qoder', { batch: ['echo qoder-cli 1.1.112'], posix: ['echo "qoder-cli 1.1.112"'] });
  const qoder = await install('qoder');
  assert.equal(qoder.code, 0, qoder.message);
  assert.equal(qoder.data.result.installed, true);
  assert.equal(qoder.data.result.command, 'npm install -g --force --no-audit --no-fund @qoder-ai/qodercli@latest');
  assert.equal(qoder.data.result.executablePath, realpathSync.native(join(bin, windows ? 'qoder.cmd' : 'qoder')));

  writeFileSync(marker, 'failed');
  assert.equal((await install('codex')).code, 50001, '旧版本仍在时，安装失败不能报成功');
  assert.equal((await api('/harnesses/codex/upgrade', { command: 'anything' })).code, 40001);
  assert.equal(process.env[pathKey], originalPath);
});
