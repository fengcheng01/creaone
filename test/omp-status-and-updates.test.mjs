/**
 * OMP 状态分类、缓存防污染、启动报错精准透传、安装渠道识别与原渠道更新专项测试。
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { VERSION } from '../src/shared/contract.ts';
import { AcpAdapter } from '../src/runtime/harnesses/acp-adapter.ts';
import { classifyCliLaunchFailure } from '../src/runtime/harnesses/cli-launch.ts';
import { OMP_PACKAGE_NAME, inspectHarnessInstallation } from '../src/runtime/harnesses/install-channel.ts';
import { OMP_ACP_ARGS, ompMessages } from '../src/runtime/harnesses/omp-acp.ts';
import { HarnessRegistry } from '../src/runtime/harnesses/registry.ts';
import {
  checkHarnessUpdates, ompExpectedBinaryName, ompStencilTarget, ompVersionSources,
  upgradeHarness, verifyOmpBuildManifest,
} from '../src/runtime/harnesses/updates.ts';

test('cli-launch 精准识别 Windows/Node/Bun 原生依赖加载失败并区分环境问题', () => {
  const dllMissing = classifyCliLaunchFailure({ exitCode: 3221225781, stderr: '' }, 'win32');
  assert.equal(dllMissing?.kind, 'environment');

  const dlopen = classifyCliLaunchFailure({
    exitCode: 1,
    stderr: 'Error [ERR_DLOPEN_FAILED]: The specified module could not be found. native binding failed to load',
  }, 'win32');
  assert.equal(dlopen?.kind, 'environment');

  const vcRuntime = classifyCliLaunchFailure({
    exitCode: 1,
    stderr: 'Cannot load vcruntime140.dll (0xC0000135)',
  }, 'win32');
  assert.equal(vcRuntime?.kind, 'environment');
});

test('HarnessRegistry：sharedReady 不得覆盖 available=false 的真实握手失败，并作废旧 schema 缓存', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-reg-')));
  const fakeExe = join(dir, process.platform === 'win32' ? 'omp.cmd' : 'omp');
  writeFileSync(fakeExe, process.platform === 'win32' ? '@echo omp/18.20.3\r\n' : '#!/bin/sh\necho omp/18.20.3\n', { mode: 0o755 });
  const cache = new Map();
  let probeCalled = 0;

  try {
    // 预埋 2.0.17 旧 schema 错误绿色缓存（不含 PROBE_CACHE_SCHEMA=2）
    cache.set('omp', {
      fingerprint: JSON.stringify([VERSION, process.platform, 'omp', { executablePath: fakeExe }, [fakeExe], ['1:1'], '', true]),
      configFingerprint: JSON.stringify([VERSION, process.platform, 'omp', { executablePath: fakeExe }, true]),
      info: {
        id: 'omp', name: 'Oh My Pi (ACP)', kind: 'acp', presetId: 'omp',
        available: true, authenticated: true, nativeAuthenticated: false,
        executablePath: fakeExe, configuredPath: fakeExe, defaultModel: '', models: [],
        version: '18.20.3', reason: null, checkedAt: new Date().toISOString(),
        capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true, supportsImages: false, supportsWriteWorker: false },
      },
    });

    const adapter = {
      id: 'omp',
      name: 'Oh My Pi (ACP)',
      kind: 'acp',
      capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true, supportsImages: false, supportsWriteWorker: false },
      probe: async () => {
        probeCalled += 1;
        return {
          id: 'omp', name: 'Oh My Pi (ACP)', kind: 'acp', presetId: 'omp',
          available: false, authenticated: false, probeStatus: 'handshake_failed',
          executablePath: fakeExe, configuredPath: fakeExe, defaultModel: '', models: [],
          version: '18.20.3',
          reason: '已找到 omp/18.20.3，但受限 ACP 握手失败（握手详情：不支持 --approval-mode）。受限参数在 omp/19.3.0 验收，更低版本未验收；请升级 OMP 后重新检测，不会去掉受限参数换取握手成功',
          checkedAt: new Date().toISOString(),
          capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true, supportsImages: false, supportsWriteWorker: false },
        };
      },
      run: async () => {},
    };

    const registry = new HarnessRegistry(
      [adapter],
      () => ({ executablePath: fakeExe, sharedConnectionId: 'automatic:openai-chat-completions:magpie-router', sharedModelId: 'qwen-local' }),
      {
        sharedModelReady: () => true,
        probeCache: { get: id => cache.get(id), set: (id, rec) => cache.set(id, rec), remove: id => cache.delete(id) },
      },
    );

    // 旧缓存必须被作废，不会冒充当前状态
    assert.equal(registry.cachedInfo('omp'), undefined);

    const probed = await registry.probe('omp');
    assert.equal(probeCalled, 1);
    assert.equal(probed.available, false);
    assert.equal(probed.authenticated, false);
    assert.equal(probed.probeStatus, 'handshake_failed');
    assert.match(probed.reason, /ACP 握手失败/u);

    // 启动解析必须抛出真实握手失败原因，绝不统一误报「未找到可用的引擎程序」
    await assert.rejects(
      () => registry.resolveLaunchTargetAsync('omp'),
      error => {
        assert.match(error.message, /ACP 握手失败/u);
        assert.doesNotMatch(error.message, /未找到可用的引擎程序/u);
        return true;
      },
    );

    await registry.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OMP 探测：--version 启动/原生依赖失败阻断握手并报 launch_failed；旧版本若实际握手成功则不单凭版本拒用', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-states-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. CLI 原生依赖加载失败（模拟 --version 返回 non-zero + DLL 错误）
  const brokenCli = join(dir, 'omp');
  writeFileSync(brokenCli, process.platform === 'win32'
    ? '@echo off\r\necho Error [ERR_DLOPEN_FAILED]: native binding failed to load 1>&2\r\nexit /b 1\r\n'
    : '#!/bin/sh\necho "Error [ERR_DLOPEN_FAILED]: native binding failed to load" >&2\nexit 1\n', { mode: 0o755 });
  const brokenAdapter = new AcpAdapter({ id: 'omp', name: 'Oh My Pi (ACP)', command: 'omp', args: [...OMP_ACP_ARGS], presetId: 'omp' });
  const brokenInfo = await brokenAdapter.probe({ executablePath: brokenCli }, AbortSignal.timeout(10000));
  assert.equal(brokenInfo.available, false);
  assert.equal(brokenInfo.probeStatus, 'launch_failed');
  assert.match(brokenInfo.reason, /原生依赖|运行环境/u);

  // 2. 旧版本 18.20.3 若真实支持受限 ACP 握手，绝不单凭版本号判定不可用
  const oldOkScript = join(dir, 'old-ok-omp.mjs');
  writeFileSync(oldOkScript, `
import readline from 'node:readline';
if (process.argv.includes('--version')) {
  console.log('omp/18.20.3');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'omp', version: '18.20.3' }, agentCapabilities: { loadSession: true } } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-old-ok', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'm1' }] }] } }) + '\\n');
  } else if (msg.method === 'session/close') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`);
  const oldOkWrapper = join(dir, process.platform === 'win32' ? 'omp-ok.cmd' : 'omp-ok');
  writeFileSync(oldOkWrapper, process.platform === 'win32'
    ? `@"${process.execPath}" "${oldOkScript}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${oldOkScript}" "$@"\n`, { mode: 0o755 });
  const oldOkInfo = await brokenAdapter.probe({ executablePath: oldOkWrapper }, AbortSignal.timeout(15000));
  assert.equal(oldOkInfo.available, true, oldOkInfo.reason);
  assert.equal(oldOkInfo.authenticated, true);
  assert.equal(oldOkInfo.probeStatus, 'ready');
  assert.equal(oldOkInfo.version, '18.20.3');

  // 3. 路径失效区分未安装
  const invalidPathInfo = await brokenAdapter.probe({ executablePath: join(dir, 'does-not-exist') }, AbortSignal.timeout(10000));
  assert.equal(invalidPathInfo.available, false);
  assert.equal(invalidPathInfo.probeStatus, 'path_invalid');
  assert.equal(invalidPathInfo.reason, ompMessages.pathInvalid(join(dir, 'does-not-exist')));
});

test('OMP 安装渠道精准识别 standalone / bun / npm / brew / winget 且不混淆', () => {
  const winLocal = inspectHarnessInstallation(
    { id: 'omp', executablePath: 'C:\\Users\\Alice\\AppData\\Local\\omp\\omp.exe', command: 'omp' },
    null,
    { platform: 'win32' },
  );
  assert.equal(winLocal?.channel, 'native');
  assert.equal(winLocal?.command, 'omp update');

  const macLocal = inspectHarnessInstallation(
    { id: 'omp', executablePath: '/Users/alice/.local/bin/omp', command: 'omp' },
    null,
    { platform: 'darwin' },
  );
  assert.equal(macLocal?.channel, 'native');
  assert.equal(macLocal?.command, 'omp update');

  const bunWin = inspectHarnessInstallation(
    { id: 'omp', executablePath: 'C:\\Users\\Alice\\.bun\\bin\\omp.exe', command: 'omp' },
    OMP_PACKAGE_NAME,
    { platform: 'win32' },
  );
  assert.equal(bunWin?.channel, 'bun');
  assert.equal(bunWin?.command, `bun update -g ${OMP_PACKAGE_NAME}`);

  const npmPosix = inspectHarnessInstallation(
    { id: 'omp', executablePath: '/usr/local/lib/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js', command: 'omp' },
    OMP_PACKAGE_NAME,
    { platform: 'darwin' },
  );
  assert.equal(npmPosix?.channel, 'npm');
  assert.equal(npmPosix?.npmPrefix, '/usr/local');

  const brewMac = inspectHarnessInstallation(
    { id: 'omp', executablePath: '/opt/homebrew/Cellar/omp/19.3.0/bin/omp', command: 'omp' },
    null,
    { platform: 'darwin' },
  );
  assert.equal(brewMac?.channel, 'brew');
  assert.equal(brewMac?.command, 'brew upgrade --formula omp');

  const wingetWin = inspectHarnessInstallation(
    { id: 'omp', executablePath: 'C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WinGet\\Packages\\can1357.oh-my-pi\\omp.exe', command: 'omp' },
    null,
    { platform: 'win32' },
  );
  assert.equal(wingetWin?.channel, 'winget');
  assert.match(wingetWin?.command ?? '', /can1357\.oh-my-pi/u);

  assert.equal(ompStencilTarget('win32', 'x64'), 'windows-x86_64');
  assert.equal(ompStencilTarget('darwin', 'arm64'), 'macos-arm64');
  assert.equal(ompExpectedBinaryName('win32', 'x64'), 'omp-windows-x64.exe');
  assert.equal(ompExpectedBinaryName('darwin', 'arm64'), 'omp-darwin-arm64');
  assert.match(ompVersionSources('native', 'win32', 'x64')[0], /build\.stencil\.so\/api\/products\/omp\/latest\/windows-x86_64/u);
  assert.match(ompVersionSources('bun', 'darwin', 'arm64')[0], /registry\.npmjs\.org\/@oh-my-pi%2Fpi-coding-agent\/latest/u);
});

test('checkHarnessUpdates 支持 OMP：握手失败的 18.20.3 可检测升级，远端失败返回 unknown 而非已是最新', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. 远端 Stencil API 返回稳定版 19.9.0
    globalThis.fetch = async (url) => {
      if (String(url).includes('build.stencil.so')) {
        return new Response(JSON.stringify({ build: { version: '19.9.0', channel: 'stable' } }), { status: 200 });
      }
      return new Response('', { status: 404 });
    };
    const [ompUpdate] = await checkHarnessUpdates([
      {
        id: 'omp',
        name: 'Oh My Pi (ACP)',
        presetId: 'omp',
        command: 'omp',
        executablePath: '/Users/alice/.local/bin/omp',
        version: '18.20.3',
        available: false,
      },
    ], new AbortController().signal);
    assert.ok(ompUpdate, 'OMP 不得再被 checkHarnessUpdates 跳过');
    assert.equal(ompUpdate.channel, 'native');
    assert.equal(ompUpdate.status, 'update-available');
    assert.equal(ompUpdate.hasUpdate, true);
    assert.equal(ompUpdate.canUpgrade, true);
    assert.equal(ompUpdate.latestVersion, '19.9.0');
    assert.equal(ompUpdate.upgradeCommand, 'omp update');

    // 2. 远端全部失败时必须返回 unknown，绝不得显示已是最新
    globalThis.fetch = async () => new Response('offline', { status: 503 });
    const [ompUnknown] = await checkHarnessUpdates([
      {
        id: 'omp',
        name: 'Oh My Pi (ACP)',
        presetId: 'omp',
        command: 'omp',
        executablePath: '/Users/alice/.local/bin/omp',
        version: '19.3.0',
        available: true,
      },
    ], new AbortController().signal);
    assert.equal(ompUnknown.status, 'unknown');
    assert.equal(ompUnknown.hasUpdate, false);
    assert.equal(ompUnknown.canUpgrade, false);
    assert.equal(ompUnknown.latestVersion, null);
    assert.match(ompUnknown.note ?? '', /无法获取最新版本/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('verifyOmpBuildManifest 严格校验 RSA-SHA256 签名、版本、渠道与目标 SHA256', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const sha = 'a'.repeat(64);
  const manifestText = [
    'product omp',
    'version 19.9.0',
    'channel stable',
    `file ${sha} 12345 windows-x86_64 omp-windows-x64.exe`,
  ].join('\n') + '\n';
  const sig = cryptoSign('RSA-SHA256', Buffer.from(`stencil.build-manifest.v1\n${manifestText}`, 'utf8'), privateKey);

  assert.equal(verifyOmpBuildManifest({
    manifestText, signatureBytes: sig, expectedVersion: '19.9.0',
    target: 'windows-x86_64', expectedBinary: 'omp-windows-x64.exe',
    requiredChannel: 'stable', publicKeyPem: pubPem,
  }), sha);

  // 篡改清单必须失败
  assert.equal(verifyOmpBuildManifest({
    manifestText: manifestText.replace('19.9.0', '19.9.1'),
    signatureBytes: sig, expectedVersion: '19.9.1',
    target: 'windows-x86_64', expectedBinary: 'omp-windows-x64.exe',
    requiredChannel: 'stable', publicKeyPem: pubPem,
  }), null);
});

test('upgradeHarness 原渠道更新 OMP standalone：失败时保留并恢复原二进制与配置', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-upgrade-')));
  const fakeHome = join(dir, 'fake-omp-home');
  mkdirSync(fakeHome, { recursive: true });
  const configFile = join(fakeHome, 'settings.json');
  writeFileSync(configFile, '{"keep":"yes"}');
  const ompExe = join(dir, process.platform === 'win32' ? 'omp.cmd' : 'omp');
  const originalContent = process.platform === 'win32'
    ? '@echo omp/18.20.3\r\n'
    : '#!/bin/sh\necho omp/18.20.3\n';
  writeFileSync(ompExe, originalContent, { mode: 0o755 });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('build.stencil.so/api/products/omp/latest')) {
        return new Response(JSON.stringify({ build: { version: '19.9.0', channel: 'stable' } }), { status: 200 });
      }
      return new Response('', { status: 500 });
    };
    await assert.rejects(
      () => upgradeHarness(
        {
          id: 'omp', name: 'Oh My Pi (ACP)', presetId: 'omp', command: 'omp',
          executablePath: ompExe, configuredPath: '', defaultModel: '', version: '18.20.3',
          available: false, authenticated: false, reason: 'ACP 握手失败', models: [],
          capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true, supportsImages: false, supportsWriteWorker: false },
          checkedAt: new Date().toISOString(),
        },
        AbortSignal.timeout(15000),
        async () => ({
          id: 'omp', name: 'Oh My Pi (ACP)', presetId: 'omp', command: 'omp',
          executablePath: ompExe, configuredPath: '', defaultModel: '', version: '18.20.3',
          available: false, authenticated: false, reason: 'ACP 握手失败', models: [],
          capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true, supportsImages: false, supportsWriteWorker: false },
          checkedAt: new Date().toISOString(),
        }),
      ),
    );
    // 失败必须保留原入口、不破坏配置目录
    assert.equal(existsSync(ompExe), true);
    assert.equal(readFileSync(ompExe, 'utf8'), originalContent);
    assert.equal(readFileSync(configFile, 'utf8'), '{"keep":"yes"}');
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});
