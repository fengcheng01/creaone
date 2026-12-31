import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dataHome, expandHostPath, hostPathProtection, realHostPath, within } from '../../platform/paths.ts';
import { removePathWhenReleased } from '../../platform/process.ts';
import type {
  HarnessInfo, HarnessModelOption, HarnessProbeStatus, UpdateHarnessConfigInput,
} from '../../shared/contract.ts';
import { EXPLICIT_REASONING_LEVELS, normalizeExplicitReasoningLevels } from '../../shared/reasoning-capabilities.ts';
import { ApiError, providerFailure } from '../../shared/errors.ts';
import { assessShellCommand } from '../../tools/shell-tool.ts';
import { ORCHESTRATOR_MCP_NAME } from '../orchestrator-mcp.ts';
import { nonNegativeInt } from '../usage-normalize.ts';
import { AcpAdapter } from './acp-adapter.ts';
import {
  CREAONE_SHARED_PROVIDER_ID, CREAONE_SHARED_TOKEN_ENV, prepareOmpSharedModelRuntime,
  type AcpSharedModelRuntime,
} from './acp-shared-model.ts';
import { nativeConfigRevision, nativeConfigRevisionAsync } from './native-config.ts';
import {
  OMP_ACP_ARGS, ompMessages, ompVersionFromOutput,
} from './omp-acp.ts';
import { OmpRpcClient, OmpRpcError } from './omp-rpc.ts';
import { normalizeOmpMessageUsage, ompUsageHasSignal } from './omp-usage.ts';
import { modelOptions, probeCli } from './registry.ts';
import type {
  HarnessAdapter, HarnessSteer, HarnessSteerOutcome, HarnessSteerReceipt, HarnessToolApproval,
  HarnessTurnCallbacks, HarnessTurnRequest,
} from './types.ts';
import { externalCapabilities, object, string, turnPrompt } from './types.ts';
import { isSideEffectToolName } from './turn-outcome.ts';

export type OmpProtocolMode = 'auto' | 'rpc' | 'acp';

export interface OmpAdapterOptions {
  /** 仅高级诊断/回退使用；默认 auto（原生 RPC，启动前握手失败才回退 ACP）。 */
  protocol?: OmpProtocolMode | (() => OmpProtocolMode | undefined);
  sharedStateDir?: string;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  acp?: AcpAdapter;
}

/** 原生 RPC 启动参数：保留 OMP 自身项目配置与认证，只开放已验收的受限工具集。 */
export const OMP_RPC_ARGS: readonly string[] = [
  '--mode', 'rpc', '--approval-mode=always-ask', '--tools=read,grep,glob,todo,bash',
  '--no-extensions', '--no-title',
];
const OMP_PROBE_RPC_ARGS: readonly string[] = [...OMP_RPC_ARGS, '--no-session'];
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const APPROVAL_TITLE_RE = /^Allow tool:\s*([^\r\n]+)\r?\n([\s\S]*)$/u;
const ONE_WAY_UI_METHODS = new Set(['cancel', 'notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text', 'open_url']);
const READ_ONLY_TOOL_NAMES = new Set(['read', 'grep', 'glob', 'todo']);
const TOOL_PLACEHOLDER = 'Oh My Pi 未提供可执行工具名';
const MAX_SESSION_FILES = 2000;

/** 仅用于把“原生 RPC 在提示发出前失败”与执行后的失败分开，确保只在安全窗口回退 ACP。 */
class OmpBeforeExecutionError extends Error {
  readonly original: unknown;
  constructor(original: unknown) {
    super('OMP RPC 在任务开始前不可用');
    this.name = 'OmpBeforeExecutionError';
    this.original = original;
  }
}

type PendingSteer = {
  content: string;
  settled: PromiseWithResolvers<HarnessSteerOutcome>;
  receiptResolved: boolean;
  reply?: { resolve: (receipt: HarnessSteerReceipt) => void; reject: (error: unknown) => void };
};

type ApprovalRiskLevel = NonNullable<HarnessToolApproval['riskLevel']>;

function safeRealPath(path: string): string | null {
  try {
    return realHostPath(path);
  } catch {
    return null;
  }
}

function sanitizeDiagnostic(text: string, limit = 400) {
  const cleaned = text
    .replace(/\b(Bearer)\s+[^\s"']+/giu, '$1 [已脱敏]')
    .replace(/\b(api[-_ ]?key|access[-_ ]?token|authorization|password|secret|token)\b(\s*[:=]\s*)[^\s,;]+/giu,
      '$1$2[已脱敏]')
    .replace(/\b(?:sk|pk)-[A-Za-z0-9_-]{8,}\b/giu, '[已脱敏]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/gu, '[已脱敏]')
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned.length > limit ? cleaned.slice(-limit) : cleaned;
}

function errorText(error: unknown, fallback = ''): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message || fallback;
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    return string(record.message) || string(record.error) || string(record.reason) || fallback;
  }
  return fallback;
}

function errorWithStatus(message: string, status?: unknown) {
  const result = new Error(message) as Error & { statusCode?: number };
  const numericStatus = typeof status === 'number' && Number.isSafeInteger(status) ? status : undefined;
  const parsedStatus = numericStatus ?? (() => {
    const match = /(?:HTTP\s*)?([45]\d\d)\b/iu.exec(message);
    return match ? Number(match[1]) : undefined;
  })();
  if (parsedStatus !== undefined) result.statusCode = parsedStatus;
  return result;
}

function promptErrorObject(raw: unknown) {
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    const nested = record.error && typeof record.error === 'object' ? record.error as Record<string, unknown> : undefined;
    const message = string(record.errorMessage) || string(record.message) ||
      string(record.error) || string(nested?.errorMessage) || string(nested?.message) || '模型请求失败';
    return errorWithStatus(message, record.errorStatus ?? record.httpStatus ?? record.statusCode ?? record.status ?? nested?.httpStatus ?? nested?.statusCode);
  }
  return errorWithStatus(errorText(raw, '模型请求失败'));
}

function signalFailure(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : new ApiError(50001, 'Oh My Pi 本轮已停止');
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signalFailure(signal));
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const abort = () => rejectPromise(signalFailure(signal));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', abort); resolvePromise(value); },
      error => { signal.removeEventListener('abort', abort); rejectPromise(error); },
    );
  });
}

function modelDisplayKey(model: Record<string, unknown>) {
  const provider = string(model.provider);
  const id = string(model.id);
  if (!id) return '';
  if (!provider) return id;
  return id.startsWith(`${provider}/`) ? id : `${provider}/${id}`;
}

function modelMatchesTarget(model: Record<string, unknown>, target: { provider: string; modelId: string }) {
  const provider = string(model.provider);
  const id = string(model.id);
  if (!id) return false;
  const normalizedId = id.replaceAll('\\', '/');
  const normalizedTarget = target.modelId.replaceAll('\\', '/');
  const normalizedProvider = target.provider.replaceAll('\\', '/');
  if (provider) {
    const bare = normalizedId.startsWith(`${provider}/`)
      ? normalizedId.slice(provider.length + 1) : normalizedId;
    return provider === normalizedProvider &&
      (bare === normalizedTarget || normalizedId === normalizedTarget);
  }
  return normalizedId === normalizedTarget || normalizedId === `${normalizedProvider}/${normalizedTarget}`;
}

function parseOmpModels(raw: unknown): HarnessModelOption[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(object(raw).models) ? object(raw).models as unknown[] : [];
  const seen = new Map<string, HarnessModelOption>();
  for (const entry of list) {
    const model = object(entry);
    const provider = string(model.provider);
    const bareId = string(model.id);
    if (!bareId) continue;
    const bare = bareId.startsWith(`${provider}/`) ? bareId.slice(provider.length + 1) : bareId;
    const id = provider ? `${provider}/${bare}` : bareId;
    if (seen.has(id)) continue;
    const contextWindow = nonNegativeInt(model.contextWindow);
    let supportedReasoningLevels: HarnessModelOption['supportedReasoningLevels'];
    if (model.reasoning === true) {
      const thinking = object(model.thinking);
      const candidates = Array.isArray(thinking.efforts)
        ? thinking.efforts.map(string).filter(Boolean)
        : Object.keys(object(thinking.effortMap));
      const normalized = normalizeExplicitReasoningLevels(candidates);
      supportedReasoningLevels = normalized.length ? normalized : [...EXPLICIT_REASONING_LEVELS];
    }
    seen.set(id, {
      id,
      label: string(model.name) || id,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(supportedReasoningLevels?.length ? { supportedReasoningLevels } : {}),
    });
  }
  return [...seen.values()];
}

function messageContentText(message: Record<string, unknown>) {
  const content = message.content;
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : [])
    .map(block => object(block))
    .filter(block => string(block.type) === 'text')
    .map(block => string(block.text))
    .join('');
}

function messageReasoningText(message: Record<string, unknown>) {
  return (Array.isArray(message.content) ? message.content : [])
    .map(block => object(block))
    .filter(block => string(block.type) === 'thinking')
    .map(block => string(block.thinking) || string(block.text))
    .join('');
}

function messageCreatedAt(message: Record<string, unknown>) {
  const raw = message.timestamp ?? message.createdAt;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const date = new Date(raw < 1e12 ? raw * 1000 : raw);
    if (Number.isFinite(date.getTime())) return date.toISOString();
  }
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function ompToolMeta(name: string): { toolName: string; riskLevel: ApprovalRiskLevel } {
  if (name === 'bash') return { toolName: 'run_shell', riskLevel: 'L3' };
  if (READ_ONLY_TOOL_NAMES.has(name)) return { toolName: name, riskLevel: 'L1' };
  return { toolName: name || TOOL_PLACEHOLDER, riskLevel: 'L2' };
}

