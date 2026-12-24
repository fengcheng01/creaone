/**
 * Agent 引擎版本更新探测纯逻辑测试（compareVersions / coreVersion / checkHarnessUpdates）。
 * 覆盖「检测+提示，不自动安装」：仅核对最新版本并给出升级命令，跳过内置与自定义 ACP 引擎。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliVersion, zcodeVersion } from '../src/runtime/harnesses/cli-version.ts';
import {
  HarnessRegistry, probeCli, resolveHarnessExecutableCandidatesAsync,
} from '../src/runtime/harnesses/registry.ts';
import { compareVersions, coreVersion, checkHarnessUpdates, upgradeHarness } from '../src/runtime/harnesses/updates.ts';

test('coreVersion 提取数字核心版本，compareVersions 正确比较', () => {
  assert.equal(coreVersion('v1.19.6'), '1.19.6');
  assert.equal(coreVersion('19.6.0-beta.1'), '19.6.0');
  assert.equal(coreVersion('builtin'), null);
  assert.equal(coreVersion(null), null);
  assert.equal(compareVersions('1.2.10', '1.2.9'), 1);
  assert.equal(compareVersions('1.2.0', '1.2.0'), 0);
  assert.equal(compareVersions('1.2', '1.3'), -1);
  assert.equal(compareVersions('0.2.2-rc.6', '0.2.2-rc.5'), 1);
  assert.equal(compareVersions('0.2.2', '0.2.2-rc.5'), 1);
  assert.equal(compareVersions('0.2.2-rc.5', '0.2.2'), -1);
});

test('升级期间阻止并发升级和启动，复检可用，失败后释放', async () => {
  const adapter = { id: 'codex', probe: async () => ({ version: '1.0.0' }) };
  const registry = new HarnessRegistry([adapter], () => ({}));
  await assert.rejects(registry.withInstallation('codex', async () => {
    assert.throws(() => registry.get('codex'), /升级/u);
    await assert.rejects(registry.withInstallation('codex', async () => {}), /升级/u);
    assert.equal((await registry.probe('codex', true)).version, '1.0.0');
    throw new Error('simulated failure');
  }), /simulated failure/u);
  assert.equal(registry.get('codex'), adapter);
  await registry.close();
});

test('Homebrew 使用自己的版本源，离线、无效版本及手动渠道不提供自动升级', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (url.includes('formulae.brew.sh')) return Response.json({ versions: { stable: '1.20.0' } });
    if (url.includes('openai')) return Response.json({ version: 'not a version' });
    throw new Error('offline');
  });
  const [brew, offline, invalid] = await checkHarnessUpdates([
    { id: 'opencode', executablePath: '/opt/homebrew/Cellar/opencode/1.0.0/bin/opencode', version: '1.0.0' },
    { id: 'antigravity', executablePath: '/bin/agy', version: '1.5.26' },
    { id: 'codex', executablePath: '/bin/codex', version: '0.1.0' },
  ], AbortSignal.timeout(5000));
  assert.equal(calls[0], 'https://formulae.brew.sh/api/formula/opencode.json');
  assert.equal(brew.upgradeCommand, 'brew upgrade --formula opencode');
  assert.equal(brew.canUpgrade, true);
  assert.equal(offline.status, 'unknown');
  assert.equal(invalid.status, 'unknown');
  assert.equal(offline.canUpgrade || invalid.canUpgrade, false);
});

test('checkHarnessUpdates 联网核对最新版本并给出升级命令，跳过内置与自定义引擎', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('antigravity-cli-auto-updater-')) return { ok: true, json: async () => ({ version: '2.1.0' }) };
    if (target.includes('opencode-ai')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '0.5.0' } }) };
    if (target.includes('@openai')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '1.0.0' } }) };
    if (target.includes('deepseek-ai')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '0.2.2-rc.6' } }) };
    if (target.includes('mimo-ai')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '0.3.0' } }) };
    if (target.includes('qoder-ai')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '1.1.112' } }) };
    if (target.includes('qodercn-ai')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '1.2.0' } }) };
    if (target.includes('google')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '0.9.0' } }) };
    throw new Error('network down');
  };
  try {
    const harnesses = [
      { id: 'creaone-native', name: '内置', version: 'builtin' },
      { id: 'opencode', name: 'OpenCode', version: '0.4.0', executablePath: '/node_modules/opencode-ai/bin/opencode' },
      { id: 'codex', name: 'Codex', version: '1.0.0' },
      { id: 'deepseek-harness', name: 'DeepSeek Harness', version: '0.2.2-rc.5', executablePath: '/node_modules/@deepseek-ai/dsh/lib/bin.js' },
      { id: 'mimo-code', name: 'MiMo Code', version: '0.2.0', executablePath: '/node_modules/@mimo-ai/cli/bin/mimo' },
      { id: 'acp-mimo-local', name: 'MiMo 自定义', version: '0.2.0', presetId: 'mimo-code' },
      { id: 'acp-gemini-local', name: 'Gemini 自定义', version: '0.8.0', presetId: 'gemini-cli' },
      { id: 'antigravity', name: 'Antigravity', version: '2.0.0', executablePath: '/bin/agy' },
      { id: 'qoder', name: 'Qoder', version: '1.1.100', executablePath: '/usr/local/bin/qoder' },
      { id: 'qoder-cn', name: 'Qoder CN', version: '1.1.0', executablePath: '/usr/local/bin/qodercn' },
      { id: 'zcode', name: 'ZCode', version: '0.18.4' },
      { id: 'claude-code', name: 'Claude', version: null, executablePath: null },
      { id: 'acp-custom', name: '自定义', version: '1.0.0' },
    ];
    const result = await checkHarnessUpdates(harnesses, new AbortController().signal);
    const byId = Object.fromEntries(result.map(item => [item.id, item]));
    assert.equal(byId['creaone-native'], undefined, '内置引擎不参与更新检测');
    assert.equal(byId['acp-custom'], undefined, '未登记来源的自定义引擎不参与');
    assert.equal(byId.opencode.status, 'update-available');
    assert.equal(byId.opencode.hasUpdate, true);
    assert.equal(byId.opencode.latestVersion, '0.5.0');
    assert.equal(byId.opencode.upgradeCommand, 'npm install -g opencode-ai@latest');
    assert.equal(byId.codex.status, 'latest');
    assert.equal(byId.codex.hasUpdate, false);
    assert.equal(byId['deepseek-harness'].status, 'update-available');
    assert.equal(byId['deepseek-harness'].hasUpdate, true);
    assert.equal(byId['deepseek-harness'].packageName, '@deepseek-ai/dsh');
    assert.equal(byId['deepseek-harness'].latestVersion, '0.2.2-rc.6');
    assert.equal(byId['deepseek-harness'].upgradeCommand, 'npm install -g @deepseek-ai/dsh@latest');
    assert.equal(byId['mimo-code'].status, 'update-available');
    assert.equal(byId['mimo-code'].packageName, '@mimo-ai/cli');
    assert.equal(byId['mimo-code'].upgradeCommand, 'npm install -g @mimo-ai/cli@latest');
    assert.equal(byId['acp-mimo-local'].status, 'update-available');
    assert.equal(byId['acp-mimo-local'].packageName, '@mimo-ai/cli');
    assert.equal(byId['acp-gemini-local'].status, 'update-available');
    assert.equal(byId['acp-gemini-local'].upgradeCommand, null);
    assert.equal(byId['deepseek-harness'].currentVersion, '0.2.2-rc.5');
    assert.equal(byId['acp-mimo-local'].canUpgrade, false);
    assert.equal(byId.antigravity.status, 'update-available');
    assert.equal(byId.antigravity.upgradeCommand, 'agy update');
    assert.equal(byId.antigravity.canUpgrade, true);
    assert.equal(byId.qoder.status, 'update-available');
    assert.equal(byId.qoder.packageName, '@qoder-ai/qodercli');
    assert.equal(byId.qoder.latestVersion, '1.1.112');
    assert.equal(byId.qoder.upgradeCommand, 'qoder update');
    assert.equal(byId.qoder.canUpgrade, true);
    assert.equal(byId['qoder-cn'].status, 'update-available');
    assert.equal(byId['qoder-cn'].packageName, '@qodercn-ai/qoderclicn');
    assert.equal(byId['qoder-cn'].latestVersion, '1.2.0');
    assert.equal(byId['qoder-cn'].upgradeCommand, 'qodercn update');
    assert.equal(byId['qoder-cn'].canUpgrade, true);
    assert.equal(byId.zcode.packageName, null);
    assert.equal(byId.zcode.status, 'manual');
    assert.equal(byId.zcode.upgradeCommand, null);
    assert.equal(byId['claude-code'].status, 'missing');
  } finally {
    globalThis.fetch = original;
  }
});

test('读取 ZCode CLI 本体，保留预发布号，缺少 CLI 时不回退到桥接版本', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-zcode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'zcode.cjs');
  const env = { ...process.env, ZCODE_BIN: path };
  const signal = AbortSignal.timeout(10000);
  assert.equal(await zcodeVersion(env, signal), null);
  writeFileSync(path, 'console.log("ZCode CLI v4.2.0-54")');
  assert.equal(await zcodeVersion(env, signal), '4.2.0-54');
  assert.equal(cliVersion('DSH v0.3.0-rc.2+build.1'), '0.3.0-rc.2+build.1');
  assert.equal(cliVersion('启动失败，退出码 1'), null);
});

test('更新只运行选定的 CLI，非零退出和版本未变都报错，成功后返回复检版本', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-upgrade-')));
  const win = process.platform === 'win32';
  const executablePath = join(dir, win ? 'agy.cmd' : 'agy');
  const harness = { id: 'antigravity', executablePath, version: '1.5.26' };
  const signal = AbortSignal.timeout(15000);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '1.5.31' }));
  const script = exit => writeFileSync(executablePath, win ?
    '@echo off\r\nif not "%~1"=="update" exit /b 2\r\nexit /b ' + exit :
    '#!/bin/sh\n[ "$1" = update ] || exit 2\nexit ' + exit, { mode: 0o755 });
  script(1);
  await assert.rejects(upgradeHarness(harness, signal, async () => harness), /升级失败/u);
  script(0);
  await assert.rejects(upgradeHarness(harness, signal, async () => harness), /未检测到目标版本/u);
  const done = await upgradeHarness(harness, signal, async () => ({ ...harness, version: '1.5.31' }));
  assert.equal(done.result.command, 'agy update');
  assert.equal(done.harness.version, '1.5.31');
});

test('升级命令成功后仍检查实际启动，保留安全拦截分类且不误报检查 Node', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-upgrade-start-')));
  const win = process.platform === 'win32';
  const executablePath = join(dir, win ? 'agy.cmd' : 'agy');
  const harness = { id: 'antigravity', executablePath, version: '1.5.26' };
  const signal = AbortSignal.timeout(15000);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '1.5.31' }));
  writeFileSync(executablePath, win
    ? '@echo off\r\nif "%~1"=="update" exit /b 0\r\necho cannot be opened because the developer cannot be verified 1>&2\r\nexit /b 1\r\n'
    : '#!/bin/sh\n[ "$1" = update ] && exit 0\necho "cannot be opened because the developer cannot be verified" >&2\nexit 1\n',
  { mode: 0o755 });
  await assert.rejects(upgradeHarness(harness, signal, () => probeCli(
    { id: 'antigravity', name: 'Antigravity', capabilities: {} },
    'agy',
    { executablePath },
    false,
    signal,
  )), error => {
    assert.match(error.message, /升级后启动检查失败/u);
    assert.match(error.message, /系统安全机制/u);
    assert.doesNotMatch(error.message, /检查 Node|Node\.js/u);
    return true;
  });
  assert.equal(harness.executablePath, executablePath);
});

test('升级后只认可原渠道入口，另一入口健康时明确报告升级未生效', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-upgrade-channel-')));
  const win = process.platform === 'win32';
  const originalPath = join(dir, win ? 'agy-original.cmd' : 'agy-original');
  const fallbackPath = join(dir, win ? 'agy-fallback.cmd' : 'agy-fallback');
  const harness = { id: 'antigravity', executablePath: originalPath, version: '1.5.26' };
  const signal = AbortSignal.timeout(15000);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '1.5.31' }));
  writeFileSync(originalPath, win
    ? '@echo off\r\nif "%~1"=="update" exit /b 0\r\nexit /b 0\r\n'
    : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await assert.rejects(
    upgradeHarness(harness, signal, async () => ({
      ...harness, executablePath: fallbackPath, version: '1.5.31', available: true, reason: null,
    })),
    error => {
      assert.match(error.message, /原渠道升级未生效/u);
      assert.match(error.message, /另一入口仍可用/u);
      assert.match(error.message, /1\.5\.31/u);
      return true;
    },
  );
  assert.equal(harness.executablePath, originalPath);
  assert.equal(harness.version, '1.5.26');
});

test('Homebrew 升级后解析到同渠道的新版本路径才算成功', { skip: process.platform === 'win32' }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-brew-upgrade-')));
  const bin = join(root, 'bin');
  mkdirSync(join(root, 'Cellar/opencode/1.0.0/bin'), { recursive: true });
  mkdirSync(join(root, 'Cellar/opencode/1.1.0/bin'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  const oldPath = join(root, 'Cellar/opencode/1.0.0/bin/opencode');
  const newPath = join(root, 'Cellar/opencode/1.1.0/bin/opencode');
  const stablePath = join(bin, 'opencode');
  writeFileSync(oldPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(newPath, '#!/bin/sh\necho "opencode 1.1.0"\n', { mode: 0o755 });
  writeFileSync(join(bin, 'brew'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  symlinkSync(newPath, stablePath);
  const key = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH');
  const previous = process.env[key];
  process.env[key] = bin + (previous ? ':' + previous : '');
  t.after(() => {
    process.env[key] = previous;
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ versions: { stable: '1.1.0' } }));
  const harness = { id: 'opencode', executablePath: oldPath, version: '1.0.0' };
  const done = await upgradeHarness(harness, AbortSignal.timeout(10000), async () => ({
    ...harness, executablePath: newPath, version: '1.1.0', available: true, reason: null,
  }));
  assert.equal(done.result.command, 'brew upgrade --formula opencode');
  assert.equal(done.harness.executablePath, newPath);
  assert.equal(done.harness.version, '1.1.0');
  assert.equal(done.configuredExecutablePath, stablePath);

  // 旧版本目录被 Homebrew 清掉后，历史保存的版本路径仍须在相同 Formula 内重新定位。
  rmSync(oldPath);
  assert.deepEqual(
    await resolveHarnessExecutableCandidatesAsync(
      'opencode',
      { command: 'opencode', installedExecutablePath: oldPath },
    ),
    [newPath],
  );
  const recovered = await probeCli(
    { id: 'opencode', name: 'OpenCode', capabilities: {} },
    'opencode',
    { command: 'opencode', installedExecutablePath: oldPath },
    true,
    AbortSignal.timeout(10000),
  );
  assert.equal(recovered.available, true);
  assert.equal(recovered.executablePath, newPath);
  assert.equal(recovered.version, '1.1.0');
});

test('npm 升级核对安装前缀，不修改另一份同名 CLI', { skip: process.platform === 'win32' }, async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-npm-upgrade-')));
  const key = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH');
  const old = process.env[key];
  t.after(() => { process.env[key] = old; rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '1.1.0' }));
  const bin = join(dir, 'lib/node_modules/@openai/codex/bin');
  mkdirSync(bin, { recursive: true });
  const harness = { id: 'codex', executablePath: join(bin, 'codex.js'), version: '1.0.0' };
  process.env[key] = dir;
  const npm = join(dir, 'npm');
  writeFileSync(npm, '#!/bin/sh\nif [ "$1" = prefix ]; then echo "' + dir + '"; exit 0; fi\n[ "$*" = "install -g @openai/codex@latest --ignore-scripts" ]');
  chmodSync(npm, 0o755);
  const signal = AbortSignal.timeout(10000);
  const fresh = async () => ({ ...harness, version: '1.1.0' });
  await assert.rejects(upgradeHarness({ ...harness, executablePath: '/other/node_modules/@openai/codex/bin/codex.js' },
    signal, fresh), /安装位置不一致/u);
  assert.equal((await upgradeHarness(harness, signal, fresh)).harness.version, '1.1.0');
});
