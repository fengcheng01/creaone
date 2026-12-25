import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stabilityTargets } from './stability-evidence.mjs';
import { STABILITY_FINGERPRINT_VERSION } from './stability-fingerprint.mjs';

export const EVIDENCE_SCHEMA_VERSION = 2;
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

function sha256FileSync(path) {
  const content = readFileSync(path);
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

function assertFingerprint(fingerprint, label = '证据源码指纹') {
  assert.ok(fingerprint && typeof fingerprint === 'object', `${label}无效`);
  assert.equal(fingerprint.algorithm, 'sha256', `${label}算法无效`);
  assert.match(fingerprint.value, digest, `${label}无效`);
  assert.equal(fingerprint.scopeVersion, STABILITY_FINGERPRINT_VERSION, `${label}范围版本无效`);
  assert.ok(Array.isArray(fingerprint.files) && fingerprint.files.length, `${label}缺少文件清单`);
  for (const file of fingerprint.files) {
    assert.equal(typeof file?.path, 'string', `${label}文件路径无效`);
    assert.equal(typeof file?.digest, 'string', `${label}文件摘要无效`);
  }
}

async function fileRecords(files, directory = process.cwd()) {
  const records = [];
  const seen = new Set();
  for (const file of files) {
    const path = join(directory, file);
    const info = await stat(path);
    assert.ok(info.isFile() && info.size > 0, `证据文件为空：${file}`);
    const name = basename(file);
    assert.equal(safeRelativePath(name), true, `证据文件名无效：${name}`);
    assert.equal(seen.has(name), false, `证据文件重复：${name}`);
    seen.add(name);
    records.push({ path: name, size: info.size, sha256: await sha256File(path) });
  }
  records.sort((left, right) => left.path.localeCompare(right.path));
  return records;
}

function baseManifest({
  suite, platform, arch, sourceSha, repository, workflow, runId, runAttempt,
  jobId = null, jobKey, jobName, environment, createdAt = new Date().toISOString(),
  retentionDays = 14,
}) {
  assert.equal(RELEASE_SUITES.includes(suite), true, `未知证据套件：${suite}`);
  const expectedPlatform = platform === 'win32' ? 'win32-x64'
    : platform === 'darwin' ? 'darwin-arm64' : 'linux-x64';
  assert.equal(`${platform}-${arch}`, expectedPlatform, '证据平台与架构不匹配');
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
  const created = new Date(createdAt);
  assert.ok(Number.isFinite(created.getTime()), '证据创建时间无效');
  assert.ok(Number.isInteger(retentionDays) && retentionDays >= 1, '证据保留时间无效');
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    kind: 'creaone-ci-evidence',
    status: 'passed',
    suite,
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
    createdAt: created.toISOString(),
    expiresAt: new Date(created.getTime() + retentionDays * 86_400_000).toISOString(),
  };
}

export async function createEvidenceManifest({
  suite = 'full',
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
  directory = process.cwd(),
  createdAt = new Date().toISOString(),
  retentionDays = 14,
}) {
  assert.equal(suite, 'full', '单文件证据清单仅用于全量套件；稳定性证据使用 createStabilityEvidenceManifest');
  assertFingerprint(fingerprint);
  assert.ok(Array.isArray(files) && files.length, '证据必须包含实际验收文件');
  const manifest = baseManifest({
    suite, platform, arch, sourceSha, repository, workflow, runId, runAttempt,
    jobId, jobKey, jobName, environment, createdAt, retentionDays,
  });
  return {
    ...manifest,
    ...(gateId ? { gateId } : {}),
    fingerprint,
    files: await fileRecords(files, directory),
  };
}

