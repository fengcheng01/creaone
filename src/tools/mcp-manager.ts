import { createHash } from 'node:crypto';

/** 按键名递归排序 JSON 对象（下层工具模块内联实现，避免反向依赖 src/runtime）。 */
function canonicalizeJsonValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => canonicalizeJsonValue(item)) as unknown as T;
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) sorted[key] = canonicalizeJsonValue(entry);
  }
  return sorted as T;
}
import { addAbortListener } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolListChangedNotificationSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { VERSION } from '../shared/contract.ts';
import type { HostBridge, Input, McpConnection, McpServer, McpToolSummary, PublicMcpServer, Risk } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import { isEnablingManualIdeaMcp } from '../integrations/idea/detection.ts';
import { IDEA_BUILTIN_MCP_ID } from '../integrations/idea/types.ts';
import {
  extractFastshRootConfiguration, fastshBatchSessions, fastshKillConfirmed, fastshResultText, identifyFastshTools,
  isWindowsPathWithin, normalizeFastshInput, normalizeWindowsPath, parseFastshRunResult, parseFastshToolCall,
  type FastshRootConfiguration, type FastshToolDefinition, type ParsedFastshCall,
} from './fastsh-protocol.ts';

const cacheMs = 5 * 60_000;
const parallelLimit = 4;
const fastshCallTimeoutMs = 180_000;
type DiscoveryOptions = {
  updated?: () => void; timeoutMs?: number; retryMs?: number; cacheMs?: number; platform?: NodeJS.Platform;
};
const connectionError = 'MCP 连接或工具列表请求失败，请检查配置和服务状态';
const credentialKey = /(?:^|[-_])(token|api[-_]?key|(?:access|private|client)[-_]?key(?:[-_]id)?|secret|password|passwd|authorization|header|auth|bearer|credentials?|cookie)$/iu;
const shortHeaderFlag = /^-H(?=$|=|[\w-]+:)/u;
const inlineCredential = /(?:Authorization:|X-API-Key:|Bearer[ \t])/iu;
const queryUrl = /https?:\/\/[^\s"'<>?]*\?[^\s"'<>]+/giu;
const credentialUrl = /[a-z][a-z\d+.-]*:\/\/[^/\s"'<>@]+:[^/\s"'<>@]+@[^\s"'<>]+/giu;
const trivialConfigValue = /^(?:true|false|yes|no|on|off|debug|info|warn|error|trace|verbose|silent|utf-?8|json|text|development|production|test|\d+)$/iu;
const masked = '••••••••';

// 上游异常可能携带 URL、响应正文、命令参数或凭据，只翻译已知的错误码。
function discoveryError(error: unknown) {
  const detail = error as { code?: number | string; cause?: { code?: string } } | null;
  switch (detail?.cause?.code ?? detail?.code) {
    case 'ENOENT': return '找不到 MCP 启动命令，请检查可执行文件路径';
    case 'EACCES': return '没有启动 MCP 程序的权限';
    case 'ECONNREFUSED': return 'MCP 连接被拒绝，请检查服务是否运行及端口是否正确';
    case 'ENOTFOUND': return '无法解析 MCP 服务地址，请检查主机名';
    case 401:
    case 403: return 'MCP 服务拒绝授权，请检查认证信息及访问权限';
    case 404: return '找不到 MCP 端点，请检查服务地址和传输方式';
    case 429: return 'MCP 服务请求过多，请稍后重试';
    case 502:
    case 503:
    case 504: return 'MCP 服务暂时不可用，请稍后重试';
    default: return connectionError;
  }
}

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
  return !trivialConfigValue.test(value) && value.length >= 4;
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
type RemoteTool = {
  name: string; inputSchema: Tool['inputSchema']; summary: McpToolSummary;
  /** 对脱敏前定义计算的不可逆摘要，避免被掩码成相同文本的秘密变化漏检。 */
  contentDigest: string;
};
type ToolBinding = { configurationDigest: string; definitionDigest: string };
export interface McpToolContext {
  sessionId?: string;
  turnId?: string;
  workspaceRoot?: string | null;
}
export type FastshMcpProvider = {
  serverId: string;
  serverName: string;
  riskLevel: Risk;
  root: FastshRootConfiguration;
  tools: FastshToolDefinition[];
};
type Connection = {
  connectionCipher: McpServer['connectionCipher'];
  controller: AbortController; ready: Promise<RemoteTool[]>; refresh?: Promise<RemoteTool[]>; established: boolean;
  expiresAt: number; dirty: boolean; notification?: NodeJS.Timeout;
  client: Client; transport: Transport; redact: Redact; tools: RemoteTool[];
};

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item))
    .join(',') + '}';
}

