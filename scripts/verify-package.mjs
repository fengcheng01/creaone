import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyMacCodeSignatures, verifyMacPackageLayout } from './macos-package-verify.mjs';

const [resources] = process.argv.slice(2);
if (!resources) throw new Error('请传入打包后的 Resources 目录');
const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve('app-builder-lib'));
const { extractFile, listPackage, statFile } = builderRequire('@electron/asar');
const archive = join(resources, 'app.asar');
const paths = listPackage(archive).map(path => path.replaceAll('\\', '/'));
for (const file of ['assets/brand/trayTemplate.png', 'assets/brand/trayTemplate@2x.png', 'assets/brand/tray.png', 'assets/brand/tray-win.ico',
  'electron/dist/electron/main.js', 'electron/dist/electron/preload.cjs',
  'electron/dist/update-public-key.pem',
  'electron/dist/src/storage/database-worker.js', 'electron/dist/src/storage/database-write-worker.js', 'electron/dist/src/storage/log-search.js',
  'electron/dist/src/storage/artifact-bytes.js', 'electron/dist/src/storage/artifact-text.js', 'electron/dist/src/storage/json-segments.js',
  'electron/dist/src/runtime/office-preview-worker.js', 'electron/dist/src/runtime/office-spreadsheet-worker.js',
  'electron/dist/src/runtime/office-document-worker.js',
  'electron/dist/src/storage/excel-diff-worker.js', 'renderer/dist/index.html']) {
  assert.ok(paths.includes('/' + file), '打包缺少 ' + file);
}
const embeddedKeyRel = 'electron/dist/update-public-key.pem';
const embeddedKeyNative = join(...embeddedKeyRel.split('/'));
assert.notEqual(statFile(archive, embeddedKeyNative).unpacked, true, '更新验签公钥应保留在 app.asar 内');
const embeddedPublicPem = extractFile(archive, embeddedKeyNative).toString('utf8').trim();
const embeddedPublicKey = createPublicKey(embeddedPublicPem);
assert.equal(embeddedPublicKey.asymmetricKeyType, 'ed25519', '内置更新验签公钥必须是 Ed25519');
const normalizedEmbeddedPem = embeddedPublicKey.export({ type: 'spki', format: 'pem' }).toString();
const configuredPublicKey = process.env.CREAONE_UPDATE_PUBLIC_KEY?.trim();
if (configuredPublicKey) {
  const configured = createPublicKey(configuredPublicKey);
  assert.equal(configured.asymmetricKeyType, 'ed25519', '配置的更新验签公钥必须是 Ed25519');
  assert.equal(
    configured.export({ type: 'spki', format: 'pem' }).toString(),
    normalizedEmbeddedPem,
    '打包内置公钥与 CI 配置的更新验签公钥不匹配',
  );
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
// 电脑操作只在 macOS 与 Windows 开放：这两个平台的候选包必须带齐 helper。
// 清单、平台、架构、协议版本、版本号与 SHA256 由同一套定位逻辑核验，缺任何一项都不放行；其他平台不打包 helper，不检查。
if (process.platform === 'darwin' || process.platform === 'win32') {
  const { locateDesktopHelper } = await import('../src/integrations/computer-use/helper-assets.ts');
  const expectedArch = process.env.CREAONE_EXPECTED_MACOS_ARCH?.trim();
  const helper = locateDesktopHelper({ resourcesPath: resources, ...(expectedArch ? { arch: expectedArch } : {}) });
  assert.equal(helper.reason, undefined, `候选包缺少可用的电脑操作 helper：${helper.detail ?? ''}`);
  console.log(`电脑操作 helper 已核验：${helper.manifest.platform}-${helper.manifest.arch} ${helper.manifest.version} ` +
    `sha256=${helper.manifest.sha256.slice(0, 12)}`);
}
if (process.platform === 'darwin') {
  const macos = verifyMacPackageLayout({ resources });
  const signing = verifyMacCodeSignatures({ resources });
  const report = process.env.CREAONE_PACKAGE_VERIFY_REPORT?.trim();
  if (report) {
    mkdirSync(dirname(report), { recursive: true });
    writeFileSync(report, JSON.stringify({
      schemaVersion: 1,
      platform: process.platform,
      expectedArch: macos.expectedArch,
      resources,
      status: 'passed',
      macos,
      signing,
      checkedAt: new Date().toISOString(),
    }, null, 2) + '\n');
  }
  console.log(`macOS 包兼容性已校验：${macos.minimumSystemVersion}，${macos.expectedArch}`);
  console.log(`macOS 签名已校验：mode=${signing.mode}，app=${signing.appIdentifier}，helper=${signing.helperIdentifier}` +
    `${signing.teamId ? `，team=${signing.teamId}` : ''}，stableAcrossUpdates=${signing.stableAcrossUpdates}`);
}

// 直接从 app.asar 提取编译产物，验证正式包中的 updater.js 默认强验签且拒收无签名/篡改清单。
const sandbox = mkdtempSync(join(tmpdir(), 'creaone-verify-asar-'));
try {
  for (const entry of paths) {
    if (entry !== '/package.json' && !entry.startsWith('/electron/dist/')) continue;
    const rel = entry.slice(1);
    const native = join(...rel.split('/'));
    const stat = statFile(archive, native);
    if (stat.files) continue;
    const target = join(sandbox, native);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, extractFile(archive, native));
  }
  symlinkSync(join(process.cwd(), 'node_modules'), join(sandbox, 'node_modules'), 'junction');
  const { checkUpdate } = await import(pathToFileURL(join(sandbox, 'electron', 'dist', 'src', 'runtime', 'updater.js')).href);
  const { canonicalUpdateManifestPayload } = await import(
    pathToFileURL(join(sandbox, 'electron', 'dist', 'common', 'update-signature.js')).href
  );
  const signal = AbortSignal.timeout(5000);
  const makeFetcher = body => async url => ({
    ok: true, status: 200, url, text: async () => JSON.stringify(body),
  });
  const baseManifest = {
    version: '9.9.9',
    publishedAt: '2026-12-19T00:00:00.000Z',
    notes: '打包产物验签验证',
    downloads: {
      win32: { fileName: 'CreaOne-9.9.9-win-x64.exe', url: 'https://example.test/win.exe', sha256: 'a'.repeat(64) },
    },
  };
  await assert.rejects(
    checkUpdate('https://example.test/latest.json', '1.0.0', signal, makeFetcher(baseManifest), {
      appPath: sandbox, requireSignature: true, allowEnvKeyOverride: false,
    }),
    /签名校验失败/u,
    '打包产物必须拒绝无签名更新清单',
  );
  await assert.rejects(
    checkUpdate('https://example.test/latest.json', '1.0.0', signal,
      makeFetcher({ ...baseManifest, signature: Buffer.alloc(64, 1).toString('base64') }),
      { appPath: sandbox, requireSignature: true, allowEnvKeyOverride: false }),
    /签名校验失败/u,
    '打包产物必须拒绝非法签名更新清单',
  );
  const signingPrivateKey = process.env.CREAONE_UPDATE_SIGNING_PRIVATE_KEY?.trim();
  if (signingPrivateKey) {
    const privateKey = createPrivateKey(signingPrivateKey);
    const derivedPublic = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
    assert.equal(derivedPublic, normalizedEmbeddedPem, '打包内置公钥与 CREAONE_UPDATE_SIGNING_PRIVATE_KEY 不匹配');
    const signedManifest = {
      ...baseManifest,
      signature: sign(null, Buffer.from(canonicalUpdateManifestPayload(baseManifest), 'utf8'), privateKey).toString('base64'),
    };
    const ok = await checkUpdate('https://example.test/latest.json', '1.0.0', signal, makeFetcher(signedManifest), {
      appPath: sandbox, requireSignature: true, allowEnvKeyOverride: false,
    });
    assert.equal(ok.latestVersion, '9.9.9');
    assert.equal(ok.hasUpdate, true);
    const tampered = {
      ...signedManifest,
      downloads: { win32: { ...signedManifest.downloads.win32, sha256: 'b'.repeat(64) } },
    };
    await assert.rejects(
      checkUpdate('https://example.test/latest.json', '1.0.0', signal, makeFetcher(tampered), {
        appPath: sandbox, requireSignature: true, allowEnvKeyOverride: false,
      }),
      /签名校验失败/u,
      '打包产物必须拒绝篡改后的更新清单',
    );
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
console.log('安装包资源与更新验签已校验');