function resolveApprovalDirectory(defaultCwd?: string, rawDir?: string, worktreeRoot?: string) {
  const workspaceAbs = defaultCwd ? resolve(defaultCwd) : undefined;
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

function shellApproval(
  command: string,
  rawCwd: string,
  callId: string,
  request: HarnessTurnRequest,
): { approval: HarnessToolApproval; hardDeny: boolean } {
  const isReadOnly = request.permissionCap === 'read_only' ||
    ((request.depth ?? 0) > 0 && (request.worker?.mode ?? 'read_only') === 'read_only');
  const worktreeRoot = request.worker?.worktreeRoot ?? (isReadOnly ? request.cwd : undefined);
  const worktreeReal = worktreeRoot ? (safeRealPath(resolve(worktreeRoot)) ?? resolve(worktreeRoot)) : undefined;
  const { effectiveCwd, cwdOutsideWorkspace, cwdProtected } = resolveApprovalDirectory(request.cwd, rawCwd, worktreeRoot);
  let hardDeny = false;
  let riskLevel: ApprovalRiskLevel = 'L3';
  let outsideWorkspace = false;
  let allowSession: boolean | undefined;
  let guardrail: HarnessToolApproval['guardrail'];
  let guardrailReason: string | undefined;
  if (cwdProtected) {
    hardDeny = true;
    riskLevel = 'L3';
    outsideWorkspace = true;
    allowSession = false;
    guardrail = 'force_confirm';
    guardrailReason = '命令工作目录触及受保护路径，已直接拒绝';
  } else if (!effectiveCwd) {
    hardDeny = true;
    riskLevel = 'L3';
    outsideWorkspace = true;
    allowSession = false;
    guardrail = 'force_confirm';
    guardrailReason = '无法确认 OMP 命令执行目录';
  } else {
    const assessment = assessShellCommand(command, effectiveCwd, dataHome(), worktreeReal);
    outsideWorkspace = Boolean(cwdOutsideWorkspace || assessment.outsideWorkspace);
    if (assessment.guardrail === 'hard_deny') {
      hardDeny = true;
      riskLevel = 'L3';
      allowSession = false;
      guardrail = 'force_confirm';
      guardrailReason = assessment.guardrailReason;
    } else if (assessment.guardrail === 'force_confirm') {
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
      if (riskLevel === 'L1') riskLevel = 'L2';
      allowSession = false;
    }
  }
  return {
    hardDeny,
    approval: {
      callId,
      toolName: 'run_shell',
      riskLevel,
      commandOrPath: command,
      ...(rawCwd ? { cwd: effectiveCwd } : {}),
      ...(outsideWorkspace ? { outsideWorkspace: true } : {}),
      ...(allowSession !== undefined ? { allowSession } : {}),
      ...(guardrail ? { guardrail, guardrailReason } : {}),
    },
  };
}

function otherToolApproval(
  toolNameRaw: string,
  detail: string,
  rawCwd: string,
  callId: string,
  request: HarnessTurnRequest,
): { approval: HarnessToolApproval; hardDeny: boolean } {
  const toolName = toolNameRaw.toLowerCase();
  const isReadOnly = request.permissionCap === 'read_only' ||
    ((request.depth ?? 0) > 0 && (request.worker?.mode ?? 'read_only') === 'read_only');
  const worktreeRoot = request.worker?.worktreeRoot ?? (isReadOnly ? request.cwd : undefined);
  if (READ_ONLY_TOOL_NAMES.has(toolName)) {
    const path = detail.trim().replace(/^(?:Path|File|Target):\s*/iu, '').trim() || '.';
    if (/[\r\n\0]/u.test(path)) {
      return {
        hardDeny: true,
        approval: {
          callId, toolName: toolNameRaw, riskLevel: 'L3', commandOrPath: path,
          allowSession: false, guardrail: 'force_confirm', guardrailReason: '工具参数包含控制字符，已直接拒绝',
        },
      };
    }
    const workspaceReal = safeRealPath(resolve(request.cwd)) ?? resolve(request.cwd);
    const worktreeReal = worktreeRoot ? (safeRealPath(resolve(worktreeRoot)) ?? resolve(worktreeRoot)) : undefined;
    const candidate = resolve(workspaceReal, expandHostPath(path));
    const resolvedPath = safeRealPath(candidate) ?? candidate;
    const outsideWorkspace = !within(workspaceReal, resolvedPath) ||
      Boolean(hostPathProtection(resolvedPath, dataHome(), worktreeReal));
    return {
      hardDeny: false,
      approval: {
        callId, toolName: toolNameRaw, riskLevel: outsideWorkspace ? 'L2' : 'L1', commandOrPath: path,
        ...(rawCwd ? { cwd: rawCwd } : {}),
        ...(outsideWorkspace ? { outsideWorkspace: true, allowSession: false } : {}),
      },
    };
  }
  if (/^(?:write|edit|delete|move|apply_patch|write_file|edit_file|create_file)$/iu.test(toolName)) {
    const lines = detail.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
    const labelled = lines.filter(line => /^(?:Path|File|Target):/iu.test(line));
    const paths = labelled.length ? labelled : lines;
    const cleaned = paths.map(line => line.replace(/^(?:Path|File|Target):\s*/iu, '').trim()).filter(Boolean);
    if (!cleaned.length || cleaned.some(path => /[\r\n\0]/u.test(path))) {
      return {
        hardDeny: false,
        approval: {
          callId, toolName: toolNameRaw, riskLevel: 'L3',
          commandOrPath: `${toolNameRaw}（目标路径未知）`, allowSession: false,
          guardrail: 'force_confirm', guardrailReason: 'OMP 未提供明确的写入文件路径，须逐次确认',
        },
      };
    }
    const workspaceReal = safeRealPath(resolve(request.cwd)) ?? resolve(request.cwd);
    const worktreeReal = worktreeRoot ? (safeRealPath(resolve(worktreeRoot)) ?? resolve(worktreeRoot)) : undefined;
    let outsideWorkspace = false;
    for (const path of cleaned) {
      const candidate = resolve(workspaceReal, expandHostPath(path));
      const existing = safeRealPath(candidate);
      const resolvedPath = existing ?? candidate;
      if (hostPathProtection(resolvedPath, dataHome(), worktreeReal)) {
        return {
          hardDeny: true,
          approval: {
            callId, toolName: toolNameRaw, riskLevel: 'L3', commandOrPath: cleaned.join('\n'),
            cwd: request.cwd, outsideWorkspace: true, allowSession: false, guardrail: 'force_confirm',
            guardrailReason: '写入路径触及受保护路径，已直接拒绝',
          },
        };
      }
      if (!within(workspaceReal, resolvedPath)) outsideWorkspace = true;
    }
    return {
      hardDeny: false,
      approval: {
        callId, toolName: toolNameRaw, riskLevel: 'L2', commandOrPath: cleaned.join('\n'), cwd: request.cwd,
        writePaths: cleaned, ...(outsideWorkspace ? { outsideWorkspace: true } : {}),
        ...(outsideWorkspace ? { allowSession: false } : {}),
      },
    };
  }
  return {
    hardDeny: false,
    approval: {
      callId, toolName: toolNameRaw, riskLevel: 'L3', commandOrPath: detail.trim() || toolNameRaw,
      allowSession: false, guardrail: 'force_confirm',
      guardrailReason: 'OMP 请求了对未验收工具的授权，须逐次确认',
    },
  };
}

function findSessionFile(sessionId: string, roots: Array<string | undefined>) {
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  const seen = new Set<string>();
  let visited = 0;
  const walk = (directory: string, depth: number): string | undefined => {
    if (depth > 5 || visited >= MAX_SESSION_FILES) return undefined;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      if (visited >= MAX_SESSION_FILES) return undefined;
      visited++;
      const full = join(directory, entry.name);
      if (entry.isFile()) {
        if (entry.name === `${sessionId}.jsonl` || entry.name.endsWith(`_${sessionId}.jsonl`)) return full;
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        const found = walk(full, depth + 1);
        if (found) return found;
      }
    }
    return undefined;
  };
  for (const root of roots) {
    if (!root || seen.has(root)) continue;
    seen.add(root);
    try {
      if (!lstatSync(root).isDirectory()) continue;
    } catch {
      continue;
    }
    const found = walk(root, 0);
    if (found) return found;
  }
  return undefined;
}

export class OmpAdapter implements HarnessAdapter {
  readonly id = 'omp';
  readonly name = 'Oh My Pi';
  // 延续现有 OMP 卡片与预设立场（设置中仍只显示一个 Oh My Pi 入口）；协议细节由 protocol 字段暴露。
  readonly kind = 'acp' as const;
  readonly resumeFallbackHandoff = true;
  readonly deferredResumeFallback = true;
  readonly capabilities = {
    ...externalCapabilities,
    supportsResume: true,
    supportsSteering: true,
    canInjectMcp: false,
    supportsWriteWorker: false,
  };
  private readonly home: string;
  private readonly acp: AcpAdapter;
  private readonly sharedStateDir: string;
  private readonly options: OmpAdapterOptions;

  constructor(home: string, options: OmpAdapterOptions = {}) {
    this.home = home;
    this.options = options;
    this.sharedStateDir = options.sharedStateDir ?? join(home, 'omp-shared-sessions');
    this.acp = options.acp ?? new AcpAdapter({
      id: 'omp',
      name: this.name,
      command: 'omp',
      args: [...OMP_ACP_ARGS],
      presetId: 'omp',
      sharedStateDir: this.sharedStateDir,
    });
  }

  nativeConfigRevision() {
    return nativeConfigRevision(this.id);
  }

  nativeConfigRevisionAsync(_config: UpdateHarnessConfigInput, timeoutMs?: number) {
    return nativeConfigRevisionAsync(this.id, process.env, timeoutMs);
  }

  private resolveMode(configured?: OmpProtocolMode): OmpProtocolMode {
    const option = typeof this.options.protocol === 'function' ? this.options.protocol() : this.options.protocol;
    const env = process.env.CREAONE_OMP_PROTOCOL_MODE ?? process.env.CREAONE_OMP_PROTOCOL;
    const value = configured ?? option ?? env;
    return value === 'rpc' || value === 'acp' || value === 'auto' ? value : 'auto';
  }

  private baseIdentity(info: HarnessInfo, args: readonly string[] = OMP_RPC_ARGS): HarnessInfo {
    return {
      ...info,
      kind: 'acp',
      command: 'omp',
      args: [...args],
      presetId: 'omp',
      envKeys: info.envKeys ?? [],
    };
  }

