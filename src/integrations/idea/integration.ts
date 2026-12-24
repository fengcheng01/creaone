import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { listenLoopback } from '../../platform/loopback.ts';
import type { HostBridge } from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import type { McpManager } from '../../tools/mcp-manager.ts';
import type { Store } from '../../storage/db.ts';
import { isEnablingManualIdeaMcp, isManualIdeaMcp } from './detection.ts';
import { scanIdeaInstallations, type IdeaScanOptions } from './scanner.ts';
import {
  IDEA_BUILTIN_MCP_ID, type IdeaInstallation, type IdeaIntegrationStatus,
  type IdeaIntegrationView, type IdeaMcpConnection, type IdeaSelectionResult,
} from './types.ts';
import {
  discoverConsoleEndpoints, discoverLegacyEndpoints, IdeaUpstream,
  type ConsoleDiscovery, type IdeaInvocationContext, type UpstreamDiscovery,
} from './upstream.ts';

const MCP_PATH = '/idea-mcp';
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MANUAL_CONFLICT = '已有一个启用的手动 IDEA MCP 配置。请先在 MCP 服务中关闭它，再启用内置 IntelliJ IDEA，避免两套工具同时操作同一项目。';
const CONSOLE_TOOL = {
  name: 'get_run_console_text',
  description: '读取 IntelliJ IDEA 的 Run/Debug 工具窗口最近的控制台日志。',
  inputSchema: {
    type: 'object' as const,
    properties: { tail: { type: 'integer', minimum: 0, description: '只返回最后 N 行，0 表示全部。' } },
    additionalProperties: false,
  },
};

export interface IdeaIntegrationOptions {
  store: Store;
  host: HostBridge;
  manager?: Pick<McpManager, 'configurationChanged'>;
  env?: NodeJS.ProcessEnv;
  configRoots?: string[];
  appRoots?: string[];
  discoverUpstream?: UpstreamDiscovery;
  discoverConsole?: ConsoleDiscovery;
}

function publicError(error: unknown) {
  return error instanceof Error ? error.message : 'IDEA 集成发生未知错误';
}

function jsonError(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }));
}

/**
 * CreaOne 的内置 IDEA MCP 连接器。关闭时不启动端口、不探测 IDEA。
 * 开启后只连接用户已经安装的插件，由进程内 MCP 端点承载桥接，现有 McpManager 负责连接、缓存与权限审批。
 */
export class IdeaIntegration {
  private readonly store: Store;
  private readonly host: HostBridge;
  private readonly manager?: Pick<McpManager, 'configurationChanged'>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly upstream: IdeaUpstream;
  private readonly scanOptions: IdeaScanOptions;
  private http: ReturnType<typeof createServer> | undefined;
  private token: string | undefined;
  private installations: IdeaInstallation[] = [];
  private lastTools = new Set<string>();
  private status: IdeaIntegrationStatus = 'disabled';
  private message = '默认关闭。开启后才会扫描并连接本机 IDEA。';
  private lastError: string | null = null;
  private starting: Promise<void> | undefined;

  constructor(options: IdeaIntegrationOptions) {
    this.store = options.store;
    this.host = options.host;
    this.manager = options.manager;
    this.env = options.env ?? process.env;
    this.upstream = new IdeaUpstream(options.discoverUpstream ?? discoverLegacyEndpoints, options.discoverConsole ?? discoverConsoleEndpoints);
    this.scanOptions = {
      env: this.env,
      configRoots: options.configRoots,
      appRoots: options.appRoots,
    };
  }

  private builtinRow() {
    try {
      return this.store.mcpServer(IDEA_BUILTIN_MCP_ID);
    } catch {
      return undefined;
    }
  }

  async initialize() {
    if (this.builtinRow()?.enabled) {
      await this.startBridge();
      await this.scan(false);
    }
  }

  async enable() {
    if (hasEnabledManualIdeaMcp(this.store, this.host)) {
      throw new ApiError(40901, MANUAL_CONFLICT);
    }
    await this.startBridge();
    await this.scan(false);
  }

