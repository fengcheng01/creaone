import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { planCi } from '../scripts/ci-plan.mjs';
import { computeStabilityFingerprint } from '../scripts/stability-fingerprint.mjs';
import {
  EVIDENCE_SCHEMA_VERSION,
  selectReusableEvidence,
  verifyEvidenceManifest,
} from '../scripts/evidence-ledger.mjs';
import { buildEvidencePlan } from '../scripts/resolve-release-evidence.mjs';
import { selectReusableRun } from '../scripts/release-auto.mjs';
import { finalizeValidationEvidence } from '../scripts/finalize-validation-evidence.mjs';
import { verifyValidationManifest } from '../scripts/verify-release-validation.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const REPOSITORY = 'fengcheng01/creaone';
const NOW = new Date('2026-12-24T00:00:00Z');
const ENVIRONMENT = {
  platform: 'win32',
  arch: 'x64',
  nodeVersion: '24.14.0',
  runnerImage: 'windows-2025',
};
const FINGERPRINT = { algorithm: 'sha256', scopeVersion: 1, value: '1'.repeat(64) };
const FINGERPRINT_CHANGED = { ...FINGERPRINT, value: '2'.repeat(64) };

test('稳定性指纹在仓库子目录内执行仍覆盖完整仓库路径', () => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-fingerprint-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'qa-tmp', 'ci-evidence', 'linux-x64-full'), { recursive: true });
    writeFileSync(join(dir, 'src', 'lifecycle.ts'), 'export const value = 1;\n');
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'ci@example.invalid'], { cwd: dir });
    execFileSync('git', ['config', 'user.name', 'CI'], { cwd: dir });
    execFileSync('git', ['add', 'src/lifecycle.ts'], { cwd: dir });
    execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: dir });
    const root = computeStabilityFingerprint({ cwd: dir });
    const nested = computeStabilityFingerprint({
      cwd: join(dir, 'qa-tmp', 'ci-evidence', 'linux-x64-full'),
    });
    assert.equal(nested.value, root.value);
    assert.deepEqual(nested.files.map(file => file.path), ['src/lifecycle.ts']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function evidence({
  sourceSha = SHA_A,
  suite = 'stability',
  platform = 'win32',
  arch = 'x64',
  environment = ENVIRONMENT,
  fingerprint = FINGERPRINT,
  expiresAt = '2027-01-01T00:00:00Z',
  runId = 100,
} = {}) {
  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    kind: 'creaone-ci-evidence',
    status: 'passed',
    suite,
    platform,
    arch,
    sourceSha,
    repository: REPOSITORY,
    workflow: '.github/workflows/ci.yml',
    runId,
    runAttempt: 1,
    jobKey: 'platform',
    jobName: 'platform',
    environment,
    fingerprint,
    files: [{ path: 'report.json', size: 2, sha256: '3'.repeat(64) }],
    createdAt: '2026-12-23T00:00:00Z',
    expiresAt,
  };
}

test('同 SHA 证据直接复用，过期或来源不同立即拒绝', () => {
  const same = selectReusableEvidence({
    releaseSha: SHA_A,
    suite: 'stability',
    platform: 'win32',
    arch: 'x64',
    environment: ENVIRONMENT,
    fingerprint: FINGERPRINT,
    candidates: [evidence()],
    repository: REPOSITORY,
    now: NOW,
  });
  assert.equal(same.selected.basis, 'same-sha');
  assert.equal(same.selected.sourceSha, SHA_A);
  assert.equal(same.selected.releaseSha, SHA_A);

  const expired = selectReusableEvidence({
    releaseSha: SHA_A,
    suite: 'stability',
    platform: 'win32',
    arch: 'x64',
    environment: ENVIRONMENT,
    fingerprint: FINGERPRINT,
    candidates: [evidence({ expiresAt: '2026-12-23T23:59:59Z' })],
    repository: REPOSITORY,
    now: NOW,
  });
  assert.equal(expired.selected, null);
  assert.match(expired.rejected[0].reason, /已过期/u);
});

