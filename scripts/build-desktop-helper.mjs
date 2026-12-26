import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { COMPUTER_USE_HELPER_VERSION, COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';
import compatibility from '../release-compatibility.json' with { type: 'json' };

const path = name => fileURLToPath(new URL('../' + name, import.meta.url));
export const DESKTOP_HELPER = Object.freeze({
  /** 安装包内的布局：<输出目录>/<platform>-<arch>/{可执行文件, manifest.json}。 */
  outputDir: path('electron/dist/desktop-helper'),
  macSources: path('native/desktop-helper/macos/Sources'),
  windowsCrate: path('native/desktop-helper/windows'),
  windowsTarget: 'x86_64-pc-windows-msvc',
  /** 实现时参考了上游的边界划分，未复制其源代码；清单保留引用供合规核对。 */
  upstream: Object.freeze({ name: 'Freefall', commit: 'a85dec96ac00fbbd59b36a1f308a3b57c9a1c16a', license: 'MIT' }),
});

export const desktopHelperFileName = platform => platform === 'win32' ? 'creaone-desktop-helper.exe' : 'creaone-desktop-helper';

export function macosHelperCompilerArgs(sources, output, arch, minimumSystemVersion = compatibility.macOS.minimumSystemVersion) {
  return ['-O', '-target', `${arch}-apple-macos${minimumSystemVersion}`, '-o', output, ...sources];
}

export function macosHelperSignArgs(output) {
  return ['--force', '--sign', '-', output];
}

export function windowsHelperBuildArgs(target) {
  return ['build', '--release', '--locked', '--target', target];
}

export function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** 写出清单：宿主启动前按它核验版本、协议、平台、架构与可执行文件的 SHA256。 */
export function writeDesktopHelperManifest({ directory, file, platform, arch }) {
  const manifest = {
    version: COMPUTER_USE_HELPER_VERSION,
    protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
    platform,
    arch,
    sha256: sha256File(join(directory, file)),
    file,
    license: 'MIT',
    upstream: { ...DESKTOP_HELPER.upstream },
  };
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

function writeStatus(outputDir, status) {
  mkdirSync(outputDir, { recursive: true });
  // 打包时整个目录作为额外资源复制；状态文件让「没有构建出 helper」在安装包里可被核对。
  writeFileSync(join(outputDir, 'build-status.json'), JSON.stringify({
    ...status, helperVersion: COMPUTER_USE_HELPER_VERSION, protocolVersion: COMPUTER_USE_PROTOCOL_VERSION,
  }, null, 2) + '\n');
}

function toolVersion(command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/u)[0];
  } catch {
    return 'unknown';
  }
}

/**
 * 构建当前平台的电脑操作 helper 并写出清单。
 * 这项能力默认关闭，缺少工具链时只让它在安装包里不可用，不阻塞普通构建；
 * 设置 CREAONE_REQUIRE_DESKTOP_HELPER=1 时任何失败都是构建失败（用于发版门禁）。
 */
export function buildDesktopHelper({
  platform = process.platform, arch = process.arch, strict = process.env.CREAONE_REQUIRE_DESKTOP_HELPER === '1',
  log = console.log, outputDir = DESKTOP_HELPER.outputDir, macSources = DESKTOP_HELPER.macSources,
  windowsCrate = DESKTOP_HELPER.windowsCrate,
} = {}) {
  const label = `${platform}-${arch}`;
  const directory = join(outputDir, label);
  // 先清掉上一次的产物：本次构建失败时，安装包不会带上来源不明的旧 helper。
  rmSync(directory, { force: true, recursive: true });
  const fail = (reason, detail) => {
    writeStatus(outputDir, { platform, arch, status: 'unavailable', reason, detail });
    log(`电脑操作 helper 未构建（${reason}）：${detail}。安装包内这项能力将显示为不可用。`);
    if (strict) throw new Error('CREAONE_REQUIRE_DESKTOP_HELPER=1：电脑操作 helper 构建失败');
    return { status: 'unavailable', reason, detail };
  };
  if (!((platform === 'darwin' && ['arm64', 'x64'].includes(arch)) || (platform === 'win32' && arch === 'x64'))) {
    writeStatus(outputDir, { platform, arch, status: 'unsupported', reason: 'unsupported_platform' });
    return { status: 'unsupported', reason: 'unsupported_platform' };
  }
  try {
    mkdirSync(directory, { recursive: true });
    const file = desktopHelperFileName(platform);
    const binary = join(directory, file);
    let toolchain;
    if (platform === 'darwin') {
      toolchain = 'swiftc ' + toolVersion('xcrun', ['swiftc', '--version']);
      const sources = readdirSync(macSources).filter(name => name.endsWith('.swift'))
        .sort().map(name => join(macSources, name));
      execFileSync('xcrun', ['swiftc', ...macosHelperCompilerArgs(sources, binary, arch === 'arm64' ? 'arm64' : 'x86_64')],
        { stdio: 'inherit' });
      chmodSync(binary, 0o755);
      execFileSync('codesign', macosHelperSignArgs(binary), { stdio: 'inherit' });
    } else {
      toolchain = 'cargo ' + toolVersion('cargo', ['--version']);
      execFileSync('cargo', windowsHelperBuildArgs(DESKTOP_HELPER.windowsTarget), { cwd: windowsCrate, stdio: 'inherit' });
      copyFileSync(join(windowsCrate, 'target', DESKTOP_HELPER.windowsTarget, 'release', file), binary);
    }
    const size = statSync(binary).size;
    if (size <= 0) throw new Error('编译器没有生成可执行文件');
    const manifest = writeDesktopHelperManifest({ directory, file, platform, arch });
    const status = { platform, arch, status: 'built', toolchain, sha256: manifest.sha256, bytes: size };
    writeStatus(outputDir, status);
    log(`电脑操作 helper 已构建：${label} ${manifest.version}（协议 ${manifest.protocolVersion}，${size} 字节）`);
    return status;
  } catch (error) {
    rmSync(directory, { force: true, recursive: true });
    return fail('toolchain_missing', String(error.message).split(/\r?\n/u)[0].slice(0, 200) || '未知错误');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = buildDesktopHelper();
  if (result.status === 'unavailable') process.exitCode = process.env.CREAONE_REQUIRE_DESKTOP_HELPER === '1' ? 1 : 0;
}
