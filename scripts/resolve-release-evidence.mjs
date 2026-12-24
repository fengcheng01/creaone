import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  evidenceArtifactName,
  selectReusableEvidence,
  verifyEvidenceManifest,
} from './evidence-ledger.mjs';
import { computeStabilityFingerprint } from './stability-fingerprint.mjs';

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

export function buildEvidencePlan({
  releaseSha,
  repository,
  nodeVersion,
  fingerprint,
  candidatesByGate,
  now = new Date(),
}) {
  const gates = {};
  for (const gate of releaseGates) {
    const environment = gateEnvironment(gate, nodeVersion);
    const selected = selectReusableEvidence({
      releaseSha,
      suite: gate.suite,
      platform: gate.platform,
      arch: gate.arch,
      environment,
      fingerprint,
      candidates: candidatesByGate[gate.id] || [],
      repository,
      now,
    });
    gates[gate.id] = {
      ...gate,
      environment,
      action: selected.selected ? 'reuse' : 'run',
      selection: selected.selected,
      rejected: selected.rejected,
    };
  }
  return {
    schemaVersion: 1,
    kind: 'creaone-release-evidence-plan',
    releaseSha,
    repository,
    createdAt: now.toISOString(),
    fingerprint,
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

function discoverArtifacts(repository, workflowRuns, platform, arch, suite, fingerprint, now) {
  const name = evidenceArtifactName(platform, arch, suite, fingerprint);
  const oldest = now.getTime() - 14 * 86_400_000;
  const eligibleRuns = new Map(workflowRuns
    .filter(run => run.status === 'completed' && run.conclusion === 'success'
      && run.head_branch === 'main'
      && Date.parse(run.created_at) >= oldest)
    .map(run => [Number(run.id), run]));
  const artifacts = githubJson(
    `repos/${repository}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`,
  ).artifacts || [];
  return artifacts
    .filter(item => !item.expired && Date.parse(item.expires_at) > now.getTime()
      && eligibleRuns.has(Number(item.workflow_run?.id)))
    .map(artifact => ({
      run: eligibleRuns.get(Number(artifact.workflow_run.id)),
      artifact,
      name,
    }));
}

async function loadCandidate({
  repository,
  artifact,
  name,
  gate,
  environment,
  fingerprint,
  now,
  expectedSourceSha,
}) {
  const temporary = await mkdtemp(join(tmpdir(), 'creaone-evidence-'));
  try {
    gh([
      'run', 'download', String(artifact.workflow_run?.id || artifact.runId || ''),
      '--repo', repository, '--name', name, '--dir', temporary,
    ]);
    const manifest = JSON.parse(readFileSync(join(temporary, 'evidence.json'), 'utf8'));
    assert.equal(manifest.sourceSha, expectedSourceSha, '证据 source SHA 与所属运行不一致');
    assert.equal(manifest.workflow, '.github/workflows/ci.yml', '证据不是由 CreaOne CI 生成');
    await verifyEvidenceManifest({
      manifest,
      suite: gate.suite,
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

async function resolveOnline({ releaseSha, repository, nodeVersion, downloadDir, now = new Date() }) {
  if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
    throw new Error('解析发布证据需要 GH_TOKEN');
  }
  const fingerprint = computeStabilityFingerprint();
  const workflowRuns = githubJson(
    `repos/${repository}/actions/workflows/ci.yml/runs?per_page=40`,
  ).workflow_runs || [];
  const candidatesByGate = {};
  const staged = {};
  for (const gate of releaseGates) {
    const discovered = discoverArtifacts(
      repository, workflowRuns, gate.platform, gate.arch, gate.suite, fingerprint, now,
    );
    const environment = gateEnvironment(gate, nodeVersion);
    const candidates = [];
    for (const item of discovered) {
      const artifactWithRunId = {
        ...item.artifact,
        workflow_run: { id: item.run.id },
      };
      const loaded = await loadCandidate({
        repository,
        artifact: artifactWithRunId,
        name: item.name,
        gate,
        environment,
        fingerprint,
        now,
        expectedSourceSha: item.run.head_sha,
      });
      if (loaded.manifest) {
        candidates.push({ manifest: loaded.manifest, artifact: artifactWithRunId, directory: loaded.directory });
      } else {
        candidates.push({ error: loaded.error, artifact: artifactWithRunId });
      }
    }
    candidatesByGate[gate.id] = candidates.filter(item => item.manifest);
    staged[gate.id] = candidates;
  }
  const plan = buildEvidencePlan({
    releaseSha,
    repository,
    nodeVersion,
    fingerprint,
    candidatesByGate,
    now,
  });
  for (const gate of releaseGates) {
    const selection = plan.gates[gate.id].selection;
    if (!selection) continue;
    const candidate = staged[gate.id].find(item => item.manifest?.runId === selection.runId);
    const destination = join(resolve(downloadDir), gate.id);
    rmSync(destination, { recursive: true, force: true });
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(candidate.directory, destination, { recursive: true });
    plan.gates[gate.id].directory = destination;
  }
  for (const gate of releaseGates) {
    for (const candidate of staged[gate.id]) {
      if (candidate.directory) rmSync(candidate.directory, { recursive: true, force: true });
    }
  }
  return plan;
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
    for (const gate of releaseGates) outputs[`run_${gate.id}`] = String(plan.gates[gate.id].action === 'run');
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
