import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { checkSharedModel } from '../src/runtime/shared-model-probe.ts';

async function upstream(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/v1`, close: () => new Promise(resolve => server.close(resolve)) };
}

test('本机转发只注入上游真密钥并流式转发 Anthropic 响应', async t => {
  let received;
  const up = await upstream(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received = { url: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('event: message_start\ndata: {"type":"message_start"}\n\n');
    response.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'connection-a', revision: 'rev-1', protocol: 'anthropic-messages', baseUrl: up.url,
    apiKey: 'sk-upstream', authMode: 'x-api-key', modelId: 'claude-shared',
  });
  const response = await fetch(lease.baseUrl + '/v1/messages?beta=true', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-shared', stream: true }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /message_stop/u);
  assert.equal(received.url, '/v1/messages?beta=true');
  assert.equal(received.headers['x-api-key'], 'sk-upstream');
  assert.equal(received.headers.authorization, undefined);
  assert.equal(received.body.model, 'claude-shared');
  assert.equal(JSON.stringify(received).includes(lease.token), false);
});

test('本机转发拒绝错误票据、跨模型、重定向和已撤销路由', async t => {
  let responseMode = 'ok';
  const up = await upstream((_request, response) => {
    if (responseMode === 'redirect') {
      response.writeHead(302, { location: 'http://127.0.0.1:1/stolen' });
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'connection-a', revision: 'rev-1', protocol: 'openai-responses', baseUrl: up.url,
    apiKey: 'sk-secret', authMode: 'bearer', modelId: 'model-a',
  });
  const send = (body, authorization = lease.token) => fetch(lease.baseUrl + '/v1/responses', {
    method: 'POST', headers: { authorization: 'Bearer ' + authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ model: body }),
  });
  assert.equal((await send('model-a', 'wrong')).status, 401);
  assert.equal((await send('model-b')).status, 403);
  responseMode = 'redirect';
  assert.equal((await send('model-a')).status, 502);
  relay.revoke(lease.id);
  assert.equal((await send('model-a')).status, 404);
});

test('本机转发不允许任意代理路径和指向自身的循环地址', async t => {
  const up = await upstream((_request, response) => { response.end('{}'); });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'connection-a', revision: 'rev-1', protocol: 'openai-responses', baseUrl: up.url,
    apiKey: 'sk-secret', authMode: 'bearer', modelId: 'model-a',
  });
  const unknown = await fetch(lease.baseUrl + '/v1/models', {
    method: 'POST', headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'model-a' }),
  });
  assert.equal(unknown.status, 404);
  const relayUrl = new URL(lease.baseUrl);
  const loopBase = `http://127.0.0.1:${relayUrl.port}/v1`;
  const loop = relay.issue({
    connectionId: 'loop', revision: 'rev', protocol: 'openai-responses', baseUrl: loopBase,
    apiKey: 'sk-secret', authMode: 'bearer', modelId: 'model-a',
  });
  const blocked = await fetch(loop.baseUrl + '/v1/responses', {
    method: 'POST', headers: { authorization: 'Bearer ' + loop.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'model-a' }),
  });
  assert.equal(blocked.status, 400);
});

test('本机转发遵守 Responses 的 x-api-key 鉴权并限制同一票据并发', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let received;
  const up = await upstream(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received = { headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    started.resolve();
    await release.promise;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'responses-key', revision: 'rev', protocol: 'openai-responses', baseUrl: up.url,
    apiKey: 'sk-key-header', authMode: 'x-api-key', modelId: 'codex-test', maxConcurrent: 1,
  });
  const request = () => fetch(lease.baseUrl + '/v1/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'codex-test' }),
  });
  const first = request();
  await started.promise;
  const second = await request();
  assert.equal(second.status, 429);
  release.resolve();
  assert.equal((await first).status, 200);
  assert.equal(received.headers['x-api-key'], 'sk-key-header');
  assert.equal(received.headers.authorization, undefined);
  assert.equal(received.body.model, 'codex-test');
});

test('撤销票据会中止已经开始传输的上游流', async t => {
  const started = Promise.withResolvers();
  const upstreamClosed = Promise.withResolvers();
  const up = await upstream((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('event: message_start\ndata: {"type":"message_start"}\n\n');
    response.once('close', () => upstreamClosed.resolve());
    started.resolve();
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'stream-cancel', revision: 'rev', protocol: 'anthropic-messages', baseUrl: up.url,
    apiKey: 'secret', authMode: 'x-api-key', modelId: 'claude-test',
  });
  const response = await fetch(lease.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-test', stream: true }),
  });
  assert.equal(response.status, 200);
  const body = response.text().catch(() => '');
  await started.promise;
  relay.revoke(lease.id);
  await Promise.race([
    upstreamClosed.promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('撤销后上游流仍未关闭')), 1_000)),
  ]);
  await body;
});

