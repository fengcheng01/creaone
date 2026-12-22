import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const repository = process.argv[2] || process.env.GITHUB_REPOSITORY;
if (!repository) throw new Error('用法：node scripts/verify-release-controls.mjs owner/repo');

function gh(args, { allowMissing = false } = {}) {
  try {
    return JSON.parse(execFileSync('gh', ['api', ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }));
  } catch (error) {
    if (allowMissing && /404|Not Found/iu.test(String(error.stderr))) return null;
    throw error;
  }
}

for (const name of ['release-signing', 'production-release']) {
  const environment = gh([`repos/${repository}/environments/${name}`]);
  const reviewerRule = environment.protection_rules?.find(rule => rule.type === 'required_reviewers');
  assert.ok(reviewerRule?.reviewers?.length > 0, `${name} 必须设置 required reviewer`);
  assert.equal(reviewerRule.prevent_self_review, true, `${name} 必须禁止自审`);
  assert.equal(environment.deployment_branch_policy?.custom_branch_policies, true,
    `${name} 必须设置自定义部署分支策略`);
  const branches = gh([`repos/${repository}/environments/${name}/deployment-branch-policies`]);
  assert.ok(branches.branch_policies?.some(policy => policy.name === 'main' && policy.type === 'branch'),
    `${name} 只允许 main 部署`);
  assert.equal(branches.branch_policies.length, 1, `${name} 不得允许 main 之外的分支`);
}

const environmentSecret = gh([
  `repos/${repository}/environments/release-signing/secrets/CREAONE_UPDATE_SIGNING_PRIVATE_KEY`,
], { allowMissing: true });
assert.ok(environmentSecret, '签名私钥必须存放在 release-signing environment secret 中');
const repositorySecret = gh([
  `repos/${repository}/actions/secrets/CREAONE_UPDATE_SIGNING_PRIVATE_KEY`,
], { allowMissing: true });
assert.equal(repositorySecret, null, '仓库级 secret 会扩大私钥可见范围，必须删除');
console.log('发布环境保护通过：main-only、环境审批、禁止自审、私钥仅存在于 release-signing');
