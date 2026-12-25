import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const fullCommit = /^[a-f0-9]{40}$/u;

export function validateVersionFormat(version) {
  if (!semver.test(version)) throw new Error(`版本号必须是严格的 SemVer，且不能带 v 前缀：${version}`);
  return version;
}

export function compareVersions(left, right) {
  validateVersionFormat(left);
  validateVersionFormat(right);
  const parse = value => {
    const [core, suffix = ''] = value.replace(/\+.*$/u, '').split(/-(.*)/su, 2);
    return { core: core.split('.').slice(0, 3).map(Number), pre: suffix ? suffix.split('.') : [] };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index++) {
    if (a.core[index] !== b.core[index]) return a.core[index] > b.core[index] ? 1 : -1;
  }
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    if (a.pre[index] === b.pre[index]) continue;
    if (a.pre[index] === undefined) return -1;
    if (b.pre[index] === undefined) return 1;
    const aNumber = /^\d+$/u.test(a.pre[index]);
    const bNumber = /^\d+$/u.test(b.pre[index]);
    if (aNumber !== bNumber) return aNumber ? -1 : 1;
    if (aNumber) return Number(a.pre[index]) > Number(b.pre[index]) ? 1 : -1;
    return a.pre[index] > b.pre[index] ? 1 : -1;
  }
  return 0;
}

export async function validateVersionFiles(root, expected) {
  validateVersionFormat(expected);
  const packagePath = join(root, 'package.json');
  const lockPath = join(root, 'package-lock.json');
  const manifest = JSON.parse(await readFile(packagePath, 'utf8'));
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  const values = [
    ['package.json', manifest.version],
    ['package-lock.json version', lock.version],
    ['package-lock.json packages[""]', lock.packages?.['']?.version],
  ];
  const mismatches = values.filter(([, value]) => value !== expected);
  if (mismatches.length) {
    throw new Error('应用版本标识不一致：' +
      values.map(([name, value]) => `${name}=${String(value)}`).join('，') +
      `；期望 ${expected}`);
  }
  return { version: expected, tag: `v${expected}`, sources: values.map(([name]) => name) };
}

export function validateWorkflowInputs({ version, sha, runId }) {
  validateVersionFormat(version);
  if (!fullCommit.test(sha)) throw new Error('候选 SHA 必须是 40 位小写十六进制完整提交 ID');
  if (runId !== undefined && !/^[1-9]\d*$/u.test(runId)) throw new Error('候选 run ID 必须为正整数');
  return { version, sha, runId: runId === undefined ? undefined : Number(runId) };
}

function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function validateCandidateCommit({ root, sha, mainRef = 'origin/main' }) {
  if (!fullCommit.test(sha)) throw new Error('候选 SHA 必须是 40 位小写十六进制完整提交 ID');
  let full;
  try {
    full = git(root, ['rev-parse', '--verify', `${sha}^{commit}`]);
  } catch {
    throw new Error(`指定 SHA 在工作流仓库中不存在：${sha}`);
  }
  if (full !== sha) throw new Error(`指定 SHA 无法解析为同一提交：${full}`);
  const head = git(root, ['rev-parse', 'HEAD']);
  if (head !== sha) throw new Error(`工作流必须检出指定候选提交：HEAD=${head}，输入=${sha}`);
  try {
    git(root, ['merge-base', '--is-ancestor', sha, mainRef]);
  } catch {
    throw new Error(`候选提交不在 ${mainRef} 的可追溯历史中：${sha}`);
  }
  return { sha, mainRef, mainHead: git(root, ['rev-parse', mainRef]) };
}

export function verifyExactTag({ root, tag, sha }) {
  if (!fullCommit.test(sha)) throw new Error('发布 SHA 不是完整提交 ID');
  let tagSha;
  try {
    tagSha = git(root, ['rev-parse', `refs/tags/${tag}^{commit}`]);
  } catch {
    throw new Error(`正式标签 ${tag} 不存在；发布工作流不会创建或移动标签`);
  }
  if (tagSha !== sha) throw new Error(`标签 ${tag} 指向 ${tagSha}，与候选 SHA ${sha} 不一致`);
  return tagSha;
}

