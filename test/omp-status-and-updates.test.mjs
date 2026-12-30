/**
 * OMP 状态分类、缓存防污染、启动报错精准透传、安装渠道识别与原渠道更新专项测试。
 */
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { VERSION } from '../src/shared/contract.ts';
import { AcpAdapter } from '../src/runtime/harnesses/acp-adapter.ts';
import { classifyCliLaunchFailure } from '../src/runtime/harnesses/cli-launch.ts';
import { OMP_PACKAGE_NAME, inspectHarnessInstallation } from '../src/runtime/harnesses/install-channel.ts';
import { OMP_ACP_ARGS, ompMessages } from '../src/runtime/harnesses/omp-acp.ts';
import {
  HarnessRegistry,
  resolveHarnessExecutableCandidates,
  resolveHarnessExecutableCandidatesAsync,
} from '../src/runtime/harnesses/registry.ts';
import {
  checkHarnessUpdates, downloadAndReplaceOmpBinary, ompExpectedBinaryName, ompStencilTarget, ompVersionSources,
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

  // 1. CLI 原生依赖加载失败（模拟 --version 返回 non-zero + DLL 错误；Windows 必须带 .cmd 后缀）
  const brokenCli = join(dir, process.platform === 'win32' ? 'omp.cmd' : 'omp');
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

/** 构造用于本地模拟 Stencil 服务的发布响应（精确还原顶层 download 字段与 RSA-SHA256 签名清单）。 */
async function startMockStencilServer(options) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const target = options.target;
  const binaryName = options.binaryName;
  const version = options.version;
  const manifestSha = options.manifestSha ?? createHash('sha256').update(options.payload).digest('hex');
  const manifestText = [
    'product omp',
    `version ${version}`,
    'channel stable',
    `file ${manifestSha} ${options.payload.length} ${target} ${binaryName}`,
  ].join('\n') + '\n';
  const sig = cryptoSign('RSA-SHA256', Buffer.from(`stencil.build-manifest.v1\n${manifestText}`, 'utf8'), privateKey);
  const requests = [];
  let server;
  server = createServer((req, res) => {
    const reqUrl = req.url ?? '';
    requests.push(reqUrl);
    const port = server.address().port;
    if (reqUrl.startsWith(`/api/products/omp/latest/${target}`)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // 真实官方响应结构：download 在顶层，file.download 不存在。
      res.end(JSON.stringify({
        build: { id: '20261229-mock', product: 'omp', version, channel: 'stable' },
        file: {
          name: binaryName,
          platform: target.split('-')[0],
          arch: target.split('-')[1],
          kind: 'archive',
          size: options.payload.length,
          sha256: manifestSha,
          url: `/d/omp/${binaryName}`,
        },
        download: `http://127.0.0.1:${port}/d/omp/${binaryName}`,
      }));
      return;
    }
    if (reqUrl === `/web/omp/${version}/omp-build-manifest.txt`) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(manifestText);
      return;
    }
    if (reqUrl === `/web/omp/${version}/omp-build-manifest.txt.sig`) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(sig);
      return;
    }
    if (reqUrl === `/d/omp/${binaryName}`) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(options.payload);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    publicKeyPem,
    requests,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function minimalPeX64Binary() {
  const buf = Buffer.alloc(128, 0);
  buf[0] = 0x4d; // M
  buf[1] = 0x5a; // Z
  buf.writeUInt32LE(64, 0x3c); // PE header offset
  buf.write('PE\0\0', 64, 'ascii');
  buf.writeUInt16LE(0x8664, 68); // IMAGE_FILE_MACHINE_AMD64
  return buf;
}

test('downloadAndReplaceOmpBinary 按真实顶层 download 字段完成 Windows PE 元数据校验、验签、SHA256 与原地替换', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-win-dl-')));
  const targetPath = join(dir, 'omp.exe');
  writeFileSync(targetPath, Buffer.from('old-omp-18.20.3'));
  const pePayload = minimalPeX64Binary();
  const mock = await startMockStencilServer({
    target: 'windows-x86_64',
    binaryName: 'omp-windows-x64.exe',
    version: '19.9.0',
    payload: pePayload,
  });
  try {
    const res = await downloadAndReplaceOmpBinary(targetPath, AbortSignal.timeout(10_000), {
      platform: 'win32',
      arch: 'x64',
      buildBaseUrl: mock.baseUrl,
      publicKeyPem: mock.publicKeyPem,
    });
    assert.deepEqual(res, { version: '19.9.0', replaced: true });
    assert.deepEqual(readFileSync(targetPath), pePayload);
    assert.ok(mock.requests.includes('/d/omp/omp-windows-x64.exe'));
  } finally {
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upgradeHarness OMP 备用更新完整模拟：成功替换、SHA256 不匹配回滚、握手失败回滚及回滚复核失败保留备份', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX 可执行脚本模拟端到端 --version 复核；Windows PE 替换链路已由独立用例覆盖');
    return;
  }
  const target = ompStencilTarget(process.platform, process.arch);
  const binaryName = ompExpectedBinaryName(process.platform, process.arch);
  const newPayload = Buffer.from('#!/bin/sh\nif [ "$1" = "--version" ]; then echo omp/19.9.0; exit 0; fi\nexit 0\n');
  const oldHealthyScript = '#!/bin/sh\nif [ "$1" = "--version" ]; then echo omp/18.20.3; exit 0; fi\nexit 1\n';
  const makeHarness = (executablePath, version, available) => ({
    id: 'omp', name: 'Oh My Pi (ACP)', presetId: 'omp', command: 'omp',
    executablePath, configuredPath: '', defaultModel: '', version,
    available, authenticated: available,
    reason: available ? null : 'ACP 握手失败',
    models: [],
    capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true, supportsImages: false, supportsWriteWorker: false },
    checkedAt: new Date().toISOString(),
  });
  const backupDirsIn = (dir) => readdirSync(dir).filter(name => name.startsWith('.creaone-omp-backup-'));

  const originalFetch = globalThis.fetch;
  try {
    // 1. 正常链路：omp update 返回 exit 1 -> 自动走备用下载（顶层 download）-> 验签替换 -> reprobe 握手通过 -> 清理备份
    {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-fb-ok-')));
      const ompExe = join(dir, 'omp');
      writeFileSync(ompExe, oldHealthyScript, { mode: 0o755 });
      const fakeOmpHome = join(dir, 'dot-omp');
      mkdirSync(fakeOmpHome, { recursive: true });
      writeFileSync(join(fakeOmpHome, 'settings.json'), '{"keep":"ok"}');
      const mock = await startMockStencilServer({ target, binaryName, version: '19.9.0', payload: newPayload });
      globalThis.fetch = (url, init) => {
        if (String(url).includes('build.stencil.so/api/products/omp/latest')) {
          return Promise.resolve(new Response(JSON.stringify({ build: { version: '19.9.0', channel: 'stable' } }), { status: 200 }));
        }
        return originalFetch(url, init);
      };
      try {
        const upgraded = await upgradeHarness(
          makeHarness(ompExe, '18.20.3', true),
          AbortSignal.timeout(15_000),
          async () => makeHarness(ompExe, '19.9.0', true),
          { ompFallbackOptions: { buildBaseUrl: mock.baseUrl, publicKeyPem: mock.publicKeyPem } },
        );
        assert.equal(upgraded.result.installed, true);
        assert.equal(upgraded.harness.version, '19.9.0');
        assert.equal(readFileSync(ompExe, 'utf8'), newPayload.toString('utf8'));
        assert.equal(readFileSync(join(fakeOmpHome, 'settings.json'), 'utf8'), '{"keep":"ok"}');
        assert.deepEqual(backupDirsIn(dir), [], '升级成功后应清理临时备份目录');
      } finally {
        await mock.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 2. 异常链路 A：SHA256 不匹配 -> 拒绝替换并复核恢复的旧版 18.20.3 可执行 -> 清理备份
    {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-fb-sha-')));
      const ompExe = join(dir, 'omp');
      writeFileSync(ompExe, oldHealthyScript, { mode: 0o755 });
      const mock = await startMockStencilServer({
        target, binaryName, version: '19.9.0', payload: newPayload,
        manifestSha: '0'.repeat(64),
      });
      globalThis.fetch = (url, init) => {
        if (String(url).includes('build.stencil.so/api/products/omp/latest')) {
          return Promise.resolve(new Response(JSON.stringify({ build: { version: '19.9.0', channel: 'stable' } }), { status: 200 }));
        }
        return originalFetch(url, init);
      };
      try {
        await assert.rejects(
          () => upgradeHarness(
            makeHarness(ompExe, '18.20.3', true),
            AbortSignal.timeout(15_000),
            async () => makeHarness(ompExe, '19.9.0', true),
            { ompFallbackOptions: { buildBaseUrl: mock.baseUrl, publicKeyPem: mock.publicKeyPem } },
          ),
          error => {
            assert.match(error.message, /SHA256 校验失败/u);
            assert.match(error.message, /已安全恢复原可用版本/u);
            return true;
          },
        );
        assert.equal(readFileSync(ompExe, 'utf8'), oldHealthyScript);
        assert.deepEqual(backupDirsIn(dir), [], '旧版复核通过后应清理备份目录');
      } finally {
        await mock.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 3. 异常链路 B：替换后 reprobe() ACP 握手失败 -> 自动回滚旧版并复核通过 -> 清理备份
    {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-fb-reprobe-')));
      const ompExe = join(dir, 'omp');
      writeFileSync(ompExe, oldHealthyScript, { mode: 0o755 });
      const mock = await startMockStencilServer({ target, binaryName, version: '19.9.0', payload: newPayload });
      globalThis.fetch = (url, init) => {
        if (String(url).includes('build.stencil.so/api/products/omp/latest')) {
          return Promise.resolve(new Response(JSON.stringify({ build: { version: '19.9.0', channel: 'stable' } }), { status: 200 }));
        }
        return originalFetch(url, init);
      };
      try {
        await assert.rejects(
          () => upgradeHarness(
            makeHarness(ompExe, '18.20.3', true),
            AbortSignal.timeout(15_000),
            async () => makeHarness(ompExe, '19.9.0', false),
            { ompFallbackOptions: { buildBaseUrl: mock.baseUrl, publicKeyPem: mock.publicKeyPem } },
          ),
          error => {
            assert.match(error.message, /升级后启动检查失败/u);
            assert.match(error.message, /已安全恢复原可用版本/u);
            return true;
          },
        );
        assert.equal(readFileSync(ompExe, 'utf8'), oldHealthyScript);
        assert.deepEqual(backupDirsIn(dir), [], '回滚旧版复核通过后应清理备份目录');
      } finally {
        await mock.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // 4. 回滚复核失败：旧版备份执行 --version 退出码非 0 -> 不得清理备份、不得伪报已安全恢复原可用版本
    {
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-rb-fail-')));
      const ompExe = join(dir, 'omp');
      const flakyOldScript = '#!/bin/sh\nexit 1\n';
      writeFileSync(ompExe, flakyOldScript, { mode: 0o755 });
      const mock = await startMockStencilServer({ target, binaryName, version: '19.9.0', payload: newPayload });
      globalThis.fetch = (url, init) => {
        if (String(url).includes('build.stencil.so/api/products/omp/latest')) {
          return Promise.resolve(new Response(JSON.stringify({ build: { version: '19.9.0', channel: 'stable' } }), { status: 200 }));
        }
        return originalFetch(url, init);
      };
      try {
        await assert.rejects(
          () => upgradeHarness(
            makeHarness(ompExe, '18.20.3', true),
            AbortSignal.timeout(15_000),
            async () => makeHarness(ompExe, '19.9.0', false),
            { ompFallbackOptions: { buildBaseUrl: mock.baseUrl, publicKeyPem: mock.publicKeyPem } },
          ),
          error => {
            assert.doesNotMatch(error.message, /已安全恢复原可用版本/u);
            assert.match(error.message, /未能自动验证原版本恢复，备份已保留在：/u);
            return true;
          },
        );
        const backups = backupDirsIn(dir);
        assert.equal(backups.length, 1, '回滚复核失败时必须保留备份目录');
        assert.equal(existsSync(join(dir, backups[0], 'omp.bak')), true);
      } finally {
        await mock.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('HarnessRegistry.resolveLaunchTargetAsync 严格执行工作区排除约束，禁止回退到未经校验的探测路径', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-excluded-launch-')));
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const inWorkspaceExe = join(workspace, process.platform === 'win32' ? 'omp.cmd' : 'omp');
  writeFileSync(inWorkspaceExe, process.platform === 'win32' ? '@echo omp/19.3.0\r\n' : '#!/bin/sh\necho omp/19.3.0\n', { mode: 0o755 });

  try {
    // 1. 模拟自动探测误返回工作区内路径：resolveLaunchTargetAsync 绝不得回退采纳
    const autoAdapter = {
      id: 'omp', name: 'Oh My Pi (ACP)', kind: 'acp',
      capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true, supportsImages: false, supportsWriteWorker: false },
      probe: async () => ({
        id: 'omp', name: 'Oh My Pi (ACP)', kind: 'acp', presetId: 'omp',
        available: true, authenticated: true, probeStatus: 'ready',
        executablePath: inWorkspaceExe, configuredPath: '', defaultModel: '', models: [],
        version: '19.3.0', reason: null, checkedAt: new Date().toISOString(),
        capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true, supportsImages: false, supportsWriteWorker: false },
      }),
      run: async () => {},
    };
    const autoRegistry = new HarnessRegistry([autoAdapter], () => ({ command: 'omp' }));
    await assert.rejects(
      () => autoRegistry.resolveLaunchTargetAsync('omp', { command: 'omp' }, { excludedRoots: [workspace] }),
      error => {
        assert.match(error.message, /工作区内.*排除/u);
        return true;
      },
    );
    await autoRegistry.close();

    // 2. 手动配置工作区内路径：同样被拒绝
    const manualRegistry = new HarnessRegistry([autoAdapter], () => ({ executablePath: inWorkspaceExe }));
    await assert.rejects(
      () => manualRegistry.resolveLaunchTargetAsync('omp', { executablePath: inWorkspaceExe }, { excludedRoots: [workspace] }),
      error => {
        assert.match(error.message, /工作区内.*排除/u);
        return true;
      },
    );
    await manualRegistry.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OMP 同步与异步候选列表、顺序、去重和缓存指纹完全一致，成功探测的入口在启动时不被丢弃', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-sync-async-')));
  const ompDir = join(dir, 'omp');
  const workspace = join(dir, 'workspace');
  mkdirSync(ompDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const ext = process.platform === 'win32' ? '.cmd' : '';
  const ompMain = join(ompDir, `omp${ext}`);
  const ompAlias = join(ompDir, `pi${ext}`);
  const content = process.platform === 'win32'
    ? '@echo omp/18.20.3\r\n'
    : '#!/bin/sh\necho omp/18.20.3\n';
  writeFileSync(ompMain, content, { mode: 0o755 });
  writeFileSync(ompAlias, content, { mode: 0o755 });
  const saved = {
    PATH: process.env.PATH,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
  };
  try {
    // 故意把 ompDir 同时放进 PATH 与 LOCALAPPDATA，验证重复入口去重与顺序一致
    process.env.PATH = [ompDir, saved.PATH ?? ''].filter(Boolean).join(process.platform === 'win32' ? ';' : ':');
    process.env.LOCALAPPDATA = dir;
    delete process.env.APPDATA;

    const syncList = resolveHarnessExecutableCandidates('omp', { command: 'omp' });
    const asyncList = await resolveHarnessExecutableCandidatesAsync('omp', { command: 'omp' });
    assert.deepEqual(asyncList, syncList, '同步与异步候选列表、规范化路径与顺序必须完全一致');
    assert.ok(syncList.includes(ompMain), '应包含 omp 主入口');
    assert.ok(syncList.includes(ompAlias), '应包含 omp 目录下的 pi 别名');

    // 验证排除工作区时同步与异步结果同样一致
    const wsOmp = join(workspace, `omp${ext}`);
    writeFileSync(wsOmp, content, { mode: 0o755 });
    process.env.PATH = [workspace, ompDir, saved.PATH ?? ''].filter(Boolean).join(process.platform === 'win32' ? ';' : ':');
    const syncFiltered = resolveHarnessExecutableCandidates('omp', { command: 'omp' }, { excludedRoots: [workspace] });
    const asyncFiltered = await resolveHarnessExecutableCandidatesAsync('omp', { command: 'omp' }, { excludedRoots: [workspace] });
    assert.deepEqual(asyncFiltered, syncFiltered, '带 excludedRoots 时同步与异步候选列表必须一致');
    assert.equal(syncFiltered.includes(wsOmp), false, '不得包含被排除工作区内的入口');

    // 验证探测成功后启动阶段命中同一指纹并复用已验证入口
    let probeCalls = 0;
    const adapter = {
      id: 'omp', name: 'Oh My Pi (ACP)', kind: 'acp',
      capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true, supportsImages: false, supportsWriteWorker: false },
      probe: async () => {
        probeCalls += 1;
        return {
          id: 'omp', name: 'Oh My Pi (ACP)', kind: 'acp', presetId: 'omp',
          available: true, authenticated: true, probeStatus: 'ready',
          executablePath: ompMain, configuredPath: '', defaultModel: '', models: [],
          version: '18.20.3', reason: null, checkedAt: new Date().toISOString(),
          capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true, supportsImages: false, supportsWriteWorker: false },
        };
      },
      run: async () => {},
    };
    const registry = new HarnessRegistry([adapter], () => ({ command: 'omp' }));
    const probed = await registry.probe('omp');
    assert.equal(probed.available, true);
    assert.equal(probeCalls, 1);
    assert.equal(registry.resolveExecutable('omp', { command: 'omp' }, { excludedRoots: [workspace] }), ompMain);
    const launch = await registry.resolveLaunchTargetAsync('omp', { command: 'omp' }, { excludedRoots: [workspace] });
    assert.equal(launch.executablePath, ompMain);
    assert.equal(probeCalls, 1, '指纹一致时启动应直接复用探测结果而不重复探测或丢弃入口');
    await registry.close();
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = saved.LOCALAPPDATA;
    if (saved.APPDATA === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = saved.APPDATA;
    rmSync(dir, { recursive: true, force: true });
  }
});
