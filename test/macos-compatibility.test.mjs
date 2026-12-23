import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import {
  evaluateMacOSCompatibility, MACOS_MINIMUM_SYSTEM_VERSION, parseMacOSVersion,
} from '../common/macos-compatibility.ts';
import {
  macosReaderCompilerArgs,
} from '../scripts/build-reader.mjs';
import {
  parseLipoArchitectures, parseOtoolMinimumVersions, verifyMacPackageLayout,
} from '../scripts/macos-package-verify.mjs';
import { checkUpdate } from '../src/runtime/updater.ts';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const compatibility = JSON.parse(read('release-compatibility.json'));

test('macOS 最低版本集中配置与构建、CI 和打包配置一致', () => {
  assert.equal(MACOS_MINIMUM_SYSTEM_VERSION, '15.0');
  assert.equal(compatibility.macOS.minimumSystemVersion, MACOS_MINIMUM_SYSTEM_VERSION);
  assert.deepEqual(compatibility.macOS.ciRunners, { arm64: 'macos-15' });
  const builder = parse(read('electron-builder.yml'));
  assert.equal(builder.mac.minimumSystemVersion, MACOS_MINIMUM_SYSTEM_VERSION);
  const readerArgs = macosReaderCompilerArgs('reader.c', 'reader.dylib');
  assert.ok(readerArgs.includes('-mmacosx-version-min=15.0'));
  assert.deepEqual(readerArgs.filter(value => value === '-arch'), ['-arch']);
  assert.equal(readerArgs[readerArgs.indexOf('-arch') + 1], 'arm64');
  assert.equal(readerArgs.includes('x86_64'), false);
  const ci = parse(read('.github/workflows/ci.yml'));
  assert.deepEqual(ci.jobs.platform.strategy.matrix.os, ['windows-latest', 'macos-15']);
  assert.deepEqual(ci.jobs.stability.strategy.matrix.os, ['windows-latest', 'macos-15']);
  const candidate = parse(read('.github/workflows/release-candidate.yml'));
  assert.deepEqual(
    candidate.jobs.candidate.strategy.matrix.include
      .map(item => item.key)
      .sort(),
    ['darwin-arm64', 'win32-x64'],
  );
  assert.deepEqual(
    candidate.jobs.candidate.strategy.matrix.include
      .filter(item => item.platform === 'darwin')
      .map(item => [item.arch, item.os]),
    [['arm64', 'macos-15']],
  );
});

test('macOS 系统版本解析严格拒绝 14.7 与异常格式，并接受 15.0 和更高版本', () => {
  const rejected = evaluateMacOSCompatibility('14.7');
  assert.equal(rejected.supported, false);
  assert.match(rejected.reason, /macOS 15\.0/u);
  assert.match(rejected.reason, /14\.7/u);
  for (const valid of ['15.0', '15.0.0', '15.1', '15.0.1', '16.0']) {
    assert.equal(evaluateMacOSCompatibility(valid).supported, true, valid);
  }
  for (const invalid of [undefined, null, '', '15', '015.0', '15.00', '15.0 beta', '24.0.0-darwin']) {
    const result = evaluateMacOSCompatibility(invalid);
    assert.equal(result.supported, false, String(invalid));
    assert.match(result.reason, /无法确认当前 macOS 版本/u);
  }
  assert.equal(parseMacOSVersion('15.0')?.[0], 15n);
});

test('macOS 版本与架构门禁隐藏安装入口，ARM64 与 Windows 更新保持可用', async () => {
  const digest = createHash('sha256').update('package').digest('hex');
  const manifest = {
    version: '9.9.9',
    publishedAt: '2026-12-22T00:00:00.000Z',
    notes: 'macOS 15 更新',
    downloads: {
      'darwin-arm64': { fileName: 'CreaOne.dmg', url: 'https://example.test/CreaOne.dmg', sha256: digest },
      win32: { fileName: 'CreaOne.exe', url: 'https://example.test/CreaOne.exe', sha256: digest },
    },
  };
  const fetcher = async url => ({
    ok: true, status: 200, url, text: async () => JSON.stringify(manifest),
  });
  const check = (systemVersion, arch = 'arm64') => checkUpdate(
    'https://example.test/latest.json', '1.0.0', AbortSignal.timeout(5000), fetcher,
    { platform: 'darwin', arch, systemVersion },
  );
  for (const systemVersion of ['14.7', 'bad-version']) {
    const blocked = await check(systemVersion);
    assert.equal(blocked.hasUpdate, false, systemVersion);
    assert.equal(blocked.latestVersion, '9.9.9');
    assert.equal(blocked.downloadUrl, null);
    assert.equal(blocked.download, null);
    assert.equal(blocked.minimumSystemVersion, MACOS_MINIMUM_SYSTEM_VERSION);
    assert.equal(blocked.updateBlockedCode, 'macos-version');
    assert.ok(blocked.updateBlockedReason);
  }
  for (const systemVersion of ['15.0', '15.1', '16.0']) {
    const accepted = await check(systemVersion);
    assert.equal(accepted.hasUpdate, true, systemVersion);
    assert.equal(accepted.download?.url, manifest.downloads['darwin-arm64'].url);
    assert.equal(accepted.updateBlockedReason, undefined);
  }
  const intel = await check('15.0', 'x64');
  assert.equal(intel.hasUpdate, false);
  assert.equal(intel.latestVersion, '9.9.9');
  assert.equal(intel.downloadUrl, null);
  assert.equal(intel.download, null);
  assert.equal(intel.updateBlockedCode, 'macos-architecture');
  assert.match(intel.updateBlockedReason, /不再提供 Intel Mac 安装包/u);
  const windows = await checkUpdate(
    'https://example.test/latest.json', '1.0.0', AbortSignal.timeout(5000), fetcher,
    { platform: 'win32', arch: 'x64', systemVersion: 'not-used' },
  );
  assert.equal(windows.hasUpdate, true);
  assert.equal(windows.download?.url, manifest.downloads.win32.url);
});

