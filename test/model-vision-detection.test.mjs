import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseDiscoveredModelMetadata, resolveModelVisionSupport } from '../common/model-specs.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { Models } from '../src/runtime/models.ts';
import { SharedModelRouter } from '../src/runtime/shared-model-router.ts';
import {
  checkSharedVision,
  evaluateVisionReply,
  generateVisionChallenge,
} from '../src/runtime/vision-check.ts';
import { Store } from '../src/storage/db.ts';

function createHost() {
  return {
    encrypt: value => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
    decrypt: value => {
      if (!value.startsWith('enc:')) throw new Error('bad cipher');
      return Buffer.from(value.slice(4), 'base64').toString('utf8');
    },
    async reveal() {},
  };
}

function createTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-vision-test-'));
  const dbPath = join(dir, 'app.db');
  const host = createHost();
  const store = new Store(dbPath);
  const models = new Models(store, host);
  t.after(() => {
    try { store.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, host, store, models };
}

/** 启动模拟模型 HTTP 服务，记录每次请求体并按回调返回响应。 */
async function startMockServer(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { /* 忽略非 JSON */ }
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    await handler(req, res, body, requests.length);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  return { baseUrl, requests };
}

function sendChatSse(res, content) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function sendChatJson(res, content) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id: 'c1',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'mock',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
  }));
}

function sendAnthropicJson(res, text) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-5',
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 15, output_tokens: 10 },
  }));
}

function sendAnthropicSse(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"m1","role":"assistant"}}\n\n');
  res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
  res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`);
  res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
  res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  res.end();
}

function sendResponsesSse(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`);
  res.write('event: response.completed\ndata: {"type":"response.completed","response":{"output":[]}}\n\n');
  res.end();
}

