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
import { agentCliEnvironmentAsync, runProcess, spawnCliProcess } from '../../platform/process.ts';
import type {
  ExplicitReasoningLevel, ExternalSessionMessage, ExternalSessionSummary, UpdateHarnessConfigInput,
} from '../../shared/contract.ts';
import { normalizeExplicitReasoningLevels } from '../../shared/reasoning-capabilities.ts';
import { ApiError, providerFailure } from '../../shared/errors.ts';
import { ORCHESTRATOR_MCP_NAME } from '../orchestrator-mcp.ts';
import {
  mergeNormalizedUsage, nonNegativeInt, normalizeRawUsage, type NormalizedUsageSnapshot, type RequestUsageRecord,
} from '../usage-normalize.ts';
import { nativeConfigRevision, nativeConfigRevisionAsync, nativeConfiguredDefaultModel } from './native-config.ts';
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
  messageUuid?: SDKUserMessage['uuid'];
  modelRoute?: HarnessTurnRequest['modelRoute'];
  mcpServers?: HarnessTurnRequest['mcpServers'];
  tools?: string[];
  ephemeral?: boolean;
  readOnly?: boolean;
  approve: (name: string, input: Record<string, unknown>, callId: string, signal?: AbortSignal, blockedPath?: string) => Promise<boolean>;
};

export function buildClaudeSharedModelEnvironment(route: NonNullable<HarnessTurnRequest['modelRoute']>, base: NodeJS.ProcessEnv = process.env) {
  if (route.protocol !== 'anthropic-messages') {
    throw new ApiError(40001, 'Claude Code 需要 Anthropic Messages 协议连接');
  }
  const env = { ...base };
  for (const name of [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
  ]) delete env[name];
  env.ANTHROPIC_BASE_URL = route.baseUrl;
  env.ANTHROPIC_AUTH_TOKEN = route.token;
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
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
// 引擎返回的失败按统一分类给出原因（限流、鉴权、上下文超限等），无法归类时沿用兜底文案。
const resultError = (detail?: unknown) => providerFailure(detail,
  'Claude Code 未成功完成请求，请检查登录态或会话配置');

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
): Options {
  return {
    pathToClaudeCodeExecutable: executable, abortController: controller, permissionMode: 'default',
    settingSources: ['user'], strictMcpConfig: true, includePartialMessages: true,
    spawnClaudeCodeProcess({ command, args, cwd, env }) {
      const child = spawnCliProcess(command, args, { cwd, env });
      children.add(child);
      child.stderr.resume();
      child.stdin.on('error', () => {});
      return child;
    },
  };
}

const userMessage = (prompt: string, uuid?: SDKUserMessage['uuid']): SDKUserMessage => ({
  type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: '',
  ...(uuid ? { uuid } : {}),
});