test('macOS ARM64 候选包验证 Info.plist、应用架构和 reader LC_BUILD_VERSION', () => {
  assert.deepEqual(parseLipoArchitectures('x86_64 arm64\n'), ['x86_64', 'arm64']);
  assert.deepEqual(parseOtoolMinimumVersions(`
Load command 7
      cmd LC_BUILD_VERSION
  cmdsize 32
    minos 15.0
      sdk 15.0
      cmd LC_LOAD_DYLIB
`), ['15.0']);

  const resources = join('/tmp', 'CreaOne-arm64.app', 'Contents', 'Resources');
  const executableSuffix = join('Contents', 'MacOS', 'CreaOne');
  const run = (file, args) => {
    if (file === '/usr/bin/plutil') return '15.0\n';
    if (file === '/usr/bin/lipo' && args.at(-1).endsWith(executableSuffix)) return 'arm64\n';
    if (file === '/usr/bin/lipo' && args.at(-1).endsWith('artifact-reader.dylib')) return 'arm64\n';
    if (file === 'xcrun' && args[0] === 'otool') {
      return '      cmd LC_BUILD_VERSION\n    minos 15.0\n';
    }
    throw new Error(`unexpected command ${file} ${args.join(' ')}`);
  };
  const verified = verifyMacPackageLayout({ resources, expectedArch: 'arm64', run });
  assert.equal(verified.minimumSystemVersion, '15.0');
  assert.deepEqual(verified.executableArchitectures, ['arm64']);
  assert.deepEqual(verified.readerArchitectures, ['arm64']);
  assert.deepEqual(verified.readerBuildVersions, { arm64: '15.0' });
  assert.throws(() => verifyMacPackageLayout({ resources, expectedArch: 'x64', run }),
    /只支持 macOS arm64/u);
});

test('macOS ARM64 候选包的最低系统版本、架构或 reader minos 错误都会阻断发布', () => {
  const resources = join('/tmp', 'Invalid-arm64.app', 'Contents', 'Resources');
  const executableSuffix = join('Contents', 'MacOS', 'CreaOne');
  const base = (overrides = {}) => (file, args) => {
    if (file === '/usr/bin/plutil') return overrides.plist ?? '15.0';
    if (file === '/usr/bin/lipo' && args.at(-1).endsWith(executableSuffix)) {
      return overrides.appArch ?? 'arm64';
    }
    if (file === '/usr/bin/lipo') return overrides.readerArchs ?? 'arm64';
    if (file === 'xcrun' && args[0] === 'otool') {
      return `cmd LC_BUILD_VERSION\nminos ${overrides.minimum ?? '15.0'}\n`;
    }
    throw new Error(file);
  };
  assert.throws(() => verifyMacPackageLayout({
    resources, expectedArch: 'arm64', run: base({ plist: '14.7\n' }),
  }), /LSMinimumSystemVersion|最低系统版本/u);
  assert.throws(() => verifyMacPackageLayout({
    resources, expectedArch: 'arm64', run: base({ appArch: 'x86_64' }),
  }), /应用架构/u);
  assert.throws(() => verifyMacPackageLayout({
    resources, expectedArch: 'arm64', run: base({ readerArchs: 'arm64 x86_64' }),
  }), /必须仅包含 arm64/u);
  assert.throws(() => verifyMacPackageLayout({
    resources, expectedArch: 'arm64', run: base({ minimum: '14.7' }),
  }), /reader.*minos|minos.*应为/u);
});