  private unavailableInfo(info: HarnessInfo, configuredPath: string): HarnessInfo {
    const base = this.baseIdentity(info);
    if (info.executablePath) {
      const status: HarnessProbeStatus = 'launch_failed';
      return { ...base, available: false, authenticated: false, nativeAuthenticated: false, probeStatus: status };
    }
    if (configuredPath.trim()) {
      return {
        ...base, available: false, authenticated: false, nativeAuthenticated: false,
        probeStatus: 'path_invalid', reason: ompMessages.pathInvalid(configuredPath.trim()),
      };
    }
    return {
      ...base, available: false, authenticated: false, nativeAuthenticated: false,
      probeStatus: 'not_installed', reason: ompMessages.notInstalled,
    };
  }

  private async acpProbeInfo(config: UpdateHarnessConfigInput, signal: AbortSignal, notice: string) {
    const info = await this.acp.probe(config, signal);
    return {
      ...info,
      ...(info.available ? { protocol: 'omp-acp' as const } : {}),
      compatibilityNotice: notice,
    };
  }

  private async inspectRpc(
    executable: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    cwd: string,
    signal: AbortSignal,
  ): Promise<{ protocolVersion: number; state: Record<string, unknown>; models: HarnessModelOption[]; hostTools: boolean }> {
    const client = new OmpRpcClient({
      executable,
      args: [...args],
      cwd,
      env,
      signal,
      readyTimeoutMs: this.options.readyTimeoutMs ?? 12_000,
      requestTimeoutMs: this.options.requestTimeoutMs ?? 15_000,
    });
    let state: Record<string, unknown> = {};
    let models: HarnessModelOption[] = [];
    let hostTools = false;
    try {
      await client.start();
      const negotiation = await client.negotiateProtocol(2);
      try {
        await client.request('set_host_tools', { tools: [] }, { id: 'host_tools', timeoutMs: 10_000 });
        hostTools = true;
      } catch (error) {
        if (!(error instanceof OmpRpcError && error.kind === 'response')) throw error;
      }
      let stateError: unknown;
      let modelsError: unknown;
      try {
        state = object(await client.request('get_state', {}, { id: 'state', timeoutMs: 15_000 }));
      } catch (error) {
        stateError = error;
        if (!(error instanceof OmpRpcError && error.kind === 'response')) throw error;
      }
      try {
        const data = await client.request('get_available_models', {}, { id: 'models', timeoutMs: 20_000 });
        models = parseOmpModels(data);
      } catch (error) {
        modelsError = error;
        if (!(error instanceof OmpRpcError && error.kind === 'response')) throw error;
      }
      if (stateError && modelsError) throw stateError;
      signal.throwIfAborted();
      return { protocolVersion: negotiation.version, state, models, hostTools };
    } finally {
      await client.close().catch(() => {});
    }
  }

