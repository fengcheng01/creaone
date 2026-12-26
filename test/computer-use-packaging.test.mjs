import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import { locateDesktopHelper } from '../src/integrations/computer-use/helper-assets.ts';
import { planCi } from '../scripts/ci-plan.mjs';
import {
  DESKTOP_HELPER, buildDesktopHelper, desktopHelperFileName, macosHelperCompilerArgs, macosHelperSignArgs, windowsHelperBuildArgs,
  writeDesktopHelperManifest,
} from '../scripts/build-desktop-helper.mjs';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');

test('安装包把 helper 放在 asar 之外并保留清单；构建主进程时一并构建 helper', () => {
  const config = parse(read('electron-builder.yml'));
  assert.deepEqual(config.extraResources, [{ from: 'electron/dist/desktop-helper', to: 'desktop-helper' }]);
  assert.ok(config.files.includes('!electron/dist/desktop-helper/**'), 'helper 不进入 asar：asar 内的可执行文件无法直接启动');
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.scripts['build:main'].endsWith('&& node scripts/build-desktop-helper.mjs'));
  for (const name of ['verify:computer-use-assets', 'verify:computer-use-mac']) assert.ok(pkg.scripts[name]);
  assert.ok(DESKTOP_HELPER.upstream.commit.length === 40);
  const ignored = config.mac.signIgnore.map(pattern => new RegExp(pattern));
  assert.ok(ignored.some(pattern => pattern.test(
    '/Applications/CreaOne.app/Contents/Resources/desktop-helper/darwin-arm64/creaone-desktop-helper',
  )), '打包器不能再次修改已写入摘要的 macOS helper');
  assert.ok(ignored.every(pattern => !pattern.test(
    '/Applications/CreaOne.app/Contents/Resources/desktop-helper/darwin-arm64/manifest.json',
  )));
});

