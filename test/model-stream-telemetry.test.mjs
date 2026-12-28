import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelStreamTelemetry } from '../src/runtime/model-stream-telemetry.ts';

function observe(protocol, frames, chunkSize = 7) {
  const events = [];
  const observer = new ModelStreamTelemetry('request-1', protocol, event => events.push(event));
  const bytes = Buffer.from(frames.map(data => `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join(''));
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    observer.feed(bytes.subarray(offset, offset + chunkSize));
  }
  observer.end();
  return events;
}

test('Chat Completions 只统计正文、思考和工具参数增量，最终 usage 校正输出', () => {
  const events = observe('openai-chat-completions', [
    { choices: [{ delta: { role: 'assistant' } }] },
    { choices: [{ delta: {} }] },
    { choices: [{ delta: { content: '中文' } }] },
    { choices: [{ delta: { reasoning_content: '思考' } }] },
    { choices: [{ delta: { tool_calls: [{ function: { arguments: '{"a":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ function: { arguments: '1}' } }] } }] },
    { choices: [], usage: { prompt_tokens: 900, completion_tokens: 17 } },
    '[DONE]',
  ]);
  assert.equal(events.filter(event => event.type === 'output').map(event => event.delta).join(''), '中文思考{"a":1}');
  assert.deepEqual(events.filter(event => event.type === 'usage'), [
    {
      type: 'usage',
      requestId: 'request-1',
      source: 'relay',
      inputTokens: 900,
      uncachedInputTokens: 900,
      outputTokens: 17,
      cacheReported: false,
      contextTokens: 917,
      final: true,
    },
  ]);
  assert.deepEqual(events.at(-1), { type: 'finish', requestId: 'request-1', outcome: 'complete' });
});

test('Chat Completions 同时携带推理别名时不重复计数', () => {
  const events = observe('openai-chat-completions', [
    { choices: [{ delta: { reasoning_content: '同一段推理', reasoning: '同一段推理' } }] },
  ]);
  assert.deepEqual(events.filter(event => event.type === 'output').map(event => event.delta), ['同一段推理']);
});

test('Anthropic SSE 的心跳和空 delta 不算首 Token', () => {
  const events = observe('anthropic-messages', [
    { type: 'ping' },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: '' } },
    { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '想' } },
    { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"x":1}' } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: '答复' } },
    { type: 'message_delta', usage: { input_tokens: 800, output_tokens: 261, cache_read_input_tokens: 500 } },
    { type: 'message_stop' },
  ]);
  assert.deepEqual(events.filter(event => event.type === 'output').map(event => event.delta), ['想', '{"x":1}', '答复']);
  assert.equal(events.find(event => event.type === 'usage').outputTokens, 261);
});

test('Anthropic message_start 的初始用量只是临时累计，取消时不能当成精确最终用量', () => {
  const events = [];
  const observer = new ModelStreamTelemetry('request-cancelled', 'anthropic-messages', event => events.push(event));
  observer.feed(Buffer.from([
    `data: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', usage: { output_tokens: 1 } } })}\n\n`,
    `data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: '半截' } })}\n\n`,
  ].join('')));
  observer.end('cancelled');
  assert.deepEqual(events.filter(event => event.type === 'output').map(event => event.delta), ['半截']);
  assert.equal(events.some(event => event.type === 'usage'), false);
  assert.deepEqual(events.at(-1), { type: 'finish', requestId: 'request-cancelled', outcome: 'cancelled' });
});

test('Chat SSE 没有 usage 时结束不伪造精确 0 Token', () => {
  const events = observe('openai-chat-completions', [
    { choices: [{ delta: { content: '第一段' } }] },
    { choices: [{ delta: { content: '第二段' } }] },
    '[DONE]',
  ]);
  assert.deepEqual(events.filter(event => event.type === 'output').map(event => event.delta), ['第一段', '第二段']);
  assert.equal(events.some(event => event.type === 'usage'), false);
  assert.deepEqual(events.at(-1), { type: 'finish', requestId: 'request-1', outcome: 'complete' });
});

test('Responses SSE 覆盖正文、推理摘要和函数参数，完成事件提供精确 usage', () => {
  const events = observe('openai-responses', [
    { type: 'response.created', response: { id: 'resp-1' } },
    { type: 'response.reasoning_summary_text.delta', delta: '推理' },
    { type: 'response.output_text.delta', delta: '正文' },
    { type: 'response.function_call_arguments.delta', delta: '{}' },
    { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 42 } } },
  ], 3);
  assert.deepEqual(events.filter(event => event.type === 'output').map(event => event.delta), ['推理', '正文', '{}']);
  assert.equal(events.find(event => event.type === 'usage').outputTokens, 42);
});

test('没有可解析 SSE 时结束不伪造输出或模型速度', () => {
  const events = observe('anthropic-messages', ['not-json', { type: 'ping' }]);
  assert.deepEqual(events, [{ type: 'finish', requestId: 'request-1', outcome: 'complete' }]);
});

test('非流式 Anthropic JSON 保留精确用量，正文里的 data: 不会被误判为 SSE', () => {
  const events = [];
  const observer = new ModelStreamTelemetry('request-json', 'anthropic-messages', event => events.push(event));
  observer.feed(Buffer.from(JSON.stringify({
    type: 'message', content: [{ type: 'text', text: 'data: 只是正文' }],
    usage: { input_tokens: 100, output_tokens: 23 },
  })));
  observer.end();
  assert.deepEqual(events, [
    {
      type: 'usage',
      requestId: 'request-json',
      source: 'relay',
      inputTokens: 100,
      uncachedInputTokens: 100,
      outputTokens: 23,
      cacheReported: false,
      contextTokens: 123,
      final: true,
    },
    { type: 'finish', requestId: 'request-json', outcome: 'complete' },
  ]);
});

test('SSE 同时兼容 LF 与 Windows CRLF 分帧且不依赖平台换行', () => {
  const events = [];
  const observer = new ModelStreamTelemetry('request-crlf', 'openai-responses', event => events.push(event));
  const bytes = Buffer.from([
    'data: {"type":"response.output_text.delta","delta":"正文"}\r\n\r\n',
    'data: {"type":"response.completed","response":{"usage":{"output_tokens":12}}}\r\n\r\n',
  ].join(''));
  for (let offset = 0; offset < bytes.length; offset += 5) {
    observer.feed(bytes.subarray(offset, offset + 5));
  }
  observer.end();
  assert.deepEqual(events.filter(event => event.type === 'output').map(event => event.delta), ['正文']);
  assert.equal(events.find(event => event.type === 'usage').outputTokens, 12);
});
