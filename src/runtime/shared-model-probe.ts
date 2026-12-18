import type { SharedModelLease } from './shared-model-router.ts';
import { ApiError } from '../shared/errors.ts';

export interface SharedModelProbeResult {
  modelId: string;
  protocol: 'anthropic-messages' | 'openai-responses';
  toolRoundTrip: true;
}

type SseEvent = { event: string; data: Record<string, unknown> };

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

async function post(lease: SharedModelLease, body: Record<string, unknown>, signal: AbortSignal) {
  const response = await fetch(lease.baseUrl + (lease.protocol === 'anthropic-messages' ? '/v1/messages' : '/v1/responses'), {
    method: 'POST', signal, redirect: 'manual',
    headers: {
      authorization: 'Bearer ' + lease.token, 'content-type': 'application/json',
      accept: 'text/event-stream', ...(lease.protocol === 'anthropic-messages' ? { 'anthropic-version': '2023-06-01' } : {}),
    },
    body: JSON.stringify(body),
  });
  if (response.status >= 300 && response.status < 400) throw new ApiError(50201, '上游返回重定向，无法确认兼容性');
  if (!response.ok) throw new ApiError(50201, `模型服务返回 HTTP ${response.status}，连接或协议能力未通过`);
  if (!/text\/event-stream/iu.test(response.headers.get('content-type') || '')) {
    throw new ApiError(40001, '该连接未返回协议要求的 SSE 流，不能用于该 Agent');
  }
  return responseEvents(response, signal);
}

const pingTool = {
  name: 'creaone_ping',
  description: 'CreaOne 连接测试专用无副作用工具，只返回确认信息。',
  input_schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
};

async function probeAnthropic(lease: SharedModelLease, signal: AbortSignal) {
  const prompt = '调用 creaone_ping 工具，参数为 {"ok":true}。收到工具结果后用一句话确认。';
  const tools = [pingTool];
  const first = await post(lease, {
    model: lease.modelId, max_tokens: 128, stream: true, tools, tool_choice: { type: 'any' },
    messages: [{ role: 'user', content: prompt }],
  }, signal);
  if (first.some(frame => frame.event === 'error' || frame.data.type === 'error')) {
    throw new ApiError(40001, '连接返回了失败的 Anthropic 事件');
  }
  let toolId = '';
  let argumentsText = '';
  for (const frame of first) {
    const block = object(frame.data.content_block);
    const delta = object(frame.data.delta);
    if (block.type === 'tool_use' && block.name === pingTool.name) toolId = typeof block.id === 'string' ? block.id : '';
    if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') argumentsText += delta.partial_json;
  }
  if (!toolId) throw new ApiError(40001, '连接未完成 Anthropic 工具调用，不能用于 Claude Code');
  try {
    const args = object(JSON.parse(argumentsText || '{}'));
    if (args.ok !== true) throw new Error('bad args');
  } catch {
    throw new ApiError(40001, '连接返回了无法解析的 Anthropic 工具参数');
  }
  const second = await post(lease, {
    model: lease.modelId, max_tokens: 128, stream: true, tools, tool_choice: { type: 'auto' },
    messages: [
      { role: 'user', content: prompt },
      { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: pingTool.name, input: { ok: true } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: '{"ok":true}' }] },
    ],
  }, signal);
  if (second.some(frame => frame.event === 'error' || frame.data.type === 'error')) {
    throw new ApiError(40001, '连接返回了失败的 Anthropic 事件');
  }
  if (!second.some(frame => frame.event === 'message_stop' || frame.data.type === 'message_stop')) {
    throw new ApiError(40001, '连接在工具结果回传后未正常结束 Anthropic 流');
  }
  const text = second.map(frame => {
    const delta = object(frame.data.delta);
    const block = object(frame.data.content_block);
    return typeof delta.text === 'string' ? delta.text : typeof block.text === 'string' ? block.text : '';
  }).join('');
  if (!text.trim()) {
    throw new ApiError(40001, '连接在工具结果回传后没有返回可用的文本回复');
  }
}

