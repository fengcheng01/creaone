import { randomUUID } from 'node:crypto';
import { canonicalizeJsonValue } from './prompt-cache-diagnostics.ts';
import { normalizeRawUsage } from './usage-normalize.ts';

type JsonObject = Record<string, unknown>;

const chatReasoningSignature = 'creaone-chat-completions-reasoning-v1';
const maxReasoningCacheEntries = 128;
const maxReasoningCacheCharacters = 2_000_000;

/**
 * 在当前本机模型票据内保留上游返回的思考内容。正常往返依赖 Anthropic thinking 块；
 * 这份映射只作为 Claude Code 未回传 thinking 块时的兜底，票据撤销后随授权一起释放。
 */
export class BoundedChatReasoningCache {
  private readonly entries = new Map<string, { value: string; characters: number }>();
  private characters = 0;

  remember(toolCallIds: readonly string[], reasoning: string) {
    if (!reasoning || reasoning.length > maxReasoningCacheCharacters) return;
    const ids = [...new Set(toolCallIds.filter(Boolean))];
    const missing = ids.filter(id => !this.entries.has(id));
    if (!missing.length) return;
    const added = missing.length * reasoning.length;
    if (this.entries.size + missing.length > maxReasoningCacheEntries ||
        this.characters + added > maxReasoningCacheCharacters) return;
    for (const id of missing) {
      this.entries.set(id, { value: reasoning, characters: reasoning.length });
    }
    this.characters += added;
  }

  recall(toolCallIds: readonly string[]) {
    let reasoning: string | undefined;
    for (const id of toolCallIds) {
      const value = this.entries.get(id)?.value;
      if (!value) continue;
      if (reasoning !== undefined && reasoning !== value) return undefined;
      reasoning = value;
    }
    return reasoning;
  }
}

export class ModelProtocolBridgeError extends Error {
  readonly status: number;
  readonly type: string;

  constructor(message: string, status = 400, type = 'invalid_request_error') {
    super(message);
    this.name = 'ModelProtocolBridgeError';
    this.status = status;
    this.type = type;
  }
}

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function string(value: unknown) {
  return typeof value === 'string' ? value : '';
}

function number(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function positiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function sseFrame(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sseData(block: string) {
  return block.split(/\r?\n/u).filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart()).join('\n');
}

function textFromAnthropicSystem(value: unknown) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) {
    if (value === undefined || value === null) return '';
    throw new ModelProtocolBridgeError('Claude Code 请求中的系统提示格式不受支持');
  }
  const text: string[] = [];
  for (const raw of value) {
    const block = object(raw);
    if (!block) throw new ModelProtocolBridgeError('Claude Code 请求中的系统提示格式不受支持');
    if (block.type === 'text') text.push(string(block.text));
    else if (block.type !== 'cache_control') {
      throw new ModelProtocolBridgeError(`协议转换暂不支持系统提示块「${String(block.type || '未知')}」`);
    }
  }
  return text.join('\n');
}

