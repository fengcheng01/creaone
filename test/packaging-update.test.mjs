import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { APP_USER_MODEL_ID } from '../electron/app-identity.ts';
import { createKeychain } from '../electron/keychain.ts';
import {
  acknowledgeMacUpdateReady, consumeMacUpdateRollbackResult, createUpdateInstaller, safeUpdateFileName, sha256File,
} from '../electron/update-installer.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { checkUpdate } from '../src/runtime/updater.ts';
import { compactArgs, describeTool, displayUrl } from '../scripts/packaging-stages.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url));

// 更新检查与当前版本比较：用例版本从 package.json 推导，发版改版本号时不必同步修改本测试。
const currentVersion = JSON.parse(read('package.json')).version;
const [major, minor] = currentVersion.split('.');
const sameLinePrerelease = currentVersion + '-rc.2';
const sameLineMetadata = currentVersion + '+build.20261202';
const nextTrainPrerelease = major + '.' + (Number(minor) + 1) + '.0-rc.1';

test('更新配置跨重启保存，并按 SemVer、平台和源地址检查更新', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-update-')));
  const digest = createHash('sha256').update('fixture').digest('hex');
  const downloads = {
    win32: { fileName: 'CreaOne.exe', url: 'https://example.test/win.exe', sha256: digest },
    'darwin-arm64': { fileName: 'CreaOne.dmg', url: 'https://example.test/mac.dmg', sha256: digest },
  };
  const arch = process.platform + '-' + process.arch;
  const archAsset = { fileName: 'architecture', url: 'https://example.test/architecture', sha256: digest };
  const currentAsset = downloads[arch] ?? (process.platform === 'win32' ? downloads.win32 : null);
  const base = 'https://updates.example.test';
  const updateFetch = async url => {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('测试收到了非 HTTPS 更新地址');
    if (parsed.pathname === '/invalid') return { ok: true, status: 200, url, text: async () => '{' };
    if (parsed.pathname === '/redirect') {
      return { ok: true, status: 200, url: 'http://updates.example.test/latest.json',
        text: async () => JSON.stringify({ version: '9.0.0', downloads }) };
    }
    if (parsed.pathname === '/bad-download') {
      return { ok: true, status: 200, url, text: async () => JSON.stringify({ version: '9.0.0',
        downloads: { [process.platform]: { fileName: 'invalid', url: 'javascript:alert(1)' } } }) };
    }
    const versions = { '/older': '0.0.1', '/bad-semver': '009.0.0', '/rc': sameLinePrerelease,
      '/metadata': sameLineMetadata, '/next-rc': nextTrainPrerelease };
    const version = versions[parsed.pathname] ?? '9.0.0';
    return { ok: true, status: 200, url, text: async () => JSON.stringify({
      version, publishedAt: '2026-12-02T12:00:00Z', notes: '修复记录',
      downloads: parsed.pathname === '/arch' ? { ...downloads, [arch]: archAsset } : downloads,
    }) };
  };
  const previous = process.env.CREAONE_UPDATE_FEED_URL;
  delete process.env.CREAONE_UPDATE_FEED_URL;
  const start = () => startRuntime({ host: createKeychain(), home, updateFetch });
  let runtime = await start();
  t.after(async () => {
    if (previous === undefined) delete process.env.CREAONE_UPDATE_FEED_URL;
    else process.env.CREAONE_UPDATE_FEED_URL = previous;
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function raw(path, method = 'GET', body) {
    const { baseUrl, token } = runtime.config;
    const response = await fetch(baseUrl + path, { method, body: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(7000) });
    return { status: response.status, ...await response.json() };
  }
  async function api(...args) {
    const result = await raw(...args);
    assert.equal(result.code, 0, result.message);
    return result.data;
  }
  const config = '/app/update/config';
  const check = '/app/update/check';
  assert.deepEqual(await api(config), {
    feedUrl: 'https://github.com/fengcheng01/creaone/releases/latest/download/latest.json', autoCheckOnStartup: true,
  });
  assert.equal((await fetch(runtime.config.baseUrl + config)).status, 401);
  const insecure = { feedUrl: 'http://updates.example.test/latest.json', autoCheckOnStartup: false };
  assert.deepEqual(await api(config, 'PATCH', insecure), insecure);
  const migration = await raw(check, 'POST');
  assert.equal(migration.code, 40001);
  assert.match(migration.message, /HTTP 更新源.*迁移到 HTTPS/u);
  const settings = { feedUrl: base + '/newer', autoCheckOnStartup: false };
  assert.deepEqual(await api(config, 'PATCH', settings), settings);
  await runtime.close();
  runtime = await start();
  assert.deepEqual(await api(config), settings);
  const current = await api('/health');
  const newer = await api(check, 'POST');
  assert.equal(newer.currentVersion, current.version);
  assert.equal(newer.hasUpdate, true);
  assert.equal(newer.latestVersion, '9.0.0');
  assert.equal(newer.notes, '修复记录');
  assert.equal(newer.downloadUrl, currentAsset?.url ?? null);
  assert.deepEqual(newer.downloads, downloads);
  assert.deepEqual(newer.download, currentAsset);
  const archCheck = await api(check, 'POST', { feedUrl: base + '/arch' });
  assert.equal(archCheck.downloadUrl, archAsset.url);
  assert.deepEqual(archCheck.download, archAsset);
  process.env.CREAONE_UPDATE_FEED_URL = base + '/older';
  assert.equal((await api(check, 'POST')).hasUpdate, false);
  assert.equal((await api(check, 'POST', { feedUrl: settings.feedUrl })).hasUpdate, true);
  for (const [path, hasUpdate] of [['/rc', false], ['/metadata', false], ['/next-rc', true]]) {
    assert.equal((await api(check, 'POST', { feedUrl: base + path })).hasUpdate, hasUpdate);
  }
  assert.equal((await raw(config, 'PATCH', { feedUrl: 'file:///tmp/latest.json' })).code, 40001);
  assert.equal((await raw(check, 'POST', { feedUrl: 'data:application/json,{}' })).code, 40001);
  for (const path of ['/invalid', '/bad-semver', '/redirect', '/bad-download']) {
    const failure = await raw(check, 'POST', { feedUrl: base + path });
    assert.equal(failure.status, 502);
    assert.equal(failure.code, 50201);
  }
});

test('更新源取数实现可注入，取数失败时给出可读原因', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-update-fetch-')));
  const failureHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-update-fail-')));
  const injected = await startRuntime({
    host: createKeychain(),
    home,
    updateFetch: async () => ({ ok: true, status: 200, url: 'https://example.test/latest.json',
      text: async () => JSON.stringify({ version: '9.9.9', notes: '注入实现' }) }),
  });
  const failing = await startRuntime({
    host: createKeychain(),
    home: failureHome,
    updateFetch: async () => {
      const error = new Error('connect timeout');
      error.name = 'TimeoutError';
      throw error;
    },
  });
  t.after(async () => {
    await injected.close();
    await failing.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(failureHome, { recursive: true, force: true });
  });
  async function check(runtime) {
    const { baseUrl, token } = runtime.config;
    const response = await fetch(baseUrl + '/app/update/check', { method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({}), signal: AbortSignal.timeout(7000) });
    return { status: response.status, ...await response.json() };
  }
  const success = await check(injected);
  assert.equal(success.code, 0, success.message);
  assert.equal(success.data.latestVersion, '9.9.9');
  assert.equal(success.data.notes, '注入实现');
  const failure = await check(failing);
  assert.equal(failure.status, 502);
  assert.equal(failure.code, 50201);
  assert.match(failure.message, /超时/);
});

