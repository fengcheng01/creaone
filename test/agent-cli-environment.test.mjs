import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import {
  agentCliEnvironment, refreshAgentCliEnvironment, resolveCliExecutable, runProcess, spawnCliProcess,
} from '../src/platform/process.ts';
import { within } from '../src/platform/paths.ts';
import {
  cachedCliLaunchFailure, clearCliLaunchFailureCache, rememberCliLaunchFailure,
} from '../src/runtime/harnesses/cli-launch.ts';
import { HarnessRegistry, probeCli } from '../src/runtime/harnesses/registry.ts';

const finderPath = '/usr/bin:/bin:/usr/sbin:/sbin';
const systemBrewDirs = ['/opt/homebrew/bin', '/usr/local/bin'];
const macOnly = { skip: process.platform !== 'darwin' };

function sandbox(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-agent-cli-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function executable(path, source) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source, { mode: 0o755 });
  return path;
}

test('macOS 补全保留继承 PATH，只补充存在目录并过滤空项、相对项与工作区', macOnly, (t) => {
  const home = sandbox(t);
  const localBin = join(home, '.local', 'bin');
  const npmBin = join(home, '.npm-global', 'bin');
  const extraBin = join(home, 'homebrew-sim');
  const missingBin = join(home, 'does-not-exist');
  const workspace = join(home, 'workspace');
  for (const directory of [localBin, npmBin, extraBin, workspace]) mkdirSync(directory, { recursive: true });
  const input = { HOME: home, PATH: `:relative/bin:${workspace}:/usr/bin:/usr/bin:/bin:` };
  const result = agentCliEnvironment(input, {
    platform: 'darwin', home, excludedRoots: [workspace], extraDirs: [extraBin, missingBin],
  });
  const entries = result.PATH.split(delimiter);
  assert.ok(!entries.includes(''));
  assert.ok(!entries.includes('relative/bin'));
  assert.ok(!entries.some((entry) => within(workspace, entry)));
  assert.ok(!entries.includes(missingBin));
  assert.equal(entries.filter((entry) => entry === '/usr/bin').length, 1);
  assert.ok(entries.includes(localBin));
  assert.ok(entries.includes(npmBin));
  assert.ok(entries.includes(extraBin));
  // 继承 PATH 优先于补充目录
  assert.ok(entries.indexOf('/usr/bin') < entries.indexOf(localBin));
  // 不修改调用方传入的环境对象
  assert.equal(input.PATH, `:relative/bin:${workspace}:/usr/bin:/usr/bin:/bin:`);
});

test('非 macOS 平台保持原有环境不变', () => {
  const env = { PATH: finderPath, HOME: '/tmp/example' };
  assert.equal(agentCliEnvironment(env, { platform: 'linux' }), env);
});

test('Finder PATH 下可找到 npm 全局脚本，并由补全 PATH 中的 Node 启动 Codex', macOnly, async (t) => {
  const home = sandbox(t);
  const localBin = join(home, '.local', 'bin');
  const npmBin = join(home, '.npm-global', 'bin');
  mkdirSync(localBin, { recursive: true });
  mkdirSync(npmBin, { recursive: true });
  symlinkSync(process.execPath, join(localBin, 'node'));
  const codex = executable(join(npmBin, 'codex'), '#!/usr/bin/env node\nconsole.log("codex 1.2.3")\n');
  const options = {
    platform: 'darwin', home, excludedRoots: [...systemBrewDirs],
  };
  const env = agentCliEnvironment({ HOME: home, PATH: finderPath }, options);
  assert.equal(resolveCliExecutable('codex', '', { HOME: home, PATH: finderPath }, options), codex);
  const result = await runProcess(codex, ['--version'], home, AbortSignal.timeout(20_000), 15_000, env);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /codex 1\.2\.3/u);
});

