import { pathToFileURL } from 'node:url';

const fullSha = /^[a-f0-9]{40}$/u;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

export const requiredReleaseCiJobs = [
  'plan',
  'quick',
  'platform (windows-latest)',
  'platform (macos-15)',
];

export function selectReleaseCiRun(runs, { sha, repository }) {
  if (!fullSha.test(sha)) throw new Error('发布 CI 校验需要 40 位小写十六进制 SHA');
  if (!repositoryPattern.test(repository)) throw new Error(`发布 CI 校验的仓库格式无效：${repository}`);
  const matching = runs
    .filter(run =>
      run.head_sha === sha
      && run.head_repository?.full_name === repository
      && run.path === '.github/workflows/ci.yml'
      && run.event === 'push'
      && run.head_branch === 'main')
    .sort((left, right) => {
      const time = Date.parse(right.created_at) - Date.parse(left.created_at);
      return time || Number(right.id) - Number(left.id);
    });
  if (!matching.length) {
    throw new Error(`冻结 SHA ${sha} 在 main 上没有对应的 CI push run；请先让该 SHA 的 CI 完整通过`);
  }
  return matching[0];
}

export function verifyReleaseCi({ runs, jobs, sha, repository }) {
  const run = selectReleaseCiRun(runs, { sha, repository });
  if (run.status !== 'completed') {
    throw new Error(`冻结 SHA ${sha} 的最新 CI run #${run.id} 尚未完成（status=${run.status}）`);
  }
  if (run.conclusion !== 'success') {
    throw new Error(`冻结 SHA ${sha} 的最新 CI run #${run.id} 未成功（conclusion=${run.conclusion}）`);
  }
  for (const name of requiredReleaseCiJobs) {
    const matches = jobs.filter(job => job.name === name);
    if (!matches.length) {
      throw new Error(`冻结 SHA ${sha} 的 CI run #${run.id} 缺少必需作业：${name}`);
    }
    const failed = matches.find(job => job.status !== 'completed' || job.conclusion !== 'success');
    if (failed) {
      throw new Error(
        `冻结 SHA ${sha} 的必需 CI 作业未通过：${name}`
        + `（status=${failed.status}, conclusion=${failed.conclusion}）`,
      );
    }
  }
  return {
    ok: true,
    sha,
    repository,
    runId: run.id,
    runAttempt: run.run_attempt ?? 1,
    runUrl: run.html_url,
    jobs: requiredReleaseCiJobs,
  };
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
  for (let page = 1; page <= 20; page += 1) {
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
  if (!repositoryPattern.test(repository)) throw new Error(`仓库格式无效：${repository}`);
  return repository.split('/').map(encodeURIComponent).join('/');
}

export async function fetchReleaseCiResult({
  sha,
  repository,
  token,
  fetchImpl = fetch,
  apiBase = 'https://api.github.com',
}) {
  if (!token) throw new Error('缺少 GH_TOKEN，无法验证冻结 SHA 的 CI 结果');
  const repo = encodeRepository(repository);
  const runs = await allPages(
    `${apiBase}/repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${encodeURIComponent(sha)}`,
    'workflow_runs',
    token,
    fetchImpl,
  );
  const run = selectReleaseCiRun(runs, { sha, repository });
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    return verifyReleaseCi({ runs, jobs: [], sha, repository });
  }
  const attempt = run.run_attempt ?? 1;
  const jobs = await allPages(
    `${apiBase}/repos/${repo}/actions/runs/${run.id}/attempts/${attempt}/jobs`,
    'jobs',
    token,
    fetchImpl,
  );
  return verifyReleaseCi({ runs, jobs, sha, repository });
}

async function main() {
  const args = process.argv.slice(2);
  const option = name => {
    const index = args.indexOf('--' + name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const sha = option('sha');
  const repository = option('repository') || process.env.GITHUB_REPOSITORY;
  const result = await fetchReleaseCiResult({
    sha,
    repository,
    token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN,
  });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
