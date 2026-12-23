import assert from 'node:assert/strict';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { verifyReleaseAssets } from './verify-release-assets.mjs';
import { verifyManifest } from './verify-release-manifest.mjs';
import { assetNames, sha256File } from './release-manifest.mjs';

const apiVersion = '2022-11-28';

function headers(token, extra = {}) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': apiVersion,
    'User-Agent': 'creaone-release-governance',
    ...extra,
  };
}

async function request(fetchImpl, url, {
  token,
  method = 'GET',
  headers: extraHeaders = {},
  body,
  allow = [200],
}) {
  const response = await fetchImpl(url, {
    method,
    redirect: 'follow',
    headers: headers(token, extraHeaders),
    body,
    ...(body && typeof body !== 'string' && !Buffer.isBuffer(body) ? { duplex: 'half' } : {}),
  });
  if (!allow.includes(response.status)) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub Release API 请求失败：HTTP ${response.status} ${method} ${url}${text ? `：${text.slice(0, 500)}` : ''}`);
  }
  return response;
}

async function json(response) {
  return response.json();
}

export async function listReleases({ repository, token, fetchImpl = fetch, apiBase = 'https://api.github.com' }) {
  assert.match(repository, /^[^/\s]+\/[^/\s]+$/u, '仓库格式无效');
  const releases = [];
  const encoded = repository.split('/').map(encodeURIComponent).join('/');
  for (let page = 1; page <= 100; page += 1) {
    const response = await request(fetchImpl, `${apiBase}/repos/${encoded}/releases?per_page=100&page=${page}`, { token });
    const items = await json(response);
    assert.ok(Array.isArray(items), 'Release 列表响应不是数组');
    releases.push(...items);
    if (items.length < 100) return releases;
  }
  throw new Error('Release 分页超过安全上限');
}

function releasesForTag(releases, tag) {
  const matches = releases.filter(release => release?.tag_name === tag);
  assert.ok(matches.length <= 1, `标签 ${tag} 对应多个 Release，拒绝继续`);
  return matches[0] || null;
}

function assertReleaseIdentity(release, { tag, version }) {
  assert.equal(release.tag_name, tag, 'Release 标签与目标版本不一致');
  assert.equal(release.prerelease, version.includes('-'),
    'Release 的 prerelease 状态与版本通道不一致，拒绝进入错误更新通道');
}

export async function inspectDraftTarget({
  repository, token, tag, fetchImpl = fetch, apiBase = 'https://api.github.com',
}) {
  const release = releasesForTag(await listReleases({ repository, token, fetchImpl, apiBase }), tag);
  if (release && release.draft !== true) {
    return {
      ok: true,
      tag,
      existingDraftId: null,
      existingPublishedId: Number(release.id),
      readOnly: true,
    };
  }
  return {
    ok: true,
    tag,
    existingDraftId: release ? Number(release.id) : null,
    existingPublishedId: null,
    readOnly: false,
  };
}

async function getReleaseById({ repository, token, id, fetchImpl, apiBase }) {
  const encoded = repository.split('/').map(encodeURIComponent).join('/');
  return json(await request(fetchImpl, `${apiBase}/repos/${encoded}/releases/${id}`, { token }));
}

async function resolveTagCommit({ repository, token, tag, fetchImpl, apiBase }) {
  const encoded = repository.split('/').map(encodeURIComponent).join('/');
  const ref = await json(await request(
    fetchImpl,
    `${apiBase}/repos/${encoded}/git/ref/tags/${encodeURIComponent(tag)}`,
    { token },
  ));
  let object = ref?.object;
  assert.ok(object?.sha && object?.type, `标签 ${tag} 的引用对象无效`);
  for (let depth = 0; depth < 5 && object.type === 'tag'; depth += 1) {
    const tagObject = await json(await request(
      fetchImpl,
      `${apiBase}/repos/${encoded}/git/tags/${object.sha}`,
      { token },
    ));
    object = tagObject?.object;
  }
  assert.equal(object?.type, 'commit', `标签 ${tag} 必须指向提交`);
  assert.match(object.sha, /^[a-f0-9]{40}$/u, `标签 ${tag} 的提交 SHA 无效`);
  return object.sha;
}

async function ensureDraft({
  repository, token, tag, sha, version, notes, prerelease, fetchImpl, apiBase,
}) {
  const encoded = repository.split('/').map(encodeURIComponent).join('/');
  const existing = releasesForTag(
    await listReleases({ repository, token, fetchImpl, apiBase }),
    tag,
  );
  if (existing) {
    assertReleaseIdentity(existing, { tag, version });
    return existing;
  }
  const response = await request(fetchImpl, `${apiBase}/repos/${encoded}/releases`, {
    token,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      target_commitish: sha,
      name: `CreaOne ${version}`,
      body: notes,
      draft: true,
      prerelease,
    }),
    allow: [201],
  });
  const created = await json(response);
  assert.equal(created.draft, true, '新建 Release 未保持 Draft 状态');
  assert.equal(created.tag_name, tag, '新建 Release 标签不一致');
  assertReleaseIdentity(created, { tag, version });
  return created;
}

async function uploadAsset({
  release, repository, token, filePath, name, fetchImpl,
}) {
  const uploadUrl = new URL(release.upload_url.replace(/\{\?name,label\}/u, ''));
  const info = await stat(filePath);
  if (!info.isFile() || info.size === 0) throw new Error(`待上传资产不存在或为空：${filePath}`);
  const target = `${uploadUrl.origin}${uploadUrl.pathname}?name=${encodeURIComponent(name)}`;
  const response = await request(fetchImpl, target, {
    token,
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(info.size),
    },
    body: Readable.toWeb(createReadStream(filePath)),
    allow: [201],
  });
  const asset = await json(response);
  assert.equal(asset.name, name, `上传资产名称不一致：${name}`);
  return asset;
}

async function downloadAsset({ asset, token, directory, fetchImpl }) {
  await mkdir(directory, { recursive: true });
  const target = join(directory, asset.name);
  const response = await request(fetchImpl, asset.url, {
    token,
    headers: { Accept: 'application/octet-stream' },
  });
  assert.ok(response.body, `资产下载响应为空：${asset.name}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(target));
  return target;
}

