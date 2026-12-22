import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { assetNames, sha256File } from './release-manifest.mjs';

const values = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
  if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
  return pairs;
}, []));
const release = JSON.parse(await readFile(values.release, 'utf8'));
const expected = [...Object.values(assetNames(values.version)), 'latest.json'].sort();
const assets = release.assets || [];
assert.deepEqual(assets.map(asset => asset.name).sort(), expected,
  'Release 资产集合不是 Windows、macOS ARM64 安装包加 latest.json');
for (const asset of assets) {
  const local = join(resolve(values.directory), asset.name);
  const hash = await sha256File(local);
  assert.equal(asset.size, (await readFile(local)).length, `${asset.name} 上传后大小不一致`);
  if (asset.digest) assert.equal(asset.digest, `sha256:${hash}`, `${asset.name} 上传后 GitHub 摘要不一致`);
  else throw new Error(`${asset.name} 缺少 GitHub 完整性摘要，拒绝继续发布`);
}
if (values['expect-draft'] === 'true') assert.equal(release.draft, true, '公开前 Release 必须仍是 Draft');
if (values['expect-draft'] === 'false') assert.equal(release.draft, false, '最终 Release 必须已公开');
assert.equal(release.tag_name, 'v' + values.version, 'Release 标签与版本不一致');
assert.equal(release.prerelease, values.version.includes('-'), '预发布版本必须保持 prerelease，不能进入正式更新通道');
console.log(JSON.stringify({ ok: true, draft: release.draft, assets: expected }));
