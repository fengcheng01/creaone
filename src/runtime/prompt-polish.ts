import { createHash } from 'node:crypto';
import { streamText } from 'ai';
import type { LanguageModel } from 'ai';
import {
  PROMPT_POLISH_MAX_PREV_USER_CHARS,
  PROMPT_POLISH_TIMEOUT_MS,
  detectObviousDraftCredentials,
  estimatePolishTokens,
  extractDraftFileMentions,
  sanitizePreviousAssistantText,
  shouldIncludeProjectContext,
  validatePolishedOutput,
} from '../../common/prompt-polish.ts';
import {
  NATIVE_HARNESS,
  isLoopbackUrl,
  type HostBridge,
  type ModelProvider,
  type PromptPolishConfirmedFallback,
  type PromptPolishFallbackCandidate,
  type PromptPolishRequest,
  type PromptPolishResult,
  type PromptPolishRoute,
  type PromptPolishUsageCompleteness,
  type UtilityUsageStatus,
  type Workspace,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import {
  normalizeExplicitReasoningLevels,
  supportedOpenAiReasoningLevels,
} from '../shared/reasoning-capabilities.ts';
import type { Store } from '../storage/db.ts';
import type { Models, ModelSelection as RuntimeModelSelection, ModelTransportOverride } from './models.ts';
import { getProjectOverview, type ProjectOverview } from './project-overview.ts';
import { PROMPT_POLISH_SYSTEM_PROMPT } from './prompt-polish-prompt.ts';
import type { SharedModelRouter } from './shared-model-router.ts';

/**
 * 提示词润色后端核心服务。
 * 设计参考：https://github.com/suntianc/formicand（MIT 许可）。
 * 原则：轻量无状态文本转换 · 显式绑定模型与连接版本的回退确认 · streamText 内部消费 ·
 *       按需项目上下文 · 独立用量表（仅记录已发出上游请求，未知/部分用量不记成 0）· 零敏感日志。
 */

export const UTILITY_USAGE_KIND_POLISH = 'prompt_polish';

export interface PolishModelSelection extends RuntimeModelSelection {
  id: string;
  provider: ModelProvider;
  transport?: ModelTransportOverride;
}

export type PolishRouteResolution =
  | { kind: 'ready'; route: PromptPolishRoute; selection: PolishModelSelection }
  | { kind: 'confirm_fallback'; candidate: PromptPolishFallbackCandidate; selection: PolishModelSelection }
  | { kind: 'blocked'; harnessId: string; modelId: string };

export interface PromptPolishDeps {
  store: Store;
  host: HostBridge;
  models: Models;
  sharedModels: SharedModelRouter;
  /** 可选注入，便于单测隔离外部网络 */
  streamTextImpl?: typeof streamText;
  /** 可选超时覆盖（默认 45s） */
  timeoutMs?: number;
  /** 可选项目概览读取函数（供单测注入） */
  getProjectOverviewImpl?: (rootPath: string | null | undefined) => Promise<ProjectOverview | null>;
}

/** 计算供应商凭据配置指纹（更换同一供应商 API Key 后指纹必变，绝不输出明文）。 */
export function credentialConfigRevision(
  provider: Pick<ModelProvider, 'keyCipher'>,
  host?: Pick<HostBridge, 'decrypt'>,
): string {
  if (!provider.keyCipher) return 'no-key';
  if (host) {
    try {
      const plain = host.decrypt(provider.keyCipher);
      return createHash('sha256').update(JSON.stringify(['cred-plain', plain])).digest('hex').slice(0, 32);
    } catch {
      // 解密失败时回退到密文指纹，仍能感知密文变化
    }
  }
  return createHash('sha256').update(JSON.stringify(['cred-cipher', provider.keyCipher])).digest('hex').slice(0, 32);
}

/** 计算直连供应商的配置版本哈希（协议、baseUrl 或 API Key 变更后必变）。 */
export function providerConfigRevision(
  provider: Pick<ModelProvider, 'id' | 'apiType' | 'baseUrl' | 'keyCipher'>,
  host?: Pick<HostBridge, 'decrypt'>,
): string {
  return createHash('sha256').update(JSON.stringify([
    'direct-provider',
    provider.id,
    provider.apiType,
    provider.baseUrl.replace(/\/+$/u, ''),
    credentialConfigRevision(provider, host),
  ])).digest('hex').slice(0, 32);
}

/** 计算回退模型确认绑定键（绑定会话、供应商/共享连接、模型 ID 与连接版本）。 */
export function buildFallbackConfirmationKey(params: {
  sessionId?: string;
  providerId: string;
  connectionId?: string;
  modelId: string;
  connectionRevision: string;
}): string {
  return createHash('sha256').update(JSON.stringify([
    'polish-fallback-confirm',
    params.sessionId ?? '__new__',
    params.providerId,
    params.connectionId ?? '',
    params.modelId,
    params.connectionRevision,
  ])).digest('hex').slice(0, 32);
}

/** 校验请求携带的确认对象是否严格匹配当前实时候选模型。 */
function matchesConfirmedFallback(
  confirmed: PromptPolishConfirmedFallback | undefined,
  candidate: PromptPolishFallbackCandidate,
): boolean {
  if (!confirmed) return false;
  return (
    confirmed.providerId === candidate.providerId
    && confirmed.modelId === candidate.modelId
    && (confirmed.connectionId ?? '') === (candidate.connectionId ?? '')
    && confirmed.connectionRevision === candidate.connectionRevision
    && confirmed.confirmationKey === candidate.confirmationKey
  );
}

/** 校验供应商是否可直接发起 SDK 请求（有密钥或为本机回环地址）。 */
function canDirectConnect(provider: ModelProvider): boolean {
  return Boolean(provider.keyCipher || isLoopbackUrl(provider.baseUrl) || provider.id === 'magpie-router');
}

/** 尝试按 providerId / modelId 解析直连供应商与模型。 */
function findDirectProviderSelection(
  store: Store,
  providerId?: string,
  modelId?: string,
): PolishModelSelection | null {
  const providers = providerId
    ? (() => {
        try {
          return [store.provider(providerId)];
        } catch {
          return [];
        }
      })()
    : store.providers();

  if (!providers.length) return null;
  const trimmedModel = modelId?.trim() || '';
  const matched = trimmedModel
    ? providers.find(item => item.models.includes(trimmedModel) && canDirectConnect(item))
    : providers.find(item => item.isDefault && item.models.length > 0 && canDirectConnect(item))
      ?? providers.find(item => !item.isUtility && item.models.length > 0 && canDirectConnect(item))
      ?? providers.find(item => item.models.length > 0 && canDirectConnect(item));

  if (!matched) return null;
  const resolvedModel = trimmedModel || matched.models[0] || '';
  if (!resolvedModel) return null;
  return { id: resolvedModel, provider: matched };
}

/**
 * 显式三层润色模型路由（绝不静默回退，绝不启动外部 CLI）：
 * 1. 存在 isUtility === true 且有可用模型的供应商 → 直接使用（route='utility'）；
 * 2. 无辅助模型时，若当前会话模型可 SDK 直连（内置引擎 或 外部引擎 modelSource==='creaone'）：
 *    - 绝不单独信任 confirmSessionFallback=true；
 *    - 仅当 confirmedFallback 严格匹配当前会话、供应商/共享连接、模型 ID 与连接版本时才放行；
 *    - 否则返回 confirm_fallback 与最新候选信息触发重新确认；
 * 3. 无辅助模型且当前为外部引擎原生模型（或共享连接已失效）→ 返回 blocked。
 */
export function resolvePolishModel(
  input: Pick<
    PromptPolishRequest,
    'sessionId' | 'harnessId' | 'providerId' | 'modelId' | 'modelSource' | 'confirmSessionFallback' | 'confirmedFallback'
  >,
  store: Store,
  sharedModels: SharedModelRouter,
  host?: Pick<HostBridge, 'decrypt'>,
  models?: Pick<Models, 'resolveUtility'>,
): PolishRouteResolution {
  // 优先级 1：全局辅助模型的精确 providerId + modelId（共享连接另含 connectionId）。
  let utilitySelection = models?.resolveUtility().selection;
  const explicitUtility = models ? undefined : store.utilityModelSelection();
  if (!utilitySelection && explicitUtility) {
    if (explicitUtility.connectionId) {
      utilitySelection = sharedModels.resolveUtilityTarget(
        explicitUtility.connectionId, explicitUtility.modelId,
      ).selection;
    } else {
      const provider = store.providers().find(item => item.id === explicitUtility.providerId);
      if (provider?.models.includes(explicitUtility.modelId) && canDirectConnect(provider)) {
        utilitySelection = { id: explicitUtility.modelId, provider };
      }
    }
  }
  const legacyUtilityProvider = models || explicitUtility
    ? undefined
    : store.providers().find(item => item.isUtility && item.models.length > 0 && canDirectConnect(item));
  if (utilitySelection) {
    return {
      kind: 'ready',
      route: 'utility',
      selection: utilitySelection,
    };
  }
  if (legacyUtilityProvider) {
    return {
      kind: 'ready',
      route: 'utility',
      selection: { id: legacyUtilityProvider.models[0], provider: legacyUtilityProvider },
    };
  }

  let session: ReturnType<Store['session']> | undefined;
  if (input.sessionId) {
    try {
      session = store.session(input.sessionId);
    } catch {
      session = undefined;
    }
  }

  const harnessId = input.harnessId || session?.activeHarness || NATIVE_HARNESS;
  const modelId = input.modelId ?? (harnessId === session?.activeHarness ? session?.activeModel : undefined) ?? '';

  // 优先级 2A：内置引擎可直连模型
  if (harnessId === NATIVE_HARNESS) {
    const providerId = input.providerId ?? (harnessId === session?.activeHarness ? session?.activeProvider || undefined : undefined);
    const direct = findDirectProviderSelection(store, providerId, modelId);
    if (!direct) {
      return { kind: 'blocked', harnessId, modelId };
    }
    const connectionRevision = providerConfigRevision(direct.provider, host);
    const candidate: PromptPolishFallbackCandidate = {
      providerId: direct.provider.id,
      providerName: direct.provider.name,
      modelId: direct.id,
      connectionRevision,
      confirmationKey: buildFallbackConfirmationKey({
        sessionId: input.sessionId,
        providerId: direct.provider.id,
        modelId: direct.id,
        connectionRevision,
      }),
    };
    if (matchesConfirmedFallback(input.confirmedFallback, candidate)) {
      return { kind: 'ready', route: 'session_fallback', selection: direct };
    }
    return { kind: 'confirm_fallback', selection: direct, candidate };
  }

  // 优先级 2B：外部引擎且使用 CreaOne 共享直连模型
  const modelSource = input.modelSource
    ?? (harnessId === session?.activeHarness ? session?.activeModelSource : undefined)
    ?? 'default';
  if (modelSource === 'creaone') {
    const harnessConfig = store.harnessConfig(harnessId) as { sharedConnectionId?: string; sharedModelId?: string } | undefined;
    const connectionId = input.providerId
      ?? (harnessId === session?.activeHarness && session?.activeModelSource === 'creaone' ? session.activeProvider : undefined)
      ?? harnessConfig?.sharedConnectionId
      ?? '';
    const sharedModelId = input.modelId
      ?? (harnessId === session?.activeHarness && session?.activeProvider === connectionId ? session.activeModel : undefined)
      ?? (harnessConfig?.sharedConnectionId === connectionId ? harnessConfig.sharedModelId : undefined)
      ?? '';
    const resolved = connectionId ? sharedModels.resolveDirectProvider(connectionId, sharedModelId) : null;
    if (!resolved) {
      return { kind: 'blocked', harnessId, modelId: sharedModelId };
    }
    const selection: PolishModelSelection = {
      id: resolved.modelId,
      provider: resolved.provider,
      transport: resolved.transport,
    };
    const candidate: PromptPolishFallbackCandidate = {
      providerId: resolved.provider.id,
      providerName: resolved.connectionName || resolved.provider.name,
      modelId: resolved.modelId,
      connectionId: resolved.connectionId,
      connectionRevision: resolved.connectionRevision,
      confirmationKey: buildFallbackConfirmationKey({
        sessionId: input.sessionId,
        providerId: resolved.provider.id,
        connectionId: resolved.connectionId,
        modelId: resolved.modelId,
        connectionRevision: resolved.connectionRevision,
      }),
    };
    if (matchesConfirmedFallback(input.confirmedFallback, candidate)) {
      return { kind: 'ready', route: 'session_fallback', selection };
    }
    return { kind: 'confirm_fallback', selection, candidate };
  }

  // 优先级 3：外部引擎原生 / default 模型（无辅助模型时，绝不启动外部 CLI；
  // 若 CreaOne 已配置可直连供应商，返回 confirm_fallback 让用户显式确认回退；完全无直连供应商时才阻断）
  const fallbackDirect = findDirectProviderSelection(store);
  if (!fallbackDirect) {
    return { kind: 'blocked', harnessId, modelId };
  }
  const connectionRevision = providerConfigRevision(fallbackDirect.provider, host);
  const candidate: PromptPolishFallbackCandidate = {
    providerId: fallbackDirect.provider.id,
    providerName: fallbackDirect.provider.name,
    modelId: fallbackDirect.id,
    connectionRevision,
    confirmationKey: buildFallbackConfirmationKey({
      sessionId: input.sessionId,
      providerId: fallbackDirect.provider.id,
      modelId: fallbackDirect.id,
      connectionRevision,
    }),
  };
  if (matchesConfirmedFallback(input.confirmedFallback, candidate)) {
    return { kind: 'ready', route: 'session_fallback', selection: fallbackDirect };
  }
  return { kind: 'confirm_fallback', selection: fallbackDirect, candidate };
}

/**
 * 专用低推理 / 关闭扩展思考参数（不改动主对话 reasoningProviderOptions）。
 */
export function polishProviderOptions(
  selection: PolishModelSelection,
): Record<string, Record<string, unknown>> | undefined {
  if (selection.transport) {
    if (selection.transport.protocol === 'anthropic-messages') return undefined;
    if (selection.transport.protocol === 'openai-responses') {
      if (supportedOpenAiReasoningLevels(selection.id, 'openai-responses').includes('low')) {
        return { openai: { reasoningEffort: 'low' } };
      }
      return undefined;
    }
    if (selection.transport.protocol === 'openai-chat-completions') {
      const levels = normalizeExplicitReasoningLevels(selection.provider.reasoningModels?.[selection.id]?.levels);
      if (levels.includes('low')) {
        return { creaone: { reasoningEffort: 'low' } };
      }
      return undefined;
    }
    return undefined;
  }
  if (selection.provider.apiType === 'openai') {
    if (supportedOpenAiReasoningLevels(selection.id, 'openai-chat-completions').includes('low')) {
      return { openai: { reasoningEffort: 'low' } };
    }
    return undefined;
  }
  if (selection.provider.apiType === 'anthropic') {
    return undefined;
  }
  if (selection.provider.apiType === 'openai-compatible') {
    const levels = normalizeExplicitReasoningLevels(selection.provider.reasoningModels?.[selection.id]?.levels);
    if (levels.includes('low')) {
      return { creaone: { reasoningEffort: 'low' } };
    }
    return undefined;
  }
  return undefined;
}

function validTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown };
  return err.name === 'AbortError';
}

