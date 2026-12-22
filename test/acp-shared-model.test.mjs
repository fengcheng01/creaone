import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import test from 'node:test';
import { AcpAdapter } from '../src/runtime/harnesses/acp-adapter.ts';
import {
  CREAONE_SHARED_PROVIDER_ID,
  CREAONE_SHARED_TOKEN_ENV,
  DSH_APPROVAL_GATE_PLUGIN_FILE,
  DSH_DISABLED_BYPASS_PLUGIN_IDS,
  buildAcpSharedModelConfig,
  buildMimoSharedModelEnvironment,
  buildOpenCodeSharedModelEnvironment,
  dshSessionPolicyMatches,
  inspectDshPersistedSessionPolicy,
  isSupportedOpenCodeSharedModelVersion,
  parseOpenCodeMajorVersion,
  prepareDeepSeekHarnessNativeRuntime,
  prepareDeepSeekHarnessSharedModelRuntime,
  prepareOmpSharedModelRuntime,
  resolveDshPermissionPolicy,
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

test('OMP 与 DeepSeek Harness 临时共享环境隔离原生凭据、仅引用票据环境变量名且支持清理', async () => {
  const persistentRoot = mkdtempSync(join(tmpdir(), 'creaone-omp-dsh-state-'));
  const ompSessionsDir = join(persistentRoot, 'omp-sessions');
  const dshHomeDir = join(persistentRoot, 'dsh-home');
  const route = {
    baseUrl: 'http://127.0.0.1:45678/creaone-model/g1',
    token: 'ticket-omp-dsh-secret',
    protocol: 'openai-chat-completions',
    modelId: 'vendor:model/v1',
    identity: 'id-2',
    expiresAt: Date.now() + 60_000,
    contextWindow: 64_000,
    maxOutputTokens: 4_096,
  };
  const baseEnv = {
    PATH: '/usr/bin',
    OPENAI_API_KEY: 'sk-native-openai',
    ANTHROPIC_API_KEY: 'sk-native-anthropic',
    DEEPSEEK_API_KEY: 'sk-native-deepseek',
    GEMINI_API_KEY: 'sk-native-gemini',
    PI_CODING_AGENT_DIR: '/should/be/stripped',
    DSH_HOME: '/should/be/stripped-dsh',
  };

  // OMP
  const ompRuntime = prepareOmpSharedModelRuntime(route, baseEnv, ompSessionsDir);
  const ompDir = ompRuntime.env.PI_CODING_AGENT_DIR;
  assert.ok(ompDir && ompDir !== '/should/be/stripped');
  assert.equal(ompRuntime.acpModelId, `${CREAONE_SHARED_PROVIDER_ID}/vendor:model/v1`);
  assert.deepEqual(ompRuntime.extraArgs, []);
  assert.equal(ompRuntime.env.OPENAI_API_KEY, undefined);
  assert.equal(ompRuntime.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(ompRuntime.env.DEEPSEEK_API_KEY, undefined);
  assert.equal(ompRuntime.env.GEMINI_API_KEY, undefined);
  assert.equal(ompRuntime.env[CREAONE_SHARED_TOKEN_ENV], 'ticket-omp-dsh-secret');
  const modelsJsonRaw = readFileSync(join(ompDir, 'models.json'), 'utf8');
  assert.equal(modelsJsonRaw.includes('ticket-omp-dsh-secret'), false);
  assert.equal(modelsJsonRaw.includes('sk-native'), false);
  const modelsJson = JSON.parse(modelsJsonRaw);
  const ompProvider = modelsJson.providers[CREAONE_SHARED_PROVIDER_ID];
  assert.equal(ompProvider.api, 'openai-completions');
  assert.equal(ompProvider.apiKey, CREAONE_SHARED_TOKEN_ENV);
  assert.equal(ompProvider.baseUrl, `${route.baseUrl}/v1`);
  assert.equal(ompProvider.models[0].reasoning, false);
  assert.equal(ompProvider.models[0].contextWindow, 64_000);
  assert.equal(ompProvider.models[0].maxTokens, 4_096);
  assert.equal(lstatSync(join(ompDir, 'sessions')).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(ompDir, 'sessions')), ompSessionsDir);
  await ompRuntime.dispose();
  assert.equal(existsSync(ompDir), false);
  assert.equal(existsSync(ompSessionsDir), true);

  // DeepSeek Harness
  const dshRuntime = prepareDeepSeekHarnessSharedModelRuntime(route, baseEnv, dshHomeDir);
  assert.equal(dshRuntime.acpModelId, JSON.stringify([CREAONE_SHARED_PROVIDER_ID, 'vendor:model/v1']));
  assert.equal(dshRuntime.extraArgs.length, 2);
  assert.equal(dshRuntime.extraArgs[0], '--patch');
  const patchPath = dshRuntime.extraArgs[1];
  assert.equal(dshRuntime.env.DEEPSEEK_API_KEY, undefined);
  assert.equal(dshRuntime.env.OPENAI_API_KEY, undefined);
  assert.equal(dshRuntime.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(dshRuntime.env.DSH_HOME, dshHomeDir);
  assert.equal(dshRuntime.env.DSH_TELEMETRY_MODE, 'DISABLED');
  assert.equal(dshRuntime.env[CREAONE_SHARED_TOKEN_ENV], 'ticket-omp-dsh-secret');
  const patchRaw = readFileSync(patchPath, 'utf8');
  assert.equal(patchRaw.includes('ticket-omp-dsh-secret'), false);
  assert.equal(patchRaw.includes('sk-native'), false);
  const patchEntries = JSON.parse(patchRaw);
  assert.equal(patchEntries.find(e => e.id === 'llm-deepseek')?.disabled, true);
  assert.equal(patchEntries.find(e => e.id === 'llm-deepseek-account')?.disabled, true);
  for (const disabledId of DSH_DISABLED_BYPASS_PLUGIN_IDS) {
    assert.equal(patchEntries.find(e => e.id === disabledId)?.disabled, true, `应禁用 ${disabledId}`);
  }
  const gateInsert = patchEntries.find(e => Array.isArray(e.insert))?.insert?.[0];
  assert.equal(gateInsert?.id, 'creaone-approval-gate');
  assert.equal(gateInsert?.name, `./${DSH_APPROVAL_GATE_PLUGIN_FILE}`);
  assert.equal(existsSync(join(patchPath, '..', DSH_APPROVAL_GATE_PLUGIN_FILE)), true);
  assert.equal(patchEntries.find(e => e.id === 'llm-pi-ai')?.config?.providers?.[CREAONE_SHARED_PROVIDER_ID]?.apiKeyEnv, CREAONE_SHARED_TOKEN_ENV);
  assert.deepEqual(patchEntries.find(e => e.id === 'acp')?.config, { provider: CREAONE_SHARED_PROVIDER_ID, model: 'vendor:model/v1' });
  await dshRuntime.dispose();
  assert.equal(existsSync(patchPath), false);
  assert.equal(existsSync(join(patchPath, '..', DSH_APPROVAL_GATE_PLUGIN_FILE)), false);
  assert.equal(existsSync(dshHomeDir), true);

  rmSync(persistentRoot, { recursive: true, force: true });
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
  assert.equal(shared.canUse('omp', connA.id, 'same-model'), true);
  assert.equal(shared.canUse('deepseek-harness', connB.id, 'same-model'), true);
  const ompLease = await shared.issue('omp', connA.id, 'same-model');
  const dshLease = await shared.issue('deepseek-harness', connB.id, 'same-model');
  assert.notEqual(ompLease.baseUrl, dshLease.baseUrl);
  assert.equal(ompLease.token.includes('sk-secret-A'), false);
  assert.equal(dshLease.token.includes('sk-secret-B'), false);
  shared.revoke(ompLease);
  shared.revoke(dshLease);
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

test('模拟 ACP 进程：共享模型切换后强制核对实际选中模型，不一致或无法确认时绝不发送消息', async () => {
  const route = {
    baseUrl: 'http://127.0.0.1:45678/creaone-model/g1',
    token: 'ticket-abc',
    protocol: 'openai-chat-completions',
    modelId: 'my-model',
    identity: 'route-1',
    expiresAt: Date.now() + 60_000,
  };
  const sharedModel = `${CREAONE_SHARED_PROVIDER_ID}/my-model`;

  const runSwitchCase = async ({
    presetId = 'opencode',
    useConfigOption = false,
    setResult = {},
    notifyUpdate = null,
    initialModel = 'native/default',
    availableModels = ['native/default', sharedModel],
  }) => {
    const markerDir = mkdtempSync(join(tmpdir(), 'creaone-acp-switch-'));
    const markerFile = join(markerDir, 'prompts.log');
    let deliveredCount = 0;
    const stub = `
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const useConfigOption = ${JSON.stringify(useConfigOption)};
const initialModel = ${JSON.stringify(initialModel)};
const availableModels = ${JSON.stringify(availableModels)};
const setResult = ${JSON.stringify(setResult)};
const notifyUpdate = ${JSON.stringify(notifyUpdate)};
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: 1,
      agentInfo: { name: '${presetId}', version: '${presetId === 'opencode' ? '1.2.15' : '0.1.18'}' },
      agentCapabilities: { loadSession: true },
    }});
  } else if (msg.method === 'session/new') {
    const result = useConfigOption
      ? {
          sessionId: 'sess-switch',
          configOptions: [{
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: initialModel,
            options: availableModels.map(value => ({ value, name: value })),
          }],
        }
      : {
          sessionId: 'sess-switch',
          models: {
            currentModelId: initialModel,
            availableModels: availableModels.map(modelId => ({ modelId, name: modelId })),
          },
        };
    send({ jsonrpc: '2.0', id: msg.id, result });
  } else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    if (notifyUpdate) {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-switch', update: notifyUpdate } });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: setResult });
  } else if (msg.method === 'session/prompt') {
    fs.appendFileSync(${JSON.stringify(markerFile)}, '1\\n');
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-switch', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});`;
    const adapter = new AcpAdapter({
      id: presetId, name: presetId === 'mimo-code' ? 'MiMo Code' : 'OpenCode',
      command: process.execPath, args: [], presetId,
    }, (_exe, _args, options) => spawn(process.execPath, ['-e', stub], { env: options.env, stdio: 'pipe' }));
    let error = null;
    try {
      await adapter.run({
        sessionId: 's', turnId: 't', cwd: tmpdir(), executablePath: process.execPath,
        signal: new AbortController().signal, input: { content: 'hi' }, modelRoute: route,
      }, {
        emit: () => {},
        bind: () => {},
        approve: () => false,
        delivered: () => { deliveredCount += 1; },
      });
    } catch (caught) {
      error = caught;
    }
    const promptCount = (() => {
      try {
        return readFileSync(markerFile, 'utf8').trim().split('\n').filter(Boolean).length;
      } catch {
        return 0;
      } finally {
        rmSync(markerDir, { recursive: true, force: true });
      }
    })();
    return { error, promptCount, deliveredCount };
  };

  // 1. session/set_model 返回成功但实际仍选中原生模型（models.currentModelId）→ 拒绝发送且未标记送达
  const staleModels = await runSwitchCase({
    setResult: { models: { currentModelId: 'native/default' } },
  });
  assert.equal(staleModels.error?.code, 40901);
  assert.match(staleModels.error?.message ?? '', /native\/default/u);
  assert.equal(staleModels.promptCount, 0);
  assert.equal(staleModels.deliveredCount, 0);

  // 2. session/set_model 返回 _meta.opencode.modelId 仍为原生模型 → 拒绝发送且未标记送达
  const staleMeta = await runSwitchCase({
    setResult: { _meta: { opencode: { modelId: 'native/default' } } },
  });
  assert.equal(staleMeta.error?.code, 40901);
  assert.equal(staleMeta.promptCount, 0);
  assert.equal(staleMeta.deliveredCount, 0);

  // 3. session/set_config_option 返回成功但 currentValue 仍为原生模型 → 拒绝发送且未标记送达
  const staleOption = await runSwitchCase({
    presetId: 'mimo-code',
    useConfigOption: true,
    setResult: {
      configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'native/default' }],
    },
  });
  assert.equal(staleOption.error?.code, 40901);
  assert.equal(staleOption.promptCount, 0);
  assert.equal(staleOption.deliveredCount, 0);

  // 4. session/set_config_option 与 session/set_model 返回空 {} 无法确认当前模型 → 拒绝发送且未标记送达
  const emptyOption = await runSwitchCase({ useConfigOption: true, setResult: {} });
  assert.equal(emptyOption.error?.code, 40901);
  assert.match(emptyOption.error?.message ?? '', /未返回可核验的实际生效模型/u);
  assert.equal(emptyOption.promptCount, 0);
  assert.equal(emptyOption.deliveredCount, 0);

  const emptyModel = await runSwitchCase({ setResult: {} });
  assert.equal(emptyModel.error?.code, 40901);
  assert.equal(emptyModel.promptCount, 0);
  assert.equal(emptyModel.deliveredCount, 0);

  // 5. session/set_model 通过 _meta.opencode.modelId 确认切换成功 → 放行发送
  const okMeta = await runSwitchCase({
    setResult: { _meta: { opencode: { modelId: sharedModel } } },
  });
  assert.equal(okMeta.error, null);
  assert.equal(okMeta.promptCount, 1);
  assert.equal(okMeta.deliveredCount, 1);

  // 6. session/set_config_option 通过响应 configOptions 确认切换成功 → 放行发送
  const okOption = await runSwitchCase({
    presetId: 'mimo-code',
    useConfigOption: true,
    setResult: {
      configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: sharedModel }],
    },
  });
  assert.equal(okOption.error, null);
  assert.equal(okOption.promptCount, 1);
  assert.equal(okOption.deliveredCount, 1);

  // 7. 切换期间通过 session/update config_option_update 确认切换成功（且未提前触发 delivered）→ 放行发送
  const okNotify = await runSwitchCase({
    useConfigOption: true,
    setResult: {},
    notifyUpdate: {
      sessionUpdate: 'config_option_update',
      configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: sharedModel }],
    },
  });
  assert.equal(okNotify.error, null);
  assert.equal(okNotify.promptCount, 1);
  assert.equal(okNotify.deliveredCount, 1);

  // 8. 切换期间通知为原生模型（即使之后无响应）→ 拒绝发送且未提前触发 delivered
  const staleNotify = await runSwitchCase({
    useConfigOption: true,
    setResult: {},
    notifyUpdate: {
      sessionUpdate: 'config_option_update',
      configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'native/default' }],
    },
  });
  assert.equal(staleNotify.error?.code, 40901);
  assert.equal(staleNotify.promptCount, 0);
  assert.equal(staleNotify.deliveredCount, 0);
});