function chatUpstream(response, content = 'ok') {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
}

test('共享票据：上下文计数不消耗生成额度，超过旧的 120 次总请求后仍可生成', async t => {
  const up = await upstream(async (request, response) => {
    for await (const _ of request) void _;
    chatUpstream(response);
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'budget-split', revision: 'rev', protocol: 'anthropic-messages',
    upstreamProtocol: 'openai-chat-completions', baseUrl: up.url,
    apiKey: 'secret', authMode: 'x-api-key', modelId: 'shared', maxRequests: 2, maxCountRequests: 121,
  });
  const headers = { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' };
  const count = () => fetch(lease.baseUrl + '/v1/messages/count_tokens', {
    method: 'POST', headers, body: JSON.stringify({ model: 'shared', messages: [{ role: 'user', content: 'hi' }] }),
  });
  for (let index = 0; index < 121; index++) assert.equal((await count()).status, 200);
  const generate = () => fetch(lease.baseUrl + '/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'shared', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal((await generate()).status, 200);
  assert.equal((await generate()).status, 200);
  const limited = await generate();
  assert.equal(limited.status, 429);
  assert.match(await limited.text(), /ticket_request_limit|生成请求次数已达上限/u);
});

test('共享票据：计数额度耗尽有独立提示，不影响生成', async t => {
  const up = await upstream(async (request, response) => {
    for await (const _ of request) void _;
    chatUpstream(response);
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'budget-count', revision: 'rev', protocol: 'anthropic-messages',
    upstreamProtocol: 'openai-chat-completions', baseUrl: up.url,
    apiKey: 'secret', authMode: 'x-api-key', modelId: 'shared', maxRequests: 5, maxCountRequests: 2,
  });
  const headers = { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' };
  const count = () => fetch(lease.baseUrl + '/v1/messages/count_tokens', {
    method: 'POST', headers, body: JSON.stringify({ model: 'shared', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal((await count()).status, 200);
  assert.equal((await count()).status, 200);
  const exhausted = await count();
  assert.equal(exhausted.status, 429);
  assert.match(await exhausted.text(), /ticket_count_limit|上下文计数请求次数已达上限/u);
  const generated = await fetch(lease.baseUrl + '/v1/messages', {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'shared', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(generated.status, 200);
});

test('共享票据：校验失败不预扣生成额度', async t => {
  const up = await upstream(async (request, response) => {
    for await (const _ of request) void _;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'budget-validate', revision: 'rev', protocol: 'openai-responses', baseUrl: up.url,
    apiKey: 'secret', authMode: 'bearer', modelId: 'model-a', maxRequests: 2,
  });
  const generate = (model = 'model-a') => fetch(lease.baseUrl + '/v1/responses', {
    method: 'POST', headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model }),
  });
  assert.equal((await generate('other')).status, 403);
  assert.equal((await generate()).status, 200);
  assert.equal((await generate()).status, 200);
  assert.equal((await generate()).status, 429);
});

test('共享票据：并发拒绝不预扣生成额度', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const up = await upstream(async (request, response) => {
    for await (const _ of request) void _;
    started.resolve();
    await release.promise;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'budget-concurrent', revision: 'rev', protocol: 'openai-responses', baseUrl: up.url,
    apiKey: 'secret', authMode: 'bearer', modelId: 'model-a', maxRequests: 2, maxConcurrent: 1,
  });
  const generate = () => fetch(lease.baseUrl + '/v1/responses', {
    method: 'POST', headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'model-a' }),
  });
  const first = generate();
  await started.promise;
  const blocked = await generate();
  assert.equal(blocked.status, 429);
  assert.match(await blocked.text(), /ticket_concurrency_limit|并发请求已达上限/u);
  release.resolve();
  assert.equal((await first).status, 200);
  assert.equal((await generate()).status, 200);
  assert.equal((await generate()).status, 429);
});

test('共享票据：区分本地票据耗尽与上游限流', async t => {
  const up = await upstream(async (request, response) => {
    for await (const _ of request) void _;
    response.writeHead(429, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: '上游供应商限流' } }));
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'budget-upstream', revision: 'rev', protocol: 'openai-responses', baseUrl: up.url,
    apiKey: 'secret', authMode: 'bearer', modelId: 'model-a', maxRequests: 1,
  });
  const generate = () => fetch(lease.baseUrl + '/v1/responses', {
    method: 'POST', headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'model-a' }),
  });
  const upstreamLimited = await generate();
  assert.equal(upstreamLimited.status, 429);
  const upstreamText = await upstreamLimited.text();
  assert.match(upstreamText, /上游供应商限流/u);
  assert.doesNotMatch(upstreamText, /ticket_request_limit/u);
  const localLimited = await generate();
  assert.equal(localLimited.status, 429);
  assert.match(await localLimited.text(), /ticket_request_limit|生成请求次数已达上限/u);
});