function isTimeoutError(error: unknown, timeoutSignal: AbortSignal): boolean {
  if (timeoutSignal.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; code?: unknown };
  return err.name === 'TimeoutError'
    || err.code === 'ETIMEDOUT'
    || err.code === 'UND_ERR_HEADERS_TIMEOUT'
    || err.code === 'UND_ERR_BODY_TIMEOUT';
}

function sanitizeProviderErrorMessage(error: unknown, secret?: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const masked = secret ? raw.split(secret).join('***') : raw;
  if (/401|403|unauthori[sz]ed|api[_ ]?key/iu.test(masked)) {
    return '润色模型鉴权失败，请检查模型服务 API Key 配置';
  }
  if (/429|rate[_ ]?limit|quota/iu.test(masked)) {
    return '润色模型触发限流或额度不足，请稍后重试';
  }
  if (/context[_ ]?(?:length|window|limit)|too many tokens/iu.test(masked)) {
    return '草稿或上下文超出润色模型上下文上限，请精简后重试';
  }
  return '润色模型请求失败，请稍后重试';
}

function extractCachedInputTokens(
  usage: { cachedInputTokens?: number; inputTokenDetails?: { cacheReadTokens?: number } } | undefined,
  totalUsage: { cachedInputTokens?: number; inputTokenDetails?: { cacheReadTokens?: number } } | undefined,
  metadata: Record<string, Record<string, unknown>> | undefined,
): number | null {
  const routerUsage = metadata?.openrouter?.usage as { prompt_tokens_details?: { cached_tokens?: unknown } } | undefined;
  const found = [
    usage?.cachedInputTokens,
    usage?.inputTokenDetails?.cacheReadTokens,
    metadata?.anthropic?.cacheReadInputTokens,
    metadata?.openai?.cachedPromptTokens,
    metadata?.deepseek?.promptCacheHitTokens,
    routerUsage?.prompt_tokens_details?.cached_tokens,
    totalUsage?.cachedInputTokens,
    totalUsage?.inputTokenDetails?.cacheReadTokens,
  ].find((value): value is number => validTokenCount(value));
  return found ?? null;
}