test('模拟 ACP 进程：OMP 与 DeepSeek Harness 共享模型锁定、宽限重试与切回默认无残留', async () => {
  const route = {
    baseUrl: 'http://127.0.0.1:45678/creaone-model/g1',
    token: 'ticket-omp-dsh',
    protocol: 'openai-chat-completions',
    modelId: 'my-model',
    identity: 'route-1',
    expiresAt: Date.now() + 60_000,
  };
  const callbacks = { emit: () => {}, bind: () => {}, approve: () => false };

  // 1. DeepSeek Harness 共享模式校验 ["creaone_shared","my-model"] 并传入 --patch
  const dshObserved = [];
  const dshStub = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
const dshModel = ${JSON.stringify(JSON.stringify([CREAONE_SHARED_PROVIDER_ID, 'my-model']))};
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: 1, agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' },
      agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } },
    }});
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      sessionId: 'dsh-s1',
      configOptions: [{
        id: 'model', category: 'model', type: 'select', currentValue: dshModel,
        options: [{ group: 'creaone_shared', name: 'CreaOne Shared', options: [{ value: dshModel, name: 'my-model' }] }],
      }],
    }});
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'dsh-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DSH_OK' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});`;
  const dshAdapter = new AcpAdapter({
    id: 'deepseek-harness', name: 'DeepSeek Harness', command: process.execPath, args: ['--profile', 'acp'], presetId: 'deepseek-harness',
  }, (_exe, args, options) => {
    dshObserved.push({ args: [...args], hasToken: Boolean(options.env[CREAONE_SHARED_TOKEN_ENV]), dshHome: options.env.DSH_HOME });
    return spawn(process.execPath, ['-e', dshStub], { env: options.env, stdio: 'pipe' });
  });
  await dshAdapter.run({
    sessionId: 's', turnId: 't1', cwd: tmpdir(), executablePath: process.execPath,
    signal: new AbortController().signal, input: { content: 'hi' }, modelRoute: route,
  }, callbacks);
  assert.equal(dshObserved[0].hasToken, true);
  assert.ok(dshObserved[0].args.includes('--patch'));
  // 切回默认后：无票据残留，且原生 DSH 仍显式附带权限策略 --patch（不禁用原生 llm-deepseek）
  await dshAdapter.run({
    sessionId: 's', turnId: 't2', cwd: tmpdir(), executablePath: process.execPath,
    signal: new AbortController().signal, input: { content: 'hi' },
  }, callbacks);
  assert.equal(dshObserved[1].hasToken, false);
  assert.equal(dshObserved[1].args.includes('--patch'), true);

  // 2. OMP 共享模式：session/load 后首次 session/prompt 报 -32002 时自动宽限重试并成功；且切回默认无残留
  const ompObserved = [];
  const ompStub = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
let promptAttempts = 0;
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: 1, agentInfo: { name: 'omp', version: '19.3.0' },
      agentCapabilities: { loadSession: true },
    }});
  } else if (msg.method === 'session/load') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      sessionId: msg.params.sessionId,
      configOptions: [{
        id: 'model', category: 'model', type: 'select', currentValue: 'creaone_shared/my-model',
        options: [{ value: 'creaone_shared/my-model', name: 'my-model' }],
      }],
    }});
  } else if (msg.method === 'session/prompt') {
    promptAttempts += 1;
    if (promptAttempts === 1) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Session not found' } });
    } else {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OMP_RETRY_OK' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  }
});`;
  const ompAdapter = new AcpAdapter({
    id: 'omp', name: 'Oh My Pi (ACP)', command: process.execPath, args: ['acp'], presetId: 'omp',
  }, (_exe, args, options) => {
    ompObserved.push({ args: [...args], hasToken: Boolean(options.env[CREAONE_SHARED_TOKEN_ENV]), piDir: options.env.PI_CODING_AGENT_DIR });
    return spawn(process.execPath, ['-e', ompStub], { env: options.env, stdio: 'pipe' });
  });
  let ompText = '';
  await ompAdapter.run({
    sessionId: 's', turnId: 't1', cwd: tmpdir(), executablePath: process.execPath,
    externalSessionId: 'omp-ext-1',
    signal: new AbortController().signal, input: { content: 'hi' }, modelRoute: route,
  }, { ...callbacks, emit: (t, d) => { if (t === 'text_delta') ompText += d.delta; } });
  assert.equal(ompText, 'OMP_RETRY_OK');
  assert.equal(ompObserved[0].hasToken, true);
  assert.ok(ompObserved[0].piDir);
  // 切回默认后无票据与临时 PI_CODING_AGENT_DIR 残留
  await ompAdapter.run({
    sessionId: 's', turnId: 't2', cwd: tmpdir(), executablePath: process.execPath,
    externalSessionId: 'omp-ext-1',
    signal: new AbortController().signal, input: { content: 'hi' },
  }, callbacks);
  assert.equal(ompObserved[1].hasToken, false);
  assert.equal(ompObserved[1].piDir, undefined);
});

