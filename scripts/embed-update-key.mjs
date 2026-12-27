import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const embeddedPath = join('electron', 'dist', 'update-public-key.pem');

/** createPublicKey 也接受私钥或证书，打包配置只允许单个 SPKI 公钥。 */
function normalizeEd25519PublicPem(pem, source) {
  let key;
  try {
    if (!/^-----BEGIN PUBLIC KEY-----\s+[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----$/u.test(pem)) {
      throw new Error('需要 SPKI 公钥');
    }
    key = createPublicKey(pem);
  } catch {
    throw new Error(`${source} 不是合法的公钥 PEM`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`${source} 必须是 Ed25519 公钥`);
  }
  return key.export({ type: 'spki', format: 'pem' }).toString();
}

// 只信任本次显式配置，不能复用上一次构建遗留在 electron/dist 的文件。
function configuredKey(root, required) {
  const file = join(root, 'build', 'update-public-key.pem');
  const envPem = process.env.CREAONE_UPDATE_PUBLIC_KEY?.trim();
  const filePem = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  const envKey = envPem && normalizeEd25519PublicPem(envPem, 'CREAONE_UPDATE_PUBLIC_KEY');
  const fileKey = filePem && normalizeEd25519PublicPem(filePem, 'build/update-public-key.pem');
  if (envKey && fileKey && envKey !== fileKey) {
    throw new Error('更新验签公钥来源不一致：CREAONE_UPDATE_PUBLIC_KEY 与 build/update-public-key.pem 不匹配，已中止打包');
  }
  if (required && !envKey && !fileKey) {
    throw new Error(
      '正式打包必须内置 Ed25519 更新验签公钥（打包阶段不使用签名私钥）：请提供 build/update-public-key.pem 或设置 CREAONE_UPDATE_PUBLIC_KEY',
    );
  }
  return envKey || fileKey;
}

function embedKey(root, required) {
  const output = join(root, embeddedPath);
  const pem = configuredKey(root, required);
  if (!pem) {
    rmSync(output, { force: true });
    return;
  }
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, pem, 'utf8');
  console.log('已内置 Ed25519 更新验签公钥');
}

// electron-builder 直接调用、目录包和安装包共用同一检查，不能只依赖 npm 前置命令。
export function beforePack({ packager }) {
  embedKey(packager.projectDir, true);
}

export function afterPack({ packager, appOutDir }) {
  const expected = configuredKey(packager.projectDir, true);
  const require = createRequire(import.meta.url);
  const { statFile, extractFile } = createRequire(require.resolve('app-builder-lib'))('@electron/asar');
  const archive = join(packager.getResourcesDir(appOutDir), 'app.asar');
  const entry = statFile(archive, embeddedPath);
  assert.notEqual(entry.unpacked, true, '更新验签公钥应保留在 app.asar 内');
  const pem = extractFile(archive, embeddedPath).toString('utf8').trim();
  assert.equal(normalizeEd25519PublicPem(pem, embeddedPath), expected, '包内更新验签公钥与当前打包配置不匹配');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  embedKey(fileURLToPath(new URL('..', import.meta.url)), process.argv.includes('--require'));
}
