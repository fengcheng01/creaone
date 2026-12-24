import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { agentCliEnvironment, cliCandidateEntries, resolveCliExecutable, runProcess } from '../../platform/process.ts';
import type { HarnessInfo, HarnessUpgradeInfo, HarnessInstallResult } from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import { classifyCliLaunchFailure, cliLaunchFailureDescription } from './cli-launch.ts';
import { cliVersion } from './cli-version.ts';
import { agentPackage } from './install.ts';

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
  method: 'npm' | 'brew' | 'native';
  command: string;
  url?: string;
  formula?: string;
  formulaType?: 'formula' | 'cask';
}

export function detectHarnessUpgradePlan(
  h: Pick<HarnessInfo, 'id' | 'executablePath'>,
  packageName: string | null,
): HarnessUpgradePlan | null {
  const path = h.executablePath;
  if (!path || h.id.startsWith('acp-')) return null;
  const normalized = path.replaceAll('\\', '/');
  if (packageName && (normalized.includes('/node_modules/' + packageName + '/') ||
    (process.platform === 'win32' && /\.cmd$/iu.test(path)))) {
    return { method: 'npm', command: 'npm install -g ' + packageName + '@latest' };
  }
  if (/\/(?:Cellar|Caskroom)\//u.test(normalized)) {
    const formula = new Map([['claude-code', 'claude-code'], ['opencode', 'opencode'], ['codex', 'codex']]).get(h.id);
    if (!formula || !normalized.includes('/' + formula + '/')) return null;
    const type = normalized.includes('/Caskroom/') ? 'cask' : 'formula';
    return { method: 'brew', command: 'brew upgrade --' + type + ' ' + formula,
      url: 'https://formulae.brew.sh/api/' + type + '/' + formula + '.json', formula, formulaType: type };
  }
  if (h.id === 'antigravity') return { method: 'native', command: 'agy update' };
  if (h.id === 'qoder') return { method: 'native', command: 'qoder update' };
  if (h.id === 'qoder-cn') return { method: 'native', command: 'qodercn update' };
  if (h.id === 'claude-code') return { method: 'native', command: 'claude update' };
  if (h.id === 'opencode') return { method: 'native', command: 'opencode upgrade' };
  return null;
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
    const plan = detectHarnessUpgradePlan(h, packageName);
    const base = { id: h.id, name: h.name, currentVersion, packageName, hasUpdate: false, canUpgrade: false,
      latestVersion: null, upgradeCommand: null };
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
      return { ...base, latestVersion, status, hasUpdate, canUpgrade: hasUpdate && !!plan,
        upgradeCommand: plan?.command ?? null,
        note: !latestVersion ? '无法获取最新版本，请稍后重试' : hasUpdate && !plan ? '请通过原安装渠道升级' : undefined };
    }));
  }
  return Promise.all(results);
}

// 升级时重新判定安装渠道，命令及参数只从本地固定清单产生，不接受客户端命令或远端版本作为参数。
export async function upgradeHarness(h: HarnessInfo, signal: AbortSignal, reprobe: () => Promise<HarnessInfo>) {
  const [info] = await checkHarnessUpdates([h], signal);
  const plan = info && detectHarnessUpgradePlan(h, info.packageName);
  if (!info?.canUpgrade || !plan || !info.latestVersion || !h.executablePath) {
    throw new ApiError(40001, info?.note || '当前没有可一键升级的版本，请重新检查');
  }
  const [bin, ...args] = plan.command.split(' ');
  const executable = plan.method === 'native' ? h.executablePath : resolveCliExecutable(bin);
  if (!executable) throw new ApiError(40001, '未找到 ' + bin + '，请检查原安装渠道');
  let npmRoot: string | null = null;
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
    if (prefix.exitCode !== 0 || !root || !matches) throw new ApiError(40001, '当前 npm 全局目录与 Agent 安装位置不一致，请使用原安装渠道');
    npmRoot = root;
  }
  const execArgs = plan.method === 'npm' ? [...args, '--ignore-scripts'] : args;
  let result;
  try {
    result = await runProcess(executable, execArgs, homedir(), signal, 5 * 60_000,
      agentCliEnvironment(process.env), { outputPolicy: 'head_tail' });
  } catch (error) {
    signal.throwIfAborted();
    const failure = classifyCliLaunchFailure({ error }) ?? {
      kind: 'unknown' as const, detail: error instanceof Error ? error.message : String(error),
    };
    throw new ApiError(50001, '升级失败：' + cliLaunchFailureDescription(failure));
  }
  const output = (result.combinedOutput || result.stdout || result.stderr).trim().slice(-800);
  if (result.timedOut) throw new ApiError(50001, '升级超时，请重新检查版本');
  if (result.exitCode !== 0) {
    const failure = classifyCliLaunchFailure(result);
    if (failure && failure.kind !== 'unknown') {
      throw new ApiError(50001, '升级失败：' + cliLaunchFailureDescription(failure));
    }
    throw new ApiError(50001, '升级失败：' + (output || result.exitCode));
  }
  if (plan.method === 'npm') {
    const prefix = await runProcess(executable, ['prefix', '-g'], homedir(), signal, 10_000,
      agentCliEnvironment(process.env));
    npmRoot = prefix.exitCode === 0
      ? prefix.stdout.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).at(-1) ?? npmRoot
      : npmRoot;
  }
  let harness: HarnessInfo;
  try {
    harness = await reprobe();
  } catch (error) {
    signal.throwIfAborted();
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
  if (harness.available === false) {
    throw new ApiError(50001, '升级后启动检查失败（原渠道）：' +
      (harness.reason || '升级后的入口无法启动') +
      (healthyFallback ? `。${fallbackNote}` : ''));
  }
  if (!sameChannel) {
    throw new ApiError(50001, fallbackNote || '升级后运行了另一份安装入口，无法确认原渠道升级成功');
  }
  const version = cliVersion(harness.version);
  if (!version || compareVersions(version, info.latestVersion) < 0) {
    throw new ApiError(50001,
      '升级后原渠道仍未检测到目标版本 ' + info.latestVersion +
      (harness.version ? '（实际启动版本 ' + harness.version + '）' : '') +
      '，入口为 ' + (harness.executablePath || h.executablePath) +
      (healthyFallback ? `；${fallbackNote}` : ''));
  }
  const installed: HarnessInstallResult = { installed: true, command: plan.command, output, executablePath: harness.executablePath };
  return {
    result: installed,
    harness,
    configuredExecutablePath: stableUpgradeExecutablePath(harness, plan),
  };
}
