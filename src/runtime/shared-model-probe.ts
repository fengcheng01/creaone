import type { SharedModelLease } from './shared-model-router.ts';
import type { ModelCheckOutcome } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import { relayFailureKind } from './local-model-relay.ts';
import {
  emptyModelCheckPhases, failModelCheckPhase, httpFailure, modelCheckFailed, modelCheckPassed, modelCheckPrompt,
  modelCheckToolName, pingArgsValid, streamEventFailure, transportFailure,
} from './model-check.ts';
import type { ModelCheckFailure } from './model-check.ts';

/**
 * 外部 Agent 使用的链路：经本机转发器按实际协议发请求（含协议转换），依次验证可达、流式与工具调用。
 * 工具只校验名称与参数，工具结果由这里直接回填，不执行任何动作。
 */
const requestTimeoutMs = 30_000;
const maxErrorBodyBytes = 16 * 1024;

type SseEvent = { event: string; data: Record<string, unknown> };
export type SharedProbeReply =
  | { ok: true; events: SseEvent[]; headersAt: number; endedAt: number }
  /** headersAt：转发器应答的时间；请求没等到应答时缺省。 */
  | { ok: false; failure: ModelCheckFailure; headersAt?: number };

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function responseEvents(response: Response, signal: AbortSignal): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  const reader = response.body?.getReader();
  if (!reader) throw new ApiError(50201, '模型服务返回了空响应');
  const decoder = new TextDecoder();
  let complete = '';
  let bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024) throw new ApiError(50201, '模型连接测试响应过大');
      complete += decoder.decode(value, { stream: true });
    }
    complete += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  // 响应最多 2 MiB，统一在完整字节解码后再切事件，CR 与 LF 跨网络分块也不会破坏边界。
  for (const block of complete.replace(/\r\n?/gu, '\n').split('\n\n')) {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (!data.length) continue;
    const text = data.join('\n');
    if (text === '[DONE]') continue;
    try { events.push({ event, data: object(JSON.parse(text)) }); } catch {
      throw new ApiError(50201, '模型服务返回了无法解析的流式事件');
    }
  }
  return events;
}

/** 只为分类读取一小段错误正文；流式限量避免异常响应引发 OOM。 */
async function boundedText(response: Response, signal: AbortSignal) {
  try {
    const reader = response.body?.getReader();
    if (!reader) return (await response.text()).slice(0, maxErrorBodyBytes);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxErrorBodyBytes) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxErrorBodyBytes - total;
        if (value.byteLength >= remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total).toString('utf8');
  } catch {
    signal.throwIfAborted();
    return '';
  }
}

/** 转发器自己判定失败时（票据、限额、上游连不上等）带有固定标记，不能当成上游的应答。 */
function forwardedFailure(status: number, body: string, relayFailure: string | null): ModelCheckFailure {
  let kind = relayFailureKind(relayFailure ?? '');
  let message = 'CreaOne 本机转发器未能完成这次测试请求';
  if (!kind) {
    try {
      const error = object(object(JSON.parse(body)).error);
      if (error.type === 'creaone_model_relay') {
        kind = relayFailureKind(String(error.code ?? '')) ?? 'unknown';
        message = 'CreaOne 本机转发器未放行这次测试请求';
      }
    } catch { /* 不是转发器自己的错误格式，按上游状态码分类。 */ }
  }
  if (!kind) return httpFailure(status, body);
  // 上游连不上时请求没有得到上游的任何应答：记在「连接可达」，而不是当成上游报错。
  return { kind, message, ...(kind === 'network' ? { beforeResponse: true as const } : {}) };
}