test('Codex 子进程同时获得补全 PATH、Node 与原有凭据环境', macOnly, async (t) => {
  const home = sandbox(t);
  const localBin = join(home, '.local', 'bin');
  const npmBin = join(home, '.npm-global', 'bin');
  mkdirSync(localBin, { recursive: true });
  mkdirSync(npmBin, { recursive: true });
  symlinkSync(process.execPath, join(localBin, 'node'));
  const codex = executable(join(npmBin, 'codex'),
    '#!/usr/bin/env node\nprocess.stdout.write(process.env.CREAONE_TEST_CREDENTIAL ?? "missing")\n');
  const child = spawnCliProcess(codex, [], {
    env: { HOME: home, PATH: '', CREAONE_TEST_CREDENTIAL: 'preserved' },
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { output += chunk; });
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(exitCode, 0);
  assert.equal(output, 'preserved');
});

test('工作区目录即使出现在 PATH 中也不会替换 Agent 脚本的解释器', macOnly, async (t) => {
  const home = sandbox(t);
  const workspace = join(home, 'project');
  const localBin = join(home, '.local', 'bin');
  const npmBin = join(home, '.npm-global', 'bin');
  const workspaceBin = join(workspace, 'bin');
  mkdirSync(localBin, { recursive: true });
  mkdirSync(npmBin, { recursive: true });
  mkdirSync(workspaceBin, { recursive: true });
  symlinkSync(process.execPath, join(localBin, 'node'));
  executable(join(workspaceBin, 'node'), '#!/bin/sh\necho hijacked\nexit 99\n');
  const codex = executable(join(npmBin, 'codex'), '#!/usr/bin/env node\nprocess.stdout.write("safe")\n');
  const child = spawnCliProcess(codex, [], {
    cwd: workspace,
    env: { HOME: home, PATH: `${workspaceBin}:${finderPath}` },
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => { output += chunk; });
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(exitCode, 0);
  assert.equal(output, 'safe');
});

test('移除 Node 后仍能找到 Codex，但启动失败而非误报未安装', macOnly, async (t) => {
  const home = sandbox(t);
  const localBin = join(home, '.local', 'bin');
  const npmBin = join(home, '.npm-global', 'bin');
  mkdirSync(localBin, { recursive: true });
  mkdirSync(npmBin, { recursive: true });
  const node = join(localBin, 'node');
  symlinkSync(process.execPath, node);
  const codex = executable(join(npmBin, 'codex'), '#!/usr/bin/env node\nconsole.log("codex 1.2.3")\n');
  const options = {
    platform: 'darwin', home,
    excludedRoots: [...systemBrewDirs, '/usr/bin', '/bin', '/usr/sbin', '/sbin'],
  };
  const input = { HOME: home, PATH: '' };
  const present = agentCliEnvironment(input, options);
  assert.equal((await runProcess(codex, ['--version'], home, AbortSignal.timeout(5000), 3000, present)).exitCode, 0);
  rmSync(node);
  const missing = agentCliEnvironment(input, options);
  // 仍然找得到脚本，因此不是“没找到 CLI”。
  assert.equal(resolveCliExecutable('codex', '', input, options), codex);
  const result = await runProcess(codex, ['--version'], home, AbortSignal.timeout(5000), 3000, missing);
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stdout + result.stderr, /node/iu);
});

test('手填可执行文件路径优先于 PATH 中的同名入口', macOnly, (t) => {
  const home = sandbox(t);
  const npmBin = join(home, '.npm-global', 'bin');
  mkdirSync(npmBin, { recursive: true });
  executable(join(npmBin, 'codex'), '#!/bin/sh\necho from-path\n');
  const manual = executable(join(home, 'custom-bin', 'codex'), '#!/bin/sh\necho manual\n');
  const options = { platform: 'darwin', home, excludedRoots: [...systemBrewDirs] };
  const resolved = resolveCliExecutable('codex', manual, { HOME: home, PATH: finderPath }, options);
  assert.equal(resolved, manual);
});

test('临时目录中的 Homebrew 原生二进制可被解析并运行', macOnly, async (t) => {
  const home = sandbox(t);
  const extraBin = join(home, 'opt-homebrew-sim', 'bin');
  mkdirSync(extraBin, { recursive: true });
  const tool = executable(join(extraBin, 'native-tool'), '#!/bin/sh\necho 2.0.0\n');
  const options = { platform: 'darwin', home, extraDirs: [extraBin], excludedRoots: [...systemBrewDirs] };
  const env = agentCliEnvironment({ HOME: home, PATH: finderPath }, options);
  assert.equal(resolveCliExecutable('native-tool', '', { HOME: home, PATH: finderPath }, options), tool);
  const result = await runProcess(tool, ['--version'], home, AbortSignal.timeout(5000), 3000, env);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /2\.0\.0/u);
});

