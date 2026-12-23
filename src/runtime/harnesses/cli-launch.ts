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

const securityPattern =
  /\bgatekeeper\b|not opened because it is from an unidentified developer|developer cannot be verified|could not verify .*free of malware|app(?:lication)? is damaged|code signature|invalid signature|not notarized|com\.apple\.quarantine|quarantine attribute|killed:\s*9|安全机制|系统安全拦截|无法验证开发者/iu;
const permissionPattern =
  /\b(?:EACCES|EPERM)\b|permission denied|operation not permitted|not executable|access denied|权限不足|没有(?:执行)?权限|无权限/iu;
const environmentPattern =
  /\b(?:ENOENT|ENOEXEC)\b|bad interpreter|no such file or directory|exec format error|cannot execute binary file|bad cpu type|incompatible architecture|dyld:|library not loaded|shared librar(?:y|ies)|command not found|env: [^\r\n]*not found|cannot find module|requires node|node(?:\.js)? [^\r\n]*not found/iu;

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
      input.signal === 'SIGILL' || input.exitCode === 127 || input.exitCode === 126) {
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
    return `运行环境不完整，可能是脚本解释器、依赖库缺失或程序架构不兼容。请按该 Agent 的官方要求修复运行环境${detail}`;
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
