import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AcpAdapter } from '../src/runtime/harnesses/acp-adapter.ts';
import {
  CREAONE_SHARED_PROVIDER_ID,
  CREAONE_SHARED_TOKEN_ENV,
  buildAcpSharedModelConfig,
  buildMimoSharedModelEnvironment,
  buildOpenCodeSharedModelEnvironment,
  isSupportedOpenCodeSharedModelVersion,
  parseOpenCodeMajorVersion,
} from '../src/runtime/harnesses/acp-shared-model.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { checkSharedModel } from '../src/runtime/shared-model-probe.ts';
import { SharedModelRouter } from '../src/runtime/shared-model-router.ts';
import { Store } from '../src/storage/db.ts';

function createKeychain() {
  return {
    decrypt: value => Buffer.from(value, 'base64').toString('utf8'),
    encrypt: value => Buffer.from(value, 'utf8').toString('base64'),
  };
}

async function createUpstream(handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendChatSse(response, choices, usage) {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  for (const choice of choices) {
    response.write(`data: ${JSON.stringify({ id: 'cmpl-1', object: 'chat.completion.chunk', choices: [choice] })}\n\n`);
  }
  if (usage) {
    response.write(`data: ${JSON.stringify({ id: 'cmpl-1', object: 'chat.completion.chunk', choices: [], usage })}\n\n`);
  }
  response.end('data: [DONE]\n\n');
}

test('OpenCode 版本门禁只放行已实测的 1.x 版本，拒绝 2.x 与未知版本', () => {
  assert.equal(parseOpenCodeMajorVersion('1.2.15'), 1);
  assert.equal(parseOpenCodeMajorVersion('v1.19.6'), 1);
  assert.equal(parseOpenCodeMajorVersion('2.0.0'), 2);
  assert.equal(parseOpenCodeMajorVersion('invalid'), null);
  assert.equal(isSupportedOpenCodeSharedModelVersion('1.2.15'), true);
  assert.equal(isSupportedOpenCodeSharedModelVersion('1.19.6'), true);
  assert.equal(isSupportedOpenCodeSharedModelVersion('2.0.0'), false);
  assert.equal(isSupportedOpenCodeSharedModelVersion('2.1.0-beta.1'), false);
  assert.equal(isSupportedOpenCodeSharedModelVersion(''), false);
  assert.equal(isSupportedOpenCodeSharedModelVersion(null), false);
});

test('MiMo Code 和 OpenCode 临时配置只携带本机转发地址与票据占位符，剥离原生凭据', () => {
  const route = {
    baseUrl: 'http://127.0.0.1:45678/creaone-model/g1',
    token: 'ticket-only-value',
    protocol: 'openai-chat-completions',
    modelId: 'shared-model',
    identity: 'id-1',
    expiresAt: Date.now() + 60_000,
    contextWindow: 64_000,
    maxOutputTokens: 4_096,
  };
  const cfg = buildAcpSharedModelConfig(route);
  assert.equal(cfg.model, `${CREAONE_SHARED_PROVIDER_ID}/shared-model`);
  assert.equal(cfg.small_model, `${CREAONE_SHARED_PROVIDER_ID}/shared-model`);
  assert.equal(cfg.provider[CREAONE_SHARED_PROVIDER_ID].npm, '@ai-sdk/openai-compatible');
  assert.equal(cfg.provider[CREAONE_SHARED_PROVIDER_ID].options.baseURL, `${route.baseUrl}/v1`);
  assert.equal(cfg.provider[CREAONE_SHARED_PROVIDER_ID].options.apiKey, `{env:${CREAONE_SHARED_TOKEN_ENV}}`);
  assert.equal(cfg.provider[CREAONE_SHARED_PROVIDER_ID].models['shared-model'].tool_call, true);

  const mimo = buildMimoSharedModelEnvironment(route, {
    PATH: '/usr/bin',
    MIMO_API_KEY: 'sk-native-mimo',
    XIAOMI_API_KEY: 'sk-native-xiaomi',
    OPENAI_API_KEY: 'sk-native-openai',
    ANTHROPIC_API_KEY: 'sk-native-anthropic',
  });
  assert.equal(mimo.env.MIMO_API_KEY, undefined);
  assert.equal(mimo.env.XIAOMI_API_KEY, undefined);
  assert.equal(mimo.env.OPENAI_API_KEY, undefined);
  assert.equal(mimo.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(mimo.env[CREAONE_SHARED_TOKEN_ENV], 'ticket-only-value');
  assert.equal(mimo.env.MIMOCODE_CONFIG_CONTENT.includes('sk-native'), false);
  assert.equal(mimo.env.MIMOCODE_CONFIG_CONTENT.includes('ticket-only-value'), false);

  const opencode = buildOpenCodeSharedModelEnvironment(route, {
    PATH: '/usr/bin',
    OPENCODE_API_KEY: 'sk-native-opencode',
    OPENAI_API_KEY: 'sk-native-openai',
  });
  assert.equal(opencode.env.OPENCODE_API_KEY, undefined);
  assert.equal(opencode.env.OPENAI_API_KEY, undefined);
  assert.equal(opencode.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  assert.equal(opencode.env[CREAONE_SHARED_TOKEN_ENV], 'ticket-only-value');
  assert.equal(opencode.env.OPENCODE_CONFIG_CONTENT.includes('sk-native'), false);
});

test('两个连接有同名模型时通过本机转发隔离路由，不串用地址与上游密钥，且支持 OpenCode 2.x 门禁', async t => {
  const hitsA = [];
  const hitsB = [];
  const upA = await createUpstream(async (request, response) => {
    hitsA.push({ url: request.url, auth: request.headers.authorization, body: await readJson(request) });
    sendChatSse(response, [{ index: 0, delta: { content: 'A' }, finish_reason: 'stop' }]);
  });
  const upB = await createUpstream(async (request, response) => {
    hitsB.push({ url: request.url, auth: request.headers.authorization, body: await readJson(request) });
    sendChatSse(response, [{ index: 0, delta: { content: 'B' }, finish_reason: 'stop' }]);
  });
  const home = mkdtempSync(join(tmpdir(), 'creaone-acp-dual-'));
  const store = new Store(home);
  const host = createKeychain();
  const relay = await startLocalModelRelay();
  let openCodeVersion = '1.2.15';
  const shared = new SharedModelRouter(store, host, relay, undefined, {
    harnessVersion: id => (id === 'opencode' ? openCodeVersion : null),
  });
  t.after(async () => {
    await relay.close();
    await upA.close();
    await upB.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  const providerA = store.saveProvider({
    name: '供应商 A', apiType: 'openai-compatible', baseUrl: upA.url, apiKey: 'sk-secret-A', models: ['same-model'],
  }, host);
  const providerB = store.saveProvider({
    name: '供应商 B', apiType: 'openai-compatible', baseUrl: upB.url.replace(/\/v1$/u, '/api/paas/v4'),
    apiKey: 'sk-secret-B', models: ['same-model'],
  }, host);

  const connA = shared.publicConnections().find(item =>
    item.providerId === providerA.id && item.protocol === 'openai-chat-completions');
  const connB = shared.publicConnections().find(item =>
    item.providerId === providerB.id && item.protocol === 'openai-chat-completions');
  assert.ok(connA && connB);
  assert.notEqual(connA.id, connB.id);
  assert.notEqual(shared.routeIdentity(connA.id, 'same-model'), shared.routeIdentity(connB.id, 'same-model'));

  const leaseA = await shared.issue('mimo-code', connA.id, 'same-model');
  const leaseB = await shared.issue('opencode', connB.id, 'same-model');
  assert.equal(leaseA.token.includes('sk-secret-A'), false);
  assert.equal(leaseB.token.includes('sk-secret-B'), false);

  const resA = await fetch(`${leaseA.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${leaseA.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'same-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const resB = await fetch(`${leaseB.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${leaseB.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'same-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  await resA.text();
  await resB.text();
  assert.equal(hitsA.length, 1);
  assert.equal(hitsB.length, 1);
  assert.equal(hitsA[0].url, '/v1/chat/completions');
  assert.equal(hitsA[0].auth, 'Bearer sk-secret-A');
  assert.equal(hitsB[0].url, '/api/paas/v4/chat/completions');
  assert.equal(hitsB[0].auth, 'Bearer sk-secret-B');
  shared.revoke(leaseA);
  shared.revoke(leaseB);

  // OpenCode 2.x 必须被路由层显式拦截。
  openCodeVersion = '2.0.0';
  assert.equal(shared.canUse('opencode', connB.id, 'same-model'), false);
  await assert.rejects(() => shared.issue('opencode', connB.id, 'same-model'), /OpenCode 1\.x/u);
  assert.equal(shared.canUse('mimo-code', connA.id, 'same-model'), true);
});

test('模拟 ACP 进程：共享模型锁定、失效不回退、OpenCode 2.x 拒绝与切回默认无残留', async () => {
  const seenEnvs = [];
  const makeAdapter = (presetId, stubVersion, exposedModels, promptError = null) => {
    const stub = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: 1,
      agentInfo: { name: '${presetId}', version: '${stubVersion}' },
      agentCapabilities: { loadSession: true },
    }});
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      sessionId: 'sess-1',
      models: {
        currentModelId: ${JSON.stringify(exposedModels[0])},
        availableModels: ${JSON.stringify(exposedModels.map(id => ({ modelId: id, name: id })))},
      },
    }});
  } else if (msg.method === 'session/prompt') {
    if (${JSON.stringify(promptError)}) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: ${JSON.stringify(promptError)} } });
    } else {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  }
});`;
    return new AcpAdapter({
      id: presetId, name: presetId === 'mimo-code' ? 'MiMo Code' : 'OpenCode',
      command: process.execPath, args: [], presetId,
    }, (_exe, _args, options) => {
      seenEnvs.push({ ...options.env });
      return spawn(process.execPath, ['-e', stub], { env: options.env, stdio: 'pipe' });
    });
  };

  const route = {
    baseUrl: 'http://127.0.0.1:45678/creaone-model/g1',
    token: 'ticket-abc',
    protocol: 'openai-chat-completions',
    modelId: 'my-model',
    identity: 'route-1',
    expiresAt: Date.now() + 60_000,
  };
  const callbacks = { emit: () => {}, bind: () => {}, approve: () => false };

  // 1. OpenCode 2.x 在 initialize 后被拦截
  const oc2 = makeAdapter('opencode', '2.0.0', ['creaone_shared/my-model']);
  await assert.rejects(() => oc2.run({
    sessionId: 's', turnId: 't', cwd: tmpdir(), executablePath: process.execPath,
    signal: new AbortController().signal, input: { content: 'hi' }, modelRoute: route,
  }, callbacks), /OpenCode 1\.x/u);

  // 2. ACP 未加载共享模型时报错，绝不静默回退到原生模型
  const mimoMissing = makeAdapter('mimo-code', '0.1.18', ['xiaomi/mimo-native']);
  await assert.rejects(() => mimoMissing.run({
    sessionId: 's', turnId: 't', cwd: tmpdir(), executablePath: process.execPath,
    signal: new AbortController().signal, input: { content: 'hi' }, modelRoute: route,
  }, callbacks), /已阻止回退到原生模型/u);

  // 3. 票据过期/上游 401 时提示共享模型错误，不误导运行 mimo auth login
  const mimoAuth = makeAdapter('mimo-code', '0.1.18', ['creaone_shared/my-model'], '401 Unauthorized invalid api key');
  await assert.rejects(() => mimoAuth.run({
    sessionId: 's', turnId: 't', cwd: tmpdir(), executablePath: process.execPath,
    signal: new AbortController().signal, input: { content: 'hi' }, modelRoute: route,
  }, callbacks), error => {
    assert.match(error.message, /CreaOne 共享模型/u);
    assert.match(error.message, /未回退到原生模型/u);
    assert.doesNotMatch(error.message, /mimo auth login/u);
    return true;
  });

  // 4. 切回跟随 Agent 默认后，子进程环境不再残留临时共享配置或票据
  const mimoNative = makeAdapter('mimo-code', '0.1.18', ['xiaomi/mimo-native']);
  await mimoNative.run({
    sessionId: 's', turnId: 't', cwd: tmpdir(), executablePath: process.execPath,
    signal: new AbortController().signal, input: { content: 'hi' },
  }, callbacks);
  const lastEnv = seenEnvs.at(-1);
  assert.equal(lastEnv.MIMOCODE_CONFIG_CONTENT, undefined);
  assert.equal(lastEnv[CREAONE_SHARED_TOKEN_ENV], undefined);
});

test('checkSharedModel 验证 OpenAI Chat Completions 流式回复与工具调用往返', async t => {
  const received = [];
  const up = await createUpstream(async (request, response) => {
    const body = await readJson(request);
    received.push({ url: request.url, body });
    if (received.length === 1) {
      sendChatSse(response, [
        { index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'creaone_ping', arguments: '{"ok":true}' } }] }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'tool_calls' },
      ]);
    } else {
      sendChatSse(response, [
        { index: 0, delta: { role: 'assistant', content: 'Chat 链路正常' }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: 'stop' },
      ]);
    }
  });
  const relay = await startLocalModelRelay();
  t.after(async () => { await relay.close(); await up.close(); });
  const lease = relay.issue({
    connectionId: 'chat-conn', revision: 'r1', protocol: 'openai-chat-completions',
    upstreamProtocol: 'openai-chat-completions', baseUrl: up.url, apiKey: 'sk-chat-secret',
    authMode: 'bearer', modelId: 'chat-model',
  });
  const report = await checkSharedModel(lease, new AbortController().signal);
  assert.deepEqual(
    Object.fromEntries(Object.entries(report.phases).map(([k, v]) => [k, v.verdict])),
    { reachable: 'passed', streaming: 'passed', toolCalling: 'passed' },
  );
  assert.equal(report.replyPreview, 'Chat 链路正常');
  assert.equal(received.length, 2);
  assert.equal(received[0].body.tool_choice.function.name, 'creaone_ping');
  assert.equal(received[1].body.messages.at(-1).role, 'tool');
  assert.equal(received[1].body.messages.at(-1).tool_call_id, 'call_1');
});
