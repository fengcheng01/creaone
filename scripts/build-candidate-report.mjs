import assert from 'node:assert/strict';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { assetNames, sha256File } from './release-manifest.mjs';
import { verifyCandidateBundle } from './release-gate.mjs';

function options(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

async function walk(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

function uniqueByName(files) {
  const result = new Map();
  for (const path of files) {
    const name = basename(path);
    if (result.has(name)) throw new Error(`候选证据中同名文件冲突：${name}`);
    result.set(name, path);
  }
  return result;
}

const values = options(process.argv.slice(2));
for (const key of ['input', 'output', 'version', 'sha', 'run-id', 'repository']) {
  if (!values[key]) throw new Error(`缺少参数 --${key}`);
}
const input = resolve(values.input);
const output = resolve(values.output);
const files = uniqueByName(await walk(input));
const names = assetNames(values.version);
const requiredFiles = [...Object.values(names), 'latest.json'];
const acceptanceFiles = [
  'acceptance-win-x64.json',
  'acceptance-mac-arm64.json',
  'acceptance-mac-x64.json',
];
await mkdir(join(output, 'evidence', 'stages'), { recursive: true });
await mkdir(join(output, 'evidence', 'stability'), { recursive: true });

for (const name of requiredFiles) {
  const source = files.get(name);
  assert.ok(source, `候选合并缺少文件：${name}`);
  await copyFile(source, join(output, name));
}

const acceptance = [];
for (const name of acceptanceFiles) {
  const source = files.get(name);
  assert.ok(source, `候选合并缺少验收报告：${name}`);
  const report = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(report.status, 'passed', `${name} 验收失败`);
  assert.ok(Array.isArray(report.checks), `${name} 缺少逐项检查`);
  acceptance.push({
    platform: report.platform,
    arch: report.arch,
    status: report.status,
    executed: true,
    skipped: false,
    executable: report.executable,
    checks: report.checks,
  });
  await copyFile(source, join(output, 'evidence', name));
}
const expectedAcceptance = [['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64']];
for (const [platform, arch] of expectedAcceptance) {
  assert.ok(acceptance.some(item => item.platform === platform && item.arch === arch),
    `候选验收平台不完整：${platform}/${arch}`);
}

const stageReports = [];
for (const [name, source] of files) {
  if (!/^(?:stage-|acceptance-).+\.json$/u.test(name)) continue;
  const report = JSON.parse(await readFile(source, 'utf8'));
  if (report.stage && report.status) {
    assert.equal(report.status, 'passed', `${report.platform}/${report.stage} 阶段失败`);
    stageReports.push(report);
    await copyFile(source, join(output, 'evidence', 'stages', name));
  }
}
const packageVerification = [];
for (const [name, source] of files) {
  if (!/^package-verify-.+\.json$/u.test(name)) continue;
  const report = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(report.status, 'passed', `${name} macOS 产物验证失败`);
  assert.equal(report.platform, 'darwin', `${name} 不是 macOS 产物验证报告`);
  packageVerification.push(report);
  await copyFile(source, join(output, 'evidence', name));
}
const stabilityReports = [];
const expectedStability = [
  ['stability-win32-x64.json', 'win32', 'x64'],
  ['stability-darwin-arm64.json', 'darwin', 'arm64'],
  ['stability-darwin-x64.json', 'darwin', 'x64'],
];
for (const [name, platform, arch] of expectedStability) {
  const source = files.get(name);
  assert.ok(source, `候选合并缺少稳定性报告：${name}`);
  const report = JSON.parse(await readFile(source, 'utf8'));
  assert.equal(report.status, 'passed', `${platform}/${arch} 稳定性报告未通过`);
  assert.equal(report.platform, platform, `${platform}/${arch} 稳定性报告平台不符`);
  assert.equal(report.arch, arch, `${platform}/${arch} 稳定性报告架构不符`);
  assert.ok(report.iterations >= 10, `${platform}/${arch} 稳定性报告执行轮次不足`);
  assert.ok(Array.isArray(report.results) && report.results.length > 0,
    `${platform}/${arch} 稳定性报告缺少逐次结果`);
  assert.ok(report.results.every(item => item.status === 'passed'),
    `${platform}/${arch} 稳定性报告包含失败轮次`);
  assert.deepEqual(report.flakyFailures, [], `${platform}/${arch} 稳定性报告记录了偶发失败`);
  assert.equal(report.iterationReports?.length, report.results.length,
    `${platform}/${arch} 稳定性报告与逐次报告数量不一致`);
  for (const iterationName of report.iterationReports) {
    assert.equal(typeof iterationName, 'string', `${platform}/${arch} 逐次稳定性报告名无效`);
    assert.equal(basename(iterationName), iterationName, `${platform}/${arch} 逐次稳定性报告不得越界`);
    const iterationSource = files.get(iterationName);
    assert.ok(iterationSource, `候选合并缺少逐次稳定性报告：${iterationName}`);
    const iteration = JSON.parse(await readFile(iterationSource, 'utf8'));
    assert.equal(iteration.kind, 'creaone-stability-iteration', `${iterationName} 报告类型不符`);
    assert.equal(iteration.status, 'passed', `${iterationName} 稳定性执行失败`);
    assert.equal(iteration.platform, platform, `${iterationName} 平台不符`);
    assert.equal(iteration.arch, arch, `${iterationName} 架构不符`);
    await copyFile(iterationSource, join(output, 'evidence', 'stability', iterationName));
  }
  stabilityReports.push(report);
  await copyFile(source, join(output, 'evidence', 'stability', name));
}
const requiredStages = [
  'install', 'typecheck', 'lint', 'test', 'stability', 'icons', 'build', 'reader', 'smoke', 'package', 'package-verify',
];
for (const [platform, arch] of expectedAcceptance) {
  for (const stage of requiredStages) {
    assert.ok(stageReports.some(report => report.platform === `${platform}-${arch}` && report.stage === stage &&
      report.status === 'passed'), `缺少 ${platform}/${arch} 的 ${stage} 验收记录`);
  }
}

const assets = [];
for (const fileName of [...Object.values(names), 'latest.json']) {
  const info = await stat(join(output, fileName));
  assets.push({ fileName, size: info.size, sha256: await sha256File(join(output, fileName)) });
}
let timing = null;
if (values.jobs) {
  const jobs = JSON.parse(await readFile(values.jobs, 'utf8'));
  timing = {
    observedAt: new Date().toISOString(),
    jobs: (jobs.jobs || []).map(job => ({
      id: job.id,
      name: job.name,
      status: job.status,
      conclusion: job.conclusion,
      queueMs: job.started_at ? Math.max(0, Date.parse(job.started_at) - Date.parse(job.created_at)) : null,
      durationMs: job.started_at && job.completed_at ? Math.max(0, Date.parse(job.completed_at) - Date.parse(job.started_at)) : null,
      steps: (job.steps || []).map(step => ({
        name: step.name,
        conclusion: step.conclusion,
        durationMs: step.started_at && step.completed_at
          ? Math.max(0, Date.parse(step.completed_at) - Date.parse(step.started_at)) : null,
      })),
    })),
  };
}
const candidate = {
  schemaVersion: 1,
  kind: 'creaone-release-candidate',
  status: 'accepted',
  version: values.version,
  sha: values.sha,
  runId: Number(values['run-id']),
  workflow: '.github/workflows/release-candidate.yml',
  repository: values.repository,
  createdAt: new Date().toISOString(),
  immutable: true,
  retentionDays: 14,
  assets,
  acceptance,
  packageVerification,
  stabilityReports,
  stageReports,
  ...(timing ? { timing } : {}),
};
await writeFile(join(output, 'candidate.json'), JSON.stringify(candidate, null, 2) + '\n');
await verifyCandidateBundle({
  directory: output,
  version: values.version,
  sha: values.sha,
  runId: values['run-id'],
  repository: values.repository,
  publicKeyPem: process.env.CREAONE_UPDATE_PUBLIC_KEY,
});
console.log(`候选证据已冻结并通过自校验：${output}`);
