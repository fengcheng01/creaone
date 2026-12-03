import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { dataHome } from '../platform/paths.ts';
import {
  agentConfigPatchSchema, browserActSchema, browserObserveSchema, browserOpenSchema, browserResolveSchema, browserVisibilitySchema,
  checkWorkspaceProjectActionsSchema, emptyBodySchema, saveWorkspaceProjectActionsSchema, sceneCreateSchema, sceneUpdateSchema, schemas,
  updateCheckSchema, updatePatchSchema, VERSION, zipBytesLimit,
} from '../shared/contract.ts';
import type { HostBridge, RuntimeConfig } from '../shared/contract.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import { Store } from '../storage/db.ts';
import { Snapshots } from '../storage/snapshots.ts';
import { McpManager } from '../tools/mcp-manager.ts';
import { exportExcelToWorkspace, exportWordToWorkspace } from '../tools/office-tools.ts';
import { PluginLoader, syncTeamBundle } from '../tools/plugin-loader.ts';
import {
  checkProjectActionsEnvironment, detectHostJavaAndMaven, projectActionPresets, validateProjectActionModule,
} from '../tools/project-actions.ts';
import type { ProjectActionExecutor } from '../tools/project-actions.ts';
import { scanSkills } from '../tools/skill-scanner.ts';
import { AgentLoop } from './agent-loop.ts';
import { BrowserManager } from './browser-manager.ts';
import { EventStreams } from './event-stream.ts';
import { magpieStatus, syncToStore } from './magpie.ts';
import { Models, publicProvider } from './models.ts';
import { checkUpdate } from './updater.ts';

const prefix = '/api/v1';
const maxBodyBytes = 4 * 1024 * 1024;
const maxPluginBodyBytes = Math.ceil(zipBytesLimit / 3) * 4 + 8192;
const badRequest = () => new ApiError(40001, '请求参数不符合接口要求');

interface RuntimeOptions {
  host: HostBridge;
  home?: string;
  port?: number;
  appPath?: string;
  version?: string;
  projectActionExecutor?: ProjectActionExecutor;
}

export interface Runtime {
  config: RuntimeConfig;
  close(): Promise<void>;
}

function send(res: ServerResponse, data: unknown, error?: ApiError) {
  if (res.destroyed) return;
  res.writeHead(error?.status ?? 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ code: error?.code ?? 0, message: error?.message ?? 'ok', data: data ?? null }));
}

async function readBody<T extends z.ZodType>(req: IncomingMessage, schema: T, limit = maxBodyBytes): Promise<z.output<T>> {
  let total = 0;
  const chunks: Buffer[] = [];
  // 超限时排空并丢弃剩余字节，保留返回结构化错误的连接。
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total <= limit) chunks.push(chunk);
  }
  if (total > limit) throw new ApiError(40001, '请求体过大');
  let body: unknown = {};
  if (total) {
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw badRequest();
    }
  }
  const result = schema.safeParse(body);
  if (!result.success) throw badRequest();
  return result.data;
}

function allowOrigin(origin: string) {
  if (origin === 'null') return true;
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.origin === origin;
  } catch {
    return false;
  }
}

