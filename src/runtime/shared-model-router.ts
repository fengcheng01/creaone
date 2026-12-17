import type {
  AgentModelProtocol, HarnessId, HostBridge, PublicAgentModelConnection,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import { resolveContextWindow as resolveContextWindowResolution } from '../shared/context-window.ts';
import { isLoopbackUrl } from '../shared/contract.ts';
import type { Store } from '../storage/db.ts';
import type { LocalModelRelay, RelayLease } from './local-model-relay.ts';
import { probeSharedModel } from './shared-model-probe.ts';

const supportedProtocols: Partial<Record<HarnessId, AgentModelProtocol>> = {
  'claude-code': 'anthropic-messages',
  codex: 'openai-responses',
};

export interface SharedModelLease {
  baseUrl: string;
  token: string;
  protocol: AgentModelProtocol;
  modelId: string;
  identity: string;
  expiresAt: number;
}

/** 宿主侧唯一的 CreaOne 模型解析入口；密钥只在这里解密并交给回环转发器。 */
export class SharedModelRouter {
  private readonly store: Store;
  private readonly host: HostBridge;
  private readonly relay: LocalModelRelay;
  private readonly leases = new Map<string, RelayLease>();
  private readonly leaseIds = new Map<string, string>();

  constructor(store: Store, host: HostBridge, relay: LocalModelRelay) {
    this.store = store;
    this.host = host;
    this.relay = relay;
  }

  publicConnections(): PublicAgentModelConnection[] {
    return this.store.agentModelConnections().flatMap(connection => {
      try {
        const provider = this.store.provider(connection.providerId);
        return [{
          ...connection,
          providerName: provider.name,
          models: [...provider.models],
          hasApiKey: Boolean(provider.keyCipher),
          supportedHarnesses: Object.entries(supportedProtocols)
            .filter(([, protocol]) => protocol === connection.protocol)
            .map(([harness]) => harness as HarnessId),
        }];
      } catch {
        return [];
      }
    });
  }

  routeIdentity(connectionId: string, modelId: string) {
    const connection = this.store.agentModelConnection(connectionId);
    if (!connection) return undefined;
    return JSON.stringify([connection.id, connection.revision, connection.protocol, connection.baseUrl.replace(/\/+$/u, ''), modelId]);
  }

  canUse(harness: HarnessId, connectionId: string, modelId: string) {
    const expected = supportedProtocols[harness];
    const connection = this.store.agentModelConnection(connectionId);
    if (!expected || !connection || connection.protocol !== expected) return false;
    try {
      const provider = this.store.provider(connection.providerId);
      return provider.models.includes(modelId) &&
        (Boolean(provider.keyCipher) || isLoopbackUrl(connection.baseUrl));
    } catch {
      return false;
    }
  }

  contextWindow(connectionId: string, modelId: string) {
    const connection = this.store.agentModelConnection(connectionId);
    if (!connection) return undefined;
    const provider = this.store.provider(connection.providerId);
    const overrides = this.store.modelContextOverrides()[provider.id] ?? {};
    const key = provider.apiType + ':' + provider.baseUrl.replace(/\/+$/u, '');
    return resolveContextWindowResolution({
      modelId, userOverride: overrides[modelId], providerDefault: overrides['*'],
      discovered: this.store.discoveredContextWindows()[key]?.windows[modelId],
    }).tokens;
  }

  async issue(harness: HarnessId, connectionId: string, modelId: string | undefined): Promise<SharedModelLease> {
    const now = Date.now();
    for (const [id, lease] of this.leases) {
      if (lease.expiresAt > now) continue;
      this.leases.delete(id);
      this.leaseIds.delete(lease.token);
    }
    const expected = supportedProtocols[harness];
    if (!expected) throw new ApiError(40001, '该 Agent 暂不支持选择 CreaOne 模型连接');
    const connection = this.store.agentModelConnection(connectionId);
    if (!connection) throw new ApiError(40401, 'Agent 模型连接不存在，请重新选择模型来源');
    if (connection.protocol !== expected) {
      throw new ApiError(40001, `该模型连接不支持 ${harness}，请选择 ${expected} 协议连接`);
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
    const relayLease = this.relay.issue({
      connectionId: connection.id, revision: connection.revision, protocol: connection.protocol,
      baseUrl: connection.baseUrl, apiKey, authMode: connection.authMode, modelId,
    });
    this.leases.set(relayLease.id, relayLease);
    this.leaseIds.set(relayLease.token, relayLease.id);
    return {
      baseUrl: relayLease.baseUrl, token: relayLease.token, protocol: relayLease.protocol,
      modelId: relayLease.modelId, identity: relayLease.identity, expiresAt: relayLease.expiresAt,
    };
  }

  async test(connectionId: string, modelId: string, signal: AbortSignal) {
    const connection = this.store.agentModelConnection(connectionId);
    if (!connection) throw new ApiError(40401, 'Agent 模型连接不存在');
    const harness = connection.protocol === 'anthropic-messages' ? 'claude-code'
      : connection.protocol === 'openai-responses' ? 'codex' : undefined;
    if (!harness) throw new ApiError(40001, '首版只支持 Claude Code 和 Codex 使用的协议连接');
    const lease = await this.issue(harness, connectionId, modelId);
    try {
      return await probeSharedModel(lease, signal);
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
