import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import {
  anthropicSseFromChatResponse,
  anthropicToChatCompletionRequest,
  BoundedChatReasoningCache,
  chatCompletionToAnthropic,
} from '../src/runtime/anthropic-chat-bridge.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { SharedModelRouter } from '../src/runtime/shared-model-router.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';

async function requestJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function upstream(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}

function chatSse(response, chunks, usage) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const chunk of chunks) {
    response.write(`data: ${JSON.stringify({
      id: 'chat-1', object: 'chat.completion.chunk', model: 'bridge-model', choices: [chunk],
    })}\n\n`);
  }
  if (usage) {
    response.write(`data: ${JSON.stringify({
      id: 'chat-1', object: 'chat.completion.chunk', model: 'bridge-model', choices: [], usage,
    })}\n\n`);
  }
  response.end('data: [DONE]\n\n');
}

test('模型服务供应商会自动提供给 Claude Code，不需要另建协议连接', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-auto-model-'));
  const store = new Store(home);
  const host = createKeychain();
  const relay = await startLocalModelRelay();
  const shared = new SharedModelRouter(store, host, relay);
  t.after(async () => {
    await relay.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const xiaomi = store.saveProvider({
    name: '小米 MiMo', apiType: 'openai-compatible', baseUrl: 'https://api.xiaomimimo.com/v1',
    apiKey: 'sk-xiaomi', models: ['mimo-v2.6-pro', 'mimo-v2.6-flash'],
  }, host);
  store.saveProvider({
    name: 'DeepSeek', apiType: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-deepseek', models: ['deepseek-chat', 'deepseek-reasoner'],
  }, host);
  store.saveProvider({
    name: 'Magpie 本地路由', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: '', models: ['magpie-default'],
  }, host, 'magpie-router');

  assert.equal(store.agentModelConnections().length, 0);
  const claude = shared.publicConnections().filter(connection =>
    connection.supportedHarnesses.includes('claude-code'));
  assert.equal(claude.length, 3);
  const magpieConnection = claude.find(connection => connection.providerId === 'magpie-router');
  assert.ok(magpieConnection);
  assert.equal(magpieConnection.automatic, true);
  assert.deepEqual(magpieConnection.supportedHarnesses, ['claude-code', 'pi']);
  assert.equal(shared.canUse('pi', magpieConnection.id, 'magpie-default'), true);
  const xiaomiConnection = claude.find(connection => connection.providerId === xiaomi.id);
  assert.equal(xiaomiConnection.automatic, true);
  assert.ok(xiaomiConnection.supportedHarnesses.includes('pi'));
  assert.equal(shared.canUse('pi', xiaomiConnection.id, 'mimo-v2.6-pro'), true);
  store.saveHarnessConfig('pi', { sharedConnectionId: xiaomiConnection.id, sharedModelId: 'mimo-v2.6-pro' });
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'pi' });
  assert.equal(session.activeModelSource, 'creaone');
  assert.equal(session.activeProvider, xiaomiConnection.id);
  assert.equal(session.activeModel, 'mimo-v2.6-pro');
  store.saveHarnessConfig('pi', { sharedConnectionId: '', sharedModelId: '' });
  assert.equal(store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'pi' }).activeModelSource, 'default');
  assert.equal(store.session(session.id).activeProvider, xiaomiConnection.id);
  assert.equal(xiaomiConnection.name, '小米 MiMo');
  assert.equal(xiaomiConnection.protocol, 'anthropic-messages');
  assert.equal(xiaomiConnection.upstreamProtocol, 'openai-chat-completions');
  assert.deepEqual(xiaomiConnection.models, ['mimo-v2.6-pro', 'mimo-v2.6-flash']);
  assert.equal(shared.canUse('claude-code', xiaomiConnection.id, 'mimo-v2.6-pro'), true);
  assert.equal(shared.canUse('claude-code', xiaomiConnection.id, 'another-vendor-model'), false);
  assert.equal(
    shared.resolveModelBinding('claude-code', {
      modelSource: 'creaone', sharedConnectionId: xiaomiConnection.id, modelId: 'mimo-v2.6-pro',
    }).reason,
    undefined,
  );

  const beforeRotation = shared.publicConnections().find(connection => connection.id === xiaomiConnection.id);
  store.saveProvider({
    id: xiaomi.id, name: '小米 MiMo', apiType: 'openai-compatible', baseUrl: xiaomi.baseUrl,
    apiKey: 'sk-xiaomi-rotated', models: xiaomi.models,
  }, host);
  const afterRotation = shared.publicConnections().find(connection => connection.id === xiaomiConnection.id);
  assert.equal(afterRotation.revision, beforeRotation.revision);
  store.saveProvider({
    id: xiaomi.id, name: '小米 MiMo', apiType: 'openai-compatible', baseUrl: 'https://gateway.example.com/v1',
    apiKey: 'sk-xiaomi-rotated', models: xiaomi.models,
  }, host);
  const afterAddressChange = shared.publicConnections().find(connection => connection.id === xiaomiConnection.id);
  assert.notEqual(afterAddressChange.revision, beforeRotation.revision);
});

