import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { listenLoopback } from '../platform/loopback.ts';
import { emptyBodySchema } from '../shared/contract.ts';
import type { ToolMcpMeta } from '../shared/contract.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import { dispatchTaskSchema, taskIdSchema, waitTasksSchema } from './orchestrator.ts';
import type { OrchestratorContext, OrchestratorEngine } from './orchestrator.ts';
import type { HostSkillContext, SessionHostTools } from './session-host-tools.ts';
import { sessionHistoryDescription, sessionHistorySchema } from './session-history.ts';

export const ORCHESTRATOR_MCP_NAME = 'creaone-orchestrator';
/** 派单类工具；单 Agent 模式下这些工具既不在 ListTools 出现，调用也直接拒绝。 */
export const ORCHESTRATOR_DISPATCH_TOOLS = ['list_agents', 'dispatch_task', 'wait_tasks', 'get_task_output', 'cancel_task'] as const;
type Services = Pick<OrchestratorEngine, 'listAgents' | 'dispatchTask' | 'waitTasks' | 'getTaskOutput' | 'cancelTask' | 'readSessionHistory'>;
const ttlMs = 30 * 60_000;
const maxBodyBytes = 256 * 1024;

export function orchestratorTools(engine: Services, context: OrchestratorContext) {
  return {
    list_agents: {
      description: '列出可派单的 Agent 引擎及其能力。', schema: emptyBodySchema,
      run: () => engine.listAgents(context),
    },
    dispatch_task: {
      description: '异步向指定 Worker 派单。编码工作区的写入任务默认使用独立 Git 工作树；'
        + '写入任务必须声明 fileScope，有前置依赖的任务传 dependsOnTaskIds。', schema: dispatchTaskSchema,
      run: (input: Parameters<Services['dispatchTask']>[1]) => engine.dispatchTask(context, input),
    },
    wait_tasks: {
      description: '等待指定派单任务结束或超时。省略任务标识时等待当前轮次派单。', schema: waitTasksSchema,
      run: (input: Parameters<Services['waitTasks']>[1]) => engine.waitTasks(context, input),
    },
    get_task_output: {
      description: '读取一个派单任务的状态、结果摘要及文件差异。', schema: taskIdSchema,
      run: ({ taskId }: { taskId: string }) => engine.getTaskOutput(context, taskId),
    },
    cancel_task: {
      description: '中止一个派单任务并等待 Worker 释放资源。', schema: taskIdSchema,
      run: ({ taskId }: { taskId: string }) => engine.cancelTask(context, taskId),
    },
    read_session_history: {
      description: sessionHistoryDescription, schema: sessionHistorySchema,
      run: (input: unknown) => engine.readSessionHistory(context, input),
    },
  };
}

type OrchestratorToolSet = ReturnType<typeof orchestratorTools>;

/** 单 Agent 模式（含引擎池为空时的降级）：不对 ListTools 暴露任何派单类工具，只保留回查会话历史。 */
function singleAgentTools(engine: Services, context: OrchestratorContext): Partial<OrchestratorToolSet> {
  return {
    read_session_history: {
      description: sessionHistoryDescription, schema: sessionHistorySchema,
      run: (input: unknown) => engine.readSessionHistory(context, input),
    },
  };
}

/** 按本轮冻结的协同模式决定暴露哪些编排工具。 */
export function sessionOrchestrationTools(engine: Services, context: OrchestratorContext): Partial<OrchestratorToolSet> {
  return context.sessionHistoryOnly || context.collaborationMode === 'single'
    ? singleAgentTools(engine, context) : orchestratorTools(engine, context);
}

type Ticket = {
  context: Readonly<OrchestratorContext & HostSkillContext>;
  controller: AbortController;
  timer: NodeJS.Timeout;
  expiresAt: number;
};

export class OrchestratorMcpServer {
  private readonly engine: Services;
  private readonly isActive: (context: OrchestratorContext) => boolean;
  private readonly hostTools?: SessionHostTools;
  private readonly tickets = new Map<string, Ticket>();
  private readonly lifetime = new AbortController();
  private readonly requests = new Set<Promise<void>>();
  private readonly http = createServer({ headersTimeout: 10_000, requestTimeout: 190_000 }, (req, res) => {
    const request = this.handle(req, res).catch(() => {
      if (res.headersSent) res.destroy();
      else this.reply(res, 500, '编排 MCP 请求处理失败');
    }).finally(() => this.requests.delete(request));
    this.requests.add(request);
  });

  constructor(engine: Services, isActive: (context: OrchestratorContext) => boolean, hostTools?: SessionHostTools) {
    this.engine = engine;
    this.isActive = isActive;
    this.hostTools = hostTools;
  }

  async start() {
    await listenLoopback(this.http);
    return this;
  }

  get url() {
    const address = this.http.address() as AddressInfo | null;
    if (!address) throw new ApiError(50001, '编排 MCP 服务未启动');
    return 'http://127.0.0.1:' + address.port + '/mcp';
  }

  get hasHostTools() { return Boolean(this.hostTools); }

  issueSessionToken(context: OrchestratorContext & HostSkillContext) {
    if (context.depth !== 0 || this.lifetime.signal.aborted || context.signal?.aborted || !this.isActive(context)) {
      throw new ApiError(40301, '仅当前活跃的 Master 轮次可申请编排 MCP 令牌');
    }
    const token = randomBytes(32).toString('base64url');
    const timer = setTimeout(() => this.revokeSessionToken(token), ttlMs);
    timer.unref();
    this.tickets.set(token, { context: { ...context }, controller: new AbortController(), timer, expiresAt: Date.now() + ttlMs });
    return token;
  }

