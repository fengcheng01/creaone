import { createHash, verify as cryptoVerify } from 'node:crypto';
import {
  accessSync, chmodSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { agentCliEnvironment, cliCandidateEntries, resolveCliExecutable, runProcess } from '../../platform/process.ts';
import type {
  HarnessInfo, HarnessUpgradeInfo, HarnessInstallResult, HarnessUpdateDiagnosticRecord,
} from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import { classifyCliLaunchFailure, cliLaunchFailureDescription, forgetCliLaunchFailure } from './cli-launch.ts';
import { cliVersion } from './cli-version.ts';
import { agentPackage } from './install.ts';
import {
  OMP_PACKAGE_NAME, inspectHarnessInstallation, materializeOfficialClaudeNativeBinary, verifyExecutableBinary,
  type HarnessInstallChannel,
} from './install-channel.ts';
import { ompVersionFromOutput } from './omp-acp.ts';

/** 从版本串中提取数字核心版本（剔除 v 前缀与预发布后缀） */
export function coreVersion(raw?: string | null): string | null {
  const match = /(\d+(?:\.\d+){0,2})/u.exec(raw ?? '');
  return match ? match[1] : null;
}

/** 比较两个 SemVer 版本号（含预发布标识），返回 -1/0/1 */
export function compareVersions(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/iu, '').split('+')[0];
    const dash = clean.indexOf('-');
    const core = (dash >= 0 ? clean.slice(0, dash) : clean).split('.').map(part => Number.parseInt(part, 10) || 0);
    const pre = dash >= 0 ? clean.slice(dash + 1).split('.') : [];
    return { core, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const left = pa.pre[i];
    const right = pb.pre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNumeric = /^\d+$/u.test(left);
    const rightNumeric = /^\d+$/u.test(right);
    if (leftNumeric && rightNumeric) {
      const diff = Number(left) - Number(right);
      if (diff) return diff > 0 ? 1 : -1;
    } else if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1;
    } else if (left !== right) {
      return left > right ? 1 : -1;
    }
  }
  return 0;
}

function registryUrl(packageName: string): string {
  const encoded = packageName.startsWith('@')
    ? '@' + encodeURIComponent(packageName.slice(1))
    : encodeURIComponent(packageName);
  return 'https://registry.npmjs.org/' + encoded;
}

