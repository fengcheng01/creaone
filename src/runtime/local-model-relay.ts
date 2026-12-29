import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isLoopbackHostHeader, isLoopbackOrUnspecifiedHost, listenLoopback } from '../platform/loopback.ts';
import type { AgentModelAuthMode, AgentModelProtocol, ModelCheckErrorKind } from '../shared/contract.ts';
import {
  anthropicSseFromChatResponse, anthropicToChatCompletionRequest, BoundedChatReasoningCache,
  chatCompletionToAnthropic, estimateAnthropicInputTokens, ModelProtocolBridgeError,
} from './anthropic-chat-bridge.ts';
import { ModelStreamTelemetry } from './model-stream-telemetry.ts';
import type { PromptCacheDiagnosticsStore } from './prompt-cache-diagnostics.ts';
import {
  BudgetExhaustedError, type TaskBudgetContext, type TaskBudgetLedger, type TaskBudgetReservation,
} from './task-budget.ts';
import type { ModelMetricEvent } from './telemetry.ts';

const maxRequestBytes = 16 * 1024 * 1024;
const maxResponseBytes = 128 * 1024 * 1024;
const upstreamIdleTimeoutMs = 5 * 60_000;

function isSameRelayEndpoint(destination: URL, relayBaseUrl: string): boolean {
  const relay = new URL(relayBaseUrl);
  const relayPort = Number(relay.port || (relay.protocol === 'https:' ? 443 : 80));
  const destPort = Number(destination.port || (destination.protocol === 'https:' ? 443 : 80));
  return isLoopbackOrUnspecifiedHost(destination.hostname) && destPort === relayPort;
}

function attachUpstreamIdleWatchdog(controller: AbortController, timeoutMs = upstreamIdleTimeoutMs) {
  let timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  return {
    reset() {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref();
    },
    stop() {
      clearTimeout(timer);
    },
  };
}

export interface RelayGrantInput {
  connectionId: string;
  revision: string;
  protocol: AgentModelProtocol;
  /** 上游实际协议；省略时与 protocol 相同。Claude Code 的 Chat Completions 转换会在这里区分。 */
  upstreamProtocol?: AgentModelProtocol;
  baseUrl: string;
  apiKey: string;
  authMode: AgentModelAuthMode;
  modelId: string;
  ttlMs?: number;
  maxRequests?: number;
  maxCountRequests?: number;
  maxConcurrent?: number;
  /** 仅在本次轮次凭据内使用的请求级遥测回调；不携带上游凭据或响应正文。 */
  onMetric?: (event: ModelMetricEvent) => void;
  /** 统一逻辑任务预算账本与上下文；提供后每个生成请求在发往上游前执行原子预留和流式对账。 */
  budgetLedger?: TaskBudgetLedger;
  budgetContext?: TaskBudgetContext;
  /** 可选的脱敏前缀诊断记录器（仅保存分段长度和短摘要）。 */
  prefixDiagnostics?: PromptCacheDiagnosticsStore;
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

type Grant = Omit<RelayGrantInput, 'upstreamProtocol'> & {
  upstreamProtocol: AgentModelProtocol;
  lease: RelayLease;
  tokenHash: Buffer;
  expiresAt: number;
  generationRequests: number;
  countRequests: number;
  activeRequests: number;
  requestSequence: number;
  controllers: Set<AbortController>;
  reasoningCache: BoundedChatReasoningCache;
  /** 中段 system 角色适配模式：默认原位保留，遇严格上游拒绝时语义等价合并至首部 system（绝不降权为 user）。 */
  midSystemMode?: 'preserve' | 'merge_leading_system';
};

function sendError(response: ServerResponse, status: number, code: string, message: string, extraHeaders?: Record<string, string>) {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-creaone-relay-failure': code,
    ...(extraHeaders ?? {}),
  });
  response.end(JSON.stringify({ error: { type: 'creaone_model_relay', code, message } }));
}

function safeErrorMessage(message: string, apiKey: string) {
  return apiKey ? message.replaceAll(apiKey, '••••••••') : message;
}

