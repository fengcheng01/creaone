import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import {
  checkSdkModel, endpointLabel, httpFailure, maskModelCheckSecret, modelCheckClients, modelCheckPrompt,
  sharedHarnessesForProvider, streamEventFailure,
} from '../src/runtime/model-check.ts';
import { relayFailureKind } from '../src/runtime/local-model-relay.ts';
import { Models } from '../src/runtime/models.ts';
import { Store } from '../src/storage/db.ts';

/**
 * 按次应答的假模型服务：chat（OpenAI 兼容）与 anthropic 两种协议，记录收到的请求。
 * respond(body, 序号) 返回 { status, body }、{ sse: 帧数组 }、'cut'（半截流后断开）或 'hang'（不应答）。
 */
async function fakeUpstream(respond, protocol = 'chat') {
  const received = [];
  const chunk = choices => 'data: ' + JSON.stringify({
    id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices,
  }) + '\n\n';
  const encoders = {
    chat: {
      frame: choice => chunk([choice]), tail: 'data: [DONE]\n\n',
      cut: { index: 0, delta: { role: 'assistant', content: 'po' }, finish_reason: null },
    },
    anthropic: {
      frame: ([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`, tail: '',
      cut: [['message_start', { message: { id: 'msg', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
        ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }]],
    },
  }[protocol];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const data of req) parts.push(data);
    const body = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
    received.push({ url: req.url, headers: req.headers, body });
    const reply = respond(body, received.length);
    if (reply === 'hang') return;
    if (reply === 'cut') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frames = Array.isArray(encoders.cut) ? encoders.cut : [encoders.cut];
      for (const frame of frames) res.write(encoders.frame(frame));
      res.write(protocol === 'chat'
        ? chunk([{ index: 0, delta: { content: 'ng' }, finish_reason: null }])
        : encoders.frame(['content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ng' } }]));
      setTimeout(() => res.destroy(), 20);
      return;
    }
    if (reply.sse) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const frame of reply.sse) res.write(encoders.frame(frame));
      res.end(encoders.tail);
      return;
    }
    res.writeHead(reply.status, { 'content-type': reply.contentType ?? 'application/json' });
    res.end(reply.body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`, received,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

const chatTool = (args = '{"ok":true}', name = 'creaone_ping') => [
  { index: 0, delta: { tool_calls: [{ index: 0, id: 'call-ping', type: 'function', function: { name, arguments: args } }] }, finish_reason: null },
  { index: 0, delta: {}, finish_reason: 'tool_calls' },
];
const chatText = text => [
  { index: 0, delta: { role: 'assistant', content: text }, finish_reason: null },
  { index: 0, delta: {}, finish_reason: 'stop' },
];
/** 第一次请求回 first，回传工具结果的第二次请求回一句话。 */
const roundTrip = (first, reply = '连接正常') => body =>
  body.messages.at(-1)?.role === 'tool' ? { sse: chatText(reply) } : { sse: first };

const messageStart = id => ['message_start', {
  message: { id, type: 'message', role: 'assistant', content: [], model: 'm', stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } },
}];
const anthropicTool = [
  messageStart('msg_1'),
  ['content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'creaone_ping', input: {} } }],
  ['content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"ok":true}' } }],
  ['content_block_stop', { index: 0 }],
  ['message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }],
  ['message_stop', {}],
];
const anthropicText = text => [
  messageStart('msg_2'),
  ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { index: 0, delta: { type: 'text_delta', text } }],
  ['content_block_stop', { index: 0 }],
  ['message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }],
  ['message_stop', {}],
];

const verdicts = report => Object.fromEntries(
  Object.entries(report.phases).map(([phase, result]) => [phase, result.verdict + (result.error ? ':' + result.error.kind : '')]));

async function fixture(t, respond, { protocol = 'chat', provider = {} } = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-model-check-')));
  const up = await fakeUpstream(respond, protocol);
  const store = new Store(home);
  const host = createKeychain();
  t.after(async () => { await up.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const saved = store.saveProvider({
    name: '测试供应商', apiType: protocol === 'anthropic' ? 'anthropic' : 'openai-compatible',
    baseUrl: up.url, apiKey: 'sk-model-check-secret', models: ['same-name', 'other'], ...provider,
  }, host);
  return { up, models: new Models(store, host), provider: saved };
}

test('HTTP 状态码与响应正文归入稳定类别，供应商原文不进入结果', () => {
  const kind = (status, body = '') => httpFailure(status, body).kind;
  assert.equal(kind(401), 'auth');
  assert.equal(kind(403), 'auth');
  assert.equal(kind(400, '{"error":{"message":"Invalid API key"}}'), 'auth');
  assert.equal(kind(429), 'rate_limited');
  assert.equal(kind(529, '{"error":{"type":"overloaded_error"}}'), 'rate_limited');
  assert.equal(kind(402, '{"error":{"code":"insufficient_quota"}}'), 'rate_limited');
  assert.equal(kind(404, '{"error":{"message":"The model `x` does not exist","code":"model_not_found"}}'), 'model_not_found');
  assert.equal(kind(400, '{"error":{"message":"Unknown model x"}}'), 'model_not_found');
  assert.equal(kind(404, '{"error":{"message":"模型不存在或您无权访问该模型"}}'), 'model_not_found');
  // 404 但正文与模型无关：多半是接口地址写错。
  assert.equal(kind(404, '<h1>Not Found</h1>'), 'protocol_incompatible');
  assert.equal(kind(404), 'protocol_incompatible');
  assert.equal(kind(400, '{"error":{"message":"tool_choice of type function is not supported"}}'), 'protocol_incompatible');
  assert.equal(httpFailure(400, 'tool_choice of type function is not supported').rejectsToolChoice, true);
  assert.equal(httpFailure(400, 'invalid messages').rejectsToolChoice, undefined);
  assert.equal(kind(405), 'protocol_incompatible');
  assert.equal(kind(415), 'protocol_incompatible');
  assert.equal(kind(501), 'protocol_incompatible');
  assert.equal(kind(302), 'protocol_incompatible');
  assert.equal(kind(503), 'server_error');
  assert.equal(kind(502), 'server_error');
  assert.equal(kind(504), 'timeout');
  assert.equal(kind(408), 'timeout');
  assert.equal(kind(204), 'unknown');
  for (const [status, body] of [[401, 'key sk-secret-123'], [404, 'model sk-secret-123 not found'], [429, 'sk-secret-123']]) {
    const result = httpFailure(status, body);
    assert.equal(JSON.stringify(result).includes('sk-secret-123'), false, '供应商原文不得进入结果');
    assert.match(result.message, new RegExp(`HTTP ${status}`));
  }
  assert.equal(streamEventFailure('{"type":"error","error":{"type":"overloaded_error"}}').kind, 'rate_limited');
  assert.equal(streamEventFailure('{"type":"error","error":{"type":"authentication_error"}}').kind, 'auth');
  assert.equal(streamEventFailure('{"type":"error","error":{"type":"api_error","message":"boom"}}').kind, 'invalid_response');
});

test('回复预览抹掉密钥', () => {
  const outcome = { phases: {}, latencyMs: 5, replyPreview: 'pong Bearer sk-abc-123 end' };
  assert.equal(maskModelCheckSecret(outcome, 'sk-abc-123').replyPreview, 'pong Bearer •••••••• end');
  assert.equal(maskModelCheckSecret(outcome, 'sk-other'), outcome);
  assert.equal(maskModelCheckSecret({ phases: {}, latencyMs: 1 }, 'sk-abc-123').replyPreview, undefined);
});

test('结果身份：接口地址去掉查询串与凭证，客户端逐个标记，供应商按类型与内置路由决定可供给哪些 Agent', () => {
  assert.equal(endpointLabel('https://user:pw@gateway.example.com/v1/?key=abc#x'), 'https://gateway.example.com/v1');
  assert.equal(endpointLabel('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1');
  assert.equal(endpointLabel('not a url'), '(无效地址)');
  assert.equal(endpointLabel('mailto:a@b.c'), '(无法识别的地址)');
  assert.deepEqual(modelCheckClients(['claude-code', 'pi']), [
    { harness: 'claude-code', status: 'unverified' }, { harness: 'codex', status: 'unavailable' },
    { harness: 'pi', status: 'unverified' }, { harness: 'mimo-code', status: 'unavailable' },
    { harness: 'opencode', status: 'unavailable' }, { harness: 'omp', status: 'unavailable' },
    { harness: 'deepseek-harness', status: 'unavailable' },
  ]);
  const base = { id: 'p', baseUrl: 'https://a.example.com' };
  assert.deepEqual(
    sharedHarnessesForProvider({ ...base, apiType: 'openai' }),
    ['claude-code', 'codex', 'pi', 'mimo-code', 'opencode', 'omp', 'deepseek-harness'],
  );
  assert.deepEqual(sharedHarnessesForProvider({ ...base, apiType: 'anthropic' }), ['claude-code', 'pi']);
  assert.deepEqual(
    sharedHarnessesForProvider({ ...base, apiType: 'openai-compatible' }),
    ['claude-code', 'pi', 'mimo-code', 'opencode', 'omp', 'deepseek-harness'],
  );
  assert.deepEqual(
    sharedHarnessesForProvider({ id: 'magpie-router', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:3425/v1' }),
    ['claude-code', 'pi', 'mimo-code', 'opencode', 'omp', 'deepseek-harness'],
  );
  assert.equal(relayFailureKind('upstream_unavailable'), 'network');
  assert.equal(relayFailureKind('redirect_blocked'), 'protocol_incompatible');
  assert.equal(relayFailureKind('ticket_request_limit'), undefined);
});

test('成功：依次报告可达、流式有效与工具调用有效；工具不执行，只发送固定的测试提示', { timeout: 20_000 }, async t => {
  const f = await fixture(t, roundTrip(chatTool()));
  const report = await f.models.test(f.provider.id, 'same-name', new AbortController().signal);
  assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'passed', toolCalling: 'passed' });
  assert.equal(report.replyPreview, '连接正常');
  for (const phase of ['reachable', 'streaming', 'toolCalling']) assert.equal(typeof report.phases[phase].latencyMs, 'number', phase);
  assert.ok(report.latencyMs > 0);
  assert.ok(Math.abs(Date.now() - new Date(report.checkedAt).getTime()) < 60_000);
  assert.deepEqual(report.target, {
    kind: 'provider', id: f.provider.id, protocol: 'openai-chat-completions', modelId: 'same-name', endpoint: f.up.url,
  });
  // 上游链路通过不代表这些客户端已通过：逐个如实标记。
  assert.deepEqual(report.clients, [
    { harness: 'claude-code', status: 'unverified' }, { harness: 'codex', status: 'unavailable' },
    { harness: 'pi', status: 'unverified' }, { harness: 'mimo-code', status: 'unverified' },
    { harness: 'opencode', status: 'unverified' }, { harness: 'omp', status: 'unverified' },
    { harness: 'deepseek-harness', status: 'unverified' },
  ]);
  assert.equal(f.up.received.length, 2);
  const [first, second] = f.up.received.map(item => item.body);
  assert.equal(first.model, 'same-name');
  assert.equal(first.stream, true);
  assert.equal(first.messages.length, 1);
  assert.equal(first.messages[0].content, modelCheckPrompt);
  assert.deepEqual(Object.keys(first.tools[0].function).sort(), ['description', 'name', 'parameters']);
  assert.equal(first.tools[0].function.name, 'creaone_ping');
  assert.deepEqual(first.tool_choice, { type: 'function', function: { name: 'creaone_ping' } });
  // 第二次请求只带回工具结果，不携带任何项目内容；密钥只出现在请求头。
  assert.equal(second.messages.at(-1).role, 'tool');
  assert.deepEqual(JSON.parse(second.messages.at(-1).content), { ok: true });
  assert.equal(JSON.stringify(f.up.received.map(item => item.body)).includes('sk-model-check-secret'), false);
});

test('200 但流里没有有效内容：可达通过，流式不通过，工具调用不再发送请求', { timeout: 20_000 }, async t => {
  const variants = [
    () => ({ status: 200, contentType: 'application/json', body: '{"choices":[{"message":{"content":"pong"}}]}' }),
    () => ({ sse: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: 'stop' }] }),
    () => ({ sse: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  ];
  for (const respond of variants) {
    const f = await fixture(t, respond);
    const report = await f.models.test(f.provider.id, 'same-name', new AbortController().signal);
    assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'failed:invalid_response', toolCalling: 'skipped' });
    assert.equal(report.phases.streaming.error.message, '返回了 HTTP 200，但流里没有有效内容');
    assert.equal(f.up.received.length, 1);
  }
});

test('只有文本、参数不合规或调用其他工具：流式通过，工具调用不通过且不发送第二次请求', { timeout: 30_000 }, async t => {
  const textOnly = await fixture(t, roundTrip(chatText('pong')));
  const textReport = await textOnly.models.test(textOnly.provider.id, 'same-name', new AbortController().signal);
  assert.deepEqual(verdicts(textReport), { reachable: 'passed', streaming: 'passed', toolCalling: 'failed:protocol_incompatible' });
  assert.equal(textReport.phases.toolCalling.error.message, '接口没有执行强制工具调用，只返回了文本');
  assert.equal(textOnly.up.received.length, 1);
  const cases = [
    [roundTrip(chatTool('{"ok":"yes"}')), '工具调用参数不符合约定'],
    [roundTrip(chatTool('{"ok":')), '工具调用参数不符合约定'],
    [roundTrip(chatTool('{}', 'delete_everything')), '模型调用了约定之外的工具'],
  ];
  for (const [respond, message] of cases) {
    const f = await fixture(t, respond);
    const report = await f.models.test(f.provider.id, 'same-name', new AbortController().signal);
    assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'passed', toolCalling: 'failed:invalid_response' });
    assert.equal(report.phases.toolCalling.error.message, message);
    assert.equal(f.up.received.length, 1);
  }
});

test('接口拒绝强制工具调用参数时改由提示词要求再试一次；自动模式下只回文本仍不算通过', { timeout: 20_000 }, async t => {
  let rejected = false;
  const f = await fixture(t, body => !rejected && body.tool_choice?.type === 'function'
    ? (rejected = true, { status: 400, body: '{"error":{"message":"tool_choice of type function is not supported"}}' })
    : roundTrip(chatTool())(body));
  const report = await f.models.test(f.provider.id, 'same-name', new AbortController().signal);
  assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'passed', toolCalling: 'passed' });
  assert.equal(f.up.received.length, 3);
  assert.equal(f.up.received[0].body.tool_choice.type, 'function');
  assert.equal(f.up.received[1].body.tool_choice, 'auto');

  // 接口拒绝强制参数、改由提示词要求后仍只回文本：同样不能当成工具能力通过。
  let lazyRejected = false;
  const lazy = await fixture(t, body => !lazyRejected && body.tool_choice?.type === 'function'
    ? (lazyRejected = true, { status: 400, body: '{"error":{"message":"tool_choice is not supported"}}' })
    : { sse: chatText('pong') });
  const textOnly = await lazy.models.test(lazy.provider.id, 'same-name', new AbortController().signal);
  assert.deepEqual(verdicts(textOnly), { reachable: 'passed', streaming: 'passed', toolCalling: 'failed:invalid_response' });
  assert.equal(textOnly.phases.toolCalling.error.message, '模型没有调用工具，只返回了文本');
});

test('401、模型不存在、404 地址错误、429 与 5xx：可达通过，按类别记在流式阶段，原文不外泄', { timeout: 30_000 }, async t => {
  const cases = [
    [401, '{"error":{"message":"Invalid API key sk-model-check-secret"}}', 'auth'],
    [404, '{"error":{"message":"The model `same-name` does not exist"}}', 'model_not_found'],
    [404, '<h1>Not Found</h1>', 'protocol_incompatible'],
    [429, '{"error":{"message":"rate limited"}}', 'rate_limited'],
    [503, 'Service Unavailable', 'server_error'],
  ];
  for (const [status, body, kind] of cases) {
    const f = await fixture(t, () => ({ status, body }));
    const report = await f.models.test(f.provider.id, 'same-name', new AbortController().signal);
    assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'failed:' + kind, toolCalling: 'skipped' }, body);
    assert.equal(f.up.received.length, 1);
    assert.equal(JSON.stringify(report).includes('sk-model-check-secret'), false, '错误原文里的密钥不得进入结果');
    assert.equal(JSON.stringify(report).includes('Invalid API key'), false, '供应商原文不得进入结果');
  }
});

