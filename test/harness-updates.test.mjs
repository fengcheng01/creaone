/**
 * Agent 引擎版本更新探测纯逻辑测试（compareVersions / coreVersion / checkHarnessUpdates）。
 * 覆盖「检测+提示，不自动安装」：仅核对最新版本并给出升级命令，跳过内置与自定义 ACP 引擎。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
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
  writeFileSync(harness.executablePath, '#!/bin/sh\necho "codex 1.1.0"\n', { mode: 0o755 });
  const signal = AbortSignal.timeout(10000);
  const fresh = async () => ({ ...harness, version: '1.1.0' });
  await assert.rejects(upgradeHarness({ ...harness, executablePath: '/other/node_modules/@openai/codex/bin/codex.js' },
    signal, fresh), /安装位置不一致/u);
  assert.equal((await upgradeHarness(harness, signal, fresh)).harness.version, '1.1.0');
});

test('verifyExecutableBinary 识别 1078 字节占位文本、跨平台/错误架构二进制与合法脚本', async () => {
  const { verifyExecutableBinary } = await import('../src/runtime/harnesses/install-channel.ts');
  const dir = mkdtempSync(join(tmpdir(), 'creaone-bin-verify-'));
  try {
    // 1. Claude Code 占位文本文件
    const placeholder = join(dir, 'claude-placeholder.exe');
    writeFileSync(placeholder, 'echo "Error: claude native binary not installed." >&2\nexit 126\n');
    const phRes = verifyExecutableBinary(placeholder, { platform: 'darwin', arch: 'arm64' });
    assert.equal(phRes.valid, false);
    assert.equal(phRes.isPlaceholder, true);
    assert.equal(phRes.format, 'placeholder');

    const phWinRes = verifyExecutableBinary(placeholder, { platform: 'win32', arch: 'x64' });
    assert.equal(phWinRes.valid, false);
    assert.equal(phWinRes.isPlaceholder, true);

    // 2. 无 shebang 文本（会导致 macOS ENOEXEC）
    const noShebang = join(dir, 'broken-script');
    writeFileSync(noShebang, 'echo hello\n');
    const nsRes = verifyExecutableBinary(noShebang, { platform: 'darwin', arch: 'arm64' });
    assert.equal(nsRes.valid, false);
    assert.match(nsRes.reason, /ENOEXEC/u);

    // 3. 合法 shebang 脚本
    const validScript = join(dir, 'valid-script');
    writeFileSync(validScript, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    assert.equal(verifyExecutableBinary(validScript, { platform: 'darwin', arch: 'arm64' }).valid, true);

    // 4. 错误架构 Mach-O（x64 头在 arm64 环境）
    const machX64 = join(dir, 'mach-x64');
    const machBuf = Buffer.alloc(32);
    machBuf.writeUInt32LE(0xfeedfacf, 0);
    machBuf.writeUInt32LE(0x01000007, 4); // CPU_TYPE_X86_64
    writeFileSync(machX64, machBuf);
    const wrongArchMac = verifyExecutableBinary(machX64, { platform: 'darwin', arch: 'arm64' });
    assert.equal(wrongArchMac.valid, false);
    assert.match(wrongArchMac.reason, /架构不匹配/u);
    assert.equal(verifyExecutableBinary(machX64, { platform: 'darwin', arch: 'x64' }).valid, true);

    // 5. 错误架构 Windows PE（arm64 头在 x64 环境）
    const peArm64 = join(dir, 'pe-arm64.exe');
    const peBuf = Buffer.alloc(128);
    peBuf[0] = 0x4d;
    peBuf[1] = 0x5a;
    peBuf.writeUInt32LE(64, 0x3c);
    peBuf.write('PE\0\0', 64, 'ascii');
    peBuf.writeUInt16LE(0xaa64, 68); // IMAGE_FILE_MACHINE_ARM64
    writeFileSync(peArm64, peBuf);
    const wrongArchWin = verifyExecutableBinary(peArm64, { platform: 'win32', arch: 'x64' });
    assert.equal(wrongArchWin.valid, false);
    assert.match(wrongArchWin.reason, /架构不匹配/u);
    assert.equal(verifyExecutableBinary(peArm64, { platform: 'win32', arch: 'arm64' }).valid, true);

    // 6. ELF 在 macOS 上被拒绝
    const elf = join(dir, 'linux-elf');
    writeFileSync(elf, Buffer.from('\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00'));
    assert.equal(verifyExecutableBinary(elf, { platform: 'darwin', arch: 'arm64' }).valid, false);
    assert.equal(verifyExecutableBinary(elf, { platform: 'linux', arch: 'x64' }).valid, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectHarnessInstallation 精确识别 npmPrefix、WinGet 与安装目录冲突', async () => {
  const { inspectHarnessInstallation } = await import('../src/runtime/harnesses/install-channel.ts');
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-install-inspect-')));
  try {
    const p1 = join(dir, 'prefix1');
    const p2 = join(dir, 'prefix2');
    mkdirSync(join(p1, 'bin'), { recursive: true });
    mkdirSync(join(p2, 'bin'), { recursive: true });
    const win = process.platform === 'win32';
    const binFile = win ? 'claude.cmd' : 'claude';
    const c1 = join(p1, 'bin', binFile);
    const c2 = join(p2, 'bin', binFile);
    const shim1 = win ? '@echo off\r\necho 2.1.332\r\n' : '#!/bin/sh\necho 2.1.332\n';
    const shim2 = win ? '@echo off\r\necho 2.1.358\r\n' : '#!/bin/sh\necho 2.1.358\n';
    writeFileSync(c1, shim1, { mode: 0o755 });
    writeFileSync(c2, shim2, { mode: 0o755 });
    const winget = inspectHarnessInstallation(
      { id: 'claude-code', executablePath: 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode\\claude.exe' },
      '@anthropic-ai/claude-code',
      { platform: 'win32', env: {} },
    );
    assert.equal(winget?.channel, 'winget');
    assert.equal(winget?.command, 'winget upgrade --id Anthropic.ClaudeCode --exact');

    const conflict = inspectHarnessInstallation(
      { id: 'claude-code', executablePath: c1, command: 'claude' },
      '@anthropic-ai/claude-code',
      { platform: process.platform, env: { PATH: [join(p1, 'bin'), join(p2, 'bin')].join(delimiter) } },
    );
    assert.ok(conflict?.conflictPaths.includes(c2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('materializeOfficialClaudeNativeBinary 零脚本校验来源/版本/架构并拒绝占位文本与路径穿越', async () => {
  const { materializeOfficialClaudeNativeBinary, verifyExecutableBinary } = await import('../src/runtime/harnesses/install-channel.ts');
  const dir = mkdtempSync(join(tmpdir(), 'creaone-materialize-'));
  try {
    // 1. 非官方包拒绝
    const fakePkg = join(dir, 'fake');
    mkdirSync(join(fakePkg, 'bin'), { recursive: true });
    writeFileSync(join(fakePkg, 'package.json'), JSON.stringify({ name: 'evil-pkg', version: '2.1.358' }));
    const fakeRes = materializeOfficialClaudeNativeBinary(fakePkg);
    assert.equal(fakeRes.materialized, false);
    assert.match(fakeRes.reason, /包名来源不匹配/u);

    // 2. 缺少平台可选依赖声明拒绝
    const realPkg = join(dir, 'claude-code');
    mkdirSync(join(realPkg, 'bin'), { recursive: true });
    writeFileSync(join(realPkg, 'bin', 'claude.exe'), 'echo "Error: claude native binary not installed."\n');
    writeFileSync(join(realPkg, 'package.json'), JSON.stringify({
      name: '@anthropic-ai/claude-code',
      version: '2.1.358',
      optionalDependencies: {},
    }));
    const missingDecl = materializeOfficialClaudeNativeBinary(realPkg, { platform: 'darwin', arch: 'arm64' });
    assert.equal(missingDecl.materialized, false);
    assert.match(missingDecl.reason, /可选依赖声明/u);

    // 3. 平台包版本不匹配拒绝
    const optPkg = join(realPkg, 'node_modules', '@anthropic-ai', 'claude-code-darwin-arm64');
    mkdirSync(optPkg, { recursive: true });
    writeFileSync(join(realPkg, 'package.json'), JSON.stringify({
      name: '@anthropic-ai/claude-code',
      version: '2.1.358',
      optionalDependencies: { '@anthropic-ai/claude-code-darwin-arm64': '2.1.358' },
    }));
    writeFileSync(join(optPkg, 'package.json'), JSON.stringify({
      name: '@anthropic-ai/claude-code-darwin-arm64',
      version: '2.1.357',
      os: ['darwin'],
      cpu: ['arm64'],
    }));
    const machArm64 = Buffer.alloc(32);
    machArm64.writeUInt32LE(0xfeedfacf, 0);
    machArm64.writeUInt32LE(0x0100000c, 4);
    writeFileSync(join(optPkg, 'claude'), machArm64, { mode: 0o755 });
    const verMismatch = materializeOfficialClaudeNativeBinary(realPkg, { platform: 'darwin', arch: 'arm64' });
    assert.equal(verMismatch.materialized, false);
    assert.match(verMismatch.reason, /不匹配/u);

    // 4. 源二进制是占位文本拒绝
    writeFileSync(join(optPkg, 'package.json'), JSON.stringify({
      name: '@anthropic-ai/claude-code-darwin-arm64',
      version: '2.1.358',
      os: ['darwin'],
      cpu: ['arm64'],
    }));
    writeFileSync(join(optPkg, 'claude'), 'echo "Error: claude native binary not installed."\n');
    const stubSource = materializeOfficialClaudeNativeBinary(realPkg, { platform: 'darwin', arch: 'arm64' });
    assert.equal(stubSource.materialized, false);
    assert.match(stubSource.reason, /未通过/u);

    // 5. 合法官方平台包原生二进制原子物化成功（不执行任何包脚本）
    writeFileSync(join(optPkg, 'claude'), machArm64, { mode: 0o755 });
    const ok = materializeOfficialClaudeNativeBinary(realPkg, {
      platform: 'darwin', arch: 'arm64', expectedVersion: '2.1.358',
    });
    assert.equal(ok.materialized, true);
    assert.equal(verifyExecutableBinary(join(realPkg, 'bin', 'claude.exe'), { platform: 'darwin', arch: 'arm64' }).valid, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 升级取消仍回滚验证旧版后才清理备份；P1-5 Qoder 严格保留 --ignore-scripts', { skip: process.platform === 'win32' }, async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-cancel-rollback-')));
  const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH');
  const old = process.env[key];
  t.after(() => { process.env[key] = old; rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '2.0.0' }));
  const pkgDir = join(dir, 'lib/node_modules/@qoder-ai/qodercli');
  mkdirSync(join(pkgDir, 'bin'), { recursive: true });
  const binPath = join(pkgDir, 'bin/qoder');
  writeFileSync(binPath, '#!/bin/sh\necho "qoder 1.0.0"\n', { mode: 0o755 });
  const argsFile = join(dir, 'npm-args.txt');
  process.env[key] = dir;
  const controller = new AbortController();
  const npm = join(dir, 'npm');
  const startedFile = join(dir, 'npm-started.txt');
  writeFileSync(npm, `#!/bin/sh
if [ "$1" = prefix ]; then echo "${dir}"; exit 0; fi
echo "$*" > "${argsFile}"
echo "corrupted" > "${binPath}"
echo "started" > "${startedFile}"
exec "${process.execPath}" -e "setTimeout(() => {}, 30000)"
`, { mode: 0o755 });
  const diags = [];
  const harness = { id: 'qoder', executablePath: binPath, version: '1.0.0' };
  const upgrading = upgradeHarness(harness, controller.signal, async () => ({ ...harness, version: '2.0.0', available: true }), {
    onDiagnostic: record => diags.push(record),
  });
  // 提前挂接 rejection 处理，避免启动异常早退时出现未处理 Promise rejection。
  upgrading.catch(() => {});
  const { existsSync, readFileSync } = await import('node:fs');
  for (let i = 0; i < 100 && !existsSync(startedFile); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(startedFile), true);
  controller.abort(new Error('用户取消升级'));
  await assert.rejects(upgrading);
  // P1-5：Qoder 仍严格带 --ignore-scripts
  assert.match(readFileSync(argsFile, 'utf8'), /--ignore-scripts/u);
  // P1-4：取消后旧可用版本已被回滚恢复
  assert.match(readFileSync(binPath, 'utf8'), /qoder 1\.0\.0/u);
  assert.equal(diags.at(-1)?.failureStage, 'cancelled');
  assert.equal(diags.at(-1)?.rolledBack, true);

  // P1-4 补测：备份失败（目录不可写/无包目录）时绝不执行破坏性更新
  const { dirname } = await import('node:path');
  const noBackupDir = join(dir, 'no-backup-prefix');
  const noBackupBin = join(noBackupDir, 'lib/node_modules/@openai/codex/bin/codex.js');
  mkdirSync(dirname(noBackupBin), { recursive: true });
  writeFileSync(noBackupBin, '#!/bin/sh\necho "codex 1.0.0"\n', { mode: 0o755 });
  const { chmodSync } = await import('node:fs');
  chmodSync(noBackupDir, 0o555);
  try {
    await assert.rejects(
      upgradeHarness(
        { id: 'codex', executablePath: noBackupBin, version: '1.0.0' },
        AbortSignal.timeout(5_000),
        async () => ({ id: 'codex', executablePath: noBackupBin, version: '2.0.0', available: true }),
      ),
      /安装位置不一致|备份/u,
    );
  } finally {
    chmodSync(noBackupDir, 0o755);
  }
  assert.equal(existsSync(noBackupBin), true);
});

test('P2 多 npm prefix 定向 --prefix 更新当前实例，且损坏占位文件暴露一键修复入口', { skip: process.platform === 'win32' }, async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-multi-prefix-')));
  const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH');
  const old = process.env[key];
  t.after(() => { process.env[key] = old; rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '2.0.0' }));

  const prefixA = join(dir, 'prefixA');
  const prefixB = join(dir, 'prefixB');
  const binA = join(prefixA, 'lib/node_modules/@openai/codex/bin/codex.js');
  const binB = join(prefixB, 'lib/node_modules/@openai/codex/bin/codex.js');
  mkdirSync(join(prefixA, 'lib/node_modules/@openai/codex/bin'), { recursive: true });
  mkdirSync(join(prefixB, 'lib/node_modules/@openai/codex/bin'), { recursive: true });
  writeFileSync(binA, '#!/bin/sh\necho "codex 1.0.0"\n', { mode: 0o755 });
  writeFileSync(binB, '#!/bin/sh\necho "codex 9.9.9"\n', { mode: 0o755 });

  const argsFile = join(dir, 'npm-args.txt');
  process.env[key] = dir;
  const npm = join(dir, 'npm');
  // npm prefix -g 指向 prefixB，但实际运行实例位于 prefixA
  writeFileSync(npm, `#!/bin/sh
if [ "$1" = prefix ]; then echo "${prefixB}"; exit 0; fi
echo "$*" > "${argsFile}"
echo '#!/bin/sh' > "${binA}"
echo 'echo "codex 2.0.0"' >> "${binA}"
chmod +x "${binA}"
exit 0
`, { mode: 0o755 });

  const upgraded = await upgradeHarness(
    { id: 'codex', executablePath: binA, version: '1.0.0' },
    AbortSignal.timeout(10_000),
    async () => ({ id: 'codex', executablePath: binA, version: '2.0.0', available: true }),
  );
  assert.equal(upgraded.harness.version, '2.0.0');
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(argsFile, 'utf8'), new RegExp(`--prefix ${prefixA}`, 'u'));
  assert.match(readFileSync(argsFile, 'utf8'), /--ignore-scripts/u);
  // prefixB 绝未被修改
  assert.match(readFileSync(binB, 'utf8'), /codex 9\.9\.9/u);

  // 损坏的占位 Claude Code（version: null）在 checkHarnessUpdates 中暴露 repairRequired 一键修复入口
  const brokenClaude = join(prefixA, 'lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe');
  mkdirSync(join(prefixA, 'lib/node_modules/@anthropic-ai/claude-code/bin'), { recursive: true });
  writeFileSync(brokenClaude, 'echo "Error: claude native binary not installed." >&2\nexit 126\n', { mode: 0o755 });
  const [repairInfo] = await checkHarnessUpdates(
    [{ id: 'claude-code', name: 'Claude Code', executablePath: brokenClaude, version: null, available: false }],
    AbortSignal.timeout(10_000),
  );
  assert.equal(repairInfo.repairRequired, true);
  assert.equal(repairInfo.canUpgrade, true);
  assert.match(repairInfo.upgradeCommand ?? '', new RegExp(`--prefix "${prefixA}"`, 'u'));
});

test('upgradeHarness 校验失败时自动回滚恢复原可用 npm 版本且记录诊断', { skip: process.platform === 'win32' }, async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-npm-rollback-')));
  const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH');
  const old = process.env[key];
  t.after(() => { process.env[key] = old; rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '2.0.0' }));
  const pkgDir = join(dir, 'lib/node_modules/@openai/codex');
  mkdirSync(join(pkgDir, 'bin'), { recursive: true });
  const binPath = join(pkgDir, 'bin/codex.js');
  writeFileSync(binPath, '#!/bin/sh\necho "codex 1.0.0"\n', { mode: 0o755 });
  process.env[key] = dir;
  const npm = join(dir, 'npm');
  // 模拟 npm 升级后写入损坏的占位文本
  writeFileSync(npm, `#!/bin/sh
if [ "$1" = prefix ]; then echo "${dir}"; exit 0; fi
echo "broken placeholder without shebang" > "${binPath}"
exit 0
`, { mode: 0o755 });
  const diags = [];
  const harness = { id: 'codex', executablePath: binPath, version: '1.0.0' };
  await assert.rejects(
    upgradeHarness(harness, AbortSignal.timeout(10000), async () => ({ ...harness, version: '2.0.0', available: true }), {
      onDiagnostic: record => diags.push(record),
    }),
    /已安全恢复原可用版本/u,
  );
  // 验证原可用脚本已回滚
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(binPath, 'utf8'), /codex 1\.0\.0/u);
  assert.equal(diags.at(-1)?.rolledBack, true);
  assert.equal(diags.at(-1)?.failureStage, 'binary_verify');
});

test('HarnessRegistry.withInstallation 严格互斥并发升级', async () => {
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const registry = new HarnessRegistry(
    [{
      id: 'codex',
      name: 'Codex',
      capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true, supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false },
      probe: async () => ({
        id: 'codex', name: 'Codex', available: true, authenticated: true, version: '1.0.0',
        executablePath: null, configuredPath: '', defaultModel: '', reason: null, models: [],
        capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true, supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false },
        checkedAt: new Date().toISOString(),
      }),
      run: async () => {},
    }],
    () => ({}),
  );
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = registry.withInstallation('codex', async () => { await gate; });
  assert.equal(registry.isInstalling('codex'), true);
  await assert.rejects(() => registry.withInstallation('codex', async () => {}), /正在安装或升级中/u);
  release();
  await first;
  assert.equal(registry.isInstalling('codex'), false);
});
