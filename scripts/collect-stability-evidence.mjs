import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStabilityEvidenceManifest } from './evidence-ledger.mjs';
import { verifyStabilityTargetEvidence } from './stability-evidence.mjs';
import { computeStabilityTargetFingerprints } from './stability-fingerprint.mjs';

function options(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

export async function collectStabilityEvidence({
  reportPath,
  platform,
  arch,
  nodeVersion,
  runnerImage,
  outputRoot,
  gateId,
  repository = process.env.GITHUB_REPOSITORY,
  workflow = process.env.GITHUB_WORKFLOW_REF?.split('@')[0] || process.env.CREAONE_EVIDENCE_WORKFLOW,
  runId = process.env.GITHUB_RUN_ID,
  runAttempt = process.env.GITHUB_RUN_ATTEMPT || '1',
  jobKey = process.env.GITHUB_JOB,
  jobName = process.env.CREAONE_EVIDENCE_JOB_NAME || jobKey,
  sourceSha = process.env.GITHUB_SHA,
  jobId = process.env.CREAONE_EVIDENCE_JOB_ID || null,
  allowPartial = false,
  fingerprints = computeStabilityTargetFingerprints(),
}) {
  const directory = dirname(resolve(reportPath));
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.equal(report.schemaVersion, 1, '稳定性运行报告版本不符');
  assert.equal(report.platform, platform, '稳定性运行报告平台不符');
  assert.equal(report.arch, arch, '稳定性运行报告架构不符');
  if (!allowPartial) {
    assert.equal(report.status, 'passed', '稳定性运行报告未通过，禁止生成通过证据');
  }
  assert.ok(Array.isArray(report.targets) && report.targets.length, '稳定性运行报告缺少测试目标');
  assert.notEqual(resolve(outputRoot), directory, '稳定性证据输出目录不能覆盖运行报告目录');
  rmSync(resolve(outputRoot), { recursive: true, force: true });
  mkdirSync(resolve(outputRoot), { recursive: true });
  const targetFingerprints = fingerprints?.stability?.win32 && fingerprints?.stability?.darwin
    ? fingerprints.stability
    : fingerprints;
  const targets = [];
  for (const target of report.targets) {
    const summaryName = `stability-target-${platform}-${arch}-${target.id}.json`;
    const summaryPath = join(directory, summaryName);
    const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
    if (allowPartial && summary.status !== 'passed') continue;
    await verifyStabilityTargetEvidence({
      report: summary,
      platform,
      arch,
      loadIteration: name => JSON.parse(readFileSync(join(directory, name), 'utf8')),
    });
    const fingerprint = targetFingerprints?.[platform]?.[target.id];
    assert.ok(fingerprint, `缺少稳定性目标指纹：${platform}/${target.id}`);
    const copiedFiles = [];
    for (const name of [summaryName, ...summary.iterationReports]) {
      const destination = join(resolve(outputRoot), name);
      copyFileSync(join(directory, name), destination);
      copiedFiles.push(name);
    }
    targets.push({ target, fingerprint, files: copiedFiles });
  }
  if (!targets.length) {
    assert.equal(allowPartial, true, '稳定性运行报告没有任何通过目标');
    return null;
  }
  const manifest = await createStabilityEvidenceManifest({
    gateId,
    platform,
    arch,
    sourceSha,
    repository,
    workflow,
    runId,
    runAttempt,
    jobId,
    jobKey,
    jobName,
    environment: { platform, arch, nodeVersion, runnerImage },
    targets,
    directory: resolve(outputRoot),
  });
  writeFileSync(join(resolve(outputRoot), 'evidence.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

async function main() {
  const values = options(process.argv.slice(2));
  const manifest = await collectStabilityEvidence({
    reportPath: values.report,
    platform: values.platform,
    arch: values.arch,
    nodeVersion: values['node-version'],
    runnerImage: values['runner-image'],
    outputRoot: values['output-root'],
    gateId: values['gate-id'],
    repository: values.repository,
    workflow: values.workflow,
    runId: values['run-id'],
    runAttempt: values['run-attempt'],
    jobKey: values['job-key'],
    jobName: values['job-name'],
    sourceSha: values.sha,
    jobId: values['job-id'],
    allowPartial: values['allow-partial'] === 'true',
  });
  console.log(JSON.stringify({
    ok: true,
    platform: manifest?.platform || values.platform,
    targets: manifest ? Object.keys(manifest.targets) : [],
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
