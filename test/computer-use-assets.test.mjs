import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { helperEnvironment, locateDesktopHelper } from '../src/integrations/computer-use/helper-assets.ts';
import { createDesktopHost } from '../electron/desktop-host.ts';

const platform = process.platform === 'win32' ? 'win32' : 'darwin';
const supportedPlatform = process.platform === 'darwin' || process.platform === 'win32';
const fakeHelper = fileURLToPath(new URL('./fixtures/fake-desktop-helper.mjs', import.meta.url));

/** 在临时目录里按安装包布局放一个 helper：清单 + 可执行文件。 */
function assets(t, { binary = Buffer.from('#!/bin/sh\nexit 0\n'), manifest = {}, mode = 0o755, name = 'creaone-desktop-helper' } = {}) {
  const resourcesPath = mkdtempSync(join(tmpdir(), 'creaone-desktop-assets-'));
  t.after(() => rmSync(resourcesPath, { recursive: true, force: true }));
  const directory = join(resourcesPath, 'desktop-helper', `${platform}-${process.arch}`);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, name);
  writeFileSync(file, binary);
  chmodSync(file, mode);
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify({
    version: COMPUTER_USE_HELPER_VERSION, protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
    platform, arch: process.arch, sha256: createHash('sha256').update(binary).digest('hex'),
    file: name, license: 'MIT', ...manifest,
  }));
  return { resourcesPath, directory, file };
}

test('清单、平台、架构、协议、版本与 SHA256 全部一致时返回已核验的可执行文件', t => {
  const { resourcesPath, file } = assets(t);
  const found = locateDesktopHelper({ resourcesPath, platform });
  assert.equal(found.reason, undefined);
  assert.equal(found.command, file);
  assert.equal(found.manifest.license, 'MIT');
});

