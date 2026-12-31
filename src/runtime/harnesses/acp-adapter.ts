import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { dataHome, expandHostPath, hostPathProtection, realHostPath, within } from '../../platform/paths.ts';
import {
  agentCliEnvironment, agentCliEnvironmentAsync, buildIsolatedAgentEnvironment, removePathWhenReleased, resolveCliExecutable, runProcess, spawnCliProcess,
} from '../../platform/process.ts';
import { VERSION } from '../../shared/contract.ts';
import type {
  AcpHarnessPreset, HarnessInfo, HarnessModelOption, HarnessProbeStatus, HarnessRuntimeConfig, UpdateHarnessConfigInput,
} from '../../shared/contract.ts';
import { ApiError, providerErrorKind } from '../../shared/errors.ts';
import { redactSensitiveText } from '../../shared/redaction.ts';
import { assessShellCommand } from '../../tools/shell-tool.ts';
import { ORCHESTRATOR_MCP_NAME } from '../orchestrator-mcp.ts';
import { PausableTimeout } from '../pausable-timeout.ts';
import { nonNegativeInt } from '../usage-normalize.ts';
import { JsonRpcStdio } from './jsonrpc-stdio.ts';
import { nativeConfigRevision, nativeConfigRevisionAsync } from './native-config.ts';
import {
  OMP_ACP_ARGS, isOmpCommand, ompAuthenticationProblem, ompLaunchPolicy, ompMessages,
  ompUpgradeMessage, ompVersionFromOutput, ompVersionOlderThan,
} from './omp-acp.ts';
import {
  type AcpSharedModelRuntime,
  buildMimoSharedModelEnvironment,
  buildOpenCodeSharedModelEnvironment,
  dshSessionPolicyMatches,
  inspectDshPersistedSessionPolicy,
  isSupportedOpenCodeSharedModelVersion,
  openCodeSharedModelVersionError,
  prepareDeepSeekHarnessNativeRuntime,
  prepareDeepSeekHarnessSharedModelRuntime,
  prepareOmpSharedModelRuntime,
  resolveDshPermissionPolicy,
} from './acp-shared-model.ts';
import { prepareOpenCodeNotificationIsolation } from './opencode-isolation.ts';
import { modelOptions, resolveHarnessExecutableCandidatesAsync } from './registry.ts';
import {
  cachedCliLaunchFailure, classifyCliLaunchFailure, cliLaunchFailureReason, forgetCliLaunchFailure,
  rememberCliLaunchFailure,
  type CliLaunchFailure, type CliLaunchObservation,
} from './cli-launch.ts';
import { cliVersion, zcodeVersion } from './cli-version.ts';
import type { HarnessAdapter, HarnessToolApproval, HarnessTurnCallbacks, HarnessTurnRequest } from './types.ts';
import { externalCapabilities, object, string, turnPrompt } from './types.ts';
import { isSideEffectToolName } from './turn-outcome.ts';

export const QODER_NOTIFICATION_SETTINGS = JSON.stringify({
  disableAllHooks: true,
  hooksConfig: { enabled: false },
});

export const ACP_HARNESS_PRESETS: AcpHarnessPreset[] = [
  { id: 'deepseek-harness', name: 'DeepSeek Harness (ACP)', description: 'DeepSeek 官方编码 Agent Harness（dsh --profile acp）',
    command: 'dsh', args: ['--profile', 'acp'], defaultModel: '' },
  { id: 'opencode', name: 'OpenCode (ACP)', description: 'OpenCode 终端编程 Agent（opencode acp）',
    command: 'opencode', args: ['acp'], defaultModel: '' },
  { id: 'mimo-code', name: 'MiMo Code (ACP)', description: '小米 MiMo Code 编程 Agent（mimo acp）',
    command: 'mimo', args: ['--pure', 'acp'], defaultModel: '' },
  { id: 'antigravity', name: 'Antigravity (ACP)', description: 'Google Antigravity CLI（agy acp）',
    command: 'agy', args: ['acp'], defaultModel: '' },
  { id: 'qoder', name: 'Qoder (ACP)', description: 'Qoder 官方编程 Agent（qoder --acp）',
    command: 'qoder', args: ['--acp', '--settings', QODER_NOTIFICATION_SETTINGS], defaultModel: '' },
  { id: 'qoder-cn', name: 'Qoder CN (ACP)', description: 'Qoder 中国版编程 Agent（qodercn --acp）',
    command: 'qodercn', args: ['--acp', '--settings', QODER_NOTIFICATION_SETTINGS], defaultModel: '' },
  { id: 'zcode', name: 'ZCode (ACP)', description: '智谱 Z.AI ZCode CLI（GLM 模型，经 acp-extension-zcode 桥接为 ACP）',
    command: 'acp-extension-zcode', args: [], defaultModel: '' },
  { id: 'gemini-cli', name: 'Gemini CLI (ACP)', description: 'Google Gemini CLI（通过 ACP 协议接入）',
    command: 'gemini', args: ['--experimental-acp', '--extensions', 'none'], defaultModel: '' },
  // 可选外部引擎：只出现在「添加 ACP 引擎」的预设里，不进默认模板，也不随安装器分发。
  // 受限参数下没有直接落盘的工具，写入全部经 bash 逐次请求 CreaOne 审批（依据见 omp-acp.ts）。
  { id: 'omp', name: 'Oh My Pi', description: 'Oh My Pi 编程 Agent（默认原生 RPC，可兼容 ACP；写入只经命令审批，暂不承担写入型 Worker）',
    command: 'omp', args: [...OMP_ACP_ARGS], defaultModel: '' },
  { id: 'custom', name: '自定义本地 ACP Agent', description: '使用本机命令启动支持 ACP 的 Agent',
    command: '', args: [], defaultModel: '' },
];

type AcpConfig = Pick<Required<UpdateHarnessConfigInput>, 'name' | 'command' | 'args'> & {
  id: string; presetId?: string; envKeys?: string[]; readEnv?: () => Record<string, string>;
  initializeTimeoutMs?: number;
  /** 共享模型模式下持久化会话目录（仅存放会话历史，不写入密钥或票据）。 */
  sharedStateDir?: string;
};
type ProcessFactory = (executable: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;
type RpcHandlers = ConstructorParameters<typeof JsonRpcStdio>[1];
type ToolCall = { data: Record<string, unknown>; started: number; finished?: boolean };

const protocolVersion = 1;
const initializeTimeout = 12_000;
const probeSessionTimeout = 45_000;
// 部分 ACP 引擎（如 ZCode 桥接）首次 session/new 需拉取模型列表，可能耗时 20s 以上。
const sessionCreateTimeout = 60_000;
const closeTimeout = 2_000;
const cancellationGrace = 1000;
// 整轮对话按「连续无任何引擎输出」计时：一轮里上百次工具调用本就会超过固定时长，只要引擎还在推送
// 流式文本、工具轨迹或审批请求就继续等待，只有连续 30 分钟毫无输出才判定卡死。
const promptTimeout = 30 * 60_000;
const cancelled = { outcome: { outcome: 'cancelled' } } as const;
const resourceNotFound = -32002;
// 部分引擎在 session/load 应答后才完成会话登记：紧随其后的提示被拒为「会话不存在」时，稍等后重发一次。
const resumeGraceDelay = 400;
const resumeGraceWindow = 3000;
const toolKindNames = new Map([
  ['read', 'read_file'], ['search', 'search_text'], ['edit', 'edit_file'], ['delete', 'delete_file'], ['move', 'move_file'],
]);
const records = (value: unknown) => Array.isArray(value) ? value.map(object) : [];

/** 等待一小段时间，可被轮次信号打断。 */
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal.aborted) return void abort();
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** 是否为引擎握手超时（冷启动慢）：这类失败换个新进程重试一次通常就能成功。 */
function isHandshakeTimeout(error: unknown): boolean {
  return error instanceof ApiError && error.code === 50001 && error.message.startsWith('等待引擎响应超时');
}

function qoderLogin(presetId?: string) {
  return presetId === 'qoder-cn'
    ? { command: 'qodercn login', token: 'QODERCN_PERSONAL_ACCESS_TOKEN' }
    : { command: 'qoder login', token: 'QODER_PERSONAL_ACCESS_TOKEN' };
}

/** 标准错误流只作限长、脱敏后的诊断：复用共享脱敏规则，不展示密钥也不作为主要错误来源。 */
function stderrDiagnostic(text: string, limit = 300) {
  const cleaned = redactSensitiveText(text).replaceAll('[已隐藏]', '[已脱敏]');
  const trimmed = cleaned.trim();
  return trimmed.length > limit ? trimmed.slice(0, limit) + '…' : trimmed;
}

function sanitizeProbeError(error: unknown) {
  const rpcDetail = error && typeof error === 'object'
    ? (error as { rpcDetail?: unknown }).rpcDetail : undefined;
  const message = typeof rpcDetail === 'string' && rpcDetail
    ? rpcDetail
    : error instanceof Error ? error.message : typeof error === 'string' ? error : '未知错误';
  return redactSensitiveText(message)
    .replace(/\b(?!(?:ticket_expired|auth_failed|rate_limited|invalid_request|permission_denied)\b)[A-Za-z0-9_-]{32,}\b/gu, '[已脱敏]')
    .replaceAll('[已隐藏]', '[已脱敏]')
    .slice(0, 300);
}

/** 共享模型模式下把本机转发器/上游错误转为明确且不含密钥的失败提示，绝不引导原生登录或回退。 */
function acpSharedModelFailure(
  name: string,
  route: NonNullable<HarnessTurnRequest['modelRoute']>,
  error: unknown,
  diagnostic: string,
): ApiError {
  const detail = sanitizeProbeError(error);
  const diagSuffix = diagnostic ? `（引擎诊断：${diagnostic}）` : '';
  const tail = '（未回退到原生模型，请检查模型连接后重试）';
  if (/ticket_expired|票据已过期/iu.test(detail)) {
    return new ApiError(40901, `${name} 使用 CreaOne 共享模型「${route.modelId}」失败：本机模型票据已过期${tail}${diagSuffix}`);
  }
  if (/route_not_found|invalid_ticket|模型路由不存在|模型路由票据无效|已失效/iu.test(detail)) {
    return new ApiError(40901, `${name} 使用 CreaOne 共享模型「${route.modelId}」失败：本机模型路由已失效${tail}${diagSuffix}`);
  }
  if (/model_not_allowed|只允许已确认的模型/iu.test(detail)) {
    return new ApiError(40301, `${name} 使用 CreaOne 共享模型「${route.modelId}」失败：请求的模型不在当前授权范围内${tail}${diagSuffix}`);
  }
  if (providerErrorKind(error) === 'auth_failed') {
    return new ApiError(40301, `${name} 使用 CreaOne 共享模型「${route.modelId}」失败：上游鉴权失败，请检查模型服务中的 API Key${tail}${diagSuffix}`);
  }
  if (error instanceof ApiError && error.message.includes('CreaOne 共享模型')) return error;
  return new ApiError(
    error instanceof ApiError ? error.code : 50001,
    `${name} 使用 CreaOne 共享模型「${route.modelId}」失败：${detail}${tail}${diagSuffix}`,
  );
}