async function deleteAsset({ asset, token, fetchImpl }) {
  await request(fetchImpl, asset.url, {
    token,
    method: 'DELETE',
    allow: [204],
  });
}

async function cleanAbandonedDraftAssets({
  release, repository, token, version, fetchImpl, apiBase,
}) {
  assert.equal(release.draft, true, '只有未公开 Draft 可以清理空的 starter 残留');
  const knownNames = new Set([...Object.values(assetNames(version)), 'latest.json']);
  const abandoned = (release.assets || []).filter(asset =>
    knownNames.has(asset.name)
    && asset.state === 'starter'
    && Number(asset.size) === 0);
  for (const candidate of abandoned) {
    const fresh = await getReleaseById({
      repository, token, id: release.id, fetchImpl, apiBase,
    });
    assert.equal(fresh.draft, true, '删除 starter 残留前 Draft 已公开，停止清理');
    const current = (fresh.assets || []).find(asset => Number(asset.id) === Number(candidate.id));
    if (!current) continue;
    if (current.state !== 'starter' || Number(current.size) !== 0) continue;
    assert.equal(current.name, candidate.name, 'starter 资产名称发生变化，拒绝删除');
    await deleteAsset({ asset: current, token, fetchImpl });
  }
  return getReleaseById({
    repository, token, id: release.id, fetchImpl, apiBase,
  });
}

async function verifyExistingAssets({ release, directory, expected }) {
  const installerNames = new Set(Object.values(expected));
  for (const asset of release.assets || []) {
    assert.ok(installerNames.has(asset.name) || asset.name === 'latest.json',
      `草稿中存在未知资产：${asset.name}`);
    if (asset.state !== undefined) {
      assert.equal(asset.state, 'uploaded', `资产 ${asset.name} 仍处于 ${asset.state} 状态，不能继续`);
    }
    assert.ok(Number(asset.size) > 0, `资产 ${asset.name} 为空，拒绝当作已完成上传`);
    if (!installerNames.has(asset.name)) continue;
    const localHash = await sha256File(join(directory, asset.name));
    assert.equal(asset.digest, `sha256:${localHash}`,
      `已有 Release 资产 ${asset.name} 与本次候选签名安装包不一致，拒绝覆盖或复用错误候选`);
  }
}

async function verifyPublishedRelease({
  release,
  repository,
  token,
  version,
  sha,
  tag,
  directory,
  downloadDirectory,
  publicKeyPem,
  fetchImpl,
  apiBase,
}) {
  assert.equal(release.draft, false, '只读完成校验要求 Release 已公开');
  assertReleaseIdentity(release, { tag, version });
  const tagCommit = await resolveTagCommit({
    repository, token, tag, fetchImpl, apiBase,
  });
  assert.equal(tagCommit, sha,
    `已公开 Release ${tag} 的标签指向 ${tagCommit}，与冻结 SHA ${sha} 不一致`);
  const expected = assetNames(version);
  assert.deepEqual((release.assets || []).map(asset => asset.name).sort(),
    [...Object.values(expected), 'latest.json'].sort(),
    '已公开 Release 资产集合不完整或包含未知文件');
  await verifyExistingAssets({
    release,
    directory,
    expected,
  });
  await mkdir(downloadDirectory, { recursive: true });
  for (const asset of release.assets) {
    await downloadAsset({
      asset, token, directory: downloadDirectory, fetchImpl,
    });
  }
  await verifyReleaseAssets({
    release,
    directory: downloadDirectory,
    version,
    expectDraft: false,
  });
  await verifyManifest({
    manifestPath: join(downloadDirectory, 'latest.json'),
    directory: downloadDirectory,
    version,
    repository,
    tag,
    publicKeyPem,
  });
  return {
    ok: true,
    releaseId: Number(release.id),
    tag,
    assetNames: release.assets.map(asset => asset.name).sort(),
    alreadyPublished: true,
    readOnly: true,
  };
}

