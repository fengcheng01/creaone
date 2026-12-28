import { cpSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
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
  inspectHarnessInstallation, runOfficialClaudePostinstall, verifyExecutableBinary,
  type HarnessInstallChannel,
} from './install-channel.ts';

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

export interface HarnessUpgradePlan {
  method: 'npm' | 'brew' | 'winget' | 'native';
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
        return verified.startsWith(root + '/') && !verified.slice(root.length + 1).includes('/');
      }
      return verified.startsWith(root + '/') && verified.includes('/node_modules/' + packageName + '/');
    }
    return npmPackagePath(original, packageName) !== null &&
      npmPackagePath(original, packageName) === npmPackagePath(verified, packageName);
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
  const body = await response.json() as { version?: unknown; versions?: { stable?: unknown }; 'dist-tags'?: { latest?: unknown } };
  const latest = body?.version ?? body?.versions?.stable ?? body?.['dist-tags']?.latest;
  return typeof latest === 'string' && cliVersion(latest) === latest ? latest : null;
}

export async function checkHarnessUpdates(harnesses: HarnessInfo[], signal: AbortSignal): Promise<HarnessUpgradeInfo[]> {
  const sources = new Map<string, Promise<string | null>>();
  const results: Promise<HarnessUpgradeInfo>[] = [];
  for (const h of harnesses) {
    const id = h.presetId || h.id;
    const packageName = agentPackage(id);
    if (!packageName && id !== 'antigravity' && id !== 'zcode') continue;
    const currentVersion = cliVersion(h.version);
    const inspected = inspectHarnessInstallation(h, packageName);
    const plan = detectHarnessUpgradePlan(h, packageName);
    const channel: HarnessInstallChannel = inspected?.channel ?? 'unknown';
    const conflictPaths = inspected?.conflictPaths ?? [];
    const base = {
      id: h.id, name: h.name, currentVersion, packageName, hasUpdate: false, canUpgrade: false,
      latestVersion: null, upgradeCommand: null,
      channel,
      ...(conflictPaths.length ? { conflictPaths } : {}),
    };
    if (!currentVersion || id === 'zcode') {
      const missing = !currentVersion && !h.executablePath;
      results.push(Promise.resolve({ ...base, status: missing ? 'missing' : !currentVersion ? 'unknown' : 'manual',
        note: id === 'zcode' ? 'ZCode CLI 由官方安装渠道更新，ACP 桥接单独安装'
          : missing ? '未安装' : '无法读取 Agent 版本，请检查可执行路径' }));
      continue;
    }
    const url = plan?.url ?? releaseUrl(packageName);
    if (!sources.has(url)) sources.set(url, fetchLatestVersion(url, signal).catch(() => null));
    results.push(sources.get(url)!.then((latestVersion): HarnessUpgradeInfo => {
      signal.throwIfAborted();
      const hasUpdate = !!latestVersion && compareVersions(latestVersion, currentVersion) > 0;
      const status = !latestVersion ? 'unknown' : hasUpdate ? 'update-available' : 'latest';
      const conflictHint = conflictPaths.length ? `（检测到 ${conflictPaths.length} 份其他同名安装，请留意实际路径）` : '';
      return { ...base, latestVersion, status, hasUpdate, canUpgrade: hasUpdate && !!plan,
        upgradeCommand: plan?.command ?? null,
        note: !latestVersion
          ? '无法获取最新版本，请稍后重试'
          : hasUpdate && !plan
            ? (inspected?.guidance || '请通过原安装渠道升级')
            : conflictHint || undefined };
    }));
  }
  return Promise.all(results);
}

// 需要 postinstall 才能就绪的官方白名单包（其他 npm 包仍严格携带 --ignore-scripts）。
const officialPostinstallPackages = new Set(['@anthropic-ai/claude-code']);
const npmFullScriptsWhitelist = new Set(['@qoder-ai/qodercli', '@qodercn-ai/qoderclicn']);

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

