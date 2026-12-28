/**
 * 外部 Agent 引擎「一键安装」：对已知引擎执行固定的 npm 全局安装命令。
 * 仅运行内置白名单命令，不接受任何用户拼接参数；安装完成后由调用方重新探测。
 */
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import {
  agentCliEnvironment, refreshAgentCliEnvironment, rememberAgentNpmPrefix, resolveCliExecutable, runProcess,
} from '../../platform/process.ts';
import type { HarnessInstallResult } from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import { cliVersion } from './cli-version.ts';
import { materializeOfficialClaudeNativeBinary, verifyExecutableBinary } from './install-channel.ts';

type InstallSpec = { packages: string[]; bin: string; label: string; ignoreScripts?: boolean };

function isWindowsAbsolutePath(value: string) {
  return win32.isAbsolute(value) && /^(?:[a-z]:[\\/]|\\\\)/iu.test(value);
}

/** 各引擎对应的 npm 包与可执行名（与前端可安装清单保持一致） */
const installSpecs: Record<string, InstallSpec> = {
  'claude-code': { packages: ['@anthropic-ai/claude-code'], bin: 'claude', label: 'Claude Code' },
  codex: { packages: ['@openai/codex'], bin: 'codex', label: 'Codex' },
  pi: { packages: ['@earendil-works/pi-coding-agent'], bin: 'pi', label: 'Pi Agent' },
  'deepseek-harness': { packages: ['@deepseek-ai/dsh'], bin: 'dsh', label: 'DeepSeek Harness' },
  opencode: { packages: ['opencode-ai'], bin: 'opencode', label: 'OpenCode' },
  'mimo-code': { packages: ['@mimo-ai/cli'], bin: 'mimo', label: 'MiMo Code' },
  'gemini-cli': { packages: ['@google/gemini-cli'], bin: 'gemini', label: 'Gemini CLI' },
  // Qoder 官方推荐安装脚本，npm 包保留为兼容安装渠道，提供 qoder / qodercli 两个入口。
  qoder: { packages: ['@qoder-ai/qodercli'], bin: 'qoder', label: 'Qoder CLI', ignoreScripts: false },
  'qoder-cn': { packages: ['@qodercn-ai/qoderclicn'], bin: 'qodercn', label: 'Qoder CN CLI', ignoreScripts: false },
  // ZCode 通过 ACP 桥接接入：acp-extension-zcode 提供 acp-extension-zcode / zcode-acp 等 bin。
  // 该桥接会调用本机已安装并登录的 ZCode CLI（或经 ZCODE_BIN 指定）。
  zcode: { packages: ['acp-extension-zcode'], bin: 'acp-extension-zcode', label: 'ZCode ACP 桥接' },
};

export function isInstallableHarness(id: string): boolean {
  return Object.hasOwn(installSpecs, id);
}

export function agentPackage(id: string) {
  // ZCode 安装项是 ACP 桥接，不能当作 CLI 的发布源。
  return id !== 'zcode' && isInstallableHarness(id) ? installSpecs[id].packages[0] : null;
}

/** npm 全局 bin 的固定候选；Windows 不接受 bin 目录或 PATH，防止命中另一个同名旧入口。 */
export function npmGlobalExecutableCandidates(
  prefix: string,
  bin: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const root = prefix.trim().replace(/^"(.*)"$/u, '$1');
  if (!root) return [];
  if (platform === 'win32') {
    return isWindowsAbsolutePath(root) ? [win32.join(root, bin.toLowerCase().endsWith('.cmd') ? bin : bin + '.cmd')] : [];
  }
  return posix.isAbsolute(root) ? [posix.join(root, 'bin', bin)] : [];
}

/** 只读取实际前缀，不接受 npm 警告或相对路径冒充安装目录。 */
export function parseNpmGlobalPrefix(stdout: string, platform: NodeJS.Platform = process.platform): string | null {
  for (const raw of stdout.split(/\r?\n/u).reverse()) {
    const candidate = raw.trim().replace(/^"(.*)"$/u, '$1');
    if (!candidate) continue;
    if (platform === 'win32' ? isWindowsAbsolutePath(candidate) : posix.isAbsolute(candidate)) return candidate;
  }
  return null;
}

