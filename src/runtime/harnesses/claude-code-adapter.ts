import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type {
  GetSessionInfoOptions, GetSessionMessagesOptions, ListSessionsOptions, Options, SDKSessionInfo, SDKUserMessage,
  SessionMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { agentCliEnvironmentAsync, buildIsolatedAgentEnvironment, runProcess, spawnCliProcess } from '../../platform/process.ts';
import type {
  ExplicitReasoningLevel, ExternalSessionMessage, ExternalSessionSummary, UpdateHarnessConfigInput,
} from '../../shared/contract.ts';
import { normalizeExplicitReasoningLevels } from '../../shared/reasoning-capabilities.ts';
import { ApiError, classifyDetailedErrorKind, classifyTurnError, providerFailure } from '../../shared/errors.ts';
import { redactSensitiveText } from '../../shared/redaction.ts';
import { ClaudeStreamMerger } from './claude-stream-merger.ts';
import { isSideEffectToolName } from './turn-outcome.ts';
import { ORCHESTRATOR_MCP_NAME } from '../orchestrator-mcp.ts';
import {
  mergeNormalizedUsage, nonNegativeInt, normalizeRawUsage, type NormalizedUsageSnapshot, type RequestUsageRecord,
} from '../usage-normalize.ts';
import { nativeConfigRevision, nativeConfigRevisionAsync, nativeConfiguredDefaultModel } from './native-config.ts';
import { PausableTimeout } from '../pausable-timeout.ts';
import { stopCli } from './jsonrpc-stdio.ts';
import { engineConfigFile, hasCredentialsAsync, modelOptions, probeCli } from './registry.ts';
import { externalCapabilities, object, string, turnPrompt } from './types.ts';
import type {
  HarnessAdapter, HarnessExternalSessionSource, HarnessTurnCallbacks, HarnessTurnRequest, HarnessTurnSourceEvidence,
} from './types.ts';
import {
  externalCwdAvailable, externalIsoTime, externalMessageKey, externalProfileIdentity, externalTextBlocks,
  externalHistoryRevision, normalizeExternalMessages,
} from './external-sessions-util.ts';
import { isClaudeCodeInternalTranscriptMessage } from '../../../common/claude-transcript.ts';

type RunnerOptions = {
  cwd: string; prompt: string; model?: string; resume?: string; signal: AbortSignal; includePartialMessages: true;
  effort?: ExplicitReasoningLevel;
  idleTimeoutMs?: number;
  messageUuid?: SDKUserMessage['uuid'];
  modelRoute?: HarnessTurnRequest['modelRoute'];
  mcpServers?: HarnessTurnRequest['mcpServers'];
  tools?: string[];
  ephemeral?: boolean;
  readOnly?: boolean;
  approve: (name: string, input: Record<string, unknown>, callId: string, signal?: AbortSignal, blockedPath?: string) => Promise<boolean>;
};

const CLAUDE_SHARED_STRIP_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]);

export function buildClaudeSharedModelEnvironment(route: NonNullable<HarnessTurnRequest['modelRoute']>, base: NodeJS.ProcessEnv = process.env) {
  if (route.protocol !== 'anthropic-messages') {
    throw new ApiError(40001, 'Claude Code 需要 Anthropic Messages 协议连接');
  }
  const env = buildIsolatedAgentEnvironment(base, {
    allowPrefixes: ['XDG_'],
    allowKeys: ['CLAUDE_CONFIG_DIR'],
    overrides: {
      ANTHROPIC_BASE_URL: route.baseUrl,
      ANTHROPIC_AUTH_TOKEN: route.token,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    },
  });
  for (const name of Object.keys(env)) {
    if (CLAUDE_SHARED_STRIP_ENV_KEYS.has(name.toUpperCase())
      && name.toUpperCase() !== 'ANTHROPIC_BASE_URL'
      && name.toUpperCase() !== 'ANTHROPIC_AUTH_TOKEN') {
      delete env[name];
    }
  }
  return env;
}
type Runner = (path: string, options: RunnerOptions) => AsyncIterable<unknown>;

type ClaudeSessionReader = {
  listSessions(options?: ListSessionsOptions): Promise<SDKSessionInfo[]>;
  getSessionInfo(sessionId: string, options?: GetSessionInfoOptions): Promise<SDKSessionInfo | undefined>;
  getSessionMessages(sessionId: string, options?: GetSessionMessagesOptions): Promise<SessionMessage[]>;
};

async function defaultClaudeSessionReader(): Promise<ClaudeSessionReader> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  return {
    listSessions: options => sdk.listSessions(options),
    getSessionInfo: (sessionId, options) => sdk.getSessionInfo(sessionId, options),
    getSessionMessages: (sessionId, options) => sdk.getSessionMessages(sessionId, options),
  };
}

function claudeSourceRevision(info: SDKSessionInfo, historyRevision?: string) {
  return createHash('sha256').update(JSON.stringify([
    info.sessionId, info.lastModified, info.fileSize, info.summary, info.customTitle, info.cwd,
    info.gitBranch, info.archived, info.createdAt, historyRevision,
  ])).digest('hex');
}

function claudeSummary(
  info: SDKSessionInfo,
  profileKey: string,
): ExternalSessionSummary {
  const title = (info.customTitle || info.summary || info.firstPrompt || 'Claude Code 会话').replace(/\s+/gu, ' ').trim().slice(0, 160);
  const cwd = info.cwd ?? '';
  const createdAt = externalIsoTime(info.createdAt);
  return {
    harnessId: 'claude-code',
    profileKey,
    externalId: info.sessionId,
    title: title || 'Claude Code 会话',
    cwd,
    cwdAvailable: externalCwdAvailable(cwd),
    ...(info.gitBranch ? { branch: info.gitBranch } : {}),
    source: 'Claude Code',
    ...(createdAt ? { createdAt } : {}),
    updatedAt: externalIsoTime(info.lastModified) ?? new Date().toISOString(),
    // SDK 提供只读记录，但不提供跨进程的权威运行锁状态。
    active: null,
  };
}

function claudeMessages(raw: SessionMessage[], externalId: string, offset: number): ExternalSessionMessage[] {
  const messages: ExternalSessionMessage[] = [];
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index];
    if (item.type !== 'user' && item.type !== 'assistant') continue;
    const message = item.message && typeof item.message === 'object'
      ? item.message as Record<string, unknown> : { content: item.message };
    const content = externalTextBlocks(message.content);
    if (!content.trim()) continue;
    // SDK 声明类型未列出 transcript 顶层 timestamp，但运行时转换会保留该字段。
    const timestamp = externalIsoTime((item as SessionMessage & { timestamp?: unknown }).timestamp ??
      message.timestamp ?? message.created_at);
    const digest = createHash('sha256').update(content).digest('hex').slice(0, 12);
    const id = item.uuid?.trim() || externalMessageKey('claude', externalId, offset + index, digest);
    messages.push({
      id,
      role: item.type,
      content,
      ...(timestamp ? { createdAt: timestamp } : {}),
    });
  }
  return normalizeExternalMessages(messages);
}