export async function createStabilityEvidenceManifest({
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
  targets,
  directory = process.cwd(),
  createdAt = new Date().toISOString(),
  retentionDays = 14,
}) {
  assert.ok(Array.isArray(targets) && targets.length, '稳定性证据必须包含至少一个测试目标');
  const manifest = baseManifest({
    suite: 'stability', platform, arch, sourceSha, repository, workflow, runId, runAttempt,
    jobId, jobKey, jobName, environment, createdAt, retentionDays,
  });
  const seenTargets = new Set();
  const seenFiles = new Set();
  const entries = {};
  for (const item of targets) {
    const target = item?.target;
    assert.ok(target && target.id && target.file && target.pattern, '稳定性证据目标无效');
    const canonicalTarget = stabilityTargets(platform).find(candidate =>
      candidate.id === target.id && candidate.file === target.file && candidate.pattern === target.pattern);
    assert.ok(canonicalTarget, `稳定性证据目标不属于规范清单：${target.id}`);
    assert.equal(seenTargets.has(target.id), false, `稳定性证据目标重复：${target.id}`);
    seenTargets.add(target.id);
    assertFingerprint(item.fingerprint, `稳定性目标 ${target.id} 源码指纹`);
    assert.deepEqual(item.fingerprint.testSpec, { file: target.file, pattern: target.pattern },
      `稳定性目标 ${target.id} 指纹未绑定测试规范`);
    assert.equal(item.fingerprint.targetId, target.id, `稳定性目标 ${target.id} 指纹未绑定目标`);
    assert.equal(item.fingerprint.platform, platform, `稳定性目标 ${target.id} 指纹平台不一致`);
    assert.equal(item.fingerprint.arch, arch, `稳定性目标 ${target.id} 指纹架构不一致`);
    assert.equal(item.fingerprint.scope, 'dependency-closure',
      `稳定性目标 ${target.id} 指纹范围不符`);
    const records = await fileRecords(item.files, directory);
    for (const record of records) {
      assert.equal(seenFiles.has(record.path), false, `稳定性证据文件冲突：${record.path}`);
      seenFiles.add(record.path);
    }
    entries[target.id] = {
      id: target.id,
      file: target.file,
      pattern: target.pattern,
      fingerprint: item.fingerprint,
      files: records,
    };
  }
  return {
    ...manifest,
    ...(gateId ? { gateId } : {}),
    targets: entries,
  };
}

