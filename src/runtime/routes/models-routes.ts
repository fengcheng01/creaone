import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  agentModelConnectionSchema, agentModelConnectionTestSchema, applyModelSyncSchema, schemas, setModelContextWindowSchema,
  updateModelPricingSchema, updateModelSpecSchema, utilityModelTargetSchema,
} from '../../shared/contract.ts';
import type {
  HostBridge, ModelContextWindowItem, UtilityModelCandidate, UtilityModelState, UtilityModelTarget,
} from '../../shared/contract.ts';
import type { Store } from '../../storage/db.ts';
import { readBody, send } from '../http-helpers.ts';
import { ApiError } from '../../shared/errors.ts';
import { syncToStore } from '../magpie.ts';
import type { MagpieStatusMonitor } from '../magpie.ts';
import { publicProvider } from '../models.ts';
import type { Models } from '../models.ts';
import type { SharedModelRouter } from '../shared-model-router.ts';

export interface ModelsRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  action: string | undefined;
  count: number;
  store: Store;
  host: HostBridge;
  models: Models;
  sharedModels: SharedModelRouter;
  magpie: MagpieStatusMonitor;
  shutdownSignal: AbortSignal;
  syncContextWindowSessions: (item: ModelContextWindowItem) => void;
}

function utilityModelState(ctx: ModelsRouteContext): UtilityModelState {
  const { models, sharedModels } = ctx;
  const resolved = models.resolveUtility();
  const candidates: UtilityModelCandidate[] = models.listDirectUtilityCandidates();
  const selectedUtility = resolved.target;
  for (const connection of sharedModels.publicConnections()) {
    if (connection.automatic) continue;
    const hiddenSet = new Set(connection.hiddenModels ?? []);
    for (const modelId of connection.models) {
      const isCurrent = Boolean(selectedUtility && selectedUtility.connectionId === connection.id && selectedUtility.modelId === modelId);
      if (!isCurrent && hiddenSet.has(modelId)) continue;
      const direct = sharedModels.resolveDirectProvider(connection.id, modelId);
      if (!direct) continue;
      const selection = { id: direct.modelId, provider: direct.provider, transport: direct.transport };
      candidates.push({
        target: {
          providerId: connection.providerId,
          modelId,
          connectionId: connection.id,
        },
        providerName: connection.providerName,
        connectionName: connection.name,
        kind: 'shared',
        context: models.resolveContextWindow(selection),
        vision: models.resolveVisionSupport(selection),
      });
    }
  }
  return {
    selection: resolved.target,
    availability: resolved.availability,
    detail: resolved.detail,
    ...(resolved.providerName ? { providerName: resolved.providerName } : {}),
    ...(resolved.target ? { modelId: resolved.target.modelId } : {}),
    candidates,
  };
}

function assertUtilityTarget(ctx: ModelsRouteContext, target: UtilityModelTarget) {
  const resolved = ctx.models.resolveUtilityTarget(target);
  if (!resolved.selection) throw new ApiError(40001, resolved.detail);
  return resolved.selection;
}