function createClaudeExternalSessions(reader: () => Promise<ClaudeSessionReader>): HarnessExternalSessionSource {
  const historyPaths = new Map<string, string>();
  const historyPath = (sessionId: string) => {
    if (!/^[A-Za-z0-9._-]+$/u.test(sessionId) || sessionId === '.' || sessionId === '..') return undefined;
    const saved = historyPaths.get(sessionId);
    if (saved && externalHistoryRevision(saved)) return saved;
    if (saved) historyPaths.delete(sessionId);
    const configRoot = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
    const projects = join(configRoot, 'projects');
    const names: string[] = [];
    try {
      for (const entry of readdirSync(projects, { withFileTypes: true })) {
        if (entry.isDirectory()) names.push(entry.name);
      }
    } catch {
      // 非本地 JSONL 存储没有可直接校验的文件，仍走完整历史核对。
    }
    const matches: string[] = [];
    for (const name of names) {
      for (const candidate of [
        join(projects, name, `${sessionId}.jsonl`),
        join(projects, name, `${sessionId}.jsonl.zst`),
      ]) {
        if (externalHistoryRevision(candidate)) matches.push(candidate);
      }
    }
    // SDK 没给出文件路径；同名转录出现多份时无法确认是哪一份，继续保守全量核对。
    if (matches.length !== 1) return undefined;
    if (historyPaths.size >= 128) {
      const oldest = historyPaths.keys().next().value;
      if (oldest) historyPaths.delete(oldest);
    }
    historyPaths.set(sessionId, matches[0]);
    return matches[0];
  };
  return {
    harnessId: 'claude-code',
    async list(_config, options, signal) {
      signal.throwIfAborted();
      const identity = externalProfileIdentity('claude-code');
      const sdk = await reader();
      signal.throwIfAborted();
      const offset = options.cursor ? Number(options.cursor) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new ApiError(40001, 'Claude Code 会话游标无效');
      const limit = Math.max(1, Math.min(100, options.limit));
      const rawLimit = Math.max(limit, Math.min(200, limit * 3 + 20));
      const page = await sdk.listSessions({ limit: rawLimit, offset });
      signal.throwIfAborted();
      const query = options.query?.trim().toLocaleLowerCase();
      const sessions: ExternalSessionSummary[] = [];
      let nextCursor: string | undefined;
      for (let index = 0; index < page.length; index++) {
        const info = page[index];
        const summary = claudeSummary(info, identity.profileKey);
        if (query) {
          const haystack = [summary.title, info.firstPrompt, summary.cwd, summary.branch, summary.externalId]
            .filter(Boolean).join('\n').toLocaleLowerCase();
          if (!haystack.includes(query)) continue;
        }
        if (sessions.length >= limit) {
          nextCursor = String(offset + index);
          break;
        }
        sessions.push(summary);
      }
      if (!nextCursor && page.length === rawLimit) nextCursor = String(offset + page.length);
      return { sessions, ...(nextCursor ? { nextCursor } : {}) };
    },
    async read(_config, input, signal) {
      signal.throwIfAborted();
      const identity = externalProfileIdentity('claude-code');
      if (identity.profileKey !== input.profileKey) {
        throw new ApiError(40901, 'Claude Code 配置目录已变化，请重新选择来源会话');
      }
      const sdk = await reader();
      const historyRevisionBefore = externalHistoryRevision(historyPath(input.externalId));
      const info = await sdk.getSessionInfo(input.externalId);
      signal.throwIfAborted();
      if (!info) throw new ApiError(40401, 'Claude Code 会话不存在或已移动');
      const offset = input.cursor ? Number(input.cursor) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new ApiError(40001, 'Claude Code 会话游标无效');
      const limit = Math.max(1, Math.min(100, input.limit));
      const raw = await sdk.getSessionMessages(input.externalId, { limit: limit + 1, offset });
      signal.throwIfAborted();
      const hasMore = raw.length > limit;
      const messages = claudeMessages(raw.slice(0, limit), input.externalId, offset);
      const resolvedHistoryPath = historyPath(input.externalId);
      const historyRevision = resolvedHistoryPath
        ? externalHistoryRevision(resolvedHistoryPath) : undefined;
      if (historyRevisionBefore !== historyRevision) {
        throw new ApiError(40901, 'Claude Code 本地历史在读取期间发生变化，请重新同步');
      }
      return {
        summary: claudeSummary(info, identity.profileKey),
        profileLabel: identity.profileLabel,
        messages,
        ...(hasMore ? { nextCursor: String(offset + limit) } : {}),
        sourceRevision: claudeSourceRevision(info, historyRevision),
        ...(historyRevision ? { sourceRevisionCoversHistory: true } : {}),
      };
    },
    async captureTurn(_config, input, signal) {
      signal.throwIfAborted();
      const identity = externalProfileIdentity('claude-code');
      if (identity.profileKey !== input.profileKey) {
        throw new ApiError(40901, 'Claude Code 配置目录已变化，请重新选择来源会话');
      }
      const sdk = await reader();
      const historyRevisionBefore = externalHistoryRevision(historyPath(input.externalId));
      const info = await sdk.getSessionInfo(input.externalId);
      signal.throwIfAborted();
      if (!info) throw new ApiError(40401, 'Claude Code 会话不存在或已移动');
      const raw = await sdk.getSessionMessages(input.externalId);
      signal.throwIfAborted();
      const captured = claudeMessages(raw, input.externalId, 0)
        .map((message, index) => ({ ...message, sourcePosition: index }));
      const visible = captured
        .filter(message => !isClaudeCodeInternalTranscriptMessage(message.content));
      const evidence = new Map((input.evidence.messages ?? []).map(message => [message.id, message.role]));
      const known = new Set(input.knownMessageIds);
      const local = visible.filter(message => evidence.get(message.id) === message.role);
      const localIds = new Set(local.map(message => message.id));
      const allEvidenceFound = [...evidence.keys()].every(id => localIds.has(id));
      const anchored = visible.some(message => known.has(message.id));
      const hasForeignMessages = visible.some(message => !known.has(message.id) && !localIds.has(message.id));
      const userMessageId = input.evidence.messages
        ?.find(message => message.role === 'user' && localIds.has(message.id))?.id;
      const evidencePositions = captured
        .filter(message => evidence.has(message.id) && !isClaudeCodeInternalTranscriptMessage(message.content))
        .map(message => message.sourcePosition);
      const internalStart = evidencePositions.length ? Math.min(...evidencePositions) : undefined;
      const internalEnd = evidencePositions.length ? Math.max(...evidencePositions) : undefined;
      const internal = internalStart === undefined || internalEnd === undefined
        ? []
        : captured.filter(message =>
          !known.has(message.id) &&
          message.sourcePosition >= internalStart && message.sourcePosition <= internalEnd &&
          isClaudeCodeInternalTranscriptMessage(message.content))
          .map(message => ({ ...message, internal: true }));
      const capturedInternalIds = new Set(internal.map(message => message.id));
      const hasForeignInternal = captured.some(message =>
        !known.has(message.id) && !capturedInternalIds.has(message.id) &&
        isClaudeCodeInternalTranscriptMessage(message.content));
      const messages = [...local, ...internal]
        .sort((left, right) => (left.sourcePosition ?? 0) - (right.sourcePosition ?? 0));
      const resolvedHistoryPath = historyPath(input.externalId);
      const historyRevision = resolvedHistoryPath
        ? externalHistoryRevision(resolvedHistoryPath) : undefined;
      if (historyRevisionBefore !== historyRevision) {
        throw new ApiError(40901, 'Claude Code 本地历史在读取期间发生变化，请重新同步');
      }
      return {
        summary: claudeSummary(info, identity.profileKey),
        messages,
        ...(userMessageId ? { userMessageId } : {}),
        ...(evidence.size && allEvidenceFound && anchored && !hasForeignMessages && !hasForeignInternal
          ? { sourceRevision: claudeSourceRevision(info, historyRevision) } : {}),
      };
    },
  };
}

