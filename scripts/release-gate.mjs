import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assetNames, sha256File } from './release-manifest.mjs';
import { verifyManifest } from './verify-release-manifest.mjs';
import compatibility from '../release-compatibility.json' with { type: 'json' };

const fullSha = /^[a-f0-9]{40}$/u;

export function expectedCandidateArtifactName(version, sha) {
  return `creaone-candidate-${version}-${sha}`;
}

export async function verifyCandidateBundle({
  directory,
  version,
  sha,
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
  assert.equal(report.sha, sha, '候选 SHA 与请求不一致');
  assert.equal(String(report.runId), String(runId), '候选 run ID 与请求不一致');
  assert.equal(report.workflow, '.github/workflows/release-candidate.yml', '候选不是由候选预检工作流生成');
  assert.equal(report.repository, repository, '候选仓库不符');
  assert.ok(!Number.isNaN(Date.parse(report.createdAt)), '候选创建时间无效');
  assert.ok(Date.parse(report.createdAt) <= now.getTime() + 5 * 60_000, '候选创建时间晚于当前时间');
  assert.equal(Array.isArray(report.acceptance), true, '候选缺少验收记录');

  const required = [
    ['win32', 'x64'],
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
  ];
  for (const [platform, arch] of required) {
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
  for (const arch of ['arm64', 'x64']) {
    const record = report.packageVerification.find(item => item.expectedArch === arch);
    assert.ok(record, `候选缺少 macOS ${arch} 产物验证记录`);
    assert.equal(record.status, 'passed', `macOS ${arch} 产物验证未通过`);
    assert.equal(record.platform, 'darwin', `macOS ${arch} 产物验证平台不符`);
    assert.deepEqual(record.macos?.executableArchitectures, [arch === 'x64' ? 'x86_64' : 'arm64'],
      `macOS ${arch} 安装包应用架构不符`);
    assert.deepEqual(record.macos?.readerArchitectures, ['arm64', 'x86_64'],
      `macOS ${arch} 包内 reader 架构不符`);
    assert.equal(record.macos?.minimumSystemVersion, compatibility.macOS.minimumSystemVersion,
      `macOS ${arch} Info.plist 最低系统版本不符`);
    for (const readerArch of ['arm64', 'x86_64']) {
      assert.equal(record.macos?.readerBuildVersions?.[readerArch], compatibility.macOS.minimumSystemVersion,
        `macOS ${arch} 包内 reader ${readerArch} minos 不符`);
    }
  }
  assert.equal(Array.isArray(report.stabilityReports), true, '候选缺少平台稳定性报告');
  for (const [platform, arch] of required) {
    const record = report.stabilityReports.find(item => item.platform === platform && item.arch === arch);
    assert.ok(record, `候选缺少 ${platform}/${arch} 稳定性报告`);
    assert.equal(record.status, 'passed', `${platform}/${arch} 稳定性报告未通过`);
    assert.ok(record.iterations >= 10, `${platform}/${arch} 稳定性报告执行轮次不足`);
    assert.ok(Array.isArray(record.results) && record.results.length > 0,
      `${platform}/${arch} 稳定性报告缺少逐次结果`);
    assert.ok(record.results.every(item => item.status === 'passed'),
      `${platform}/${arch} 稳定性报告包含失败轮次`);
    assert.deepEqual(record.flakyFailures, [], `${platform}/${arch} 稳定性报告记录了偶发失败`);
    assert.equal(record.iterationReports?.length, record.results.length,
      `${platform}/${arch} 稳定性报告与逐次报告数量不一致`);
    for (const iterationName of record.iterationReports) {
      assert.equal(typeof iterationName, 'string', `${platform}/${arch} 逐次稳定性报告名无效`);
      assert.equal(iterationName.includes('/') || iterationName.includes('\\'), false,
        `${platform}/${arch} 逐次稳定性报告不得越界`);
      const iteration = JSON.parse(await readFile(
        join(directory, 'evidence', 'stability', iterationName), 'utf8'));
      assert.equal(iteration.kind, 'creaone-stability-iteration',
        `${platform}/${arch} ${iterationName} 报告类型不符`);
      assert.equal(iteration.status, 'passed', `${platform}/${arch} ${iterationName} 未通过`);
      assert.equal(iteration.platform, platform, `${platform}/${arch} ${iterationName} 平台不符`);
      assert.equal(iteration.arch, arch, `${platform}/${arch} ${iterationName} 架构不符`);
    }
  }

  const assetRecords = Object.fromEntries((report.assets || []).map(item => [item.fileName, item]));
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
  assert.deepEqual(
    Object.keys(assetRecords).filter(name => Object.values(names).includes(name)).sort(),
    Object.values(names).sort(),
    '候选资产集合必须恰好包含三个平台安装包',
  );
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
  runId,
  repository,
  now = new Date(),
}) {
  assert.equal(String(run.id), String(runId), 'API 返回的 run ID 不一致');
  assert.equal(run.head_sha, sha, '候选 run 的 SHA 与请求不一致');
  assert.equal(run.path, '.github/workflows/release-candidate.yml', '候选 run 不是 release-candidate 工作流');
  assert.equal(run.event, 'workflow_dispatch', '候选 run 不是人工触发');
  assert.equal(run.status, 'completed', '候选 run 尚未完成');
  assert.equal(run.conclusion, 'success', '候选 run 未成功');
  assert.equal(run.head_repository?.full_name, repository, '候选 run 仓库不符');
  const artifactName = expectedCandidateArtifactName(version, sha);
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