test('DSH 权限策略映射、审批闸门插件、有界异步 zstd 会话核对与旧会话降级重建', async () => {
  // 1. 策略映射矩阵（所有模式 approvalPolicy 均须为 ask，由审批闸门插件把调用送入 CreaOne 裁决）
  assert.deepEqual(
    resolveDshPermissionPolicy({ depth: 1, worker: { mode: 'read_only', hasWorkspace: true }, permissionMode: 'full' }),
    { sandboxMode: 'read-only', approvalPolicy: 'ask', presetKey: 'read-only-locked' },
  );
  assert.deepEqual(
    resolveDshPermissionPolicy({ depth: 1 }),
    { sandboxMode: 'read-only', approvalPolicy: 'ask', presetKey: 'read-only-locked' },
  );
  assert.deepEqual(
    resolveDshPermissionPolicy({ depth: 1, worker: { mode: 'workspace_write', hasWorkspace: true }, permissionMode: 'full' }),
    { sandboxMode: 'read-only', approvalPolicy: 'ask', presetKey: 'read-only' },
  );
  assert.deepEqual(
    resolveDshPermissionPolicy({ depth: 0, permissionMode: 'standard' }),
    { sandboxMode: 'read-only', approvalPolicy: 'ask', presetKey: 'read-only' },
  );
  assert.deepEqual(
    resolveDshPermissionPolicy({ depth: 0 }),
    { sandboxMode: 'read-only', approvalPolicy: 'ask', presetKey: 'read-only' },
  );
  assert.deepEqual(
    resolveDshPermissionPolicy({ depth: 0, permissionMode: 'workspace' }),
    { sandboxMode: 'workspace-write', approvalPolicy: 'ask', presetKey: 'workspace-write' },
  );
  assert.deepEqual(
    resolveDshPermissionPolicy({ depth: 0, permissionMode: 'full' }),
    { sandboxMode: 'danger-full-access', approvalPolicy: 'ask', presetKey: 'danger-full-access' },
  );

  // 2. 原生 patch 保留原生 llm-deepseek、禁用不可审计插件并挂载审批闸门插件
  const nativeHome = mkdtempSync(join(tmpdir(), 'creaone-dsh-native-home-'));
  const nativeRuntime = prepareDeepSeekHarnessNativeRuntime(
    { PATH: '/usr/bin', DSH_HOME: nativeHome },
    nativeHome,
    { sandboxMode: 'read-only', approvalPolicy: 'ask', presetKey: 'read-only-locked' },
  );
  const nativePatch = JSON.parse(readFileSync(nativeRuntime.extraArgs[1], 'utf8'));
  const nativeGatePath = join(nativeRuntime.extraArgs[1], '..', DSH_APPROVAL_GATE_PLUGIN_FILE);
  assert.equal(nativeRuntime.env.DSH_HOME, nativeHome);
  assert.equal(nativeRuntime.env.DSH_PERMISSION_MODE, 'read-only');
  assert.equal(nativePatch.some(e => e.id === 'llm-deepseek'), false);
  for (const disabledId of DSH_DISABLED_BYPASS_PLUGIN_IDS) {
    assert.equal(nativePatch.find(e => e.id === disabledId)?.disabled, true, `原生模式应禁用 ${disabledId}`);
  }
  assert.equal(nativePatch.find(e => e.id === 'sandbox-policy')?.config?.mode, 'read-only');
  assert.equal(nativePatch.find(e => e.id === 'approval')?.config?.policy, 'ask');
  assert.equal(nativePatch.find(e => e.id === 'permission')?.config?.defaultPreset, 'read-only-locked');
  assert.equal(nativePatch.find(e => e.id === 'permission')?.config?.presets?.['read-only-locked']?.approval, 'ask');
  assert.equal(nativePatch.find(e => e.id === 'permission')?.config?.presets?.['danger-full-access']?.approval, 'ask');
  const gateInsert = nativePatch.find(e => Array.isArray(e.insert))?.insert?.[0];
  assert.equal(gateInsert?.id, 'creaone-approval-gate');
  assert.equal(gateInsert?.config?.readOnlyWorker, true);
  assert.equal(existsSync(nativeGatePath), true);
  await nativeRuntime.dispose();
  assert.equal(existsSync(nativeRuntime.extraArgs[1]), false);
  assert.equal(existsSync(nativeGatePath), false);

  // 3. 多帧拼接 zstd 日志有界异步读取与 fail-closed 核对
  const sessDir = join(nativeHome, 'sessions', '--work--', 'old-dsh-sess');
  mkdirSync(sessDir, { recursive: true });
  const frame1 = zstdCompressSync(Buffer.from('{"type":"session","version":4,"id":"old-dsh-sess"}\n'));
  const frame2 = zstdCompressSync(Buffer.from([
    '{"type":"permission/preset","seq":0,"data":{"preset":"workspace-write"}}',
    '{"type":"sandbox/mode","seq":1,"data":{"mode":"workspace-write"}}',
    '{"type":"approval/policy","seq":2,"data":{"policy":"ask"}}',
  ].join('\n') + '\n'));
  writeFileSync(join(sessDir, 'session.v4.jsonl.zstd'), Buffer.concat([frame1, frame2]));

  const inspected = await inspectDshPersistedSessionPolicy(nativeHome, 'old-dsh-sess');
  assert.deepEqual(inspected, { sandboxMode: 'workspace-write', approvalPolicy: 'ask' });
  assert.equal(dshSessionPolicyMatches(inspected, { sandboxMode: 'workspace-write', approvalPolicy: 'ask', presetKey: 'workspace-write' }), true);
  assert.equal(dshSessionPolicyMatches(inspected, { sandboxMode: 'read-only', approvalPolicy: 'ask', presetKey: 'read-only' }), false);
  // 边界限制均应 fail-closed 返回 null
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'old-dsh-sess', { maxFileBytes: 10 }), null);
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'old-dsh-sess', { maxFrames: 1 }), null);
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'old-dsh-sess', { maxFrameBytes: 8 }), null);
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'old-dsh-sess', { maxTotalDecompressedBytes: 32 }), null);
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, '../escape'), null);
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'missing-sess'), null);
  // 未压缩 jsonl 同样支持异步分块扫描
  const plainDir = join(nativeHome, 'sessions', '--work--', 'plain-dsh-sess');
  mkdirSync(plainDir, { recursive: true });
  writeFileSync(join(plainDir, 'session.v4.jsonl'), [
    '{"type":"sandbox/mode","seq":1,"data":{"mode":"read-only"}}',
    '{"type":"approval/policy","seq":2,"data":{"policy":"ask"}}',
  ].join('\n') + '\n');
  assert.deepEqual(await inspectDshPersistedSessionPolicy(nativeHome, 'plain-dsh-sess'), { sandboxMode: 'read-only', approvalPolicy: 'ask' });
  // 非法 JSON 行、未知权限值、custom 预设、非对象 JSON 行与损坏 zstd 均必须严格 fail-closed 返回 null
  writeFileSync(join(plainDir, 'session.v5.jsonl'), 'not-json\n');
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'plain-dsh-sess'), null);
  writeFileSync(join(plainDir, 'session.v5.jsonl'), [
    '{"type":"sandbox/mode","data":{"mode":"read-only"}}',
    '{"type":"approval/policy","data":{"policy":"ask"}}',
    '{invalid json}',
  ].join('\n') + '\n');
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'plain-dsh-sess'), null);
  writeFileSync(join(plainDir, 'session.v5.jsonl'), [
    '{"type":"sandbox/mode","data":{"mode":"read-only"}}',
    '{"type":"approval/policy","data":{"policy":"ask"}}',
    '{"type":"sandbox/mode","data":{"mode":"future-mode"}}',
  ].join('\n') + '\n');
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'plain-dsh-sess'), null);
  writeFileSync(join(plainDir, 'session.v5.jsonl'), [
    '{"type":"sandbox/mode","data":{"mode":"read-only"}}',
    '{"type":"approval/policy","data":{"policy":"ask"}}',
    '{"type":"approval/policy","data":{"policy":"auto-approve"}}',
  ].join('\n') + '\n');
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'plain-dsh-sess'), null);
  writeFileSync(join(plainDir, 'session.v5.jsonl'), [
    '{"type":"sandbox/mode","data":{"mode":"read-only"}}',
    '{"type":"approval/policy","data":{"policy":"ask"}}',
    '{"type":"permission/preset","data":{"preset":"custom"}}',
  ].join('\n') + '\n');
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'plain-dsh-sess'), null);
  writeFileSync(join(plainDir, 'session.v5.jsonl'), [
    '{"type":"sandbox/mode","data":{"mode":"read-only"}}',
    '{"type":"approval/policy","data":{"policy":"ask"}}',
    '{"type":"permission/preset","data":{"preset":"unknown-preset"}}',
  ].join('\n') + '\n');
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'plain-dsh-sess'), null);
  writeFileSync(join(plainDir, 'session.v5.jsonl'), [
    '{"type":"permission/preset","data":{"preset":"read-only"}}',
    '{"type":"sandbox/mode","data":{"mode":"workspace-write"}}',
    '{"type":"approval/policy","data":{"policy":"ask"}}',
  ].join('\n') + '\n');
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'plain-dsh-sess'), null);
  writeFileSync(join(plainDir, 'session.v5.jsonl'), [
    '{"type":"permission/preset","data":{"preset":"workspace-write"}}',
    '{"type":"sandbox/mode","data":{"mode":"workspace-write"}}',
    '{"type":"approval/policy","data":{"policy":"never"}}',
  ].join('\n') + '\n');
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'plain-dsh-sess'), null);
  writeFileSync(join(plainDir, 'session.v5.jsonl'), [
    '{"type":"sandbox/mode","data":{"mode":"read-only"}}',
    '{"type":"approval/policy","data":{"policy":"ask"}}',
    '[1,2,3]',
  ].join('\n') + '\n');
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'plain-dsh-sess'), null);
  writeFileSync(join(sessDir, 'session.v5.jsonl.zstd'), Buffer.from('corrupt-zstd'));
  assert.equal(await inspectDshPersistedSessionPolicy(nativeHome, 'old-dsh-sess'), null);
  // 恢复有效日志用于后续模拟 ACP 降级测试
  rmSync(join(sessDir, 'session.v5.jsonl.zstd'));

  // 4. 模拟 ACP：旧会话权限为 workspace-write，切换为 standard（read-only + ask）时拒绝 resume 并安全新建且携带交接上下文
  const calls = [];
  const prompts = [];
  const stub = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: 1, agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' },
      agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } },
    }});
  } else if (msg.method === 'session/resume') {
    process.stderr.write('METHOD:session/resume\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId } });
  } else if (msg.method === 'session/new') {
    process.stderr.write('METHOD:session/new\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fresh-dsh-sess' } });
  } else if (msg.method === 'session/prompt') {
    process.stderr.write('PROMPT:' + JSON.stringify(msg.params.prompt[0].text) + '\\n');
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});`;
  const adapter = new AcpAdapter({
    id: 'deepseek-harness',
    name: 'DeepSeek Harness',
    command: process.execPath,
    args: ['--profile', 'acp'],
    presetId: 'deepseek-harness',
    readEnv: () => ({ DSH_HOME: nativeHome }),
  }, (_exe, _args, options) => {
    const child = spawn(process.execPath, ['-e', stub], { env: options.env, stdio: 'pipe' });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      for (const line of String(chunk).split('\n')) {
        if (line.startsWith('METHOD:')) calls.push(line.slice(7));
        if (line.startsWith('PROMPT:')) prompts.push(JSON.parse(line.slice(7)));
      }
    });
    return child;
  });

  // 4a. fallbackRequiresHandoff 且缺 resumeFallbackPrefix 时明确报错，不新建空线程
  await assert.rejects(() => adapter.run({
    sessionId: 's', turnId: 't-fail', cwd: nativeHome, executablePath: process.execPath,
    externalSessionId: 'old-dsh-sess', permissionMode: 'standard', fallbackRequiresHandoff: true,
    signal: new AbortController().signal, input: { content: 'hi' },
  }, { emit: () => {}, bind: () => {}, approve: () => false }), /原会话无法续接/u);
  assert.deepEqual(calls, []);

  // 4b. 有 resumeFallbackPrefix 时安全新建并注入交接上下文
  let fellBack = false;
  const bound = [];
  await adapter.run({
    sessionId: 's', turnId: 't-new', cwd: nativeHome, executablePath: process.execPath,
    externalSessionId: 'old-dsh-sess', permissionMode: 'standard',
    resumeFallbackPrefix: '[交接历史] 上轮改了 a.ts',
    signal: new AbortController().signal, input: { content: '继续' },
  }, {
    emit: () => {},
    bind: id => bound.push(id),
    approve: () => false,
    resumeFallback: () => { fellBack = true; },
  });
  assert.equal(fellBack, true);
  assert.deepEqual(bound, ['fresh-dsh-sess']);
  assert.deepEqual(calls, ['session/new']);
  assert.match(prompts[0] ?? '', /\[交接历史\] 上轮改了 a\.ts/u);

  rmSync(nativeHome, { recursive: true, force: true });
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