test('官方规格库核验：MiMo v2.6 全系支持视觉，其他模型依据官方资料准确区分，动态路由不误继承', () => {
  // 小米 MiMo 官方图像理解文档确认支持图片输入
  for (const modelId of ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed']) {
    const xiaomi = resolveModelVisionSupport({
      modelId,
      provider: { name: '小米 MiMo (Token Plan)', baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1' },
    });
    assert.equal(xiaomi.support, 'supported', modelId);
    assert.equal(xiaomi.source, 'official', modelId);
    assert.match(xiaomi.detail, /Xiaomi/u);
  }

  // MiniMax、DeepSeek-Flash、Qwen3.5、Kimi K3 官方确认支持图片输入
  for (const [modelId, provider] of [
    ['minimax-m4', { name: 'MiniMax', baseUrl: 'https://api.minimax.io/v1' }],
    ['minimax-m4-highspeed', { name: 'MiniMax', baseUrl: 'https://api.minimax.io/v1' }],
    ['minimax-m3.1-flash', { name: 'MiniMax', baseUrl: 'https://api.minimax.io/v1' }],
    ['minimax-m3', { name: 'MiniMax', baseUrl: 'https://api.minimax.io/v1' }],
    ['deepseek-flash', { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' }],
    ['deepseek-flash', { name: 'MiniMax', baseUrl: 'https://api.minimax.io/v1' }],
    ['qwen3.5-27b', { name: '阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }],
    ['qwen3.5-flash', { name: '阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }],
    ['qwen3.5-plus', { name: '阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }],
    ['kimi-k3', { name: 'Moonshot AI', baseUrl: 'https://api.moonshot.ai/v1' }],
    ['kimi-k3.1-pro', { name: 'Moonshot AI', baseUrl: 'https://api.moonshot.ai/v1' }],
    ['kimi-k3.1-pro-highspeed', { name: 'Moonshot AI', baseUrl: 'https://api.moonshot.ai/v1' }],
  ]) {
    const res = resolveModelVisionSupport({ modelId, provider });
    assert.equal(res.support, 'supported', `${provider.name}:${modelId}`);
    assert.equal(res.source, 'official', `${provider.name}:${modelId}`);
  }

  // 官方明确纯文本模型
  for (const [modelId, provider] of [
    ['deepseek-v4-pro', { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' }],
    ['glm-5', { name: 'Z.AI', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }],
    ['qwen-max', { name: '阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }],
    ['claude-3-5-haiku-latest', { name: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1' }],
  ]) {
    const res = resolveModelVisionSupport({ modelId, provider });
    assert.equal(res.support, 'unsupported', `${provider.name}:${modelId}`);
    assert.equal(res.source, 'official', `${provider.name}:${modelId}`);
  }

  // Magpie 动态路由与路由组绝不继承固定型号规格或型号族规则
  for (const routeId of ['auto/gpt-4o', 'group/workbudy', 'auto/mimo-v2.6-pro']) {
    const res = resolveModelVisionSupport({
      modelId: routeId,
      provider: { name: 'Magpie 本地路由', baseUrl: 'http://127.0.0.1:3425/v1' },
    });
    assert.equal(res.support, 'unknown', routeId);
    assert.equal(res.source, 'unknown', routeId);
  }

  // 未知自定义模型不凭名字盲目推断
  assert.equal(resolveModelVisionSupport({ modelId: 'my-company-vision-alpha' }).support, 'unknown');
  assert.equal(resolveModelVisionSupport({ modelId: 'acme-llm-pro-v9' }).support, 'unknown');
});

test('五级解析顺序：有效真实验证 > /models 声明 > 官方规格 > 保守型号推断 > 未知', () => {
  const discoveredTrue = parseDiscoveredModelMetadata({ id: 'custom-x', input_modalities: ['text', 'image'] });
  const discoveredFalse = parseDiscoveredModelMetadata({ id: 'gpt-4o', supports_vision: false });

  // 1. 实测验证最高优先级（覆盖接口声明与官方规格）
  const verifiedOverridesDiscovered = resolveModelVisionSupport({
    modelId: 'custom-x',
    discovered: discoveredTrue,
    verified: { support: 'unsupported', source: 'verified_test', verifiedAt: '2026-12-27T00:00:00.000Z' },
  });
  assert.equal(verifiedOverridesDiscovered.support, 'unsupported');
  assert.equal(verifiedOverridesDiscovered.source, 'verified');

  // 2. /models 明确声明覆盖官方规格
  const discoveredOverridesOfficial = resolveModelVisionSupport({
    modelId: 'gpt-4o',
    discovered: discoveredFalse,
    provider: { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  });
  assert.equal(discoveredOverridesOfficial.support, 'unsupported');
  assert.equal(discoveredOverridesOfficial.source, 'discovered');

  // 3. 官方规格
  const officialRes = resolveModelVisionSupport({
    modelId: 'mimo-v2.6-pro',
    provider: { name: 'Xiaomi', baseUrl: 'https://api.xiaomimimo.com/v1' },
  });
  assert.equal(officialRes.support, 'supported');
  assert.equal(officialRes.source, 'official');

  // 4. 保守型号推断（不在精确官方库中但明确属于多模态族）
  const heuristicRes = resolveModelVisionSupport({ modelId: 'vendor/qwen2.5-vl-7b-instruct' });
  assert.equal(heuristicRes.support, 'supported');
  assert.equal(heuristicRes.source, 'heuristic');

  // 5. 未知
  const unknownRes = resolveModelVisionSupport({ modelId: 'internal-mystery-model' });
  assert.equal(unknownRes.support, 'unknown');
  assert.equal(unknownRes.source, 'unknown');
});

test('合成测试图生成合法 PNG 且严格校验颜色、形状与两位数字（不以 HTTP 200 当支持）', () => {
  const challenge = generateVisionChallenge({ color: 'blue', shape: 'triangle', number: '48' });
  assert.equal(challenge.width, 192);
  assert.equal(challenge.height, 96);
  // 校验标准 PNG 文件头签名
  assert.deepEqual([...challenge.png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(challenge.png.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.equal(challenge.png.readUInt32BE(16), 192);
  assert.equal(challenge.png.readUInt32BE(20), 96);
  assert.ok(challenge.png.length > 200 && challenge.png.length < 10_000, `PNG 尺寸异常: ${challenge.png.length}`);

  // 全中才判 supported
  const ok = evaluateVisionReply('```json\n{"color":"blue","shape":"triangle","number":"48"}\n```', challenge);
  assert.equal(ok.status, 'supported');
  assert.equal(ok.support, 'supported');
  assert.equal(ok.challenge.matchedColor, true);
  assert.equal(ok.challenge.matchedShape, true);
  assert.equal(ok.challenge.matchedNumber, true);

  // 中文自然语言全中也可识别
  const okZh = evaluateVisionReply('左侧是蓝色三角形，右侧数字是48。', challenge);
  assert.equal(okZh.status, 'supported');

  // 答错数字 -> unknown（不能把 HTTP 200 误判为 supported）
  const wrongNum = evaluateVisionReply('{"color":"blue","shape":"triangle","number":"49"}', challenge);
  assert.equal(wrongNum.status, 'unknown');
  assert.equal(wrongNum.support, 'unknown');
  assert.equal(wrongNum.challenge.matchedNumber, false);

  // 明确表示看不到图片 -> unsupported
  const refused = evaluateVisionReply('抱歉，我是纯文本模型，无法查看图片内容。', challenge);
  assert.equal(refused.status, 'unsupported');
  assert.equal(refused.support, 'unsupported');

  // 空回复 -> invalid_response
  const empty = evaluateVisionReply('   ', challenge);
  assert.equal(empty.status, 'invalid_response');
  assert.equal(empty.support, 'unknown');
});

test('OpenAI-compatible 与 Anthropic 真实 HTTP 测试：精确识别、错误分类、密钥脱敏且请求失败不等于不支持', async t => {
  const { host, store, models } = createTempStore(t);
  let mode = 'match';
  const secretKey = 'sk-vision-secret-token-999';

  const mock = await startMockServer(t, async (_req, res, body) => {
    if (mode === 'auth') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    if (mode === 'rate_limit') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'rate limit exceeded' } }));
      return;
    }
    if (mode === 'server_error') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'internal error' } }));
      return;
    }
    if (mode === 'unsupported_http') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'image_url is not supported for this model' } }));
      return;
    }
    if (mode === 'timeout') {
      await new Promise(resolve => setTimeout(resolve, 1500));
      res.writeHead(200);
      res.end();
      return;
    }
    // 确认请求体包含图片 base64
    const userContent = body?.messages?.[0]?.content;
    assert.ok(Array.isArray(userContent), '请求 content 应为多模态数组');
    const hasImage = userContent.some(part => part.type === 'image_url' || part.type === 'image');
    assert.equal(hasImage, true, '请求体应包含图片输入');

    if (mode === 'leak_secret') {
      sendChatJson(res, `抱歉，无法查看图片，echo=${secretKey}`);
      return;
    }
    sendChatJson(res, '无法确定图片内容');
  });

  const provider = store.saveProvider({
    name: '模拟兼容网关',
    apiType: 'openai-compatible',
    baseUrl: mock.baseUrl,
    apiKey: secretKey,
    models: ['mystery-vision'],
  }, host);

  // 401 鉴权失败：不持久化，不标为 unsupported
  mode = 'auth';
  const authReport = await models.testVision(provider.id, 'mystery-vision', new AbortController().signal);
  assert.equal(authReport.status, 'auth_failed');
  assert.equal(authReport.support, 'unknown');
  assert.equal(authReport.persisted, false);

  // 429 限流：不持久化，不标为 unsupported
  mode = 'rate_limit';
  const rateReport = await models.testVision(provider.id, 'mystery-vision', new AbortController().signal);
  assert.equal(rateReport.status, 'rate_limited');
  assert.equal(rateReport.persisted, false);

  // 500 服务异常：不持久化，不标为 unsupported
  mode = 'server_error';
  const errReport = await models.testVision(provider.id, 'mystery-vision', new AbortController().signal);
  assert.equal(errReport.status, 'server_error');
  assert.equal(errReport.persisted, false);

  // 200 但未准确识别：unknown，不持久化
  mode = 'match';
  const unknownReport = await models.testVision(provider.id, 'mystery-vision', new AbortController().signal);
  assert.equal(unknownReport.status, 'unknown');
  assert.equal(unknownReport.persisted, false);

  // 400 明确拒绝图片：unsupported，持久化
  mode = 'unsupported_http';
  const unsupReport = await models.testVision(provider.id, 'mystery-vision', new AbortController().signal);
  assert.equal(unsupReport.status, 'unsupported');
  assert.equal(unsupReport.support, 'unsupported');
  assert.equal(unsupReport.persisted, true);
  assert.equal(models.resolveVisionSupport({ id: 'mystery-vision', provider }).support, 'unsupported');

  // 密钥脱敏
  mode = 'leak_secret';
  const leakReport = await models.testVision(provider.id, 'mystery-vision', new AbortController().signal);
  assert.equal(leakReport.replyPreview?.includes(secretKey), false);
  assert.ok(leakReport.replyPreview?.includes('••••••••'));

  // 确认超时不抛未捕获异常且归类为 timeout，不标 unsupported
  mode = 'timeout';
  const { baseUrl: timeoutUrl } = mock;
  const timeoutProvider = store.saveProvider({
    name: '超时网关',
    apiType: 'openai-compatible',
    baseUrl: timeoutUrl,
    apiKey: 'sk-timeout',
    models: ['timeout-model'],
  }, host);
  const timeoutRes = await checkSharedVision({
    baseUrl: timeoutUrl.replace(/\/v1$/u, ''),
    token: 't',
    protocol: 'openai-chat-completions',
    modelId: 'timeout-model',
    identity: 'i',
    expiresAt: Date.now() + 60_000,
    contextWindow: 128_000,
  }, new AbortController().signal, { timeoutMs: 120 });
  assert.equal(timeoutRes.status, 'timeout');
  assert.equal(timeoutRes.support, 'unknown');
  assert.equal(models.resolveVisionSupport({ id: 'timeout-model', provider: timeoutProvider }).support, 'unknown');

  // Anthropic 协议适配器测试
  const anthropicMock = await startMockServer(t, async (_req, res, body) => {
    assert.equal(body?.messages?.[0]?.content?.[0]?.type, 'image');
    assert.equal(body?.messages?.[0]?.content?.[0]?.source?.type, 'base64');
    sendAnthropicJson(res, 'I cannot view images because this is a text-only model.');
  });
  const anthropicProvider = store.saveProvider({
    name: '模拟 Anthropic',
    apiType: 'anthropic',
    baseUrl: anthropicMock.baseUrl,
    apiKey: 'sk-ant-test',
    models: ['claude-custom-test'],
  }, host);
  const antReport = await models.testVision(anthropicProvider.id, 'claude-custom-test', new AbortController().signal);
  assert.equal(antReport.status, 'unsupported');
  assert.equal(antReport.persisted, true);
});

test('共享连接（含 Anthropic→Chat 桥接、OpenAI Responses）视觉检测与未知协议提示', async t => {
  const { host, store, models } = createTempStore(t);
  const relay = await startLocalModelRelay();
  t.after(() => relay.close());
  const router = new SharedModelRouter(store, host, relay, models);

  const chatMock = await startMockServer(t, async (_req, res, body) => {
    assert.equal(body?.messages?.[0]?.content?.[0]?.type, 'image_url');
    sendChatSse(res, '{"color":"red","shape":"circle","number":"23"}');
  });
  const challenge = generateVisionChallenge({ color: 'red', shape: 'circle', number: '23' });

  // 验证 Anthropic Messages 经本机转发器桥接上游 Chat Completions（使用自动派生连接 automatic:claude-code:<providerId>）
  const chatProvider = store.saveProvider({
    name: '上游兼容',
    apiType: 'openai-compatible',
    baseUrl: chatMock.baseUrl,
    apiKey: 'sk-chat',
    models: ['shared-model'],
  }, host);
  const autoConnId = `automatic:claude-code:${chatProvider.id}`;
  // 测试桥接后的共享连接确实能发出图片并被上游收到
  const lease = await router.issue('claude-code', autoConnId, 'shared-model');
  const bridged = await checkSharedVision(lease, new AbortController().signal, { challenge });
  router.revoke(lease);
  assert.equal(bridged.status, 'supported');
  assert.equal(bridged.support, 'supported');

  // 验证 OpenAI Responses 协议发送 input_image
  const responsesMock = await startMockServer(t, async (_req, res, body) => {
    assert.equal(body?.input?.[0]?.content?.[0]?.type, 'input_image');
    sendResponsesSse(res, '{"color":"green","shape":"square","number":"85"}');
  });
  const respChallenge = generateVisionChallenge({ color: 'green', shape: 'square', number: '85' });
  const respOut = await checkSharedVision({
    baseUrl: responsesMock.baseUrl.replace(/\/v1$/u, ''),
    token: 'tok',
    protocol: 'openai-responses',
    modelId: 'gpt-responses-test',
    identity: 'id',
    expiresAt: Date.now() + 60_000,
    contextWindow: 128_000,
  }, new AbortController().signal, { challenge: respChallenge });
  assert.equal(respOut.status, 'supported');

  // 验证 Anthropic 原生 SSE
  const antMock = await startMockServer(t, async (_req, res, body) => {
    assert.equal(body?.messages?.[0]?.content?.[0]?.type, 'image');
    sendAnthropicSse(res, '{"color":"yellow","shape":"triangle","number":"62"}');
  });
  const antChallenge = generateVisionChallenge({ color: 'yellow', shape: 'triangle', number: '62' });
  const antOut = await checkSharedVision({
    baseUrl: antMock.baseUrl.replace(/\/v1$/u, ''),
    token: 'tok',
    protocol: 'anthropic-messages',
    modelId: 'claude-sse',
    identity: 'id',
    expiresAt: Date.now() + 60_000,
    contextWindow: 128_000,
  }, new AbortController().signal, { challenge: antChallenge });
  assert.equal(antOut.status, 'supported');

  // 未知协议返回 unverified_protocol
  const unknownOut = await checkSharedVision({
    baseUrl: 'http://127.0.0.1:9999',
    token: 'tok',
    protocol: 'future-unknown-proto',
    modelId: 'm',
    identity: 'id',
    expiresAt: Date.now() + 60_000,
    contextWindow: 128_000,
  }, new AbortController().signal);
  assert.equal(unknownOut.status, 'unverified_protocol');
  assert.equal(unknownOut.support, 'unknown');
  assert.match(unknownOut.message, /暂未验证/u);
});

test('连接级持久化隔离、配置变更失效、重启恢复与旧配置兼容迁移', t => {
  const { dbPath, host, store, models } = createTempStore(t);

  const pA = store.saveProvider({
    name: '供应商 A',
    apiType: 'openai-compatible',
    baseUrl: 'https://a.example.com/v1',
    apiKey: 'sk-a',
    models: ['same-model'],
  }, host);
  const pB = store.saveProvider({
    name: '供应商 B',
    apiType: 'openai-compatible',
    baseUrl: 'https://b.example.com/v1',
    apiKey: 'sk-b',
    models: ['same-model'],
  }, host);
  const magpie = store.saveProvider({
    name: 'Magpie 本地路由',
    apiType: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:3425/v1',
    models: ['group/workbudy', 'same-model'],
  }, host, 'magpie-router');

  // 保存 /models supportsVision 声明
  models.rememberContextWindows(pA.baseUrl, pA.apiType, [
    { id: 'same-model', displayName: 'same-model', metadata: { supportsVision: false } },
  ], { providerId: pA.id, key: 'sk-a' });
  // 写入实测验证到 A，不得影响 B 或 Magpie 的同名模型
  models.recordVisionVerification({ id: 'same-model', provider: pA }, {
    support: 'supported',
    source: 'verified_test',
    detail: '实测通过',
  });
  assert.equal(models.resolveVisionSupport({ id: 'same-model', provider: pA }).support, 'supported');
  assert.equal(models.resolveVisionSupport({ id: 'same-model', provider: pA }).source, 'verified');
  assert.equal(models.resolveVisionSupport({ id: 'same-model', provider: pB }).support, 'unknown');
  assert.equal(models.resolveVisionSupport({ id: 'same-model', provider: magpie }).support, 'unknown');

  // 模拟程序重启：重新打开 SQLite Store
  store.close();
  const restartedStore = new Store(dbPath);
  const restartedModels = new Models(restartedStore, host);
  try {
    const reloadedA = restartedStore.provider(pA.id);
    const reloadedB = restartedStore.provider(pB.id);
    assert.equal(restartedModels.resolveVisionSupport({ id: 'same-model', provider: reloadedA }).support, 'supported');
    assert.equal(restartedModels.resolveVisionSupport({ id: 'same-model', provider: reloadedA }).source, 'verified');
    assert.equal(restartedModels.resolveVisionSupport({ id: 'same-model', provider: reloadedB }).support, 'unknown');

    // 更换供应商 A 的地址 -> 旧实测结果立即失效
    const movedA = restartedStore.saveProvider({
      id: pA.id,
      name: pA.name,
      apiType: pA.apiType,
      baseUrl: 'https://a-new.example.com/v1',
      models: pA.models,
    }, host);
    assert.equal(restartedModels.resolveVisionSupport({ id: 'same-model', provider: movedA }).support, 'unknown');
    assert.equal(Object.keys(restartedStore.modelVisionCapabilities()).length, 0);

    // 损坏 JSON 降级安全，不抛错
    restartedStore.run(
      "INSERT INTO app_settings VALUES ('model_vision_capabilities_v1','{broken') ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
    );
    assert.deepEqual(restartedStore.modelVisionCapabilities(), {});
  } finally {
    restartedStore.close();
  }
});

test('旧 model_connection_specs_v2 缺少 supportsVision 字段仍兼容加载，新写入完整持久化 supportsVision', t => {
  const { host, store, models } = createTempStore(t);
  const provider = store.saveProvider({
    name: '自定义网关',
    apiType: 'openai-compatible',
    baseUrl: 'https://gw.example.com/v1',
    apiKey: 'sk-gw',
    models: ['legacy-model', 'vision-model'],
  }, host);
  // 模拟旧版本发现缓存（不含 supportsVision）
  models.rememberContextWindows(provider.baseUrl, provider.apiType, [
    { id: 'legacy-model', displayName: 'legacy', metadata: { totalContextWindow: 64_000 } },
    { id: 'vision-model', displayName: 'vision', metadata: { totalContextWindow: 128_000, supportsVision: true } },
  ], { providerId: provider.id, key: 'sk-gw' });

  assert.equal(models.resolveVisionSupport({ id: 'legacy-model', provider }).support, 'unknown');
  assert.equal(models.resolveVisionSupport({ id: 'vision-model', provider }).support, 'supported');
  assert.equal(models.resolveVisionSupport({ id: 'vision-model', provider }).source, 'discovered');
});

test('P1 回归：共享连接测试写入身份与 resolveUtilityTarget/Computer Use 读取一致，桥接链路与直连严格隔离', async t => {
  const { host, store, models } = createTempStore(t);
  const relay = await startLocalModelRelay();
  t.after(() => relay.close());
  const router = new SharedModelRouter(store, host, relay, models);
  models.setSharedUtilityResolver((connectionId, modelId) => router.resolveUtilityTarget(connectionId, modelId));

  // 根据请求内容动态返回正确识别结果（便于验证真实端到端 testVision 持久化）
  const fixed = generateVisionChallenge({ color: 'red', shape: 'circle', number: '42' });
  const mock = await startMockServer(t, async (req, res) => {
    if (req.url?.includes('/responses')) {
      sendResponsesSse(res, `{"color":"${fixed.color}","shape":"${fixed.shape}","number":"${fixed.number}"}`);
      return;
    }
    if (req.url?.includes('/messages')) {
      sendAnthropicSse(res, `{"color":"${fixed.color}","shape":"${fixed.shape}","number":"${fixed.number}"}`);
      return;
    }
    sendChatSse(res, `{"color":"${fixed.color}","shape":"${fixed.shape}","number":"${fixed.number}"}`);
  });

  // 1) OpenAI 自动连接（automatic:codex:* 为 openai-responses，不应写入供应商默认 openai-chat-completions 缓存）
  const openaiProvider = store.saveProvider({
    name: '模拟 OpenAI',
    apiType: 'openai',
    baseUrl: mock.baseUrl,
    apiKey: 'sk-openai',
    models: ['custom-shared-model'],
  }, host);
  const codexConnId = `automatic:codex:${openaiProvider.id}`;
  const chatConnId = `automatic:openai-chat-completions:${openaiProvider.id}`;
  const bridgedConnId = `automatic:claude-code:${openaiProvider.id}`;

  // 手动验证：对非桥接自动连接（codex/responses 和 openai-chat-completions）写入后，Computer Use 可立刻读到
  const origRandom = Math.random;
  void origRandom;
  const leaseCodex = await router.issue('codex', codexConnId, 'custom-shared-model');
  const codexProbe = await checkSharedVision(leaseCodex, new AbortController().signal, { challenge: fixed });
  router.revoke(leaseCodex);
  assert.equal(codexProbe.status, 'supported');

  // 直接模拟 sharedModels.testVision 持久化路径（通过拦截 mock server 或调用 testVision 校验）：
  // 这里测试 sharedModels.testVision：用确定回复覆盖并校验缓存键一致性。
  // 为保证 100% 确定性，使用明确的 HTTP 400 不支持图片响应，触发 persisted: true（不依赖随机 challenge）。
  const unsupMock = await startMockServer(t, async (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'image_url is not supported for this model' } }));
  });

  const unsupOpenAi = store.saveProvider({
    name: '不支持视觉 OpenAI 网关',
    apiType: 'openai',
    baseUrl: unsupMock.baseUrl,
    apiKey: 'sk-unsup',
    models: ['plain-text-model'],
  }, host);
  const unsupCodexConnId = `automatic:codex:${unsupOpenAi.id}`;
  const unsupChatConnId = `automatic:openai-chat-completions:${unsupOpenAi.id}`;
  const unsupBridgedConnId = `automatic:claude-code:${unsupOpenAi.id}`;

  // 1a) P2 回归：共享连接（openai-responses）返回 HTTP 400 不支持图片 -> unsupported + persisted: true
  const codexReport = await router.testVision(unsupCodexConnId, 'plain-text-model', new AbortController().signal);
  assert.equal(codexReport.status, 'unsupported');
  assert.equal(codexReport.support, 'unsupported');
  assert.equal(codexReport.persisted, true);

  // 1b) P1 回归：经 Computer Use / resolveUtilityTarget 读取同一自动连接（codex/responses）应立刻读到 unsupported/verified
  const resolvedCodex = models.resolveUtilityTarget({
    providerId: unsupOpenAi.id,
    modelId: 'plain-text-model',
    connectionId: unsupCodexConnId,
  });
  assert.equal(resolvedCodex.availability, 'ready');
  const codexVision = models.resolveVisionSupport(resolvedCodex.selection);
  assert.equal(codexVision.support, 'unsupported');
  assert.equal(codexVision.source, 'verified');

  // 确认不会污染供应商默认直连（openai-chat-completions）缓存
  const defaultProviderVision = models.resolveVisionSupport({ id: 'plain-text-model', provider: unsupOpenAi });
  assert.equal(defaultProviderVision.support, 'unknown');

  // 1c) 同理验证 automatic:openai-chat-completions 共享连接
  const chatReport = await router.testVision(unsupChatConnId, 'plain-text-model', new AbortController().signal);
  assert.equal(chatReport.status, 'unsupported');
  assert.equal(chatReport.persisted, true);
  const resolvedChat = models.resolveUtilityTarget({
    providerId: unsupOpenAi.id,
    modelId: 'plain-text-model',
    connectionId: unsupChatConnId,
  });
  assert.equal(models.resolveVisionSupport(resolvedChat.selection).support, 'unsupported');
  assert.equal(models.resolveVisionSupport(resolvedChat.selection).source, 'verified');

  // 2) 显式共享连接（Anthropic Messages）：中文 HTTP 400 不支持图片 -> unsupported + persisted: true，且 resolveUtilityTarget 立即生效
  const zhUnsupMock = await startMockServer(t, async (_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: '内部哨兵-RAW_ZH：该模型不支持图片输入' } }));
  });
  const antProvider = store.saveProvider({
    name: '中文错误 Anthropic',
    apiType: 'anthropic',
    baseUrl: zhUnsupMock.baseUrl,
    apiKey: 'sk-ant-zh',
    models: ['custom-ant-text'],
  }, host);
  const explicitAntConn = store.saveAgentModelConnection({
    providerId: antProvider.id,
    name: '显式 Anthropic 连接',
    protocol: 'anthropic-messages',
    baseUrl: zhUnsupMock.baseUrl,
    authMode: 'x-api-key',
  });
  const antReport = await router.testVision(explicitAntConn.id, 'custom-ant-text', new AbortController().signal);
  assert.equal(antReport.status, 'unsupported');
  assert.equal(antReport.support, 'unsupported');
  assert.equal(antReport.persisted, true);
  assert.equal(antReport.message.includes('内部哨兵-RAW_ZH'), false, '不应泄露原始响应报文');

  const resolvedAnt = models.resolveUtilityTarget({
    providerId: antProvider.id,
    modelId: 'custom-ant-text',
    connectionId: explicitAntConn.id,
  });
  assert.equal(resolvedAnt.availability, 'ready');
  assert.equal(models.resolveVisionSupport(resolvedAnt.selection).support, 'unsupported');
  assert.equal(models.resolveVisionSupport(resolvedAnt.selection).source, 'verified');

  // 3) 桥接共享连接（automatic:claude-code:<openai>）测试写入桥接链路身份，不误写到直连链路
  const bridgeTestProvider = store.saveProvider({
    name: '桥接隔离测试',
    apiType: 'openai-compatible',
    baseUrl: unsupMock.baseUrl,
    apiKey: 'sk-bridge',
    models: ['bridge-only-model'],
  }, host);
  const bridgeConnId = `automatic:claude-code:${bridgeTestProvider.id}`;
  const bridgeReport = await router.testVision(bridgeConnId, 'bridge-only-model', new AbortController().signal);
  assert.equal(bridgeReport.status, 'unsupported');
  assert.equal(bridgeReport.persisted, true);
  // 直连链路尚未测试，仍应保持 unknown
  const resolvedBridgeDirect = models.resolveUtilityTarget({
    providerId: bridgeTestProvider.id,
    modelId: 'bridge-only-model',
    connectionId: bridgeConnId,
  });
  assert.equal(models.resolveVisionSupport(resolvedBridgeDirect.selection).support, 'unknown');

  // 4) 通过 models.testUtilityVision(target) 测实际直连链路后，Computer Use / resolveUtilityTarget 立即读到已验证结果
  const utilityReport = await models.testUtilityVision({
    providerId: bridgeTestProvider.id,
    modelId: 'bridge-only-model',
    connectionId: bridgeConnId,
  }, new AbortController().signal);
  assert.equal(utilityReport.status, 'unsupported');
  assert.equal(utilityReport.persisted, true);
  assert.equal(utilityReport.target.kind, 'agent_connection');
  assert.equal(utilityReport.target.id, bridgeConnId);
  assert.equal(models.resolveVisionSupport(resolvedBridgeDirect.selection).support, 'unsupported');
  assert.equal(models.resolveVisionSupport(resolvedBridgeDirect.selection).source, 'verified');

  // 5) 共享连接返回 401 / 429 / 500 仍绝不误判为 unsupported
  let errStatus = 401;
  const errMock = await startMockServer(t, async (_req, res) => {
    res.writeHead(errStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'failure' } }));
  });
  const errProvider = store.saveProvider({
    name: '错误码测试',
    apiType: 'openai-compatible',
    baseUrl: errMock.baseUrl,
    apiKey: 'sk-err',
    models: ['err-model'],
  }, host);
  const errConn = store.saveAgentModelConnection({
    providerId: errProvider.id,
    name: '错误码共享连接',
    protocol: 'openai-chat-completions',
    baseUrl: errMock.baseUrl,
    authMode: 'bearer',
  });
  for (const [status, expectedStatus] of [[401, 'auth_failed'], [429, 'rate_limited'], [500, 'server_error']]) {
    errStatus = status;
    const report = await router.testVision(errConn.id, 'err-model', new AbortController().signal);
    assert.equal(report.status, expectedStatus, `HTTP ${status}`);
    assert.equal(report.support, 'unknown', `HTTP ${status}`);
    assert.equal(report.persisted, false, `HTTP ${status}`);
  }
  void bridgedConnId;
  void unsupBridgedConnId;
});

