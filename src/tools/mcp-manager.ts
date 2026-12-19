import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { VERSION } from '../shared/contract.ts';
import type { HostBridge, Input, McpConnection, McpServer, McpToolSummary, PublicMcpServer } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';

const connectTimeoutMs = 15_000;
const connectionError = 'MCP 连接或工具列表请求失败，请检查配置和服务状态';
const credentialKey = /(?:^|[-_])(token|api[-_]?key|(?:access|private|client)[-_]?key(?:[-_]id)?|secret|password|passwd|authorization|header|auth|bearer|credentials?|cookie)$/iu;
const shortHeaderFlag = /^-H(?=$|=|[\w-]+:)/u;
const inlineCredential = /(?:Authorization:|X-API-Key:|Bearer[ \t])/iu;
const queryUrl = /https?:\/\/[^\s"'<>?]*\?[^\s"'<>]+/giu;
const credentialUrl = /[a-z][a-z\d+.-]*:\/\/[^/\s"'<>@]+:[^/\s"'<>@]+@[^\s"'<>]+/giu;
const trivialConfigValue = /^(?:true|false|yes|no|on|off|debug|info|warn|error|trace|verbose|silent|utf-?8|json|text|development|production|test|\d+)$/iu;
const masked = '••••••••';

function waitWithSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const listener = addAbortListener(signal, () => reject(signal.reason));
    void work.then(resolve, reject).finally(() => listener[Symbol.dispose]());
  });
}

function credentialArgument(arg: string) {
  const short = shortHeaderFlag.exec(arg);
  if (short) return { key: 'header', rest: arg.slice(short[0].length) };
  for (const match of arg.matchAll(/(?:^|[\s"'])--?([\w-]+)(?=$|[=\s"'])/gu)) {
    const key = credentialKey.exec(match[1].replace(/([a-z0-9])([A-Z])/gu, '$1-$2'))?.[1].toLowerCase();
    if (key) return { key, rest: arg.slice(match.index + match[0].length) };
  }
}

function redactArgs(args: McpConnection['args']) {
  return args?.some(arg =>
    credentialArgument(arg) ||
    inlineCredential.test(arg) ||
    Boolean(arg.match(queryUrl)) ||
    Boolean(arg.match(credentialUrl)) ||
    keyValueSecret(arg) !== undefined,
  ) ? undefined : args;
}

function keyValueSecret(arg: string): string | undefined {
  const match = /^([A-Za-z_][\w-]*)\s*=\s*(.+)$/u.exec(arg.trim());
  if (!match) return undefined;
  const normalized = match[1].replace(/([a-z0-9])([A-Z])/gu, '$1-$2');
  return credentialKey.test(normalized) ? match[2] : undefined;
}

function shouldMaskEntry(key: string, value: string): boolean {
  if (!value) return false;
  const normalized = key.replace(/([a-z0-9])([A-Z])/gu, '$1-$2');
  if (credentialKey.test(normalized)) return true;
  if (value.length < 8 || trivialConfigValue.test(value)) return false;
  return true;
}

function redactor({ args = [], env, headers, url }: McpConnection) {
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value === 'string' && shouldMaskEntry(key, value)) secrets.push(value);
  }
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (typeof value === 'string' && shouldMaskEntry(key, value)) secrets.push(value);
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    for (const [matchedUrl] of arg.matchAll(queryUrl)) {
      const target = URL.parse(matchedUrl);
      if (target) secrets.push(target.username, target.password, ...target.searchParams.values());
    }
    for (const [matchedUrl] of arg.matchAll(credentialUrl)) {
      const target = URL.parse(matchedUrl);
      if (target) secrets.push(target.username, target.password);
    }
    const kv = keyValueSecret(arg);
    if (kv) secrets.push(kv);
    const credential = credentialArgument(arg);
    if (!credential) continue;
    const value = credential.rest ? credential.rest.trimStart().replace(/^=/u, '') : args[i + 1] ?? '';
    secrets.push(value);
    if (credential.key === 'header') {
      const headerValue = /^[\w-]+[ \t]*:[ \t]*(.+)$/u.exec(value.trim())?.[1];
      if (headerValue) secrets.push(headerValue);
    }
  }
  if (url) {
    const target = new URL(url);
    secrets.push(target.username, target.password, ...target.searchParams.values());
  }
  for (const secret of [...secrets, ...args.filter(arg => inlineCredential.test(arg))]) {
    const authorization = /(?:Authorization|X-API-Key):[ \t]*([^\r\n]+)/iu.exec(secret)?.[1].trim();
    if (authorization) secrets.push(authorization);
    const token = /^(?:Bearer|Basic)\s+(.+)$/iu.exec(authorization ?? secret)?.[1];
    if (token) secrets.push(token);
    for (const [, bearerToken] of secret.matchAll(/Bearer[ \t]+([A-Z\d._~+/-]+=*)/giu)) secrets.push(bearerToken);
  }
  const values = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  const keyValues = values.filter(secret => secret.length >= 8);
  const text = (value: string) => values.reduce((result, secret) => result.replaceAll(secret, masked), value);
  const keyText = (value: string) => keyValues.reduce((result, secret) => result.replaceAll(secret, masked), value);
  function scrub<T>(value: T): T {
    if (typeof value === 'string') return text(value) as T;
    if (Array.isArray(value)) return value.map(item => scrub(item)) as T;
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [keyText(key), scrub(item)])) as T;
    }
    return value;
  }
  return scrub;
}

