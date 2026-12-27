import { NATIVE_HARNESS, VERSION } from '../../shared/contract.ts';
import type { HarnessInfo, UpdateHarnessConfigInput } from '../../shared/contract.ts';
import type { Store } from '../../storage/db.ts';
import type { AgentLoop, NativeTurnOptions } from '../agent-loop.ts';
import type { Models } from '../models.ts';
import { modelOptions } from './registry.ts';
import { externalCapabilities } from './types.ts';
import type { HarnessAdapter, HarnessTurnCallbacks, HarnessTurnRequest } from './types.ts';

export class NativeAdapter implements HarnessAdapter {
  readonly id = NATIVE_HARNESS;
  readonly name = 'CreaOne 内置';
  readonly capabilities = {
    ...externalCapabilities, canInjectMcp: true, supportsOfficeAndBrowser: true, supportsSteering: true,
    enforcedReadOnly: true,
  };
  readonly loop: AgentLoop;
  private readonly store: Store;
  private readonly models: Models;

  constructor(loop: AgentLoop, store: Store, models: Models) {
    this.loop = loop;
    this.store = store;
    this.models = models;
  }

  select(providerId?: string, modelId?: string) {
    return this.models.select(providerId, modelId);
  }

  contextWindow(modelId?: string, providerId?: string) {
    try {
      return this.models.contextWindow(this.models.select(providerId, modelId));
    } catch {
      return undefined;
    }
  }

  async probe(config: UpdateHarnessConfigInput): Promise<HarnessInfo> {
    const providers = this.store.providers();
    const defaultModel = config.defaultModel || (providers.length ? this.select().id : '');
    const models = providers.flatMap(provider => provider.models.map(id => ({
      id, label: id, contextWindow: this.models.contextWindow({ id, provider }),
    })));
    return {
      id: this.id, name: this.name, capabilities: this.capabilities, available: true, authenticated: providers.length > 0,
      version: VERSION, executablePath: null, configuredPath: config.executablePath ?? '', defaultModel,
      reason: providers.length ? null : '请先配置内置引擎的模型供应商',
      models: modelOptions(models, defaultModel), checkedAt: new Date().toISOString(),
    };
  }

  run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks, options?: NativeTurnOptions) {
    if ((request.depth ?? 0) > 0) return this.loop.runWorker(request, callbacks);
    const sessionId = request.sessionId;
    let delivered = false;
    this.loop.start(sessionId, request.input, {
      ...options, turnId: request.turnId, handoffPrefix: request.handoffPrefix, permissionCap: request.permissionCap,
      botId: request.botId, cwd: request.frozenRoot, replyTo: request.replyTo, replyContext: request.replyContext,
      systemAppend: request.systemAppend,
      onDelivered: () => {
        if (delivered) return;
        delivered = true;
        callbacks.delivered?.();
      },
    });
    return this.loop.waitForTurn(sessionId).then(() => {
      if (delivered) callbacks.bind(sessionId);
    });
  }
}
