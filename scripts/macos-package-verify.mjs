import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import compatibility from '../release-compatibility.json' with { type: 'json' };
import {
  compareMacOSVersions, parseMacOSVersion,
} from '../common/macos-compatibility.ts';

export const MACOS_MINIMUM_SYSTEM_VERSION = compatibility.macOS.minimumSystemVersion;
export const MACOS_READER_ARCHITECTURES = ['arm64', 'x86_64'];

function commandOutput(file, args) {
  return execFileSync(file, args, { encoding: 'utf8' }).trim();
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
  const expectedMachine = expectedArch === 'arm64' ? 'arm64' : expectedArch === 'x64' ? 'x86_64' : null;
  assert.ok(expectedMachine, `不支持的 macOS 候选架构：${expectedArch}`);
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
    `artifact-reader.dylib 必须同时包含 arm64 与 x86_64，实际为 ${readerArchitectures.join(', ')}`);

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