test('无关变更跨 SHA 复用稳定性，相关源码、环境或非稳定性证据不接受', () => {
  const unrelated = selectReusableEvidence({
    releaseSha: SHA_B,
    suite: 'stability',
    platform: 'win32',
    arch: 'x64',
    environment: ENVIRONMENT,
    fingerprint: FINGERPRINT,
    candidates: [evidence({ sourceSha: SHA_A })],
    repository: REPOSITORY,
    now: NOW,
  });
  assert.equal(unrelated.selected.basis, 'content-fingerprint');
  assert.equal(unrelated.selected.sourceSha, SHA_A);
  assert.equal(unrelated.selected.releaseSha, SHA_B);

  for (const candidate of [
    evidence({ sourceSha: SHA_A, fingerprint: FINGERPRINT_CHANGED }),
    evidence({ sourceSha: SHA_A, environment: { ...ENVIRONMENT, nodeVersion: '24.15.0' } }),
    evidence({ sourceSha: SHA_A, suite: 'full' }),
  ]) {
    const result = selectReusableEvidence({
      releaseSha: SHA_B,
      suite: 'stability',
      platform: 'win32',
      arch: 'x64',
      environment: ENVIRONMENT,
      fingerprint: FINGERPRINT,
      candidates: [candidate],
      repository: REPOSITORY,
      now: NOW,
    });
    assert.equal(result.selected, null);
  }
});

test('高风险代码触发稳定性，普通 UI、文档与非稳定性专项不重复触发', () => {
  const docs = planCi(['docs/RELEASE-PROCESS.md']);
  assert.equal(docs.stability, false);
  const rendererUi = planCi(['renderer/src/components/Settings.tsx']);
  assert.equal(rendererUi.full, true);
  assert.equal(rendererUi.stability, false);
  assert.equal(planCi(['assets/builtin/plugins/ui-design-craft/SKILL.md']).stability, false);
  assert.equal(planCi(['test/fastsh-acceleration.test.mjs']).stability, false);
  assert.equal(planCi(['src/storage/database-writer.ts']).stability, true);
  assert.equal(planCi(['src/runtime/orchestrator.ts']).stability, true);
  assert.equal(planCi(['src/platform/process.ts']).stability, true);
  assert.equal(planCi(['electron/window-restore.ts']).stability, true);
});

test('1.3.9 的 fastsh 与 UI Skill 变更在合并 CI 计划中落到 Windows 专项', () => {
  const fastsh = planCi(['src/runtime/fastsh.ts']);
  assert.equal(fastsh.platform, true);
  assert.ok(fastsh.platformTests.includes('test/fastsh-acceleration.test.mjs'));
  const ui = planCi(['assets/builtin/plugins/ui-design-craft/SKILL.md']);
  assert.equal(ui.platform, true);
  assert.ok(ui.platformTests.includes('test/ui-design-skill.test.mjs'));
  assert.ok(ui.platformTests.includes('test/windows-stability.test.mjs'));
});

