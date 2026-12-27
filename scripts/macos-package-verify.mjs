import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import compatibility from '../release-compatibility.json' with { type: 'json' };
import {
  compareMacOSVersions, parseMacOSVersion,
} from '../common/macos-compatibility.ts';

export const MACOS_MINIMUM_SYSTEM_VERSION = compatibility.macOS.minimumSystemVersion;
export const MACOS_READER_ARCHITECTURES = ['arm64'];
export const MACOS_APP_BUNDLE_IDENTIFIER = 'com.creaone.workbench';
export const MACOS_DESKTOP_HELPER_IDENTIFIER = 'com.creaone.workbench.desktop-helper';

function commandOutput(file, args) {
  return execFileSync(file, args, { encoding: 'utf8' }).trim();
}

function codesignOutput(file, args) {
  // codesign -dvvv 的签名信息默认输出至 stderr，退出码为 0 时仍需读取 stderr。
  const result = spawnSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${file} ${args.join(' ')} 失败（退出码 ${result.status}）：${String(result.stderr ?? '').trim()}`);
  }
  return `${String(result.stdout ?? '')}\n${String(result.stderr ?? '')}`.trim();
}

/** 解析 `codesign -dvvv` 输出中的签名标识、团队 ID、签名类型与证书链。 */
export function parseCodesignDetails(output) {
  let identifier = null;
  let teamId = null;
  let signature = null;
  const authorities = [];
  for (const rawLine of String(output ?? '').split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.startsWith('Identifier=')) {
      identifier = line.slice('Identifier='.length).trim() || null;
    } else if (line.startsWith('TeamIdentifier=')) {
      const value = line.slice('TeamIdentifier='.length).trim();
      teamId = value && value !== 'not set' ? value : null;
    } else if (line.startsWith('Signature=')) {
      signature = line.slice('Signature='.length).trim().toLowerCase() || null;
    } else if (line.startsWith('Authority=')) {
      const authority = line.slice('Authority='.length).trim();
      if (authority) authorities.push(authority);
    }
  }
  const hasDeveloperId = authorities.some(entry => entry.startsWith('Developer ID Application:'));
  const mode = hasDeveloperId ? 'developer-id' : signature === 'adhoc' ? 'adhoc' : 'other';
  return { identifier, teamId, signature, authorities, mode };
}

/**
 * 核验 macOS 候选包主应用与桌面 helper 的签名标识与一致性：
 * - 主应用 Bundle ID 与签名 identifier 必须为 com.creaone.workbench；
 * - helper 签名 identifier 必须为 com.creaone.workbench.desktop-helper；
 * - 主应用与 helper 签名模式必须一致；正式签名下 teamId 必须非空且相同；
 * - requireDeveloperId=true 时拒绝 ad-hoc 与非正式签名。
 */
export function verifyMacCodeSignatures({
  resources,
  requireDeveloperId = process.env.CREAONE_REQUIRE_MAC_DEVELOPER_ID === '1',
  run = codesignOutput,
  plistRun = commandOutput,
} = {}) {
  assert.ok(resources, '需要打包后的 Resources 目录');
  const contents = join(resources, '..');
  const appBundle = resolve(contents, '..');
  const plist = join(contents, 'Info.plist');
  const helper = join(resources, 'desktop-helper', 'darwin-arm64', 'creaone-desktop-helper');

  const bundleIdentifier = String(plistRun('/usr/bin/plutil', [
    '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist,
  ])).trim();
  assert.equal(bundleIdentifier, MACOS_APP_BUNDLE_IDENTIFIER,
    `Info.plist 的 CFBundleIdentifier 为 ${bundleIdentifier}，应为 ${MACOS_APP_BUNDLE_IDENTIFIER}`);

  const app = parseCodesignDetails(run('/usr/bin/codesign', ['-dvvv', appBundle]));
  const helperSig = parseCodesignDetails(run('/usr/bin/codesign', ['-dvvv', helper]));

  assert.equal(app.identifier, MACOS_APP_BUNDLE_IDENTIFIER,
    `主应用签名 Identifier 为 ${app.identifier ?? '空'}，应为 ${MACOS_APP_BUNDLE_IDENTIFIER}`);
  assert.equal(helperSig.identifier, MACOS_DESKTOP_HELPER_IDENTIFIER,
    `helper 签名 Identifier 为 ${helperSig.identifier ?? '空'}，应为 ${MACOS_DESKTOP_HELPER_IDENTIFIER}`);
  assert.equal(app.mode, helperSig.mode,
    `主应用与 helper 签名模式不一致：app=${app.mode} helper=${helperSig.mode}`);

  if (requireDeveloperId) {
    assert.equal(app.mode, 'developer-id', `要求 Developer ID 签名，实际为 ${app.mode}`);
  }
  if (app.mode === 'developer-id') {
    assert.ok(app.teamId, 'Developer ID 签名缺少主应用 TeamIdentifier');
    assert.equal(app.teamId, helperSig.teamId,
      `主应用与 helper 的 TeamIdentifier 不一致：app=${app.teamId} helper=${helperSig.teamId ?? '空'}`);
  }

  return {
    bundleIdentifier,
    mode: app.mode,
    teamId: app.teamId,
    appIdentifier: app.identifier,
    helperIdentifier: helperSig.identifier,
    stableAcrossUpdates: app.mode === 'developer-id' && Boolean(app.teamId),
  };
}

export function parseLipoArchitectures(output) {
  return String(output).trim().split(/\s+/u).filter(Boolean);
}

export function parseOtoolMinimumVersions(output) {
  const versions = [];
  let buildVersion = false;
  for (const line of String(output).split(/\r?\n/u)) {
    const command = /^\s*cmd\s+(\S+)/u.exec(line);
    if (command) {
      buildVersion = command[1] === 'LC_BUILD_VERSION';
      continue;
    }
    if (!buildVersion) continue;
    const minimum = /^\s*minos\s+(\d+(?:\.\d+){1,2})\s*$/u.exec(line);
    if (minimum) versions.push(minimum[1]);
  }
  return versions;
}

export function verifyMacPackageLayout({
  resources,
  expectedArch = process.env.CREAONE_EXPECTED_MACOS_ARCH || process.arch,
  run = commandOutput,
} = {}) {
  assert.ok(resources, '需要打包后的 Resources 目录');
  assert.equal(expectedArch, 'arm64', `后续版本只支持 macOS arm64，不再支持 ${expectedArch}`);
  const expectedMachine = 'arm64';
  const contents = join(resources, '..');
  const plist = join(contents, 'Info.plist');
  const executable = join(contents, 'MacOS', 'CreaOne');
  const reader = join(resources, 'app.asar.unpacked', 'electron', 'dist', 'src', 'storage', 'artifact-reader.dylib');

  const minimumSystemVersion = String(run('/usr/bin/plutil', [
    '-extract', 'LSMinimumSystemVersion', 'raw', '-o', '-', plist,
  ])).trim();
  const expectedMinimum = parseMacOSVersion(MACOS_MINIMUM_SYSTEM_VERSION);
  const actualMinimum = parseMacOSVersion(minimumSystemVersion);
  assert.ok(actualMinimum, `Info.plist 的 LSMinimumSystemVersion 无效：${minimumSystemVersion}`);
  assert.ok(expectedMinimum, '集中配置的 macOS 最低版本无效');
  assert.equal(compareMacOSVersions(actualMinimum, expectedMinimum), 0,
    `Info.plist 最低系统版本为 ${minimumSystemVersion}，应为 ${MACOS_MINIMUM_SYSTEM_VERSION}`);

  const executableArchitectures = parseLipoArchitectures(run('/usr/bin/lipo', ['-archs', executable]));
  assert.deepEqual(executableArchitectures, [expectedMachine],
    `安装包应用架构 ${executableArchitectures.join(', ')} 与候选 ${expectedArch} 不一致`);

  const readerArchitectures = parseLipoArchitectures(run('/usr/bin/lipo', ['-archs', reader])).sort();
  assert.deepEqual(readerArchitectures, MACOS_READER_ARCHITECTURES,
    `artifact-reader.dylib 必须仅包含 arm64，实际为 ${readerArchitectures.join(', ')}`);

  const readerBuildVersions = {};
  for (const architecture of MACOS_READER_ARCHITECTURES) {
    const versions = parseOtoolMinimumVersions(
      run('xcrun', ['otool', '-arch', architecture, '-l', reader]),
    );
    assert.equal(versions.length, 1,
      `artifact-reader.dylib ${architecture} 缺少唯一的 LC_BUILD_VERSION.minos`);
    const parsed = parseMacOSVersion(versions[0]);
    assert.ok(parsed, `artifact-reader.dylib ${architecture} minos 无效：${versions[0]}`);
    assert.equal(compareMacOSVersions(parsed, expectedMinimum), 0,
      `artifact-reader.dylib ${architecture} minos 为 ${versions[0]}，应为 ${MACOS_MINIMUM_SYSTEM_VERSION}`);
    readerBuildVersions[architecture] = versions[0];
  }

  return {
    minimumSystemVersion,
    expectedArch,
    executableArchitectures,
    readerArchitectures,
    readerBuildVersions,
  };
}