function commandOutput(stdout: string, stderr: string, fallback: string) {
  return (stdout.trim() || stderr.trim() || fallback).slice(-800);
}

/** MiMo 的 npm 包首次运行才下载真实程序，必须与 12 秒 ACP 握手分离并允许取消。 */
const MIMO_FIRST_RUN_TIMEOUT_MS = 120_000;

async function validateMimoFirstRun(executablePath: string, signal: AbortSignal, timeoutMs: number) {
  const result = await runProcess(executablePath, ['--version'], homedir(), signal, timeoutMs,
    agentCliEnvironment(process.env),
    { outputPolicy: 'head_tail' });
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  const detail = output.slice(-800);
  if (result.timedOut) {
    throw new ApiError(50001,
      `MiMo Code 首次下载超时：${Math.max(1, Math.round(timeoutMs / 1000))} 秒内没有完成。请检查网络后重试安装`);
  }
  if (result.exitCode !== 0 || !cliVersion(output)) {
    throw new ApiError(50001,
      `MiMo Code 首次下载失败：${detail || `版本检查退出码 ${result.exitCode}`}。请检查网络后重试安装`);
  }
  return output;
}

const npmOfficialRegistry = 'https://registry.npmjs.org';
const npmMirrorRegistry = 'https://registry.npmmirror.com';
const npmNetworkFailurePattern =
  /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ESOCKETTIMEDOUT|ETIMEOUT)\b|network request to .* failed|socket hang up/iu;

function npmOutput(result: { stdout: string; stderr: string; combinedOutput?: string }) {
  return (result.combinedOutput || [result.stdout, result.stderr].filter(Boolean).join('\n')).trim();
}

function isNpmNetworkFailure(output: string) {
  return npmNetworkFailurePattern.test(output);
}

function normaliseNpmRegistry(value: string) {
  const trimmed = value.trim().replace(/^"(.*)"$/u, '$1').replace(/\/+$/u, '');
  return /^https?:\/\//iu.test(trimmed) ? trimmed : '';
}

function npmFallbackRegistry(configured: string) {
  const current = normaliseNpmRegistry(configured);
  let host = '';
  try {
    host = current ? new URL(current).hostname.toLowerCase() : '';
  } catch {
    host = '';
  }
  return host === 'registry.npmjs.org' ? npmMirrorRegistry : npmOfficialRegistry;
}

async function configuredNpmRegistry(npm: string, signal: AbortSignal, env: NodeJS.ProcessEnv) {
  const result = await runProcess(npm, ['config', 'get', 'registry'], homedir(), signal, 10_000, env);
  if (result.timedOut || result.exitCode !== 0) return '';
  for (const line of npmOutput(result).split(/\r?\n/u).reverse()) {
    const registry = normaliseNpmRegistry(line);
    if (registry) return registry;
  }
  return '';
}