export function verifyEvidenceManifest({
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
  assert.match(String(manifest.runAttempt), positiveInteger, '证据 run attempt 无效');
  assert.ok(manifest.jobKey, '证据缺少作业键');
  assert.deepEqual(canonical(manifest.environment), canonical(environment), '证据环境指纹不一致');
  assertFingerprint(manifest.fingerprint);
  assert.equal(manifest.fingerprint.scope, 'repository', '全量证据指纹范围不符');
  if (fingerprint) {
    assert.deepEqual(canonical(manifest.fingerprint), canonical(fingerprint), '证据源码指纹不一致');
  }
  const createdAt = Date.parse(manifest.createdAt);
  assert.ok(Number.isFinite(createdAt), '证据创建时间无效');
  assert.ok(createdAt <= now.getTime() + 5 * 60_000, '证据创建时间晚于当前时间');
  const expiresAt = Date.parse(manifest.expiresAt);
  assert.ok(Number.isFinite(expiresAt) && expiresAt > createdAt, '证据过期时间无效');
  assert.ok(Number.isFinite(expiresAt) && expiresAt > now.getTime(), '证据已过期，必须重新执行');
  assert.ok(Array.isArray(manifest.files) && manifest.files.length, '证据缺少验收文件');
  const seen = new Set();
  for (const file of manifest.files) {
    assert.equal(safeRelativePath(file?.path), true, `证据文件路径无效：${file?.path}`);
    assert.equal(seen.has(file.path), false, `证据文件重复：${file.path}`);
    seen.add(file.path);
    assert.match(file.sha256, digest, `证据文件摘要无效：${file.path}`);
    assert.ok(Number.isInteger(file.size) && file.size > 0, `证据文件大小无效：${file.path}`);
    if (directory) {
      const path = join(resolve(directory), file.path);
      let info;
      try {
        info = statSync(path);
      } catch (error) {
        throw new Error(`证据文件缺失：${file.path}`, { cause: error });
      }
      assert.equal(info.size, file.size, `证据文件大小被篡改：${file.path}`);
      assert.equal(sha256FileSync(path), file.sha256, `证据文件摘要被篡改：${file.path}`);
    }
  }
  return manifest;
}

export function verifyStabilityEvidenceManifest({
  manifest,
  platform,
  arch,
  environment,
  repository,
  directory,
  now = new Date(),
  expectedTargets = null,
}) {
  assert.ok(manifest && typeof manifest === 'object', '稳定性证据清单无效');
  assert.equal(manifest.schemaVersion, EVIDENCE_SCHEMA_VERSION, '稳定性证据清单 schema 不受支持');
  assert.equal(manifest.kind, 'creaone-ci-evidence', '稳定性证据清单类型不符');
  assert.equal(manifest.status, 'passed', '稳定性证据没有处于 passed 状态');
  assert.equal(manifest.suite, 'stability', '稳定性证据套件不符');
  assert.equal(manifest.platform, platform, '稳定性证据平台不符');
  assert.equal(manifest.arch, arch, '稳定性证据架构不符');
  assert.match(manifest.sourceSha, fullSha, '稳定性证据 source SHA 无效');
  assert.equal(manifest.repository, repository, '稳定性证据仓库不符');
  assert.ok(manifest.workflow && manifest.jobName, '稳定性证据缺少成功工作流作业来源');
  assert.match(String(manifest.runId), positiveInteger, '稳定性证据 run ID 无效');
  assert.match(String(manifest.runAttempt), positiveInteger, '稳定性证据 run attempt 无效');
  assert.ok(manifest.jobKey, '稳定性证据缺少作业键');
  assert.deepEqual(canonical(manifest.environment), canonical(environment), '稳定性证据环境指纹不一致');
  const createdAt = Date.parse(manifest.createdAt);
  assert.ok(Number.isFinite(createdAt), '稳定性证据创建时间无效');
  assert.ok(createdAt <= now.getTime() + 5 * 60_000, '稳定性证据创建时间晚于当前时间');
  const expiresAt = Date.parse(manifest.expiresAt);
  assert.ok(Number.isFinite(expiresAt) && expiresAt > createdAt, '稳定性证据过期时间无效');
  assert.ok(Number.isFinite(expiresAt) && expiresAt > now.getTime(), '稳定性证据已过期，必须重新执行');
  assert.ok(manifest.targets && typeof manifest.targets === 'object', '稳定性证据缺少目标记录');
  const canonicalTargets = new Map(stabilityTargets(platform).map(target => [target.id, target]));
  const seenFiles = new Set();
  let count = 0;
  for (const [id, entry] of Object.entries(manifest.targets)) {
    count += 1;
    const canonicalTarget = canonicalTargets.get(id);
    assert.ok(canonicalTarget, `稳定性证据包含未知目标：${id}`);
    assert.equal(entry.id, id, `稳定性目标记录 ID 不一致：${id}`);
    assert.equal(entry.file, canonicalTarget.file, `稳定性目标测试文件不符：${id}`);
    assert.equal(entry.pattern, canonicalTarget.pattern, `稳定性目标测试模式不符：${id}`);
    assertFingerprint(entry.fingerprint, `稳定性目标 ${id} 源码指纹`);
    assert.equal(entry.fingerprint.scope, 'dependency-closure', `稳定性目标 ${id} 指纹范围不符`);
    assert.equal(entry.fingerprint.targetId, id, `稳定性目标 ${id} 指纹未绑定目标`);
    assert.equal(entry.fingerprint.platform, platform, `稳定性目标 ${id} 指纹平台不一致`);
    assert.equal(entry.fingerprint.arch, arch, `稳定性目标 ${id} 指纹架构不一致`);
    assert.deepEqual(entry.fingerprint.testSpec, { file: canonicalTarget.file, pattern: canonicalTarget.pattern },
      `稳定性目标 ${id} 指纹未绑定测试规范`);
    assert.ok(Array.isArray(entry.files) && entry.files.length, `稳定性目标 ${id} 缺少证据文件`);
    for (const file of entry.files) {
      assert.equal(safeRelativePath(file?.path), true, `稳定性证据文件路径无效：${file?.path}`);
      assert.equal(seenFiles.has(file.path), false, `稳定性证据文件冲突：${file.path}`);
      seenFiles.add(file.path);
      assert.match(file.sha256, digest, `稳定性证据文件摘要无效：${file.path}`);
      assert.ok(Number.isInteger(file.size) && file.size > 0, `稳定性证据文件大小无效：${file.path}`);
      if (directory) {
        const path = join(resolve(directory), file.path);
        let info;
        try {
          info = statSync(path);
        } catch (error) {
          throw new Error(`稳定性证据文件缺失：${file.path}`, { cause: error });
        }
        assert.equal(info.size, file.size, `稳定性证据文件大小被篡改：${file.path}`);
        assert.equal(sha256FileSync(path), file.sha256, `稳定性证据文件摘要被篡改：${file.path}`);
      }
    }
  }
  assert.ok(count > 0, '稳定性证据必须至少覆盖一个目标');
  if (expectedTargets) {
    for (const [id, expected] of Object.entries(expectedTargets)) {
      const entry = manifest.targets[id];
      assert.ok(entry, `稳定性证据缺少规定目标：${id}`);
      assert.ok(expected?.fingerprint, `稳定性目标 ${id} 缺少期望指纹`);
      assert.equal(entry.file, expected.file, `稳定性目标测试文件不符：${id}`);
      assert.equal(entry.pattern, expected.pattern, `稳定性目标测试模式不符：${id}`);
      assert.deepEqual(canonical(entry.fingerprint), canonical(expected.fingerprint),
        `稳定性目标源码指纹不一致：${id}`);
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
  assert.equal(suite, 'full', '单清单证据只用于全量测试；稳定性证据必须按目标选择');
  assert.ok(fingerprint?.value, '全量证据缺少源码指纹');
  const accepted = [];
  const rejected = [];
  for (const candidate of candidates) {
    const manifest = candidate.manifest || candidate;
    try {
      assert.match(String(candidate.artifact?.id), positiveInteger,
        '全量证据缺少真实 artifact ID');
      assert.equal(candidate.blockedFull === true, false,
        '存在更新的同 SHA 失败 CI 记录，禁止复用旧全量证据');
      assert.equal(candidate.artifact?.name,
        evidenceArtifactName(platform, arch, 'full', fingerprint),
        '全量证据 artifact 名称与指纹不一致');
      verifyEvidenceManifest({
        manifest,
        suite,
        platform,
        arch,
        environment,
        repository,
        now,
        fingerprint: suite === 'full' ? fingerprint : undefined,
      });
      const sameSha = manifest.sourceSha === releaseSha;
      assert.equal(sameSha, true, '全量测试证据只能复用同一冻结 SHA');
      accepted.push({
        manifest,
        sourceSha: manifest.sourceSha,
        releaseSha,
        basis: 'same-sha',
        suite,
        platform,
        arch,
        runId: manifest.runId,
        runAttempt: manifest.runAttempt,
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

export function selectReusableStabilityTargets({
  releaseSha,
  platform,
  arch,
  environment,
  targets,
  candidates,
  repository,
  now = new Date(),
}) {
  assert.match(releaseSha, fullSha, '最终发布 SHA 无效');
  const selections = {};
  for (const [id, expected] of Object.entries(targets)) {
    const accepted = [];
    const rejected = [];
    for (const candidate of candidates) {
      const manifest = candidate.manifest || candidate;
      try {
        if (candidate.loadError) throw new Error(candidate.loadError);
        assert.match(String(candidate.artifact?.id), positiveInteger,
          `稳定性目标 ${id} 证据缺少真实 artifact ID`);
        const blocked = candidate.blockedTargets instanceof Set
          ? candidate.blockedTargets.has(id)
          : candidate.blockedTargets?.includes?.(id) === true;
        assert.equal(blocked, false,
          `存在失败 CI 记录或来源 SHA 变更阻断，禁止复用旧稳定性证据：${id}`);
        const bundle = candidate.sourceBundle;
        if (bundle) {
          assert.ok([
            '.github/workflows/ci.yml',
            '.github/workflows/release-validation.yml',
          ].includes(manifest.workflow), `稳定性目标 ${id} 原始 workflow 不受信任`);
          assert.equal(candidate.artifact?.id, bundle.artifact?.id,
            `稳定性目标 ${id} artifact 与来源验证包不一致`);
          assert.equal(candidate.artifact?.name, bundle.artifact?.name,
            `稳定性目标 ${id} artifact 名称与来源验证包不一致`);
          assert.match(String(bundle.sourceManifestSha256 || ''), digest,
            `稳定性目标 ${id} 原始清单摘要无效`);
          assert.equal(candidate.sourceManifestSha256, bundle.sourceManifestSha256,
            `稳定性目标 ${id} 原始清单摘要与来源记录不一致`);
          assert.match(String(bundle.jobId ?? ''), positiveInteger,
            `稳定性目标 ${id} 缺少已核验的来源 Job ID`);
        } else {
          assert.equal(candidate.artifact?.name, stabilityEvidenceArtifactName(
            platform, arch, manifest.runId, manifest.runAttempt,
          ), `稳定性目标 ${id} artifact 名称与来源不一致`);
        }
        verifyStabilityEvidenceManifest({
          manifest,
          platform,
          arch,
          environment,
          repository,
          now,
          expectedTargets: { [id]: expected },
        });
        const target = manifest.targets?.[id];
        assert.ok(target, `稳定性证据缺少目标：${id}`);
        const sameSha = manifest.sourceSha === releaseSha;
        assert.deepEqual(canonical(target.fingerprint), canonical(expected.fingerprint),
          '稳定性目标源码指纹不一致');
        accepted.push({
          manifest,
          target,
          sourceSha: manifest.sourceSha,
          releaseSha,
          basis: sameSha ? 'same-sha' : 'content-fingerprint',
          suite: 'stability',
          platform,
          arch,
          targetId: id,
          runId: manifest.runId,
          runAttempt: manifest.runAttempt,
          jobId: bundle ? Number(bundle.jobId) : Number(manifest.jobId || 0) || null,
          workflow: manifest.workflow,
          artifact: candidate.artifact || null,
          ...(bundle ? {
            sourceBundle: {
              runId: Number(bundle.runId),
              runAttempt: Number(bundle.runAttempt),
              artifact: {
                id: Number(bundle.artifact.id),
                name: String(bundle.artifact.name),
              },
              jobId: Number(bundle.jobId),
              sourceManifestSha256: bundle.sourceManifestSha256,
            },
          } : {}),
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
      return basis || Number(right.runId) - Number(left.runId)
        || Number(right.runAttempt) - Number(left.runAttempt);
    });
    selections[id] = {
      action: accepted.length ? 'reuse' : 'run',
      selection: accepted[0] || null,
      accepted,
      rejected,
    };
  }
  return selections;
}

export function evidenceArtifactName(platform, arch, suite, fingerprint) {
  assert.match(fingerprint?.value || '', digest, '证据 artifact 名需要有效源码指纹');
  return `ci-evidence-${platform}-${arch}-${suite}-${fingerprint.value.slice(0, 16)}`;
}

export function stabilityEvidenceArtifactPrefix(platform, arch) {
  return `ci-evidence-${platform}-${arch}-stability-`;
}

export function stabilityEvidenceArtifactName(platform, arch, runId, runAttempt) {
  assert.match(String(runId), positiveInteger, '稳定性证据 artifact 需要 run ID');
  assert.match(String(runAttempt), positiveInteger, '稳定性证据 artifact 需要 attempt');
  return `${stabilityEvidenceArtifactPrefix(platform, arch)}${runId}-${runAttempt}`;
}

export function jobMatchesManifest(job, manifest) {
  const name = String(job?.name || '');
  const jobKey = String(manifest?.jobKey || '');
  if (!jobKey || !name) return false;
  if (name === jobKey) return true;
  return name.startsWith(`${jobKey} (`)
    && name.includes(`${manifest.platform}-${manifest.arch}`);
}

export function selectEvidenceJobId({ manifest, jobs, label }) {
  assert.ok(Array.isArray(jobs), `无法读取验证证据来源作业：${label}`);
  const matches = jobs.filter(job => jobMatchesManifest(job, manifest));
  assert.ok(matches.length > 0,
    `缺少验证证据来源作业：${label}（run ${manifest.runId}，attempt ${manifest.runAttempt}，jobKey ${manifest.jobKey}）`);
  assert.equal(matches.length, 1,
    `验证证据来源作业不唯一：${label}（run ${manifest.runId}，attempt ${manifest.runAttempt}，jobKey ${manifest.jobKey}）`);
  const job = matches[0];
  if (manifest.jobId !== null && manifest.jobId !== undefined) {
    assert.equal(Number(job.id), Number(manifest.jobId),
      `验证证据作业 ID 与来源不一致：${label}`);
  }
  assert.equal(job.status, 'completed', `验证证据来源作业未完成：${label}`);
  assert.equal(job.conclusion, 'success', `验证证据来源作业未通过：${label}`);
  return Number(job.id);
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