  /** 公开 MCP 路由在保存前调用，防止在内置服务运行时反向启用手动 IDEA 配置。 */
  assertManualInputAllowed(input: Parameters<Store['saveMcpServer']>[0]) {
    if (this.builtinRow()?.enabled && isEnablingManualIdeaMcp(this.store, this.host, input)) {
      throw new ApiError(40901, '内置 IntelliJ IDEA 服务正在启用。请先关闭内置服务，再启用或保存这份手动 IDEA MCP 配置。');
    }
  }

  /** 公开 MCP 路由在切换已有服务前调用。 */
  assertManualToggleAllowed(id: string, enabled: boolean) {
    if (!enabled || !this.builtinRow()?.enabled) return;
    if (isManualIdeaMcp(this.store, this.host, this.store.mcpServer(id))) {
      throw new ApiError(40901, '内置 IntelliJ IDEA 服务正在启用。请先关闭内置服务，再启用手动 IDEA MCP。');
    }
  }

  async disable() {
    await this.starting?.catch(() => {});
    const row = this.builtinRow();
    if (row) {
      this.store.toggleMcpServer(row.id, false);
      this.manager?.configurationChanged(row.id);
    }
    await this.stopBridge();
    this.status = 'disabled';
    this.message = '已关闭。不会扫描 IDEA、运行桥接或改动已有插件。';
    this.lastError = null;
    this.lastTools.clear();
    this.installations = [];
  }

  async scan(refreshDiscovery = true) {
    if (!this.builtinRow()?.enabled) return this.view();
    if (refreshDiscovery) {
      this.upstream.reset();
      const row = this.builtinRow();
      if (row) this.manager?.configurationChanged(row.id);
    }
    this.status = 'scanning';
    this.message = '正在检测本机 IntelliJ IDEA 和用户已安装的插件…';
    this.installations = scanIdeaInstallations(this.scanOptions);
    this.refreshPassiveStatus();
    return this.view();
  }

  async verifySelection(context?: IdeaInvocationContext, signal?: AbortSignal): Promise<IdeaSelectionResult> {
    if (!this.builtinRow()?.enabled) {
      return { ok: false, text: '', source: null, message: '请先开启内置 IntelliJ IDEA 服务。' };
    }
    if (!context?.workspaceRoot) {
      return {
        ok: false, text: '', source: null,
        message: '验证选区必须绑定当前项目的工作区，请从对应项目的 Agent 会话中使用选区工具。',
      };
    }
    const result = await this.upstream.selection(context, { signal });
    const stillActive = Boolean(this.http && this.builtinRow()?.enabled);
    if (!stillActive) return result;
    this.lastError = result.ok ? null : result.message;
    if (!result.ok && this.lastTools.delete('get_selected_in_editor_text')) {
      // 空选区不是离线；只有连接或插件错误才改变连接状态。
      if (!/没有选中代码/u.test(result.message)) this.refreshPassiveStatus();
    }
    return result;
  }

  view(): IdeaIntegrationView {
    const row = this.builtinRow();
    const enabled = Boolean(row?.enabled);
    if (!enabled) this.status = 'disabled';
    return {
      enabled,
      existingManual: hasExistingIdeaMcp(this.store, this.host),
      status: this.status,
      message: this.message,
      lastError: this.lastError,
      nativeSelection: enabled && this.status === 'ready',
      console: enabled && this.lastTools.has('get_run_console_text'),
      installations: enabled ? this.installations : [],
    };
  }

