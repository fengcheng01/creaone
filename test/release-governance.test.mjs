import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { canonicalUpdateManifestPayload } from '../common/update-signature.ts';
import { planCi } from '../scripts/ci-plan.mjs';
import { assetNames, createManifest, sha256File } from '../scripts/release-manifest.mjs';
import {
  assertCandidateStageCoverage, expectedCandidateArtifactName, parseReleaseLookup, verifyCandidateBundle, verifyCandidateRun, verifyReleaseTarget,
} from '../scripts/release-gate.mjs';
import { macAppDirectory, stageCandidateInput } from '../scripts/release-package-layout.mjs';
import { validateVersionFiles, validateWorkflowInputs } from '../scripts/release-policy.mjs';
import {
  analyzeReleaseTiming,
  auditReleaseAttempts,
  classifyJobOutcome,
  verifyReleaseAttempts,
} from '../scripts/release-timing.mjs';
import { firstFailure, parseArgs } from '../scripts/run-stage.mjs';
import {
  classifyStabilityExecution, stabilityTargets, verifyStabilityEvidence,
} from '../scripts/stability-evidence.mjs';
import {
  buildReleaseValidationManifest,
  collectReusableValidationJobs,
  expectedValidationArtifactName,
  fetchReleaseValidationResult,
  requiredReleaseValidationJobs,
  requiredValidationEvidenceArtifacts,
  selectReleaseValidationRun,
  verifyReleaseValidationRun,
  verifyValidationManifest,
} from '../scripts/verify-release-validation.mjs';
import { verifyManifest } from '../scripts/verify-release-manifest.mjs';

const VERSION = '1.3.7-test.1';
const SHA = 'a'.repeat(40);
const RUN_ID = 123456;
const REPOSITORY = 'owner/creaone';

function collectRunScripts(value, scripts = []) {
  if (!value || typeof value !== 'object') return scripts;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'run' && typeof child === 'string') scripts.push(child);
    else collectRunScripts(child, scripts);
  }
  return scripts;
}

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

function stabilityFixture(platform, arch) {
  const targets = stabilityTargets(platform);
  let tick = 0;
  const iterations = [];
  for (const [targetIndex, target] of targets.entries()) {
    for (let iteration = 1; iteration <= 10; iteration++) {
      const reportFile = `stability-${platform}-${arch}-${targetIndex + 1}-${iteration}.json`;
      const startedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
      const completedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
      const result = {
        ...target, iteration, status: 'passed', exitCode: 0,
        startedAt, completedAt, durationMs: 1000, reportFile,
      };
      iterations.push({
        result,
        document: {
          schemaVersion: 1,
          kind: 'creaone-stability-iteration',
          platform,
          arch,
          iterations: 10,
          ...result,
        },
      });
    }
  }
  const results = iterations.map(item => item.result);
  return {
    report: {
      schemaVersion: 1, platform, arch, status: 'passed', iterations: 10,
      startedAt: results[0].startedAt, completedAt: results.at(-1).completedAt,
      targets, results, iterationReports: results.map(item => item.reportFile), flakyFailures: [],
    },
    iterations,
  };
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
    'notification', 'windows-taskbar-restore', 'previous-release-upgrade', 'artifact-reader-preview',
  ].map(name => ({ name, status: 'passed', executed: true, skipped: false, simulated: false }));
  const acceptance = [
    ['win32', 'x64'], ['darwin', 'arm64'],
  ].map(([platform, arch]) => ({
    platform, arch, status: 'passed', executed: true, skipped: false,
    checks: platform === 'win32'
      ? checks.filter(check => check.name !== 'artifact-reader-preview')
      : checks.filter(check =>
          check.name !== 'previous-release-upgrade' && check.name !== 'windows-taskbar-restore'),
  }));
  const packageVerification = [
    {
      platform: 'darwin', expectedArch: 'arm64', status: 'passed',
      macos: {
        minimumSystemVersion: '15.0',
        executableArchitectures: ['arm64'],
        readerArchitectures: ['arm64'],
        readerBuildVersions: { arm64: '15.0' },
      },
    },
  ];
  const stabilityFixtures = [
    ['win32', 'x64'],
    ['darwin', 'arm64'],
  ].map(([platform, arch]) => stabilityFixture(platform, arch));
  const stabilityReports = stabilityFixtures.map(item => item.report);
  const validationManifest = {
    schemaVersion: 1,
    kind: 'creaone-release-validation',
    status: 'passed',
    version: VERSION,
    sha: SHA,
    repository: REPOSITORY,
    runId: RUN_ID,
    runAttempt: 1,
    runUrl: `https://github.test/actions/runs/${RUN_ID}`,
    createdAt: new Date().toISOString(),
    requiredJobs: requiredReleaseValidationJobs.map((name, index) => ({
      name,
      id: 7000 + index,
      attempt: 1,
      status: 'completed',
      conclusion: 'success',
      runnerName: 'GitHub Actions',
      queueMs: 1000,
      durationMs: 2000,
    })),
    timing: {
      attemptAudit: {
        ok: true,
        violations: [],
      },
    },
  };
  const stabilityEvidence = join(value.assets, 'evidence', 'stability');
  mkdirSync(stabilityEvidence, { recursive: true });
  writeFileSync(
    join(value.assets, 'evidence', 'validation-manifest.json'),
    JSON.stringify(validationManifest, null, 2) + '\n',
  );
  for (const stability of stabilityFixtures) {
    for (const iteration of stability.iterations) {
      writeFileSync(join(stabilityEvidence, iteration.result.reportFile),
        JSON.stringify(iteration.document));
    }
  }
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
    packageVerification,
    stabilityReports,
    validation: {
      runId: validationManifest.runId,
      runAttempt: validationManifest.runAttempt,
      runUrl: validationManifest.runUrl,
      requiredJobs: validationManifest.requiredJobs,
    },
  };
  writeFileSync(join(value.assets, 'candidate.json'), JSON.stringify(report, null, 2) + '\n');
  return { ...value, report, stabilityFixtures, validationManifest };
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