test('带自定义 npm 前缀时按限时探测结果补充全局 bin', macOnly, async (t) => {
  const home = sandbox(t);
  const localBin = join(home, '.local', 'bin');
  mkdirSync(localBin, { recursive: true });
  const prefix = join(home, 'custom-npm-prefix');
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  const tool = executable(join(prefix, 'bin', 'creaone-test-tool'), '#!/bin/sh\necho ok\n');
  executable(join(localBin, 'npm'), `#!/bin/sh\necho "${prefix}"\n`);
  const env = { HOME: home, PATH: finderPath };
  await refreshAgentCliEnvironment({
    env, home, platform: 'darwin', force: true, excludedRoots: [...systemBrewDirs],
  });
  const options = { platform: 'darwin', home, excludedRoots: [...systemBrewDirs] };
  const resolved = agentCliEnvironment(env, options);
  assert.ok(resolved.PATH.split(delimiter).includes(join(prefix, 'bin')));
  assert.equal(resolveCliExecutable('creaone-test-tool', '', env, options), tool);
});

test('已找到可执行文件但解释器缺失时给出启动失败而非未安装', macOnly, async (t) => {
  const home = sandbox(t);
  const broken = executable(join(home, 'broken-cli'), '#!/usr/bin/env creaone-missing-node-xyz\n');
  const info = await probeCli(
    { id: 'codex', name: 'Codex', capabilities: {} },
    'codex',
    { executablePath: broken },
    false,
    AbortSignal.timeout(5000),
  );
  assert.equal(info.executablePath, realpathSync.native(broken));
  assert.equal(info.available, false);
  assert.match(info.reason, /无法启动/u);
  assert.doesNotMatch(info.reason, /未找到/u);
});

test('自动探测到入口但启动失败时区分未安装与无法启动', macOnly, async (t) => {
  const home = sandbox(t);
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
  process.env.HOME = home;
  t.after(() => {
    process.env.PATH = saved.PATH;
    process.env.HOME = saved.HOME;
  });
  // 126：入口文件存在且可执行，但解释器/运行环境不完整，--version 无法正常退出。
  const exit126 = executable(join(bin, 'creaone-exit-126'), '#!/bin/sh\nexit 126\n');
  process.env.PATH = bin;
  const failed = await probeCli(
    { id: 'codex', name: 'Codex', capabilities: {} },
    'creaone-exit-126',
    {},
    false,
    AbortSignal.timeout(5000),
  );
  assert.equal(failed.available, false);
  assert.equal(realpathSync.native(failed.executablePath), realpathSync.native(exit126));
  assert.match(failed.reason, /已找到可执行文件但无法启动/u);
  assert.doesNotMatch(failed.reason, /未找到/u);
  // ENOENT 但脚本本体存在：解释器缺失同样是“无法启动”，不能报未安装。
  const missingInterpreter = executable(join(bin, 'creaone-missing-node'), '#!/usr/bin/env creaone-missing-node-xyz\n');
  const broken = await probeCli(
    { id: 'codex', name: 'Codex', capabilities: {} },
    'creaone-missing-node',
    {},
    false,
    AbortSignal.timeout(5000),
  );
  assert.equal(broken.available, false);
  assert.equal(realpathSync.native(broken.executablePath), realpathSync.native(missingInterpreter));
  assert.match(broken.reason, /已找到可执行文件但无法启动/u);
  assert.doesNotMatch(broken.reason, /未找到/u);
  // 确实没有入口时仍然报未找到。
  const missing = await probeCli(
    { id: 'codex', name: 'Codex', capabilities: {} },
    'creaone-not-installed-cli',
    {},
    false,
    AbortSignal.timeout(5000),
  );
  assert.equal(missing.available, false);
  assert.equal(missing.executablePath, null);
  assert.match(missing.reason, /未找到可执行文件/u);
});