/** 从 ACP session 响应中提取可用的模型选项 ID 列表（兼容 configOptions 与 models.availableModels）。 */
function acpSessionModelValues(session: Record<string, unknown>): {
  selection?: Record<string, unknown>;
  currentModelId: string;
  values: string[];
} {
  const selection = records(session.configOptions).find(option => option.category === 'model' && option.type === 'select');
  if (selection) {
    const values = records(selection.options).flatMap(option =>
      Array.isArray(option.options) ? records(option.options).map(sub => string(sub.value)) : [string(option.value)]).filter(Boolean);
    return { selection, currentModelId: string(selection.currentValue), values };
  }
  const modelsObj = object(session.models);
  const values = records(modelsObj.availableModels)
    .map(item => string(item.modelId) || string(item.id))
    .filter(Boolean);
  return { currentModelId: string(modelsObj.currentModelId), values };
}

/** 从 ACP 响应或 session/update 通知负载中提取当前实际选中的模型 ID。 */
function extractConfirmedAcpModel(payload: Record<string, unknown>): string {
  const selection = records(payload.configOptions).find(option => option.category === 'model' && option.type === 'select');
  if (selection) {
    const value = string(selection.currentValue);
    if (value) return value;
  }
  const fromModels = string(object(payload.models).currentModelId);
  if (fromModels) return fromModels;
  const fromDirect = string(payload.currentModelId) || string(payload.modelId);
  if (fromDirect) return fromDirect;
  return string(object(object(payload._meta).opencode).modelId);
}

function isQoderCredentialFailure(error: unknown) {
  const rpcDetail = error && typeof error === 'object' ? (error as { rpcDetail?: unknown }).rpcDetail : undefined;
  const message = `${typeof rpcDetail === 'string' ? rpcDetail : ''} ${error instanceof Error ? error.message : String(error ?? '')}`;
  return /鉴权|认证|登录|凭据|credential|authentication\s+(?:required|failed)|unauthori[sz]ed|not\s+(?:logged|authenticated)|api[-_ ]?key|personal\s+access\s+token|oauth/iu
    .test(message);
}

/** 从 ACP session/new 或 session/load 响应中提取模型列表（兼容分组/扁平 configOptions 与 models.availableModels）。 */
export function extractAcpModels(session: Record<string, unknown>): { models: HarnessModelOption[]; currentModel: string } {
  const seen = new Map<string, HarnessModelOption>();
  const add = (id: string, label: string) => {
    if (!id || seen.has(id)) return;
    seen.set(id, { id, label: label || id });
  };
  let currentModel = '';
  const selection = records(session.configOptions).find(option => option.category === 'model' && option.type === 'select');
  if (selection) {
    currentModel = string(selection.currentValue);
    for (const item of records(selection.options)) {
      if (Array.isArray(item.options)) {
        const groupName = string(item.name) || string(item.group);
        for (const sub of records(item.options)) {
          const id = string(sub.value);
          const subName = string(sub.name) || id;
          add(id, groupName ? `${groupName} · ${subName}` : subName);
        }
      } else {
        const id = string(item.value);
        add(id, string(item.name) || id);
      }
    }
  } else if (session.models) {
    const modelsObj = object(session.models);
    currentModel = string(modelsObj.currentModelId);
    for (const item of records(modelsObj.availableModels)) {
      const id = string(item.modelId) || string(item.id);
      add(id, string(item.name) || id);
    }
  }
  return { models: [...seen.values()], currentModel };
}

/** 创建随 CreaOne 随附启用的内置 ACP 引擎实例。 */
export function createBuiltinAcpHarnesses(sharedStateRoot?: string): AcpAdapter[] {
  return [
    new AcpAdapter({
      id: 'deepseek-harness',
      name: 'DeepSeek Harness',
      command: 'dsh',
      args: ['--profile', 'acp'],
      presetId: 'deepseek-harness',
      ...(sharedStateRoot ? { sharedStateDir: join(sharedStateRoot, 'dsh-shared-home') } : {}),
    }),
    new AcpAdapter({ id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'], presetId: 'opencode' }),
    new AcpAdapter({ id: 'mimo-code', name: 'MiMo Code', command: 'mimo', args: ['--pure', 'acp'], presetId: 'mimo-code' }),
    new AcpAdapter({ id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'], presetId: 'antigravity' }),
    new AcpAdapter({ id: 'qoder', name: 'Qoder', command: 'qoder', args: ['--acp', '--settings', QODER_NOTIFICATION_SETTINGS], presetId: 'qoder' }),
    new AcpAdapter({ id: 'qoder-cn', name: 'Qoder CN', command: 'qodercn', args: ['--acp', '--settings', QODER_NOTIFICATION_SETTINGS],
      presetId: 'qoder-cn' }),
    new AcpAdapter({ id: 'zcode', name: 'ZCode', command: 'acp-extension-zcode', args: [], presetId: 'zcode' }),
    // Oh My Pi：与 Pi Agent 并列的独立入口，未安装也保留卡片（未安装、未登录、握手失败、就绪分别显示）。
    // 不进默认编排模板，不自动安装，不替代手动添加的 acp-* 实例。
    new AcpAdapter({
      id: 'omp',
      name: 'Oh My Pi',
      command: 'omp',
      args: [...OMP_ACP_ARGS],
      presetId: 'omp',
      ...(sharedStateRoot ? { sharedStateDir: join(sharedStateRoot, 'omp-shared-sessions') } : {}),
    }),
  ];
}

function hasFlag(args: string[], ...names: string[]) {
  return args.some(arg => names.some(name => arg === name || arg.startsWith(`${name}=`)));
}

function hasFlagValue(args: string[], names: string[], value: string) {
  return args.some((arg, index) => names.some(name => arg === `${name}=${value}` ||
    (arg === name && args[index + 1] === value)));
}

/** 隔离会导致重复系统通知的插件、扩展与 hooks；CreaOne 仍从协议事件统一发送提醒。 */
export function acpRuntimeArgs(
  config: Pick<AcpConfig, 'presetId' | 'args'>,
  depth: number,
  isolatedGeminiDir?: string,
  readOnly = false,
  forceIsolate = false,
): string[] {
  const extra: string[] = [];
  if (config.presetId === 'omp' && !hasFlag(config.args, '--no-extensions', '-ne')) {
    extra.push('--no-extensions');
  }
  if ((config.presetId === 'qoder' || config.presetId === 'qoder-cn') &&
      !config.args.some((arg, index) => arg === '--settings' && config.args[index + 1] === QODER_NOTIFICATION_SETTINGS)) {
    extra.push('--settings', QODER_NOTIFICATION_SETTINGS);
  }
  if (config.presetId === 'gemini-cli' &&
      !hasFlagValue(config.args, ['--extensions', '-e'], 'none')) {
    extra.push('--extensions', 'none');
  }
  if (config.presetId === 'antigravity' &&
      !config.args.some((arg, index) => arg === '--include-default-customizations=false' ||
        (arg === '--include-default-customizations' && config.args[index + 1] === 'false'))) {
    extra.push('--include-default-customizations=false');
  }
  if (config.presetId === 'antigravity' && readOnly && !hasFlag(config.args, '--sandbox')) {
    extra.push('--sandbox');
  }
  if (config.presetId === 'antigravity' && (depth > 0 || forceIsolate) && isolatedGeminiDir &&
      !hasFlag(config.args, '--gemini-dir', '--gemini_dir')) {
    extra.push('--gemini-dir', isolatedGeminiDir);
  }
  return extra;
}

function safeRealPath(path: string): string | null {
  try {
    return realHostPath(path);
  } catch {
    return null;
  }
}

function canonicalizeForHash(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForHash);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) sorted[key] = canonicalizeForHash(entry);
    }
    return sorted;
  }
  return value;
}

