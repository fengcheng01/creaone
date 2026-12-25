import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { planCi } from './ci-plan.mjs';
import {
  evidenceArtifactName,
  selectReusableEvidence,
  selectReusableStabilityTargets,
  stabilityEvidenceArtifactName,
  stabilityEvidenceArtifactPrefix,
  verifyEvidenceManifest,
  verifyStabilityEvidenceManifest,
} from './evidence-ledger.mjs';
import { classifyRunFailure } from './run-failure.mjs';
import { stabilityTargets } from './stability-evidence.mjs';
import { selectEvidenceJobId } from './evidence-ledger.mjs';
import { verifyValidationBundle } from './verify-validation-bundle.mjs';
import {
  computeReleaseFingerprints,
  computeStabilityTargetFingerprints,
} from './stability-fingerprint.mjs';

export const releaseGates = [
  { id: 'linuxFull', suite: 'full', platform: 'linux', arch: 'x64', runnerImage: 'ubuntu-24.04' },
  { id: 'winFull', suite: 'full', platform: 'win32', arch: 'x64', runnerImage: 'windows-2025' },
  { id: 'macFull', suite: 'full', platform: 'darwin', arch: 'arm64', runnerImage: 'macos-15' },
  { id: 'winStability', suite: 'stability', platform: 'win32', arch: 'x64', runnerImage: 'windows-2025' },
  { id: 'macStability', suite: 'stability', platform: 'darwin', arch: 'arm64', runnerImage: 'macos-15' },
];

export function gateEnvironment(gate, nodeVersion) {
  return {
    platform: gate.platform,
    arch: gate.arch,
    nodeVersion,
    runnerImage: gate.runnerImage,
  };
}

function expectedStabilityTargets(fingerprints, platform) {
  return Object.fromEntries(stabilityTargets(platform).map(target => [target.id, {
    file: target.file,
    pattern: target.pattern,
    fingerprint: fingerprints?.stability?.[platform]?.[target.id],
  }]));
}

function assertReleaseFingerprints(fingerprints) {
  assert.ok(fingerprints?.full?.value, '发布指纹缺少全量证据指纹');
  for (const platform of ['win32', 'darwin']) {
    for (const target of stabilityTargets(platform)) {
      assert.ok(fingerprints?.stability?.[platform]?.[target.id]?.value,
        `发布指纹缺少稳定性目标：${platform}/${target.id}`);
    }
  }
}

export function buildEvidencePlan({
  releaseSha,
  repository,
  nodeVersion,
  fingerprints,
  candidatesByGate,
  now = new Date(),
}) {
  assertReleaseFingerprints(fingerprints);
  const gates = {};
  for (const gate of releaseGates) {
    const environment = gateEnvironment(gate, nodeVersion);
    if (gate.suite === 'full') {
      const selected = selectReusableEvidence({
        releaseSha,
        suite: gate.suite,
        platform: gate.platform,
        arch: gate.arch,
        environment,
        fingerprint: fingerprints.full,
        candidates: candidatesByGate[gate.id] || [],
        repository,
        now,
      });
      gates[gate.id] = {
        ...gate,
        environment,
        fingerprint: fingerprints.full,
        action: selected.selected ? 'reuse' : 'run',
        selection: selected.selected,
        rejected: selected.rejected,
      };
      continue;
    }
    const expected = expectedStabilityTargets(fingerprints, gate.platform);
    const selections = selectReusableStabilityTargets({
      releaseSha,
      platform: gate.platform,
      arch: gate.arch,
      environment,
      targets: expected,
      candidates: candidatesByGate[gate.id] || [],
      repository,
      now,
    });
    const targets = {};
    for (const target of stabilityTargets(gate.platform)) {
      const result = selections[target.id];
      targets[target.id] = {
        ...target,
        fingerprint: expected[target.id].fingerprint,
        action: result.action,
        selection: result.selection,
        rejected: result.rejected,
      };
    }
    const allReused = Object.values(targets).every(target => target.action === 'reuse');
    gates[gate.id] = {
      ...gate,
      environment,
      action: allReused ? 'reuse' : 'run',
      targets,
    };
  }
  return {
    schemaVersion: 2,
    kind: 'creaone-release-evidence-plan',
    releaseSha,
    repository,
    createdAt: now.toISOString(),
    fingerprints,
    gates,
  };
}

function gh(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  }).trim();
}

function githubJson(path) {
  return JSON.parse(gh(['api', path]) || '{}');
}

