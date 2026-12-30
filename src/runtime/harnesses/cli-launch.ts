import { statSync } from 'node:fs';

export type CliLaunchFailureKind = 'security' | 'permission' | 'environment' | 'timeout' | 'unknown';

export interface CliLaunchFailure {
  kind: CliLaunchFailureKind;
  detail: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
}

export interface CliLaunchObservation {
  stdout?: string;
  stderr?: string;
  combinedOutput?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
  error?: unknown;
}

interface CachedCliFailure {
  identity: string;
  failure: CliLaunchFailure;
  attempts: number;
  nextRetryAt: number;
}

const failedExecutables = new Map<string, CachedCliFailure>();
const retryBaseMs = 60_000;
const retryMaxMs = 6 * 60 * 60_000;

function executableIdentity(path: string) {
  try {
    const info = statSync(path);
    return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
  } catch {
    return 'missing';
  }
}

function retryDelay(failure: CliLaunchFailure, attempts: number) {
  if (failure.kind === 'security') return Number.POSITIVE_INFINITY;
  return Math.min(retryMaxMs, retryBaseMs * 5 ** Math.max(0, attempts - 1));
}

export function cachedCliLaunchFailure(path: string, now = Date.now()): CliLaunchFailure | null {
  const cached = failedExecutables.get(path);
  if (!cached) return null;
  if (cached.identity !== executableIdentity(path)) {
    failedExecutables.delete(path);
    return null;
  }
  // 到期只允许再次尝试，保留同一文件指纹的尝试次数，供下一次失败继续退避。
  if (now >= cached.nextRetryAt) return null;
  return cached.failure;
}

export function rememberCliLaunchFailure(
  path: string,
  failure: CliLaunchFailure,
  now = Date.now(),
): CachedCliFailure {
  const identity = executableIdentity(path);
  const previous = failedExecutables.get(path);
  const attempts = previous?.identity === identity ? previous.attempts + 1 : 1;
  const cached = {
    identity,
    failure,
    attempts,
    nextRetryAt: now + retryDelay(failure, attempts),
  };
  failedExecutables.set(path, cached);
  return cached;
}

export function forgetCliLaunchFailure(path: string) {
  failedExecutables.delete(path);
}

export function clearCliLaunchFailureCache(pathPrefix?: string) {
  if (pathPrefix === undefined) {
    failedExecutables.clear();
    return;
  }
  for (const path of failedExecutables.keys()) {
    if (path === pathPrefix || path.startsWith(pathPrefix)) failedExecutables.delete(path);
  }
}

export function cliLaunchFailureCacheSnapshot() {
  return [...failedExecutables].map(([path, entry]) => ({ path, ...entry, failure: { ...entry.failure } }));
}

const securityPattern =
  /\bgatekeeper\b|not opened because it is from an unidentified developer|developer cannot be verified|could not verify .*free of malware|app(?:lication)? is damaged|code signature|invalid signature|not notarized|com\.apple\.quarantine|quarantine attribute|killed:\s*9|安全机制|系统安全拦截|无法验证开发者/iu;
const permissionPattern =
  /\b(?:EACCES|EPERM)\b|permission denied|operation not permitted|not executable|access denied|权限不足|没有(?:执行)?权限|无权限/iu;
const environmentPattern =
  /\b(?:ENOENT|ENOEXEC|ERR_DLOPEN_FAILED|NODE_MODULE_VERSION)\b|bad interpreter|no such file or directory|exec format error|cannot execute binary file|bad cpu type|incompatible architecture|dyld:|library not loaded|shared librar(?:y|ies)|command not found|env: [^\r\n]*not found|cannot find module|requires node|node(?:\.js)? [^\r\n]*not found|native binding|failed to load native|dll not found|0xc0000135|0xc000007b|vcruntime\d*|ucrtbase|libstdc\+\+|was compiled against a different|\bnapi\b/iu;
const windowsNativeExitCodes = new Set([3221225781, -1073741515, 3221225595, -1073741701]);

