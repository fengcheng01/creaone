import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AgentModelAuthMode, AgentModelProtocol } from '../shared/contract.ts';

const maxRequestBytes = 16 * 1024 * 1024;
const maxResponseBytes = 128 * 1024 * 1024;

export interface RelayGrantInput {
  connectionId: string;
  revision: string;
  protocol: AgentModelProtocol;
  baseUrl: string;
  apiKey: string;
  authMode: AgentModelAuthMode;
  modelId: string;
  ttlMs?: number;
  maxRequests?: number;
  maxConcurrent?: number;
}

export interface RelayLease {
  id: string;
  baseUrl: string;
  token: string;
  identity: string;
  protocol: AgentModelProtocol;
  modelId: string;
  expiresAt: number;
}

export interface LocalModelRelay {
  issue(input: RelayGrantInput): RelayLease;
  revoke(id: string): void;
  close(): Promise<void>;
}

type Grant = RelayGrantInput & {
  lease: RelayLease;
  tokenHash: Buffer;
  expiresAt: number;
  requests: number;
  activeRequests: number;
  controllers: Set<AbortController>;
};

function sendError(response: ServerResponse, status: number, code: string, message: string) {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify({ error: { type: 'creaone_model_relay', code, message } }));
}

function sameToken(left: string, expected: Buffer) {
  const actual = Buffer.from(left || '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function allowedEndpoint(protocol: AgentModelProtocol, path: string) {
  if (protocol === 'anthropic-messages') return path === '/v1/messages' || path === '/v1/messages/count_tokens';
  if (protocol === 'openai-chat-completions') return path === '/v1/chat/completions';
  return path === '/v1/responses' || /^\/v1\/responses\/[A-Za-z0-9_-]+(?:\/cancel)?$/u.test(path);
}

function allowedMethod(protocol: AgentModelProtocol, path: string, method: string | undefined) {
  if (protocol === 'anthropic-messages' || protocol === 'openai-chat-completions' || path === '/v1/responses') {
    return method === 'POST';
  }
  if (path.endsWith('/cancel')) return method === 'POST';
  return method === 'GET' || method === 'DELETE';
}

function upstreamUrl(baseUrl: string, path: string, search: string) {
  const upstream = new URL(baseUrl);
  const basePath = upstream.pathname.replace(/\/+$/u, '');
  // CreaOne 的供应商地址通常以 /v1 结尾，而客户端也会发 /v1/...。只去掉一份版本段，
  // 其余路径必须来自上面的协议白名单。
  const suffix = basePath.endsWith('/v1') && path.startsWith('/v1/') ? path.slice(3) : path;
  upstream.pathname = basePath + suffix;
  upstream.search = search;
  upstream.hash = '';
  return upstream;
}

async function requestBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += value.length;
    if (total > maxRequestBytes) throw new Error('REQUEST_TOO_LARGE');
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

function upstreamHeaders(protocol: AgentModelProtocol, grant: Grant, incoming: IncomingMessage) {
  const headers: Record<string, string> = {};
  const allow = new Set([
    'accept', 'content-type', 'anthropic-beta', 'anthropic-version', 'openai-beta', 'idle-timeout',
  ]);
  for (const [name, value] of Object.entries(incoming.headers)) {
    const lower = name.toLowerCase();
    if (allow.has(lower) && typeof value === 'string') headers[lower] = value;
  }
  headers.accept ??= 'text/event-stream, application/json';
  headers['content-type'] ??= 'application/json';
  if (protocol === 'anthropic-messages') headers['anthropic-version'] ??= '2023-06-01';
  if (grant.apiKey) {
    if (grant.authMode === 'x-api-key') headers['x-api-key'] = grant.apiKey;
    else headers.authorization = 'Bearer ' + grant.apiKey;
  }
  return headers;
}

async function forward(grant: Grant, request: IncomingMessage, response: ServerResponse, baseUrl: string) {
  if (grant.expiresAt <= Date.now()) {
    sendError(response, 401, 'ticket_expired', 'CreaOne 模型路由票据已过期，请重新发送');
    return;
  }
  const prefix = `/creaone-model/${grant.lease.id}`;
  const incoming = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (!incoming.pathname.startsWith(prefix + '/')) {
    sendError(response, 404, 'route_not_found', '模型路由不存在');
    return;
  }
  const suffix = incoming.pathname.slice(prefix.length);
  if (!allowedEndpoint(grant.protocol, suffix)) {
    sendError(response, 404, 'protocol_endpoint_denied', '该模型连接不支持此接口');
    return;
  }
  if (!allowedMethod(grant.protocol, suffix, request.method)) {
    sendError(response, 405, 'protocol_method_denied', '该模型连接不支持此请求方法');
    return;
  }
  const token = String(request.headers.authorization || '').replace(/^Bearer\s+/iu, '') ||
    String(request.headers['x-api-key'] || '');
  if (!sameToken(token, grant.tokenHash)) {
    sendError(response, 401, 'invalid_ticket', '模型路由票据无效');
    return;
  }
  if (++grant.requests > (grant.maxRequests ?? 120)) {
    sendError(response, 429, 'ticket_request_limit', '本次任务的模型路由请求次数已达上限');
    return;
  }
  if (grant.activeRequests >= Math.max(1, grant.maxConcurrent ?? 4)) {
    sendError(response, 429, 'ticket_concurrency_limit', '该模型路由的并发请求已达上限');
    return;
  }
  grant.activeRequests++;
  const controller = new AbortController();
  grant.controllers.add(controller);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    grant.controllers.delete(controller);
    grant.activeRequests--;
  };
  response.once('finish', release);
  response.once('close', release);
  const destination = upstreamUrl(grant.baseUrl, suffix, incoming.search);
  if (destination.origin === new URL(baseUrl).origin) {
    sendError(response, 400, 'relay_loop', '模型连接不能指向 CreaOne 的本机模型转发地址');
    return;
  }
  let body: Buffer;
  try {
    body = await requestBody(request);
  } catch (error) {
    sendError(response, 413, 'request_too_large', error instanceof Error && error.message === 'REQUEST_TOO_LARGE'
      ? '模型请求超过本机转发大小上限' : '无法读取模型请求');
    return;
  }
  if (body.length && (request.method === 'POST' || request.method === 'PUT')) {
    try {
      const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.model !== 'string') {
        throw new Error('invalid model');
      }
      if (parsed.model !== grant.modelId) {
        sendError(response, 403, 'model_not_allowed', '该模型路由只允许已确认的模型');
        return;
      }
    } catch {
      sendError(response, 400, 'invalid_json', '模型请求正文无效或缺少模型名');
      return;
    }
  }
  response.once('close', () => {
    if (!response.writableEnded) controller.abort();
  });
  request.once('aborted', () => controller.abort());
  try {
    const upstream = await fetch(destination, {
      method: request.method, headers: upstreamHeaders(grant.protocol, grant, request),
      body: body.length && request.method !== 'GET' && request.method !== 'HEAD'
        ? Uint8Array.from(body) : undefined,
      redirect: 'manual', signal: controller.signal,
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      sendError(response, 502, 'redirect_blocked', '上游要求重定向，已阻止以免把凭据发送到其他地址');
      return;
    }
    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    response.writeHead(upstream.status, {
      'content-type': contentType,
      'cache-control': upstream.headers.get('cache-control') || 'no-store',
      'x-creaone-model-relay': '1',
    });
    response.flushHeaders();
    let bytes = 0;
    if (upstream.body) {
      for await (const chunk of upstream.body) {
        bytes += chunk.byteLength;
        if (bytes > maxResponseBytes) {
          controller.abort();
          sendError(response, 502, 'response_too_large', '模型响应超过本机转发大小上限');
          return;
        }
        if (!response.write(chunk)) await new Promise<void>(resolve => response.once('drain', resolve));
      }
    }
    response.end();
  } catch (error) {
    if (!controller.signal.aborted) {
      sendError(response, 502, 'upstream_unavailable', '无法连接配置的模型服务');
    } else {
      response.destroy();
    }
  }
}

