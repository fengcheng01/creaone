import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import {
  assertCorrelatedRunMatches,
  assertFrozenMain,
  classifyRunFailure,
  ensureCorrelatedRun,
  findCorrelatedRun,
  waitForCorrelatedRun,
} from '../scripts/release-auto.mjs';
import {
  assetNames,
  createManifest,
  sha256File,
} from '../scripts/release-manifest.mjs';
import { runReleaseRehearsal } from '../scripts/rehearse-release.mjs';
import { verifyOnlineRelease } from '../scripts/verify-online-release.mjs';
import {
  validatePowerShellEncoding,
  validatePowerShellRun,
  validateRepositoryWorkflowSafety,
} from '../scripts/workflow-safety.mjs';

const version = '9.9.9-test';
const repository = 'owner/creaone';

function workflow(name) {
  return parse(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8'));
}

test('PowerShell 5.1 快速门禁拦截编码、错误续行与悬空参数，保留全文工作流检查', async () => {
  assert.throws(() => validatePowerShellEncoding(Buffer.from('中文'), 'bad.ps1'), /UTF-8 BOM/u);
  assert.doesNotThrow(() => validatePowerShellEncoding(
    Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('中文')]),
    'bom.ps1',
  ));
  assert.doesNotThrow(() => validatePowerShellEncoding(Buffer.from('Write-Host ok\n'), 'ascii.ps1'));
  assert.throws(
    () => validatePowerShellRun('node scripts/run.mjs \\\n  --flag', 'ci.yml', 'step'),
    /反斜杠续行/u,
  );
  assert.throws(
    () => validatePowerShellRun('node scripts/run.mjs --\n  --flag', 'ci.yml', 'step'),
    /悬空的 -- 续行/u,
  );
  assert.doesNotThrow(() => validatePowerShellRun(
    'Get-ChildItem |\n  Select-Object Name\nWrite-Host ok',
    'ci.yml',
    'step',
  ));
  const counts = await validateRepositoryWorkflowSafety(process.cwd());
  assert.ok(counts.ps1Files >= 2);
  assert.ok(counts.workflows >= 5);

  const ci = workflow('ci.yml');
  assert.equal(ci.jobs.quick.steps.some(step => step.run === 'node scripts/workflow-safety.mjs'), true);
  assert.equal(ci.jobs.platform.steps.some(step => step.run === 'node scripts/check-powershell-syntax.mjs'), true);
  const validation = workflow('release-validation.yml');
  assert.equal(
    validation.jobs.platform.steps.some(step => step.run === 'node scripts/check-powershell-syntax.mjs'),
    true,
  );
  assert.equal(validation.jobs.rehearsal.steps.some(step => step.run === 'node scripts/rehearse-release.mjs'), true);
});

test('完整发布演练使用真实 git 标签生成日志，并在上传中断后复用同一 Draft ID', async () => {
  const result = await runReleaseRehearsal();
  assert.equal(result.ok, true);
  assert.equal(result.notesGeneratedFromRealTag, true);
  assert.equal(result.draftLookupByTagAfterDraft, 0);
  assert.equal(result.interruptedUploadRecovered, true);
  assert.equal(result.starterResidueCleaned, true);
  assert.equal(result.publishedResponseRecovered, true);
  assert.equal(result.publishedReadOnlyVerified, true);
  assert.deepEqual(result.uploadedAssetsVerified, [
    'CreaOne-9.9.9-mac-arm64.dmg',
    'CreaOne-9.9.9-win-x64.exe',
    'latest.json',
  ]);
});

