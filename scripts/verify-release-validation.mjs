import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  analyzeReleaseTiming,
  executionFingerprint,
  verifyReleaseAttempts,
} from './release-timing.mjs';

const fullSha = /^[a-f0-9]{40}$/u;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const positiveInteger = /^[1-9]\d*$/u;

export const requiredReleaseValidationJobs = [
  'preflight',
  'linux-full',
  'full (win32-x64)',
  'full (darwin-arm64)',
  'stability (win32-x64)',
  'stability (darwin-arm64)',
  'rehearsal',
];

export const requiredValidationEvidenceArtifacts = [];

export function expectedValidationArtifactName(version, sha) {
  return `creaone-validation-${version}-${sha}`;
}

function assertReleaseInputs({ version, sha, repository }) {
  assert.match(String(version), /^[0-9][0-9A-Za-z.+-]*$/u, '验证版本号格式无效');
  assert.ok(String(version).length <= 128, '验证版本号过长');
  assert.match(String(sha), fullSha, '验证 SHA 格式无效');
  assert.match(String(repository), repositoryPattern, '验证仓库格式无效');
}

function durationBetween(start, end) {
  if (!start || !end) return null;
  const value = Date.parse(end) - Date.parse(start);
  return Number.isFinite(value) ? Math.max(0, value) : null;
}

function assertValidationRunIdentity(run, { sha, repository }) {
  assert.equal(run.head_sha, sha, '验证 run 的 SHA 与冻结 SHA 不一致');
  assert.equal(run.head_branch, 'main', '验证 run 不是从 main 触发');
  assert.equal(run.head_repository?.full_name, repository, '验证 run 仓库不符');
  assert.equal(run.path, '.github/workflows/release-validation.yml', '验证 run 不是 release-validation 工作流');
  assert.equal(run.event, 'workflow_dispatch', '验证 run 不是人工触发');
}

export function selectReleaseValidationRun(runs, { sha, repository }) {
  assert.match(String(sha), fullSha, '验证门禁需要 40 位小写十六进制 SHA');
  assert.match(String(repository), repositoryPattern, '验证门禁仓库格式无效');
  const matching = runs
    .filter(run =>
      run.head_sha === sha
      && run.head_branch === 'main'
      && run.head_repository?.full_name === repository
      && run.path === '.github/workflows/release-validation.yml'
      && run.event === 'workflow_dispatch')
    .sort((left, right) => {
      const time = Date.parse(right.created_at) - Date.parse(left.created_at);
      return time || Number(right.id) - Number(left.id);
    });
  if (!matching.length) {
    throw new Error(`冻结 SHA ${sha} 没有对应的 release-validation run；请先完成双平台验证`);
  }
  return matching[0];
}

export function verifyReleaseValidationRun({
  run,
  artifacts,
  version,
  sha,
  repository,
  now = new Date(),
}) {
  assertReleaseInputs({ version, sha, repository });
  assertValidationRunIdentity(run, { sha, repository });
  assert.equal(run.status, 'completed', `验证 run #${run.id} 尚未完成（status=${run.status}）`);
  assert.equal(run.conclusion, 'success', `验证 run #${run.id} 未成功（conclusion=${run.conclusion}）`);
  const artifactName = expectedValidationArtifactName(version, sha);
  const artifact = artifacts.artifacts?.find(item => item.name === artifactName);
  assert.ok(artifact, `验证 run #${run.id} 缺少通过证据 ${artifactName}`);
  assert.equal(artifact.expired, false, `验证证据 ${artifactName} 已过期，必须重新验证`);
  assert.ok(Date.parse(artifact.expires_at) > now.getTime(), `验证证据 ${artifactName} 已过期，必须重新验证`);
  assert.ok(artifact.size_in_bytes > 0, `验证证据 ${artifactName} 为空`);
  if (artifact.workflow_run?.id !== undefined) {
    assert.equal(String(artifact.workflow_run.id), String(run.id), '验证证据不属于所选验证 run');
  }
  return {
    ok: true,
    version,
    sha,
    repository,
    runId: Number(run.id),
    runAttempt: Number(run.run_attempt || 1),
    runUrl: run.html_url,
    artifactId: Number(artifact.id),
    artifactName,
  };
}