export async function startLocalModelRelay(): Promise<LocalModelRelay> {
  const grants = new Map<string, Grant>();
  let baseUrl = '';
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    const match = /^\/creaone-model\/([^/]+)/u.exec(path);
    const grant = match ? grants.get(match[1]) : undefined;
    if (!grant) {
      sendError(response, 404, 'route_not_found', '模型路由不存在或已失效');
      return;
    }
    void forward(grant, request, response, baseUrl);
  });
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [id, grant] of grants) {
      if (grant.expiresAt > now) continue;
      for (const controller of grant.controllers) controller.abort();
      grants.delete(id);
    }
  }, 60_000);
  cleanup.unref();
  return {
    issue(input) {
      const id = randomUUID();
      const token = randomBytes(32).toString('base64url');
      const expiresAt = Date.now() + Math.max(60_000, Math.min(input.ttlMs ?? 2 * 60 * 60_000, 12 * 60 * 60_000));
      const lease: RelayLease = {
        id, token, baseUrl: `${baseUrl}/creaone-model/${id}`,
        identity: JSON.stringify([input.connectionId, input.revision, input.protocol, input.baseUrl.replace(/\/+$/u, ''), input.modelId]),
        protocol: input.protocol, modelId: input.modelId, expiresAt,
      };
      grants.set(id, {
        ...input, lease, expiresAt, requests: 0, activeRequests: 0, controllers: new Set(),
        tokenHash: Buffer.from(randomUUID()), // replaced immediately below so the raw token is never retained
      });
      const grant = grants.get(id)!;
      grant.tokenHash = Buffer.from(token);
      return lease;
    },
    revoke(id) {
      const grant = grants.get(id);
      for (const controller of grant?.controllers ?? []) controller.abort();
      grants.delete(id);
    },
    async close() {
      clearInterval(cleanup);
      for (const grant of grants.values()) {
        for (const controller of grant.controllers) controller.abort();
      }
      grants.clear();
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
