import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalUpdateManifestPayload } from '../common/update-signature.ts';

export function assetNames(version) {
  return {
    win32: `CreaOne-${version}-win-x64.exe`,
    'darwin-arm64': `CreaOne-${version}-mac-arm64.dmg`,
  };
}

export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export function normalizeEd25519Key(value, source) {
  try {
    const key = createPrivateKey(value);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('algorithm');
    return key;
  } catch {
    throw new Error(`${source} 必须是合法的 Ed25519 私钥 PEM`);
  }
}

function normalizePublicKey(value, source) {
  try {
    const key = createPublicKey(value);
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('algorithm');
    return key;
  } catch {
    throw new Error(`${source} 必须是合法的 Ed25519 公钥 PEM`);
  }
}

/**
 * 只从已冻结的安装包生成清单。候选链和正式链使用同一逻辑，但调用方必须通过
 * 各自受保护的作业注入对应私钥；函数本身不读取密钥文件或环境变量。
 */
export async function createManifest({
  directory,
  version,
  repository,
  tag = 'v' + version,
  notes,
  privateKeyPem,
  publicKeyPem,
  publishedAt = new Date().toISOString(),
  allowRehearsalTag = false,
}) {
  if (!repository || !/^[^/\s]+\/[^/\s]+$/u.test(repository)) throw new Error('GitHub 仓库标识无效');
  const rehearsalTag = allowRehearsalTag && /^pipeline-rehearsal-\d+-\d+$/u.test(tag);
  if (!version || (tag !== 'v' + version && !rehearsalTag)) throw new Error('清单版本与发布标签不一致');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(publishedAt)) {
    throw new Error('清单 publishedAt 必须是 UTC ISO 时间');
  }
  if (!notes?.trim()) throw new Error('更新说明不能为空');
  const privateKey = normalizeEd25519Key(privateKeyPem?.trim(), '签名私钥');
  const derived = createPublicKey(privateKey);
  if (publicKeyPem) {
    const configured = normalizePublicKey(publicKeyPem.trim(), '验签公钥');
    if (derived.export({ type: 'spki', format: 'pem' }).toString() !== configured.export({ type: 'spki', format: 'pem' }).toString()) {
      throw new Error('签名私钥与配置的更新验签公钥不匹配');
    }
  }
  const names = assetNames(version);
  const downloads = {};
  for (const [platform, fileName] of Object.entries(names)) {
    const path = join(directory, fileName);
    const info = await stat(path);
    if (!info.isFile() || info.size === 0) throw new Error(`候选安装包不存在或为空：${fileName}`);
    downloads[platform] = {
      fileName,
      url: `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`,
      sha256: await sha256File(path),
    };
  }
  const manifest = { version, publishedAt, notes: notes.trim(), downloads };
  manifest.signature = sign(
    null,
    Buffer.from(canonicalUpdateManifestPayload(manifest), 'utf8'),
    privateKey,
  ).toString('base64');
  const output = join(directory, 'latest.json');
  await writeFile(output, JSON.stringify(manifest, null, 2) + '\n');
  return { manifest, output };
}

async function main() {
  const [directory, notesPath] = process.argv.slice(2);
  const privateKeyPem = process.env.CREAONE_UPDATE_SIGNING_PRIVATE_KEY?.trim();
  if (!privateKeyPem) {
    throw new Error('正式发布必须设置 CREAONE_UPDATE_SIGNING_PRIVATE_KEY（Ed25519 私钥 PEM），拒绝生成未签名更新清单');
  }
  const version = process.env.CREAONE_RELEASE_VERSION || JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ).version;
  const tag = process.env.CREAONE_RELEASE_TAG || 'v' + version;
  if (!directory || !notesPath) throw new Error('需要安装包目录与发布说明文件');
  const result = await createManifest({
    directory: resolve(directory),
    version,
    repository: process.env.GITHUB_REPOSITORY,
    tag,
    notes: await readFile(notesPath, 'utf8'),
    privateKeyPem,
    publicKeyPem: process.env.CREAONE_UPDATE_PUBLIC_KEY,
    allowRehearsalTag: process.env.CREAONE_RELEASE_REHEARSAL === '1',
  });
  console.log(`已生成签名更新清单：${result.output}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