export function selectReusableValidationJobRecords(attempts) {
  const ordered = [...attempts].sort((left, right) => left.attempt - right.attempt);
  const records = [];
  for (const name of requiredReleaseValidationJobs) {
    const executions = [];
    for (const attempt of ordered) {
      const matches = (attempt.jobs || []).filter(job => job.name === name);
      if (!matches.length) continue;
      assert.equal(matches.length, 1, `验证 attempt ${attempt.attempt} 中作业重复：${name}`);
      const job = matches[0];
      const fingerprint = executionFingerprint(job);
      if (executions.at(-1)?.fingerprint === fingerprint) continue;
      executions.push({ attempt: attempt.attempt, job, fingerprint });
    }
    const selectedExecution = executions.at(-1);
    const selected = selectedExecution?.job;
    const selectedAttempt = selectedExecution?.attempt;
    assert.ok(selected, `验证 run 缺少必需作业：${name}`);
    assert.equal(selected.status, 'completed',
      `验证必需作业 ${name} 的最新一次运行尚未完成（attempt=${selectedAttempt}, status=${selected.status}）`);
    assert.equal(selected.conclusion, 'success',
      `验证必需作业 ${name} 的最新一次运行未通过（attempt=${selectedAttempt}, conclusion=${selected.conclusion}）`);
    records.push({ name, attempt: selectedAttempt, job: selected });
  }
  return records;
}

export function collectReusableValidationJobs(attempts) {
  return selectReusableValidationJobRecords(attempts).map(({ name, attempt, job }) => ({
    name,
    id: Number(job.id),
    attempt,
    status: job.status,
    conclusion: job.conclusion,
    runnerName: job.runner_name || '',
    queueMs: durationBetween(job.created_at, job.started_at),
    durationMs: durationBetween(job.started_at, job.completed_at),
  }));
}