function digest(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function configurationDigest(server: McpServer) {
  // 只哈希稳定配置字段；连接密文本身不可逆，不进入错误或审批文案。
  return digest(['mcp-configuration-v1', {
    id: server.id,
    pluginId: server.pluginId ?? null,
    name: server.name,
    transport: server.transport,
    connectionCipher: server.connectionCipher ?? '',
    riskLevel: server.riskLevel,
    enabled: server.enabled,
  }]);
}

function toolBindingDigest(serverId: string, tool: RemoteTool, configuration: string) {
  return digest(['mcp-tool-definition-v1', {
    serverId,
    toolName: tool.name,
    contentDigest: tool.contentDigest,
    configurationDigest: configuration,
  }]);
}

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
  private readonly options: DiscoveryOptions;
  private readonly platform: NodeJS.Platform;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly failures = new Map<string, { count: number; until: number }>();
  private scheduled?: NodeJS.Immediate;
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly identifiedFastsh = new Set<string>();
  private readonly fastshSessions = new Map<string, {
    owner: string; serverId: string; sessionId: string; cwd: string; startedAt: number; context: McpToolContext;
  }>();

  constructor(store: Store, host: HostBridge, options: DiscoveryOptions = {}) {
    this.options = options;
    this.store = store;
    this.host = host;
    this.platform = options.platform ?? process.platform;
    this.store.initializeMcp(host);
  }

  scheduleDiscovery() {
    if (this.closed || this.scheduled) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      for (const server of this.store.enabledMcpServers()) {
        if (this.due(server.id)) void this.connectAndListTools(server);
      }
    });
  }

  private due(id: string) {
    const entry = this.connections.get(id);
    return entry ? entry.established && !entry.refresh && (entry.dirty || entry.expiresAt <= Date.now())
      : (this.failures.get(id)?.until ?? 0) <= Date.now();
  }

  private schedule(id: string, dueAt: number) {
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => {
      this.timers.delete(id);
      // Node 定时器可能比墙上时钟提前一毫秒。重新对齐，避免漏掉唯一一次重试。
      if (Date.now() < dueAt) this.schedule(id, dueAt);
      else this.scheduleDiscovery();
    }, Math.max(1, dueAt - Date.now())).unref());
  }

  configurationChanged(id: string) {
    this.failures.delete(id);
    this.identifiedFastsh.delete(id);
    void this.disconnect(id);
    this.options.updated?.();
    this.scheduleDiscovery();
  }

  private failed(id: string, message: string) {
    const closing = this.disconnect(id);
    this.store.updateMcpDiscovery(id, 'error', [], message);
    const count = (this.failures.get(id)?.count ?? 0) + 1;
    const delay = count <= 3 ? (this.options.retryMs ?? 2000) * 4 ** (count - 1) : cacheMs;
    const until = Date.now() + delay;
    this.failures.set(id, { count, until });
    if (count <= 3) this.schedule(id, until);
    this.options.updated?.();
    return closing;
  }

  private clearFastshSessions(serverId?: string) {
    for (const [owner, record] of this.fastshSessions) {
      if (serverId === undefined || record.serverId === serverId) this.fastshSessions.delete(owner);
    }
  }

  private ownerKey(context: McpToolContext) {
    return JSON.stringify([context.sessionId ?? '', context.turnId ?? '', context.workspaceRoot ?? '']);
  }

  private resultText(result: unknown) {
    return fastshResultText(result);
  }

  private fastshSessionResult(text: string) {
    return { content: [{ type: 'text' as const, text }], isError: false };
  }

  private async releaseFastshOwner(ownerKey: string, signal?: AbortSignal) {
    const owned = [...this.fastshSessions.entries()].filter(([, record]) => record.owner === ownerKey);
    await Promise.all(owned.map(async ([, record]) => {
      try {
        await this.callFastsh(record.serverId, 'session', {
          action: 'kill', id: record.sessionId,
        }, signal ?? AbortSignal.timeout(5_000), record.context);
      } catch {
        // 未收到确认回执时保留归属记录：连接断开或应用关闭时由 MCP 子进程结束兜底，其余失败不阻塞会话收尾。
      }
    }));
  }

  /** 结束某一轮的全部 fastsh session；应用关闭时 disconnect 会终止 MCP 子进程及其中所有会话。 */
  async releaseFastshTurn(sessionId: string, turnId: string) {
    const prefix = JSON.stringify([sessionId, turnId]);
    await Promise.all([...new Set([...this.fastshSessions.values()].map(record => record.owner))]
      .filter(owner => owner.startsWith(prefix.slice(0, -1) + ','))
      .map(owner => this.releaseFastshOwner(owner)));
  }

  /** 工作区切换时清理该会话遗留的 fastsh session。 */
  async releaseFastshSession(sessionId: string) {
    const prefix = JSON.stringify([sessionId]);
    await Promise.all([...new Set([...this.fastshSessions.values()].map(record => record.owner))]
      .filter(owner => owner.startsWith(prefix.slice(0, -1) + ','))
      .map(owner => this.releaseFastshOwner(owner)));
  }

  private async currentFastshBinding(serverId: string) {
    let server: McpServer;
    try { server = this.store.mcpServer(serverId); }
    catch { return undefined; }
    if (!server.enabled || !this.store.enabledMcpServers().some(item => item.id === serverId)) return undefined;
    const entry = this.connections.get(serverId);
    if (!entry || !entry.established || entry.dirty || entry.refresh ||
        entry.connectionCipher !== server.connectionCipher || this.due(serverId)) return undefined;
    let remote: RemoteTool[];
    try { remote = await entry.ready; }
    catch { return undefined; }
    if (!identifyFastshTools(remote.map(tool => ({ name: tool.name, description: tool.summary.description, inputSchema: tool.inputSchema })))) {
      return undefined;
    }
    const configuration = configurationDigest(server);
    return { entry, tools: remote, configuration };
  }

  /** 只返回已连接、启用且工具定义符合官方协议的 fastsh 服务。 */
  fastshProviders(): FastshMcpProvider[] {
    const providers: FastshMcpProvider[] = [];
    for (const server of this.store.enabledMcpServers()) {
      const entry = this.connections.get(server.id);
      if (!entry?.established || entry.dirty || entry.refresh || entry.connectionCipher !== server.connectionCipher) continue;
      const tools = entry.tools;
      if (!tools.length) continue;
      if (!identifyFastshTools(tools.map(tool => ({ name: tool.name, description: tool.summary.description, inputSchema: tool.inputSchema })))) {
        this.identifiedFastsh.delete(server.id);
        continue;
      }
      this.identifiedFastsh.add(server.id);
      let connection: McpConnection;
      try { connection = this.store.mcpConnection(server, this.host); }
      catch { continue; }
      providers.push({
        serverId: server.id, serverName: server.name, riskLevel: server.riskLevel,
        root: extractFastshRootConfiguration(connection.args ?? [], connection.env),
        tools: tools.map(tool => ({ name: tool.name, description: tool.summary.description, inputSchema: tool.inputSchema })),
      });
    }
    return providers.sort((left, right) => left.serverId < right.serverId ? -1 : left.serverId > right.serverId ? 1 : 0);
  }

  /** 曾通过 schema 校验的服务若现在连接异常，仍可给出真实的故障状态；从不凭名称猜测。 */
  fastshConnectionErrors() {
    const errors: Array<{ serverId: string; serverName: string; message: string }> = [];
    for (const serverId of this.identifiedFastsh) {
      let server: McpServer;
      try { server = this.store.mcpServer(serverId); }
      catch { this.identifiedFastsh.delete(serverId); continue; }
      if (server.enabled && server.status === 'error' && server.lastError) {
        errors.push({ serverId, serverName: server.name, message: server.lastError });
      }
    }
    return errors;
  }

  async callFastsh(serverId: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal,
    context?: McpToolContext) {
    const current = await this.currentFastshBinding(serverId);
    if (!current) throw new ApiError(40901, 'fastsh MCP 当前不可用');
    const tool = current.tools.find(item => item.name === toolName);
    if (!tool) throw new ApiError(40401, 'fastsh 工具不存在');
    const server = this.store.mcpServer(serverId);
    const configuration = configurationDigest(server);
    const binding: ToolBinding = {
      configurationDigest: configuration,
      definitionDigest: toolBindingDigest(serverId, tool, configuration),
    };
    return this.callTool(serverId, toolName, args, signal, binding, context, fastshCallTimeoutMs);
  }

  publicServer({ connectionCipher, ...server }: McpServer): PublicMcpServer {
    const entry = this.connections.get(server.id);
    if (!server.enabled) server.status = 'idle';
    else if (entry && (!entry.established || entry.refresh)) server.status = 'connecting';
    else if (server.status !== 'error' && (!entry || this.due(server.id))) {
      server.status = server.lastSuccessAt || server.tools.length ? 'stale' : 'idle';
    }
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
    let builtinEnabled = false;
    try { builtinEnabled = this.store.mcpServer(IDEA_BUILTIN_MCP_ID).enabled; }
    catch { /* 尚未主动启用过内置服务。 */ }
    if (builtinEnabled && isEnablingManualIdeaMcp(this.store, this.host, input)) {
      throw new ApiError(40901, '内置 IntelliJ IDEA 服务正在启用。请先关闭内置服务，再启用或保存这份手动 IDEA MCP 配置。');
    }
    const saved = this.store.saveMcpServer(input, this.host);
    this.failures.delete(saved.id);
    this.identifiedFastsh.delete(saved.id);
    await this.disconnect(saved.id);
    this.options.updated?.();
    if (!testConnection) this.scheduleDiscovery();
    signal?.throwIfAborted();
    const tested = testConnection && this.store.enabledMcpServers().some(item => item.id === saved.id);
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
        if (this.connections.get(server.id) === entry &&
            (!server.enabled || server.pluginId && !this.store.enabledMcpServers().some(item => item.id === server.id))) {
          await this.disconnect(server.id);
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      return { ok: false, tools: [], error: error instanceof ApiError ? error.message : connectionError };
    }
  }

  async tools(signal: AbortSignal, context?: McpToolContext) {
    signal.throwIfAborted();
    const invocation = context ? { ...(context.sessionId ? { sessionId: context.sessionId } : {}),
      ...(context.turnId ? { turnId: context.turnId } : {}),
      ...(context.workspaceRoot ? { workspaceRoot: context.workspaceRoot } : {}) } : undefined;
    // 列表请求只等待有限时间，较慢的服务继续在后台连接，下一轮自动纳入。
    const deadline = AbortSignal.timeout(4_000);
    const tools = await waitWithSignal(Promise.all(this.store.enabledMcpServers().map(async server => {
      try {
        if (this.due(server.id)) void this.connectAndListTools(server);
        const entry = this.connections.get(server.id);
        if (!entry) return [];
        const remote = await waitWithSignal(entry.ready, deadline);
        if (this.connections.get(server.id) !== entry) return [];
        const configuration = configurationDigest(server);
        const fastsh = Boolean(identifyFastshTools(remote.map(item => ({
          name: item.name, description: item.summary.description, inputSchema: item.inputSchema,
        }))));
        if (fastsh) {
          if (this.platform !== 'win32' || this.store.agentConfig().fastshAccelerationEnabled !== true ||
              !context?.workspaceRoot) return [];
          try {
            const connection = this.store.mcpConnection(server, this.host);
            const root = extractFastshRootConfiguration(connection.args ?? [], connection.env);
            const workspace = normalizeWindowsPath(context.workspaceRoot, undefined);
            if (root.kind === 'invalid' || root.kind === 'absolute' &&
                (!workspace.ok || !workspace.path || !isWindowsPathWithin(root.root, workspace.path))) return [];
          } catch {
            return [];
          }
        }
        return remote.map(tool => {
          const { name, inputSchema, summary } = tool;
          const binding = { configurationDigest: configuration, definitionDigest: toolBindingDigest(server.id, tool, configuration) };
          return {
            name: alias(server.id, name, summary.name),
            // 部分引擎加上 mcp__creaone-orchestrator__ 前缀后最多允许 64 个字符。
            bridgeName: 'mcp__' + createHash('sha256').update(JSON.stringify([server.id, name])).digest('hex').slice(0, 12) +
              '__' + summary.name.replace(/[^a-zA-Z0-9_]/gu, '_').slice(0, 18),
            description: summary.description, inputSchema,
            serverId: server.id, serverName: entry.redact(server.name), rawName: name, current: () => this.connections.get(server.id) === entry,
            riskLevel: server.riskLevel, target: `${entry.redact(server.name)} / ${summary.name}`, redact: entry.redact, fastsh,
            execute: (args: Record<string, unknown>) => {
              if (this.connections.get(server.id) !== entry) throw new ApiError(40901, 'MCP 连接已变更，请重新审批后调用');
              return this.callTool(server.id, name, args, signal, binding, invocation,
                fastsh ? fastshCallTimeoutMs : undefined);
            },
          };
        });
      } catch {
        // 有故障的配置不影响其余工具和普通对话。
        return [];
      }
    })), signal);
    const enabled = new Set(this.store.enabledMcpServers().map(server => server.id));
    return tools.flat()
      .filter(tool => tool.current() && enabled.has(tool.serverId))
      .map(tool => ({
        ...tool,
        inputSchema: canonicalizeJsonValue(tool.inputSchema),
      }))
      // 参考 Orca Issue #55866：MCP 工具列表与 schema 键序必须确定性排序，避免无故变动导致缓存前缀失效。
      .sort((a, b) => {
        if (a.serverId !== b.serverId) return a.serverId < b.serverId ? -1 : 1;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
  }

  /** 计算当前 MCP 工具表的稳定摘要（用于检测工具发现/增删引发的缓存前缀变化）。 */
  static toolSchemaDigest(tools: ReadonlyArray<{ name: string; description?: string; inputSchema?: unknown }>): string {
    const normalized = tools
      .map(item => ({
        name: item.name,
        description: item.description ?? '',
        inputSchema: canonicalizeJsonValue(item.inputSchema ?? {}),
      }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16);
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>, signal: AbortSignal,
    binding: ToolBinding, context?: McpToolContext, timeoutMs = 120_000) {
    signal.throwIfAborted();
    const server = this.store.mcpServer(serverId);
    if (!server.enabled || !this.store.enabledMcpServers().some(item => item.id === serverId)) {
      throw new ApiError(40301, 'MCP 服务或其所属插件已停用');
    }
    if (configurationDigest(server) !== binding.configurationDigest) {
      throw new ApiError(40901, 'MCP 服务配置已变化，请重新审批后调用');
    }
    const entry = this.connections.get(serverId);
    if (!entry || entry.connectionCipher !== server.connectionCipher) throw new ApiError(40901, 'MCP 连接已变更');
    if (this.due(serverId)) void this.connectAndListTools(server);
    const requestSignal = AbortSignal.any([signal, entry.controller.signal]);
    const tools = await waitWithSignal(entry.ready, requestSignal);
    requestSignal.throwIfAborted();
    const current = this.store.mcpServer(serverId);
    if (!current.enabled || !this.store.enabledMcpServers().some(item => item.id === serverId)) {
      throw new ApiError(40301, 'MCP 服务或其所属插件已停用');
    }
    const currentConfiguration = configurationDigest(current);
    if (currentConfiguration !== binding.configurationDigest) {
      throw new ApiError(40901, 'MCP 服务配置已变化，请重新审批后调用');
    }
    if (this.connections.get(serverId) !== entry || entry.connectionCipher !== current.connectionCipher) {
      throw new ApiError(40901, 'MCP 连接已变更，请重新审批后调用');
    }
    if (entry.dirty || entry.refresh) {
      throw new ApiError(40901, 'MCP 工具清单仍在刷新，请重新审批后调用');
    }
    const tool = tools.find(item => item.name === toolName);
    if (!tool) throw new ApiError(40401, 'MCP 工具不存在');
    if (toolBindingDigest(serverId, tool, currentConfiguration) !== binding.definitionDigest) {
      throw new ApiError(40901, 'MCP 工具定义已变化，请重新审批后调用');
    }
    const fastsh = Boolean(identifyFastshTools(tools.map(item => ({
      name: item.name, description: item.summary.description, inputSchema: item.inputSchema,
    }))));
    let effectiveArgs = args;
    let fastshOwner: string | undefined;
    let parsedFastsh: ParsedFastshCall | undefined;
    if (fastsh) {
      if (context?.workspaceRoot) effectiveArgs = normalizeFastshInput(toolName, args, context.workspaceRoot);
      const parsed = parseFastshToolCall(toolName, effectiveArgs);
      // 参数无法通过官方 schema 校验时一律拒绝：不能退化为普通审批后再把原始参数发给 MCP。
      if (!parsed.ok) throw new ApiError(40301, 'fastsh 工具参数与官方协议不匹配，调用已拒绝');
      parsedFastsh = parsed.call;
      fastshOwner = context ? this.ownerKey(context) : undefined;
      if (parsed.call.kind === 'session') {
        if (parsed.call.action === 'list') {
          const owned = fastshOwner ? [...this.fastshSessions.values()]
            .filter(record => record.owner === fastshOwner && record.serverId === serverId) : [];
          const text = owned.length
            ? owned.map(record => `${record.sessionId} · ${record.cwd}`).join('\n') + `\n[${owned.length} 个由当前轮次拥有的会话]`
            : '[0 个由当前轮次拥有的会话]';
          return this.fastshSessionResult(text);
        }
        if ((parsed.call.action === 'read' || parsed.call.action === 'write' || parsed.call.action === 'kill') &&
            (!fastshOwner || !this.fastshSessions.has(JSON.stringify([fastshOwner, serverId, parsed.call.id])))) {
          throw new ApiError(40301, '该 fastsh session 不属于当前会话与工作目录');
        }
      }
    }
    try {
      // 会话与工作区上下文只用于内置 IDEA 的实例选择，不能泄露给任意第三方 MCP 服务。
      const scopedContext = serverId === IDEA_BUILTIN_MCP_ID ? context : undefined;
      const result = await entry.client.callTool({
        name: toolName, arguments: effectiveArgs,
        ...(scopedContext?.sessionId || scopedContext?.workspaceRoot ? { _meta: {
          ...(scopedContext.sessionId ? { sessionId: scopedContext.sessionId } : {}),
          ...(scopedContext.workspaceRoot ? { workspaceRoot: scopedContext.workspaceRoot } : {}),
        } } : {}),
      }, undefined, { signal: requestSignal, timeout: timeoutMs });
      const redacted = entry.redact(result);
      if (fastsh && fastshOwner && parsedFastsh && context) {
        this.trackFastshSessions(fastshOwner, serverId, parsedFastsh, redacted, context);
      }
      return redacted;
    } catch {
      signal.throwIfAborted();
      throw new ApiError(50001, 'MCP 工具调用失败或超时');
    }
  }

  /** 登记 run、run_batch、session start 回执里转交/创建的会话，并在确认 kill 后移除。 */
  private trackFastshSessions(owner: string, serverId: string, parsed: ParsedFastshCall,
    result: unknown, context: McpToolContext) {
    const register = (sessionId: string | undefined, cwd: string) => {
      if (!sessionId || !/^s\d+$/u.test(sessionId)) return;
      this.fastshSessions.set(JSON.stringify([owner, serverId, sessionId]), {
        owner, serverId, sessionId, cwd, startedAt: Date.now(), context,
      });
    };
    const defaultCwd = parsed.cwd ?? context.workspaceRoot ?? '';
    if (parsed.kind === 'session') {
      if (parsed.action === 'start') {
        // 官方 start 回执以 `session sN started (pid N)` 头部开头。
        register(/^session (s\d+) started \(pid \d+\)\n/u.exec(this.resultText(result))?.[1], defaultCwd);
      } else if (parsed.action === 'kill' && parsed.id && fastshKillConfirmed(result, parsed.id)) {
        this.fastshSessions.delete(JSON.stringify([owner, serverId, parsed.id]));
      }
      return;
    }
    if (parsed.kind === 'run') {
      register(parseFastshRunResult(result).sessionId, defaultCwd);
      return;
    }
    for (const { index, sessionId } of fastshBatchSessions(result)) {
      register(sessionId, parsed.jobs[index - 1]?.cwd ?? defaultCwd);
    }
  }

  disconnect(id: string): Promise<void> {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    const entry = this.connections.get(id);
    if (!entry) return Promise.resolve();
    this.clearFastshSessions(id);
    this.connections.delete(id);
    clearTimeout(entry.notification);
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
    for (const [id, entry] of this.connections) {
      if (!enabled.has(id) || enabled.get(id) !== entry.connectionCipher) this.identifiedFastsh.delete(id);
    }
    await Promise.all([...this.connections].filter(([id, entry]) => !enabled.has(id) || enabled.get(id) !== entry.connectionCipher)
      .map(([id]) => this.disconnect(id)));
    for (const id of this.failures.keys()) {
      if (!enabled.has(id)) {
        this.failures.delete(id);
        void this.disconnect(id);
      }
    }
    this.options.updated?.();
    this.scheduleDiscovery();
  }

  async close() {
    this.closed = true;
    clearImmediate(this.scheduled);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const id of this.connections.keys()) void this.disconnect(id);
    await Promise.all(this.closing);
  }

  private connection(server: McpServer): Connection {
    if (this.closed) throw new ApiError(50001, '运行时正在关闭');
    const existing = this.connections.get(server.id);
    if (existing) {
      if (existing.connectionCipher !== server.connectionCipher) throw new ApiError(40901, 'MCP 服务配置已变更');
      return existing;
    }
    try {
      const configuration = this.store.mcpConnection(server, this.host);
      const controller = new AbortController();
      const transport = transportFor(server, configuration, controller.signal);
      const client = new Client({ name: 'CreaOne', version: VERSION });
      const entry: Connection = {
        controller, client, transport, expiresAt: 0, dirty: false, redact: redactor(configuration), established: false, connectionCipher: server.connectionCipher,
        ready: Promise.resolve().then(() => this.discover(server.id, entry)), tools: [],
      };
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        if (this.connections.get(server.id) !== entry) return;
        entry.dirty = true;
        if (!entry.notification) entry.notification = setTimeout(() => {
          entry.notification = undefined;
          if (entry.dirty) this.scheduleDiscovery();
        }, 250).unref();
      });
      client.onclose = () => {
        if (entry.established && this.connections.get(server.id) === entry) {
          this.failed(server.id, 'MCP 连接已断开');
        }
      };
      this.connections.set(server.id, entry);
      return entry;
    } catch (error) {
      const message = error instanceof ApiError ? error.message : connectionError;
      this.failed(server.id, message);
      throw new ApiError(50001, message);
    }
  }

  private async discover(id: string, entry: Connection): Promise<RemoteTool[]> {
    entry.dirty = false;
    this.options.updated?.();
    if (this.active >= parallelLimit) await new Promise<void>(resolve => this.queue.push(resolve));
    else this.active++;
    const connectTimeoutMs = this.options.timeoutMs ?? 15_000;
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
            const contentDigest = digest(['mcp-tool-content-v1', {
              name: tool.name,
              description: tool.description ?? '',
              inputSchema: tool.inputSchema,
            }]);
            tools.set(tool.name, { name: tool.name, inputSchema: redact(tool.inputSchema),
              summary: { name: redact(tool.name), description: redact(tool.description ?? '') }, contentDigest });
          }
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor)) throw new Error('MCP 工具分页游标重复');
          if (cursor) seen.add(cursor);
        } while (cursor);
      }
      signal.throwIfAborted();
      const result = [...tools.values()];
      entry.tools = result;
      if (identifyFastshTools(result.map(tool => ({
        name: tool.name, description: tool.summary.description, inputSchema: tool.inputSchema,
      })))) this.identifiedFastsh.add(id);
      else this.identifiedFastsh.delete(id);
      this.store.updateMcpDiscovery(id, 'connected', result.map(tool => tool.summary), null);
      entry.established = true;
      this.failures.delete(id);
      const ttl = this.options.cacheMs ?? cacheMs;
      entry.expiresAt = Date.now() + ttl;
      if (!client.getServerCapabilities()?.tools?.listChanged) this.schedule(id, entry.expiresAt);
      if (entry.dirty && !entry.notification) this.scheduleDiscovery();
      this.options.updated?.();
      return result;
    } catch (error) {
      const message = deadline.aborted ? 'MCP 连接或工具列表请求超时' : discoveryError(error);
      if (this.connections.get(id) === entry) await this.failed(id, message);
      throw new ApiError(50001, message);
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }
}