test('工作流输入在进入 Shell 前校验并通过环境变量传递', () => {
  assert.deepEqual(validateWorkflowInputs({ version: VERSION, sha: SHA, runId: String(RUN_ID) }), {
    version: VERSION, sha: SHA, runId: RUN_ID,
  });
  assert.throws(() => validateWorkflowInputs({ version: VERSION, sha: SHA, runId: '1; echo bad' }), /正整数/u);
  for (const file of ['ci.yml', 'release-validation.yml', 'release-candidate.yml', 'release.yml', 'release-auto.yml']) {
    const workflow = parse(readFileSync(new URL('../.github/workflows/' + file, import.meta.url), 'utf8'));
    for (const script of collectRunScripts(workflow.jobs)) {
      assert.doesNotMatch(script, /\$\{\{\s*inputs\./u, `${file} 的 Shell 脚本不得直接插值工作流输入`);
    }
    if (['release-validation.yml', 'release-candidate.yml', 'release.yml'].includes(file)) {
      const verifyJob = ['release-validation.yml', 'release-candidate.yml'].includes(file)
        ? workflow.jobs.preflight
        : workflow.jobs.verify;
      assert.match(verifyJob.steps[0].run, /SHA 必须是 40 位小写十六进制/u);
      assert.equal(verifyJob.steps[1].uses, 'actions/checkout@v5');
    }
  }
});

test('仅 macOS ARM64 输出目录可进入候选，合并后根目录可签名', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-candidate-layout-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const release = join(directory, 'release');
  mkdirSync(join(release, 'mac-arm64', 'CreaOne.app', 'Contents', 'Resources'), { recursive: true });
  assert.equal(macAppDirectory(release, 'arm64'), join(release, 'mac-arm64', 'CreaOne.app'));
  assert.throws(() => macAppDirectory(release, 'x64'), /只支持 macOS arm64/u);

  const names = assetNames(VERSION);
  for (const name of Object.values(names)) writeFileSync(join(release, name), `candidate ${name}\n`);
  const reports = join(directory, 'reports');
  mkdirSync(reports);
  writeFileSync(join(reports, 'acceptance-win-x64.json'), '{"status":"passed"}\n');
  for (const [target, arch, key] of [['win', 'x64', 'win32-x64'], ['mac', 'arm64', 'darwin-arm64']]) {
    stageCandidateInput({
      releaseDirectory: release,
      reportsDirectory: reports,
      outputDirectory: join(directory, 'artifacts', key),
      target,
      arch,
      version: VERSION,
    });
  }
  const merged = join(directory, 'installers');
  for (const key of ['win32-x64', 'darwin-arm64']) {
    cpSync(join(directory, 'artifacts', key, 'assets'), join(merged, 'assets'), { recursive: true });
    cpSync(join(directory, 'artifacts', key, 'reports'), join(merged, 'reports'), { recursive: true });
  }
  assert.ok(existsSync(join(merged, 'assets', names.win32)));
  assert.ok(existsSync(join(merged, 'assets', names['darwin-arm64'])));
  assert.ok(existsSync(join(merged, 'reports', 'acceptance-win-x64.json')));
  assert.equal(existsSync(join(merged, 'assets', 'build')), false);
  const keys = generateKeyPairSync('ed25519');
  const notes = join(directory, 'notes.md');
  writeFileSync(notes, '候选签名测试\n');
  await createManifest({
    directory: join(merged, 'assets'),
    version: VERSION,
    repository: REPOSITORY,
    notes,
    privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    publishedAt: '2026-12-22T00:00:00.000Z',
  });
  assert.ok(existsSync(join(merged, 'assets', 'latest.json')));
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

test('演练标签仅接受 pipeline-rehearsal-<run>-<attempt>，正式清单仍强制 v 前缀', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-rehearsal-tag-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const names = assetNames(VERSION);
  writeFileSync(join(dir, names.win32), `win bytes ${VERSION}\n`);
  writeFileSync(join(dir, names['darwin-arm64']), `mac bytes ${VERSION}\n`);
  const keys = generateKeyPairSync('ed25519');
  const common = {
    directory: dir,
    version: VERSION,
    repository: REPOSITORY,
    notes: 'rehearsal',
    privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    publishedAt: '2026-12-24T00:00:00.000Z',
  };
  await assert.rejects(createManifest({ ...common, tag: 'pipeline-rehearsal-51548922369-1' }),
    /清单版本与发布标签不一致/u);
  await assert.rejects(createManifest({
    ...common, tag: 'v' + VERSION + '-rehearsal', allowRehearsalTag: true,
  }), /清单版本与发布标签不一致/u);
  await assert.rejects(createManifest({
    ...common, tag: 'pipeline-rehearsal-latest-1', allowRehearsalTag: true,
  }), /清单版本与发布标签不一致/u);
  const rehearsal = await createManifest({
    ...common, tag: 'pipeline-rehearsal-51548922369-1', allowRehearsalTag: true,
  });
  assert.match(rehearsal.manifest.downloads.win32.url, /\/releases\/download\/pipeline-rehearsal-51548922369-1\//u);
});

test('签名清单只允许 Windows 与 macOS ARM64，额外通用 darwin 或 darwin-x64 键会被拒绝', async t => {
  const value = await signedFixture(t, { localSource: true });
  const manifestPath = join(value.assets, 'latest.json');
  const original = readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(original);
  assert.deepEqual(Object.keys(manifest.downloads).sort(), ['darwin-arm64', 'win32']);
  for (const key of ['darwin', 'darwin-x64']) {
    const changed = structuredClone(manifest);
    changed.downloads[key] = { ...changed.downloads['darwin-arm64'] };
    changed.signature = sign(
      null,
      Buffer.from(canonicalUpdateManifestPayload(changed), 'utf8'),
      value.privateKeyPem,
    ).toString('base64');
    writeFileSync(manifestPath, JSON.stringify(changed, null, 2) + '\n');
    await assert.rejects(verifyManifest({
      manifestPath,
      directory: value.assets,
      version: VERSION,
      repository: REPOSITORY,
      publicKeyPem: value.publicKeyPem,
      allowLocalSource: true,
    }), /更新清单平台集合不完整/u);
  }
  writeFileSync(manifestPath, original);
});

test('Release 资产核验只接受 Windows x64、macOS ARM64 与 latest.json', async t => {
  const value = await signedFixture(t);
  const names = [...Object.values(assetNames(VERSION)), 'latest.json'];
  const assets = [];
  for (const name of names) {
    assets.push({
      name,
      size: readFileSync(join(value.assets, name)).length,
      digest: `sha256:${await sha256File(join(value.assets, name))}`,
    });
  }
  const releasePath = join(value.directory, 'draft.json');
  const release = { draft: true, tag_name: 'v' + VERSION, prerelease: true, assets };
  writeFileSync(releasePath, JSON.stringify(release));
  const args = [
    'scripts/verify-release-assets.mjs',
    '--release', releasePath,
    '--directory', value.assets,
    '--version', VERSION,
    '--expect-draft', 'true',
  ];
  execFileSync(process.execPath, args, { stdio: 'pipe' });

  const intelName = `CreaOne-${VERSION}-mac-x64.dmg`;
  writeFileSync(join(value.assets, intelName), 'intel package');
  assets.push({
    name: intelName,
    size: readFileSync(join(value.assets, intelName)).length,
    digest: `sha256:${await sha256File(join(value.assets, intelName))}`,
  });
  writeFileSync(releasePath, JSON.stringify(release));
  assert.throws(() => execFileSync(process.execPath, args, { stdio: 'pipe' }), /资产集合/u);
});

test('候选包只有 Windows 与 macOS ARM64 安装包、签名清单、真实验收和逐文件哈希齐全时通过', async t => {
  const value = await candidateFixture(t);
  const result = await verifyCandidateBundle({
    directory: value.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: value.publicKeyPem,
  });
  assert.equal(result.report.status, 'accepted');
});

test('候选汇总从两个平台的真实验收记录冻结不可变报告，不丢失实际执行标记', async t => {
  const value = await candidateFixture(t);
  const acceptanceNames = ['acceptance-win-x64.json', 'acceptance-mac-arm64.json'];
  const expected = [['win32', 'x64'], ['darwin', 'arm64']];
  const checks = [
    'first-start', 'legacy-migration', 'core-session', 'stop', 'approval', 'window-restore', 'notification',
  ].map(name => ({ name, status: 'passed', executed: true, skipped: false, simulated: false }));
  for (const [index, name] of acceptanceNames.entries()) {
    const [platform, arch] = expected[index];
    writeFileSync(join(value.assets, name), JSON.stringify({
      platform, arch, status: 'passed', checks:
        platform === 'win32'
          ? [
              ...checks,
              { name: 'windows-taskbar-restore', status: 'passed', executed: true, skipped: false },
              { name: 'previous-release-upgrade', status: 'passed', executed: true, skipped: false },
            ]
          : [
              ...checks,
              { name: 'artifact-reader-preview', status: 'passed', executed: true, skipped: false },
            ],
    }));
  }
  writeFileSync(join(value.assets, 'package-verify-arm64.json'), JSON.stringify({
    platform: 'darwin',
    expectedArch: 'arm64',
    status: 'passed',
    macos: {
      minimumSystemVersion: '15.0',
      executableArchitectures: ['arm64'],
      readerArchitectures: ['arm64'],
      readerBuildVersions: { arm64: '15.0' },
    },
  }));
  const stages = [
    'install', 'typecheck', 'lint', 'test', 'stability', 'icons', 'build', 'reader', 'smoke', 'package', 'package-verify',
  ];
  for (const [platform, arch] of expected) {
    for (const stage of stages) {
      writeFileSync(join(value.assets, `stage-${platform}-${arch}-${stage}.json`), JSON.stringify({
        platform: `${platform}-${arch}`, stage, status: 'passed',
      }));
    }
    const stability = value.stabilityFixtures.find(item =>
      item.report.platform === platform && item.report.arch === arch);
    writeFileSync(join(value.assets, `stability-${platform}-${arch}.json`),
      JSON.stringify(stability.report));
    for (const iteration of stability.iterations) {
      writeFileSync(join(value.assets, iteration.result.reportFile),
        JSON.stringify(iteration.document));
    }
  }
  rmSync(join(value.assets, 'evidence'), { recursive: true, force: true });
  writeFileSync(
    join(value.assets, 'validation-manifest.json'),
    JSON.stringify(value.validationManifest, null, 2) + '\n',
  );
  const output = join(value.directory, 'candidate');
  execFileSync(process.execPath, [
    'scripts/build-candidate-report.mjs',
    '--input', value.assets,
    '--output', output,
    '--version', VERSION,
    '--sha', SHA,
    '--run-id', String(RUN_ID),
    '--repository', REPOSITORY,
    '--validation-run-id', String(RUN_ID),
  ], { env: { ...process.env, CREAONE_UPDATE_PUBLIC_KEY: value.publicKeyPem }, stdio: 'pipe' });
  const report = JSON.parse(readFileSync(join(output, 'candidate.json'), 'utf8'));
  assert.equal(report.status, 'accepted');
  assert.ok(report.acceptance.every(item => item.executed === true && item.skipped === false));
  assert.equal(report.packageVerification.length, 1);
  assert.equal(report.validation.runId, RUN_ID);
  assert.equal(report.validation.requiredJobs.length, requiredReleaseValidationJobs.length);
  assert.deepEqual(
    report.stabilityReports.map(item => [item.platform, item.arch]).sort(),
    [['darwin', 'arm64'], ['win32', 'x64']].sort(),
  );
  for (const name of ['stability-win32-x64.json', 'stability-darwin-arm64.json']) {
    assert.ok(existsSync(join(output, 'evidence', 'stability', name)));
  }
  // 每个平台的结果数 = 该平台稳定性目标数 × 连续 10 次；目标清单增减时自动跟随。
  for (const item of report.stabilityReports) {
    assert.equal(item.results.length, stabilityTargets(item.platform).length * 10);
  }
  for (const stability of value.stabilityFixtures) {
    for (const iteration of stability.iterations) {
      assert.ok(existsSync(join(output, 'evidence', 'stability', iteration.result.reportFile)));
    }
  }
  await verifyCandidateBundle({
    directory: output, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: value.publicKeyPem,
  });
});

test('候选门禁拒绝缺资产、哈希不符、伪造验收、旧 SHA 与已存在 Release', async t => {
  const missing = await candidateFixture(t);
  unlinkSync(join(missing.assets, assetNames(VERSION)['darwin-arm64']));
  await assert.rejects(verifyCandidateBundle({
    directory: missing.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: missing.publicKeyPem,
  }), /ENOENT|缺少/u);

  const missingValidation = await candidateFixture(t);
  unlinkSync(join(missingValidation.assets, 'evidence', 'validation-manifest.json'));
  await assert.rejects(verifyCandidateBundle({
    directory: missingValidation.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: missingValidation.publicKeyPem,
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

  const windowsAcceptance = await candidateFixture(t);
  const windows = windowsAcceptance.report.acceptance.find(item => item.platform === 'win32');
  windows.checks = windows.checks.filter(check => check.name !== 'windows-taskbar-restore');
  writeFileSync(join(windowsAcceptance.assets, 'candidate.json'), JSON.stringify(windowsAcceptance.report));
  await assert.rejects(verifyCandidateBundle({
    directory: windowsAcceptance.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: windowsAcceptance.publicKeyPem,
  }), /windows-taskbar-restore/u);

  const wrongMinimum = await candidateFixture(t);
  wrongMinimum.report.packageVerification[0].macos.minimumSystemVersion = '14.7';
  writeFileSync(join(wrongMinimum.assets, 'candidate.json'), JSON.stringify(wrongMinimum.report));
  await assert.rejects(verifyCandidateBundle({
    directory: wrongMinimum.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: wrongMinimum.publicKeyPem,
  }), /最低系统版本不符/u);

  const flaky = await candidateFixture(t);
  flaky.report.stabilityReports.find(item => item.platform === 'darwin' && item.arch === 'arm64')
    .flakyFailures.push({ testName: '偶发失败' });
  writeFileSync(join(flaky.assets, 'candidate.json'), JSON.stringify(flaky.report));
  await assert.rejects(verifyCandidateBundle({
    directory: flaky.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: flaky.publicKeyPem,
  }), /记录了偶发失败/u);

  const missingStability = await candidateFixture(t);
  const missingIteration = missingStability.report.stabilityReports[0].iterationReports[0];
  unlinkSync(join(missingStability.assets, 'evidence', 'stability', missingIteration));
  await assert.rejects(verifyCandidateBundle({
    directory: missingStability.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: missingStability.publicKeyPem,
  }), /ENOENT/u);

  await assert.rejects(verifyCandidateBundle({
    directory: changed.assets, version: VERSION, sha: 'b'.repeat(40), runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: changed.publicKeyPem,
  }), /候选 SHA 与请求不一致/u);
  assert.throws(() => verifyReleaseTarget({
    release: { id: 1 }, tag: 'v' + VERSION, version: VERSION, sha: SHA,
  }), /禁止覆盖/u);
});

test('稳定性门禁逐目标要求 10 次唯一且一致的执行记录', async t => {
  const truncated = await candidateFixture(t);
  for (const report of truncated.report.stabilityReports) {
    report.results = report.results.slice(0, 1);
    report.iterationReports = report.iterationReports.slice(0, 1);
  }
  writeFileSync(join(truncated.assets, 'candidate.json'), JSON.stringify(truncated.report));
  await assert.rejects(verifyCandidateBundle({
    directory: truncated.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: truncated.publicKeyPem,
  }), new RegExp(`稳定性结果应为 ${stabilityTargets('win32').length * 10} 次`, 'u'));

  const duplicated = await candidateFixture(t);
  const duplicatedReport = duplicated.report.stabilityReports
    .find(item => item.platform === 'darwin' && item.arch === 'arm64');
  duplicatedReport.results[1] = { ...duplicatedReport.results[0] };
  duplicatedReport.iterationReports[1] = duplicatedReport.iterationReports[0];
  writeFileSync(join(duplicated.assets, 'candidate.json'), JSON.stringify(duplicated.report));
  await assert.rejects(verifyCandidateBundle({
    directory: duplicated.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: duplicated.publicKeyPem,
  }), /稳定性结果重复/u);

  const inconsistentEvidence = await candidateFixture(t);
  const inconsistentReport = inconsistentEvidence.report.stabilityReports
    .find(item => item.platform === 'darwin' && item.arch === 'arm64');
  const [firstResult, secondResult] = inconsistentReport.results;
  writeFileSync(
    join(inconsistentEvidence.assets, 'evidence', 'stability', secondResult.reportFile),
    readFileSync(join(inconsistentEvidence.assets, 'evidence', 'stability', firstResult.reportFile)),
  );
  await assert.rejects(verifyCandidateBundle({
    directory: inconsistentEvidence.assets, version: VERSION, sha: SHA, runId: RUN_ID,
    repository: REPOSITORY, publicKeyPem: inconsistentEvidence.publicKeyPem,
  }), /轮次不一致|报告名不一致/u);

  const intel = stabilityFixture('darwin', 'x64');
  await assert.rejects(verifyStabilityEvidence({
    report: intel.report,
    platform: 'darwin',
    arch: 'x64',
    loadIteration: async name => intel.iterations
      .find(item => item.result.reportFile === name).document,
  }), /仅支持 Windows x64 与 macOS ARM64/u);
});

test('发布前验证与候选打包分离，固定 macOS 15 并按平台冻结测试与稳定性证据', () => {
  const ci = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  assert.deepEqual(ci.jobs.platform.strategy.matrix.include.map(item => item.os),
    ['windows-2025', 'macos-15']);
  assert.equal(ci.jobs.stability, undefined);
  assert.ok(ci.jobs.platform.steps.some(step => step.name === '高风险用例连续 10 次'));
  assert.match(ci.jobs.plan.outputs.platform_tests, /steps\.plan\.outputs\.platform_tests/u);
  const platformTests = ci.jobs.platform.steps.find(step => step.name === 'Windows/macOS 专项测试');
  assert.match(platformTests.env.PLATFORM_TESTS_JSON, /needs\.plan\.outputs\.platform_tests/u);
  assert.match(platformTests.run, /PLATFORM_TESTS_JSON/u);
  assert.doesNotMatch(platformTests.run, /test\/pi-adapter\.test\.mjs test\/acp-adapter/u);

  const validationText = readFileSync(
    new URL('../.github/workflows/release-validation.yml', import.meta.url), 'utf8');
  const validation = parse(validationText);
  assert.deepEqual(validation.jobs.platform.strategy.matrix.include.map(item => item.os),
    ['windows-2025', 'macos-15']);
  assert.equal(validation.jobs.full, undefined);
  assert.equal(validation.jobs.stability, undefined);
  assert.match(validationText, /run-full-tests\.mjs --timeout-ms 300000/u);
  assert.match(validationText, /npm run test:renderer/u);
  assert.match(validationText, /run-stability\.mjs "qa-tmp\/reports\/stability-\$\{\{ matrix\.platform \}\}\.json"/u);
  assert.match(validationText, /finalize-validation-evidence\.mjs/u);
  assert.match(validationText, /resolve-release-evidence\.mjs/u);
  assert.match(validationText, /name: creaone-validation-\$\{\{ inputs\.version \}\}-\$\{\{ inputs\.sha \}\}/u);
  assert.doesNotMatch(validationText, /electron-builder|dist:(?:win|mac)|CREAONE_UPDATE_SIGNING_PRIVATE_KEY/u);
  const platformSteps = validation.jobs.platform.steps;
  const fullEvidenceIndex = platformSteps.findIndex(step => step.name === '生成冻结平台全量证据');
  const stabilityIndex = platformSteps.findIndex(step => step.name === '平台高风险用例连续 10 次');
  assert.ok(fullEvidenceIndex >= 0 && stabilityIndex >= 0 && fullEvidenceIndex < stabilityIndex,
    '全量证据必须在稳定性测试之前独立保存，稳定性失败不得导致全量重跑');
  assert.ok(platformSteps.some(step =>
    String(step.uses || '').includes('actions/upload-artifact')
    && step.with?.name === 'validation-new-${{ matrix.full_gate }}'
    && platformSteps.indexOf(step) < stabilityIndex),
  '全量证据上传必须先于稳定性步骤');
  const resumeStep = platformSteps.find(step => step.id === 'stability_resume');
  assert.ok(resumeStep && String(resumeStep.run).includes('resume-stability-targets.mjs'),
    '平台作业必须恢复上一 attempt 已通过的稳定性目标');
  const partialEvidence = platformSteps.find(step => step.id === 'stability_evidence');
  assert.ok(partialEvidence && String(partialEvidence.if).includes('always()')
    && String(partialEvidence.run).includes('--allow-partial true'),
  '稳定性测试失败时仍须保存已通过目标的证据');
  assert.ok(platformSteps.some(step =>
    String(step.uses || '').includes('actions/upload-artifact')
    && String(step.with?.name).includes('validation-new-${{ matrix.stability_gate }}-${{ github.run_attempt }}')),
  '稳定性证据 artifact 名称必须绑定真实 attempt，避免覆盖上一 attempt');

  for (const file of ['ci.yml', 'release-validation.yml', 'release-candidate.yml', 'release.yml', 'release-auto.yml']) {
    const workflow = parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8'));
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.shell !== 'pwsh' || typeof step.run !== 'string') continue;
        assert.doesNotMatch(step.run, /\\\r?\n/u,
          `${file} 的 PowerShell 步骤「${step.name}」必须使用 PowerShell 续行或写成单行，反斜杠续行会导致解析失败`);
      }
    }
  }
  for (const file of readdirSync(new URL('../scripts', import.meta.url)).filter(name => name.endsWith('.ps1'))) {
    const raw = readFileSync(new URL(`../scripts/${file}`, import.meta.url));
    const hasBom = raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF;
    assert.ok(hasBom || [...raw].every(byte => byte < 0x80),
      `scripts/${file} 含非 ASCII 字符时必须带 UTF-8 BOM，否则 Windows PowerShell 5.1 会按本地代码页解析失败`);
  }

  const candidateText = readFileSync(
    new URL('../.github/workflows/release-candidate.yml', import.meta.url), 'utf8');
  assert.match(candidateText, /release-package-layout\.mjs resources/u);
  assert.match(candidateText, /release-package-layout\.mjs stage/u);
  assert.match(candidateText, /path: candidate-stage\//u);
  assert.match(candidateText, /release-manifest\.mjs installers\/assets/u);
  assert.match(candidateText, /path: installers\/assets\/latest\.json/u);
  assert.match(candidateText, /security create-keychain/u);
  assert.match(candidateText, /security default-keychain -d user -s "\$keychain"/u);
  assert.match(candidateText, /security delete-keychain/u);
  assert.doesNotMatch(candidateText, /run-stability\.mjs|npm test|--stage (?:typecheck|lint|test|stability)/u);
  assert.match(candidateText, /verify-release-validation\.mjs candidate/u);
  assert.match(candidateText, /--wait-seconds 2700/u);
  assert.match(candidateText, /gh run download "\$run_id"/u);
  assert.match(candidateText, /--validation-run-id "\$validation_run_id"/u);

  const stabilityText = readFileSync(new URL('../scripts/run-stability.mjs', import.meta.url), 'utf8');
  assert.match(stabilityText, /creaone-stability-iteration/u);
  const stabilityContract = readFileSync(
    new URL('../scripts/stability-evidence.mjs', import.meta.url), 'utf8');
  assert.match(stabilityContract, /Pi 等待模型时响应停止请求/u);
  assert.match(stabilityContract, /stabilityTargets/u);

  const packagedText = readFileSync(new URL('../scripts/verify-packaged-app.mjs', import.meta.url), 'utf8');
  assert.match(packagedText, /windows-taskbar-restore/u);
  assert.match(packagedText, /restore-windows-taskbar\.ps1/u);
  assert.match(packagedText, /artifact-reader-preview/u);
  assert.match(packagedText, /--use-mock-keychain/u);
  assert.match(packagedText, /collectStartupDiagnostics/u);
  const diagnosticsText = readFileSync(
    new URL('../scripts/acceptance-diagnostics.mjs', import.meta.url), 'utf8');
  assert.match(diagnosticsText, /main-crash\.log/u);
});

test('发布前验证门禁只接受最新同 SHA 成功 run 与未过期的冻结证据', async () => {
  const run = {
    id: 9100,
    run_attempt: 2,
    head_sha: SHA,
    head_branch: 'main',
    head_repository: { full_name: REPOSITORY },
    path: '.github/workflows/release-validation.yml',
    event: 'workflow_dispatch',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-23T04:00:00Z',
    html_url: 'https://github.test/run/9100',
  };
  const artifact = {
    id: 77,
    name: expectedValidationArtifactName(VERSION, SHA),
    expired: false,
    expires_at: '2027-01-05T00:00:00Z',
    size_in_bytes: 512,
    workflow_run: { id: run.id },
  };
  const platformArtifacts = requiredValidationEvidenceArtifacts.map((name, index) => ({
    ...artifact,
    id: 80 + index,
    name,
  }));
  assert.deepEqual(requiredValidationEvidenceArtifacts, []);
  const allArtifacts = [artifact, ...platformArtifacts];
  const now = new Date('2026-12-23T06:00:00Z');
  const result = verifyReleaseValidationRun({
    run, artifacts: { artifacts: allArtifacts }, version: VERSION, sha: SHA,
    repository: REPOSITORY, now,
  });
  assert.equal(result.runId, run.id);
  assert.equal(result.artifactName, artifact.name);

  const older = { ...run, id: 9099, created_at: '2026-12-23T03:00:00Z' };
  const newerFailure = {
    ...run, id: 9101, conclusion: 'failure', created_at: '2026-12-23T05:00:00Z',
  };
  assert.equal(selectReleaseValidationRun([older, newerFailure], {
    sha: SHA, repository: REPOSITORY,
  }).id, 9101);
  assert.throws(() => verifyReleaseValidationRun({
    run: newerFailure, artifacts: { artifacts: allArtifacts }, version: VERSION, sha: SHA,
    repository: REPOSITORY, now,
  }), /未成功/u);
  assert.throws(() => verifyReleaseValidationRun({
    run, artifacts: { artifacts: [{ ...artifact, expired: true }, ...platformArtifacts] },
    version: VERSION, sha: SHA,
    repository: REPOSITORY, now,
  }), /已过期/u);
  assert.throws(() => verifyReleaseValidationRun({
    run, artifacts: { artifacts: [{ ...artifact, name: 'wrong-artifact' }, ...platformArtifacts] },
    version: VERSION, sha: SHA, repository: REPOSITORY, now,
  }), /缺少通过证据/u);
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    const body = url.includes('/workflows/release-validation.yml/runs')
      ? { total_count: 1, workflow_runs: [run] }
      : { total_count: allArtifacts.length, artifacts: allArtifacts };
    return { ok: true, status: 200, json: async () => body };
  };
  const fetched = await fetchReleaseValidationResult({
    version: VERSION, sha: SHA, repository: REPOSITORY,
    token: 'test-token', fetchImpl, now,
  });
  assert.equal(fetched.runId, run.id);
  assert.match(calls[0], new RegExp(`/workflows/release-validation\\.yml/runs\\?head_sha=${SHA}&per_page=100&page=1$`, 'u'));
  assert.match(calls[1], /\/actions\/runs\/9100\/artifacts\?per_page=100&page=1$/u);
});

test('验证作业跨 attempt 复用成功结果，但最新失败不得回退到旧成功', () => {
  const job = (name, id, conclusion = 'success', attempt = 1) => ({
    id,
    name,
    status: 'completed',
    conclusion,
    runner_name: 'GitHub Actions',
    created_at: `2026-12-23T04:0${attempt}:00Z`,
    started_at: `2026-12-23T04:0${attempt + 1}:00Z`,
    completed_at: `2026-12-23T04:0${attempt + 2}:00Z`,
    steps: [{ name: '全量单元测试', status: 'completed', conclusion, started_at: '2026-12-23T04:01:00Z', completed_at: '2026-12-23T04:02:00Z' }],
  });
  const firstAttempt = requiredReleaseValidationJobs.map((name, index) => job(name, 8000 + index));
  firstAttempt.find(item => item.name === 'stability (win32-x64)').conclusion = 'failure';
  const secondAttempt = [job('stability (win32-x64)', 8100, 'success', 2)];
  const reusable = collectReusableValidationJobs([
    { attempt: 1, jobs: firstAttempt },
    { attempt: 2, jobs: secondAttempt },
  ]);
  assert.equal(reusable.find(item => item.name === 'stability (win32-x64)').attempt, 2);
  assert.equal(reusable.find(item => item.name === 'stability (darwin-arm64)').attempt, 1);

  assert.throws(() => collectReusableValidationJobs([
    { attempt: 1, jobs: requiredReleaseValidationJobs.map((name, index) => job(name, 8200 + index)) },
    {
      attempt: 2,
      jobs: [job('stability (win32-x64)', 8300, 'failure', 2)],
    },
  ]), /最新一次运行未通过/u);
  assert.throws(() => collectReusableValidationJobs([
    { attempt: 1, jobs: firstAttempt.filter(item => item.name !== 'linux-full') },
  ]), /缺少必需作业：linux-full/u);
});

test('同 SHA attempt 审计只允许重跑未成功作业，GitHub 克隆的成功记录不算重跑', () => {
  const job = (name, id, conclusion, startedAt, runnerName) => ({
    id,
    name,
    status: 'completed',
    conclusion,
    runner_name: runnerName,
    created_at: '2026-12-23T04:00:00Z',
    started_at: startedAt,
    completed_at: '2026-12-23T04:03:00Z',
    steps: [{
      name: '全量单元测试',
      conclusion,
      started_at: startedAt,
      completed_at: '2026-12-23T04:03:00Z',
    }],
  });
  const first = requiredReleaseValidationJobs.map((name, index) => job(
    name,
    100 + index,
    name === 'stability (win32-x64)' ? 'cancelled' : 'success',
    '2026-12-23T04:01:00Z',
    'runner-1',
  ));
  const second = [
    ...first
      .filter(item => item.name !== 'stability (win32-x64)')
      .map(item => ({ ...item, id: item.id + 1000 })),
    job(
      'stability (win32-x64)',
      2000,
      'success',
      '2026-12-23T04:10:00Z',
      'runner-2',
    ),
  ];
  const audit = auditReleaseAttempts([
    { attempt: 1, jobs: first },
    { attempt: 2, jobs: second },
  ]);
  assert.equal(audit.ok, true);
  assert.equal(audit.events.filter(event => event.action === 'reused').length, first.length - 1);
  assert.deepEqual(audit.events.find(event => event.action === 'rerun-failed').name,
    'stability (win32-x64)');
  const reusable = collectReusableValidationJobs([
    { attempt: 1, jobs: first },
    { attempt: 2, jobs: second },
  ]);
  assert.equal(reusable.find(item => item.name === 'linux-full').attempt, 1);
  assert.equal(reusable.find(item => item.name === 'stability (win32-x64)').attempt, 2);

  const prohibited = second.map(item => item.name === 'linux-full'
    ? job(item.name, 3000, 'success', '2026-12-23T04:20:00Z', 'runner-3')
    : item);
  assert.throws(() => verifyReleaseAttempts([
    { attempt: 1, jobs: first.map(item => item.name === 'stability (win32-x64)'
      ? { ...item, conclusion: 'success' }
      : item) },
    { attempt: 2, jobs: prohibited },
  ]), /已成功.*再次执行/u);
});

test('复用工作流前缀的 timing 汇总作业可在后续 attempt 重算而不算违规', () => {
  const timingJob = (id, startedAt, runnerName) => ({
    id,
    name: 'rehearsal-release / timing',
    status: 'completed',
    conclusion: 'success',
    runner_name: runnerName,
    created_at: '2026-12-23T04:00:00Z',
    started_at: startedAt,
    completed_at: '2026-12-23T04:03:00Z',
    steps: [],
  });
  const audit = auditReleaseAttempts([
    { attempt: 1, jobs: [timingJob(1, '2026-12-23T04:01:00Z', 'runner-1')] },
    { attempt: 2, jobs: [timingJob(2, '2026-12-23T04:10:00Z', 'runner-2')] },
  ]);
  assert.equal(audit.ok, true);
  assert.equal(audit.events.find(event => event.attempt === 2).action, 'rerun-meta');
});

test('发布前验证清单冻结跨 attempt 作业并校验必需平台集合', async () => {
  const run = {
    id: 9200,
    run_attempt: 2,
    head_sha: SHA,
    head_branch: 'main',
    head_repository: { full_name: REPOSITORY },
    path: '.github/workflows/release-validation.yml',
    event: 'workflow_dispatch',
    html_url: 'https://github.test/run/9200',
  };
  const baseJob = (name, id, attempt) => ({
    id,
    name,
    status: 'completed',
    conclusion: 'success',
    runner_name: 'GitHub Actions',
    created_at: '2026-12-23T04:00:00Z',
    started_at: `2026-12-23T04:0${attempt}:00Z`,
    completed_at: `2026-12-23T04:0${attempt + 1}:00Z`,
    steps: [{
      name: '全量单元测试', status: 'completed', conclusion: 'success',
      started_at: `2026-12-23T04:0${attempt}:00Z`,
      completed_at: `2026-12-23T04:0${attempt + 1}:00Z`,
    }],
  });
  const fetchImpl = async url => {
    if (url.endsWith('/actions/runs/9200')) return { ok: true, status: 200, json: async () => run };
    if (url.includes('/attempts/1/jobs')) {
      const jobs = requiredReleaseValidationJobs.map((name, index) => baseJob(name, 9000 + index, 1));
      jobs.find(item => item.name === 'stability (win32-x64)').conclusion = 'failure';
      return { ok: true, status: 200, json: async () => ({ total_count: jobs.length, jobs }) };
    }
    const jobs = [baseJob('stability (win32-x64)', 9100, 2)];
    return { ok: true, status: 200, json: async () => ({ total_count: jobs.length, jobs }) };
  };
  const manifest = await buildReleaseValidationManifest({
    runId: run.id,
    runAttempt: 2,
    version: VERSION,
    sha: SHA,
    repository: REPOSITORY,
    token: 'test-token',
    fetchImpl,
  });
  assert.equal(manifest.status, 'passed');
  assert.equal(manifest.runAttempt, 2);
  assert.equal(manifest.requiredJobs.find(item => item.name === 'stability (win32-x64)').attempt, 2);
  assert.equal(manifest.timing.attemptAudit.ok, true);
  assert.equal(manifest.timing.totals.testMs, requiredReleaseValidationJobs.length * 60_000);
  assert.equal(manifest.timing.failureKinds.success, requiredReleaseValidationJobs.length);
  verifyValidationManifest({
    manifest, version: VERSION, sha: SHA, repository: REPOSITORY, runId: run.id,
  });
  await assert.rejects(buildReleaseValidationManifest({
    runId: run.id,
    runAttempt: 3,
    version: VERSION,
    sha: SHA,
    repository: REPOSITORY,
    token: 'test-token',
    fetchImpl,
  }), /attempt 与 run 不一致/u);

  const missing = structuredClone(manifest);
  missing.requiredJobs = missing.requiredJobs.filter(item => item.name !== 'linux-full');
  assert.throws(() => verifyValidationManifest({
    manifest: missing, version: VERSION, sha: SHA, repository: REPOSITORY, runId: run.id,
  }), /缺少必需作业：linux-full/u);
  const failed = structuredClone(manifest);
  failed.requiredJobs[0].conclusion = 'failure';
  assert.throws(() => verifyValidationManifest({
    manifest: failed, version: VERSION, sha: SHA, repository: REPOSITORY, runId: run.id,
  }), /作业未通过/u);
});

test('计时报告分开统计排队、测试、打包，并区分取消、基础设施与软件失败', () => {
  const jobs = [
    {
      id: 1,
      name: 'full (win32-x64)',
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-23T04:00:00Z',
      started_at: '2026-12-23T04:01:00Z',
      completed_at: '2026-12-23T04:03:00Z',
      steps: [
        {
          name: 'TypeScript', conclusion: 'success',
          started_at: '2026-12-23T04:01:00Z', completed_at: '2026-12-23T04:02:00Z',
        },
        {
          name: '打包候选', conclusion: 'success',
          started_at: '2026-12-23T04:02:00Z', completed_at: '2026-12-23T04:03:00Z',
        },
      ],
    },
    {
      id: 2,
      name: 'platform (macos-15)',
      status: 'completed',
      conclusion: 'cancelled',
      created_at: '2026-12-23T04:00:00Z',
      started_at: '2026-12-23T04:00:00Z',
      completed_at: '2026-12-23T04:15:00Z',
      steps: [],
    },
    {
      id: 3,
      name: 'quick',
      status: 'completed',
      conclusion: 'failure',
      created_at: '2026-12-23T04:00:00Z',
      started_at: '2026-12-23T04:01:00Z',
      completed_at: '2026-12-23T04:02:00Z',
      steps: [{
        name: '全量单元测试', conclusion: 'failure',
        started_at: '2026-12-23T04:01:00Z', completed_at: '2026-12-23T04:02:00Z',
      }],
    },
  ];
  const report = analyzeReleaseTiming({
    jobs,
    annotationsByJob: {
      2: [{ message: 'The job was not acquired by Runner of type hosted even after multiple attempts' }],
    },
    recordedAt: new Date('2026-12-23T05:00:00Z'),
  });
  assert.equal(report.totals.queuedMs, 120_000);
  assert.equal(report.totals.testMs, 120_000);
  assert.equal(report.totals.packageMs, 60_000);
  assert.equal(report.failureKinds.infrastructure, 1);
  assert.equal(report.failureKinds.software, 1);
  assert.equal(classifyJobOutcome({ status: 'completed', conclusion: 'cancelled', steps: [] }), 'cancelled');
});

test('发布只接受成功、同 SHA、人工触发且产物未过期的候选 run', () => {
  const run = {
    id: RUN_ID,
    head_sha: SHA,
    head_branch: 'main',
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
    docsOnly: true, full: false, platform: false, tests: [], platformTests: [],
    stability: false, stabilityTargets: [],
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
  assert.ok(planCi(['electron-builder.yml']).platformTests.includes('test/autonomous-collaboration-runtime.test.mjs'));
  assert.ok(planCi(['electron-builder.yml']).platformTests.includes('test/release-governance.test.mjs'));
  const autonomous = planCi(['src/runtime/orchestrator.ts']);
  assert.equal(autonomous.platform, true);
  assert.ok(autonomous.platformTests.includes('test/autonomous-orchestrator.test.mjs'));
  assert.ok(autonomous.platformTests.includes('test/autonomous-collaboration-runtime.test.mjs'));
  const router = planCi(['src/runtime/harnesses/session-router.ts']);
  assert.equal(router.platform, true);
  assert.deepEqual(router.platformTests, [
    'test/autonomous-collaboration-runtime.test.mjs',
    'test/context-delivery-efficiency.test.mjs',
    'test/personal-assistant-recovery.test.mjs',
    'test/personal-assistant.test.mjs',
    'test/project-control.test.mjs',
    'test/session-router.test.mjs',
    'test/turn-reliability.test.mjs',
  ]);
  const assistantTools = planCi(['src/runtime/assistant-tools.ts']);
  assert.equal(assistantTools.platform, true);
  assert.ok(assistantTools.platformTests.includes('test/personal-assistant.test.mjs'));
  assert.ok(assistantTools.platformTests.includes('test/personal-assistant-recovery.test.mjs'));
  const assistantRecoveryTests = planCi(['test/personal-assistant-recovery.test.mjs']);
  assert.equal(assistantRecoveryTests.platform, true);
  assert.equal(assistantRecoveryTests.stability, true);
  assert.ok(assistantRecoveryTests.tests.includes('test/personal-assistant-recovery.test.mjs'));
  // 恢复专项：改动投递确认/会话路由依赖或两份恢复测试本身，都会触发平台测试与稳定性；文档与无关模块不触发。
  for (const path of ['src/runtime/context-delivery.ts', 'src/runtime/task-state-recovery.ts',
    'src/runtime/harnesses/session-router.ts',
    'test/context-delivery-efficiency.test.mjs', 'test/workflow-pipeline-recovery.test.mjs']) {
    const recovery = planCi([path]);
    assert.equal(recovery.platform, true, path);
    assert.equal(recovery.stability, true, path);
    assert.ok(recovery.stabilityTargets.some(target => target.id === 'context-delivery-recovery'), path);
    assert.ok(recovery.stabilityTargets.some(target => target.id === 'workflow-rework-recovery'), path);
  }
  assert.ok(planCi(['src/runtime/task-state-recovery.ts']).platformTests
    .includes('test/context-delivery-efficiency.test.mjs'));
  assert.ok(planCi(['test/workflow-pipeline-recovery.test.mjs']).tests.includes('test/workflow-pipeline-recovery.test.mjs'));
  assert.ok(planCi(['test/context-delivery-efficiency.test.mjs']).tests.includes('test/context-delivery-efficiency.test.mjs'));
  assert.equal(planCi(['docs/RELEASE-PROCESS.md']).stability, false);
  assert.equal(planCi(['src/runtime/progress-guard.ts']).stability, false);
  assert.equal(planCi(['test/release-governance.test.mjs']).platform, true);
  assert.equal(planCi(['docs/example.js']).full, true);
  assert.equal(planCi(['src/storage/database-writer.ts']).stability, true);
  assert.equal(planCi(['assets/builtin/plugins/ui-design-craft/SKILL.md']).stability, false);
  const motionSkillPlan = planCi(['assets/builtin/plugins/motion-animation-craft/SKILL.md']);
  assert.equal(motionSkillPlan.stability, false);
  assert.ok(motionSkillPlan.platformTests.includes('test/motion-animation-skill.test.mjs'));
  assert.ok(planCi(['src/runtime/fastsh.ts']).platformTests.includes('test/fastsh-acceleration.test.mjs'));
  assert.ok(planCi(['src/runtime/orchestrator-mcp.ts']).platformTests.includes('test/ui-design-skill.test.mjs'));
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

test('稳定性失败报告保留首个断言与输出尾部，模式未命中时 fail-closed', () => {
  const output = [
    'TAP version 13',
    'not ok 2 - 写锁期间主进程事件循环持续推进',
    '  error: 主进程事件循环最大停顿应小于门限',
    '# pass 1',
    '# fail 1',
  ].join('\n');
  const failed = classifyStabilityExecution({ exitCode: 1, output }, '写锁期间');
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.noMatch, false);
  assert.equal(failed.failure.testName, '写锁期间主进程事件循环持续推进');
  assert.match(failed.failure.firstError, /主进程事件循环最大停顿应小于门限/u);
  assert.equal(failed.failure.outputTail, output);

  const noMatch = classifyStabilityExecution({ exitCode: 0, output: '# pass 0\n' }, '不存在的用例');
  assert.equal(noMatch.exitCode, 1);
  assert.equal(noMatch.noMatch, true);
  assert.match(noMatch.failure.firstError, /未匹配任何可执行用例/u);
});

test('工作流静态约束：CI 不打包签名、标签不能触发发布、生产私钥只在签名作业', () => {
  const workflowText = file => readFileSync(new URL('../.github/workflows/' + file, import.meta.url), 'utf8')
    .replaceAll('\r\n', '\n');
  const ci = workflowText('ci.yml');
  assert.doesNotMatch(ci, /electron-builder|dist:(?:win|mac)|CREAONE_UPDATE_SIGNING_PRIVATE_KEY|gh release|git tag/u);
  assert.match(ci, /cancel-in-progress: true/u);
  assert.match(ci, /schedule:/u);

  const release = workflowText('release.yml');
  assert.doesNotMatch(release, /push:\s*\n\s*tags:/u);
  assert.doesNotMatch(release, /npm (?:ci|test|run build)|electron-builder|dist:(?:win|mac)/u);
  assert.equal((release.match(/\$\{\{ secrets\.CREAONE_UPDATE_SIGNING_PRIVATE_KEY \}\}/g) || []).length, 1);
  const signBody = release.slice(release.indexOf('  sign:'), release.indexOf('  publish:'));
  const publishBody = release.slice(release.indexOf('  publish:'));
  assert.match(signBody, /CREAONE_UPDATE_SIGNING_PRIVATE_KEY/u);
  assert.doesNotMatch(publishBody, /CREAONE_UPDATE_SIGNING_PRIVATE_KEY/u);
  assert.doesNotMatch(release, /releases\/tags/u);
  assert.match(release, /release-draft\.mjs guard/u);
  assert.match(release, /release-draft\.mjs publish/u);
  assert.match(release, /按 Release ID 幂等创建或续传 Draft/u);
  assert.match(release, /name: signed-release\s+overwrite: true/u);
  const releaseWorkflow = parse(release);
  assert.match(releaseWorkflow.jobs.verify.steps.find(step => step.name === '验证标签精确指向候选 SHA').if,
    /env\.DRY_RUN/u);
  assert.match(releaseWorkflow.jobs.sign.steps.find(step => step.name === '生成发布说明').run,
    /DRY_RUN/u);

  const candidate = workflowText('release-candidate.yml');
  const candidateWorkflow = parse(candidate);
  const candidateSign = candidate.slice(candidate.indexOf('  sign-candidate-manifest:'),
    candidate.indexOf('  assemble:'));
  assert.equal((candidate.match(/\$\{\{ secrets\.CREAONE_UPDATE_SIGNING_PRIVATE_KEY \}\}/g) || []).length, 1);
  assert.match(candidateSign, /environment: release-signing/u);
  assert.doesNotMatch(candidate.slice(0, candidate.indexOf('  sign-candidate-manifest:')),
    /CREAONE_UPDATE_SIGNING_PRIVATE_KEY/u);
  assert.match(candidate, /name: candidate-input-\$\{\{ matrix\.key \}\}\n\s+overwrite: true/u);
  assert.match(candidate, /pattern: candidate-input-\*/u);
  assert.doesNotMatch(candidate, /candidate-input-\$\{\{ matrix\.key \}\}-\$\{\{ github\.run_attempt \}\}/u);
  const preflightNames = candidateWorkflow.jobs.preflight.steps.map(step => step.name);
  assert.equal(preflightNames.includes('验证冻结 SHA 的双平台全量测试与十轮稳定性全部通过'), false);
  const assembleNames = candidateWorkflow.jobs.assemble.steps.map(step => step.name);
  assert.ok(assembleNames.indexOf('等待同一冻结 SHA 的全部门禁证据完成并通过')
    < assembleNames.indexOf('冻结不可变候选证据并自校验'));

  const rehearsal = workflowText('pipeline-rehearsal.yml');
  assert.match(rehearsal, /CREAONE_RELEASE_REHEARSAL=1/u);
  assert.doesNotMatch(rehearsal, /\$\{\{\s*secrets\./u);
  assert.doesNotMatch(release, /CREAONE_RELEASE_REHEARSAL/u);
  assert.doesNotMatch(candidate, /CREAONE_RELEASE_REHEARSAL/u);
});

test('续跑三 attempt 回归：候选合并只下载白名单证据，验证汇总跨 attempt 复用原始证据', () => {
  const candidate = parse(readFileSync(
    new URL('../.github/workflows/release-candidate.yml', import.meta.url), 'utf8'));
  const assembleDownloads = candidate.jobs.assemble.steps
    .filter(step => String(step.uses || '').startsWith('actions/download-artifact@'));
  assert.ok(assembleDownloads.length >= 2, '候选合并需要分别下载候选输入与候选清单');
  const selectors = assembleDownloads.map(step => ({
    name: step.with?.name ?? null,
    pattern: step.with?.pattern ?? null,
  }));
  for (const selector of selectors) {
    assert.ok(selector.name || selector.pattern, '候选合并禁止下载当前 run 的全部 artifact');
  }
  const renderSelector = (selector, attempt) => {
    if (selector.name) return name => name === selector.name.replaceAll('${{ github.run_attempt }}', String(attempt));
    const expression = selector.pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '.*');
    return name => new RegExp(`^${expression}$`, 'u').test(name);
  };
  const artifacts = [
    `candidate-timing-${RUN_ID}-1`,
    `candidate-timing-${RUN_ID}-2`,
    `candidate-timing-${RUN_ID}-3`,
    'candidate-input-win32-x64',
    'candidate-input-darwin-arm64',
    'candidate-manifest',
  ];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const matchers = selectors.map(selector => renderSelector(selector, attempt));
    const selected = artifacts.filter(name => matchers.some(match => match(name)));
    assert.deepEqual([...selected].sort(), [
      'candidate-input-darwin-arm64',
      'candidate-input-win32-x64',
      'candidate-manifest',
    ], `attempt ${attempt} 的候选合并不得下载历史计时报告`);
    assert.equal(new Set(selected).size, selected.length);
  }
  const candidateReport = readFileSync(
    new URL('../scripts/build-candidate-report.mjs', import.meta.url), 'utf8');
  assert.match(candidateReport, /候选证据中同名文件冲突/u,
    '白名单下载后仍需保留真正证据的同名文件冲突校验');

  const validation = parse(readFileSync(
    new URL('../.github/workflows/release-validation.yml', import.meta.url), 'utf8'));
  const reusableUpload = validation.jobs.preflight.steps.find(step =>
    String(step.uses || '').startsWith('actions/upload-artifact@')
    && /validation-reusable/u.test(step.with?.name || ''));
  const reusableDownload = validation.jobs.finalize.steps.find(step =>
    String(step.uses || '').startsWith('actions/download-artifact@')
    && /validation-reusable/u.test(step.with?.name || ''));
  assert.ok(reusableUpload && reusableDownload, '验证汇总需要上传并下载可复用证据');
  assert.doesNotMatch(reusableUpload.with.name, /github\.run_attempt/u,
    '可复用证据名称不得绑定当前 attempt');
  assert.doesNotMatch(reusableDownload.with.name, /github\.run_attempt/u,
    '验证汇总不得按当前 attempt 拼可复用证据名称');
  const uploadedByAttempt = new Map();
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const uploadName = reusableUpload.with.name
      .replaceAll('${{ github.run_id }}', String(RUN_ID))
      .replaceAll('${{ github.run_attempt }}', String(attempt));
    if (attempt === 1) uploadedByAttempt.set(uploadName, { attempt, artifactId: 9001 });
    const downloadName = reusableDownload.with.name
      .replaceAll('${{ github.run_id }}', String(RUN_ID))
      .replaceAll('${{ github.run_attempt }}', String(attempt));
    assert.deepEqual(uploadedByAttempt.get(downloadName), { attempt: 1, artifactId: 9001 },
      `attempt ${attempt} 的验证汇总必须复用 attempt 1 成功作业的原始证据`);
  }
});

test('稳定性证据按平台目标执行和冻结，夜间仍覆盖全部十轮且真实失败不自动重试', () => {
  const ciText = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const ci = parse(ciText);
  for (const name of [
    'stability_targets_win32', 'stability_targets_darwin',
    'stability_win32', 'stability_mac',
  ]) {
    assert.match(ci.jobs.plan.outputs[name], new RegExp(`steps\\.plan\\.outputs\\.${name}`, 'u'));
  }
  const planRun = ci.jobs.plan.steps.find(step => step.id === 'plan').run;
  assert.match(planRun, /stability_targets_win32=\$\(node --input-type=module -e 'import/u);
  assert.match(planRun, /stability_targets_darwin=\$\(node --input-type=module -e 'import/u);
  const platform = ci.jobs.platform;
  const stability = platform.steps.find(step => step.name === '高风险用例连续 10 次');
  assert.match(stability.env.CREAONE_STABILITY_TARGET_IDS,
    /needs\.plan\.outputs\[matrix\.stability_targets_output\]/u);
  assert.match(stability.run, /run-stability\.mjs/u);
  assert.match(ciText, /collect-stability-evidence\.mjs/u);
  assert.doesNotMatch(ciText, /--suite stability/u);
  assert.match(ciText, /name: ci-evidence-\$\{\{ matrix\.key \}\}-stability-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/u);

  const validationText = readFileSync(
    new URL('../.github/workflows/release-validation.yml', import.meta.url), 'utf8',
  );
  const validation = parse(validationText);
  assert.match(validation.jobs.preflight.outputs.stability_targets_win32,
    /steps\.evidence\.outputs\.stability_targets_win32/u);
  assert.match(validation.jobs.preflight.outputs.stability_targets_darwin,
    /steps\.evidence\.outputs\.stability_targets_darwin/u);
  const platformValidation = validation.jobs.platform;
  const targetStep = platformValidation.steps.find(step => step.name === '平台高风险用例连续 10 次');
  assert.match(targetStep.env.CREAONE_STABILITY_TARGET_IDS,
    /steps\.stability_resume\.outputs\.remaining/u);
  const resumeStep = platformValidation.steps.find(step => step.id === 'stability_resume');
  assert.match(resumeStep.env.CREAONE_PLANNED_STABILITY_TARGETS,
    /needs\.preflight\.outputs\[matrix\.stability_targets_output\]/u);
  assert.match(validationText, /collect-stability-evidence\.mjs/u);
  assert.doesNotMatch(validationText, /--suite stability/u);
  assert.match(validationText, /TARGET_SHA: \$\{\{ inputs\.sha \}\}/u);
  assert.match(validationText, /--sha "\$TARGET_SHA"/u);

  const stabilitySource = readFileSync(
    new URL('../scripts/run-stability.mjs', import.meta.url), 'utf8',
  );
  assert.match(stabilitySource, /if \(exitCode !== 0\) \{[\s\S]*break;/u);
  assert.match(stabilitySource, /不会|不重试|未自动重跑/u);
  assert.doesNotMatch(stabilitySource, /for \(let retry/u);
});


test('逐目标稳定性证据不依赖整个平台的 stability 计时文件，其他阶段仍必须通过', () => {
  const stages = ['install', 'typecheck', 'lint', 'test', 'icons', 'build', 'reader', 'smoke', 'package', 'package-verify'];
  const stageReports = ['win32-x64', 'darwin-arm64'].flatMap(platform =>
    stages.map(stage => ({ platform, stage, status: 'passed' })));
  assert.doesNotThrow(() => assertCandidateStageCoverage({ stageReports, validationSchemaVersion: 2 }));
  assert.throws(() => assertCandidateStageCoverage({ stageReports, validationSchemaVersion: 1 }), /缺少 win32\/x64 的 stability/u);
  assert.doesNotThrow(() => assertCandidateStageCoverage({
    stageReports: [...stageReports, ...['win32-x64', 'darwin-arm64'].map(platform =>
      ({ platform, stage: 'stability', status: 'passed' }))],
    validationSchemaVersion: 1,
  }));
  for (const stage of stages) {
    assert.throws(() => assertCandidateStageCoverage({
      stageReports: stageReports.filter(item => item.platform !== 'darwin-arm64' || item.stage !== stage),
      validationSchemaVersion: 2,
    }), /缺少 darwin\/arm64 的/u);
  }
});
