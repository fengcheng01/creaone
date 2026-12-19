import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const [resources] = process.argv.slice(2);
if (!resources) throw new Error('请传入打包后的 Resources 目录');
const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve('app-builder-lib'));
const { listPackage, statFile } = builderRequire('@electron/asar');
const archive = join(resources, 'app.asar');
const paths = listPackage(archive).map(path => path.replaceAll('\\', '/'));
for (const file of ['assets/brand/trayTemplate.png', 'assets/brand/trayTemplate@2x.png', 'assets/brand/tray.png', 'assets/brand/tray-win.ico',
  'electron/dist/electron/main.js', 'electron/dist/electron/preload.cjs',
  'electron/dist/src/storage/database-worker.js', 'electron/dist/src/storage/log-search.js',
  'electron/dist/src/storage/artifact-bytes.js', 'electron/dist/src/storage/artifact-text.js', 'electron/dist/src/storage/json-segments.js',
  'electron/dist/src/runtime/office-preview-worker.js', 'electron/dist/src/runtime/office-spreadsheet-worker.js',
  'electron/dist/src/runtime/office-document-worker.js',
  'electron/dist/src/storage/excel-diff-worker.js', 'renderer/dist/index.html']) {
  assert.ok(paths.includes('/' + file), '打包缺少 ' + file);
}
const pdfEntry = paths.find(path => /^\/node_modules\/unpdf\/dist\/.*\.(?:mjs|cjs)$/u.test(path));
assert.ok(pdfEntry, '打包缺少 unpdf 运行文件');
const unpacked = ['assets/builtin/plugins/.keep', pdfEntry.slice(1)];
if (process.platform === 'darwin') unpacked.push('electron/dist/src/storage/artifact-reader.dylib');
if (process.platform === 'win32') unpacked.push('electron/dist/src/storage/artifact-reader.dll');
for (const file of unpacked) {
  const native = join(...file.split('/'));
  assert.equal(statFile(archive, native).unpacked, true, '文件应在 ASAR 外解包：' + file);
  assert.ok(statSync(join(resources, 'app.asar.unpacked', native)).isFile());
}
console.log('安装包资源已校验');