/** 处理模型供应商、共享模型连接与 Magpie 同步相关路由。 */
export async function handleModelsRoutes(ctx: ModelsRouteContext): Promise<boolean> {
  const { req, res, url, method, resource, id, action, count, store, host, models, sharedModels, magpie, shutdownSignal } = ctx;

  const withHidden = (provider: import('../../shared/contract.ts').ModelProvider) => {
    const states = store.modelLifecycleStates?.(provider.id) ?? {};
    const hidden = Object.entries(states).filter(([, st]) => st.hidden).map(([m]) => m);
    return publicProvider(provider, hidden);
  };

  if (resource === 'models') {
    if (count === 1 && method === 'GET') { send(res, store.providers().map(withHidden)); return true; }
    if (count === 1 && method === 'POST') {
      const saved = store.saveProvider(await readBody(req, schemas.provider), host);
      models.adoptPendingDiscovery(saved.id);
      send(res, withHidden(saved));
      return true;
    }
    if (count === 2 && id === 'utility' && method === 'GET') {
      send(res, utilityModelState(ctx));
      return true;
    }
    if (count === 2 && id === 'utility' && method === 'PUT') {
      const target = await readBody(req, utilityModelTargetSchema);
      assertUtilityTarget(ctx, target);
      store.saveUtilityModelSelection(target);
      send(res, utilityModelState(ctx));
      return true;
    }
    if (count === 2 && id === 'utility' && method === 'DELETE') {
      store.saveUtilityModelSelection(null);
      send(res, utilityModelState(ctx));
      return true;
    }
    if (count === 3 && id === 'utility' && action === 'test' && method === 'POST') {
      const target = await readBody(req, utilityModelTargetSchema);
      if (target.connectionId) {
        send(res, await sharedModels.test(target.connectionId, target.modelId, shutdownSignal));
      } else {
        send(res, await models.test(target.providerId, target.modelId, shutdownSignal));
      }
      return true;
    }
    if (count === 3 && id === 'utility' && action === 'test-vision' && method === 'POST') {
      const target = await readBody(req, utilityModelTargetSchema);
      send(res, await models.testUtilityVision(target, shutdownSignal));
      return true;
    }
    if (count === 2 && id === 'discover' && method === 'POST') {
      send(res, await models.discover(await readBody(req, schemas.modelDiscover), shutdownSignal));
      return true;
    }
    if (count === 2 && id === 'specs' && method === 'GET') {
      send(res, models.listUnifiedModelSpecs());
      return true;
    }
    if (count === 3 && id === 'catalog' && action === 'status' && method === 'GET') {
      send(res, models.catalogStatus());
      return true;
    }
    if (count === 3 && id === 'catalog' && action === 'refresh' && method === 'POST') {
      send(res, await models.refreshCatalog(true, shutdownSignal));
      return true;
    }
    if (count === 2 && id === 'context-windows' && method === 'GET') {
      send(res, models.listContextWindows());
      return true;
    }
    if (count === 2 && id === 'context-windows' && method === 'PUT') {
      const { providerId, modelId, tokens } = await readBody(req, setModelContextWindowSchema);
      const item = models.setContextWindowOverride(providerId, modelId, tokens);
      ctx.syncContextWindowSessions(item);
      send(res, item);
      return true;
    }
    if (count === 2 && id && method === 'DELETE') {
      store.deleteProvider(id);
      send(res, { deleted: true });
      return true;
    }
    if (count === 3 && id && action === 'spec' && method === 'PUT') {
      const input = await readBody(req, updateModelSpecSchema);
      const item = models.updateModelSpec(id, input);
      ctx.syncContextWindowSessions({
        providerId: id,
        modelId: input.modelId,
        ...item.capabilities.contextResolution,
        vision: item.capabilities.vision,
      });
      send(res, item);
      return true;
    }
    if (count === 3 && id && action === 'pricing' && method === 'PUT') {
      const input = await readBody(req, updateModelPricingSchema);
      send(res, models.updateModelPricing(id, input));
      return true;
    }
    if (count === 3 && id && action === 'sync-preview' && method === 'POST') {
      send(res, await models.previewProviderSync(id, shutdownSignal));
      return true;
    }
    if (count === 3 && id && action === 'sync-apply' && method === 'POST') {
      const input = await readBody(req, applyModelSyncSchema);
      send(res, models.applyProviderSync(id, input));
      return true;
    }
    if (count === 3 && id && action === 'reasoning' && method === 'PUT') {
      const { modelId, levels } = await readBody(req, schemas.modelReasoning);
      send(res, withHidden(store.setProviderReasoning(id, modelId, levels)));
      return true;
    }
    if (count === 3 && id && action === 'test' && method === 'POST') {
      const { modelId } = await readBody(req, schemas.modelTest);
      send(res, await models.test(id, modelId, shutdownSignal));
      return true;
    }
    if (count === 3 && id && action === 'test-vision' && method === 'POST') {
      const { modelId } = await readBody(req, schemas.modelTest);
      send(res, await models.testVision(id, modelId, shutdownSignal));
      return true;
    }
  }

  if (resource === 'agent-model-connections') {
    if (count === 1 && method === 'GET') { send(res, sharedModels.publicConnections()); return true; }
    if (count === 1 && method === 'POST') {
      const input = await readBody(req, agentModelConnectionSchema);
      store.provider(input.providerId);
      const saved = store.saveAgentModelConnection(input);
      send(res, sharedModels.publicConnections().find(connection => connection.id === saved.id));
      return true;
    }
    if (count === 2 && id && method === 'PUT') {
      const input = await readBody(req, agentModelConnectionSchema);
      store.provider(input.providerId);
      const saved = store.saveAgentModelConnection(input, id);
      send(res, sharedModels.publicConnections().find(connection => connection.id === saved.id));
      return true;
    }
    if (count === 2 && id && method === 'DELETE') {
      store.deleteAgentModelConnection(id);
      send(res, { deleted: true });
      return true;
    }
    if (count === 3 && id && action === 'test' && method === 'POST') {
      const { modelId } = await readBody(req, agentModelConnectionTestSchema);
      send(res, await sharedModels.test(id, modelId, shutdownSignal));
      return true;
    }
    if (count === 3 && id && action === 'test-vision' && method === 'POST') {
      const { modelId } = await readBody(req, agentModelConnectionTestSchema);
      send(res, await sharedModels.testVision(id, modelId, shutdownSignal));
      return true;
    }
    if (count === 3 && id && action === 'discover' && method === 'POST') {
      const updated = await sharedModels.refreshConnectionSpecs(id, shutdownSignal);
      send(res, { updated });
      return true;
    }
  }

  if (resource === 'magpie' && count === 2) {
    if (id === 'status' && method === 'GET') {
      send(res, await magpie.status(url.searchParams.get('refresh') === '1'));
      return true;
    }
    if (id === 'sync' && method === 'POST') {
      const saved = syncToStore(store, host, await readBody(req, schemas.magpieSync));
      models.adoptPendingDiscovery(saved.id);
      send(res, saved);
      return true;
    }
  }

  return false;
}