const verdicts = report => Object.fromEntries(
  Object.entries(report.phases).map(([phase, result]) => [phase, result.verdict + (result.error ? ':' + result.error.kind : '')]));

function sse(response, frames) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [event, data] of frames) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  response.end();
}

function sseChunked(response, frames, chunkSize = 1) {
  const body = Buffer.from(frames.map(([event, data]) =>
    `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`).join(''));
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (let offset = 0; offset < body.length; offset += chunkSize) {
    response.write(body.subarray(offset, offset + chunkSize));
  }
  response.end();
}

test('连接探测确认 Anthropic 流式工具调用和工具结果回传', async t => {
  const received = [];
  const up = await upstream(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (received.length === 1) {
      sseChunked(response, [
        ['content_block_start', { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tool-1', name: 'creaone_ping', input: {} } }],
        ['content_block_delta', { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"ok":true}' } }],
        ['message_stop', { type: 'message_stop' }],
      ]);
    } else {
      sseChunked(response, [
        ['content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: '连接正常' } }],
        ['message_stop', { type: 'message_stop' }],
      ]);
    }
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'anthropic', revision: 'rev', protocol: 'anthropic-messages', baseUrl: up.url,
    apiKey: 'secret', authMode: 'x-api-key', modelId: 'claude-test',
  });
  const report = await checkSharedModel(lease, new AbortController().signal);
  assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'passed', toolCalling: 'passed' });
  assert.equal(report.replyPreview, '连接正常');
  // 工具只校验名称与参数：第一次请求强制调用，第二次只带回结果，不执行任何动作。
  assert.equal(received[0].tool_choice.type, 'any');
  assert.deepEqual(received[0].tools.map(tool => tool.name), ['creaone_ping']);
  assert.equal(received.length, 2);
  assert.equal(received[1].messages.at(-1).content[0].type, 'tool_result');
  assert.equal(received[1].messages.at(-1).content[0].tool_use_id, 'tool-1');
});

test('连接探测确认 Responses 工具调用和后续 completed 事件', async t => {
  const received = [];
  const up = await upstream(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (received.length === 1) {
      sseChunked(response, [
        ['response.output_item.done', { type: 'response.output_item.done', item: {
          type: 'function_call', call_id: 'call-1', name: 'creaone_ping', arguments: '{"ok":true}',
        } }],
        ['response.completed', { type: 'response.completed', response: { status: 'completed', output: [] } }],
      ]);
    } else {
      sseChunked(response, [
        ['response.output_text.delta', { type: 'response.output_text.delta', delta: '连接正常' }],
        ['response.completed', { type: 'response.completed', response: { status: 'completed', output: [] } }],
      ]);
    }
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'responses', revision: 'rev', protocol: 'openai-responses', baseUrl: up.url,
    apiKey: 'secret', authMode: 'bearer', modelId: 'codex-test',
  });
  const report = await checkSharedModel(lease, new AbortController().signal);
  assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'passed', toolCalling: 'passed' });
  assert.equal(report.replyPreview, '连接正常');
  assert.equal(received.length, 2);
  assert.equal(received[1].input.at(-1).type, 'function_call_output');
  assert.equal(received[1].input.at(-1).call_id, 'call-1');
});

