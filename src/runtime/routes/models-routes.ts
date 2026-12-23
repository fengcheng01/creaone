import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  agentModelConnectionSchema, agentModelConnectionTestSchema, schemas, setModelContextWindowSchema,
} from '../../shared/contract.ts';
import type { HostBridge, ModelContextWindowItem } from '../../shared/contract.ts';
import type { Store } from '../../storage/db.ts';
import { readBody, send } from '../http-helpers.ts';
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

/** 处理模型供应商、共享模型连接与 Magpie 同步相关路由。 */
export async function handleModelsRoutes(ctx: ModelsRouteContext): Promise<boolean> {
  const { req, res, url, method, resource, id, action, count, store, host, models, sharedModels, magpie, shutdownSignal } = ctx;

  if (resource === 'models') {
    if (count === 1 && method === 'GET') { send(res, store.providers().map(publicProvider)); return true; }
    if (count === 1 && method === 'POST') { send(res, publicProvider(store.saveProvider(await readBody(req, schemas.provider), host))); return true; }
    if (count === 2 && id === 'discover' && method === 'POST') {
      send(res, await models.discover(await readBody(req, schemas.modelDiscover), shutdownSignal));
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
    if (count === 3 && id && action === 'reasoning' && method === 'PUT') {
      const { modelId, levels } = await readBody(req, schemas.modelReasoning);
      send(res, publicProvider(store.setProviderReasoning(id, modelId, levels)));
      return true;
    }
    if (count === 3 && id && action === 'test' && method === 'POST') {
      const { modelId } = await readBody(req, schemas.modelTest);
      send(res, await models.test(id, modelId, shutdownSignal));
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
  }

  if (resource === 'magpie' && count === 2) {
    if (id === 'status' && method === 'GET') {
      send(res, await magpie.status(url.searchParams.get('refresh') === '1'));
      return true;
    }
    if (id === 'sync' && method === 'POST') {
      send(res, syncToStore(store, host, await readBody(req, schemas.magpieSync)));
      return true;
    }
  }

  return false;
}
