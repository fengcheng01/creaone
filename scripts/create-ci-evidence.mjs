import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEvidenceManifest } from './evidence-ledger.mjs';
import { computeFullEvidenceFingerprint } from './stability-fingerprint.mjs';

function options(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

export async function createCiEvidence({
  suite,
  gateId,
  platform,
  arch,
  nodeVersion,
  runnerImage,
  files,
  output,
  repository = process.env.GITHUB_REPOSITORY,
  workflow = process.env.GITHUB_WORKFLOW_REF?.split('@')[0] || process.env.CREAONE_EVIDENCE_WORKFLOW,
  runId = process.env.GITHUB_RUN_ID,
  runAttempt = process.env.GITHUB_RUN_ATTEMPT || '1',
  jobKey = process.env.GITHUB_JOB,
  jobName = process.env.CREAONE_EVIDENCE_JOB_NAME || jobKey,
  sourceSha = process.env.GITHUB_SHA,
  jobId = process.env.CREAONE_EVIDENCE_JOB_ID || null,
}) {
  if (!repository || !workflow || !runId || !jobKey || !sourceSha) {
    throw new Error('创建 CI 证据需要 GitHub workflow、run、job 与 source SHA 上下文');
  }
  if (suite !== 'full') throw new Error('稳定性证据按目标由 collect-stability-evidence.mjs 生成');
  const fingerprint = computeFullEvidenceFingerprint();
  const manifest = await createEvidenceManifest({
    suite,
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
    fingerprint,
    files,
  });
  await mkdir(dirname(resolve(output)), { recursive: true });
  await writeFile(resolve(output), JSON.stringify(manifest, null, 2) + '\n');
  if (process.env.GITHUB_OUTPUT) {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(process.env.GITHUB_OUTPUT, `fingerprint_short=${manifest.fingerprint.value.slice(0, 16)}\n`);
  }
  return manifest;
}

async function main() {
  const values = options(process.argv.slice(2));
  const files = String(values.files || '').split(/\r?\n|,/u).filter(Boolean);
  const manifest = await createCiEvidence({
    suite: values.suite,
    gateId: values['gate-id'],
    platform: values.platform,
    arch: values.arch,
    nodeVersion: values['node-version'],
    runnerImage: values['runner-image'],
    files,
    output: values.output,
    repository: values.repository,
    workflow: values.workflow,
    runId: values['run-id'],
    runAttempt: values['run-attempt'],
    jobKey: values['job-key'],
    jobName: values['job-name'],
    sourceSha: values.sha,
    jobId: values['job-id'],
  });
  console.log(`CI 证据已生成：${values.output} (${manifest.suite} ${manifest.platform}/${manifest.arch})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