test('Windows 和 macOS 安装包配置、内置资源、图标和工作流完整', () => {
  const pkg = JSON.parse(read('package.json'));
  const config = parse(read('electron-builder.yml').toString());
  assert.equal(config.appId, APP_USER_MODEL_ID);
  assert.equal(config.productName, 'CreaOne');
  assert.deepEqual(config.win.target, ['nsis']);
  assert.deepEqual(config.mac.target, ['dmg']);
  assert.equal(config.win.icon, 'build/icon.ico');
  assert.equal(config.mac.icon, 'build/icon.png');
  assert.equal(config.mac.artifactName, '${productName}-${version}-mac-${arch}.${ext}');
  assert.equal(config.nsis.include, 'build/installer.nsh');
  const installerScript = read('build/installer.nsh').toString();
  assert.match(installerScript, /!macro customInstall/u);
  assert.match(installerScript, /!macro customInstallMode/u);
  assert.match(installerScript, /!insertmacro quitSuccess/u);
  assert.match(installerScript, /\$\{if\} \$\{isUpdated\}/u);
  assert.match(installerScript, /StdUtils\.ExecShellAsUser/u);
  assert.match(installerScript, /\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}/u);
  // 更新安装器以可见界面运行，不再用 /S 静默安装。
  assert.doesNotMatch(installerScript, /\/S\b/u);
  for (const path of ['electron/dist/**/*', 'renderer/dist/**/*', 'assets/builtin/**/*']) assert.ok(config.files.includes(path));
  // Claude Code SDK 的平台运行时约 360 MB，适配器只用本机安装的 claude 命令，安装包必须排除它。
  assert.ok(config.files.includes('!node_modules/@anthropic-ai/claude-agent-sdk-*/**'));
  assert.deepEqual(config.asarUnpack, ['electron/dist/electron/creaone-system-fonts*', 'electron/dist/src/storage/artifact-reader.dll', 'electron/dist/src/storage/artifact-reader.dylib', 'assets/builtin/**/*', 'node_modules/unpdf/**/*']);
  assert.match(pkg.scripts['build:main'], /tsc && node scripts\/prune-stale-main-build\.mjs && node scripts\/build-reader\.mjs/u);
  assert.ok(pkg.devDependencies['electron-builder']);
  for (const key of ['build', 'dist:dir', 'dist:win', 'dist:mac', 'generate:icons']) assert.ok(pkg.scripts[key]);
  const macBuild = 'npm run build && node scripts/embed-update-key.mjs --require && electron-builder --mac dmg';
  assert.equal(pkg.scripts['dist:mac'], macBuild + ' --arm64 --publish never');
  assert.equal(pkg.scripts['dist:mac:arm64'], macBuild + ' --arm64 --publish never');
  assert.equal(pkg.scripts['dist:mac:x64'], undefined);
  assert.match(pkg.scripts['dist:dir'], /embed-update-key\.mjs --require/u);
  assert.match(pkg.scripts['dist:win'], /embed-update-key\.mjs --require/u);
  assert.match(pkg.scripts['dist:win'], /package-windows\.mjs --win nsis --x64 --publish never/u);
  assert.equal(pkg.scripts['verify:idea-assets'], undefined);
  for (const key of ['dist:dir', 'dist:win', 'dist:mac', 'dist:mac:arm64']) {
    assert.doesNotMatch(pkg.scripts[key], /verify:idea-assets|verify-idea-assets\.mjs/u);
  }
  assert.equal(existsSync(new URL('../scripts/verify-idea-assets.mjs', import.meta.url)), false);
  assert.equal(existsSync(new URL('../assets/builtin/idea-mcp', import.meta.url)), false);
  assert.equal(existsSync(new URL('../electron/dist/src/integrations/idea/installer.js', import.meta.url)), false);
  const png = read('build/icon.png');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [512, 512]);
  const notificationIcon = read('assets/brand/app-icon.png');
  assert.equal(notificationIcon.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([notificationIcon.readUInt32BE(16), notificationIcon.readUInt32BE(20)], [512, 512]);
  const ico = read('build/icon.ico');
  assert.equal(ico.readUInt16LE(2), 1);
  const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
  assert.equal(ico.readUInt16LE(4), sizes.length);
  sizes.forEach((size, index) => {
    const entry = 6 + index * 16;
    const offset = ico.readUInt32LE(entry + 12);
    assert.equal(ico[entry] || 256, size);
    assert.deepEqual([ico.readUInt32BE(offset + 16), ico.readUInt32BE(offset + 20)], [size, size]);
  });
  const trayIco = read('assets/brand/tray-win.ico');
  const traySizes = [16, 20, 24, 32, 40, 48];
  assert.equal(trayIco.readUInt16LE(2), 1);
  assert.equal(trayIco.readUInt16LE(4), traySizes.length);
  traySizes.forEach((size, index) => {
    const entry = 6 + index * 16;
    const offset = trayIco.readUInt32LE(entry + 12);
    assert.equal(trayIco[entry] || 256, size);
    assert.deepEqual([trayIco.readUInt32BE(offset + 16), trayIco.readUInt32BE(offset + 20)], [size, size]);
  });
  for (const [name, size] of [['tray', 32], ['trayTemplate', 18], ['trayTemplate@2x', 36]]) {
    const image = read('assets/brand/' + name + '.png');
    assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [size, size]);
  }
  assert.ok(config.files.includes('assets/brand/*.png'));
  assert.ok(config.files.includes('assets/brand/*.ico'));
  const mainSource = read('electron/main.ts').toString();
  assert.match(mainSource, /app\.setAppUserModelId\(APP_USER_MODEL_ID\)/u);
  assert.match(mainSource, /app\.dock\?\.setIcon\(appIcon\(\)\)/u);
  assert.match(mainSource, /new Notification\(\{ title, body, icon: appIcon\(\) \}\)/u);
  assert.match(read('electron/main.ts').toString(), /process\.platform === 'win32' \? 'tray-win\.ico'/u);
  assert.ok(statSync(new URL('../assets/builtin/plugins/.keep', import.meta.url)).isFile());
  const candidateText = read('.github/workflows/release-candidate.yml').toString();
  const candidate = parse(candidateText);
  assert.deepEqual(
    candidate.jobs.candidate.strategy.matrix.include.map(item => item.key).sort(),
    ['darwin-arm64', 'win32-x64'],
  );
  assert.match(candidateText, /npm run verify:reader/u);
  assert.match(candidateText, /npm run verify:smoke/u);
  assert.match(candidateText, /npm run generate:icons/u);
  assert.match(candidateText, /verify-package\.mjs/u);
  assert.match(candidateText, /release-package-layout\.mjs resources/u);
  assert.match(candidateText, /release-package-layout\.mjs stage/u);
  // 最小权限：构建矩阵永不接收签名私钥，候选与正式签名使用独立受保护作业。
  const candidateJob = JSON.stringify(candidate.jobs.candidate);
  const candidateSign = JSON.stringify(candidate.jobs['sign-candidate-manifest']);
  assert.equal(candidateJob.includes('CREAONE_UPDATE_SIGNING_PRIVATE_KEY'), false);
  assert.equal(candidateJob.includes('CREAONE_UPDATE_PUBLIC_KEY'), true);
  assert.equal(candidateSign.includes('CREAONE_UPDATE_SIGNING_PRIVATE_KEY'), true);
  assert.equal(candidateSign.includes('CREAONE_UPDATE_PUBLIC_KEY'), true);
  const releaseText = read('.github/workflows/release.yml').toString();
  const release = parse(releaseText);
  assert.equal(release.jobs.build, undefined);
  assert.equal(release.jobs.sign.environment, 'release-signing');
  assert.equal(release.jobs.publish.environment, 'production-release');
  assert.match(releaseText, /release-draft\.mjs guard/u);
  assert.match(releaseText, /release-draft\.mjs publish[\s\S]*--download-dir downloaded-draft/u);
  assert.doesNotMatch(releaseText, /gh release (?:create|edit)|releases\/tags/u);
  const draftManager = read('scripts/release-draft.mjs').toString();
  assert.match(draftManager, /listReleases/u);
  assert.match(draftManager, /prerelease: version\.includes\('-'\)/u);
  assert.match(draftManager, /verifyExistingAssets/u);
  assert.match(draftManager, /verifyPublishedRelease/u);
  assert.match(draftManager, /cleanAbandonedDraftAssets/u);
  assert.match(draftManager, /resolveTagCommit/u);
  assert.match(draftManager, /asset\.state === 'starter'/u);
  assert.match(draftManager, /assert\.equal\(asset\.state, 'uploaded'/u);
  assert.match(draftManager, /alreadyPublished: true/u);
  assert.match(draftManager, /verifyManifest/u);
  assert.match(read('docs/QUICKSTART.md').toString(), /SmartScreen[\s\S]*Gatekeeper/u);
});

test('发布清单只包含 Windows x64 与 macOS ARM64 安装包，不生成通用 darwin 回退键', t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-release-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { version } = JSON.parse(read('package.json'));
  const assets = {
    win32: `CreaOne-${version}-win-x64.exe`,
    'darwin-arm64': `CreaOne-${version}-mac-arm64.dmg`,
  };
  for (const [key, fileName] of Object.entries(assets)) writeFileSync(join(directory, fileName), key);
  const notesPath = join(directory, 'notes.md');
  writeFileSync(notesPath, '发布说明\n');
  const tag = 'v' + version;
  const repository = 'example/creaone';
  const { privateKey } = generateKeyPairSync('ed25519');
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  execFileSync(process.execPath, ['scripts/release-manifest.mjs', directory, notesPath], {
    env: {
      ...process.env,
      GITHUB_REF_NAME: tag,
      GITHUB_REPOSITORY: repository,
      CREAONE_UPDATE_SIGNING_PRIVATE_KEY: privateKeyPem,
    },
  });
  const manifest = JSON.parse(readFileSync(join(directory, 'latest.json'), 'utf8'));
  assert.equal(manifest.version, version);
  assert.equal(manifest.notes, '发布说明');
  assert.equal(typeof manifest.signature, 'string');
  assert.deepEqual(manifest.downloads, Object.fromEntries(
    Object.entries(assets).map(([key, fileName]) => [key, {
      fileName, url: `https://github.com/${repository}/releases/download/${tag}/${fileName}`,
      sha256: createHash('sha256').update(key).digest('hex'),
    }]),
  ));
  assert.deepEqual(Object.keys(manifest.downloads).sort(), ['darwin-arm64', 'win32']);
  assert.equal('darwin' in manifest.downloads, false);
  assert.equal('darwin-x64' in manifest.downloads, false);
});

test('发布清单缺少签名私钥或公私钥不匹配时直接失败，不生成未签名 latest.json', t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-release-missing-key-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { version } = JSON.parse(read('package.json'));
  for (const [key, fileName] of Object.entries({
    win32: `CreaOne-${version}-win-x64.exe`,
    'darwin-arm64': `CreaOne-${version}-mac-arm64.dmg`,
  })) writeFileSync(join(directory, fileName), key);
  const notesPath = join(directory, 'notes.md');
  writeFileSync(notesPath, '缺密钥测试\n');
  const cleanEnv = { ...process.env, GITHUB_REF_NAME: 'v' + version, GITHUB_REPOSITORY: 'example/creaone' };
  delete cleanEnv.CREAONE_UPDATE_SIGNING_PRIVATE_KEY;
  delete cleanEnv.CREAONE_UPDATE_PUBLIC_KEY;
  assert.throws(
    () => execFileSync(process.execPath, ['scripts/release-manifest.mjs', directory, notesPath], { env: cleanEnv, stdio: 'pipe' }),
    /CREAONE_UPDATE_SIGNING_PRIVATE_KEY/u,
  );
  assert.equal(existsSync(join(directory, 'latest.json')), false);

  const pairA = generateKeyPairSync('ed25519');
  const pairB = generateKeyPairSync('ed25519');
  assert.throws(
    () => execFileSync(process.execPath, ['scripts/release-manifest.mjs', directory, notesPath], {
      env: {
        ...cleanEnv,
        CREAONE_UPDATE_SIGNING_PRIVATE_KEY: pairA.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        CREAONE_UPDATE_PUBLIC_KEY: pairB.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      },
      stdio: 'pipe',
    }),
    /不匹配/u,
  );
  assert.equal(existsSync(join(directory, 'latest.json')), false);
});

test('直接调用 electron-builder 也必须嵌入本次公钥，并核验最终 ASAR', async t => {
  const config = parse(read('electron-builder.yml').toString());
  assert.equal(config.beforePack, './scripts/embed-update-key.mjs');
  assert.equal(config.afterPack, './scripts/embed-update-key.mjs');
  const { beforePack, afterPack } = await import('../scripts/embed-update-key.mjs');
  const require = createRequire(import.meta.url);
  const { createPackageWithOptions } = createRequire(require.resolve('app-builder-lib'))('@electron/asar');
  const projectDir = mkdtempSync(join(tmpdir(), 'creaone-builder-key-'));
  const previous = process.env.CREAONE_UPDATE_PUBLIC_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.CREAONE_UPDATE_PUBLIC_KEY;
    else process.env.CREAONE_UPDATE_PUBLIC_KEY = previous;
    rmSync(projectDir, { recursive: true, force: true });
  });
  delete process.env.CREAONE_UPDATE_PUBLIC_KEY;
  const packager = { projectDir, getResourcesDir: dir => join(dir, 'resources') };
  const pair = generateKeyPairSync('ed25519');
  const pem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const stale = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const embedded = join(projectDir, 'electron', 'dist', 'update-public-key.pem');
  mkdirSync(dirname(embedded), { recursive: true });
  writeFileSync(embedded, stale);
  assert.throws(() => beforePack({ packager }), /必须内置/u);
  mkdirSync(join(projectDir, 'build'));
  writeFileSync(join(projectDir, 'build', 'update-public-key.pem'), pem);
  process.env.CREAONE_UPDATE_PUBLIC_KEY = stale;
  assert.throws(() => beforePack({ packager }), /不匹配/u);
  delete process.env.CREAONE_UPDATE_PUBLIC_KEY;
  beforePack({ packager });
  assert.equal(readFileSync(embedded, 'utf8'), pem);

  const source = join(projectDir, 'source');
  const key = join(source, 'electron', 'dist', 'update-public-key.pem');
  mkdirSync(dirname(key), { recursive: true });
  writeFileSync(join(source, 'package.json'), '{}');
  async function pack(name, content, options = {}) {
    const appOutDir = join(projectDir, name);
    if (content) writeFileSync(key, content);
    const resources = packager.getResourcesDir(appOutDir);
    mkdirSync(resources, { recursive: true });
    await createPackageWithOptions(source, join(resources, 'app.asar'), options);
    afterPack({ appOutDir, packager });
  }
  await assert.rejects(pack('missing'), /update-public-key/u);
  await assert.rejects(pack('wrong', stale), /不匹配/u);
  await assert.rejects(pack('unpacked', pem, { unpack: '*.pem' }), /app\.asar 内/u);
  await pack('valid', pem);
});