export function verifyValidationManifest({
  manifest,
  version,
  sha,
  repository,
  runId,
}) {
  assertReleaseInputs({ version, sha, repository });
  if (manifest.schemaVersion === 2) {
    assert.equal(manifest.kind, 'creaone-release-validation', '验证证据类型不符');
    assert.equal(manifest.status, 'passed', '验证证据未处于 passed 状态');
    assert.equal(manifest.version, version, '验证证据版本不符');
    assert.equal(manifest.sha, sha, '验证证据 SHA 不符');
    assert.equal(manifest.repository, repository, '验证证据仓库不符');
    assert.match(String(manifest.runId), positiveInteger, '验证证据 run ID 无效');
    if (runId !== undefined) assert.equal(String(manifest.runId), String(runId), '验证证据 run ID 不一致');
    assert.ok(Number.isInteger(manifest.runAttempt) && manifest.runAttempt >= 1,
      '验证证据 run attempt 无效');
    assert.ok(!Number.isNaN(Date.parse(manifest.createdAt)), '验证证据创建时间无效');
    assert.match(manifest.fingerprint?.value, /^[a-f0-9]{64}$/u, '验证证据源码指纹无效');
    const gateIds = ['linuxFull', 'winFull', 'macFull', 'winStability', 'macStability'];
    assert.ok(Array.isArray(manifest.gates), '验证证据缺少门禁列表');
    assert.deepEqual(manifest.gates.map(gate => gate.id).sort(), [...gateIds].sort(),
      '验证证据门禁集合不完整');
    for (const gate of manifest.gates) {
      assert.equal(gate.status, 'passed', `验证证据门禁未通过：${gate.id}`);
      assert.equal(gate.releaseSha, sha, `验证证据 release SHA 不一致：${gate.id}`);
      assert.match(gate.sourceSha, fullSha, `验证证据 source SHA 无效：${gate.id}`);
      assert.equal(gate.basis, gate.sourceSha === sha ? 'same-sha' : 'content-fingerprint',
        `验证证据复用依据不一致：${gate.id}`);
      if (gate.sourceSha !== sha) {
        assert.equal(gate.suite, 'stability', `非稳定性证据不得跨 SHA 复用：${gate.id}`);
        assert.equal(gate.fingerprint?.value, manifest.fingerprint.value,
          `跨 SHA 稳定性证据指纹不一致：${gate.id}`);
      }
      assert.ok(gate.workflow && gate.runId && gate.jobKey, `验证证据缺少来源记录：${gate.id}`);
    }
    assert.ok(Array.isArray(manifest.files), '验证证据缺少文件摘要列表');
    const paths = new Set();
    for (const file of manifest.files) {
      assert.equal(paths.has(file.path), false, `验证证据文件重复：${file.path}`);
      paths.add(file.path);
      assert.match(file.sha256, /^[a-f0-9]{64}$/u, `验证证据文件摘要无效：${file.path}`);
      assert.ok(Number.isInteger(file.size) && file.size > 0, `验证证据文件大小无效：${file.path}`);
    }
    assert.equal(manifest.timing?.attemptAudit?.ok, true,
      '验证证据缺少通过的同 SHA attempt 重跑审计');
    assert.deepEqual(manifest.timing.attemptAudit.violations || [], [],
      '验证证据包含无故重跑记录');
    return manifest;
  }
  assert.equal(manifest.schemaVersion, 1, '验证证据 schema 不受支持');
  assert.equal(manifest.kind, 'creaone-release-validation', '验证证据类型不符');
  assert.equal(manifest.status, 'passed', '验证证据未处于 passed 状态');
  assert.equal(manifest.version, version, '验证证据版本不符');
  assert.equal(manifest.sha, sha, '验证证据 SHA 不符');
  assert.equal(manifest.repository, repository, '验证证据仓库不符');
  assert.match(String(manifest.runId), positiveInteger, '验证证据 run ID 无效');
  if (runId !== undefined) {
    assert.equal(String(manifest.runId), String(runId), '验证证据 run ID 与候选记录不一致');
  }
  assert.ok(Number.isInteger(manifest.runAttempt) && manifest.runAttempt >= 1,
    '验证证据 run attempt 无效');
  assert.ok(!Number.isNaN(Date.parse(manifest.createdAt)), '验证证据创建时间无效');
  assert.ok(Array.isArray(manifest.requiredJobs), '验证证据缺少必需作业列表');
  const byName = new Map();
  for (const job of manifest.requiredJobs) {
    assert.equal(byName.has(job.name), false, `验证证据作业重复：${job.name}`);
    byName.set(job.name, job);
  }
  for (const name of requiredReleaseValidationJobs) {
    const job = byName.get(name);
    assert.ok(job, `验证证据缺少必需作业：${name}`);
    assert.equal(job.status, 'completed', `验证证据作业未完成：${name}`);
    assert.equal(job.conclusion, 'success', `验证证据作业未通过：${name}`);
    assert.match(String(job.id), positiveInteger, `验证证据作业 ID 无效：${name}`);
    assert.match(String(job.attempt), positiveInteger, `验证证据作业 attempt 无效：${name}`);
  }
  assert.equal(manifest.requiredJobs.length, requiredReleaseValidationJobs.length,
    '验证证据必需作业数量不符');
  assert.equal(manifest.timing?.attemptAudit?.ok, true,
    '验证证据缺少通过的同 SHA attempt 重跑审计');
  assert.deepEqual(manifest.timing.attemptAudit.violations || [], [],
    '验证证据包含无故重跑已成功作业的记录');
  return manifest;
}