function hashToolPayload(tool: Record<string, unknown>): string {
  const payload = canonicalizeForHash({
    name: string(tool.name),
    title: string(tool.title),
    kind: string(tool.kind),
    rawInput: tool.rawInput ?? null,
    locations: records(tool.locations),
    content: records(tool.content),
  });
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function resolveNormalizedDirectory(
  baseDir: string | undefined,
  rawDir: string | undefined,
  worktreeRoot?: string,
): { effectiveCwd?: string; cwdOutsideWorkspace: boolean; cwdProtected: boolean } {
  const workspaceAbs = baseDir ? resolve(baseDir) : undefined;
  const workspaceReal = workspaceAbs ? (safeRealPath(workspaceAbs) ?? workspaceAbs) : undefined;
  const worktreeReal = worktreeRoot ? (safeRealPath(resolve(worktreeRoot)) ?? resolve(worktreeRoot)) : undefined;
  if (!rawDir) {
    return { effectiveCwd: workspaceReal, cwdOutsideWorkspace: false, cwdProtected: false };
  }
  if (rawDir.includes('\0')) {
    return { effectiveCwd: rawDir, cwdOutsideWorkspace: true, cwdProtected: true };
  }
  const expanded = expandHostPath(rawDir);
  const candidateAbs = resolve(workspaceReal ?? process.cwd(), expanded);
  const candidateReal = safeRealPath(candidateAbs);
  if (!candidateReal) {
    return { effectiveCwd: candidateAbs, cwdOutsideWorkspace: true, cwdProtected: true };
  }
  const cwdProtected = Boolean(hostPathProtection(candidateReal, dataHome(), worktreeReal));
  const cwdOutsideWorkspace = cwdProtected || (workspaceReal ? !within(workspaceReal, candidateReal) : false);
  return { effectiveCwd: candidateReal, cwdOutsideWorkspace, cwdProtected };
}

function toolDetails(tool: Record<string, unknown>, defaultCwd?: string, worktreeRoot?: string): {
  name: string;
  args: object;
  hardDeny?: boolean;
  approval: Omit<HarnessToolApproval, 'callId'>;
} {
  const raw = object(tool.rawInput);
  const meta = object(tool._meta);
  const kind = string(tool.kind);
  const named = string(tool.name) || string(raw.toolName);
  const name = named || string(tool.title) || 'ACP 工具';
  const shellByName = /^(?:bash|pwsh|powershell|cmd|shell|run_shell|run_command)$/iu.test(named || name);
  const command = string(raw.command) || string(raw.CommandLine) || string(raw.commandLine) || string(raw.cmd) ||
    (shellByName ? string(raw.script) : '') ||
    (kind === 'execute' ? string(tool.rawInput) : '');
  const shell = kind === 'execute' || Boolean(command) || shellByName;
  const rawCwd = string(raw.cwd) || string(raw.Cwd) || string(raw.workdir) || string(raw.workDir) ||
    string(raw.work_dir) || string(raw.workingDirectory) || string(raw.working_directory) ||
    (shell ? string(raw.directory) || string(raw.Directory) || string(raw.dir) || string(raw.Dir) : '');
  const requestedSandboxPermission = string(raw.sandbox_permissions);
  const write = ['edit', 'delete', 'move'].includes(kind) ||
    /^(?:write|edit|apply_patch|write_file|edit_file|create_file|delete_file|move_file)$/iu.test(name);
  const paths = [...new Set([
    ...records(tool.locations).map(location => string(location.path)),
    ...records(tool.content).filter(item => item.type === 'diff').map(item => string(item.path)),
    ...['path', 'filePath', 'filepath', 'file_path', 'oldPath', 'newPath', 'source', 'destination',
      'Path', 'FilePath', 'TargetFile', 'AbsolutePath',
      'directory', 'Directory', 'dir', 'Dir',
      'workdir', 'workDir', 'work_dir', 'workingDirectory', 'working_directory'].map(key => string(raw[key])),
    ...(Array.isArray(raw.paths) ? raw.paths.map(string) : []),
  ].filter(Boolean))];
  const { effectiveCwd, cwdOutsideWorkspace, cwdProtected } = resolveNormalizedDirectory(defaultCwd, rawCwd, worktreeRoot);
  const worktreeReal = worktreeRoot ? (safeRealPath(resolve(worktreeRoot)) ?? resolve(worktreeRoot)) : undefined;
  const unknownWrite = write && !shell && paths.length === 0;
  const metaServer = string(meta.serverName) || string(meta.mcpServerName);
  const server = string(raw.serverName) || string(raw.mcpServerName) || metaServer ||
    /^mcp__(.+?)__/u.exec(named)?.[1] ||
    (named.startsWith(ORCHESTRATOR_MCP_NAME + '_') ? ORCHESTRATOR_MCP_NAME : '');
  const read = !server && !shell && !write && !requestedSandboxPermission && ['read', 'search'].includes(kind);
  let riskLevel: HarnessToolApproval['riskLevel'] = read ? 'L1' : write && !shell && !server && !unknownWrite ? 'L2' : 'L3';
  let outsideWorkspace = false;
  let hardDeny = false;
  let guardrail: HarnessToolApproval['guardrail'];
  let guardrailReason: string | undefined;
  let allowSession: boolean | undefined;
  if (cwdProtected) {
    hardDeny = true;
    riskLevel = 'L3';
    outsideWorkspace = true;
    allowSession = false;
    guardrail = 'force_confirm';
    guardrailReason = '命令工作目录触及受保护路径，已直接拒绝';
  } else if (requestedSandboxPermission === 'danger-full-access') {
    riskLevel = 'L3';
    outsideWorkspace = true;
    allowSession = false;
    guardrail = 'force_confirm';
    guardrailReason = '工具请求完全访问权限（danger-full-access），须逐次确认';
  } else if (unknownWrite) {
    allowSession = false;
    guardrail = 'force_confirm';
    guardrailReason = 'ACP 引擎未提供明确的写入文件路径，属于高风险操作，须逐次确认';
  } else if (shell && !server && command) {
    if (effectiveCwd) {
      const assessment = assessShellCommand(command, effectiveCwd, dataHome(), worktreeReal);
      outsideWorkspace = Boolean(cwdOutsideWorkspace || assessment.outsideWorkspace);
      if (assessment.guardrail === 'hard_deny') {
        hardDeny = true;
        riskLevel = 'L3';
        allowSession = false;
        guardrail = 'force_confirm';
        guardrailReason = assessment.guardrailReason;
      } else if (assessment.guardrail === 'force_confirm') {
        // 只读 Worker 的静态只读命令链属于已确认的 L1；
        // 其余静态复合链交由编排器按隔离工作树重新分级，适配器只转达无法消除的护栏。
        if (assessment.workerSafeCompound === 'read_only' && !cwdOutsideWorkspace) {
          riskLevel = 'L1';
        } else {
          riskLevel = 'L3';
          allowSession = false;
          if (!assessment.workerSafeCompound) {
            guardrail = 'force_confirm';
            guardrailReason = assessment.guardrailReason;
          }
        }
      } else {
        riskLevel = assessment.riskLevel;
      }
      if (cwdOutsideWorkspace) {
        // 实际执行目录在工作区外时，禁止误判为工作区内 L1 或允许本会话静默放行。
        if (riskLevel === 'L1') riskLevel = 'L2';
        allowSession = false;
      }
    }
  } else if (shell && !server && cwdOutsideWorkspace) {
    outsideWorkspace = true;
    allowSession = false;
  }
  return {
    name: named || (shell ? 'run_shell' : toolKindNames.get(kind) ?? name),
    args: {
      ...raw,
      ...(metaServer && !string(raw.serverName) && !string(raw.mcpServerName) ? { serverName: metaServer } : {}),
      ...(paths[0] && { path: paths[0] }),
      ...(command && { command }),
      ...(rawCwd && effectiveCwd ? { cwd: effectiveCwd } : {}),
    },
    hardDeny,
    approval: {
      toolName: shell ? 'run_shell' : named || (write ? 'apply_patch' : name),
      riskLevel,
      commandOrPath: shell ? command : unknownWrite ? `${name}（目标路径未知）` : paths.join('\n') || name,
      cwd: rawCwd ? effectiveCwd : undefined,
      ...(outsideWorkspace && { outsideWorkspace: true }),
      ...(write && !shell && { writePaths: paths }),
      ...(guardrail && { guardrail, guardrailReason }),
      ...(allowSession !== undefined && { allowSession }),
      ...(server && { kind: 'mcp', mcpServerId: server }),
    },
  };
}

const ACP_ALLOWED_ENV_PREFIXES = [
  'XDG_', 'GEMINI_', 'QODER', 'QODERCN_', 'OPENCODE_', 'MIMO', 'MIMOCODE_', 'XIAOMI_',
  'OMP_', 'PI_', 'DSH_', 'ZCODE_', 'OPENAI_', 'ANTHROPIC_', 'GOOGLE_', 'DASHSCOPE_',
  'MOONSHOT_', 'DEEPSEEK_', 'ZHIPU_', 'MINIMAX_', 'VOLC_', 'CREAONE_',
];

function environment(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const isolated = buildIsolatedAgentEnvironment(process.env, {
    allowPrefixes: ACP_ALLOWED_ENV_PREFIXES,
    overrides,
  });
  return process.platform !== 'win32' ? agentCliEnvironment(isolated) : isolated;
}

/** 异步构造子进程环境，供后台探测路径避免同步扫描 PATH 与 npm 前缀。 */
async function environmentAsync(overrides: Record<string, string>): Promise<NodeJS.ProcessEnv> {
  const isolated = buildIsolatedAgentEnvironment(process.env, {
    allowPrefixes: ACP_ALLOWED_ENV_PREFIXES,
    overrides,
  });
  return process.platform !== 'win32' ? agentCliEnvironmentAsync(isolated) : isolated;
}

function prepareGeminiNotificationIsolation(baseEnv: NodeJS.ProcessEnv) {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-gemini-hooks-'));
  const settings = join(directory, 'system-settings.json');
  writeFileSync(settings, JSON.stringify({ hooksConfig: { enabled: false } }));
  return {
    env: { ...baseEnv, GEMINI_CLI_SYSTEM_SETTINGS_PATH: settings },
    dispose: async () => {
      await removePathWhenReleased(directory);
    },
  };
}

export type AcpAdapterOptions = {
  /** 可复用 ACP 空闲连接窗口（毫秒）；0 表示每轮结束后立即销毁（保持默认单测兼容）。 */
  idleTimeoutMs?: number;
  /** 允许常驻的最大空闲 ACP 连接数，默认 4。 */
  maxIdleConnections?: number;
};

type PooledAcpEntry = {
  key: string;
  logicalSessionId: string;
  rpc: JsonRpcStdio;
  init: Awaited<ReturnType<AcpAdapter['initialize']>>;
  handlerRef: { current: RpcHandlers };
  lastIdleAt: number;
  idleTimer?: NodeJS.Timeout;
};

export class AcpAdapter implements HarnessAdapter {
  readonly kind = 'acp' as const;
  readonly resumeFallbackHandoff = true;
  readonly deferredResumeFallback = true;
  readonly id: string;
  readonly name: string;
  capabilities = { ...externalCapabilities, supportsResume: false };
  private readonly config: AcpConfig;
  private readonly omp: boolean;
  private readonly mimo: boolean;
  private readonly processFactory: ProcessFactory;
  private readonly idleTimeoutMs: number;
  private readonly maxIdleConnections: number;
  private readonly connections = new Set<JsonRpcStdio>();
  private readonly idlePool = new Map<string, PooledAcpEntry>();
  private readonly residentSessions = new Set<string>();
  private readonly processObservations = new WeakMap<JsonRpcStdio, CliLaunchObservation>();
  private stopped = false;

  constructor(config: AcpConfig, processFactory: ProcessFactory = spawnCliProcess, options: AcpAdapterOptions = {}) {
    this.config = config;
    this.id = config.id;
    this.name = config.name;
    this.processFactory = processFactory;
    this.idleTimeoutMs = Math.max(0, Math.trunc(options.idleTimeoutMs ?? 0));
    this.maxIdleConnections = Math.max(1, Math.trunc(options.maxIdleConnections ?? 4));
    this.omp = isOmpCommand(config.command);
    this.mimo = config.presetId === 'mimo-code';
    // 写入约束只取决于启动命令与参数，不等探测：重启后尚未探测时也不能把 OMP 派成写入型 Worker。
    const antigravityReadOnly = config.presetId === 'antigravity'
      && !hasFlag(config.args, '--dangerously-skip-permissions');
    this.capabilities = {
      ...this.capabilities,
      ...(antigravityReadOnly ? { enforcedReadOnly: true } : {}),
      ...(ompLaunchPolicy(config.command, config.args) === 'bypasses_approval' ? { writesBypassApproval: true } : {}),
      ...(this.omp ? { supportsWriteWorker: false } : {}),
    };
  }

  nativeConfigRevision(_config: UpdateHarnessConfigInput) {
    return this.id === 'opencode' ? nativeConfigRevision(this.id) : '';
  }

  nativeConfigRevisionAsync(_config: UpdateHarnessConfigInput, timeoutMs?: number) {
    return this.id === 'opencode' ? nativeConfigRevisionAsync(this.id, process.env, timeoutMs) : Promise.resolve('');
  }

  private scheduleIdleDisconnect(entry: PooledAcpEntry) {
    if (entry.idleTimer || this.idleTimeoutMs <= 0 || this.residentSessions.has(entry.logicalSessionId)) return;
    entry.idleTimer = setTimeout(() => {
      if (this.idlePool.get(entry.key) === entry) {
        this.idlePool.delete(entry.key);
        void this.disconnect(entry.rpc);
      }
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  setAgentKeepAlive(sessionId: string, keepAlive: boolean) {
    if (keepAlive) this.residentSessions.add(sessionId);
    else this.residentSessions.delete(sessionId);
    for (const entry of this.idlePool.values()) {
      if (entry.logicalSessionId !== sessionId) continue;
      if (keepAlive) {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      } else {
        this.scheduleIdleDisconnect(entry);
      }
    }
  }

  private connect(executable: string, cwd: string, handlers: RpcHandlers, extraArgs: string[] = [],
    runtimeEnv?: NodeJS.ProcessEnv) {
    if (this.stopped) throw new ApiError(40301, 'ACP 引擎已关闭');
    let child: ChildProcessWithoutNullStreams;
    try {
      let args = [...this.config.args, ...extraArgs];
      if (this.config.presetId === 'mimo-code' && !hasFlag(args, '--pure')) {
        const command = args.findIndex(arg => arg === 'acp');
        if (command >= 0) args = [...args.slice(0, command), '--pure', ...args.slice(command)];
      }
      child = this.processFactory(executable, args, {
        cwd, env: runtimeEnv ?? environment(this.config.readEnv?.() ?? {}),
      });
    } catch (error) {
      const failure = classifyCliLaunchFailure({ error }) ?? {
        kind: 'unknown' as const, detail: error instanceof Error ? error.message : String(error),
      };
      throw new ApiError(50001, cliLaunchFailureReason(failure, '无法启动 ACP 引擎'));
    }
    const rpc = new JsonRpcStdio(child, handlers);
    const observation: CliLaunchObservation = {};
    this.processObservations.set(rpc, observation);
    child.once('error', error => { observation.error = error; });
    child.once('exit', (exitCode, signal) => {
      observation.exitCode = exitCode;
      observation.signal = signal;
    });
    this.connections.add(rpc);
    return rpc;
  }

  private async disconnect(rpc: JsonRpcStdio) {
    try { await rpc.close(); } finally { this.connections.delete(rpc); }
  }

  private async initialize(rpc: JsonRpcStdio, signal: AbortSignal) {
    const timeout = this.config.initializeTimeoutMs ?? initializeTimeout;
    let result: Record<string, unknown>;
    try {
      result = object(await rpc.request('initialize', {
        protocolVersion, clientCapabilities: this.omp ? { elicitation: { form: {} } } : {}, clientInfo: { name: 'creaone', title: 'CreaOne', version: VERSION },
      }, signal, timeout));
    } catch (error) {
      // 握手超时几乎都是引擎冷启动慢，别只丢一句「等待引擎响应超时」，给出可操作的原因。
      if (error instanceof ApiError && error.code === 50001 && error.message.startsWith('等待引擎响应超时')) {
        throw new ApiError(50001,
          `等待引擎响应超时：引擎在 ${Math.round(timeout / 1000)} 秒内未完成握手，通常是冷启动较慢或机器正忙，请重试；仍失败可调大该引擎的握手超时`);
      }
      throw error;
    }
    if (result.protocolVersion !== protocolVersion) throw new ApiError(50001, 'ACP 引擎使用了不支持的协议版本');
    const agent = object(result.agentCapabilities);
    const sessionCaps = object(agent.sessionCapabilities);
    const canLoad = agent.loadSession === true;
    const canResume = Boolean(sessionCaps.resume);
    const canClose = Boolean(sessionCaps.close);
    const antigravityReadOnly = this.config.presetId === 'antigravity'
      && !hasFlag(this.config.args, '--dangerously-skip-permissions');
    const capabilities = {
      ...externalCapabilities, supportsResume: canLoad || canResume,
      canInjectMcp: object(agent.mcpCapabilities).http === true,
      supportsOfficeAndBrowser: object(agent.mcpCapabilities).http === true,
      ...(antigravityReadOnly ? { enforcedReadOnly: true } : {}),
      ...(ompLaunchPolicy(this.config.command, this.config.args) === 'bypasses_approval' ? { writesBypassApproval: true } : {}),
      // 受限预设不是沙箱：与启动参数无关，OMP 一律不承担写入型 Worker。
      ...(this.omp ? { supportsWriteWorker: false } : {}),
    };
    this.capabilities = capabilities;
    return { capabilities, version: string(object(result.agentInfo).version) || null, canLoad, canResume, canClose };
  }

  /** ACP 桥接上报的 agentInfo.version 可能是占位值（dsh 固定 0.0.1），优先读取 CLI 自身版本。 */
  private async cliVersionWithFailure(
    executablePath: string,
    signal: AbortSignal,
  ): Promise<{ version: string | null; failure: CliLaunchFailure | null }> {
    const cached = cachedCliLaunchFailure(executablePath);
    if (cached) return { version: null, failure: cached };
    try {
      // 内置引擎的 acp 子命令可能忽略 --version，或者启动协议服务。
      const args = this.id.startsWith('acp-') ? this.config.args : [];
      const probe = await runProcess(executablePath, [...args, '--version'], homedir(), signal, 3500,
        await environmentAsync(this.config.readEnv?.() ?? {}));
      if (probe.exitCode !== 0) {
        const failure = classifyCliLaunchFailure(probe) ?? {
          kind: 'unknown' as const, detail: '', exitCode: probe.exitCode, signal: probe.signal,
        };
        rememberCliLaunchFailure(executablePath, failure);
        return {
          version: null,
          failure,
        };
      }
      const output = `${probe.stdout}\n${probe.stderr}`;
      forgetCliLaunchFailure(executablePath);
      return { version: cliVersion(output), failure: null };
    } catch (error) {
      signal.throwIfAborted();
      const failure = classifyCliLaunchFailure({ error }) ?? {
        kind: 'unknown' as const, detail: error instanceof Error ? error.message : String(error),
      };
      rememberCliLaunchFailure(executablePath, failure);
      return {
        version: null,
        failure,
      };
    }
  }

  private async cliVersion(executablePath: string, signal: AbortSignal): Promise<string | null> {
    return (await this.cliVersionWithFailure(executablePath, signal)).version;
  }

  async probe(config: UpdateHarnessConfigInput, signal: AbortSignal): Promise<HarnessInfo> {
    signal.throwIfAborted();
    const candidates = await resolveHarnessExecutableCandidatesAsync(this.id, {
      ...config, command: this.config.command,
    } as HarnessRuntimeConfig, {}, 1_500, false);
    if (!candidates.length) return this.probeExecutable(config, null, signal);
    let best: HarnessInfo | undefined;
    const priority = (reason: string | null) => {
      if (!reason) return 0;
      if (/安全机制|Gatekeeper|隔离属性/iu.test(reason)) return 5;
      if (/权限不足|没有.*权限|无权访问/iu.test(reason)) return 4;
      if (/运行环境|解释器|依赖库|架构不兼容/iu.test(reason)) return 3;
      if (/启动检查超时|启动超时/iu.test(reason)) return 2;
      return 1;
    };
    for (const executablePath of candidates) {
      const cached = cachedCliLaunchFailure(executablePath);
      const info = cached
        ? {
            ...await this.probeExecutable(config, null, signal),
            executablePath,
            version: null,
            probeStatus: 'launch_failed' as HarnessProbeStatus,
            reason: cliLaunchFailureReason(cached, '已找到 ACP 引擎程序但无法启动'),
          }
        : await this.probeExecutable(config, executablePath, signal);
      if (info.available) return info;
      if (!best || priority(info.reason) > priority(best.reason)) best = info;
    }
    return best!;
  }

  private async probeExecutable(
    config: UpdateHarnessConfigInput,
    executablePath: string | null,
    signal: AbortSignal,
  ): Promise<HarnessInfo> {
    signal.throwIfAborted();
    const configuredPath = config.executablePath ?? '';
    const defaultModel = config.defaultModel ?? '';
    const qoderPreset = this.config.presetId === 'qoder' || this.config.presetId === 'qoder-cn';
    const qoder = qoderLogin(this.config.presetId);
    let result: Awaited<ReturnType<AcpAdapter['initialize']>> | undefined;
    let discoveredModels: HarnessModelOption[] = [];
    let currentModel = '';
    let authenticated = false;
    let signedOut: string | null = null;
    let mimoUnverified = false;
    let verifiedQoderVersion: string | null | undefined;
    let probeStatus: HarnessProbeStatus = configuredPath.trim() ? 'path_invalid' : 'not_installed';
    let reason: string | null = configuredPath.trim()
      ? this.omp
        ? ompMessages.pathInvalid(configuredPath.trim())
        : `配置的引擎路径不存在或不可执行：${configuredPath.trim()}`
      : this.omp
        ? ompMessages.notInstalled
        : '未找到 ACP 引擎程序，请检查命令和路径';
    // OMP 探测到的 omp/<版本>，供低版本升级提示与版本字段使用。
    let ompEntryVersion: string | null = null;
    if (executablePath) {
      let canConnect = true;
      // OMP：先用 --version 核对入口身份与版本。安装目录里的 pi 别名必须确认是 omp/<版本> 才继续
      // 启动受限 ACP；不是 omp 的入口不做握手。非零退出或超时一律视为启动失败并阻断握手；
      // 拿到有效 omp/<版本> 后一律真实执行受限 ACP 握手，不单凭版本号预判旧版本不可用。
      if (this.omp) {
        const aliased = /(?:^|[/\\])pi(?:\.(?:exe|cmd|bat))?$/iu.test(executablePath);
        const cached = cachedCliLaunchFailure(executablePath);
        if (cached) {
          canConnect = false;
          probeStatus = 'launch_failed';
          reason = cliLaunchFailureReason(cached, '已找到 ACP 引擎程序但无法启动');
        } else try {
          const probe = await runProcess(executablePath, ['--version'], homedir(), signal, 3500,
            await environmentAsync(this.config.readEnv?.() ?? {}));
          const raw = (probe.stdout + '\n' + probe.stderr).trim();
          const launchFailure = classifyCliLaunchFailure(probe);
          if (launchFailure && launchFailure.kind !== 'unknown') {
            rememberCliLaunchFailure(executablePath, launchFailure);
            canConnect = false;
            probeStatus = 'launch_failed';
            reason = cliLaunchFailureReason(launchFailure, '已找到 OMP 程序但无法启动');
          } else if (probe.timedOut || probe.exitCode !== 0) {
            const failure = launchFailure ?? {
              kind: 'unknown' as const,
              detail: stderrDiagnostic(raw, 200),
              exitCode: probe.exitCode,
              signal: probe.signal,
            };
            rememberCliLaunchFailure(executablePath, failure);
            canConnect = false;
            probeStatus = 'launch_failed';
            reason = cliLaunchFailureReason(failure, '已找到 OMP 程序但无法启动');
          } else {
            forgetCliLaunchFailure(executablePath);
            ompEntryVersion = ompVersionFromOutput(raw);
            if (aliased && !ompEntryVersion) {
              canConnect = false;
              probeStatus = 'path_invalid';
              reason = raw ? ompMessages.wrongEntry : ompMessages.startupFailed;
            }
          }
        } catch (error) {
          signal.throwIfAborted();
          const failure = classifyCliLaunchFailure({ error }) ?? {
            kind: 'unknown' as const, detail: error instanceof Error ? error.message : String(error),
          };
          rememberCliLaunchFailure(executablePath, failure);
          canConnect = false;
          probeStatus = 'launch_failed';
          reason = cliLaunchFailureReason(failure, '已找到 OMP 程序但无法启动');
        }
      }
      // Qoder 必须先确认已安装的真实 CLI 能运行；--version 通过后再单独判断 ACP 握手和登录态。
      if (qoderPreset) {
        const versionProbe = await this.cliVersionWithFailure(executablePath, signal);
        verifiedQoderVersion = versionProbe.version;
        if (!verifiedQoderVersion) {
          canConnect = false;
          probeStatus = 'launch_failed';
          reason = versionProbe.failure && versionProbe.failure.kind !== 'unknown'
            ? cliLaunchFailureReason(versionProbe.failure, `${this.name} 已找到可执行文件但无法启动`)
            : `${this.name} 已找到可执行文件，但 --version 检查失败；请检查安装是否完整，或重新一键安装`;
        }
      }
      if (canConnect) {
        let rpc: JsonRpcStdio | undefined;
        let openCodeRuntime: ReturnType<typeof prepareOpenCodeNotificationIsolation> | undefined;
        let geminiRuntime: ReturnType<typeof prepareGeminiNotificationIsolation> | undefined;
        try {
          const baseEnv = await environmentAsync(this.config.readEnv?.() ?? {});
          let runtimeEnv: NodeJS.ProcessEnv | undefined;
          if (this.config.presetId === 'opencode') {
            openCodeRuntime = prepareOpenCodeNotificationIsolation(baseEnv, homedir());
            runtimeEnv = openCodeRuntime.env;
          } else if (this.config.presetId === 'gemini-cli') {
            geminiRuntime = prepareGeminiNotificationIsolation(baseEnv);
            runtimeEnv = geminiRuntime.env;
          }
          rpc = this.connect(executablePath, homedir(), { notify: () => {}, request: async () => cancelled, closed: () => {} },
            acpRuntimeArgs(this.config, 0), runtimeEnv);
          result = await this.initialize(rpc, signal);
          reason = null;
          let sessionError: unknown;
          // 协议握手只能确认引擎可运行，能创建会话才表示当前可执行任务。
          try {
            const session = object(await rpc.request('session/new', { cwd: homedir(), mcpServers: [] }, signal, probeSessionTimeout));
            const extracted = extractAcpModels(session);
            discoveredModels = extracted.models;
            currentModel = extracted.currentModel;
            const sid = string(session.sessionId);
            // 握手与建会话成功不代表已登录：有的引擎（如 OMP）要到发提示才报未登录。
            signedOut = sid && this.omp ? ompAuthenticationProblem(session) : null;
            authenticated = Boolean(sid) && !signedOut;
            // MiMo：握手、建会话甚至出现默认模型都不代表已鉴权。没有可靠证据时不标为就绪，
            // 等用户真正发送后，按结构化鉴权错误或正常回复再下结论。
            mimoUnverified = Boolean(sid) && this.mimo;
            if (mimoUnverified) authenticated = false;
            if (result.canClose && sid) {
              await rpc.request('session/close', { sessionId: sid }, signal, closeTimeout).catch(() => {});
            }
          } catch (error) {
            signal.throwIfAborted();
            sessionError = error;
          }
          if (!authenticated) {
            probeStatus = 'auth_or_model_failed';
            if (signedOut) {
              reason = signedOut;
            } else if (qoderPreset) {
              reason = isQoderCredentialFailure(sessionError)
                ? `${this.name} 已安装并完成 ACP 握手，但尚未登录。请在终端运行 ${qoder.command}，或配置 ${qoder.token}`
                : `${this.name} 已安装并完成 ACP 握手，但无法创建会话：${sanitizeProbeError(sessionError)}`;
            } else if (mimoUnverified) {
              reason = '已连接，模型凭据未验证';
            } else {
              reason = 'ACP 引擎无法创建会话，请检查登录状态与引擎设置';
            }
          } else {
            probeStatus = 'ready';
          }
        } catch (error) {
          signal.throwIfAborted();
          const observation = rpc ? this.processObservations.get(rpc) : undefined;
          const stderr = rpc?.recentStderr(800) ?? '';
          const launchFailure = observation
            ? classifyCliLaunchFailure({ ...observation, stderr: observation.stderr || stderr })
            : null;
          if (launchFailure && launchFailure.kind !== 'unknown') {
            rememberCliLaunchFailure(executablePath, launchFailure);
            probeStatus = 'launch_failed';
            reason = cliLaunchFailureReason(launchFailure, '已找到 ACP 引擎程序但无法启动');
          } else if (error instanceof ApiError && /无法启动/u.test(error.message)) {
            probeStatus = 'launch_failed';
            reason = error.message;
          } else if (qoderPreset) {
            probeStatus = 'handshake_failed';
            reason = `${this.name} 已安装，但 ACP 握手失败：${sanitizeProbeError(error)}`;
          } else {
            probeStatus = 'handshake_failed';
            const detail = stderrDiagnostic(sanitizeProbeError(error), 200);
            reason = this.omp
              ? ompEntryVersion && ompVersionOlderThan(ompEntryVersion)
                ? ompUpgradeMessage(ompEntryVersion, detail)
                : `${ompMessages.handshakeFailed}${detail ? `（详情：${detail}）` : ''}`
              : 'ACP 引擎握手失败，请检查命令、参数和协议版本' +
              (this.config.presetId === 'zcode'
                ? '；ZCode 需先安装官方 ZCode CLI 并登录（凭证位于 ~/.zcode/v2/config.json），或设置环境变量 ZCODE_BIN 指向其入口'
                : '');
          }
        } finally {
          if (rpc) await this.disconnect(rpc);
          await openCodeRuntime?.dispose();
          await geminiRuntime?.dispose();
        }
      }
      signal.throwIfAborted();
    }
    const reportedVersion = result?.version ?? null;
    const placeholderVersion = !reportedVersion || /^0\.0\.[01]$/u.test(reportedVersion);
    const knownPreset = Boolean(this.config.presetId) && this.config.presetId !== 'custom';
    const version = qoderPreset
      ? verifiedQoderVersion ?? null
      : this.config.presetId === 'zcode'
      ? await zcodeVersion(environment(this.config.readEnv?.() ?? {}), signal)
      : this.omp
      ? ompEntryVersion ?? reportedVersion
      : executablePath && result && (knownPreset || placeholderVersion)
        ? await this.cliVersion(executablePath, signal) : reportedVersion;
    // 已连接但写入不受审批约束：如实说明原因，不把这种配置标为通过。
    if (reason === null && result?.capabilities.writesBypassApproval) {
      reason = ompMessages.bypassesApproval;
      probeStatus = 'bypasses_approval';
    }
    return {
      id: this.id, name: this.name, kind: this.kind, command: this.config.command, args: this.config.args,
      presetId: this.config.presetId, envKeys: this.config.envKeys ?? [],
      executablePath, configuredPath, defaultModel, models: modelOptions(discoveredModels, defaultModel || currentModel),
      available: Boolean(result), authenticated, probeStatus, reason, version,
      // 探测未完成握手时返回适配器自身的能力：OMP 的写入约束在构造时就已确定，不因未安装而丢失。
      capabilities: result?.capabilities ?? this.capabilities,
      checkedAt: new Date().toISOString(),
    };
  }

  private update(calls: Map<string, ToolCall>, callbacks: HarnessTurnCallbacks, data: Record<string, unknown>,
    defaultCwd?: string, worktreeRoot?: string, worker = false, approvedCalls?: Map<string, string>) {
    const type = data.sessionUpdate;
    if (type === 'usage_update') {
      const used = typeof data.used === 'number' ? data.used : undefined;
      const size = typeof data.size === 'number' ? data.size : undefined;
      const inputTokens = nonNegativeInt(data.inputTokens);
      const outputTokens = nonNegativeInt(data.outputTokens);
      const cacheRead =
        nonNegativeInt(data.cachedReadTokens) ??
        nonNegativeInt(data.cacheReadInputTokens) ??
        nonNegativeInt(data.cachedInputTokens);
      const cacheCreation =
        nonNegativeInt(data.cachedWriteTokens) ??
        nonNegativeInt(data.cacheCreationInputTokens) ??
        nonNegativeInt(data.cacheWriteTokens);
      const cacheReported = cacheRead !== undefined;
      callbacks.usage?.({
        contextTokens: used,
        contextWindow: size,
        ...(inputTokens !== undefined && outputTokens !== undefined ? {
          inputTokens,
          outputTokens,
          ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
          ...(cacheCreation !== undefined ? { cacheCreationInputTokens: cacheCreation, cacheCreationReported: true } : {}),
          ...(cacheReported ? { cacheReported: true } : {}),
        } : {}),
      });
      return;
    }
    const content = object(data.content);
    if (type === 'agent_message_chunk' || type === 'agent_thought_chunk') {
      const delta = content.type === 'text' ? string(content.text) : '';
      if (delta) callbacks.emit(type === 'agent_message_chunk' ? 'text_delta' : 'reasoning_delta', { delta });
      return;
    }
    const callId = string(data.toolCallId);
    if (!callId || (type !== 'tool_call' && type !== 'tool_call_update')) return;
    const current = calls.get(callId);
    const call = current ?? { data: {}, started: Date.now() };
    if (call.finished) return;
    call.data = { ...call.data, ...data };
    calls.set(callId, call);
    const { name, args, approval } = toolDetails(call.data, defaultCwd, worktreeRoot);
    if (!current || (worker && ['name', 'kind', 'rawInput', 'locations', 'content'].some(key => Object.hasOwn(data, key)))) {
      callbacks.emit('tool_call', { callId, toolName: name, args, riskLevel: approval.riskLevel });
    }
    if (call.data.status !== 'completed' && call.data.status !== 'failed') return;
    call.finished = true;
    approvedCalls?.delete(callId);
    const ok = call.data.status === 'completed';
    const output = call.data.rawOutput ?? call.data.content ?? null;
    const text = records(call.data.content).map(entry => string(object(entry.content).text)).filter(Boolean).join('\n');
    const rawOut = call.data.rawOutput;
    const rawOutputText = typeof rawOut === 'string'
      ? rawOut.trim()
      : (() => {
        const obj = object(rawOut);
        return string(obj.message) || string(obj.error) || string(obj.text);
      })();
    const detailText = text.trim() || rawOutputText;
    callbacks.emit('tool_result', { callId, toolName: name, ok, output,
      summary: detailText.slice(0, 500) || (ok ? '工具执行完成' : '工具执行失败'), durationMs: Date.now() - call.started });
  }

  private async approve(params: Record<string, unknown>, calls: Map<string, ToolCall>, callbacks: HarnessTurnCallbacks,
    request: HarnessTurnRequest, localMcp: boolean, signal: AbortSignal, approvedCalls: Map<string, string>) {
    const incoming = object(params.toolCall);
    const callId = string(incoming.toolCallId);
    if (!callId || signal.aborted) return cancelled;
    const previous = calls.get(callId)?.data;
    const tool = { ...previous, ...incoming };
    if (previous) {
      tool.locations = [...records(previous.locations), ...records(incoming.locations)];
      tool.content = [...records(previous.content), ...records(incoming.content)];
      if (typeof incoming.rawInput !== 'string' && typeof previous.rawInput !== 'string') {
        tool.rawInput = { ...object(previous.rawInput), ...object(incoming.rawInput) };
      }
    }
    const workerAssessmentRoot = request.worker?.worktreeRoot ??
      (request.permissionCap === 'read_only' || request.worker?.mode === 'read_only' ? request.cwd : undefined);
    const { approval, hardDeny } = toolDetails(tool, request.cwd, workerAssessmentRoot);
    const options = records(params.options);
    const once = (kind: 'allow_once' | 'reject_once') => options.find(option => option.kind === kind && string(option.optionId));
    const allow = once('allow_once');
    const reject = once('reject_once');
    if (!allow && !reject) return cancelled;
    let approved = false;
    const requestedSandboxPermission = string(object(tool.rawInput).sandbox_permissions);
    const approvalFingerprint = JSON.stringify({
      toolName: approval.toolName,
      commandOrPath: approval.commandOrPath,
      cwd: approval.cwd ?? '',
      riskLevel: approval.riskLevel,
      outsideWorkspace: Boolean(approval.outsideWorkspace),
      writePaths: approval.writePaths ?? [],
      guardrail: approval.guardrail ?? '',
      sandbox: requestedSandboxPermission,
      payloadHash: hashToolPayload(tool),
    });
    const isReadOnlyWorker = (request.depth ?? 0) > 0 && (request.worker?.mode ?? 'read_only') === 'read_only';
    const isReadOnly = request.permissionCap === 'read_only' || isReadOnlyWorker;
    const cwdOutsideForReadOnly = Boolean(isReadOnly && approval.cwd && (() => {
      const workspaceReal = safeRealPath(resolve(request.cwd)) ?? resolve(request.cwd);
      const toolReal = safeRealPath(resolve(workspaceReal, expandHostPath(approval.cwd)));
      return !toolReal || !within(workspaceReal, toolReal);
    })());
    if (hardDeny) {
      approved = false;
    } else if (localMcp && approval.mcpServerId === ORCHESTRATOR_MCP_NAME &&
      (!isReadOnly || approval.toolName === 'read_session_history') &&
      approval.toolName !== 'run_shell' && !approval.writePaths && !requestedSandboxPermission) {
      approved = true;
    } else if (allow && !(isReadOnly &&
      (approval.riskLevel !== 'L1' || approval.kind === 'mcp' || Boolean(approval.writePaths?.length) ||
        approval.guardrail === 'force_confirm' || Boolean(approval.outsideWorkspace) ||
        cwdOutsideForReadOnly || Boolean(requestedSandboxPermission)))) {
      // 同一 callId 且关键审批参数完全一致时合并重复审批（例如 DSH 提权写入的二次回调），绝不跨 callId 复用。
      if (approvedCalls.get(callId) === approvalFingerprint) {
        approved = true;
      } else {
        try { approved = await callbacks.approve({ callId, ...approval }, signal); } catch { /* 审批异常按拒绝处理。 */ }
        if (approved) approvedCalls.set(callId, approvalFingerprint);
        else approvedCalls.delete(callId);
      }
    }
    if (signal.aborted) return cancelled;
    // CreaOne 的会话放行范围小于 ACP 引擎自行保存的永久规则。
    const selected = approved ? allow : reject;
    return selected ? { outcome: { outcome: 'selected', optionId: selected.optionId } } : cancelled;
  }

  async run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks) {
    const { signal, cwd, externalSessionId } = request;
    signal.throwIfAborted();
    const executable = request.executablePath ?? resolveCliExecutable(this.config.command);
    if (!executable) throw new ApiError(40001, '未找到 ACP 引擎程序，请检查命令和路径');
    const approvals = new AbortController();
    const approvalSignal = AbortSignal.any([signal, approvals.signal]);
    const promptSignal = new AbortController();
    const calls = new Map<string, ToolCall>();
    const approvedCalls = new Map<string, string>();
    const depth = request.depth ?? 0;
    const workerAssessmentRoot = request.worker?.worktreeRoot ??
      (request.permissionCap === 'read_only' || request.worker?.mode === 'read_only' ? request.cwd : undefined);
    let ompOverlay: string | undefined;
    let isolatedGeminiDir: string | undefined;
    let ownsIsolatedGeminiDir = false;
    let openCodeRuntime: ReturnType<typeof prepareOpenCodeNotificationIsolation> | undefined;
    let geminiRuntime: ReturnType<typeof prepareGeminiNotificationIsolation> | undefined;
    let sharedRuntime: AcpSharedModelRuntime | undefined;
    let sessionId = '';
    let prompting = false;
    let delivered = false;
    let localMcp = false;
    let hasText = false;
    let sawTool = false;
    let effectiveTextLength = 0;
    let effectiveReasoningLength = 0;
    let toolCallCount = 0;
    let toolResultCount = 0;
    let sideEffectToolCount = 0;
    const eventCounts: Record<string, number> = {};
    let observedAcpModelId = '';
    let promptIdleTimeout: PausableTimeout | undefined;
    let wakeToolWait: (() => void) | undefined;
    const emitOutcome = (stopReason?: string, isError?: boolean, stderrSummary?: string) => {
      callbacks.reportOutcome?.({
        confirmedStarted: hasText || sawTool || effectiveReasoningLength > 0,
        eventCounts: { ...eventCounts },
        effectiveTextLength,
        effectiveReasoningLength,
        toolCallCount,
        toolResultCount,
        sideEffectToolCount,
        ...(stopReason ? { stopReason } : {}),
        ...(isError !== undefined ? { isError } : {}),
        ...(stderrSummary ? { stderrSummary } : {}),
      });
    };
    const markDelivered = () => {
      if (delivered) return;
      delivered = true;
      callbacks.delivered?.();
    };
    const trackedCallbacks: HarnessTurnCallbacks = {
      ...callbacks,
      async approve(input, approvalToolSignal) {
        promptIdleTimeout?.reset();
        promptIdleTimeout?.pause();
        try {
          const allowed = await callbacks.approve(input, approvalToolSignal);
          if (allowed) {
            sawTool = true;
            toolCallCount += 1;
            toolResultCount += 1;
            if (isSideEffectToolName(input.toolName)) sideEffectToolCount += 1;
          }
          return allowed;
        } finally {
          promptIdleTimeout?.resume();
        }
      },
      emit(type, data) {
        eventCounts[type] = (eventCounts[type] ?? 0) + 1;
        if (type === 'text_delta' && 'delta' in data && data.delta) {
          const text = String(data.delta);
          effectiveTextLength += text.trim().length;
          if (text.trim()) hasText = true;
        }
        if (type === 'reasoning_delta' && 'delta' in data && data.delta) {
          effectiveReasoningLength += String(data.delta).trim().length;
        }
        if (type === 'tool_call') {
          sawTool = true;
          toolCallCount += 1;
          const toolName = 'toolName' in data ? String(data.toolName ?? '') : '';
          if (isSideEffectToolName(toolName)) sideEffectToolCount += 1;
        }
        if (type === 'tool_result') {
          sawTool = true;
          toolResultCount += 1;
        }
        callbacks.emit(type, data);
      },
    };
    const handlers: RpcHandlers = {
      notify: (method, params) => {
        if (method === 'session/update' && sessionId && params.sessionId === sessionId) {
          const update = object(params.update);
          // 切换模型期间允许记录引擎上报的实际模型，但绝不提前触发送达标记或转发业务事件。
          const updatedModelId = extractConfirmedAcpModel(update);
          if (updatedModelId) observedAcpModelId = updatedModelId;
          if (prompting && !approvalSignal.aborted) {
            promptIdleTimeout?.reset();
            markDelivered();
            this.update(calls, trackedCallbacks, update, cwd, workerAssessmentRoot, depth > 0, approvedCalls);
            wakeToolWait?.();
          }
        }
      },
      request: async (method, params) => {
        if (this.omp && method === 'elicitation/create') {
          // OMP 19 的 MCP 工具审批使用表单而非 request_permission。只应答本轮桥接的单次选项，
          // 不同意会话授权、任意命令或其他表单；真正执行时仍由 SessionHostTools 核验并审批。
          const field = object(object(object(params.requestedSchema).properties).value);
          const localTool = /^Allow tool: mcp__creaone_orchestrator_mcp_[a-f0-9]{12}_[a-zA-Z0-9_]+\nArguments:/u;
          if (prompting && localMcp && !approvalSignal.aborted && params.sessionId === sessionId &&
              params.mode === 'form' && localTool.test(string(params.message)) &&
              field.type === 'string' && Array.isArray(field.enum) && field.enum.includes('Approve')) {
            return { action: 'accept', content: { value: 'Approve' } };
          }
          return { action: 'decline' };
        }
        if (method !== 'session/request_permission') throw new ApiError(40001, 'ACP 客户端不支持此请求');
        if (!prompting || params.sessionId !== sessionId) return cancelled;
        return this.approve(params, calls, trackedCallbacks, request, localMcp, approvalSignal, approvedCalls);
      },
      closed: error => {
        if (!prompting) return;
        approvals.abort();
        promptSignal.abort(error);
      },
    };
    let rpc: JsonRpcStdio | undefined;
    let canPool = false;
    let safeToPool = false;
    let poolKey = '';
    let pooledInit: Awaited<ReturnType<AcpAdapter['initialize']>> | undefined;
    let handlerRef: { current: RpcHandlers } = { current: handlers };
    const proxyHandlers: RpcHandlers = {
      notify: (method, params) => handlerRef.current.notify(method, params),
      request: (method, params) => handlerRef.current.request(method, params),
      closed: error => handlerRef.current.closed(error),
    };
    let offeredServers: HarnessTurnRequest['mcpServers'];
    const setupSession = (canInjectMcp: boolean) => {
      const servers = !request.worker && request.depth === 0 && canInjectMcp
        ? offeredServers ??= request.mcpServers ?? request.enableMcp?.() ?? {} : {};
      localMcp = Object.hasOwn(servers, ORCHESTRATOR_MCP_NAME);
      const mcpServers = Object.entries(servers).map(([name, server]) => ({
        name, type: server.type, url: server.url,
        headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })),
      }));
      return { cwd, mcpServers };
    };
    try {
      if (this.config.presetId === 'antigravity' && !hasFlag(this.config.args, '--gemini-dir', '--gemini_dir')) {
        if (request.isolatedStateDir) {
          isolatedGeminiDir = request.isolatedStateDir;
        } else if (depth > 0) {
          isolatedGeminiDir = mkdtempSync(join(tmpdir(), 'creaone-agy-worker-'));
          ownsIsolatedGeminiDir = true;
        }
      }
      const baseEnv = environment(this.config.readEnv?.() ?? {});
      const route = request.modelRoute;
      if (route && route.expiresAt <= Date.now()) {
        throw new ApiError(
          40901,
          `${this.name} 使用 CreaOne 共享模型「${route.modelId}」失败：本机模型票据已过期（未回退到原生模型，请检查模型连接后重试）`,
        );
      }
      let expectedSharedAcpModelId = '';
      let runtimeEnv: NodeJS.ProcessEnv | undefined;
      let sharedExtraArgs: string[] = [];
      const dshPolicy = this.config.presetId === 'deepseek-harness' ? resolveDshPermissionPolicy(request) : undefined;
      let dshHomeForResumeCheck: string | undefined;
      if (route) {
        if (this.config.presetId === 'mimo-code') {
          const shared = buildMimoSharedModelEnvironment(route, baseEnv);
          runtimeEnv = shared.env;
          expectedSharedAcpModelId = shared.acpModelId;
        } else if (this.config.presetId === 'opencode') {
          openCodeRuntime = prepareOpenCodeNotificationIsolation(baseEnv, cwd);
          const shared = buildOpenCodeSharedModelEnvironment(route, openCodeRuntime.env);
          runtimeEnv = shared.env;
          expectedSharedAcpModelId = shared.acpModelId;
        } else if (this.config.presetId === 'omp') {
          sharedRuntime = prepareOmpSharedModelRuntime(route, baseEnv, this.config.sharedStateDir);
          runtimeEnv = sharedRuntime.env;
          expectedSharedAcpModelId = sharedRuntime.acpModelId;
          sharedExtraArgs = sharedRuntime.extraArgs;
        } else if (this.config.presetId === 'deepseek-harness') {
          sharedRuntime = prepareDeepSeekHarnessSharedModelRuntime(route, baseEnv, this.config.sharedStateDir, {
            cwd,
            policy: dshPolicy,
          });
          runtimeEnv = sharedRuntime.env;
          expectedSharedAcpModelId = sharedRuntime.acpModelId;
          sharedExtraArgs = sharedRuntime.extraArgs;
          dshHomeForResumeCheck = sharedRuntime.dshHome;
        } else {
          throw new ApiError(40001, '该 ACP 引擎暂不支持 CreaOne 共享模型');
        }
      } else if (this.config.presetId === 'opencode') {
        openCodeRuntime = prepareOpenCodeNotificationIsolation(baseEnv, cwd);
        runtimeEnv = openCodeRuntime.env;
      } else if (this.config.presetId === 'gemini-cli') {
        geminiRuntime = prepareGeminiNotificationIsolation(baseEnv);
        runtimeEnv = geminiRuntime.env;
      } else if (this.config.presetId === 'deepseek-harness' && dshPolicy) {
        sharedRuntime = prepareDeepSeekHarnessNativeRuntime(baseEnv, cwd, dshPolicy);
        runtimeEnv = sharedRuntime.env;
        sharedExtraArgs = sharedRuntime.extraArgs;
        dshHomeForResumeCheck = sharedRuntime.dshHome;
      }
      if (this.omp && !request.worker && depth === 0 && (request.mcpServers || request.enableMcp)) {
        // 默认挂载到 bash 会丢失 schema，且 ACP 收不到内层工具的审批。只改变本轮的呈现方式。
        ompOverlay = mkdtempSync(join(tmpdir(), 'creaone-omp-tools-'));
        const overlay = join(ompOverlay, 'tools.yml');
        writeFileSync(overlay, 'tools:\n  commands: false\n', { mode: 0o600 });
        runtimeEnv ??= baseEnv;
        runtimeEnv.PI_CONFIG_FILES = [runtimeEnv.PI_CONFIG_FILES, overlay].filter(Boolean).join(delimiter);
      }
      const isReadOnlyTurn = request.permissionCap === 'read_only'
        || ((request.depth ?? 0) > 0 && (request.worker?.mode ?? 'read_only') === 'read_only');
      const extraArgs = [
        ...acpRuntimeArgs(this.config, depth, isolatedGeminiDir, isReadOnlyTurn, Boolean(request.isolatedStateDir)),
        ...sharedExtraArgs,
      ];
      canPool = this.idleTimeoutMs > 0 && !openCodeRuntime && !geminiRuntime &&
        !sharedRuntime && !request.isolatedStateDir && !ompOverlay && !isolatedGeminiDir;
      poolKey = canPool
        ? JSON.stringify([executable, cwd, extraArgs, isReadOnlyTurn, request.permissionCap ?? '', request.sessionId, request.worker?.taskId ?? ''])
        : '';
      let init: Awaited<ReturnType<AcpAdapter['initialize']>>;
      let reusedPooled = false;
      const existingPooled = poolKey ? this.idlePool.get(poolKey) : undefined;
      if (existingPooled) {
        if (existingPooled.idleTimer) clearTimeout(existingPooled.idleTimer);
        this.idlePool.delete(poolKey);
        if (existingPooled.rpc.alive) {
          rpc = existingPooled.rpc;
          init = existingPooled.init;
          handlerRef = existingPooled.handlerRef;
          handlerRef.current = handlers;
          reusedPooled = true;
        } else {
          await this.disconnect(existingPooled.rpc);
        }
      }
      if (!reusedPooled) {
        rpc = this.connect(executable, cwd, proxyHandlers, extraArgs, runtimeEnv);
        try {
          init = await this.initialize(rpc, signal);
        } catch (error) {
          // 每轮都要重新拉起引擎进程，冷启动遇到机器繁忙时可能在握手上超时；换一个新进程重试一次，
          // 避免整轮对话白跑（第二次通常能命中系统已缓存的引擎文件）。
          if (signal.aborted || !isHandshakeTimeout(error)) throw error;
          await this.disconnect(rpc);
          signal.throwIfAborted();
          rpc = this.connect(executable, cwd, proxyHandlers, extraArgs, runtimeEnv);
          init = await this.initialize(rpc, signal);
        }
      } else {
        init = existingPooled!.init;
      }
      pooledInit = init;
      const activeRpc = rpc!;
      signal.throwIfAborted();
      if (route && this.config.presetId === 'opencode') {
        const actualVersion = init.version || await this.cliVersion(executable, signal);
        if (!isSupportedOpenCodeSharedModelVersion(actualVersion)) {
          throw new ApiError(40901, openCodeSharedModelVersionError(actualVersion));
        }
      }
      let setup = setupSession(init.capabilities.canInjectMcp);
      let session: Record<string, unknown> = {};
      let resumed = false;
      let loadedAt = 0;
      let allowResume = Boolean(externalSessionId && init.capabilities.supportsResume && (!(request.depth && request.depth > 0) || request.persistNativeSession));
      if (allowResume && this.config.presetId === 'deepseek-harness' && dshPolicy && externalSessionId) {
        // DSH 续接会话会沿用会话日志里记录的旧权限；不一致、超界或无法确认时拒绝续接，安全新建并带入交接上下文。
        signal.throwIfAborted();
        const persisted = dshHomeForResumeCheck
          ? await inspectDshPersistedSessionPolicy(dshHomeForResumeCheck, externalSessionId)
          : null;
        signal.throwIfAborted();
        if (!dshSessionPolicyMatches(persisted, dshPolicy)) {
          allowResume = false;
        }
      }
      if (allowResume && externalSessionId) {
        try {
          const resumeMethod = init.canLoad ? 'session/load' : 'session/resume';
          session = object(await rpc!.request(resumeMethod, { ...setup, sessionId: externalSessionId }, signal, sessionCreateTimeout));
          sessionId = externalSessionId;
          resumed = true;
          loadedAt = Date.now();
        } catch (error) {
          if (signal.aborted || this.stopped) throw error;
          if (!rpc!.alive) {
            await this.disconnect(rpc!);
            signal.throwIfAborted();
            rpc = this.connect(executable, cwd, handlers, extraArgs, runtimeEnv);
            init = await this.initialize(rpc, signal);
            pooledInit = init;
            setup = setupSession(init.capabilities.canInjectMcp);
          }
        }
      }
      if (!resumed) {
        if (externalSessionId) await request.prepareResumeFallback?.();
        if (externalSessionId && request.fallbackRequiresHandoff && !request.resumeFallbackPrefix) {
          throw new ApiError(50001, '原会话无法续接，且目标模型上下文不足以建立带历史的新会话');
        }
        session = object(await rpc!.request('session/new', setup, signal, sessionCreateTimeout));
        sessionId = string(session.sessionId);
        if (!sessionId) throw new ApiError(50001, 'ACP 引擎未返回有效的会话标识');
        if (externalSessionId) trackedCallbacks.resumeFallback?.();
      }
      trackedCallbacks.bind(sessionId);
      if (this.config.presetId === 'antigravity' && isReadOnlyTurn) {
        // Antigravity 在默认模式下可能自动批准工作区编辑；只读轮次必须强制切入原生 plan 模式 + --sandbox。
        const modes = object(session.modes);
        const availableModes = records(modes.availableModes);
        const planMode = availableModes.find(item => string(item.id) === 'plan');
        if (!planMode) {
          throw new ApiError(40301, 'Antigravity 未提供 plan 只读模式，已阻止在只读保护下执行');
        }
        if (string(modes.currentModeId) !== 'plan') {
          await rpc!.request('session/set_mode', { sessionId, modeId: 'plan' }, signal, sessionCreateTimeout);
        }
      }
      if (route && expectedSharedAcpModelId) {
        const { selection, currentModelId, values } = acpSessionModelValues(session);
        const normalize = (value: string) => value.replaceAll('\\', '/');
        const matched = values.find(value => value === expectedSharedAcpModelId)
          ?? values.find(value => normalize(value) === normalize(expectedSharedAcpModelId));
        if (!matched) {
          throw new ApiError(
            40901,
            `${this.name} 未加载 CreaOne 共享模型「${route.modelId}」，已阻止回退到原生模型，请检查 CLI 版本或重试`,
          );
        }
        const initialCurrentModelId = currentModelId || extractConfirmedAcpModel(session);
        if (initialCurrentModelId !== matched && normalize(initialCurrentModelId) !== normalize(matched)) {
          observedAcpModelId = '';
          const setResult = selection && selection.id
            ? object(await rpc!.request(
              'session/set_config_option',
              { sessionId, configId: selection.id, value: matched },
              signal,
              sessionCreateTimeout,
            ))
            : object(await rpc!.request(
              'session/set_model',
              { sessionId, modelId: matched },
              signal,
              sessionCreateTimeout,
            ));
          // 切勿使用 session/load 复核（OpenCode 1.2.15 会把内存会话重置回默认模型），仅采信切换响应或切换期间通知。
          const confirmedModelId = extractConfirmedAcpModel(setResult) || observedAcpModelId;
          if (!confirmedModelId || (confirmedModelId !== matched && normalize(confirmedModelId) !== normalize(matched))) {
            const actualDetail = confirmedModelId
              ? `实际仍选中「${confirmedModelId}」`
              : '未返回可核验的实际生效模型';
            throw new ApiError(
              40901,
              `${this.name} 切换到 CreaOne 共享模型「${route.modelId}」失败：${actualDetail}，已停止发送以避免发送到非预期供应商（未回退到原生模型）`,
            );
          }
        }
      } else if (request.modelId && request.modelId !== 'default') {
        const requestedModelId = request.modelId;
        const { selection, currentModelId, values: optionValues } = acpSessionModelValues(session);
        if (selection && selection.id && currentModelId !== requestedModelId) {
          let valueToSet = requestedModelId;
          if (optionValues.length > 0) {
            // 引擎给出了可选项列表时，归一化分隔符后匹配真实模型值（兼容 magpie\group 与 magpie/group）；匹配不到则快速报错，避免无效模型长时间等待。
            const normalize = (value: string) => value.replaceAll('\\', '/');
            const matched = optionValues.find(value => normalize(value) === normalize(requestedModelId));
            if (!matched) throw new ApiError(40001, '所选模型不在该引擎的可用模型列表中：' + requestedModelId);
            valueToSet = matched;
          }
          await rpc!.request('session/set_config_option', { sessionId, configId: selection.id, value: valueToSet }, signal, sessionCreateTimeout);
        } else if (!selection && session.models && currentModelId !== requestedModelId) {
          await rpc!.request('session/set_model', { sessionId, modelId: requestedModelId }, signal, sessionCreateTimeout);
        }
      }
      signal.throwIfAborted();
      const connection = rpc!;
      void activeRpc;
      promptIdleTimeout = new PausableTimeout(promptTimeout,
        () => promptSignal.abort(new ApiError(50001,
          `等待引擎响应超时：引擎已连续 ${Math.max(1, Math.round(promptTimeout / 60_000))} 分钟没有任何输出`)));
      let cancelDeadline: NodeJS.Timeout | undefined;
      const abort = () => {
        try {
          if (rpc?.alive) {
            rpc.notify('session/cancel', { sessionId });
            cancelDeadline = setTimeout(() => promptSignal.abort(signal.reason), cancellationGrace);
            return;
          }
        } catch {
          // 取消与管道断开可能同时发生，直接结束本地等待。
        }
        promptSignal.abort(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      prompting = true;
      promptIdleTimeout.start();
      try {
        const handoffPrefix = !resumed && externalSessionId ? request.resumeFallbackPrefix ?? request.handoffPrefix : request.handoffPrefix;
        const sendPrompt = () => connection.request('session/prompt',
          { sessionId, prompt: [{ type: 'text', text: turnPrompt({ ...request, hostSkillGuidance: localMcp ? request.hostSkillGuidance : undefined, handoffPrefix }) }] },
          promptSignal.signal, 0, true);
        let accepted: unknown;
        try {
          accepted = await sendPrompt();
        } catch (error) {
          // 提示尚未开始就被拒为「会话不存在」，且刚续接不久（例如 OMP session/load 后登记窗口）：
          // 先等引擎完成登记并重发一次；重发仍失败或不属于此情况，再按共享模型或原生错误归因。
          const code = (error as { rpcCode?: unknown } | null)?.rpcCode;
          if (resumed && code === resourceNotFound && Date.now() - loadedAt <= resumeGraceWindow) {
            await pause(resumeGraceDelay, promptSignal.signal);
            try {
              accepted = await sendPrompt();
            } catch (retryError) {
              if (route) {
                const diagnostic = stderrDiagnostic(await connection.closeAndCollectStderr(600));
                throw acpSharedModelFailure(this.name, route, retryError, diagnostic);
              }
              if (this.mimo && providerErrorKind(retryError) === 'auth_failed') {
                const diagnostic = stderrDiagnostic(await connection.closeAndCollectStderr(600));
                throw new ApiError(40301, '请运行 mimo auth login，或为当前模型配置凭据' +
                  (diagnostic ? '（引擎诊断：' + diagnostic + '）' : ''));
              }
              throw retryError;
            }
          } else {
            if (route) {
              const diagnostic = stderrDiagnostic(await connection.closeAndCollectStderr(600));
              throw acpSharedModelFailure(this.name, route, error, diagnostic);
            }
            // MiMo 的结构化鉴权失败（401/403、invalid api key 等）按固定文案提示；
            // 原始详情经脱敏限长后仅作诊断，不展示密钥。
            if (this.mimo && providerErrorKind(error) === 'auth_failed') {
              const diagnostic = stderrDiagnostic(await connection.closeAndCollectStderr(600));
              throw new ApiError(40301, '请运行 mimo auth login，或为当前模型配置凭据' +
                (diagnostic ? '（引擎诊断：' + diagnostic + '）' : ''));
            }
            throw error;
          }
        }
        const promptResult = object(accepted);
        signal.throwIfAborted();
        const stopReason = string(promptResult.stopReason);
        const normalStop = !stopReason || stopReason === 'end_turn';
        const toolsSettled = () => [...calls.values()].every(call => call.finished === true);
        if (normalStop && !toolsSettled()) {
          while (!toolsSettled()) {
            await new Promise<void>((resolve, reject) => {
              if (promptSignal.signal.aborted) {
                reject(promptSignal.signal.reason);
                return;
              }
              const cleanup = () => {
                promptSignal.signal.removeEventListener('abort', onAbort);
                if (wakeToolWait === wake) wakeToolWait = undefined;
              };
              const wake = () => {
                cleanup();
                resolve();
              };
              const onAbort = () => {
                cleanup();
                reject(promptSignal.signal.reason);
              };
              wakeToolWait = wake;
              promptSignal.signal.addEventListener('abort', onAbort, { once: true });
            });
          }
        }
        safeToPool = !signal.aborted && !promptSignal.signal.aborted && normalStop && toolsSettled();
        const usage = object(promptResult.usage);
        if (typeof usage.inputTokens === 'number' && typeof usage.outputTokens === 'number') {
          const cacheRead =
            nonNegativeInt(usage.cachedReadTokens) ??
            nonNegativeInt(usage.cacheReadInputTokens) ??
            nonNegativeInt(usage.cachedInputTokens);
          const cacheCreation =
            nonNegativeInt(usage.cachedWriteTokens) ??
            nonNegativeInt(usage.cacheCreationInputTokens) ??
            nonNegativeInt(usage.cacheWriteTokens);
          const cacheCreationReported = cacheCreation !== undefined;
          const cacheReported = cacheRead !== undefined;
          callbacks.usage?.({
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
            ...(cacheCreation !== undefined ? { cacheCreationInputTokens: cacheCreation } : {}),
            cacheReported,
            ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
            authoritative: true,
          });
        }
        if (!hasText && stopReason && stopReason !== 'end_turn') {
          const diagnostic = stderrDiagnostic(await connection.closeAndCollectStderr(600));
          emitOutcome(stopReason, true, diagnostic);
          throw new ApiError(50001, 'ACP 引擎提前中止（' + stopReason + '），未产出回复内容' +
            (diagnostic ? `（引擎诊断：${diagnostic}）` : ''));
        }
        // 所有 ACP 引擎在无正文且无工具时「正常」结束都不能算成功：
        // 共享模式明确归因到共享连接且绝不提示原生登录；原生非 MCP 模式如实报空终态并附脱敏诊断；
        // 挂载了宿主 HTTP MCP 的主会话可能仅通过 MCP 完成派单，交由外层 SessionRouter 结合子任务记录统一裁决。
        if (!hasText && !sawTool && (!stopReason || stopReason === 'end_turn')) {
          if (!this.mimo && !route && localMcp) {
            emitOutcome(stopReason || 'end_turn', false);
            markDelivered();
          } else {
            const diagnostic = stderrDiagnostic(await connection.closeAndCollectStderr(600));
            emitOutcome(stopReason || 'end_turn', false, diagnostic);
            if (route) {
              throw new ApiError(50001, `${this.name} 使用 CreaOne 共享模型「${route.modelId}」未返回内容：本轮已正常结束，但没有回复正文或工具结果。未回退到原生模型，请检查模型连接后重试` +
                (diagnostic ? `（引擎诊断：${diagnostic}）` : ''));
            }
            throw new ApiError(50001, '引擎未返回内容：本轮已正常结束，但没有回复正文或工具结果。' +
              '请检查引擎状态或换用其它引擎重试' + (diagnostic ? '（引擎诊断：' + diagnostic + '）' : ''));
          }
        } else {
          emitOutcome(stopReason || 'end_turn', false);
          // 仅在确认未提前中止且产出有效内容后才标记送达，避免静默失败误推进交接游标。
          markDelivered();
        }
      } catch (error) {
        signal.throwIfAborted();
        emitOutcome(undefined, true);
        throw error;
      } finally {
        promptIdleTimeout?.dispose();
        promptIdleTimeout = undefined;
        clearTimeout(cancelDeadline);
        signal.removeEventListener('abort', abort);
      }
    } finally {
      prompting = false;
      approvals.abort();
      try {
        if (rpc) {
          const shouldKeepPooled = canPool && !this.stopped && !signal.aborted && rpc.alive &&
            safeToPool && sessionId.length > 0 && !request.worker && this.idleTimeoutMs > 0 && Boolean(pooledInit);
          if (shouldKeepPooled) {
            handlerRef.current = { notify: () => {}, request: async () => cancelled, closed: () => {} };
            const entry: PooledAcpEntry = {
              key: poolKey,
              logicalSessionId: request.sessionId,
              rpc,
              init: pooledInit!,
              handlerRef,
              lastIdleAt: Date.now(),
            };
            this.scheduleIdleDisconnect(entry);
            this.idlePool.set(poolKey, entry);
            // 超出空闲连接上限时仅回收最久未活动连接，保留系统资源回收边界。
            if (this.idlePool.size > this.maxIdleConnections) {
              const oldest = [...this.idlePool.values()]
                .filter(candidate => !this.residentSessions.has(candidate.logicalSessionId))
                .sort((a, b) => a.lastIdleAt - b.lastIdleAt)[0];
              if (oldest && oldest !== entry) {
                if (oldest.idleTimer) clearTimeout(oldest.idleTimer);
                this.idlePool.delete(oldest.key);
                void this.disconnect(oldest.rpc);
              }
            }
          } else {
            await this.disconnect(rpc);
          }
        }
      } finally {
        if (ompOverlay) await removePathWhenReleased(ompOverlay).catch(() => {});
        if (isolatedGeminiDir && ownsIsolatedGeminiDir) {
          await removePathWhenReleased(isolatedGeminiDir);
        }
        await openCodeRuntime?.dispose();
        await geminiRuntime?.dispose();
        await sharedRuntime?.dispose();
      }
    }
  }

  async close() {
    this.stopped = true;
    for (const entry of this.idlePool.values()) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
    }
    this.idlePool.clear();
    this.residentSessions.clear();
    await Promise.allSettled([...this.connections].map(rpc => this.disconnect(rpc)));
  }
}
