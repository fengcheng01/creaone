import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stabilityTargets } from './stability-evidence.mjs';

export const STABILITY_FINGERPRINT_VERSION = 3;

const sharedTestInputs = [
  /^scripts\/(?:run-stability|stability-evidence|run-stage|acceptance-timeout|stability-fingerprint|collect-stability-evidence)\.mjs$/u,
];

const toolchainInputs = [
  /^\.github\/workflows\/[^/]+\.ya?ml$/u,
  /^package\.json$/u,
  /^package-lock\.json$/u,
  /^renderer\/package\.json$/u,
  /^renderer\/package-lock\.json$/u,
  /^tsconfig[^/]*\.json$/u,
  /^electron-builder\.yml$/u,
  /^native\//u,
  /^renderer\/vite\.config\.[^/]+$/u,
  /^release-compatibility\.json$/u,
];

const packageJsonPath = /(?:^|\/)package\.json$/u;
const packageLockPath = /(?:^|\/)package-lock\.json$/u;
const contractPath = /^src\/shared\/contract\.ts$/u;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonical(value));
}

export function normalizePackageJsonContent(content) {
  const parsed = JSON.parse(content);
  delete parsed.version;
  return canonicalJson(parsed);
}

export function normalizePackageLockContent(content) {
  const parsed = JSON.parse(content);
  delete parsed.version;
  if (parsed.packages && typeof parsed.packages === 'object') {
    const root = parsed.packages[''];
    if (root && typeof root === 'object') {
      const { version: _version, ...rest } = root;
      parsed.packages[''] = rest;
    }
  }
  return canonicalJson(parsed);
}

