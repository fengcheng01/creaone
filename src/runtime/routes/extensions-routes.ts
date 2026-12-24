import type { IncomingMessage, ServerResponse } from 'node:http';
import { schemas } from '../../shared/contract.ts';
import type { HostBridge } from '../../shared/contract.ts';
import type { DatabaseWriter } from '../../storage/database-writer.ts';
import type { Store } from '../../storage/db.ts';
import type { McpManager } from '../../tools/mcp-manager.ts';
import { syncTeamBundle } from '../../tools/plugin-loader.ts';
import type { PluginLoader } from '../../tools/plugin-loader.ts';
import { scanSkills } from '../../tools/skill-scanner.ts';
import { maxBodyBytes, readBody, send } from '../http-helpers.ts';
import { ApiError } from '../../shared/errors.ts';
import type { IdeaIntegration } from '../../integrations/idea/integration.ts';

const IDEA_MCP_ID = 'builtin-idea';

export interface ExtensionsRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string | undefined;
  resource: string | undefined;
  id: string | undefined;
  action: string | undefined;
  count: number;
  store: Store;
  writer?: DatabaseWriter;
  host: HostBridge;
  mcp: McpManager;
  idea: IdeaIntegration;
  plugins: PluginLoader;
  maxPluginBodyBytes: number;
  shutdownSignal: AbortSignal;
}

/** 处理 MCP 服务、插件与团队配置包、技能及记忆相关路由。 */
export async function handleExtensionsRoutes(ctx: ExtensionsRouteContext): Promise<boolean> {
  const { req, res, url, method, resource, id, action, count, store, writer, host, mcp, idea, plugins, maxPluginBodyBytes, shutdownSignal } = ctx;

  if (resource === 'mcp') {
    if (count === 1 && method === 'GET') { send(res, mcp.listPublicServers()); mcp.scheduleDiscovery(); return true; }
    if (count === 1 && method === 'POST') {
      const input = await readBody(req, schemas.mcp);
      if (input.id === IDEA_MCP_ID) throw new ApiError(40301, '内置 IDEA 服务请通过专用开关管理');
      idea.assertManualInputAllowed(input);
      const saved = store.saveMcpServer(input, host);
      mcp.configurationChanged(saved.id);
      send(res, mcp.publicServer(saved));
      return true;
    }
    if (count === 2 && id && method === 'PATCH') {
      if (id === IDEA_MCP_ID) throw new ApiError(40301, '内置 IDEA 服务请通过专用开关管理');
      const { enabled } = await readBody(req, schemas.mcpToggle);
      idea.assertManualToggleAllowed(id, enabled);
      const updated = store.toggleMcpServer(id, enabled);
      mcp.configurationChanged(id);
      send(res, mcp.publicServer(updated));
      return true;
    }
    if (count === 2 && id && method === 'DELETE') {
      if (id === IDEA_MCP_ID) throw new ApiError(40301, '内置 IDEA 服务不可删除，可以关闭');
      store.deleteMcpServer(id);
      mcp.configurationChanged(id);
      send(res, { deleted: true });
      return true;
    }
    if (count === 3 && id && action === 'test' && method === 'POST') {
      send(res, await mcp.connectAndListTools(store.mcpServer(id)));
      return true;
    }
  }

  if (resource === 'extensions') {
    if (count === 1 && method === 'GET') { send(res, store.extensions()); return true; }
    if (count === 3 && id === 'plugins' && action === 'install' && method === 'POST') {
      const { base64Data } = await readBody(req, schemas.pluginInstall, maxPluginBodyBytes);
      const installed = await plugins.installPluginFromZip(base64Data);
      await mcp.reconcileExtensions();
      send(res, installed);
      return true;
    }
    if (count === 3 && id === 'plugins' && action === 'reload' && method === 'POST') {
      const loaded = plugins.reload();
      await mcp.reconcileExtensions();
      send(res, loaded);
      return true;
    }
    if (count === 3 && id === 'plugins' && action && method === 'PATCH') {
      const { enabled } = await readBody(req, schemas.plugin);
      const plugin = store.togglePlugin(action, enabled);
      await mcp.reconcileExtensions();
      send(res, plugin);
      return true;
    }
    if (count === 3 && id === 'plugins' && action && method === 'DELETE') {
      const removed = plugins.uninstall(action);
      await mcp.reconcileExtensions();
      send(res, removed);
      return true;
    }
    if (count === 2 && id === 'team-bundle' && method === 'GET') { send(res, store.teamBundleConfig()); return true; }
    if (count === 3 && id === 'team-bundle' && action === 'sync' && method === 'POST') {
      const input = await readBody(req, schemas.teamBundleSync, 2 * maxBodyBytes);
      const result = await syncTeamBundle(store, host, input, shutdownSignal);
      await mcp.reconcileExtensions();
      send(res, result);
      return true;
    }
    if (count === 2 && id === 'skills' && method === 'POST') {
      const input = await readBody(req, schemas.skill);
      send(res, writer ? await writer.run({ type: 'saveSkill', input }) : store.saveSkill(input));
      return true;
    }
    if (count === 3 && id === 'skills' && action === 'scan' && method === 'POST') {
      const { workspaceId } = await readBody(req, schemas.skillScan);
      const workspaces = workspaceId ? [store.workspace(workspaceId)] : store.workspaces();
      const roots = workspaces.flatMap(workspace => workspace.rootPath ? [workspace.rootPath] : []);
      const discovered = await scanSkills(roots, shutdownSignal);
      shutdownSignal.throwIfAborted();
      send(res, store.upsertDiscoveredSkills(discovered));
      return true;
    }
    if (count === 3 && id === 'skills' && action && method === 'PATCH') {
      const { enabled, scene, always } = await readBody(req, schemas.skillUpdate);
      send(res, writer
        ? await writer.run({ type: 'setSkillEnabled', id: action, enabled, scene, always })
        : store.setSkillEnabled(action, enabled, scene, always));
      return true;
    }
  }

  if (resource === 'memories') {
    if (count === 1 && method === 'GET') { send(res, store.memories(url.searchParams.get('workspaceId') || undefined)); return true; }
    if (count === 1 && method === 'POST') {
      const input = await readBody(req, schemas.memory);
      send(res, writer ? await writer.run({ type: 'createMemory', input }) : store.createMemory(input));
      return true;
    }
    if (count === 2 && id && method === 'PATCH') {
      const input = await readBody(req, schemas.memoryPatch);
      send(res, writer ? await writer.run({ type: 'updateMemory', id, input }) : store.updateMemory(id, input));
      return true;
    }
    if (count === 2 && id && method === 'DELETE') {
      if (writer) await writer.run({ type: 'deleteMemory', id });
      else store.deleteMemory(id);
      send(res, { deleted: true });
      return true;
    }
  }

  return false;
}
