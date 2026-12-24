import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyEvidenceManifest } from './evidence-ledger.mjs';
import { releaseGates } from './resolve-release-evidence.mjs';

function options(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

function findEvidence(root, gateId) {
  const direct = join(root, gateId, 'evidence.json');
  if (existsSync(direct)) return direct;
  const candidates = [];
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name === 'evidence.json'
        && readFileSync(path, 'utf8').includes(`"gateId": "${gateId}"`)) {
        candidates.push(path);
      }
    }
  };
  if (existsSync(root)) visit(root);
  assert.equal(candidates.length, 1, `缺少或重复的验证证据：${gateId}`);
  return candidates[0];
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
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
  now = new Date(),
}) {
  assert.equal(plan.releaseSha, sha, '证据计划的 release SHA 与冻结 SHA 不一致');
  assert.equal(plan.repository, repository, '证据计划的仓库不一致');
  assert.equal(attemptAudit?.ok, true, '验证 run 包含无故重跑成功作业的记录');
  assert.deepEqual(attemptAudit.violations || [], [], '验证 run 包含无故重跑成功作业的记录');
  const gates = [];
  const files = [];
  const seenFiles = new Set();
  for (const definition of releaseGates) {
    const planned = plan.gates?.[definition.id];
    assert.ok(planned, `证据计划缺少门禁：${definition.id}`);
    const root = planned.action === 'reuse' ? reusedRoot : newRoot;
    const evidencePath = findEvidence(root, definition.id);
    const manifest = JSON.parse(readFileSync(evidencePath, 'utf8'));
    assert.equal(manifest.gateId, definition.id, `证据 gateId 不一致：${definition.id}`);
    await verifyEvidenceManifest({
      manifest,
      suite: definition.suite,
      platform: definition.platform,
      arch: definition.arch,
      environment: planned.environment,
      fingerprint: plan.fingerprint,
      repository,
      directory: join(evidencePath, '..'),
      now,
    });
    if (planned.action === 'reuse') {
      assert.equal(planned.selection?.manifest?.sourceSha, manifest.sourceSha,
        `复用证据 source SHA 与计划不一致：${definition.id}`);
      assert.equal(planned.selection?.basis === 'same-sha', manifest.sourceSha === sha,
        `复用证据来源类型与 SHA 不一致：${definition.id}`);
    } else {
      assert.equal(manifest.sourceSha, sha, `新证据不是由冻结 SHA 执行：${definition.id}`);
    }
    const sourceDirectory = join(evidencePath, '..');
    for (const file of manifest.files) {
      assert.equal(seenFiles.has(file.path), false, `验证证据文件冲突：${file.path}`);
      seenFiles.add(file.path);
      const source = join(sourceDirectory, file.path);
      const destination = join(output, file.path);
      mkdirSync(join(destination, '..'), { recursive: true });
      cpSync(source, destination);
      files.push({
        gateId: definition.id,
        path: file.path,
        size: file.size,
        sha256: file.sha256,
      });
    }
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
      jobId: manifest.jobId,
      evidenceSha256: sha256(evidencePath),
    });
  }
  gates.sort((left, right) => left.id.localeCompare(right.id));
  files.sort((left, right) => left.path.localeCompare(right.path));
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
    fingerprint: plan.fingerprint,
    gates,
    requiredJobs: gates.map(gate => ({
      name: gate.id,
      id: gate.jobId || `source-${gate.runId}`,
      attempt: gate.runAttempt,
      status: 'completed',
      conclusion: 'success',
    })),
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

async function main() {
  const values = options(process.argv.slice(2));
  const manifest = await finalizeValidationEvidence({
    plan: JSON.parse(readFileSync(values.plan, 'utf8')),
    newRoot: resolve(values['new-root']),
    reusedRoot: resolve(values['reused-root']),
    output: resolve(values.output),
    attemptAudit: JSON.parse(readFileSync(values['attempt-audit'], 'utf8')),
    version: values.version,
    sha: values.sha,
    repository: values.repository || process.env.GITHUB_REPOSITORY,
    runId: values['run-id'],
    runAttempt: values['run-attempt'],
  });
  console.log(JSON.stringify({
    ok: true,
    gates: manifest.gates.length,
    files: manifest.files.length,
    sha: manifest.sha,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