  private refreshPassiveStatus() {
    const compatible = this.installations.filter(ide => ide.mcpPlugin.compatible);
    if (this.upstream.working() && this.lastTools.has('get_selected_in_editor_text')) {
      this.status = 'ready';
      this.message = '已连接 IDEA，可直接读取编辑器的原生选区。';
    } else if (this.upstream.working() && this.lastTools.size) {
      this.status = 'limited';
      this.message = '已连接 IDEA，但当前端点没有原生选区工具。请启用兼容插件后重试。';
    } else if (!this.installations.length) {
      this.status = 'needs_setup';
      this.message = '未检测到 IntelliJ IDEA 配置目录。请确认已安装并至少启动过一次 IDEA 2024.2 至 2026.3。';
    } else if (!compatible.length) {
      this.status = 'needs_setup';
      this.message = '当前 IDEA 版本不在已验证范围内。CreaOne 不会安装或修改插件。';
    } else if (!compatible.some(ide => ide.mcpPlugin.installed)) {
      this.status = 'needs_setup';
      this.message = '已发现 IDEA，但没有检测到支持原生选区的 MCP 插件。CreaOne 不携带、下载或安装插件；请自行准备并启用兼容插件后重新扫描。';
    } else {
      this.status = 'waiting_for_ide';
      this.message = '已检测到用户安装的插件，等待 IDEA 中的 MCP 服务启动。请确认 IDEA 已运行且对应插件已启用。';
    }
  }