/** 升级前备份原 npm 包与入口 shim（不触碰用户 ~/.claude 等配置/认证目录），供失败时安全回滚。 */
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
    return { backupRoot, packageDir, packageBackupDir, shimPath, shimBackupPath };
  } catch {
    rmSync(backupRoot, { recursive: true, force: true });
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

// 升级时重新判定安装渠道，命令及参数只从本地固定清单产生，不接受客户端命令或远端版本作为参数。
export async function upgradeHarness(
  h: HarnessInfo,
  signal: AbortSignal,
  reprobe: () => Promise<HarnessInfo>,
  options: {
    onDiagnostic?: (record: Omit<HarnessUpdateDiagnosticRecord, 'diagnosticId' | 'recordedAt'>) => void;
  } = {},
) {
  const [info] = await checkHarnessUpdates([h], signal);
  const plan = info && detectHarnessUpgradePlan(h, info.packageName);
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
  if (!info?.canUpgrade || !plan || !info.latestVersion || !h.executablePath) {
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
  let backup: NpmBackupSnapshot | null = null;
  let postinstallRan = false;
  if (plan.method === 'npm') {
    const prefix = await runProcess(executable, ['prefix', '-g'], homedir(), signal, 10_000,
      agentCliEnvironment(process.env));
    const root = prefix.stdout.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).at(-1) ?? '';
    const expected = join(root, process.platform === 'win32' ? '' : 'lib', 'node_modules', info.packageName!);
    const binName = h.command || (h.id === 'claude-code' ? 'claude' : h.id);
    let matches = false;
    if (process.platform === 'win32') {
      matches = h.executablePath.toLowerCase() === join(root, binName + '.cmd').toLowerCase();
    } else {
      matches = h.executablePath.startsWith(expected + sep);
      if (!matches && root) {
        try {
          const realExecutable = realpathSync.native(h.executablePath);
          const realExpected = realpathSync.native(expected);
          matches = realExecutable.startsWith(realExpected + sep);
        } catch {
          matches = false;
        }
      }
    }
    if (prefix.exitCode !== 0 || !root || !matches) {
      const hint = plan.npmPrefix && root && plan.npmPrefix !== root
        ? `（当前运行实例位于 ${plan.npmPrefix}，而 npm 默认全局目录为 ${root}；如需更新原实例可执行：npm install -g --prefix "${plan.npmPrefix}" ${info.packageName}@latest）`
        : '';
      const message = `当前 npm 全局目录与 Agent 安装位置不一致，请使用原安装渠道${hint}`;
      recordDiag({ succeeded: false, failureStage: 'prefix_mismatch', npmPrefix: plan.npmPrefix ?? root, errorSummary: message });
      throw new ApiError(40001, message);
    }
    npmRoot = root;
    backup = backupNpmInstallation(npmRoot, info.packageName!, h.executablePath);
  }
  // 供应链安全：默认严格保留 --ignore-scripts；仅对官方白名单包执行最小范围后续步骤。
  const usesFullScriptsWhitelist = plan.method === 'npm' && Boolean(info.packageName && npmFullScriptsWhitelist.has(info.packageName));
  const execArgs = plan.method === 'npm'
    ? (usesFullScriptsWhitelist ? [...args] : [...args, '--ignore-scripts'])
    : args;
  let result;
  try {
    result = await runProcess(executable, execArgs, homedir(), signal, 5 * 60_000,
      agentCliEnvironment(process.env), { outputPolicy: 'head_tail' });
  } catch (error) {
    signal.throwIfAborted();
    const rolledBack = restoreNpmBackup(backup);
    cleanupNpmBackup(backup);
    const failure = classifyCliLaunchFailure({ error }) ?? {
      kind: 'unknown' as const, detail: error instanceof Error ? error.message : String(error),
    };
    const message = '升级失败：' + cliLaunchFailureDescription(failure) + (rolledBack ? '（已安全恢复原可用版本）' : '');
    recordDiag({ succeeded: false, failureStage: 'execute_upgrade', rolledBack, errorSummary: message });
    throw new ApiError(50001, message);
  }
  const output = (result.combinedOutput || result.stdout || result.stderr).trim().slice(-800);
  if (result.timedOut || result.exitCode !== 0) {
    const rolledBack = restoreNpmBackup(backup);
    cleanupNpmBackup(backup);
    const failure = result.timedOut ? null : classifyCliLaunchFailure(result);
    const message = result.timedOut
      ? '升级超时，请重新检查版本' + (rolledBack ? '（已安全恢复原可用版本）' : '')
      : failure && failure.kind !== 'unknown'
        ? '升级失败：' + cliLaunchFailureDescription(failure) + (rolledBack ? '（已安全恢复原可用版本）' : '')
        : '升级失败：' + (output || result.exitCode) + (rolledBack ? '（已安全恢复原可用版本）' : '');
    recordDiag({
      succeeded: false,
      failureStage: result.timedOut ? 'upgrade_timeout' : 'upgrade_exit_nonzero',
      rolledBack,
      errorSummary: message,
    });
    throw new ApiError(50001, message);
  }
  if (plan.method === 'npm') {
    const prefix = await runProcess(executable, ['prefix', '-g'], homedir(), signal, 10_000,
      agentCliEnvironment(process.env));
    npmRoot = prefix.exitCode === 0
      ? prefix.stdout.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).at(-1) ?? npmRoot
      : npmRoot;
    // 官方 @anthropic-ai/claude-code：在严格核验包来源与脚本边界后，仅执行其 install.cjs 完成原生二进制就位。
    if (npmRoot && info.packageName && officialPostinstallPackages.has(info.packageName)) {
      const modulesBase = process.platform === 'win32' ? join(npmRoot, 'node_modules') : join(npmRoot, 'lib', 'node_modules');
      const pkgDir = join(modulesBase, ...info.packageName.split('/'));
      const postinstall = await runOfficialClaudePostinstall(pkgDir, signal);
      postinstallRan = postinstall.ran;
      if (postinstall.reason) {
        const rolledBack = restoreNpmBackup(backup);
        cleanupNpmBackup(backup);
        const message = '升级后 Claude Code 原生二进制准备失败：' + postinstall.reason +
          (rolledBack ? '（已安全恢复原可用版本）' : '');
        recordDiag({
          succeeded: false,
          failureStage: 'postinstall',
          postinstallRan,
          rolledBack,
          errorSummary: message,
        });
        throw new ApiError(50001, message);
      }
    }
  }
  // 清理历史启动失败缓存，避免刚修复的入口被旧失败记录拦截。
  forgetCliLaunchFailure(h.executablePath);
  let harness: HarnessInfo;
  try {
    harness = await reprobe();
  } catch (error) {
    signal.throwIfAborted();
    const rolledBack = restoreNpmBackup(backup);
    cleanupNpmBackup(backup);
    const detail = error instanceof Error ? error.message : String(error);
    const message = '升级命令已完成，但升级后启动检查失败：' + detail + (rolledBack ? '（已安全恢复原可用版本）' : '');
    recordDiag({ succeeded: false, failureStage: 'reprobe', postinstallRan, rolledBack, errorSummary: message });
    throw new ApiError(50001, message);
  }
  const sameChannel = Boolean(harness.executablePath) &&
    sameUpgradeChannel(h.executablePath, harness.executablePath!, plan, info.packageName, npmRoot);
  const healthyFallback = harness.available && Boolean(harness.executablePath) &&
    !sameChannel && harness.executablePath !== h.executablePath;
  const fallbackNote = healthyFallback
    ? `原渠道升级未生效，但另一入口仍可用：${harness.executablePath}` +
      (harness.version ? `（${harness.version}）` : '')
    : '';
  // 当升级后实际命中了不同渠道入口时，优先给出“原渠道升级未生效”说明；
  // 只有确认仍处于同一渠道或原渠道可用性核验需要时，才对原渠道产物执行硬二进制校验。
  if (harness.available !== false && !sameChannel) {
    const rolledBack = restoreNpmBackup(backup);
    cleanupNpmBackup(backup);
    const message = (fallbackNote || '升级后运行了另一份安装入口，无法确认原渠道升级成功') +
      (rolledBack ? '（已安全恢复原可用版本）' : '');
    recordDiag({
      succeeded: false,
      failureStage: 'channel_mismatch',
      postinstallRan,
      rolledBack,
      errorSummary: message,
    });
    throw new ApiError(50001, message);
  }
  // 硬校验升级后的二进制格式、占位文本与平台架构（杜绝 1078 字节占位文件/ENOEXEC 被误判成功）。
  const verifyTarget = harness.executablePath || h.executablePath;
  const binaryCheck = verifyExecutableBinary(verifyTarget, { packageName: info.packageName });
  if (!binaryCheck.valid) {
    const rolledBack = restoreNpmBackup(backup);
    cleanupNpmBackup(backup);
    const message = '升级后二进制校验失败：' + (binaryCheck.reason || '可执行文件格式无效') +
      (rolledBack ? '（已安全恢复原可用版本）' : '');
    recordDiag({
      succeeded: false,
      failureStage: 'binary_verify',
      binaryValid: false,
      binaryFormat: binaryCheck.format,
      postinstallRan,
      rolledBack,
      errorSummary: message,
    });
    throw new ApiError(50001, message);
  }
  if (harness.available === false) {
    const rolledBack = restoreNpmBackup(backup);
    cleanupNpmBackup(backup);
    const message = '升级后启动检查失败（原渠道）：' +
      (harness.reason || '升级后的入口无法启动') +
      (healthyFallback ? `。${fallbackNote}` : '') +
      (rolledBack ? '（已安全恢复原可用版本）' : '');
    recordDiag({
      succeeded: false,
      failureStage: 'availability_verify',
      binaryValid: binaryCheck.valid,
      binaryFormat: binaryCheck.format,
      postinstallRan,
      rolledBack,
      errorSummary: message,
    });
    throw new ApiError(50001, message);
  }
  const version = cliVersion(harness.version);
  if (!version || compareVersions(version, info.latestVersion) < 0) {
    const rolledBack = restoreNpmBackup(backup);
    cleanupNpmBackup(backup);
    const message = '升级后原渠道仍未检测到目标版本 ' + info.latestVersion +
      (harness.version ? '（实际启动版本 ' + harness.version + '）' : '') +
      '，入口为 ' + (harness.executablePath || h.executablePath) +
      (healthyFallback ? `；${fallbackNote}` : '') +
      (rolledBack ? '（已安全恢复原可用版本）' : '');
    recordDiag({
      succeeded: false,
      failureStage: 'version_verify',
      actualVersion: version,
      binaryValid: binaryCheck.valid,
      binaryFormat: binaryCheck.format,
      postinstallRan,
      rolledBack,
      errorSummary: message,
    });
    throw new ApiError(50001, message);
  }
  cleanupNpmBackup(backup);
  recordDiag({
    succeeded: true,
    actualVersion: version,
    binaryValid: binaryCheck.valid,
    binaryFormat: binaryCheck.format,
    postinstallRan,
    rolledBack: false,
  });
  const installed: HarnessInstallResult = { installed: true, command: plan.command, output, executablePath: harness.executablePath };
  return {
    result: installed,
    harness,
    configuredExecutablePath: stableUpgradeExecutablePath(harness, plan),
  };
}