// 原会话失效的窄匹配：只认与 resume 目标 ID 绑定的明确「不存在」语义
// （No conversation found with session ID: <id>、Session <id> not found / does not exist 等）。
// 仅加载/恢复失败（failed to load/resume session）原因未明，不算失效；权限
// （EACCES/permission denied）、网络、IO 读取等已知失败原因一律否决，即使文本同时带
// not found 措辞也不能确认原会话不存在，须按原错误失败，不能静默丢历史新开会话或重复执行本轮。
// 真实报错形态未经实测（SDK 包文案仅为旁证），模式不命中时 fail-safe 等于现状（不回退、原样报错）。
const claudeSessionFailureVetoPattern =
  /\b(?:EACCES|EPERM|EIO|EISDIR|ENOTDIR|ELOOP|ENOSPC|EROFS|EBUSY|EMFILE|ENFILE|ENOENT|ENOEXEC|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ETIMEDOUT|UND_ERR_[A-Z_]+)\b|permission denied|access denied|operation not permitted|unauthori[sz]ed|forbidden|authentication|rate[_ ]?limit|too many requests|overloaded|fetch failed|socket hang up|network|timed out|timeout|connection (?:refused|reset|closed|failed|timed out)|i\/o error|input\/output error|no such file|(?:failed|could not|couldn't|unable) to (?:read|load|open|parse)|read (?:error|failure)|corrupt|\bmodel\b[^\n]{0,60}?\b(?:not found|does not exist)\b|\b(?:file|directory|folder|config(?:uration)?)\b[^\n]{0,40}?\bnot found\b|权限|无权|拒绝访问|网络|连接(?:失败|超时|中断|被拒绝|被重置)|超时|读取失败|无法读取|文件损坏|解析失败/iu;

function isClaudeSessionUnavailableText(text: string, resumeSessionId?: string): boolean {
  const target = resumeSessionId?.trim();
  if (!target || !text || claudeSessionFailureVetoPattern.test(text)) return false;
  const id = `(?<![A-Za-z0-9_-])['"\`]?${target.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}['"\`]?(?![A-Za-z0-9_-])`;
  const predicate = "(?:not found|was not found|could not be found|cannot be found|does not exist|doesn't exist|no longer exists)";
  return [
    new RegExp(`\\bno conversation found\\b[^\\n]{0,80}?${id}`, 'iu'),
    new RegExp(`\\bno such (?:session|conversation)\\b[^\\n]{0,80}?${id}`, 'iu'),
    new RegExp(`\\b(?:session|conversation)(?:\\s+with)?(?:\\s+id)?\\s*[:#]?\\s*${id}[^\\n]{0,40}?\\b${predicate}\\b`, 'iu'),
    new RegExp(`\\b(?:session|conversation)\\s+${predicate}\\b[^\\n]{0,80}?${id}`, 'iu'),
    new RegExp(`(?:会话|对话)\\s*[:：]?\\s*${id}\\s*(?:不存在|未找到|找不到)`, 'iu'),
    new RegExp(`(?:找不到|未找到)(?:该|此)?(?:会话|对话)\\s*[:：]?\\s*${id}`, 'iu'),
    new RegExp(`(?:会话|对话)不存在\\s*[:：]?\\s*${id}`, 'iu'),
  ].some(pattern => pattern.test(text));
}

/**
 * 判断错误是否为 Claude Code 原会话已失效（须绑定本轮 resume 目标）。
 * resultError 会用原始文本判定并打非枚举标记（改写后的 message 可能已丢失 session 措辞），
 * 标记值即已绑定的 resume 目标 ID；原样重抛的 Error 则靠 message 窄匹配兜底。
 */
export function isClaudeSessionUnavailable(error: unknown, resumeSessionId?: string): boolean {
  const tagged = error && typeof error === 'object'
    ? (error as { claudeSessionUnavailable?: unknown }).claudeSessionUnavailable : undefined;
  if (typeof tagged === 'string' && tagged &&
      (!resumeSessionId || tagged === resumeSessionId.trim())) return true;
  return error instanceof Error && isClaudeSessionUnavailableText(error.message, resumeSessionId);
}

// 引擎返回的失败按统一细粒度分类给出原因（本地预算上限、转发票据上限、余额不足、限流、鉴权、模型不匹配、协议不兼容、上下文超限、进程/网络等）。
// 严禁再将未知或非认证错误兜底误报为「请检查登录态或会话配置」。
const resultError = (detail?: unknown, stderrTail = '', resumeSessionId?: string) => {
  const rawDetailText = (() => {
    if (typeof detail === 'string') return detail;
    if (detail && typeof detail === 'object') {
      const obj = detail as Record<string, unknown>;
      if (typeof obj.result === 'string' && obj.result.trim()) return obj.result;
      if (Array.isArray(obj.errors) && obj.errors.length) return obj.errors.map(String).join('；');
      return JSON.stringify(detail);
    }
    return '';
  })();
  const errorText = [rawDetailText, stderrTail].filter(Boolean).join('\n');
  const detailed = classifyDetailedErrorKind(detail, errorText);
  const sanitizedDetail = redactSensitiveText(rawDetailText || stderrTail).replace(/\s+/gu, ' ').trim().slice(0, 260);
  // 原始文本命中与 resume 目标绑定的会话失效窄匹配、无权限/网络/读取等否决原因，
  // 且无已知分类（鉴权/限流/模型等）时打非枚举标记：
  // 下方分类可能把「Session x does not exist」改写成模型不可用，只匹配抛出 message 会漏检。
  const tag = (error: ApiError) => {
    if (detailed === 'unknown' && isClaudeSessionUnavailableText(errorText, resumeSessionId)) {
      Object.defineProperty(error, 'claudeSessionUnavailable', { value: resumeSessionId?.trim() });
    }
    return error;
  };
  if (detailed === 'insufficient_balance') {
    return tag(new ApiError(50001, sanitizedDetail
      ? `模型服务账户余额或配额不足：${sanitizedDetail}`
      : '模型服务账户余额或配额不足，请检查计费状态后重试'));
  }
  const fallback = sanitizedDetail
    ? `Claude Code 未成功完成请求：${sanitizedDetail}`
    : 'Claude Code 未成功完成请求';
  const providerErr = providerFailure(detail ?? stderrTail, fallback);
  if (providerErr.message !== fallback) {
    const mismatchMatch = errorText.match(/The supported API model names[^"\r\n]{0,220}/iu)
      ?? errorText.match(/supported API model names[^"\r\n]{0,220}/iu);
    if (mismatchMatch && /模型与当前请求渠道不匹配/u.test(providerErr.message)) {
      const sanitizedSnippet = redactSensitiveText(mismatchMatch[0]).trim().slice(0, 200);
      return tag(new ApiError(50001, `${providerErr.message}（上游提示：${sanitizedSnippet}）`));
    }
    return tag(providerErr);
  }
  const classified = classifyTurnError(undefined, errorText, fallback);
  if (classified.category !== 'unknown') {
    return tag(new ApiError(50001, classified.message));
  }
  return tag(new ApiError(50001, fallback));
};

/** 收集有界 stderr 尾部（最多 8KB），绝不阻塞子进程输出或无限增长内存。 */
function createStderrTail(maxBytes = 8192) {
  let text = '';
  return {
    append(chunk: Buffer | string) {
      text += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (text.length > maxBytes) text = text.slice(-maxBytes);
    },
    sanitized() {
      const cleaned = redactSensitiveText(text).trim();
      return cleaned.length > 512 ? cleaned.slice(-512) : cleaned;
    },
  };
}

async function approvalResponse(approve: () => boolean | Promise<boolean>, input: Record<string, unknown>) {
  try {
    return await approve() ? { behavior: 'allow' as const, updatedInput: input }
      : { behavior: 'deny' as const, message: '操作未获批准' };
  } catch (error) {
    return { behavior: 'deny' as const, message: error instanceof ApiError && error.code === 40301 ? error.message : '工具审批已结束' };
  }
}

const readTools = ['Read', 'Glob', 'Grep', 'LS'];
const writeTools = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'];
const shellTools = ['Bash', 'PowerShell'];

export function buildClaudePermissionRules(tools?: string[], readOnly = false) {
  const denied = [...shellTools, ...writeTools, 'Agent', 'Task'];
  if (readOnly) {
    return { ask: [] as string[], deny: denied };
  }
  return { ask: (tools ?? denied).filter(tool => !readTools.includes(tool)) };
}

export function buildClaudeManagedSettings(tools?: string[], readOnly = false) {
  return {
    disableAllHooks: true,
    preferredNotifChannel: 'notifications_disabled',
    permissions: buildClaudePermissionRules(tools, readOnly),
  };
}

function permissionSettings(options: RunnerOptions, cli = false) {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-claude-'));
  const path = join(directory, 'settings.json');
  try {
    writeFileSync(path, JSON.stringify(buildClaudeManagedSettings(options.tools, options.readOnly)), { mode: 0o600 });
    if (cli && options.mcpServers && Object.keys(options.mcpServers).length) {
      writeFileSync(join(directory, 'mcp.json'), JSON.stringify({ mcpServers: options.mcpServers }), { mode: 0o600 });
    }
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    path, mcp: join(directory, 'mcp.json'),
    close: () => rm(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {}),
  };
}

export function buildClaudeSdkOptions(
  executable: string,
  controller: AbortController,
  children: Set<ChildProcessWithoutNullStreams>,
  onStderr?: (chunk: Buffer | string) => void,
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void,
): Options {
  return {
    pathToClaudeCodeExecutable: executable, abortController: controller, permissionMode: 'default',
    settingSources: ['user'], strictMcpConfig: true, includePartialMessages: true,
    spawnClaudeCodeProcess({ command, args, cwd, env }) {
      const child = spawnCliProcess(command, args, { cwd, env });
      children.add(child);
      if (onStderr) child.stderr.on('data', onStderr);
      else child.stderr.resume();
      if (onExit) child.once('close', onExit);
      child.stdin.on('error', () => {});
      return child;
    },
  };
}

const userMessage = (prompt: string, uuid?: SDKUserMessage['uuid']): SDKUserMessage => ({
  type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: '',
  ...(uuid ? { uuid } : {}),
});

const DEFAULT_CLAUDE_IDLE_TIMEOUT_MS = 25 * 60_000;

function createClaudeIdleTimeoutError(timeoutMs: number) {
  const label = timeoutMs >= 60_000
    ? `${Math.max(1, Math.round(timeoutMs / 60_000))} 分钟`
    : `${Math.max(1, Math.round(timeoutMs))}ms`;
  const error = new ApiError(50001, `Claude Code 连续 ${label} 无输出，已按空闲超时中止`);
  Object.defineProperty(error, 'idleTimeout', { value: true, enumerable: true });
  return error;
}

export function isClaudeIdleTimeoutError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { idleTimeout?: unknown }).idleTimeout === true);
}

async function* runSdk(executable: string, options: RunnerOptions) {
  const { query } = await import('@anthropic-ai/claude-agent-sdk/core');
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal.reason);
  options.signal.throwIfAborted();
  options.signal.addEventListener('abort', abort, { once: true });
  const settings = permissionSettings(options);
  const children = new Set<ChildProcessWithoutNullStreams>();
  const stderrTail = createStderrTail();
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let session: ReturnType<typeof query> | undefined;
  let timedOutError: ApiError | undefined;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_CLAUDE_IDLE_TIMEOUT_MS;
  const watchdog = new PausableTimeout(idleTimeoutMs, () => {
    timedOutError = createClaudeIdleTimeoutError(idleTimeoutMs);
    controller.abort(timedOutError);
  });
  const baseOptions = buildClaudeSdkOptions(
    executable,
    controller,
    children,
    chunk => stderrTail.append(chunk),
    (code, sig) => {
      exitCode = code;
      exitSignal = sig;
    },
  );
  if (options.modelRoute) {
    const env = buildClaudeSharedModelEnvironment(options.modelRoute);
    baseOptions.env = env;
    const spawn = baseOptions.spawnClaudeCodeProcess!;
    baseOptions.spawnClaudeCodeProcess = context => spawn({ ...context, env: buildClaudeSharedModelEnvironment(options.modelRoute!, env as NodeJS.ProcessEnv) });
  }
  watchdog.start();
  try {
    async function* input() { yield userMessage(options.prompt, options.messageUuid); }
    session = query({ prompt: input(), options: {
      ...baseOptions, settings: settings.path, cwd: options.cwd,
      model: options.modelRoute?.modelId ?? options.model, resume: options.resume,
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.modelRoute ? { settingSources: [] } : {}),
      mcpServers: options.mcpServers, tools: options.tools,
      ...(options.ephemeral && { persistSession: false }),
      canUseTool: async (name, input, context) => {
        watchdog.pause();
        try {
          return await approvalResponse(
            () => options.approve(name, input, context.toolUseID, context.signal, context.blockedPath), input);
        } finally {
          watchdog.resume();
        }
      },
    } });
    for await (const frame of session) {
      watchdog.reset();
      yield frame;
    }
  } catch (error) {
    if (timedOutError) throw timedOutError;
    if (options.signal.aborted) throw error;
    const detail = stderrTail.sanitized();
    const exitHint = exitSignal ? `信号 ${exitSignal}` : exitCode !== null ? `退出码 ${exitCode}` : '';
    if (detail || exitHint) {
      throw resultError(
        `${error instanceof Error ? error.message : String(error)}${exitHint ? `（${exitHint}）` : ''}`,
        detail,
        options.resume,
      );
    }
    throw error;
  } finally {
    watchdog.dispose();
    options.signal.removeEventListener('abort', abort);
    session?.close();
    await Promise.allSettled([...children].map(stopCli));
    await settings.close();
  }
}