test('在线更新验证同时校验公开 feed 签名、版本、地址与实际下载字节', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-online-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'assets'));
  const keys = generateKeyPairSync('ed25519');
  const privateKeyPem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  for (const name of Object.values(assetNames(version))) {
    writeFileSync(join(root, 'assets', name), `online asset ${name}\n`);
  }
  await createManifest({
    directory: join(root, 'assets'),
    version,
    repository,
    notes: '在线更新专项验证',
    privateKeyPem,
    publicKeyPem,
    publishedAt: '2026-12-23T00:00:00.000Z',
  });
  const manifestBytes = readFileSync(join(root, 'assets', 'latest.json'));
  const assets = Object.fromEntries(Object.values(assetNames(version)).map(name => [
    name,
    readFileSync(join(root, 'assets', name)),
  ]));
  const manifestUrl = `https://github.com/${repository}/releases/latest/download/latest.json`;
  const fetchImpl = async url => {
    if (url === manifestUrl) return new Response(manifestBytes, { status: 200 });
    const name = Object.keys(assets).find(item => url.endsWith('/' + encodeURIComponent(item)));
    if (name) return new Response(assets[name], { status: 200 });
    return new Response('not found', { status: 404 });
  };
  const verified = await verifyOnlineRelease({
    manifestUrl,
    version,
    repository,
    publicKeyPem,
    fetchImpl,
    retries: 0,
  });
  assert.equal(verified.signatureVerified, true);
  assert.equal(verified.downloads.win32.sha256, await sha256File(join(root, 'assets', assetNames(version).win32)));

  const tampered = JSON.parse(manifestBytes.toString('utf8'));
  tampered.notes = '未重新签名的篡改';
  await assert.rejects(verifyOnlineRelease({
    manifestUrl,
    version,
    repository,
    publicKeyPem,
    retries: 0,
    fetchImpl: async url => url === manifestUrl
      ? new Response(JSON.stringify(tampered), { status: 200 })
      : fetchImpl(url),
  }), /签名无效/u);

  const alteredAssets = { ...assets };
  alteredAssets[assetNames(version).win32] = Buffer.from('tampered installer');
  await assert.rejects(verifyOnlineRelease({
    manifestUrl,
    version,
    repository,
    publicKeyPem,
    retries: 0,
    fetchImpl: async url => {
      const name = Object.keys(alteredAssets).find(item => url.endsWith('/' + encodeURIComponent(item)));
      return name ? new Response(alteredAssets[name], { status: 200 }) : fetchImpl(url);
    },
  }), /SHA256 与已签名清单不一致/u);
});

test('自动发布入口只串联冻结流程，不提供跳过签名或完整性的开关', () => {
  const autoText = readFileSync(new URL('../.github/workflows/release-auto.yml', import.meta.url), 'utf8');
  const auto = parse(autoText);
  assert.deepEqual(Object.keys(auto.on.workflow_dispatch.inputs).sort(), ['sha', 'version']);
  assert.equal(auto.permissions.actions, 'write');
  assert.equal(auto.permissions.contents, 'write');
  assert.doesNotMatch(autoText, /dry_run|continue-on-error|if:\s*false/u);
  assert.match(autoText, /node scripts\/release-auto\.mjs/u);
  const release = workflow('release.yml');
  assert.equal(release.jobs.publish.environment, 'production-release');
  assert.equal(release.jobs.sign.environment, 'release-signing');
  const candidate = workflow('release-candidate.yml');
  const assembleSteps = candidate.jobs.assemble.steps;
  assert.ok(
    assembleSteps.findIndex(step => step.name === '冻结候选前确认只重跑失败作业')
      < assembleSteps.findIndex(step => step.name === '冻结不可变候选证据并自校验'),
  );
  assert.ok(
    release.jobs.verify.steps.findIndex(step => step.name === '确认候选 run 只重跑未成功作业')
      < release.jobs.verify.steps.findIndex(step => String(step.name).includes('验证原候选清单签名')),
  );
  const publishSteps = release.jobs.publish.steps;
  assert.ok(
    publishSteps.findIndex(step => step.name === '公开前确认正式发布 run 只重跑未成功作业')
      < publishSteps.findIndex(step => String(step.name).includes('Release ID')),
  );
  assert.match(publishSteps.find(step => String(step.name).includes('Release ID')).run,
    /release-draft\.mjs publish/u);

  const correlated = findCorrelatedRun([
    { databaseId: 1, headSha: 'a'.repeat(40), displayTitle: 'Release [auto-20]' },
    { databaseId: 3, headSha: 'b'.repeat(40), displayTitle: 'Release [auto-20]' },
    { databaseId: 2, headSha: 'a'.repeat(40), displayTitle: 'Release [manual]' },
  ], { automationRunId: 20 });
  assert.equal(correlated.databaseId, 3);
  assert.throws(() => assertCorrelatedRunMatches(correlated, {
    sha: 'a'.repeat(40),
    workflow: 'release-validation.yml',
  }), /head SHA.*与冻结 SHA.*不一致/u);
  assert.equal(assertCorrelatedRunMatches(correlated, {
    sha: 'b'.repeat(40),
    workflow: 'release-validation.yml',
  }).databaseId, 3);
});