export async function publishDraftRelease({
  repository,
  token,
  version,
  sha,
  tag = `v${version}`,
  notes,
  directory,
  downloadDirectory,
  publicKeyPem,
  fetchImpl = fetch,
  apiBase = 'https://api.github.com',
}) {
  assert.match(repository, /^[^/\s]+\/[^/\s]+$/u, '仓库格式无效');
  assert.match(sha, /^[a-f0-9]{40}$/u, 'Release SHA 无效');
  assert.equal(tag, `v${version}`, 'Release 标签与版本不一致');
  assert.ok(notes?.trim(), 'Release 说明不能为空');
  assert.ok(publicKeyPem?.trim(), '在线清单验签公钥不能为空');
  const expected = assetNames(version);
  const directoryPath = resolve(directory);
  let release = await ensureDraft({
    repository,
    token,
    tag,
    sha,
    version,
    notes,
    prerelease: version.includes('-'),
    fetchImpl,
    apiBase,
  });
  if (release.draft !== true) {
    return verifyPublishedRelease({
      release,
      repository,
      token,
      version,
      sha,
      tag,
      directory: directoryPath,
      downloadDirectory,
      publicKeyPem,
      fetchImpl,
      apiBase,
    });
  }
  release = await cleanAbandonedDraftAssets({
    release,
    repository,
    token,
    version,
    fetchImpl,
    apiBase,
  });
  assert.equal(release.draft, true, '清理残留后 Release 已公开，停止上传');
  await verifyExistingAssets({ release, directory: directoryPath, expected });

  const existingNames = new Set((release.assets || []).map(asset => asset.name));
  for (const name of [...Object.values(expected), 'latest.json']) {
    if (existingNames.has(name)) continue;
    release = await getReleaseById({
      repository, token, id: release.id, fetchImpl, apiBase,
    });
    assert.equal(release.draft, true, '上传前发现 Release 已公开，停止写入');
    if ((release.assets || []).some(asset => asset.name === name)) continue;
    await uploadAsset({
      release,
      repository,
      token,
      filePath: join(directoryPath, name),
      name,
      fetchImpl,
    });
  }

  release = await getReleaseById({
    repository, token, id: release.id, fetchImpl, apiBase,
  });
  assert.equal(release.draft, true, '下载校验前 Draft 已被公开，停止继续操作');
  assertReleaseIdentity(release, { tag, version });
  assert.deepEqual((release.assets || []).map(asset => asset.name).sort(),
    [...Object.values(expected), 'latest.json'].sort(),
    'Draft 资产集合不完整或包含未知文件');
  await mkdir(downloadDirectory, { recursive: true });
  for (const asset of release.assets) {
    await downloadAsset({
      asset, token, directory: downloadDirectory, fetchImpl,
    });
  }
  await verifyReleaseAssets({
    release,
    directory: downloadDirectory,
    version,
    expectDraft: true,
  });
  await verifyManifest({
    manifestPath: join(downloadDirectory, 'latest.json'),
    directory: downloadDirectory,
    version,
    repository,
    tag,
    publicKeyPem,
  });

  const encoded = repository.split('/').map(encodeURIComponent).join('/');
  const publishedResponse = await request(
    fetchImpl,
    `${apiBase}/repos/${encoded}/releases/${release.id}`,
    {
      token,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: false }),
      allow: [200],
    },
  );
  const published = await json(publishedResponse);
  assert.equal(Number(published.id), Number(release.id), '公开操作返回了不同的 Release ID');
  const finalRelease = await getReleaseById({
    repository, token, id: release.id, fetchImpl, apiBase,
  });
  assert.equal(finalRelease.draft, false, 'Release 尚未公开');
  await verifyReleaseAssets({
    release: finalRelease,
    directory: downloadDirectory,
    version,
    expectDraft: false,
  });
  return {
    ok: true,
    releaseId: Number(finalRelease.id),
    tag,
    assetNames: finalRelease.assets.map(asset => asset.name).sort(),
    alreadyPublished: false,
    readOnly: false,
  };
}

function parseOptions(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const values = parseOptions(args);
  const repository = values.repository || process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!repository || !token) throw new Error('需要仓库与 GH_TOKEN');
  const apiBase = values['api-base'] || process.env.CREAONE_RELEASE_API_BASE || 'https://api.github.com';
  if (command === 'guard') {
    const result = await inspectDraftTarget({
      repository, token, tag: values.tag, apiBase,
    });
    if (values.output) await writeFile(resolve(values.output), JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
    return;
  }
  if (command === 'publish') {
    const result = await publishDraftRelease({
      repository,
      token,
      version: values.version,
      sha: values.sha,
      tag: values.tag,
      notes: await readFile(values['notes-file'], 'utf8'),
      directory: resolve(values.directory),
      downloadDirectory: resolve(values['download-dir']),
      publicKeyPem: process.env.CREAONE_UPDATE_PUBLIC_KEY,
      apiBase,
    });
    if (values.output) await writeFile(resolve(values.output), JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
    return;
  }
  throw new Error('用法：release-draft.mjs <guard|publish> ...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
