import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const EVIDENCE_SCHEMA_VERSION = 1;
export const RELEASE_SUITES = ['full', 'stability'];
export const PLATFORM_KEYS = ['linux-x64', 'win32-x64', 'darwin-arm64'];
const fullSha = /^[a-f0-9]{40}$/u;
const digest = /^[a-f0-9]{64}$/u;
const positiveInteger = /^[1-9]\d*$/u;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

export async function sha256File(path) {
  const content = await readFile(path);
  return createHash('sha256').update(content).digest('hex');
}

function safeRelativePath(path) {
  return typeof path === 'string'
    && path.length > 0
    && path === basename(path)
    && !path.includes('\\')
    && path !== '.'
    && path !== '..';
}

export async function createEvidenceManifest({
  suite,
  gateId = null,
  platform,
  arch,
  sourceSha,
  repository,
  workflow,
  runId,
  runAttempt,
  jobId = null,
  jobKey,
  jobName,
  environment,
  fingerprint,
  files,
  createdAt = new Date().toISOString(),
  retentionDays = 14,
}) {
  assert.equal(RELEASE_SUITES.includes(suite), true, `未知证据套件：${suite}`);
  const expectedPlatform = platform === 'win32' ? 'win32-x64'
    : platform === 'darwin' ? 'darwin-arm64' : 'linux-x64';
  assert.equal(`${platform}-${arch}`, expectedPlatform,
    '证据平台与架构不匹配');
  assert.match(sourceSha, fullSha, '证据 source SHA 无效');
  assert.match(String(repository), /^[^/\s]+\/[^/\s]+$/u, '证据仓库无效');
  assert.ok(workflow && jobName, '证据缺少工作流或作业来源');
  assert.match(String(runId), positiveInteger, '证据 run ID 无效');
  assert.match(String(runAttempt), positiveInteger, '证据 run attempt 无效');
  assert.ok(jobKey, '证据缺少作业键');
  if (jobId !== null) assert.match(String(jobId), positiveInteger, '证据 job ID 无效');
  assert.equal(environment.platform, platform, '证据环境平台不一致');
  assert.equal(environment.arch, arch, '证据环境架构不一致');
  assert.ok(environment.nodeVersion && environment.runnerImage, '证据环境指纹不完整');
  assert.equal(fingerprint.algorithm, 'sha256', '证据源码指纹算法无效');
  assert.match(fingerprint.value, digest, '证据源码指纹无效');
  assert.ok(Number.isInteger(fingerprint.scopeVersion) && fingerprint.scopeVersion >= 1,
    '证据源码指纹范围版本无效');
  assert.ok(Array.isArray(files) && files.length, '证据必须包含实际验收文件');
  const records = [];
  const seen = new Set();
  for (const path of files) {
    assert.equal(safeRelativePath(path), true, `证据文件名无效：${path}`);
    assert.equal(seen.has(path), false, `证据文件重复：${path}`);
    seen.add(path);
    const info = await stat(path);
    assert.ok(info.isFile() && info.size > 0, `证据文件为空：${path}`);
    records.push({ path, size: info.size, sha256: await sha256File(path) });
  }
  records.sort((left, right) => left.path.localeCompare(right.path));
  const created = new Date(createdAt);
  assert.ok(Number.isFinite(created.getTime()), '证据创建时间无效');
  assert.ok(Number.isInteger(retentionDays) && retentionDays >= 1, '证据保留时间无效');
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    kind: 'creaone-ci-evidence',
    status: 'passed',
    suite,
    ...(gateId ? { gateId } : {}),
    platform,
    arch,
    sourceSha,
    repository,
    workflow,
    runId: Number(runId),
    runAttempt: Number(runAttempt),
    jobId: jobId === null ? null : Number(jobId),
    jobKey,
    jobName,
    environment,
    fingerprint,
    files: records,
    createdAt: created.toISOString(),
    expiresAt: new Date(created.getTime() + retentionDays * 86_400_000).toISOString(),
  };
}

export async function verifyEvidenceManifest({
  manifest,
  suite,
  platform,
  arch,
  environment,
  fingerprint,
  repository,
  directory,
  now = new Date(),
}) {
  assert.ok(manifest && typeof manifest === 'object', '证据清单无效');
  assert.equal(manifest.schemaVersion, EVIDENCE_SCHEMA_VERSION, '证据清单 schema 不受支持');
  assert.equal(manifest.kind, 'creaone-ci-evidence', '证据清单类型不符');
  assert.equal(manifest.status, 'passed', '证据没有处于 passed 状态');
  assert.equal(manifest.suite, suite, '证据套件不符');
  assert.equal(manifest.platform, platform, '证据平台不符');
  assert.equal(manifest.arch, arch, '证据架构不符');
  assert.match(manifest.sourceSha, fullSha, '证据 source SHA 无效');
  assert.equal(manifest.repository, repository, '证据仓库不符');
  assert.ok(manifest.workflow && manifest.jobName, '证据缺少成功工作流作业来源');
  assert.match(String(manifest.runId), positiveInteger, '证据 run ID 无效');
  assert.ok(manifest.jobKey, '证据缺少作业键');
  assert.deepEqual(canonical(manifest.environment), canonical(environment), '证据环境指纹不一致');
  assert.deepEqual(canonical(manifest.fingerprint), canonical(fingerprint), '证据源码指纹不一致');
  assert.ok(Number.isFinite(Date.parse(manifest.createdAt)), '证据创建时间无效');
  const expiresAt = Date.parse(manifest.expiresAt);
  assert.ok(Number.isFinite(expiresAt) && expiresAt > now.getTime(), '证据已过期，必须重新执行');
  assert.ok(Array.isArray(manifest.files) && manifest.files.length, '证据缺少验收文件');
  const seen = new Set();
  for (const file of manifest.files) {
    assert.equal(safeRelativePath(file?.path), true, `证据文件路径无效：${file?.path}`);
    assert.equal(seen.has(file.path), false, `证据文件重复：${file.path}`);
    seen.add(file.path);
    assert.match(file.sha256, digest, `证据文件摘要无效：${file.path}`);
    if (directory) {
      const path = join(resolve(directory), file.path);
      const info = await stat(path);
      assert.equal(info.size, file.size, `证据文件大小被篡改：${file.path}`);
      assert.equal(await sha256File(path), file.sha256, `证据文件摘要被篡改：${file.path}`);
    }
  }
  return manifest;
}

