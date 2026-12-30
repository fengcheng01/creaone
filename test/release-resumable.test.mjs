import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse } from 'yaml';
import { canonicalUpdateManifestPayload } from '../common/update-signature.ts';
import { buildCandidateReport } from '../scripts/build-candidate-report.mjs';
import { allStabilityTargets, planCi } from '../scripts/ci-plan.mjs';
import { selectReusableStabilityTargets } from '../scripts/evidence-ledger.mjs';
import { finalizeValidationEvidence } from '../scripts/finalize-validation-evidence.mjs';
import { assetNames, createManifest } from '../scripts/release-manifest.mjs';
import {
  runAutomatedRelease, resumeGovernanceDelivery, waitForCorrelatedRun,
} from '../scripts/release-auto.mjs';
import { assertCandidateStageCoverage, verifyCandidateBundle, verifyCandidateRun } from '../scripts/release-gate.mjs';
import { isGovernanceRecoveryPath, verifyGovernanceRecovery } from '../scripts/release-policy.mjs';
import { verifyReleaseAttempts } from '../scripts/release-timing.mjs';
import {
  buildEvidencePlan, extractValidationTargetCandidates, findStagedCandidate, gateEnvironment,
  releaseGates, stabilityReuseBlockedTargets, stageReusedTargetEvidence,
} from '../scripts/resolve-release-evidence.mjs';
import { classifyRunFailure } from '../scripts/run-failure.mjs';
import { stabilityTargetIds } from '../scripts/stability-evidence.mjs';
import { computeReleaseFingerprints } from '../scripts/stability-fingerprint.mjs';
import { verifyValidationManifest } from '../scripts/verify-release-validation.mjs';
import { verifyValidationBundle } from '../scripts/verify-validation-bundle.mjs';
import {
  evaluateWorkflowExpression, parseWorkflowExpression, verifyWorkflowFileExpressions,
} from '../scripts/verify-workflow-expressions.mjs';
import { upgradeEvidencePlan, upgradeValidationBundle } from './fixtures/release-history-upgrade.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/release-history/', import.meta.url));
const REPO = 'fengcheng01/creaone';
const VERSION = '1.3.30';
const SHA_RUN1 = '5b47fc52af35cbb11f4a68efb58033f72d475b7c';
const SHA_RUN2 = '32addda16f365f75b56aa70d1835c701010daa93';
const SHA_RUN3 = 'aea05951003a8bb474ec43a07b36e32b567afa79';
const NOW = new Date('2026-12-25T11:00:00Z');
// 历史产物来自只有 10 个稳定性目标的年代；新增目标后原样必须被拒绝，正向路径在补齐后的包上验证。
const HISTORICAL_TARGET_COUNT = 10;
const MISSING_TARGET_REASON = /稳定性门禁目标集合不完整：(?:mac|win)Stability/u;

/** 历史修订上计算现行目标指纹：修订对象不在本地时先拉取；修订缺少目标的测试文件时如实抛错。 */
function fingerprintsAtRevision(sha) {
  try {
    return computeReleaseFingerprints({ revision: sha });
  } catch (error) {
    if (/稳定性目标测试文件不存在/u.test(error.message)) throw error;
    execFileSync('git', ['fetch', '--no-tags', '--depth=1', 'origin', sha], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
    });
    return computeReleaseFingerprints({ revision: sha });
  }
}

function tempDir(t, prefix = 'creaone-resumable-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function unpack(t, archive, target = join(tempDir(t), 'content')) {
  mkdirSync(target, { recursive: true });
  execFileSync('tar', ['-xzf', archive, '-C', relative(FIXTURES, target)], {
    cwd: FIXTURES,
  });
  return target;
}

function loadJobsMap(t, archive = 'source-jobs.tar.gz') {
  const dir = unpack(t, archive);
  const map = new Map();
  for (const name of readdirSync(dir)) {
    const match = /^jobs-(\d+)-(\d+)\.json$/u.exec(name);
    if (!match) continue;
    map.set(`${Number(match[1])}/${Number(match[2])}`, JSON.parse(readFileSync(join(dir, name), 'utf8')).jobs);
  }
  return (runId, attempt) => map.get(`${Number(runId)}/${Number(attempt)}`) || [];
}

function readValidation(runId, t) {
  const dir = unpack(t, `validation-${runId}.tar.gz`);
  return {
    dir,
    manifest: JSON.parse(readFileSync(join(dir, 'validation-manifest.json'), 'utf8')),
  };
}

/** 真实历史包原样校验必须被拒绝：门禁要求现行全部稳定性目标，历史包缺少新增目标。 */
function assertHistoricalBundleRejected(val, { runId, sha }) {
  return assert.rejects(verifyValidationBundle({
    directory: val.dir, version: VERSION, sha, repository: REPO, runId, now: NOW,
  }), MISSING_TARGET_REASON);
}

/** 补齐到现行目标集合的历史包：历史目标原样保留，新增目标由同平台同作业的兄弟目标克隆。 */
function readUpgradedValidation(runId, t) {
  const val = readValidation(runId, t);
  const { manifest, added } = upgradeValidationBundle(val.dir);
  assert.equal(added.length, allStabilityTargets().length - HISTORICAL_TARGET_COUNT);
  for (const gate of manifest.gates.filter(item => item.suite === 'stability')) {
    assert.deepEqual(gate.targets.map(target => target.id).sort(),
      allStabilityTargets().filter(target => target.platform === gate.platform).map(target => target.id).sort());
  }
  return { ...val, manifest, added };
}

/** 补齐后的包自带的现行目标指纹集合；发布修订与来源闭包一致时全部目标可复用。 */
function bundleFingerprints(manifest) {
  return { full: manifest.fingerprints.full, stability: manifest.fingerprints.stability };
}

async function stageCandidateFromRealReports(t, { validationDir, version = VERSION, sha, productSha, governanceSha, runId = 51765949488, extraTransform }) {
  const input = unpack(t, 'candidate-inputs-51765949488.tar.gz', join(tempDir(t), 'input'));
  const reportDir = mkdtempSync(join(tempDir(t), 'candidate-'));
  const keys = generateKeyPairSync('ed25519');
  const privateKeyPem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  mkdirSync(join(input, 'assets'), { recursive: true });
  const names = assetNames(version);
  writeFileSync(join(input, names.win32), 'historical real reports with offline test installer bytes: win\n');
  writeFileSync(join(input, names['darwin-arm64']), 'historical real reports with offline test installer bytes: mac\n');
  await createManifest({
    directory: input,
    version,
    repository: REPO,
    notes: '离线回归测试签名清单（报告与验证证据来自真实运行）',
    privateKeyPem,
    publicKeyPem,
    publishedAt: '2026-12-25T10:05:57.000Z',
  });
  const values = {
    input,
    output: reportDir,
    version,
    sha: governanceSha || sha,
    ...(productSha ? { 'product-sha': productSha } : {}),
    ...(governanceSha ? { 'governance-sha': governanceSha } : {}),
    'run-id': runId,
    repository: REPO,
    'validation-run-id': 51765932581,
    ...(validationDir ? { 'validation-dir': validationDir } : {}),
  };
  if (extraTransform) await extraTransform({ input, values });
  values.publicKeyPem = publicKeyPem;
  return { input, reportDir, publicKeyPem, privateKeyPem, values, build: () => buildCandidateReport(values) };
}

