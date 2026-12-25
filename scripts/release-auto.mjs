import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { verifyOnlineRelease } from './verify-online-release.mjs';
import { classifyRunFailure } from './run-failure.mjs';

export { classifyRunFailure };

function marker(automationRunId) {
  return `[auto-${automationRunId}]`;
}

export function findCorrelatedRun(runs, { automationRunId }) {
  const tag = marker(automationRunId);
  return [...runs]
    .filter(run => String(run.displayTitle || '').includes(tag))
    .sort((left, right) => Number(right.databaseId) - Number(left.databaseId))[0] || null;
}

export function assertCorrelatedRunMatches(run, { sha, workflow }) {
  assert.ok(run, `未找到 ${workflow} 的自动发布关联 run`);
  assert.equal(
    run.headSha,
    sha,
    `${workflow} 关联 run ${run.databaseId} 的 head SHA 为 ${run.headSha}，与冻结 SHA ${sha} 不一致；main 已变化`,
  );
  return run;
}

export function assertFrozenMain({ currentMainSha, sha }) {
  assert.match(String(currentMainSha), /^[a-f0-9]{40}$/u, '当前 main SHA 格式无效');
  if (currentMainSha !== sha) {
    throw new Error(`冻结状态已失效：origin/main 已从 ${sha} 前进到 ${currentMainSha}`);
  }
  return { sha, mainSha: currentMainSha };
}

function gh(args, { json = false } = {}) {
  const output = execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return json ? JSON.parse(output || '{}') : output.trim();
}

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function remoteMainSha() {
  const output = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/main'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  return output.split(/\s+/u)[0] || '';
}

async function listRuns(workflow) {
  return gh([
    'run', 'list',
    '--workflow', workflow,
    '--limit', '100',
    '--json', 'databaseId,displayTitle,headSha,status,conclusion,url',
  ], { json: true });
}

function listReusableRuns(workflow) {
  return gh([
    'run', 'list',
    '--workflow', workflow,
    '--status', 'success',
    '--limit', '100',
    '--json', 'databaseId,headSha,headBranch,status,conclusion,createdAt,url',
  ], { json: true });
}

export function selectReusableRun(runs, { sha, artifacts, artifactName, now = new Date() }) {
  const matching = [...runs]
    .filter(run => run.headSha === sha && run.status === 'completed' && run.conclusion === 'success')
    .sort((left, right) => Number(right.databaseId) - Number(left.databaseId));
  for (const run of matching) {
    const artifact = (artifacts?.artifacts || []).find(item => item.name === artifactName);
    if (!artifact || artifact.expired || !(Date.parse(artifact.expires_at) > now.getTime())) continue;
    if (artifact.size_in_bytes <= 0) continue;
    return { ...run, artifact };
  }
  return null;
}

export function findReusableCompletedRun({
  workflow,
  sha,
  artifactName,
  listRunsImpl = listReusableRuns,
  artifactsForRun = runId => gh([
    'api', `repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${runId}/artifacts?per_page=100`,
  ], { json: true }),
  now = new Date(),
}) {
  const runs = listRunsImpl(workflow);
  const matching = runs.filter(run => run.headSha === sha && run.status === 'completed'
    && run.conclusion === 'success' && run.headBranch === 'main');
  for (const run of matching) {
    const selected = selectReusableRun([run], {
      sha,
      artifacts: artifactsForRun(run.databaseId),
      artifactName,
      now,
    });
    if (selected) return selected;
  }
  return null;
}

export async function ensureCorrelatedRun({
  workflow,
  version,
  sha,
  automationRunId,
  extraInputs = {},
  pollMs = 5000,
  maxPolls = 120,
  readMainSha = remoteMainSha,
  listRunsImpl = listRuns,
  dispatchRun = args => gh(args),
  sleepImpl = sleep,
}) {
  assertFrozenMain({ currentMainSha: await readMainSha(), sha });
  let run = findCorrelatedRun(await listRunsImpl(workflow), { automationRunId });
  if (run) return assertCorrelatedRunMatches(run, { sha, workflow });
  assertFrozenMain({ currentMainSha: await readMainSha(), sha });
  const args = [
    'workflow', 'run', workflow,
    '--ref', 'main',
    '-f', `version=${version}`,
    '-f', `sha=${sha}`,
    '-f', `automation_run_id=${automationRunId}`,
  ];
  for (const [name, value] of Object.entries(extraInputs)) {
    args.push('-f', `${name}=${value}`);
  }
  dispatchRun(args);
  for (let poll = 0; poll < maxPolls; poll += 1) {
    run = findCorrelatedRun(await listRunsImpl(workflow), { automationRunId });
    if (run) {
      return assertCorrelatedRunMatches(run, { sha, workflow });
    }
    await sleepImpl(pollMs);
  }
  throw new Error(`未找到 ${workflow} 的自动发布关联 run（${marker(automationRunId)}）`);
}