async function* runCli(executable: string, options: RunnerOptions) {
  options.signal.throwIfAborted();
  const settings = permissionSettings(options, true);
  let child: ChildProcessWithoutNullStreams | undefined;
  let abort = () => {};
  let stopped: Promise<void> | undefined;
  let fatalError: Error | undefined;
  let lines: ReturnType<typeof createInterface> | undefined;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_CLAUDE_IDLE_TIMEOUT_MS;
  const fail = (error: unknown) => {
    if (fatalError) return;
    fatalError = error instanceof Error ? error : new Error(String(error));
    lines?.close();
    if (child) stopped ??= stopCli(child);
  };
  const watchdog = new PausableTimeout(idleTimeoutMs, () => {
    fail(createClaudeIdleTimeoutError(idleTimeoutMs));
  });
  try {
    const args = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-mode', 'default', '--permission-prompt-tool', 'stdio',
      ...(options.modelRoute ? ['--setting-sources', ''] : ['--setting-sources', 'user']),
      '--strict-mcp-config', '--settings', settings.path];
    if (options.resume) args.push('--resume', options.resume);
    const effectiveModel = options.modelRoute?.modelId ?? options.model;
    if (effectiveModel) args.push('--model', effectiveModel);
    if (options.effort) args.push('--effort', options.effort);
    if (options.mcpServers && Object.keys(options.mcpServers).length) args.push('--mcp-config', settings.mcp);
    if (options.tools) args.push('--tools', options.tools.join(','));
    if (options.ephemeral) args.push('--no-session-persistence');
    const running = child = spawnCliProcess(executable, args, {
      cwd: options.cwd,
      env: options.modelRoute
        ? buildClaudeSharedModelEnvironment(options.modelRoute)
        : buildIsolatedAgentEnvironment(process.env, {
          allowPrefixes: ['ANTHROPIC_', 'CLAUDE_', 'XDG_', 'AWS_', 'VERTEX_'],
        }),
    });
    const stderrTail = createStderrTail();
    running.stderr.on('data', chunk => stderrTail.append(chunk));
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    const exited = new Promise<number | null>((resolve, reject) => {
      running.once('error', reject);
      running.once('close', (code, sig) => {
        exitCode = code;
        exitSignal = sig;
        resolve(code);
      });
    });
    void exited.catch(() => {});
    running.stdin.on('error', error => fail(error));
    abort = () => { stopped ??= stopCli(running); };
    options.signal.addEventListener('abort', abort, { once: true });
    lines = createInterface({ input: running.stdout, crlfDelay: Infinity });
    const send = (value: object) => {
      if (fatalError) return;
      if (running.stdin.destroyed || !running.stdin.writable) {
        fail(resultError('Claude Code 标准输入已关闭，无法发送请求'));
        return;
      }
      try {
        running.stdin.write(JSON.stringify(value) + '\n', error => {
          if (error) fail(error);
        });
      } catch (error) {
        fail(error);
      }
    };
    watchdog.start();
    send({ type: 'control_request', request_id: 'creaone-init', request: { subtype: 'initialize' } });
    let sent = false;
    for await (const line of lines) {
      if (fatalError) throw fatalError;
      options.signal.throwIfAborted();
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      watchdog.reset();
      const event = object(parsed);
      if (event.type === 'control_response' && object(event.response).request_id === 'creaone-init') {
        if (object(event.response).subtype !== 'success') throw resultError(event.response, stderrTail.sanitized(), options.resume);
        if (!sent) send(userMessage(options.prompt, options.messageUuid));
        sent = true;
      } else if (event.type === 'control_request') {
        const request = object(event.request);
        const input = object(request.input);
        watchdog.pause();
        void approvalResponse(() => request.subtype === 'can_use_tool' && options.approve(
            string(request.tool_name), input, string(request.tool_use_id) || string(event.request_id), undefined, string(request.blocked_path),
          ), input).then(response => {
          send({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response } });
        }).catch(error => {
          fail(error);
        }).finally(() => {
          watchdog.resume();
        });
      } else {
        yield event;
        if (event.type === 'result') {
          return;
        }
      }
    }
    if (fatalError) throw fatalError;
    await exited;
    if (fatalError) throw fatalError;
    options.signal.throwIfAborted();
    const stderrSummary = stderrTail.sanitized();
    const exitHint = exitSignal ? `信号 ${exitSignal}` : exitCode !== null ? `退出码 ${exitCode}` : '连接意外断开';
    throw resultError(`Claude Code 在返回终态前退出（${exitHint}）`, stderrSummary, options.resume);
  } finally {
    watchdog.dispose();
    lines?.close();
    options.signal.removeEventListener('abort', abort);
    if (child) await (stopped ?? stopCli(child));
    await settings.close();
  }
}

