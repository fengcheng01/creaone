import { accessSync, constants, cpSync, existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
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
  inspectHarnessInstallation, materializeOfficialClaudeNativeBinary, verifyExecutableBinary,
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
        return verified.toLowerCase().startsWith(root.toLowerCase() + '/') &&
          !verified.slice(root.length + 1).includes('/');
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
    const packageName = agentPackage(id);
    if (!packageName && id !== 'antigravity' && id !== 'zcode') continue;
    const currentVersion = cliVersion(h.version);
    const inspected = inspectHarnessInstallation(h, packageName);
    const plan = detectHarnessUpgradePlan(h, packageName);
    const channel: HarnessInstallChannel = inspected?.channel ?? 'unknown';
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
          const url = plan.url ?? releaseUrl(packageName);
          if (!sources.has(url)) sources.set(url, fetchLatestVersion(url, signal).catch(() => null));
          const repairCommand = plan.method === 'npm' && packageName && plan.npmPrefix
            ? formatTargetedNpmCommand(packageName, plan.npmPrefix)
            : plan.command;
          results.push(sources.get(url)!.then((latestVersion): HarnessUpgradeInfo => {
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
    const url = plan?.url ?? releaseUrl(packageName);
    if (!sources.has(url)) sources.set(url, fetchLatestVersion(url, signal).catch(() => null));
    results.push(sources.get(url)!.then((latestVersion): HarnessUpgradeInfo => {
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
  let postinstallRan = false;
  const existingHealthy = !isRepair && verifyExecutableBinary(h.executablePath, { packageName: info.packageName }).valid;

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
    let result;
    try {
      result = await runProcess(executable, execArgs, homedir(), signal, 5 * 60_000,
        agentCliEnvironment(process.env), { outputPolicy: 'head_tail' });
    } catch (error) {
      if (signal.aborted) {
        failureStage = 'cancelled';
        throw error;
      }
      const failure = classifyCliLaunchFailure({ error }) ?? {
        kind: 'unknown' as const, detail: error instanceof Error ? error.message : String(error),
      };
      throw new ApiError(50001, '升级失败：' + cliLaunchFailureDescription(failure));
    }
    const output = (result.combinedOutput || result.stdout || result.stderr).trim().slice(-800);
    if (signal.aborted) {
      failureStage = 'cancelled';
      throw signal.reason ?? new Error('升级已取消');
    }
    if (result.timedOut || result.exitCode !== 0) {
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
    const binaryCheck = verifyExecutableBinary(verifyTarget, { packageName: info.packageName });
    if (!binaryCheck.valid) {
      throw new ApiError(50001, '升级后二进制校验失败：' + (binaryCheck.reason || '可执行文件格式无效'));
    }

    if (harness.available === false) {
      failureStage = 'availability_verify';
      throw new ApiError(50001, '升级后启动检查失败（原渠道）：' +
        (harness.reason || '升级后的入口无法启动') +
        (healthyFallback ? `。${fallbackNote}` : ''));
    }

    const version = cliVersion(harness.version);
    if (!version || (info.latestVersion && compareVersions(version, info.latestVersion) < 0)) {
      failureStage = 'version_verify';
      throw new ApiError(50001,
        (info.latestVersion ? '升级后原渠道仍未检测到目标版本 ' + info.latestVersion : '修复后仍无法读取有效版本') +
        (harness.version ? '（实际启动版本 ' + harness.version + '）' : '') +
        '，入口为 ' + (harness.executablePath || h.executablePath) +
        (healthyFallback ? `；${fallbackNote}` : ''));
    }

    cleanupNpmBackup(backup);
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
    const rollback = await rollbackAndVerifyBackup(backup, h.executablePath, info.packageName, existingHealthy);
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