function eligibleRuns(workflowRuns, now, allowedPaths = ['.github/workflows/ci.yml']) {
  const oldest = now.getTime() - 14 * 86_400_000;
  return new Map(workflowRuns
    .filter(run => run.status === 'completed' && run.conclusion === 'success'
      && run.head_branch === 'main'
      && allowedPaths.includes(run.path)
      && Date.parse(run.created_at) >= oldest)
    .map(run => [Number(run.id), run]));
}

export function eligibleSourceRuns(workflowRuns, now = new Date()) {
  return eligibleRuns(workflowRuns, now, [
    '.github/workflows/ci.yml',
    '.github/workflows/release-validation.yml',
  ]);
}

function runArtifacts(repository, runId) {
  const artifacts = [];
  for (let page = 1; page <= 30; page += 1) {
    const payload = githubJson(
      `repos/${repository}/actions/runs/${runId}/artifacts?per_page=100&page=${page}`,
    );
    const pageArtifacts = payload.artifacts || [];
    artifacts.push(...pageArtifacts);
    const total = Number(payload.total_count);
    if (pageArtifacts.length < 100 || (Number.isFinite(total) && artifacts.length >= total)) {
      return artifacts;
    }
  }
  throw new Error(`稳定性 artifact 分页超过安全上限：run ${runId}`);
}

function runJobs(repository, runId) {
  const jobs = [];
  for (let page = 1; page <= 30; page += 1) {
    const payload = githubJson(
      `repos/${repository}/actions/runs/${runId}/jobs?per_page=100&page=${page}&filter=latest`,
    );
    const pageJobs = payload.jobs || [];
    jobs.push(...pageJobs);
    const total = Number(payload.total_count);
    if (pageJobs.length < 100 || (Number.isFinite(total) && jobs.length >= total)) {
      return jobs;
    }
  }
  throw new Error(`失败作业分页超过安全上限：run ${runId}`);
}