test('P0 真实历史回归：第二轮真实候选报告与验证包全链路通过，复现历史两次失败根因', async t => {
  const val2 = readValidation(51765932581, t);
  const val3 = readValidation(51771900590, t);
  const val1 = readValidation(51756304416, t);

  // 真实历史包只有 10 个稳定性目标：按现行门禁原样必须被拒绝，不得直接用于发布复用
  assert.equal(val2.manifest.gates.find(gate => gate.id === 'winStability').targets.length, HISTORICAL_TARGET_COUNT / 2);
  await assertHistoricalBundleRejected(val2, { runId: 51765932581, sha: SHA_RUN2 });
  await assertHistoricalBundleRejected(val3, { runId: 51771900590, sha: SHA_RUN3 });

  // 补齐到现行目标集合后，同一批真实报告 + 克隆的新增目标必须通过完整交叉校验
  for (const val of [val2, val3]) {
    const { added } = upgradeValidationBundle(val.dir);
    assert.equal(added.length, allStabilityTargets().length - HISTORICAL_TARGET_COUNT);
  }
  await verifyValidationBundle({
    directory: val2.dir, version: VERSION, sha: SHA_RUN2, repository: REPO,
    runId: 51765932581, now: NOW,
  });
  await verifyValidationBundle({
    directory: val3.dir, version: VERSION, sha: SHA_RUN3, repository: REPO,
    runId: 51771900590, now: NOW,
  });
  assert.throws(() => verifyValidationManifest({
    manifest: val1.manifest, version: VERSION, sha: SHA_RUN1, repository: REPO, runId: 51756304416,
  }), /(验证证据作业 ID 无效|jobId 不是真实数字 Job ID)/u);
  assert.ok(val1.manifest.requiredJobs.some(job => job.id === `source-51749278300`));
  assert.ok(Buffer.byteLength(JSON.stringify(val1.manifest)) > 690_000,
    '历史第一轮验证清单紧凑 JSON 约 695KB（禁止整对象单行输出）');

  // 历史失败 2：旧候选阶段校验器要求冗余平台级 stability 计时报告
  const candReportsDir = unpack(t, 'candidate-inputs-51765949488.tar.gz');
  const stageReports = [...readdirSync(candReportsDir), ...readdirSync(val2.dir)]
    .filter((name, index, all) => /^stage-.*\.json$/u.test(name) && all.indexOf(name) === index)
    .map(name => {
      const inCandidate = join(candReportsDir, name);
      return JSON.parse(readFileSync(existsSync(inCandidate) ? inCandidate : join(val2.dir, name), 'utf8'));
    });
  const run2StageNames = stageReports.map(r => `${r.platform}/${r.stage}`);
  assert.ok(!run2StageNames.includes('win32-x64/stability'));
  assert.throws(() => assertCandidateStageCoverage({ stageReports, validationSchemaVersion: 1 }), /缺少 win32\/x64 的 stability 验收记录/u);
  assert.doesNotThrow(() => assertCandidateStageCoverage({ stageReports, validationSchemaVersion: 2 }));

  // 使用真实候选报告 + 真实验证包目录（--validation-dir）构建候选并跑 verifyCandidateBundle
  const fixture = await stageCandidateFromRealReports(t, {
    validationDir: val2.dir, sha: SHA_RUN2, productSha: SHA_RUN2, governanceSha: SHA_RUN2,
    runId: 51765949488,
  });
  fixture.values['validation-run-id'] = 51765932581;
  fixture.values.sha = SHA_RUN2;
  fixture.values['product-sha'] = SHA_RUN2;
  fixture.values['governance-sha'] = SHA_RUN2;
  await fixture.build();
  const result = await verifyCandidateBundle({
    directory: fixture.reportDir, version: VERSION, sha: SHA_RUN2, runId: 51765949488,
    repository: REPO, publicKeyPem: fixture.publicKeyPem, now: new Date(),
  });
  assert.equal(result.report.stabilityReports.length, allStabilityTargets().length);
});

const tCleanupRoots = new Set();