  private async startBridge() {
    if (this.starting) return this.starting;
    this.starting = this.doStartBridge().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private async doStartBridge() {
    try {
      if (!this.http) {
        this.token = randomBytes(32).toString('base64url');
        this.http = createServer((req, res) => {
          void this.handleMcp(req, res).catch(() => {
            if (!res.headersSent) jsonError(res, 500, 'IDEA MCP 请求处理失败');
            else res.destroy();
          });
        });
        await listenLoopback(this.http);
      }
      // 监听建立期间可能有手动配置并发启用；写入内置记录前再核验一次，保持“只能有一套”的约束。
      if (hasEnabledManualIdeaMcp(this.store, this.host)) throw new ApiError(40901, MANUAL_CONFLICT);
      const current = this.builtinRow();
      const connection: IdeaMcpConnection = {
        id: current?.id ?? IDEA_BUILTIN_MCP_ID,
        name: current?.name ?? 'IntelliJ IDEA',
        transport: 'streamable-http',
        url: this.endpoint,
        headers: { Authorization: `Bearer ${this.token}` },
        riskLevel: current?.riskLevel ?? 'L3',
        enabled: true,
      };
      this.store.ensureBuiltinMcpServer(connection, this.host);
      this.manager?.configurationChanged(connection.id!);
    } catch (error) {
      await this.stopBridge();
      throw error;
    }
    this.status = 'waiting_for_ide';
    this.message = '内置桥接已启动，正在检测 IDEA 中的 MCP 插件。';
  }

  private get endpoint() {
    const address = this.http?.address() as AddressInfo | null | undefined;
    if (!address) throw new Error('IDEA MCP 桥接尚未启动');
    return `http://127.0.0.1:${address.port}${MCP_PATH}`;
  }

  private async stopBridge() {
    this.upstream.reset();
    this.token = undefined;
    const http = this.http;
    this.http = undefined;
    if (!http?.listening) return;
    const closed = new Promise<void>(resolveClose => http.close(() => resolveClose()));
    http.closeAllConnections();
    await closed;
  }

  private async handleMcp(req: IncomingMessage, res: ServerResponse) {
    const endpoint = new URL(this.endpoint);
    if (req.url !== MCP_PATH) return jsonError(res, 404, '接口不存在');
    if (req.headers.host !== endpoint.host || req.headers.origin && req.headers.origin !== endpoint.origin) {
      return jsonError(res, 403, '不允许的请求来源');
    }
    if (req.headers.authorization !== `Bearer ${this.token}`) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return jsonError(res, 401, '内置 IDEA MCP 令牌无效');
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return jsonError(res, 405, '只接受 MCP POST 请求');
    }
    if (!/^application\/json(?:\s*;|$)/iu.test(req.headers['content-type'] ?? '')) return jsonError(res, 415, '请求必须使用 JSON');
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_BODY_BYTES) {
        req.resume();
        return jsonError(res, 413, 'IDEA MCP 请求过大');
      }
      chunks.push(buffer);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return jsonError(res, 400, '无效的 JSON 请求'); }
    const request = new AbortController();
    const abortIfDisconnected = () => {
      if (!res.writableEnded) request.abort();
    };
    req.once('aborted', abortIfDisconnected);
    res.once('close', abortIfDisconnected);
    const server = new Server({ name: 'creaone-idea', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const operationSignal = this.upstream.operationSignal(request.signal);
      // 控制台工具只能由本机发现与安全绑定后添加，不能信任上游自行声明的同名工具。
      const upstream = (await this.upstream.tools(undefined, operationSignal))
        .filter(tool => tool.name !== CONSOLE_TOOL.name);
      this.lastTools = new Set(upstream.map(tool => tool.name));
      const tools = upstream.map(tool => ({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema && typeof tool.inputSchema === 'object'
          ? tool.inputSchema as { type: 'object'; [key: string]: unknown }
          : { type: 'object' as const, properties: {} },
      }));
      // 控制台端点本身不携带项目路径，且同进程内容会汇总所有打开项目。只有同时
      // 发现可项目绑定的旧 MCP 端点时才暴露控制台工具；实际调用仍会重新严格匹配。
      if (upstream.length && await this.upstream.consoleAvailable(operationSignal)) {
        this.lastTools.add(CONSOLE_TOOL.name);
        if (!tools.some(tool => tool.name === CONSOLE_TOOL.name)) tools.push(CONSOLE_TOOL);
      }
      this.lastError = null;
      if (upstream.length) this.refreshPassiveStatus();
      else if (this.builtinRow()?.enabled) {
        this.refreshPassiveStatus();
      }
      return { tools };
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }): Promise<CallToolResult> => {
      try {
        const context = invocationContext(params._meta);
        const text = params.name === 'get_run_console_text'
          ? await this.upstream.consoleText(Number(params.arguments?.tail ?? 200), context, { signal: request.signal })
          : await this.upstream.call(params.name, params.arguments ?? {}, context, { signal: request.signal });
        if (params.name === 'get_selected_in_editor_text' && !text.trim()) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'IDEA 当前没有选中代码，请选中一段代码后重试。' }],
          };
        }
        return { content: [{ type: 'text', text }] };
      } catch (error) {
        if (request.signal.aborted || !this.http || !this.builtinRow()?.enabled) {
          return { isError: true, content: [{ type: 'text', text: 'IDEA 请求已取消。' }] };
        }
        this.lastError = publicError(error);
        if (this.lastTools.delete(params.name)) this.refreshPassiveStatus();
        return { isError: true, content: [{ type: 'text', text: this.lastError }] };
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      req.off('aborted', abortIfDisconnected);
      res.off('close', abortIfDisconnected);
      await server.close().catch(() => {});
    }
  }

  async close() {
    await this.starting?.catch(() => {});
    this.upstream.reset();
    this.token = undefined;
    const http = this.http;
    this.http = undefined;
    if (!http?.listening) return;
    const closed = new Promise<void>(resolveClose => http.close(() => resolveClose()));
    http.closeAllConnections();
    await closed;
  }
}

function invocationContext(meta: unknown): IdeaInvocationContext | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const record = meta as Record<string, unknown>;
  const sessionId = typeof record.sessionId === 'string' && record.sessionId.length <= 256 ? record.sessionId : undefined;
  const workspaceRoot = typeof record.workspaceRoot === 'string' && record.workspaceRoot.length > 0 && record.workspaceRoot.length <= 4096
    ? record.workspaceRoot : undefined;
  return sessionId || workspaceRoot ? { ...(sessionId ? { sessionId } : {}), ...(workspaceRoot ? { workspaceRoot } : {}) } : undefined;
}

/** 升级播种用：用户已有手动 IDEA MCP 时，不叠加第二个内置服务。 */
export function hasExistingIdeaMcp(store: Store, host: HostBridge) {
  return store.mcpServers().some(server => isManualIdeaMcp(store, host, server));
}

export function hasEnabledManualIdeaMcp(store: Store, host: HostBridge) {
  return store.mcpServers().some(server => server.enabled && isManualIdeaMcp(store, host, server));
}
