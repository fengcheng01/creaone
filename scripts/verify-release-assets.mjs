import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assetNames, sha256File } from './release-manifest.mjs';

export async function verifyReleaseAssets({ release, directory, version, expectDraft }) {
  const expected = [...Object.values(assetNames(version)), 'latest.json'].sort();
  const assets = release.assets || [];
  assert.deepEqual(assets.map(asset => asset.name).sort(), expected,
    'Release 资产集合不是 Windows、macOS ARM64 安装包加 latest.json');
  for (const asset of assets) {
    const local = join(resolve(directory), asset.name);
    const hash = await sha256File(local);
    if (asset.state !== undefined) assert.equal(asset.state, 'uploaded', `${asset.name} 仍处于 ${asset.state} 状态`);
    assert.equal(asset.size, (await stat(local)).size, `${asset.name} 上传后大小不一致`);
    if (asset.digest) assert.equal(asset.digest, `sha256:${hash}`, `${asset.name} 上传后 GitHub 摘要不一致`);
    else throw new Error(`${asset.name} 缺少 GitHub 完整性摘要，拒绝继续发布`);
  }
  if (expectDraft === true) assert.equal(release.draft, true, '公开前 Release 必须仍是 Draft');
  if (expectDraft === false) assert.equal(release.draft, false, '最终 Release 必须已公开');
  assert.equal(release.tag_name, 'v' + version, 'Release 标签与版本不一致');
  assert.equal(release.prerelease, version.includes('-'), '预发布版本必须保持 prerelease，不能进入正式更新通道');
  return { ok: true, draft: release.draft, assets: expected };
}

async function main() {
  const values = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
  const release = JSON.parse(await readFile(values.release, 'utf8'));
  const result = await verifyReleaseAssets({
    release,
    directory: resolve(values.directory),
    version: values.version,
    expectDraft: values['expect-draft'] === 'true' ? true : values['expect-draft'] === 'false' ? false : undefined,
  });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
