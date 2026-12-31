import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildIsolatedAgentEnvironment, spawnCliProcess } from '../../platform/process.ts';
import type {
  ExplicitReasoningLevel, ExternalSessionMessage, ExternalSessionSummary, HarnessModelOption, UpdateHarnessConfigInput,
} from '../../shared/contract.ts';
import { normalizeExplicitReasoningLevels } from '../../shared/reasoning-capabilities.ts';
import { ApiError, providerFailure, rpcDeliveryUnknown } from '../../shared/errors.ts';
import { ORCHESTRATOR_MCP_NAME } from '../orchestrator-mcp.ts';
import { PausableTimeout } from '../pausable-timeout.ts';
import { nonNegativeInt } from '../usage-normalize.ts';
import { JsonRpcStdio } from './jsonrpc-stdio.ts';
import { nativeConfigRevision, nativeConfigRevisionAsync, nativeConfiguredDefaultModel } from './native-config.ts';
import { engineConfigFile, hasCredentialsAsync, modelOptions, probeCli, resolveHarnessExecutable } from './registry.ts';
import { externalCapabilities, object, string, turnPrompt } from './types.ts';
import type {
  HarnessUsage, HarnessAdapter, HarnessExternalSessionSource, HarnessTurnCallbacks, HarnessTurnRequest,
} from './types.ts';
import {
  externalCwdAvailable, externalIsoTime, externalMessageKey, externalProfileIdentity, externalTextBlocks,
  externalHistoryRevision, normalizeExternalMessages,
} from './external-sessions-util.ts';
import { isSideEffectToolName } from './turn-outcome.ts';

