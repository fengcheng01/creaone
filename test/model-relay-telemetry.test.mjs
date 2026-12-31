import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { ExternalMeter, TurnPerformanceMeter } from '../src/runtime/telemetry.ts';

async function upstream(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/v1`, close: () => new Promise(resolve => server.close(resolve)) };
}

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

test('Relay 按真实 HTTP 请求记录 Chat SSE 的输出、TTFT、解码速度与最终 usage', { timeout: 10_000 }, async t => {
  const model = await upstream(async (request, response) => {
    for await (const _chunk of request) void _chunk;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
    await delay(20);
    response.write('data: {"choices":[{"delta":{"content":"中"}}]}\n\n');
    await delay(40);
    response.write('data: {"choices":[{"delta":{"content":"文"}}]}\n\n');
    response.write('data: {"choices":[],"usage":{"completion_tokens":17,"prompt_tokens":900}}\n\n');
    response.end('data: [DONE]\n\n');
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await model.close(); });
  const meter = new TurnPerformanceMeter();
  const events = [];
  const lease = relay.issue({
    connectionId: 'telemetry', revision: 'rev', protocol: 'openai-chat-completions',
    baseUrl: model.url, apiKey: 'secret', authMode: 'bearer', modelId: 'model-a',
    onMetric: event => {
      events.push(event);
      meter.accept(event);
    },
  });
  const response = await fetch(lease.baseUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'model-a', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /中[\s\S]*文/u);

  assert.equal(events[0].type, 'start');
  assert.equal(events[0].source, 'relay');
  assert.equal(new Set(events.map(event => event.requestId)).size, 1);
  assert.deepEqual(events.filter(event => event.type === 'output').map(event => event.delta), ['中', '文']);
  assert.equal(events.find(event => event.type === 'usage').outputTokens, 17);
  assert.equal(events.at(-1).type, 'finish');
  const snapshot = meter.snapshot();
  assert.equal(snapshot.outputTokens, 17);
  assert.equal(snapshot.estimated, false);
  assert.ok(snapshot.ttftMs > 0, 'TTFT 应包含等待上游与角色空包，但不以角色包作为首 Token');
  assert.ok(snapshot.decodeMs > 0);
  assert.ok(snapshot.tokensPerSec > 0);
});

test('OMP 共享模型单请求对账：Relay 与原生遥测只累计一次', { timeout: 10_000 }, async t => {
  const model = await upstream(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    assert.equal(JSON.parse(body).messages[0].content, 'hi');
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"choices":[{"delta":{"content":"中"}}]}\n\n');
    await delay(20);
    response.write('data: {"choices":[{"delta":{"content":"文"}}]}\n\n');
    response.write('data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":40,'
      + '"prompt_tokens_details":{"cached_tokens":800}}}\n\n');
    response.end('data: [DONE]\n\n');
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await model.close(); });
  const meter = new ExternalMeter();
  const lease = relay.issue({
    connectionId: 'omp-single', revision: 'rev', protocol: 'openai-chat-completions',
    baseUrl: model.url, apiKey: 'secret', authMode: 'bearer', modelId: 'model-a',
    onMetric: event => meter.metric(event),
  });
  const response = await fetch(lease.baseUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'model-a', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /中[\s\S]*文/u);

  // 同一请求在 OMP 原生 RPC 侧还有一条消息级用量与增量，requestId 与 Relay 不同。
  meter.metric({ type: 'start', requestId: 'omp-msg-1', source: 'adapter' });
  meter.metric({ type: 'output', requestId: 'omp-msg-1', delta: '中' });
  meter.metric({ type: 'output', requestId: 'omp-msg-1', delta: '文' });
  meter.metric({
    type: 'usage', requestId: 'omp-msg-1', source: 'omp',
    inputTokens: 1000, uncachedInputTokens: 200, cacheReadInputTokens: 800, outputTokens: 40,
    cacheReported: true, final: true,
  });
  meter.metric({ type: 'finish', requestId: 'omp-msg-1', outcome: 'complete' });

  const base = {
    rounds: 0, steps: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0,
    lastContextTokens: 0, contextWindow: 0, tokensPerSec: 0, cacheHitRate: 0,
  };
  const stats = meter.snapshot(base, 'model-a', true);
  assert.equal(stats.inputTokens, 1000);
  assert.equal(stats.outputTokens, 40);
  assert.equal(stats.cachedInputTokens, 800);
  assert.equal(stats.cacheHitRate, 80);
  assert.equal(stats.lastTurnTelemetry.modelRequests, 1, '单次模型请求只计 1 次');
  assert.equal(stats.lastTurnTelemetry.tokens.inputTokens, 1000);
  assert.equal(stats.lastTurnTelemetry.tokens.outputTokens, 40);
  assert.equal(stats.throughput.model.outputTokens, 40, '性能遥测不得重复累计输出');
  assert.equal(stats.throughput.model.requestCount, 1);
});

test('同一轮并发请求使用独立 requestId，取消不会串入其他请求', { timeout: 10_000 }, async t => {
  const model = await upstream(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const selected = JSON.parse(body).messages[0].content;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: selected + ':a' } }] })}\n\n`);
    if (selected === 'slow') await delay(400);
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: selected + ':b' } }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [], usage: { completion_tokens: selected === 'slow' ? 9 : 4 } })}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await model.close(); });
  const meter = new TurnPerformanceMeter();
  const lease = relay.issue({
    connectionId: 'parallel', revision: 'rev', protocol: 'openai-chat-completions',
    baseUrl: model.url, apiKey: '', authMode: 'bearer', modelId: 'model-a', maxConcurrent: 2,
    onMetric: event => meter.accept(event),
  });
  const send = async (content, signal) => fetch(lease.baseUrl + '/v1/chat/completions', {
    method: 'POST', signal,
    headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'model-a', stream: true, messages: [{ role: 'user', content }] }),
  });
  const controller = new AbortController();
  const slow = send('slow', controller.signal)
    .then(response => response.text())
    .catch(() => undefined);
  await delay(30);
  const fast = await send('fast', AbortSignal.timeout(2_000));
  assert.equal(fast.status, 200);
  await fast.text();
  controller.abort();
  await slow;
  await delay(50);
  const snapshot = meter.snapshot();
  assert.equal(snapshot.requestCount, 2);
  assert.ok(snapshot.outputTokens >= 4);
  assert.ok(snapshot.outputTokens <= 13);
});

