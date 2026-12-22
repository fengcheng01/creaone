import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalUpdateManifestPayload } from '../common/update-signature.ts';
import { assetNames, sha256File } from './release-manifest.mjs';

export async function verifyManifest({
  manifestPath,
  directory,
  version,
  repository,
  tag = 'v' + version,
  publicKeyPem,
  allowLocalSource = false,
}) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.version, version, '更新清单版本与目标版本不一致');
  assert.ok(manifest.notes?.trim(), '更新清单缺少发布说明');
  assert.ok(!Number.isNaN(Date.parse(manifest.publishedAt)), '更新清单发布时间无效');
  const publicKey = createPublicKey(publicKeyPem);
  assert.equal(publicKey.asymmetricKeyType, 'ed25519', '更新验签公钥必须是 Ed25519');
  const signature = Buffer.from(manifest.signature || '', 'base64');
  assert.ok(signature.length > 0, '更新清单缺少签名');
  assert.equal(
    verify(null, Buffer.from(canonicalUpdateManifestPayload(manifest), 'utf8'), publicKey, signature),
    true,
    '更新清单签名无效',
  );

  const expected = { ...assetNames(version), darwin: assetNames(version)['darwin-arm64'] };
  assert.deepEqual(Object.keys(manifest.downloads || {}).sort(), Object.keys(expected).sort(), '更新清单平台集合不完整');
  const hashes = {};
  for (const [platform, fileName] of Object.entries(expected)) {
    const asset = manifest.downloads[platform];
    assert.equal(asset.fileName, fileName, `${platform} 资产文件名不符`);
    assert.match(asset.sha256 || '', /^[a-f0-9]{64}$/u, `${platform} SHA256 格式无效`);
    const expectedPath = repository
      ? `https://github.com/${repository}/releases/download/${tag}/${encodeURIComponent(fileName)}`
      : null;
    if (!allowLocalSource) assert.equal(asset.url, expectedPath, `${platform} 更新地址不是预期正式地址`);
    else assert.match(asset.url, /^https:\/\/updates\.test\//u, `${platform} 测试源不在隔离地址内`);
    const path = join(directory, fileName);
    const info = await stat(path);
    assert.ok(info.isFile() && info.size > 0, `候选缺少安装包：${fileName}`);
    const actual = await sha256File(path);
    assert.equal(actual, asset.sha256, `${fileName} 的 SHA256 与更新清单不一致`);
    hashes[fileName] = { sha256: actual, size: info.size };
  }
  return { manifest, hashes };
}

async function main() {
  const values = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
  const result = await verifyManifest({
    manifestPath: values.manifest,
    directory: resolve(values.directory || '.'),
    version: values.version,
    repository: values.repository || process.env.GITHUB_REPOSITORY,
    tag: values.tag,
    publicKeyPem: values['public-key'] ? await readFile(values['public-key'], 'utf8') : process.env.CREAONE_UPDATE_PUBLIC_KEY,
    allowLocalSource: values['allow-local-source'] === 'true',
  });
  console.log(JSON.stringify({ ok: true, version: values.version, assets: result.hashes }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