test('embed-update-key 仅消费公钥且拒绝私钥；正式模式缺内置公钥 Fail-Closed 且拒绝环境变量覆盖', async t => {
  const project = mkdtempSync(join(tmpdir(), 'creaone-embed-key-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const scripts = join(project, 'scripts');
  mkdirSync(scripts);
  writeFileSync(join(scripts, 'embed-update-key.mjs'), read('scripts/embed-update-key.mjs'));
  // 通过目录别名运行，覆盖 macOS 临时目录的真实路径与启动路径不同的情况。
  symlinkSync(scripts, join(project, 'alias'), 'junction');
  const script = join(project, 'alias', 'embed-update-key.mjs');
  const embeddedPath = join(project, 'electron', 'dist', 'update-public-key.pem');

  const cleanEnv = { ...process.env };
  delete cleanEnv.CREAONE_UPDATE_SIGNING_PRIVATE_KEY;
  delete cleanEnv.CREAONE_UPDATE_PUBLIC_KEY;
  assert.throws(
    () => execFileSync(process.execPath, [script, '--require'], { env: cleanEnv, stdio: 'pipe' }),
    /必须内置 Ed25519 更新验签公钥/u,
  );

  const pairA = generateKeyPairSync('ed25519');
  const pairB = generateKeyPairSync('ed25519');
  const privA = pairA.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pubA = pairA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const pubB = pairB.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  // 最小权限：仅提供签名私钥而未提供公钥时，打包脚本必须拒绝执行。
  assert.throws(
    () => execFileSync(process.execPath, [script, '--require'], {
      env: { ...cleanEnv, CREAONE_UPDATE_SIGNING_PRIVATE_KEY: privA },
      stdio: 'pipe',
    }),
    /不使用签名私钥/u,
  );

  assert.throws(
    () => execFileSync(process.execPath, [script, '--require'], {
      env: { ...cleanEnv, CREAONE_UPDATE_PUBLIC_KEY: privA }, stdio: 'pipe',
    }),
    /公钥 PEM/u,
  );
  execFileSync(process.execPath, [script, '--require'], {
    env: { ...cleanEnv, CREAONE_UPDATE_PUBLIC_KEY: pubA },
    stdio: 'pipe',
  });
  const written = readFileSync(embeddedPath, 'utf8');
  assert.equal(written, pubA);
  assert.equal(written.includes('PRIVATE KEY'), false);

  const emptyApp = mkdtempSync(join(tmpdir(), 'creaone-empty-app-'));
  const keyedApp = mkdtempSync(join(tmpdir(), 'creaone-keyed-app-'));
  t.after(() => {
    rmSync(emptyApp, { recursive: true, force: true });
    rmSync(keyedApp, { recursive: true, force: true });
  });
  const signal = AbortSignal.timeout(5000);
  const makeFetcher = body => async url => ({ ok: true, status: 200, url, text: async () => JSON.stringify(body) });
  const prevEnvPub = process.env.CREAONE_UPDATE_PUBLIC_KEY;
  process.env.CREAONE_UPDATE_PUBLIC_KEY = pubB;
  t.after(() => {
    if (prevEnvPub === undefined) delete process.env.CREAONE_UPDATE_PUBLIC_KEY;
    else process.env.CREAONE_UPDATE_PUBLIC_KEY = prevEnvPub;
  });
  await assert.rejects(
    checkUpdate('https://example.test/latest.json', '1.0.0', signal,
      makeFetcher({ version: '2.0.0', notes: 'test' }),
      { appPath: emptyApp, requireSignature: true, allowEnvKeyOverride: false }),
    /未内置受信更新公钥.*官方.*安装/u,
  );

  // keyedApp 内置 pubA，环境变量注入 pubB 仍只按内置 pubA 验签。
  const distDir = join(keyedApp, 'electron', 'dist');
  execFileSync(process.execPath, ['-e', `require('node:fs').mkdirSync(${JSON.stringify(distDir)}, { recursive: true })`]);
  writeFileSync(join(distDir, 'update-public-key.pem'), pubA, 'utf8');
  const directory = mkdtempSync(join(tmpdir(), 'creaone-manifest-keyed-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { version } = JSON.parse(read('package.json'));
  for (const [key, fileName] of Object.entries({
    win32: `CreaOne-${version}-win-x64.exe`,
    'darwin-arm64': `CreaOne-${version}-mac-arm64.dmg`,
  })) writeFileSync(join(directory, fileName), key);
  const notesPath = join(directory, 'notes.md');
  writeFileSync(notesPath, '内置公钥实测\n');
  execFileSync(process.execPath, ['scripts/release-manifest.mjs', directory, notesPath], {
    env: { ...cleanEnv, GITHUB_REF_NAME: 'v' + version, GITHUB_REPOSITORY: 'example/creaone', CREAONE_UPDATE_SIGNING_PRIVATE_KEY: privA },
  });
  const signedManifest = JSON.parse(readFileSync(join(directory, 'latest.json'), 'utf8'));
  const verified = await checkUpdate('https://example.test/latest.json', '1.0.0', signal,
    makeFetcher(signedManifest), { appPath: keyedApp, requireSignature: true, allowEnvKeyOverride: false });
  assert.equal(verified.latestVersion, version);
  const unsigned = { ...signedManifest };
  delete unsigned.signature;
  await assert.rejects(
    checkUpdate('https://example.test/latest.json', '1.0.0', signal,
      makeFetcher(unsigned), { appPath: keyedApp, requireSignature: true, allowEnvKeyOverride: false }),
    /签名校验失败/u,
  );
});

test('发布清单支持 Ed25519 离线签名，配置公钥后拦截缺失签名与篡改清单', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-release-sig-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const { version } = JSON.parse(read('package.json'));
  const assets = {
    win32: `CreaOne-${version}-win-x64.exe`,
    'darwin-arm64': `CreaOne-${version}-mac-arm64.dmg`,
  };
  for (const [key, fileName] of Object.entries(assets)) writeFileSync(join(directory, fileName), key);
  const notesPath = join(directory, 'notes.md');
  writeFileSync(notesPath, '签名验证发布说明\n');
  execFileSync(process.execPath, ['scripts/release-manifest.mjs', directory, notesPath], {
    env: {
      ...process.env,
      GITHUB_REF_NAME: 'v' + version,
      GITHUB_REPOSITORY: 'example/creaone',
      CREAONE_UPDATE_SIGNING_PRIVATE_KEY: privateKeyPem,
    },
  });
  const manifest = JSON.parse(readFileSync(join(directory, 'latest.json'), 'utf8'));
  assert.equal(typeof manifest.signature, 'string');
  const signal = AbortSignal.timeout(5000);
  const makeFetcher = body => async url => ({
    ok: true, status: 200, url, text: async () => JSON.stringify(body),
  });
  const verified = await checkUpdate('https://example.test/latest.json', version, signal,
    makeFetcher(manifest), { publicKeyPem });
  assert.equal(verified.latestVersion, version);
  const arm64 = await checkUpdate('https://example.test/latest.json', '1.0.0', signal,
    makeFetcher(manifest), { publicKeyPem, platform: 'darwin', arch: 'arm64', systemVersion: '15.0' });
  assert.equal(arm64.hasUpdate, true);
  assert.equal(arm64.download?.fileName, assets['darwin-arm64']);
  const windows = await checkUpdate('https://example.test/latest.json', '1.0.0', signal,
    makeFetcher(manifest), { publicKeyPem, platform: 'win32', arch: 'x64' });
  assert.equal(windows.hasUpdate, true);
  assert.equal(windows.download?.fileName, assets.win32);
  const intel = await checkUpdate('https://example.test/latest.json', '1.0.0', signal,
    makeFetcher(manifest), { publicKeyPem, platform: 'darwin', arch: 'x64', systemVersion: '15.0' });
  assert.equal(intel.hasUpdate, false);
  assert.equal(intel.download, null);
  assert.equal(intel.updateBlockedCode, 'macos-architecture');

  // 已安装的旧 Intel 客户端不认识新提示，只能按旧逻辑尝试 darwin-x64 或通用 darwin 键。
  const legacyIntelDownload = manifest.downloads?.['darwin-x64'] ?? manifest.downloads?.darwin ?? null;
  assert.equal(legacyIntelDownload, null);
  assert.deepEqual(manifest.downloads?.['darwin-arm64'] ?? manifest.downloads?.darwin ?? null,
    manifest.downloads['darwin-arm64']);
  assert.deepEqual(manifest.downloads?.['win32-x64'] ?? manifest.downloads?.win32 ?? null,
    manifest.downloads.win32);

  const unsigned = { ...manifest };
  delete unsigned.signature;
  await assert.rejects(
    checkUpdate('https://example.test/latest.json', version, signal, makeFetcher(unsigned), { publicKeyPem }),
    /签名校验失败/u,
  );
  const tampered = {
    ...manifest,
    downloads: {
      ...manifest.downloads,
      win32: { ...manifest.downloads.win32, sha256: '0'.repeat(64) },
    },
  };
  await assert.rejects(
    checkUpdate('https://example.test/latest.json', version, signal, makeFetcher(tampered), { publicKeyPem }),
    /签名校验失败/u,
  );
});

/** 用事件驱动的假请求模拟 Electron net.request 的响应，让下载流程可以在 Node 里跑通。 */
function fakeRequest(payload, { status = 200, redirects = [] } = {}) {
  const request = new EventEmitter();
  request.abort = () => request.emit('error', new Error('aborted'));
  request.setHeader = () => {};
  let redirectIndex = 0;
  const respond = () => {
    if (redirectIndex < redirects.length) {
      const target = redirects[redirectIndex++];
      request.emit('redirect', 302, 'GET', target);
      return;
    }
    const response = new EventEmitter();
    response.statusCode = status;
    response.headers = { 'content-length': [String(payload.length)] };
    queueMicrotask(() => {
      request.emit('response', response);
      // 分片推送：进度回调与哈希都必须能在流式路径上完成。
      for (let offset = 0; offset < payload.length; offset += 64) {
        response.emit('data', payload.subarray(offset, offset + 64));
      }
      response.emit('end');
    });
  };
  request.followRedirect = () => queueMicrotask(respond);
  request.end = () => queueMicrotask(respond);
  return request;
}

test('安装包文件名不会跳出下载目录', () => {
  assert.equal(safeUpdateFileName('CreaOne-1.2.2-win-x64.exe'), 'CreaOne-1.2.2-win-x64.exe');
  assert.equal(safeUpdateFileName('../../evil.exe'), 'evil.exe');
  assert.equal(safeUpdateFileName('..\\..\\evil.exe'), 'evil.exe');
  assert.equal(safeUpdateFileName('/etc/passwd'), 'passwd');
  assert.equal(safeUpdateFileName('CreaOne 1.2.2.exe'), 'CreaOne_1.2.2.exe');
  assert.equal(safeUpdateFileName('..'), 'CreaOne-update');
  assert.equal(safeUpdateFileName(''), 'CreaOne-update');
  assert.equal(safeUpdateFileName(undefined), 'CreaOne-update');
  assert.equal(safeUpdateFileName('x'.repeat(300)).length, 128);
});

test('应用内更新下载在流式写入后校验 SHA-256，并拒绝非法地址与失败响应', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-download-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const payload = Buffer.from('CreaOne installer payload');
  const digest = createHash('sha256').update(payload).digest('hex');
  const install = () => { throw new Error('测试不应触发安装'); };
  const installer = createUpdateInstaller({ request: () => fakeRequest(payload), directory, quit: install });

  const phases = [];
  const downloaded = await installer.download(
    { fileName: '../../CreaOne-9.9.9-win-x64.exe', url: 'https://example.test/CreaOne.exe', sha256: digest },
    progress => phases.push(progress.phase),
  );
  assert.equal(downloaded.ok, true, downloaded.error);
  assert.equal(downloaded.filePath, join(directory, 'CreaOne-9.9.9-win-x64.exe'));
  assert.equal(readFileSync(downloaded.filePath, 'utf8'), payload.toString());
  assert.equal(await sha256File(downloaded.filePath), digest);
  assert.ok(phases.includes('downloading'));
  assert.equal(phases.at(-1), 'ready');
  assert.equal(existsSync(downloaded.filePath + '.part'), false);

  const mismatch = await installer.download(
    { fileName: 'CreaOne-9.9.9-win-x64.exe', url: 'https://example.test/CreaOne.exe', sha256: 'f'.repeat(64) },
    () => {},
  );
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /校验失败/u);

  const missingHash = await installer.download(
    { fileName: 'missing.exe', url: 'https://example.test/CreaOne.exe' },
    () => {},
  );
  assert.equal(missingHash.ok, false);
  assert.match(missingHash.error, /缺少合法的 SHA-256/u);

  const badScheme = await installer.download({ fileName: 'x.exe', url: 'file:///etc/passwd' }, () => {});
  assert.equal(badScheme.ok, false);
  assert.match(badScheme.error, /必须使用 HTTPS/u);

  const redirected = createUpdateInstaller({
    request: () => fakeRequest(payload, { redirects: ['https://cdn.example.test/CreaOne.exe'] }),
    directory, quit: install,
  });
  const viaRedirect = await redirected.download(
    { fileName: 'redirect.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  assert.equal(viaRedirect.ok, true, viaRedirect.error);

  const rejectedRedirect = createUpdateInstaller({
    request: () => fakeRequest(payload, { redirects: ['http://cdn.example.test/CreaOne.exe'] }),
    directory, quit: install,
  });
  const downgraded = await rejectedRedirect.download(
    { fileName: 'downgrade.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  assert.equal(downgraded.ok, false);
  assert.match(downgraded.error, /必须使用 HTTPS/u);

  const failing = createUpdateInstaller({ request: () => fakeRequest(payload, { status: 503 }), directory, quit: install });
  const failed = await failing.download(
    { fileName: 'x.exe', url: 'https://example.test/x.exe', sha256: digest }, () => {},
  );
  assert.equal(failed.ok, false);
  assert.match(failed.error, /503/u);
});

test('安装只接受下载目录内的安装包', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-install-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const installer = createUpdateInstaller({
    request: () => { throw new Error('测试不应发起请求'); },
    directory,
    quit: () => { throw new Error('测试不应退出应用'); },
  });
  const outside = await installer.install(join(directory, '..', 'evil.exe'));
  assert.equal(outside.ok, false);
  assert.match(outside.error, /路径无效/u);
  const missing = await installer.install(join(directory, 'CreaOne-9.9.9-win-x64.exe'));
  assert.equal(missing.ok, false);
  assert.match(missing.error, /未完成本次完整性校验/u);
});

test('Windows 更新显示安装进度，完成后由安装器钩子拉起新版本', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-win-install-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const payload = Buffer.from('verified installer');
  const digest = createHash('sha256').update(payload).digest('hex');
  const spawned = [];
  let quit = 0;
  const installer = createUpdateInstaller({
    request: () => fakeRequest(payload),
    directory,
    platform: 'win32',
    spawnInstaller: (file, args) => spawned.push({ file, args }),
    quit: () => { quit += 1; },
  });
  const downloaded = await installer.download(
    { fileName: 'CreaOne-9.9.9-win-x64.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  assert.equal(downloaded.ok, true, downloaded.error);
  const filePath = downloaded.filePath;
  const phases = [];
  assert.deepEqual(await installer.install(filePath, progress => phases.push(progress.phase)), { ok: true });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].file, filePath);
  // 不再传 /S：安装器以可见界面显示安装进度页，并由 customInstall 钩子拉起新版本后退出。
  assert.deepEqual(spawned[0].args, ['--updated']);
  assert.equal(quit, 1);
  assert.deepEqual(phases, ['preparing', 'restarting']);
});

/** 用假命令模拟 macOS 挂载 DMG 与解压应用包，不触碰真实安装目录。 */
function createMacInstallFixture(t, runCommand, options = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'creaone-update-mac-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const directory = join(workspace, 'updates');
  mkdirSync(directory, { recursive: true });
  const bundle = join(workspace, 'CreaOne.app');
  mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(bundle, 'Contents', 'MacOS', 'CreaOne'), 'old version', { mode: 0o755 });
  const payload = Buffer.from('mac dmg payload');
  const digest = createHash('sha256').update(payload).digest('hex');
  const spawned = [];
  let quit = 0;
  const installer = createUpdateInstaller({
    request: () => fakeRequest(payload),
    directory,
    platform: 'darwin',
    macBundlePath: bundle,
    spawnInstaller: options.spawnInstaller ?? ((file, args) => spawned.push({ file, args })),
    quit: () => { quit += 1; },
    runCommand,
    systemVersion: options.systemVersion ?? '15.0',
    macReadyChecks: options.macReadyChecks,
    macRollbackFallbackChecks: options.macRollbackFallbackChecks,
  });
  return { directory, bundle, digest, spawned, installer, quitCount: () => quit };
}

function fakePlist(minimumSystemVersion) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>LSMinimumSystemVersion</key><string>${minimumSystemVersion}</string></dict></plist>
`;
}

function fakeMacCommands(runDitto, installedMinimum = '15.0') {
  return async (file, args) => {
    if (file === '/usr/bin/hdiutil' && args[0] === 'attach') {
      const mount = args[args.indexOf('-mountpoint') + 1];
      const appDir = join(mount, 'CreaOne.app', 'Contents', 'MacOS');
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, 'CreaOne'), 'new version', { mode: 0o755 });
      writeFileSync(join(mount, 'CreaOne.app', 'Contents', 'Info.plist'), fakePlist(installedMinimum));
      return { code: 0, stdout: '', stderr: '' };
    }
    if (file === '/usr/bin/hdiutil' && args[0] === 'detach') {
      rmSync(args[2], { recursive: true, force: true });
      return { code: 0, stdout: '', stderr: '' };
    }
    if (file === '/usr/bin/ditto') {
      const result = await runDitto(args);
      if (result.code === 0) {
        mkdirSync(join(args[1], 'Contents'), { recursive: true });
        writeFileSync(join(args[1], 'Contents', 'Info.plist'), fakePlist(installedMinimum));
      }
      return result;
    }
    if (file === '/usr/bin/plutil') {
      const contents = readFileSync(args.at(-1), 'utf8');
      const match = /<key>LSMinimumSystemVersion<\/key>\s*<string>([^<]+)<\/string>/u.exec(contents);
      return match
        ? { code: 0, stdout: match[1] + '\n', stderr: '' }
        : { code: 1, stdout: '', stderr: 'missing LSMinimumSystemVersion' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected command' };
  };
}

test('macOS 更新先在应用内解压并回报进度，再交由替换脚本重启', async t => {
  const runDitto = async args => {
    const [source, target] = args;
    const contents = readFileSync(join(source, 'Contents', 'MacOS', 'CreaOne'), 'utf8');
    mkdirSync(join(target, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(target, 'Contents', 'MacOS', 'CreaOne'), contents, { mode: 0o755 });
    return { code: 0, stdout: '', stderr: '' };
  };
  const fixture = createMacInstallFixture(t, fakeMacCommands(runDitto));
  const downloaded = await fixture.installer.download(
    { fileName: 'CreaOne-9.9.9-mac-arm64.dmg', url: 'https://example.test/CreaOne.dmg', sha256: fixture.digest },
    () => {},
  );
  assert.equal(downloaded.ok, true, downloaded.error);
  const events = [];
  const installed = await fixture.installer.install(downloaded.filePath, progress => events.push(progress));
  assert.deepEqual(installed, { ok: true });
  assert.equal(fixture.quitCount(), 1);
  // 退出前只是把新版本暂存到应用旁边，原安装保持不变。
  assert.equal(readFileSync(join(fixture.bundle, 'Contents', 'MacOS', 'CreaOne'), 'utf8'), 'old version');
  assert.equal(fixture.spawned.length, 1);
  assert.equal(fixture.spawned[0].file, '/bin/sh');
  const [scriptPath, pidArg, staged, targetArg, backup, sessionDirectory, recordPath, readyChecks, resultPath, fallbackChecks] =
    fixture.spawned[0].args;
  assert.equal(scriptPath.startsWith(join(fixture.directory, '.creaone-install-')), true);
  assert.equal(scriptPath.endsWith('.sh'), true);
  assert.equal(pidArg, String(process.pid));
  assert.equal(targetArg, fixture.bundle);
  assert.equal(staged, join(sessionDirectory, 'CreaOne.app'));
  assert.equal(backup, join(sessionDirectory, 'CreaOne.app.backup'));
  assert.equal(recordPath, join(fixture.directory, 'pending-mac-update.json'));
  assert.equal(readyChecks, '120');
  assert.equal(resultPath, join(fixture.directory, 'mac-update-result.json'));
  assert.equal(fallbackChecks, '20');
  assert.equal(basename(sessionDirectory).startsWith('.creaone-update-'), true);
  assert.deepEqual(JSON.parse(readFileSync(recordPath, 'utf8')), { session: sessionDirectory, target: fixture.bundle });
  const launchRollback = JSON.parse(readFileSync(join(sessionDirectory, 'rollback-launch-failed.json'), 'utf8'));
  assert.equal(launchRollback.status, 'rolled_back');
  assert.equal(launchRollback.reason, 'launch_failed');
  assert.equal(launchRollback.target, fixture.bundle);
  assert.equal(launchRollback.packagePath, downloaded.filePath);
  assert.equal(launchRollback.packageSha256, fixture.digest);
  const timeoutRollback = JSON.parse(readFileSync(join(sessionDirectory, 'rollback-ready-timeout.json'), 'utf8'));
  assert.equal(timeoutRollback.reason, 'ready_timeout');
  assert.equal(readFileSync(join(staged, 'Contents', 'MacOS', 'CreaOne'), 'utf8'), 'new version');
  const script = readFileSync(scriptPath, 'utf8');
  // 替换脚本只负责等旧进程退出后瞬时切换，不再挂载或解压 DMG。
  assert.match(script, /pid="\$1"; staged="\$2"; target="\$3"; backup="\$4"; session="\$5"; record="\$6"; checks="\$7"; result="\$8"; fallback_checks="\$9"/u);
  assert.doesNotMatch(script, /hdiutil|ditto/u);
  assert.match(script, /mv "\$target" "\$backup"/u);
  assert.match(script, /rm -rf "\$session"/u);
  assert.match(script, /open "\$target"/u);
  // 旧版备份必须保留到新版本写出就绪标记后才清理，open 失败要恢复旧版本。
  assert.match(script, /if ! open "\$target"; then/u);
  assert.match(script, /while \[ ! -f "\$session\/ready" \]/u);
  assert.match(script, /publish_result rollback-launch-failed\.json/u);
  assert.match(script, /publish_result rollback-ready-timeout\.json/u);
  assert.match(script, /fallback_notice/u);
  assert.match(script, /mv "\$result" "\$claimed"/u);
  const cleanupIndex = script.indexOf('rm -rf "$session"', script.indexOf('while [ ! -f'));
  const readyIndex = script.indexOf('while [ ! -f "$session/ready" ]');
  assert.ok(readyIndex >= 0 && cleanupIndex > readyIndex);
  const phases = events.map(event => event.phase);
  assert.equal(phases[0], 'preparing');
  assert.ok(phases.includes('staging'));
  assert.equal(phases.at(-1), 'restarting');
  const staging = events.filter(event => event.phase === 'staging');
  assert.ok(staging.some(event => event.received > 0 && event.total > 0));
});

test('macOS 15 以下系统在退出旧进程前拒绝候选更新并保留应用与数据', async t => {
  const runDitto = async args => {
    const [source, target] = args;
    mkdirSync(join(target, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(target, 'Contents', 'MacOS', 'CreaOne'),
      readFileSync(join(source, 'Contents', 'MacOS', 'CreaOne'), 'utf8'), { mode: 0o755 });
    return { code: 0, stdout: '', stderr: '' };
  };
  const fixture = createMacInstallFixture(t, fakeMacCommands(runDitto), { systemVersion: '14.7' });
  const downloaded = await fixture.installer.download(
    { fileName: 'CreaOne-9.9.9-mac-arm64.dmg', url: 'https://example.test/CreaOne.dmg', sha256: fixture.digest },
    () => {},
  );
  assert.equal(downloaded.ok, true, downloaded.error);
  const installed = await fixture.installer.install(downloaded.filePath);
  assert.equal(installed.ok, false);
  assert.match(installed.error, /macOS 15\.0/u);
  assert.match(installed.error, /14\.7/u);
  assert.equal(fixture.quitCount(), 0);
  assert.equal(fixture.spawned.length, 0);
  assert.equal(readFileSync(join(fixture.bundle, 'Contents', 'MacOS', 'CreaOne'), 'utf8'), 'old version');
  assert.deepEqual(readdirSync(dirname(fixture.bundle)).filter(name => name.startsWith('.creaone-update-')), []);
});

test('macOS 更新包最低版本元数据缺失或损坏时失败关闭', async t => {
  const runDitto = async args => {
    mkdirSync(join(args[1], 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(args[1], 'Contents', 'MacOS', 'CreaOne'), 'new version', { mode: 0o755 });
    return { code: 0, stdout: '', stderr: '' };
  };
  const commands = fakeMacCommands(runDitto);
  const fixture = createMacInstallFixture(t, async (file, args) => file === '/usr/bin/plutil'
    ? { code: 1, stdout: '', stderr: 'metadata missing' }
    : commands(file, args));
  const downloaded = await fixture.installer.download(
    { fileName: 'CreaOne-9.9.9-mac-arm64.dmg', url: 'https://example.test/CreaOne.dmg', sha256: fixture.digest },
    () => {},
  );
  assert.equal(downloaded.ok, true, downloaded.error);
  const installed = await fixture.installer.install(downloaded.filePath);
  assert.equal(installed.ok, false);
  assert.match(installed.error, /最低版本信息无效/u);
  assert.equal(fixture.quitCount(), 0);
  assert.equal(fixture.spawned.length, 0);
  assert.equal(readFileSync(join(fixture.bundle, 'Contents', 'MacOS', 'CreaOne'), 'utf8'), 'old version');
});

/** 用假 open 命令实际执行替换脚本，模拟新版启动失败、未确认就绪与正常就绪。 */
async function prepareMacSwapExecution(t, openMode, options = {}) {
  const runDitto = async args => {
    const [source, target] = args;
    const contents = readFileSync(join(source, 'Contents', 'MacOS', 'CreaOne'), 'utf8');
    mkdirSync(join(target, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(target, 'Contents', 'MacOS', 'CreaOne'), contents, { mode: 0o755 });
    return { code: 0, stdout: '', stderr: '' };
  };
  const fixture = createMacInstallFixture(t, fakeMacCommands(runDitto), {
    macReadyChecks: 2,
    macRollbackFallbackChecks: options.macRollbackFallbackChecks ?? 1,
  });
  const downloaded = await fixture.installer.download(
    { fileName: 'CreaOne-9.9.9-mac-arm64.dmg', url: 'https://example.test/CreaOne.dmg', sha256: fixture.digest },
    () => {},
  );
  assert.equal(downloaded.ok, true, downloaded.error);
  const installed = await fixture.installer.install(downloaded.filePath, undefined, '9.9.9');
  assert.equal(installed.ok, true, installed.error);
  const [scriptPath, , staged, target, backup, session, record, checks, resultFile, fallbackChecks] =
    fixture.spawned[0].args;
  assert.equal(checks, '2');
  assert.equal(resultFile, join(fixture.directory, 'mac-update-result.json'));
  assert.equal(fallbackChecks, String(options.macRollbackFallbackChecks ?? 1));
  const workspace = dirname(fixture.bundle);
  const bin = join(workspace, 'fake-bin');
  mkdirSync(bin, { recursive: true });
  const openLog = join(workspace, 'open.log');
  const openCount = join(workspace, 'open.count');
  const resultLog = join(workspace, 'result-consumed.log');
  const osascriptLog = join(workspace, 'osascript.log');
  const fallbackResultLog = join(workspace, 'result-fallback.log');
  const appRaceReady = join(workspace, 'app-race-ready');
  const appClaimNow = join(workspace, 'app-claim-now');
  const appClaimDone = join(workspace, 'app-claim-done');
  writeFileSync(join(bin, 'open'), `#!/bin/sh
printf '%s\\n' "$1" >> "$FAKE_OPEN_LOG"
n=0
if [ -f "$FAKE_OPEN_COUNT" ]; then n=$(cat "$FAKE_OPEN_COUNT"); fi
n=$((n + 1))
printf '%s' "$n" > "$FAKE_OPEN_COUNT"
if [ "$n" -eq 1 ]; then
  if [ "$FAKE_OPEN_MODE" = "fail" ]; then exit 1; fi
  if [ "$FAKE_OPEN_MODE" = "ready" ]; then printf ready > "$FAKE_READY_FILE"; fi
  exit 0
fi
if [ "$FAKE_CONSUME_RESULT" = "race" ]; then
  (
    printf ready > "$FAKE_APP_RACE_READY"
    n=0
    while [ ! -f "$FAKE_APP_CLAIM_NOW" ] && [ "$n" -lt 200 ]; do sleep 0.01; n=$((n + 1)); done
    if [ -f "$FAKE_APP_CLAIM_NOW" ] && [ -f "$FAKE_RESULT_FILE" ]; then
      claimed="$FAKE_RESULT_FILE.app-claimed"
      if mv "$FAKE_RESULT_FILE" "$claimed" 2>/dev/null; then
        cp "$claimed" "$FAKE_RESULT_LOG" 2>/dev/null || true
        rm -f "$claimed"
      fi
    fi
    printf done > "$FAKE_APP_CLAIM_DONE"
  ) &
  exit 0
fi
if [ "$FAKE_CONSUME_RESULT" = "yes" ] && [ -f "$FAKE_RESULT_FILE" ]; then
  cp "$FAKE_RESULT_FILE" "$FAKE_RESULT_LOG" 2>/dev/null || true
  rm -f "$FAKE_RESULT_FILE"
fi
exit 0
`, { mode: 0o755 });
  writeFileSync(join(bin, 'osascript'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_OSASCRIPT_LOG"
if [ -f "$FAKE_RESULT_FILE" ]; then
  cp "$FAKE_RESULT_FILE" "$FAKE_FALLBACK_RESULT_LOG" 2>/dev/null || true
else
  for claimed in "$FAKE_RESULT_FILE".fallback-claimed.*; do
    if [ -f "$claimed" ]; then
      cp "$claimed" "$FAKE_FALLBACK_RESULT_LOG" 2>/dev/null || true
      break
    fi
  done
fi
exit 0
`, { mode: 0o755 });
  writeFileSync(join(bin, 'mv'), `#!/bin/sh
if [ "$FAKE_RACE_CONSUME" = "yes" ] && [ "$1" = "$FAKE_RESULT_FILE" ]; then
  case "$2" in
    *fallback-claimed*)
      n=0
      while [ ! -f "$FAKE_APP_RACE_READY" ] && [ "$n" -lt 200 ]; do sleep 0.01; n=$((n + 1)); done
      printf now > "$FAKE_APP_CLAIM_NOW"
      n=0
      while [ ! -f "$FAKE_APP_CLAIM_DONE" ] && [ "$n" -lt 200 ]; do sleep 0.01; n=$((n + 1)); done
      ;;
  esac
fi
exec /bin/mv "$@"
`, { mode: 0o755 });
  // 用不存在的旧进程号直接跑脚本；PATH 前置假 open，其余命令沿用系统工具。
  const result = spawnSync('/bin/sh', [
    scriptPath, '999999999', staged, target, backup, session, record, checks, resultFile, fallbackChecks,
  ], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      FAKE_OPEN_LOG: openLog,
      FAKE_OPEN_COUNT: openCount,
      FAKE_OPEN_MODE: openMode,
      FAKE_READY_FILE: join(session, 'ready'),
      FAKE_CONSUME_RESULT: options.raceConsumeResult ? 'race' : options.consumeResult === false ? 'no' : 'yes',
      FAKE_RESULT_FILE: resultFile,
      FAKE_RESULT_LOG: resultLog,
      FAKE_OSASCRIPT_LOG: osascriptLog,
      FAKE_FALLBACK_RESULT_LOG: fallbackResultLog,
      FAKE_RACE_CONSUME: options.raceConsumeResult ? 'yes' : 'no',
      FAKE_APP_RACE_READY: appRaceReady,
      FAKE_APP_CLAIM_NOW: appClaimNow,
      FAKE_APP_CLAIM_DONE: appClaimDone,
    },
    encoding: 'utf8',
  });
  return {
    result, fixture, openLog, scriptPath, session, record, resultFile, resultLog, osascriptLog, fallbackResultLog,
    appClaimDone,
    openCalls: () => (existsSync(openLog) ? readFileSync(openLog, 'utf8').trim().split('\n').filter(Boolean) : []),
    osascriptCalls: () => (existsSync(osascriptLog) ? readFileSync(osascriptLog, 'utf8').trim().split('\n').filter(Boolean) : []),
  };
}