async function* runSdk(executable: string, options: RunnerOptions) {
  const { query } = await import('@anthropic-ai/claude-agent-sdk/core');
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal.reason);
  options.signal.throwIfAborted();
  options.signal.addEventListener('abort', abort, { once: true });
  const settings = permissionSettings(options);
  const children = new Set<ChildProcessWithoutNullStreams>();
  let session: ReturnType<typeof query> | undefined;
  const baseOptions = buildClaudeSdkOptions(executable, controller, children);
  if (options.modelRoute) {
    const env = buildClaudeSharedModelEnvironment(options.modelRoute);
    baseOptions.env = env;
    const spawn = baseOptions.spawnClaudeCodeProcess!;
    baseOptions.spawnClaudeCodeProcess = context => spawn({ ...context, env: buildClaudeSharedModelEnvironment(options.modelRoute!, env as NodeJS.ProcessEnv) });
  }
  try {
    async function* input() { yield userMessage(options.prompt, options.messageUuid); }
    session = query({ prompt: input(), options: {
      ...baseOptions, settings: settings.path, cwd: options.cwd,
      model: options.modelRoute?.modelId ?? options.model, resume: options.resume,
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.modelRoute ? { settingSources: [] } : {}),
      mcpServers: options.mcpServers, tools: options.tools,
      ...(options.ephemeral && { persistSession: false }),
      canUseTool: (name, input, context) => approvalResponse(
        () => options.approve(name, input, context.toolUseID, context.signal, context.blockedPath), input),
    } });
    yield* session;
  } finally {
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
      cwd: options.cwd, ...(options.modelRoute ? { env: buildClaudeSharedModelEnvironment(options.modelRoute) } : {}),
    });
    running.stderr.resume();
    const exited = new Promise<number | null>((resolve, reject) => {
      running.once('error', reject);
      running.once('close', resolve);
    });
    void exited.catch(() => {});
    running.stdin.on('error', () => {});
    abort = () => { stopped ??= stopCli(running); };
    options.signal.addEventListener('abort', abort, { once: true });
    const lines = createInterface({ input: running.stdout, crlfDelay: Infinity });
    const send = (value: object) => {
      if (!running.stdin.destroyed && running.stdin.writable) {
        running.stdin.write(JSON.stringify(value) + '\n');
      }
    };
    send({ type: 'control_request', request_id: 'creaone-init', request: { subtype: 'initialize' } });
    let sent = false;
    for await (const line of lines) {
      options.signal.throwIfAborted();
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const event = object(parsed);
      if (event.type === 'control_response' && object(event.response).request_id === 'creaone-init') {
        if (object(event.response).subtype !== 'success') throw resultError(event.response);
        if (!sent) send(userMessage(options.prompt, options.messageUuid));
        sent = true;
      } else if (event.type === 'control_request') {
        const request = object(event.request);
        const input = object(request.input);
        void approvalResponse(() => request.subtype === 'can_use_tool' && options.approve(
            string(request.tool_name), input, string(request.tool_use_id) || string(event.request_id), undefined, string(request.blocked_path),
          ), input).then(response => {
          send({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response } });
        }).catch(() => {});
      } else {
        yield event;
        if (event.type === 'result') return;
      }
    }
    await exited;
    options.signal.throwIfAborted();
    throw resultError();
  } finally {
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
    if (started || options.signal.aborted) throw error;
    yield* runCli(executable, options);
  }
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly id = 'claude-code';
  readonly name = 'Claude Code';
  readonly capabilities = {
    ...externalCapabilities,
    canInjectMcp: true,
    supportsOfficeAndBrowser: true,
    enforcedReadOnly: true,
  };
  readonly externalSessions: HarnessExternalSessionSource;
  private readonly runner: Runner;

  constructor(
    runner: Runner = defaultRunner,
    sessionReader: () => Promise<ClaudeSessionReader> = defaultClaudeSessionReader,
  ) {
    this.runner = runner;
    this.externalSessions = createClaudeExternalSessions(sessionReader);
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

  async run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks) {
    if (!request.executablePath) throw new ApiError(40001, '未找到 Claude Code 可执行文件，请检查引擎设置');
    let sessionId = '';
    let succeeded = false;
    let delivered = false;
    let activeMessageId = '';
    let streamedText = '';
    let streamedReasoning = '';
    let messageSequence = 0;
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
      streamedText = '';
      streamedReasoning = '';
    };
    const calls = new Map<string, { name: string; started: number }>();
    const worker = Boolean(request.worker) || (request.depth ?? 0) > 0;
    const readOnly = request.permissionCap === 'read_only' || (worker && request.worker?.mode !== 'workspace_write');
    const mcpServers = worker || readOnly || request.disableOrchestration ? undefined : request.mcpServers;
    const tools = readOnly ? readTools : worker ? [...readTools, ...writeTools, ...shellTools] : undefined;
    const explicitEffort = request.reasoning && request.reasoning !== 'auto' ? request.reasoning : undefined;
    const run = this.runner(request.executablePath, {
      cwd: request.cwd, prompt: turnPrompt(request), model: request.modelId && request.modelId !== 'default' ? request.modelId : undefined,
      ...(explicitEffort ? { effort: explicitEffort } : {}),
      modelRoute: request.modelRoute,
      signal: request.signal, resume: request.externalSessionId, includePartialMessages: true, mcpServers, tools,
      ephemeral: worker, readOnly,
      messageUuid: sourceUserMessageId,
      approve: async (name, input, callId, signal, blockedPath) => {
        if (!readOnly && mcpServers?.[ORCHESTRATOR_MCP_NAME] && name.startsWith('mcp__' + ORCHESTRATOR_MCP_NAME + '__')) return true;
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
      const externalId = string(event.session_id);
      if (externalId) pendingSessionId = externalId;
      const stream = object(event.event);
      // system 帧或带 session_id 的错误终帧只能证明进程建立过连接。只有协议给出实际消费输入的
      // 证据后才确认送达；否则 num_turns=0 的错误会错误消耗待交接内容并推进同步游标。
      const acceptanceEvidence =
        event.type === 'assistant' || event.type === 'user' ||
        (event.type === 'stream_event' && (
          stream.type === 'message_start' || ['text_delta', 'thinking_delta'].includes(string(object(stream.delta).type))
        )) ||
        (event.type === 'result' && (
          (!event.is_error && event.subtype === 'success') ||
          (typeof event.num_turns === 'number' && event.num_turns > 0)
        ));
      if (!delivered && acceptanceEvidence) {
        delivered = true;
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
          const nextMessageId = string(startMessage.id) || `claude-msg-${++messageSequence}`;
          if (activeMessageId && nextMessageId && activeMessageId !== nextMessageId) {
            // 同一轮里开始下一请求仍未收到上一请求的 message_stop：有最终 assistant
            // 用量才视为正常收尾，否则按重试前的失败请求归因。
            finishMetric(activeMessageId, metricUsage.has(activeMessageId) ? 'complete' : 'error');
          }
          resetMessageState(nextMessageId);
          if (object(startMessage.usage) && Object.keys(object(startMessage.usage)).length) {
            reportMessageUsage(nextMessageId, startMessage.usage, false);
          }
        } else if (stream.type === 'message_delta') {
          const deltaUsage = object(stream.usage);
          if (Object.keys(deltaUsage).length) {
            const reqId = activeMessageId || `claude-msg-${++messageSequence}`;
            activeMessageId = reqId;
            reportMessageUsage(reqId, deltaUsage, true);
          }
        } else if (stream.type === 'message_stop') finishMetric(activeMessageId, 'complete');
        else if (stream.type === 'error') finishMetric(activeMessageId, 'error');
        const delta = object(stream.delta);
        if (delta.type === 'text_delta' && string(delta.text)) {
          const text = string(delta.text);
          streamedText += text;
          observeMetric(activeMessageId, text);
          callbacks.emit('text_delta', { delta: text });
        } else if (delta.type === 'thinking_delta' && string(delta.thinking)) {
          const thinking = string(delta.thinking);
          streamedReasoning += thinking;
          observeMetric(activeMessageId, thinking);
          callbacks.emit('reasoning_delta', { delta: thinking });
        } else if (delta.type === 'input_json_delta' && string(delta.partial_json)) {
          // 工具参数也是模型有效输出；只进入性能计量，不伪装成正文事件。
          observeMetric(activeMessageId, string(delta.partial_json));
        }
      }
      const message = object(event.message);
      const content = message.content;
      if (event.type === 'assistant' && !event.parent_tool_use_id && Array.isArray(content) &&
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
          if (!activeMessageId) activeMessageId = metricId;
          reportMessageUsage(metricId, usage, true);
        }
      }
      if ((event.type === 'assistant' || event.type === 'user') && Array.isArray(content)) {
        if (event.type === 'assistant') {
          const messageId = string(message.id);
          if (messageId && activeMessageId && messageId !== activeMessageId) resetMessageState(messageId);
          else if (messageId && !activeMessageId) activeMessageId = messageId;
        }
        for (const value of content) {
          const block = object(value);
          // 仅在流式帧未输出过该段正文或思考内容时兜底补发，避免块下标不一致导致重复输出。
          if (event.type === 'assistant') {
            const blockText = block.type === 'text' ? string(block.text) : '';
            if (blockText && !streamedText.includes(blockText)) {
              streamedText += blockText;
              callbacks.emit('text_delta', { delta: blockText });
            }
            const blockThinking = block.type === 'thinking' ? string(block.thinking) : '';
            if (blockThinking && !streamedReasoning.includes(blockThinking)) {
              streamedReasoning += blockThinking;
              callbacks.emit('reasoning_delta', { delta: blockThinking });
            }
          }
          if (block.type === 'tool_use' && string(block.id) && !calls.has(string(block.id))) {
            const callId = string(block.id);
            const toolName = string(block.name);
            calls.set(callId, { name: toolName, started: Date.now() });
            callbacks.emit('tool_call', { callId, toolName, args: object(block.input), riskLevel: 'L2' });
          }
          if (block.type === 'tool_result') {
            const callId = string(block.tool_use_id);
            const call = calls.get(callId);
            const ok = block.is_error !== true;
            callbacks.emit('tool_result', { callId, toolName: call?.name ?? 'Claude Code', ok,
              summary: ok ? '工具执行完成' : '工具执行未完成', output: block.content, durationMs: call ? Date.now() - call.started : 0 });
          }
        }
        // 工具结果回传后即开启下一轮助手回复，重置已流式文本缓冲。
        if (event.type === 'user') resetMessageState();
      }
      if (event.type === 'result') {
        if (event.is_error || event.subtype !== 'success') throw resultError(event);
        succeeded = true;
        // Claude 的 result 已经是本轮协议终态。后台任务或常驻开发服务可能让底层流继续持有
        // 句柄；若继续等迭代器自然结束，回合会永久显示“正在生成回复”且耗时持续增长。
        // 主动结束本轮消费，让 runner 进入既有清理流程；不能把进程存活当成模型仍在生成。
        break;
      }
    }
    } finally {
      const outcome = request.signal.aborted ? 'cancelled' : succeeded ? 'complete' : 'error';
      if (!request.modelRoute) {
        for (const requestId of metricRequests) {
          if (!metricFinished.has(requestId)) finishMetric(requestId, outcome);
        }
      }
    }
    request.signal.throwIfAborted();
    if (!succeeded) throw resultError();
    return {
      externalSessionId: sessionId || pendingSessionId || request.externalSessionId || '',
      ...(sourceMessages.size ? { messages: [...sourceMessages.values()] } : {}),
    };
  }
}