function validToken(token: string, supplied: string | null | undefined) {
  if (!supplied || token.length !== supplied.length) return false;
  const expected = Buffer.from(token);
  const actual = Buffer.from(supplied);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** 启动仅绑定回环地址的运行时，并在关闭前中止模型、工具和 SSE。 */
export async function startRuntime({
  host, home = dataHome(), port = 0, appPath = process.cwd(), version = VERSION, projectActionExecutor,
}: RuntimeOptions): Promise<Runtime> {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  home = realpathSync.native(home);
  const store = new Store(home);
  const streams = new EventStreams();
  const snapshots = new Snapshots(store, home);
  const models = new Models(store, host);
  const plugins = new PluginLoader(store, host, home, appPath);
  let mcp: McpManager;
  try {
    plugins.reload();
    mcp = new McpManager(store, host);
  } catch (error) {
    store.close();
    throw error;
  }
  const browser = new BrowserManager(store, streams.publish, host.browser);
  const agent = new AgentLoop(store, snapshots, models, streams.publish, mcp, browser, projectActionExecutor);
  const shutdown = new AbortController();
  const token = randomBytes(32).toString('base64url');
  const started = Date.now();

  async function forgetSession(id: string) {
    agent.forget(id);
    streams.forget(id);
    await browser.closeSession(id);
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method;
    const origin = req.headers.origin;
    if (origin) {
      if (!allowOrigin(origin)) throw new ApiError(40301, '不允许该请求来源');
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    if (!url.pathname.startsWith(prefix + '/')) throw new ApiError(40401, '接口不存在');
    let parts: string[];
    try {
      parts = url.pathname.slice(prefix.length + 1).split('/').map(part => decodeURIComponent(part));
    } catch {
      throw badRequest();
    }
    const [resource, id, action, nested, operation] = parts;
    const count = parts.length;
    const healthy = method === 'GET' && resource === 'health' && count === 1;
    const streaming = method === 'GET' && resource === 'sessions' && count === 3 && action === 'stream';
    if (method === 'OPTIONS' && origin && req.headers['access-control-request-method']) {
      if (req.headers['access-control-request-private-network'] === 'true') {
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Last-Event-ID', 'Access-Control-Max-Age': '600' });
      res.end();
      return;
    }
    const auth = /^Bearer (\S+)$/iu.exec(req.headers.authorization ?? '')?.[1];
    if (!healthy && !validToken(token, auth) && !(streaming && validToken(token, url.searchParams.get('token')))) {
      throw new ApiError(40100, '运行时令牌无效');
    }
    if (healthy) return send(res, { status: 'ok', version, uptimeSec: Math.floor((Date.now() - started) / 1000) });
    if (shutdown.signal.aborted) throw new ApiError(50001, '运行时正在关闭');

    if (resource === 'workspaces') {
      if (count === 1 && method === 'GET') return send(res, store.workspaces());
      if (count === 1 && method === 'POST') return send(res, store.createWorkspace(await readBody(req, schemas.workspace)));
      if (id && action === 'project-actions') {
        if (count === 3 && (method === 'GET' || method === 'PATCH')) {
          const { kind, rootPath } = store.workspace(id);
          if (method === 'PATCH') {
            if (kind !== 'coding' || !rootPath) throw new ApiError(40001, '仅编码工作空间支持项目验证配置');
            const input = await readBody(req, saveWorkspaceProjectActionsSchema);
            validateProjectActionModule(rootPath, input.modulePath ?? '');
            store.saveWorkspaceProjectActions(id, input);
          }
          const config = store.getWorkspaceProjectActions(id);
          const detected = await detectHostJavaAndMaven(rootPath, shutdown.signal, projectActionExecutor);
          return send(res, { config, presets: projectActionPresets(config, rootPath), detected });
        }
        if (count === 4 && nested === 'check' && method === 'POST') {
          const { rootPath } = store.workspace(id);
          const input = await readBody(req, checkWorkspaceProjectActionsSchema);
          const config = store.getWorkspaceProjectActions(id);
          return send(res, await checkProjectActionsEnvironment(rootPath, { ...config, ...input }, shutdown.signal, projectActionExecutor));
        }
      }
      if (count === 2 && method === 'DELETE' && id) {
        const sessions = store.sessions(id);
        if (sessions.some(session => agent.isActive(session.id))) throw new ApiError(40301, '请先停止该工作空间中的任务');
        store.deleteWorkspace(id);
        await Promise.all(sessions.map(session => forgetSession(session.id)));
        return send(res, { deleted: true });
      }
    }

    if (resource === 'sessions') {
      if (count === 1 && method === 'GET') {
        const query = url.searchParams.get('q') ?? '';
        if (query.length > 512) throw badRequest();
        return send(res, store.sessions(url.searchParams.get('workspaceId') || undefined, query));
      }
      if (count === 1 && method === 'POST') return send(res, store.createSession(await readBody(req, schemas.session)));
      if (count === 2 && method === 'PATCH' && id) return send(res, store.updateSession(id, await readBody(req, schemas.sessionUpdate)));
      if (count === 2 && method === 'DELETE' && id) {
        if (agent.isActive(id)) throw new ApiError(40301, '请先停止该会话中的任务');
        store.deleteSession(id);
        await forgetSession(id);
        return send(res, { deleted: true });
      }
      if (count === 3 && id) {
        if (method === 'GET' && action === 'browser') return send(res, browser.get(id));
        if (method === 'GET' && action === 'events') return send(res, store.events(id));
        if (method === 'GET' && action === 'snapshots') return send(res, snapshots.list(id));
        if (streaming) {
          store.session(id);
          const last = req.headers['last-event-id'];
          return streams.connect(id, res, typeof last === 'string' ? last : undefined, agent.activeTurnId(id));
        }
        if (method === 'POST' && action === 'messages') return send(res, agent.start(id, await readBody(req, schemas.message)));
        if (method === 'POST' && action === 'compact') return send(res, await agent.compactSession(id, await readBody(req, schemas.compact)));
        if (method === 'POST' && action === 'abort') {
          store.session(id);
          return send(res, { aborted: agent.abort(id) });
        }
      }
      if (id && action === 'browser' && method === 'POST') {
        if (count === 4 && nested === 'open') {
          const { url, mode } = await readBody(req, browserOpenSchema);
          return send(res, await browser.open(id, url, mode));
        }
        if (count === 4 && nested === 'observe') {
          const { mode } = await readBody(req, browserObserveSchema);
          return send(res, await browser.observe(id, mode));
        }
        if (count === 4 && nested === 'act') return send(res, await browser.act(id, await readBody(req, browserActSchema)));
        if (count === 4 && nested === 'visibility') {
          const { visible } = await readBody(req, browserVisibilitySchema);
          return send(res, await browser.setVisibility(id, visible));
        }
        if (count === 5 && nested === 'handoff' && operation === 'resolve') {
          const { action } = await readBody(req, browserResolveSchema);
          return send(res, await browser.resolve(id, action));
        }
      }
      if (count === 4 && id && action === 'export' && method === 'POST' && (nested === 'excel' || nested === 'word')) {
        const session = store.session(id);
        const root = store.workspace(session.workspaceId).rootPath;
        const turnId = randomUUID();
        const context = {
          sessionId: id, turnId, snapshots, signal: shutdown.signal, beforeSave: () => { store.session(id); },
          onSnapshot: (snapshot: Parameters<AgentLoop['recordSnapshot']>[2]) => agent.recordSnapshot(id, turnId, snapshot),
        };
        const result = nested === 'excel'
          ? await exportExcelToWorkspace(root, await readBody(req, schemas.exportExcel), context)
          : await exportWordToWorkspace(root, await readBody(req, schemas.exportWord), context);
        return send(res, result);
      }
      if (count === 5 && id && action === 'turns' && nested && operation === 'revert' && method === 'POST') {
        const { force } = await readBody(req, schemas.revert);
        return send(res, snapshots.revertTurn(id, nested, force === true));
      }
    }

    if (resource === 'scenes') {
      if (count === 1 && method === 'GET') return send(res, store.scenes());
      if (count === 1 && method === 'POST') return send(res, store.createScene(await readBody(req, sceneCreateSchema)));
      if (count === 2 && method === 'PATCH' && id) return send(res, store.updateScene(id, await readBody(req, sceneUpdateSchema)));
      if (count === 2 && method === 'DELETE' && id) {
        store.deleteScene(id);
        return send(res, { deleted: true });
      }
    }
    if (resource === 'app' && count === 3 && id === 'agent' && action === 'config') {
      if (method === 'GET') return send(res, store.agentConfig());
      if (method === 'PATCH') return send(res, store.patchAgentConfig(await readBody(req, agentConfigPatchSchema)));
    }
    if (resource === 'browser' && count === 3 && id === 'work' && action === 'clear' && method === 'POST') {
      await readBody(req, emptyBodySchema);
      return send(res, await browser.clearWorkStorage());
    }
    if (resource === 'app' && count === 3 && id === 'update') {
      if (action === 'config' && method === 'GET') return send(res, store.updateConfig());
      if (action === 'config' && method === 'PATCH') return send(res, store.patchUpdateConfig(await readBody(req, updatePatchSchema)));
      if (action === 'check' && method === 'POST') {
        const { feedUrl } = await readBody(req, updateCheckSchema);
        const url = feedUrl ?? process.env.CREAONE_UPDATE_FEED_URL ?? store.updateConfig().feedUrl;
        return send(res, await checkUpdate(url, version, shutdown.signal));
      }
    }

    if (resource === 'approvals' && count === 3 && id && action === 'resolve' && method === 'POST') {
      const { decision, reason } = await readBody(req, schemas.approval);
      return send(res, agent.gate.resolve(id, decision, reason));
    }

    if (resource === 'snapshots' && count === 3 && id && action === 'revert' && method === 'POST') {
      const { force } = await readBody(req, schemas.revert);
      return send(res, snapshots.revert(id, force === true));
    }

    if (resource === 'models') {
      if (count === 1 && method === 'GET') return send(res, store.providers().map(publicProvider));
      if (count === 1 && method === 'POST') return send(res, publicProvider(store.saveProvider(await readBody(req, schemas.provider), host)));
      if (count === 2 && id === 'discover' && method === 'POST') {
        return send(res, await models.discover(await readBody(req, schemas.modelDiscover), shutdown.signal));
      }
      if (count === 2 && id && method === 'DELETE') {
        store.deleteProvider(id);
        return send(res, { deleted: true });
      }
      if (count === 3 && id && action === 'test' && method === 'POST') {
        const { modelId } = await readBody(req, schemas.modelTest);
        return send(res, await models.test(id, modelId, shutdown.signal));
      }
    }

    if (resource === 'magpie' && count === 2) {
      if (id === 'status' && method === 'GET') return send(res, await magpieStatus(models, shutdown.signal));
      if (id === 'sync' && method === 'POST') return send(res, syncToStore(store, host, await readBody(req, schemas.magpieSync)));
    }

    if (resource === 'mcp') {
      if (count === 1 && method === 'GET') return send(res, store.mcpServers().map(server => mcp.publicServer(server)));
      if (count === 1 && method === 'POST') {
        const saved = store.saveMcpServer(await readBody(req, schemas.mcp), host);
        await mcp.disconnect(saved.id);
        return send(res, mcp.publicServer(saved));
      }
      if (count === 2 && id && method === 'PATCH') {
        const { enabled } = await readBody(req, schemas.mcpToggle);
        const updated = store.toggleMcpServer(id, enabled);
        await mcp.disconnect(id);
        return send(res, mcp.publicServer(updated));
      }
      if (count === 2 && id && method === 'DELETE') {
        store.deleteMcpServer(id);
        await mcp.disconnect(id);
        return send(res, { deleted: true });
      }
      if (count === 3 && id && action === 'test' && method === 'POST') {
        return send(res, await mcp.connectAndListTools(store.mcpServer(id)));
      }
    }

    if (resource === 'extensions') {
      if (count === 1 && method === 'GET') return send(res, store.extensions());
      if (count === 3 && id === 'plugins' && action === 'install' && method === 'POST') {
        const { base64Data } = await readBody(req, schemas.pluginInstall, maxPluginBodyBytes);
        const installed = await plugins.installPluginFromZip(base64Data);
        await mcp.reconcileExtensions();
        return send(res, installed);
      }
      if (count === 3 && id === 'plugins' && action === 'reload' && method === 'POST') {
        const loaded = plugins.reload();
        await mcp.reconcileExtensions();
        return send(res, loaded);
      }
      if (count === 3 && id === 'plugins' && action && method === 'PATCH') {
        const { enabled } = await readBody(req, schemas.plugin);
        const plugin = store.togglePlugin(action, enabled);
        await mcp.reconcileExtensions();
        return send(res, plugin);
      }
      if (count === 3 && id === 'plugins' && action && method === 'DELETE') {
        const removed = plugins.uninstall(action);
        await mcp.reconcileExtensions();
        return send(res, removed);
      }
      if (count === 2 && id === 'team-bundle' && method === 'GET') return send(res, store.teamBundleConfig());
      if (count === 3 && id === 'team-bundle' && action === 'sync' && method === 'POST') {
        const input = await readBody(req, schemas.teamBundleSync, 2 * maxBodyBytes);
        const result = await syncTeamBundle(store, host, input, shutdown.signal);
        await mcp.reconcileExtensions();
        return send(res, result);
      }
      if (count === 2 && id === 'skills' && method === 'POST') return send(res, store.saveSkill(await readBody(req, schemas.skill)));
      if (count === 3 && id === 'skills' && action === 'scan' && method === 'POST') {
        const { workspaceId } = await readBody(req, schemas.skillScan);
        const workspaces = workspaceId ? [store.workspace(workspaceId)] : store.workspaces();
        const roots = workspaces.flatMap(workspace => workspace.rootPath ? [workspace.rootPath] : []);
        const discovered = await scanSkills(roots, shutdown.signal);
        shutdown.signal.throwIfAborted();
        return send(res, store.upsertDiscoveredSkills(discovered));
      }
      if (count === 3 && id === 'skills' && action && method === 'PATCH') {
        const { enabled, scene } = await readBody(req, schemas.skillUpdate);
        return send(res, store.setSkillEnabled(action, enabled, scene));
      }
    }

    if (resource === 'memories') {
      if (count === 1 && method === 'GET') return send(res, store.memories(url.searchParams.get('workspaceId') || undefined));
      if (count === 1 && method === 'POST') return send(res, store.createMemory(await readBody(req, schemas.memory)));
      if (count === 2 && id && method === 'DELETE') {
        store.deleteMemory(id);
        return send(res, { deleted: true });
      }
    }
    throw new ApiError(40401, '接口不存在');
  }

  const requests = new Set<Promise<void>>();
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    const task = route(req, res).catch(error => {
      if (res.headersSent) res.destroy();
      else send(res, null, apiError(error));
    }).finally(() => requests.delete(task));
    requests.add(task);
  });
  try {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    await browser.close();
    store.close();
    throw error;
  }

  let closing: Promise<void> | undefined;
  return {
    config: { baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + prefix, token },
    close() {
      closing ??= (async () => {
        shutdown.abort();
        streams.close();
        const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        try {
          await Promise.allSettled([agent.close(), mcp.close(), browser.close(), ...requests]);
          await closed;
        } finally {
          store.close();
        }
      })();
      return closing;
    },
  };
}