test('证据文件被篡改或缺失时拒绝，即使 JSON 清单仍声称通过', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-evidence-test-'));
  try {
    const content = 'passed\n';
    writeFileSync(join(directory, 'report.json'), content);
    const manifest = evidence();
    manifest.files = [{
      path: 'report.json',
      size: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    }];
    await verifyEvidenceManifest({
      manifest,
      suite: 'stability',
      platform: 'win32',
      arch: 'x64',
      environment: ENVIRONMENT,
      fingerprint: FINGERPRINT,
      repository: REPOSITORY,
      directory,
      now: NOW,
    });
    writeFileSync(join(directory, 'report.json'), 'tampered\n');
    await assert.rejects(() => verifyEvidenceManifest({
      manifest,
      suite: 'stability',
      platform: 'win32',
      arch: 'x64',
      environment: ENVIRONMENT,
      fingerprint: FINGERPRINT,
      repository: REPOSITORY,
      directory,
      now: NOW,
    }), /被篡改/u);
    rmSync(join(directory, 'report.json'));
    await assert.rejects(() => verifyEvidenceManifest({
      manifest,
      suite: 'stability',
      platform: 'win32',
      arch: 'x64',
      environment: ENVIRONMENT,
      fingerprint: FINGERPRINT,
      repository: REPOSITORY,
      directory,
      now: NOW,
    }), /ENOENT/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('单平台缺失只补跑该平台，其他平台证据复用且来源 SHA 保留', () => {
  const windows = evidence({ sourceSha: SHA_A, runId: 101 });
  const plan = buildEvidencePlan({
    releaseSha: SHA_B,
    repository: REPOSITORY,
    nodeVersion: '24.14.0',
    fingerprint: FINGERPRINT,
    candidatesByGate: {
      winStability: [{ manifest: windows, artifact: { id: 1 } }],
    },
    now: NOW,
  });
  assert.equal(plan.gates.winStability.action, 'reuse');
  assert.equal(plan.gates.winStability.selection.sourceSha, SHA_A);
  assert.equal(plan.gates.macStability.action, 'run');
});

test('同 SHA 已完成候选可复用，过期产物不当作候选', () => {
  const runs = [{
    databaseId: 200,
    headSha: SHA_A,
    status: 'completed',
    conclusion: 'success',
  }];
  const artifactName = 'creaone-candidate-1.3.9-' + SHA_A;
  const selected = selectReusableRun(runs, {
    sha: SHA_A,
    artifactName,
    artifacts: {
      artifacts: [{
        name: artifactName,
        expired: false,
        expires_at: '2027-01-01T00:00:00Z',
        size_in_bytes: 10,
      }],
    },
    now: NOW,
  });
  assert.equal(selected.databaseId, 200);
  assert.equal(selectReusableRun(runs, {
    sha: SHA_A,
    artifactName,
    artifacts: {
      artifacts: [{
        name: artifactName,
        expired: true,
        expires_at: '2027-01-01T00:00:00Z',
        size_in_bytes: 10,
      }],
    },
    now: NOW,
  }), null);
});

test('同版本自动发布串行化，防止两个 SHA 并发抢占正式发布', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/release-auto.yml', import.meta.url), 'utf8',
  );
  assert.match(workflow, /group: release-auto-\$\{\{ inputs\.version \}\}/u);
  assert.doesNotMatch(workflow, /group: release-auto-.*inputs\.sha/u);
  assert.match(workflow, /cancel-in-progress: false/u);
});

test('非生产演练只用一次性密钥、临时 Draft 且不读取正式发布 secret', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/pipeline-rehearsal.yml', import.meta.url), 'utf8',
  );
  assert.doesNotMatch(workflow, /\$\{\{\s*secrets\./u);
  assert.match(workflow, /openssl genpkey -algorithm ED25519/u);
  assert.match(workflow, /pipeline-rehearsal-\$\{GITHUB_RUN_ID\}/u);
  assert.match(workflow, /-F draft=true/u);
  assert.match(workflow, /gh api -X DELETE.*releases/u);
  assert.match(workflow, /gh api -X DELETE.*git\/refs\/tags/u);
  assert.doesNotMatch(workflow, /releases\/latest|refs\/tags\/v\$|tag="v\$/u);
});

test('验证汇总保留复用来源 SHA，并生成可再次校验的 schema 2 清单', async () => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-finalize-evidence-'));
  const newRoot = join(root, 'new');
  const reusedRoot = join(root, 'reused');
  const output = join(root, 'output');
  const gateDefinitions = buildEvidencePlan({
    releaseSha: SHA_B,
    repository: REPOSITORY,
    nodeVersion: '24.14.0',
    fingerprint: FINGERPRINT,
    candidatesByGate: {},
    now: NOW,
  }).gates;
  const writeGate = (base, id, sourceSha) => {
    const definition = gateDefinitions[id];
    const directory = join(base, id);
    mkdirSync(directory, { recursive: true });
    const report = `${id}-report.json`;
    const content = JSON.stringify({ gate: id, passed: true });
    writeFileSync(join(directory, report), content);
    const manifest = evidence({
      sourceSha,
      suite: definition.suite,
      platform: definition.platform,
      arch: definition.arch,
      environment: definition.environment,
      fingerprint: FINGERPRINT,
      runId: sourceSha === SHA_B ? 500 : 400,
    });
    manifest.gateId = id;
    manifest.files = [{
      path: report,
      size: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    }];
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify(manifest));
    writeFileSync(join(directory, report), content);
    return manifest;
  };
  try {
    for (const id of Object.keys(gateDefinitions)) {
      if (id === 'winStability') continue;
      writeGate(newRoot, id, SHA_B);
    }
    const reusedManifest = writeGate(reusedRoot, 'winStability', SHA_A);
    const plan = buildEvidencePlan({
      releaseSha: SHA_B,
      repository: REPOSITORY,
      nodeVersion: '24.14.0',
      fingerprint: FINGERPRINT,
      candidatesByGate: {
        winStability: [{ manifest: reusedManifest, artifact: { id: 9 } }],
      },
      now: NOW,
    });
    const manifest = await finalizeValidationEvidence({
      plan,
      newRoot,
      reusedRoot,
      output,
      attemptAudit: { ok: true, violations: [] },
      version: '1.3.10',
      sha: SHA_B,
      repository: REPOSITORY,
      runId: 900,
      runAttempt: 1,
      now: NOW,
    });
    const reused = manifest.gates.find(gate => gate.id === 'winStability');
    assert.equal(reused.sourceSha, SHA_A);
    assert.equal(reused.releaseSha, SHA_B);
    assert.equal(reused.basis, 'content-fingerprint');
    assert.equal(verifyValidationManifest({
      manifest,
      version: '1.3.10',
      sha: SHA_B,
      repository: REPOSITORY,
      runId: 900,
    }).schemaVersion, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