test('自动探测跳过无法启动的首个 CLI，继续验证后续安装入口', macOnly, async (t) => {
  const home = sandbox(t);
  const firstBin = join(home, 'first-bin');
  const secondBin = join(home, 'second-bin');
  mkdirSync(firstBin, { recursive: true });
  mkdirSync(secondBin, { recursive: true });
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
  process.env.HOME = home;
  t.after(() => {
    process.env.PATH = saved.PATH;
    process.env.HOME = saved.HOME;
  });
  executable(join(firstBin, 'creaone-auto-agent'), '#!/bin/sh\necho "interpreter unavailable" >&2\nexit 126\n');
  const working = executable(join(secondBin, 'creaone-auto-agent'), '#!/bin/sh\necho "auto-agent 2.4.0"\n');
  process.env.PATH = [firstBin, secondBin].join(delimiter);
  const info = await probeCli(
    { id: 'codex', name: 'Codex', capabilities: {} },
    'creaone-auto-agent',
    {},
    true,
    AbortSignal.timeout(5000),
  );
  assert.equal(info.available, true, info.reason);
  assert.equal(info.executablePath, realpathSync.native(working));
  assert.equal(info.version, '2.4.0');
  assert.equal(info.reason, null);
});

test('相同安全拦截入口在文件未变时不会再次启动，文件变化后重新验证', macOnly, async (t) => {
  clearCliLaunchFailureCache();
  t.after(() => clearCliLaunchFailureCache());
  const home = sandbox(t);
  const firstBin = join(home, 'first-bin');
  const secondBin = join(home, 'second-bin');
  mkdirSync(firstBin, { recursive: true });
  mkdirSync(secondBin, { recursive: true });
  const counter = join(home, 'launches.log');
  const first = executable(join(firstBin, 'creaone-cache-agent'),
    '#!/bin/sh\necho launch >> "' + counter + '"\necho "cannot be opened because the developer cannot be verified" >&2\nexit 1\n');
  const working = executable(join(secondBin, 'creaone-cache-agent'), '#!/bin/sh\necho "cache-agent 3.0.0"\n');
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
  process.env.HOME = home;
  t.after(() => {
    process.env.PATH = saved.PATH;
    process.env.HOME = saved.HOME;
  });
  process.env.PATH = [firstBin, secondBin].join(delimiter);
  const inspect = () => probeCli(
    { id: 'codex', name: 'Codex', capabilities: {} },
    'creaone-cache-agent',
    {},
    true,
    AbortSignal.timeout(5000),
  );
  const firstResult = await inspect();
  assert.equal(firstResult.available, true);
  assert.equal(realpathSync.native(firstResult.executablePath), realpathSync.native(working));
  assert.equal((await inspect()).executablePath, firstResult.executablePath);
  assert.equal(readFileSync(counter, 'utf8').trim().split(/\r?\n/u).length, 1);
  writeFileSync(first, readFileSync(first, 'utf8') + '# changed\n', { mode: 0o755 });
  assert.equal((await inspect()).available, true);
  assert.equal(readFileSync(counter, 'utf8').trim().split(/\r?\n/u).length, 2);
});

test('主动重新检测只清除目标引擎的失败缓存，不连带重试其他引擎', macOnly, async (t) => {
  clearCliLaunchFailureCache();
  t.after(() => clearCliLaunchFailureCache());
  const home = sandbox(t);
  const codexPath = executable(join(home, 'codex'), '#!/bin/sh\necho "codex 1.0.0"\n');
  const blockedPath = executable(join(home, 'blocked-agent'), '#!/bin/sh\nexit 0\n');
  rememberCliLaunchFailure(blockedPath, { kind: 'security', detail: 'blocked' });
  const info = (id, name, executablePath) => ({
    id, name, kind: 'builtin', available: true, authenticated: true, version: '1.0.0', executablePath,
    configuredPath: '', defaultModel: '', models: [], capabilities: {}, reason: null,
    checkedAt: new Date().toISOString(),
  });
  const registry = new HarnessRegistry([
    { id: 'codex', name: 'Codex', capabilities: {}, probe: async () => info('codex', 'Codex', codexPath) },
    {
      id: 'claude-code', name: 'Claude Code', capabilities: {},
      probe: async () => info('claude-code', 'Claude Code', blockedPath),
    },
  ], id => ({ command: id === 'codex' ? codexPath : blockedPath }));
  t.after(() => registry.close());

  await registry.refreshProbe('codex');
  assert.ok(cachedCliLaunchFailure(blockedPath), '其他引擎的安全拦截缓存被连带清除');
});

