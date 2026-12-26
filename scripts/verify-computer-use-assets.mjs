import { strict as assert } from 'node:assert';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { locateDesktopHelper } from '../src/integrations/computer-use/helper-assets.ts';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { DESKTOP_RPC_METHODS } from '../src/integrations/computer-use/protocol.ts';

/**
 * 核验当前平台的电脑操作 helper 资源：清单、版本、协议、平台、架构与 SHA256 全部通过后，
 * 用真实的 helper 进程完成一次握手与心跳往返。不读取任何窗口内容，不截图。
 * 用法：node scripts/verify-computer-use-assets.mjs [--resources <目录>]
 *   缺省核验 electron/dist（构建产物）；传入安装包的 Resources 目录可核验实际候选包。
 */
function resourcesFromArgs(argv) {
  const index = argv.indexOf('--resources');
  return index >= 0 ? resolve(argv[index + 1] ?? '') : fileURLToPath(new URL('../electron/dist', import.meta.url));
}

export async function verifyDesktopHelperAssets(resourcesPath) {
  const asset = locateDesktopHelper({ resourcesPath });
  assert.equal(asset.reason, undefined, `电脑操作 helper 资源不可用：${asset.reason ?? ''} ${asset.detail ?? ''}`);
  assert.equal(asset.manifest.version, COMPUTER_USE_HELPER_VERSION);
  assert.equal(asset.manifest.protocolVersion, COMPUTER_USE_PROTOCOL_VERSION);
  const events = [];
  const driver = new NativeHelperDriver({
    command: asset.command, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }, hostVersion: 'verify-assets',
    onEvent: event => events.push(event),
  });
  try {
    const info = await driver.start();
    assert.equal(info.protocolVersion, COMPUTER_USE_PROTOCOL_VERSION);
    assert.equal(info.helperVersion, COMPUTER_USE_HELPER_VERSION);
    assert.equal(info.platform, process.platform);
    assert.equal(info.arch, process.arch);
    const pong = await driver.request(DESKTOP_RPC_METHODS.ping, {});
    assert.equal(pong.pong, true);
    const stopped = await driver.request(DESKTOP_RPC_METHODS.stop, { reason: 'verify_assets' });
    assert.equal(stopped.released, true);
    for (let i = 0; i < 200 && !events.some(event => event.type === 'driver_stopped'); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    // 处理完 session/stop 后 helper 以 0 退出，必须被识别为正常停止而不是崩溃。
    assert.equal(events.find(event => event.type === 'driver_stopped')?.reason, 'shutdown');
    assert.equal(driver.running, false);
  } finally {
    await driver.stop().catch(() => {});
  }
  return { command: asset.command, sha256: asset.manifest.sha256, platform: process.platform, arch: process.arch };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const resources = resourcesFromArgs(process.argv.slice(2));
  try {
    const result = await verifyDesktopHelperAssets(resources);
    console.log(`电脑操作 helper 核验通过：${result.platform}-${result.arch} ${COMPUTER_USE_HELPER_VERSION} sha256=${result.sha256.slice(0, 12)}（${dirname(result.command)}）`);
  } catch (error) {
    console.error('电脑操作 helper 核验失败：', error.message);
    process.exitCode = 1;
  }
}
