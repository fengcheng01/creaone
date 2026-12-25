import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assetNames, sha256File } from './release-manifest.mjs';
import {
  verifyStabilityEvidence,
  verifyStabilityEvidenceSet,
} from './stability-evidence.mjs';
import { verifyManifest } from './verify-release-manifest.mjs';
import { verifyValidationManifest } from './verify-release-validation.mjs';
import { verifyValidationBundle } from './verify-validation-bundle.mjs';
import { conciseError } from './release-error.mjs';
import compatibility from '../release-compatibility.json' with { type: 'json' };

const fullSha = /^[a-f0-9]{40}$/u;

// Schema 2 uses individually verified stability target reports and their source
// manifests. A single platform-wide timing report is not authoritative when
// targets come from different runs or attempts.
export function assertCandidateStageCoverage({ stageReports, validationSchemaVersion }) {
  const requiredStages = [
    'install', 'typecheck', 'lint', 'test', 'icons', 'build', 'reader', 'smoke', 'package', 'package-verify',
    ...(validationSchemaVersion === 2 ? [] : ['stability']),
  ];
  for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'arm64']]) {
    for (const stage of requiredStages) {
      assert.ok(stageReports.some(report => report.platform === `${platform}-${arch}`
        && report.stage === stage && report.status === 'passed'),
      `缺少 ${platform}/${arch} 的 ${stage} 验收记录`);
    }
  }
}

export function expectedCandidateArtifactName(version, sha) {
  return `creaone-candidate-${version}-${sha}`;
}

