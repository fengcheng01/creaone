import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { listenLoopback } from '../platform/loopback.ts';
import { emptyBodySchema } from '../shared/contract.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import { dispatchTaskSchema, taskIdSchema, waitTasksSchema } from './orchestrator.ts';
import type { OrchestratorContext, OrchestratorEngine } from './orchestrator.ts';
import type { SessionHostTools } from './session-host-tools.ts';
import { sessionHistoryDescription, sessionHistorySchema } from './session-history.ts';

export const ORCHESTRATOR_MCP_NAME = 'creaone-orchestrator';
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
      description: '异步向指定 Worker 派单。编码工作区的写入任务默认使用独立 Git 工作树。', schema: dispatchTaskSchema,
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

type Ticket = {
  context: Readonly<OrchestratorContext>;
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
  private readonly http = createServer({ headersTimeout: 10_000, requestTimeout: 150_000 }, (req, res) => {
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

  issueSessionToken(context: OrchestratorContext) {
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
    if (signal.aborted || !this.isActive(ticket.context)) return this.reply(res, 401, '编排 MCP 令牌无效');
    res.once('close', () => client.abort());
    const tools = orchestratorTools(this.engine, {
      ...ticket.context,
      signal,
      parentSignal: ticket.context.signal ?? ticket.controller.signal,
    });
    const server = new McpServer({ name: ORCHESTRATOR_MCP_NAME, version: '1.0.0' });
    const reply = async (run: () => unknown) => {
      try {
        signal.throwIfAborted();
        const result = await run();
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: { result } };
      } catch (error) {
        const { code, message } = apiError(error);
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ code, message }) }] };
      }
    };
    server.registerTool('list_agents', { description: tools.list_agents.description, inputSchema: tools.list_agents.schema },
      () => reply(tools.list_agents.run));
    server.registerTool('dispatch_task', { description: tools.dispatch_task.description, inputSchema: tools.dispatch_task.schema },
      input => reply(() => tools.dispatch_task.run(input)));
    server.registerTool('wait_tasks', { description: tools.wait_tasks.description, inputSchema: tools.wait_tasks.schema },
      input => reply(() => tools.wait_tasks.run(input)));
    server.registerTool('get_task_output', { description: tools.get_task_output.description, inputSchema: tools.get_task_output.schema },
      input => reply(() => tools.get_task_output.run(input)));
    server.registerTool('cancel_task', { description: tools.cancel_task.description, inputSchema: tools.cancel_task.schema },
      input => reply(() => tools.cancel_task.run(input)));
    server.registerTool('read_session_history', { description: tools.read_session_history.description, inputSchema: tools.read_session_history.schema },
      input => reply(() => tools.read_session_history.run(input)));
    for (const hostTool of this.hostTools?.tools({
      ...ticket.context,
      signal,
    }) ?? []) {
      server.registerTool(hostTool.name, { description: hostTool.description, inputSchema: hostTool.schema },
        input => reply(() => hostTool.run(input)));
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      await server.close();
    }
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