export function selectReusableEvidence({
  releaseSha,
  suite,
  platform,
  arch,
  environment,
  fingerprint,
  candidates,
  repository,
  now = new Date(),
}) {
  assert.match(releaseSha, fullSha, '最终发布 SHA 无效');
  const accepted = [];
  const rejected = [];
  for (const candidate of candidates) {
    const manifest = candidate.manifest || candidate;
    try {
      assert.ok(manifest && typeof manifest === 'object', '证据清单无效');
      assert.equal(manifest.schemaVersion, EVIDENCE_SCHEMA_VERSION, '证据清单 schema 不受支持');
      assert.equal(manifest.kind, 'creaone-ci-evidence', '证据清单类型不符');
      assert.equal(manifest.status, 'passed', '证据没有处于 passed 状态');
      assert.equal(manifest.suite, suite, '证据套件不符');
      assert.equal(manifest.platform, platform, '证据平台不符');
      assert.equal(manifest.arch, arch, '证据架构不符');
      assert.equal(manifest.repository, repository, '证据仓库不符');
      assert.match(manifest.sourceSha, fullSha, '证据 source SHA 无效');
      assert.deepEqual(canonical(manifest.environment), canonical(environment), '证据环境指纹不一致');
      assert.ok(Date.parse(manifest.expiresAt) > now.getTime(), '证据已过期，必须重新执行');
      assert.ok(Array.isArray(manifest.files) && manifest.files.length, '证据缺少实际验收文件');
      const sameSha = manifest.sourceSha === releaseSha;
      const sameContent = manifest.fingerprint?.value === fingerprint?.value
        && manifest.fingerprint?.scopeVersion === fingerprint?.scopeVersion
        && manifest.fingerprint?.algorithm === 'sha256';
      if (!sameSha) {
        assert.equal(suite, 'stability', '只有稳定性证据允许跨 SHA 复用');
        assert.equal(sameContent, true, '稳定性相关源码、工具链或配置指纹不一致');
      }
      accepted.push({
        manifest,
        sourceSha: manifest.sourceSha,
        releaseSha,
        basis: sameSha ? 'same-sha' : 'content-fingerprint',
        suite,
        platform,
        arch,
        runId: manifest.runId,
        workflow: manifest.workflow,
        artifact: candidate.artifact || null,
      });
    } catch (error) {
      rejected.push({
        sourceSha: manifest?.sourceSha || null,
        runId: manifest?.runId || null,
        reason: error.message,
      });
    }
  }
  accepted.sort((left, right) => {
    const basis = Number(right.basis === 'same-sha') - Number(left.basis === 'same-sha');
    return basis || Number(right.runId) - Number(left.runId);
  });
  return { selected: accepted[0] || null, accepted, rejected };
}

export function evidenceArtifactName(platform, arch, suite, fingerprint) {
  assert.match(fingerprint?.value || '', digest, '证据 artifact 名需要有效源码指纹');
  return `ci-evidence-${platform}-${arch}-${suite}-${fingerprint.value.slice(0, 16)}`;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const values = Object.fromEntries(args.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
  if (command === 'verify') {
    const manifest = JSON.parse(await readFile(values.manifest, 'utf8'));
    const environment = {
      platform: manifest.platform,
      arch: manifest.arch,
      nodeVersion: values['node-version'],
      runnerImage: values['runner-image'],
    };
    const fingerprint = JSON.parse(await readFile(values.fingerprint, 'utf8'));
    await verifyEvidenceManifest({
      manifest,
      suite: values.suite,
      platform: manifest.platform,
      arch: manifest.arch,
      environment,
      fingerprint,
      repository: values.repository || process.env.GITHUB_REPOSITORY,
      directory: values.directory,
    });
    console.log(JSON.stringify({
      ok: true,
      sourceSha: manifest.sourceSha,
      suite: manifest.suite,
      runId: manifest.runId,
    }));
    return;
  }
  throw new Error('用法：evidence-ledger.mjs verify --manifest ... --fingerprint ... --suite ...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