function runJobsAtAttempt(repository, runId, attempt, cache = new Map()) {
  const key = `${runId}/${attempt}`;
  if (cache.has(key)) return cache.get(key);
  const jobs = [];
  for (let page = 1; page <= 30; page += 1) {
    const payload = githubJson(
      `repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
    );
    const pageJobs = payload.jobs || [];
    jobs.push(...pageJobs);
    const total = Number(payload.total_count);
    if (pageJobs.length < 100 || (Number.isFinite(total) && jobs.length >= total)) {
      cache.set(key, jobs);
      return jobs;
    }
  }
  throw new Error(`来源作业分页超过安全上限：run ${runId} attempt ${attempt}`);
}

const failedConclusions = new Set([
  'failure', 'timed_out', 'startup_failure', 'action_required',
]);

function runIdentity(run) {
  return {
    id: Number(run.id ?? run.databaseId ?? run.runId),
    attempt: Number(run.run_attempt ?? run.runAttempt ?? run.attempt ?? 1),
  };
}

function classifyFailedRun(run, jobsForRun) {
  try {
    if (typeof jobsForRun !== 'function') {
      throw new Error('没有可用的作业读取器');
    }
    const jobs = jobsForRun(run.id);
    assert.ok(Array.isArray(jobs), '失败作业列表格式无效');
    return classifyRunFailure({ ...run, jobs });
  } catch (error) {
    return {
      kind: 'unknown',
      reason: `无法读取并归因失败作业，保守阻断：${error.message}`,
      failedJobs: [],
      failedSteps: [],
    };
  }
}

export function buildFailureBarriers({
  workflowRuns,
  releaseSha,
  currentFingerprints,
  fingerprintsForRevision,
  jobsForRun,
  now = new Date(),
}) {
  const oldest = now.getTime() - 14 * 86_400_000;
  const barriers = {
    full: [],
    targets: Object.fromEntries(['win32', 'darwin'].flatMap(platform =>
      stabilityTargets(platform).map(target => [
        `${platform}/${target.id}`,
        [],
      ]))),
  };
  for (const run of workflowRuns) {
    const knownWorkflow = !run.path
      || run.path === '.github/workflows/ci.yml'
      || run.path === '.github/workflows/release-validation.yml';
    if (!knownWorkflow
      || run.head_branch !== 'main'
      || run.status !== 'completed'
      || !failedConclusions.has(run.conclusion)
      || Date.parse(run.created_at) < oldest) continue;
    const barrier = {
      ...runIdentity(run),
      headSha: run.head_sha,
      conclusion: run.conclusion,
    };
    let affectedTargetKeys = [];
    if (run.head_sha === releaseSha) {
      affectedTargetKeys = Object.keys(barriers.targets);
    } else {
      let revisionFingerprints;
      try {
        revisionFingerprints = fingerprintsForRevision(run.head_sha);
      } catch {
        revisionFingerprints = null;
      }
      for (const platform of ['win32', 'darwin']) {
        for (const target of stabilityTargets(platform)) {
          const key = `${platform}/${target.id}`;
          const expected = currentFingerprints?.stability?.[platform]?.[target.id]?.value;
          const failed = revisionFingerprints?.[platform]?.[target.id]?.value;
          if (!revisionFingerprints || failed === expected) affectedTargetKeys.push(key);
        }
      }
    }
    if (!affectedTargetKeys.length) continue;
    const classification = classifyFailedRun(run, jobsForRun);
    Object.assign(barrier, {
      failureKind: classification.kind,
      failureReason: classification.reason,
      failedJobs: classification.failedJobs,
      failedSteps: classification.failedSteps,
    });
    if (run.head_sha === releaseSha) barriers.full.push(barrier);
    for (const key of affectedTargetKeys) barriers.targets[key].push(barrier);
  }
  return barriers;
}

export function assertNoBlockingFailures(barriers, { releaseSha } = {}) {
  const unique = new Set([
    ...(barriers?.full || []),
    ...Object.values(barriers?.targets || {}).flat(),
  ]);
  for (const barrier of unique) {
    if (barrier.failureKind === 'infrastructure') continue;
    if (releaseSha && barrier.headSha !== releaseSha) continue;
    const kind = barrier.failureKind === 'product'
      ? '真实产品验证失败'
      : '无法确认仅为基础设施失败';
    const steps = Array.isArray(barrier.failedSteps) && barrier.failedSteps.length
      ? `；失败步骤：${barrier.failedSteps
        .map(step => `${step.job || 'unknown'}/${step.step || 'unknown'}`).join('、')}`
      : '';
    throw new Error(
      `CI run ${barrier.id}（attempt ${barrier.attempt}，SHA ${barrier.headSha}）${kind}，禁止自动补跑或复用旧证据：${barrier.failureReason || barrier.conclusion}${steps}`,
    );
  }
}

export function stabilityReuseBlockedTargets({
  sourceSha,
  releaseSha,
  platform,
  changedPathsForRevisions,
  fingerprintsForRevision,
  releaseFingerprints,
}) {
  const allTargetIds = stabilityTargets(platform).map(target => target.id);
  if (sourceSha === releaseSha) return [];
  try {
    const sourceFingerprints = fingerprintsForRevision(sourceSha);
    const changedPaths = changedPathsForRevisions(sourceSha, releaseSha);
    assert.ok(Array.isArray(changedPaths), '来源 SHA 与冻结 SHA 的变更文件列表格式无效');
    const plan = planCi(changedPaths, {
      baseFingerprints: sourceFingerprints,
      headFingerprints: releaseFingerprints,
    });
    return plan.stabilityTargets
      .filter(target => target.platform === platform)
      .map(target => target.id);
  } catch {
    return allTargetIds;
  }
}

export function candidateBlockedByBarriers({ runId, runAttempt, barriers }) {
  const id = Number(runId);
  const attempt = Number(runAttempt ?? 1);
  return (barriers || []).some(barrier =>
    id < barrier.id || (id === barrier.id && attempt < barrier.attempt));
}

export function candidateFailureBlocks({
  runId,
  runAttempt,
  barriers,
  platform = null,
  targetIds = null,
}) {
  const full = candidateBlockedByBarriers({ runId, runAttempt, barriers: barriers?.full });
  const targets = [];
  if (platform && targetIds) {
    for (const id of targetIds) {
      if (candidateBlockedByBarriers({
        runId,
        runAttempt,
        barriers: barriers?.targets?.[`${platform}/${id}`],
      })) targets.push(id);
    }
  }
  return { full, targets };
}

function cachedRunArtifacts(repository, runId, cache) {
  const key = `${repository}:${runId}`;
  if (!cache.has(key)) cache.set(key, runArtifacts(repository, runId));
  return cache.get(key);
}

function discoverFullArtifacts({
  repository, workflowRuns, releaseSha, platform, arch, fingerprint, now, artifactCache,
}) {
  const name = evidenceArtifactName(platform, arch, 'full', fingerprint);
  const eligible = eligibleRuns(workflowRuns, now);
  const discovered = [];
  for (const run of [...eligible.values()]
    .filter(item => item.head_sha === releaseSha)
    .sort((left, right) => Number(right.id) - Number(left.id))) {
    for (const artifact of cachedRunArtifacts(repository, run.id, artifactCache)) {
      if (artifact.name !== name || !/^[1-9]\d*$/u.test(String(artifact.id))
        || artifact.expired || !(Date.parse(artifact.expires_at) > now.getTime())) continue;
      discovered.push({ run, artifact, name });
    }
  }
  return discovered;
}

function discoverStabilityArtifacts(
  repository, workflowRuns, platform, arch, now, artifactCache,
) {
  const prefix = stabilityEvidenceArtifactPrefix(platform, arch);
  const eligible = eligibleRuns(workflowRuns, now);
  const discovered = [];
  const seen = new Set();
  for (const run of [...eligible.values()]
    .sort((left, right) => Number(right.id) - Number(left.id))) {
    if (run.path && run.path !== '.github/workflows/ci.yml') continue;
    const artifacts = cachedRunArtifacts(repository, run.id, artifactCache);
    for (const artifact of artifacts) {
      if (!String(artifact.name || '').startsWith(prefix)) continue;
      if (artifact.expired || !(Date.parse(artifact.expires_at) > now.getTime())) continue;
      if (seen.has(Number(artifact.id))) continue;
      seen.add(Number(artifact.id));
      discovered.push({ run, artifact, name: artifact.name });
    }
  }
  return discovered;
}



function innerSourceRunId(bundleDirectory, sourceName) {
  try {
    return JSON.parse(readFileSync(join(bundleDirectory, sourceName), 'utf8')).runId || null;
  } catch {
    return null;
  }
}

export function extractValidationTargetCandidates({
  bundleDirectory,
  bundleManifest,
  bundleRunId,
  bundleArtifact,
  gate,
  environment,
  repository,
  now = new Date(),
  jobsForRun = null,
  isBlocked = () => false,
  barriers = { full: [], targets: {} },
}) {
  const results = [];
  const stabilityGate = bundleManifest?.gates?.find(item => item.id === gate.id);
  if (!stabilityGate || !Array.isArray(stabilityGate.targets)) return results;
  const artifact = { ...bundleArtifact, workflow_run: { id: Number(bundleRunId) } };
  for (const targetRecord of stabilityGate.targets) {
    const sourceName = `validation-evidence-${gate.id}-${targetRecord.id}.json`;
    const innerPath = join(bundleDirectory, sourceName);
    if (!existsSync(innerPath)) continue;
    try {
      const bytes = readFileSync(innerPath);
      const inner = JSON.parse(bytes.toString('utf8'));
      assert.ok([
        '.github/workflows/ci.yml',
        '.github/workflows/release-validation.yml',
      ].includes(inner.workflow), `目标原始 workflow 不受信任：${gate.id}/${targetRecord.id}`);
      const innerSha256 = createHash('sha256').update(bytes).digest('hex');
      verifyStabilityEvidenceManifest({
        manifest: inner,
        platform: gate.platform,
        arch: gate.arch,
        environment,
        repository,
        directory: bundleDirectory,
        now,
        expectedTargets: {
          [targetRecord.id]: {
            file: targetRecord.file,
            pattern: targetRecord.pattern,
            fingerprint: targetRecord.fingerprint,
          },
        },
      });
      assert.equal(targetRecord.evidenceSha256, innerSha256, `原始来源清单摘要不匹配：${targetRecord.id}`);
      assert.ok(inner.createdAt && inner.expiresAt, `原始来源时间缺失：${gate.id}/${targetRecord.id}`);
      if (targetRecord.evidenceCreatedAt) {
        assert.equal(targetRecord.evidenceCreatedAt, inner.createdAt,
          `外层清单刷新了原始证据创建时间：${targetRecord.id}`);
        assert.equal(targetRecord.evidenceExpiresAt, inner.expiresAt,
          `外层清单刷新了原始证据有效期：${targetRecord.id}`);
      }
      let verifiedJobId = Number(targetRecord.jobId);
      if (typeof jobsForRun === 'function') {
        verifiedJobId = selectEvidenceJobId({
          manifest: inner,
          jobs: jobsForRun(inner.runId, inner.runAttempt),
          label: `${gate.id}/${targetRecord.id}`,
        });
      }
      assert.ok(Number.isInteger(verifiedJobId) && verifiedJobId > 0, `来源 Job ID 无效：${targetRecord.id}`);
      assert.equal(Number(targetRecord.jobId), verifiedJobId,
        `外层验证清单 jobId 与来源作业不一致：${gate.id}/${targetRecord.id}`);
      const failure = candidateFailureBlocks({
        runId: inner.runId,
        runAttempt: inner.runAttempt,
        barriers,
        platform: gate.platform,
        targetIds: [targetRecord.id],
      });
      results.push({
        manifest: {
          ...inner,
          sourceArtifact: { id: Number(artifact.id), name: artifact.name },
          targets: { [targetRecord.id]: inner.targets[targetRecord.id] },
        },
        artifact,
        rootDirectory: bundleDirectory,
        sourceManifestSha256: innerSha256,
        sourceBundle: {
          runId: Number(bundleRunId),
          runAttempt: Number(bundleManifest.runAttempt || 1),
          artifact: { id: Number(artifact.id), name: artifact.name },
          jobId: verifiedJobId,
          sourceManifestSha256: innerSha256,
        },
        selectionJobId: verifiedJobId,
        blockedTargets: [...new Set([
          ...failure.targets,
          ...(isBlocked(inner.sourceSha) || []),
        ])],
      });
    } catch (error) {
      results.push({
        manifest: { sourceSha: targetRecord.sourceSha, runId: innerSourceRunId(bundleDirectory, sourceName), targets: {} },
        artifact,
        loadError: error.message,
        blockedTargets: ['__extract_failed__'],
      });
    }
  }
  return results;
}

export function discoverValidationArtifacts(
  repository, workflowRuns, now, artifactCache,
) {
  const eligible = eligibleRuns(workflowRuns, now, ['.github/workflows/release-validation.yml']);
  const discovered = [];
  for (const run of [...eligible.values()]
    .sort((left, right) => Number(right.id) - Number(left.id))) {
    for (const artifact of cachedRunArtifacts(repository, run.id, artifactCache)) {
      if (!String(artifact.name || '').startsWith('creaone-validation-')) continue;
      if (artifact.expired || !(Date.parse(artifact.expires_at) > now.getTime())) continue;
      discovered.push({ run, artifact, name: artifact.name });
    }
  }
  return discovered;
}

async function loadFullCandidate({
  repository, artifact, run, gate, environment, fingerprint, now,
}) {
  const temporary = await mkdtemp(join(tmpdir(), 'creaone-evidence-'));
  try {
    gh([
      'run', 'download', String(run.id),
      '--repo', repository, '--name', artifact.name, '--dir', temporary,
    ]);
    const manifest = JSON.parse(readFileSync(join(temporary, 'evidence.json'), 'utf8'));
    assert.equal(manifest.sourceSha, run.head_sha, '证据 source SHA 与所属运行不一致');
    assert.equal(Number(manifest.runId), Number(run.id), '全量证据 run ID 与所属运行不一致');
    assert.equal(manifest.workflow, '.github/workflows/ci.yml', '证据不是由 CreaOne CI 生成');
    assert.equal(artifact.name, evidenceArtifactName(gate.platform, gate.arch, 'full', fingerprint),
      '全量证据 artifact 名称与当前指纹不一致');
    verifyEvidenceManifest({
      manifest,
      suite: 'full',
      platform: gate.platform,
      arch: gate.arch,
      environment,
      fingerprint,
      repository,
      directory: temporary,
      now,
    });
    return { manifest, artifact, directory: temporary };
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    return { error: error.message, artifact };
  }
}

async function loadStabilityCandidate({
  repository, artifact, run, gate, environment, now,
}) {
  const temporary = await mkdtemp(join(tmpdir(), 'creaone-stability-evidence-'));
  try {
    gh([
      'run', 'download', String(run.id),
      '--repo', repository, '--name', artifact.name, '--dir', temporary,
    ]);
    const manifest = JSON.parse(readFileSync(join(temporary, 'evidence.json'), 'utf8'));
    assert.equal(manifest.sourceSha, run.head_sha, '稳定性证据 source SHA 与所属运行不一致');
    assert.equal(Number(manifest.runId), Number(run.id), '稳定性证据 run ID 与所属运行不一致');
    assert.equal(manifest.workflow, '.github/workflows/ci.yml', '稳定性证据不是由 CreaOne CI 生成');
    assert.equal(artifact.name, stabilityEvidenceArtifactName(
      gate.platform, gate.arch, manifest.runId, manifest.runAttempt,
    ), '稳定性证据 artifact 名称与真实 run/attempt 不一致');
    verifyStabilityEvidenceManifest({
      manifest,
      platform: gate.platform,
      arch: gate.arch,
      environment,
      repository,
      directory: temporary,
      now,
    });
    return { manifest, artifact, directory: temporary };
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    return { error: error.message, artifact };
  }
}

function sourceArtifact(artifact) {
  assert.match(String(artifact?.id), /^[1-9]\d*$/u, '复用证据缺少真实 artifact ID');
  assert.ok(String(artifact?.name || '').trim(), '复用证据缺少真实 artifact 名称');
  return { id: Number(artifact.id), name: String(artifact.name) };
}

export function findStagedCandidate(candidates, selection, label, targetId = null) {
  const expected = sourceArtifact(selection.artifact);
  const matches = candidates.filter(candidate =>
    (candidate.directory || candidate.rootDirectory) && Number(candidate.artifact?.id) === expected.id
    && candidate.artifact?.name === expected.name
    && (targetId === null || Object.hasOwn(candidate.manifest.targets || {}, targetId)));
  assert.equal(matches.length, 1, `缺少唯一已选稳定性证据源：${label}`);
  const candidate = matches[0];
  assert.equal(Number(candidate.manifest.runId), Number(selection.runId),
    `复用证据 run ID 与选择不一致：${label}`);
  assert.equal(Number(candidate.manifest.runAttempt), Number(selection.runAttempt),
    `复用证据 attempt 与选择不一致：${label}`);
  assert.equal(candidate.manifest.sourceSha, selection.sourceSha,
    `复用证据 source SHA 与选择不一致：${label}`);
  return { candidate, artifact: expected };
}

export function stageReusedTargetEvidence({
  destinationRoot,
  gateId,
  targetId,
  candidate,
  artifact,
}) {
  const entry = candidate.manifest.targets?.[targetId];
  assert.ok(entry, `复用稳定性证据缺少目标：${gateId}/${targetId}`);
  const reference = sourceArtifact(artifact);
  const relative = `${gateId}/artifact-${reference.id}-${targetId}`;
  const destination = join(resolve(destinationRoot), relative);
  mkdirSync(destination, { recursive: true });
  for (const file of entry.files) {
    const candidateDir = candidate.directory || candidate.rootDirectory;
    const fallbackDir = candidate.rootDirectory || candidate.directory;
    assert.ok(candidateDir && existsSync(candidateDir), `缺少已暂存的来源证据目录：${gateId}/${targetId}`);
    const primary = join(candidateDir, file.path);
    const fallback = fallbackDir ? join(fallbackDir, file.path) : null;
    const source = existsSync(primary) ? primary : (fallback && existsSync(fallback) ? fallback : primary);
    cpSync(source, join(destination, file.path));
  }
  const manifest = {
    ...candidate.manifest,
    sourceArtifact: reference,
    targets: { [targetId]: entry },
  };
  writeFileSync(join(destination, 'evidence.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { directory: relative, manifest };
}

function fingerprintsForRevision(sha) {
  try {
    return computeStabilityTargetFingerprints({ revision: sha });
  } catch (error) {
    execFileSync('git', ['fetch', '--no-tags', '--depth=1', 'origin', sha], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    return computeStabilityTargetFingerprints({ revision: sha });
  }
}

function changedPathsForRevisions(sourceSha, releaseSha) {
  return execFileSync('git', [
    'diff', '--name-only', '--no-renames', sourceSha, releaseSha, '--',
  ], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).split(/\r?\n/u).map(path => path.trim()).filter(Boolean);
}

async function resolveOnline({ releaseSha, repository, nodeVersion, downloadDir, now = new Date() }) {
  if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
    throw new Error('解析发布证据需要 GH_TOKEN');
  }
  const fingerprints = computeReleaseFingerprints();
  const workflowRuns = [];
  const artifactCache = new Map();
  const oldestReusableRun = now.getTime() - 14 * 86_400_000;
  for (let page = 1; page <= 20; page += 1) {
    const payload = githubJson(
      `repos/${repository}/actions/workflows/ci.yml/runs?per_page=100&page=${page}`,
    );
    const pageRuns = payload.workflow_runs || [];
    workflowRuns.push(...pageRuns);
    const oldest = pageRuns.at(-1)?.created_at;
    if (pageRuns.length < 100 || (oldest && Date.parse(oldest) < oldestReusableRun)) break;
  }
  for (let page = 1; page <= 10; page += 1) {
    const payload = githubJson(
      `repos/${repository}/actions/workflows/release-validation.yml/runs?per_page=100&page=${page}`,
    );
    const pageRuns = payload.workflow_runs || [];
    workflowRuns.push(...pageRuns);
    const oldest = pageRuns.at(-1)?.created_at;
    if (pageRuns.length < 100 || (oldest && Date.parse(oldest) < oldestReusableRun)) break;
  }
  const failureBarriers = buildFailureBarriers({
    workflowRuns,
    releaseSha,
    currentFingerprints: fingerprints,
    fingerprintsForRevision,
    jobsForRun: runId => runJobs(repository, runId),
    now,
  });
  assertNoBlockingFailures(failureBarriers, { releaseSha });
  const attemptJobsCache = new Map();
  const candidatesByGate = {};
  const staged = {};
  const validationBundles = [];
  const stabilityReuseGuardCache = new Map();
  const stabilityReuseBlocked = (sourceSha, platform) => {
    const key = `${sourceSha}/${platform}`;
    if (!stabilityReuseGuardCache.has(key)) {
      stabilityReuseGuardCache.set(key, stabilityReuseBlockedTargets({
        sourceSha,
        releaseSha,
        platform,
        changedPathsForRevisions,
        fingerprintsForRevision,
        releaseFingerprints: fingerprints.stability,
      }));
    }
    return stabilityReuseGuardCache.get(key);
  };
  try {
    const validationArtifactItems = discoverValidationArtifacts(
      repository, workflowRuns, now, artifactCache,
    );
    for (const item of validationArtifactItems) {
      const temporary = await mkdtemp(join(tmpdir(), 'creaone-validation-source-'));
      try {
        gh([
          'run', 'download', String(item.run.id),
          '--repo', repository, '--name', item.artifact.name, '--dir', temporary,
        ]);
        const outer = JSON.parse(readFileSync(join(temporary, 'validation-manifest.json'), 'utf8'));
        assert.equal(outer.sha, item.run.head_sha, '验证包冻结 SHA 与来源 run 不一致');
        assert.equal(Number(outer.runId), Number(item.run.id), '验证包 run ID 与来源 run 不一致');
        await verifyValidationBundle({
          directory: temporary,
          version: outer.version,
          sha: outer.sha,
          repository,
          runId: item.run.id,
          now,
        });
        validationBundles.push({
          rootDirectory: temporary,
          run: item.run,
          artifact: { ...item.artifact, workflow_run: { id: item.run.id } },
          manifest: outer,
        });
      } catch (error) {
        rmSync(temporary, { recursive: true, force: true });
      }
    }
    for (const gate of releaseGates) {
      const environment = gateEnvironment(gate, nodeVersion);
      const candidates = [];
      if (gate.suite === 'full') {
        for (const item of discoverFullArtifacts({
          repository,
          workflowRuns,
          releaseSha,
          platform: gate.platform,
          arch: gate.arch,
          fingerprint: fingerprints.full,
          now,
          artifactCache,
        })) {
          const artifactWithRunId = { ...item.artifact, workflow_run: { id: item.run.id } };
          const loaded = await loadFullCandidate({
            repository,
            artifact: artifactWithRunId,
            run: item.run,
            gate,
            environment,
            fingerprint: fingerprints.full,
            now,
          });
          const failure = candidateFailureBlocks({
            runId: item.run.id,
            runAttempt: loaded.manifest?.runAttempt ?? item.run.run_attempt ?? 1,
            barriers: failureBarriers,
          });
          candidates.push(loaded.manifest
            ? {
              manifest: loaded.manifest,
              artifact: artifactWithRunId,
              directory: loaded.directory,
              blockedFull: failure.full,
            }
            : { error: loaded.error, artifact: artifactWithRunId });
        }
      } else {
        for (const item of discoverStabilityArtifacts(
          repository, workflowRuns, gate.platform, gate.arch, now, artifactCache,
        )) {
          const artifactWithRunId = { ...item.artifact, workflow_run: { id: item.run.id } };
          const loaded = await loadStabilityCandidate({
            repository,
            artifact: artifactWithRunId,
            run: item.run,
            gate,
            environment,
            now,
          });
          const failure = candidateFailureBlocks({
            runId: item.run.id,
            runAttempt: loaded.manifest?.runAttempt ?? item.run.run_attempt ?? 1,
            barriers: failureBarriers,
            platform: gate.platform,
            targetIds: stabilityTargets(gate.platform).map(target => target.id),
          });
          candidates.push(loaded.manifest
            ? {
              manifest: loaded.manifest,
              artifact: artifactWithRunId,
              directory: loaded.directory,
              blockedTargets: [...new Set([
                ...failure.targets,
                ...stabilityReuseBlocked(loaded.manifest.sourceSha, gate.platform),
              ])],
            }
            : { error: loaded.error, artifact: artifactWithRunId });
        }
        for (const bundle of validationBundles) {
          const extracted = extractValidationTargetCandidates({
            bundleDirectory: bundle.rootDirectory,
            bundleManifest: bundle.manifest,
            bundleRunId: bundle.run.id,
            bundleArtifact: { ...bundle.artifact, workflow_run: { id: bundle.run.id } },
            gate,
            environment,
            repository,
            now,
            jobsForRun: (sourceRunId, sourceAttempt) =>
              runJobsAtAttempt(repository, sourceRunId, sourceAttempt, attemptJobsCache),
            isBlocked: sourceSha => stabilityReuseBlocked(sourceSha, gate.platform),
            barriers: failureBarriers,
          });
          candidates.push(...extracted);
        }
      }
      candidatesByGate[gate.id] = candidates.filter(item => item.manifest);
      staged[gate.id] = candidates;
    }
    const plan = buildEvidencePlan({
      releaseSha,
      repository,
      nodeVersion,
      fingerprints,
      candidatesByGate,
      now,
    });
    for (const gate of releaseGates) {
      const planned = plan.gates[gate.id];
      const destinationRoot = join(resolve(downloadDir), gate.id);
      rmSync(destinationRoot, { recursive: true, force: true });
      if (gate.suite === 'full') {
        if (!planned.selection) continue;
        const { candidate, artifact } = findStagedCandidate(
          staged[gate.id], planned.selection, gate.id,
        );
        mkdirSync(destinationRoot, { recursive: true });
        cpSync(candidate.directory, destinationRoot, { recursive: true });
        const manifestPath = join(destinationRoot, 'evidence.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        writeFileSync(manifestPath, JSON.stringify({
          ...manifest,
          sourceArtifact: artifact,
        }, null, 2) + '\n');
        planned.directory = gate.id;
        continue;
      }
      if (planned.action === 'reuse') planned.directory = gate.id;
      for (const target of Object.values(planned.targets)) {
        if (target.action !== 'reuse') continue;
        const { candidate, artifact } = findStagedCandidate(
          staged[gate.id], target.selection, `${gate.id}/${target.id}`, target.id,
        );
        const stagedTarget = stageReusedTargetEvidence({
          destinationRoot: downloadDir,
          gateId: gate.id,
          targetId: target.id,
          candidate,
          artifact,
        });
        target.directory = stagedTarget.directory;
      }
    }
    return plan;
  } finally {
    for (const bundle of validationBundles) {
      rmSync(bundle.rootDirectory, { recursive: true, force: true });
    }
    for (const gate of releaseGates) {
      for (const candidate of staged[gate.id] || []) {
        if (candidate.directory) rmSync(candidate.directory, { recursive: true, force: true });
      }
    }
  }
}

function options(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

async function main() {
  const values = options(process.argv.slice(2));
  const repository = values.repository || process.env.GITHUB_REPOSITORY;
  const plan = await resolveOnline({
    releaseSha: values.sha,
    repository,
    nodeVersion: values['node-version'],
    downloadDir: values['download-dir'] || 'reusable-evidence',
  });
  await mkdir(dirname(resolve(values.output)), { recursive: true });
  await writeFile(resolve(values.output), JSON.stringify(plan, null, 2) + '\n');
  if (process.env.GITHUB_OUTPUT) {
    const outputs = {};
    for (const gate of releaseGates) {
      outputs[`run_${gate.id}`] = String(plan.gates[gate.id].action === 'run');
    }
    for (const [gateId, platform] of [['winStability', 'win32'], ['macStability', 'darwin']]) {
      const targets = Object.values(plan.gates[gateId].targets)
        .filter(target => target.action === 'run')
        .map(target => target.id);
      outputs[`stability_targets_${platform}`] = JSON.stringify(targets);
    }
    const platforms = [];
    if (plan.gates.winFull.action === 'run' || plan.gates.winStability.action === 'run') {
      platforms.push('win32-x64');
    }
    if (plan.gates.macFull.action === 'run' || plan.gates.macStability.action === 'run') {
      platforms.push('darwin-arm64');
    }
    outputs.platforms = JSON.stringify(platforms);
    outputs.needs_platform = String(platforms.length > 0);
    appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}\n`).join(''));
  }
  console.log(JSON.stringify(Object.fromEntries(releaseGates.map(gate => [
    gate.id, plan.gates[gate.id].action,
  ]))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