test('连接探测拒绝只有结束帧、没有文本回复的工具回传', async t => {
  for (const protocol of ['anthropic-messages', 'openai-responses']) {
    const received = [];
    const up = await upstream(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (received.length === 1) {
        sse(response, protocol === 'anthropic-messages' ? [
          ['content_block_start', { type: 'content_block_start', content_block: {
            type: 'tool_use', id: 'empty-tool', name: 'creaone_ping', input: {}
          } }],
          ['content_block_delta', { type: 'content_block_delta', delta: {
            type: 'input_json_delta', partial_json: '{"ok":true}'
          } }],
          ['message_stop', { type: 'message_stop' }],
        ] : [
          ['response.output_item.done', { type: 'response.output_item.done', item: {
            type: 'function_call', call_id: 'empty-call', name: 'creaone_ping', arguments: '{"ok":true}'
          } }],
        ]);
      } else {
        sse(response, protocol === 'anthropic-messages'
          ? [['message_stop', { type: 'message_stop' }]]
          : [['response.completed', {
            type: 'response.completed', response: { status: 'completed', output: [] }
          }]]);
      }
    });
    const relay = await startLocalModelRelay();
    t.after(async () => { await relay.close(); await up.close(); });
    const lease = relay.issue({
      connectionId: 'empty-' + protocol,
      revision: 'rev',
      protocol,
      baseUrl: up.url,
      apiKey: 'secret',
      authMode: protocol === 'anthropic-messages' ? 'x-api-key' : 'bearer',
      modelId: 'probe-model',
    });
    const report = await checkSharedModel(lease, new AbortController().signal);
    if (protocol === 'openai-responses') {
      // 工具调用帧之后流没有正常结束：流式无效，不再回传工具结果。
      assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'failed:invalid_response', toolCalling: 'skipped' });
      assert.equal(report.phases.streaming.error.message, '工具调用返回前流没有正常结束');
      assert.equal(received.length, 1);
    } else {
      assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'passed', toolCalling: 'failed:invalid_response' });
      assert.equal(report.phases.toolCalling.error.message, '工具结果回传后没有返回可用的文本回复');
      assert.equal(received.length, 2);
    }
  }
});

test('转发链路把 401、模型不存在、429 与上游连不上分别归类，供应商原文与密钥不进入结果', async t => {
  const cases = [
    [401, { error: { message: 'Invalid API key sk-upstream-secret', type: 'authentication_error' } }, 'auth'],
    [404, { error: { message: "The model `model-a` does not exist", code: 'model_not_found' } }, 'model_not_found'],
    [429, { error: { message: 'rate limited sk-upstream-secret', type: 'rate_limit_error' } }, 'rate_limited'],
    [404, { detail: 'Not Found' }, 'protocol_incompatible'],
  ];
  for (const [status, body, kind] of cases) {
    const up = await upstream((_request, response) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    });
    const relay = await startLocalModelRelay();
    t.after(async () => { await relay.close(); await up.close(); });
    const lease = relay.issue({
      connectionId: 'classify-' + status + kind, revision: 'rev', protocol: 'openai-responses', baseUrl: up.url,
      apiKey: 'sk-upstream-secret', authMode: 'bearer', modelId: 'model-a',
    });
    const report = await checkSharedModel(lease, new AbortController().signal);
    assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'failed:' + kind, toolCalling: 'skipped' });
    assert.equal(JSON.stringify(report).includes('sk-upstream-secret'), false);
    assert.equal(JSON.stringify(report).includes('Invalid API key'), false);
  }

  // 上游直接拒绝连接：转发器如实带回连不上，而不是当成上游报了 502。
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const closedPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  for (const [protocol, upstreamProtocol, authMode] of [
    ['openai-responses', undefined, 'bearer'], ['anthropic-messages', 'openai-chat-completions', 'bearer'],
  ]) {
    const relay = await startLocalModelRelay();
    t.after(async () => { await relay.close(); });
    const lease = relay.issue({
      connectionId: 'offline-' + protocol, revision: 'rev', protocol, upstreamProtocol,
      baseUrl: `http://127.0.0.1:${closedPort}/v1`, apiKey: 'sk-secret', authMode, modelId: 'model-a',
    });
    const report = await checkSharedModel(lease, new AbortController().signal);
    assert.deepEqual(verdicts(report), { reachable: 'failed:network', streaming: 'skipped', toolCalling: 'skipped' }, protocol);
  }
});

