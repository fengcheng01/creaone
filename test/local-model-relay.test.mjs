import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { probeSharedModel } from '../src/runtime/shared-model-probe.ts';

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
  assert.deepEqual(await probeSharedModel(lease, new AbortController().signal), {
    modelId: 'claude-test', protocol: 'anthropic-messages', toolRoundTrip: true,
  });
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
  assert.deepEqual(await probeSharedModel(lease, new AbortController().signal), {
    modelId: 'codex-test', protocol: 'openai-responses', toolRoundTrip: true,
  });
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
    await assert.rejects(
      probeSharedModel(lease, new AbortController().signal),
      protocol === 'openai-responses'
        ? /工具调用返回前未正常结束/u
        : /工具结果回传后没有返回可用的文本回复/u,
    );
    if (protocol === 'openai-responses') assert.equal(received.length, 1);
  }
});