function resolveUsageCompleteness(
  inputTokens: number | null,
  outputTokens: number | null,
  cachedInputTokens: number | null,
  firstTokenMs: number | null,
): PromptPolishUsageCompleteness {
  if (inputTokens !== null && outputTokens !== null) return 'complete';
  if (inputTokens !== null || outputTokens !== null || cachedInputTokens !== null || firstTokenMs !== null) {
    return 'partial';
  }
  return 'unknown';
}

/** 构造发往模型的有界 JSON 用户载荷（项目上下文按需读取，绝不含附件内容或源码）。 */
async function buildBoundedUserPayload(
  deps: PromptPolishDeps,
  input: PromptPolishRequest,
): Promise<{ payloadText: string; files: string[]; workspaceId: string | null }> {
  const { store } = deps;
  let workspaceId: string | null = input.workspaceId ?? null;
  let workspace: Workspace | undefined;
  if (!workspaceId && input.sessionId) {
    try {
      workspaceId = store.session(input.sessionId).workspaceId;
    } catch {
      workspaceId = null;
    }
  }
  if (workspaceId) {
    try {
      workspace = store.workspace(workspaceId);
    } catch {
      workspace = undefined;
    }
  }

  const context: Record<string, unknown> = {};

  // 1. 最近一轮可见对话（脱敏 + 严格截断）
  const prevUserRaw = input.previousTurn?.user;
  const prevAsstRaw = input.previousTurn?.assistant;
  const previousTurn: Record<string, string> = {};
  if (prevUserRaw && prevUserRaw.trim()) {
    const trimmed = prevUserRaw.trim().slice(-PROMPT_POLISH_MAX_PREV_USER_CHARS);
    previousTurn.user = redactSensitiveText(trimmed);
  }
  if (prevAsstRaw && prevAsstRaw.trim()) {
    const cleaned = sanitizePreviousAssistantText(prevAsstRaw);
    if (cleaned) previousTurn.assistant = redactSensitiveText(cleaned);
  }
  if (Object.keys(previousTurn).length > 0) {
    context.previousTurn = previousTurn;
  }

  // 2. 文件路径（合并显式传入与草稿字面量引用，仅传路径字符串）
  const mergedFiles = [...new Set([...(input.files ?? []), ...extractDraftFileMentions(input.draft)])].slice(0, 32);
  if (mergedFiles.length > 0) context.files = mergedFiles;

  // 3. 项目浅层概览：仅在草稿确实需要项目术语/目录时按需读取（个人办公空间与通用文案跳过扫盘）
  if (
    workspace
    && workspace.kind !== 'personal'
    && workspace.rootPath
    && shouldIncludeProjectContext(input.draft, mergedFiles)
  ) {
    const overviewFn = deps.getProjectOverviewImpl ?? getProjectOverview;
    const overview = await overviewFn(workspace.rootPath);
    const project: Record<string, unknown> = {};
    if (workspace.name?.trim()) project.name = workspace.name.trim().slice(0, 100);
    if (overview?.stack.length) project.stack = overview.stack;
    if (overview?.structure.length) project.structure = overview.structure;
    if (Object.keys(project).length > 0) context.project = project;
  }

  // 4. 附件文件名（仅 basename，绝不读取内容）
  if (input.attachments?.length) {
    context.attachments = input.attachments.slice(0, 32);
  }

  const envelope = Object.keys(context).length > 0
    ? { draft: input.draft, context }
    : { draft: input.draft };

  return {
    payloadText: JSON.stringify(envelope),
    files: mergedFiles,
    workspaceId,
  };
}

