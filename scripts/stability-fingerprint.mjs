import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const STABILITY_FINGERPRINT_VERSION = 1;

const stabilityInputs = [
  /^(?:src|common|electron)\//u,
  /^test\/(?:windows-stability|acp-adapter|pi-adapter|database-writer|workflow-queue|package-cancel-cleanup)\.test\.mjs$/u,
  /^test\/(?:fixtures|helpers)\//u,
  /^scripts\/(?:run-stability|stability-evidence|run-stage|acceptance-timeout)\.mjs$/u,
  /^(?:package(?:-lock)?\.json|tsconfig[^/]*\.json|electron-builder\.yml|release-compatibility\.json)$/u,
];

export function isStabilityInput(path) {
  const normalized = String(path).replaceAll('\\', '/');
  return stabilityInputs.some(pattern => pattern.test(normalized));
}

export function stabilityContentFingerprint(entries) {
  const files = [...entries]
    .map(({ path, oid }) => ({
      path: String(path).replaceAll('\\', '/'),
      oid: String(oid),
    }))
    .filter(({ path }) => isStabilityInput(path))
    .sort((left, right) => left.path.localeCompare(right.path));
  if (!files.length) throw new Error('稳定性指纹没有覆盖任何源码或配置');
  return {
    algorithm: 'sha256',
    scopeVersion: STABILITY_FINGERPRINT_VERSION,
    value: createHash('sha256')
      .update(JSON.stringify({ scopeVersion: STABILITY_FINGERPRINT_VERSION, files }))
      .digest('hex'),
    files,
  };
}

export function gitTreeEntries(cwd = process.cwd(), revision = 'HEAD') {
  const output = execFileSync('git', ['ls-tree', '-r', '--full-tree', revision], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return output.trim().split(/\r?\n/u).filter(Boolean).map(line => {
    const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/u.exec(line);
    if (!match) throw new Error(`无法解析 git tree 记录：${line}`);
    return { oid: match[1], path: match[2] };
  });
}

export function computeStabilityFingerprint({ cwd = process.cwd(), revision = 'HEAD' } = {}) {
  return stabilityContentFingerprint(gitTreeEntries(cwd, revision));
}

export function evidenceEnvironment({
  platform,
  arch,
  nodeVersion = process.versions.node,
  runnerImage,
}) {
  if (!['win32', 'darwin'].includes(platform)) throw new Error('证据环境平台必须是 win32 或 darwin');
  if (arch !== (platform === 'win32' ? 'x64' : 'arm64')) {
    throw new Error('证据环境架构与发布平台不匹配');
  }
  if (!runnerImage) throw new Error('证据环境缺少固定 runner image 标识');
  return {
    platform,
    arch,
    nodeVersion: String(nodeVersion),
    runnerImage: String(runnerImage),
  };
}

function options(argv) {
  return Object.fromEntries(argv.reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const values = options(process.argv.slice(2));
  const fingerprint = computeStabilityFingerprint({
    cwd: values.cwd || process.cwd(),
    revision: values.revision || 'HEAD',
  });
  if (values.output) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(values.output, JSON.stringify(fingerprint, null, 2) + '\n');
  } else {
    console.log(JSON.stringify(fingerprint));
  }
}