test('macOS 新版启动失败或超时未就绪时回滚旧版，确认就绪后才清理备份',
  { skip: process.platform === 'win32' }, async t => {
    for (const mode of ['fail', 'silent']) {
      const run = await prepareMacSwapExecution(t, mode);
      assert.notEqual(run.result.status, 0, `${mode} 应返回失败退出码`);
      assert.equal(readFileSync(join(run.fixture.bundle, 'Contents', 'MacOS', 'CreaOne'), 'utf8'), 'old version');
      assert.equal(existsSync(run.session), false);
      assert.equal(existsSync(run.record), false);
      assert.equal(existsSync(run.scriptPath), false);
      // 先尝试启动新版，回滚后重新打开旧版。
      assert.equal(run.openCalls().length, 2, `${mode} 的 open 调用次数`);
      // 恢复后的旧版读取并消费回滚结果：失败提示只触发一次，不再走脚本兜底。
      assert.equal(existsSync(run.resultFile), false);
      const consumed = JSON.parse(readFileSync(run.resultLog, 'utf8'));
      assert.equal(consumed.status, 'rolled_back');
      assert.equal(consumed.reason, mode === 'fail' ? 'launch_failed' : 'ready_timeout');
      assert.equal(consumed.version, '9.9.9');
      assert.equal(consumed.target, run.fixture.bundle);
      assert.equal(consumed.packagePath, join(run.fixture.directory, 'CreaOne-9.9.9-mac-arm64.dmg'));
      assert.equal(run.osascriptCalls().length, 0);
    }
    // 旧版不读取结果时，脚本兜底提示一次并清理结果，避免每次启动重复提示。
    for (const mode of ['fail', 'silent']) {
      const fallback = await prepareMacSwapExecution(t, mode, { consumeResult: false });
      assert.notEqual(fallback.result.status, 0);
      assert.equal(existsSync(fallback.resultFile), false);
      assert.equal(fallback.osascriptCalls().length, 1);
      assert.match(fallback.osascriptCalls()[0], /更新失败，已恢复旧版/u);
      const fallbackResult = JSON.parse(readFileSync(fallback.fallbackResultLog, 'utf8'));
      assert.equal(fallbackResult.reason, mode === 'fail' ? 'launch_failed' : 'ready_timeout');
    }
    const ready = await prepareMacSwapExecution(t, 'ready');
    assert.equal(ready.result.status, 0);
    assert.equal(readFileSync(join(ready.fixture.bundle, 'Contents', 'MacOS', 'CreaOne'), 'utf8'), 'new version');
    assert.equal(existsSync(ready.session), false);
    assert.equal(existsSync(ready.record), false);
    assert.equal(existsSync(ready.scriptPath), false);
    assert.equal(ready.openCalls().length, 1);
    assert.equal(existsSync(ready.resultFile), false);
    assert.equal(ready.osascriptCalls().length, 0);
  });