function errorMessage(text: string, apiKey: string, fallback: string) {
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: unknown } | string; message?: unknown;
    } | null;
    const value = typeof parsed?.error === 'string' ? parsed.error
      : typeof parsed?.error?.message === 'string' ? parsed.error.message
        : typeof parsed?.message === 'string' ? parsed.message : '';
    if (value.trim()) return safeErrorMessage(value.trim().slice(0, 2_000), apiKey);
  } catch {
    if (text.trim()) return safeErrorMessage(text.trim().slice(0, 2_000), apiKey);
  }
  return fallback;
}

function anthropicErrorType(status: number) {
  if (status === 400 || status === 404 || status === 413 || status === 422) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 529) return 'overloaded_error';
  return 'api_error';
}

function sendAnthropicError(
  response: ServerResponse, status: number, message: string, type = anthropicErrorType(status),
  relayFailure?: RelayFailureCode | 'task_budget_exhausted' | 'ticket_request_limit' | 'ticket_count_limit' | 'ticket_concurrency_limit',
  extraHeaders?: Record<string, string>,
) {
  if (response.headersSent) {
    response.end();
    return;
  }
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    ...(relayFailure ? { 'x-creaone-relay-failure': relayFailure } : {}),
    ...(extraHeaders ?? {}),
  });
  response.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

/** 转发器自己判定的失败（不是上游的应答）。连接测试据此还原真实原因，不把它当成上游报错。 */
export type RelayFailureCode = 'redirect_blocked' | 'upstream_unavailable' | 'invalid_upstream_response' | 'response_too_large' | 'relay_loop';

const relayFailureKinds: Record<RelayFailureCode, ModelCheckErrorKind> = {
  redirect_blocked: 'protocol_incompatible',
  upstream_unavailable: 'network',
  invalid_upstream_response: 'invalid_response',
  response_too_large: 'invalid_response',
  relay_loop: 'protocol_incompatible',
};

export function relayFailureKind(code: string): ModelCheckErrorKind | undefined {
  return Object.hasOwn(relayFailureKinds, code) ? relayFailureKinds[code as RelayFailureCode] : undefined;
}

function sameToken(left: string, expected: Buffer) {
  if (!left) return false;
  const actual = createHash('sha256').update(left).digest();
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
  // CreaOne 的供应商地址可能以 /v1 或其他版本段（如 /v3、/v4）结尾，而客户端固定发 /v1/...。
  // 只去掉一份版本段，其余路径必须来自上面的协议白名单。
  const suffix = /\/v\d+(?:alpha|beta)?$/iu.test(basePath) && path.startsWith('/v1/') ? path.slice(3) : path;
  upstream.pathname = basePath + suffix;
  upstream.search = search;
  upstream.hash = '';
  return upstream;
}

function providerEndpoint(baseUrl: string, endpoint: string) {
  const upstream = new URL(baseUrl);
  const basePath = upstream.pathname.replace(/\/+$/u, '');
  upstream.pathname = basePath + '/' + endpoint.replace(/^\/+|\/+$/gu, '');
  upstream.search = '';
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

function chatUpstreamHeaders(grant: Grant) {
  const headers: Record<string, string> = {
    accept: 'text/event-stream, application/json',
    'content-type': 'application/json',
  };
  if (grant.apiKey) {
    if (grant.authMode === 'x-api-key') headers['x-api-key'] = grant.apiKey;
    else headers.authorization = 'Bearer ' + grant.apiKey;
  }
  return headers;
}

async function boundedText(response: Response, maxBytes: number) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error('RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total).toString('utf8');
}

/** 等待响应可继续写入；若对端断开或请求已中止则立即返回 false，避免 drain 永远悬挂。 */
function waitForDrain(response: ServerResponse, signal: AbortSignal): Promise<boolean> {
  if (response.destroyed || response.writableEnded || signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    const finish = (ok: boolean) => {
      response.off('drain', onDrain);
      response.off('close', onDone);
      response.off('error', onDone);
      signal.removeEventListener('abort', onDone);
      resolve(ok);
    };
    const onDrain = () => finish(true);
    const onDone = () => finish(false);
    response.once('drain', onDrain);
    response.once('close', onDone);
    response.once('error', onDone);
    signal.addEventListener('abort', onDone, { once: true });
  });
}