export async function postSharedProbe(lease: SharedModelLease, body: Record<string, unknown>, signal: AbortSignal, timeoutMs = requestTimeoutMs): Promise<SharedProbeReply> {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let response: Response;
  const endpoint = lease.protocol === 'anthropic-messages'
    ? '/v1/messages'
    : lease.protocol === 'openai-responses'
      ? '/v1/responses'
      : '/v1/chat/completions';
  try {
    response = await fetch(lease.baseUrl + endpoint, {
      method: 'POST', signal: requestSignal, redirect: 'manual',
      headers: {
        authorization: 'Bearer ' + lease.token, 'content-type': 'application/json',
        accept: 'text/event-stream', ...(lease.protocol === 'anthropic-messages' ? { 'anthropic-version': '2023-06-01' } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    return { ok: false, failure: transportFailure(error, signal) };
  }
  const headersAt = Date.now();
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => {});
    return {
      ok: false, headersAt,
      failure: { kind: 'protocol_incompatible', message: '上游要求重定向，已阻止以免把凭据发送到其他地址' },
    };
  }
  if (!response.ok) {
    const text = await boundedText(response, signal);
    return {
      ok: false, headersAt,
      failure: forwardedFailure(response.status, text, response.headers.get('x-creaone-relay-failure')),
    };
  }
  if (!/text\/event-stream/iu.test(response.headers.get('content-type') || '')) {
    void response.body?.cancel().catch(() => {});
    return { ok: false, headersAt, failure: { kind: 'protocol_incompatible', message: '接口未返回协议要求的 SSE 流' } };
  }
  try {
    const events = await responseEvents(response, signal);
    return { ok: true, events, headersAt, endedAt: Date.now() };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, headersAt, failure: { kind: 'invalid_response', message: error.message } };
    signal.throwIfAborted();
    // 响应头已收到，流在读取途中断开或超时。
    return {
      ok: false, headersAt,
      failure: { kind: requestSignal.aborted ? 'timeout' : 'invalid_response', message: '流式响应中途断开，没有正常结束' },
    };
  }
}

const pingSchema = {
  type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false,
};
const pingTool = {
  name: modelCheckToolName,
  description: 'CreaOne 连接测试专用无副作用工具，只返回确认信息。',
  input_schema: pingSchema,
};
const responsesTool = { type: 'function', name: modelCheckToolName, description: pingTool.description, parameters: pingSchema, strict: true };
const chatCompletionsTool = {
  type: 'function',
  function: { name: modelCheckToolName, description: pingTool.description, parameters: pingSchema },
};

export interface SharedStreamView {
  /** 流里出现过内容（文本、工具调用或内容块），而不是只有心跳与结束帧。 */
  content: boolean;
  /** 协议规定的正常结束事件。 */
  terminal: boolean;
  text: string;
  errorText?: string;
  toolCall?: { id: string; argumentsText: string };
}

export function anthropicStreamView(events: SseEvent[]): SharedStreamView {
  const view: SharedStreamView = { content: false, terminal: false, text: '' };
  let argumentsText = '';
  for (const frame of events) {
    if (frame.event === 'error' || frame.data.type === 'error') {
      view.errorText ??= JSON.stringify(frame.data.error ?? frame.data);
      continue;
    }
    const block = object(frame.data.content_block);
    const delta = object(frame.data.delta);
    if (frame.event === 'message_stop' || frame.data.type === 'message_stop') view.terminal = true;
    if (frame.data.type === 'content_block_start' || block.type || delta.text || delta.partial_json) view.content = true;
    if (block.type === 'tool_use' && block.name === modelCheckToolName) {
      view.toolCall = { id: typeof block.id === 'string' ? block.id : '', argumentsText: '' };
    }
    if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') argumentsText += delta.partial_json;
    if (typeof delta.text === 'string') view.text += delta.text;
  }
  if (view.toolCall) view.toolCall.argumentsText = argumentsText;
  return view;
}

export function responsesStreamView(events: SseEvent[]): SharedStreamView {
  const view: SharedStreamView = { content: false, terminal: false, text: '' };
  const chunks: string[] = [];
  const contentText = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const raw of value) {
      const item = object(raw);
      if ((item.type === 'output_text' || item.type === 'text') && typeof item.text === 'string') {
        chunks.push(item.text);
      } else if (Array.isArray(item.content)) {
        contentText(item.content);
      }
    }
  };
  for (const frame of events) {
    const type = frame.event === 'error' ? 'error' : String(frame.data.type ?? frame.event);
    if (type === 'error' || type === 'response.failed') {
      view.errorText ??= JSON.stringify(frame.data.error ?? object(frame.data.response).error ?? frame.data);
      continue;
    }
    const item = object(frame.data.item);
    const output = object(frame.data.response).output;
    if (type === 'response.completed') view.terminal = true;
    if (type.startsWith('response.output') || type.startsWith('response.content_part') ||
        type.startsWith('response.function_call_arguments') || type.startsWith('response.reasoning') ||
        type.startsWith('response.refusal') || item.type || (Array.isArray(output) && output.length)) view.content = true;
    if (item.type === 'message') contentText(item.content);
    contentText(output);
    if (type === 'response.output_text.delta' && typeof frame.data.delta === 'string') chunks.push(frame.data.delta);
    for (const candidate of [item, ...(Array.isArray(output) ? output.map(object) : [])]) {
      if (candidate.type === 'function_call' && candidate.name === modelCheckToolName) {
        view.toolCall = {
          id: typeof candidate.call_id === 'string' ? candidate.call_id : view.toolCall?.id ?? '',
          argumentsText: typeof candidate.arguments === 'string' ? candidate.arguments : view.toolCall?.argumentsText ?? '',
        };
      }
    }
  }
  view.text = chunks.join('');
  return view;
}