test('macOS 回滚兜底通知与旧版读取竞态时只由抢到结果的一方提示',
  { skip: process.platform === 'win32' }, async t => {
    const run = await prepareMacSwapExecution(t, 'fail', { raceConsumeResult: true });
    assert.notEqual(run.result.status, 0);
    assert.equal(existsSync(run.appClaimDone), true);
    assert.equal(existsSync(run.resultFile), false);
    assert.equal(run.osascriptCalls().length, 0);
    const consumed = JSON.parse(readFileSync(run.resultLog, 'utf8'));
    assert.equal(consumed.reason, 'launch_failed');
  });

test('macOS 回滚结果只消费一次，只接受本应用与更新目录内的安装包', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'creaone-mac-rollback-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const updates = join(workspace, 'updates');
  const bundle = join(workspace, 'CreaOne.app');
  const packagePath = join(updates, 'CreaOne-9.9.9-mac-arm64.dmg');
  mkdirSync(updates, { recursive: true });
  writeFileSync(packagePath, 'dmg payload');
  const packageSha256 = createHash('sha256').update('dmg payload').digest('hex');
  const resultPath = join(updates, 'mac-update-result.json');
  const base = {
    status: 'rolled_back', reason: 'launch_failed', target: bundle, version: '9.9.9',
    packagePath, packageSha256, at: '2026-12-21T10:00:00.000Z',
  };
  writeFileSync(resultPath, JSON.stringify(base));
  const concurrent = await Promise.all([
    consumeMacUpdateRollbackResult(updates, bundle),
    consumeMacUpdateRollbackResult(updates, bundle),
  ]);
  const consumed = concurrent.filter(Boolean);
  assert.equal(consumed.length, 1);
  assert.deepEqual(consumed[0], {
    status: 'rolled_back', reason: 'launch_failed', version: '9.9.9',
    packagePath, at: '2026-12-21T10:00:00.000Z', packageSha256,
  });
  assert.equal(existsSync(resultPath), false);
  assert.equal(await consumeMacUpdateRollbackResult(updates, bundle), null);
  // 目标应用不匹配时拒绝并清理文件。
  writeFileSync(resultPath, JSON.stringify({ ...base, target: join(workspace, 'Other.app') }));
  assert.equal(await consumeMacUpdateRollbackResult(updates, bundle), null);
  assert.equal(existsSync(resultPath), false);
  // 安装包不在更新目录内时不提供手动入口，也不保留摘要。
  writeFileSync(resultPath, JSON.stringify({ ...base, packagePath: join(workspace, 'outside.dmg') }));
  const outside = await consumeMacUpdateRollbackResult(updates, bundle);
  assert.equal(outside?.packagePath, null);
  assert.equal(outside?.packageSha256, undefined);
  // 缺少摘要时无法在重启后重新核验安装包，不提供不可用的手动入口。
  writeFileSync(resultPath, JSON.stringify({ ...base, packageSha256: undefined }));
  const unsigned = await consumeMacUpdateRollbackResult(updates, bundle);
  assert.equal(unsigned?.packagePath, null);
  assert.equal(unsigned?.packageSha256, undefined);
  // 重启后仅凭回滚结果记录的摘要，仍能重新核验同一安装包后手动安装。
  const installer = createUpdateInstaller({
    directory: updates, platform: 'darwin',
    request: () => assert.fail('不应请求网络'),
    quit: () => assert.fail('不应退出'),
  });
  assert.equal(await installer.manualPackage(packagePath, packageSha256), packagePath);
  writeFileSync(packagePath, 'tampered payload');
  assert.equal(await installer.manualPackage(packagePath, packageSha256), null);
});