function imagePart(block: JsonObject): JsonObject | undefined {
  const source = object(block.source);
  if (!source) throw new ModelProtocolBridgeError('Claude Code 请求中的图片格式不受支持');
  if (source.type === 'base64') {
    const mediaType = string(source.media_type);
    const data = string(source.data);
    if (!mediaType || !data) throw new ModelProtocolBridgeError('Claude Code 请求中的图片数据不完整');
    return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${data}` } };
  }
  if (source.type === 'url' && string(source.url)) {
    return { type: 'image_url', image_url: { url: string(source.url) } };
  }
  throw new ModelProtocolBridgeError('Claude Code 请求中的图片地址格式不受支持');
}

function toolResultText(content: unknown) {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  if (!Array.isArray(content)) return JSON.stringify(content);
  const parts: string[] = [];
  for (const raw of content) {
    const block = object(raw);
    if (!block) continue;
    if (block.type === 'text') parts.push(string(block.text));
    else if (block.type === 'image') parts.push('[图片工具结果未转换为文本]');
    else if (block.type === 'document') parts.push('[文档工具结果未转换为文本]');
  }
  return parts.join('\n');
}

type ChatMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | JsonObject[] | null;
  reasoning_content?: string;
  tool_calls?: JsonObject[];
  tool_call_id?: string;
};

function userChatContent(blocks: JsonObject[]): string | JsonObject[] {
  if (!blocks.some(block => block.type === 'image')) {
    return blocks.map(block => block.type === 'text' ? string(block.text) : '').join('\n');
  }
  const parts: JsonObject[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      const text = string(block.text);
      if (text) parts.push({ type: 'text', text });
    } else if (block.type === 'image') {
      const image = imagePart(block);
      if (image) parts.push(image);
    }
  }
  return parts;
}

function appendAnthropicMessage(
  target: ChatMessage[],
  raw: unknown,
  reasoningCache?: BoundedChatReasoningCache,
) {
  const message = object(raw);
  if (!message) throw new ModelProtocolBridgeError('Claude Code 请求消息格式无效');
  const role = message.role;
  if (role !== 'user' && role !== 'assistant' && role !== 'system') {
    throw new ModelProtocolBridgeError('Claude Code 请求只能包含 user、assistant 或 system 消息');
  }
  if (typeof message.content === 'string') {
    if (role !== 'system' || message.content) target.push({ role, content: message.content });
    return;
  }
  if (!Array.isArray(message.content)) {
    throw new ModelProtocolBridgeError('Claude Code 请求消息正文格式无效');
  }
  const blocks = message.content.map((block, index) => {
    const parsed = object(block);
    if (!parsed) throw new ModelProtocolBridgeError(`Claude Code 请求第 ${index + 1} 个内容块格式无效`);
    return parsed;
  });
  if (role === 'system') {
    const text = blocks.flatMap(block => {
      if (block.type === 'text') return [string(block.text)];
      if (block.type === 'cache_control') return [];
      throw new ModelProtocolBridgeError(
        `协议转换暂不支持系统消息内容块「${String(block.type || '未知')}」`,
      );
    }).filter(Boolean).join('\n');
    if (text) target.push({ role: 'system', content: text });
    return;
  }
  if (role === 'assistant') {
    const text: string[] = [];
    const reasoning: string[] = [];
    const toolCalls: JsonObject[] = [];
    for (const block of blocks) {
      if (block.type === 'text') text.push(string(block.text));
      else if (block.type === 'tool_use') {
        const id = string(block.id);
        const name = string(block.name);
        if (!id || !name) throw new ModelProtocolBridgeError('Claude Code 工具调用缺少 ID 或名称');
        toolCalls.push({
          id, type: 'function', function: { name, arguments: JSON.stringify(block.input ?? {}) },
        });
      } else if (block.type === 'thinking') {
        const thinking = string(block.thinking);
        if (thinking) reasoning.push(thinking);
      } else if (block.type !== 'thinking' && block.type !== 'redacted_thinking') {
        throw new ModelProtocolBridgeError(`协议转换暂不支持助手内容块「${String(block.type || '未知')}」`);
      }
    }
    if (!text.length && !toolCalls.length) return;
    const toolCallIds = toolCalls.map(call => string(call.id));
    let reasoningContent = reasoning.join('');
    if (reasoningContent) reasoningCache?.remember(toolCallIds, reasoningContent);
    else reasoningContent = reasoningCache?.recall(toolCallIds) ?? '';
    target.push({
      role: 'assistant', content: text.length ? text.join('\n') : null,
      ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    });
    return;
  }
  const toolMessages: ChatMessage[] = [];
  const userBlocks: JsonObject[] = [];
  for (const block of blocks) {
    if (block.type === 'tool_result') {
      const id = string(block.tool_use_id);
      if (!id) throw new ModelProtocolBridgeError('Claude Code 工具结果缺少 tool_use_id');
      const result = toolResultText(block.content);
      toolMessages.push({
        role: 'tool', tool_call_id: id,
        content: block.is_error === true ? `[工具执行失败]\n${result}` : result,
      });
    } else if (block.type === 'text' || block.type === 'image') {
      userBlocks.push(block);
    } else if (block.type !== 'thinking' && block.type !== 'redacted_thinking') {
      throw new ModelProtocolBridgeError(`协议转换暂不支持用户内容块「${String(block.type || '未知')}」`);
    }
  }
  target.push(...toolMessages);
  if (userBlocks.length) target.push({ role: 'user', content: userChatContent(userBlocks) });
}

function translateTools(body: JsonObject) {
  if (!Array.isArray(body.tools)) return undefined;
  const tools: JsonObject[] = [];
  const names = new Set<string>();
  for (const raw of body.tools) {
    const tool = object(raw);
    if (!tool) continue;
    const name = string(tool.name);
    const schema = object(tool.input_schema);
    // Anthropic 服务端工具无法在仅提供 Chat Completions 的供应商上执行，明确忽略它们而不伪造工具能力。
    if (!name || !schema) continue;
    names.add(name);
    // 深度规范化工具 schema 键序，消除序列化键序抖动造成的假前缀变化；不改动参数语义和工具顺序。
    tools.push({
      type: 'function',
      function: {
        name,
        ...(string(tool.description) ? { description: string(tool.description) } : {}),
        parameters: canonicalizeJsonValue(schema),
      },
    });
  }
  return { tools, names };
}

function translateToolChoice(value: unknown, available: Set<string>) {
  const choice = object(value);
  if (!choice) return undefined;
  if (choice.type === 'auto') return 'auto';
  if (choice.type === 'any') return 'required';
  if (choice.type === 'none') return 'none';
  if (choice.type === 'tool') {
    const name = string(choice.name);
    return name && available.has(name) ? { type: 'function', function: { name } } : undefined;
  }
  return undefined;
}

/** 把 Claude Code 的 Anthropic Messages 请求转换为供应商可执行的 Chat Completions 请求。 */
export function anthropicToChatCompletionRequest(
  input: unknown,
  modelId: string,
  reasoningCache?: BoundedChatReasoningCache,
  options?: { midSystemMode?: 'preserve' | 'merge_leading_system' },
): JsonObject {
  const body = object(input);
  if (!body) throw new ModelProtocolBridgeError('Claude Code 请求正文无效');
  if (!Array.isArray(body.messages)) throw new ModelProtocolBridgeError('Claude Code 请求缺少 messages');
  const messages: ChatMessage[] = [];
  const system = textFromAnthropicSystem(body.system);
  if (system) messages.push({ role: 'system', content: system });
  for (const message of body.messages) appendAnthropicMessage(messages, message, reasoningCache);
  // 仅合并请求开头连续的 system（body.system 与对话开始前的 system 消息）形成稳定首部前缀。
  // 严禁把 role: 'system' 降级成 role: 'user'！
  // - 默认 preserve 模式：中段动态 system 保留原位（role: 'system'）；
  // - 严格上游拒绝中段 system 时切换 merge_leading_system：保持语义等价的 role: 'system' 合并至首部 messages[0]，
  //   诚实接受前缀重建，绝不牺牲系统指令优先级或破坏工具配对。
  let leadingSystemEnd = 0;
  while (leadingSystemEnd < messages.length && messages[leadingSystemEnd].role === 'system' &&
         typeof messages[leadingSystemEnd].content === 'string') {
    leadingSystemEnd++;
  }
  const leadingSystemParts = messages.slice(0, leadingSystemEnd).map(message => message.content as string);
  const rawRestMessages = messages.slice(leadingSystemEnd);
  if (!rawRestMessages.some(message => message.role !== 'system')) {
    throw new ModelProtocolBridgeError('Claude Code 请求没有可发送的消息');
  }
  let chatMessages: ChatMessage[];
  if (options?.midSystemMode === 'merge_leading_system') {
    const midSystemParts: string[] = [];
    const nonSystemRest: ChatMessage[] = [];
    for (const message of rawRestMessages) {
      if (message.role === 'system' && typeof message.content === 'string') {
        midSystemParts.push(message.content);
      } else {
        nonSystemRest.push(message);
      }
    }
    const mergedSystem = [...leadingSystemParts, ...midSystemParts].filter(Boolean).join('\n\n');
    chatMessages = mergedSystem
      ? [{ role: 'system' as const, content: mergedSystem }, ...nonSystemRest]
      : nonSystemRest;
  } else {
    chatMessages = leadingSystemParts.length
      ? [{ role: 'system' as const, content: leadingSystemParts.join('\n\n') }, ...rawRestMessages]
      : rawRestMessages;
  }
  const stream = body.stream === true;
  const request: JsonObject = { model: modelId, messages: chatMessages, stream };
  const maxTokens = positiveInteger(body.max_tokens);
  if (maxTokens) request.max_tokens = maxTokens;
  const temperature = number(body.temperature);
  if (temperature !== undefined) request.temperature = temperature;
  const topP = number(body.top_p);
  if (topP !== undefined) request.top_p = topP;
  if (Array.isArray(body.stop_sequences)) {
    const stops = body.stop_sequences.filter((value): value is string => typeof value === 'string');
    if (stops.length) request.stop = stops;
  }
  const translatedTools = translateTools(body);
  if (translatedTools?.tools.length) {
    request.tools = translatedTools.tools;
    const choice = translateToolChoice(body.tool_choice, translatedTools.names);
    if (choice !== undefined) request.tool_choice = choice;
  }
  if (stream) request.stream_options = { include_usage: true };
  return request;
}

function toolInput(value: unknown): JsonObject {
  if (object(value)) return object(value)!;
  if (value === undefined || value === null || value === '') return {};
  if (typeof value !== 'string') throw new ModelProtocolBridgeError('上游工具参数格式无效', 502, 'api_error');
  try {
    const parsed = JSON.parse(value) as unknown;
    const result = object(parsed);
    if (!result) throw new Error('not object');
    return result;
  } catch {
    throw new ModelProtocolBridgeError('上游返回的工具参数不是合法 JSON 对象', 502, 'api_error');
  }
}

function streamingToolArguments(value: unknown) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'string') return value;
  const result = object(value);
  if (result) return JSON.stringify(result);
  throw new ModelProtocolBridgeError('上游工具参数格式无效', 502, 'api_error');
}

function finishReason(value: unknown, hasTools: boolean) {
  if (hasTools && value === 'length') {
    throw new ModelProtocolBridgeError('模型输出达到长度限制，工具调用未完成，请缩短请求后重试', 502, 'api_error');
  }
  if (!hasTools && (value === 'tool_calls' || value === 'function_call')) {
    throw new ModelProtocolBridgeError('模型服务声明了工具调用终态，但未返回完整工具调用', 502, 'api_error');
  }
  if (hasTools) return 'tool_use';
  if (value === 'length') return 'max_tokens';
  return 'end_turn';
}

function usageFromChat(value: unknown) {
  const normalized = normalizeRawUsage(value, 'openai-chat-completions');
  return {
    input_tokens: normalized.uncachedInputTokens ?? normalized.inputTokens ?? 0,
    output_tokens: normalized.outputTokens ?? 0,
    ...(normalized.cacheReported && normalized.cacheReadInputTokens !== undefined
      ? { cache_read_input_tokens: normalized.cacheReadInputTokens }
      : {}),
    ...(normalized.cacheCreationReported && normalized.cacheCreationInputTokens !== undefined
      ? { cache_creation_input_tokens: normalized.cacheCreationInputTokens }
      : {}),
  };
}

function responseContent(value: unknown) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(raw => {
    const part = object(raw);
    return part?.type === 'text' ? string(part.text) : '';
  }).join('');
}

function rejectFilteredCompletion(value: unknown) {
  if (value === 'content_filter') {
    throw new ModelProtocolBridgeError(
      '模型服务因内容过滤中止了响应，未返回完整内容',
      502,
      'api_error',
    );
  }
}

function assertCompletionOutput(hasText: boolean, hasCompleteTools: boolean) {
  if (!hasText && !hasCompleteTools) {
    throw new ModelProtocolBridgeError(
      '模型服务返回了空回复，未包含正文或完整工具调用',
      502,
      'api_error',
    );
  }
}

/** 把非流式 Chat Completions 响应转换为 Anthropic Messages。 */
export function chatCompletionToAnthropic(
  input: unknown,
  modelId: string,
  reasoningCache?: BoundedChatReasoningCache,
): JsonObject {
  const body = object(input);
  if (!body) throw new ModelProtocolBridgeError('模型服务返回了无效响应', 502, 'api_error');
  if (body.error) throw chatError(body.error);
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const choice = object(choices[0]);
  const message = object(choice?.message);
  if (!choice || !message) throw new ModelProtocolBridgeError('模型服务响应缺少 choices[0].message', 502, 'api_error');
  rejectFilteredCompletion(choice.finish_reason);
  const content: JsonObject[] = [];
  const reasoning = string(message.reasoning_content);
  if (reasoning) {
    content.push({ type: 'thinking', thinking: reasoning, signature: chatReasoningSignature });
  }
  const text = responseContent(message.content);
  const hasText = /\S/u.test(text);
  if (text) content.push({ type: 'text', text });
  const toolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length
    ? message.tool_calls
    : object(message.function_call) ? [{
        id: string(message.tool_call_id),
        function: message.function_call,
      }] : [];
  const toolCallIds: string[] = [];
  for (const raw of toolCalls) {
    const call = object(raw);
    const fn = object(call?.function);
    const name = string(fn?.name);
    if (!call || !fn || !name) throw new ModelProtocolBridgeError('模型服务返回了不完整的工具调用', 502, 'api_error');
    const id = string(call.id) || `toolu_${randomUUID()}`;
    toolCallIds.push(id);
    content.push({
      type: 'tool_use',
      id,
      name,
      input: toolInput(fn.arguments),
    });
  }
  assertCompletionOutput(hasText, toolCalls.length > 0);
  const stopReason = finishReason(choice.finish_reason, toolCalls.length > 0);
  if (reasoning) reasoningCache?.remember(toolCallIds, reasoning);
  if (!content.length) content.push({ type: 'text', text: '' });
  return {
    id: typeof body.id === 'string' && body.id ? body.id : `msg_${randomUUID()}`,
    type: 'message',
    role: 'assistant',
    model: modelId,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: usageFromChat(body.usage),
  };
}

function chatError(value: unknown): ModelProtocolBridgeError {
  const error = object(value) ?? {};
  const message = string(error.message) || string(object(error.error)?.message) || string(value) || '模型服务返回错误';
  return new ModelProtocolBridgeError(message, 502, 'api_error');
}

function anthropicSseFromMessage(message: JsonObject) {
  const frames: string[] = [];
  const content = Array.isArray(message.content) ? message.content : [];
  const usage = object(message.usage) ?? {};
  frames.push(sseFrame('message_start', {
    type: 'message_start',
    message: {
      id: message.id, type: 'message', role: 'assistant', model: message.model,
      content: [], stop_reason: null, stop_sequence: null,
      usage: {
        input_tokens: number(usage.input_tokens) ?? 0,
        output_tokens: 0,
        ...(number(usage.cache_creation_input_tokens) !== undefined
          ? { cache_creation_input_tokens: number(usage.cache_creation_input_tokens) } : {}),
        ...(number(usage.cache_read_input_tokens) !== undefined
          ? { cache_read_input_tokens: number(usage.cache_read_input_tokens) } : {}),
      },
    },
  }));
  content.forEach((raw, index) => {
    const block = object(raw) ?? {};
    if (block.type === 'thinking') {
      frames.push(sseFrame('content_block_start', {
        type: 'content_block_start', index,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      }));
      frames.push(sseFrame('content_block_delta', {
        type: 'content_block_delta', index,
        delta: { type: 'thinking_delta', thinking: string(block.thinking) },
      }));
      frames.push(sseFrame('content_block_delta', {
        type: 'content_block_delta', index,
        delta: { type: 'signature_delta', signature: string(block.signature) || chatReasoningSignature },
      }));
    } else if (block.type === 'tool_use') {
      frames.push(sseFrame('content_block_start', {
        type: 'content_block_start', index,
        content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
      }));
      frames.push(sseFrame('content_block_delta', {
        type: 'content_block_delta', index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) },
      }));
    } else {
      frames.push(sseFrame('content_block_start', {
        type: 'content_block_start', index, content_block: { type: 'text', text: '' },
      }));
      frames.push(sseFrame('content_block_delta', {
        type: 'content_block_delta', index, delta: { type: 'text_delta', text: string(block.text) },
      }));
    }
    frames.push(sseFrame('content_block_stop', { type: 'content_block_stop', index }));
  });
  frames.push(sseFrame('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: {
      output_tokens: number(usage.output_tokens) ?? 0,
      ...(number(usage.input_tokens) !== undefined ? { input_tokens: number(usage.input_tokens) } : {}),
      ...(number(usage.cache_creation_input_tokens) !== undefined
        ? { cache_creation_input_tokens: number(usage.cache_creation_input_tokens) } : {}),
      ...(number(usage.cache_read_input_tokens) !== undefined
        ? { cache_read_input_tokens: number(usage.cache_read_input_tokens) } : {}),
    },
  }));
  frames.push(sseFrame('message_stop', { type: 'message_stop' }));
  return frames;
}

type ToolState = {
  blockIndex?: number;
  id?: string;
  name: string;
  started: boolean;
  pendingArguments: string[];
  argumentText: string;
};

/** 把 Chat Completions SSE 逐块转换为 Claude Code 使用的 Anthropic Messages SSE。 */
export async function* anthropicSseFromChatResponse(
  response: Response,
  modelId: string,
  signal: AbortSignal,
  maxResponseBytes: number,
  reasoningCache?: BoundedChatReasoningCache,
  observe?: (chunk: Uint8Array | string) => void,
): AsyncGenerator<string> {
  signal.throwIfAborted();
  const contentType = response.headers.get('content-type') || '';
  if (!/text\/event-stream/iu.test(contentType)) {
    const reader = response.body?.getReader();
    let text = '';
    if (reader) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          observe?.(value);
          total += value.byteLength;
          if (total > maxResponseBytes) {
            await reader.cancel().catch(() => {});
            throw new ModelProtocolBridgeError('模型响应超过协议转换大小上限', 502, 'api_error');
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      text = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total).toString('utf8');
    } else {
      text = await response.text();
      observe?.(text);
      if (Buffer.byteLength(text, 'utf8') > maxResponseBytes) {
        throw new ModelProtocolBridgeError('模型响应超过协议转换大小上限', 502, 'api_error');
      }
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch {
      throw new ModelProtocolBridgeError('模型服务返回了无法解析的响应', 502, 'api_error');
    }
    for (const frame of anthropicSseFromMessage(
      chatCompletionToAnthropic(parsed, modelId, reasoningCache),
    )) yield frame;
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) throw new ModelProtocolBridgeError('模型服务返回了空响应', 502, 'api_error');
  const decoder = new TextDecoder();
  let buffer = '';
  let bytes = 0;
  let sawDone = false;
  let finish: unknown;
  let usage: unknown;
  let nextBlockIndex = 0;
  let reasoningBlock: number | undefined;
  let reasoningText = '';
  let textBlock: number | undefined;
  let hasText = false;
  const tools = new Map<number, ToolState>();
  const openedTools: ToolState[] = [];
  let started = false;
  const start = () => {
    if (started) return '';
    started = true;
    return sseFrame('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: modelId,
        content: [], stop_reason: null, stop_sequence: null,
        usage: {
          input_tokens: 0, output_tokens: 0,
        },
      },
    });
  };
  const closeReasoning = () => {
    if (reasoningBlock === undefined) return [];
    const frames = [
      sseFrame('content_block_delta', {
        type: 'content_block_delta', index: reasoningBlock,
        delta: { type: 'signature_delta', signature: chatReasoningSignature },
      }),
      sseFrame('content_block_stop', { type: 'content_block_stop', index: reasoningBlock }),
    ];
    reasoningBlock = undefined;
    return frames;
  };
  const startTool = (state: ToolState) => {
    if (state.started || !state.name) return [];
    const frames = closeReasoning();
    if (textBlock !== undefined) {
      frames.push(sseFrame('content_block_stop', { type: 'content_block_stop', index: textBlock }));
      textBlock = undefined;
      const blockIndex = nextBlockIndex++;
      state.blockIndex = blockIndex;
      state.started = true;
      state.id ||= `toolu_${randomUUID()}`;
      frames.push(sseFrame('content_block_start', {
        type: 'content_block_start', index: blockIndex,
        content_block: { type: 'tool_use', id: state.id, name: state.name, input: {} },
      }));
      for (const argumentsText of state.pendingArguments) {
        if (argumentsText) frames.push(sseFrame('content_block_delta', {
          type: 'content_block_delta', index: blockIndex,
          delta: { type: 'input_json_delta', partial_json: argumentsText },
        }));
      }
      state.pendingArguments.length = 0;
      openedTools.push(state);
      return frames;
    }
    const blockIndex = nextBlockIndex++;
    state.blockIndex = blockIndex;
    state.started = true;
    state.id ||= `toolu_${randomUUID()}`;
    frames.push(sseFrame('content_block_start', {
      type: 'content_block_start', index: blockIndex,
      content_block: { type: 'tool_use', id: state.id, name: state.name, input: {} },
    }));
    for (const argumentsText of state.pendingArguments) {
      if (argumentsText) frames.push(sseFrame('content_block_delta', {
        type: 'content_block_delta', index: blockIndex,
        delta: { type: 'input_json_delta', partial_json: argumentsText },
      }));
    }
    state.pendingArguments.length = 0;
    openedTools.push(state);
    return frames;
  };
  const consume = (payload: string) => {
    if (payload === '[DONE]') {
      sawDone = true;
      return [];
    }
    let parsed: JsonObject | undefined;
    try { parsed = object(JSON.parse(payload)); } catch {
      throw new ModelProtocolBridgeError('模型服务返回了无法解析的流式事件', 502, 'api_error');
    }
    if (!parsed) throw new ModelProtocolBridgeError('模型服务返回了无效的流式事件', 502, 'api_error');
    if (parsed.error) throw chatError(parsed.error);
    const frames: string[] = [];
    const startFrame = start();
    if (startFrame) frames.push(startFrame);
    if (object(parsed.usage)) usage = parsed.usage;
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const choice = object(choices[0]);
    if (!choice) return frames;
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      finish = choice.finish_reason;
      rejectFilteredCompletion(finish);
    }
    const delta = object(choice.delta) ?? {};
    const reasoningDelta = string(delta.reasoning_content);
    if (reasoningDelta && (reasoningBlock !== undefined || !openedTools.length)) {
      if (reasoningBlock === undefined) {
        if (textBlock !== undefined) {
          frames.push(sseFrame('content_block_stop', { type: 'content_block_stop', index: textBlock }));
          textBlock = undefined;
        }
        reasoningBlock = nextBlockIndex++;
        frames.push(sseFrame('content_block_start', {
          type: 'content_block_start', index: reasoningBlock,
          content_block: { type: 'thinking', thinking: '', signature: '' },
        }));
      }
      reasoningText += reasoningDelta;
      frames.push(sseFrame('content_block_delta', {
        type: 'content_block_delta', index: reasoningBlock,
        delta: { type: 'thinking_delta', thinking: reasoningDelta },
      }));
    }
    const contentDelta = responseContent(delta.content);
    if (contentDelta) {
      hasText ||= /\S/u.test(contentDelta);
      frames.push(...closeReasoning());
      if (textBlock === undefined) {
        textBlock = nextBlockIndex++;
        frames.push(sseFrame('content_block_start', {
          type: 'content_block_start', index: textBlock,
          content_block: { type: 'text', text: '' },
        }));
      }
      frames.push(sseFrame('content_block_delta', {
        type: 'content_block_delta', index: textBlock,
        delta: { type: 'text_delta', text: contentDelta },
      }));
    }
    if (Array.isArray(delta.tool_calls)) {
      delta.tool_calls.forEach((raw, position) => {
        const call = object(raw);
        if (!call) return;
        const index = Number.isSafeInteger(call.index) ? Number(call.index) : position;
        let state = tools.get(index);
        if (!state) {
          state = { name: '', started: false, pendingArguments: [], argumentText: '' };
          tools.set(index, state);
        }
        const fn = object(call.function);
        if (state.id === undefined && string(call.id)) state.id = string(call.id);
        if (!state.name && string(fn?.name)) state.name = string(fn?.name);
        const argumentsText = streamingToolArguments(fn?.arguments);
        if (argumentsText) state.argumentText += argumentsText;
        if (!state.started) {
          if (argumentsText) state.pendingArguments.push(argumentsText);
          frames.push(...startTool(state));
        } else if (argumentsText && state.blockIndex !== undefined) {
          frames.push(sseFrame('content_block_delta', {
            type: 'content_block_delta', index: state.blockIndex,
            delta: { type: 'input_json_delta', partial_json: argumentsText },
          }));
        }
      });
    } else if (object(delta.function_call)) {
      // OpenAI 旧式 function_call 与正文可以同时出现；只要名称和参数完整，
      // 同样转换成可校验的 tool_use 块，不能在缺少块时保留 tool_use 终态。
      const fn = object(delta.function_call)!;
      let state = tools.get(0);
      if (!state) {
        state = { name: '', started: false, pendingArguments: [], argumentText: '' };
        tools.set(0, state);
      }
      const id = string(delta.function_call_id) || string(delta.tool_call_id);
      if (state.id === undefined && id) state.id = id;
      if (!state.name && string(fn.name)) state.name = string(fn.name);
      const argumentsText = streamingToolArguments(fn.arguments);
      if (argumentsText) state.argumentText += argumentsText;
      if (!state.started) {
        if (argumentsText) state.pendingArguments.push(argumentsText);
        frames.push(...startTool(state));
      } else if (argumentsText && state.blockIndex !== undefined) {
        frames.push(sseFrame('content_block_delta', {
          type: 'content_block_delta', index: state.blockIndex,
          delta: { type: 'input_json_delta', partial_json: argumentsText },
        }));
      }
    }
    return frames;
  };
  let completed = false;
  let scanOffset = 0;
  try {
    const initial = start();
    if (initial) yield initial;
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      observe?.(value);
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) {
        throw new ModelProtocolBridgeError('模型响应超过协议转换大小上限', 502, 'api_error');
      }
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const searchFrom = Math.max(0, scanOffset - 3);
        const separator = /\r?\n\r?\n/u.exec(buffer.slice(searchFrom));
        if (!separator) {
          scanOffset = buffer.length;
          break;
        }
        const matchEnd = searchFrom + separator.index;
        const block = buffer.slice(0, matchEnd);
        buffer = buffer.slice(matchEnd + separator[0].length);
        scanOffset = 0;
        const data = sseData(block);
        if (!data) continue;
        for (const frame of consume(data)) yield frame;
      }
    }
    buffer += decoder.decode();
    for (;;) {
      const separator = /\r?\n\r?\n/u.exec(buffer);
      if (!separator) break;
      const block = buffer.slice(0, separator.index);
      buffer = buffer.slice(separator.index + separator[0].length);
      const data = sseData(block);
      if (data) for (const frame of consume(data)) yield frame;
    }
    const data = sseData(buffer);
    if (data) for (const frame of consume(data)) yield frame;
    if (!sawDone && finish === undefined) {
      throw new ModelProtocolBridgeError('模型服务在完成信号前中断了响应', 502, 'api_error');
    }
    assertCompletionOutput(hasText, tools.size > 0);
    const stopReason = finishReason(finish, tools.size > 0);
    for (const state of tools.values()) {
      if (!state.name) throw new ModelProtocolBridgeError('模型服务返回了缺少名称的工具调用', 502, 'api_error');
      toolInput(state.argumentText);
    }
    for (const state of tools.values()) {
      if (!state.started) {
        for (const frame of startTool(state)) yield frame;
      }
    }
    yield* closeReasoning();
    if (textBlock !== undefined) {
      yield sseFrame('content_block_stop', { type: 'content_block_stop', index: textBlock });
      textBlock = undefined;
    }
    for (const state of openedTools) {
      if (state.blockIndex !== undefined) {
        yield sseFrame('content_block_stop', { type: 'content_block_stop', index: state.blockIndex });
      }
    }
    if (reasoningText && reasoningCache) {
      reasoningCache.remember(
        [...tools.values()].flatMap(state => state.id ? [state.id] : []),
        reasoningText,
      );
    }
    const finalUsage = usageFromChat(usage);
    yield sseFrame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: {
        output_tokens: finalUsage.output_tokens,
        input_tokens: finalUsage.input_tokens,
        ...(finalUsage.cache_creation_input_tokens !== undefined
          ? { cache_creation_input_tokens: finalUsage.cache_creation_input_tokens } : {}),
        ...(finalUsage.cache_read_input_tokens !== undefined
          ? { cache_read_input_tokens: finalUsage.cache_read_input_tokens } : {}),
      },
    });
    yield sseFrame('message_stop', { type: 'message_stop' });
    completed = true;
  } finally {
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Claude Code 的字数接口由宿主按请求体估算，不向只支持 Chat Completions 的上游发送不兼容请求。 */
export function estimateAnthropicInputTokens(input: unknown) {
  try {
    return Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(input), 'utf8') / 4));
  } catch {
    return 1;
  }
}