test('缺少清单、缺少可执行文件或没有可执行位时报告不可用，不回退到 PATH', t => {
  const empty = mkdtempSync(join(tmpdir(), 'creaone-desktop-empty-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  assert.equal(locateDesktopHelper({ resourcesPath: empty, platform }).reason, 'helper_unavailable');
  assert.equal(locateDesktopHelper({ resourcesPath: empty, platform }).manifest, null);
  const { resourcesPath, file } = assets(t);
  rmSync(file);
  const gone = locateDesktopHelper({ resourcesPath, platform });
  assert.equal(gone.reason, 'helper_unavailable');
  assert.equal(gone.manifest.version, COMPUTER_USE_HELPER_VERSION, '清单可读时仍带版本供设置页展示');
  if (process.platform !== 'win32') {
    const locked = assets(t, { mode: 0o644 });
    assert.equal(locateDesktopHelper({ resourcesPath: locked.resourcesPath, platform }).reason, 'helper_unavailable');
  }
});

test('摘要、协议版本、helper 版本、平台或架构任一不符都拒绝加载', t => {
  assert.equal(locateDesktopHelper({ resourcesPath: assets(t, { manifest: { sha256: '0'.repeat(64) } }).resourcesPath, platform }).reason,
    'helper_mismatch', '可执行文件摘要不符');
  assert.equal(locateDesktopHelper({ resourcesPath: assets(t, { manifest: { protocolVersion: 99 } }).resourcesPath, platform }).reason,
    'helper_mismatch');
  assert.equal(locateDesktopHelper({ resourcesPath: assets(t, { manifest: { version: '9.9.9' } }).resourcesPath, platform }).reason,
    'helper_mismatch');
  assert.equal(locateDesktopHelper({ resourcesPath: assets(t, { manifest: { platform: platform === 'darwin' ? 'win32' : 'darwin' } }).resourcesPath, platform }).reason,
    'helper_mismatch');
  assert.equal(locateDesktopHelper({ resourcesPath: assets(t, { manifest: { arch: process.arch === 'arm64' ? 'x64' : 'arm64' } }).resourcesPath, platform }).reason,
    'helper_mismatch');
});

test('清单格式不符、file 带路径分隔符或不支持的平台一律拒绝', t => {
  const tampered = assets(t, { manifest: { file: '../../etc/passwd', sha256: '0'.repeat(64) } });
  assert.equal(locateDesktopHelper({ resourcesPath: tampered.resourcesPath, platform }).reason, 'helper_mismatch');
  const extra = assets(t, { manifest: { command: 'rm -rf /' } });
  assert.equal(locateDesktopHelper({ resourcesPath: extra.resourcesPath, platform }).reason, 'helper_mismatch', '未知字段不接受');
  const { directory, resourcesPath } = assets(t);
  writeFileSync(join(directory, 'manifest.json'), '{ not json');
  assert.equal(locateDesktopHelper({ resourcesPath, platform }).reason, 'helper_mismatch');
  assert.equal(locateDesktopHelper({ resourcesPath, platform: 'linux' }).reason, 'unsupported_platform');
  assert.equal(locateDesktopHelper({ resourcesPath: 'relative/path', platform }).reason, 'helper_unavailable');
});

test('helper 只拿到最小环境变量，模型密钥与运行时令牌不会传进去', () => {
  const env = helperEnvironment({
    PATH: '/usr/bin', HOME: '/Users/demo', LANG: 'zh_CN.UTF-8', OPENAI_API_KEY: 'sk-secret', CREAONE_RUNTIME_TOKEN: 'token-secret',
    ANTHROPIC_API_KEY: 'sk-ant', AWS_SECRET_ACCESS_KEY: 'aws', NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1',
  }, 'darwin');
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/Users/demo', LANG: 'zh_CN.UTF-8' });
  const windows = helperEnvironment({ SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\demo', OPENAI_API_KEY: 'sk-secret' }, 'win32');
  assert.deepEqual(windows, { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\demo' });
});

test('宿主桥在清单不符时保持不可用且不启动任何进程，状态说明原因', { timeout: 20000 }, async t => {
  const { resourcesPath } = assets(t, { manifest: { protocolVersion: 99 } });
  const desktop = createDesktopHost({ resourcesPath, hostVersion: 'test', env: {} });
  const status = await desktop.status();
  assert.equal(status.available, false);
  if (supportedPlatform) {
    assert.equal(status.reason, 'helper_mismatch');
    assert.match(status.detail, /协议版本不一致/u);
    assert.equal(status.running, false);
    await assert.rejects(desktop.start(), error => error.desktopCode === 'helper_mismatch' && error.written === undefined);
  } else {
    assert.equal(status.reason, 'unsupported_platform');
    assert.match(status.detail, /没有电脑操作 helper/u);
    assert.equal(status.running, false);
    await assert.rejects(desktop.start(), error => error.desktopCode === 'unsupported_platform' && error.written === undefined);
  }
  await assert.rejects(desktop.request('window/observe', {}), error => error.desktopCode === 'driver_unavailable');
  assert.deepEqual(desktop.recentLog(), []);
});

test('宿主桥经真实子进程完成握手、请求与权限回读，停止后记录驱动事件', { skip: process.platform !== 'darwin', timeout: 30000 }, async t => {
  const { resourcesPath } = assets(t, {
    binary: Buffer.from(`#!/bin/sh\nexec "${process.execPath}" "${fakeHelper}" --hold-input\n`),
  });
  const events = [];
  const desktop = createDesktopHost({ resourcesPath, hostVersion: 'test', env: {} });
  t.after(() => desktop.stop());
  assert.equal((await desktop.status()).available, true);
  const info = await desktop.start();
  assert.equal(info.protocolVersion, COMPUTER_USE_PROTOCOL_VERSION);
  assert.equal(info.helperVersion, '0.1.0-test');
  const unsubscribe = desktop.onEvent(event => events.push(event));
  t.after(unsubscribe);
  assert.deepEqual(await desktop.request('window/verify', { window: { pid: 1 } }),
    { echo: 'window/verify', params: { window: { pid: 1 } } });
  assert.deepEqual(await desktop.request('permissions/get', {}),
    { accessibility: true, screenRecording: true, inputObservation: true });
  const status = await desktop.status();
  assert.equal(status.running, true);
  assert.equal(status.helperVersion, '0.1.0-test');
  assert.deepEqual(status.permissions, { accessibility: true, screenRecording: true, inputObservation: true });
  await desktop.stop();
  for (let i = 0; i < 200 && !events.some(event => event.type === 'driver_stopped'); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(events.find(event => event.type === 'driver_stopped')?.reason, 'shutdown');
  const stoppedStatus = await desktop.status();
  assert.equal(stoppedStatus.running, false);
  assert.deepEqual(stoppedStatus.permissions, { accessibility: null, screenRecording: null, inputObservation: null },
    'helper 停止后必须清空旧权限快照，避免 UI 展示陈旧状态');
  assert.ok(desktop.recentLog().some(line => line.includes('released held input')), 'helper 的诊断输出进入最近日志');
});