function stageFreshTargetsFromBundle(bundleDir, manifest, freshPlan, filterGateId = null) {
  const root = mkdtempSync(join(tmpdir(), 'fresh-'));
  tCleanupRoots.add(root);
  mkdirSync(root, { recursive: true });
  for (const gate of manifest.gates) {
    if (filterGateId && gate.id !== filterGateId) continue;
    if (gate.suite === 'full') {
      if (freshPlan.gates[gate.id].action !== 'run') continue;
      const inner = JSON.parse(readFileSync(join(bundleDir, `validation-evidence-${gate.id}-full.json`), 'utf8'));
      const dir = join(root, gate.id);
      mkdirSync(dir, { recursive: true });
      cpSync(join(bundleDir, `validation-evidence-${gate.id}-full.json`), join(dir, 'evidence.json'));
      for (const file of inner.files) cpSync(join(bundleDir, file.path), join(dir, file.path));
    } else {
      for (const target of gate.targets) {
        if (freshPlan.gates[gate.id].targets[target.id].action !== 'run') continue;
        const sourceName = `validation-evidence-${gate.id}-${target.id}.json`;
        const inner = JSON.parse(readFileSync(join(bundleDir, sourceName), 'utf8'));
        const dir = join(root, `${gate.id}-${target.id}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'evidence.json'), JSON.stringify({
          ...inner, targets: { [target.id]: inner.targets[target.id] },
        }));
        for (const file of inner.targets[target.id].files) {
          cpSync(join(bundleDir, file.path), join(dir, file.path));
        }
      }
    }
  }
  return root;
}

test('P0 finalize 自检前移：全复用（51756304416）、混合复用（51771900590）、全新跑（51765932581）与负向拒绝', async t => {
  t.after(() => { for (const dir of tCleanupRoots) rmSync(dir, { recursive: true, force: true }); tCleanupRoots.clear(); });
  const jobsForRun = loadJobsMap(t);
  const scenarios = [
    { runId: 51756304416, sha: SHA_RUN1, label: '全部复用' },
    { runId: 51771900590, sha: SHA_RUN3, label: '混合复用' },
    { runId: 51765932581, sha: SHA_RUN2, label: '全部新跑' },
  ];
  let mixedOut = null;
  let mixedPlan = null;
  let mixedReusedRoot = null;
  for (const item of scenarios) {
    const val = readValidation(item.runId, t);
    const planDir = unpack(t, `plan-${item.runId}.tar.gz`);
    const plan = JSON.parse(readFileSync(join(planDir, 'evidence-plan.json'), 'utf8'));
    const reusedRoot = join(planDir, 'reusable-evidence');
    const finalize = (newRoot, evidencePlan, output) => finalizeValidationEvidence({
      plan: evidencePlan, newRoot, reusedRoot,
      output, attemptAudit: { ok: true, violations: [] },
      version: VERSION, sha: item.sha, repository: REPO,
      runId: item.runId, runAttempt: 1, jobsForRun,
      now: new Date('2026-12-25T10:50:00Z'),
    });
    // 历史计划早于新增目标：原样 finalize 必须在生成可上传清单前拒绝
    await assert.rejects(
      finalize(stageFreshTargetsFromBundle(val.dir, val.manifest, plan), plan, join(tempDir(t), `out-raw-${item.runId}`)),
      /证据计划缺少稳定性目标：(?:mac|win)Stability\/(?:context-delivery-recovery|workflow-rework-recovery)/u,
    );
    // 补齐后的包与计划：历史目标按原计划复用或新跑；新增目标跟随同门禁的兄弟目标，复用则克隆其暂存证据
    const { manifest } = upgradeValidationBundle(val.dir);
    upgradeEvidencePlan(plan, manifest, { reusedRoot });
    const newRoot = stageFreshTargetsFromBundle(val.dir, manifest, plan);
    const output = join(tempDir(t), `out-${item.runId}`);
    const result = await finalize(newRoot, plan, output);
    await verifyValidationBundle({
      directory: output, version: VERSION, sha: item.sha, repository: REPO,
      runId: item.runId, jobsForRun, now: new Date('2026-12-25T10:50:00Z'),
    });
    assert.ok(result.requiredJobs.every(job => Number.isInteger(job.id) && job.id > 0));
    assert.ok(Buffer.byteLength(JSON.stringify({ ok: true, gates: result.gates.length, files: result.files.length, sha: result.sha })) < 500);
    if (item.label === '全部复用') {
      for (const gate of result.gates) {
        if (gate.suite === 'full') {
          assert.equal(Number(gate.runId), Number(plan.gates[gate.id].selection.runId));
          assert.equal(gate.sourceSha, plan.gates[gate.id].selection.sourceSha);
        } else {
          for (const target of gate.targets) {
            const selection = plan.gates[gate.id].targets[target.id].selection;
            assert.equal(Number(target.runId), Number(selection.runId));
            assert.equal(target.sourceSha, selection.sourceSha);
          }
        }
      }
    }
    if (item.label === '混合复用') {
      mixedOut = { dir: val.dir, manifest: result };
      mixedPlan = { plan, planDir };
      mixedReusedRoot = reusedRoot;
    }
  }

  const { plan, planDir } = mixedPlan;
  const newRoot = stageFreshTargetsFromBundle(mixedOut.dir, mixedOut.manifest, plan);
  // 负向 1：删除真实稳定性目标报告 -> finalize 自检在生成可上传清单前失败
  const brokenRoot = join(tempDir(t), 'fresh-missing');
  cpSync(newRoot, brokenRoot, { recursive: true });
  const targetDir = readdirSync(brokenRoot).find(name => name.includes('package-cancel-cleanup'));
  assert.ok(targetDir);
  unlinkSync(join(brokenRoot, targetDir, 'stability-target-darwin-arm64-package-cancel-cleanup.json'));
  const badOut = join(tempDir(t), 'out-bad');
  await assert.rejects(finalizeValidationEvidence({
    plan, newRoot: brokenRoot, reusedRoot: mixedReusedRoot,
    output: badOut, attemptAudit: { ok: true, violations: [] },
    version: VERSION, sha: SHA_RUN3, repository: REPO, runId: 51771900590, runAttempt: 1,
    jobsForRun, now: new Date('2026-12-25T10:50:00Z'),
  }), /缺失|缺少|自检失败/u);

  // 负向 2：来源作业列表缺失/不匹配 -> finalize 拒绝写入数字 Job ID
  await assert.rejects(finalizeValidationEvidence({
    plan, newRoot, reusedRoot: mixedReusedRoot,
    output: join(tempDir(t), 'out-bad-job'), attemptAudit: { ok: true, violations: [] },
    version: VERSION, sha: SHA_RUN3, repository: REPO, runId: 51771900590, runAttempt: 1,
    jobsForRun: (r, a) => r === 51759526830 ? [] : jobsForRun(r, a),
    now: new Date('2026-12-25T10:50:00Z'),
  }), /缺少验证证据来源作业/u);
});

test('P0 内容级校验负向矩阵：缺文件、错 Job ID、目标缺失、哈希篡改、重名/跨目标冲突', async t => {
  const val1 = readValidation(51756304416, t);
  const val2 = readValidation(51765932581, t);
  const jobsForRun = loadJobsMap(t);
  await assertHistoricalBundleRejected(val2, { runId: 51765932581, sha: SHA_RUN2 });
  val2.manifest = upgradeValidationBundle(val2.dir).manifest;
  const baseOpts = {
    directory: val2.dir, version: VERSION, sha: SHA_RUN2, repository: REPO,
    runId: 51765932581, now: NOW,
  };
  // 基线通过
  await verifyValidationBundle({ ...baseOpts, jobsForRun });
  await verifyValidationBundle({ ...baseOpts, jobsForRun: () => [] }).catch(err => {
    assert.match(err.message, /来源作业匹配不唯一/u);
  });

  const mutateAndReject = async (label, mutate, pattern) => {
    const copy = join(tempDir(t), 'bundle');
    cpSync(val2.dir, copy, { recursive: true });
    await mutate(copy);
    await assert.rejects(verifyValidationBundle({
      ...baseOpts, directory: copy, jobsForRun,
    }), pattern, label);
  };

  await mutateAndReject('缺失证据文件', dir => {
    unlinkSync(join(dir, 'stage-test-win32-x64.json'));
  }, /缺失/u);

  await mutateAndReject('文件哈希篡改', dir => {
    const file = 'stage-test-win32-x64.json';
    writeFileSync(join(dir, file), `${readFileSync(join(dir, file), 'utf8')} `);
  }, /大小被篡改|SHA256|被篡改/u);

  await mutateAndReject('目标缺失（少一项稳定性目标）', dir => {
    const p = join(dir, 'validation-manifest.json');
    const m = JSON.parse(readFileSync(p, 'utf8'));
    m.gates.find(g => g.id === 'winStability').targets.pop();
    writeFileSync(p, JSON.stringify(m));
  }, /目标集合不完整/u);

  await mutateAndReject('错误 Job ID（requiredJobs 与 gate 不一致）', dir => {
    const p = join(dir, 'validation-manifest.json');
    const m = JSON.parse(readFileSync(p, 'utf8'));
    m.requiredJobs[0].id = 999999999999;
    writeFileSync(p, JSON.stringify(m));
  }, /作业 ID 与来源记录不一致/u);

  await mutateAndReject('跨来源 evidenceSha256 挪用', dir => {
    const p = join(dir, 'validation-manifest.json');
    const m = JSON.parse(readFileSync(p, 'utf8'));
    const win = m.gates.find(g => g.id === 'winStability');
    const linuxFull = m.gates.find(g => g.id === 'linuxFull');
    win.targets[0].evidenceSha256 = linuxFull.evidenceSha256;
    writeFileSync(p, JSON.stringify(m));
  }, /SHA256 不符|摘要不一致|与原始清单不符/u);

  // 候选同名冲突：input 目录内放置与验证目录同名但字节不同的文件必须拒绝
  const conflictInput = unpack(t, 'candidate-inputs-51765949488.tar.gz');
  const sharedStage = readdirSync(val2.dir).find(name => name.startsWith('stage-') && name.endsWith('.json'));
  assert.ok(sharedStage);
  writeFileSync(join(conflictInput, sharedStage), '{"stage":"tampered"}');
  await assert.rejects(buildCandidateReport({
    input: conflictInput, 'validation-dir': val2.dir, output: join(tempDir(t), 'out'),
    version: VERSION, sha: SHA_RUN2, 'run-id': 51765949488, repository: REPO,
    'validation-run-id': 51765932581,
  }), /同名冲突文件/u);

  // 跨 attempt 审计：真实 51771916341 保留 Windows 与 preflight，macOS 取消后四次才成功
  const jobsDir = unpack(t, 'source-jobs.tar.gz');
  const attempts = [1, 2, 3, 4].map(attempt => ({
    attempt,
    jobs: JSON.parse(readFileSync(join(jobsDir, `jobs-51771916341-${attempt}.json`), 'utf8')).jobs,
  }));
  const audit = verifyReleaseAttempts(attempts, { ignoredNames: ['timing'] });
  assert.equal(audit.ok, true);
  // 如果 Windows 成功作业被重跑，审计必须拒绝
  const tampered = structuredClone(attempts);
  const winAttempt2 = tampered[1].jobs.find(j => j.name.includes('win32-x64'));
  winAttempt2.started_at = '2026-12-25T11:00:00Z';
  assert.throws(() => verifyReleaseAttempts(tampered, { ignoredNames: ['timing'] }), /已成功.*再次执行/u);

  // 日志紧凑性：CLI manifest 失败时 stderr 不超过 1200 字符，不包含整份 JSON
  const { spawnSync } = await import('node:child_process');
  const failedCli = spawnSync('node', [
    'scripts/verify-release-validation.mjs', 'manifest',
    '--manifest', join(val1.dir, 'validation-manifest.json'),
    '--version', VERSION, '--sha', SHA_RUN1, '--repository', REPO, '--run-id', '51756304416',
  ], { encoding: 'utf8' });
  assert.notEqual(failedCli.status, 0);
  assert.ok(failedCli.stderr.length < 1200, `stderr 应紧凑，实际 ${failedCli.stderr.length}`);
  assert.ok(!failedCli.stderr.includes('"gates":['));

  // 跨目标路径挪用/重复 path（把目标 A 的迭代报告登记到目标 B）
  await mutateAndReject('跨目标文件路径挪用', dir => {
    const p = join(dir, 'validation-manifest.json');
    const m = JSON.parse(readFileSync(p, 'utf8'));
    const win = m.gates.find(g => g.id === 'winStability');
    const stolen = m.files.find(f => f.gateId === 'winStability' && f.targetId === win.targets[0].id && f.path.endsWith('.test-1.json'));
    stolen.targetId = win.targets[1].id;
    writeFileSync(p, JSON.stringify(m));
  }, /未在原始来源清单登记|重复|挪用|数量不一致/u);
});

test('P1 跨 SHA 从正式 Release Validation 精确复用：32addda→aea0595 补齐后的现行目标全部可复用，保留原始身份与有效期', t => {
  return (async () => {
    const jobsDir = unpack(t, 'source-jobs.tar.gz');
    const jobsMap = new Map();
    for (const name of readdirSync(jobsDir)) {
      const m = /^jobs-(\d+)-(\d+)\.json$/u.exec(name);
      if (m) jobsMap.set(`${Number(m[1])}/${Number(m[2])}`, JSON.parse(readFileSync(join(jobsDir, name), 'utf8')).jobs);
    }
    const jobsForRun = (r, a) => jobsMap.get(`${Number(r)}/${Number(a)}`) || [];

    // 历史修订上不存在新增目标的测试文件：现行目标指纹无法在历史修订上计算，跨 SHA 复用必须被拒绝
    assert.throws(() => fingerprintsAtRevision(SHA_RUN3), /稳定性目标测试文件不存在/u);

    const valDir = unpack(t, 'validation-51765932581.tar.gz');
    const bundleManifest = upgradeValidationBundle(valDir).manifest;
    const bundleArtifact = {
      id: 17841074883,
      name: `creaone-validation-${VERSION}-${SHA_RUN2}`,
    };
    // 正向路径：补齐后的包自带现行目标指纹，发布修订与来源闭包一致时全部复用
    const fingerprints = bundleFingerprints(bundleManifest);
    // 生产侧 fail-safe：来源修订算不出指纹时，该平台全部目标都不可复用
    for (const platform of ['win32', 'darwin']) {
      assert.deepEqual(stabilityReuseBlockedTargets({
        sourceSha: SHA_RUN2, releaseSha: SHA_RUN3, platform,
        changedPathsForRevisions: () => [],
        fingerprintsForRevision: fingerprintsAtRevision,
        releaseFingerprints: fingerprints.stability,
      }), stabilityTargetIds(platform));
    }
    const candidatesByGate = {};
    for (const gate of releaseGates) {
      candidatesByGate[gate.id] = gate.suite === 'stability'
        ? extractValidationTargetCandidates({
          bundleDirectory: valDir,
          bundleManifest,
          bundleRunId: 51765932581,
          bundleArtifact,
          gate,
          environment: gateEnvironment(gate, '24.14.0'),
          repository: REPO,
          now: new Date('2026-12-25T10:40:00Z'),
          jobsForRun,
        })
        : [];
    }
    // 与历史 evidence-plan 对照：plan-51771900590 里 8 个目标因候选源未纳入 Release Validation 而 action=run
    const planDir = unpack(t, 'plan-51771900590.tar.gz');
    const oldPlan = JSON.parse(readFileSync(join(planDir, 'evidence-plan.json'), 'utf8'));
    const previouslyReran = ['winStability', 'macStability'].flatMap(gid =>
      Object.entries(oldPlan.gates[gid].targets).filter(([, t]) => t.action === 'run').map(([id]) => `${gid}/${id}`));
    assert.equal(previouslyReran.length, 8);

    const now = new Date('2026-12-25T10:40:00Z');
    const plan = buildEvidencePlan({
      releaseSha: SHA_RUN3, repository: REPO, nodeVersion: '24.14.0',
      fingerprints, candidatesByGate, now,
    });
    for (const gid of ['winStability', 'macStability']) {
      for (const [id, target] of Object.entries(plan.gates[gid].targets)) {
        assert.equal(target.action, 'reuse', `${gid}/${id} 应复用`);
        assert.equal(target.selection.sourceSha, SHA_RUN2);
        // 原始时间不被聚合刷新
        assert.ok(Date.parse(target.selection.manifest.createdAt) <= Date.parse('2026-12-25T10:05:15Z'));
        assert.equal(Number(target.selection.sourceBundle.jobId) > 0, true);
      }
    }

    // 逐个验证不符合条件时的真实拒绝原因
    const expected = {};
    const gate = releaseGates.find(g => g.id === 'winStability');
    const environment = gateEnvironment(gate, '24.14.0');
    const targetInfo = new Map();
    for (const candidate of candidatesByGate.winStability) {
      for (const [id, entry] of Object.entries(candidate.manifest.targets)) {
        targetInfo.set(id, entry);
      }
    }
    const expectedTargets = Object.fromEntries(
      Object.entries(fingerprints.stability.win32).map(([id, fp]) => {
        const info = targetInfo.get(id);
        return [id, { file: info.file, pattern: info.pattern, fingerprint: fp }];
      }),
    );
    const selections = selectReusableStabilityTargets({
      releaseSha: SHA_RUN3, platform: 'win32', arch: 'x64', environment,
      targets: expectedTargets, candidates: candidatesByGate.winStability, repository: REPO, now,
    });
    assert.equal(Object.values(selections).every(s => s.action === 'reuse'), true);

    // 场景 1：目标闭包指纹变化（例如改了 windows-stability 源码）只失效对应目标
    const changedFp = structuredClone(fingerprints.stability);
    changedFp.win32['windows-stability'] = { ...changedFp.win32['windows-stability'], value: 'f'.repeat(64) };
    const fpOnlyPlan = buildEvidencePlan({
      releaseSha: SHA_RUN3, repository: REPO, nodeVersion: '24.14.0',
      fingerprints: { ...fingerprints, stability: changedFp }, candidatesByGate, now,
    });
    assert.equal(fpOnlyPlan.gates.winStability.targets['windows-stability'].action, 'run');
    assert.match(fpOnlyPlan.gates.winStability.targets['windows-stability'].rejected[0].reason, /指纹不一致/u);
    assert.equal(fpOnlyPlan.gates.winStability.targets['acp-adapter'].action, 'reuse');

    // 场景 2：来源 Job 查询失败/非成功 -> 拒绝复用
    const wrongJob = extractValidationTargetCandidates({
      bundleDirectory: valDir, bundleManifest, bundleRunId: 51765932581, bundleArtifact, gate,
      environment, repository: REPO, now: new Date('2026-12-25T10:40:00Z'),
      jobsForRun: () => [{ id: 123, name: 'platform (windows-2025, win32-x64)', status: 'completed', conclusion: 'failure' }],
    });
    const wrongSel = selectReusableStabilityTargets({
      releaseSha: SHA_RUN3, platform: 'win32', arch: 'x64', environment,
      targets: expectedTargets, candidates: wrongJob, repository: REPO, now,
    });
    assert.equal(wrongSel['windows-stability'].action, 'run');
    assert.ok(wrongSel['windows-stability'].rejected.some(r => /来源作业未通过|不匹配|不一致/u.test(r.reason)));

    // 场景 3：环境不符（Node 版本不同）-> 全部拒绝
    const envMismatch = selectReusableStabilityTargets({
      releaseSha: SHA_RUN3, platform: 'win32', arch: 'x64',
      environment: { ...environment, nodeVersion: '24.13.0' },
      targets: expectedTargets, candidates: candidatesByGate.winStability, repository: REPO, now,
    });
    assert.equal(envMismatch['acp-adapter'].action, 'run');
    assert.match(envMismatch['acp-adapter'].rejected[0].reason, /环境指纹不一致/u);

    // 场景 4：过期（按原始 expiresAt 判定，重导出不能续命）-> 拒绝
    const expiredCandidates = candidatesByGate.winStability.map(c => ({
      ...c,
      manifest: { ...c.manifest, expiresAt: '2026-12-25T10:30:00Z' },
    }));
    const expiredResult = selectReusableStabilityTargets({
      releaseSha: SHA_RUN3, platform: 'win32', arch: 'x64', environment,
      targets: expectedTargets, candidates: expiredCandidates, repository: REPO,
      now: new Date('2026-12-25T10:40:00Z'),
    });
    assert.equal(expiredResult['windows-stability'].action, 'run');
    assert.match(expiredResult['windows-stability'].rejected[0].reason, /已过期/u);
  })();
});

test('P1 跨验证包单目标提取 → stageReusedTargetEvidence → finalize 完整闭环（原始来源身份保留）', async t => {
  const jobsForRun = loadJobsMap(t);
  const val2 = readUpgradedValidation(51765932581, t);
  // 全量门禁沿用 aea0595 那次计划的选择记录，全量指纹必须与那份计划一致；稳定性指纹取补齐后的包
  const historicalPlan = JSON.parse(readFileSync(
    join(unpack(t, 'plan-51771900590.tar.gz'), 'evidence-plan.json'), 'utf8'));
  const fingerprints = { full: historicalPlan.fingerprints.full, stability: bundleFingerprints(val2.manifest).stability };
  const bundleArtifact = { id: 17841074883, name: `creaone-validation-${VERSION}-${SHA_RUN2}` };
  const candidatesByGate = { linuxFull: [], winFull: [], macFull: [] };
  for (const gate of releaseGates.filter(g => g.suite === 'stability')) {
    candidatesByGate[gate.id] = extractValidationTargetCandidates({
      bundleDirectory: val2.dir, bundleManifest: val2.manifest, bundleRunId: 51765932581,
      bundleArtifact, gate, environment: gateEnvironment(gate, '24.14.0'),
      repository: REPO, now: new Date('2026-12-25T10:40:00Z'), jobsForRun,
    });
  }
  const now = new Date('2026-12-25T10:40:00Z');
  const plan = buildEvidencePlan({
    releaseSha: SHA_RUN3, repository: REPO, nodeVersion: '24.14.0', fingerprints, candidatesByGate, now,
  });
  const reusedRoot = join(tempDir(t), 'staged-reused');
  mkdirSync(reusedRoot, { recursive: true });
  for (const gate of releaseGates.filter(g => g.suite === 'stability')) {
    for (const target of Object.values(plan.gates[gate.id].targets)) {
      assert.equal(target.action, 'reuse');
      const candidate = candidatesByGate[gate.id].find(item =>
        Number(item.artifact.id) === Number(target.selection.artifact.id)
        && Number(item.manifest.runId) === Number(target.selection.runId)
        && Object.hasOwn(item.manifest.targets, target.id));
      assert.ok(candidate);
      stageReusedTargetEvidence({
        destinationRoot: reusedRoot, gateId: gate.id, targetId: target.id, candidate,
        artifact: candidate.artifact,
      });
    }
  }
  // 三个 full 门禁在 val3 中已通过，作为 fresh/reused 输入（full 复用自有 SHA 证据）
  const val3 = readValidation(51771900590, t);
  const fullPlan = historicalPlan.gates;
  for (const id of ['linuxFull', 'winFull', 'macFull']) {
    plan.gates[id].action = fullPlan[id].action;
    plan.gates[id].selection = fullPlan[id].selection;
  }
  const planDir = unpack(t, 'plan-51771900590.tar.gz');
  cpSync(join(planDir, 'reusable-evidence'), reusedRoot, { recursive: true });
  const output = join(tempDir(t), 'final-out');
  const finalManifest = await finalizeValidationEvidence({
    plan, newRoot: stageFreshTargetsFromBundle(val3.dir, val3.manifest, plan),
    reusedRoot, output, attemptAudit: { ok: true, violations: [] },
    version: VERSION, sha: SHA_RUN3, repository: REPO, runId: 99999999, runAttempt: 1,
    jobsForRun, now: new Date('2026-12-25T10:55:00Z'),
  });
  await verifyValidationBundle({
    directory: output, version: VERSION, sha: SHA_RUN3, repository: REPO,
    runId: 99999999, jobsForRun, now: new Date('2026-12-25T10:55:00Z'),
  });
  const winTargets = finalManifest.gates.find(g => g.id === 'winStability').targets;
  assert.equal(winTargets.length, allStabilityTargets().filter(target => target.platform === 'win32').length);
  for (const target of winTargets) {
    assert.ok(target.sourceSha === SHA_RUN2 || Number(target.runId) === 51759526830);
    assert.ok([51765932581, 51759526830].includes(Number(target.runId)));
    assert.ok(target.evidenceCreatedAt && target.evidenceExpiresAt);
    const original = target.id === 'workflow-queue'
      ? Number(target.runId) : 51765932581;
    assert.equal(Number(target.runId), original);
  }
});

test('P1 风险映射与 ci-plan：activity-workspace-routes 精确映射、治理脚本不天然触发十轮稳定性', () => {
  const routes = planCi(['src/runtime/routes/activity-workspace-routes.ts']);
  assert.equal(routes.full, false);
  assert.equal(routes.platform, true);
  assert.ok(routes.tests.includes('test/task-usage.test.mjs'));
  assert.ok(routes.tests.includes('test/task-history.test.mjs'));
  assert.equal(routes.stability, false);

  // 治理脚本不在任何稳定性目标的闭包内：只改这些文件时全量指纹变化、目标指纹不变 -> 0 目标重跑
  const governance = [
    'scripts/build-candidate-report.mjs',
    'scripts/release-gate.mjs',
    'scripts/verify-release-validation.mjs',
    'test/release-governance.test.mjs',
  ];
  const before = computeReleaseFingerprints();
  const closureFiles = new Set(Object.values(before.stability).flatMap(group =>
    Object.values(group).flatMap(fingerprint => fingerprint.files.map(file => file.path))));
  for (const file of governance) {
    assert.equal(closureFiles.has(file), false, `${file} 不应进入稳定性目标闭包`);
  }
  const after = { ...before, full: { ...before.full, value: 'f'.repeat(64) } };
  const govPlan = planCi(governance, { baseFingerprints: before, headFingerprints: after });
  assert.equal(govPlan.full, true);
  assert.deepEqual(govPlan.stabilityTargets, []);

  // 未知源码文件仍走保守全量与全部稳定性目标
  const unknown = planCi(['src/new-unmapped-area/service.ts']);
  assert.equal(unknown.full, true);
  assert.equal(unknown.stabilityTargets.length, allStabilityTargets().length);
});

test('P1 Runner 未分配与真实测试失败分离：同 run 有限退避续跑失败作业，真实失败保留不自动重试', async () => {
  const runnerUnassignedRun = {
    status: 'completed',
    conclusion: 'cancelled',
    url: 'https://github.com/fengcheng01/creaone/actions/runs/51771916341',
    jobs: [{
      id: 160051228001, name: 'candidate (darwin-arm64)', conclusion: 'cancelled',
      runner_id: 0, runner_name: '', steps: [],
    }],
  };
  assert.equal(classifyRunFailure(runnerUnassignedRun).runnerUnassigned, true);

  let reruns = 0;
  let sleepCalls = 0;
  const backoffSleeps = [];
  const recovered = await waitForCorrelatedRun({
    runId: 51771916341,
    allowFailedRerun: false,
    pollMs: 1,
    maxRunnerUnassignedRetries: 4,
    viewRun: () => {
      if (reruns < 2) return runnerUnassignedRun;
      return { status: 'completed', conclusion: 'success', jobs: [] };
    },
    rerunFailed: id => {
      assert.equal(id, 51771916341);
      reruns += 1;
    },
    sleepImpl: ms => { sleepCalls += 1; backoffSleeps.push(ms); },
  });
  assert.equal(recovered.conclusion, 'success');
  assert.equal(reruns, 2);
  assert.ok(backoffSleeps[0] >= 60_000, 'Runner 未分配使用分钟级退避而非毫秒级密集重试');
  assert.ok(sleepCalls >= 2);

  // 超过有限退避上限后停止，不无限重试
  let cappedReruns = 0;
  await assert.rejects(waitForCorrelatedRun({
    runId: 99, allowFailedRerun: false, pollMs: 1, maxRunnerUnassignedRetries: 3,
    viewRun: () => runnerUnassignedRun,
    rerunFailed: () => { cappedReruns += 1; },
    sleepImpl: async () => {},
  }), /连续.*未分配到 Runner/u);
  assert.equal(cappedReruns, 3);

  // 真实产品测试失败立即暂停、不重跑
  let productReruns = 0;
  await assert.rejects(waitForCorrelatedRun({
    runId: 100, allowFailedRerun: true, pollMs: 1,
    viewRun: () => ({
      status: 'completed', conclusion: 'failure',
      jobs: [{ name: 'platform', conclusion: 'failure', steps: [{ name: '平台全量单元测试', conclusion: 'failure' }] }],
    }),
    rerunFailed: () => { productReruns += 1; },
    sleepImpl: async () => {},
  }), /不可自动续跑.*真实产品验证失败/u);
  assert.equal(productReruns, 0);
});

test('P1 自动续跑与治理恢复状态机：同 SHA 已有成功候选则复用不重新打包；治理恢复 Tag 指向原产品 SHA', async () => {
  const dispatched = [];
  const reruns = [];
  const tags = [];
  const fakeOnline = async () => ({ ok: true, version: VERSION });

  // 同 SHA 已有成功候选（assemble 曾失败/发布曾失败），直接复用候选进入发布，不重跑验证或打包
  const result = await runAutomatedRelease({
    version: VERSION, sha: SHA_RUN3, repository: REPO, automationRunId: 9001, autoAttempt: 1,
    deps: {
      findReusableCompletedRun: ({ workflow }) => workflow === 'release-candidate.yml'
        ? { databaseId: 51771916341, headSha: SHA_RUN3 } : null,
      ensureCorrelatedRun: async ({ workflow, extraInputs, dispatchInputs }) => {
        dispatched.push({ workflow, extraInputs, dispatchInputs });
        return { databaseId: 51782770893 + dispatched.length };
      },
      waitForCorrelatedRun: async () => ({ conclusion: 'success' }),
      remoteMainSha: async () => SHA_RUN3,
      ensureReleaseTag: ({ tag, sha }) => { tags.push({ tag, sha }); return { created: true, tag, sha }; },
      verifyOnlineRelease: fakeOnline,
    },
  });
  assert.equal(result.reusedCandidate, true);
  assert.equal(result.candidateRunId, 51771916341);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].workflow, 'release.yml');
  assert.deepEqual(tags, [{ tag: `v${VERSION}`, sha: SHA_RUN3 }]);
  assert.deepEqual(dispatched[0].extraInputs, { candidate_run_id: 51771916341, product_sha: SHA_RUN3, dry_run: 'false' });

  // 治理恢复：安全边界检查（只允许发布末端治理脚本/文档变更）
  const allowedRoot = mkdtempSync(join(tmpdir(), 'gov-repo-'));
  execFileSync('git', ['init', '-q', allowedRoot]);
  execFileSync('git', ['-C', allowedRoot, 'config', 'user.email', 'ci@example.invalid']);
  execFileSync('git', ['-C', allowedRoot, 'config', 'user.name', 'CI']);
  execFileSync('git', ['-C', allowedRoot, 'checkout', '-q', '-b', 'main']);
  writeFileSync(join(allowedRoot, 'package.json'), '{"version":"1.0.0"}');
  execFileSync('git', ['-C', allowedRoot, 'add', '-A']);
  execFileSync('git', ['-C', allowedRoot, 'commit', '-q', '-m', 'product']);
  const productCommit = execFileSync('git', ['-C', allowedRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', allowedRoot, 'branch', 'origin-main']);
  execFileSync('git', ['-C', allowedRoot, 'update-ref', 'refs/remotes/origin/main', productCommit]);
  mkdirSync(join(allowedRoot, 'scripts'));
  writeFileSync(join(allowedRoot, 'scripts/release-gate.mjs'), 'export const fixed = true;\n');
  execFileSync('git', ['-C', allowedRoot, 'add', '-A']);
  execFileSync('git', ['-C', allowedRoot, 'commit', '-q', '-m', 'governance fix']);
  const govCommit = execFileSync('git', ['-C', allowedRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', allowedRoot, 'update-ref', 'refs/remotes/origin/main', govCommit]);
  assert.doesNotThrow(() => verifyGovernanceRecovery({
    root: allowedRoot, productSha: productCommit, governanceSha: govCommit, mainRef: 'origin/main',
  }));

  // 验证判定脚本与产品/打包配置明确不在治理恢复白名单内
  for (const forbidden of [
    '.github/workflows/release-validation.yml',
    '.github/workflows/release-candidate.yml',
    'scripts/verify-release-validation.mjs',
    'scripts/finalize-validation-evidence.mjs',
    'scripts/verify-validation-bundle.mjs',
    'scripts/resolve-release-evidence.mjs',
    'electron-builder.yml',
    'package.json',
  ]) assert.equal(isGovernanceRecoveryPath(forbidden), false, `${forbidden} 不得进入治理恢复白名单`);

  // 改业务文件后必须拒绝复用候选
  writeFileSync(join(allowedRoot, 'package.json'), '{"version":"1.0.1"}');
  execFileSync('git', ['-C', allowedRoot, 'add', '-A']);
  execFileSync('git', ['-C', allowedRoot, 'commit', '-q', '-m', 'product change']);
  const productChangedGov = execFileSync('git', ['-C', allowedRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', allowedRoot, 'update-ref', 'refs/remotes/origin/main', productChangedGov]);
  assert.throws(() => verifyGovernanceRecovery({
    root: allowedRoot, productSha: productCommit, governanceSha: productChangedGov, mainRef: 'origin/main',
  }), /禁止复用原冻结产品候选/u);

  // 恢复流程：Tag 指向 productSha，候选工作流使用 governanceSha 并携带 reuse_candidate_run_id
  const resumeCalls = [];
  const resumeTags = [];
  const resumeResult = await resumeGovernanceDelivery({
    productSha: SHA_RUN3, governanceSha: 'b'.repeat(40), version: VERSION,
    reuseCandidateRunId: 51771916341, root: allowedRoot, publicKeyPem: 'unused',
    deps: {
      verifyGovernanceRecovery: ({ productSha: p, governanceSha: g }) => ({ productSha: p, governanceSha: g }),
      remoteMainSha: async () => 'b'.repeat(40),
      findReusableCompletedRun: ({ workflow }) => workflow === 'release-validation.yml'
        ? { databaseId: 51771900590 } : null,
      ensureCorrelatedRun: async args => {
        resumeCalls.push(args);
        return { databaseId: args.workflow === 'release.yml' ? 700002 : 700001 };
      },
      waitForCorrelatedRun: async () => ({ conclusion: 'success' }),
      ensureReleaseTag: ({ tag, sha }) => { resumeTags.push({ tag, sha }); return { tag, sha, created: true }; },
      verifyOnlineRelease: fakeOnline,
    },
  });
  assert.equal(resumeResult.ok, true);
  assert.deepEqual(resumeTags, [{ tag: `v${VERSION}`, sha: SHA_RUN3 }]);
  assert.equal(resumeCalls[0].workflow, 'release-candidate.yml');
  assert.equal(resumeCalls[0].sha, 'b'.repeat(40));
  assert.equal(resumeCalls[0].dispatchInputs.sha, SHA_RUN3);
  assert.equal(resumeCalls[0].dispatchInputs.reuse_candidate_run_id, '51771916341');
  assert.equal(resumeCalls[1].workflow, 'release.yml');
  assert.equal(resumeCalls[1].dispatchInputs.product_sha, SHA_RUN3);
  assert.equal(resumeCalls[1].dispatchInputs.governance_sha, 'b'.repeat(40));
});

test('P1 候选 run/bundle 的来源身份：治理恢复不冒充新 SHA，错误 SHA/来源仓库仍拒绝', async t => {
  const val2 = readUpgradedValidation(51765932581, t);
  const fixture = await stageCandidateFromRealReports(t, {
    validationDir: val2.dir, sha: SHA_RUN3, productSha: SHA_RUN2, governanceSha: SHA_RUN3,
    runId: 51800000001,
  });
  fixture.values['product-sha'] = SHA_RUN2;
  fixture.values['governance-sha'] = SHA_RUN3;
  fixture.values.sha = SHA_RUN3;
  await fixture.build();
  const report = JSON.parse(readFileSync(join(fixture.reportDir, 'candidate.json'), 'utf8'));
  assert.equal(report.sha, SHA_RUN2, 'candidate.json.sha 必须是原冻结产品 SHA');
  assert.equal(report.delivery.productSha, SHA_RUN2);
  assert.equal(report.delivery.governanceSha, SHA_RUN3);

  // 最终发布门禁：productSha 匹配 + governanceSha 匹配才通过；冒充或混用拒绝
  const good = await verifyCandidateBundle({
    directory: fixture.reportDir, version: VERSION, sha: SHA_RUN3, productSha: SHA_RUN2,
    governanceSha: SHA_RUN3, runId: 51800000001, repository: REPO,
    publicKeyPem: fixture.publicKeyPem,
  });
  assert.equal(good.report.sha, SHA_RUN2);
  await assert.rejects(verifyCandidateBundle({
    directory: fixture.reportDir, version: VERSION, sha: SHA_RUN3, productSha: SHA_RUN3,
    governanceSha: SHA_RUN3, runId: 51800000001, repository: REPO,
    publicKeyPem: fixture.publicKeyPem,
  }), /候选 SHA 与请求不一致/u);

  const runOk = {
    id: 51800000001, head_sha: SHA_RUN3, head_branch: 'main',
    path: '.github/workflows/release-candidate.yml', event: 'workflow_dispatch',
    status: 'completed', conclusion: 'success', head_repository: { full_name: REPO },
  };
  const arts = {
    artifacts: [{ name: `creaone-candidate-${VERSION}-${SHA_RUN2}`, expired: false, expires_at: '2027-01-08T00:00:00Z', size_in_bytes: 100 }],
  };
  assert.doesNotThrow(() => verifyCandidateRun({
    run: runOk, artifacts: arts, version: VERSION, sha: SHA_RUN3, productSha: SHA_RUN2,
    governanceSha: SHA_RUN3, runId: 51800000001, repository: REPO,
  }));
  assert.throws(() => verifyCandidateRun({
    run: { ...runOk, head_sha: SHA_RUN2 }, artifacts: arts, version: VERSION, sha: SHA_RUN3,
    productSha: SHA_RUN2, governanceSha: SHA_RUN3, runId: 51800000001, repository: REPO,
  }), /构建 SHA 与请求不一致/u);
});

test('审查闭环 1：真实 ensureCorrelatedRun 普通发布参数 + release.yml 输入校验 Bash 不误判治理恢复', async t => {
  const { parse } = await import('yaml');
  const { ensureCorrelatedRun } = await import('../scripts/release-auto.mjs');
  const capturedArgs = [];
  const mainSha = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/main'], { encoding: 'utf8' }).trim().split(/\s+/)[0];
  await ensureCorrelatedRun({
    workflow: 'release.yml', version: VERSION, sha: mainSha, automationRunId: 8888,
    extraInputs: { candidate_run_id: 51771916341, product_sha: mainSha, dry_run: 'false' },
    dispatchRun: args => { capturedArgs.push(args); },
    sleepImpl: async () => {},
    listRunsImpl: async () => (capturedArgs.length ? [{
      databaseId: 12345, headSha: mainSha, status: 'in_progress',
      displayTitle: `Release v${VERSION} @ ${mainSha} [auto-8888]`,
    }] : []),
  });
  assert.equal(capturedArgs.length, 1);
  const flags = {};
  for (let i = 0; i < capturedArgs[0].length; i += 1) {
    if (capturedArgs[0][i] === '-f') {
      const [k, ...rest] = capturedArgs[0][i + 1].split('=');
      flags[k] = rest.join('=');
    }
  }
  assert.equal(flags.version, VERSION);
  assert.equal(flags.sha, mainSha);
  assert.equal(flags.automation_run_id, '8888');
  assert.equal(flags.governance_sha, undefined, '普通发布不得传 governance_sha');

  const releaseWf = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const checkStep = releaseWf.jobs.verify.steps.find(step => step.name === '校验工作流输入后开始读取标签');
  const work = tempDir(t);
  mkdirSync(join(work, 'scripts'), { recursive: true });
  writeFileSync(join(work, 'scripts/release-policy.mjs'), `
const args = process.argv.slice(2);
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.CALL_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'governance-delta') {
  console.error('治理恢复模式要求 governanceSha 与冻结 productSha 不同');
  process.exit(1);
}
console.log('{}');
`);
  for (const inputGov of ['', SHA_RUN3]) {
    const callLog = join(work, `calls-${inputGov || 'empty'}.log`);
    writeFileSync(callLog, '');
    execFileSync('bash', ['-euo', 'pipefail', '-c', checkStep.run], {
      cwd: work,
      env: {
        ...process.env,
        TARGET_VERSION: VERSION,
        TARGET_SHA: SHA_RUN3,
        PRODUCT_SHA: SHA_RUN3,
        GOVERNANCE_SHA: inputGov || SHA_RUN3,
        GOVERNANCE_INPUT: inputGov,
        CANDIDATE_RUN_ID: '51790630917',
        CALL_LOG: callLog,
      },
    });
    const calls = readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.deepEqual(calls.map(c => c[0]), ['inputs'], `inputGov=${inputGov || '(empty)'} 不应调用 governance-delta`);
  }
});

test('审查闭环 2：真实验证包 51765932581 补齐后选出的全部跨 SHA 目标均经 findStagedCandidate 找到并成功暂存', t => {
  const val2 = readUpgradedValidation(51765932581, t);
  const jobsForRun = loadJobsMap(t);
  const fingerprints = bundleFingerprints(val2.manifest);
  const bundleArtifact = { id: 17841074883, name: `creaone-validation-${VERSION}-${SHA_RUN2}` };
  const candidatesByGate = { linuxFull: [], winFull: [], macFull: [] };
  for (const gate of releaseGates.filter(g => g.suite === 'stability')) {
    candidatesByGate[gate.id] = extractValidationTargetCandidates({
      bundleDirectory: val2.dir, bundleManifest: val2.manifest, bundleRunId: 51765932581,
      bundleArtifact, gate, environment: gateEnvironment(gate, '24.14.0'),
      repository: REPO, now: new Date('2026-12-25T10:40:00Z'), jobsForRun,
    });
  }
  const now = new Date('2026-12-25T10:40:00Z');
  const plan = buildEvidencePlan({
    releaseSha: SHA_RUN3, repository: REPO, nodeVersion: '24.14.0', fingerprints, candidatesByGate, now,
  });
  const downloadRoot = join(tempDir(t), 'staged-out');
  let stagedCount = 0;
  for (const gate of releaseGates.filter(g => g.suite === 'stability')) {
    for (const target of Object.values(plan.gates[gate.id].targets)) {
      assert.equal(target.action, 'reuse');
      // 这些 candidate 只有 rootDirectory、没有 directory，与 resolveOnline 中的 staged[gate.id] 结构一致
      assert.equal(candidatesByGate[gate.id].every(item => !item.directory), true);
      const found = findStagedCandidate(
        candidatesByGate[gate.id], target.selection, `${gate.id}/${target.id}`, target.id,
      );
      assert.ok(found?.candidate, `应找到候选 ${gate.id}/${target.id}`);
      const staged = stageReusedTargetEvidence({
        destinationRoot: downloadRoot, gateId: gate.id, targetId: target.id,
        candidate: found.candidate, artifact: found.artifact,
      });
      assert.ok(existsSync(join(downloadRoot, staged.directory, 'evidence.json')));
      stagedCount += 1;
    }
  }
  assert.equal(stagedCount, allStabilityTargets().length);
});

test('审查闭环 3 与 P2：validation-preflight 在 set -u 下执行真实 Bash 脚本；可复用 Mac 时不申请 macos-15 Runner', async t => {
  const { parse } = await import('yaml');
  const wf = parse(readFileSync(new URL('../.github/workflows/release-candidate.yml', import.meta.url), 'utf8'));
  const vp = wf.jobs['validation-preflight'];
  assert.ok(vp.env?.TARGET_VERSION, 'validation-preflight job 必须定义 TARGET_VERSION');
  assert.ok(vp.env?.TARGET_SHA, 'validation-preflight job 必须定义 TARGET_SHA');
  const checkScript = vp.steps.find(s => s.name === '检查是否已有可复用的冻结验证证据').run;

  for (const hasValidation of [false, true]) {
    const work = tempDir(t);
    const bin = join(work, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'node'), `#!/usr/bin/env bash
if [[ -n "\${HAS_VAL}" ]]; then
  echo '{"runId":51765932581,"artifactName":"creaone-validation"}' > validation-run.json
  exit 0
fi
exit 1
`, { mode: 0o755 });
    const outFile = join(work, 'github-output');
    writeFileSync(outFile, '');
    execFileSync('bash', ['-euo', 'pipefail', '-c', checkScript], {
      cwd: work,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        HAS_VAL: hasValidation ? '1' : '',
        GITHUB_OUTPUT: outFile,
        GITHUB_REPOSITORY: String(vp.env.GITHUB_REPOSITORY).replace('${{ github.repository }}', REPO),
        TARGET_VERSION: String(vp.env.TARGET_VERSION).replace('${{ inputs.version }}', VERSION),
        TARGET_SHA: String(vp.env.TARGET_SHA).replace('${{ inputs.sha }}', SHA_RUN3),
      },
    });
    const out = readFileSync(outFile, 'utf8');
    assert.ok(out.includes(hasValidation ? 'ready=true' : 'ready=false'), out);
  }

  // 保留静态平台契约矩阵（win32-x64 + darwin-arm64），可复用平台由 runs-on 路由回落到 ubuntu-latest
  assert.deepEqual(wf.jobs.candidate.strategy.matrix.include.map(item => item.key).sort(), ['darwin-arm64', 'win32-x64']);
  assert.ok(wf.jobs['candidate-restore']['runs-on'].startsWith('ubuntu'), '恢复原安装包必须在 Linux 执行');
  assert.ok(wf.jobs.candidate['runs-on'].includes('package_keys'), 'candidate 的 runs-on 必须按 package_keys 路由');
  // GitHub job.if 不支持 matrix 上下文；runs-on 用 package_keys 决定平台 Runner 或回落 ubuntu-latest
  assert.ok(String(wf.jobs.candidate.if).includes('needs.candidate-restore.result'), wf.jobs.candidate.if);
  const runsOnExpr = wf.jobs.candidate['runs-on'].match(/^\$\{\{\s*(.+)\s*\}\}$/)?.[1];
  assert.ok(runsOnExpr, `runs-on 应为 GitHub 表达式：${wf.jobs.candidate['runs-on']}`);
  const evalRunsOn = (keys, matrix) => Function('packageKeys', 'matrix', `
    const contains = (arr, key) => arr.includes(key);
    const fromJSON = s => JSON.parse(s);
    const needs = { preflight: { outputs: { package_keys: JSON.stringify(packageKeys) } } };
    return (${runsOnExpr});
  `)(keys, matrix);
  const macMatrix = { key: 'darwin-arm64', os: 'macos-15' };
  const winMatrix = { key: 'win32-x64', os: 'windows-latest' };
  assert.equal(evalRunsOn(['win32-x64'], macMatrix), 'ubuntu-latest', 'Mac 可复用时 runs-on 解析为 ubuntu-latest，不申请 macos-15 Runner');
  assert.equal(evalRunsOn(['darwin-arm64'], macMatrix), 'macos-15');
  assert.equal(evalRunsOn([], winMatrix), 'ubuntu-latest');

  const reuseStep = wf.jobs.preflight.steps.find(s => s.id === 'reuse');
  const mockDir = tempDir(t);
  const runReuse = (jobsList, reuseRunId = '51756321982') => {
    const outFile = join(mockDir, `out-${Math.random().toString(36).slice(2)}`);
    writeFileSync(outFile, '');
    const mockGhFn = `
gh() {
  if [[ "$1" == "api" ]]; then
    if [[ "$2" == *jobs* ]]; then
      echo "{\\"jobs\\":$MOCK_JOBS_JSON}"
    else
      echo "{\\"head_sha\\":\\"$TARGET_SHA\\",\\"path\\":\\".github/workflows/release-candidate.yml\\",\\"head_branch\\":\\"main\\"}"
    fi
    return 0
  fi
  if [[ "$1" == "run" && "$2" == "download" ]]; then
    local dir=""
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--dir" ]]; then dir="$2"; shift; fi
      shift
    done
    mkdir -p "$dir/candidate-input-win32-x64/assets" "$dir/candidate-input-win32-x64/reports"
    mkdir -p "$dir/candidate-input-darwin-arm64/assets" "$dir/candidate-input-darwin-arm64/reports"
    touch "$dir/candidate-input-win32-x64/assets/a.exe" "$dir/candidate-input-darwin-arm64/assets/a.dmg"
    return 0
  fi
  return 0
}
`;
    execFileSync('bash', ['-euo', 'pipefail', '-c', `${mockGhFn}\n${reuseStep.run}`], {
      cwd: mockDir,
      env: {
        ...process.env,
        GITHUB_OUTPUT: outFile,
        GITHUB_REPOSITORY: REPO,
        TARGET_SHA: SHA_RUN1,
        TARGET_VERSION: VERSION,
        REUSE_RUN_ID: reuseRunId,
        MOCK_JOBS_JSON: JSON.stringify(jobsList),
      },
    });
    const outputs = {};
    for (const line of readFileSync(outFile, 'utf8').trim().split('\n')) {
      const [k, ...rest] = line.split('=');
      outputs[k] = rest.join('=');
    }
    return outputs;
  };
  const winOkJob = { status: 'completed', conclusion: 'success', name: 'candidate (win32-x64, windows-latest)' };
  const macCancelJob = { status: 'completed', conclusion: 'cancelled', name: 'candidate (darwin-arm64, macos-15)' };

  const outA = runReuse([winOkJob, macCancelJob]);
  // Windows 已成功可复用、Mac 未分配取消需重打：矩阵只含 darwin-arm64，win32-x64 不重新打包
  assert.equal(outA.run_win, 'false');
  assert.equal(outA.run_mac, 'true');
  assert.deepEqual(JSON.parse(outA.package_keys), ['darwin-arm64']);

  // Mac 已成功可复用、Windows 未成功需重打：矩阵只含 win32-x64，绝不创建 macos-15 打包 job
  const outMacReused = runReuse([{ status: 'completed', conclusion: 'failure', name: 'candidate (win32-x64, windows-latest)' }, { status: 'completed', conclusion: 'success', name: 'candidate (darwin-arm64, macos-15)' }]);
  assert.equal(outMacReused.run_win, 'true');
  assert.equal(outMacReused.run_mac, 'false');
  const matrixMacReused = JSON.parse(outMacReused.package_keys);
  assert.deepEqual(matrixMacReused, ['win32-x64']);
  assert.ok(!matrixMacReused.includes('darwin-arm64'), 'Mac 可复用时待打包列表不得含 darwin-arm64');
  // 直接验证 GitHub 表达式语义：package_keys 不含 darwin-arm64 时 job 级 if 跳过，不创建 macOS Runner
  // 检查所有打包/验收步骤均受 SHOULD_PACKAGE 条件保护
  const guardedSteps = wf.jobs.candidate.steps.filter(step =>
    step.run && !String(step.if || '').includes('SHOULD_PACKAGE'));
  assert.deepEqual(guardedSteps, [], '所有 shell 打包/验收步骤必须检查 SHOULD_PACKAGE');

  const outB = runReuse([winOkJob, { status: 'completed', conclusion: 'success', name: 'candidate (darwin-arm64, macos-15)' }]);
  assert.deepEqual(JSON.parse(outB.package_keys), []);

  const outC = runReuse([], '');
  assert.deepEqual(JSON.parse(outC.package_keys), ['win32-x64', 'darwin-arm64']);
});

test('审查闭环 4：治理恢复经真实 ensureCorrelatedRun 派发的候选与发布请求均含必填 version 且 sha 为产品冻结 SHA', async () => {
  const { ensureCorrelatedRun } = await import('../scripts/release-auto.mjs');
  const mainSha = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/main'], { encoding: 'utf8' }).trim().split(/\s+/)[0];
  const govSha = mainSha;
  const productSha = SHA_RUN2;
  const parsedDispatches = [];
  for (const [wf, dispatchInputs] of [
    ['release-candidate.yml', { sha: productSha, governance_sha: govSha, reuse_candidate_run_id: '51756321982' }],
    ['release.yml', { sha: productSha, product_sha: productSha, governance_sha: govSha, candidate_run_id: 51790630917, dry_run: 'false' }],
  ]) {
    let rawArgs = null;
    await ensureCorrelatedRun({
      workflow: wf, version: VERSION, sha: govSha, automationRunId: 7777,
      dispatchInputs,
      listRunsImpl: async () => (rawArgs ? [{
        databaseId: 990001, headSha: govSha, status: 'in_progress',
        displayTitle: `[auto-7777] ${wf}`,
      }] : []),
      dispatchRun: args => {
        rawArgs = args;
        parsedDispatches.push(args);
      },
      sleepImpl: async () => {},
    });
  }
  assert.equal(parsedDispatches.length, 2);
  for (const args of parsedDispatches) {
    const fields = {};
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '-f') {
        const [k, ...rest] = args[i + 1].split('=');
        assert.equal(Object.hasOwn(fields, k), false, `重复 -f 字段会导致歧义：${k}`);
        fields[k] = rest.join('=');
      }
    }
    assert.equal(fields.version, VERSION, `派发缺少必填 version：${JSON.stringify(fields)}`);
    assert.equal(fields.sha, productSha);
    assert.equal(fields.governance_sha, govSha);
    assert.equal(fields.automation_run_id, '7777');
  }
});

test('审查闭环 5：全 workflow 表达式与 actionlint 语法检查，candidate 正常/单端复用/双端复用/失败取消分支', () => {
  const workflowsDir = fileURLToPath(new URL('../.github/workflows/', import.meta.url));
  for (const file of readdirSync(workflowsDir).filter(name => /\.ya?ml$/u.test(name))) {
    assert.ok(verifyWorkflowFileExpressions(join(workflowsDir, file)) > 0, `${file} 应包含已校验的表达式`);
  }
  // 验证解析器能拒绝本次修复的 8 处非法括号形态
  assert.throws(() => parseWorkflowExpression("env.SHOULD_PACKAGE == 'true' && (matrix.target ==) 'mac'"));
  assert.throws(() => parseWorkflowExpression("env.SHOULD_PACKAGE == 'true' && (success() && env.SHOULD_PACKAGE ==) 'true'"));

  // 若本机安装 actionlint，则执行完整 GitHub Actions workflow 语法检查（屏蔽仓库既有 shellcheck warning）
  try {
    execFileSync('actionlint', ['-shellcheck=', ...readdirSync(workflowsDir).filter(n => /\.ya?ml$/u.test(n)).map(n => join(workflowsDir, n))], { stdio: 'pipe' });
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`actionlint 工作流检查失败：${error.stdout || error.message}`, { cause: error });
  }

  const wf = parse(readFileSync(join(workflowsDir, 'release-candidate.yml'), 'utf8'));
  const cand = wf.jobs.candidate;
  assert.deepEqual(cand.needs, ['preflight', 'candidate-restore']);

  // 按 GitHub 官方 needs 规则模拟 job 级 if：含 always() 且显式允许 success/skipped，拒绝 failure/cancelled
  const evalJobIf = (job, needsMap) => {
    const raw = String(job.if);
    return evaluateWorkflowExpression(raw, {
      status: 'success',
      needs: Object.fromEntries(Object.entries(needsMap).map(([k, v]) => [k, { result: v.result, outputs: v.outputs || {} }])),
      matrix: { key: 'win32-x64', os: 'windows-latest', target: 'win' },
    });
  };
  const runScenario = ({ label, runWin, runMac, restoreResult }) => {
    const preflight = {
      result: 'success',
      outputs: { run_win: String(runWin), run_mac: String(runMac), package_keys: JSON.stringify([
        ...(runWin ? ['win32-x64'] : []), ...(runMac ? ['darwin-arm64'] : []),
      ]) },
    };
    const restore = { result: restoreResult };
    const candidateRuns = evalJobIf(cand, { preflight, 'candidate-restore': restore });
    const runsOnFor = matrix => evaluateWorkflowExpression(
      String(cand['runs-on']).replace(/^\$\{\{|\}\}$/gu, ''),
      { needs: { preflight }, matrix },
    );
    const matrixResults = [];
    for (const matrix of cand.strategy.matrix.include) {
      const jobResult = candidateRuns ? 'success' : (restoreResult === 'skipped' ? 'skipped' : restoreResult);
      matrixResults.push({ matrix, jobResult, shouldPackage: evaluateWorkflowExpression('contains(fromJSON(needs.preflight.outputs.package_keys), matrix.key)', { needs: { preflight }, matrix }) });
    }
    const downstreamNeeds = {
      preflight: { result: 'success' },
      candidate: { result: matrixResults.some(item => item.jobResult === 'failure') ? 'failure' : (candidateRuns ? 'success' : 'skipped') },
      'candidate-restore': { result: restoreResult },
      'validation-preflight': { result: 'success' },
      'sign-candidate-manifest': { result: 'success' },
    };
    const signIf = evalJobIf(wf.jobs['sign-candidate-manifest'], downstreamNeeds);
    const assembleIf = evalJobIf(wf.jobs.assemble, { ...downstreamNeeds, 'sign-candidate-manifest': { result: signIf ? 'success' : 'failure' } });
    return { label, candidateRuns, runsOnFor, matrixResults, signIf, assembleIf };
  };

  // 1) 首次正常发版：无复用，candidate-restore 因 run_win/run_mac 均为 true 而 skipped，candidate 必须继续打包
  const normal = runScenario({ label: 'normal', runWin: true, runMac: true, restoreResult: 'skipped' });
  assert.equal(normal.candidateRuns, true, `正常发版不得因 candidate-restore skipped 跳过 candidate：${wf.jobs.candidate.if}`);
  // 反向对照：GitHub 隐式 success() 语义下，无 always() 的 if 在任一 needs skipped 时整体跳过
  const implicitSuccessGate = (expr, needsResults) => needsResults.every(r => r === 'success')
    && evaluateWorkflowExpression(expr, { needs: { preflight: { result: 'success' } } });
  assert.equal(implicitSuccessGate("needs.preflight.result == 'success'", ['success', 'skipped']), false);
  assert.equal(implicitSuccessGate("needs.preflight.result == 'success'", ['success', 'success']), true);
  assert.equal(normal.runsOnFor({ key: 'win32-x64', os: 'windows-latest' }), 'windows-latest');
  assert.equal(normal.runsOnFor({ key: 'darwin-arm64', os: 'macos-15' }), 'macos-15');
  assert.deepEqual(normal.matrixResults.map(m => m.shouldPackage), [true, true]);
  assert.equal(normal.signIf, true);
  assert.equal(normal.assembleIf, true);

  // 2) 单端复用（Mac 复用、Win 重打；以及 Win 复用、Mac 重打）
  for (const [runWin, runMac, expectedRunners] of [
    [true, false, ['windows-latest', 'ubuntu-latest']],
    [false, true, ['ubuntu-latest', 'macos-15']],
  ]) {
    const partial = runScenario({ label: 'partial', runWin, runMac, restoreResult: 'success' });
    assert.equal(partial.candidateRuns, true);
    assert.deepEqual(partial.matrixResults.map(m => partial.runsOnFor(m.matrix)), expectedRunners);
    assert.deepEqual(partial.matrixResults.map(m => m.shouldPackage), [runWin, runMac]);
    assert.equal(partial.signIf, true);
    assert.equal(partial.assembleIf, true);
  }

  // 3) 双端复用：restore 成功，两端 candidate 均跳过打包在 ubuntu-latest 完成
  const bothReused = runScenario({ label: 'both-reused', runWin: false, runMac: false, restoreResult: 'success' });
  assert.equal(bothReused.candidateRuns, true);
  assert.deepEqual(bothReused.matrixResults.map(m => bothReused.runsOnFor(m.matrix)), ['ubuntu-latest', 'ubuntu-latest']);
  assert.deepEqual(bothReused.matrixResults.map(m => m.shouldPackage), [false, false]);
  assert.equal(bothReused.signIf, true);
  assert.equal(bothReused.assembleIf, true);

  // 4) restore 真实失败或取消：candidate 与下游 sign/assemble 均不得继续
  for (const badResult of ['failure', 'cancelled']) {
    const failed = runScenario({ label: badResult, runWin: true, runMac: false, restoreResult: badResult });
    assert.equal(failed.candidateRuns, false, `restore ${badResult} 时不得继续 candidate`);
    assert.equal(failed.signIf, false, `restore ${badResult} 时不得继续签名`);
    assert.equal(failed.assembleIf, false, `restore ${badResult} 时不得继续 assemble`);
  }
});