test('候选包校验把 helper 列为必备资源：macOS 与 Windows 上缺 helper 的包不放行，且不新增打包步骤', t => {
  // 沿用已有的 package-verify 阶段：它针对实际候选包的 Resources 目录，不需要改工作流，也不重复打包。
  const script = read('scripts/verify-package.mjs');
  assert.match(script, /process\.platform === 'darwin' \|\| process\.platform === 'win32'[\s\S]*locateDesktopHelper\(\{ resourcesPath: resources/u);
  const workflow = read('.github/workflows/release-candidate.yml');
  assert.match(workflow, /--stage package-verify[\s\S]{0,300}verify-package\.mjs/u);

  // 候选包里的 helper 目录用与正式包相同的布局：缺少可执行文件、摘要不符都算不齐。
  const resources = mkdtempSync(join(tmpdir(), 'creaone-helper-resources-'));
  t.after(() => rmSync(resources, { recursive: true, force: true }));
  const directory = join(resources, 'desktop-helper', 'darwin-arm64');
  mkdirSync(directory, { recursive: true });
  const binary = join(directory, 'creaone-desktop-helper');
  writeFileSync(binary, 'fake helper');
  chmodSync(binary, 0o755);
  writeDesktopHelperManifest({ directory, file: 'creaone-desktop-helper', platform: 'darwin', arch: 'arm64' });
  const complete = locateDesktopHelper({ resourcesPath: resources, platform: 'darwin', arch: 'arm64' });
  assert.equal(complete.reason, undefined);
  rmSync(binary);
  const missing = locateDesktopHelper({ resourcesPath: resources, platform: 'darwin', arch: 'arm64' });
  assert.equal(missing.reason, 'helper_unavailable');
  assert.equal(locateDesktopHelper({ resourcesPath: resources, platform: 'win32', arch: 'x64' }).reason, 'helper_unavailable');
  assert.equal(locateDesktopHelper({ resourcesPath: resources, platform: 'linux', arch: 'x64' }).reason, 'unsupported_platform',
    '其他平台不打包 helper，候选校验也不检查');
});

test('清单记录版本、协议、平台、架构与可执行文件摘要，并保留上游引用', t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-helper-manifest-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const binary = Buffer.from('fake helper');
  writeFileSync(join(directory, 'creaone-desktop-helper'), binary);
  const manifest = writeDesktopHelperManifest({ directory, file: 'creaone-desktop-helper', platform: 'darwin', arch: 'arm64' });
  assert.deepEqual(manifest, {
    version: COMPUTER_USE_HELPER_VERSION, protocolVersion: COMPUTER_USE_PROTOCOL_VERSION, platform: 'darwin', arch: 'arm64',
    sha256: createHash('sha256').update(binary).digest('hex'), file: 'creaone-desktop-helper', license: 'MIT',
    upstream: { name: 'Freefall', commit: 'a85dec96ac00fbbd59b36a1f308a3b57c9a1c16a', license: 'MIT' },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')), manifest);
  assert.equal(desktopHelperFileName('win32'), 'creaone-desktop-helper.exe');
});

test('编译参数固定目标平台、最低系统版本与锁定的依赖', () => {
  const mac = macosHelperCompilerArgs(['/a/Sources/main.swift'], '/out/helper', 'arm64', '15.0');
  assert.deepEqual(mac, ['-O', '-target', 'arm64-apple-macos15.0', '-o', '/out/helper', '/a/Sources/main.swift']);
  assert.deepEqual(macosHelperSignArgs('/out/helper'), ['--force', '--sign', '-', '/out/helper']);
  assert.deepEqual(windowsHelperBuildArgs('x86_64-pc-windows-msvc'),
    ['build', '--release', '--locked', '--target', 'x86_64-pc-windows-msvc']);
});

test('macOS helper 在写清单前完成签名，避免候选包摘要与最终可执行文件不一致', () => {
  const script = read('scripts/build-desktop-helper.mjs');
  const sign = script.indexOf('execFileSync(\'codesign\', macosHelperSignArgs(binary)');
  const manifest = script.indexOf('const manifest = writeDesktopHelperManifest({ directory, file, platform, arch })');
  assert.ok(sign >= 0 && manifest > sign);
});

test('缺少工具链时默认只让能力不可用并清掉旧产物；严格模式下构建失败', t => {
  const outputDir = mkdtempSync(join(tmpdir(), 'creaone-helper-build-'));
  t.after(() => rmSync(outputDir, { recursive: true, force: true }));
  const missing = join(outputDir, 'no-sources');
  // 上一次构建留下的产物必须在本次构建前清掉：不能带着来源不明的旧 helper 打包。
  const stale = join(outputDir, 'darwin-arm64', 'creaone-desktop-helper');
  mkdirSync(dirname(stale), { recursive: true });
  writeFileSync(stale, 'stale');

  const quiet = { outputDir, log() {}, macSources: missing };
  const result = buildDesktopHelper({ ...quiet, platform: 'darwin', arch: 'arm64' });
  assert.equal(result.status, 'unavailable');
  assert.equal(result.reason, 'toolchain_missing');
  assert.equal(existsSync(stale), false, '旧产物已清掉');
  assert.equal(JSON.parse(readFileSync(join(outputDir, 'build-status.json'), 'utf8')).status, 'unavailable');
  assert.throws(() => buildDesktopHelper({ ...quiet, platform: 'darwin', arch: 'arm64', strict: true }),
    /CREAONE_REQUIRE_DESKTOP_HELPER=1/u);

  const unsupported = buildDesktopHelper({ outputDir, log() {}, platform: 'linux', arch: 'x64' });
  assert.equal(unsupported.status, 'unsupported');
  const winArm = buildDesktopHelper({ outputDir, log() {}, platform: 'win32', arch: 'arm64' });
  assert.equal(winArm.status, 'unsupported', 'win32-arm64 不应误编译为 x64');
});

test('ci-plan 把电脑操作各层映射到专项测试，并按保守口径触发现有全部稳定性目标', () => {
  const expected = ['test/computer-use-assets.test.mjs', 'test/computer-use-driver.test.mjs', 'test/computer-use-manager.test.mjs',
    'test/computer-use-observations.test.mjs', 'test/computer-use-packaging.test.mjs', 'test/computer-use-read.test.mjs',
    'test/computer-use-runtime.test.mjs', 'test/computer-use-vision.test.mjs'];
  for (const path of ['common/computer-use.ts', 'src/integrations/computer-use/manager.ts', 'src/tools/desktop-tools.ts',
    'src/runtime/routes/computer-use-routes.ts', 'electron/desktop-host.ts', 'native/desktop-helper/macos/Sources/main.swift',
    'native/desktop-helper/windows/src/main.rs']) {
    const plan = planCi([path]);
    assert.equal(plan.full, false, path);
    assert.equal(plan.platform, true, path);
    assert.deepEqual(plan.tests, expected, path);
    assert.deepEqual(plan.platformTests, expected, path);
    assert.equal(plan.stability, true, path + '：子进程生命周期组件的源码变更不能跳过稳定性');
    assert.equal(plan.stabilityTargets.length, 10, path);
  }
  const testOnly = planCi(['test/computer-use-driver.test.mjs']);
  assert.equal(testOnly.platform, true, '单独修改电脑操作跨平台测试也必须触发平台 CI');
  assert.deepEqual(testOnly.platformTests, ['test/computer-use-driver.test.mjs']);
});