test('macOS 新版就绪确认只接受与本应用和本次会话匹配的移交记录', async t => {
  const workspace = mkdtempSync(join(tmpdir(), 'creaone-mac-handoff-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const updates = join(workspace, 'updates');
  const bundle = join(workspace, 'CreaOne.app');
  const session = join(workspace, '.creaone-update-abc123');
  mkdirSync(updates, { recursive: true });
  mkdirSync(session, { recursive: true });
  const record = join(updates, 'pending-mac-update.json');
  // 记录损坏：忽略且不写就绪标记。
  writeFileSync(record, '{broken');
  assert.equal(await acknowledgeMacUpdateReady(updates, bundle), false);
  // 目标应用不匹配：不写就绪标记。
  writeFileSync(record, JSON.stringify({ session, target: join(workspace, 'Other.app') }));
  assert.equal(await acknowledgeMacUpdateReady(updates, bundle), false);
  assert.equal(existsSync(join(session, 'ready')), false);
  // 会话目录不在应用旁边：拒绝。
  const outside = mkdtempSync(join(tmpdir(), '.creaone-update-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(record, JSON.stringify({ session: outside, target: bundle }));
  assert.equal(await acknowledgeMacUpdateReady(updates, bundle), false);
  assert.equal(existsSync(join(outside, 'ready')), false);
  // 会话目录前缀不符：拒绝。
  const wrongName = join(workspace, 'changed');
  mkdirSync(wrongName, { recursive: true });
  writeFileSync(record, JSON.stringify({ session: wrongName, target: bundle }));
  assert.equal(await acknowledgeMacUpdateReady(updates, bundle), false);
  assert.equal(existsSync(join(wrongName, 'ready')), false);
  // 匹配时写出就绪标记，替换脚本看到后才会清理备份。
  writeFileSync(record, JSON.stringify({ session, target: bundle }));
  assert.equal(await acknowledgeMacUpdateReady(updates, bundle), true);
  assert.equal(existsSync(join(session, 'ready')), true);
  // 会话目录已不存在（脚本已清理）：移除过期的移交记录。
  rmSync(session, { recursive: true, force: true });
  assert.equal(await acknowledgeMacUpdateReady(updates, bundle), false);
  assert.equal(existsSync(record), false);
});

test('macOS 解压失败时不退出应用、不残留暂存目录', async t => {
  const runDitto = async args => {
    const target = args[1];
    mkdirSync(join(target, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(target, 'Contents', 'MacOS', 'CreaOne'), 'partial', { mode: 0o755 });
    return { code: 1, stdout: '', stderr: 'simulated ditto failure' };
  };
  const fixture = createMacInstallFixture(t, fakeMacCommands(runDitto));
  const downloaded = await fixture.installer.download(
    { fileName: 'CreaOne-9.9.9-mac-arm64.dmg', url: 'https://example.test/CreaOne.dmg', sha256: fixture.digest },
    () => {},
  );
  assert.equal(downloaded.ok, true, downloaded.error);
  const installed = await fixture.installer.install(downloaded.filePath);
  assert.equal(installed.ok, false);
  assert.match(installed.error, /无法解压/u);
  assert.equal(installed.requiresManualInstall, true);
  assert.equal(fixture.quitCount(), 0);
  assert.equal(fixture.spawned.length, 0);
  assert.deepEqual(readdirSync(dirname(fixture.bundle)).filter(name => name.startsWith('.creaone-update-')), []);
  assert.equal(readFileSync(join(fixture.bundle, 'Contents', 'MacOS', 'CreaOne'), 'utf8'), 'old version');
});

test('已验证安装包在安装前发生变化时拒绝执行', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-tamper-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const payload = Buffer.from('original verified package');
  const digest = createHash('sha256').update(payload).digest('hex');
  let spawned = 0;
  const installer = createUpdateInstaller({
    request: () => fakeRequest(payload),
    directory,
    platform: 'win32',
    spawnInstaller: () => { spawned += 1; },
    quit: () => {},
  });
  const downloaded = await installer.download(
    { fileName: 'tampered.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  assert.equal(downloaded.ok, true, downloaded.error);
  writeFileSync(downloaded.filePath, 'changed after download');
  const installed = await installer.install(downloaded.filePath);
  assert.equal(installed.ok, false);
  assert.match(installed.error, /下载后发生变化/u);
  assert.equal(spawned, 0);
});

test('Windows 打包阶段能区分解压、压缩、makensis，并隐藏下载签名参数', () => {
  assert.equal(describeTool('7za.exe', ['x', '-bd', 'archive.7z']).stage, 'extract');
  assert.equal(describeTool('7za.exe', ['a', '-mx=9', 'archive.7z']).stage, 'compress');
  assert.equal(describeTool('makensis.exe', ['installer.nsi']).stage, 'makensis');
  assert.equal(describeTool('node.exe', ['script.mjs']), null);
  assert.equal(displayUrl('https://example.test/tool.7z?signature=secret#fragment'),
    'https://example.test/tool.7z');
  assert.doesNotMatch(compactArgs(['token=secret', 'password=hidden', 'visible']), /secret|hidden/u);
});

test('macOS 更新失败不会清理预先存在的固定 .new / .old 目录', async t => {
  const fixture = createMacInstallFixture(t, async () => ({ code: 1, stdout: '', stderr: 'attach failed' }));
  const preexisting = [fixture.bundle + '.new', fixture.bundle + '.old'];
  for (const directory of preexisting) {
    mkdirSync(join(directory, 'retain'), { recursive: true });
    writeFileSync(join(directory, 'retain', 'keep.txt'), 'must stay');
  }
  writeFileSync(join(fixture.directory, 'install-update.sh'), 'legacy script');
  const downloaded = await fixture.installer.download(
    { fileName: 'CreaOne-9.9.9-mac-arm64.dmg', url: 'https://example.test/CreaOne.dmg', sha256: fixture.digest },
    () => {},
  );
  assert.equal(downloaded.ok, true);
  const installed = await fixture.installer.install(downloaded.filePath);
  assert.equal(installed.ok, false);
  assert.match(installed.error, /无法挂载/u);
  assert.equal(fixture.quitCount(), 0);
  for (const directory of preexisting) {
    assert.equal(readFileSync(join(directory, 'retain', 'keep.txt'), 'utf8'), 'must stay');
  }
  // 固定脚本名也不再由新安装器写入或删除。
  assert.equal(readFileSync(join(fixture.directory, 'install-update.sh'), 'utf8'), 'legacy script');
});

test('macOS 安装器启动失败时保留工作台并清理本次暂存目录', async t => {
  const runDitto = async args => {
    const [source, target] = args;
    mkdirSync(join(target, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(target, 'Contents', 'MacOS', 'CreaOne'),
      readFileSync(join(source, 'Contents', 'MacOS', 'CreaOne'), 'utf8'), { mode: 0o755 });
    return { code: 0, stdout: '', stderr: '' };
  };
  const fixture = createMacInstallFixture(t, fakeMacCommands(runDitto), {
    spawnInstaller: async () => { throw new Error('spawn EACCES'); },
  });
  mkdirSync(join(fixture.bundle + '.new', 'retain'), { recursive: true });
  writeFileSync(join(fixture.bundle + '.new', 'retain', 'keep.txt'), 'must stay');
  const downloaded = await fixture.installer.download(
    { fileName: 'CreaOne-9.9.9-mac-arm64.dmg', url: 'https://example.test/CreaOne.dmg', sha256: fixture.digest },
    () => {},
  );
  const installed = await fixture.installer.install(downloaded.filePath);
  assert.equal(installed.ok, false);
  assert.equal(installed.requiresManualInstall, true);
  assert.equal(fixture.quitCount(), 0);
  assert.deepEqual(readdirSync(dirname(fixture.bundle)).filter(name => name.startsWith('.creaone-update-')), []);
  assert.equal(readFileSync(join(fixture.bundle + '.new', 'retain', 'keep.txt'), 'utf8'), 'must stay');
});

test('并发安装只有一次启动，启动失败不退出应用', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-concurrent-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const payload = Buffer.from('verified installer for concurrency');
  const digest = createHash('sha256').update(payload).digest('hex');
  let spawned = 0;
  let quit = 0;
  const installer = createUpdateInstaller({
    request: () => fakeRequest(payload),
    directory,
    platform: 'win32',
    spawnInstaller: async () => {
      spawned += 1;
      await new Promise(resolve => setTimeout(resolve, 30));
    },
    quit: () => { quit += 1; },
  });
  const downloaded = await installer.download(
    { fileName: 'CreaOne-9.9.9-win-x64.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  assert.equal(downloaded.ok, true);
  const [first, second] = await Promise.all([
    installer.install(downloaded.filePath),
    installer.install(downloaded.filePath),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.match(second.error, /已有更新正在下载或安装/u);
  assert.equal(spawned, 1);
  assert.equal(quit, 1);

  // 子进程启动失败：返回手动安装入口，不触发退出。
  const failing = createUpdateInstaller({
    request: () => fakeRequest(payload),
    directory,
    platform: 'win32',
    spawnInstaller: async () => { throw new Error('spawn EACCES'); },
    quit: () => { quit += 1; },
  });
  const again = await failing.download(
    { fileName: 'CreaOne-9.9.9-win-x64.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  const failed = await failing.install(again.filePath);
  assert.equal(failed.ok, false);
  assert.equal(failed.requiresManualInstall, true);
  assert.equal(quit, 1);
});

test('安装包丢失或被改动时返回需要重新下载', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-invalid-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const payload = Buffer.from('installer to invalidate');
  const digest = createHash('sha256').update(payload).digest('hex');
  const installer = createUpdateInstaller({
    request: () => fakeRequest(payload),
    directory,
    platform: 'win32',
    spawnInstaller: async () => {},
    quit: () => {},
  });
  const downloaded = await installer.download(
    { fileName: 'CreaOne-9.9.9-win-x64.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  writeFileSync(downloaded.filePath, 'changed after download');
  const tampered = await installer.install(downloaded.filePath);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.downloadRequired, true);
  const missing = await installer.install(downloaded.filePath);
  assert.equal(missing.ok, false);
  assert.equal(missing.downloadRequired, true);
});

test('手动打开安装包前重新核对摘要，文件被替换或丢失时作废', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-manual-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const payload = Buffer.from('installer for manual open');
  const digest = createHash('sha256').update(payload).digest('hex');
  const installer = createUpdateInstaller({
    request: () => fakeRequest(payload),
    directory,
    platform: 'win32',
    spawnInstaller: async () => {},
    quit: () => {},
  });
  const downloaded = await installer.download(
    { fileName: 'CreaOne-9.9.9-win-x64.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  assert.equal(downloaded.ok, true);
  assert.equal(await installer.manualPackage(downloaded.filePath), downloaded.filePath);

  // 校验通过后被替换：拒绝打开并删除验证记录，之后恢复原内容也不能再打开。
  writeFileSync(downloaded.filePath, 'swapped after verification');
  assert.equal(await installer.manualPackage(downloaded.filePath), null);
  writeFileSync(downloaded.filePath, payload);
  assert.equal(await installer.manualPackage(downloaded.filePath), null);
  const reopen = await installer.install(downloaded.filePath);
  assert.equal(reopen.ok, false);
  assert.equal(reopen.downloadRequired, true);

  // 文件丢失同样作废。
  const second = createUpdateInstaller({
    request: () => fakeRequest(payload),
    directory,
    platform: 'win32',
    spawnInstaller: async () => {},
    quit: () => {},
  });
  const again = await second.download(
    { fileName: 'CreaOne-9.9.9-win-x64.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  rmSync(again.filePath, { force: true });
  assert.equal(await second.manualPackage(again.filePath), null);
});

/** 收到响应头并写出部分数据后挂起的假请求；abort 不保证触发 error/finish。 */
function stalledRequest(chunks = [Buffer.from('partial')]) {
  const request = new EventEmitter();
  request.abort = () => { request.emit('abort'); };
  request.setHeader = () => {};
  request.end = () => queueMicrotask(() => {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.headers = { 'content-length': ['1000'] };
    response.pause = () => {};
    response.resume = () => {};
    request.emit('response', response);
    for (const chunk of chunks) response.emit('data', chunk);
  });
  return request;
}

async function waitForListener(getRequest, event, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const request = getRequest();
    if (request?.listenerCount(event) > 0) return request;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return null;
}

test('下载取消立即结算并释放占用，旧任务不会删除重试的新安装包', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-cancel-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const firstPayload = Buffer.from('first payload that hangs');
  const secondPayload = Buffer.from('second payload completed');
  const secondDigest = createHash('sha256').update(secondPayload).digest('hex');
  let requests = 0;
  let firstRequest;
  const installer = createUpdateInstaller({
    request: () => {
      if (++requests === 1) {
        firstRequest = stalledRequest();
        return firstRequest;
      }
      return fakeRequest(secondPayload);
    },
    directory,
    quit: () => {},
  });
  const first = installer.download(
    { fileName: 'CreaOne-9.9.9.exe', url: 'https://example.test/CreaOne.exe', sha256: 'a'.repeat(64) },
    () => {},
  );
  assert.ok(await waitForListener(() => firstRequest, 'response'));
  await installer.cancel();
  const firstResult = await first;
  assert.equal(firstResult.ok, false);
  assert.match(firstResult.error, /已取消下载/u);
  // 先取消响应头之前的请求。
  const stalledBeforeHeaders = new EventEmitter();
  stalledBeforeHeaders.abort = () => {};
  stalledBeforeHeaders.setHeader = () => {};
  stalledBeforeHeaders.end = () => {};
  const beforeHeaders = createUpdateInstaller({
    request: () => stalledBeforeHeaders,
    directory,
    quit: () => {},
  });
  const pending = beforeHeaders.download(
    { fileName: 'CreaOne-before.exe', url: 'https://example.test/CreaOne.exe', sha256: 'b'.repeat(64) }, () => {},
  );
  await beforeHeaders.cancel();
  assert.match((await pending).error, /已取消下载/u);

  const retry = await installer.download(
    { fileName: 'CreaOne-9.9.9.exe', url: 'https://example.test/CreaOne.exe', sha256: secondDigest }, () => {},
  );
  assert.equal(retry.ok, true, retry.error);
  assert.equal(readFileSync(retry.filePath, 'utf8'), secondPayload.toString());
  assert.deepEqual(readdirSync(directory).filter(name => name.includes('.part')), []);
});

test('取消下载后迟到的旧响应不会创建临时文件，也不影响同名重试', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-late-response-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const payload = Buffer.from('retry payload after cancelled response');
  const digest = createHash('sha256').update(payload).digest('hex');
  const lateRequest = new EventEmitter();
  lateRequest.abort = () => {};
  lateRequest.setHeader = () => {};
  lateRequest.end = () => {};
  let requests = 0;
  const installer = createUpdateInstaller({
    request: () => (++requests === 1 ? lateRequest : fakeRequest(payload)),
    directory,
    quit: () => {},
  });
  const first = installer.download(
    { fileName: 'CreaOne-late.exe', url: 'https://example.test/CreaOne.exe', sha256: 'a'.repeat(64) }, () => {},
  );
  assert.equal(typeof lateRequest.listenerCount, 'function');
  assert.ok(await waitForListener(() => lateRequest, 'response'));
  const cancelled = await installer.cancel();
  assert.match((await first).error, /已取消下载/u);
  assert.deepEqual(readdirSync(directory).filter(name => name.includes('.part')), []);

  const retry = await installer.download(
    { fileName: 'CreaOne-late.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  assert.equal(retry.ok, true, retry.error);
  // 旧请求的响应在取消并完成同名重试之后才到：不能打开写入流或留下 .part。
  const lateResponse = new EventEmitter();
  lateResponse.statusCode = 200;
  lateResponse.headers = { 'content-length': ['5'] };
  let resumed = 0;
  lateResponse.pause = () => {};
  lateResponse.resume = () => { resumed += 1; };
  lateRequest.emit('response', lateResponse);
  lateResponse.emit('data', Buffer.from('late!'));
  lateResponse.emit('end');
  lateResponse.emit('error', new Error('late socket reset'));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(readdirSync(directory).filter(name => name.includes('.part')), []);
  assert.equal(readFileSync(retry.filePath, 'utf8'), payload.toString());
  assert.equal(resumed, 1, '迟到响应应立即被丢弃并释放连接');
});

test('下载无进度超时后释放占用，可继续重试', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-timeout-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const payload = Buffer.from('retry after timeout');
  const digest = createHash('sha256').update(payload).digest('hex');
  let requests = 0;
  const installer = createUpdateInstaller({
    request: () => (++requests === 1 ? stalledRequest() : fakeRequest(payload)),
    directory,
    quit: () => {},
    downloadIdleTimeoutMs: 40,
  });
  const timedOut = await installer.download(
    { fileName: 'CreaOne-timeout.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /长时间没有响应/u);
  const retry = await installer.download(
    { fileName: 'CreaOne-timeout.exe', url: 'https://example.test/CreaOne.exe', sha256: digest }, () => {},
  );
  assert.equal(retry.ok, true, retry.error);
});

test('下载前按 Content-Length 提前拒绝超限响应并清理临时文件', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-toolarge-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const request = new EventEmitter();
  request.abort = () => { request.emit('abort'); };
  request.setHeader = () => {};
  request.end = () => queueMicrotask(() => {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.headers = { 'content-length': [String(2 * 1024 * 1024 * 1024)] };
    response.pause = () => {};
    response.resume = () => {};
    request.emit('response', response);
  });
  const installer = createUpdateInstaller({ request: () => request, directory, quit: () => {} });
  const result = await installer.download(
    { fileName: 'CreaOne-huge.exe', url: 'https://example.test/CreaOne.exe', sha256: 'c'.repeat(64) }, () => {},
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /体积超过上限/u);
  assert.deepEqual(readdirSync(directory), []);
});

test('安装进行中拒绝新的下载请求', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const runDitto = async args => {
    const [source, target] = args;
    mkdirSync(join(target, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(target, 'Contents', 'MacOS', 'CreaOne'),
      readFileSync(join(source, 'Contents', 'MacOS', 'CreaOne'), 'utf8'), { mode: 0o755 });
    return { code: 0, stdout: '', stderr: '' };
  };
  const commands = fakeMacCommands(runDitto);
  const fixture = createMacInstallFixture(t, async (file, args) => {
    if (file === '/usr/bin/hdiutil' && args[0] === 'attach') await gate;
    return commands(file, args);
  });
  const downloaded = await fixture.installer.download(
    { fileName: 'CreaOne-9.9.9-mac-arm64.dmg', url: 'https://example.test/CreaOne.dmg', sha256: fixture.digest },
    () => {},
  );
  const installing = fixture.installer.install(downloaded.filePath);
  await new Promise(resolve => setTimeout(resolve, 20));
  const blocked = await fixture.installer.download(
    { fileName: 'other.dmg', url: 'https://example.test/CreaOne.dmg', sha256: fixture.digest }, () => {},
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /已有更新正在下载或安装/u);
  release();
  assert.equal((await installing).ok, true);
});

for (const step of ['backup', 'publish']) {
  test(`同名安装包替换在 ${step} 改名时取消，旧包仍可校验且不残留临时文件`, { timeout: 10000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'creaone-replace-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    let payload = Buffer.from('旧包');
    let replacing = false;
    const installer = createUpdateInstaller({
      directory, request: () => fakeRequest(payload), quit: () => assert.fail('不应退出'),
      async renamePackage(from, to) {
        if (replacing && (step === 'backup' ? to.endsWith('.tmp') : from.endsWith('.part'))) {
          entered.resolve();
          await resume.promise;
        }
        await rename(from, to);
      },
    });
    const download = () => installer.download({
      fileName: 'update.dmg', url: 'https://example.test/update.dmg',
      sha256: createHash('sha256').update(payload).digest('hex'),
    }, () => {});
    const old = await download();
    assert.ok(old.ok);
    payload = Buffer.from('新包');
    replacing = true;
    const next = download();
    await entered.promise;
    const cancelled = installer.cancel();
    resume.resolve();
    await cancelled;
    assert.equal((await next).error, '已取消下载');
    assert.deepEqual(readdirSync(directory), ['update.dmg']);
    assert.equal(readFileSync(old.filePath, 'utf8'), '旧包');
    assert.equal(await installer.manualPackage(old.filePath), old.filePath);
    assert.ok((await download()).ok);
    assert.equal(readFileSync(old.filePath, 'utf8'), '新包');
  });
}

for (const failure of ['mount', 'missing-app', 'missing-executable']) {
  test(`macOS 暂存失败 ${failure} 按原因提供手动安装或重新下载`, async t => {
    const command = failure === 'missing-executable'
      ? fakeMacCommands(async () => ({ code: 0 }))
      : async () => ({ code: failure === 'mount' ? 1 : 0 });
    const { installer, digest, quitCount } = createMacInstallFixture(t, command);
    const { filePath } = await installer.download({
      fileName: 'test.dmg', url: 'https://example.test/test.dmg', sha256: digest,
    }, () => {});
    const result = await installer.install(filePath);
    assert.equal(result.ok, false);
    assert.equal(quitCount(), 0);
    if (failure === 'mount') {
      assert.equal(result.requiresManualInstall, true);
      assert.equal(await installer.manualPackage(filePath), filePath);
    } else {
      assert.equal(result.downloadRequired, true, JSON.stringify(result));
      assert.equal(await installer.manualPackage(filePath), null);
    }
  });
}

test('下载目标为同名目录时保留原目录及内容', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-update-dir-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const payload = Buffer.from('installer');
  const path = join(directory, 'test.dmg');
  mkdirSync(path);
  writeFileSync(join(path, 'keep'), '保留');
  const installer = createUpdateInstaller({ directory, request: () => fakeRequest(payload), quit() {} });
  const result = await installer.download({
    fileName: 'test.dmg', url: 'https://example.test/test.dmg', sha256: createHash('sha256').update(payload).digest('hex'),
  }, () => {});
  assert.equal(result.ok, false);
  assert.equal(readFileSync(join(path, 'keep'), 'utf8'), '保留');
  assert.deepEqual(readdirSync(directory), ['test.dmg']);
});

test('后台和手动检查共用取数，成功时间重启后可用，改源则丢弃旧结果', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-update-schedule-')));
  let runtime;
  let requests = 0;
  let changed = 0;
  const published = [];
  const url = 'https://updates.example.test/check.json';
  const options = {
    home, host: createKeychain(), externalHarnesses: [], islandBridgePath: null,
    updateFetch: async candidate => {
      requests++;
      return { ok: true, status: 200, url: candidate,
        text: async () => JSON.stringify({ version: '9.9.9', notes: '更新提醒测试' }) };
    },
    onUpdateChecked: result => published.push(result),
    onUpdateConfigChanged: () => changed++,
  };
  t.after(async () => {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true });
  });
  runtime = await startRuntime(options);
  const config = body => fetch(runtime.config.baseUrl + '/app/update/config', {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
  }).then(response => response.json());
  assert.equal((await config({ feedUrl: url })).code, 0);
  assert.deepEqual(runtime.updateCheckPreferences(), { enabled: true, lastCheckedAt: null });
  const background = runtime.checkAppUpdate();
  const manual = runtime.checkAppUpdate();
  assert.equal(background, manual);
  const result = await background;
  assert.equal(requests, 1);
  assert.equal(result.hasUpdate, true);
  assert.equal(published.at(-1), result);
  const time = Date.parse(result.checkedAt);
  assert.equal(runtime.updateCheckPreferences().lastCheckedAt, time);

  await runtime.close();
  runtime = await startRuntime(options);
  assert.deepEqual(runtime.updateCheckPreferences(), { enabled: true, lastCheckedAt: time });
  assert.equal((await config({ autoCheckOnStartup: false })).code, 0);
  assert.deepEqual(runtime.updateCheckPreferences(), { enabled: false, lastCheckedAt: time });
  const explicit = await fetch(runtime.config.baseUrl + '/app/update/check', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: '{}', signal: AbortSignal.timeout(5_000),
  }).then(response => response.json());
  assert.equal(explicit.data.hasUpdate, true);
  assert.equal(requests, 2, '关闭自动检查不影响手动检查');

  assert.equal((await config({ feedUrl: url + '?other' })).code, 0);
  assert.equal(changed, 3);
  assert.equal(published.at(-1), null);
  assert.deepEqual(runtime.updateCheckPreferences(), { enabled: false, lastCheckedAt: null });
});