export function normalizeContractContent(content) {
  return String(content).replace(
    /(export\s+const\s+VERSION\s*=\s*)(['"`])[^'"`]*\2/u,
    "$1'<version>'",
  );
}

export function normalizedContentFor(path, content) {
  if (packageJsonPath.test(path)) return normalizePackageJsonContent(content);
  if (packageLockPath.test(path)) return normalizePackageLockContent(content);
  if (contractPath.test(path)) return normalizeContractContent(content);
  return null;
}

function sha256Text(value) {
  return createHash('sha256').update(value).digest('hex');
}

function parseLocalSpecifiers(content) {
  const specifiers = new Set();
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/gu,
    /\bimport\s+['"]([^'"]+)['"]/gu,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/gu,
  ];
  for (const pattern of patterns) {
    for (const match of String(content).matchAll(pattern)) {
      if (match[1].startsWith('.')) specifiers.add(match[1]);
    }
  }
  return specifiers;
}

function stringLiterals(content) {
  const values = [];
  const pattern = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/gsu;
  for (const match of String(content).matchAll(pattern)) {
    if (match[1] === '`' && match[2].includes('${')) continue;
    values.push(match[2]);
  }
  return values;
}

function localUrlCalls(content) {
  const source = String(content);
  const calls = [];
  const pattern = /\bnew\s+URL\s*\(/gu;
  for (const match of source.matchAll(pattern)) {
    let depth = 1;
    let index = match.index + match[0].length;
    let quote = null;
    for (; index < source.length && depth > 0; index += 1) {
      const character = source[index];
      if (quote) {
        if (character === '\\') index += 1;
        else if (character === quote) quote = null;
        continue;
      }
      if (character === '\'' || character === '"' || character === '`') quote = character;
      else if (character === '(') depth += 1;
      else if (character === ')') depth -= 1;
    }
    calls.push(source.slice(match.index, index));
  }
  return calls;
}

function firstCallArgument(call) {
  const start = call.indexOf('(') + 1;
  let depth = 0;
  let quote = null;
  for (let index = start; index < call.length; index += 1) {
    const character = call[index];
    if (quote) {
      if (character === '\\') index += 1;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === '\'' || character === '"' || character === '`') {
      quote = character;
    } else if (character === '(' || character === '[' || character === '{') {
      depth += 1;
    } else if (character === ')' || character === ']' || character === '}') {
      depth -= 1;
    } else if (character === ',' && depth === 0) {
      return call.slice(start, index).trim();
    }
  }
  return '';
}

function plainStringLiteral(expression) {
  const match = /^(['"`])([\s\S]*)\1$/u.exec(expression);
  return Boolean(match && !(match[1] === '`' && match[2].includes('${')));
}

function isDocumentationPath(path) {
  return /^(?:docs\/.*\.(?:md|markdown)$|README(?:\.[^/]+)?$|CHANGELOG(?:\.[^/]+)?$|LICENSE(?:\.[^/]+)?$|SECURITY\.md$|CONTRIBUTING\.md$)/iu
    .test(path);
}

function resolveLocalSpecifier(specifier, fromPath, known) {
  const base = posix.normalize(posix.join(posix.dirname(fromPath), specifier));
  const candidates = [base];
  if (/\.(?:mjs|cjs|js)$/u.test(base)) {
    candidates.push(base.replace(/\.(?:mjs|cjs|js)$/u, '.ts'));
    candidates.push(base.replace(/\.(?:mjs|cjs|js)$/u, '.tsx'));
  }
  for (const extension of ['.ts', '.tsx', '.mts', '.mjs', '.cjs', '.js', '.json']) {
    candidates.push(`${base}${extension}`);
    candidates.push(`${base}/index${extension}`);
  }
  return candidates.find(candidate => known.has(candidate)) || null;
}

function addLiteralPath(value, fromPath, known, resolved) {
  if (!value.startsWith('./') && !value.startsWith('../')) return 'none';
  const exact = resolveLocalSpecifier(value, fromPath, known);
  if (exact) {
    resolved.add(exact);
    return 'resolved';
  }
  const base = posix.normalize(posix.join(posix.dirname(fromPath), value));
  const directory = value.endsWith('/') || ['.', '..'].includes(posix.basename(base));
  if (!directory) {
    let matched = false;
    for (const candidate of known) {
      if (candidate.startsWith(base)) {
        resolved.add(candidate);
        matched = true;
      }
    }
    if (matched) return 'resolved';
  }
  if (base === 'test/fixtures' || base.startsWith('test/fixtures/')) return 'covered';
  if (!directory) return 'covered';
  return 'unresolved';
}

function resolvedLocalFiles(content, fromPath, known) {
  const resolved = new Set();
  for (const value of stringLiterals(content)) {
    addLiteralPath(value, fromPath, known, resolved);
  }
  let unresolvedDynamic = false;
  for (const call of localUrlCalls(content)) {
    if (!/(?:import\.meta\.(?:url|dirname)|__dirname)/u.test(call)) continue;
    if (plainStringLiteral(firstCallArgument(call))) continue;
    const local = new Set();
    let bounded = false;
    for (const value of stringLiterals(call)) {
      const outcome = addLiteralPath(value, fromPath, known, local);
      if (outcome === 'resolved' || outcome === 'covered') bounded = true;
    }
    for (const file of local) resolved.add(file);
    if (!bounded) unresolvedDynamic = true;
  }
  return { resolved, unresolvedDynamic };
}

function dependencyClosure({ targetFile, entries, readContent }) {
  const byPath = new Map(entries.map(entry => [entry.path, entry.oid]));
  const known = new Set(byPath.keys());
  const seen = new Set();
  const queue = [targetFile];
  let referencesFixtures = false;
  let unresolvedDynamic = false;
  while (queue.length) {
    const path = queue.shift();
    if (seen.has(path) || !byPath.has(path)) continue;
    seen.add(path);
    const content = readContent(byPath.get(path));
    if (String(content).includes('fixtures')) referencesFixtures = true;
    for (const specifier of parseLocalSpecifiers(content)) {
      const resolved = resolveLocalSpecifier(specifier, path, known);
      if (resolved && !seen.has(resolved)) queue.push(resolved);
    }
    const local = resolvedLocalFiles(content, path, known);
    if (local.unresolvedDynamic) unresolvedDynamic = true;
    for (const resolved of local.resolved) {
      if (!seen.has(resolved)) queue.push(resolved);
    }
  }
  if (referencesFixtures) {
    for (const entry of entries) {
      if (entry.path.startsWith('test/fixtures/')) seen.add(entry.path);
    }
  }
  if (unresolvedDynamic) {
    for (const entry of entries) {
      if (!isDocumentationPath(entry.path)) seen.add(entry.path);
    }
  }
  return { paths: seen, unresolvedDynamic, referencesFixtures };
}

function needsNormalizedContent(path) {
  return packageJsonPath.test(path) || packageLockPath.test(path) || contractPath.test(path);
}

function digestFor(path, oid, readContent) {
  if (needsNormalizedContent(path)) {
    const content = readContent(oid);
    const normalized = normalizedContentFor(path, content);
    return `sha256:${sha256Text(normalized)}`;
  }
  return oid;
}

function platformArch(platform) {
  if (platform === 'win32') return 'x64';
  if (platform === 'darwin') return 'arm64';
  throw new Error(`未知稳定性平台：${platform}`);
}

function buildFingerprint({ platform, target, digestByPath }) {
  const arch = platformArch(platform);
  const files = [...digestByPath.entries()]
    .map(([path, digest]) => ({ path, digest }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const value = sha256Text(canonicalJson({
    scopeVersion: STABILITY_FINGERPRINT_VERSION,
    platform,
    arch,
    target: { id: target.id, file: target.file, pattern: target.pattern },
    files,
  }));
  return {
    algorithm: 'sha256',
    scopeVersion: STABILITY_FINGERPRINT_VERSION,
    scope: 'dependency-closure',
    targetId: target.id,
    platform,
    arch,
    testSpec: { file: target.file, pattern: target.pattern },
    value,
    files,
  };
}

function stabilityFingerprintsFromEntries({ entries, readContent }) {
  const result = {};
  for (const platform of ['win32', 'darwin']) {
    result[platform] = {};
    for (const target of stabilityTargets(platform)) {
      const closure = dependencyClosure({ targetFile: target.file, entries, readContent });
      if (!closure.paths.has(target.file)) {
        throw new Error(`稳定性目标测试文件不存在：${target.file}`);
      }
      const paths = new Set(closure.paths);
      for (const entry of entries) {
        if (sharedTestInputs.some(pattern => pattern.test(entry.path))
          || toolchainInputs.some(pattern => pattern.test(entry.path))) {
          paths.add(entry.path);
        }
      }
      const byPath = new Map(entries.map(entry => [entry.path, entry.oid]));
      const digestByPath = new Map();
      for (const path of paths) digestByPath.set(path, digestFor(path, byPath.get(path), readContent));
      result[platform][target.id] = buildFingerprint({ platform, target, digestByPath });
    }
  }
  return result;
}

function fullFingerprintFromEntries({ entries, readContent }) {
  const digestByPath = new Map();
  for (const entry of entries) {
    if (entry.path.startsWith('docs/') || entry.path === 'README.md') continue;
    digestByPath.set(entry.path, digestFor(entry.path, entry.oid, readContent));
  }
  const files = [...digestByPath.entries()]
    .map(([path, digest]) => ({ path, digest }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const value = sha256Text(canonicalJson({
    scopeVersion: STABILITY_FINGERPRINT_VERSION,
    scope: 'repository',
    files,
  }));
  return {
    algorithm: 'sha256',
    scopeVersion: STABILITY_FINGERPRINT_VERSION,
    scope: 'repository',
    value,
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

function gitBlobReader(cwd) {
  const cache = new Map();
  return oid => {
    if (!cache.has(oid)) {
      cache.set(oid, execFileSync('git', ['cat-file', 'blob', oid], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      }));
    }
    return cache.get(oid);
  };
}

export function computeStabilityTargetFingerprints({ cwd = process.cwd(), revision = 'HEAD' } = {}) {
  const entries = gitTreeEntries(cwd, revision);
  return stabilityFingerprintsFromEntries({ entries, readContent: gitBlobReader(cwd) });
}

export function computeFullEvidenceFingerprint({ cwd = process.cwd(), revision = 'HEAD' } = {}) {
  const entries = gitTreeEntries(cwd, revision);
  return fullFingerprintFromEntries({ entries, readContent: gitBlobReader(cwd) });
}

export function computeReleaseFingerprints({ cwd = process.cwd(), revision = 'HEAD' } = {}) {
  const entries = gitTreeEntries(cwd, revision);
  const readContent = gitBlobReader(cwd);
  return {
    full: fullFingerprintFromEntries({ entries, readContent }),
    stability: stabilityFingerprintsFromEntries({ entries, readContent }),
  };
}

export function stabilityContentFingerprint(entries) {
  return fullFingerprintFromEntries({
    entries,
    readContent: () => { throw new Error('该入口不支持规范化内容，请使用 computeReleaseFingerprints'); },
  });
}

export function computeStabilityFingerprint({ cwd = process.cwd(), revision = 'HEAD' } = {}) {
  return computeFullEvidenceFingerprint({ cwd, revision });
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
  const fingerprints = computeReleaseFingerprints({
    cwd: values.cwd || process.cwd(),
    revision: values.revision || 'HEAD',
  });
  if (values.output) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(values.output, JSON.stringify(fingerprints, null, 2) + '\n');
  } else {
    console.log(JSON.stringify(fingerprints));
  }
}