test('转发链路不把 200 当成通过：非 SSE、空流、只有文本、参数不合规、流中错误与转发器自身的限额各有结论', async t => {
  const scenarios = [
    {
      name: '非 SSE 的 JSON 应答',
      handler: (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"content":[{"type":"text","text":"pong"}]}');
      },
      expect: { reachable: 'passed', streaming: 'failed:protocol_incompatible', toolCalling: 'skipped' },
    },
    {
      name: '只有结束帧的流',
      handler: (_request, response) => sse(response, [['message_stop', { type: 'message_stop' }]]),
      expect: { reachable: 'passed', streaming: 'failed:invalid_response', toolCalling: 'skipped' },
      message: '返回了 HTTP 200，但流里没有有效内容',
    },
    {
      name: '只有文本、没有调用工具',
      handler: (_request, response) => sseChunked(response, [
        ['content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: 'pong' } }],
        ['message_stop', { type: 'message_stop' }],
      ]),
      expect: { reachable: 'passed', streaming: 'passed', toolCalling: 'failed:protocol_incompatible' },
      requests: 1,
    },
    {
      name: '工具参数不合规',
      handler: (_request, response) => sse(response, [
        ['content_block_start', { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tool-1', name: 'creaone_ping', input: {} } }],
        ['content_block_delta', { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"ok":"yes"}' } }],
        ['message_stop', { type: 'message_stop' }],
      ]),
      expect: { reachable: 'passed', streaming: 'passed', toolCalling: 'failed:invalid_response' },
      message: '连接返回了无法解析的 Anthropic Messages 工具参数',
      requests: 1,
    },
    {
      name: '流中返回限流错误事件',
      handler: (_request, response) => sse(response, [
        ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }],
      ]),
      expect: { reachable: 'passed', streaming: 'failed:rate_limited', toolCalling: 'skipped' },
    },
    {
      name: '上游要求重定向',
      handler: (_request, response) => { response.writeHead(302, { location: 'http://127.0.0.1:1/stolen' }); response.end(); },
      expect: { reachable: 'passed', streaming: 'failed:protocol_incompatible', toolCalling: 'skipped' },
    },
  ];
  for (const scenario of scenarios) {
    let requests = 0;
    const up = await upstream((request, response) => {
      requests++;
      void request.resume();
      scenario.handler(request, response);
    });
    const relay = await startLocalModelRelay();
    t.after(async () => { await relay.close(); await up.close(); });
    const lease = relay.issue({
      connectionId: 'shape-' + scenario.name, revision: 'rev', protocol: 'anthropic-messages', baseUrl: up.url,
      apiKey: 'secret', authMode: 'x-api-key', modelId: 'claude-test',
    });
    const report = await checkSharedModel(lease, new AbortController().signal);
    assert.deepEqual(verdicts(report), scenario.expect, scenario.name);
    if (scenario.message) assert.equal(report.phases[Object.keys(report.phases).find(key => report.phases[key].error)].error.message,
      scenario.message);
    if (scenario.requests) assert.equal(requests, scenario.requests, scenario.name);
  }

  // 转发器自己的请求限额不是上游限流：第二次请求被本机拦下时如实说明。
  let requests = 0;
  const up = await upstream((request, response) => {
    void request.resume();
    sseChunked(response, ++requests === 1 ? [
      ['content_block_start', { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tool-1', name: 'creaone_ping', input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"ok":true}' } }],
      ['message_stop', { type: 'message_stop' }],
    ] : [['message_stop', { type: 'message_stop' }]]);
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'limited', revision: 'rev', protocol: 'anthropic-messages', baseUrl: up.url,
    apiKey: 'secret', authMode: 'x-api-key', modelId: 'claude-test', maxRequests: 1,
  });
  const limited = await checkSharedModel(lease, new AbortController().signal);
  assert.deepEqual(verdicts(limited), { reachable: 'passed', streaming: 'passed', toolCalling: 'failed:unknown' });
  assert.match(limited.phases.toolCalling.error.message, /本机转发器未放行/u);
  assert.equal(requests, 1);
});

test('本机转发拒绝非法 Host 头（防 DNS Rebinding）', async t => {
  const relay = await startLocalModelRelay();
  t.after(() => relay.close());
  const lease = relay.issue({
    connectionId: 'host-check', revision: 'rev', protocol: 'anthropic-messages', baseUrl: 'http://127.0.0.1:9',
    apiKey: 'secret', authMode: 'x-api-key', modelId: 'claude-test',
  });
  const parsed = new URL(lease.baseUrl);
  const { request: httpRequest } = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname + '/v1/messages',
      method: 'POST',
      headers: { Host: 'evil.example:' + parsed.port, 'Content-Type': 'application/json' },
    }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end('{}');
  });
  assert.equal(status, 403);
});
