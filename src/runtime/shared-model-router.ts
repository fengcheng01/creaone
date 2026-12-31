import { createHash } from 'node:crypto';
import { resolveInheritedModelPolicy } from '../../common/model-binding-policy.ts';
import type {
  AgentModelAuthMode, AgentModelConnection, AgentModelProtocol, HarnessId, HostBridge, ModelCheckReport, ModelProvider,
  OrchestrationModelSource, PublicAgentModelConnection, VisionCheckReport, WorkflowModelBinding,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import { isLoopbackUrl } from '../shared/contract.ts';
import type { Store } from '../storage/db.ts';
import type { LocalModelRelay, RelayLease } from './local-model-relay.ts';
import { Models } from './models.ts';
import type { PromptCacheDiagnosticsStore } from './prompt-cache-diagnostics.ts';
import type { TaskBudgetContext, TaskBudgetLedger } from './task-budget.ts';
import {
  endpointLabel, maskModelCheckSecret, modelCheckClients, modelCheckReport, sharedHarnessesForProvider,
} from './model-check.ts';
import {
  isSupportedOpenCodeSharedModelVersion, openCodeSharedModelVersionError,
} from './harnesses/acp-shared-model.ts';
import { checkSharedModel } from './shared-model-probe.ts';
import { buildVisionCheckReport, checkSharedVision, maskVisionCheckSecret } from './vision-check.ts';
import type { ModelMetricEvent } from './telemetry.ts';

const supportedProtocols: Partial<Record<HarnessId, AgentModelProtocol>> = {
  'claude-code': 'anthropic-messages',
  codex: 'openai-responses',
  pi: 'anthropic-messages',
  'mimo-code': 'openai-chat-completions',
  opencode: 'openai-chat-completions',
  omp: 'openai-chat-completions',
  'deepseek-harness': 'openai-chat-completions',
};

function compatibleHarnesses(protocol: AgentModelProtocol): HarnessId[] {
  return Object.keys(supportedProtocols).filter(id => supportedProtocols[id] === protocol);
}

type ResolvedAgentModelConnection = AgentModelConnection & {
  automatic?: boolean;
  upstreamProtocol: AgentModelProtocol;
};

export interface SharedModelLease {
  baseUrl: string;
  token: string;
  protocol: AgentModelProtocol;
  modelId: string;
  identity: string;
  expiresAt: number;
  /** 共享供应商已经解析出的模型边界，供 Pi 等原生引擎生成模型配置。 */
  contextWindow: number;
  maxOutputTokens?: number;
}

export class ModelRouteChangedError extends Error {
  constructor(message = '模型连接的地址、协议或鉴权方式已变更，本次计划已暂停；请重新启动任务并确认新路由') {
    super(message);
    this.name = 'ModelRouteChangedError';
  }
}

export interface ModelBindingResolution {
  binding?: WorkflowModelBinding;
  reason?: string;
  requestedSource: OrchestrationModelSource;
}

/** 宿主侧唯一的 CreaOne 模型解析入口；密钥只在这里解密并交给回环转发器。 */
export class SharedModelRouter {
  private readonly store: Store;
  private readonly host: HostBridge;
  private readonly relay: LocalModelRelay;
  private readonly modelLimits: Pick<Models, 'contextWindow' | 'maxOutputTokens'> &
    Partial<Pick<Models, 'discoverConnection' | 'recordVisionVerification' | 'visionCacheKeyForSelection'>>;
  private readonly harnessVersion?: (id: HarnessId) => string | null | undefined;
  private readonly harnessNativeModels?: (id: HarnessId) => readonly string[] | undefined;
  private readonly budgetLedger?: TaskBudgetLedger;
  private readonly prefixDiagnostics?: PromptCacheDiagnosticsStore;
  private readonly leases = new Map<string, RelayLease>();
  private readonly leaseIds = new Map<string, string>();

  constructor(
    store: Store,
    host: HostBridge,
    relay: LocalModelRelay,
    modelLimits: Pick<Models, 'contextWindow' | 'maxOutputTokens'> &
      Partial<Pick<Models, 'discoverConnection' | 'recordVisionVerification' | 'visionCacheKeyForSelection'>> = new Models(store, host),
    options: {
      harnessVersion?: (id: HarnessId) => string | null | undefined;
      harnessNativeModels?: (id: HarnessId) => readonly string[] | undefined;
      budgetLedger?: TaskBudgetLedger;
      prefixDiagnostics?: PromptCacheDiagnosticsStore;
    } = {},
  ) {
    this.store = store;
    this.host = host;
    this.relay = relay;
    this.modelLimits = modelLimits;
    this.harnessVersion = options.harnessVersion;
    this.harnessNativeModels = options.harnessNativeModels;
    this.budgetLedger = options.budgetLedger;
    this.prefixDiagnostics = options.prefixDiagnostics;
  }

  private automaticConnections(): ResolvedAgentModelConnection[] {
    const connections: ResolvedAgentModelConnection[] = [];
    for (const provider of this.store.providers()) {
      const harnesses = sharedHarnessesForProvider(provider);
      if (!harnesses.includes('claude-code')) continue;
      const upstream = provider.apiType === 'anthropic'
        ? 'anthropic-messages' as const
        : 'openai-chat-completions' as const;
      const authMode = upstream === 'anthropic-messages' ? 'x-api-key' as const : 'bearer' as const;
      const revision = createHash('sha256').update(JSON.stringify([
        'provider-model-connection', provider.id, provider.apiType, provider.baseUrl.replace(/\/+$/u, ''),
      ])).digest('hex').slice(0, 32);
      // Claude Code 和 Pi 可直接使用 Anthropic，也可由本机转发器桥接 MiMo、DeepSeek 等 Chat Completions 供应商。
      connections.push({
        id: `automatic:claude-code:${provider.id}`,
        providerId: provider.id,
        name: provider.name,
        protocol: 'anthropic-messages',
        upstreamProtocol: upstream,
        baseUrl: provider.baseUrl,
        authMode,
        revision,
        automatic: true,
      });
      // 只有 OpenAI 官方类型按 Responses 自动提供给 Codex；Chat 兼容供应商不能冒充 Responses。
      if (harnesses.includes('codex')) {
        connections.push({
          id: `automatic:codex:${provider.id}`,
          providerId: provider.id,
          name: provider.name,
          protocol: 'openai-responses',
          upstreamProtocol: 'openai-responses',
          baseUrl: provider.baseUrl,
          authMode: 'bearer',
          revision,
          automatic: true,
        });
      }
      // MiMo Code、OpenCode（1.x）、Oh My Pi 和 DeepSeek Harness 直接复用 OpenAI Chat Completions 供应商，不做协议伪装。
      if (['mimo-code', 'opencode', 'omp', 'deepseek-harness'].some(id => harnesses.includes(id))) {
        connections.push({
          id: `automatic:openai-chat-completions:${provider.id}`,
          providerId: provider.id,
          name: provider.name,
          protocol: 'openai-chat-completions',
          upstreamProtocol: 'openai-chat-completions',
          baseUrl: provider.baseUrl,
          authMode: 'bearer',
          revision,
          automatic: true,
        });
      }
    }
    return connections;
  }

  private resolveConnection(connectionId: string): ResolvedAgentModelConnection | undefined {
    const saved = this.store.agentModelConnection(connectionId);
    if (saved) return { ...saved, upstreamProtocol: saved.protocol };
    return this.automaticConnections().find(connection => connection.id === connectionId);
  }

  private canBridge(connection: ResolvedAgentModelConnection) {
    return connection.upstreamProtocol === connection.protocol ||
      (connection.protocol === 'anthropic-messages' && connection.upstreamProtocol === 'openai-chat-completions');
  }

  publicConnections(): PublicAgentModelConnection[] {
    const hiddenFor = (providerId: string): string[] => {
      const states = this.store.modelLifecycleStates?.(providerId) ?? {};
      return Object.entries(states).filter(([, st]) => st.hidden).map(([id]) => id);
    };
    const automatic = this.automaticConnections().flatMap(connection => {
      try {
        const provider = this.store.provider(connection.providerId);
        const hiddenModels = hiddenFor(provider.id);
        return [{
          ...connection,
          providerName: provider.name,
          models: [...provider.models],
          ...(hiddenModels.length ? { hiddenModels } : {}),
          hasApiKey: Boolean(provider.keyCipher),
          supportedHarnesses: compatibleHarnesses(connection.protocol),
          upstreamProtocol: connection.upstreamProtocol,
        }];
      } catch {
        return [];
      }
    });
    const saved = this.store.agentModelConnections().flatMap(connection => {
      try {
        const provider = this.store.provider(connection.providerId);
        const hiddenModels = hiddenFor(provider.id);
        return [{
          ...connection,
          providerName: provider.name,
          models: [...provider.models],
          ...(hiddenModels.length ? { hiddenModels } : {}),
          hasApiKey: Boolean(provider.keyCipher),
          supportedHarnesses: compatibleHarnesses(connection.protocol),
          upstreamProtocol: connection.protocol,
        }];
      } catch {
        return [];
      }
    });
    return [...automatic, ...saved];
  }

  routeIdentity(connectionId: string, modelId: string) {
    const connection = this.resolveConnection(connectionId);
    if (!connection) return undefined;
    return JSON.stringify([
      connection.id, connection.revision, connection.protocol,
      ...(connection.upstreamProtocol === connection.protocol ? [] : [connection.upstreamProtocol]),
      connection.baseUrl.replace(/\/+$/u, ''), modelId,
    ]);
  }

  private openCodeVersionProblem(harness: HarnessId) {
    if (harness !== 'opencode') return null;
    const version = this.harnessVersion?.('opencode');
    if (!version) return null;
    return isSupportedOpenCodeSharedModelVersion(version) ? null : openCodeSharedModelVersionError(version);
  }

  private sharedProblem(harness: HarnessId, connectionId: string, modelId: string) {
    const expected = supportedProtocols[harness];
    const connection = this.resolveConnection(connectionId);
    if (!expected) return '该 Agent 暂不支持选择 CreaOne 模型连接';
    const versionProblem = this.openCodeVersionProblem(harness);
    if (versionProblem) return versionProblem;
    if (!connection) return '所选 CreaOne 模型连接不存在，请重新选择模型来源';
    if (connection.protocol !== expected) {
      return `该模型连接不支持 ${harness}，请选择 ${expected} 协议连接`;
    }
    if (!this.canBridge(connection)) return `当前版本不能把 ${connection.upstreamProtocol} 转换为 ${connection.protocol}`;
    let provider;
    try {
      provider = this.store.provider(connection.providerId);
    } catch {
      return '模型连接关联的供应商已删除，请重新选择模型来源';
    }
    if (!modelId || !provider.models.includes(modelId)) return '所选模型不在该模型连接已启用的模型列表中';
    if (!provider.keyCipher && !isLoopbackUrl(connection.baseUrl)) return '远程模型连接没有可用的 API Key';
    return null;
  }

  canUse(harness: HarnessId, connectionId: string, modelId: string) {
    return this.sharedProblem(harness, connectionId, modelId) === null;
  }

  private buildDirectTransport(connection: ResolvedAgentModelConnection) {
    return {
      baseUrl: connection.baseUrl,
      protocol: connection.upstreamProtocol,
      upstreamProtocol: connection.upstreamProtocol,
      authMode: connection.authMode,
      connectionId: connection.id,
      connectionRevision: connection.revision,
    };
  }

  private visionTransportForConnection(connection: ResolvedAgentModelConnection) {
    // 非桥接共享连接与 resolveDirectProvider/Computer Use 共享同一缓存身份；
    // 桥接共享连接按桥接链路协议独立记录，避免污染直连链路或供应商默认缓存。
    return connection.protocol === connection.upstreamProtocol
      ? this.buildDirectTransport(connection)
      : {
        baseUrl: connection.baseUrl,
        protocol: connection.protocol,
        upstreamProtocol: connection.upstreamProtocol,
        authMode: connection.authMode,
        connectionId: connection.id,
        connectionRevision: connection.revision,
      };
  }

  private credentialDigest(provider: Pick<ModelProvider, 'keyCipher'>): string {
    if (!provider.keyCipher) return 'no-key';
    try {
      return createHash('sha256').update(JSON.stringify(['credential', this.host.decrypt(provider.keyCipher)]))
        .digest('hex').slice(0, 24);
    } catch {
      return createHash('sha256').update(JSON.stringify(['cipher', provider.keyCipher]))
        .digest('hex').slice(0, 24);
    }
  }

  /**
   * 仅解析共享模型连接背后的实际直连传输参数、供应商与综合版本（用于提示词润色显式回退确认）。
   * - 严格使用连接自身配置的地址与实际协议，不回退成关联供应商地址；
   * - 不兼容的协议/认证组合直接返回 null（明确阻断）；
   * - 版本指纹纳入连接版本、协议、地址、认证方式与供应商凭据版本。
   */
  resolveDirectProvider(
    connectionId: string,
    modelId: string,
  ): {
    provider: ModelProvider;
    modelId: string;
    connectionId: string;
    connectionName: string;
    connectionRevision: string;
    transport: {
      baseUrl: string;
      protocol: AgentModelProtocol;
      upstreamProtocol?: AgentModelProtocol;
      authMode: AgentModelAuthMode;
      connectionId?: string;
      connectionRevision?: string;
    };
  } | null {
    const connection = this.resolveConnection(connectionId);
    if (!connection) return null;
    let provider: ModelProvider;
    try {
      provider = this.store.provider(connection.providerId);
    } catch {
      return null;
    }
    const targetModel = modelId.trim() || provider.models[0] || '';
    if (!targetModel || !provider.models.includes(targetModel)) return null;
    if (!provider.keyCipher && !isLoopbackUrl(connection.baseUrl)) return null;

    // 仅允许 SDK 可精确直连对齐的协议与认证组合；不兼容时明确阻断
    const effectiveProtocol = connection.upstreamProtocol;
    const compatibleAuth =
      (effectiveProtocol === 'anthropic-messages' && (connection.authMode === 'x-api-key' || connection.authMode === 'bearer'))
      || (effectiveProtocol === 'openai-chat-completions' && connection.authMode === 'bearer')
      || (effectiveProtocol === 'openai-responses' && connection.authMode === 'bearer');
    if (!compatibleAuth) return null;

    let credentialFingerprint = 'no-key';
    if (provider.keyCipher) {
      try {
        const plain = this.host.decrypt(provider.keyCipher);
        credentialFingerprint = createHash('sha256').update(JSON.stringify(['cred-plain', plain])).digest('hex').slice(0, 32);
      } catch {
        credentialFingerprint = createHash('sha256').update(JSON.stringify(['cred-cipher', provider.keyCipher])).digest('hex').slice(0, 32);
      }
    }

    const normalizedBaseUrl = connection.baseUrl.replace(/\/+$/u, '');
    const connectionRevision = createHash('sha256').update(JSON.stringify([
      'shared-polish-route',
      connection.id,
      connection.revision,
      connection.protocol,
      effectiveProtocol,
      normalizedBaseUrl,
      connection.authMode,
      provider.id,
      credentialFingerprint,
    ])).digest('hex').slice(0, 32);
    return {
      provider,
      modelId: targetModel,
      connectionId: connection.id,
      connectionName: connection.name,
      connectionRevision,
      transport: this.buildDirectTransport(connection),
    };
  }

  resolveUtilityTarget(connectionId: string, modelId: string) {
    if (!this.resolveConnection(connectionId)) {
      return { availability: 'connection_missing' as const, detail: '已选共享连接已删除，请重新选择辅助模型' };
    }
    const resolved = this.resolveDirectProvider(connectionId, modelId);
    if (!resolved) {
      return {
        availability: 'connection_unsupported' as const,
        detail: '该共享连接的协议、认证方式或模型配置不支持辅助模型直连，请重新选择',
      };
    }
    return {
      availability: 'ready' as const,
      detail: '已绑定共享连接与具体模型',
      selection: {
        id: resolved.modelId,
        provider: resolved.provider,
        transport: resolved.transport,
      },
    };
  }

  /** 保存、编辑或手动刷新共享连接时按其真实传输身份更新规格缓存。 */
  async refreshConnectionSpecs(connectionId: string, signal: AbortSignal): Promise<boolean> {
    const connection = this.resolveConnection(connectionId);
    if (!connection || connection.automatic || !this.modelLimits.discoverConnection) return false;
    const effectiveProtocol = connection.upstreamProtocol;
    const compatibleAuth =
      (effectiveProtocol === 'anthropic-messages' && (connection.authMode === 'x-api-key' || connection.authMode === 'bearer'))
      || (effectiveProtocol === 'openai-chat-completions' && connection.authMode === 'bearer')
      || (effectiveProtocol === 'openai-responses' && connection.authMode === 'bearer');
    if (!compatibleAuth) return false;
    await this.modelLimits.discoverConnection({
      providerId: connection.providerId,
      connectionId: connection.id,
      connectionRevision: connection.revision,
      protocol: effectiveProtocol,
      authMode: connection.authMode,
      baseUrl: connection.baseUrl,
    }, signal);
    return true;
  }

  /** 预检与派单共用：与前端统一使用 resolveInheritedModelPolicy 把三态选择解析为可冻结绑定或歧义阻断。 */
  resolveModelBinding(
    harness: HarnessId,
    input: { modelSource?: OrchestrationModelSource; sharedConnectionId?: string; modelId?: string },
    defaultModel = '',
    options?: { nativeModelIds?: readonly string[] },
  ): ModelBindingResolution {
    const requestedSource = input.modelSource ?? (input.sharedConnectionId ? 'creaone' : 'inherit');
    const config = this.store.harnessConfig(harness) as {
      sharedConnectionId?: string; sharedModelId?: string; defaultModel?: string;
    } | undefined;
    const compatibleConnections = this.publicConnections()
      .filter(conn => conn.supportedHarnesses.includes(harness))
      .map(conn => ({ id: conn.id, models: conn.models }));
    const nativeModelIds = options?.nativeModelIds ?? this.harnessNativeModels?.(harness);
    const decision = resolveInheritedModelPolicy({
      harnessId: harness,
      modelSource: requestedSource,
      sharedConnectionId: input.sharedConnectionId,
      modelId: input.modelId,
      harnessDefaultSharedConnectionId: config?.sharedConnectionId,
      harnessDefaultSharedModelId: config?.sharedModelId,
      harnessDefaultModel: config?.defaultModel || defaultModel,
      nativeModelIds,
      compatibleConnections,
    });
    if (decision.kind === 'missing_connection' || decision.kind === 'ambiguous') {
      return { requestedSource, reason: decision.reason };
    }
    if (decision.kind === 'native') {
      return { requestedSource, binding: { source: 'native', modelId: decision.modelId } };
    }
    const { connectionId, modelId } = decision;
    if (!modelId) return { requestedSource, reason: '尚未选择该共享连接中的模型' };
    const problem = this.sharedProblem(harness, connectionId, modelId);
    if (problem) return { requestedSource, reason: problem };
    const connection = this.resolveConnection(connectionId)!;
    let providerName: string | undefined;
    try {
      providerName = this.store.provider(connection.providerId).name;
    } catch {
      return { requestedSource, reason: '模型连接关联的供应商已删除，请重新选择模型来源' };
    }
    return {
      requestedSource,
      binding: {
        source: 'creaone', modelId, connectionId, connectionRevision: connection.revision,
        protocol: connection.protocol, upstreamProtocol: connection.upstreamProtocol,
        baseUrl: connection.baseUrl, authMode: connection.authMode,
        providerId: connection.providerId,
        providerName,
        connectionName: connection.name,
      },
    };
  }

  private bindingMismatch(
    connection: { revision: string; protocol: AgentModelProtocol; upstreamProtocol: AgentModelProtocol; baseUrl: string; authMode: string },
    binding: WorkflowModelBinding,
  ) {
    if (binding.connectionRevision && connection.revision !== binding.connectionRevision) return true;
    if (binding.protocol && connection.protocol !== binding.protocol) return true;
    if (binding.upstreamProtocol && connection.upstreamProtocol !== binding.upstreamProtocol) return true;
    if (binding.baseUrl && connection.baseUrl !== binding.baseUrl) return true;
    return Boolean(binding.authMode && connection.authMode !== binding.authMode);
  }

  validateBinding(harness: HarnessId, binding: WorkflowModelBinding): string | null {
    if (binding.source === 'native') return null;
    if (!binding.connectionId || !binding.connectionRevision || !binding.protocol || !binding.baseUrl || !binding.authMode) {
      return '本次计划缺少完整的模型连接版本，请重新启动任务并确认模型来源';
    }
    const connection = this.resolveConnection(binding.connectionId);
    if (!connection) return '模型连接已删除，本次计划已暂停；请重新启动任务并确认模型来源';
    if (this.bindingMismatch(connection, binding)) return new ModelRouteChangedError().message;
    return this.sharedProblem(harness, binding.connectionId, binding.modelId);
  }

  private assertExpectedBinding(
    connection: { revision: string; protocol: AgentModelProtocol; upstreamProtocol: AgentModelProtocol; baseUrl: string; authMode: string },
    expected?: WorkflowModelBinding,
  ) {
    if (!expected || expected.source !== 'creaone') return;
    if (!expected.connectionId || connection.revision !== expected.connectionRevision ||
        connection.protocol !== expected.protocol ||
        (expected.upstreamProtocol && connection.upstreamProtocol !== expected.upstreamProtocol) ||
        connection.baseUrl !== expected.baseUrl ||
        connection.authMode !== expected.authMode) {
      throw new ModelRouteChangedError();
    }
  }

  /**
   * 第六轮 P1-3：按真实共享连接解析模型选择（含手动连接的 transport.connectionId），
   * 供预算计算与原生 Worker 正确读取连接级手动覆盖。连接或供应商缺失时直接抛错。
   */
  resolveSelection(connectionId: string, modelId?: string) {
    const connection = this.resolveConnection(connectionId);
    if (!connection) throw new ApiError(40401, 'Agent 模型连接不存在，请重新选择模型来源');
    let provider;
    try {
      provider = this.store.provider(connection.providerId);
    } catch {
      throw new ApiError(40901, '模型连接关联的供应商已删除，请重新选择模型来源');
    }
    const resolvedModelId = modelId || provider.models[0];
    if (!resolvedModelId || !provider.models.includes(resolvedModelId)) {
      throw new ApiError(40001, '所选模型不在该模型连接已启用的模型列表中');
    }
    return connection.automatic ? { id: resolvedModelId, provider } : {
      id: resolvedModelId,
      provider,
      transport: {
        baseUrl: connection.baseUrl,
        protocol: connection.upstreamProtocol,
        authMode: connection.authMode,
        connectionId: connection.id,
        connectionRevision: connection.revision,
      },
    };
  }

  contextWindow(connectionId: string, modelId: string) {
    try {
      return this.modelLimits.contextWindow(this.resolveSelection(connectionId, modelId));
    } catch {
      return undefined;
    }
  }

  async issue(
    harness: HarnessId, connectionId: string, modelId: string | undefined, expectedBinding?: WorkflowModelBinding,
    onMetric?: (event: ModelMetricEvent) => void,
    options?: { budgetContext?: TaskBudgetContext; budgetLedger?: TaskBudgetLedger; prefixDiagnostics?: PromptCacheDiagnosticsStore },
  ): Promise<SharedModelLease> {
    const now = Date.now();
    for (const [id, lease] of this.leases) {
      if (lease.expiresAt > now) continue;
      this.leases.delete(id);
      this.leaseIds.delete(lease.token);
    }
    const expected = supportedProtocols[harness];
    if (!expected) throw new ApiError(40001, '该 Agent 暂不支持选择 CreaOne 模型连接');
    const versionProblem = this.openCodeVersionProblem(harness);
    if (versionProblem) throw new ApiError(40901, versionProblem);
    const connection = this.resolveConnection(connectionId);
    if (!connection) throw new ApiError(40401, 'Agent 模型连接不存在，请重新选择模型来源');
    this.assertExpectedBinding(connection, expectedBinding);
    if (connection.protocol !== expected) {
      throw new ApiError(40001, `该模型连接不支持 ${harness}，请选择 ${expected} 协议连接`);
    }
    if (!this.canBridge(connection)) {
      throw new ApiError(40001, `当前版本不能把 ${connection.upstreamProtocol} 转换为 ${connection.protocol}`);
    }
    let provider;
    try {
      provider = this.store.provider(connection.providerId);
    } catch {
      throw new ApiError(40901, '模型连接关联的供应商已删除，请重新选择模型来源');
    }
    if (!modelId || !provider.models.includes(modelId)) {
      throw new ApiError(40001, '所选模型不在该模型连接已启用的模型列表中');
    }
    let apiKey = '';
    if (provider.keyCipher) {
      try {
        apiKey = this.host.decrypt(provider.keyCipher);
      } catch {
        throw new ApiError(40901, '无法读取该模型连接保存的 API Key，请在设置中重新保存');
      }
    } else if (!isLoopbackUrl(connection.baseUrl)) {
      throw new ApiError(40001, '远程模型连接没有可用的 API Key');
    }
    const budgetLedger = options?.budgetLedger ?? this.budgetLedger;
    const prefixDiagnostics = options?.prefixDiagnostics ?? this.prefixDiagnostics;
    const relayLease = this.relay.issue({
      connectionId: connection.id, revision: connection.revision, protocol: connection.protocol,
      upstreamProtocol: connection.upstreamProtocol,
      baseUrl: connection.baseUrl, apiKey, authMode: connection.authMode, modelId,
      ...(onMetric ? { onMetric } : {}),
      ...(budgetLedger && options?.budgetContext ? {
        budgetLedger,
        budgetContext: {
          ...options.budgetContext,
          providerId: provider.id,
          providerName: provider.name,
          connectionId: connection.id,
          modelId,
        },
      } : {}),
      ...(prefixDiagnostics ? { prefixDiagnostics } : {}),
    });
    this.leases.set(relayLease.id, relayLease);
    this.leaseIds.set(relayLease.token, relayLease.id);
    const selection = {
      id: modelId,
      provider,
      transport: {
        baseUrl: connection.baseUrl,
        protocol: connection.upstreamProtocol,
        authMode: connection.authMode,
        connectionId: connection.id,
        connectionRevision: connection.revision,
      },
    };
    // 自动派生连接与供应商默认发现使用同一份缓存身份；显式共享连接按自身连接身份隔离。
    const specSelection = connection.automatic ? { id: modelId, provider } : selection;
    const contextWindow = this.modelLimits.contextWindow(specSelection);
    const maxOutputTokens = this.modelLimits.maxOutputTokens(specSelection, connection.protocol);
    return {
      baseUrl: relayLease.baseUrl, token: relayLease.token, protocol: relayLease.protocol,
      modelId: relayLease.modelId, identity: relayLease.identity, expiresAt: relayLease.expiresAt,
      contextWindow, ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    };
  }

  /** 测实际使用的那条转发链路（含协议转换）。客户端本身是否可用不在这次测试范围内，结果里分别标记。 */
  async test(connectionId: string, modelId: string, signal: AbortSignal): Promise<ModelCheckReport> {
    const connection = this.resolveConnection(connectionId);
    if (!connection) throw new ApiError(40401, 'Agent 模型连接不存在');
    const harness = connection.protocol === 'anthropic-messages' ? 'claude-code'
      : connection.protocol === 'openai-responses' ? 'codex'
        : connection.protocol === 'openai-chat-completions' ? 'mimo-code' : undefined;
    if (!harness) throw new ApiError(40001, '仅支持 Anthropic Messages、OpenAI Responses 和 OpenAI Chat Completions 协议连接');
    const lease = await this.issue(harness, connectionId, modelId);
    try {
      const outcome = await checkSharedModel(lease, signal);
      const keyCipher = this.store.provider(connection.providerId).keyCipher;
      return modelCheckReport(maskModelCheckSecret(outcome, keyCipher ? this.host.decrypt(keyCipher) : undefined), {
        kind: 'agent_connection', id: connection.id, protocol: connection.protocol,
        ...(connection.upstreamProtocol !== connection.protocol ? { upstreamProtocol: connection.upstreamProtocol } : {}),
        modelId, endpoint: endpointLabel(connection.baseUrl),
      }, modelCheckClients(compatibleHarnesses(connection.protocol)));
    } finally {
      this.revoke(lease);
    }
  }

  /**
   * 共享连接独立图片理解检测：经本机转发器按实际协议发出合成测试图。
   * 未知协议或不可桥接组合返回 unverified_protocol，不误判支持/不支持。
   * 仅明确判定 supported/unsupported 时才按该连接完整身份持久化。
   */
  async testVision(connectionId: string, modelId: string, signal: AbortSignal): Promise<VisionCheckReport> {
    const connection = this.resolveConnection(connectionId);
    if (!connection) throw new ApiError(40401, 'Agent 模型连接不存在');
    const target = {
      kind: 'agent_connection' as const,
      id: connection.id,
      protocol: connection.protocol,
      ...(connection.upstreamProtocol !== connection.protocol ? { upstreamProtocol: connection.upstreamProtocol } : {}),
      modelId,
      endpoint: endpointLabel(connection.baseUrl),
    };
    const harness = connection.protocol === 'anthropic-messages' ? 'claude-code'
      : connection.protocol === 'openai-responses' ? 'codex'
        : connection.protocol === 'openai-chat-completions' ? 'mimo-code' : undefined;
    if (!harness || !this.canBridge(connection)) {
      return buildVisionCheckReport({
        status: 'unverified_protocol',
        support: 'unknown',
        message: '当前协议暂未验证图片理解能力',
        latencyMs: 0,
      }, target, false);
    }
    const initialProvider = this.store.provider(connection.providerId);
    const initialSecret = initialProvider.keyCipher ? this.host.decrypt(initialProvider.keyCipher) : undefined;
    const initialCredentialDigest = this.credentialDigest(initialProvider);
    const initialSelection = {
      id: modelId,
      provider: initialProvider,
      transport: this.visionTransportForConnection(connection),
    };
    const initialCacheKey = this.modelLimits.visionCacheKeyForSelection?.(initialSelection);

    const lease = await this.issue(harness, connectionId, modelId);
    try {
      const outcome = await checkSharedVision(lease, signal);
      const masked = maskVisionCheckSecret(outcome, initialSecret);

      // 返回后重新核对连接路由、模型列表及凭据指纹；任一变更则丢弃旧结果，绝不写入新配置缓存。
      const latestConnection = this.resolveConnection(connectionId);
      const sameConnection = Boolean(
        latestConnection
        && latestConnection.providerId === connection.providerId
        && latestConnection.revision === connection.revision
        && latestConnection.protocol === connection.protocol
        && latestConnection.upstreamProtocol === connection.upstreamProtocol
        && latestConnection.baseUrl === connection.baseUrl
        && latestConnection.authMode === connection.authMode,
      );
      let latestProvider: ModelProvider | null = null;
      if (latestConnection) {
        try { latestProvider = this.store.provider(latestConnection.providerId); } catch { latestProvider = null; }
      }
      const sameCredential = Boolean(
        latestProvider
        && latestProvider.models.includes(modelId)
        && this.credentialDigest(latestProvider) === initialCredentialDigest,
      );
      const latestSelection = latestConnection && latestProvider ? {
        id: modelId,
        provider: latestProvider,
        transport: this.visionTransportForConnection(latestConnection),
      } : null;
      const latestCacheKey = latestSelection ? this.modelLimits.visionCacheKeyForSelection?.(latestSelection) : null;
      const sameCacheKey = initialCacheKey === undefined || latestCacheKey === initialCacheKey;

      if (!sameConnection || !sameCredential || !sameCacheKey || !latestSelection) {
        return buildVisionCheckReport({
          status: 'unknown',
          support: 'unknown',
          message: '检测期间连接或密钥配置已变更，旧检测结果已丢弃，请重新检测',
          latencyMs: masked.latencyMs,
        }, target, false);
      }

      let persisted = false;
      if (masked.status === 'supported' || masked.status === 'unsupported') {
        this.modelLimits.recordVisionVerification?.(latestSelection, {
          support: masked.status,
          source: 'verified_test',
          detail: masked.message,
        });
        persisted = Boolean(this.modelLimits.recordVisionVerification);
      }
      return buildVisionCheckReport(masked, target, persisted);
    } finally {
      this.revoke(lease);
    }
  }

  revoke(lease: SharedModelLease) {
    const id = this.leaseIds.get(lease.token);
    if (!id) return;
    this.relay.revoke(id);
    this.leases.delete(id);
    this.leaseIds.delete(lease.token);
  }
}