async function writeResponseBody(response: ServerResponse, body: AsyncIterable<string>, signal: AbortSignal) {
  for await (const chunk of body) {
    if (response.destroyed || response.writableEnded || signal.aborted) break;
    if (!response.write(chunk) && !(await waitForDrain(response, signal))) break;
  }
}

async function forwardAnthropicToChat(
  grant: Grant, response: ServerResponse, baseUrl: string,
  parsedBody: Record<string, unknown>, suffix: string, controller: AbortController,
  requestId?: string, reservation?: TaskBudgetReservation,
) {
  if (suffix === '/v1/messages/count_tokens') {
    const body = JSON.stringify({ input_tokens: estimateAnthropicInputTokens(parsedBody) });
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(body);
    return;
  }
  const initialMode = grant.midSystemMode ?? 'preserve';
  let chatBody: Record<string, unknown>;
  try {
    chatBody = anthropicToChatCompletionRequest(parsedBody, grant.modelId, grant.reasoningCache, {
      midSystemMode: initialMode,
    });
  } catch (error) {
    reservation?.cancel();
    if (error instanceof ModelProtocolBridgeError) {
      sendAnthropicError(response, error.status, error.message, error.type);
      return;
    }
    sendAnthropicError(response, 400, '无法转换 Claude Code 模型请求');
    return;
  }
  const hasMidSystem = (chatBody.messages as Array<{ role?: string }> | undefined)?.some(
    (msg, index) => index > 0 && msg.role === 'system',
  ) ?? false;
  const destination = providerEndpoint(grant.baseUrl, 'chat/completions');
  if (isSameRelayEndpoint(destination, baseUrl)) {
    reservation?.cancel();
    sendAnthropicError(response, 400, '模型连接不能指向 CreaOne 的本机模型转发地址', 'invalid_request_error', 'relay_loop');
    return;
  }
  let activeReservation = reservation;
  let activeRequestId = requestId;
  const extractMaxOutputTokens = (body: Record<string, unknown>) => {
    const raw = body.max_tokens ?? body.max_completion_tokens;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : undefined;
  };
  const recordPrefix = (protocolBody: Record<string, unknown>, reqId?: string, protocolFallback?: string) => {
    if (grant.prefixDiagnostics && grant.budgetContext) {
      grant.prefixDiagnostics.record({
        logicalTaskId: grant.budgetContext.logicalTaskId,
        requestId: reqId ?? `${grant.lease.id}:bridge`,
        protocol: 'openai-chat-completions',
        phase: grant.budgetContext.phase,
        stageId: grant.budgetContext.stageId,
        modelId: grant.modelId,
        modelSource: 'creaone',
        connectionIdentity: grant.lease.identity,
        ...(protocolFallback ? { protocolFallback } : {}),
        body: protocolBody,
      });
    }
  };
  recordPrefix(chatBody, activeRequestId, initialMode === 'merge_leading_system' ? 'merge_leading_system' : undefined);
  const watchdog = attachUpstreamIdleWatchdog(controller);
  let lastUsage: import('./usage-normalize.ts').NormalizedUsageSnapshot | undefined;
  let bridgeActualModelId: string | undefined;
  const bridgeModelPattern = /"model"\s*:\s*"([^"]{1,160})"/u;
  const bridgeTextDecoder = new TextDecoder();
  const makeTelemetry = (reqId?: string) => ((reqId && grant.onMetric) || activeReservation
    ? new ModelStreamTelemetry(
        reqId ?? `${grant.lease.id}:bridge`,
        grant.upstreamProtocol,
        event => { if (reqId && grant.onMetric) grant.onMetric(event); },
        'relay',
        snapshot => {
          lastUsage = snapshot;
          activeReservation?.updateStream(snapshot);
        },
      )
    : undefined);
  let telemetry = makeTelemetry(activeRequestId);
  let outcome: 'complete' | 'cancelled' | 'error' = 'complete';
  try {
    if (activeRequestId && grant.onMetric) grant.onMetric({ type: 'start', requestId: activeRequestId, source: 'relay' });
    let upstream = await fetch(destination, {
      method: 'POST', headers: chatUpstreamHeaders(grant), redirect: 'manual',
      body: JSON.stringify(chatBody), signal: controller.signal,
    });
    watchdog.reset();
    if (upstream.status >= 300 && upstream.status < 400) {
      outcome = 'error';
      await upstream.body?.cancel();
      sendAnthropicError(response, 502, '上游要求重定向，已阻止以免把凭据发送到其他地址', 'api_error', 'redirect_blocked');
      return;
    }
    if (!upstream.ok && hasMidSystem && initialMode === 'preserve' && (upstream.status === 400 || upstream.status === 422)) {
      let rejectText = '';
      try { rejectText = await boundedText(upstream, 256 * 1024); } catch {
        await upstream.body?.cancel();
      }
      const rejectsMidSystem = /system.*(only|first|beginning|start|not allowed|unsupported|invalid)|role.*system|non-leading\s+system/iu.test(rejectText);
      if (rejectsMidSystem) {
        // 先如实结算第 1 次已发往上游的失败请求（绝不让第 2 次 HTTP 重试绕过请求预算！）。
        telemetry?.end('error');
        if (activeReservation) {
          activeReservation.settle({
            requestId: activeRequestId,
            source: 'relay',
            cacheReported: false,
            outcome: 'error',
          });
          activeReservation = undefined;
        }
        grant.midSystemMode = 'merge_leading_system';
        const hasLedgerControl = Boolean(grant.budgetLedger && grant.budgetContext);
        const retryRequestId = `${grant.lease.id}:${++grant.requestSequence}`;
        if (hasLedgerControl) {
          const estInput = Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(parsedBody), 'utf8') / 4));
          try {
            activeReservation = grant.budgetLedger!.reserveRequest(
              { ...grant.budgetContext!, connectionIdentity: grant.lease.identity },
              {
                requestId: retryRequestId,
                estimatedInputTokens: estInput,
                maxOutputTokens: extractMaxOutputTokens(parsedBody),
              },
            );
          } catch (error) {
            if (error instanceof BudgetExhaustedError) {
              sendAnthropicError(response, 429, error.message, 'rate_limit_error', 'task_budget_exhausted');
              return;
            }
            throw error;
          }
        }
        const enforceLeaseLimit = !hasLedgerControl || grant.maxRequests !== undefined;
        if (enforceLeaseLimit && grant.generationRequests >= Math.max(1, grant.maxRequests ?? 120)) {
          activeReservation?.cancel();
          activeReservation = undefined;
          sendAnthropicError(response, 429, '本次任务的模型生成请求次数已达上限', 'rate_limit_error', 'ticket_request_limit');
          return;
        }
        grant.generationRequests++;
        activeRequestId = retryRequestId;
        lastUsage = undefined;
        telemetry = makeTelemetry(activeRequestId);
        // 严格上游拒绝中段 system：语义等价合并至首部 system（绝不降权成 user），诚实接受前缀重建。
        chatBody = anthropicToChatCompletionRequest(parsedBody, grant.modelId, grant.reasoningCache, {
          midSystemMode: 'merge_leading_system',
        });
        recordPrefix(chatBody, activeRequestId, 'merge_leading_system');
        if (activeRequestId && grant.onMetric) grant.onMetric({ type: 'start', requestId: activeRequestId, source: 'relay' });
        upstream = await fetch(destination, {
          method: 'POST', headers: chatUpstreamHeaders(grant), redirect: 'manual',
          body: JSON.stringify(chatBody), signal: controller.signal,
        });
        watchdog.reset();
        if (upstream.status >= 300 && upstream.status < 400) {
          outcome = 'error';
          await upstream.body?.cancel();
          sendAnthropicError(response, 502, '上游要求重定向，已阻止以免把凭据发送到其他地址', 'api_error', 'redirect_blocked');
          return;
        }
      } else {
        outcome = 'error';
        const retryAfter = upstream.headers.get('retry-after');
        const extraHeaders: Record<string, string> = {};
        if (retryAfter) extraHeaders['retry-after'] = retryAfter;
        sendAnthropicError(
          response, upstream.status,
          errorMessage(rejectText, grant.apiKey, `模型服务返回 HTTP ${upstream.status}`),
          anthropicErrorType(upstream.status),
          undefined,
          extraHeaders,
        );
        return;
      }
    }
    if (!upstream.ok) {
      outcome = 'error';
      const retryAfter = upstream.headers.get('retry-after');
      const extraHeaders: Record<string, string> = {};
      if (retryAfter) extraHeaders['retry-after'] = retryAfter;
      if (upstream.status === 429) extraHeaders['x-creaone-upstream-status'] = '429';
      let text = '';
      try { text = await boundedText(upstream, 256 * 1024); } catch {
        await upstream.body?.cancel();
      }
      sendAnthropicError(
        response, upstream.status,
        errorMessage(text, grant.apiKey, `模型服务返回 HTTP ${upstream.status}`),
        anthropicErrorType(upstream.status),
        undefined,
        extraHeaders,
      );
      return;
    }
    if (parsedBody.stream !== true) {
      let text: string;
      try {
        text = await boundedText(upstream, maxResponseBytes);
        telemetry?.feed(text);
        const matchedModel = bridgeModelPattern.exec(text)?.[1]?.trim();
        if (matchedModel && matchedModel !== grant.modelId && !matchedModel.startsWith('auto/') && !matchedModel.startsWith('group/')) {
          bridgeActualModelId = matchedModel;
        }
      } catch {
        outcome = 'error';
        sendAnthropicError(response, 502, '模型响应超过协议转换大小上限', 'api_error', 'response_too_large');
        return;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch {
        outcome = 'error';
        sendAnthropicError(response, 502, '模型服务返回了无法解析的响应', 'api_error', 'invalid_upstream_response');
        return;
      }
      let translated: Record<string, unknown>;
      try {
        translated = chatCompletionToAnthropic(parsed, grant.modelId, grant.reasoningCache);
      } catch (error) {
        outcome = 'error';
        sendAnthropicError(
          response, error instanceof ModelProtocolBridgeError ? error.status : 502,
          error instanceof Error ? safeErrorMessage(error.message, grant.apiKey) : '模型服务响应转换失败',
        );
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify(translated));
      return;
    }
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store',
      'x-creaone-model-relay': '1',
    });
    response.flushHeaders();
    try {
      await writeResponseBody(response, anthropicSseFromChatResponse(
        upstream, grant.modelId, controller.signal, maxResponseBytes, grant.reasoningCache,
        chunk => {
          telemetry?.feed(chunk);
          if (!bridgeActualModelId) {
            const snippet = typeof chunk === 'string'
              ? chunk
              : bridgeTextDecoder.decode(chunk, { stream: false });
            const matchedModel = bridgeModelPattern.exec(snippet)?.[1]?.trim();
            if (matchedModel && matchedModel !== grant.modelId && !matchedModel.startsWith('auto/') && !matchedModel.startsWith('group/')) {
              bridgeActualModelId = matchedModel;
            }
          }
        },
      ), controller.signal);
      if (controller.signal.aborted || response.destroyed) outcome = 'cancelled';
      response.end();
    } catch (error) {
      if (controller.signal.aborted || response.destroyed) {
        outcome = 'cancelled';
        response.destroy();
        return;
      }
      outcome = 'error';
      const message = safeErrorMessage(
        error instanceof Error ? error.message : '模型响应转换失败', grant.apiKey,
      );
      response.write(`event: error\ndata: ${JSON.stringify({
        type: 'error', error: { type: 'api_error', message },
      })}\n\n`);
      response.end();
    }
  } catch {
    outcome = controller.signal.aborted ? 'cancelled' : 'error';
    if (controller.signal.aborted || response.destroyed) {
      response.destroy();
      return;
    }
    sendAnthropicError(response, 502, '无法连接配置的模型服务', 'api_error', 'upstream_unavailable');
  } finally {
    watchdog.stop();
    telemetry?.end(outcome);
    if (activeReservation) {
      activeReservation.settle({
        requestId: activeRequestId,
        source: 'relay',
        ...(bridgeActualModelId ? { actualModelId: bridgeActualModelId } : {}),
        ...(lastUsage ? {
          inputTokens: lastUsage.inputTokens,
          uncachedInputTokens: lastUsage.uncachedInputTokens,
          cacheReadInputTokens: lastUsage.cacheReadInputTokens,
          cacheCreationInputTokens: lastUsage.cacheCreationInputTokens,
          outputTokens: lastUsage.outputTokens,
          cacheReported: lastUsage.cacheReported,
          cacheCreationReported: lastUsage.cacheCreationReported,
        } : { cacheReported: false }),
        outcome,
      });
    }
  }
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
  if (isSameRelayEndpoint(destination, baseUrl)) {
    sendError(response, 400, 'relay_loop', '模型连接不能指向 CreaOne 的本机模型转发地址');
    return;
  }
  let body: Buffer;
  let parsedBody: Record<string, unknown> | undefined;
  try {
    body = await requestBody(request);
  } catch (error) {
    sendError(response, 413, 'request_too_large', error instanceof Error && error.message === 'REQUEST_TOO_LARGE'
      ? '模型请求超过本机转发大小上限' : '无法读取模型请求');
    return;
  }
  if (request.method === 'POST' || request.method === 'PUT') {
    try {
      const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.model !== 'string') {
        throw new Error('invalid model');
      }
      if (parsed.model !== grant.modelId) {
        sendError(response, 403, 'model_not_allowed', '该模型路由只允许已确认的模型');
        return;
      }
      parsedBody = parsed;
    } catch {
      sendError(response, 400, 'invalid_json', '模型请求正文无效或缺少模型名');
      return;
    }
  }
  const isCountRequest = suffix === '/v1/messages/count_tokens';
  let reservation: TaskBudgetReservation | undefined;
  let requestId: string | undefined;
  if (isCountRequest) {
    if (grant.countRequests >= Math.max(1, grant.maxCountRequests ?? 600)) {
      sendError(response, 429, 'ticket_count_limit', '本次任务的上下文计数请求次数已达上限');
      return;
    }
    grant.countRequests++;
  } else {
    const hasLedgerControl = Boolean(grant.budgetLedger && grant.budgetContext);
    if (hasLedgerControl) {
      requestId = `${grant.lease.id}:${++grant.requestSequence}`;
      const estimatedInputTokens = Math.max(1, Math.ceil(body.length / 4));
      try {
        const rawMaxOut = parsedBody?.max_tokens ?? parsedBody?.max_completion_tokens;
        const maxOutputTokens = typeof rawMaxOut === 'number' && Number.isFinite(rawMaxOut) && rawMaxOut > 0
          ? Math.trunc(rawMaxOut) : undefined;
        // 由统一任务账本按冷启动保守估算未命中输入与输出费用上限，杜绝穿透。
        reservation = grant.budgetLedger!.reserveRequest(
          { ...grant.budgetContext!, connectionIdentity: grant.lease.identity },
          {
            requestId,
            estimatedInputTokens,
            maxOutputTokens,
          },
        );
      } catch (error) {
        if (error instanceof BudgetExhaustedError) {
          if (grant.protocol === 'anthropic-messages') {
            sendAnthropicError(response, 429, error.message, 'rate_limit_error', 'task_budget_exhausted');
          } else {
            sendError(response, 429, 'task_budget_exhausted', error.message);
          }
          return;
        }
        throw error;
      }
    }
    // 已接入统一任务账本时由任务预算权威管控请求次数，不再被孤立的 120 次租约限制割裂；
    // 未绑定账本（兼容旧单测）或显式指定了租约上限时保留 ticket_request_limit 兜底。
    const enforceLeaseLimit = !hasLedgerControl || grant.maxRequests !== undefined;
    if (enforceLeaseLimit && grant.generationRequests >= Math.max(1, grant.maxRequests ?? 120)) {
      reservation?.cancel();
      sendError(response, 429, 'ticket_request_limit', '本次任务的模型生成请求次数已达上限');
      return;
    }
    grant.generationRequests++;
    requestId ??= !isCountRequest && (grant.onMetric || grant.prefixDiagnostics)
      ? `${grant.lease.id}:${++grant.requestSequence}` : undefined;
  }
  response.once('close', () => {
    if (!response.writableEnded) controller.abort();
  });
  request.once('aborted', () => controller.abort());
  if (grant.upstreamProtocol !== grant.protocol) {
    if (grant.protocol === 'anthropic-messages' && grant.upstreamProtocol === 'openai-chat-completions' &&
        parsedBody) {
      await forwardAnthropicToChat(grant, response, baseUrl, parsedBody, suffix, controller, requestId, reservation);
      return;
    }
    reservation?.cancel();
    sendError(response, 400, 'protocol_bridge_unsupported', '该模型连接暂不支持此协议转换');
    return;
  }
  if (!isCountRequest && grant.prefixDiagnostics && grant.budgetContext && parsedBody) {
    grant.prefixDiagnostics.record({
      logicalTaskId: grant.budgetContext.logicalTaskId,
      requestId: requestId ?? `${grant.lease.id}:direct`,
      protocol: grant.upstreamProtocol,
      phase: grant.budgetContext.phase,
      stageId: grant.budgetContext.stageId,
      modelId: grant.modelId,
      modelSource: 'creaone',
      connectionIdentity: grant.lease.identity,
      body: parsedBody,
    });
  }
  const watchdog = attachUpstreamIdleWatchdog(controller);
  const directRequestId = !isCountRequest && request.method === 'POST' && (grant.onMetric || reservation)
    ? (requestId ?? `${grant.lease.id}:${++grant.requestSequence}`) : undefined;
  let lastUsage: import('./usage-normalize.ts').NormalizedUsageSnapshot | undefined;
  let actualModelId: string | undefined;
  const modelFieldPattern = /"model"\s*:\s*"([^"]{1,160})"/u;
  const textDecoder = new TextDecoder();
  const telemetry = directRequestId
    ? new ModelStreamTelemetry(
        directRequestId,
        grant.upstreamProtocol,
        event => { if (grant.onMetric) grant.onMetric(event); },
        'relay',
        snapshot => {
          lastUsage = snapshot;
          reservation?.updateStream(snapshot);
        },
      )
    : undefined;
  let outcome: 'complete' | 'cancelled' | 'error' = 'complete';
  try {
    if (directRequestId && grant.onMetric) grant.onMetric({ type: 'start', requestId: directRequestId, source: 'relay' });
    const upstream = await fetch(destination, {
      method: request.method, headers: upstreamHeaders(grant.protocol, grant, request),
      body: body.length && request.method !== 'GET' && request.method !== 'HEAD'
        ? Uint8Array.from(body) : undefined,
      redirect: 'manual', signal: controller.signal,
    });
    watchdog.reset();
    if (!upstream.ok) outcome = 'error';
    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel().catch(() => {});
      sendError(response, 502, 'redirect_blocked', '上游要求重定向，已阻止以免把凭据发送到其他地址');
      return;
    }
    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    const retryAfter = upstream.headers.get('retry-after');
    const passthroughHeaders: Record<string, string> = {
      'content-type': contentType,
      'cache-control': upstream.headers.get('cache-control') || 'no-store',
      'x-creaone-model-relay': '1',
      ...(retryAfter ? { 'retry-after': retryAfter } : {}),
      ...(upstream.status === 429 ? { 'x-creaone-upstream-status': '429' } : {}),
    };
    if (!upstream.ok && grant.apiKey) {
      let text = '';
      try { text = await boundedText(upstream, 256 * 1024); } catch {
        await upstream.body?.cancel().catch(() => {});
      }
      const sanitized = safeErrorMessage(text, grant.apiKey);
      response.writeHead(upstream.status, passthroughHeaders);
      response.end(sanitized);
      return;
    }
    response.writeHead(upstream.status, passthroughHeaders);
    response.flushHeaders();
    let bytes = 0;
    if (upstream.body) {
      for await (const chunk of upstream.body) {
        watchdog.reset();
        telemetry?.feed(chunk);
        if (!actualModelId && bytes < 64 * 1024) {
          const snippet = textDecoder.decode(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk), { stream: false });
          const matchedModel = modelFieldPattern.exec(snippet)?.[1]?.trim();
          if (matchedModel && matchedModel !== grant.modelId && !matchedModel.startsWith('auto/') && !matchedModel.startsWith('group/')) {
            actualModelId = matchedModel;
          }
        }
        bytes += chunk.byteLength;
        if (bytes > maxResponseBytes) {
          outcome = 'error';
          controller.abort();
          sendError(response, 502, 'response_too_large', '模型响应超过本机转发大小上限');
          return;
        }
        if (response.destroyed || response.writableEnded || controller.signal.aborted) break;
        if (!response.write(chunk) && !(await waitForDrain(response, controller.signal))) break;
      }
    }
    if (controller.signal.aborted || response.destroyed) outcome = 'cancelled';
    response.end();
  } catch (error) {
    outcome = controller.signal.aborted ? 'cancelled' : 'error';
    if (!controller.signal.aborted) {
      sendError(response, 502, 'upstream_unavailable', '无法连接配置的模型服务');
    } else {
      response.destroy();
    }
  } finally {
    watchdog.stop();
    telemetry?.end(outcome);
    if (reservation) {
      reservation.settle({
        requestId: directRequestId,
        source: 'relay',
        ...(actualModelId ? { actualModelId } : {}),
        ...(lastUsage ? {
          inputTokens: lastUsage.inputTokens,
          uncachedInputTokens: lastUsage.uncachedInputTokens,
          cacheReadInputTokens: lastUsage.cacheReadInputTokens,
          cacheCreationInputTokens: lastUsage.cacheCreationInputTokens,
          outputTokens: lastUsage.outputTokens,
          cacheReported: lastUsage.cacheReported,
          cacheCreationReported: lastUsage.cacheCreationReported,
        } : { cacheReported: false }),
        outcome,
      });
    }
  }
}

