import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  verifyEvidenceManifest,
  verifyStabilityEvidenceManifest,
} from './evidence-ledger.mjs';
import { verifyValidationManifest } from './verify-release-validation.mjs';

function sha256Buffer(content) {
  return createHash('sha256').update(content).digest('hex');
}

function readJsonFile(path, label) {
  assert.ok(existsSync(path), `${label}缺失：${basename(path)}`);
  const content = readFileSync(path);
  assert.ok(content.length > 0, `${label}为空：${basename(path)}`);
  return { content, value: JSON.parse(content.toString('utf8')) };
}

function sourceManifestName(gateId, targetId) {
  return `validation-evidence-${gateId}-${targetId || 'full'}.json`;
}

/**
 * 内容级交叉验证：同时校验外层 validation-manifest.json 与内嵌原始 evidence.json、
 * 文件哈希/大小、逐目标十轮报告与来源作业身份。
 * finalize（生产方）、release-candidate 预检/打包与 release-gate 共用本函数。
 */
export async function verifyValidationBundle({
  directory,
  manifestPath,
  filesDirectory,
  version,
  sha,
  repository,
  runId,
  jobsForRun = null,
  now = new Date(),
}) {
  const root = resolve(directory);
  const dataRoot = filesDirectory ? resolve(filesDirectory) : root;
  const resolvedManifestPath = manifestPath
    ? resolve(manifestPath)
    : join(root, 'validation-manifest.json');
  const manifestFile = readJsonFile(resolvedManifestPath, '验证证据清单');
  const manifest = verifyValidationManifest({
    manifest: manifestFile.value,
    version,
    sha,
    repository,
    runId,
  });
  assert.equal(manifest.schemaVersion, 2, '验证证据包交叉校验要求 schema 2');

  const jobsCache = new Map();
  const jobsAt = (sourceRunId, sourceAttempt) => {
    if (typeof jobsForRun !== 'function') return null;
    const key = `${sourceRunId}/${sourceAttempt}`;
    if (!jobsCache.has(key)) {
      jobsCache.set(key, jobsForRun(Number(sourceRunId), Number(sourceAttempt)));
    }
    return jobsCache.get(key);
  };

  const filesByKey = new Map();
  for (const file of manifest.files) {
    const key = `${file.gateId}:${file.targetId || ''}`;
    const list = filesByKey.get(key) || [];
    list.push(file);
    filesByKey.set(key, list);
  }
  const pathClaims = new Map();
  const claimPath = (filePath, key) => {
    if (!pathClaims.has(filePath)) {
      pathClaims.set(filePath, key);
      return;
    }
    assert.equal(pathClaims.get(filePath), key,
      `验证证据文件路径跨门禁/目标重复或挪用：${filePath}（${pathClaims.get(filePath)} 与 ${key}）`);
  };

  const verifySourceJob = (record, gate, label) => {
    const jobs = jobsAt(record.runId, record.runAttempt);
    if (!jobs) return;
    assert.ok(Array.isArray(jobs),
      `无法读取来源作业列表：${label}（run ${record.runId} attempt ${record.runAttempt}）`);
    const matches = jobs.filter(job => {
      const name = String(job?.name || '');
      const key = String(record.jobKey || '');
      if (!key) return false;
      return name === key || (name.startsWith(`${key} (`)
        && name.includes(`${gate.platform}-${gate.arch}`));
    });
    assert.equal(matches.length, 1,
      `来源作业匹配不唯一（${matches.length}）：${label} run ${record.runId} attempt ${record.runAttempt} jobKey=${record.jobKey}`);
    const job = matches[0];
    assert.equal(Number(job.id), Number(record.jobId),
      `来源 Job ID 与清单不一致：${label}（期望 ${record.jobId}，实际 ${job.id}）`);
    assert.equal(job.status, 'completed', `来源作业未完成：${label}`);
    assert.equal(job.conclusion, 'success', `来源作业未成功：${label}`);
  };

  for (const gate of manifest.gates) {
    const records = gate.suite === 'stability'
      ? gate.targets.map(target => ({
        ...target, label: `${gate.id}/${target.id}`, targetId: target.id,
      }))
      : [{ ...gate, label: gate.id, targetId: null }];
    for (const record of records) {
      const ownerKey = `${gate.id}:${record.targetId || ''}`;
      const sourceName = sourceManifestName(gate.id, record.targetId);
      claimPath(sourceName, ownerKey);
      verifySourceJob(record, gate, record.label);
      const outer = manifest.files.find(item => item.path === sourceName);
      assert.ok(outer, `外层清单未登记原始来源清单：${sourceName}`);
      const sourceFile = readJsonFile(join(dataRoot, sourceName), `原始来源清单（${record.label}）`);
      assert.equal(sourceFile.content.length, outer.size, `原始来源清单大小不符：${sourceName}`);
      assert.equal(sha256Buffer(sourceFile.content), outer.sha256,
        `原始来源清单 SHA256 不符：${sourceName}`);
      assert.equal(outer.sha256, record.evidenceSha256,
        `来源记录 evidenceSha256 与原始清单不符：${record.label}`);

      const inner = sourceFile.value;
      if (gate.suite === 'stability') {
        verifyStabilityEvidenceManifest({
          manifest: inner,
          platform: gate.platform,
          arch: gate.arch,
          environment: gate.environment,
          repository,
          directory: null,
          now,
          expectedTargets: {
            [record.targetId]: {
              file: record.file,
              pattern: record.pattern,
              fingerprint: record.fingerprint,
            },
          },
        });
      } else {
        verifyEvidenceManifest({
          manifest: inner,
          suite: 'full',
          platform: gate.platform,
          arch: gate.arch,
          environment: gate.environment,
          fingerprint: record.fingerprint,
          repository,
          directory: null,
          now,
        });
      }
      assert.equal(inner.sourceSha, record.sourceSha, `内外层 sourceSha 不一致：${record.label}`);
      assert.equal(Number(inner.runId), Number(record.runId), `内外层 runId 不一致：${record.label}`);
      assert.equal(Number(inner.runAttempt), Number(record.runAttempt),
        `内外层 runAttempt 不一致：${record.label}`);
      assert.equal(inner.workflow, record.workflow, `内外层 workflow 不一致：${record.label}`);
      assert.equal(inner.jobKey, record.jobKey, `内外层 jobKey 不一致：${record.label}`);
      if (record.evidenceCreatedAt) {
        assert.equal(record.evidenceCreatedAt, inner.createdAt, `外层清单刷新原始创建时间：${record.label}`);
        assert.equal(record.evidenceExpiresAt, inner.expiresAt, `外层清单刷新原始有效期：${record.label}`);
      }

      const innerFiles = gate.suite === 'stability'
        ? inner.targets?.[record.targetId]?.files
        : inner.files;
      assert.ok(Array.isArray(innerFiles) && innerFiles.length > 0,
        `原始清单缺少证据文件：${record.label}`);
      const innerFileNames = new Set(innerFiles.map(item => item.path));
      assert.equal(innerFileNames.size, innerFiles.length,
        `原始来源清单内文件路径重复：${record.label}`);
      for (const innerFile of innerFiles) {
        assert.ok(!innerFile.path.includes('/') && !innerFile.path.includes('\\'),
          `验证证据文件路径必须是扁平文件名：${innerFile.path}`);
        claimPath(innerFile.path, ownerKey);
        const diskPath = join(dataRoot, innerFile.path);
        assert.ok(existsSync(diskPath), `验证证据文件缺失：${record.label} -> ${innerFile.path}`);
        const content = readFileSync(diskPath);
        assert.equal(content.length, innerFile.size, `验证证据文件大小被篡改：${innerFile.path}`);
        assert.equal(sha256Buffer(content), innerFile.sha256,
          `验证证据文件哈希被篡改：${innerFile.path}`);
      }
      const outerGroup = filesByKey.get(`${gate.id}:${record.targetId || ''}`) || [];
      for (const outerFile of outerGroup) {
        if (outerFile.path === sourceName) continue;
        assert.ok(innerFileNames.has(outerFile.path),
          `外层文件未在原始来源清单登记：${record.label} -> ${outerFile.path}`);
      }
      assert.equal(outerGroup.length, innerFiles.length + 1,
        `外层与原始来源清单文件数量不一致：${record.label}`);
    }
  }
  return manifest;
}
