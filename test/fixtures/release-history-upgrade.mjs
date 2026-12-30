import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { stabilityTargets } from '../../scripts/stability-evidence.mjs';
import { computeStabilityTargetFingerprints } from '../../scripts/stability-fingerprint.mjs';

/**
 * 把 10 目标年代的真实历史验证包补齐到现行稳定性目标集合，供离线回归继续覆盖正向路径。
 * 历史目标的证据、指纹与来源作业原样保留；缺失的目标从同平台同作业的兄弟目标克隆：
 * 目标报告与迭代报告改写标识后重新计算大小与摘要，指纹取指定修订上的真实闭包指纹。
 * 这只用于测试：生产门禁对缺少目标的历史包仍然拒绝复用。
 */

const sha256 = content => createHash('sha256').update(content).digest('hex');

const fingerprintCache = new Map();
function fingerprintsAt(revision) {
  if (!fingerprintCache.has(revision)) {
    fingerprintCache.set(revision, computeStabilityTargetFingerprints({ revision }));
  }
  return fingerprintCache.get(revision);
}

function writeJson(directory, name, value) {
  const content = Buffer.from(JSON.stringify(value));
  writeFileSync(join(directory, name), content);
  return { path: name, size: content.length, sha256: sha256(content) };
}

function iterationName(platform, arch, ordinal, id, iteration) {
  const prefix = `${platform}-${arch}`;
  return `stability-${prefix}-${prefix}-${String(ordinal).padStart(2, '0')}-${id}.test-${iteration}.json`;
}

function cloneTargetEvidence(directory, { platform, arch, sibling, target }) {
  const { prefix, files } = sibling;
  const ordinal = stabilityTargets(platform).findIndex(item => item.id === target.id) + 1;
  const reportName = `stability-target-${platform}-${arch}-${target.id}.json`;
  const reportSource = files.find(file => file.path.startsWith('stability-target-'));
  const report = JSON.parse(readFileSync(join(directory, reportSource.path), 'utf8'));
  const iterations = new Map();
  for (const record of report.results) {
    const renamed = iterationName(platform, arch, ordinal, target.id, record.iteration);
    iterations.set(record.reportFile, renamed);
    Object.assign(record, { id: target.id, file: target.file, pattern: target.pattern, reportFile: renamed });
  }
  report.target = { id: target.id, file: target.file, pattern: target.pattern };
  report.iterationReports = report.results.map(record => record.reportFile);
  const cloned = [writeJson(directory, reportName, report)];
  for (const file of files) {
    if (file.path === reportSource.path) continue;
    const iteration = JSON.parse(readFileSync(join(directory, file.path), 'utf8'));
    const renamed = iterations.get(file.path);
    if (!renamed) throw new Error(`兄弟目标的逐次报告未登记：${file.path}`);
    Object.assign(iteration, { id: target.id, file: target.file, pattern: target.pattern, reportFile: renamed });
    cloned.push(writeJson(directory, renamed, iteration));
  }
  cloned.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  return cloned;
}

/**
 * 就地补齐验证包目录，返回 { manifest, added }。added 列出每个平台新增的目标 ID。
 */
