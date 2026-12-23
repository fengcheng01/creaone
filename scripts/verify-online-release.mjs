import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { canonicalUpdateManifestPayload } from '../common/update-signature.ts';
import { assetNames } from './release-manifest.mjs';

function verifyFeedManifest({ manifest, version, repository, tag, publicKeyPem }) {
  assert.equal(manifest.version, version, '在线更新清单版本与目标版本不一致');
  assert.ok(manifest.notes?.trim(), '在线更新清单缺少发布说明');
  assert.ok(!Number.isNaN(Date.parse(manifest.publishedAt)), '在线更新清单发布时间无效');
  const publicKey = createPublicKey(publicKeyPem);
  assert.equal(publicKey.asymmetricKeyType, 'ed25519', '更新验签公钥必须是 Ed25519');
  const signature = Buffer.from(manifest.signature || '', 'base64');
  assert.ok(signature.length > 0, '在线更新清单缺少签名');
  assert.equal(
    verify(null, Buffer.from(canonicalUpdateManifestPayload(manifest), 'utf8'), publicKey, signature),
    true,
    '在线更新清单签名无效',
  );
  const expected = assetNames(version);
  assert.deepEqual(Object.keys(manifest.downloads || {}).sort(), Object.keys(expected).sort(),
    '在线更新清单平台集合不完整');
  for (const [platform, fileName] of Object.entries(expected)) {
    const asset = manifest.downloads[platform];
    assert.equal(asset.fileName, fileName, `${platform} 在线资产文件名不符`);
    assert.match(asset.sha256 || '', /^[a-f0-9]{64}$/u, `${platform} 在线 SHA256 格式无效`);
    assert.equal(
      asset.url,
      `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`,
      `${platform} 更新地址不是预期正式地址`,
    );
  }
}

async function downloadAndDigest(url, fetchImpl) {
  const response = await fetchImpl(url, {
    redirect: 'follow',
    cache: 'no-store',
    headers: { Accept: 'application/octet-stream', 'Cache-Control': 'no-cache' },
  });
  assert.equal(response.status, 200, `在线安装包不可访问：HTTP ${response.status} ${url}`);
  assert.ok(response.body, `在线安装包响应为空：${url}`);
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of response.body) {
    hash.update(chunk);
    size += chunk.length;
  }
  assert.ok(size > 0, `在线安装包为空：${url}`);
  return { sha256: hash.digest('hex'), size };
}

async function verifyOnce({ manifestUrl, version, repository, publicKeyPem, fetchImpl }) {
  const response = await fetchImpl(manifestUrl, {
    redirect: 'follow',
    cache: 'no-store',
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
  });
  assert.equal(response.status, 200, `在线更新清单不可访问：HTTP ${response.status} ${manifestUrl}`);
  const manifest = await response.json();
  const tag = `v${version}`;
  verifyFeedManifest({ manifest, version, repository, tag, publicKeyPem });
  const downloads = {};
  for (const [platform, asset] of Object.entries(manifest.downloads)) {
    const actual = await downloadAndDigest(asset.url, fetchImpl);
    assert.equal(actual.sha256, asset.sha256,
      `${platform} 在线安装包 SHA256 与已签名清单不一致`);
    downloads[platform] = { ...actual, url: asset.url };
  }
  return {
    ok: true,
    version,
    manifestUrl,
    signatureVerified: true,
    downloads,
  };
}

export async function verifyOnlineRelease({
  manifestUrl,
  version,
  repository,
  publicKeyPem,
  fetchImpl = fetch,
  retries = 1,
  retryDelayMs = 0,
  sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
}) {
  assert.match(repository, /^[^/\s]+\/[^/\s]+$/u, '仓库格式无效');
  assert.ok(publicKeyPem?.trim(), '在线更新验签公钥不能为空');
  const url = manifestUrl || (version.includes('-')
    ? `https://github.com/${repository}/releases/download/${encodeURIComponent(`v${version}`)}/latest.json`
    : `https://github.com/${repository}/releases/latest/download/latest.json`);
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await verifyOnce({
        manifestUrl: url,
        version,
        repository,
        publicKeyPem,
        fetchImpl,
      });
    } catch (error) {
      lastError = error;
      if (attempt < retries) await sleep(retryDelayMs);
    }
  }
  throw new Error(`在线更新验证失败：${lastError?.message || String(lastError)}`, { cause: lastError });
}

function parseOptions(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

async function main() {
  const values = parseOptions(process.argv.slice(2));
  const result = await verifyOnlineRelease({
    manifestUrl: values['manifest-url'],
    version: values.version,
    repository: values.repository || process.env.GITHUB_REPOSITORY,
    publicKeyPem: process.env.CREAONE_UPDATE_PUBLIC_KEY,
    retries: Number(values.retries || 12),
    retryDelayMs: Number(values['retry-delay-ms'] || 10_000),
  });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