test('Claude Code 在消息序列中发送的 system 块会保留为 Chat Completions system 消息', () => {
  const translated = anthropicToChatCompletionRequest({
    model: 'mimo-v2.6-pro',
    max_tokens: 64,
    system: [{ type: 'text', text: '基础系统提示' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: '继续任务' }] },
      { role: 'system', content: [{ type: 'text', text: '动态工作区约定', cache_control: { type: 'ephemeral' } }] },
    ],
  }, 'mimo-v2.6-pro');
  assert.deepEqual(translated.messages, [
    { role: 'system', content: '基础系统提示\n\n动态工作区约定' },
    { role: 'user', content: '继续任务' },
  ]);
});

test('桥接兼容跨数据块拆开的 CRLF SSE 分隔符', async () => {
  const payload = [
    `data: ${JSON.stringify({
      id: 'crlf', choices: [{ index: 0, delta: { content: '跨块换行正常' }, finish_reason: null }],
    })}`,
    `data: ${JSON.stringify({
      id: 'crlf', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}`,
    'data: [DONE]',
    '',
  ].join('\r\n\r\n');
  const split = payload.indexOf('\r\n') + 1;
  const bytes = new TextEncoder().encode(payload);
  const boundary = new TextEncoder().encode(payload.slice(0, split)).byteLength;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, boundary));
      controller.enqueue(bytes.slice(boundary));
      controller.close();
    },
  });
  let translated = '';
  for await (const frame of anthropicSseFromChatResponse(
    new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    'test-model',
    new AbortController().signal,
    4096,
  )) {
    translated += frame;
  }
  assert.match(translated, /跨块换行正常/u);
  assert.match(translated, /event: message_stop/u);
});