export function upgradeValidationBundle(directory, { revision = 'HEAD' } = {}) {
  const manifestPath = join(directory, 'validation-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const fingerprints = fingerprintsAt(revision);
  const added = [];
  for (const gate of manifest.gates) {
    if (gate.suite !== 'stability') continue;
    const { platform, arch } = gate;
    for (const target of stabilityTargets(platform)) {
      if (gate.targets.some(item => item.id === target.id)) continue;
      const siblingRecord = gate.targets.find(item => item.id === 'database-writer') ?? gate.targets[0];
      const sourceName = `validation-evidence-${gate.id}-${siblingRecord.id}.json`;
      const source = JSON.parse(readFileSync(join(directory, sourceName), 'utf8'));
      const sibling = { prefix: `${platform}-${arch}`, files: source.targets[siblingRecord.id].files };
      const fingerprint = fingerprints[platform][target.id];
      const files = cloneTargetEvidence(directory, { platform, arch, sibling, target });
      const sourceManifest = writeJson(directory, `validation-evidence-${gate.id}-${target.id}.json`, {
        ...source,
        targets: {
          [target.id]: { id: target.id, file: target.file, pattern: target.pattern, fingerprint, files },
        },
      });
      gate.targets.push({
        ...siblingRecord,
        id: target.id,
        file: target.file,
        pattern: target.pattern,
        fingerprint,
        evidenceSha256: sourceManifest.sha256,
      });
      // 外层清单按“门禁:目标”取最后一条登记为原始来源清单，证据文件在前、来源清单在后。
      manifest.files.push(
        ...files.map(file => ({ gateId: gate.id, targetId: target.id, ...file })),
        { gateId: gate.id, targetId: target.id, ...sourceManifest },
      );
      manifest.fingerprints.stability[platform][target.id] = fingerprint;
      manifest.requiredJobs.push({
        name: `${gate.id}:${target.id}`,
        id: siblingRecord.jobId,
        attempt: siblingRecord.runAttempt,
        status: 'completed',
        conclusion: 'success',
      });
      added.push(`${gate.id}/${target.id}`);
    }
  }
  writeJson(directory, 'validation-manifest.json', manifest);
  return { manifest, added };
}

/**
 * 把历史证据计划补齐到现行目标集合，指纹与补齐后的验证包一致。
 * 兄弟目标按新跑处理时，新增目标同样新跑；兄弟目标复用时，新增目标克隆它的暂存证据与选择记录按复用处理
 * （需要传入该计划的 reusedRoot）。
 */
export function upgradeEvidencePlan(plan, bundleManifest, { reusedRoot = null } = {}) {
  for (const gate of Object.values(plan.gates)) {
    if (gate.suite !== 'stability') continue;
    for (const target of stabilityTargets(gate.platform)) {
      if (gate.targets[target.id]) continue;
      const fingerprint = bundleManifest.fingerprints.stability[gate.platform][target.id];
      plan.fingerprints.stability[gate.platform][target.id] = fingerprint;
      const sibling = gate.targets['database-writer'] ?? Object.values(gate.targets)[0];
      const identity = { id: target.id, file: target.file, pattern: target.pattern, fingerprint };
      if (sibling.action !== 'reuse') {
        gate.targets[target.id] = {
          ...identity,
          action: 'run',
          selection: null,
          rejected: [{ reason: '历史计划早于该稳定性目标，按新跑处理' }],
        };
        continue;
      }
      assert.ok(reusedRoot, '新增目标按复用处理时需要该计划的 reusedRoot');
      const siblingDirectory = join(reusedRoot, sibling.directory);
      const staged = { prefix: `${gate.platform}-${gate.arch}`, files: sibling.selection.target.files };
      const directory = join(gate.id, basename(sibling.directory).replace(sibling.id, target.id));
      const stagedDirectory = join(reusedRoot, directory);
      cpSync(siblingDirectory, stagedDirectory, { recursive: true });
      const files = cloneTargetEvidence(stagedDirectory, { platform: gate.platform, arch: gate.arch, sibling: staged, target });
      // 兄弟目标的原始文件不随新增目标的暂存目录一起带走
      for (const file of staged.files) rmSync(join(stagedDirectory, file.path));
      writeJson(stagedDirectory, 'evidence.json', {
        ...JSON.parse(readFileSync(join(siblingDirectory, 'evidence.json'), 'utf8')),
        targets: { [target.id]: { ...identity, files } },
      });
      gate.targets[target.id] = {
        ...structuredClone(sibling),
        ...identity,
        selection: {
          ...structuredClone(sibling.selection),
          target: { ...structuredClone(sibling.selection.target), ...identity },
          targetId: target.id,
        },
        directory,
      };
    }
  }
  return plan;
}