async function githubJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub API 请求失败：HTTP ${response.status} ${url}`);
  }
  return response.json();
}

async function allPages(path, field, token, fetchImpl) {
  const separator = path.includes('?') ? '&' : '?';
  const items = [];
  for (let page = 1; page <= 30; page += 1) {
    const payload = await githubJson(`${path}${separator}per_page=100&page=${page}`, token, fetchImpl);
    const pageItems = payload[field];
    if (!Array.isArray(pageItems)) throw new Error(`GitHub API 响应缺少 ${field} 列表`);
    items.push(...pageItems);
    const total = Number(payload.total_count);
    if (pageItems.length < 100 || (Number.isFinite(total) && items.length >= total)) return items;
  }
  throw new Error(`GitHub API 分页超过安全上限：${path}`);
}

function encodeRepository(repository) {
  assert.match(String(repository), repositoryPattern, '仓库格式无效');
  return repository.split('/').map(encodeURIComponent).join('/');
}

export async function fetchReleaseValidationResult({
  version,
  sha,
  repository,
  token,
  fetchImpl = fetch,
  apiBase = 'https://api.github.com',
  now = new Date(),
  waitMs = 0,
  pollMs = 10_000,
  sleepImpl = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
}) {
  assertReleaseInputs({ version, sha, repository });
  if (!token) throw new Error('缺少 GH_TOKEN，无法验证发布前验证证据');
  const repo = encodeRepository(repository);
  const deadline = Date.now() + waitMs;
  let run;
  for (;;) {
    const runs = await allPages(
      `${apiBase}/repos/${repo}/actions/workflows/release-validation.yml/runs?head_sha=${encodeURIComponent(sha)}`,
      'workflow_runs',
      token,
      fetchImpl,
    );
    try {
      run = selectReleaseValidationRun(runs, { sha, repository });
      break;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await sleepImpl(pollMs);
    }
  }
  while ((run.status !== 'completed' || run.conclusion !== 'success') && Date.now() < deadline) {
    await sleepImpl(pollMs);
    const refreshed = await allPages(
      `${apiBase}/repos/${repo}/actions/workflows/release-validation.yml/runs?head_sha=${encodeURIComponent(sha)}`,
      'workflow_runs',
      token,
      fetchImpl,
    );
    run = selectReleaseValidationRun(refreshed, { sha, repository });
  }
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    return verifyReleaseValidationRun({
      run, artifacts: { artifacts: [] }, version, sha, repository, now,
    });
  }
  const artifacts = await allPages(
    `${apiBase}/repos/${repo}/actions/runs/${run.id}/artifacts`,
    'artifacts',
    token,
    fetchImpl,
  );
  return verifyReleaseValidationRun({
    run, artifacts: { artifacts }, version, sha, repository, now,
  });
}

export async function buildReleaseValidationManifest({
  runId,
  runAttempt,
  version,
  sha,
  repository,
  token,
  fetchImpl = fetch,
  apiBase = 'https://api.github.com',
}) {
  assertReleaseInputs({ version, sha, repository });
  if (!token) throw new Error('缺少 GH_TOKEN，无法冻结发布前验证证据');
  assert.match(String(runId), positiveInteger, '验证 run ID 必须为正整数');
  assert.match(String(runAttempt), positiveInteger, '验证 run attempt 必须为正整数');
  const repo = encodeRepository(repository);
  const run = await githubJson(`${apiBase}/repos/${repo}/actions/runs/${runId}`, token, fetchImpl);
  assertValidationRunIdentity(run, { sha, repository });
  assert.equal(String(run.id), String(runId), '验证 run ID 不一致');
  assert.equal(Number(run.run_attempt || 1), Number(runAttempt),
    '验证 run attempt 与 run 不一致');
  const attempts = [];
  for (let attempt = 1; attempt <= Number(runAttempt); attempt += 1) {
    const jobs = await allPages(
      `${apiBase}/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs`,
      'jobs',
      token,
      fetchImpl,
    );
    attempts.push({ attempt, jobs });
  }
  const attemptAudit = verifyReleaseAttempts(attempts, {
    governedNames: requiredReleaseValidationJobs,
  });
  const records = selectReusableValidationJobRecords(attempts);
  const requiredJobs = collectReusableValidationJobs(attempts);
  const timing = analyzeReleaseTiming({
    jobs: records.map(record => record.job),
  });
  timing.workflow = 'release-validation';
  timing.attemptAudit = attemptAudit;
  return {
    schemaVersion: 1,
    kind: 'creaone-release-validation',
    status: 'passed',
    version,
    sha,
    repository,
    runId: Number(runId),
    runAttempt: Number(runAttempt),
    runUrl: run.html_url,
    createdAt: new Date().toISOString(),
    requiredJobs,
    timing,
  };
}

function parseOptions(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const values = parseOptions(args);
  const repository = values.repository || process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  let result;
  if (command === 'candidate') {
    result = await fetchReleaseValidationResult({
      version: values.version,
      sha: values.sha,
      repository,
      token,
      waitMs: Number(values['wait-seconds'] || 0) * 1000,
      pollMs: 15_000,
    });
  } else if (command === 'finalize') {
    result = await buildReleaseValidationManifest({
      runId: values['run-id'],
      runAttempt: values['run-attempt'],
      version: values.version,
      sha: values.sha,
      repository,
      token,
    });
  } else if (command === 'manifest') {
    result = verifyValidationManifest({
      manifest: JSON.parse(await readFile(values.manifest, 'utf8')),
      version: values.version,
      sha: values.sha,
      repository,
      runId: values['run-id'],
    });
  } else {
    throw new Error('用法：verify-release-validation.mjs <candidate|finalize|manifest> ...');
  }
  if (values.output) {
    const output = resolve(values.output);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(result, null, 2) + '\n');
  }
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