test('自动发布在每阶段先检查 main 冻结，并在子 run SHA 漂移时立即停止且不重复派发', async () => {
  const frozenSha = 'a'.repeat(40);
  const advancedSha = 'b'.repeat(40);
  assert.deepEqual(assertFrozenMain({
    currentMainSha: frozenSha,
    sha: frozenSha,
  }), { sha: frozenSha, mainSha: frozenSha });
  assert.throws(() => assertFrozenMain({
    currentMainSha: advancedSha,
    sha: frozenSha,
  }), /冻结状态已失效/u);

  let dispatches = 0;
  await assert.rejects(ensureCorrelatedRun({
    workflow: 'release-validation.yml',
    version: '1.3.8',
    sha: frozenSha,
    automationRunId: 30,
    readMainSha: async () => advancedSha,
    listRunsImpl: async () => [],
    dispatchRun: () => { dispatches += 1; },
    sleepImpl: async () => {},
  }), /冻结状态已失效/u);
  assert.equal(dispatches, 0);

  let lookups = 0;
  await assert.rejects(ensureCorrelatedRun({
    workflow: 'release-validation.yml',
    version: '1.3.8',
    sha: frozenSha,
    automationRunId: 31,
    readMainSha: async () => frozenSha,
    listRunsImpl: async () => {
      lookups += 1;
      return lookups === 1
        ? []
        : [{
            databaseId: 77,
            headSha: advancedSha,
            displayTitle: 'Release Validation [auto-31]',
          }];
    },
    dispatchRun: () => { dispatches += 1; },
    sleepImpl: async () => { throw new Error('SHA 漂移后不应继续等待'); },
  }), /head SHA.*与冻结 SHA.*不一致/u);
  assert.equal(dispatches, 1);
  assert.equal(lookups, 2);
});

test('自动续跑只重跑基础设施失败，真实产品测试失败保留并阻断', async () => {
  const productFailure = {
    status: 'completed',
    conclusion: 'failure',
    url: 'https://example.invalid/run/1',
    jobs: [{
      name: 'platform',
      conclusion: 'failure',
      steps: [{ name: '平台全量单元测试', conclusion: 'failure' }],
    }],
  };
  const product = classifyRunFailure(productFailure);
  assert.equal(product.kind, 'product');
  assert.match(product.reason, /真实产品验证失败/u);
  let productReruns = 0;
  await assert.rejects(waitForCorrelatedRun({
    runId: 1,
    allowFailedRerun: true,
    pollMs: 1,
    maxPolls: 2,
    viewRun: () => productFailure,
    rerunFailed: () => { productReruns += 1; },
    sleepImpl: async () => {},
  }), /不可自动续跑.*真实产品验证失败/u);
  assert.equal(productReruns, 0, '真实测试失败不得自动重跑掩盖');

  const infrastructureFailure = {
    status: 'completed',
    conclusion: 'failure',
    url: 'https://example.invalid/run/2',
    jobs: [{
      name: 'platform',
      conclusion: 'failure',
      steps: [{ name: '保存可复用全量证据', conclusion: 'failure' }],
    }],
  };
  assert.equal(classifyRunFailure(infrastructureFailure).kind, 'infrastructure');
  assert.equal(classifyRunFailure({
    conclusion: 'failure',
    jobs: [{ name: 'macos', conclusion: 'cancelled', steps: [] }],
  }).kind, 'infrastructure');
  assert.equal(classifyRunFailure({
    conclusion: 'failure',
    jobs: [{
      name: 'release',
      conclusion: 'failure',
      steps: [{
        name: '按 Release ID 幂等创建或续传 Draft、逐项验签并公开',
        conclusion: 'failure',
      }],
    }],
  }).kind, 'infrastructure', 'Draft 上传中断允许幂等续跑');
  let calls = 0;
  let reruns = 0;
  const result = await waitForCorrelatedRun({
    runId: 2,
    allowFailedRerun: true,
    pollMs: 1,
    maxPolls: 3,
    viewRun: () => {
      calls += 1;
      if (calls === 1) return infrastructureFailure;
      if (calls === 2) return { status: 'in_progress', conclusion: '', jobs: [] };
      return { status: 'completed', conclusion: 'success', jobs: [] };
    },
    rerunFailed: () => { reruns += 1; },
    sleepImpl: async () => {},
  });
  assert.equal(result.conclusion, 'success');
  assert.equal(reruns, 1);
});