export async function startLocalModelRelay(): Promise<LocalModelRelay> {
  const grants = new Map<string, Grant>();
  let baseUrl = '';
  let listeningPort = 0;
  const server = createServer((request, response) => {
    if (!isLoopbackHostHeader(request.headers.host, listeningPort)) {
      sendError(response, 403, 'invalid_host', '不允许的请求主机头');
      return;
    }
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
  await listenLoopback(server);
  listeningPort = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${listeningPort}`;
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
      const upstreamProtocol = input.upstreamProtocol ?? input.protocol;
      const lease: RelayLease = {
        id, token, baseUrl: `${baseUrl}/creaone-model/${id}`,
        identity: JSON.stringify([
          input.connectionId, input.revision, input.protocol,
          ...(upstreamProtocol === input.protocol ? [] : [upstreamProtocol]),
          input.baseUrl.replace(/\/+$/u, ''), input.modelId,
        ]),
        protocol: input.protocol, modelId: input.modelId, expiresAt,
      };
      grants.set(id, {
        ...input, upstreamProtocol,
        lease, expiresAt, generationRequests: 0, countRequests: 0, activeRequests: 0, requestSequence: 0,
        controllers: new Set(),
        reasoningCache: new BoundedChatReasoningCache(),
        tokenHash: createHash('sha256').update(token).digest(),
      });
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