function diagnosticText(input: CliLaunchObservation) {
  const error = input.error && typeof input.error === 'object'
    ? String((input.error as { message?: unknown }).message ?? input.error) : String(input.error ?? '');
  return (input.combinedOutput || [input.stdout, input.stderr, error].filter(Boolean).join('\n')).trim();
}

function conciseDetail(text: string) {
  const line = text.split(/\r?\n/u).map(value => value.trim()).filter(Boolean).at(-1) ?? '';
  return line.length > 180 ? line.slice(0, 180) + '…' : line;
}

function errorCode(error: unknown) {
  return error && typeof error === 'object'
    ? String((error as NodeJS.ErrnoException).code ?? '') : '';
}

export function classifyCliLaunchFailure(
  input: CliLaunchObservation,
  platform: NodeJS.Platform = process.platform,
): CliLaunchFailure | null {
  const text = diagnosticText(input);
  const detail = conciseDetail(text);
  const code = errorCode(input.error);
  if (!input.timedOut && input.exitCode === 0 && !input.signal && !input.error) return null;
  if (/claude native binary not installed|claude code's install script didn't run/iu.test(text)) {
    return {
      kind: 'environment',
      detail: 'Claude Code 原生二进制未就绪（postinstall 未完成），请按原渠道完成安装脚本或升级修复',
      exitCode: input.exitCode,
      signal: input.signal,
    };
  }
  if (securityPattern.test(text)) {
    return { kind: 'security', detail, exitCode: input.exitCode, signal: input.signal };
  }
  if (input.timedOut) {
    return { kind: 'timeout', detail, exitCode: input.exitCode, signal: input.signal };
  }
  if (input.signal === 'SIGKILL' && platform === 'darwin') {
    return { kind: 'security', detail, exitCode: input.exitCode, signal: input.signal };
  }
  if (permissionPattern.test(text) || code === 'EACCES' || code === 'EPERM') {
    return { kind: 'permission', detail, exitCode: input.exitCode, signal: input.signal };
  }
  if (environmentPattern.test(text) || ['ENOENT', 'ENOEXEC', 'ENOTDIR'].includes(code) ||
      input.signal === 'SIGILL' || input.exitCode === 127 || input.exitCode === 126 ||
      (typeof input.exitCode === 'number' && windowsNativeExitCodes.has(input.exitCode))) {
    return { kind: 'environment', detail, exitCode: input.exitCode, signal: input.signal };
  }
  return {
    kind: 'unknown', detail,
    exitCode: input.exitCode, signal: input.signal,
  };
}

export function cliLaunchFailureDescription(failure: CliLaunchFailure) {
  const detail = failure.detail ? `（${failure.detail}）` : '';
  if (failure.kind === 'security') {
    return `被系统安全机制拦截。请确认程序来源并遵循系统提示处理；CreaOne 不会自动绕过安全检查${detail}`;
  }
  if (failure.kind === 'permission') {
    return `当前账户或文件权限不足。请检查可执行权限及所在目录的访问授权${detail}`;
  }
  if (failure.kind === 'environment') {
    return `运行环境或原生依赖加载失败（如脚本解释器、动态链接库/DLL 缺失、原生绑定不兼容或程序架构不匹配，通常属于环境问题）。请按该 Agent 的官方要求修复运行环境${detail}`;
  }
  if (failure.kind === 'timeout') {
    return `启动检查超时。可能是首次启动、正在下载组件、机器繁忙或程序卡住，请稍后重试${detail}`;
  }
  const termination = failure.signal
    ? `信号 ${failure.signal}`
    : failure.exitCode !== undefined && failure.exitCode !== null ? `退出码 ${failure.exitCode}` : '';
  return `进程异常退出${termination ? '（' + termination + '）' : ''}。请检查安装是否完整或重新安装${detail}`;
}

export function cliLaunchFailureReason(failure: CliLaunchFailure, prefix = '已找到可执行文件但无法启动') {
  return `${prefix}：${cliLaunchFailureDescription(failure)}`;
}
