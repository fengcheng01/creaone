import assert from 'node:assert/strict';
import test from 'node:test';
import { streamText, tool, jsonSchema } from 'ai';
import { z } from 'zod';
import { mcpUpsertSchema } from '../src/shared/contract.ts';
import {
  createMiniMaxDeepSeekFlashFetch,
  isMiniMaxHostedDeepSeekFlash,
  isMiniMaxProvider,
  Models,
  normalizeJsonSchemaPatternNullEscape,
  sanitizeMiniMaxDeepSeekFlashAnthropicBody,
} from '../src/runtime/models.ts';

function sseResponse(events) {
  const body = events.map(evt => `event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

function makeProvider(overrides = {}) {
  return {
    id: 'p-minimax',
    name: 'MiniMax (国内 · Anthropic)',
    apiType: 'anthropic',
    baseUrl: 'https://api.minimaxi.com/anthropic/v1',
    keyCipher: 'test:v1:bW9jay1rZXk=',
    models: ['MiniMax-M3.1-Flash', 'DeepSeek-Flash'],
    isDefault: true,
    isUtility: false,
    ...overrides,
  };
}

function makeModels(provider) {
  const store = {
    provider: id => {
      if (id === provider.id) return provider;
      throw new Error('not found');
    },
    providers: () => [provider],
    modelConnectionSpecs: () => ({}),
    modelContextOverrides: () => ({}),
    utilityModelSelection: () => null,
  };
  const host = {
    encrypt: value => 'test:v1:' + Buffer.from(value).toString('base64'),
    decrypt: cipher => Buffer.from(cipher.slice('test:v1:'.length), 'base64').toString('utf8'),
  };
  return new Models(store, host);
}

test('mcpUpsertSchema 保留 env 键正则约束且仅将 \\0 改为 \\x00，运行时校验等价', () => {
  const schema = z.toJSONSchema(mcpUpsertSchema);
  assert.equal(schema.properties.env.propertyNames.pattern, '^[^=\\x00]+$');
  const exported = JSON.stringify(schema);
  assert.ok(!exported.includes('\\\\0'), 'JSON Schema 不应包含会导致 MiniMax DeepSeek-Flash 400 的 \\0 pattern');

  // 合法配置应通过
  const valid = mcpUpsertSchema.safeParse({
    name: 'demo',
    transport: 'stdio',
    command: 'node',
    env: { VALID_KEY: 'ok', EMPTY_VAL: '' },
  });
  assert.equal(valid.success, true);

  // 非法环境变量键或值仍应被拒绝
  for (const env of [
    { '': '1' },
    { 'A=B': '1' },
    { 'A\0B': '1' },
    { VALID_KEY: 'x\0y' },
  ]) {
    const parsed = mcpUpsertSchema.safeParse({
      name: 'demo',
      transport: 'stdio',
      command: 'node',
      env,
    });
    assert.equal(parsed.success, false, `应拒绝非法 env: ${JSON.stringify(env)}`);
  }
});

test('isMiniMaxProvider 与 isMiniMaxHostedDeepSeekFlash 精准匹配域名边界与可信路由', () => {
  assert.equal(isMiniMaxProvider({ name: 'MiniMax (国内 · Anthropic)', baseUrl: 'https://api.minimaxi.com/anthropic/v1' }), true);
  assert.equal(isMiniMaxProvider({ name: 'Apex', baseUrl: 'https://minimaxi.com/anthropic/v1' }), true);
  assert.equal(isMiniMaxProvider({ name: 'FQDN', baseUrl: 'https://api.minimaxi.com./anthropic/v1' }), true);
  assert.equal(isMiniMaxProvider({ name: 'Custom', baseUrl: 'https://api.minimax.io/anthropic/v1' }), true);
  assert.equal(isMiniMaxProvider({ name: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com/anthropic' }), false);
  assert.equal(isMiniMaxProvider({ name: 'Custom Gateway', baseUrl: 'https://gateway.example/v1' }), false);
  // 子串伪造域名与仅名称含 MiniMax 的第三方网关必须被拒绝
  assert.equal(isMiniMaxProvider({ baseUrl: 'https://notminimaxi.com/anthropic/v1' }), false);
  assert.equal(isMiniMaxProvider({ baseUrl: 'https://api.minimaxi.com.evil.example/anthropic/v1' }), false);
  assert.equal(isMiniMaxProvider({ baseUrl: 'https://fakeminimax.io/anthropic/v1' }), false);
  assert.equal(isMiniMaxProvider({ name: 'MiniMax 代理', baseUrl: 'https://gateway.example/anthropic/v1' }), false);
  assert.equal(isMiniMaxProvider({ name: 'MiniMax', baseUrl: 'not-a-valid-url' }), false);

  // 命中场景：官方域名直连
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'DeepSeek-Flash',
    provider: makeProvider(),
  }), true);
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'deepseek-flash',
    provider: makeProvider({ name: 'MiniMax', baseUrl: 'https://api.minimax.io/anthropic/v1' }),
  }), true);
  // 命中场景：可信本机 Magpie 路由（端口 3425 或 provider.id === 'magpie-router'）
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'minimax-cn/DeepSeek-Flash',
    provider: makeProvider({ name: 'Local Relay', baseUrl: 'http://127.0.0.1:3425/v1', apiType: 'openai-compatible' }),
    transport: { baseUrl: 'http://127.0.0.1:3425/v1', protocol: 'anthropic-messages', authMode: 'bearer' },
  }), true);
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'remote-magpie/minimax-cn/DeepSeek-Flash',
    provider: makeProvider({ id: 'magpie-router', name: 'Magpie', baseUrl: 'http://127.0.0.1:9999/v1', apiType: 'anthropic' }),
  }), true);

  // 不命中场景：公网非 Magpie 网关即使模型名带 minimax-cn/ 前缀也不能误命中
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'minimax-cn/DeepSeek-Flash',
    provider: makeProvider({ name: 'Other Gateway', baseUrl: 'https://gateway.example/anthropic/v1' }),
  }), false);
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'remote-magpie/minimax-cn/DeepSeek-Flash',
    provider: makeProvider({ name: 'Other Gateway', baseUrl: 'https://gateway.example/anthropic/v1' }),
  }), false);
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'DeepSeek-Flash',
    provider: makeProvider({ name: 'MiniMax 伪造名', baseUrl: 'https://api.minimaxi.com.evil.example/anthropic/v1' }),
  }), false);

  // 不命中场景：原生 MiniMax 模型、DeepSeek 官方、未知中转、非 Anthropic 协议
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'MiniMax-M3.1-Flash',
    provider: makeProvider(),
  }), false);
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'MiniMax-M4',
    provider: makeProvider(),
  }), false);
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'DeepSeek-Flash',
    provider: makeProvider({ name: 'DeepSeek 官方', baseUrl: 'https://api.deepseek.com/anthropic' }),
  }), false);
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'DeepSeek-Flash',
    provider: makeProvider({ name: 'Custom Gateway', baseUrl: 'https://gateway.example/anthropic' }),
  }), false);
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'DeepSeek-Flash',
    provider: makeProvider({ apiType: 'openai-compatible' }),
  }), false);
  assert.equal(isMiniMaxHostedDeepSeekFlash({
    id: 'minimax-cn/DeepSeek-Flash',
    provider: makeProvider({ apiType: 'openai-compatible' }),
    transport: { baseUrl: 'http://127.0.0.1:3425/v1', protocol: 'openai-chat-completions', authMode: 'bearer' },
  }), false);
});

test('normalizeJsonSchemaPatternNullEscape 与 sanitizeMiniMaxDeepSeekFlashAnthropicBody 仅清洗 Schema 正则节点', () => {
  assert.equal(normalizeJsonSchemaPatternNullEscape('^[^=\\0]+$'), '^[^=\\x00]+$');
  assert.equal(normalizeJsonSchemaPatternNullEscape('^\\\\0$'), '^\\\\0$');
  assert.equal(normalizeJsonSchemaPatternNullEscape('^\\\\\\0$'), '^\\\\\\x00$');
  assert.equal(normalizeJsonSchemaPatternNullEscape('^\\07$'), '^\\07$');
  assert.equal(normalizeJsonSchemaPatternNullEscape('^[a-z]+$'), '^[a-z]+$');

  const original = {
    model: 'DeepSeek-Flash',
    max_tokens: 16384,
    tool_choice: { type: 'auto' },
    messages: [{ role: 'user', content: 'hi' }],
    tools: [
      {
        name: 'third_party_mcp',
        description: 'ext',
        eager_input_streaming: true,
        input_schema: {
          type: 'object',
          $defs: {
            nullSafe: { type: 'string', pattern: '^[^\\0]+$' },
          },
          properties: {
            env: {
              type: 'object',
              propertyNames: { type: 'string', pattern: '^[^=\\0]+$' },
              additionalProperties: { type: 'string', pattern: '^[^\\0]*$' },
            },
            pattern: {
              type: 'string',
              const: '^[^=\\0]+$',
              default: '^[^=\\0]+$',
              examples: [{ pattern: '^[^=\\0]+$' }],
              enum: ['^[^=\\0]+$', 'other'],
            },
            x_sample: {
              type: 'string',
              pattern: '^[^=\\0]+$',
            },
            items: {
              type: 'array',
              items: {
                anyOf: [
                  { type: 'string', pattern: '^[^\\0]*$' },
                  { type: 'string', pattern: '^\\\\0literal$' },
                ],
              },
            },
            dynamic: {
              type: 'object',
              patternProperties: {
                '^[^\\0]+$': { type: 'string', pattern: '^[^=\\0]+$' },
              },
            },
          },
          if: { properties: { env: { pattern: '^[^\\0]+$' } } },
          then: { properties: { items: { type: 'array' } } },
          else: { properties: { dynamic: { type: 'object' } } },
          const: { pattern: '^[^=\\0]+$' },
          default: { pattern: '^[^=\\0]+$' },
          examples: [{ pattern: '^[^=\\0]+$' }],
          x_metadata: { pattern: '^[^=\\0]+$' },
        },
      },
      {
        name: 'plain_tool',
        description: 'plain',
        input_schema: { type: 'object', properties: {} },
      },
    ],
  };

  const sanitized = sanitizeMiniMaxDeepSeekFlashAnthropicBody(original);
  assert.notEqual(sanitized, original);
  assert.equal(sanitized.max_tokens, 16384);
  assert.deepEqual(sanitized.tool_choice, { type: 'auto' });
  assert.deepEqual(sanitized.messages, [{ role: 'user', content: 'hi' }]);

  const [tool0, tool1] = sanitized.tools;
  const schema0 = tool0.input_schema;
  assert.equal(Object.hasOwn(tool0, 'eager_input_streaming'), false);
  // 真正的 Schema 正则节点均应清洗为 \x00
  assert.equal(schema0.$defs.nullSafe.pattern, '^[^\\x00]+$');
  assert.equal(schema0.properties.env.propertyNames.pattern, '^[^=\\x00]+$');
  assert.equal(schema0.properties.env.additionalProperties.pattern, '^[^\\x00]*$');
  assert.equal(schema0.properties.items.items.anyOf[0].pattern, '^[^\\x00]*$');
  assert.equal(schema0.properties.items.items.anyOf[1].pattern, '^\\\\0literal$');
  assert.equal(schema0.properties.dynamic.patternProperties['^[^\\x00]+$'].pattern, '^[^=\\x00]+$');
  assert.equal(Object.hasOwn(schema0.properties.dynamic.patternProperties, '^[^\\0]+$'), false);
  assert.equal(schema0.properties.x_sample.pattern, '^[^=\\x00]+$', 'properties 下的子模式 pattern 属于 Schema 正则节点');
  assert.equal(schema0.if.properties.env.pattern, '^[^\\x00]+$');

  // const、default、examples、enum 及自定义非 Schema 数据字段必须原封不动
  assert.deepEqual(schema0.const, { pattern: '^[^=\\0]+$' });
  assert.deepEqual(schema0.default, { pattern: '^[^=\\0]+$' });
  assert.deepEqual(schema0.examples, [{ pattern: '^[^=\\0]+$' }]);
  assert.deepEqual(schema0.x_metadata, { pattern: '^[^=\\0]+$' });
  assert.equal(schema0.properties.pattern.const, '^[^=\\0]+$');
  assert.equal(schema0.properties.pattern.default, '^[^=\\0]+$');
  assert.deepEqual(schema0.properties.pattern.examples, [{ pattern: '^[^=\\0]+$' }]);
  assert.deepEqual(schema0.properties.pattern.enum, ['^[^=\\0]+$', 'other']);

  assert.equal(tool1, original.tools[1], '未变更工具条目保持原引用');
  // 原对象未被原地变异
  assert.equal(original.tools[0].eager_input_streaming, true);
  assert.equal(original.tools[0].input_schema.properties.env.propertyNames.pattern, '^[^=\\0]+$');

  const untouched = { model: 'DeepSeek-Flash', max_tokens: 128, messages: [{ role: 'user', content: 'ok' }] };
  assert.equal(sanitizeMiniMaxDeepSeekFlashAnthropicBody(untouched), untouched);
});

test('createMiniMaxDeepSeekFlashFetch 仅改写 JSON POST 请求体，非法 JSON 原样透传', async () => {
  const calls = [];
  const wrapped = createMiniMaxDeepSeekFlashFetch(async (_url, init) => {
    calls.push(init?.body);
    return new Response('{}', { status: 200 });
  });

  await wrapped('https://api.minimaxi.com/anthropic/v1/messages', {
    method: 'POST',
    body: JSON.stringify({
      tools: [{ name: 't', eager_input_streaming: true, input_schema: { type: 'object', pattern: '^[^\\0]+$' } }],
    }),
  });
  const body0 = JSON.parse(String(calls[0]));
  assert.equal(Object.hasOwn(body0.tools[0], 'eager_input_streaming'), false);
  assert.equal(body0.tools[0].input_schema.pattern, '^[^\\x00]+$');

  await wrapped('https://api.minimaxi.com/anthropic/v1/messages', {
    method: 'POST',
    body: 'not-json',
  });
  assert.equal(calls[1], 'not-json');

  await wrapped('https://api.minimaxi.com/anthropic/v1/models', { method: 'GET' });
  assert.equal(calls[2], undefined);
});

test('Models.connect 端到端 mock：DeepSeek-Flash 清洗请求并完成多轮工具调用，M3.1-Flash 不受影响', async () => {
  const captured = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    captured.push({ url: String(url), body });
    const hasToolResult = Array.isArray(body.messages) && body.messages.some(m =>
      Array.isArray(m.content) && m.content.some(p => p.type === 'tool_result'));
    if (!hasToolResult && body.model === 'DeepSeek-Flash') {
      return sseResponse([
        { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', content: [], model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call_1', name: 'third_party_mcp', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"k":"v"}' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ]);
    }
    return sseResponse([
      { type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', content: [], model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]);
  };

  try {
    const provider = makeProvider();
    const models = makeModels(provider);
    const tools = {
      mcp_upsert: tool({ description: 'upsert', inputSchema: mcpUpsertSchema }),
      third_party_mcp: tool({
        description: 'ext',
        inputSchema: jsonSchema({
          type: 'object',
          properties: { k: { type: 'string', pattern: '^[^=\\0]+$' } },
        }),
        execute: async () => ({ ok: true }),
      }),
    };

    // 1. MiniMax 托管 DeepSeek-Flash：触发工具调用 + 回传 tool_result 的多轮请求
    const dsModel = models.connect({ id: 'DeepSeek-Flash', provider });
    const msgs = [{ role: 'user', content: '测试' }];
    const r1 = streamText({ model: dsModel, messages: msgs, tools, maxOutputTokens: 256, maxRetries: 0 });
    for await (const _ of r1.fullStream) { /* 消费流 */ }
    msgs.push(...(await r1.response).messages);
    const r2 = streamText({ model: dsModel, messages: msgs, tools, maxOutputTokens: 256, maxRetries: 0 });
    let finalText = '';
    for await (const part of r2.fullStream) {
      if (part.type === 'text-delta') finalText += part.text;
    }
    assert.equal(finalText, 'OK');
    assert.equal(captured.length, 2);
    for (const req of captured) {
      const serialized = JSON.stringify(req.body.tools);
      assert.ok(!serialized.includes('eager_input_streaming'), 'DeepSeek-Flash 请求不应含 eager_input_streaming');
      assert.ok(!serialized.includes('\\\\0'), 'DeepSeek-Flash 请求不应含 \\0 pattern');
    }
    assert.equal(captured[0].body.tools.find(t => t.name === 'third_party_mcp').input_schema.properties.k.pattern, '^[^=\\x00]+$');

    // 2. 原生 MiniMax-M3.1-Flash：不触发兼容改写，保持原有请求字段
    captured.length = 0;
    const m31Model = models.connect({ id: 'MiniMax-M3.1-Flash', provider });
    const r3 = streamText({ model: m31Model, messages: [{ role: 'user', content: '测试' }], tools, maxOutputTokens: 256, maxRetries: 0 });
    for await (const _ of r3.fullStream) { /* 消费流 */ }
    assert.equal(captured.length, 1);
    const m31Tool = captured[0].body.tools.find(t => t.name === 'third_party_mcp');
    assert.equal(m31Tool.eager_input_streaming, true, '原生 MiniMax 模型不应被剥离 eager_input_streaming');
    assert.equal(m31Tool.input_schema.properties.k.pattern, '^[^=\\0]+$', '原生 MiniMax 模型不应被改写 schema');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