export async function verifyCandidateBundle({
  directory,
  version,
  sha,
  productSha = sha,
  governanceSha = null,
  runId,
  repository,
  publicKeyPem,
  now = new Date(),
}) {
  assert.match(sha, fullSha, '候选 SHA 格式无效');
  assert.match(String(runId), /^[1-9]\d*$/u, '候选 run ID 无效');
  const reportPath = join(directory, 'candidate.json');
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.equal(report.schemaVersion, 1, '候选报告 schema 不受支持');
  assert.equal(report.kind, 'creaone-release-candidate', '候选报告类型不符');
  assert.equal(report.status, 'accepted', '候选未处于 accepted 状态');
  assert.equal(report.version, version, '候选版本与请求不一致');
  assert.equal(report.sha, productSha, '候选 SHA 与请求不一致');
  assert.equal(String(report.runId), String(runId), '候选 run ID 与请求不一致');
  assert.equal(report.workflow, '.github/workflows/release-candidate.yml', '候选不是由候选预检工作流生成');
  assert.equal(report.repository, repository, '候选仓库不符');
  assert.ok(!Number.isNaN(Date.parse(report.createdAt)), '候选创建时间无效');
  assert.ok(Date.parse(report.createdAt) <= now.getTime() + 5 * 60_000, '候选创建时间晚于当前时间');
  assert.ok(report.validation && typeof report.validation === 'object', '候选缺少发布前验证证据');
  const validationManifest = JSON.parse(await readFile(
    join(directory, 'evidence', 'validation-manifest.json'), 'utf8'));
  if (validationManifest.schemaVersion === 2) {
    await verifyValidationBundle({
      directory: directory,
      manifestPath: join(directory, 'evidence', 'validation-manifest.json'),
      filesDirectory: join(directory, 'evidence', 'validation'),
      version,
      sha: productSha,
      repository,
      runId: report.validation.runId,
      now,
    }).catch(error => {
      throw new Error(`候选验证证据包交叉校验失败：${error.message}`, { cause: error });
    });
  }
  verifyValidationManifest({
    manifest: validationManifest,
    version,
    sha: productSha,
    repository,
    runId: report.validation.runId,
  });
  assert.equal(Number(report.validation.runAttempt), validationManifest.runAttempt,
    '候选验证证据 attempt 不一致');
  assert.equal(report.validation.runUrl, validationManifest.runUrl, '候选验证证据 URL 不一致');
  if (governanceSha && governanceSha !== productSha) {
    assert.equal(report.delivery?.productSha, productSha, '候选 delivery.productSha 不一致');
    assert.equal(report.delivery?.governanceSha, governanceSha, '候选 delivery.governanceSha 不一致');
    assert.equal(report.delivery?.mode, 'governance-recovery', '候选 delivery.mode 不符');
  }
  assert.deepEqual(report.validation.requiredJobs, validationManifest.requiredJobs,
    '候选验证证据作业清单不一致');
  if (validationManifest.files) {
    assert.deepEqual(report.validation.files, validationManifest.files,
      '候选中的验证文件摘要清单不一致');
    for (const file of validationManifest.files) {
      const locations = [
        join(directory, 'evidence', 'validation', file.path),
        join(directory, 'evidence', 'stages', file.path),
        join(directory, 'evidence', 'stability', file.path),
      ];
      let verified = false;
      for (const path of locations) {
        try {
          const info = await stat(path);
          if (info.size !== file.size) continue;
          if (await sha256File(path) !== file.sha256) {
            assert.fail(`候选中的验证文件被篡改：${file.path}`);
          }
          verified = true;
          break;
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
      assert.equal(verified, true, `候选缺少验证证据文件：${file.path}`);
    }
  }
  assert.equal(Array.isArray(report.acceptance), true, '候选缺少验收记录');

  const required = [
    ['win32', 'x64'],
    ['darwin', 'arm64'],
  ];
  assert.equal(report.acceptance.length, required.length, '候选验收记录必须恰好覆盖 Windows x64 与 macOS ARM64');
  const seenAcceptance = new Set();
  for (const [platform, arch] of required) {
    const acceptanceKey = `${platform}/${arch}`;
    assert.equal(seenAcceptance.has(acceptanceKey), false, `候选验收记录重复：${acceptanceKey}`);
    seenAcceptance.add(acceptanceKey);
    const record = report.acceptance.find(item => item.platform === platform && item.arch === arch);
    assert.ok(record, `候选缺少 ${platform}/${arch} 验收记录`);
    assert.equal(record.status, 'passed', `${platform}/${arch} 验收未通过`);
    assert.equal(record.executed, true, `${platform}/${arch} 验收未实际执行`);
    assert.equal(record.skipped, false, `${platform}/${arch} 验收不得跳过`);
    assert.ok(Array.isArray(record.checks) && record.checks.length >= 6, `${platform}/${arch} 验收项不完整`);
    const requiredChecks = [
      'first-start', 'legacy-migration', 'core-session', 'stop', 'approval', 'window-restore', 'notification',
      ...(platform === 'win32'
        ? ['windows-taskbar-restore', 'previous-release-upgrade']
        : ['artifact-reader-preview']),
    ];
    for (const name of requiredChecks) {
      assert.ok(record.checks.some(check => check.name === name), `${platform}/${arch} 缺少验收项 ${name}`);
    }
    for (const check of record.checks) {
      assert.equal(check.status, 'passed', `${platform}/${arch} ${check.name} 未通过`);
      assert.equal(check.executed, true, `${platform}/${arch} ${check.name} 未执行`);
      assert.notEqual(check.simulated, true, `${platform}/${arch} ${check.name} 不得以模拟替代`);
    }
  }
  assert.equal(Array.isArray(report.packageVerification), true, '候选缺少 macOS 产物验证记录');
  assert.equal(report.packageVerification.length, 1, '候选 macOS 产物验证必须恰好包含 ARM64 一份');
  const packageRecord = report.packageVerification[0];
  assert.equal(packageRecord.expectedArch, 'arm64', '候选 macOS 产物验证架构必须为 arm64');
  assert.equal(packageRecord.status, 'passed', 'macOS ARM64 产物验证未通过');
  assert.equal(packageRecord.platform, 'darwin', 'macOS ARM64 产物验证平台不符');
  assert.deepEqual(packageRecord.macos?.executableArchitectures, ['arm64'], 'macOS ARM64 安装包应用架构不符');
  assert.deepEqual(packageRecord.macos?.readerArchitectures, ['arm64'], 'macOS ARM64 包内 reader 架构不符');
  assert.equal(packageRecord.macos?.minimumSystemVersion, compatibility.macOS.minimumSystemVersion,
    'macOS ARM64 Info.plist 最低系统版本不符');
  assert.equal(packageRecord.macos?.readerBuildVersions?.arm64, compatibility.macOS.minimumSystemVersion,
    'macOS ARM64 包内 reader arm64 minos 不符');
  assert.equal(Array.isArray(report.stabilityReports), true, '候选缺少平台稳定性报告');
  if (validationManifest.schemaVersion === 2 && Array.isArray(validationManifest.gates)) {
    for (const [platform, arch] of required) {
      const reports = report.stabilityReports.filter(item =>
        item.platform === platform && item.arch === arch);
      await verifyStabilityEvidenceSet({
        reports,
        platform,
        arch,
        loadIteration: async iterationName => JSON.parse(await readFile(
          join(directory, 'evidence', 'stability', iterationName), 'utf8')),
      });
    }
  } else {
    assert.equal(report.stabilityReports.length, required.length, '候选稳定性报告平台集合不完整或重复');
    const seenStabilityPlatforms = new Set();
    for (const [platform, arch] of required) {
      const stabilityKey = `${platform}/${arch}`;
      assert.equal(seenStabilityPlatforms.has(stabilityKey), false, `候选稳定性报告重复：${stabilityKey}`);
      seenStabilityPlatforms.add(stabilityKey);
      const record = report.stabilityReports.find(item => item.platform === platform && item.arch === arch);
      assert.ok(record, `候选缺少 ${platform}/${arch} 稳定性报告`);
      await verifyStabilityEvidence({
        report: record,
        platform,
        arch,
        loadIteration: async iterationName => JSON.parse(await readFile(
          join(directory, 'evidence', 'stability', iterationName), 'utf8')),
      });
    }
  }

  assert.ok(Array.isArray(report.assets), '候选缺少资产记录');
  const assetRecords = Object.fromEntries(report.assets.map(item => [item.fileName, item]));
  assert.equal(Object.keys(assetRecords).length, report.assets.length, '候选资产记录包含重复文件名');
  const names = assetNames(version);
  const files = [...Object.values(names), 'latest.json'];
  for (const fileName of files) {
    assert.ok(assetRecords[fileName], `候选报告缺少资产记录：${fileName}`);
    const path = join(directory, fileName);
    const hash = await sha256File(path);
    const info = await stat(path);
    assert.equal(assetRecords[fileName].sha256, hash, `${fileName} 与候选报告 SHA256 不一致`);
    assert.equal(assetRecords[fileName].size, info.size, `${fileName} 与候选报告大小不一致`);
  }
  assert.deepEqual(Object.keys(assetRecords).sort(), [...files].sort(),
    '候选资产集合必须恰好包含 Windows x64、macOS ARM64 安装包与 latest.json');
  const manifestResult = await verifyManifest({
    manifestPath: join(directory, 'latest.json'),
    directory,
    version,
    repository,
    publicKeyPem,
  });
  assert.equal(assetRecords['latest.json'].sha256, await sha256File(join(directory, 'latest.json')),
    '候选签名清单哈希不一致');
  return { report, manifest: manifestResult.manifest };
}

export function verifyCandidateRun({
  run,
  artifacts,
  version,
  sha,
  productSha = sha,
  governanceSha = sha,
  expectedCandidateSha = sha,
  runId,
  repository,
  now = new Date(),
}) {
  assert.equal(String(run.id), String(runId), 'API 返回的 run ID 不一致');
  assert.equal(run.head_sha, expectedCandidateSha, '候选 run 的构建 SHA 与请求不一致');
  assert.equal(run.head_branch, 'main', '候选 run 不是从 main 触发');
  assert.equal(run.path, '.github/workflows/release-candidate.yml', '候选 run 不是 release-candidate 工作流');
  assert.equal(run.event, 'workflow_dispatch', '候选 run 不是人工触发');
  assert.equal(run.status, 'completed', '候选 run 尚未完成');
  assert.equal(run.conclusion, 'success', '候选 run 未成功');
  assert.equal(run.head_repository?.full_name, repository, '候选 run 仓库不符');
  const artifactName = expectedCandidateArtifactName(version, productSha);
  const artifact = artifacts.artifacts?.find(item => item.name === artifactName);
  assert.ok(artifact, `候选 run 中缺少不可变产物 ${artifactName}`);
  assert.equal(artifact.expired, false, '候选产物已过期，必须重新生成候选');
  assert.ok(Date.parse(artifact.expires_at) > now.getTime(), '候选产物已过期，必须重新生成候选');
  assert.ok(artifact.size_in_bytes > 0, '候选产物为空');
  return { artifact, artifactName };
}

export function verifyReleaseTarget({ release, tag, version, sha }) {
  assert.equal(tag, `v${version}`, '目标标签与版本不一致');
  if (release) assert.fail(`Release ${tag} 已存在；禁止覆盖已经发布或残留的同名 Release`);
  if (!fullSha.test(sha)) assert.fail('发布 SHA 不是完整提交 ID');
  return { tag, version, sha };
}

export function parseReleaseLookup(status, text) {
  if (status === '404') return null;
  assert.equal(status, '200', `查询 Release 失败：HTTP ${status || '缺失'}`);
  const release = JSON.parse(text.trim());
  assert.ok(release?.id, 'Release 查询返回成功，但响应缺少 id');
  return release;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const values = Object.fromEntries(args.reduce((pairs, value, index) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), args[index + 1]]);
    return pairs;
  }, []));
  if (command === 'candidate-bundle') {
    const result = await verifyCandidateBundle({
      directory: resolve(values.directory),
      version: values.version,
      sha: values.sha,
      productSha: values['product-sha'] || values.sha,
      governanceSha: values['governance-sha'] || null,
      runId: values['run-id'],
      repository: values.repository || process.env.GITHUB_REPOSITORY,
      publicKeyPem: process.env.CREAONE_UPDATE_PUBLIC_KEY,
    });
    console.log(JSON.stringify({ ok: true, candidateId: `${result.report.version}-${result.report.sha}-${result.report.runId}` }));
    return;
  }
  if (command === 'candidate-run') {
    const result = verifyCandidateRun({
      run: JSON.parse(await readFile(values.run, 'utf8')),
      artifacts: JSON.parse(await readFile(values.artifacts, 'utf8')),
      version: values.version,
      sha: values.sha,
      productSha: values['product-sha'] || values.sha,
      governanceSha: values['governance-sha'] || null,
      expectedCandidateSha: values['candidate-run-sha'] || values['governance-sha'] || values.sha,
      runId: values['run-id'],
      repository: values.repository || process.env.GITHUB_REPOSITORY,
    });
    console.log(JSON.stringify({ ok: true, artifactId: result.artifact.id }));
    return;
  }
  if (command === 'release-target') {
    const release = values['http-status'] === '200'
      ? parseReleaseLookup(values['http-status'], await readFile(values.release, 'utf8'))
      : parseReleaseLookup(values['http-status'], '');
    console.log(JSON.stringify({ ok: true, ...verifyReleaseTarget({
      release, tag: values.tag, version: values.version, sha: values.sha,
    }) }));
    return;
  }
  throw new Error('用法：release-gate.mjs <candidate-bundle|candidate-run|release-target> ...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(conciseError(error));
    process.exitCode = 1;
  });
}
