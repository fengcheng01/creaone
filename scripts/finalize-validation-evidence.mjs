import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  verifyEvidenceManifest,
  verifyStabilityEvidenceManifest,
} from './evidence-ledger.mjs';
import { releaseGates } from './resolve-release-evidence.mjs';
import { stabilityTargets } from './stability-evidence.mjs';

function options(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function collectManifests(root) {
  const results = [];
  if (!existsSync(root)) return results;
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile() && entry.name === 'evidence.json') {
        results.push({ directory, path, manifest: JSON.parse(readFileSync(path, 'utf8')) });
      }
    }
  };
  visit(root);
  return results;
}

function sameTargetBinding(target, planned) {
  return target && target.id === planned.id && target.file === planned.file
    && target.pattern === planned.pattern
    && target.fingerprint?.value === planned.fingerprint?.value
    && target.fingerprint?.scopeVersion === planned.fingerprint?.scopeVersion
    && target.fingerprint?.algorithm === 'sha256';
}

function selectedArtifactBinding(manifest, selection, label) {
  assert.ok(selection?.artifact?.id && selection?.artifact?.name,
    `复用证据缺少真实 artifact 身份：${label}`);
  assert.equal(Number(manifest.sourceArtifact?.id), Number(selection.artifact.id),
    `复用证据 artifact ID 不一致：${label}`);
  assert.equal(manifest.sourceArtifact?.name, selection.artifact.name,
    `复用证据 artifact 名称不一致：${label}`);
}