export async function waitForCorrelatedRun({
  runId,
  allowFailedRerun = false,
  pollMs = 15_000,
  maxPolls = 480,
  viewRun = id => gh([
    'run', 'view', String(id),
    '--json', 'status,conclusion,url,jobs',
  ], { json: true }),
  rerunFailed = id => gh(['run', 'rerun', String(id), '--failed']),
  sleepImpl = sleep,
}) {
  let rerun = false;
  for (let poll = 0; poll < maxPolls; poll += 1) {
    const run = viewRun(runId);
    if (run.status === 'completed') {
      if (run.conclusion === 'success') return run;
      if (allowFailedRerun && !rerun) {
        const classification = classifyRunFailure(run);
        if (classification.kind !== 'infrastructure') {
          throw new Error(
            `run ${runId} 失败且不可自动续跑：${classification.kind} ${classification.reason} ${run.url || ''}`.trim(),
          );
        }
        console.log(`run ${runId} 基础设施失败（${classification.reason}），仅重跑失败作业`);
        rerunFailed(runId);
        rerun = true;
        for (let restart = 0; restart < 30; restart += 1) {
          const current = viewRun(runId);
          if (current.status !== 'completed' || current.conclusion !== run.conclusion) break;
          await sleepImpl(pollMs);
        }
        continue;
      }
      throw new Error(`run ${runId} 未成功：${run.conclusion} ${run.url || ''}`.trim());
    }
    await sleepImpl(pollMs);
  }
  throw new Error(`等待 run ${runId} 超时`);
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function ensureReleaseTag({ tag, sha }) {
  try {
    const existing = git(['rev-parse', `refs/tags/${tag}^{commit}`]);
    if (existing !== sha) throw new Error(`标签 ${tag} 指向 ${existing}，与冻结 SHA ${sha} 不一致`);
    return { created: false, tag, sha };
  } catch (error) {
    if (!/unknown revision|not a valid object name|Needed a single revision/iu.test(String(error.stderr))) throw error;
  }
  git(['tag', tag, sha]);
  try {
    git(['push', 'origin', `refs/tags/${tag}`]);
  } catch (error) {
    try {
      git(['fetch', '--no-tags', 'origin', `refs/tags/${tag}:refs/tags/${tag}`]);
      const existing = git(['rev-parse', `refs/tags/${tag}^{commit}`]);
      if (existing !== sha) throw new Error(`并发创建的标签 ${tag} 指向 ${existing}，不是 ${sha}`);
    } catch (fetchError) {
      throw new Error(`创建标签 ${tag} 失败：${error.stderr || error.message}`, { cause: fetchError });
    }
  }
  return { created: true, tag, sha };
}

async function main() {
  const version = process.env.TARGET_VERSION;
  const sha = process.env.TARGET_SHA;
  const repository = process.env.GITHUB_REPOSITORY;
  const automationRunId = process.env.GITHUB_RUN_ID;
  const autoAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || 1);
  if (!version || !sha || !repository || !automationRunId) {
    throw new Error('自动发布需要 TARGET_VERSION、TARGET_SHA、GITHUB_REPOSITORY 与 GITHUB_RUN_ID');
  }
  const allowResumeRerun = autoAttempt > 1;
  const validationArtifact = `creaone-validation-${version}-${sha}`;
  const candidateArtifact = `creaone-candidate-${version}-${sha}`;
  const reusableCandidate = findReusableCompletedRun({
    workflow: 'release-candidate.yml',
    sha,
    artifactName: candidateArtifact,
  });
  let validation;
  let candidate = reusableCandidate;
  if (!candidate) {
    const reusableValidation = findReusableCompletedRun({
      workflow: 'release-validation.yml',
      sha,
      artifactName: validationArtifact,
    });
    validation = reusableValidation || await ensureCorrelatedRun({
      workflow: 'release-validation.yml',
      version,
      sha,
      automationRunId,
    });
    candidate = await ensureCorrelatedRun({
      workflow: 'release-candidate.yml',
      version,
      sha,
      automationRunId,
    });
    const waits = [];
    if (!reusableValidation) waits.push(waitForCorrelatedRun({
      runId: validation.databaseId,
      allowFailedRerun: allowResumeRerun,
    }));
    waits.push(waitForCorrelatedRun({
      runId: candidate.databaseId,
      allowFailedRerun: allowResumeRerun,
    }));
    await Promise.all(waits);
  }

  const tag = `v${version}`;
  assertFrozenMain({ currentMainSha: remoteMainSha(), sha });
  const tagResult = ensureReleaseTag({ tag, sha });
  const release = await ensureCorrelatedRun({
    workflow: 'release.yml',
    version,
    sha,
    automationRunId,
    extraInputs: {
      candidate_run_id: candidate.databaseId,
      dry_run: 'false',
    },
  });
  await waitForCorrelatedRun({ runId: release.databaseId, allowFailedRerun: allowResumeRerun });

  const online = await verifyOnlineRelease({
    version,
    repository,
    publicKeyPem: process.env.CREAONE_UPDATE_PUBLIC_KEY,
    retries: 18,
    retryDelayMs: 10_000,
  });
  console.log(JSON.stringify({
    ok: true,
    version,
    sha,
    validationRunId: validation?.databaseId ?? null,
    candidateRunId: candidate.databaseId,
    releaseRunId: release.databaseId,
    tag: tagResult,
    online,
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