test('连不上、超时、流中途断开与调用方中止：各有对应结论，都不算通过', { timeout: 30_000 }, async t => {
  // 先占一个端口再放开，得到一个确实拒绝连接的本机地址。
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const closedPort = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const refused = await fixture(t, () => 'hang', { provider: { baseUrl: `http://127.0.0.1:${closedPort}/v1` } });
  const offline = await refused.models.test(refused.provider.id, 'same-name', new AbortController().signal);
  assert.deepEqual(verdicts(offline), { reachable: 'failed:network', streaming: 'skipped', toolCalling: 'skipped' });
  assert.equal(offline.replyPreview, undefined);
  assert.match(offline.phases.reachable.error.message, /无法连接模型服务/u);

  const hanging = await fixture(t, () => 'hang');
  const model = hanging.models.connect({ id: 'same-name', provider: hanging.provider });
  const timedOut = await checkSdkModel(model, new AbortController().signal, 300);
  assert.deepEqual(verdicts({ phases: timedOut.phases }), { reachable: 'failed:timeout', streaming: 'skipped', toolCalling: 'skipped' });

  const cut = await fixture(t, () => 'cut');
  const interrupted = await cut.models.test(cut.provider.id, 'same-name', new AbortController().signal);
  assert.deepEqual(verdicts(interrupted), { reachable: 'passed', streaming: 'failed:invalid_response', toolCalling: 'skipped' });
  assert.equal(interrupted.phases.streaming.error.message, '流式响应中途断开，没有正常结束');

  const stopped = new Error('测试已中止');
  await assert.rejects(checkSdkModel(model, AbortSignal.abort(stopped)), stopped);
});