/** Stencil 官方发布清单公钥（与 omp.sh/install 保持一致），用于验签 standalone 回退下载包。 */
const OMP_STENCIL_BUILD_URL = 'https://build.stencil.so';
const OMP_GITHUB_RELEASES_LATEST_URL = 'https://api.github.com/repos/can1357/oh-my-pi/releases/latest';
const OMP_STENCIL_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEA2TicY6aI2WCeyXRkWzQi
GpiMU4R7kFR0bF2oj1zlZaG8zlftHHxmlAuJix+AUsalrkBKrJhmsjI3nr1c9aWb
vVhDJsiSh7z9u3BEoiGjgqFOp9XwkcCjKeG8MkkoMlWXLEsAk0XqeI3U+7j1CU+0
nKabtTHUM1yF/gh2MAOW1p/4Gi1JH+GaB+RR6u0WfxRDxvdNNlgeZ6GW/xGDn/9N
eEzFcf6ZH40E4NYrlxDsQrxJvX3Q6pwA47MH1k0cbzOMWp5JK/UC6wDDPtZoCgkS
KM3+qMdfOJS5J0CoALTRm4caW5iecqPB/CA+aTY+MM9iRGvcWbWndcUZnMr9Ux+1
K94E5/tVkTnCsPUwaYHEpB2tsXjfqLldV4XTeEzI1RXt0xf7cgdmDOyvze49ub6Q
DpC9u9oPwOa+sAeydeYpBuFPC9PL53xMtmrsfYCTo0OgJJaDdNxM1tLPf4BPxGoQ
c6riTAkyoC9llu8ohDNiAp5oZsvM+cAk/3QK/ZsLUD97AgMBAAE=
-----END PUBLIC KEY-----`;

export function ompStencilTarget(
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): string | null {
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : null;
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'arm64' : null;
  return os && cpu ? `${os}-${cpu}` : null;
}

export function ompExpectedBinaryName(
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): string | null {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  if (platform === 'darwin') return `omp-darwin-${arch}`;
  if (platform === 'win32') return `omp-windows-${arch}.exe`;
  if (platform === 'linux') return `omp-linux-${arch}`;
  return null;
}

export function ompVersionSources(
  channel: HarnessInstallChannel,
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): string[] {
  if (channel === 'npm' || channel === 'bun') {
    return [registryUrl(OMP_PACKAGE_NAME) + '/latest'];
  }
  const target = ompStencilTarget(platform, arch);
  const stencilUrl = target ? `${OMP_STENCIL_BUILD_URL}/api/products/omp/latest/${target}?channel=stable` : null;
  if (channel === 'native') {
    return [stencilUrl, OMP_GITHUB_RELEASES_LATEST_URL].filter((u): u is string => Boolean(u));
  }
  return [OMP_GITHUB_RELEASES_LATEST_URL, stencilUrl].filter((u): u is string => Boolean(u));
}

export interface HarnessUpgradePlan {
  method: 'npm' | 'bun' | 'brew' | 'winget' | 'native';
  command: string;
  url?: string;
  formula?: string;
  formulaType?: 'formula' | 'cask';
  npmPrefix?: string;
  npmPackageDir?: string;
  conflictPaths?: string[];
}

export function detectHarnessUpgradePlan(
  h: Pick<HarnessInfo, 'id' | 'executablePath' | 'command'>,
  packageName: string | null,
): HarnessUpgradePlan | null {
  const inspected = inspectHarnessInstallation(h, packageName);
  if (!inspected || inspected.channel === 'unknown' || !inspected.command) return null;
  if (inspected.channel === 'npm') {
    return {
      method: 'npm',
      command: inspected.command,
      ...(inspected.npmPrefix ? { npmPrefix: inspected.npmPrefix } : {}),
      ...(inspected.npmPackageDir ? { npmPackageDir: inspected.npmPackageDir } : {}),
      ...(inspected.conflictPaths.length ? { conflictPaths: inspected.conflictPaths } : {}),
    };
  }
  if (inspected.channel === 'bun') {
    return {
      method: 'bun',
      command: inspected.command,
      ...(inspected.conflictPaths.length ? { conflictPaths: inspected.conflictPaths } : {}),
    };
  }
  if (inspected.channel === 'brew') {
    return {
      method: 'brew',
      command: inspected.command,
      url: inspected.url,
      formula: inspected.formula,
      formulaType: inspected.formulaType,
      ...(inspected.conflictPaths.length ? { conflictPaths: inspected.conflictPaths } : {}),
    };
  }
  if (inspected.channel === 'winget') {
    return {
      method: 'winget',
      command: inspected.command,
      ...(inspected.conflictPaths.length ? { conflictPaths: inspected.conflictPaths } : {}),
    };
  }
  return {
    method: 'native',
    command: inspected.command,
    ...(inspected.conflictPaths.length ? { conflictPaths: inspected.conflictPaths } : {}),
  };
}

function npmPackagePath(path: string, packageName: string) {
  const normalized = path.replaceAll('\\', '/');
  const marker = '/node_modules/' + packageName + '/';
  const at = normalized.indexOf(marker);
  return at < 0 ? null : normalized.slice(0, at + '/node_modules/'.length + packageName.length);
}

function sameUpgradeChannel(
  originalPath: string,
  verifiedPath: string,
  plan: HarnessUpgradePlan,
  packageName: string | null,
  npmRoot: string | null,
) {
  const original = originalPath.replaceAll('\\', '/');
  const verified = verifiedPath.replaceAll('\\', '/');
  if (plan.method === 'npm') {
    if (!packageName) return false;
    if (npmRoot) {
      const root = npmRoot.replaceAll('\\', '/').replace(/\/$/u, '');
      if (process.platform === 'win32' && /\.cmd$/iu.test(verified)) {
        return verified.toLowerCase().startsWith(root.toLowerCase() + '/') &&
          !verified.slice(root.length + 1).includes('/');
      }
      return verified.startsWith(root + '/') && verified.includes('/node_modules/' + packageName + '/');
    }
    return npmPackagePath(original, packageName) !== null &&
      npmPackagePath(original, packageName) === npmPackagePath(verified, packageName);
  }
  if (plan.method === 'bun') {
    return original.toLowerCase().includes('/.bun/') && verified.toLowerCase().includes('/.bun/');
  }
  if (plan.method === 'brew') {
    const root = plan.formulaType === 'cask' ? '/Caskroom/' : '/Cellar/';
    const marker = root + plan.formula + '/';
    const originalAt = original.indexOf(marker);
    const verifiedAt = verified.indexOf(marker);
    return originalAt >= 0 && verifiedAt >= 0 && original.slice(0, originalAt) === verified.slice(0, verifiedAt);
  }
  if (plan.method === 'winget') {
    const norm = (value: string) => value.toLowerCase();
    return norm(original).includes('/microsoft/winget/') && norm(verified).includes('/microsoft/winget/');
  }
  return original === verified;
}

function stableUpgradeExecutablePath(harness: HarnessInfo, plan: HarnessUpgradePlan) {
  if (!harness.executablePath || plan.method !== 'brew') return harness.executablePath ?? '';
  let target: string;
  try {
    target = realpathSync.native(harness.executablePath);
  } catch {
    return '';
  }
  const normalized = target.replaceAll('\\', '/');
  const marker = (plan.formulaType === 'cask' ? '/Caskroom/' : '/Cellar/') + plan.formula + '/';
  const at = normalized.indexOf(marker);
  if (at < 0) return '';
  const prefix = normalized.slice(0, at);
  const name = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (!name) return '';
  const candidates = [
    `${prefix}/bin/${name}`,
    ...cliCandidateEntries(name, process.env),
  ];
  for (const candidate of candidates) {
    if (/\/(?:Cellar|Caskroom)\//u.test(candidate.replaceAll('\\', '/'))) continue;
    try {
      if (realpathSync.native(candidate) === target) return candidate;
    } catch {
      // 继续寻找仍在 PATH 中且指向已验证目标的稳定渠道入口。
    }
  }
  return '';
}

function releaseUrl(packageName: string | null) {
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  return packageName ? registryUrl(packageName) + '/latest'
    : 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/' + platform + '_' + arch + '.json';
}

async function fetchLatestVersion(url: string, signal: AbortSignal) {
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) return null;
  const body = await response.json() as {
    version?: unknown;
    versions?: { stable?: unknown };
    'dist-tags'?: { latest?: unknown };
    build?: { version?: unknown; channel?: unknown };
    tag_name?: unknown;
    draft?: unknown;
    prerelease?: unknown;
  };
  let latest: unknown = body?.version ?? body?.versions?.stable ?? body?.['dist-tags']?.latest;
  if (latest === undefined && body?.build && typeof body.build === 'object') {
    if (body.build.channel !== undefined && body.build.channel !== 'stable') return null;
    latest = body.build.version;
  }
  if (latest === undefined && typeof body?.tag_name === 'string') {
    if (body.draft === true || body.prerelease === true) return null;
    latest = body.tag_name.trim().replace(/^v/iu, '');
  }
  return typeof latest === 'string' && cliVersion(latest) === latest ? latest : null;
}

async function fetchLatestFromSources(urls: readonly string[], signal: AbortSignal): Promise<string | null> {
  for (const url of urls) {
    signal.throwIfAborted();
    try {
      const version = await fetchLatestVersion(url, signal);
      if (version) return version;
    } catch {
      signal.throwIfAborted();
    }
  }
  return null;
}

/** 解析并校验 OMP 官方签名清单中的目标 SHA256（RSA-SHA256，防中间人与篡改）。 */
export function verifyOmpBuildManifest(params: {
  manifestText: string;
  signatureBytes: Buffer;
  expectedVersion: string;
  target: string;
  expectedBinary: string;
  requiredChannel?: string;
  publicKeyPem?: string;
}): string | null {
  const message = Buffer.concat([
    Buffer.from('stencil.build-manifest.v1\n', 'utf8'),
    Buffer.from(params.manifestText, 'utf8'),
  ]);
  const validSig = cryptoVerify(
    'RSA-SHA256',
    message,
    params.publicKeyPem ?? OMP_STENCIL_PUBLIC_KEY,
    params.signatureBytes,
  );
  if (!validSig) return null;
  let product = '';
  let version = '';
  let channel = '';
  let matchedSha = '';
  const seen = new Set<string>();
  for (const line of params.manifestText.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(' ');
    const key = parts[0];
    if (key === 'product' || key === 'version' || key === 'channel' || key === 'source') {
      if (seen.has(key)) return null;
      seen.add(key);
    }
    if (key === 'product') product = parts[1] ?? '';
    else if (key === 'version') version = parts[1] ?? '';
    else if (key === 'channel') channel = parts[1] ?? '';
    else if (key === 'file' && parts.length === 5 && parts[3] === params.target && parts[4] === params.expectedBinary) {
      if (matchedSha) return null;
      matchedSha = parts[1] ?? '';
    }
  }
  if (product !== 'omp' || version !== params.expectedVersion) return null;
  if (params.requiredChannel && channel !== params.requiredChannel) return null;
  return /^[0-9a-f]{64}$/u.test(matchedSha) ? matchedSha : null;
}

/**
 * 通过官方 Stencil 发布服务下载并验签替换单个 OMP standalone 可执行文件（不制造第二份入口，不触碰 ~/.omp）。
 * 仅在 `omp update` 不可用/失败/版本未前进时作为原渠道安全回退。
 */
export interface OmpFallbackDownloadOptions {
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  buildBaseUrl?: string;
  publicKeyPem?: string;
}

export async function downloadAndReplaceOmpBinary(
  targetPath: string,
  signal: AbortSignal,
  options: OmpFallbackDownloadOptions = {},
): Promise<{ version: string; replaced: boolean }> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = ompStencilTarget(platform, arch);
  const expectedBinary = ompExpectedBinaryName(platform, arch);
  if (!target || !expectedBinary) {
    throw new ApiError(40001, `当前平台（${platform}/${arch}）暂不支持自动下载 OMP 官方二进制`);
  }
  const baseUrl = (options.buildBaseUrl ?? OMP_STENCIL_BUILD_URL).replace(/\/+$/u, '');
  const metaRes = await fetch(`${baseUrl}/api/products/omp/latest/${target}?channel=stable`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    headers: { Accept: 'application/json' },
  });
  if (!metaRes.ok) {
    throw new ApiError(50001, `查询 OMP 官方稳定版失败（HTTP ${metaRes.status}）`);
  }
  // build.stencil.so 实际返回结构：{ build: { version, channel }, file: { name, ... }, download: "<presigned-url>" }
  // 下载校验仍只采信经 RSA-SHA256 验签后的 omp-build-manifest.txt 中的 SHA256，不信任 JSON 里的 file.sha256。
  const meta = await metaRes.json() as {
    build?: { version?: unknown; channel?: unknown };
    file?: { name?: unknown };
    download?: unknown;
  };
  const version = typeof meta?.build?.version === 'string' ? meta.build.version.trim() : '';
  const fileName = typeof meta?.file?.name === 'string' ? meta.file.name.trim() : '';
  const downloadUrl = typeof meta?.download === 'string' ? meta.download.trim() : '';
  if (!version || cliVersion(version) !== version || meta?.build?.channel !== 'stable' ||
      fileName !== expectedBinary || !/^https?:\/\//iu.test(downloadUrl)) {
    throw new ApiError(50001, 'OMP 官方发布元数据校验未通过，已中止替换');
  }
  const manifestBase = `${baseUrl}/web/omp/${version}`;
  const [manifestRes, sigRes] = await Promise.all([
    fetch(`${manifestBase}/omp-build-manifest.txt`, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }),
    fetch(`${manifestBase}/omp-build-manifest.txt.sig`, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }),
  ]);
  if (!manifestRes.ok || !sigRes.ok) {
    throw new ApiError(50001, '获取 OMP 官方发布签名清单失败，已中止替换');
  }
  const manifestText = await manifestRes.text();
  const signatureBytes = Buffer.from(await sigRes.arrayBuffer());
  if (Buffer.byteLength(manifestText, 'utf8') > 65_536 || signatureBytes.length > 1024) {
    throw new ApiError(50001, 'OMP 官方签名清单体积异常，已中止替换');
  }
  const expectedSha = verifyOmpBuildManifest({
    manifestText,
    signatureBytes,
    expectedVersion: version,
    target,
    expectedBinary,
    requiredChannel: 'stable',
    publicKeyPem: options.publicKeyPem,
  });
  if (!expectedSha) {
    throw new ApiError(50001, 'OMP 官方发布清单签名校验失败，拒绝安装未验证二进制');
  }
  const binRes = await fetch(downloadUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(4 * 60_000)]) });
  if (!binRes.ok) {
    throw new ApiError(50001, `下载 OMP 官方二进制失败（HTTP ${binRes.status}）`);
  }
  const binaryBytes = Buffer.from(await binRes.arrayBuffer());
  const actualSha = createHash('sha256').update(binaryBytes).digest('hex');
  if (actualSha !== expectedSha) {
    throw new ApiError(50001, `OMP 二进制 SHA256 校验失败（预期 ${expectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…）`);
  }
  const dir = dirname(targetPath);
  const tempPath = join(dir, `.omp.creaone-dl-${process.pid}-${Date.now()}.tmp`);
  const swapBackupPath = join(dir, `.omp.creaone-swap-${process.pid}-${Date.now()}.bak`);
  let movedOriginal = false;
  try {
    writeFileSync(tempPath, binaryBytes);
    if (platform !== 'win32') chmodSync(tempPath, 0o755);
    const check = verifyExecutableBinary(tempPath, { platform, arch });
    if (!check.valid) {
      throw new ApiError(50001, `下载的 OMP 二进制格式校验失败：${check.reason || check.format}`);
    }
    if (platform === 'win32' && existsSync(targetPath)) {
      renameSync(targetPath, swapBackupPath);
      movedOriginal = true;
    }
    renameSync(tempPath, targetPath);
    if (movedOriginal) rmSync(swapBackupPath, { force: true });
    return { version, replaced: true };
  } catch (error) {
    if (movedOriginal && !existsSync(targetPath) && existsSync(swapBackupPath)) {
      try { renameSync(swapBackupPath, targetPath); } catch { /* 外层另有完整备份恢复 */ }
    }
    rmSync(tempPath, { force: true });
    rmSync(swapBackupPath, { force: true });
    throw error;
  }
}

function formatTargetedNpmCommand(packageName: string, targetPrefix?: string | null): string {
  if (targetPrefix) {
    return `npm install -g --prefix "${targetPrefix}" ${packageName}@latest`;
  }
  return `npm install -g ${packageName}@latest`;
}

function isWritableDirectory(dirPath: string): boolean {
  try {
    accessSync(dirPath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function checkHarnessUpdates(harnesses: HarnessInfo[], signal: AbortSignal): Promise<HarnessUpgradeInfo[]> {
  const sources = new Map<string, Promise<string | null>>();
  const results: Promise<HarnessUpgradeInfo>[] = [];
  for (const h of harnesses) {
    const id = h.presetId || h.id;
    const isOmp = id === 'omp';
    const inspected = inspectHarnessInstallation(h, isOmp ? OMP_PACKAGE_NAME : agentPackage(id));
    const channel: HarnessInstallChannel = inspected?.channel ?? 'unknown';
    const packageName = isOmp
      ? (channel === 'npm' || channel === 'bun' ? OMP_PACKAGE_NAME : null)
      : agentPackage(id);
    if (!packageName && !isOmp && id !== 'antigravity' && id !== 'zcode') continue;
    const currentVersion = isOmp ? (ompVersionFromOutput(h.version ?? '') ?? cliVersion(h.version)) : cliVersion(h.version);
    const plan = detectHarnessUpgradePlan(h, packageName);
    const conflictPaths = inspected?.conflictPaths ?? [];
    const displayCommand = plan?.method === 'npm' && packageName && plan.npmPrefix && conflictPaths.length > 0
      ? formatTargetedNpmCommand(packageName, plan.npmPrefix)
      : plan?.command ?? null;
    const base = {
      id: h.id, name: h.name, currentVersion, packageName, hasUpdate: false, canUpgrade: false,
      latestVersion: null, upgradeCommand: null,
      channel,
      ...(conflictPaths.length ? { conflictPaths } : {}),
    };
    if (!currentVersion || id === 'zcode') {
      const missing = !currentVersion && !h.executablePath;
      // P2：对已安装但损坏（如 1078 字节占位文件/ENOEXEC）导致无法读取版本的入口，
      // 主动给出原渠道一键修复入口，而不是永远卡在“版本未知”。
      if (!missing && id !== 'zcode' && h.executablePath && plan) {
        const binaryCheck = verifyExecutableBinary(h.executablePath, { packageName });
        if (!binaryCheck.valid) {
          const candidateUrls = isOmp
            ? ompVersionSources(channel)
            : [plan.url ?? releaseUrl(packageName)];
          const cacheKey = candidateUrls.join('|');
          if (!sources.has(cacheKey)) sources.set(cacheKey, fetchLatestFromSources(candidateUrls, signal).catch(() => null));
          const repairCommand = plan.method === 'npm' && packageName && plan.npmPrefix
            ? formatTargetedNpmCommand(packageName, plan.npmPrefix)
            : plan.command;
          results.push(sources.get(cacheKey)!.then((latestVersion): HarnessUpgradeInfo => {
            signal.throwIfAborted();
            return {
              ...base,
              latestVersion,
              status: 'update-available',
              hasUpdate: true,
              canUpgrade: true,
              repairRequired: true,
              upgradeCommand: repairCommand,
              note: `检测到当前安装不完整（${binaryCheck.reason || '二进制不可用'}），可使用原渠道（${plan.method}）一键修复`,
            };
          }));
          continue;
        }
      }
      results.push(Promise.resolve({ ...base, status: missing ? 'missing' : !currentVersion ? 'unknown' : 'manual',
        note: id === 'zcode' ? 'ZCode CLI 由官方安装渠道更新，ACP 桥接单独安装'
          : missing ? '未安装' : '无法读取 Agent 版本，请检查可执行路径' }));
      continue;
    }
    const candidateUrls = isOmp
      ? (plan?.url ? [plan.url, ...ompVersionSources(channel)] : ompVersionSources(channel))
      : [plan?.url ?? releaseUrl(packageName)];
    const cacheKey = candidateUrls.join('|');
    if (!sources.has(cacheKey)) sources.set(cacheKey, fetchLatestFromSources(candidateUrls, signal).catch(() => null));
    results.push(sources.get(cacheKey)!.then((latestVersion): HarnessUpgradeInfo => {
      signal.throwIfAborted();
      const hasUpdate = !!latestVersion && compareVersions(latestVersion, currentVersion) > 0;
      const status = !latestVersion ? 'unknown' : hasUpdate ? 'update-available' : 'latest';
      const conflictHint = conflictPaths.length ? `（检测到 ${conflictPaths.length} 份其他同名安装，请留意实际路径）` : '';
      return { ...base, latestVersion, status, hasUpdate, canUpgrade: hasUpdate && !!plan,
        upgradeCommand: displayCommand,
        note: !latestVersion
          ? '无法获取最新版本，请稍后重试'
          : hasUpdate && !plan
            ? (inspected?.guidance || '请通过原安装渠道升级')
            : conflictHint || undefined };
    }));
  }
  return Promise.all(results);
}

// 供应链安全（P1-5）：严禁放行第三方 npm 完整生命周期脚本。
// 仅对经过清单/版本/架构严格校验的官方 @anthropic-ai/claude-code 使用零脚本受控原生二进制物化。
const officialNativeMaterializePackages = new Set(['@anthropic-ai/claude-code']);

function resolveUpgradeTargetExecutable(bin: string, method: HarnessUpgradePlan['method'], currentPath: string): string | null {
  if (method === 'native') return currentPath;
  return resolveCliExecutable(bin);
}

function realPathSafe(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return target;
  }
}

interface NpmBackupSnapshot {
  backupRoot: string;
  packageDir: string;
  packageBackupDir: string;
  shimPath?: string;
  shimBackupPath?: string;
}

/**
 * 升级前创建并验证原 npm 包与入口 shim 的备份（绝不触碰用户 ~/.claude 等配置/认证目录）。
 * 返回 null 表示无法创建可验证备份；健康原安装必须据此中止破坏性更新。
 */
function backupNpmInstallation(npmRoot: string, packageName: string, entryPath: string): NpmBackupSnapshot | null {
  const modulesBase = process.platform === 'win32' ? join(npmRoot, 'node_modules') : join(npmRoot, 'lib', 'node_modules');
  const packageDir = join(modulesBase, ...packageName.split('/'));
  if (!existsSync(packageDir)) return null;
  const backupRoot = join(npmRoot, `.creaone-upgrade-backup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const packageBackupDir = join(backupRoot, 'pkg');
  try {
    mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
    cpSync(packageDir, packageBackupDir, { recursive: true, verbatimSymlinks: true });
    let shimPath: string | undefined;
    let shimBackupPath: string | undefined;
    if (existsSync(entryPath) && realPathSafe(entryPath) === entryPath) {
      shimPath = entryPath;
      shimBackupPath = join(backupRoot, 'entry-shim');
      cpSync(entryPath, shimBackupPath, { verbatimSymlinks: true });
    }
    // 验证备份确实可用（包目录与入口均已完整落盘）。
    if (!existsSync(packageBackupDir)) {
      rmSync(backupRoot, { recursive: true, force: true });
      return null;
    }
    if (shimPath && (!shimBackupPath || !existsSync(shimBackupPath))) {
      rmSync(backupRoot, { recursive: true, force: true });
      return null;
    }
    return { backupRoot, packageDir, packageBackupDir, shimPath, shimBackupPath };
  } catch {
    try {
      rmSync(backupRoot, { recursive: true, force: true });
    } catch {
      // 忽略临时备份清理异常。
    }
    return null;
  }
}