export const GOVERNANCE_RECOVERY_FILES = Object.freeze([
  '.github/workflows/release-auto.yml',
  '.github/workflows/release.yml',
  '.github/workflows/release-governance-recovery.yml',
  'scripts/build-candidate-report.mjs',
  'scripts/release-auto.mjs',
  'scripts/release-draft.mjs',
  'scripts/release-error.mjs',
  'scripts/release-gate.mjs',
  'scripts/release-notes.mjs',
  'scripts/release-policy.mjs',
  'scripts/release-timing.mjs',
  'scripts/verify-online-release.mjs',
  'scripts/verify-release-manifest.mjs',
  'scripts/verify-run-attempts.mjs',
]);

export function isGovernanceRecoveryPath(path) {
  return GOVERNANCE_RECOVERY_FILES.includes(path)
    || /^docs\/[^/]+\.md$/u.test(path);
}

export function verifyGovernanceRecovery({
  root = process.cwd(),
  productSha,
  governanceSha,
  mainRef = 'origin/main',
}) {
  if (!fullCommit.test(productSha) || !fullCommit.test(governanceSha)) {
    throw new Error('治理恢复要求 productSha 与 governanceSha 均为 40 位小写十六进制提交 ID');
  }
  if (productSha === governanceSha) {
    throw new Error('治理恢复模式要求 governanceSha 与冻结 productSha 不同');
  }
  for (const [label, sha] of [['productSha', productSha], ['governanceSha', governanceSha]]) {
    if (git(root, ['rev-parse', `${sha}^{commit}`]) !== sha) {
      throw new Error(`${label} 不是可解析的真实提交：${sha}`);
    }
  }
  try {
    git(root, ['merge-base', '--is-ancestor', governanceSha, mainRef]);
  } catch {
    throw new Error(`治理版本 ${governanceSha} 不在受信任分支 ${mainRef} 的可追溯历史中`);
  }
  try {
    git(root, ['merge-base', '--is-ancestor', productSha, governanceSha]);
  } catch {
    throw new Error(`冻结产品 ${productSha} 不是治理版本 ${governanceSha} 的祖先`);
  }
  const changed = git(root, [
    'diff', '--name-only', '--no-renames', productSha, governanceSha, '--',
  ]).split(/\r?\n/u).filter(Boolean);
  const disallowed = changed.filter(path => !isGovernanceRecoveryPath(path));
  if (disallowed.length) {
    throw new Error(
      `产品/依赖/打包/测试输入发生变化，禁止复用原冻结产品候选，请完整重新验证与打包：${disallowed.join('、')}`,
    );
  }
  return {
    productSha,
    governanceSha,
    mainRef,
    changedFiles: changed,
    mode: 'governance-recovery',
  };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const values = Object.fromEntries(args.reduce((pairs, value, index) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), args[index + 1]]);
    return pairs;
  }, []));
  if (command === 'candidate') {
    const root = values.root || process.cwd();
    const version = await validateVersionFiles(root, values.version);
    const commit = validateCandidateCommit({ root, sha: values.sha, mainRef: values['main-ref'] || 'origin/main' });
    console.log(JSON.stringify({ ok: true, ...version, ...commit }));
    return;
  }
  if (command === 'version') {
    console.log(JSON.stringify({ ok: true, ...(await validateVersionFiles(values.root || process.cwd(), values.version)) }));
    return;
  }
  if (command === 'inputs') {
    console.log(JSON.stringify({ ok: true, ...validateWorkflowInputs({
      version: values.version,
      sha: values.sha,
      ...(values['run-id'] === undefined ? {} : { runId: values['run-id'] }),
    }) }));
    return;
  }
  if (command === 'tag') {
    console.log(JSON.stringify({ ok: true, tag: values.tag, sha: verifyExactTag({
      root: values.root || process.cwd(), tag: values.tag, sha: values.sha,
    }) }));
    return;
  }
  if (command === 'governance-delta') {
    console.log(JSON.stringify({
      ok: true,
      ...verifyGovernanceRecovery({
        root: values.root || process.cwd(),
        productSha: values.product,
        governanceSha: values.governance,
        mainRef: values['main-ref'] || 'origin/main',
      }),
    }));
    return;
  }
  if (command === 'newer') {
    if (compareVersions(values.candidate, values.previous) <= 0) {
      throw new Error(`候选版本 ${values.candidate} 必须高于上一正式版 ${values.previous}`);
    }
    console.log(JSON.stringify({ ok: true, previous: values.previous, candidate: values.candidate }));
    return;
  }
  throw new Error('用法：release-policy.mjs <version|candidate|tag|inputs> ...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