function jobMatchesManifest(job, manifest) {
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

function resolveManifestJobId({ manifest, jobsForRun, label }) {
  if (typeof jobsForRun === 'function') {
    const jobs = jobsForRun(manifest.runId, manifest.runAttempt);
    return selectEvidenceJobId({ manifest, jobs, label });
  }
  assert.match(String(manifest.jobId ?? ''), /^[1-9]\d*$/u,
    `验证证据缺少真实作业 ID：${label}`);
  return Number(manifest.jobId);
}

export async function finalizeValidationEvidence({
  plan,
  newRoot,
  reusedRoot,
  output,
  attemptAudit,
  version,
  sha,
  repository,
  runId,
  runAttempt,
  jobsForRun = null,
  now = new Date(),
}) {
  assert.equal(plan.releaseSha, sha, '证据计划的 release SHA 与冻结 SHA 不一致');
  assert.equal(plan.repository, repository, '证据计划的仓库不一致');
  assert.equal(attemptAudit?.ok, true, '验证 run 包含无故重跑成功作业的记录');
  assert.deepEqual(attemptAudit.violations || [], [], '验证 run 包含无故重跑成功作业的记录');
  const reusedManifests = collectManifests(reusedRoot);
  const freshManifests = collectManifests(newRoot);
  const gates = [];
  const files = [];
  const seenFiles = new Set();

  const recordFiles = (gateId, targetId, directory, records) => {
    for (const file of records) {
      assert.equal(seenFiles.has(file.path), false, `验证证据文件冲突：${file.path}`);
      seenFiles.add(file.path);
      const source = join(directory, file.path);
      const destination = join(output, file.path);
      mkdirSync(join(destination, '..'), { recursive: true });
      cpSync(source, destination);
      files.push({
        gateId,
        ...(targetId ? { targetId } : {}),
        path: file.path,
        size: file.size,
        sha256: file.sha256,
      });
    }
  };

  const recordSourceManifest = (gateId, targetId, path, expectedSha256) => {
    const name = `validation-evidence-${gateId}-${targetId || 'full'}.json`;
    assert.equal(seenFiles.has(name), false, `验证证据清单文件冲突：${name}`);
    seenFiles.add(name);
    const content = readFileSync(path);
    const digest = createHash('sha256').update(content).digest('hex');
    assert.equal(digest, expectedSha256, `验证证据清单摘要不一致：${gateId}/${targetId || 'full'}`);
    const destination = join(output, name);
    mkdirSync(join(destination, '..'), { recursive: true });
    cpSync(path, destination);
    files.push({
      gateId,
      ...(targetId ? { targetId } : {}),
      path: name,
      size: content.length,
      sha256: digest,
    });
  };

  for (const definition of releaseGates) {
    const planned = plan.gates?.[definition.id];
    assert.ok(planned, `证据计划缺少门禁：${definition.id}`);
    assert.equal(planned.platform, definition.platform, `证据计划平台不一致：${definition.id}`);
    assert.equal(planned.arch, definition.arch, `证据计划架构不一致：${definition.id}`);
    assert.equal(planned.suite, definition.suite, `证据计划套件不一致：${definition.id}`);
    assert.equal(planned.environment?.platform, definition.platform,
      `证据计划环境平台不一致：${definition.id}`);
    assert.equal(planned.environment?.arch, definition.arch,
      `证据计划环境架构不一致：${definition.id}`);
    assert.equal(planned.environment?.runnerImage, definition.runnerImage,
      `证据计划 Runner 镜像不一致：${definition.id}`);
    assert.ok(planned.environment?.nodeVersion, `证据计划缺少 Node 版本：${definition.id}`);

    if (definition.suite === 'full') {
      assert.deepEqual(planned.fingerprint, plan.fingerprints?.full,
        `证据计划全量指纹不一致：${definition.id}`);
      const candidates = planned.action === 'reuse' ? reusedManifests : freshManifests;
      const found = candidates.find(item =>
        item.manifest.suite === 'full'
        && item.manifest.platform === definition.platform
        && item.manifest.arch === definition.arch
        && (!item.manifest.gateId || item.manifest.gateId === definition.id)
        && (planned.action === 'reuse'
          ? item.manifest.sourceSha === planned.selection?.sourceSha
            && item.manifest.runId === planned.selection?.runId
            && item.manifest.runAttempt === planned.selection?.runAttempt
            && Number(item.manifest.sourceArtifact?.id) === Number(planned.selection?.artifact?.id)
            && item.manifest.sourceArtifact?.name === planned.selection?.artifact?.name
          : item.manifest.sourceSha === sha
            && item.manifest.workflow === '.github/workflows/release-validation.yml'));
      assert.ok(found, `缺少验证证据：${definition.id}`);
      const { manifest, directory, path } = found;
      verifyEvidenceManifest({
        manifest,
        suite: 'full',
        platform: definition.platform,
        arch: definition.arch,
        environment: planned.environment,
        fingerprint: planned.fingerprint,
        repository,
        directory,
        now,
      });
      if (planned.action === 'reuse') {
        const selection = planned.selection;
        assert.ok(selection, `复用证据缺少选择记录：${definition.id}`);
        selectedArtifactBinding(manifest, selection, definition.id);
        assert.equal(selection.manifest?.sourceSha, manifest.sourceSha,
          `复用证据 source SHA 与计划不一致：${definition.id}`);
        assert.equal(selection.manifest?.runId, manifest.runId,
          `复用证据 run ID 与计划不一致：${definition.id}`);
        assert.equal(selection.basis === 'same-sha', manifest.sourceSha === sha,
          `复用证据来源类型与 SHA 不一致：${definition.id}`);
      } else {
        assert.equal(manifest.sourceSha, sha, `新证据不是由冻结 SHA 执行：${definition.id}`);
      }
      const jobId = resolveManifestJobId({ manifest, jobsForRun, label: definition.id });
      recordFiles(definition.id, null, directory, manifest.files);
      recordSourceManifest(definition.id, null, path, sha256(path));
      gates.push({
        id: definition.id,
        suite: definition.suite,
        platform: definition.platform,
        arch: definition.arch,
        status: 'passed',
        sourceSha: manifest.sourceSha,
        releaseSha: sha,
        basis: manifest.sourceSha === sha ? 'same-sha' : 'content-fingerprint',
        fingerprint: manifest.fingerprint,
        environment: manifest.environment,
        workflow: manifest.workflow,
        runId: manifest.runId,
        runAttempt: manifest.runAttempt,
        jobKey: manifest.jobKey,
        jobId,
        evidenceSha256: sha256(path),
      });
      continue;
    }

    const targetRecords = [];
    for (const target of stabilityTargets(definition.platform)) {
      const plannedTarget = planned.targets?.[target.id];
      assert.ok(plannedTarget, `证据计划缺少稳定性目标：${definition.id}/${target.id}`);
      assert.deepEqual(plannedTarget.fingerprint, plan.fingerprints?.stability?.[definition.platform]?.[target.id],
        `证据计划稳定性目标指纹不一致：${definition.id}/${target.id}`);
      const expected = {
        file: target.file,
        pattern: target.pattern,
        fingerprint: plannedTarget.fingerprint,
      };
      const candidates = plannedTarget.action === 'reuse' ? reusedManifests : freshManifests;
      const found = candidates.find(item =>
        item.manifest.suite === 'stability'
        && item.manifest.platform === definition.platform
        && item.manifest.arch === definition.arch
        && (plannedTarget.action === 'reuse'
          ? item.manifest.sourceSha === plannedTarget.selection?.sourceSha
            && item.manifest.runId === plannedTarget.selection?.runId
            && item.manifest.runAttempt === plannedTarget.selection?.runAttempt
            && Number(item.manifest.sourceArtifact?.id)
              === Number(plannedTarget.selection?.artifact?.id)
            && item.manifest.sourceArtifact?.name
              === plannedTarget.selection?.artifact?.name
          : item.manifest.sourceSha === sha
            && item.manifest.workflow === '.github/workflows/release-validation.yml')
        && sameTargetBinding(item.manifest.targets?.[target.id], {
          ...plannedTarget, ...expected,
        }));
      assert.ok(found, `缺少稳定性目标证据：${definition.id}/${target.id}`);
      const { manifest, directory, path } = found;
      verifyStabilityEvidenceManifest({
        manifest,
        platform: definition.platform,
        arch: definition.arch,
        environment: planned.environment,
        repository,
        directory,
        now,
        expectedTargets: { [target.id]: expected },
      });
      const entry = manifest.targets[target.id];
      if (plannedTarget.action === 'reuse') {
        const selection = plannedTarget.selection;
        assert.ok(selection, `复用稳定性证据缺少选择记录：${definition.id}/${target.id}`);
        selectedArtifactBinding(manifest, selection, `${definition.id}/${target.id}`);
        assert.equal(selection.target?.fingerprint?.value, expected.fingerprint?.value,
          `复用稳定性证据指纹与计划不一致：${definition.id}/${target.id}`);
        assert.equal(selection.basis === 'same-sha', manifest.sourceSha === sha,
          `复用稳定性证据来源类型与 SHA 不一致：${definition.id}/${target.id}`);
      } else {
        assert.equal(manifest.sourceSha, sha,
          `新稳定性证据不是由冻结 SHA 执行：${definition.id}/${target.id}`);
      }
      const jobId = resolveManifestJobId({
        manifest,
        jobsForRun,
        label: `${definition.id}/${target.id}`,
      });
      recordFiles(definition.id, target.id, directory, entry.files);
      recordSourceManifest(definition.id, target.id, path, sha256(path));
      targetRecords.push({
        id: target.id,
        file: target.file,
        pattern: target.pattern,
        status: 'passed',
        sourceSha: manifest.sourceSha,
        releaseSha: sha,
        basis: manifest.sourceSha === sha ? 'same-sha' : 'content-fingerprint',
        fingerprint: entry.fingerprint,
        environment: manifest.environment,
        workflow: manifest.workflow,
        runId: manifest.runId,
        runAttempt: manifest.runAttempt,
        jobKey: manifest.jobKey,
        jobId,
        evidenceSha256: sha256(path),
      });
    }
    gates.push({
      id: definition.id,
      suite: definition.suite,
      platform: definition.platform,
      arch: definition.arch,
      status: 'passed',
      releaseSha: sha,
      environment: planned.environment,
      targets: targetRecords,
    });
  }
  gates.sort((left, right) => left.id.localeCompare(right.id));
  files.sort((left, right) => left.path.localeCompare(right.path));
  const requiredJobs = [];
  for (const gate of gates) {
    if (gate.targets) {
      for (const target of gate.targets) {
        assert.match(String(target.jobId ?? ''), /^[1-9]\d*$/u,
          `稳定性目标缺少真实作业 ID：${gate.id}/${target.id}`);
        requiredJobs.push({
          name: `${gate.id}:${target.id}`,
          id: Number(target.jobId),
          attempt: target.runAttempt,
          status: 'completed',
          conclusion: 'success',
        });
      }
    } else {
      assert.match(String(gate.jobId ?? ''), /^[1-9]\d*$/u,
        `验证门禁缺少真实作业 ID：${gate.id}`);
      requiredJobs.push({
        name: gate.id,
        id: Number(gate.jobId),
        attempt: gate.runAttempt,
        status: 'completed',
        conclusion: 'success',
      });
    }
  }
  const manifest = {
    schemaVersion: 2,
    kind: 'creaone-release-validation',
    status: 'passed',
    version,
    sha,
    repository,
    runId: Number(runId),
    runAttempt: Number(runAttempt),
    createdAt: now.toISOString(),
    fingerprint: plan.fingerprints.full,
    fingerprints: plan.fingerprints,
    gates,
    requiredJobs,
    files,
    timing: {
      workflow: 'release-validation',
      attemptAudit,
    },
  };
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, 'validation-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

function githubJobsForRun(repository) {
  assert.match(String(repository), /^[^/\s]+\/[^/\s]+$/u, '验证证据仓库格式无效');
  const cache = new Map();
  return (runId, attempt) => {
    assert.match(String(runId), /^[1-9]\d*$/u, '证据来源 run ID 无效');
    assert.match(String(attempt), /^[1-9]\d*$/u, '证据来源 run attempt 无效');
    const key = `${runId}/${attempt}`;
    if (cache.has(key)) return cache.get(key);
    const jobs = [];
    for (let page = 1; page <= 30; page += 1) {
      let output;
      try {
        output = execFileSync('gh', [
          'api',
          `repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
        ], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 32 * 1024 * 1024,
        });
      } catch (error) {
        const detail = String(error?.stderr || error?.message || error).trim();
        throw new Error(
          `无法读取验证证据来源作业（${repository} run ${runId} attempt ${attempt}）：${detail}`,
        );
      }
      const payload = JSON.parse(output || '{}');
      const pageJobs = payload.jobs || [];
      jobs.push(...pageJobs);
      const total = Number(payload.total_count);
      if (pageJobs.length < 100 || (Number.isFinite(total) && jobs.length >= total)) break;
    }
    cache.set(key, jobs);
    return jobs;
  };
}

async function main() {
  const values = options(process.argv.slice(2));
  const repository = values.repository || process.env.GITHUB_REPOSITORY;
  const manifest = await finalizeValidationEvidence({
    plan: JSON.parse(readFileSync(values.plan, 'utf8')),
    newRoot: resolve(values['new-root']),
    reusedRoot: resolve(values['reused-root']),
    output: resolve(values.output),
    attemptAudit: JSON.parse(readFileSync(values['attempt-audit'], 'utf8')),
    version: values.version,
    sha: values.sha,
    repository,
    runId: values['run-id'],
    runAttempt: values['run-attempt'],
    jobsForRun: githubJobsForRun(repository),
  });
  console.log(JSON.stringify({
    ok: true,
    gates: manifest.gates.length,
    files: manifest.files.length,
    sha: manifest.sha,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