test('桥接把 Chat Completions 思考内容转换为 Anthropic thinking，并在工具回传时恢复', async () => {
  const reasoning = '先确认需要读取文件，再决定工具参数。';
  const converted = chatCompletionToAnthropic({
    id: 'reasoning-non-stream',
    choices: [{
      message: {
        role: 'assistant',
        reasoning_content: reasoning,
        content: null,
        tool_calls: [{
          id: 'call-non-stream', type: 'function',
          function: { name: 'read_file', arguments: '{"path":"README.md"}' },
        }],
      },
      finish_reason: 'tool_calls',
    }],
  }, 'deepseek-reasoner');
  assert.deepEqual(converted.content[0], {
    type: 'thinking', thinking: reasoning,
    signature: 'creaone-chat-completions-reasoning-v1',
  });
  assert.equal(converted.content[1].type, 'tool_use');
  const roundTrip = anthropicToChatCompletionRequest({
    model: 'deepseek-reasoner',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '读取说明' }] },
      { role: 'assistant', content: converted.content },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call-non-stream', content: '读取完成' }],
      },
    ],
  }, 'deepseek-reasoner');
  assert.equal(roundTrip.messages[1].role, 'assistant');
  assert.equal(roundTrip.messages[1].reasoning_content, reasoning);
  assert.equal(roundTrip.messages[1].tool_calls[0].id, 'call-non-stream');
  assert.equal(roundTrip.messages[2].role, 'tool');

  const cache = new BoundedChatReasoningCache();
  const streamedReasoning = '流式思考：下一步调用读取工具。';
  const frames = [
    `data: ${JSON.stringify({
      id: 'reasoning-stream',
      choices: [{ index: 0, delta: { reasoning_content: streamedReasoning }, finish_reason: null }],
    })}`,
    `data: ${JSON.stringify({
      id: 'reasoning-stream',
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0, id: 'call-stream', type: 'function',
            function: { name: 'read_file', arguments: '{"path":"package.json"}' },
          }],
        },
        finish_reason: null,
      }],
    })}`,
    `data: ${JSON.stringify({
      id: 'reasoning-stream',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    })}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames));
      controller.close();
    },
  });
  let translated = '';
  for await (const frame of anthropicSseFromChatResponse(
    new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    'deepseek-reasoner',
    new AbortController().signal,
    64 * 1024,
    cache,
  )) {
    translated += frame;
  }
  assert.match(translated, /"type":"thinking_delta","thinking":"流式思考/u);
  assert.match(translated, /"type":"signature_delta"/u);
  assert.ok(translated.indexOf('"type":"thinking_delta"') < translated.indexOf('"type":"tool_use"'));

  const fallback = anthropicToChatCompletionRequest({
    model: 'deepseek-reasoner',
    messages: [
      { role: 'assistant', content: [{
        type: 'tool_use', id: 'call-stream', name: 'read_file', input: { path: 'package.json' },
      }] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call-stream', content: '{"name":"creaone"}' }],
      },
    ],
  }, 'deepseek-reasoner', cache);
  assert.equal(fallback.messages[0].reasoning_content, streamedReasoning);
});

test('Claude 协议桥接在 DeepSeek 思考工具往返中回传 reasoning_content', async t => {
  const requests = [];
  const up = await upstream(async (request, response) => {
    const body = await requestJson(request);
    requests.push(body);
    if (requests.length === 1) {
      chatSse(response, [
        {
          index: 0,
          delta: { reasoning_content: '需要先读取文件确认配置。' },
          finish_reason: null,
        },
        {
          index: 0,
          delta: { tool_calls: [{
            index: 0, id: 'call-deepseek-read', type: 'function',
            function: { name: 'read_file', arguments: '{"path":"README.md"}' },
          }] },
          finish_reason: null,
        },
        { index: 0, delta: {}, finish_reason: 'tool_calls' },
      ], { prompt_tokens: 40, completion_tokens: 12 });
      return;
    }
    const assistant = body.messages.find(message => message.role === 'assistant');
    if (!assistant?.reasoning_content) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        error: { message: 'Missing reasoning_content for assistant message in thinking mode' },
      }));
      return;
    }
    chatSse(response, [
      { index: 0, delta: { content: '已读取说明。' }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: 'stop' },
    ], { prompt_tokens: 55, completion_tokens: 6 });
  });
  const relay = await startLocalModelRelay();
  t.after(async () => {
    await relay.close();
    await up.close();
  });
  const lease = relay.issue({
    connectionId: 'deepseek', revision: 'r1',
    protocol: 'anthropic-messages', upstreamProtocol: 'openai-chat-completions',
    baseUrl: up.url, apiKey: 'sk-deepseek-reasoning', authMode: 'bearer',
    modelId: 'deepseek-reasoner',
  });
  const headers = {
    authorization: 'Bearer ' + lease.token,
    'content-type': 'application/json',
  };
  const first = await fetch(lease.baseUrl + '/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'deepseek-reasoner', max_tokens: 128, stream: true,
      tools: [{
        name: 'read_file', description: '读取文件',
        input_schema: { type: 'object', properties: { path: { type: 'string' } } },
      }],
      messages: [{ role: 'user', content: [{ type: 'text', text: '读取说明' }] }],
    }),
  });
  assert.equal(first.status, 200);
  const firstBody = await first.text();
  assert.match(firstBody, /event: content_block_delta/u);
  assert.match(firstBody, /"type":"thinking_delta"/u);
  assert.match(firstBody, /"type":"tool_use"/u);

  const second = await fetch(lease.baseUrl + '/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'deepseek-reasoner', max_tokens: 128, stream: true,
      tools: [{
        name: 'read_file', description: '读取文件',
        input_schema: { type: 'object', properties: { path: { type: 'string' } } },
      }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: '读取说明' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'thinking', thinking: '需要先读取文件确认配置。',
              signature: 'creaone-chat-completions-reasoning-v1',
            },
            {
              type: 'tool_use', id: 'call-deepseek-read', name: 'read_file',
              input: { path: 'README.md' },
            },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call-deepseek-read', content: '读取完成' }],
        },
      ],
    }),
  });
  assert.equal(second.status, 200);
  assert.match(await second.text(), /已读取说明/u);
  assert.equal(requests.length, 2);
  const assistant = requests[1].messages.find(message => message.role === 'assistant');
  assert.equal(assistant.reasoning_content, '需要先读取文件确认配置。');
  assert.equal(assistant.tool_calls[0].id, 'call-deepseek-read');
  assert.equal(requests[1].messages.at(-1).role, 'tool');
  relay.revoke(lease.id);
});

test('自动连接通过 Claude 协议测试并完成 Chat Completions 流式工具往返', async t => {
  const received = [];
  const up = await upstream(async (request, response) => {
    const body = await requestJson(request);
    received.push({ url: request.url, headers: request.headers, body });
    if (received.length === 1) {
      chatSse(response, [
        { index: 0, delta: { tool_calls: [{
          index: 0, id: 'call-ping', type: 'function',
          function: { name: 'creaone_ping', arguments: '{"ok":' },
        }] }, finish_reason: null },
        { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'true}' } }] }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'tool_calls' },
      ], { prompt_tokens: 31, completion_tokens: 6 });
    } else {
      chatSse(response, [
        { index: 0, delta: { role: 'assistant', content: '连接正常' }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ], { prompt_tokens: 42, completion_tokens: 4 });
    }
  });
  const home = mkdtempSync(join(tmpdir(), 'creaone-bridge-probe-'));
  const store = new Store(home);
  const host = createKeychain();
  const relay = await startLocalModelRelay();
  const shared = new SharedModelRouter(store, host, relay);
  const provider = store.saveProvider({
    name: '小米 MiMo', apiType: 'openai-compatible', baseUrl: up.url.replace(/\/v1$/u, '/api/paas/v4'),
    apiKey: 'sk-real-bridge', models: ['mimo-v2.6-pro'],
  }, host);
  const connection = shared.publicConnections().find(item =>
    item.providerId === provider.id && item.supportedHarnesses.includes('claude-code'));
  t.after(async () => {
    await relay.close();
    await up.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const countLease = await shared.issue('claude-code', connection.id, 'mimo-v2.6-pro');
  const counted = await fetch(countLease.baseUrl + '/v1/messages/count_tokens', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + countLease.token, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'mimo-v2.6-pro', messages: [{ role: 'user', content: '估算这段输入的长度' }],
    }),
  });
  assert.equal(counted.status, 200);
  assert.ok((await counted.json()).input_tokens > 0);
  assert.equal(received.length, 0);
  shared.revoke(countLease);
  const report = await shared.test(connection.id, 'mimo-v2.6-pro', new AbortController().signal);
  assert.deepEqual(
    Object.fromEntries(Object.entries(report.phases).map(([phase, result]) => [phase, result.verdict])),
    { reachable: 'passed', streaming: 'passed', toolCalling: 'passed' },
  );
  assert.equal(report.replyPreview, '连接正常');
  // 测的是实际使用的那条链路：本机转发并把 Anthropic 请求转换成 Chat Completions。
  assert.deepEqual(report.target, {
    kind: 'agent_connection', id: connection.id, protocol: 'anthropic-messages', upstreamProtocol: 'openai-chat-completions',
    modelId: 'mimo-v2.6-pro', endpoint: up.url.replace('/v1', '/api/paas/v4'),
  });
  // 上游通过不代表客户端已通过；OMP 在当前版本不经这条链路，如实标为不可用。
  assert.deepEqual(report.clients.map(item => item.harness + ':' + item.status),
    ['claude-code:unverified', 'codex:unavailable', 'pi:unverified', 'mimo-code:unavailable', 'opencode:unavailable', 'omp:unavailable', 'deepseek-harness:unavailable']);
  assert.equal(received.length, 2);
  assert.equal(received[0].url, '/api/paas/v4/chat/completions');
  assert.equal(received[0].headers.authorization, 'Bearer sk-real-bridge');
  assert.equal(received[0].body.model, 'mimo-v2.6-pro');
  assert.equal(received[0].body.tools[0].function.name, 'creaone_ping');
  assert.equal(received[1].body.messages.at(-1).role, 'tool');
  assert.equal(received[1].body.messages.at(-1).tool_call_id, 'call-ping');
  assert.equal(JSON.stringify(received).includes('creaone-model/'), false);
});

test('协议桥接保留上游错误语义并隐藏真实密钥', async t => {
  const up = await upstream(async (request, response) => {
    await request.resume();
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: '上游拒绝密钥 sk-secret-bridge' } }));
  });
  const home = mkdtempSync(join(tmpdir(), 'creaone-bridge-error-'));
  const store = new Store(home);
  const host = createKeychain();
  const relay = await startLocalModelRelay();
  const shared = new SharedModelRouter(store, host, relay);
  const provider = store.saveProvider({
    name: 'DeepSeek', apiType: 'openai-compatible', baseUrl: up.url,
    apiKey: 'sk-secret-bridge', models: ['deepseek-chat'],
  }, host);
  const connection = shared.publicConnections().find(item =>
    item.providerId === provider.id && item.supportedHarnesses.includes('claude-code'));
  t.after(async () => {
    await relay.close();
    await up.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const lease = await shared.issue('claude-code', connection.id, 'deepseek-chat');
  const response = await fetch(lease.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'deepseek-chat', max_tokens: 20, stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    }),
  });
  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.type, 'error');
  assert.equal(body.error.type, 'authentication_error');
  assert.match(body.error.message, /上游拒绝密钥/u);
  assert.match(body.error.message, /••••••••/u);
  assert.equal(JSON.stringify(body).includes('sk-secret-bridge'), false);
});

test('会话不创建手工连接也能自动选择模型服务中的模型并运行', { timeout: 30000 }, async t => {
  const upstreamRequests = [];
  const up = await upstream(async (request, response) => {
    const body = await requestJson(request);
    upstreamRequests.push({ headers: request.headers, body });
    chatSse(response, [
      { index: 0, delta: { role: 'assistant', content: '桥接完成' }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: 'stop' },
    ], { prompt_tokens: 12, completion_tokens: 3 });
  });
  const adapterCalls = [];
  const adapter = {
    id: 'claude-code', name: 'Claude Code', kind: 'builtin',
    capabilities: {
      canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: true, supportsSteering: false,
    },
    async probe() {
      return { id: 'claude-code', name: 'Claude Code', available: true, authenticated: true, models: [] };
    },
    async run(request, callbacks) {
      adapterCalls.push(request.modelRoute ? { ...request.modelRoute } : undefined);
      assert.ok(request.modelRoute);
      const response = await fetch(request.modelRoute.baseUrl + '/v1/messages', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + request.modelRoute.token, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: request.modelRoute.modelId, max_tokens: 128, stream: true,
          messages: [{ role: 'user', content: request.input.content }],
        }),
      });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /message_stop/u);
      callbacks.bind('shared-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '完成' });
    },
  };
  const home = mkdtempSync(join(tmpdir(), 'creaone-auto-runtime-'));
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [adapter] });
  t.after(async () => {
    await runtime.close();
    await up.close();
    rmSync(home, { recursive: true, force: true });
  });
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(runtime.config.baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const value = await response.json();
    assert.equal(value.code, 0, value.message);
    return value.data;
  };
  const provider = await api('/models', 'POST', {
    name: 'DeepSeek', apiType: 'openai-compatible', baseUrl: up.url,
    apiKey: 'sk-deepseek-real', models: ['deepseek-chat'],
  });
  await api('/harnesses/claude-code/config', 'PATCH', { executablePath: process.execPath });
  const connections = await api('/agent-model-connections');
  const automatic = connections.find(connection =>
    connection.providerId === provider.id && connection.supportedHarnesses.includes('claude-code'));
  assert.equal(automatic.automatic, true);
  assert.equal(automatic.upstreamProtocol, 'openai-chat-completions');
  assert.equal(connections.filter(connection => !connection.automatic).length, 0);

  const session = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const started = await api(`/sessions/${session.id}/messages`, 'POST', {
    harnessId: 'claude-code', providerId: automatic.id, modelId: 'deepseek-chat',
    modelSource: 'creaone', content: '你好',
  });
  let terminal;
  for (let index = 0; index < 100; index++) {
    const events = await api(`/sessions/${session.id}/events`);
    terminal = events.find(event => event.payload.turnId === started.turnId &&
      ['turn_completed', 'turn_error'].includes(event.type));
    if (terminal) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(terminal?.type, 'turn_completed');
  assert.equal(adapterCalls.length, 1);
  assert.equal(adapterCalls[0].protocol, 'anthropic-messages');
  assert.equal(adapterCalls[0].modelId, 'deepseek-chat');
  const bridged = upstreamRequests.filter(request => request.body.stream === true);
  assert.equal(bridged.length, 1);
  assert.equal(bridged[0].headers.authorization, 'Bearer sk-deepseek-real');
  assert.equal(bridged[0].body.model, 'deepseek-chat');
  assert.equal(bridged[0].body.messages[0].content, '你好');
  assert.equal(JSON.stringify(upstreamRequests).includes(adapterCalls[0].token), false);
});

test('Pi 和 Claude Code 使用共享 Chat 模型时输入用量不重复累加缓存命中', async () => {
  const counts = { input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 10 };
  const converted = chatCompletionToAnthropic({
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 60 } },
  }, 'demo');
  assert.deepEqual(converted.usage, counts);
  const payload = {
    choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 60 },
  };
  const response = new Response('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
  const frames = await Array.fromAsync(anthropicSseFromChatResponse(response, 'demo', new AbortController().signal, 10000));
  const delta = frames.find(frame => frame.includes('event: message_delta'));
  assert.deepEqual(JSON.parse(delta.split('data: ')[1]).usage, { ...counts, cache_creation_input_tokens: 0 });
});

test('Pi 和 Claude Code 的共享模型遇到输出截断时，不把残缺参数当作已完成的工具调用', async () => {
  const call = { index: 0, id: 'call', type: 'function', function: { name: 'demo', arguments: '{"text":"hal' } };
  const payload = { choices: [{ delta: { tool_calls: [call] }, finish_reason: 'length' }] };
  const response = new Response('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } });
  await assert.rejects(Array.fromAsync(anthropicSseFromChatResponse(
    response, 'demo', new AbortController().signal, 10000)), /长度限制/u);
  assert.throws(() => chatCompletionToAnthropic({
    choices: [{ message: { role: 'assistant', tool_calls: [{ ...call, function: { name: 'demo', arguments: '{}' } }] },
      finish_reason: 'length' }],
  }, 'demo'), /长度限制/u);
  assert.equal(chatCompletionToAnthropic({
    choices: [{ message: { role: 'assistant', content: 'text' }, finish_reason: 'length' }],
  }, 'demo').stop_reason, 'max_tokens');
});
