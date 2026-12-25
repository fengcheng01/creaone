import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { verifyOnlineRelease } from './verify-online-release.mjs';
import { classifyRunFailure } from './run-failure.mjs';
import { verifyGovernanceRecovery } from './release-policy.mjs';
import { conciseError } from './release-error.mjs';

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

export function selectStageReuse(runs, { sha, now = new Date() }) {
  const matching = [...(runs || [])]
    .filter(run => run.headSha === sha && run.headBranch === 'main'
      && run.status === 'completed' && run.conclusion === 'success')
    .sort((left, right) => Number(right.databaseId) - Number(left.databaseId));
  return matching[0] || null;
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

function defaultFindSourceCandidateRun({ version, sha }) {
  void version;
  const runs = gh([
    "run", "list", "--workflow", "release-candidate.yml", "--limit", "100",
    "--json", "databaseId,headSha,headBranch,status,conclusion",
  ], { json: true });
  const matching = runs
    .filter(run => run.headSha === sha && run.headBranch === "main")
    .sort((left, right) => Number(right.databaseId) - Number(left.databaseId));
  for (const run of matching) {
    const artifacts = gh([
      "api",
      `repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${run.databaseId}/artifacts?per_page=100`,
    ], { json: true });
    const hasInput = (artifacts?.artifacts || []).some(item =>
      /^candidate-input-(win32-x64|darwin-arm64)$/u.test(item.name || "")
      && !item.expired && Date.parse(item.expires_at) > Date.now());
    if (hasInput) return run.databaseId;
  }
  return null;
}

export async function ensureCorrelatedRun({
  workflow,
  version,
  sha,
  automationRunId,
  extraInputs = {},
  dispatchInputs = null,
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
  ];
  const fields = dispatchInputs
    ? { automation_run_id: automationRunId, ...dispatchInputs }
    : { version, sha, automation_run_id: automationRunId, ...extraInputs };
  for (const [name, value] of Object.entries(fields)) {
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
  allowRunnerUnassignedRetry = true,
  maxRunnerUnassignedRetries = 4,
  maxOtherInfraReruns = 2,
  pollMs = 15_000,
  maxPolls = 480,
  viewRun = id => gh([
    'run', 'view', String(id),
    '--json', 'status,conclusion,url,jobs',
  ], { json: true }),
  rerunFailed = id => gh(['run', 'rerun', String(id), '--failed']),
  sleepImpl = sleep,
}) {
  let runnerUnassignedReruns = 0;
  let otherInfraReruns = 0;
  let infraOnlyBudgetEnabled = allowFailedRerun;
  for (let poll = 0; poll < maxPolls; poll += 1) {
    const run = viewRun(runId);
    if (run.status === 'completed') {
      if (run.conclusion === 'success') return run;
      const classification = classifyRunFailure(run);
      if (classification.runnerUnassigned === true && allowRunnerUnassignedRetry) {
        if (runnerUnassignedReruns >= maxRunnerUnassignedRetries) {
          throw new Error(
            `run ${runId} 连续 ${runnerUnassignedReruns + 1} 次未分配到 Runner（非代码缺陷，已有限退避停止）：${classification.failedJobs.join('、')}`,
          );
        }
        runnerUnassignedReruns += 1;
        console.log(JSON.stringify({
          event: 'retry-failed-jobs',
          reason: 'infrastructure:runner-unassigned',
          runId: Number(runId),
          attempt: runnerUnassignedReruns + 1,
          jobs: classification.failedJobs,
        }));
      } else if (classification.kind === 'infrastructure' && (infraOnlyBudgetEnabled || otherInfraReruns < maxOtherInfraReruns)) {
        if (!infraOnlyBudgetEnabled) otherInfraReruns += 1;
        infraOnlyBudgetEnabled = false;
        console.log(`run ${runId} 基础设施失败（${classification.reason}），仅重跑失败作业`);
      } else {
        throw new Error(
          `run ${runId} 失败且不可自动续跑（${classification.kind}，保留真实错误）：${classification.reason} ${run.url || ''}`.trim(),
        );
      }
      rerunFailed(runId);
      const backoffMs = classification.kind === 'runner-unassigned'
        || classification.runnerUnassigned === true
        ? Math.min(5 * 60_000, 60_000 * (2 ** (runnerUnassignedReruns - 1)))
        : pollMs;
      await sleepImpl(backoffMs);
      for (let restart = 0; restart < 30; restart += 1) {
        const current = viewRun(runId);
        if (current.status !== 'completed' || current.conclusion !== run.conclusion) break;
        await sleepImpl(pollMs);
      }
      continue;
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

export async function runAutomatedRelease({
  version,
  sha,
  repository = process.env.GITHUB_REPOSITORY,
  automationRunId = process.env.GITHUB_RUN_ID,
  autoAttempt = Number(process.env.GITHUB_RUN_ATTEMPT || 1),
  publicKeyPem = process.env.CREAONE_UPDATE_PUBLIC_KEY,
  deps = {},
} = {}) {
  assert.ok(version && sha && repository && automationRunId,
    "自动发布需要 version、sha、repository 与 automationRunId");
  const findReusable = deps.findReusableCompletedRun || findReusableCompletedRun;
  const ensureRun = deps.ensureCorrelatedRun || ensureCorrelatedRun;
  const waitForRun = deps.waitForCorrelatedRun || waitForCorrelatedRun;
  const frozenMain = deps.remoteMainSha || remoteMainSha;
  const createTag = deps.ensureReleaseTag || ensureReleaseTag;
  const verifyOnline = deps.verifyOnlineRelease || verifyOnlineRelease;

  const allowResumeRerun = autoAttempt > 1;
  const validationArtifact = `creaone-validation-${version}-${sha}`;
  const candidateArtifact = `creaone-candidate-${version}-${sha}`;
  const reusableCandidate = findReusable({
    workflow: "release-candidate.yml",
    sha,
    artifactName: candidateArtifact,
  });
  let validation = null;
  let candidate = reusableCandidate;
  let reusedValidation = false;
  if (!candidate) {
    const reusableValidation = findReusable({
      workflow: "release-validation.yml",
      sha,
      artifactName: validationArtifact,
    });
    reusedValidation = Boolean(reusableValidation);
    validation = reusableValidation || await ensureRun({
      workflow: "release-validation.yml",
      version,
      sha,
      automationRunId,
    });
    candidate = await ensureRun({
      workflow: "release-candidate.yml",
      version,
      sha,
      automationRunId,
    });
    const waits = [];
    if (!reusableValidation) waits.push(waitForRun({
      runId: validation.databaseId,
      allowFailedRerun: allowResumeRerun,
    }));
    waits.push(waitForRun({
      runId: candidate.databaseId,
      allowFailedRerun: allowResumeRerun,
    }));
    await Promise.all(waits);
  } else {
    console.log(JSON.stringify({
      event: "reuse-completed-candidate",
      candidateRunId: candidate.databaseId,
      productSha: sha,
      note: "冻结 SHA 候选已成功，跳过重新打包，直接进入签名与发布阶段",
    }));
  }

  const tag = `v${version}`;
  assertFrozenMain({ currentMainSha: await frozenMain(), sha });
  const tagResult = createTag({ tag, sha });
  const release = await ensureRun({
    workflow: "release.yml",
    version,
    sha,
    automationRunId,
    extraInputs: {
      candidate_run_id: candidate.databaseId,
      product_sha: sha,
      governance_sha: sha,
      dry_run: "false",
    },
  });
  await waitForRun({ runId: release.databaseId, allowFailedRerun: allowResumeRerun });

  const online = await verifyOnline({ version, repository, publicKeyPem });
  return {
    ok: true,
    version,
    sha,
    validationRunId: validation?.databaseId ?? null,
    reusedValidation,
    reusedCandidate: Boolean(reusableCandidate),
    candidateRunId: candidate.databaseId,
    releaseRunId: release.databaseId,
    tag: tagResult,
    online,
  };
}

export async function resumeGovernanceDelivery({
  productSha,
  governanceSha,
  version,
  reuseCandidateRunId,
  repository = process.env.GITHUB_REPOSITORY,
  root = process.cwd(),
  automationRunId = process.env.GITHUB_RUN_ID || "manual-governance-resume",
  publicKeyPem = process.env.CREAONE_UPDATE_PUBLIC_KEY,
  deps = {},
}) {
  const verifyDelta = deps.verifyGovernanceRecovery || verifyGovernanceRecovery;
  const ensureRun = deps.ensureCorrelatedRun || ensureCorrelatedRun;
  const waitForRun = deps.waitForCorrelatedRun || waitForCorrelatedRun;
  const frozenMain = deps.remoteMainSha || remoteMainSha;
  const createTag = deps.ensureReleaseTag || ensureReleaseTag;
  const verifyOnline = deps.verifyOnlineRelease || verifyOnlineRelease;

  verifyDelta({ root, productSha, governanceSha, mainRef: "origin/main" });
  assertFrozenMain({ currentMainSha: await frozenMain(), sha: governanceSha });
  const tag = `v${version}`;

  const findReusable = deps.findReusableCompletedRun || findReusableCompletedRun;
  // 验证证据由候选 assemble 的 verify-release-validation 门禁精确匹配（支持内容指纹跨 SHA 复用），
  // 不要求同 SHA 验证 run；若确实需要重跑验证，release-candidate 会并行等待。
  const sourceCandidateRunId = Number(reuseCandidateRunId)
    || (deps.findSourceCandidateRun || defaultFindSourceCandidateRun)({ version, sha: productSha });
  assert.ok(Number.isInteger(Number(sourceCandidateRunId)) && Number(sourceCandidateRunId) > 0,
    `未找到冻结产品 ${productSha} 的已成功候选 run，禁止凭空复用候选`);
  assert.ok(Number.isInteger(Number(sourceCandidateRunId)) && Number(sourceCandidateRunId) > 0,
    `未找到冻结产品 ${productSha} 的已成功候选 run，禁止凭空复用候选`);

  const candidate = await ensureRun({
    workflow: "release-candidate.yml",
    version,
    sha: governanceSha,
    automationRunId,
    dispatchInputs: {
      sha: productSha,
      governance_sha: governanceSha,
      reuse_candidate_run_id: String(sourceCandidateRunId),
    },
  });
  await waitForRun({ runId: candidate.databaseId, allowFailedRerun: false });

  assertFrozenMain({ currentMainSha: await frozenMain(), sha: governanceSha });
  const tagResult = createTag({ tag, sha: productSha });
  const release = await ensureRun({
    workflow: "release.yml",
    version,
    sha: governanceSha,
    automationRunId,
    dispatchInputs: {
      sha: productSha,
      product_sha: productSha,
      governance_sha: governanceSha,
      candidate_run_id: candidate.databaseId,
      dry_run: "false",
    },
  });
  await waitForRun({ runId: release.databaseId, allowFailedRerun: true });

  const online = await verifyOnline({ version, repository, publicKeyPem });
  return {
    ok: true,
    productSha,
    governanceSha,
    version,
    tag: tagResult,
    reusedCandidateRunId: Number(sourceCandidateRunId),
    candidateRunId: candidate.databaseId,
    releaseRunId: release.databaseId,
    online,
  };
}

async function main() {
  const [command] = process.argv.slice(2);
  if (command === "resume-governance") {
    const result = await resumeGovernanceDelivery({
      productSha: process.env.PRODUCT_SHA,
      governanceSha: process.env.GOVERNANCE_SHA || process.env.TARGET_SHA,
      version: process.env.TARGET_VERSION,
      reuseCandidateRunId: process.env.REUSE_CANDIDATE_RUN_ID,
    });
    console.log(JSON.stringify(result));
    return;
  }
  const result = await runAutomatedRelease({
    version: process.env.TARGET_VERSION,
    sha: process.env.TARGET_SHA,
  });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(conciseError(error));
    process.exitCode = 1;
  });
}