test('自动模式只把经过启动探测的入口交给会话，手动路径保持原样', macOnly, async (t) => {
  const home = sandbox(t);
  const working = executable(join(home, 'healthy-cli'), '#!/bin/sh\necho "healthy-cli 1.0.0"\n');
  let probes = 0;
  const adapter = {
    id: 'codex',
    name: 'Codex',
    capabilities: {},
    probe: async () => {
      probes += 1;
      return {
        id: 'codex', name: 'Codex', available: true, authenticated: false,
        version: '1.0.0', executablePath: realpathSync.native(working), configuredPath: '',
        defaultModel: '', reason: null, models: [], capabilities: {}, checkedAt: new Date().toISOString(),
      };
    },
  };
  const registry = new HarnessRegistry([adapter], () => ({ command: working }));
  t.after(() => registry.close());
  assert.equal(registry.resolveExecutable('codex'), null);
  assert.equal(probes, 0);
  assert.equal(realpathSync.native(await registry.resolveExecutableAsync('codex')), realpathSync.native(working));
  assert.equal(probes, 1);

  let manualProbes = 0;
  const manual = new HarnessRegistry([{
    ...adapter,
    probe: async () => {
      manualProbes += 1;
      throw new Error('manual path must be respected');
    },
  }], () => ({ command: working, executablePath: working }));
  t.after(() => manual.close());
  assert.equal(realpathSync.native(manual.resolveExecutable('codex')), realpathSync.native(working));
  assert.equal(realpathSync.native(await manual.resolveExecutableAsync('codex')), realpathSync.native(working));
  assert.equal(manualProbes, 0);
});

test('启动失败原因区分 macOS 安全拦截、权限和运行环境，不统一提示检查 Node', macOnly, async (t) => {
  const home = sandbox(t);
  const security = executable(join(home, 'security-cli'),
    '#!/bin/sh\necho "cannot be opened because the developer cannot be verified" >&2\nexit 1\n');
  const securityInfo = await probeCli(
    { id: 'codex', name: 'Codex', capabilities: {} }, 'security-cli',
    { executablePath: security }, false, AbortSignal.timeout(5000),
  );
  assert.match(securityInfo.reason, /系统安全机制/u);
  assert.doesNotMatch(securityInfo.reason, /检查 Node/u);

  const denied = join(home, 'denied-cli');
  writeFileSync(denied, '#!/bin/sh\necho "denied-cli 1.0.0"\n', { mode: 0o644 });
  const permissionInfo = await probeCli(
    { id: 'codex', name: 'Codex', capabilities: {} }, 'denied-cli',
    { executablePath: denied }, false, AbortSignal.timeout(5000),
  );
  assert.match(permissionInfo.reason, /权限不足/u);

  const missingRuntime = executable(join(home, 'missing-runtime'),
    '#!/usr/bin/env creaone-definitely-missing-interpreter\n');
  const runtimeInfo = await probeCli(
    { id: 'codex', name: 'Codex', capabilities: {} }, 'missing-runtime',
    { executablePath: missingRuntime }, false, AbortSignal.timeout(5000),
  );
  assert.match(runtimeInfo.reason, /运行环境/u);
  assert.doesNotMatch(runtimeInfo.reason, /检查 Node/u);
});

test('D-3：buildIsolatedAgentEnvironment 保留基础/代理/证书变量、Windows 去重且隔离无关宿主密钥', async () => {
  const { buildIsolatedAgentEnvironment } = await import('../src/platform/process.ts');
  const source = {
    Path: 'C:\\Windows\\System32',
    path: 'C:\\override',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NODE_EXTRA_CA_CERTS: '/etc/ssl/corp.pem',
    AWS_SECRET_ACCESS_KEY: 'must-not-leak',
    GITHUB_TOKEN: 'must-not-leak',
    DATABASE_URL: 'postgres://secret',
    CUSTOM_ALLOW: 'ok',
  };
  const winEnv = buildIsolatedAgentEnvironment(source, {
    platform: 'win32',
    allowKeys: ['CUSTOM_ALLOW'],
    overrides: { INJECTED_TOKEN: 't1' },
  });
  assert.equal(winEnv.path, 'C:\\override');
  assert.equal(winEnv.Path, undefined, 'Windows 下应大小写不敏感去重');
  assert.equal(winEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(winEnv.NODE_EXTRA_CA_CERTS, '/etc/ssl/corp.pem');
  assert.equal(winEnv.CUSTOM_ALLOW, 'ok');
  assert.equal(winEnv.INJECTED_TOKEN, 't1');
  assert.equal(winEnv.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(winEnv.GITHUB_TOKEN, undefined);
  assert.equal(winEnv.DATABASE_URL, undefined);
});