test('模型把凭证回显在回复里时，预览与整份结果都不含明文密钥', { timeout: 20_000 }, async t => {
  let authorization = '';
  const f = await fixture(t, body => {
    if (body.messages.at(-1)?.role === 'tool') return { sse: chatText('pong ' + authorization) };
    authorization = f.up.received.at(-1).headers.authorization;
    return { sse: chatTool() };
  });
  const report = await f.models.test(f.provider.id, 'other', new AbortController().signal);
  assert.equal(report.replyPreview, 'pong Bearer ••••••••');
  assert.equal(JSON.stringify(report).includes('sk-model-check-secret'), false);
  assert.equal(report.target.modelId, 'other');
});

test('Anthropic 协议同样分三段报告，强制工具调用按 Anthropic 的写法发送', { timeout: 20_000 }, async t => {
  const f = await fixture(t, body => ({ sse: body.messages.at(-1)?.content?.[0]?.type === 'tool_result' ? anthropicText('连接正常') : anthropicTool }),
    { protocol: 'anthropic' });
  const report = await f.models.test(f.provider.id, 'same-name', new AbortController().signal);
  assert.deepEqual(verdicts(report), { reachable: 'passed', streaming: 'passed', toolCalling: 'passed' });
  assert.equal(report.target.protocol, 'anthropic-messages');
  assert.deepEqual(report.clients.map(item => item.harness + ':' + item.status),
    ['claude-code:unverified', 'codex:unavailable', 'pi:unverified', 'mimo-code:unavailable', 'opencode:unavailable', 'omp:unavailable', 'deepseek-harness:unavailable']);
  assert.deepEqual(f.up.received[0].body.tool_choice, { type: 'tool', name: 'creaone_ping' });
  assert.equal(f.up.received[1].body.messages.at(-1).content[0].type, 'tool_result');
  assert.equal(f.up.received[0].headers['x-api-key'], 'sk-model-check-secret');
});

test('同名模型在不同连接上各有自己的结果身份，不能沿用对方的结果', { timeout: 20_000 }, async t => {
  const good = await fixture(t, roundTrip(chatTool()));
  const bad = await fixture(t, () => ({ status: 401, body: '{"error":{"message":"Invalid API key"}}' }));
  const passed = await good.models.test(good.provider.id, 'same-name', new AbortController().signal);
  const failed = await bad.models.test(bad.provider.id, 'same-name', new AbortController().signal);
  assert.deepEqual(verdicts(passed), { reachable: 'passed', streaming: 'passed', toolCalling: 'passed' });
  assert.deepEqual(verdicts(failed), { reachable: 'passed', streaming: 'failed:auth', toolCalling: 'skipped' });
  assert.notEqual(JSON.stringify(passed.target), JSON.stringify(failed.target));
  // 同一连接上换了模型，身份也随之改变。
  const other = await good.models.test(good.provider.id, 'other', new AbortController().signal);
  assert.notEqual(JSON.stringify(other.target), JSON.stringify(passed.target));
});
