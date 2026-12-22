import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalUpdateManifestPayload } from '../common/update-signature.ts';
import { planCi } from '../scripts/ci-plan.mjs';
import { assetNames, createManifest, sha256File } from '../scripts/release-manifest.mjs';
import {
  expectedCandidateArtifactName, parseReleaseLookup, verifyCandidateBundle, verifyCandidateRun, verifyReleaseTarget,
} from '../scripts/release-gate.mjs';
import { validateVersionFiles } from '../scripts/release-policy.mjs';
import { firstFailure, parseArgs } from '../scripts/run-stage.mjs';
import { verifyManifest } from '../scripts/verify-release-manifest.mjs';

const VERSION = '1.3.7-test.1';
const SHA = 'a'.repeat(40);
const RUN_ID = 123456;
const REPOSITORY = 'owner/creaone';

function fixture(t, { localSource = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-release-governance-'));
  mkdirSync(join(directory, 'assets'));
  const keys = generateKeyPairSync('ed25519');
  const privateKeyPem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  for (const name of Object.values(assetNames(VERSION))) {
    writeFileSync(join(directory, 'assets', name), `locked candidate bytes: ${name}\n`);
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, assets: join(directory, 'assets'), privateKeyPem, publicKeyPem, localSource };
}

async function signedFixture(t, options = {}) {
  const value = fixture(t, options);
  await createManifest({
    directory: value.assets,
    version: VERSION,
    repository: REPOSITORY,
    notes: '只用于隔离测试签名链',
    privateKeyPem: value.privateKeyPem,
    publicKeyPem: value.publicKeyPem,
    publishedAt: '2026-12-22T00:00:00.000Z',
  });
  if (value.localSource) {
    const manifestPath = join(value.assets, 'latest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    for (const asset of Object.values(manifest.downloads)) {
      asset.url = 'https://updates.test/' + asset.fileName;
    }
    manifest.signature = sign(
      null,
      Buffer.from(canonicalUpdateManifestPayload(manifest), 'utf8'),
      value.privateKeyPem,
    ).toString('base64');
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  }
  return value;
}

async function candidateFixture(t) {
  const value = await signedFixture(t);
  const assets = [];
  for (const name of [...Object.values(assetNames(VERSION)), 'latest.json']) {
    const path = join(value.assets, name);
    assets.push({ fileName: name, sha256: await sha256File(path), size: readFileSync(path).length });
  }
  const checks = [
    'first-start', 'legacy-migration', 'core-session', 'approval', 'stop', 'window-restore',
    'notification', 'previous-release-upgrade',
  ].map(name => ({ name, status: 'passed', executed: true, skipped: false, simulated: false }));
  const acceptance = [
    ['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64'],
  ].map(([platform, arch]) => ({
    platform, arch, status: 'passed', executed: true, skipped: false,
    checks: platform === 'win32' ? checks : checks.filter(check => check.name !== 'previous-release-upgrade'),
  }));
  const report = {
    schemaVersion: 1,
    kind: 'creaone-release-candidate',
    status: 'accepted',
    version: VERSION,
    sha: SHA,
    runId: RUN_ID,
    workflow: '.github/workflows/release-candidate.yml',
    repository: REPOSITORY,
    createdAt: new Date().toISOString(),
    assets,
    acceptance,
  };
  writeFileSync(join(value.assets, 'candidate.json'), JSON.stringify(report, null, 2) + '\n');
  return { ...value, report };
}

test('版本号必须在 package.json 与两份根锁文件标识中完全一致', async () => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-version-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: VERSION }));
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ version: VERSION, packages: { '': { version: VERSION } } }));
    await validateVersionFiles(root, VERSION);
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ version: '1.3.6', packages: { '': { version: '1.3.6' } } }));
    await assert.rejects(validateVersionFiles(root, VERSION), /版本标识不一致/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('专用测试密钥与隔离清单源：签名通过，篡改哈希或签名即拒绝', async t => {
  const value = await signedFixture(t, { localSource: true });
  const manifestPath = join(value.assets, 'latest.json');
  await verifyManifest({
    manifestPath, directory: value.assets, version: VERSION, repository: REPOSITORY,
    publicKeyPem: value.publicKeyPem, allowLocalSource: true,
  });
  const file = join(value.assets, assetNames(VERSION).win32);
  writeFileSync(file, 'tampered installer bytes');
  await assert.rejects(verifyManifest({
    manifestPath, directory: value.assets, version: VERSION, repository: REPOSITORY,
    publicKeyPem: value.publicKeyPem, allowLocalSource: true,
  }), /SHA256 与更新清单不一致/u);
  writeFileSync(file, `locked candidate bytes: ${assetNames(VERSION).win32}\n`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.notes = '未重新签名的修改';
  writeFileSync(manifestPath, JSON.stringify(manifest));
  await assert.rejects(verifyManifest({
    manifestPath, directory: value.assets, version: VERSION, repository: REPOSITORY,
    publicKeyPem: value.publicKeyPem, allowLocalSource: true,
  }), /签名无效/u);
});

test('候选包只有三个平台安装包、签名清单、真实验收和逐文件哈希齐全时通过', async t => {
  const value = await candidateFixture(t);
  const result = await verifyCandidateBundle({
    directory: value.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: value.publicKeyPem,
  });
  assert.equal(result.report.status, 'accepted');
});

test('候选汇总从三个平台的真实验收记录冻结不可变报告，不丢失实际执行标记', async t => {
  const value = await candidateFixture(t);
  const acceptanceNames = ['acceptance-win-x64.json', 'acceptance-mac-arm64.json', 'acceptance-mac-x64.json'];
  const expected = [['win32', 'x64'], ['darwin', 'arm64'], ['darwin', 'x64']];
  const checks = [
    'first-start', 'legacy-migration', 'core-session', 'stop', 'approval', 'window-restore', 'notification',
  ].map(name => ({ name, status: 'passed', executed: true, skipped: false, simulated: false }));
  for (const [index, name] of acceptanceNames.entries()) {
    const [platform, arch] = expected[index];
    writeFileSync(join(value.assets, name), JSON.stringify({
      platform, arch, status: 'passed', checks:
        platform === 'win32' ? [...checks, { name: 'previous-release-upgrade', status: 'passed', executed: true, skipped: false }] : checks,
    }));
  }
  const stages = [
    'install', 'typecheck', 'lint', 'test', 'stability', 'icons', 'build', 'reader', 'smoke', 'package', 'package-verify',
  ];
  for (const [platform, arch] of expected) {
    for (const stage of stages) {
      writeFileSync(join(value.assets, `stage-${platform}-${arch}-${stage}.json`), JSON.stringify({
        platform: `${platform}-${arch}`, stage, status: 'passed',
      }));
    }
  }
  const output = join(value.directory, 'candidate');
  execFileSync(process.execPath, [
    'scripts/build-candidate-report.mjs',
    '--input', value.assets,
    '--output', output,
    '--version', VERSION,
    '--sha', SHA,
    '--run-id', String(RUN_ID),
    '--repository', REPOSITORY,
  ], { env: { ...process.env, CREAONE_UPDATE_PUBLIC_KEY: value.publicKeyPem }, stdio: 'pipe' });
  const report = JSON.parse(readFileSync(join(output, 'candidate.json'), 'utf8'));
  assert.equal(report.status, 'accepted');
  assert.ok(report.acceptance.every(item => item.executed === true && item.skipped === false));
  await verifyCandidateBundle({
    directory: output, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: value.publicKeyPem,
  });
});

test('候选门禁拒绝缺资产、哈希不符、伪造验收、旧 SHA 与已存在 Release', async t => {
  const missing = await candidateFixture(t);
  unlinkSync(join(missing.assets, assetNames(VERSION)['darwin-x64']));
  await assert.rejects(verifyCandidateBundle({
    directory: missing.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: missing.publicKeyPem,
  }), /ENOENT|缺少/u);

  const changed = await candidateFixture(t);
  writeFileSync(join(changed.assets, assetNames(VERSION).win32), 'bad bytes');
  await assert.rejects(verifyCandidateBundle({
    directory: changed.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: changed.publicKeyPem,
  }), /SHA256 不一致/u);

  const fake = await candidateFixture(t);
  fake.report.acceptance[0].checks[0].simulated = true;
  writeFileSync(join(fake.assets, 'candidate.json'), JSON.stringify(fake.report));
  await assert.rejects(verifyCandidateBundle({
    directory: fake.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: fake.publicKeyPem,
  }), /不得以模拟替代/u);

  await assert.rejects(verifyCandidateBundle({
    directory: changed.assets, version: VERSION, sha: 'b'.repeat(40), runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: changed.publicKeyPem,
  }), /候选 SHA 与请求不一致/u);
  assert.throws(() => verifyReleaseTarget({
    release: { id: 1 }, tag: 'v' + VERSION, version: VERSION, sha: SHA,
  }), /禁止覆盖/u);
});

test('发布只接受成功、同 SHA、人工触发且产物未过期的候选 run', () => {
  const run = {
    id: RUN_ID,
    head_sha: SHA,
    path: '.github/workflows/release-candidate.yml',
    event: 'workflow_dispatch',
    status: 'completed',
    conclusion: 'success',
    head_repository: { full_name: REPOSITORY },
  };
  const artifacts = {
    artifacts: [{
      id: 88,
      name: expectedCandidateArtifactName(VERSION, SHA),
      expired: false,
      expires_at: '2027-01-05T00:00:00Z',
      size_in_bytes: 42,
    }],
  };
  const now = new Date('2026-12-22T00:00:00Z');
  verifyCandidateRun({ run, artifacts, version: VERSION, sha: SHA, runId: RUN_ID, repository: REPOSITORY, now });
  assert.throws(() => verifyCandidateRun({
    run: { ...run, head_sha: 'c'.repeat(40) }, artifacts, version: VERSION, sha: SHA,
    runId: RUN_ID, repository: REPOSITORY, now,
  }), /SHA 与请求不一致/u);
  assert.throws(() => verifyCandidateRun({
    run: { ...run, conclusion: 'failure' }, artifacts, version: VERSION, sha: SHA,
    runId: RUN_ID, repository: REPOSITORY, now,
  }), /未成功/u);
  assert.throws(() => verifyCandidateRun({
    run, artifacts: { artifacts: [{ ...artifacts.artifacts[0], expired: true }] },
    version: VERSION, sha: SHA, runId: RUN_ID, repository: REPOSITORY, now,
  }), /已过期/u);
});

test('CI 影响分析：纯文档最小检查、已知模块裁剪、未知或构建配置回退全量', () => {
  assert.deepEqual(planCi(['docs/RELEASE.md']), {
    docsOnly: true, full: false, platform: false, tests: [],
    changed: ['docs/RELEASE.md'], reason: '仅文档变更',
  });
  const adapter = planCi(['src/runtime/harnesses/pi-adapter.ts']);
  assert.equal(adapter.full, false);
  assert.equal(adapter.platform, true);
  assert.ok(adapter.tests.includes('test/pi-adapter.test.mjs'));
  assert.equal(planCi(['test/acp-adapter.test.mjs']).platform, true);
  assert.equal(planCi(['src/runtime/new-subsystem.ts']).full, true);
  assert.equal(planCi(['package-lock.json']).full, true);
  assert.equal(planCi(['electron-builder.yml']).platform, true);
  assert.equal(planCi(['docs/example.js']).full, true);
});

test('Release 查询按 HTTP 状态 fail-closed，网络或权限错误不作为不存在', () => {
  assert.equal(parseReleaseLookup('404', ''), null);
  assert.deepEqual(parseReleaseLookup('200', '{"id": 7, "draft": true}'), { id: 7, draft: true });
  assert.throws(() => parseReleaseLookup('500', '{"message":"server error"}'), /HTTP 500/u);
  assert.throws(() => parseReleaseLookup('200', '{}'), /缺少 id/u);
});

test('阶段失败报告保留平台无关的测试名与首个错误，命令参数不被 shell 拼接', () => {
  const parsed = parseArgs([
    '--stage', 'test', '--platform', 'windows-x64', '--report', 'report.json',
    '--', 'node', '--test', 'test file.mjs',
  ]);
  assert.deepEqual(parsed.command, ['node', '--test', 'test file.mjs']);
  const failure = firstFailure([
    'not ok 4 - Windows 中文路径与 .cmd 调用',
    '  ---',
    '  error: expected the same working directory',
    '  expected: 中文 空格',
    '  actual: C:\\Windows',
    '  ...',
  ].join('\n'));
  assert.equal(failure.testName, 'Windows 中文路径与 .cmd 调用');
  assert.match(failure.firstError, /expected the same working directory/u);
});

test('工作流静态约束：CI 不打包签名、标签不能触发发布、生产私钥只在签名作业', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  assert.doesNotMatch(ci, /electron-builder|dist:(?:win|mac)|CREAONE_UPDATE_SIGNING_PRIVATE_KEY|gh release|git tag/u);
  assert.match(ci, /cancel-in-progress: true/u);
  assert.match(ci, /schedule:/u);

  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  assert.doesNotMatch(release, /push:\s*\n\s*tags:/u);
  assert.doesNotMatch(release, /npm (?:ci|test|run build)|electron-builder|dist:(?:win|mac)/u);
  assert.equal((release.match(/\$\{\{ secrets\.CREAONE_UPDATE_SIGNING_PRIVATE_KEY \}\}/g) || []).length, 1);
  const signBody = release.slice(release.indexOf('  sign:'), release.indexOf('  publish:'));
  const publishBody = release.slice(release.indexOf('  publish:'));
  assert.match(signBody, /CREAONE_UPDATE_SIGNING_PRIVATE_KEY/u);
  assert.doesNotMatch(publishBody, /CREAONE_UPDATE_SIGNING_PRIVATE_KEY/u);
  assert.match(release, /--http-status/u);
  assert.match(release, /name: signed-release\s+overwrite: true/u);

  const candidate = readFileSync('.github/workflows/release-candidate.yml', 'utf8');
  const candidateSign = candidate.slice(candidate.indexOf('  sign-candidate-manifest:'),
    candidate.indexOf('  assemble:'));
  assert.equal((candidate.match(/\$\{\{ secrets\.CREAONE_UPDATE_SIGNING_PRIVATE_KEY \}\}/g) || []).length, 1);
  assert.match(candidateSign, /environment: release-signing/u);
  assert.doesNotMatch(candidate.slice(0, candidate.indexOf('  sign-candidate-manifest:')),
    /CREAONE_UPDATE_SIGNING_PRIVATE_KEY/u);
  assert.match(candidate, /name: candidate-input-\$\{\{ matrix\.key \}\}\n\s+overwrite: true/u);
  assert.match(candidate, /pattern: candidate-input-\*/u);
  assert.doesNotMatch(candidate, /candidate-input-\$\{\{ matrix\.key \}\}-\$\{\{ github\.run_attempt \}\}/u);
});