function restoreNpmBackup(snapshot: NpmBackupSnapshot | null): boolean {
  if (!snapshot) return false;
  try {
    rmSync(snapshot.packageDir, { recursive: true, force: true });
    mkdirSync(dirname(snapshot.packageDir), { recursive: true });
    cpSync(snapshot.packageBackupDir, snapshot.packageDir, { recursive: true, verbatimSymlinks: true });
    if (snapshot.shimPath && snapshot.shimBackupPath && existsSync(snapshot.shimBackupPath)) {
      cpSync(snapshot.shimBackupPath, snapshot.shimPath, { verbatimSymlinks: true });
    }
    return true;
  } catch {
    return false;
  }
}

function cleanupNpmBackup(snapshot: NpmBackupSnapshot | null) {
  if (!snapshot) return;
  try {
    rmSync(snapshot.backupRoot, { recursive: true, force: true });
  } catch {
    // 清理失败不影响主结果。
  }
}

/**
 * 统一回滚并复核旧版本可执行性（使用独立超时信号，不受已被取消的外层 signal 影响）。
 * 只有确认恢复成功且旧版本通过校验后，才清理备份目录；否则保留备份并报告路径。
 */
async function rollbackAndVerifyBackup(
  backup: NpmBackupSnapshot | null,
  originalEntryPath: string,
  packageName: string | null,
  requireExecutableVerify: boolean,
): Promise<{ rolledBack: boolean; verified: boolean; retainedBackupPath?: string }> {
  if (!backup) return { rolledBack: false, verified: false };
  const restored = restoreNpmBackup(backup);
  if (!restored) {
    return { rolledBack: false, verified: false, retainedBackupPath: backup.backupRoot };
  }
  if (!requireExecutableVerify) {
    cleanupNpmBackup(backup);
    return { rolledBack: true, verified: true };
  }
  const binaryCheck = verifyExecutableBinary(originalEntryPath, { packageName });
  if (!binaryCheck.valid) {
    return { rolledBack: true, verified: false, retainedBackupPath: backup.backupRoot };
  }
  try {
    const versionCheck = await runProcess(
      originalEntryPath,
      ['--version'],
      homedir(),
      AbortSignal.timeout(5_000),
      5_000,
      agentCliEnvironment(process.env),
    );
    if (versionCheck.exitCode === 0) {
      cleanupNpmBackup(backup);
      return { rolledBack: true, verified: true };
    }
  } catch {
    // 回滚后的旧版本无法启动，保留备份目录供人工排查。
  }
  return { rolledBack: true, verified: false, retainedBackupPath: backup.backupRoot };
}