  revokeSessionToken(token: string) {
    const ticket = this.tickets.get(token);
    if (!ticket) return;
    this.tickets.delete(token);
    clearTimeout(ticket.timer);
    this.hostTools?.releaseFastshTurn(ticket.context);
    this.hostTools?.releaseDesktopTurn(ticket.context);
    ticket.controller.abort();
  }

  private reply(res: ServerResponse, status: number, message: string) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: status === 401 ? 40100 : -32000, message } }));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== '/mcp') return this.reply(res, 404, '接口不存在');
    const address = new URL(this.url);
    const origin = req.headers.origin;
    if (req.headers.host !== address.host || origin && origin !== address.origin) return this.reply(res, 403, '不允许该请求来源');
    const token = /^Bearer ([\w-]+)$/iu.exec(req.headers.authorization ?? '')?.[1];
    const ticket = token && this.tickets.get(token);
    if (!ticket || ticket.expiresAt <= Date.now() || ticket.context.signal?.aborted || !this.isActive(ticket.context)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return this.reply(res, 401, '编排 MCP 令牌无效');
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return this.reply(res, 405, '该 MCP 接口仅接受 POST');
    }
    if (!/^application\/json(?:\s*;|$)/iu.test(req.headers['content-type'] ?? '')) return this.reply(res, 415, '请求必须使用 JSON');
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > maxBodyBytes) {
        req.resume();
        return this.reply(res, 413, '编排 MCP 请求超出大小限制');
      }
      chunks.push(chunk);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return this.reply(res, 400, '无效的 JSON 请求'); }
    const client = new AbortController();
    const signal = AbortSignal.any([client.signal, ticket.controller.signal, this.lifetime.signal,
      ...(ticket.context.signal ? [ticket.context.signal] : [])]);
    if (signal.aborted || ticket.expiresAt <= Date.now() || !this.isActive(ticket.context)) return this.reply(res, 401, '编排 MCP 令牌无效');
    res.once('close', () => client.abort());
    const tools = sessionOrchestrationTools(this.engine, {
      ...ticket.context,
      signal,
      parentSignal: ticket.context.signal ?? ticket.controller.signal,
    });
    const historyOnly = ticket.context.sessionHistoryOnly === true;
    // 原样转发上游 JSON Schema，避免把嵌套对象、联合类型和必填字段降级成宽泛的 Zod 对象。
    const server = new Server({ name: ORCHESTRATOR_MCP_NAME, version: '1.0.0' }, { capabilities: { tools: {} } });
    const context = { ...ticket.context, signal,
      stillActive: () => !signal.aborted && ticket.expiresAt > Date.now() && this.isActive(ticket.context) };
    const local = [
      ...Object.entries(tools).map(([name, spec]) => ({ name, ...spec })),
      ...(!historyOnly ? this.hostTools?.tools(context) ?? [] : []),
    ];
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const remote = !historyOnly ? await this.hostTools?.sharedTools(context) ?? [] : [];
      return { tools: [
        ...local.map(({ name, description, schema }) => ({
          name, description, inputSchema: z.toJSONSchema(schema, { io: 'input', target: 'draft-7' }),
        })),
        ...remote.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      ] };
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        signal.throwIfAborted();
        const input = params.arguments ?? {};
        if (params.name.startsWith('mcp__')) {
          const remote = !historyOnly ? await this.hostTools?.sharedTools(context) ?? [] : [];
          const tool = remote.find(item => item.name === params.name);
          if (!tool || !context.stillActive()) throw new ApiError(40301, 'MCP 工具不可用');
          return await tool.run(input) as CallToolResult;
        }
        const tool = local.find(item => item.name === params.name);
        if (!tool) {
          // 模型凭记忆调用被撤除的派单工具时给出明确原因，而不是笼统的“工具不存在”。
          const removed = ticket.context.collaborationMode === 'single' &&
            (ORCHESTRATOR_DISPATCH_TOOLS as readonly string[]).includes(params.name);
          throw new ApiError(removed ? 40301 : 40401, removed ? '当前轮次为单 Agent 模式，禁止自动派单' : '工具不存在');
        }
        const parsed = tool.schema.safeParse(input);
        if (!parsed.success) throw new ApiError(40001, '工具参数不符合要求');
        const result = await (tool.run as (args: unknown) => unknown)(parsed.data);
        // 语义结果保持紧凑 JSON 文本；截图只有在用户单独授权后才以标准图片内容随文本一起返回。
        const content = 'content' in tool && tool.content
          ? await tool.content(result)
          : [{ type: 'text' as const, text: JSON.stringify(result) }];
        return { content, structuredContent: { result } };
      } catch (error) {
        const { code, message } = apiError(error);
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ code, message }) }] };
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      await server.close();
    }
  }

  /** 按桥接工具名反查真实的 CreaOne 共享 MCP 元数据。 */
  resolveBridgeMcp(bridgeName: string): ToolMcpMeta | undefined {
    return this.hostTools?.resolveBridgeMcp(bridgeName);
  }

  async close() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    for (const token of this.tickets.keys()) this.revokeSessionToken(token);
    if (this.http.listening) {
      const closed = new Promise<void>(resolve => this.http.close(() => resolve()));
      this.http.closeAllConnections();
      await closed;
    }
    await Promise.allSettled(this.requests);
  }
}