export function chatCompletionsStreamView(events: SseEvent[]): SharedStreamView {
  const view: SharedStreamView = { content: false, terminal: false, text: '' };
  let callId = '';
  let callName = '';
  let argumentsText = '';
  for (const frame of events) {
    if (frame.event === 'error' || frame.data.error) {
      view.errorText ??= JSON.stringify(frame.data.error ?? frame.data);
      continue;
    }
    const choices = Array.isArray(frame.data.choices) ? frame.data.choices : [];
    const choice = object(choices[0]);
    const finish = choice.finish_reason;
    if (typeof finish === 'string' && finish) view.terminal = true;
    const delta = object(choice.delta);
    if (typeof delta.content === 'string' && delta.content) {
      view.content = true;
      view.text += delta.content;
    }
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) view.content = true;
    if (Array.isArray(delta.tool_calls)) {
      view.content = true;
      for (const raw of delta.tool_calls) {
        const call = object(raw);
        const fn = object(call.function);
        if (typeof call.id === 'string' && call.id) callId = call.id;
        if (typeof fn.name === 'string' && fn.name) callName = fn.name;
        if (typeof fn.arguments === 'string') argumentsText += fn.arguments;
      }
    }
  }
  if (callName === modelCheckToolName) {
    view.toolCall = { id: callId, argumentsText };
  }
  return view;
}

const requests = {
  'anthropic-messages': {
    first: () => ({
      max_tokens: 128, stream: true, tools: [pingTool], tool_choice: { type: 'any' },
      messages: [{ role: 'user', content: modelCheckPrompt }],
    }),
    second: (toolCall: { id: string; argumentsText: string }) => ({
      max_tokens: 128, stream: true, tools: [pingTool], tool_choice: { type: 'auto' },
      messages: [
        { role: 'user', content: modelCheckPrompt },
        { role: 'assistant', content: [{ type: 'tool_use', id: toolCall.id, name: modelCheckToolName, input: { ok: true } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolCall.id, content: '{"ok":true}' }] },
      ],
    }),
  },
  'openai-responses': {
    first: () => ({
      stream: true, store: false, tools: [responsesTool],
      tool_choice: { type: 'function', name: modelCheckToolName },
      input: [{ role: 'user', content: [{ type: 'input_text', text: modelCheckPrompt }] }],
    }),
    second: (toolCall: { id: string; argumentsText: string }) => ({
      stream: true, store: false, tools: [responsesTool],
      input: [
        { role: 'user', content: [{ type: 'input_text', text: modelCheckPrompt }] },
        { type: 'function_call', call_id: toolCall.id, name: modelCheckToolName, arguments: toolCall.argumentsText },
        { type: 'function_call_output', call_id: toolCall.id, output: '{"ok":true}' },
      ],
    }),
  },
  'openai-chat-completions': {
    first: (forced = true) => ({
      stream: true,
      max_tokens: 128,
      tools: [chatCompletionsTool],
      tool_choice: forced ? { type: 'function', function: { name: modelCheckToolName } } : 'auto',
      messages: [{ role: 'user', content: modelCheckPrompt }],
    }),
    second: (toolCall: { id: string; argumentsText: string }) => ({
      stream: true,
      max_tokens: 128,
      tools: [chatCompletionsTool],
      tool_choice: 'auto',
      messages: [
        { role: 'user', content: modelCheckPrompt },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: toolCall.id,
            type: 'function',
            function: { name: modelCheckToolName, arguments: toolCall.argumentsText || '{"ok":true}' },
          }],
        },
        { role: 'tool', tool_call_id: toolCall.id, content: '{"ok":true}' },
      ],
    }),
  },
} as const;