  private async inspectSyntheticRpc(executable: string, signal: AbortSignal) {
    const directory = mkdtempSync(join(tmpdir(), 'creaone-omp-rpc-probe-'));
    try {
      writeFileSync(join(directory, 'models.json'), JSON.stringify({
        providers: {
          [CREAONE_SHARED_PROVIDER_ID]: {
            baseUrl: 'http://127.0.0.1:9/v1',
            api: 'openai-completions',
            apiKey: 'CREAONE_OMP_PROBE_TOKEN',
            models: [{
              id: 'probe', name: 'probe', reasoning: false, contextWindow: 128_000, maxTokens: 8_192,
            }],
          },
        },
      }), { mode: 0o600 });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PI_CODING_AGENT_DIR: directory,
        CREAONE_OMP_PROBE_TOKEN: 'probe-token',
      };
      return await this.inspectRpc(executable, [...OMP_PROBE_RPC_ARGS, '--model', `${CREAONE_SHARED_PROVIDER_ID}/probe`],
        env, homedir(), signal);
    } finally {
      await removePathWhenReleased(directory).catch(() => {});
    }
  }

  private async probeNativeRpc(
    baseInfo: HarnessInfo,
    config: UpdateHarnessConfigInput,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; info: HarnessInfo; reason: string }> {
    const executable = baseInfo.executablePath!;
    const configuredDefault = config.defaultModel ?? '';
    let firstError: unknown;
    try {
      const result = await this.inspectRpc(executable, OMP_PROBE_RPC_ARGS, process.env, homedir(), signal);
      const currentModel = modelDisplayKey(object(result.state.model));
      const defaultModel = configuredDefault || currentModel || result.models[0]?.id || '';
      const authenticated = result.models.length > 0;
      return {
        ok: true,
        reason: '',
        info: {
          ...this.baseIdentity(baseInfo),
          available: true,
          authenticated,
          nativeAuthenticated: authenticated,
          defaultModel,
          models: modelOptions(result.models, defaultModel),
          capabilities: {
            ...baseInfo.capabilities,
            canInjectMcp: result.hostTools,
            supportsOfficeAndBrowser: result.hostTools,
          },
          reason: authenticated ? null : '请在 OMP 中登录或选择 CreaOne 共享模型',
          probeStatus: authenticated ? 'ready' : 'auth_or_model_failed',
          protocol: 'omp-rpc',
          protocolVersion: result.protocolVersion,
        },
      };
    } catch (error) {
      if (signal.aborted) throw signalFailure(signal);
      firstError = error;
    }
    try {
      const synthetic = await this.inspectSyntheticRpc(executable, signal);
      return {
        ok: true,
        reason: '',
        info: {
          ...this.baseIdentity(baseInfo),
          available: true,
          authenticated: false,
          nativeAuthenticated: false,
          defaultModel: configuredDefault,
          models: modelOptions([], configuredDefault),
          capabilities: {
            ...baseInfo.capabilities,
            canInjectMcp: synthetic.hostTools,
            supportsOfficeAndBrowser: synthetic.hostTools,
          },
          reason: '请在 OMP 中登录或选择 CreaOne 共享模型',
          probeStatus: 'auth_or_model_failed',
          protocol: 'omp-rpc',
          protocolVersion: synthetic.protocolVersion,
        },
      };
    } catch (syntheticError) {
      if (signal.aborted) throw signalFailure(signal);
      const detail = sanitizeDiagnostic(errorText(syntheticError, errorText(firstError, '未知错误')));
      const reason = `原生 RPC 握手或命令失败：${detail || '未知错误'}`;
      return {
        ok: false,
        reason,
        info: {
          ...this.baseIdentity(baseInfo),
          available: false,
          authenticated: false,
          nativeAuthenticated: false,
          defaultModel: configuredDefault,
          models: modelOptions([], configuredDefault),
          reason,
          probeStatus: 'handshake_failed',
          capabilities: { ...baseInfo.capabilities },
        },
      };
    }
  }

  async probe(config: UpdateHarnessConfigInput, signal: AbortSignal): Promise<HarnessInfo> {
    const info = await this.probeConfigured(config, signal);
    return { ...info, protocolPreference: this.resolveMode(config.protocol) };
  }

  private async probeConfigured(config: UpdateHarnessConfigInput, signal: AbortSignal): Promise<HarnessInfo> {
    const mode = this.resolveMode(config.protocol);
    if (mode === 'acp') {
      return this.acpProbeInfo(config, signal, '当前在高级设置中选择兼容 ACP 协议（未启用 OMP 原生 RPC）');
    }
    const baseInfo = await probeCli(this, 'omp', config, false, signal, {
      foreign: raw => ompVersionFromOutput(raw) ? undefined : ompMessages.wrongEntry,
    });
    if (!baseInfo.available || !baseInfo.executablePath) {
      const unavailable = this.unavailableInfo(baseInfo, config.executablePath ?? '');
      if (mode === 'auto') {
        const acp = await this.acp.probe(config, signal);
        if (acp.available) {
          return { ...acp, protocol: 'omp-acp', compatibilityNotice: `原生 RPC 不可用（${unavailable.reason ?? '未找到 OMP'}），当前使用兼容 ACP 协议` };
        }
      }
      return unavailable;
    }
    const native = await this.probeNativeRpc(baseInfo, config, signal);
    if (native.ok || mode === 'rpc') return native.info;
    const acpNotice = `已检测到 OMP，但原生 RPC 不可用（${native.reason}），当前使用兼容 ACP 协议；不会切换到其他 Agent 或模型`;
    const acp = await this.acpProbeInfo(config, signal, acpNotice);
    if (acp.available) return acp;
    return {
      ...native.info,
      reason: `${native.info.reason ?? '原生 RPC 不可用'}；兼容 ACP 也不可用：${acp.reason ?? '未知原因'}`,
      compatibilityNotice: `${acpNotice}；兼容 ACP 探测失败：${acp.reason ?? '未知原因'}`,
      probeStatus: acp.probeStatus ?? native.info.probeStatus,
    };
  }

  private modelFailure(
    error: unknown,
    fallback: string,
    target: string,
    route: HarnessTurnRequest['modelRoute'],
  ) {
    const rawDetail = sanitizeDiagnostic(errorText(error, fallback)) || fallback;
    const failure = providerFailure(error, fallback);
    const combined = failure.message.includes(rawDetail) ? failure.message : `${failure.message}（${rawDetail}）`;
    if (route) {
      return new ApiError(
        failure.code,
        `${this.name} 使用 CreaOne 共享模型「${route.modelId}」失败：${combined}（未回退到原生模型，请检查模型连接后重试）`,
      );
    }
    const recovery = /鉴权|登录|api key|credential|unauthori[sz]ed|401|403/iu.test(combined)
      ? '。请检查 OMP 的模型登录与凭据，或在设置中为 OMP 选择 CreaOne 模型'
      : '';
    return new ApiError(failure.code, `${this.name} 使用${target}失败：${combined}${recovery}`);
  }

  private rpcFailure(
    error: OmpRpcError,
    request: HarnessTurnRequest,
    target: string,
  ): ApiError {
    const route = request.modelRoute;
    if (error.kind === 'response') {
      return this.modelFailure(error, 'Oh My Pi 拒绝了请求，请检查登录状态与所选模型', target, route);
    }
    const diagnostic = sanitizeDiagnostic(error.stderr
      ? `${error.message}（${error.stderr}）`
      : error.message);
    if (error.kind === 'timeout') {
      return new ApiError(50001, `等待 Oh My Pi 响应超时：${diagnostic}`);
    }
    if (error.kind === 'disconnected' || error.kind === 'closed' || error.kind === 'aborted') {
      return new ApiError(50001, `Oh My Pi RPC 连接已中断：${diagnostic || '进程意外退出'}`);
    }
    return new ApiError(50001, `Oh My Pi RPC 协议失败：${diagnostic || '未知错误'}`);
  }

  async run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks) {
    const mode = this.resolveMode();
    if (mode === 'acp') {
      return this.acp.run(request, callbacks);
    }
    if (mode === 'rpc') {
      return this.runRpc(request, callbacks, false);
    }
    try {
      return await this.runRpc(request, callbacks, true);
    } catch (error) {
      if (!(error instanceof OmpBeforeExecutionError)) throw error;
      return this.acp.run(request, callbacks);
    }
  }

  private async runRpc(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks, allowAcpFallback: boolean) {
    const { signal, cwd } = request;
    signal.throwIfAborted();
    if (!request.executablePath) throw new ApiError(40001, '未找到 Oh My Pi，请先安装或配置可执行文件');
    const route = request.modelRoute;
    if (route && route.expiresAt <= Date.now()) {
      throw new ApiError(40901, `${this.name} 使用 CreaOne 共享模型「${route.modelId}」失败：本机模型票据已过期（未回退到原生模型，请检查模型连接后重试）`);
    }
    const isReadOnlyTurn = request.permissionCap === 'read_only' ||
      ((request.depth ?? 0) > 0 && (request.worker?.mode ?? 'read_only') === 'read_only');
    const depth = request.depth ?? 0;
    const isWorkerSession = Boolean(request.worker) || depth > 0;

    let client: OmpRpcClient | undefined;
    let sharedRuntime: AcpSharedModelRuntime | undefined;
    let mcpClients: Client[] = [];
    let sessionDir: string | undefined;
    let persistentSharedSessionsDir: string | undefined;
    let args = [...OMP_RPC_ARGS];

    let promptId = 'prompt';
    let promptAttempted = false;
    let promptAcknowledged = false;
    let promptLocalComplete = false;
    let promptResult: { status: string; agentInvoked: boolean; sessionSettled: boolean; error?: unknown } | undefined;
    let sessionSettledSeen = false;
    let finished = false;
    let terminalDone = false;
    let outcomeEmitted = false;
    let sessionId = '';
    let boundSessionId = '';
    let delivered = false;
    let started = false;
    let failure: ApiError | undefined;
    let lastStopReason: string | undefined;
    let observedModel: Record<string, unknown> = {};
    let modelTarget: { provider: string; modelId: string } | undefined;
    let contextWindow: number | undefined;
    let effectiveTextLength = 0;
    let effectiveReasoningLength = 0;
    let toolCallCount = 0;
    let toolResultCount = 0;
    let sideEffectToolCount = 0;
    let hostToolSucceeded = 0;
    let lateEventsDropped = 0;
    let messageSequence = 0;
    let toolSequence = 0;
    let hostCancelSequence = 0;
    let abortPromise: Promise<unknown> | undefined;
    let abortHandled = false;
    let localMcp = false;
    let handoffPrefix = request.handoffPrefix;
    let sessionResumed = false;
    let resumeNeedsFresh = false;
    let bound = false;
    let steerSequence = 0;
    let acceptingSteers = false;
    const eventCounts: Record<string, number> = {};
    const startedMessages = new Set<string>();
    const endedMessages = new Set<string>();
    const streamedTextMessages = new Set<string>();
    const streamedThinkingMessages = new Set<string>();
    const usageRequestIds = new Set<string>();
    const activeTools = new Map<string, { toolName: string; riskLevel: ApprovalRiskLevel }>();
    const completedTools = new Set<string>();
    const failedToolIds = new Set<string>();
    const metrics = new Set<string>();
    const evidenceMessages: Array<{ id: string; role: 'user' | 'assistant'; createdAt?: string }> = [];
    const evidenceIds = new Set<string>();
    const steers = new Map<string, PendingSteer>();
    const hostToolBindings = new Map<string, { client: Client; toolName: string; serverName: string }>();
    const activeHostCalls = new Map<string, { controller: AbortController; toolCallId: string; cancelSent: boolean }>();
    const handledUiResponses = new Map<string, Record<string, unknown>>();
    const handledHostCalls = new Map<string, Record<string, unknown>>();
    const approvalControllers = new Map<string, AbortController>();
    const approvalDecisions = new Map<string, { fingerprint: string; approved: boolean }>();
    let usageInput = 0;
    let usageUncached = 0;
    let usageOutput = 0;
    let usageCacheRead = 0;
    let usageCacheWrite = 0;
    let anyInput = false;
    let anyUncached = false;
    let anyOutput = false;
    let anyCacheRead = false;
    let anyCacheWrite = false;
    let latestContextTokens: number | undefined;
    let activeAssistantId = '';

    const terminal = Promise.withResolvers<void>();
    terminal.promise.catch(() => {});
    let removeAbort: (() => void) | undefined;

    const ensureMetric = (requestId: string) => {
      if (!requestId || metrics.has(requestId)) return;
      metrics.add(requestId);
      callbacks.metric?.({ type: 'start', requestId, source: 'adapter' });
    };
    const finishMetric = (requestId: string, outcome: 'complete' | 'cancelled' | 'error') => {
      if (!metrics.delete(requestId)) return;
      callbacks.metric?.({ type: 'finish', requestId, outcome });
    };
    const finishAllMetrics = (outcome: 'complete' | 'cancelled' | 'error') => {
      for (const requestId of [...metrics]) finishMetric(requestId, outcome);
    };

    const addEvidence = (id: string, role: 'user' | 'assistant', message: Record<string, unknown>) => {
      if (!id || evidenceIds.has(id)) return;
      evidenceIds.add(id);
      const createdAt = messageCreatedAt(message);
      evidenceMessages.push({ id, role, ...(createdAt ? { createdAt } : {}) });
    };
    const publishEvidence = () => {
      if (!boundSessionId || !delivered) return;
      callbacks.sourceEvidence?.({
        externalSessionId: boundSessionId,
        nativeTurnId: promptId,
        messages: evidenceMessages.map(item => ({ ...item })),
      });
    };
    const markDelivered = () => {
      if (delivered) return;
      delivered = true;
      callbacks.delivered?.();
      publishEvidence();
    };

    const finishSteers = (outcome: HarnessSteerOutcome) => {
      for (const pending of steers.values()) {
        if (!pending.receiptResolved && pending.reply) {
          pending.receiptResolved = true;
          pending.settled.resolve('uncertain');
          pending.reply.resolve({ receipt: 'unknown', settled: pending.settled.promise });
          pending.reply = undefined;
        } else {
          pending.settled.resolve(outcome);
        }
      }
      steers.clear();
    };

    const finishTerminal = (ok: boolean, error?: unknown) => {
      if (terminalDone) return;
      terminalDone = true;
      finished = true;
      acceptingSteers = false;
      callbacks.setSteer?.(undefined);
      if (ok) {
        finishSteers('missed');
        terminal.resolve();
      } else {
        finishSteers('uncertain');
        terminal.reject(error ?? new ApiError(50001, 'Oh My Pi 本轮已终止'));
      }
    };

    const checkTerminal = () => {
      if (terminalDone || !promptAttempted || !promptAcknowledged) return;
      let ready = false;
      if (promptResult) {
        if (promptResult.status !== 'completed') ready = true;
        else if (promptResult.sessionSettled !== false || sessionSettledSeen) ready = true;
      } else if (promptLocalComplete) {
        ready = true;
      }
      if (ready) finishTerminal(true);
    };

    const emitOutcome = (isError?: boolean, extra: { stderrSummary?: string } = {}) => {
      if (outcomeEmitted) return;
      outcomeEmitted = true;
      const unsettled = [...activeTools.keys()];
      const cancelledIds = signal.aborted && unsettled.length ? unsettled : undefined;
      callbacks.reportOutcome?.({
        confirmedStarted: started || promptResult?.agentInvoked === true,
        eventCounts: { ...eventCounts },
        effectiveTextLength,
        effectiveReasoningLength,
        toolCallCount,
        toolResultCount,
        sideEffectToolCount,
        ...(unsettled.length ? { unsettledToolCallIds: unsettled } : {}),
        ...(failedToolIds.size ? { failedToolCallIds: [...failedToolIds] } : {}),
        ...(cancelledIds ? { cancelledToolCallIds: cancelledIds } : {}),
        ...(lastStopReason ? { stopReason: lastStopReason } : {}),
        ...(isError !== undefined ? { isError } : {}),
        ...(lateEventsDropped ? { lateEventsDropped } : {}),
        ...(extra.stderrSummary ? { stderrSummary: extra.stderrSummary } : {}),
      });
    };

    const sendFrame = async (frame: Record<string, unknown>) => {
      try {
        if (client?.alive) await client.send(frame);
      } catch {
        // 连接已断开时发送应答失败不应覆盖主流程错误。
      }
    };

    const handleHostToolCall = async (event: Record<string, unknown>) => {
      const callId = string(event.id);
      const toolCallId = string(event.toolCallId) || callId;
      const toolName = string(event.toolName);
      const toolArgs = object(event.arguments);
      if (!callId) return;
      const cachedHost = handledHostCalls.get(callId);
      if (cachedHost) {
        await sendFrame(cachedHost);
        return;
      }
      if (activeHostCalls.has(callId)) return;
      const binding = hostToolBindings.get(toolName);
      const controller = new AbortController();
      const active = { controller, toolCallId, cancelSent: false };
      activeHostCalls.set(callId, active);
      const cancelHost = () => {
        if (active.cancelSent) return;
        active.cancelSent = true;
        controller.abort();
        if (client?.alive) {
          void client.send({ type: 'host_tool_cancel', id: `host_cancel_${++hostCancelSequence}`, targetId: callId })
            .catch(() => {});
        }
      };
      const onTurnAbort = () => cancelHost();
      signal.addEventListener('abort', onTurnAbort, { once: true });
      const sendHostResult = async (result: Record<string, unknown>, isError: boolean) => {
        if (controller.signal.aborted || signal.aborted) return;
        const frame = {
          type: 'host_tool_result', id: callId, result,
          ...(isError ? { isError: true } : {}),
        };
        if (handledHostCalls.size > 500) handledHostCalls.clear();
        handledHostCalls.set(callId, frame);
        await sendFrame(frame);
      };
      try {
        if (!binding) {
          await sendHostResult({
            content: [{ type: 'text', text: `Host tool "${toolName}" is not registered` }],
            details: {},
          }, true);
          return;
        }
        const combined = AbortSignal.any([signal, controller.signal]);
        let approved = localMcp && binding.serverName === ORCHESTRATOR_MCP_NAME &&
          (!isReadOnlyTurn || binding.toolName === 'read_session_history');
        if (!approved) {
          if (request.worker) callbacks.approvalPending?.();
          try {
            approved = await callbacks.approve({
              callId: toolCallId,
              toolName: binding.toolName,
              riskLevel: 'L2',
              commandOrPath: toolName,
              kind: 'mcp',
              mcpServerId: binding.serverName,
            }, combined);
          } catch {
            approved = false;
          } finally {
            if (request.worker) callbacks.approvalSettled?.();
          }
        }
        if (combined.aborted) {
          cancelHost();
          return;
        }
        if (!approved) {
          await sendHostResult({
            content: [{ type: 'text', text: `Host tool "${toolName}" was denied by CreaOne approval` }],
            details: {},
          }, true);
          return;
        }
        const result = await binding.client.callTool(
          { name: binding.toolName, arguments: toolArgs },
          undefined,
          { signal: combined, timeout: 250_000 },
        );
        if (controller.signal.aborted || signal.aborted) return;
        const content = Array.isArray(result.content) ? result.content : [];
        const payload = {
          content,
          ...(result.structuredContent !== undefined ? { details: result.structuredContent } : {}),
        };
        const isError = result.isError === true;
        if (!isError) hostToolSucceeded += 1;
        await sendHostResult(payload, isError);
      } catch (error) {
        if (controller.signal.aborted || signal.aborted) {
          cancelHost();
          return;
        }
        await sendHostResult({
          content: [{ type: 'text', text: sanitizeDiagnostic(errorText(error, '宿主工具调用失败'), 1000) }],
          details: {},
        }, true);
      } finally {
        signal.removeEventListener('abort', onTurnAbort);
        activeHostCalls.delete(callId);
      }
    };

    const handleExtensionUi = async (event: Record<string, unknown>) => {
      const id = string(event.id);
      const method = string(event.method);
      if (!id || !method) return;
      if (ONE_WAY_UI_METHODS.has(method)) {
        if (method === 'cancel') {
          const target = string(event.targetId);
          if (target) approvalControllers.get(target)?.abort(new Error('OMP 已取消授权对话框'));
        }
        return;
      }
      const cached = handledUiResponses.get(id);
      if (cached) {
        await sendFrame(cached);
        return;
      }
      const isApproval = method === 'select' && (event.approval === true || /^Allow tool:/u.test(string(event.title)));
      if (!isApproval) {
        const response = { type: 'extension_ui_response', id, cancelled: true };
        handledUiResponses.set(id, response);
        await sendFrame(response);
        return;
      }
      const uiAbort = new AbortController();
      approvalControllers.set(id, uiAbort);
      const combined = AbortSignal.any([signal, uiAbort.signal]);
      let approved = false;
      let cancelled = false;
      try {
        const match = APPROVAL_TITLE_RE.exec(string(event.title));
        if (!match) {
          cancelled = true;
        } else {
          const toolNameRaw = (match[1] ?? '').trim();
          const detail = (match[2] ?? '').trim();
          const callId = string(event.toolCallId) || id;
          const rawCwd = string(event.cwd) || string(event.workdir) || string(event.workingDirectory);
          const lowered = toolNameRaw.toLowerCase();
          const parsed = lowered === 'bash'
            ? shellApproval(
              (() => {
                const command = /^Command:\s*([\s\S]*)$/iu.exec(detail);
                return command?.[1]?.trim() || detail;
              })(),
              rawCwd, callId, request,
            )
            : otherToolApproval(toolNameRaw, detail, rawCwd, callId, request);
          const approval = parsed.approval;
          const commandMissing = approval.riskLevel === 'L3' && !approval.commandOrPath.trim();
          const fingerprint = JSON.stringify({
            toolName: approval.toolName,
            commandOrPath: approval.commandOrPath,
            cwd: approval.cwd ?? '',
            riskLevel: approval.riskLevel,
            outsideWorkspace: Boolean(approval.outsideWorkspace),
            writePaths: approval.writePaths ?? [],
            guardrail: approval.guardrail ?? '',
          });
          const previous = approvalDecisions.get(callId);
          const cwdOutsideForReadOnly = Boolean(isReadOnlyTurn && approval.cwd && (() => {
            const workspaceReal = safeRealPath(resolve(request.cwd)) ?? resolve(request.cwd);
            const toolReal = safeRealPath(resolve(workspaceReal, expandHostPath(approval.cwd)));
            return !toolReal || !within(workspaceReal, toolReal);
          })());
          const allowedForReadOnly = !isReadOnlyTurn || (
            approval.riskLevel === 'L1' && approval.kind !== 'mcp' && !approval.writePaths?.length &&
            approval.guardrail !== 'force_confirm' && !approval.outsideWorkspace && !cwdOutsideForReadOnly
          );
          if (commandMissing || parsed.hardDeny || !allowedForReadOnly) {
            approved = false;
          } else if (previous && previous.fingerprint === fingerprint) {
            approved = previous.approved;
          } else if (combined.aborted) {
            cancelled = true;
          } else {
            if (request.worker) callbacks.approvalPending?.();
            try {
              approved = await callbacks.approve(approval, combined);
            } catch {
              approved = false;
            } finally {
              if (request.worker) callbacks.approvalSettled?.();
            }
            if (approvalDecisions.size > 200) approvalDecisions.clear();
            approvalDecisions.set(callId, { fingerprint, approved });
          }
        }
      } finally {
        approvalControllers.delete(id);
      }
      if (!client?.alive) return;
      let response: Record<string, unknown>;
      if (cancelled || combined.aborted) {
        response = { type: 'extension_ui_response', id, cancelled: true };
      } else {
        const options = Array.isArray(event.options) ? event.options.map(string).filter(Boolean) : [];
        const approveOption = options.find(option => option === 'Approve') ?? options.find(option => /^approve$/iu.test(option.trim()));
        const denyOption = options.find(option => option === 'Deny') ?? options.find(option => /^deny$/iu.test(option.trim()));
        if (approved && approveOption) response = { type: 'extension_ui_response', id, value: approveOption };
        else if (!approved && denyOption) response = { type: 'extension_ui_response', id, value: denyOption };
        else response = { type: 'extension_ui_response', id, cancelled: true };
      }
      handledUiResponses.set(id, response);
      await sendFrame(response);
    };

    const deliverSteers = (text: string) => {
      for (const [id, pending] of steers) {
        if (pending.content !== text) continue;
        steers.delete(id);
        pending.settled.resolve('delivered');
        if (!pending.receiptResolved && pending.reply) {
          pending.receiptResolved = true;
          pending.reply.resolve({ receipt: 'delivered', settled: Promise.resolve('delivered') });
          pending.reply = undefined;
        }
        break;
      }
    };

    const processAssistantMessageEnd = (message: Record<string, unknown>, id: string) => {
      if (!streamedTextMessages.has(id)) {
        const text = messageContentText(message);
        if (text) {
          effectiveTextLength += text.trim().length;
          callbacks.emit('text_delta', { delta: text });
          callbacks.metric?.({ type: 'output', requestId: id, delta: text });
        }
      }
      if (!streamedThinkingMessages.has(id)) {
        const thinking = messageReasoningText(message);
        if (thinking) {
          effectiveReasoningLength += thinking.trim().length;
          callbacks.emit('reasoning_delta', { delta: thinking });
          callbacks.metric?.({ type: 'output', requestId: id, delta: thinking });
        }
      }
      const usageRaw = message.usage;
      if (usageRaw !== undefined && !usageRequestIds.has(id)) {
        usageRequestIds.add(id);
        const normalized = normalizeOmpMessageUsage(usageRaw, id, {
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        });
        if (!normalized.tokensMissing) {
          if (normalized.inputTokens !== undefined) { usageInput += normalized.inputTokens; anyInput = true; }
          if (normalized.uncachedInputTokens !== undefined) { usageUncached += normalized.uncachedInputTokens; anyUncached = true; }
          if (normalized.outputTokens !== undefined) { usageOutput += normalized.outputTokens; anyOutput = true; }
          if (normalized.cacheReadInputTokens !== undefined) { usageCacheRead += normalized.cacheReadInputTokens; }
          if (normalized.cacheCreationInputTokens !== undefined) { usageCacheWrite += normalized.cacheCreationInputTokens; }
          if (normalized.cacheReported) anyCacheRead = true;
          if (normalized.cacheCreationReported) anyCacheWrite = true;
          if (normalized.contextTokens !== undefined) latestContextTokens = normalized.contextTokens;
        }
        const snapshot = {
          ...(anyInput ? { inputTokens: usageInput } : {}),
          ...(anyUncached ? { uncachedInputTokens: usageUncached } : {}),
          ...(anyOutput ? { outputTokens: usageOutput } : {}),
          ...(anyCacheRead ? { cachedInputTokens: usageCacheRead } : {}),
          ...(anyCacheWrite ? { cacheCreationInputTokens: usageCacheWrite, cacheCreationReported: true } : {}),
          cacheReported: anyCacheRead,
          ...(latestContextTokens !== undefined ? { contextTokens: latestContextTokens } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          requestUsage: normalized.requestUsage,
        };
        callbacks.usage?.(snapshot);
        if (ompUsageHasSignal(normalized)) {
          callbacks.metric?.({
            type: 'usage', requestId: id, source: normalized.requestUsage.source,
            ...(normalized.inputTokens !== undefined ? { inputTokens: normalized.inputTokens } : {}),
            ...(normalized.uncachedInputTokens !== undefined ? { uncachedInputTokens: normalized.uncachedInputTokens } : {}),
            ...(normalized.outputTokens !== undefined ? { outputTokens: normalized.outputTokens } : {}),
            ...(normalized.cacheReadInputTokens !== undefined ? { cacheReadInputTokens: normalized.cacheReadInputTokens } : {}),
            ...(normalized.cacheCreationInputTokens !== undefined
              ? { cacheCreationInputTokens: normalized.cacheCreationInputTokens, cacheCreationReported: true } : {}),
            cacheReported: normalized.cacheReported,
            ...(normalized.contextTokens !== undefined ? { contextTokens: normalized.contextTokens } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            final: true,
          });
        }
      }
      const stopReason = string(message.stopReason) || lastStopReason || '';
      if (stopReason) lastStopReason = stopReason;
      const messageError = string(message.errorMessage) || errorText(message.error, '');
      if (stopReason === 'length') {
        failure ??= new ApiError(50001, 'Oh My Pi 模型达到输出长度限制，本轮回复不完整');
      } else if (stopReason === 'error' || stopReason === 'aborted') {
        const target = modelTarget
          ? `${modelTarget.provider}/${modelTarget.modelId}`
          : (request.modelId && request.modelId !== 'default' ? request.modelId : '当前模型');
        failure ??= this.modelFailure(
          errorWithStatus(messageError || 'Oh My Pi 模型请求失败'),
          'Oh My Pi 模型请求失败，请检查模型和凭据',
          target,
          route,
        );
      }
      const metricOutcome = stopReason === 'error' || stopReason === 'length'
        ? 'error' as const
        : stopReason === 'aborted' ? 'cancelled' as const : 'complete' as const;
      finishMetric(id, metricOutcome);
    };

    const handleEvent = (event: Record<string, unknown>) => {
      const type = string(event.type) || 'unknown';
      eventCounts[type] = (eventCounts[type] ?? 0) + 1;
      if (finished) {
        lateEventsDropped += 1;
        return;
      }
      if (type === 'ready' || type === 'response') return;
      if (type === 'prompt_result') {
        const id = string(event.id);
        if (id && id !== promptId) return;
        if (promptResult) {
          lateEventsDropped += 1;
          return;
        }
        const agentInvoked = event.agentInvoked === true;
        if (agentInvoked) started = true;
        promptResult = {
          status: string(event.status) || 'error',
          agentInvoked,
          sessionSettled: event.sessionSettled !== false,
          error: event.error,
        };
        if (promptResult.status === 'completed' && promptResult.sessionSettled !== false) {
          sessionSettledSeen = true;
        }
        checkTerminal();
        return;
      }
      if (type === 'session_settled') {
        if (promptAttempted) sessionSettledSeen = true;
        checkTerminal();
        return;
      }
      if (type === 'agent_start' || type === 'turn_start') {
        started = true;
        return;
      }
      if (type === 'message_start') {
        const message = object(event.message);
        const role = string(message.role);
        const supplied = string(event.messageId) || string(message.id) || string(message.messageId);
        if (role === 'assistant') {
          started = true;
          const id = supplied || activeAssistantId || `omp-msg-${++messageSequence}`;
          if (startedMessages.has(id)) {
            lateEventsDropped += 1;
            return;
          }
          startedMessages.add(id);
          activeAssistantId = id;
          ensureMetric(id);
        } else if (role === 'user' && supplied) {
          addEvidence(supplied, 'user', message);
        }
        return;
      }
      if (type === 'message_update') {
        const part = object(event.assistantMessageEvent);
        const partial = object(part.partial);
        const message = object(event.message);
        const supplied = string(event.messageId) || string(message.id) || string(partial.id);
        if (supplied && endedMessages.has(supplied)) {
          lateEventsDropped += 1;
          return;
        }
        const partType = string(part.type);
        const delta = string(part.delta);
        if (partType === 'error') {
          const target = modelTarget
            ? `${modelTarget.provider}/${modelTarget.modelId}`
            : (request.modelId && request.modelId !== 'default' ? request.modelId : '当前模型');
          failure ??= this.modelFailure(
            promptErrorObject(part.error),
            'Oh My Pi 模型流式响应失败',
            target,
            route,
          );
          const id = supplied || activeAssistantId || `omp-msg-${++messageSequence}`;
          finishMetric(id, 'error');
          return;
        }
        if (!delta || !['text_delta', 'thinking_delta', 'toolcall_delta'].includes(partType)) return;
        const id = supplied || activeAssistantId || `omp-msg-${++messageSequence}`;
        activeAssistantId = id;
        started = true;
        ensureMetric(id);
        if (partType === 'text_delta') {
          effectiveTextLength += delta.trim().length;
          streamedTextMessages.add(id);
          callbacks.emit('text_delta', { delta });
        } else if (partType === 'thinking_delta') {
          effectiveReasoningLength += delta.trim().length;
          streamedThinkingMessages.add(id);
          callbacks.emit('reasoning_delta', { delta });
        }
        callbacks.metric?.({ type: 'output', requestId: id, delta });
        return;
      }
      if (type === 'message_end') {
        const message = object(event.message);
        const role = string(message.role);
        const supplied = string(event.messageId) || string(message.id) || string(message.messageId);
        if (role === 'user') {
          const id = supplied || `omp-user-${++messageSequence}`;
          addEvidence(id, 'user', message);
          deliverSteers(messageContentText(message));
          publishEvidence();
          return;
        }
        if (role !== 'assistant') return;
        const id = supplied || activeAssistantId || `omp-msg-${++messageSequence}`;
        if (endedMessages.has(id)) {
          lateEventsDropped += 1;
          return;
        }
        endedMessages.add(id);
        if (activeAssistantId === id) activeAssistantId = '';
        started = true;
        ensureMetric(id);
        addEvidence(id, 'assistant', message);
        processAssistantMessageEnd(message, id);
        publishEvidence();
        return;
      }
      if (type === 'tool_execution_start') {
        const callId = string(event.toolCallId) || string(event.id) || `omp-tool-${++toolSequence}`;
        if (completedTools.has(callId) || activeTools.has(callId)) {
          lateEventsDropped += 1;
          return;
        }
        const rawName = string(event.toolName) || 'tool';
        const meta = ompToolMeta(rawName);
        const toolArgs = object(event.args ?? event.arguments ?? event.input);
        started = true;
        activeTools.set(callId, { toolName: meta.toolName, riskLevel: meta.riskLevel });
        toolCallCount += 1;
        if (meta.riskLevel !== 'L1' && isSideEffectToolName(meta.toolName)) sideEffectToolCount += 1;
        callbacks.emit('tool_call', {
          callId, toolName: meta.toolName, args: toolArgs, riskLevel: meta.riskLevel,
        });
        return;
      }
      if (type === 'tool_execution_end') {
        const callId = string(event.toolCallId) || string(event.id);
        if (!callId || completedTools.has(callId)) {
          if (callId) lateEventsDropped += 1;
          return;
        }
        const active = activeTools.get(callId);
        if (!active) {
          lateEventsDropped += 1;
          return;
        }
        activeTools.delete(callId);
        completedTools.add(callId);
        const ok = event.isError !== true;
        toolResultCount += 1;
        if (!ok) failedToolIds.add(callId);
        callbacks.emit('tool_result', {
          callId,
          toolName: active.toolName,
          ok,
          summary: ok ? '工具执行完成' : '工具执行未完成',
          output: event.result ?? null,
          durationMs: typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
            ? Math.max(0, event.durationMs) : 0,
        });
        return;
      }
      if (type === 'auto_compaction_end' || type === 'manual_compaction_end') {
        const result = object(event.result);
        const aborted = event.aborted === true || result.aborted === true || event.isError === true || result.isError === true;
        const skipped = event.skipped === true || result.skipped === true;
        const error = event.error ?? result.error ?? event.errorMessage ?? result.errorMessage;
        if (!aborted && !skipped && !error) {
          const preTokens = nonNegativeInt(result.preTokens) ?? nonNegativeInt(result.tokensBefore) ??
            nonNegativeInt(event.preTokens) ?? nonNegativeInt(event.tokensBefore) ??
            nonNegativeInt(result.beforeTokens);
          callbacks.nativeCompacted?.({
            trigger: type.startsWith('auto') ? 'auto' : 'manual',
            ...(preTokens !== undefined ? { preTokens } : {}),
          });
        }
        return;
      }
      if (type === 'model_changed') {
        const changed = object(event.model);
        if (Object.keys(changed).length) observedModel = { ...observedModel, ...changed };
        return;
      }
      if (type === 'extension_ui_request') {
        void handleExtensionUi(event).catch(() => {});
        return;
      }
      if (type === 'host_tool_call') {
        void handleHostToolCall(event).catch(() => {});
        return;
      }
      if (type === 'host_uri_request') {
        const id = string(event.id);
        if (id) {
          void sendFrame({
            type: 'host_uri_result', id, isError: true,
            error: 'CreaOne 未向 Oh My Pi 授予宿主 URI 访问权限',
          });
        }
        return;
      }
    };

    const steer: HarnessSteer = async content => {
      if (!acceptingSteers || !client?.alive) throw new ApiError(40901, 'Oh My Pi 本轮已结束，无法继续接收引导');
      const id = `steer-${++steerSequence}`;
      const pending: PendingSteer = {
        content,
        settled: Promise.withResolvers<HarnessSteerOutcome>(),
        receiptResolved: false,
      };
      steers.set(id, pending);
      try {
        await client.request('steer', { message: content }, { id, timeoutMs: this.options.requestTimeoutMs ?? 30_000 });
      } catch (error) {
        if (steers.get(id) !== pending) {
          return { receipt: 'unknown', settled: pending.settled.promise };
        }
        steers.delete(id);
        if (error instanceof OmpRpcError && ['timeout', 'disconnected', 'closed'].includes(error.kind)) {
          pending.settled.resolve('uncertain');
          pending.receiptResolved = true;
          return { receipt: 'unknown', settled: pending.settled.promise };
        }
        pending.settled.resolve('missed');
        pending.receiptResolved = true;
        throw new ApiError(50001, `Oh My Pi 未接受这条引导：${sanitizeDiagnostic(errorText(error, '请求被拒绝'))}`);
      }
      if (steers.get(id) !== pending) {
        return { receipt: 'accepted', settled: pending.settled.promise };
      }
      return { receipt: 'accepted', settled: pending.settled.promise };
    };

    try {
      const baseEnv = process.env;
      if (route) {
        persistentSharedSessionsDir = request.isolatedStateDir
          ? join(request.isolatedStateDir, 'omp-shared-sessions')
          : this.sharedStateDir;
        sharedRuntime = prepareOmpSharedModelRuntime(route, baseEnv, isWorkerSession ? undefined : persistentSharedSessionsDir);
        if (sharedRuntime.extraArgs?.length) args.push(...sharedRuntime.extraArgs);
        sessionDir = isWorkerSession ? undefined : persistentSharedSessionsDir;
      } else if (!isWorkerSession && request.isolatedStateDir) {
        sessionDir = join(request.isolatedStateDir, 'sessions');
        mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
        args.push('--session-dir', sessionDir);
      }
      if (isWorkerSession) args.push('--no-session');
      const runtimeEnv = sharedRuntime?.env ?? baseEnv;
      const redactSecrets = [
        ...(route?.token ? [route.token] : []),
        ...(runtimeEnv[CREAONE_SHARED_TOKEN_ENV] ? [runtimeEnv[CREAONE_SHARED_TOKEN_ENV]!] : []),
      ];
      client = new OmpRpcClient({
        executable: request.executablePath,
        args,
        cwd,
        env: runtimeEnv,
        readyTimeoutMs: this.options.readyTimeoutMs ?? 20_000,
        requestTimeoutMs: this.options.requestTimeoutMs ?? 30_000,
        redactSecrets,
        onEvent: handleEvent,
        onDisconnect: error => {
          if (promptAttempted) finishTerminal(false, error);
        },
      });

      let state: Record<string, unknown>;
      try {
        await withAbort(client.start(), signal);
        await withAbort(client.negotiateProtocol(2), signal);
        state = object(await client.request('get_state', {}, { id: 'state', timeoutMs: 30_000, signal }));
      } catch (error) {
        if (allowAcpFallback && !promptAttempted && error instanceof OmpRpcError) {
          throw new OmpBeforeExecutionError(error);
        }
        throw error;
      }
      sessionId = string(state.sessionId);
      observedModel = { ...object(state.model) };

      // 宿主工具桥接：先完成连接与登记，确认 OMP 原生版本支持后才会发送提示。
      const servers = !request.worker && depth === 0
        ? (request.mcpServers ?? request.enableMcp?.() ?? {}) : {};
      if (request.enableMcp || Object.keys(servers).length) request.mcpServers = servers;
      localMcp = Object.hasOwn(servers, ORCHESTRATOR_MCP_NAME);
      const definitions: Array<Record<string, unknown>> = [];
      const definitionNames = new Set<string>();
      try {
        for (const [serverName, server] of Object.entries(servers)) {
          if (server.type !== 'http' || !server.url) continue;
          const mcpClient = new Client({ name: 'CreaOne-OMP', version: '1' });
          try {
            const options = { signal, timeout: 20_000 };
            await mcpClient.connect(new StreamableHTTPClientTransport(new URL(server.url), {
              requestInit: { headers: server.headers },
            }), options);
            const listed = await mcpClient.listTools(undefined, options);
            mcpClients.push(mcpClient);
            for (const tool of listed.tools) {
              if (!tool.name) continue;
              let exposedName = tool.name;
              if (definitionNames.has(exposedName)) exposedName = `${serverName}__${tool.name}`;
              if (definitionNames.has(exposedName)) continue;
              definitionNames.add(exposedName);
              hostToolBindings.set(exposedName, { client: mcpClient, toolName: tool.name, serverName });
              const schema = object(tool.inputSchema);
              definitions.push({
                name: exposedName,
                label: (tool as Tool & { title?: string }).title || exposedName,
                description: tool.description || exposedName,
                parameters: { type: 'object', ...schema },
                loadMode: 'essential',
              });
            }
          } catch (error) {
            await mcpClient.close().catch(() => {});
            if (signal.aborted) throw signalFailure(signal);
            throw new ApiError(50001, `无法连接 Oh My Pi 宿主工具服务「${serverName}」：${sanitizeDiagnostic(errorText(error, '连接失败'))}`);
          }
        }
        if (definitions.length > 0 || Object.keys(servers).length > 0) {
          try {
            const response = object(await client.request('set_host_tools', { tools: definitions }, {
              id: 'host_tools', timeoutMs: 20_000, signal,
            }));
            const registered = Array.isArray(response.toolNames) ? response.toolNames.map(string) : [];
            const missing = definitions.map(definition => string(definition.name)).filter(name => !registered.includes(name));
            if (!Array.isArray(response.toolNames) || missing.length > 0) {
              throw new ApiError(
                40901,
                `Oh My Pi 未确认宿主工具登记${missing.length ? `（缺少：${missing.join(', ')}）` : ''}，已停止发送以避免编排能力缺失`,
              );
            }
          } catch (error) {
            if (allowAcpFallback && !promptAttempted && error instanceof OmpRpcError && error.kind === 'response') {
              throw new OmpBeforeExecutionError(error);
            }
            if (error instanceof OmpRpcError && error.kind === 'response') {
              throw new ApiError(
                40901,
                `当前 Oh My Pi 版本不支持宿主工具桥接，已停止发送以避免编排能力缺失：${sanitizeDiagnostic(error.message)}`,
              );
            }
            throw error;
          }
        }
      } catch (error) {
        if (error instanceof OmpBeforeExecutionError) throw error;
        if (error instanceof ApiError) throw error;
        if (error instanceof OmpRpcError) throw this.rpcFailure(error, request, '当前模型');
        throw error;
      }

      if (!localMcp || !definitionNames.has('load_skill')) request.hostSkillGuidance = undefined;

      // 解析目标模型：共享路由使用临时 models.json，原生模型通过 OMP 官方可用模型表核对。
      if (route) {
        modelTarget = { provider: CREAONE_SHARED_PROVIDER_ID, modelId: route.modelId };
      } else if (request.modelId && request.modelId !== 'default') {
        const requested = request.modelId;
        let qualified = requested;
        if (!qualified.includes('/') && request.providerId) qualified = `${request.providerId}/${requested}`;
        const slash = qualified.indexOf('/');
        if (slash > 0) {
          modelTarget = { provider: qualified.slice(0, slash), modelId: qualified.slice(slash + 1) };
        } else {
          const current = object(state.model);
          if (string(current.id) === requested && string(current.provider)) {
            modelTarget = { provider: string(current.provider), modelId: requested };
          } else {
            let models: HarnessModelOption[] = [];
            try {
              const data = await client.request('get_available_models', {}, { id: 'models', timeoutMs: 30_000, signal });
              models = parseOmpModels(data);
            } catch (error) {
              if (error instanceof OmpRpcError && error.kind === 'response') {
                throw new ApiError(40001, `无法读取 Oh My Pi 可用模型列表：${sanitizeDiagnostic(error.message)}`);
              }
              throw error;
            }
            const matched = models.find(model => model.id === requested ||
              model.id === qualified || model.label === requested ||
              model.id.replaceAll('\\', '/') === qualified.replaceAll('\\', '/'));
            if (!matched) throw new ApiError(40001, '所选模型不在 Oh My Pi 可用模型列表中：' + requested);
            const matchedSlash = matched.id.indexOf('/');
            if (matchedSlash <= 0) throw new ApiError(40001, 'Oh My Pi 原生模型缺少 provider 前缀：' + matched.id);
            modelTarget = { provider: matched.id.slice(0, matchedSlash), modelId: matched.id.slice(matchedSlash + 1) };
          }
        }
      }

      const overrides = modelTarget ? { provider: modelTarget.provider, modelId: modelTarget.modelId } : {};
      if (request.externalSessionId && !isWorkerSession) {
        const oldId = request.externalSessionId;
        if (oldId === sessionId) {
          sessionResumed = true;
        } else if (SESSION_ID_RE.test(oldId)) {
          let switched = false;
          try {
            const data = object(await client.request('switch_session', { sessionId: oldId, ...overrides }, {
              id: 'resume_switch', timeoutMs: 60_000, signal,
            }));
            if (data.cancelled !== true) switched = true;
          } catch (error) {
            if (!(error instanceof OmpRpcError && error.kind === 'response')) throw error;
          }
          if (!switched) {
            const file = findSessionFile(oldId, [
              sessionDir,
              persistentSharedSessionsDir,
              request.isolatedStateDir ? join(request.isolatedStateDir, 'sessions') : undefined,
              join(this.home, 'omp-shared-sessions'),
              join(process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), '.omp', 'agent'), 'sessions'),
            ]);
            if (file) {
              try {
                const data = object(await client.request('switch_session', { sessionPath: file, ...overrides }, {
                  id: 'resume_switch_file', timeoutMs: 60_000, signal,
                }));
                if (data.cancelled !== true) switched = true;
              } catch (error) {
                if (!(error instanceof OmpRpcError && error.kind === 'response')) throw error;
              }
            }
          }
          if (!switched) {
            try {
              const data = object(await client.request('open_session', { sessionId: oldId, ...overrides }, {
                id: 'resume_open', timeoutMs: 60_000, signal,
              }));
              if (data.resumed === true && data.cancelled !== true) {
                switched = true;
              } else {
                resumeNeedsFresh = true;
              }
            } catch (error) {
              if (!(error instanceof OmpRpcError && error.kind === 'response')) throw error;
              resumeNeedsFresh = true;
            }
          }
          if (switched) {
            state = object(await client.request('get_state', {}, { id: 'state', timeoutMs: 30_000, signal }));
            const confirmedSession = string(state.sessionId);
            if (confirmedSession === oldId) {
              sessionResumed = true;
              sessionId = oldId;
            } else {
              sessionId = confirmedSession || sessionId;
              resumeNeedsFresh = true;
            }
            observedModel = { ...observedModel, ...object(state.model) };
          }
        } else {
          resumeNeedsFresh = true;
        }
        if (!sessionResumed) {
          await request.prepareResumeFallback?.();
          if (request.fallbackRequiresHandoff && !request.resumeFallbackPrefix) {
            throw new ApiError(40901, '原 Oh My Pi 会话无法续接，且目标模型上下文不足以建立带历史的新会话');
          }
          callbacks.resumeFallback?.();
          handoffPrefix = request.resumeFallbackPrefix ?? request.handoffPrefix;
          if (resumeNeedsFresh || sessionId === oldId || !sessionId) {
            await client.request('new_session', {}, { id: 'new_session', timeoutMs: 30_000, signal });
            state = object(await client.request('get_state', {}, { id: 'state', timeoutMs: 30_000, signal }));
            sessionId = string(state.sessionId);
            observedModel = { ...observedModel, ...object(state.model) };
          }
        }
      }

      if (!isWorkerSession && !sessionId) throw new ApiError(50001, 'Oh My Pi 未返回有效的会话标识');

      if (modelTarget) {
        const targetKey = `${modelTarget.provider}/${modelTarget.modelId}`;
        const explicitReasoning = request.reasoning && request.reasoning !== 'auto' && !route;
        let selected: Record<string, unknown>;
        try {
          const data = object(await client.request('set_model', {
            provider: modelTarget.provider,
            modelId: modelTarget.modelId,
            ...(explicitReasoning ? { thinkingLevel: request.reasoning } : {}),
          }, { id: 'model', timeoutMs: 60_000, signal }));
          selected = object(data.model).id ? object(data.model) : data;
        } catch (error) {
          if (error instanceof OmpRpcError && error.kind === 'response') {
            if (route) {
              throw new ApiError(
                40901,
                `${this.name} 未加载 CreaOne 共享模型「${route.modelId}」，已阻止回退到原生模型，请检查 OMP 版本或重试：${sanitizeDiagnostic(error.message)}`,
              );
            }
            throw this.modelFailure(error, 'Oh My Pi 未选中指定模型，请检查模型名称和登录状态', targetKey, route);
          }
          throw error;
        }
        if (!string(selected.provider) || !string(selected.id)) {
          state = object(await client.request('get_state', {}, { id: 'state', timeoutMs: 30_000, signal }));
          selected = { ...object(state.model), ...selected };
        }
        const confirmed = modelDisplayKey(selected);
        if (!modelMatchesTarget(selected, modelTarget)) {
          const detail = confirmed ? `实际生效模型为「${confirmed}」` : '未返回可核验的实际生效模型';
          if (route) {
            throw new ApiError(
              40901,
              `${this.name} 切换到 CreaOne 共享模型「${route.modelId}」失败：${detail}，已停止发送以避免发送到非预期供应商（未回退到原生模型）`,
            );
          }
          throw new ApiError(40901, `${this.name} 未选中指定模型「${targetKey}」：${detail}`);
        }
        observedModel = { ...observedModel, ...selected };
      } else if (request.reasoning && request.reasoning !== 'auto' && !route) {
        try {
          await client.request('set_thinking_level', { level: request.reasoning }, {
            id: 'thinking', timeoutMs: 30_000, signal,
          });
        } catch (error) {
          if (error instanceof OmpRpcError && error.kind === 'response') {
            throw new ApiError(50001, `Oh My Pi 未接受思考等级「${request.reasoning}」：${sanitizeDiagnostic(error.message)}`);
          }
          throw error;
        }
      }
      contextWindow = nonNegativeInt(route?.contextWindow) ?? nonNegativeInt(observedModel.contextWindow);
      const targetLabel = modelTarget
        ? `${modelTarget.provider}/${modelTarget.modelId}`
        : (request.modelId && request.modelId !== 'default' ? request.modelId : '当前模型');
      if (!sessionResumed && request.externalSessionId && !isWorkerSession) {
        // resumeFallback 已在上面调用；这里仅保留变量以说明此轮使用新会话与完整交接上下文。
      }
      signal.throwIfAborted();

      const promptText = turnPrompt({
        ...request,
        hostSkillGuidance: localMcp ? request.hostSkillGuidance : undefined,
        handoffPrefix,
      });
      const onAbort = () => {
        if (abortHandled) return;
        abortHandled = true;
        if (client?.alive) {
          abortPromise = client.request('abort', {}, { id: 'abort', timeoutMs: 1_000 }).catch(() => {});
        }
        finishTerminal(false, signalFailure(signal));
      };
      removeAbort = () => signal.removeEventListener('abort', onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
      promptAttempted = true;
      void (async () => {
        try {
          const ack = object(await client!.request('prompt', { message: promptText }, { id: promptId, timeoutMs: 0 }));
          if (terminalDone || signal.aborted) return;
          promptAcknowledged = true;
          if (ack.agentInvoked === false) promptLocalComplete = true;
          if (ack.agentInvoked === true) started = true;
          if (!isWorkerSession && sessionId) {
            callbacks.bind(sessionId);
            boundSessionId = sessionId;
            bound = true;
          }
          markDelivered();
          acceptingSteers = true;
          callbacks.setSteer?.(steer);
          publishEvidence();
          checkTerminal();
        } catch (error) {
          if (!terminalDone) finishTerminal(false, error);
        }
      })();

      await terminal.promise;
      if (signal.aborted) throw signalFailure(signal);
      if (promptResult?.status === 'error') {
        failure ??= this.modelFailure(
          promptErrorObject(promptResult.error),
          'Oh My Pi 模型请求失败，请检查模型和凭据',
          targetLabel,
          route,
        );
      } else if (promptResult?.status === 'aborted') {
        failure ??= new ApiError(50001, 'Oh My Pi 本轮已中止，未返回完整回答');
      } else if (promptResult && promptResult.status !== 'completed') {
        failure ??= new ApiError(50001, `Oh My Pi 返回未知终态：${promptResult.status}`);
      }

      finishAllMetrics(signal.aborted ? 'cancelled' : (failure ? 'error' : 'complete'));
      const toolOnlyCompleted = (toolCallCount > 0 && activeTools.size === 0 &&
        failedToolIds.size === 0 && toolResultCount >= toolCallCount) || hostToolSucceeded > 0;
      if (failure) {
        emitOutcome(true, { stderrSummary: client.stderrSummary() });
        throw failure;
      }
      if (effectiveTextLength === 0 && !toolOnlyCompleted) {
        emitOutcome(false, { stderrSummary: client.stderrSummary() });
        const diagnostic = sanitizeDiagnostic(client.stderrSummary());
        if (route) {
          throw new ApiError(
            50001,
            `${this.name} 使用 CreaOne 共享模型「${route.modelId}」未返回内容：本轮已正常结束，但没有回复正文或工具结果。未回退到原生模型，请检查模型连接后重试` +
            (diagnostic ? `（引擎诊断：${diagnostic}）` : ''),
          );
        }
        throw new ApiError(
          50001,
          'Oh My Pi 未返回内容：本轮已正常结束，但没有回复正文或工具结果。请检查 OMP 状态或换用其它引擎重试' +
          (diagnostic ? `（引擎诊断：${diagnostic}）` : ''),
        );
      }
      emitOutcome(false, { stderrSummary: client.stderrSummary() });
      if (!bound && !isWorkerSession && sessionId) {
        // 正常终态必然已收到 prompt ack；这里仅防御性补齐绑定。
        callbacks.bind(sessionId);
        boundSessionId = sessionId;
        bound = true;
      }
      if (!delivered) markDelivered();
      return boundSessionId ? {
        externalSessionId: boundSessionId,
        nativeTurnId: promptId,
        messages: evidenceMessages.map(item => ({ ...item })),
      } : undefined;
    } catch (error) {
      if (error instanceof OmpBeforeExecutionError) throw error;
      if (!outcomeEmitted) {
        if (promptAttempted || started || effectiveTextLength > 0 || toolCallCount > 0 || hostToolSucceeded > 0) {
          finishAllMetrics(signal.aborted ? 'cancelled' : 'error');
          emitOutcome(signal.aborted ? undefined : true, {
            ...(client ? { stderrSummary: client.stderrSummary() } : {}),
          });
        } else {
          finishAllMetrics(signal.aborted ? 'cancelled' : 'error');
        }
      }
      if (signal.aborted) throw signalFailure(signal);
      if (error instanceof ApiError) throw error;
      if (error instanceof OmpRpcError) {
        const targetLabel = modelTarget
          ? `${modelTarget.provider}/${modelTarget.modelId}`
          : (request.modelId && request.modelId !== 'default' ? request.modelId : '当前模型');
        throw this.rpcFailure(error, request, targetLabel);
      }
      throw new ApiError(50001, `Oh My Pi 执行失败：${sanitizeDiagnostic(errorText(error, '未知错误'))}`);
    } finally {
      acceptingSteers = false;
      callbacks.setSteer?.(undefined);
      removeAbort?.();
      for (const active of activeHostCalls.values()) {
        if (!active.cancelSent) {
          active.cancelSent = true;
          active.controller.abort();
          if (client?.alive) {
            void client.send({ type: 'host_tool_cancel', id: `host_cancel_${++hostCancelSequence}`, targetId: active.toolCallId })
              .catch(() => {});
          }
        }
      }
      activeHostCalls.clear();
      finishSteers(signal.aborted || !finished ? 'uncertain' : 'missed');
      if (abortPromise) {
        await Promise.race([
          abortPromise,
          new Promise<void>(resolvePromise => {
            const timer = setTimeout(resolvePromise, 500);
            timer.unref?.();
          }),
        ]).catch(() => {});
      }
      for (const mcpClient of mcpClients) await mcpClient.close().catch(() => {});
      mcpClients = [];
      try { await client?.close(); } catch { /* 清理失败不覆盖主结果。 */ }
      await sharedRuntime?.dispose().catch(() => {});
    }
  }
}