function formatRollbackSuffix(rb: { rolledBack: boolean; verified: boolean; retainedBackupPath?: string }): string {
  if (rb.rolledBack && rb.verified) return '（已安全恢复原可用版本）';
  if (rb.retainedBackupPath) {
    return `（未能自动验证原版本恢复，备份已保留在：${rb.retainedBackupPath}）`;
  }
  return '';
}

// 升级时重新判定安装渠道，命令及参数只从本地固定清单产生，不接受客户端命令或远端版本作为参数。
export async function upgradeHarness(
  h: HarnessInfo,
  signal: AbortSignal,
  reprobe: () => Promise<HarnessInfo>,
  options: {
    onDiagnostic?: (record: Omit<HarnessUpdateDiagnosticRecord, 'diagnosticId' | 'recordedAt'>) => void;
    /** 仅供测试注入本地模拟发布服务与公钥；生产调用不传，始终使用官方常量。 */
    ompFallbackOptions?: OmpFallbackDownloadOptions;
  } = {},
) {
  const [info] = await checkHarnessUpdates([h], signal);
  const plan = info && detectHarnessUpgradePlan(h, info.packageName);
  const isRepair = Boolean(info?.repairRequired);
  const recordDiag = (patch: Partial<HarnessUpdateDiagnosticRecord> & { succeeded: boolean }) => {
    options.onDiagnostic?.({
      harnessId: h.id,
      action: 'upgrade',
      channel: plan?.method ?? info?.channel ?? 'unknown',
      detectedPath: h.executablePath ?? undefined,
      realPath: h.executablePath ? realPathSafe(h.executablePath) : undefined,
      npmPrefix: plan?.npmPrefix,
      conflictPaths: plan?.conflictPaths,
      fromVersion: info?.currentVersion ?? h.version,
      targetVersion: info?.latestVersion,
      ...patch,
    });
  };
  if (!info?.canUpgrade || !plan || !h.executablePath || (!info.latestVersion && !isRepair)) {
    const message = info?.note || '当前没有可一键升级的版本，请重新检查';
    recordDiag({ succeeded: false, failureStage: 'precheck', errorSummary: message });
    throw new ApiError(40001, message);
  }
  const [bin, ...args] = plan.command.split(' ');
  const executable = resolveUpgradeTargetExecutable(bin, plan.method, h.executablePath);
  if (!executable) {
    const message = '未找到 ' + bin + '，请检查原安装渠道';
    recordDiag({ succeeded: false, failureStage: 'resolve_tool', errorSummary: message });
    throw new ApiError(40001, message);
  }

  let npmRoot: string | null = null;
  let useExplicitPrefix = false;
  let backup: NpmBackupSnapshot | null = null;
  let nativeBinaryBackup: { backupRoot: string; backupPath: string; targetPath: string } | null = null;
  let postinstallRan = false;
  const isOmpNative = (h.presetId || h.id) === 'omp' && plan.method === 'native';
  const existingHealthy = !isRepair && verifyExecutableBinary(h.executablePath, { packageName: info.packageName }).valid;

  const restoreNativeBinaryBackup = async (): Promise<{
    rolledBack: boolean;
    verified: boolean;
    retainedBackupPath?: string;
  }> => {
    const snapshot = nativeBinaryBackup;
    if (!snapshot) return { rolledBack: false, verified: false };
    try {
      if (process.platform === 'win32' && existsSync(snapshot.targetPath)) {
        const brokenSwap = join(
          dirname(snapshot.targetPath),
          `.omp.creaone-rollback-${Date.now()}.tmp`,
        );
        try { renameSync(snapshot.targetPath, brokenSwap); rmSync(brokenSwap, { force: true }); } catch { /* 忽略 */ }
      }
      copyFileSync(snapshot.backupPath, snapshot.targetPath);
      if (process.platform !== 'win32') chmodSync(snapshot.targetPath, 0o755);
    } catch {
      return { rolledBack: false, verified: false, retainedBackupPath: snapshot.backupRoot };
    }
    if (!existingHealthy) {
      rmSync(snapshot.backupRoot, { recursive: true, force: true });
      nativeBinaryBackup = null;
      return { rolledBack: true, verified: true };
    }
    // 必须复核恢复后的旧二进制格式有效性、可执行性与版本号，全部通过才允许清理备份。
    const restoredBinary = verifyExecutableBinary(snapshot.targetPath, { packageName: null });
    if (!restoredBinary.valid) {
      return { rolledBack: true, verified: false, retainedBackupPath: snapshot.backupRoot };
    }
    try {
      const versionCheck = await runProcess(
        snapshot.targetPath,
        ['--version'],
        homedir(),
        AbortSignal.timeout(5_000),
        5_000,
        agentCliEnvironment(process.env),
      );
      if (versionCheck.exitCode === 0) {
        const combined = `${versionCheck.stdout}\n${versionCheck.stderr}`;
        const restoredVersion = ompVersionFromOutput(combined) ?? cliVersion(combined);
        const matchesOriginal = Boolean(restoredVersion) &&
          (!info.currentVersion || compareVersions(restoredVersion!, info.currentVersion) === 0);
        if (matchesOriginal) {
          rmSync(snapshot.backupRoot, { recursive: true, force: true });
          nativeBinaryBackup = null;
          return { rolledBack: true, verified: true };
        }
      }
    } catch {
      // 恢复后的旧版本无法启动或核验失败，保留备份目录供人工排查。
    }
    return { rolledBack: true, verified: false, retainedBackupPath: snapshot.backupRoot };
  };

  if (isOmpNative) {
    try {
      const backupRoot = join(dirname(h.executablePath), `.creaone-omp-backup-${process.pid}-${Date.now()}`);
      mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
      const backupPath = join(backupRoot, 'omp.bak');
      copyFileSync(h.executablePath, backupPath);
      if (!existsSync(backupPath)) throw new Error('backup missing');
      nativeBinaryBackup = { backupRoot, backupPath, targetPath: h.executablePath };
    } catch {
      if (existingHealthy) {
        const message = '升级前备份原 OMP 二进制失败，已中止更新以避免破坏现有安装';
        recordDiag({ succeeded: false, failureStage: 'backup_failed', errorSummary: message });
        throw new ApiError(50001, message);
      }
    }
  }

  if (plan.method === 'npm') {
    const prefix = await runProcess(executable, ['prefix', '-g'], homedir(), signal, 10_000,
      agentCliEnvironment(process.env));
    const defaultRoot = prefix.stdout.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).at(-1) ?? '';
    const binName = h.command || (h.id === 'claude-code' ? 'claude' : h.id);
    const matchesPrefix = (root: string) => {
      if (!root) return false;
      const expected = join(root, process.platform === 'win32' ? '' : 'lib', 'node_modules', info.packageName!);
      if (process.platform === 'win32') {
        return h.executablePath!.toLowerCase() === join(root, binName + '.cmd').toLowerCase();
      }
      if (h.executablePath!.startsWith(expected + sep)) return true;
      try {
        const realExecutable = realpathSync.native(h.executablePath!);
        const realExpected = realpathSync.native(expected);
        return realExecutable.startsWith(realExpected + sep);
      } catch {
        return false;
      }
    };

    if (prefix.exitCode === 0 && matchesPrefix(defaultRoot)) {
      npmRoot = defaultRoot;
    } else if (
      plan.npmPrefix &&
      existsSync(plan.npmPrefix) &&
      isWritableDirectory(plan.npmPrefix) &&
      matchesPrefix(plan.npmPrefix)
    ) {
      // P2：Windows/macOS 存在多个 npm 全局目录时，显式携带 --prefix 精准更新当前运行实例，绝不覆盖另一个 prefix。
      npmRoot = plan.npmPrefix;
      useExplicitPrefix = true;
    } else {
      const targetHint = plan.npmPrefix
        ? `（当前运行实例位于 ${plan.npmPrefix}，默认全局目录为 ${defaultRoot || '未知'}；请使用原渠道命令：${formatTargetedNpmCommand(info.packageName!, plan.npmPrefix)}）`
        : '';
      const message = `当前 npm 全局目录与 Agent 安装位置不一致，请使用原安装渠道${targetHint}`;
      recordDiag({ succeeded: false, failureStage: 'prefix_mismatch', npmPrefix: plan.npmPrefix ?? defaultRoot, errorSummary: message });
      throw new ApiError(40001, message);
    }

    // P1-4：健康原安装必须先完成可验证备份，备份失败立即中止，绝不进行破坏性更新。
    backup = backupNpmInstallation(npmRoot, info.packageName!, h.executablePath);
    if (existingHealthy && !backup) {
      const message = '升级前备份原可用版本失败，已中止更新以避免破坏现有安装';
      recordDiag({ succeeded: false, failureStage: 'backup_failed', npmPrefix: npmRoot, errorSummary: message });
      throw new ApiError(50001, message);
    }
  }

  // 供应链安全（P1-5）：所有 npm 更新统一强制 --ignore-scripts，不放行第三方完整生命周期脚本。
  const execArgs = plan.method === 'npm'
    ? [...args, ...(useExplicitPrefix && npmRoot ? ['--prefix', npmRoot] : []), '--ignore-scripts']
    : args;

  let failureStage = 'execute_upgrade';
  try {
    const cliEnv = isOmpNative
      ? { ...agentCliEnvironment(process.env), PI_INSTALL_DIR: dirname(h.executablePath) }
      : agentCliEnvironment(process.env);
    let result: Awaited<ReturnType<typeof runProcess>> | null = null;
    let launchError: unknown = null;
    try {
      result = await runProcess(executable, execArgs, homedir(), signal, 5 * 60_000,
        cliEnv, { outputPolicy: 'head_tail' });
    } catch (error) {
      if (signal.aborted) {
        failureStage = 'cancelled';
        throw error;
      }
      launchError = error;
    }
    let output = result ? (result.combinedOutput || result.stdout || result.stderr).trim().slice(-800) : '';
    let usedOfficialBinaryFallback = false;
    if (signal.aborted) {
      failureStage = 'cancelled';
      throw signal.reason ?? new Error('升级已取消');
    }
    // OMP standalone：若自带 `omp update` 失败或未推进版本，则走官方签名校验二进制原地替换。
    const nativeCmdFailed = !result || result.timedOut || result.exitCode !== 0 || Boolean(launchError);
    if (isOmpNative && nativeCmdFailed) {
      failureStage = 'omp_official_binary_fallback';
      const fallback = await downloadAndReplaceOmpBinary(h.executablePath, signal, options.ompFallbackOptions);
      usedOfficialBinaryFallback = fallback.replaced;
      output = `${output}\n已通过官方签名校验通道替换 OMP 二进制（v${fallback.version}）`.trim().slice(-800);
    } else if (launchError) {
      const failure = classifyCliLaunchFailure({ error: launchError }) ?? {
        kind: 'unknown' as const, detail: launchError instanceof Error ? launchError.message : String(launchError),
      };
      throw new ApiError(50001, '升级失败：' + cliLaunchFailureDescription(failure));
    } else if (result && (result.timedOut || result.exitCode !== 0)) {
      failureStage = result.timedOut ? 'upgrade_timeout' : 'upgrade_exit_nonzero';
      const failure = result.timedOut ? null : classifyCliLaunchFailure(result);
      const message = result.timedOut
        ? '升级超时，请重新检查版本'
        : failure && failure.kind !== 'unknown'
          ? '升级失败：' + cliLaunchFailureDescription(failure)
          : '升级失败：' + (output || result.exitCode);
      throw new ApiError(50001, message);
    }

    if (plan.method === 'npm') {
      if (!useExplicitPrefix) {
        const prefix = await runProcess(executable, ['prefix', '-g'], homedir(), signal, 10_000,
          agentCliEnvironment(process.env));
        if (prefix.exitCode === 0) {
          npmRoot = prefix.stdout.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).at(-1) ?? npmRoot;
        }
      }
      // 官方 @anthropic-ai/claude-code：零脚本校验清单/版本/架构并原子物化平台原生二进制。
      if (npmRoot && info.packageName && officialNativeMaterializePackages.has(info.packageName)) {
        failureStage = 'materialize_native_binary';
        const modulesBase = process.platform === 'win32' ? join(npmRoot, 'node_modules') : join(npmRoot, 'lib', 'node_modules');
        const pkgDir = join(modulesBase, ...info.packageName.split('/'));
        const materialized = materializeOfficialClaudeNativeBinary(pkgDir, {
          expectedVersion: info.latestVersion,
        });
        postinstallRan = materialized.materialized;
        if (!materialized.materialized) {
          throw new ApiError(50001, '升级后 Claude Code 原生二进制准备失败：' + (materialized.reason || '未知原因'));
        }
      }
    }

    if (signal.aborted) {
      failureStage = 'cancelled';
      throw signal.reason ?? new Error('升级已取消');
    }

    // 清理历史启动失败缓存，避免刚修复的入口被旧失败记录拦截。
    forgetCliLaunchFailure(h.executablePath);
    failureStage = 'reprobe';
    let harness: HarnessInfo;
    try {
      harness = await reprobe();
    } catch (error) {
      if (signal.aborted) {
        failureStage = 'cancelled';
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new ApiError(50001, '升级命令已完成，但升级后启动检查失败：' + detail);
    }

    const sameChannel = Boolean(harness.executablePath) &&
      sameUpgradeChannel(h.executablePath, harness.executablePath!, plan, info.packageName, npmRoot);
    const healthyFallback = harness.available && Boolean(harness.executablePath) &&
      !sameChannel && harness.executablePath !== h.executablePath;
    const fallbackNote = healthyFallback
      ? `原渠道升级未生效，但另一入口仍可用：${harness.executablePath}` +
        (harness.version ? `（${harness.version}）` : '')
      : '';

    if (harness.available !== false && !sameChannel) {
      failureStage = 'channel_mismatch';
      throw new ApiError(50001, fallbackNote || '升级后运行了另一份安装入口，无法确认原渠道升级成功');
    }

    failureStage = 'binary_verify';
    const verifyTarget = harness.executablePath || h.executablePath;
    let binaryCheck = verifyExecutableBinary(verifyTarget, { packageName: info.packageName });
    if (!binaryCheck.valid) {
      throw new ApiError(50001, '升级后二进制校验失败：' + (binaryCheck.reason || '可执行文件格式无效'));
    }

    let version = isOmpNative
      ? (ompVersionFromOutput(harness.version ?? '') ?? cliVersion(harness.version))
      : cliVersion(harness.version);
    if (isOmpNative && !usedOfficialBinaryFallback && (!version || (info.latestVersion && compareVersions(version, info.latestVersion) < 0))) {
      failureStage = 'omp_official_binary_fallback';
      const fallback = await downloadAndReplaceOmpBinary(h.executablePath, signal, options.ompFallbackOptions);
      usedOfficialBinaryFallback = fallback.replaced;
      output = `${output}\n已通过官方签名校验通道替换 OMP 二进制（v${fallback.version}）`.trim().slice(-800);
      forgetCliLaunchFailure(h.executablePath);
      harness = await reprobe();
      const fallbackSameChannel = Boolean(harness.executablePath) &&
        sameUpgradeChannel(h.executablePath, harness.executablePath!, plan, info.packageName, npmRoot);
      if (harness.available !== false && !fallbackSameChannel) {
        failureStage = 'channel_mismatch';
        throw new ApiError(50001, '升级后运行了另一份安装入口，无法确认原渠道升级成功');
      }
      const fallbackBinaryCheck = verifyExecutableBinary(harness.executablePath || h.executablePath, { packageName: info.packageName });
      if (!fallbackBinaryCheck.valid) {
        failureStage = 'binary_verify';
        throw new ApiError(50001, '升级后二进制校验失败：' + (fallbackBinaryCheck.reason || '可执行文件格式无效'));
      }
      binaryCheck = fallbackBinaryCheck;
      version = ompVersionFromOutput(harness.version ?? '') ?? cliVersion(harness.version);
    }

    if (harness.available === false) {
      failureStage = 'availability_verify';
      throw new ApiError(50001, '升级后启动检查失败（原渠道）：' +
        (harness.reason || '升级后的入口无法启动') +
        (healthyFallback ? `。${fallbackNote}` : ''));
    }
    if (!version || (info.latestVersion && compareVersions(version, info.latestVersion) < 0)) {
      failureStage = 'version_verify';
      throw new ApiError(50001,
        (info.latestVersion ? '升级后原渠道仍未检测到目标版本 ' + info.latestVersion : '修复后仍无法读取有效版本') +
        (harness.version ? '（实际启动版本 ' + harness.version + '）' : '') +
        '，入口为 ' + (harness.executablePath || h.executablePath) +
        (healthyFallback ? `；${fallbackNote}` : ''));
    }

    cleanupNpmBackup(backup);
    if (nativeBinaryBackup) {
      try { rmSync(nativeBinaryBackup.backupRoot, { recursive: true, force: true }); } catch { /* 忽略 */ }
      nativeBinaryBackup = null;
    }
    recordDiag({
      succeeded: true,
      actualVersion: version,
      binaryValid: binaryCheck.valid,
      binaryFormat: binaryCheck.format,
      postinstallRan,
      rolledBack: false,
      npmPrefix: npmRoot ?? plan.npmPrefix,
    });
    const commandLabel = useExplicitPrefix && npmRoot && info.packageName
      ? formatTargetedNpmCommand(info.packageName, npmRoot)
      : plan.command;
    const installed: HarnessInstallResult = {
      installed: true,
      command: commandLabel,
      output,
      executablePath: harness.executablePath,
    };
    return {
      result: installed,
      harness,
      configuredExecutablePath: stableUpgradeExecutablePath(harness, plan),
    };
  } catch (error) {
    // P1-4：无论取消、超时、非零退出还是校验失败，统一执行回滚并复核旧版本可执行性后才清理备份。
    const rollback = nativeBinaryBackup
      ? await restoreNativeBinaryBackup()
      : await rollbackAndVerifyBackup(backup, h.executablePath, info.packageName, existingHealthy);
    const suffix = formatRollbackSuffix(rollback);
    const baseMessage = error instanceof ApiError
      ? error.message
      : error instanceof Error ? error.message : String(error);
    recordDiag({
      succeeded: false,
      failureStage: signal.aborted ? 'cancelled' : failureStage,
      npmPrefix: npmRoot ?? plan.npmPrefix,
      postinstallRan,
      rolledBack: rollback.rolledBack,
      errorSummary: baseMessage + suffix,
    });
    if (signal.aborted) {
      throw error;
    }
    throw new ApiError(error instanceof ApiError ? error.code : 50001, baseMessage + suffix);
  }
}