async function* defaultRunner(executable: string, options: RunnerOptions) {
  let started = false;
  try {
    for await (const event of runSdk(executable, options)) {
      started = true;
      yield event;
    }
  } catch (error) {
    // SDK 空闲超时严禁回退到 CLI 重放整轮（即使发生在首帧前也可能已发出上游请求）；
    // 原会话已失效是确定性失败：不再拿同一失效 ID 去 CLI 通道重试，交给 run() 一次性回退新会话。
    if (started || options.signal.aborted || isClaudeIdleTimeoutError(error) || isClaudeSessionUnavailable(error, options.resume)) throw error;
    yield* runCli(executable, options);
  }
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly id = 'claude-code';
  readonly name = 'Claude Code';
  readonly resumeFallbackHandoff = true;
  readonly capabilities = {
    ...externalCapabilities,
    canInjectMcp: true,
    supportsOfficeAndBrowser: true,
    enforcedReadOnly: true,
  };
  readonly externalSessions: HarnessExternalSessionSource;
  private readonly runner: Runner;
  private readonly idleTimeoutMs: number;

  constructor(
    runner: Runner = defaultRunner,
    sessionReader: () => Promise<ClaudeSessionReader> = defaultClaudeSessionReader,
    idleTimeoutMs: number = DEFAULT_CLAUDE_IDLE_TIMEOUT_MS,
  ) {
    this.runner = runner;
    this.externalSessions = createClaudeExternalSessions(sessionReader);
    this.idleTimeoutMs = idleTimeoutMs;
  }

  nativeConfigRevision() {
    return nativeConfigRevision(this.id);
  }

  nativeConfigRevisionAsync(_config: UpdateHarnessConfigInput, timeoutMs?: number) {
    return nativeConfigRevisionAsync(this.id, process.env, timeoutMs);
  }

  async probe(config: UpdateHarnessConfigInput, signal: AbortSignal) {
    let authenticated = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ||
      process.env.CLAUDE_CODE_OAUTH_TOKEN) ||
      await hasCredentialsAsync(engineConfigFile('CLAUDE_CONFIG_DIR', '.claude', '.credentials.json'),
        auth => Boolean(object(auth.claudeAiOauth).accessToken || auth.apiKey)) ||
      await hasCredentialsAsync(engineConfigFile('CLAUDE_CONFIG_DIR', '.claude', 'settings.json'), settings => {
        const env = object(settings.env);
        return Boolean(string(settings.apiKeyHelper).trim() || string(env.ANTHROPIC_API_KEY).trim() ||
          string(env.ANTHROPIC_AUTH_TOKEN).trim() || string(env.CLAUDE_CODE_OAUTH_TOKEN).trim());
      });
    let info = await probeCli(this, 'claude', config, authenticated, signal);
    if (!info.executablePath || !info.available) return info;
    const executable = info.executablePath;
    if (!authenticated) {
      try {
        const result = await runProcess(executable, ['auth', 'status', '--json'], homedir(), signal, 2500,
          await agentCliEnvironmentAsync());
        authenticated = object(JSON.parse(result.stdout)).loggedIn === true;
        if (authenticated) info = { ...info, authenticated, reason: null };
      } catch {
        signal.throwIfAborted();
      }
    }
    const controller = new AbortController();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    const abort = () => controller.abort(deadline.reason);
    deadline.addEventListener('abort', abort, { once: true });
    const children = new Set<ChildProcessWithoutNullStreams>();
    let session: ReturnType<typeof import('@anthropic-ai/claude-agent-sdk/core')['query']> | undefined;
    const hold = Promise.withResolvers<void>();
    try {
      const { query } = await import('@anthropic-ai/claude-agent-sdk/core');
      deadline.throwIfAborted();
      const empty: AsyncIterable<SDKUserMessage> = { async *[Symbol.asyncIterator]() { await hold.promise; } };
      session = query({ prompt: empty, options: { ...buildClaudeSdkOptions(executable, controller, children), cwd: homedir(), persistSession: false } });
      const models = await session.supportedModels();
      const defaultModel = nativeConfiguredDefaultModel(this.id) ||
        config.defaultModel || models.find(model => model.value === 'default')?.value || '';
      return {
        ...info,
        defaultModel,
        models: modelOptions(models.map(model => {
          const supportedReasoningLevels = model.supportsEffort && Array.isArray(model.supportedEffortLevels)
            ? normalizeExplicitReasoningLevels(model.supportedEffortLevels)
            : [];
          return {
            id: model.value,
            label: model.displayName,
            ...(supportedReasoningLevels.length ? { supportedReasoningLevels } : {}),
          };
        }), defaultModel),
      };
    } catch {
      return info;
    } finally {
      deadline.removeEventListener('abort', abort);
      hold.resolve();
      session?.close();
      await Promise.allSettled([...children].map(stopCli));
    }
  }

  async run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks): Promise<HarnessTurnSourceEvidence | void> {
    if (!request.executablePath) throw new ApiError(40001, '未找到 Claude Code 可执行文件，请检查引擎设置');
    let sessionId = '';
    let succeeded = false;
    let delivered = false;
    let activeMessageId = '';
    let messageSequence = 0;
    const merger = new ClaudeStreamMerger();
    const eventCounts: Record<string, number> = {};
    const parentToolCalls = new Map<string, { settled: boolean; failed: boolean; sideEffect: boolean }>();
    let toolCallCount = 0;
    let toolResultCount = 0;
    let sideEffectToolCount = 0;
    let resultSubtype: string | undefined;
    let resultStopReason: string | undefined;
    let resultNumTurns: number | undefined;
    let resultIsError: boolean | undefined;
    let exitCode: number | null | undefined;
    let exitSignal: string | null | undefined;
    let lastErrorSummary: string | undefined;
    const recordEventCount = (key: string) => {
      eventCounts[key] = (eventCounts[key] ?? 0) + 1;
    };
    const emitOutcome = () => {
      const unsettledToolCallIds: string[] = [];
      const failedToolCallIds: string[] = [];
      for (const [id, state] of parentToolCalls) {
        if (!state.settled) unsettledToolCallIds.push(id);
        else if (state.failed) failedToolCallIds.push(id);
      }
      const engineConfirmedZeroExecution =
        resultNumTurns === 0 &&
        merger.effectiveTextLength === 0 &&
        merger.effectiveReasoningLength === 0 &&
        toolCallCount === 0 &&
        toolResultCount === 0;
      callbacks.reportOutcome?.({
        confirmedStarted: delivered,
        ...(engineConfirmedZeroExecution ? { engineConfirmedZeroExecution: true } : {}),
        eventCounts: { ...eventCounts },
        effectiveTextLength: merger.effectiveTextLength,
        effectiveReasoningLength: merger.effectiveReasoningLength,
        toolCallCount,
        toolResultCount,
        sideEffectToolCount,
        ...(unsettledToolCallIds.length ? { unsettledToolCallIds } : {}),
        ...(failedToolCallIds.length ? { failedToolCallIds } : {}),
        ...(resultSubtype !== undefined ? { subtype: resultSubtype } : {}),
        ...(resultStopReason !== undefined ? { stopReason: resultStopReason } : {}),
        ...(resultNumTurns !== undefined ? { numTurns: resultNumTurns } : {}),
        ...(resultIsError !== undefined ? { isError: resultIsError } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(exitSignal !== undefined ? { signal: exitSignal } : {}),
        snapshotFilled: merger.snapshotFilled,
        resultFallbackUsed: merger.resultFallbackUsed,
        ...(lastErrorSummary ? { stderrSummary: lastErrorSummary } : {}),
      });
    };
    // 原会话失效的一次性回退判定（照 Codex 保守模型）：仅在路由层已 opt-in 预备交接
    // （fallbackRequiresHandoff 已声明或已给完整 resumeFallbackPrefix）、本轮零送达/零输出/
    // 零工具且未取消、且错误确认绑定本轮 resume 目标的原会话不存在（权限/网络/读取失败
    // 已在识别层否决）时，才允许丢弃失效 ID 新开会话；其余情况一律原样报错。
    const canResumeFallback = (error: unknown) => Boolean(
      request.externalSessionId && !delivered && !request.signal.aborted &&
      toolCallCount === 0 && merger.effectiveTextLength === 0 && merger.effectiveReasoningLength === 0 &&
      !(resultNumTurns !== undefined && resultNumTurns > 0) &&
      (request.fallbackRequiresHandoff !== undefined || request.resumeFallbackPrefix?.trim()) &&
      isClaudeSessionUnavailable(error, request.externalSessionId),
    );
    let resumeFallbackPending = false;
    const messageUsageSnapshots = new Map<string, NormalizedUsageSnapshot>();
    const metricRequests = new Set<string>();
    const metricUsage = new Map<string, number>();
    const metricFinished = new Set<string>();
    const reportMessageUsage = (rawId: string, rawUsage: unknown, final: boolean) => {
      const parsed = normalizeRawUsage(rawUsage, 'anthropic-messages');
      const hasSignal = parsed.inputTokens !== undefined || parsed.outputTokens !== undefined || parsed.cacheReported || Boolean(parsed.cacheCreationReported);
      if (!hasSignal) return;
      const reqId = rawId || `claude-msg-${++messageSequence}`;
      const previous = messageUsageSnapshots.get(reqId);
      const merged = mergeNormalizedUsage(previous, parsed, final && Boolean(previous));
      messageUsageSnapshots.set(reqId, merged);
      const record: RequestUsageRecord = {
        requestId: reqId,
        source: 'claude-code',
        ...merged,
        final,
      };
      callbacks.usage?.({
        ...(merged.contextTokens !== undefined ? { contextTokens: merged.contextTokens } : {}),
        requestUsage: record,
      });
      if (!request.modelRoute && merged.outputTokens !== undefined) {
        metricRequests.add(reqId);
        // 同一 message 可能对应多个 assistant 内容块；保留最后一次累计值，不重复相加。
        metricUsage.set(reqId, merged.outputTokens);
        callbacks.metric?.({ type: 'usage', requestId: reqId, outputTokens: merged.outputTokens });
      }
    };
    const observeMetric = (requestId: string, delta: string) => {
      if (!requestId || !delta || request.modelRoute) return;
      metricRequests.add(requestId);
      callbacks.metric?.({ type: 'output', requestId, delta });
    };
    const finishMetric = (requestId: string, outcome: 'complete' | 'cancelled' | 'error') => {
      if (!requestId || request.modelRoute || metricFinished.has(requestId)) return;
      metricRequests.add(requestId);
      metricFinished.add(requestId);
      callbacks.metric?.({ type: 'finish', requestId, outcome });
    };
    const sourceUserMessageId = randomUUID();
    const sourceMessages = new Map<string, NonNullable<HarnessTurnSourceEvidence['messages']>[number]>([[
      sourceUserMessageId,
      { id: sourceUserMessageId, role: 'user' },
    ]]);
    const resetMessageState = (id = '') => {
      activeMessageId = id;
      if (!id) merger.endCurrentMessage();
    };
    const calls = new Map<string, { name: string; started: number }>();
    const worker = Boolean(request.worker) || (request.depth ?? 0) > 0;
    const readOnly = request.permissionCap === 'read_only' || (worker && request.worker?.mode !== 'workspace_write');
    // 路由只为受限轮次签发历史专用令牌；只读权限仍可挂载这份不含写工具与派单工具的 MCP。
    const mcpServers = worker ? undefined : request.mcpServers;
    const tools = readOnly ? readTools : worker ? [...readTools, ...writeTools, ...shellTools] : undefined;
    const explicitEffort = request.reasoning && request.reasoning !== 'auto' ? request.reasoning : undefined;
    const run = this.runner(request.executablePath, {
      cwd: request.cwd, prompt: turnPrompt(request), model: request.modelId && request.modelId !== 'default' ? request.modelId : undefined,
      ...(explicitEffort ? { effort: explicitEffort } : {}),
      idleTimeoutMs: this.idleTimeoutMs,
      modelRoute: request.modelRoute,
      signal: request.signal, resume: request.externalSessionId, includePartialMessages: true, mcpServers, tools,
      ephemeral: worker && !request.persistNativeSession, readOnly,
      messageUuid: sourceUserMessageId,
      approve: async (name, input, callId, signal, blockedPath) => {
        if (mcpServers?.[ORCHESTRATOR_MCP_NAME] && name.startsWith('mcp__' + ORCHESTRATOR_MCP_NAME + '__')) {
          if (!readOnly || name === 'mcp__' + ORCHESTRATOR_MCP_NAME + '__read_session_history') return true;
        }
        if (tools && !tools.includes(name)) return false;
        if (readOnly && (!readTools.includes(name) || Boolean(blockedPath))) return false;
        const shell = shellTools.includes(name);
        const read = readTools.includes(name);
        const writePath = writeTools.includes(name)
          ? string(input.file_path) || string(input.notebook_path) : '';
        if (worker && writeTools.includes(name) && !writePath) return false;
        // 只读工具在工作区内默认标为 L1，终端命令交由路由/编排器的风险评估统一分级。
        const allowed = await callbacks.approve({
          callId, toolName: shell ? 'run_shell' : name, riskLevel: shell ? 'L3' : read ? 'L1' : 'L2',
          commandOrPath: shell ? string(input.command) : blockedPath || writePath || string(input.file_path) || string(input.path) || name,
          allowSession: !blockedPath, outsideWorkspace: Boolean(blockedPath), blockedPath,
          writePaths: writePath ? [writePath] : undefined,
        }, signal);
        return allowed;
      },
    });
    let pendingSessionId = '';
    const compactBoundaries = new Set<string>();
    let reportedSessionId = '';
    let reportedSignature = '';
    const reportSource = () => {
      const externalSessionId = sessionId || pendingSessionId || request.externalSessionId || '';
      const signature = [...sourceMessages.keys()].join('\0');
      if (externalSessionId === reportedSessionId && signature === reportedSignature) return;
      reportedSessionId = externalSessionId;
      reportedSignature = signature;
      callbacks.sourceEvidence?.({
        externalSessionId,
        messages: [...sourceMessages.values()],
      });
    };
    try {
    for await (const value of run) {
      request.signal.throwIfAborted();
      const event = object(value);
      const eventType = string(event.type) || 'unknown';
      const externalId = string(event.session_id);
      if (externalId) pendingSessionId = externalId;
      const stream = object(event.event);
      const streamType = string(stream.type);
      const isSubagent = ClaudeStreamMerger.isSubagentEvent(event, stream);
      recordEventCount(eventType === 'stream_event' && streamType ? `stream:${streamType}` : eventType);
      // 被动感知 Claude Code 原生上下文压缩边界（不干预引擎自身压缩时机与策略）。
      if (!isSubagent && eventType === 'system' && string(event.subtype) === 'compact_boundary') {
        const uuid = string(event.uuid);
        if (uuid && compactBoundaries.has(uuid)) continue;
        if (uuid) compactBoundaries.add(uuid);
        const meta = object(event.compact_metadata);
        const trigger = string(meta.trigger) || undefined;
        const preTokens = nonNegativeInt(meta.pre_tokens);
        callbacks.nativeCompacted?.({
          ...(trigger ? { trigger } : {}),
          ...(preTokens !== undefined ? { preTokens } : {}),
        });
      }
      // 严禁仅凭 system 帧、session_id 或空 success / num_turns=0 的 result 确认送达。
      // 只有协议给出实际消费输入的证据后才确认送达并绑定会话，否则异常空终态不会推进同步游标。
      const resultHasContent = event.type === 'result' && !event.is_error &&
        typeof event.result === 'string' && event.result.trim().length > 0;
      const resultHasTurns = event.type === 'result' && !event.is_error &&
        typeof event.num_turns === 'number' && event.num_turns > 0 &&
        (resultHasContent || toolCallCount > 0 || merger.effectiveTextLength > 0);
      const acceptanceEvidence =
        event.type === 'assistant' || event.type === 'user' ||
        (event.type === 'stream_event' && (
          stream.type === 'message_start' ||
          stream.type === 'content_block_start' ||
          ['text_delta', 'thinking_delta', 'input_json_delta'].includes(string(object(stream.delta).type))
        )) ||
        resultHasTurns;
      if (!delivered && acceptanceEvidence) {
        delivered = true;
        // 已知会话 ID 时先 bind 再 delivered（与 Codex/Pi 一致），让路由层送达处理直接拿到
        // 本轮实际会话（尤其回退后的新会话），而不是先以空/旧 ID 记账再靠 bind 补记。
        if (pendingSessionId && sessionId !== pendingSessionId) {
          callbacks.bind(pendingSessionId);
          sessionId = pendingSessionId;
        }
        callbacks.delivered?.();
        reportSource();
      }
      if (delivered && pendingSessionId && sessionId !== pendingSessionId) {
        callbacks.bind(pendingSessionId);
        sessionId = pendingSessionId;
        reportSource();
      }
      if (event.type === 'stream_event') {
        if (stream.type === 'message_start') {
          const startMessage = object(stream.message);
          const nextMessageId = isSubagent
            ? (string(startMessage.id) || `claude-sub-${++messageSequence}`)
            : merger.startMessage(string(startMessage.id), false);
          if (!isSubagent) {
            if (activeMessageId && nextMessageId && activeMessageId !== nextMessageId) {
              // 同一轮里开始下一请求仍未收到上一请求的 message_stop：有最终 assistant
              // 用量才视为正常收尾，否则按重试前的失败请求归因。
              finishMetric(activeMessageId, metricUsage.has(activeMessageId) ? 'complete' : 'error');
            }
            activeMessageId = nextMessageId;
          }
          if (object(startMessage.usage) && Object.keys(object(startMessage.usage)).length) {
            reportMessageUsage(nextMessageId, startMessage.usage, false);
          }
        } else if (stream.type === 'content_block_start') {
          const contentBlock = object(stream.content_block);
          merger.startBlock(stream.index, contentBlock.type, isSubagent, string(contentBlock.id));
        } else if (stream.type === 'message_delta') {
          const deltaUsage = object(stream.usage);
          const deltaStopReason = string(object(stream.delta).stop_reason);
          if (!isSubagent && deltaStopReason) resultStopReason = deltaStopReason;
          if (Object.keys(deltaUsage).length) {
            const reqId = isSubagent
              ? `claude-sub-${++messageSequence}`
              : (activeMessageId || `claude-msg-${++messageSequence}`);
            if (!isSubagent) activeMessageId = reqId;
            reportMessageUsage(reqId, deltaUsage, true);
          }
        } else if (stream.type === 'message_stop') {
          if (!isSubagent) finishMetric(activeMessageId, 'complete');
        } else if (stream.type === 'error') {
          if (!isSubagent) finishMetric(activeMessageId, 'error');
        }
        const delta = object(stream.delta);
        if (!isSubagent) {
          const merged = merger.applyStreamDelta(stream, false);
          if (merged) {
            activeMessageId = merged.messageId;
            observeMetric(activeMessageId, merged.delta);
            callbacks.emit(merged.kind, { delta: merged.delta });
          } else if (delta.type === 'input_json_delta' && string(delta.partial_json)) {
            // 工具参数也是模型有效输出；只进入性能计量，不伪装成正文事件。
            observeMetric(activeMessageId, string(delta.partial_json));
          }
        }
      }
      const message = object(event.message);
      const content = message.content;
      if (event.type === 'assistant' && !isSubagent && Array.isArray(content) &&
          externalTextBlocks(content).trim()) {
        const messageId = string(event.uuid) || string(message.uuid);
        if (messageId) {
          const createdAt = externalIsoTime(
            (event as Record<string, unknown>).timestamp ?? message.timestamp ?? message.created_at,
          );
          sourceMessages.set(messageId, {
            id: messageId,
            role: 'assistant',
            ...(createdAt ? { createdAt } : {}),
          });
          if (delivered) reportSource();
        }
      }
      if (event.type === 'assistant' || event.type === 'result') {
        const usage = object(event.type === 'result' ? event.usage : message.usage);
        if (event.type === 'result') {
          const parsed = normalizeRawUsage(usage, 'anthropic-messages');
          const models = Object.values(object(event.modelUsage));
          const primaryModelUsage = object(models.length === 1 ? models[0] : object(event.modelUsage)[request.modelId ?? '']);
          const window = nonNegativeInt(primaryModelUsage.contextWindow);
          // 部分版本的 result.usage 缺失缓存字段，而 modelUsage 单模型明细仍会携带。
          const modelCacheRead = nonNegativeInt(primaryModelUsage.cacheReadInputTokens);
          const modelCacheCreation = nonNegativeInt(primaryModelUsage.cacheCreationInputTokens);
          const cacheRead = parsed.cacheReadInputTokens ?? modelCacheRead;
          const cacheCreation = parsed.cacheCreationInputTokens ?? modelCacheCreation;
          const cacheCreationReported = parsed.cacheCreationReported === true || cacheCreation !== undefined;
          // 缓存读取与缓存创建独立判定：仅上报 cache_creation 不能证明 cache_read 为 0。
          const cacheReported = parsed.cacheReported || cacheRead !== undefined;
          if (parsed.uncachedInputTokens !== undefined || parsed.inputTokens !== undefined || parsed.outputTokens !== undefined || cacheReported || cacheCreationReported) {
            const inputTokens = parsed.uncachedInputTokens !== undefined
              ? parsed.uncachedInputTokens + (cacheRead ?? 0) + (cacheCreation ?? 0)
              : parsed.inputTokens;
            callbacks.usage?.({
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(parsed.uncachedInputTokens !== undefined ? { uncachedInputTokens: parsed.uncachedInputTokens } : {}),
              ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
              ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
              ...(cacheCreation !== undefined ? { cacheCreationInputTokens: cacheCreation } : {}),
              ...(cacheReported ? { cacheReported: true } : { cacheReported: false }),
              ...(cacheCreationReported ? { cacheCreationReported: true } : {}),
              ...(window !== undefined ? { contextWindow: window } : {}),
              authoritative: true,
            });
          } else if (window !== undefined) {
            callbacks.usage?.({ contextWindow: window });
          }
        } else if (Object.keys(usage).length) {
          const metricId = string(message.id) || activeMessageId || `claude-msg-${++messageSequence}`;
          if (!isSubagent && !activeMessageId) activeMessageId = metricId;
          reportMessageUsage(metricId, usage, true);
        }
      }
      if ((event.type === 'assistant' || event.type === 'user') && Array.isArray(content)) {
        if (event.type === 'assistant' && !isSubagent) {
          const messageId = string(message.id);
          if (messageId) activeMessageId = messageId;
          // 按消息 ID + 内容块索引归并完整快照，补齐缺失的流式内容且不重复输出。
          const filled = merger.applyAssistantSnapshot(event, content);
          for (const item of filled) {
            callbacks.emit(item.kind, { delta: item.delta });
          }
          if (!content.some(b => object(b).type === 'tool_use') && string(message.stop_reason) === 'end_turn') {
            merger.markFinalMessageComplete();
          }
        }
        for (const value of content) {
          const block = object(value);
          if (block.type === 'tool_use' && string(block.id) && !calls.has(string(block.id))) {
            const callId = string(block.id);
            const toolName = string(block.name);
            calls.set(callId, { name: toolName, started: Date.now() });
            if (!isSubagent) {
              const sideEffect = isSideEffectToolName(toolName);
              toolCallCount += 1;
              if (sideEffect) sideEffectToolCount += 1;
              parentToolCalls.set(callId, { settled: false, failed: false, sideEffect });
              merger.markIntermediateActivity();
            }
            callbacks.emit('tool_call', { callId, toolName, args: object(block.input), riskLevel: 'L2' });
          }
          if (block.type === 'tool_result') {
            const callId = string(block.tool_use_id);
            const call = calls.get(callId);
            const ok = block.is_error !== true;
            if (!isSubagent) {
              toolResultCount += 1;
              const tracked = parentToolCalls.get(callId);
              if (tracked) {
                tracked.settled = true;
                tracked.failed = !ok;
              }
              merger.markIntermediateActivity();
            }
            callbacks.emit('tool_result', { callId, toolName: call?.name ?? 'Claude Code', ok,
              summary: ok ? '工具执行完成' : '工具执行未完成', output: block.content, durationMs: call ? Date.now() - call.started : 0 });
          }
        }
        // 工具结果回传后即开启下一轮助手回复，关闭当前消息指针。
        if (event.type === 'user' && !isSubagent) resetMessageState();
      }
      if (event.type === 'result') {
        resultSubtype = string(event.subtype) || undefined;
        resultStopReason = string(event.stop_reason) || resultStopReason;
        resultNumTurns = typeof event.num_turns === 'number' ? event.num_turns : undefined;
        resultIsError = event.is_error === true;
        if (resultIsError || resultSubtype !== 'success') {
          lastErrorSummary = redactSensitiveText(
            typeof event.result === 'string' && event.result.trim()
              ? event.result
              : JSON.stringify(event.errors ?? event.subtype ?? 'result_error'),
          ).slice(0, 300);
          const error = resultError(event, '', request.externalSessionId);
          // 可回退的失效错误不预发终态证据，避免回退成功后旧尝试的失败证据污染本轮裁决；
          // 40901 阻断时由 catch 补发，不可回退时保持原有预发行为。
          if (!canResumeFallback(error)) emitOutcome();
          throw error;
        }
        // 成功终态 result 仅在没有完整正文时补充发射，绝不覆盖已知完整正文。
        const fallback = merger.applyResult(event);
        if (fallback) {
          callbacks.emit(fallback.kind, { delta: fallback.delta });
        }
        emitOutcome();
        succeeded = true;
        // Claude 的 result 已经是本轮协议终态。后台任务或常驻开发服务可能让底层流继续持有
        // 句柄；若继续等迭代器自然结束，回合会永久显示“正在生成回复”且耗时持续增长。
        // 主动结束本轮消费，让 runner 进入既有清理流程；不能把进程存活当成模型仍在生成。
        break;
      }
    }
    } catch (error) {
      if (error instanceof Error) lastErrorSummary ??= redactSensitiveText(error.message).slice(0, 300);
      if (!canResumeFallback(error)) {
        emitOutcome();
        throw error;
      }
      // 必须带历史新开会话但完整交接前缀缺失（预算不足）：回调前阻断，绝不静默新建空会话。
      if (request.fallbackRequiresHandoff && !request.resumeFallbackPrefix?.trim()) {
        emitOutcome();
        throw new ApiError(40901, 'Claude Code 原会话已失效，且目标模型上下文不足以建立带历史的新会话');
      }
      // 回退路径跳过 emitOutcome：本轮终态证据由第二次尝试统一上报。
      resumeFallbackPending = true;
    } finally {
      const outcome = request.signal.aborted ? 'cancelled' : succeeded ? 'complete' : 'error';
      if (!request.modelRoute) {
        for (const requestId of metricRequests) {
          if (!metricFinished.has(requestId)) finishMetric(requestId, outcome);
        }
      }
    }
    if (resumeFallbackPending) {
      // 先回调让路由/编排层作废旧作用域并恢复完整 systemAppend，再以完整交接前缀新开会话；
      // 第二次尝试 externalSessionId 为 undefined，结构性只回退一次，不会循环。
      callbacks.resumeFallback?.();
      return this.run({
        ...request,
        externalSessionId: undefined,
        handoffPrefix: request.resumeFallbackPrefix ?? request.handoffPrefix,
        resumeFallbackPrefix: undefined,
        fallbackRequiresHandoff: false,
      }, callbacks);
    }
    request.signal.throwIfAborted();
    if (!succeeded) {
      emitOutcome();
      throw resultError('Claude Code 未返回终态 result 即结束');
    }
    emitOutcome();
    return {
      externalSessionId: sessionId || pendingSessionId || request.externalSessionId || '',
      ...(sourceMessages.size ? { messages: [...sourceMessages.values()] } : {}),
    };
  }
}
