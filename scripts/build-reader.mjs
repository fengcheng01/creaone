import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const path = name => fileURLToPath(new URL('../' + name, import.meta.url));
const source = path('native/artifact-reader.c');
const output = path('electron/dist/src/storage/artifact-reader');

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

if (process.platform === 'darwin') {
  // 避免覆盖内容相同的动态库。macOS 重新加载刚写入的库会拖慢首个预览线程。
  const target = output + '.dylib';
  const dir = mkdtempSync(output + '-');
  const candidate = join(dir, 'artifact-reader.dylib');
  try {
    execFileSync('xcrun', ['clang', '-O2', '-Wall', '-Wextra', '-dynamiclib', '-arch', 'arm64', '-arch', 'x86_64',
      source, '-install_name', '@loader_path/artifact-reader.dylib', '-o', candidate], { stdio: 'inherit' });
    if (!existsSync(target) || !readFileSync(candidate).equals(readFileSync(target))) renameSync(candidate, target);
  } finally { rmSync(dir, { force: true, recursive: true }); }
} else if (process.platform === 'win32') {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-reader-'));
  try {
    await windowsHeaders(dir);
    execFileSync('clang.exe', ['--target=x86_64-pc-windows-msvc', '-std=c11', '-O2', '-Wall', '-Wextra',
      '-shared', '-I', dir, source, '-o', output + '.dll'], { stdio: 'inherit', cwd: dir });
  } finally { rmSync(dir, { force: true, recursive: true }); }
}