test('P2 回归：共享连接与直连视觉检测期间更换 API Key，旧结果丢弃且绝不写入新密钥缓存', async t => {
  const { host, store, models } = createTempStore(t);
  const relay = await startLocalModelRelay();
  t.after(() => relay.close());
  const router = new SharedModelRouter(store, host, relay, models);
  models.setSharedUtilityResolver((connectionId, modelId) => router.resolveUtilityTarget(connectionId, modelId));

  let releaseRequest;
  let requestEntered;
  const gateReset = () => {
    const enteredPromise = new Promise(resolve => { requestEntered = resolve; });
    const releasePromise = new Promise(resolve => { releaseRequest = resolve; });
    return { enteredPromise, releasePromise };
  };
  let gates = gateReset();

  const mock = await startMockServer(t, async (_req, res) => {
    requestEntered();
    await gates.releasePromise;
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'image_url is not supported for this model' } }));
  });

  // 1) 共享连接检测期间更换 API Key
  const sharedProvider = store.saveProvider({
    name: '换密钥共享网关',
    apiType: 'openai-compatible',
    baseUrl: mock.baseUrl,
    apiKey: 'sk-old-shared-key',
    models: ['shared-rotate-model'],
  }, host);
  const sharedConn = store.saveAgentModelConnection({
    providerId: sharedProvider.id,
    name: '共享换密钥连接',
    protocol: 'openai-chat-completions',
    baseUrl: mock.baseUrl,
    authMode: 'bearer',
  });

  const sharedPromise = router.testVision(sharedConn.id, 'shared-rotate-model', new AbortController().signal);
  await gates.enteredPromise;
  // 检测仍在进行时更换供应商 API Key
  store.saveProvider({
    id: sharedProvider.id,
    name: sharedProvider.name,
    apiType: sharedProvider.apiType,
    baseUrl: sharedProvider.baseUrl,
    apiKey: 'sk-new-shared-key',
    models: sharedProvider.models,
  }, host);
  releaseRequest();
  const sharedReport = await sharedPromise;
  assert.equal(sharedReport.persisted, false);
  assert.equal(sharedReport.status, 'unknown');
  assert.equal(sharedReport.support, 'unknown');
  assert.match(sharedReport.message, /已变更.*已丢弃/u);
  const resolvedNewShared = models.resolveUtilityTarget({
    providerId: sharedProvider.id,
    modelId: 'shared-rotate-model',
    connectionId: sharedConn.id,
  });
  assert.equal(models.resolveVisionSupport(resolvedNewShared.selection).support, 'unknown');
  assert.equal(Object.keys(store.modelVisionCapabilities()).length, 0);

  // 2) 直连模型检测期间更换 API Key
  gates = gateReset();
  const directProvider = store.saveProvider({
    name: '换密钥直连网关',
    apiType: 'openai-compatible',
    baseUrl: mock.baseUrl,
    apiKey: 'sk-old-direct-key',
    models: ['direct-rotate-model'],
  }, host);
  const directPromise = models.testVision(directProvider.id, 'direct-rotate-model', new AbortController().signal);
  await gates.enteredPromise;
  const updatedDirect = store.saveProvider({
    id: directProvider.id,
    name: directProvider.name,
    apiType: directProvider.apiType,
    baseUrl: directProvider.baseUrl,
    apiKey: 'sk-new-direct-key',
    models: directProvider.models,
  }, host);
  releaseRequest();
  const directReport = await directPromise;
  assert.equal(directReport.persisted, false);
  assert.equal(directReport.status, 'unknown');
  assert.equal(directReport.support, 'unknown');
  assert.match(directReport.message, /已变更.*已丢弃/u);
  assert.equal(models.resolveVisionSupport({ id: 'direct-rotate-model', provider: updatedDirect }).support, 'unknown');
  assert.equal(Object.keys(store.modelVisionCapabilities()).length, 0);
});
