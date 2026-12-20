import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalUpdateManifestPayload } from '../common/update-signature.ts';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const { GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repository } = process.env;
const [directory, notesPath] = process.argv.slice(2);
if (!directory || !notesPath || !repository || tag !== 'v' + version) {
  throw new Error('需要安装包目录、发布说明、GitHub 仓库及与 package.json 版本一致的 v 标签');
}

async function asset(fileName) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(join(directory, fileName))) hash.update(chunk);
  const url = 'https://github.com/' + repository + '/releases/download/' + encodeURIComponent(tag) + '/' + encodeURIComponent(fileName);
  return { fileName, url, sha256: hash.digest('hex') };
}

const macArm64 = await asset('CreaOne-' + version + '-mac-arm64.dmg');
const downloads = {
  win32: await asset('CreaOne-' + version + '-win-x64.exe'),
  'darwin-arm64': macArm64,
  'darwin-x64': await asset('CreaOne-' + version + '-mac-x64.dmg'),
  darwin: macArm64,
};
const notes = (await readFile(notesPath, 'utf8')).trim();
const signingPrivateKey = process.env.CREAONE_UPDATE_SIGNING_PRIVATE_KEY?.trim();
if (!signingPrivateKey) {
  throw new Error('正式发布必须设置 CREAONE_UPDATE_SIGNING_PRIVATE_KEY（Ed25519 私钥 PEM），拒绝生成未签名更新清单');
}
let privateKeyObj;
try {
  privateKeyObj = createPrivateKey(signingPrivateKey);
} catch {
  throw new Error('CREAONE_UPDATE_SIGNING_PRIVATE_KEY 不是合法的私钥 PEM');
}
if (privateKeyObj.asymmetricKeyType !== 'ed25519') {
  throw new Error('CREAONE_UPDATE_SIGNING_PRIVATE_KEY 必须是 Ed25519 私钥');
}
const derivedPublicPem = createPublicKey(privateKeyObj).export({ type: 'spki', format: 'pem' }).toString();
const checkPublicKey = (pem, source) => {
  const normalized = createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString();
  if (normalized !== derivedPublicPem) {
    throw new Error(`签名私钥与 ${source} 中的更新验签公钥不匹配，已拒绝生成更新清单`);
  }
};
const envPublicKey = process.env.CREAONE_UPDATE_PUBLIC_KEY?.trim();
if (envPublicKey) checkPublicKey(envPublicKey, 'CREAONE_UPDATE_PUBLIC_KEY');
const repoPublicKeyPath = fileURLToPath(new URL('../build/update-public-key.pem', import.meta.url));
if (existsSync(repoPublicKeyPath)) {
  const repoPem = (await readFile(repoPublicKeyPath, 'utf8')).trim();
  if (repoPem) checkPublicKey(repoPem, 'build/update-public-key.pem');
}

const manifest = { version, publishedAt: new Date().toISOString(), notes, downloads };
manifest.signature = sign(
  null,
  Buffer.from(canonicalUpdateManifestPayload(manifest), 'utf8'),
  privateKeyObj,
).toString('base64');
await writeFile(join(directory, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