/**
 * 执行一次提示词润色请求：
 * - 草稿明显凭据前置拦截（不发请求、不写用量日志）
 * - 显式绑定模型与连接版本的回退确认（不单独信任布尔值、不静默回退、不启动外部 CLI）
 * - 按需项目上下文与输入预算校验（绝不截断草稿）
 * - 仅在真实发出上游请求后记录 utility_usage_logs，未上报用量保留 null（不记成 0）
 */
export async function polishPrompt(
  deps: PromptPolishDeps,
  input: PromptPolishRequest,
  signal: AbortSignal,
): Promise<PromptPolishResult> {
  const { store, host, models, sharedModels } = deps;
  const runStreamText = deps.streamTextImpl ?? streamText;
  const timeoutMs = deps.timeoutMs ?? PROMPT_POLISH_TIMEOUT_MS;

  // 草稿凭据前置检查：未发上游请求，不写用量日志
  const credentialLabel = detectObviousDraftCredentials(input.draft);
  if (credentialLabel) {
    throw new ApiError(
      40001,
      `检测到草稿包含疑似敏感凭据（${credentialLabel}），请先移除后再润色`,
      'draft_contains_credentials',
    );
  }

  const resolution = resolvePolishModel(input, store, sharedModels, host, deps.models);

  // 未发出上游请求的阻断 / 确认均不记入 utility_usage_logs
  if (resolution.kind === 'blocked') {
    throw new ApiError(
      40910,
      '当前为外部引擎原生模型且尚未配置可用的 CreaOne 直连模型，请先前往「设置 → 模型服务」添加模型服务或配置全局辅助模型',
      'polish_utility_required',
    );
  }

  if (resolution.kind === 'confirm_fallback') {
    const utility = deps.models.resolveUtility();
    const unavailable = utility.availability !== 'unconfigured' && utility.availability !== 'ready';
    throw new ApiError(
      40911,
      unavailable
        ? `全局辅助模型不可用（${utility.detail}），是否临时使用当前会话直连模型进行润色？`
        : '尚未配置全局辅助模型，是否临时使用当前会话直连模型进行润色？',
      'polish_fallback_confirmation',
      { candidate: resolution.candidate },
    );
  }

  const { route, selection } = resolution;
  const { payloadText, files, workspaceId } = await buildBoundedUserPayload(deps, input);

  // 输入预算校验（严禁截断草稿；未发上游请求不记用量）
  const contextSpec = models.resolveContextWindow(selection);
  const modelMaxOutput = models.maxOutputTokens(selection);
  const contextWindow = contextSpec.effectiveInputLimit
    ?? (contextSpec.budgetMode === 'input'
      ? contextSpec.tokens
      : contextSpec.tokens - Math.min(modelMaxOutput ?? 4096, 4096));
  const estimatedInputTokens = estimatePolishTokens(PROMPT_POLISH_SYSTEM_PROMPT) + estimatePolishTokens(payloadText);
  if (contextWindow > 0 && estimatedInputTokens > Math.floor(contextWindow * 0.6)) {
    throw new ApiError(
      40001,
      '草稿或上下文超出润色模型输入上限，请精简后重试',
      'draft_too_long',
    );
  }

  const draftTokens = estimatePolishTokens(input.draft);
  const maxOutputTokens = Math.min(
    modelMaxOutput ?? 4096,
    Math.max(512, Math.min(4096, Math.ceil(draftTokens * 2.5) + 256)),
  );
  const hardOutputCharLimit = Math.max(input.draft.length * 4 + 2_500, 16_000);

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const guardAbort = new AbortController();
  const requestSignal = AbortSignal.any([signal, timeoutSignal, guardAbort.signal]);

  let requestDispatched = false;
  let startedAt = Date.now();
  let firstTokenMs: number | null = null;
  let sawToolCall = false;
  let overflowed = false;
  let finishReason: string | undefined;
  let collected = '';
  let streamError: unknown;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cachedInputTokens: number | null = null;

  const secret = selection.provider.keyCipher
    ? (() => {
        try {
          return host.decrypt(selection.provider.keyCipher);
        } catch {
          return undefined;
        }
      })()
    : undefined;

  const logUsage = (status: UtilityUsageStatus) => {
    if (!requestDispatched) return;
    try {
      store.recordUtilityUsage({
        kind: UTILITY_USAGE_KIND_POLISH,
        sessionId: input.sessionId ?? null,
        workspaceId,
        providerId: selection.provider.id,
        modelId: selection.id,
        route,
        status,
        inputTokens,
        outputTokens,
        cachedInputTokens,
        firstTokenMs,
        latencyMs: Math.max(0, Date.now() - startedAt),
      });
    } catch {
      // 用量日志写入失败不掩盖主流程结果
    }
  };

  let releaseSlot: (() => void) | undefined;
  try {
    releaseSlot = await models.acquireRequestSlot(selection.provider.id, 'background', requestSignal);

    // 实际发请求前二次核验：防止等待槽位或上下文准备期间 API Key、协议、地址或共享连接已变更
    let activeSelection: PolishModelSelection = selection;
    if (route === 'session_fallback') {
      const recheck = resolvePolishModel(input, store, sharedModels, host, deps.models);
      if (recheck.kind === 'blocked') {
        throw new ApiError(
          40910,
          '当前模型连接已变更或不再支持直连润色，请先前往「设置 → 模型服务」配置全局辅助模型',
          'polish_utility_required',
        );
      }
      if (recheck.kind === 'confirm_fallback') {
        throw new ApiError(
          40911,
          '当前模型连接配置或凭据已变更，请重新确认后润色',
          'polish_fallback_confirmation',
          { candidate: recheck.candidate },
        );
      }
      if (
        recheck.selection.provider.id !== selection.provider.id
        || recheck.selection.id !== selection.id
        || recheck.selection.transport?.baseUrl !== selection.transport?.baseUrl
        || recheck.selection.transport?.protocol !== selection.transport?.protocol
        || recheck.selection.transport?.authMode !== selection.transport?.authMode
        || recheck.selection.transport?.connectionRevision !== selection.transport?.connectionRevision
      ) {
        throw new ApiError(
          40910,
          '当前模型路由已变化，本次润色已中止，请重试',
          'polish_utility_required',
        );
      }
      activeSelection = recheck.selection;
    }

    const languageModel: LanguageModel = models.connect(activeSelection);
    const providerOptions = polishProviderOptions(activeSelection);

    startedAt = Date.now();
    requestDispatched = true;
    const stream = runStreamText({
      model: languageModel,
      system: PROMPT_POLISH_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: payloadText }],
      maxOutputTokens,
      maxRetries: 0,
      abortSignal: requestSignal,
      ...(providerOptions
        ? { providerOptions: providerOptions as Parameters<typeof streamText>[0]['providerOptions'] }
        : {}),
      onError: () => {
        // 原始供应商错误可能包含敏感信息，统一通过脱敏逻辑处理
      },
    });

    for await (const part of stream.fullStream) {
      if (part.type === 'text-delta') {
        if (firstTokenMs === null) firstTokenMs = Math.max(0, Date.now() - startedAt);
        collected += part.text;
        if (collected.length > hardOutputCharLimit) {
          overflowed = true;
          guardAbort.abort(new Error('polish_output_overflow'));
          break;
        }
      } else if (part.type === 'reasoning-delta') {
        if (firstTokenMs === null) firstTokenMs = Math.max(0, Date.now() - startedAt);
      } else if (part.type === 'tool-call' || part.type === 'tool-input-start') {
        sawToolCall = true;
        guardAbort.abort(new Error('polish_unexpected_tool_call'));
        break;
      } else if (part.type === 'finish') {
        finishReason = part.finishReason;
      } else if (part.type === 'error') {
        streamError = part.error;
        break;
      } else if (part.type === 'abort') {
        if (!streamError) streamError = new DOMException('Aborted', 'AbortError');
        break;
      }
    }

    // 仅在流正常完成且未止损/未中止时读取用量；取消/超时等未知情况保留 null，绝不记成 0
    if (!sawToolCall && !overflowed && !streamError && !requestSignal.aborted) {
      try {
        const [usage, totalUsage, providerMetadata] = await Promise.all([
          stream.usage,
          stream.totalUsage,
          stream.providerMetadata,
        ]);
        const inTok = [usage?.inputTokens, totalUsage?.inputTokens].find(validTokenCount);
        const outTok = [usage?.outputTokens, totalUsage?.outputTokens].find(validTokenCount);
        inputTokens = inTok ?? null;
        outputTokens = outTok ?? null;
        cachedInputTokens = extractCachedInputTokens(
          usage,
          totalUsage,
          providerMetadata as Record<string, Record<string, unknown>> | undefined,
        );
      } catch {
        // 部分兼容模型不返回完整用量对象时保留 null
      }
    }
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    if (sawToolCall || overflowed) {
      // 主动止损中断，交给下方输出校验统一返回 42201
    } else if (isTimeoutError(error, timeoutSignal)) {
      logUsage('timeout');
      throw new ApiError(50401, '润色请求超时（45s），已保留原草稿，请稍后重试', 'polish_timeout');
    } else if (signal.aborted || isAbortError(error)) {
      logUsage('aborted');
      throw new DOMException('润色请求已取消', 'AbortError');
    } else {
      logUsage('error');
      throw new ApiError(50201, sanitizeProviderErrorMessage(error, secret), 'polish_provider_error');
    }
  } finally {
    releaseSlot?.();
  }

  if (sawToolCall) {
    logUsage('invalid');
    throw new ApiError(42201, '润色模型返回了异常工具调用，已保留原草稿', 'polish_invalid_output');
  }
  if (overflowed) {
    logUsage('invalid');
    throw new ApiError(42201, '润色结果异常偏长，已保留原草稿', 'polish_invalid_output');
  }
  if (timeoutSignal.aborted) {
    logUsage('timeout');
    throw new ApiError(50401, '润色请求超时（45s），已保留原草稿，请稍后重试', 'polish_timeout');
  }
  if (signal.aborted) {
    logUsage('aborted');
    throw new DOMException('润色请求已取消', 'AbortError');
  }
  if (streamError) {
    if (isTimeoutError(streamError, timeoutSignal)) {
      logUsage('timeout');
      throw new ApiError(50401, '润色请求超时（45s），已保留原草稿，请稍后重试', 'polish_timeout');
    }
    logUsage('error');
    throw new ApiError(50201, sanitizeProviderErrorMessage(streamError, secret), 'polish_provider_error');
  }
  if (finishReason !== undefined && finishReason !== 'stop') {
    logUsage('invalid');
    throw new ApiError(42201, '润色结果未正常结束，已保留原草稿', 'polish_invalid_output');
  }

  const validation = validatePolishedOutput(input.draft, collected, {
    files,
    attachments: input.attachments,
  });
  if (!validation.ok) {
    logUsage('invalid');
    throw new ApiError(42201, validation.reason, 'polish_invalid_output');
  }

  const latencyMs = Math.max(0, Date.now() - startedAt);
  logUsage(validation.unchanged ? 'same' : 'ok');

  return {
    text: validation.text,
    unchanged: validation.unchanged,
    route,
    providerId: selection.provider.id,
    providerName: selection.provider.name,
    modelId: selection.id,
    usage: {
      inputTokens,
      outputTokens,
      cachedInputTokens,
      firstTokenMs,
      latencyMs,
      usageCompleteness: resolveUsageCompleteness(inputTokens, outputTokens, cachedInputTokens, firstTokenMs),
    },
    ...(validation.requiresConfirmation
      ? {
          requiresConfirmation: true,
          confirmationReason: validation.confirmationReason,
        }
      : {}),
  };
}