function publicUrl(url: string | undefined) {
  if (url === undefined) return undefined;
  const target = new URL(url);
  target.username = '';
  target.password = '';
  target.search = '';
  target.hash = '';
  return target.href;
}

export function redactMcpInput<T extends Input<'mcp'>>(input: T): T {
  const hideValues = (entries?: Record<string, string>) =>
    entries && Object.fromEntries(Object.keys(entries).map(key => [key, masked]));
  const redact = redactor(input);
  return { ...input, name: redact(input.name), command: redact(input.command), args: redact(redactArgs(input.args)),
    env: redact(hideValues(input.env)), headers: redact(hideValues(input.headers)), url: redact(publicUrl(input.url)) };
}

type Transport = StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
type Redact = ReturnType<typeof redactor>;
type RemoteTool = { name: string; inputSchema: Tool['inputSchema']; summary: McpToolSummary };
type Connection = {
  connectionCipher: McpServer['connectionCipher'];
  controller: AbortController; ready: Promise<RemoteTool[]>; refresh?: Promise<RemoteTool[]>; established: boolean;
  client: Client; transport: Transport; redact: Redact;
};

function transportFor(server: McpServer, connection: McpConnection, lifetime: AbortSignal): Transport {
  if (server.transport === 'stdio' && connection.command) {
    return new StdioClientTransport({ command: connection.command, args: connection.args, env: connection.env, stderr: 'ignore' });
  }
  if (server.transport !== 'stdio' && connection.url) {
    const url = new URL(connection.url);
    const options = {
      requestInit: { headers: connection.headers },
      fetch: (input: string | URL, init?: RequestInit) => {
        const signal = init?.method === 'DELETE' ? AbortSignal.timeout(2000) : lifetime;
        return fetch(input, { ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
      },
    };
    if (server.transport === 'sse') return new SSEClientTransport(url, options);
    return new StreamableHTTPClientTransport(url, options);
  }
  throw new ApiError(40001, 'MCP 服务配置不完整，请重新保存');
}

function alias(serverId: string, toolName: string, visibleToolName: string) {
  const safe = (name: string) => name.replace(/[^A-Za-z0-9_-]/gu, '_');
  const name = `mcp__${safe(serverId)}__${safe(visibleToolName)}`;
  if (name.length <= 64 && name === `mcp__${serverId}__${toolName}`) return name;
  const hash = createHash('sha256').update(JSON.stringify([serverId, toolName])).digest('hex').slice(0, 12);
  return name.slice(0, 51) + '_' + hash;
}

export class McpManager {
  private readonly store: Store;
  private readonly host: HostBridge;
  private readonly connections = new Map<string, Connection>();
  private readonly closing = new Set<Promise<void>>();
  private closed = false;

  constructor(store: Store, host: HostBridge) {
    this.store = store;
    this.host = host;
    this.store.initializeMcp(host);
  }

  publicServer({ connectionCipher, ...server }: McpServer): PublicMcpServer {
    try {
      const connection = this.store.mcpConnection({ ...server, connectionCipher }, this.host);
      const { command, args, url } = connection;
      const redact = redactor(connection);
      return { ...server, name: redact(server.name), lastError: redact(server.lastError),
        tools: server.tools.map(({ name, description }) => ({ name: redact(name), description: redact(description) })),
        command: redact(command), args: redact(redactArgs(args)), url: redact(publicUrl(url)) };
    } catch {
      return server;
    }
  }

  listPublicServers() {
    return this.store.mcpServers().map(server => this.publicServer(server));
  }

  async upsertAndMaybeTest(input: Input<'mcp'>, testConnection = true, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const saved = this.store.saveMcpServer(input, this.host);
    await this.disconnect(saved.id);
    signal?.throwIfAborted();
    const tested = testConnection && saved.enabled;
    let server = saved;
    let testOk: boolean | null = null;
    let tools: McpToolSummary[] = [];
    let testError: string | null = null;
    if (tested) {
      try {
        const current = this.store.mcpServer(saved.id);
        if (!current.enabled || current.connectionCipher !== saved.connectionCipher) {
          throw new ApiError(40901, 'MCP 服务配置已变更，请重新发起连接测试');
        }
        ({ ok: testOk, tools, error: testError } = await this.connectAndListTools(saved, signal));
        const refreshed = this.store.mcpServers().find(item => item.id === saved.id);
        if (refreshed?.connectionCipher === saved.connectionCipher && refreshed?.enabled === saved.enabled) server = refreshed;
      } catch (error) {
        signal?.throwIfAborted();
        testOk = false;
        testError = error instanceof ApiError ? error.message : connectionError;
      }
    }
    return { server: this.publicServer(server), tested, testOk, tools, testError };
  }

  async connectAndListTools(server: McpServer, signal?: AbortSignal) {
    try {
      signal?.throwIfAborted();
      const existing = this.connections.has(server.id);
      const entry = this.connection(server);
      let abortCleanup: Promise<void> | undefined;
      const abortListener = signal && !existing ? addAbortListener(signal, () => {
        if (this.connections.get(server.id) === entry) abortCleanup = this.disconnect(server.id);
      }) : undefined;
      try {
        if (entry.established && !entry.refresh) {
          entry.refresh = this.discover(server.id, entry).finally(() => { entry.refresh = undefined; });
          entry.ready = entry.refresh;
        }
        // 已共享的连接仅取消本次等待，新建连接则随调用中止。
        const tools = await (signal && existing ? waitWithSignal(entry.ready, signal) : entry.ready);
        signal?.throwIfAborted();
        return { ok: true, tools: tools.map(tool => tool.summary), error: null };
      } finally {
        abortListener?.[Symbol.dispose]();
        if (abortCleanup) await abortCleanup;
        if (!server.enabled && this.connections.get(server.id) === entry) await this.disconnect(server.id);
      }
    } catch (error) {
      signal?.throwIfAborted();
      return { ok: false, tools: [], error: error instanceof ApiError ? error.message : connectionError };
    }
  }

  async tools(signal: AbortSignal) {
    const tools = await waitWithSignal(Promise.all(this.store.enabledMcpServers().map(async server => {
      try {
        const entry = this.connection(server);
        const remote = await entry.ready;
        if (this.connections.get(server.id) !== entry) return [];
        return remote.map(({ name, inputSchema, summary }) => ({
          name: alias(server.id, name, summary.name), description: summary.description, inputSchema,
          serverId: server.id, rawName: name,
          riskLevel: server.riskLevel, target: `${entry.redact(server.name)} / ${summary.name}`, redact: entry.redact,
          execute: (args: Record<string, unknown>) => {
            if (this.connections.get(server.id) !== entry) throw new ApiError(40901, 'MCP 连接已变更，请重新发起请求');
            return this.callTool(server.id, name, args, signal);
          },
        }));
      } catch {
        // 有故障的配置不影响其余工具和普通对话。
        return [];
      }
    })), signal);
    return tools.flat();
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    const server = this.store.mcpServer(serverId);
    if (!server.enabled || !this.store.enabledMcpServers().some(item => item.id === serverId)) {
      throw new ApiError(40301, 'MCP 服务或其所属插件已停用');
    }
    const entry = this.connection(server);
    const requestSignal = AbortSignal.any([signal, entry.controller.signal]);
    const tools = await waitWithSignal(entry.ready, requestSignal);
    if (!tools.some(tool => tool.name === toolName)) throw new ApiError(40401, 'MCP 工具不存在');
    try {
      const result = await entry.client.callTool({ name: toolName, arguments: args }, undefined, { signal: requestSignal, timeout: 120_000 });
      return entry.redact(result);
    } catch {
      signal.throwIfAborted();
      throw new ApiError(50001, 'MCP 工具调用失败或超时');
    }
  }

  disconnect(id: string): Promise<void> {
    const entry = this.connections.get(id);
    if (!entry) return Promise.resolve();
    this.connections.delete(id);
    entry.controller.abort();
    const task = (async () => {
      if (entry.transport instanceof StreamableHTTPClientTransport) await entry.transport.terminateSession().catch(() => {});
      await entry.client.close().catch(() => {});
    })().finally(() => this.closing.delete(task));
    this.closing.add(task);
    return task;
  }

  async reconcileExtensions() {
    const enabled = new Map(this.store.enabledMcpServers().map(server => [server.id, server.connectionCipher]));
    await Promise.all([...this.connections].filter(([id, entry]) => !enabled.has(id) || enabled.get(id) !== entry.connectionCipher)
      .map(([id]) => this.disconnect(id)));
  }

  async close() {
    this.closed = true;
    for (const id of this.connections.keys()) void this.disconnect(id);
    await Promise.all(this.closing);
  }

  private connection(server: McpServer): Connection {
    if (this.closed) throw new ApiError(50001, '运行时正在关闭');
    const existing = this.connections.get(server.id);
    if (existing) return existing;
    try {
      const configuration = this.store.mcpConnection(server, this.host);
      const controller = new AbortController();
      const transport = transportFor(server, configuration, controller.signal);
      const client = new Client({ name: 'CreaOne', version: VERSION });
      const entry: Connection = {
        controller, client, transport, redact: redactor(configuration), established: false, connectionCipher: server.connectionCipher,
        ready: Promise.resolve().then(() => this.discover(server.id, entry)),
      };
      client.onclose = () => {
        if (entry.established && this.connections.get(server.id) === entry) {
          void this.disconnect(server.id);
          this.store.updateMcpDiscovery(server.id, 'error', [], 'MCP 连接已断开');
        }
      };
      this.connections.set(server.id, entry);
      return entry;
    } catch (error) {
      const message = error instanceof ApiError ? error.message : connectionError;
      this.store.updateMcpDiscovery(server.id, 'error', [], message);
      throw new ApiError(50001, message);
    }
  }

  private async discover(id: string, entry: Connection): Promise<RemoteTool[]> {
    const deadline = AbortSignal.timeout(connectTimeoutMs);
    const signal = AbortSignal.any([entry.controller.signal, deadline]);
    const options = { signal, timeout: connectTimeoutMs };
    const { client, transport, redact } = entry;
    try {
      signal.throwIfAborted();
      if (!entry.established) await waitWithSignal(client.connect(transport, options), signal);
      const tools = new Map<string, RemoteTool>();
      if (client.getServerCapabilities()?.tools) {
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined, options);
          for (const tool of page.tools) {
            tools.set(tool.name, { name: tool.name, inputSchema: redact(tool.inputSchema),
              summary: { name: redact(tool.name), description: redact(tool.description ?? '') } });
          }
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor)) throw new Error('MCP 工具分页游标重复');
          if (cursor) seen.add(cursor);
        } while (cursor);
      }
      signal.throwIfAborted();
      const result = [...tools.values()];
      this.store.updateMcpDiscovery(id, 'connected', result.map(tool => tool.summary), null);
      entry.established = true;
      return result;
    } catch {
      const message = deadline.aborted ? 'MCP 连接或工具列表请求超时' : connectionError;
      if (this.connections.get(id) === entry) {
        this.store.updateMcpDiscovery(id, 'error', [], message);
        void this.disconnect(id);
      }
      throw new ApiError(50001, message);
    }
  }
}