const responsesTool = {
  type: 'function',
  name: pingTool.name,
  description: pingTool.description,
  parameters: pingTool.input_schema,
  strict: true,
};

function responseFailure(events: SseEvent[]) {
  const error = events.find(frame => frame.event === 'error' || frame.data.type === 'error' ||
    frame.data.type === 'response.failed');
  if (error) throw new ApiError(40001, '连接返回了失败的 OpenAI Responses 事件');
}

function responseText(events: SseEvent[]) {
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
  const output = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const raw of value) {
      const item = object(raw);
      if (item.type === 'message') contentText(item.content);
    }
  };
  for (const frame of events) {
    const delta = frame.data.delta;
    if ((frame.event === 'response.output_text.delta' || frame.data.type === 'response.output_text.delta') &&
        typeof delta === 'string') chunks.push(delta);
    const item = object(frame.data.item);
    if (item.type === 'message') contentText(item.content);
    const completed = object(frame.data.response);
    output(completed.output);
  }
  return chunks.join('');
}

async function probeResponses(lease: SharedModelLease, signal: AbortSignal) {
  const prompt = '调用 creaone_ping 工具，参数为 {"ok":true}。收到工具结果后用一句话确认。';
  const first = await post(lease, {
    model: lease.modelId, stream: true, store: false, tools: [responsesTool],
    tool_choice: { type: 'function', name: pingTool.name },
    input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }],
  }, signal);
  responseFailure(first);
  let callId = '';
  let argumentsText = '';
  for (const frame of first) {
    const item = object(frame.data.item);
    const completed = object(frame.data.response);
    const outputs = Array.isArray(completed.output) ? completed.output : [];
    for (const candidate of [item, ...outputs.map(object)]) {
      if (candidate.type === 'function_call' && candidate.name === pingTool.name) {
        callId = typeof candidate.call_id === 'string' ? candidate.call_id : callId;
        argumentsText = typeof candidate.arguments === 'string' ? candidate.arguments : argumentsText;
      }
    }
  }
  if (!first.some(frame => frame.event === 'response.completed' || frame.data.type === 'response.completed')) {
    throw new ApiError(40001, '连接在工具调用返回前未正常结束 Responses 流');
  }
  if (!callId) throw new ApiError(40001, '连接未完成 OpenAI Responses 工具调用，不能用于 Codex');
  try {
    if (object(JSON.parse(argumentsText || '{}')).ok !== true) throw new Error('bad args');
  } catch {
    throw new ApiError(40001, '连接返回了无法解析的 Responses 工具参数');
  }
  const second = await post(lease, {
    model: lease.modelId, stream: true, store: false, tools: [responsesTool],
    input: [
      { role: 'user', content: [{ type: 'input_text', text: prompt }] },
      { type: 'function_call', call_id: callId, name: pingTool.name, arguments: argumentsText },
      { type: 'function_call_output', call_id: callId, output: '{"ok":true}' },
    ],
  }, signal);
  responseFailure(second);
  const completed = second.some(frame => frame.event === 'response.completed' || frame.data.type === 'response.completed');
  if (!completed) throw new ApiError(40001, '连接在工具结果回传后未正常结束 Responses 流');
  if (!responseText(second).trim()) {
    throw new ApiError(40001, '连接在工具结果回传后没有返回可用的文本回复');
  }
}

export async function probeSharedModel(lease: SharedModelLease, signal: AbortSignal): Promise<SharedModelProbeResult> {
  if (lease.protocol === 'anthropic-messages') await probeAnthropic(lease, signal);
  else if (lease.protocol === 'openai-responses') await probeResponses(lease, signal);
  else throw new ApiError(40001, '首版仅支持 Anthropic Messages 和 OpenAI Responses 的工具往返检测');
  return { modelId: lease.modelId, protocol: lease.protocol as SharedModelProbeResult['protocol'], toolRoundTrip: true };
}