export async function checkSharedModel(lease: SharedModelLease, signal: AbortSignal): Promise<ModelCheckOutcome> {
  const build = requests[lease.protocol as keyof typeof requests];
  if (!build) throw new ApiError(40001, '仅支持 Anthropic Messages、OpenAI Responses 和 OpenAI Chat Completions 的工具调用检测');
  const label = lease.protocol === 'anthropic-messages'
    ? 'Anthropic Messages'
    : lease.protocol === 'openai-responses'
      ? 'OpenAI Responses'
      : 'OpenAI Chat Completions';
  const viewOf = lease.protocol === 'anthropic-messages'
    ? anthropicStreamView
    : lease.protocol === 'openai-responses'
      ? responsesStreamView
      : chatCompletionsStreamView;
  const started = Date.now();
  const phases = emptyModelCheckPhases();
  const done = (reply: string): ModelCheckOutcome => {
    const preview = reply.trim().slice(0, 160);
    return { phases, latencyMs: Date.now() - started, ...(preview ? { replyPreview: preview } : {}) };
  };
  const send = (body: Record<string, unknown>) => postSharedProbe(lease, { ...body, model: lease.modelId }, signal);
  // 转发器应答的时间即这条链路的首字节时间；没等到应答时按发出时间计（会记在「连接可达」）。
  const attempt = (reply: Extract<SharedProbeReply, { ok: false }>, sentAt: number, sawContent = false) =>
    ({ failure: reply.failure, firstByteAt: reply.headersAt ?? sentAt, sawContent });

  // 第一次请求：强制模型调用测试工具，验证流式响应与工具调用。
  const firstSentAt = Date.now();
  let first = await send(build.first());
  if (!first.ok && lease.protocol === 'openai-chat-completions' && first.failure.rejectsToolChoice) {
    // 部分 Chat Completions 兼容接口不支持强制 function tool_choice，降级为 auto 重试一次。
    first = await send(requests['openai-chat-completions'].first(false));
  }
  if (!first.ok) {
    failModelCheckPhase(phases, 'streaming', attempt(first, firstSentAt), started);
    return done('');
  }
  phases.reachable = modelCheckPassed(first.headersAt - firstSentAt);
  const firstView = viewOf(first.events);
  if (firstView.errorText) {
    phases.streaming = modelCheckFailed(streamEventFailure(firstView.errorText));
    return done(firstView.text);
  }
  if (!firstView.content) {
    phases.streaming = modelCheckFailed({ kind: 'invalid_response', message: '返回了 HTTP 200，但流里没有有效内容' });
    return done('');
  }
  if (!firstView.terminal) {
    phases.streaming = modelCheckFailed({ kind: 'invalid_response', message: '工具调用返回前流没有正常结束' });
    return done(firstView.text);
  }
  phases.streaming = modelCheckPassed(first.endedAt - firstSentAt);
  const toolCall = firstView.toolCall;
  if (!toolCall?.id) {
    phases.toolCalling = modelCheckFailed({ kind: 'protocol_incompatible', message: `连接未完成 ${label} 工具调用` });
    return done(firstView.text);
  }
  let args: unknown;
  try {
    args = JSON.parse(toolCall.argumentsText || '{}');
  } catch {
    args = undefined;
  }
  if (!pingArgsValid(args)) {
    phases.toolCalling = modelCheckFailed({ kind: 'invalid_response', message: `连接返回了无法解析的 ${label} 工具参数` });
    return done(firstView.text);
  }

  // 第二次请求：把工具结果回传，确认对话能在工具调用之后正常继续。
  const secondSentAt = Date.now();
  const second = await send(build.second(toolCall));
  if (!second.ok) {
    failModelCheckPhase(phases, 'toolCalling', attempt(second, secondSentAt, true), started);
    return done(firstView.text);
  }
  const secondView = viewOf(second.events);
  if (secondView.errorText) {
    phases.toolCalling = modelCheckFailed(streamEventFailure(secondView.errorText));
    return done(firstView.text);
  }
  if (!secondView.terminal) {
    phases.toolCalling = modelCheckFailed({ kind: 'invalid_response', message: '工具结果回传后流没有正常结束' });
    return done(firstView.text);
  }
  if (!secondView.text.trim()) {
    phases.toolCalling = modelCheckFailed({ kind: 'invalid_response', message: '工具结果回传后没有返回可用的文本回复' });
    return done(firstView.text);
  }
  phases.toolCalling = modelCheckPassed(second.endedAt - secondSentAt);
  return done(secondView.text);
}