test('Relay 透传统计时为 Anthropic 与 Responses 建立相同请求级用量', async t => {
  const cases = [
    {
      protocol: 'anthropic-messages', path: '/v1/messages', output: '甲',
      frames: [
        ['message_start', { type: 'message_start', message: { id: 'a1', usage: { output_tokens: 1 } } }],
        ['content_block_delta', { type: 'content_block_delta', delta: { type: 'text_delta', text: '甲' } }],
        ['message_delta', { type: 'message_delta', usage: { output_tokens: 21 } }],
        ['message_stop', { type: 'message_stop' }],
      ],
    },
    {
      protocol: 'openai-responses', path: '/v1/responses', output: '乙',
      frames: [
        ['response.output_text.delta', { type: 'response.output_text.delta', delta: '乙' }],
        ['response.completed', { type: 'response.completed', response: { usage: { output_tokens: 22 } } }],
      ],
    },
  ];
  for (const item of cases) await t.test(item.protocol, async t => {
    const model = await upstream(async (request, response) => {
      for await (const chunk of request) void chunk;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [event, data] of item.frames) {
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      response.end();
    });
    const relay = await startLocalModelRelay();
    t.after(async () => { await relay.close(); await model.close(); });
    const events = [];
    const lease = relay.issue({
      connectionId: item.protocol, revision: 'rev', protocol: item.protocol, baseUrl: model.url,
      apiKey: 'secret', authMode: item.protocol === 'anthropic-messages' ? 'x-api-key' : 'bearer',
      modelId: 'model-a', onMetric: event => events.push(event),
    });
    const response = await fetch(lease.baseUrl + item.path, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + lease.token, 'content-type': 'application/json',
        ...(item.protocol === 'anthropic-messages' ? { 'anthropic-version': '2023-06-01' } : {}),
      },
      body: JSON.stringify({ model: 'model-a', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(events.filter(event => event.type === 'output').map(event => event.delta), [item.output]);
    assert.equal(events.find(event => event.type === 'usage').outputTokens, item.protocol === 'anthropic-messages' ? 21 : 22);
    assert.equal(events.at(-1).type, 'finish');
  });
});

test('Anthropic 协议桥接观察上游原始 Chat SSE：无 usage 保留估算，有最终 usage 才精确校正', async t => {
  for (const withUsage of [false, true]) await t.test(withUsage ? '最终 usage' : '无 usage', async t => {
    const model = await upstream(async (request, response) => {
      for await (const chunk of request) void chunk;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
      response.write('data: {"choices":[{"delta":{"content":"甲"}}]}\n\n');
      await delay(30);
      response.write('data: {"choices":[{"delta":{"content":"乙"},"finish_reason":"stop"}]}\n\n');
      if (withUsage) {
        response.write('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":19}}\n\n');
      }
      response.end('data: [DONE]\n\n');
    });
    const relay = await startLocalModelRelay();
    t.after(async () => { await relay.close(); await model.close(); });
    const events = [];
    const meter = new TurnPerformanceMeter();
    const lease = relay.issue({
      connectionId: 'bridge-' + withUsage, revision: 'rev',
      protocol: 'anthropic-messages', upstreamProtocol: 'openai-chat-completions',
      baseUrl: model.url, apiKey: 'secret', authMode: 'bearer', modelId: 'model-a',
      onMetric: event => {
        events.push(event);
        meter.accept(event);
      },
    });
    const response = await fetch(lease.baseUrl + '/v1/messages', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'model-a', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /甲[\s\S]*乙/u);
    const snapshot = meter.snapshot();
    assert.equal(snapshot.outputTokens, withUsage ? 19 : 2);
    assert.equal(snapshot.estimated, !withUsage);
    assert.ok(snapshot.tokensPerSec > 0, '缺少 usage 时仍应保留基于有效增量的估算 TPS');
    if (withUsage) {
      assert.equal(events.find(event => event.type === 'usage').outputTokens, 19);
    } else {
      assert.equal(events.some(event => event.type === 'usage'), false);
    }
  });
});

test('Anthropic 中途取消不把 message_start 的初始 1 Token 当成最终 usage', { timeout: 10_000 }, async t => {
  const released = Promise.withResolvers();
  const model = await upstream(async (request, response) => {
    for await (const chunk of request) void chunk;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`event: message_start\ndata: ${JSON.stringify({
      type: 'message_start', message: { id: 'm1', usage: { output_tokens: 1 } },
    })}\n\n`);
    response.write(`event: content_block_delta\ndata: ${JSON.stringify({
      type: 'content_block_delta', delta: { type: 'text_delta', text: '半截' },
    })}\n\n`);
    await released.promise;
    response.end();
  });
  const relay = await startLocalModelRelay();
  t.after(async () => {
    released.resolve();
    await relay.close();
    await model.close();
  });
  const events = [];
  const meter = new TurnPerformanceMeter();
  const lease = relay.issue({
    connectionId: 'cancel', revision: 'rev', protocol: 'anthropic-messages',
    baseUrl: model.url, apiKey: 'secret', authMode: 'x-api-key', modelId: 'model-a',
    onMetric: event => {
      events.push(event);
      meter.accept(event);
    },
  });
  const controller = new AbortController();
  const response = await fetch(lease.baseUrl + '/v1/messages', {
    method: 'POST', signal: controller.signal,
    headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'model-a', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const reader = response.body.getReader();
  await reader.read();
  controller.abort();
  await reader.cancel().catch(() => {});
  await delay(80);
  released.resolve();
  assert.equal(events.some(event => event.type === 'usage'), false);
  assert.deepEqual(events.at(-1), { type: 'finish', requestId: events[0].requestId, outcome: 'cancelled' });
  const snapshot = meter.snapshot();
  assert.equal(snapshot.estimated, true);
});
