import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyReleaseAttempts } from './release-timing.mjs';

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

async function attemptJobs({
  apiBase,
  repository,
  runId,
  attempt,
  token,
  fetchImpl,
}) {
  const encoded = repository.split('/').map(encodeURIComponent).join('/');
  const jobs = [];
  for (let page = 1; page <= 100; page += 1) {
    const payload = await githubJson(
      `${apiBase}/repos/${encoded}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
      token,
      fetchImpl,
    );
    assert.ok(Array.isArray(payload.jobs), 'GitHub jobs 响应缺少 jobs 数组');
    jobs.push(...payload.jobs);
    const total = Number(payload.total_count);
    if (payload.jobs.length < 100 || (Number.isFinite(total) && jobs.length >= total)) return jobs;
  }
  throw new Error(`run ${runId} attempt ${attempt} 的作业分页超过安全上限`);
}

export async function fetchRunAttempts({
  repository,
  runId,
  runAttempt,
  token,
  fetchImpl = fetch,
  apiBase = 'https://api.github.com',
}) {
  assert.match(String(repository), /^[^/\s]+\/[^/\s]+$/u, '仓库格式无效');
  assert.match(String(runId), /^[1-9]\d*$/u, 'run ID 无效');
  assert.match(String(runAttempt), /^[1-9]\d*$/u, 'run attempt 无效');
  if (!token) throw new Error('缺少 GH_TOKEN，无法审计 attempt');
  const attempts = [];
  for (let attempt = 1; attempt <= Number(runAttempt); attempt += 1) {
    attempts.push({
      attempt,
      jobs: await attemptJobs({
        apiBase, repository, runId, attempt, token, fetchImpl,
      }),
    });
  }
  return attempts;
}

async function main() {
  const values = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
  const repository = values.repository || process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const attempts = await fetchRunAttempts({
    repository,
    runId: values['run-id'],
    runAttempt: values['run-attempt'],
    token,
  });
  const audit = verifyReleaseAttempts(attempts, { ignoredNames: ['timing'] });
  if (values.output) {
    const output = resolve(values.output);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, JSON.stringify(audit, null, 2) + '\n');
  }
  console.log(JSON.stringify({
    ok: true,
    runId: Number(values['run-id']),
    runAttempt: Number(values['run-attempt']),
    reused: audit.events.filter(event => event.action === 'reused').length,
    rerunFailed: audit.events.filter(event => event.action === 'rerun-failed').length,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
