import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import JSZip from 'jszip';
import compatibility from '../release-compatibility.json' with { type: 'json' };

const path = name => fileURLToPath(new URL('../' + name, import.meta.url));
const source = path('native/artifact-reader.c');
const output = path('electron/dist/src/storage/artifact-reader');
export const WINDOWS_BUILD_BATCH = 'build-msvc.cmd';
export const MACOS_MINIMUM_SYSTEM_VERSION = compatibility.macOS.minimumSystemVersion;

export function macosReaderCompilerArgs(sourceFile, candidate, minimumSystemVersion = MACOS_MINIMUM_SYSTEM_VERSION) {
  return ['-O2', '-Wall', '-Wextra', '-dynamiclib', '-arch', 'arm64', '-arch', 'x86_64',
    '-mmacosx-version-min=' + minimumSystemVersion,
    sourceFile, '-install_name', '@loader_path/artifact-reader.dylib', '-o', candidate];
}

function quoteBatch(value) {
  return '"' + value.replaceAll('%', '%%').replaceAll('"', '""') + '"';
}

export function windowsBuildBatch(vcvars, compilerArgs, compiler = 'cl.exe') {
  return ['@echo off', 'call ' + quoteBatch(vcvars) + ' >nul',
    'if errorlevel 1 exit /b %errorlevel%',
    compiler + ' ' + compilerArgs.map(quoteBatch).join(' ')].join('\r\n') + '\r\n';
}

/**
 * Node 在 Windows 上不能直接 execFile .cmd（会 EINVAL）；统一经 cmd.exe 调用当前目录下的固定批处理名，
 * 避免把带空格或特殊字符的临时路径交给 cmd 解析。
 */
export function runWindowsBuildBatch(vcvars, compilerArgs, dir, { compiler = 'cl.exe', env = process.env } = {}) {
  const batch = join(dir, WINDOWS_BUILD_BATCH);
  writeFileSync(batch, windowsBuildBatch(vcvars, compilerArgs, compiler));
  execFileSync(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'call', WINDOWS_BUILD_BATCH], {
    stdio: 'inherit', cwd: dir, env, windowsHide: true,
  });
  return batch;
}

function findVcvars64(env = process.env) {
  if (env.CREAONE_WINDOWS_VCVARS64) {
    const explicit = env.CREAONE_WINDOWS_VCVARS64;
    if (!existsSync(explicit)) throw new Error('CREAONE_WINDOWS_VCVARS64 指向的文件不存在：' + explicit);
    return explicit;
  }
  const vswhere = join(env['ProgramFiles(x86)'] ?? '', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (existsSync(vswhere)) {
    try {
      const found = execFileSync(vswhere, ['-latest', '-products', '*',
        '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
        '-find', 'VC\\Auxiliary\\Build\\vcvars64.bat'], { encoding: 'utf8' })
        .trim().split(/\r?\n/u).find(Boolean);
      if (found) return found;
    } catch {
      // vswhere 存在但没有匹配的 C++ 工具链时，继续给出统一的安装提示。
    }
  }
  throw new Error('未找到 MSVC x64 工具链。请安装 Visual Studio Build Tools 的“使用 C++ 的桌面开发”和 Windows SDK，' +
    '或在 Developer Command Prompt 中运行，或用 CREAONE_WINDOWS_VCVARS64 指定 vcvars64.bat。');
}

export function windowsCompilerSetup(env = process.env) {
  if (env.VCToolsInstallDir && env.INCLUDE) return { direct: true };
  return { direct: false, vcvars: findVcvars64(env) };
}

export function windowsCompilerArgs(dir, sourceFile, candidate) {
  return ['/nologo', '/LD', '/O2', '/std:c11', '/experimental:c11atomics', '/W4',
    '/I', dir, sourceFile, '/link', '/OUT:' + candidate];
}

// Windows SDK 不提供 SQLite 扩展头文件。固定上游归档和摘要，只提取两个头文件。
// 编译时通过 sqlite3_api_routines 使用宿主 SQLite，无需分发额外的数据库运行库。
async function windowsHeaders(dir) {
  const cache = path('node_modules/.cache/creaone');
  const name = 'sqlite-amalgamation-3510200';
  const archive = join(cache, name + '.zip');
  const digest = '6e2a845a493026bdbad0618b2b5a0cf48584faab47384480ed9f592d912f23ec';
  let bytes = existsSync(archive) ? readFileSync(archive) : undefined;
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== digest) {
    const response = await fetch('https://www.sqlite.org/2026/' + name + '.zip', { signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error('下载 SQLite 头文件失败 HTTP ' + response.status);
    bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('SQLite 归档校验失败');
    mkdirSync(cache, { recursive: true });
    writeFileSync(archive, bytes);
  }
  const zip = await JSZip.loadAsync(bytes);
  for (const file of ['sqlite3.h', 'sqlite3ext.h']) {
    writeFileSync(join(dir, file), await zip.file(name + '/' + file).async('nodebuffer'));
  }
}

async function main() {
  if (process.platform === 'darwin') {
    // 避免覆盖内容相同的动态库。macOS 重新加载刚写入的库会拖慢首个预览线程。
    const target = output + '.dylib';
    const dir = mkdtempSync(output + '-');
    const candidate = join(dir, 'artifact-reader.dylib');
    try {
      execFileSync('xcrun', ['clang', ...macosReaderCompilerArgs(source, candidate)], { stdio: 'inherit' });
      if (!existsSync(target) || !readFileSync(candidate).equals(readFileSync(target))) renameSync(candidate, target);
    } finally { rmSync(dir, { force: true, recursive: true }); }
  } else if (process.platform === 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'creaone-reader-'));
    const target = output + '.dll';
    const candidate = join(dir, 'artifact-reader.dll');
    try {
      await windowsHeaders(dir);
      const compilerArgs = windowsCompilerArgs(dir, source, candidate);
      const setup = windowsCompilerSetup();
      if (setup.direct) {
        execFileSync('cl.exe', compilerArgs, { stdio: 'inherit', cwd: dir });
      } else {
        console.log('Windows reader 使用 MSVC x64：' + setup.vcvars);
        runWindowsBuildBatch(setup.vcvars, compilerArgs, dir);
      }
      if (!existsSync(candidate)) throw new Error('MSVC 未生成 reader DLL：' + candidate);
      mkdirSync(dirname(target), { recursive: true });
      if (!existsSync(target) || !readFileSync(candidate).equals(readFileSync(target))) {
        const staged = target + '.' + process.pid + '.tmp';
        try {
          copyFileSync(candidate, staged);
          rmSync(target, { force: true });
          renameSync(staged, target);
        } finally {
          rmSync(staged, { force: true });
        }
      }
    } finally {
      try {
        rmSync(dir, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
      } catch (error) {
        console.warn(`无法清理 reader 临时编译目录 ${dir}: ${error.code ?? error.message}`);
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