export async function installHarness(
  id: string,
  signal: AbortSignal,
  options: { mimoFirstRunTimeoutMs?: number } = {},
): Promise<HarnessInstallResult> {
  const spec = installSpecs[id];
  if (!spec) throw new ApiError(40001, '该引擎暂不支持一键安装，请参考官方文档手动安装');
  await refreshAgentCliEnvironment();
  const npm = resolveCliExecutable('npm');
  if (!npm) throw new ApiError(40001, '未找到 npm，请先安装 Node.js / npm 后再试');
  // --force 覆盖历史残留的同名 bin shim（如旧 @brokkai/zcode-acp 遗留导致的 EEXIST）。
  // 默认跳过 postinstall 以规避部分包在 Windows 上不兼容的脚本；需要 postinstall 的白名单包单独启用。
  const scripts = spec.ignoreScripts === false ? [] : ['--ignore-scripts'];
  const env = agentCliEnvironment(process.env);
  const baseArgs = ['install', '-g', '--force', ...scripts, '--no-audit', '--no-fund', ...spec.packages.map(pkg => pkg + '@latest')];
  let args = baseArgs;
  let result = await runProcess(npm, args, homedir(), signal, 5 * 60_000, env, { outputPolicy: 'head_tail' });
  let output = npmOutput(result);
  const attemptedRegistries: string[] = [];
  if (!result.timedOut && result.exitCode !== 0 && isNpmNetworkFailure(output)) {
    const configured = await configuredNpmRegistry(npm, signal, env);
    const reported = /network request to (https?:\/\/[^\s/]+)/iu.exec(output)?.[1] ?? '';
    const currentRegistry = configured || normaliseNpmRegistry(reported);
    if (currentRegistry) attemptedRegistries.push(currentRegistry);
    const fallback = normaliseNpmRegistry(npmFallbackRegistry(currentRegistry));
    args = [...baseArgs, '--registry=' + fallback];
    result = await runProcess(npm, args, homedir(), signal, 5 * 60_000, env, { outputPolicy: 'head_tail' });
    output = npmOutput(result);
    attemptedRegistries.push(fallback);
  }
  const command = 'npm ' + args.join(' ');
  if (result.timedOut || result.exitCode !== 0) {
    const detail = output.slice(-800) || ('npm 退出码 ' + result.exitCode);
    if (!result.timedOut && isNpmNetworkFailure(output)) {
      const code = /\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ESOCKETTIMEDOUT|ETIMEOUT)\b/u.exec(output)?.[1];
      const tried = attemptedRegistries.length ? `（已尝试 ${attemptedRegistries.join('、')}）` : '';
      const reason = code && /ETIMEDOUT|ESOCKETTIMEDOUT|ETIMEOUT/u.test(code) ? '超时' : '失败';
      throw new ApiError(50001,
        `安装失败：访问 npm 源${reason}${code ? '（' + code + '）' : ''}${tried}。请检查网络、代理或 npm registry 配置后重试。\n${detail}`);
    }
    throw new ApiError(50001, (result.timedOut ? '安装超时：' : '安装失败：') + detail);
  }
  // 必须继续使用执行安装的同一个 npm；安装后的 PATH 没有刷新，也不能拿 PATH 中同名旧版本代替。
  const prefixResult = await runProcess(npm, ['prefix', '-g'], homedir(), signal, 10_000,
    agentCliEnvironment(process.env));
  if (prefixResult.timedOut || prefixResult.exitCode !== 0) {
    throw new ApiError(50001, '安装已完成，但无法确认 npm 全局安装目录：' +
      commandOutput(prefixResult.stdout, prefixResult.stderr, `npm prefix 退出码 ${prefixResult.exitCode}`));
  }
  const prefix = parseNpmGlobalPrefix(prefixResult.stdout);
  if (!prefix) {
    throw new ApiError(50001, '安装已完成，但 npm 没有返回有效的全局安装目录：' +
      commandOutput(prefixResult.stdout, prefixResult.stderr, '空输出'));
  }
  rememberAgentNpmPrefix(prefix);
  // Claude Code 官方 npm 安装在严格 --ignore-scripts 后，使用零脚本受控物化完成原生二进制就位。
  if (id === 'claude-code') {
    const modulesBase = process.platform === 'win32' ? win32.join(prefix, 'node_modules') : posix.join(prefix, 'lib', 'node_modules');
    const pkgDir = process.platform === 'win32'
      ? win32.join(modulesBase, '@anthropic-ai', 'claude-code')
      : posix.join(modulesBase, '@anthropic-ai', 'claude-code');
    const materialized = materializeOfficialClaudeNativeBinary(pkgDir);
    if (!materialized.materialized) {
      throw new ApiError(50001, `Claude Code 原生二进制准备失败：${materialized.reason || '未知原因'}`);
    }
  }
  const candidates = npmGlobalExecutableCandidates(prefix, spec.bin);
  const executablePath = candidates.map(candidate => resolveCliExecutable(spec.bin, candidate)).find(Boolean) ?? null;
  if (!executablePath) return { installed: false, command, output: output.slice(-2000), executablePath };
  if (id === 'claude-code') {
    const check = verifyExecutableBinary(executablePath, { packageName: spec.packages[0] });
    if (!check.valid) {
      throw new ApiError(50001, `Claude Code 安装校验失败：${check.reason || '二进制不可用'}`);
    }
  }
  if (id === 'mimo-code') {
    await validateMimoFirstRun(executablePath, signal, options.mimoFirstRunTimeoutMs ?? MIMO_FIRST_RUN_TIMEOUT_MS);
  }
  return { installed: true, command, output: output.slice(-2000), executablePath };
}
