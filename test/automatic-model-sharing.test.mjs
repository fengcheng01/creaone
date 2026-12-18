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
  assert.equal(claude.length, 2);
  assert.equal(claude.some(connection => connection.providerId === 'magpie-router'), false);
  const xiaomiConnection = claude.find(connection => connection.providerId === xiaomi.id);
  assert.equal(xiaomiConnection.automatic, true);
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
  assert.deepEqual(
    await shared.test(connection.id, 'mimo-v2.6-pro', new AbortController().signal),
    { modelId: 'mimo-v2.6-pro', protocol: 'anthropic-messages', toolRoundTrip: true },
  );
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
