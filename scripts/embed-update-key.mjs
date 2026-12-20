import { createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const defaultPublicKeyFile = join(root, 'build', 'update-public-key.pem');
const outputPath = join(root, 'electron', 'dist', 'update-public-key.pem');
const requireKey = process.argv.includes('--require');

/** 规范化并校验 Ed25519 公钥 PEM，确保不是其它算法或损坏内容。 */
function normalizeEd25519PublicPem(pem, source) {
  let key;
  try {
    key = createPublicKey(pem);
  } catch {
    throw new Error(`${source} 不是合法的公钥 PEM`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`${source} 必须是 Ed25519 公钥`);
  }
  return key.export({ type: 'spki', format: 'pem' }).toString();
}

/** 从 Ed25519 私钥推导规范化公钥 PEM（绝不将私钥写入磁盘）。 */
function derivePublicPemFromPrivate(pem, source) {
  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error(`${source} 不是合法的私钥 PEM`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`${source} 必须是 Ed25519 私钥`);
  }
  return createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString();
}

const sources = [];
const envPrivateKey = process.env.CREAONE_UPDATE_SIGNING_PRIVATE_KEY?.trim();
if (envPrivateKey) {
  sources.push({
    name: 'CREAONE_UPDATE_SIGNING_PRIVATE_KEY',
    pem: derivePublicPemFromPrivate(envPrivateKey, 'CREAONE_UPDATE_SIGNING_PRIVATE_KEY'),
  });
}
const envPublicKey = process.env.CREAONE_UPDATE_PUBLIC_KEY?.trim();
if (envPublicKey) {
  sources.push({
    name: 'CREAONE_UPDATE_PUBLIC_KEY',
    pem: normalizeEd25519PublicPem(envPublicKey, 'CREAONE_UPDATE_PUBLIC_KEY'),
  });
}
if (existsSync(defaultPublicKeyFile)) {
  const filePem = readFileSync(defaultPublicKeyFile, 'utf8').trim();
  if (filePem) {
    sources.push({
      name: 'build/update-public-key.pem',
      pem: normalizeEd25519PublicPem(filePem, 'build/update-public-key.pem'),
    });
  }
}

if (!sources.length) {
  if (requireKey) {
    throw new Error(
      '正式打包必须内置 Ed25519 更新验签公钥：请提供 build/update-public-key.pem，或设置 CREAONE_UPDATE_PUBLIC_KEY / CREAONE_UPDATE_SIGNING_PRIVATE_KEY',
    );
  }
  if (existsSync(outputPath)) rmSync(outputPath, { force: true });
  process.exit(0);
}

const canonical = sources[0];
for (const other of sources.slice(1)) {
  if (other.pem !== canonical.pem) {
    throw new Error(`更新验签公钥来源不一致：${canonical.name} 与 ${other.name} 不匹配，已中止打包`);
  }
}

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, canonical.pem, 'utf8');
console.log(`已内置 Ed25519 更新验签公钥（来源：${sources.map(item => item.name).join('、')}）`);