type CodexProcessFactory = (executable: string, options?: { env?: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;
export const CODEX_APP_SERVER_ARGS = ['app-server', '--disable', 'hooks', '-c', 'notify=[]'] as const;
const turnTimeoutMs = 25 * 60_000;
type Item = Record<string, unknown>;
type ActiveTurn = {
  callbacks: HarnessTurnCallbacks;
  approvalSignal: AbortController;
  /** 仅由 turn/start RPC 返回确认的正式原生轮次 ID。 */
  confirmedTurnId?: string;
  /** 通知流中先行观察到、但尚未经过 turn/start RPC 确认的候选轮次 ID。 */
  candidateTurnId?: string;
  /** 在确认正式 ID 之前暂存的 turn/completed 通知，防止提前误判终态。 */
  pendingCompleted?: Item;
  /** 未确认前收到的命中 retiredTurnIds 的 turn/completed，按 turnId 暂存避免污染 candidateTurnId。 */
  pendingRetiredCompleted?: Map<string, Item>;
  worker?: HarnessTurnRequest['worker'];
  readOnly?: boolean;
  orchestratorMcp?: boolean;
  items: Map<string, Item>;
  textItems: Set<string>;
  /** 按 itemId 记录已流式输出的正文，item/completed 时可增量补齐尾部而非全量跳过。 */
  streamedTextByItem: Map<string, string>;
  effectiveTextLength: number;
  effectiveReasoningLength: number;
  toolCallCount: number;
  toolResultCount: number;
  sideEffectToolCount: number;
  toolStates: Map<string, { settled: boolean; failed: boolean }>;
  compactedIds?: Set<string>;
  eventCounts: Record<string, number>;
  snapshotFilled: boolean;
  usage?: HarnessUsage;
  usageSequence?: number;
  lastTotal?: number;
  pauseTimeout: () => void;
  resumeTimeout: () => void;
  resetTimeout?: () => void;
  notify: (params: Item) => void;
  fail: (error: Error) => void;
};

function codexThreadUnavailable(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const failure = error as { rpcResponse?: unknown; rpcDetail?: unknown; message?: unknown };
  if (failure.rpcResponse !== true) return false;
  const detail = [failure.rpcDetail, failure.message].filter((value): value is string => typeof value === 'string').join('\n');
  return /no (?:archived )?rollout found for (?:thread|conversation) id|thread not found\b|conversation not found\b|thread .+ does not exist|线程不存在|会话不存在/iu.test(detail);
}

function codexCommandExitCode(item: Item) {
  return typeof item.exitCode === 'number' && Number.isInteger(item.exitCode) ? item.exitCode : undefined;
}

function codexToolOutput(kind: string, item: Item) {
  if (kind !== 'commandExecution') return item.result ?? item.aggregatedOutput ?? item;
  const output: Item = {};
  if (typeof item.command === 'string' || Array.isArray(item.command)) output.command = item.command;
  if (typeof item.status === 'string') output.status = item.status;
  if (typeof item.aggregatedOutput === 'string') output.aggregatedOutput = item.aggregatedOutput;
  const exitCode = codexCommandExitCode(item);
  if (exitCode !== undefined) output.exitCode = exitCode;
  if (typeof item.timedOut === 'boolean') output.timedOut = item.timedOut;
  if (item.result !== undefined && item.result !== null) output.result = item.result;
  return Object.keys(output).length ? output : item;
}

function codexStatus(value: unknown): boolean | null {
  const status = object(value);
  const type = string(status.type);
  if (type === 'active') return true;
  if (['idle', 'notLoaded', 'systemError'].includes(type)) return false;
  return null;
}

function codexSource(value: unknown) {
  if (typeof value === 'string') return value;
  const source = object(value);
  if (string(source.custom)) return 'custom:' + string(source.custom);
  if (source.subAgent) return 'subAgent';
  return undefined;
}

function codexThreadSummary(thread: Record<string, unknown>, profileKey: string): ExternalSessionSummary {
  const id = string(thread.id);
  if (!id) throw new ApiError(50001, 'Codex 返回了缺少标识的会话');
  const title = (string(thread.name) || string(thread.preview) || 'Codex 会话').replace(/\s+/gu, ' ').trim().slice(0, 160);
  const cwd = string(thread.cwd);
  const git = object(thread.gitInfo);
  const branch = string(git.branch);
  const model = string(thread.model);
  const source = codexSource(thread.source);
  const createdAt = externalIsoTime(thread.createdAt, 'seconds');
  return {
    harnessId: 'codex',
    profileKey,
    externalId: id,
    title: title || 'Codex 会话',
    cwd,
    cwdAvailable: externalCwdAvailable(cwd),
    ...(branch ? { branch } : {}),
    ...(model ? { model } : {}),
    ...(source ? { source } : {}),
    ...(createdAt ? { createdAt } : {}),
    updatedAt: externalIsoTime(thread.updatedAt, 'seconds') ?? new Date().toISOString(),
    active: codexStatus(thread.status),
  };
}

function codexTurnMessages(turns: unknown[], externalId: string): ExternalSessionMessage[] {
  const messages: ExternalSessionMessage[] = [];
  for (const rawTurn of turns) {
    const turn = object(rawTurn);
    const turnId = string(turn.id);
    const startedAt = externalIsoTime(turn.startedAt, 'seconds');
    const items = Array.isArray(turn.items) ? turn.items : [];
    for (const rawItem of items) {
      const item = object(rawItem);
      const type = string(item.type);
      if (type !== 'userMessage' && type !== 'agentMessage') continue;
      const content = type === 'userMessage'
        ? externalTextBlocks(item.content)
        : string(item.text);
      if (!content.trim()) continue;
      const itemId = string(item.id) || createHash('sha256').update(content).digest('hex').slice(0, 16);
      const createdAt = externalIsoTime(item.startedAtMs) ?? externalIsoTime(item.completedAtMs) ?? startedAt;
      messages.push({
        id: externalMessageKey('codex', externalId, turnId, itemId),
        role: type === 'userMessage' ? 'user' : 'assistant',
        content,
        ...(turnId ? { turnKey: turnId } : {}),
        ...(createdAt ? { createdAt } : {}),
      });
    }
  }
  return normalizeExternalMessages(messages);
}

function codexHistoryRevision(thread: Record<string, unknown>) {
  const path = string(thread.path);
  return externalHistoryRevision(path) ??
    externalHistoryRevision(path ? `${path}.zst` : undefined);
}

function codexSourceRevision(
  thread: Record<string, unknown>,
  latestTurn: Record<string, unknown>,
  historyRevision = codexHistoryRevision(thread),
) {
  const latestItems = Array.isArray(latestTurn.items) ? latestTurn.items : [];
  const itemIds = latestItems.map(item => string(object(item).id)).filter(Boolean);
  return createHash('sha256').update(JSON.stringify({
    id: string(thread.id),
    updatedAt: thread.updatedAt,
    status: object(thread.status),
    name: thread.name,
    preview: thread.preview,
    cwd: thread.cwd,
    model: thread.model,
    gitInfo: thread.gitInfo,
    latestTurnId: string(latestTurn.id),
    latestTurnStatus: latestTurn.status,
    latestTurnCompletedAt: latestTurn.completedAt,
    itemIds,
    historyRevision,
  })).digest('hex');
}

class CodexConnection {
  private readonly rpc: JsonRpcStdio;
  private readonly turns = new Map<string, ActiveTurn>();
  /** 按线程保留的有界已退役轮次 ID（上限 64），避免迟到通知污染后续轮次。 */
  private readonly retiredTurnIds = new Map<string, Set<string>>();
  private readonly externalRevisionSnapshots = new Map<string, Record<string, unknown>>();
  readonly ready: Promise<unknown>;

  constructor(child: ChildProcessWithoutNullStreams) {
    this.rpc = new JsonRpcStdio(child, {
      notify: (method, params) => this.notify(method, params),
      request: (method, params) => this.approve(method, params),
      closed: error => { for (const turn of this.turns.values()) turn.fail(error); },
    }, false);
    this.ready = this.rpc.request('initialize', { clientInfo: { name: 'creaone', title: 'CreaOne', version: '1.0.0' } })
      .then(() => this.rpc.notify('initialized'));
    // 防止孤立连接在握手期间取消并关闭时产生未捕获的 Promise 拒绝。
    void this.ready.catch(() => {});
  }

  get alive() { return this.rpc.alive; }

  private async waitForReady(signal: AbortSignal) {
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      await Promise.race([this.ready, cancelled.promise]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  async models(signal: AbortSignal) {
    await this.waitForReady(signal);
    const models: HarnessModelOption[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const data = object(await this.rpc.request('model/list', { cursor, limit: 100 }, signal, 4000));
      for (const entry of Array.isArray(data.data) ? data.data : []) {
        const record = object(entry);
        const id = string(record.model) || string(record.id);
        const efforts = Array.isArray(record.supportedReasoningEfforts)
          ? normalizeExplicitReasoningLevels(record.supportedReasoningEfforts.map(item => {
            if (typeof item === 'string') return item;
            return string(object(item).reasoningEffort);
          }))
          : [];
        if (id && !record.hidden) models.push({ id, label: string(record.displayName) || id,
          contextWindow: typeof record.contextWindow === 'number' ? record.contextWindow : undefined,
          isDefault: record.isDefault === true,
          ...(efforts.length ? { supportedReasoningLevels: efforts } : {}),
        });
      }
      cursor = string(data.nextCursor) || undefined;
      if (!cursor || cursors.has(cursor)) break;
      cursors.add(cursor);
    } while (cursors.size < 10);
    return models;
  }

  async listExternalSessions(
    profileKey: string,
    options: { query?: string; cursor?: string; limit: number },
    signal: AbortSignal,
  ) {
    await this.waitForReady(signal);
    const response = object(await this.rpc.request('thread/list', {
      cursor: options.cursor || null,
      limit: Math.max(1, Math.min(100, options.limit)),
      sortKey: 'updated_at',
      sortDirection: 'desc',
      ...(options.query?.trim() ? { searchTerm: options.query.trim() } : {}),
    }, signal, 20_000));
    const sessions = (Array.isArray(response.data) ? response.data : [])
      .map(value => codexThreadSummary(object(value), profileKey));
    const nextCursor = string(response.nextCursor) || undefined;
    return { sessions, ...(nextCursor ? { nextCursor } : {}) };
  }

  async readExternalSession(
    profileKey: string,
    input: { externalId: string; cursor?: string; limit: number; baselineRevision?: string },
    signal: AbortSignal,
  ) {
    await this.waitForReady(signal);
    const read = object(await this.rpc.request('thread/read', {
      threadId: input.externalId,
      includeTurns: false,
    }, signal, 20_000));
    const thread = object(read.thread);
    if (string(thread.id) !== input.externalId) throw new ApiError(40401, 'Codex 会话不存在或已移动');
    const historyRevisionBefore = codexHistoryRevision(thread);
    const snapshotKey = input.baselineRevision
      ? `${input.externalId}\0${input.baselineRevision}` : '';
    let latestTurn = snapshotKey
      ? this.externalRevisionSnapshots.get(snapshotKey) : undefined;
    const page = object(await this.rpc.request('thread/turns/list', {
      threadId: input.externalId,
      cursor: input.cursor || null,
      limit: Math.max(1, Math.min(50, input.limit)),
      sortDirection: 'asc',
      itemsView: 'full',
    }, signal, 20_000));
    if (!latestTurn) {
      const latestPage = object(await this.rpc.request('thread/turns/list', {
        threadId: input.externalId,
        limit: 1,
        sortDirection: 'desc',
        itemsView: 'full',
      }, signal, 20_000));
      latestTurn = object(Array.isArray(latestPage.data) ? latestPage.data[0] : undefined);
    }
    const turns = Array.isArray(page.data) ? page.data : [];
    const historyRevision = codexHistoryRevision(thread);
    if (historyRevisionBefore !== historyRevision) {
      throw new ApiError(40901, 'Codex 本地历史在读取期间发生变化，请重新同步');
    }
    const revision = codexSourceRevision(thread, latestTurn, historyRevision);
    if (!input.baselineRevision) {
      if (this.externalRevisionSnapshots.size >= 64) {
        const oldest = this.externalRevisionSnapshots.keys().next().value;
        if (oldest) this.externalRevisionSnapshots.delete(oldest);
      }
      this.externalRevisionSnapshots.set(`${input.externalId}\0${revision}`, latestTurn);
    }
    const nextCursor = string(page.nextCursor) || undefined;
    return {
      summary: codexThreadSummary(thread, profileKey),
      messages: codexTurnMessages(turns, input.externalId),
      ...(nextCursor ? { nextCursor } : {}),
      sourceRevision: revision,
      ...(historyRevision ? { sourceRevisionCoversHistory: true } : {}),
    };
  }

  async captureTurn(
    profileKey: string,
    externalId: string,
    knownMessageIds: string[],
    nativeTurnId: string,
    signal: AbortSignal,
  ) {
    await this.waitForReady(signal);
    const read = object(await this.rpc.request('thread/read', {
      threadId: externalId,
      includeTurns: false,
    }, signal, 20_000));
    const thread = object(read.thread);
    if (string(thread.id) !== externalId) throw new ApiError(40401, 'Codex 会话不存在或已移动');
    const known = new Set(knownMessageIds);
    const messages: ExternalSessionMessage[] = [];
    let latestTurn: Record<string, unknown> = {};
    let cursor: string | undefined;
    let targetFound = false;
    let userMessageId = '';
    let anchored = false;
    let hasForeignMessages = false;
    // 目标轮次通常就在最近一页。若另一窗口恰好插入了新轮次，继续向前找到本次返回的原生
    // turnId，并把途中未登记的消息视为并发外部消息，不能把它们误记成本地续聊。
    for (let page = 0; page < 20 && (!targetFound || !anchored); page++) {
      const listed = object(await this.rpc.request('thread/turns/list', {
        threadId: externalId,
        cursor: cursor ?? null,
        limit: 50,
        sortDirection: 'desc',
        itemsView: 'full',
      }, signal, 20_000));
      const turns = Array.isArray(listed.data) ? listed.data : [];
      if (!page && turns.length) latestTurn = object(turns[0]);
      for (const raw of turns) {
        const turn = object(raw);
        const turnId = string(turn.id);
        const entries = codexTurnMessages([turn], externalId);
        if (turnId === nativeTurnId) {
          targetFound = true;
          userMessageId = entries.find(message => message.role === 'user')?.id ?? userMessageId;
          messages.push(...entries.filter(message => !known.has(message.id)));
        }
        for (const message of entries) {
          if (known.has(message.id)) anchored = true;
          else if (turnId !== nativeTurnId) hasForeignMessages = true;
        }
      }
      cursor = string(listed.nextCursor) || undefined;
      if (!cursor) break;
    }
    return {
      summary: codexThreadSummary(thread, profileKey),
      messages,
      ...(userMessageId ? { userMessageId } : {}),
      ...(targetFound && anchored && !hasForeignMessages
        ? { sourceRevision: codexSourceRevision(thread, latestTurn) } : {}),
    };
  }

  private async workerConfig(cwd: string, signal: AbortSignal) {
    const result = object(await this.rpc.request('config/read', { cwd, includeLayers: false }, signal, 4000));
    const config = object(result.config);
    const disabled = Object.fromEntries(Object.keys(object(config.mcp_servers)).map(name => [name, { enabled: false }]));
    return {
      mcp_servers: disabled,
      features: { multi_agent: false, multi_agent_v2: false, apps: false, plugins: false },
      agents: { enabled: false, max_depth: 0 },
    };
  }

  async run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks, routeEnvKey?: string) {
    const { cwd, modelId, externalSessionId, signal } = request;
    await this.waitForReady(signal);
    signal.throwIfAborted();
    let method: 'thread/resume' | 'thread/start' = externalSessionId ? 'thread/resume' : 'thread/start';
    const worker = request.worker ?? ((request.depth ?? 0) > 0 ? { mode: 'read_only' as const, hasWorkspace: true } : undefined);
    const readOnly = request.permissionCap === 'read_only' || worker?.mode === 'read_only';
    // 只读主会话允许挂载受 CreaOne 控制的编排 MCP，同时仍关闭本地外部 MCP 与原生多代理插件。
    const mcp = !worker ? request.mcpServers?.[ORCHESTRATOR_MCP_NAME] : undefined;
    const route = request.modelRoute;
    if (route && route.protocol !== 'openai-responses') {
      throw new ApiError(40001, 'Codex 需要 OpenAI Responses 协议连接');
    }
    const routeBaseUrl = route?.baseUrl.replace(/\/+$/u, '') ?? '';
    const providerBaseUrl = routeBaseUrl
      ? routeBaseUrl.endsWith('/v1') ? routeBaseUrl : routeBaseUrl + '/v1'
      : '';
    const routeConfig = route ? {
      model_provider: 'creaone_shared',
      model: route.modelId,
      model_providers: { creaone_shared: {
        name: 'CreaOne 共享模型', base_url: providerBaseUrl, wire_api: 'responses',
        env_key: routeEnvKey!, requires_openai_auth: false,
      } },
    } : {};
    const isolation = worker || readOnly ? await this.workerConfig(cwd, signal) : undefined;
    const mcpEntry = mcp ? { [ORCHESTRATOR_MCP_NAME]: {
      url: mcp.url, http_headers: mcp.headers, default_tools_approval_mode: 'approve', required: false, tool_timeout_sec: 130,
    } } : undefined;
    const baseMcp = isolation
      ? {
        ...isolation,
        ...(mcpEntry ? { mcp_servers: { ...(isolation.mcp_servers ?? {}), ...mcpEntry } } : {}),
      }
      : mcpEntry ? { mcp_servers: mcpEntry } : undefined;
    const threadParameters = (threadId?: string) => ({
      cwd, model: (route?.modelId ?? modelId) || undefined, ...(threadId ? { threadId } : {}), sandbox: 'read-only',
      approvalPolicy: readOnly ? 'never' : 'on-request',
      ...(worker && { approvalsReviewer: 'user', ephemeral: true }),
    });
    let response: unknown;
    let orchestratorMcp = Boolean(mcp);
    let resumeFallbackUsed = false;
    const requestThread = async (threadMethod: 'thread/resume' | 'thread/start', threadId?: string) => {
      const parameters = threadParameters(threadId);
      const config = {
        ...(baseMcp && (!mcp || orchestratorMcp) ? baseMcp : {}),
        ...routeConfig,
      };
      try {
        return await this.rpc.request(threadMethod, {
          ...parameters, ...(Object.keys(config).length ? { config } : {}),
        }, signal);
      } catch (error) {
        if (!mcp || signal.aborted || !this.alive || codexThreadUnavailable(error)) throw error;
        orchestratorMcp = false;
        const fallbackConfig = { ...(isolation ?? {}), ...routeConfig };
        return await this.rpc.request(threadMethod, {
          ...parameters, ...(Object.keys(fallbackConfig).length ? { config: fallbackConfig } : {}),
        }, signal);
      }
    };
    try {
      response = await requestThread(method, externalSessionId);
    } catch (error) {
      if (!externalSessionId || method !== 'thread/resume' || signal.aborted || !this.alive ||
          !codexThreadUnavailable(error)) throw error;
      await request.prepareResumeFallback?.();
      if (request.fallbackRequiresHandoff && !request.resumeFallbackPrefix?.trim()) {
        throw new ApiError(40901, 'Codex 原线程已失效，且目标模型上下文不足以建立带历史的新线程');
      }
      method = 'thread/start';
      response = await requestThread(method);
      resumeFallbackUsed = true;
    }
    const thread = object(object(response).thread);
    const threadId = string(thread.id);
    if (!threadId) throw new ApiError(50001, 'Codex 未返回有效的会话标识');
    if (resumeFallbackUsed) callbacks.resumeFallback?.();
    callbacks.bind(threadId);
    signal.throwIfAborted();

    const completed = Promise.withResolvers<Item>();
    void completed.promise.catch(() => {});
    const deadline = new PausableTimeout(turnTimeoutMs, () => {
      // 多会话共享同一连接时仅中断已确认的超时轮次，避免误杀其他活跃会话。
      if (this.turns.size <= 1) void this.close();
      else if (turn.confirmedTurnId) void this.rpc.request('turn/interrupt', { threadId, turnId: turn.confirmedTurnId }, undefined, 2500).catch(() => {});
      completed.reject(new ApiError(50001, 'Codex 轮次等待响应超时，已自动中止'));
    });
    const turn: ActiveTurn = {
      callbacks, worker, readOnly, orchestratorMcp, approvalSignal: new AbortController(), items: new Map(), textItems: new Set(),
      streamedTextByItem: new Map(),
      effectiveTextLength: 0,
      effectiveReasoningLength: 0,
      toolCallCount: 0,
      toolResultCount: 0,
      sideEffectToolCount: 0,
      toolStates: new Map(),
      eventCounts: {},
      snapshotFilled: false,
      pauseTimeout: () => deadline.pause(), resumeTimeout: () => deadline.resume(),
      resetTimeout: () => deadline.reset(),
      notify: completed.resolve, fail: completed.reject,
    };
    if (this.turns.has(threadId)) throw new ApiError(40301, '该 Codex 会话已有进行中的轮次');
    this.turns.set(threadId, turn);
    let interrupt: Promise<unknown> | undefined;
    let interruptDeadline: NodeJS.Timeout | undefined;
    deadline.start();
    const abort = () => {
      turn.approvalSignal.abort();
      if (!interrupt && turn.confirmedTurnId) {
        interrupt = this.rpc.request('turn/interrupt', { threadId, turnId: turn.confirmedTurnId }, undefined, 2500)
          .catch(() => { if (this.turns.size <= 1) return this.close(); });
      }
      interruptDeadline ??= setTimeout(() => {
        if (this.turns.size <= 1) void this.close();
        completed.reject(signal.reason);
      }, turn.confirmedTurnId ? 3500 : 1500);
      interruptDeadline.unref();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const handoffPrefix = resumeFallbackUsed
        ? request.resumeFallbackPrefix ?? request.handoffPrefix
        : request.handoffPrefix;
      const start = this.rpc.request('turn/start', {
        threadId, input: [{
          type: 'text', text: turnPrompt({ ...request, handoffPrefix }), text_elements: [],
        }], model: (route?.modelId ?? modelId) || undefined,
        ...(request.reasoning && request.reasoning !== 'auto' ? { effort: request.reasoning as ExplicitReasoningLevel } : {}),
      }).then(value => {
        const remote = object(object(value).turn);
        const confirmedId = string(remote.id);
        if (!confirmedId) throw new ApiError(50001, 'Codex 未返回有效的轮次标识');
        // 本轮 RPC 正式确认了该 ID，若此前因旧轮次退役记录存在则解除屏蔽。
        this.retiredTurnIds.get(threadId)?.delete(confirmedId);
        turn.confirmedTurnId = confirmedId;
        if (turn.candidateTurnId && turn.candidateTurnId !== confirmedId) {
          // 候选通知来自其他轮次，清理暂存终态并退役误收到的候选 ID。
          this.retireTurnId(threadId, turn.candidateTurnId);
          turn.pendingCompleted = undefined;
        }
        turn.candidateTurnId = undefined;
        if (signal.aborted) abort();
        // 若确认前已暂存同一轮次的完成通知（含复用 ID 的待核对通知），此时正式释放结算。
        if (turn.pendingCompleted) {
          const pending = turn.pendingCompleted;
          turn.pendingCompleted = undefined;
          const pendingId = string(pending.id);
          if (!pendingId || pendingId === confirmedId) {
            turn.notify(pending);
          }
        } else if (turn.pendingRetiredCompleted?.has(confirmedId)) {
          const pending = turn.pendingRetiredCompleted.get(confirmedId)!;
          turn.pendingRetiredCompleted.clear();
          turn.notify(pending);
        }
        turn.pendingRetiredCompleted?.clear();
        // RPC 成功后才代表目标轮次已接收本轮的交接与用户输入。
        callbacks.sourceEvidence?.({ externalSessionId: threadId, nativeTurnId: confirmedId });
        callbacks.delivered?.();
        callbacks.setSteer?.(async content => {
          const expectedTurnId = turn.confirmedTurnId;
          if (!expectedTurnId || !this.alive) {
            throw new ApiError(50001, 'Codex 当前轮次已结束，无法继续接收引导');
          }
          let response: Item;
          try {
            response = object(await this.rpc.request('turn/steer', {
              threadId,
              expectedTurnId,
              input: [{ type: 'text', text: content, text_elements: [] }],
            }, signal));
          } catch (error) {
            // 已写出请求却超时或断线：引擎可能已经处理，不能按明确拒绝丢弃登记。
            if (rpcDeliveryUnknown(error)) {
              return { receipt: 'unknown' as const, settled: Promise.resolve('uncertain' as const) };
            }
            throw error;
          }
          const acceptedTurnId = string(response.turnId);
          // 只有回执轮次存在且匹配才能确认送达；缺失或不匹配都进入待核对，避免自动重试到错误轮次。
          if (!acceptedTurnId || acceptedTurnId !== expectedTurnId) {
            return { receipt: 'unknown' as const, settled: Promise.resolve('uncertain' as const) };
          }
          return { receipt: 'delivered' as const, settled: Promise.resolve('delivered' as const) };
        });
      });
      const [outcome] = await Promise.all([completed.promise, start]);
      signal.throwIfAborted();
      const outcomeStatus = string(outcome.status) || undefined;
      const unsettledToolCallIds: string[] = [];
      const failedToolCallIds: string[] = [];
      for (const [id, st] of turn.toolStates) {
        if (!st.settled) unsettledToolCallIds.push(id);
        else if (st.failed) failedToolCallIds.push(id);
      }
      callbacks.reportOutcome?.({
        confirmedStarted: true,
        eventCounts: { ...turn.eventCounts },
        effectiveTextLength: turn.effectiveTextLength,
        effectiveReasoningLength: turn.effectiveReasoningLength,
        toolCallCount: turn.toolCallCount,
        toolResultCount: turn.toolResultCount,
        sideEffectToolCount: turn.sideEffectToolCount,
        ...(unsettledToolCallIds.length ? { unsettledToolCallIds } : {}),
        ...(failedToolCallIds.length ? { failedToolCallIds } : {}),
        stopReason: outcomeStatus,
        isError: outcomeStatus !== 'completed',
        snapshotFilled: turn.snapshotFilled,
      });
      if (outcome.status !== 'completed') throw providerFailure(outcome, 'Codex 轮次未成功完成');
    } catch (error) {
      const confirmed = Boolean(turn.confirmedTurnId);
      callbacks.reportOutcome?.({
        confirmedStarted: confirmed,
        eventCounts: { ...turn.eventCounts },
        effectiveTextLength: turn.effectiveTextLength,
        effectiveReasoningLength: turn.effectiveReasoningLength,
        toolCallCount: turn.toolCallCount,
        toolResultCount: turn.toolResultCount,
        sideEffectToolCount: turn.sideEffectToolCount,
        snapshotFilled: turn.snapshotFilled,
      });
      // 未取得正式 confirmedTurnId（含 RPC 投递未知或仅看到 candidateTurnId）时强制关闭并驱逐连接，
      // 防止未被追踪的轮次或迟到通知污染下一轮。
      if (!confirmed || signal.aborted && !interrupt) await this.close();
      throw error;
    } finally {
      deadline.dispose();
      clearTimeout(interruptDeadline);
      signal.removeEventListener('abort', abort);
      turn.approvalSignal.abort();
      callbacks.setSteer?.(undefined);
      if (turn.confirmedTurnId) this.retireTurnId(threadId, turn.confirmedTurnId);
      if (turn.candidateTurnId) this.retireTurnId(threadId, turn.candidateTurnId);
      this.turns.delete(threadId);
    }
    if (!turn.confirmedTurnId) throw new ApiError(50001, 'Codex 未返回本轮的原生轮次标识');
    return { externalSessionId: threadId, nativeTurnId: turn.confirmedTurnId };
  }

  private retireTurnId(threadId: string, turnId: string) {
    if (!turnId) return;
    let set = this.retiredTurnIds.get(threadId);
    if (!set) {
      set = new Set();
      this.retiredTurnIds.set(threadId, set);
    }
    set.delete(turnId);
    set.add(turnId);
    while (set.size > 64) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  private async approve(method: string, params: Item): Promise<unknown> {
    if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
    const turn = this.turns.get(string(params.threadId));
    if (method === 'mcpServer/elicitation/request') {
      return { action: turn?.orchestratorMcp && params.serverName === ORCHESTRATOR_MCP_NAME && params.mode === 'form' ? 'accept' : 'decline' };
    }
    const shell = method === 'item/commandExecution/requestApproval';
    if (!shell && method !== 'item/fileChange/requestApproval') throw new Error('Codex 发出了不支持的审批请求');
    const activeId = turn?.confirmedTurnId ?? turn?.candidateTurnId;
    if (!turn || params.turnId && activeId && params.turnId !== activeId) return { decision: 'decline' };
    if (turn.readOnly || turn.worker?.mode === 'read_only') return { decision: 'decline' };
    const callId = string(params.itemId);
    const item = turn.items.get(callId);
    const changes = Array.isArray(item?.changes) ? item.changes : [];
    const targets = changes.flatMap(change => [string(object(change).path), string(object(object(change).kind).movePath)]).filter(Boolean);
    if (turn.worker && !shell && !targets.length) return { decision: 'decline' };
    const explicitEscalation = Boolean(params.grantRoot || params.networkApprovalContext);
    const unknownWrite = !shell && !targets.length;
    const forceConfirm = explicitEscalation || unknownWrite;
    turn.pauseTimeout();
    let allowed = false;
    try {
      allowed = await turn.callbacks.approve({
        callId, toolName: shell ? 'run_shell' : 'apply_patch',
        riskLevel: forceConfirm || shell ? 'L3' : 'L2',
        commandOrPath: shell ? string(params.command) || string(item?.command) || string(params.reason)
          : targets.join('\n') || string(params.grantRoot) || string(params.reason),
        writePaths: shell ? undefined : targets,
        cwd: string(params.cwd) || string(item?.cwd),
        allowSession: !forceConfirm,
        outsideWorkspace: explicitEscalation,
        guardrail: forceConfirm ? 'force_confirm' : undefined,
      }, turn.approvalSignal.signal);
    } catch {
      allowed = false;
    } finally {
      turn.resumeTimeout();
    }
    return { decision: allowed ? 'accept' : 'decline' };
  }

  private notify(method: string, params: Item) {
    const threadId = string(params.threadId);
    const turn = this.turns.get(threadId);
    if (!turn) return;
    const remote = object(params.turn);
    const turnId = string(params.turnId) || string(remote.id);
    if (turn.confirmedTurnId) {
      if (turnId && (turnId !== turn.confirmedTurnId || this.retiredTurnIds.get(threadId)?.has(turnId))) return;
    } else if (turnId) {
      if (this.retiredTurnIds.get(threadId)?.has(turnId)) {
        // 命中 retiredTurnIds 的通知不写入 candidateTurnId；仅当为 turn/completed 时按 turnId 暂存待回执核对。
        if (method === 'turn/completed') {
          turn.pendingRetiredCompleted ??= new Map();
          turn.pendingRetiredCompleted.set(turnId, remote);
        }
        return;
      }
      if (turn.candidateTurnId && turnId !== turn.candidateTurnId) return;
      turn.candidateTurnId = turnId;
    }
    // 收到活跃轮次的任何有效通知即续期空闲计时器，避免持续工作的长任务被 25 分钟上限误杀。
    turn.resetTimeout?.();
    turn.eventCounts[method] = (turn.eventCounts[method] ?? 0) + 1;
    const { callbacks } = turn;
    try {
      // 被动感知 Codex 原生上下文压缩事件（不干预引擎自身压缩时机与策略）。
      const compactItem = method === 'item/completed' && string(object(params.item).type) === 'contextCompaction';
      if (method === 'thread/compacted' || compactItem) {
        // 一轮可以压缩多次。只合并同一原生操作的兼容通知，不按轮次或时间猜测。
        const id = string(params.compactionId) || string(params.itemId) || string(object(params.item).id);
        if (id) {
          const seen = turn.compactedIds ??= new Set();
          if (seen.has(id)) return;
          seen.add(id);
        }
        callbacks.nativeCompacted?.({ trigger: compactItem ? 'contextCompaction' : 'thread/compacted' });
        return;
      }
      if (method === 'turn/completed') {
        if (!turn.confirmedTurnId) {
          // 尚未确认正式轮次 ID 时暂存终态通知，等待 turn/start 回执核对后再结算。
          turn.pendingCompleted = remote;
          return;
        }
        turn.notify(remote);
      }
      if (method === 'thread/tokenUsage/updated') {
        const usage = object(params.tokenUsage);
        const last = object(usage.last);
        const total = object(usage.total).totalTokens;
        // total 跨轮累计，恢复线程后仍含历史用量。只将新快照的 last 计入本轮。
        if (typeof total === 'number' && total > (turn.lastTotal ?? 0) &&
          typeof last.inputTokens === 'number' && last.inputTokens >= 0 &&
          typeof last.outputTokens === 'number' && last.outputTokens >= 0 &&
          last.inputTokens + last.outputTokens > 0) {
          turn.lastTotal = total;
          const seq = (turn.usageSequence ?? 0) + 1;
          turn.usageSequence = seq;
          const stepInput = Math.trunc(last.inputTokens);
          const stepOutput = Math.trunc(last.outputTokens);
          const rawCacheRead =
            nonNegativeInt(last.cachedInputTokens) ??
            nonNegativeInt(last.cached_input_tokens) ??
            nonNegativeInt(last.cacheReadInputTokens);
          const rawCacheCreation =
            nonNegativeInt(last.cacheCreationInputTokens) ??
            nonNegativeInt(last.cache_creation_input_tokens);
          const stepCacheCreationReported = rawCacheCreation !== undefined;
          // 缓存读取与缓存创建独立判定：仅上报缓存创建不能把读取记为 0。
          const stepCacheReported = rawCacheRead !== undefined;
          const stepCacheRead = rawCacheRead !== undefined
            ? Math.min(rawCacheRead, stepInput)
            : undefined;
          const stepCacheCreation = rawCacheCreation !== undefined
            ? Math.min(rawCacheCreation, Math.max(0, stepInput - (stepCacheRead ?? 0)))
            : undefined;
          const stepContextTokens = typeof last.totalTokens === 'number' && last.totalTokens > 0
            ? last.totalTokens
            : stepInput + stepOutput;
          const contextWindow = typeof usage.modelContextWindow === 'number' ? usage.modelContextWindow : undefined;
          const prevCached = turn.usage?.cachedInputTokens;
          const prevCreation = turn.usage?.cacheCreationInputTokens;
          const nextCached = stepCacheReported
            ? (prevCached ?? 0) + (stepCacheRead ?? 0)
            : prevCached;
          const nextCreation = stepCacheCreationReported
            ? (prevCreation ?? 0) + (stepCacheCreation ?? 0)
            : prevCreation;
          const anyCacheReported = Boolean(turn.usage?.cacheReported || stepCacheReported);
          const anyCreationReported = Boolean(turn.usage?.cacheCreationReported || stepCacheCreationReported);
          turn.usage = {
            inputTokens: (turn.usage?.inputTokens ?? 0) + stepInput,
            outputTokens: (turn.usage?.outputTokens ?? 0) + stepOutput,
            ...(anyCacheReported && nextCached !== undefined ? { cachedInputTokens: nextCached, cacheReported: true } : {}),
            ...(anyCreationReported && nextCreation !== undefined
              ? { cacheCreationInputTokens: nextCreation, cacheCreationReported: true }
              : {}),
            contextTokens: stepContextTokens,
            contextWindow,
          };
          callbacks.usage?.({
            ...turn.usage,
            requestUsage: {
              requestId: `codex:${turn.confirmedTurnId || turn.candidateTurnId || 'turn'}:${seq}`,
              source: 'codex',
              inputTokens: stepInput,
              outputTokens: stepOutput,
              ...(stepCacheReported ? { cacheReadInputTokens: stepCacheRead ?? 0 } : {}),
              ...(stepCacheCreation !== undefined
                ? { cacheCreationInputTokens: stepCacheCreation, cacheCreationReported: true }
                : {}),
              uncachedInputTokens: Math.max(0, stepInput - (stepCacheRead ?? 0) - (stepCacheCreation ?? 0)),
              cacheReported: stepCacheReported,
              contextTokens: stepContextTokens,
              ...(contextWindow !== undefined ? { contextWindow } : {}),
              final: true,
            },
          });
        }
      }
      const delta = string(params.delta);
      if (method === 'item/agentMessage/delta' && delta) {
        const itemId = string(params.itemId);
        turn.textItems.add(itemId);
        turn.streamedTextByItem.set(itemId, (turn.streamedTextByItem.get(itemId) ?? '') + delta);
        turn.effectiveTextLength += delta.trim().length;
        callbacks.emit('text_delta', { delta });
      }
      if ((method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') && delta) {
        turn.effectiveReasoningLength += delta.trim().length;
        callbacks.emit('reasoning_delta', { delta });
      }
      if (method === 'item/started' || method === 'item/completed') {
        const item = object(params.item);
        const callId = string(item.id);
        const kind = string(item.type);
        if (method === 'item/started' && kind === 'agentMessage' && item.phase === 'final_answer') callbacks.startAnswer?.();
        if (method === 'item/completed' && kind === 'agentMessage') {
          const fullText = string(item.text);
          if (fullText) {
            const emitted = turn.streamedTextByItem.get(callId) ?? '';
            if (!emitted) {
              turn.streamedTextByItem.set(callId, fullText);
              turn.effectiveTextLength += fullText.trim().length;
              turn.snapshotFilled = true;
              callbacks.emit('text_delta', { delta: fullText });
            } else if (fullText.startsWith(emitted) && fullText.length > emitted.length) {
              const tail = fullText.slice(emitted.length);
              turn.streamedTextByItem.set(callId, fullText);
              turn.effectiveTextLength += tail.trim().length;
              turn.snapshotFilled = true;
              callbacks.emit('text_delta', { delta: tail });
            }
          }
        }
        const toolName = ({
          commandExecution: 'run_shell', fileChange: 'apply_patch', mcpToolCall: 'mcp_tool', dynamicToolCall: 'dynamic_tool',
          webSearch: 'web_search', collabAgentToolCall: 'codex_agent_tool',
        } as Record<string, string>)[kind];
        if (!toolName || !callId) return;
        if (!turn.items.has(callId)) {
          turn.items.set(callId, item);
          turn.toolCallCount += 1;
          if (isSideEffectToolName(toolName)) turn.sideEffectToolCount += 1;
          turn.toolStates.set(callId, { settled: false, failed: false });
          callbacks.emit('tool_call', { callId, toolName, args: item, riskLevel: 'L3' });
        }
        if (method === 'item/completed') {
          const exitCode = kind === 'commandExecution' ? codexCommandExitCode(item) : undefined;
          const ok = (item.status === 'completed' || item.status === undefined) &&
            (exitCode === undefined || exitCode === 0);
          turn.toolResultCount += 1;
          turn.toolStates.set(callId, { settled: true, failed: !ok });
          callbacks.emit('tool_result', { callId, toolName, ok, summary: ok ? '工具执行完成' : '工具执行未完成',
            output: codexToolOutput(kind, item), durationMs: typeof item.durationMs === 'number' ? item.durationMs : 0 });
        }
      }
    } catch (error) {
      turn.fail(error instanceof Error ? error : new Error('无法处理 Codex 轮次事件'));
      void this.close();
    }
  }

  close() {
    this.externalRevisionSnapshots.clear();
    for (const turn of this.turns.values()) turn.fail(new ApiError(50001, 'Codex 引擎连接已关闭'));
    return this.rpc.close();
  }
}

type PooledCodexConnection = {
  value: CodexConnection;
  users: number;
  idleWaiters: Set<() => void>;
  residentSessions: Set<string>;
  idleTimer?: NodeJS.Timeout;
  closing?: Promise<void>;
  lastIdleAt: number;
};

export type CodexAdapterOptions = {
  /** 可恢复普通连接无活动时的回收延迟；0 表示全局保持常驻，显式会话常驻仍单独豁免。 */
  idleTimeoutMs?: number;
  /** 允许保留的最大空闲连接数（超过时优先回收最久未活动的非驻留空闲连接），默认 4。 */
  maxIdleConnections?: number;
};

export class CodexAdapter implements HarnessAdapter {
  readonly id = 'codex';
  readonly name = 'Codex';
  readonly resumeFallbackHandoff = true;
  readonly deferredResumeFallback = true;
  readonly capabilities = {
    ...externalCapabilities, canInjectMcp: true, supportsOfficeAndBrowser: true, supportsSteering: true,
    enforcedReadOnly: true,
  };
  private readonly spawn: CodexProcessFactory;
  private readonly idleTimeoutMs: number;
  private readonly maxIdleConnections: number;
  private readonly connections = new Map<string, PooledCodexConnection>();
  private readonly sessionConnections = new Map<string, PooledCodexConnection>();
  private readonly residentSessions = new Set<string>();
  private readonly retiring = new Set<Promise<void>>();
  private latestKey?: string;
  private stopped = false;
  private readonly isolated = new Set<CodexConnection>();
  readonly externalSessions: HarnessExternalSessionSource;

  constructor(spawn: CodexProcessFactory = (executable, options) =>
    spawnCliProcess(executable, [...CODEX_APP_SERVER_ARGS], {
      ...options,
      env: buildIsolatedAgentEnvironment(options?.env ?? process.env, {
        allowPrefixes: ['OPENAI_', 'CODEX_', 'XDG_', 'AZURE_OPENAI_'],
      }),
    }), options: CodexAdapterOptions = {}) {
    this.spawn = spawn;
    // 默认不回收：只有部署方明确启用，并完成后台任务与原生线程恢复验证后，才允许空闲连接回收。
    this.idleTimeoutMs = Math.max(0, Math.trunc(options.idleTimeoutMs ?? 0));
    this.maxIdleConnections = Math.max(1, Math.trunc(options.maxIdleConnections ?? 4));
    this.externalSessions = {
      harnessId: 'codex',
      list: async (_config, options, signal) => {
        const executable = resolveHarnessExecutable('codex', _config);
        if (!executable) throw new ApiError(40001, '未找到 Codex 程序，无法读取本机会话');
        const identity = externalProfileIdentity('codex');
        try {
          const result = await this.usingConnection(executable, nativeConfigRevision(this.id),
            connection => connection.listExternalSessions(identity.profileKey, options, signal), { signal });
          return result;
        } catch (error) {
          if (signal.aborted) throw error;
          if (!(error instanceof ApiError && error.code === 40001 &&
              error.message === '当前引擎不支持该请求')) throw error;
          throw new ApiError(40001, '当前 Codex 版本不支持只读会话发现，请升级 Codex 后重试');
        }
      },
      read: async (_config, input, signal) => {
        const executable = resolveHarnessExecutable('codex', _config);
        if (!executable) throw new ApiError(40001, '未找到 Codex 程序，无法读取本机会话');
        const identity = externalProfileIdentity('codex');
        if (identity.profileKey !== input.profileKey) {
          throw new ApiError(40901, 'Codex 配置目录已变化，请重新选择来源会话');
        }
        try {
          const result = await this.usingConnection(executable, nativeConfigRevision(this.id), connection => connection.readExternalSession(
            identity.profileKey,
            {
              externalId: input.externalId,
              ...(input.cursor ? { cursor: input.cursor } : {}),
              ...(input.baselineRevision ? { baselineRevision: input.baselineRevision } : {}),
              limit: input.limit,
            },
            signal,
          ), { signal });
          return { ...result, profileLabel: identity.profileLabel };
        } catch (error) {
          if (signal.aborted) throw error;
          if (!(error instanceof ApiError && error.code === 40001 &&
              error.message === '当前引擎不支持该请求')) throw error;
          throw new ApiError(40001, '当前 Codex 版本不支持只读会话历史分页，请升级 Codex 后重试');
        }
      },
      captureTurn: async (_config, input, signal) => {
        const executable = resolveHarnessExecutable('codex', _config);
        if (!executable) throw new ApiError(40001, '未找到 Codex 程序，无法核对本次续聊');
        const identity = externalProfileIdentity('codex');
        if (identity.profileKey !== input.profileKey) {
          throw new ApiError(40901, 'Codex 配置目录已变化，请重新选择来源会话');
        }
        const nativeTurnId = input.evidence.nativeTurnId;
        if (!nativeTurnId) throw new ApiError(40001, 'Codex 未提供本次轮次标识，无法确认消息归属');
        try {
          return await this.usingConnection(executable, nativeConfigRevision(this.id),
            connection => connection.captureTurn(
              identity.profileKey, input.externalId, input.knownMessageIds, nativeTurnId, signal,
            ), { signal });
        } catch (error) {
          if (signal.aborted) throw error;
          if (!(error instanceof ApiError && error.code === 40001 &&
              error.message === '当前引擎不支持该请求')) throw error;
          throw new ApiError(40001, '当前 Codex 版本不支持核对本轮消息，请升级 Codex 后重试');
        }
      },
    };
  }

  nativeConfigRevision() {
    return nativeConfigRevision(this.id);
  }

  nativeConfigRevisionAsync(_config: UpdateHarnessConfigInput, timeoutMs?: number) {
    return nativeConfigRevisionAsync(this.id, process.env, timeoutMs);
  }

  private connectionKey(path: string, revision: string) {
    return path + '\0' + revision;
  }

  private clearIdleTimer(connection: PooledCodexConnection) {
    if (connection.idleTimer) clearTimeout(connection.idleTimer);
    connection.idleTimer = undefined;
  }

  private scheduleIdleClose(key: string, connection: PooledCodexConnection) {
    this.clearIdleTimer(connection);
    // 参考 T3 Code PR #10689：空闲计时严格从任务真正结束时刻起算，给予完整空闲窗口。
    connection.lastIdleAt = Date.now();
    if (this.stopped || connection.closing || connection.users > 0 ||
        this.connections.get(key) !== connection) return;
    this.evictExcessIdleConnections(key);
    if (this.idleTimeoutMs <= 0 || connection.residentSessions.size > 0) return;
    connection.idleTimer = setTimeout(() => {
      connection.idleTimer = undefined;
      if (connection.users > 0 || connection.residentSessions.size > 0 ||
          this.connections.get(key) !== connection) return;
      void this.closeConnection(key, connection);
    }, this.idleTimeoutMs);
    connection.idleTimer.unref?.();
  }

  /** 当空闲非驻留连接超出上限时，仅回收最久未活动连接，禁止无限常驻。 */
  private evictExcessIdleConnections(keepKey?: string) {
    const candidates = [...this.connections.entries()]
      .filter(([key, conn]) =>
        key !== keepKey && !conn.closing && conn.users === 0 && conn.residentSessions.size === 0)
      .sort((a, b) => a[1].lastIdleAt - b[1].lastIdleAt);
    while (this.connections.size > this.maxIdleConnections && candidates.length > 0) {
      const [evictKey, evictConn] = candidates.shift()!;
      void this.closeConnection(evictKey, evictConn);
    }
  }

  setAgentKeepAlive(sessionId: string, keepAlive: boolean) {
    if (keepAlive) this.residentSessions.add(sessionId);
    else this.residentSessions.delete(sessionId);
    const assigned = this.sessionConnections.get(sessionId);
    for (const [key, connection] of this.connections) {
      const owned = connection.residentSessions.delete(sessionId);
      if (keepAlive && connection === assigned) {
        connection.residentSessions.add(sessionId);
        this.clearIdleTimer(connection);
      } else if (owned && !connection.residentSessions.size && !connection.users) {
        this.scheduleIdleClose(key, connection);
      }
    }
  }

  private async waitForConnectionIdle(
    connection: Pick<PooledCodexConnection, 'users' | 'idleWaiters'>,
    signal?: AbortSignal,
  ) {
    if (!connection.users) return;
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const wake = () => { cleanup(); resolve(); };
      const abort = () => { cleanup(); reject(signal?.reason); };
      const cleanup = () => {
        connection.idleWaiters.delete(wake);
        signal?.removeEventListener('abort', abort);
      };
      connection.idleWaiters.add(wake);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  private closeConnection(
    key: string,
    connection: PooledCodexConnection,
  ) {
    this.clearIdleTimer(connection);
    if (this.connections.get(key) === connection) this.connections.delete(key);
    for (const [sessionId, assigned] of this.sessionConnections) {
      if (assigned === connection) this.sessionConnections.delete(sessionId);
    }
    if (!connection.closing) {
      const closing = connection.value.close().catch(() => {});
      connection.closing = closing;
      this.retiring.add(closing);
      void closing.finally(() => this.retiring.delete(closing));
    }
    return connection.closing;
  }

  /**
   * 续接已有 Codex 线程前必须释放旧配置进程持有的写入锁。旧轮次仍在运行时不强关，
   * 等这一连接上的任务自然结束后再回收；没有待续接线程时，不阻塞新的独立任务。
   */
  private async retireConnections(keepKey: string, waitForBusy: boolean, signal?: AbortSignal) {
    await Promise.all([...this.connections].flatMap(([key, connection]) => {
      if (key === keepKey) return [];
      return [(async () => {
        if (connection.closing) {
          if (waitForBusy) await connection.closing;
          return;
        }
        if (connection.users > 0) {
          if (!waitForBusy) return;
          await this.waitForConnectionIdle(connection, signal);
        }
        await this.closeConnection(key, connection);
      })()];
    }));
  }

  private async usingConnection<T>(
    path: string,
    revision: string,
    work: (connection: CodexConnection) => Promise<T>,
    options: { signal?: AbortSignal; waitForBusyConnections?: boolean; sessionId?: string } = {},
  ) {
    if (this.stopped) throw new ApiError(40301, 'Codex 引擎已关闭');
    const key = this.connectionKey(path, revision);
    this.latestKey = key;
    await this.retireConnections(key, Boolean(options.waitForBusyConnections), options.signal);
    if (this.stopped) throw new ApiError(40301, 'Codex 引擎已关闭');
    let connection = this.connections.get(key);
    if (!connection?.value.alive) {
      const value = new CodexConnection(this.spawn(path));
      connection = { value, users: 0, idleWaiters: new Set(), residentSessions: new Set(), lastIdleAt: Date.now() };
      this.connections.set(key, connection);
      void value.ready.catch(() => value.close());
    }
    this.clearIdleTimer(connection);
    if (options.sessionId) {
      if (this.residentSessions.has(options.sessionId)) {
        for (const other of this.connections.values()) {
          if (other !== connection) other.residentSessions.delete(options.sessionId);
        }
      }
      this.sessionConnections.set(options.sessionId, connection);
      if (this.residentSessions.has(options.sessionId)) connection.residentSessions.add(options.sessionId);
      else connection.residentSessions.delete(options.sessionId);
    }
    connection.users++;
    try {
      return await work(connection.value);
    } finally {
      connection.users--;
      if (!connection.users) {
        for (const wake of [...connection.idleWaiters]) wake();
        connection.idleWaiters.clear();
        this.scheduleIdleClose(key, connection);
      }
      for (const [key, old] of this.connections) {
        if (key !== this.latestKey && !old.users) {
          await this.closeConnection(key, old);
        }
      }
    }
  }

  private async runnableRequest(connection: CodexConnection, request: HarnessTurnRequest) {
    if (request.modelRoute || request.modelId || !request.externalSessionId) return request;
    // “跟随默认”在路由层不固定模型 ID，但 Codex 恢复旧线程会沿用线程上次的模型。
    // 在当前配置对应的进程里解析明确默认值，同时传给 thread/resume 和 turn/start。
    let modelId = nativeConfiguredDefaultModel(this.id);
    if (!modelId) {
      const models = await connection.models(request.signal);
      modelId = models.find(model => model.isDefault)?.id ?? '';
    }
    if (!modelId) {
      throw new ApiError(40901, '无法确认 Codex 当前默认模型，请先在模型菜单选择模型再继续原线程');
    }
    return { ...request, modelId,
      get resumeFallbackPrefix() { return request.resumeFallbackPrefix; },
      get systemAppend() { return request.systemAppend; },
    };
  }

  async probe(config: UpdateHarnessConfigInput, signal: AbortSignal) {
    const authenticated = Boolean(process.env.OPENAI_API_KEY) ||
      await hasCredentialsAsync(engineConfigFile('CODEX_HOME', '.codex', 'auth.json'),
        auth => Boolean(auth.OPENAI_API_KEY || object(auth.tokens).access_token));
    const info = await probeCli(this, 'codex', config, authenticated, signal);
    if (!info.available || !info.executablePath) return info;
    try {
      const models = await this.usingConnection(info.executablePath, await nativeConfigRevisionAsync(this.id), client => client.models(signal));
      const defaultModel = nativeConfiguredDefaultModel(this.id) || config.defaultModel ||
        models.find(model => model.isDefault)?.id || '';
      return { ...info, defaultModel, models: modelOptions(models, defaultModel) };
    } catch {
      return info;
    }
  }

  async run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks) {
    if (!request.executablePath) throw new ApiError(40001, '未找到 Codex 可执行文件，请检查引擎设置');
    if (request.modelRoute) {
      if (request.modelRoute.protocol !== 'openai-responses') {
        throw new ApiError(40001, 'Codex 需要 OpenAI Responses 协议连接');
      }
      if (this.stopped) throw new ApiError(40301, 'Codex 引擎已关闭');
      if (request.externalSessionId) await this.retireConnections('', false, request.signal);
      const env: NodeJS.ProcessEnv = { ...process.env, CREAONE_MODEL_TOKEN: request.modelRoute.token };
      for (const name of Object.keys(env)) {
        if (['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL'].includes(name.toUpperCase())) delete env[name];
      }
      const connection = new CodexConnection(this.spawn(request.executablePath, { env }));
      this.isolated.add(connection);
      let evidence;
      try { evidence = await connection.run(request, callbacks, 'CREAONE_MODEL_TOKEN'); }
      finally {
        this.isolated.delete(connection);
        await connection.close();
      }
      return evidence;
    }
    if (request.worker || request.mcpServers?.[ORCHESTRATOR_MCP_NAME] || (request.depth ?? 0) > 0) {
      if (this.stopped) throw new ApiError(40301, 'Codex 引擎已关闭');
      if (request.externalSessionId) await this.retireConnections('', false, request.signal);
      // 已加载的线程续接时可能沿用旧 MCP 配置。进程随本轮结束，避免复用旧令牌。
      const connection = new CodexConnection(this.spawn(request.executablePath));
      this.isolated.add(connection);
      let evidence;
      try { evidence = await connection.run(await this.runnableRequest(connection, request), callbacks); }
      finally {
        this.isolated.delete(connection);
        await connection.close();
      }
      return evidence;
    }
    return this.usingConnection(
      request.executablePath,
      nativeConfigRevision(this.id),
      async connection => connection.run(await this.runnableRequest(connection, request), callbacks),
      {
        signal: request.signal,
        waitForBusyConnections: Boolean(request.externalSessionId),
        sessionId: request.sessionId,
      },
    );
  }

  async close() {
    this.stopped = true;
    const connections = [...this.connections.values()];
    this.connections.clear();
    this.sessionConnections.clear();
    this.residentSessions.clear();
    for (const connection of connections) this.clearIdleTimer(connection);
    await Promise.allSettled([...connections.map(({ value }) => value), ...this.isolated].map(value => value.close()));
    await Promise.allSettled([...this.retiring]);
  }
}
