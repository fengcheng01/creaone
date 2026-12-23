import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createManifest, assetNames, sha256File } from './release-manifest.mjs';
import { verifyExactTag } from './release-policy.mjs';
import { inspectDraftTarget, publishDraftRelease } from './release-draft.mjs';
import { verifyReleaseAssets } from './verify-release-assets.mjs';

const repository = 'rehearsal/creaone';
const version = '9.9.9';
const tag = `v${version}`;

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function jsonResponse(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function requestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function publicRelease(release, base) {
  return {
    ...release,
    upload_url: `${base}/uploads/repos/${repository}/releases/${release.id}/assets{?name,label}`,
    assets: release.assets.map(asset => ({
      id: asset.id,
      name: asset.name,
      size: asset.bytes.length,
      state: asset.state || 'uploaded',
      digest: `sha256:${createHash('sha256').update(asset.bytes).digest('hex')}`,
      url: `${base}/repos/${repository}/releases/assets/${asset.id}`,
    })),
  };
}

async function startFakeGithub({ sha, leaveStarterAt, failPatchAfterPublish = false }) {
  const state = {
    releases: [],
    nextReleaseId: 501,
    nextAssetId: 9001,
    tagCommit: sha,
    uploadAttempts: 0,
    patchAttempts: 0,
    deletedAssetIds: [],
    draftTagLookups: 0,
  };
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const base = `http://${request.headers.host}`;
      if (request.method === 'GET' && url.pathname === `/repos/${repository}/releases`) {
        jsonResponse(response, 200, state.releases.map(release => publicRelease(release, base)));
        return;
      }
      if (request.method === 'POST' && url.pathname === `/repos/${repository}/releases`) {
        const payload = JSON.parse((await requestBody(request)).toString('utf8'));
        const release = {
          id: state.nextReleaseId++,
          tag_name: payload.tag_name,
          target_commitish: payload.target_commitish,
          name: payload.name,
          body: payload.body,
          draft: payload.draft,
          prerelease: payload.prerelease,
          assets: [],
        };
        state.releases.push(release);
        jsonResponse(response, 201, publicRelease(release, base));
        return;
      }
      if (request.method === 'GET'
        && url.pathname === `/repos/${repository}/git/ref/tags/${encodeURIComponent(tag)}`) {
        jsonResponse(response, 200, {
          ref: `refs/tags/${tag}`,
          object: { type: 'commit', sha: state.tagCommit },
        });
        return;
      }
      let match = url.pathname.match(new RegExp(`^/repos/${repository}/releases/tags/(.+)$`, 'u'));
      if (request.method === 'GET' && match) {
        const release = state.releases.find(item => item.tag_name === decodeURIComponent(match[1]));
        if (!release || release.draft) {
          if (release?.draft) state.draftTagLookups += 1;
          jsonResponse(response, 404, { message: 'Not Found' });
        } else {
          jsonResponse(response, 200, publicRelease(release, base));
        }
        return;
      }
      match = url.pathname.match(new RegExp(`^/repos/${repository}/releases/assets/(\\d+)$`, 'u'));
      if (request.method === 'DELETE' && match) {
        let deleted = false;
        for (const release of state.releases) {
          const index = release.assets.findIndex(item => item.id === Number(match[1]));
          if (index >= 0) {
            release.assets.splice(index, 1);
            state.deletedAssetIds.push(Number(match[1]));
            deleted = true;
            break;
          }
        }
        if (!deleted) jsonResponse(response, 404, { message: 'Not Found' });
        else {
          response.writeHead(204);
          response.end();
        }
        return;
      }
      if (request.method === 'GET' && match) {
        for (const release of state.releases) {
          const asset = release.assets.find(item => item.id === Number(match[1]));
          if (asset) {
            response.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(asset.bytes.length),
            });
            response.end(asset.bytes);
            return;
          }
        }
        jsonResponse(response, 404, { message: 'Not Found' });
        return;
      }
      match = url.pathname.match(new RegExp(`^/repos/${repository}/releases/(\\d+)$`, 'u'));
      if (match && request.method === 'GET') {
        const release = state.releases.find(item => item.id === Number(match[1]));
        if (!release) jsonResponse(response, 404, { message: 'Not Found' });
        else jsonResponse(response, 200, publicRelease(release, base));
        return;
      }
      if (match && request.method === 'PATCH') {
        const release = state.releases.find(item => item.id === Number(match[1]));
        const payload = JSON.parse((await requestBody(request)).toString('utf8'));
        if (!release) {
          jsonResponse(response, 404, { message: 'Not Found' });
          return;
        }
        if (payload.draft !== undefined) release.draft = payload.draft;
        if (release.draft === false) release.target_commitish = 'main';
        state.patchAttempts += 1;
        if (failPatchAfterPublish && state.patchAttempts === 1) {
          jsonResponse(response, 500, { message: 'simulated response timeout after publish' });
          return;
        }
        jsonResponse(response, 200, publicRelease(release, base));
        return;
      }
      match = url.pathname.match(new RegExp(`^/uploads/repos/${repository}/releases/(\\d+)/assets$`, 'u'));
      if (request.method === 'POST' && match) {
        const bytes = await requestBody(request);
        state.uploadAttempts += 1;
        const release = state.releases.find(item => item.id === Number(match[1]));
        const name = url.searchParams.get('name');
        if (state.uploadAttempts === leaveStarterAt) {
          release.assets.push({
            id: state.nextAssetId++,
            name,
            bytes: Buffer.alloc(0),
            state: 'starter',
          });
          jsonResponse(response, 500, { message: 'simulated interrupted upload with starter asset' });
          return;
        }
        const asset = { id: state.nextAssetId++, name, bytes, state: 'uploaded' };
        release.assets.push(asset);
        jsonResponse(response, 201, publicRelease(release, base).assets.at(-1));
        return;
      }
      jsonResponse(response, 404, { message: 'Not Found' });
    } catch (error) {
      jsonResponse(response, 500, { message: error.message });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    state,
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

export async function runReleaseRehearsal({ keep = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'creaone-release-rehearsal-'));
  let server;
  try {
    git(root, ['init']);
    git(root, ['config', 'user.email', 'release-rehearsal@example.invalid']);
    git(root, ['config', 'user.name', 'CreaOne Release Rehearsal']);
    await writeFile(join(root, 'record.txt'), 'previous release\n');
    git(root, ['add', 'record.txt']);
    git(root, ['commit', '-m', 'chore(release): v9.9.8']);
    git(root, ['tag', 'v9.9.8']);
    await writeFile(join(root, 'record.txt'), 'candidate release\n');
    git(root, ['add', 'record.txt']);
    git(root, ['commit', '-m', 'feat(release): 演练真实标签更新日志']);
    git(root, ['tag', tag]);
    const sha = git(root, ['rev-parse', 'HEAD']);
    verifyExactTag({ root, tag, sha });
    const notes = execFileSync(process.execPath, [
      fileURLToPath(new URL('./release-notes.mjs', import.meta.url)),
      tag,
    ], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_REF_NAME: tag },
    }).trim();
    assert.match(notes, /演练真实标签更新日志/u);

    const assets = join(root, 'assets');
    const download = join(root, 'downloaded');
    await mkdir(assets, { recursive: true });
    for (const name of Object.values(assetNames(version))) {
      await writeFile(join(assets, name), Buffer.from(`rehearsal installer: ${name}\n`));
    }
    const keys = generateKeyPairSync('ed25519');
    const privateKeyPem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await createManifest({
      directory: assets,
      version,
      repository,
      tag,
      notes,
      privateKeyPem,
      publicKeyPem,
      publishedAt: '2026-12-23T00:00:00.000Z',
    });
    const localHashes = Object.fromEntries(await Promise.all(
      [...Object.values(assetNames(version)), 'latest.json'].map(async name => [
        name,
        await sha256File(join(assets, name)),
      ]),
    ));

    server = await startFakeGithub({
      sha,
      leaveStarterAt: 2,
      failPatchAfterPublish: true,
    });
    await assert.rejects(publishDraftRelease({
      repository,
      token: 'rehearsal-token',
      version,
      sha,
      tag,
      notes,
      directory: assets,
      downloadDirectory: download,
      publicKeyPem,
      fetchImpl: fetch,
      apiBase: server.base,
    }), /HTTP 500/u);
    assert.equal(server.state.releases.length, 1);
    assert.equal(server.state.releases[0].draft, true);
    assert.equal(server.state.releases[0].assets.length, 2);
    const normalAsset = server.state.releases[0].assets.find(asset => asset.state === 'uploaded');
    const starterAsset = server.state.releases[0].assets.find(asset => asset.state === 'starter');
    assert.ok(normalAsset);
    assert.equal(starterAsset.bytes.length, 0);
    const draftId = server.state.releases[0].id;

    await assert.rejects(publishDraftRelease({
      repository,
      token: 'rehearsal-token',
      version,
      sha,
      tag,
      notes,
      directory: assets,
      downloadDirectory: download,
      publicKeyPem,
      fetchImpl: fetch,
      apiBase: server.base,
    }), /HTTP 500/u);
    assert.equal(server.state.releases[0].draft, false);
    assert.equal(server.state.patchAttempts, 1);

    const guard = await inspectDraftTarget({
      repository,
      token: 'rehearsal-token',
      tag,
      fetchImpl: fetch,
      apiBase: server.base,
    });
    assert.equal(guard.existingPublishedId, draftId);
    assert.equal(guard.readOnly, true);

    const result = await publishDraftRelease({
      repository,
      token: 'rehearsal-token',
      version,
      sha,
      tag,
      notes,
      directory: assets,
      downloadDirectory: download,
      publicKeyPem,
      fetchImpl: fetch,
      apiBase: server.base,
    });
    assert.equal(result.releaseId, draftId);
    assert.equal(result.alreadyPublished, true);
    assert.equal(result.readOnly, true);
    assert.equal(server.state.releases.length, 1);
    assert.equal(server.state.releases[0].draft, false);
    assert.equal(server.state.patchAttempts, 1);
    assert.equal(server.state.uploadAttempts, 4);
    assert.deepEqual(server.state.deletedAssetIds, [starterAsset.id]);
    assert.ok(server.state.releases[0].assets.some(asset => asset.id === normalAsset.id));
    assert.equal(server.state.draftTagLookups, 0);
    assert.deepEqual(
      Object.fromEntries(await Promise.all(server.state.releases[0].assets.map(async asset => [
        asset.name,
        createHash('sha256').update(asset.bytes).digest('hex'),
      ]))),
      localHashes,
    );
    await verifyReleaseAssets({
      release: publicRelease(server.state.releases[0], server.base),
      directory: download,
      version,
      expectDraft: false,
    });
    const mutationsBeforeMismatch = {
      uploads: server.state.uploadAttempts,
      patches: server.state.patchAttempts,
      deletes: [...server.state.deletedAssetIds],
    };
    const winAsset = server.state.releases[0].assets
      .find(asset => asset.name === assetNames(version).win32);
    const originalWin = winAsset.bytes;
    winAsset.bytes = Buffer.from('different candidate installer');
    await assert.rejects(publishDraftRelease({
      repository,
      token: 'rehearsal-token',
      version,
      sha,
      tag,
      notes,
      directory: assets,
      downloadDirectory: join(root, 'downloaded-mismatch'),
      publicKeyPem,
      fetchImpl: fetch,
      apiBase: server.base,
    }), /与本次候选签名安装包不一致/u);
    winAsset.bytes = originalWin;
    const latestAsset = server.state.releases[0].assets.find(asset => asset.name === 'latest.json');
    const originalLatest = latestAsset.bytes;
    const tamperedManifest = JSON.parse(originalLatest.toString('utf8'));
    tamperedManifest.notes = '未重新签名的在线篡改';
    latestAsset.bytes = Buffer.from(JSON.stringify(tamperedManifest));
    await assert.rejects(publishDraftRelease({
      repository,
      token: 'rehearsal-token',
      version,
      sha,
      tag,
      notes,
      directory: assets,
      downloadDirectory: join(root, 'downloaded-tampered'),
      publicKeyPem,
      fetchImpl: fetch,
      apiBase: server.base,
    }), /签名无效/u);
    latestAsset.bytes = originalLatest;
    const originalLatestState = latestAsset.state;
    latestAsset.bytes = Buffer.alloc(0);
    latestAsset.state = 'starter';
    await assert.rejects(publishDraftRelease({
      repository,
      token: 'rehearsal-token',
      version,
      sha,
      tag,
      notes,
      directory: assets,
      downloadDirectory: join(root, 'downloaded-published-starter'),
      publicKeyPem,
      fetchImpl: fetch,
      apiBase: server.base,
    }), /仍处于 starter 状态/u);
    latestAsset.bytes = originalLatest;
    latestAsset.state = originalLatestState;
    const originalTagCommit = server.state.tagCommit;
    server.state.tagCommit = 'f'.repeat(40);
    await assert.rejects(publishDraftRelease({
      repository,
      token: 'rehearsal-token',
      version,
      sha,
      tag,
      notes,
      directory: assets,
      downloadDirectory: join(root, 'downloaded-wrong-tag'),
      publicKeyPem,
      fetchImpl: fetch,
      apiBase: server.base,
    }), /标签指向 .*与冻结 SHA/u);
    server.state.tagCommit = originalTagCommit;
    assert.equal(server.state.uploadAttempts, mutationsBeforeMismatch.uploads);
    assert.equal(server.state.patchAttempts, mutationsBeforeMismatch.patches);
    assert.deepEqual(server.state.deletedAssetIds, mutationsBeforeMismatch.deletes);
    return {
      ok: true,
      tag,
      sha,
      releaseId: result.releaseId,
      notesGeneratedFromRealTag: true,
      draftLookupByTagAfterDraft: server.state.draftTagLookups,
      interruptedUploadRecovered: true,
      starterResidueCleaned: true,
      publishedResponseRecovered: true,
      publishedReadOnlyVerified: true,
      uploadedAssetsVerified: result.assetNames,
    };
  } finally {
    if (server) await server.close();
    if (!keep) await rm(root, { recursive: true, force: true });
  }
}

async function main() {
  const result = await runReleaseRehearsal({ keep: process.argv.includes('--keep') });
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
