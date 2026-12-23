import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generateText } from 'ai';
import { writeNodeCli as writeTestCli } from './fixtures/node-cli.mjs';
import {
  normalizeReasoningForTarget,
  resolveSupportedReasoningLevels,
  supportedOpenAiReasoningLevels,
} from '../src/shared/reasoning-capabilities.ts';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { CodexAdapter } from '../src/runtime/harnesses/codex-adapter.ts';
import { PiAdapter } from '../src/runtime/harnesses/pi-adapter.ts';
import { Models, reasoningProviderOptions } from '../src/runtime/models.ts';
import { MessageQueues } from '../src/runtime/message-queue.ts';
import { SessionRouter } from '../src/runtime/harnesses/session-router.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { SharedModelRouter } from '../src/runtime/shared-model-router.ts';
import { Store } from '../src/storage/db.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';

test('思考等级能力矩阵严格按 Agent + 模型来源 + 模型 + 协议决定', () => {
  // 内置引擎：OpenAI 严格按模型能力开放，非推理模型与未知模型默认隐藏
  assert.deepEqual(
    resolveSupportedReasoningLevels({ harnessId: 'creaone-native', providerApiType: 'openai', modelId: 'gpt-5' }),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({ harnessId: 'creaone-native', providerApiType: 'openai', modelId: 'o3-mini' }),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({ harnessId: 'creaone-native', providerApiType: 'openai', modelId: 'o1-2024-12-17' }),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({ harnessId: 'creaone-native', providerApiType: 'openai', modelId: 'gpt-5.4' }),
    ['low', 'medium', 'high'],
  );
  for (const unsupported of [
    'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4-turbo',
    'o1-mini', 'o1-preview', 'gpt-5-chat-latest', 'o3-deep-research',
    'gpt-5-pro', 'gpt-5.2-pro', 'gpt-5-codex', 'custom-unknown-model',
    'vendor/o3-mini',
  ]) {
    assert.deepEqual(
      resolveSupportedReasoningLevels({ harnessId: 'creaone-native', providerApiType: 'openai', modelId: unsupported }),
      [],
      `内置 OpenAI 不应开放 ${unsupported}`,
    );
  }
  // 协议差异：pro 与 codex 仅在 Responses API 开放，且受限于 OpenAI 对应档位
  assert.deepEqual(supportedOpenAiReasoningLevels('gpt-5-pro', 'openai-responses'), ['high']);
  assert.deepEqual(supportedOpenAiReasoningLevels('gpt-5-pro', 'openai-chat-completions'), []);
  assert.deepEqual(supportedOpenAiReasoningLevels('gpt-5.2-pro', 'openai-responses'), ['medium', 'high']);
  assert.deepEqual(supportedOpenAiReasoningLevels('gpt-5-codex', 'openai-responses'), ['low', 'medium', 'high']);
  assert.deepEqual(supportedOpenAiReasoningLevels('gpt-5-codex', 'openai-chat-completions'), []);
  assert.deepEqual(supportedOpenAiReasoningLevels('o1-pro', 'openai-responses'), ['low', 'medium', 'high']);
  assert.deepEqual(supportedOpenAiReasoningLevels('o3-pro', 'openai-responses'), ['low', 'medium', 'high']);
  assert.deepEqual(supportedOpenAiReasoningLevels('openai/o3-mini', 'openai-chat-completions'), ['low', 'medium', 'high']);
  assert.deepEqual(
    resolveSupportedReasoningLevels({ harnessId: 'creaone-native', providerApiType: 'anthropic', modelId: 'claude-sonnet-4-6' }),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({ harnessId: 'creaone-native', providerApiType: 'anthropic', modelId: 'claude-3-5-haiku' }),
    [],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({ harnessId: 'creaone-native', providerApiType: 'openai-compatible', modelId: 'deepseek-r1' }),
    [],
  );

  // Pi：直连 Anthropic 思考型开放，桥接 Chat Completions 隐藏
  assert.deepEqual(
    resolveSupportedReasoningLevels({
      harnessId: 'pi', modelSource: 'creaone', modelId: 'claude-sonnet-4-5',
      sharedProtocol: 'anthropic-messages', sharedUpstreamProtocol: 'anthropic-messages',
    }),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({
      harnessId: 'pi', modelSource: 'creaone', modelId: 'claude-sonnet-4-5',
      sharedProtocol: 'anthropic-messages', sharedUpstreamProtocol: 'openai-chat-completions',
    }),
    [],
  );

  // Claude Code：直连 Anthropic 4+ 开放，桥接 Chat Completions 隐藏
  assert.deepEqual(
    resolveSupportedReasoningLevels({
      harnessId: 'claude-code', modelSource: 'creaone', modelId: 'claude-sonnet-4-6',
      sharedProtocol: 'anthropic-messages', sharedUpstreamProtocol: 'anthropic-messages',
    }),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({
      harnessId: 'claude-code', modelSource: 'creaone', modelId: 'claude-sonnet-4-6',
      sharedProtocol: 'anthropic-messages', sharedUpstreamProtocol: 'openai-chat-completions',
    }),
    [],
  );

  // Codex：Responses 共享按具体模型能力开放
  assert.deepEqual(
    resolveSupportedReasoningLevels({
      harnessId: 'codex', modelSource: 'creaone', modelId: 'gpt-5.4',
      sharedProtocol: 'openai-responses', sharedUpstreamProtocol: 'openai-responses',
    }),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({
      harnessId: 'codex', modelSource: 'creaone', modelId: 'gpt-5-pro',
      sharedProtocol: 'openai-responses', sharedUpstreamProtocol: 'openai-responses',
    }),
    ['high'],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({
      harnessId: 'codex', modelSource: 'creaone', modelId: 'gpt-5.2-pro',
      sharedProtocol: 'openai-responses', sharedUpstreamProtocol: 'openai-responses',
    }),
    ['medium', 'high'],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({
      harnessId: 'codex', modelSource: 'creaone', modelId: 'gpt-5-codex',
      sharedProtocol: 'openai-responses', sharedUpstreamProtocol: 'openai-responses',
    }),
    ['low', 'medium', 'high'],
  );
  for (const unsupported of ['gpt-4o', 'gpt-4.1', 'o1-mini', 'o1-preview', 'gpt-5-chat-latest', 'o3-deep-research', 'unknown-model']) {
    assert.deepEqual(
      resolveSupportedReasoningLevels({
        harnessId: 'codex', modelSource: 'creaone', modelId: unsupported,
        sharedProtocol: 'openai-responses', sharedUpstreamProtocol: 'openai-responses',
      }),
      [],
      `Codex Responses 共享不应开放 ${unsupported}`,
    );
  }

  // MiMo Code / OpenCode 一律隐藏
  assert.deepEqual(
    resolveSupportedReasoningLevels({
      harnessId: 'mimo-code', modelSource: 'creaone', modelId: 'mimo-v2.6-pro',
      sharedProtocol: 'openai-chat-completions', sharedUpstreamProtocol: 'openai-chat-completions',
    }),
    [],
  );
  assert.deepEqual(
    resolveSupportedReasoningLevels({
      harnessId: 'opencode', modelSource: 'creaone', modelId: 'mimo-v2.6-pro',
      sharedProtocol: 'openai-chat-completions', sharedUpstreamProtocol: 'openai-chat-completions',
    }),
    [],
  );

  // 不兼容档位自动归一为 auto
  assert.equal(normalizeReasoningForTarget('high', []), 'auto');
  assert.equal(normalizeReasoningForTarget('high', ['low', 'medium']), 'auto');
  assert.equal(normalizeReasoningForTarget('medium', ['low', 'medium', 'high']), 'medium');
  assert.equal(normalizeReasoningForTarget('auto', ['low', 'medium', 'high']), 'auto');
});

test('内置引擎 reasoningProviderOptions：auto 与非推理/未知模型不发覆盖，openai-compatible 忽略', () => {
  const openai = { id: 'gpt-5', provider: { apiType: 'openai' } };
  assert.equal(reasoningProviderOptions(openai, 'auto'), undefined);
  assert.deepEqual(reasoningProviderOptions(openai, 'high'), { openai: { reasoningEffort: 'high' } });

  for (const id of ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'o1-mini', 'o1-preview', 'gpt-5-chat-latest', 'gpt-5-pro', 'custom-x']) {
    assert.equal(
      reasoningProviderOptions({ id, provider: { apiType: 'openai' } }, 'high'),
      undefined,
      `${id} 不应发送 reasoningEffort`,
    );
  }

  const anthropic = { id: 'claude-sonnet-4-6', provider: { apiType: 'anthropic' } };
  assert.equal(reasoningProviderOptions(anthropic, 'auto'), undefined);
  assert.deepEqual(reasoningProviderOptions(anthropic, 'low'), { anthropic: { thinking: { type: 'enabled', budgetTokens: 1024 } } });

  const compatible = { id: 'deepseek-r1', provider: { apiType: 'openai-compatible' } };
  assert.equal(reasoningProviderOptions(compatible, 'high'), undefined);
});

test('内置引擎实际 HTTP 请求：gpt-4o 请求 high 不发 reasoning_effort，o3-mini 按需发送', async t => {
  const capturedBodies = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 0,
      model: 'mock',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const home = mkdtempSync(join(tmpdir(), 'creaone-openai-http-reasoning-'));
  const store = new Store(home);
  const host = {
    decrypt: value => Buffer.from(value, 'base64').toString('utf8'),
    encrypt: value => Buffer.from(value, 'utf8').toString('base64'),
  };
  const models = new Models(store, host);
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  const provider = store.saveProvider({
    name: 'OpenAI Mock',
    apiType: 'openai',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: 'sk-mock',
    models: ['gpt-4o', 'o3-mini'],
  }, host);

  const gpt4o = models.select(provider.id, 'gpt-4o');
  await generateText({
    model: models.connect(gpt4o),
    prompt: 'hi',
    providerOptions: reasoningProviderOptions(gpt4o, 'high'),
  });

  const o3Mini = models.select(provider.id, 'o3-mini');
  await generateText({
    model: models.connect(o3Mini),
    prompt: 'hi',
    providerOptions: reasoningProviderOptions(o3Mini, 'auto'),
  });
  await generateText({
    model: models.connect(o3Mini),
    prompt: 'hi',
    providerOptions: reasoningProviderOptions(o3Mini, 'high'),
  });

  assert.equal(capturedBodies.length, 3);
  assert.equal(capturedBodies[0].model, 'gpt-4o');
  assert.equal(Object.hasOwn(capturedBodies[0], 'reasoning_effort'), false);
  assert.equal(capturedBodies[1].model, 'o3-mini');
  assert.equal(Object.hasOwn(capturedBodies[1], 'reasoning_effort'), false);
  assert.equal(capturedBodies[2].model, 'o3-mini');
  assert.equal(capturedBodies[2].reasoning_effort, 'high');
});

test('Claude Code Adapter：auto 不传 effort，low/high 精确传递 effort', async () => {
  const captured = [];
  const adapter = new ClaudeCodeAdapter(async function* (_exe, options) {
    captured.push(options.effort);
    yield { type: 'result', subtype: 'success', is_error: false, session_id: 'claude-s1', num_turns: 1 };
  });
  const baseReq = {
    sessionId: 's', turnId: 't', cwd: tmpdir(), executablePath: '/fake/claude',
    signal: new AbortController().signal, input: { content: 'hi' }, modelId: 'claude-sonnet-4-6',
  };
  const cb = { emit: () => {}, bind: () => {}, approve: () => false };
  await adapter.run({ ...baseReq }, cb);
  await adapter.run({ ...baseReq, reasoning: 'auto' }, cb);
  await adapter.run({ ...baseReq, reasoning: 'low' }, cb);
  await adapter.run({ ...baseReq, reasoning: 'high' }, cb);
  assert.deepEqual(captured, [undefined, undefined, 'low', 'high']);
});

test('Codex Adapter：turn/start 在 auto 时不含 effort，low/high 时精确传入 effort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-codex-effort-'));
  const logFile = join(dir, 'efforts.jsonl');
  const stub = `
const fs = require('node:fs');
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') send({ id: msg.id, result: {} });
  if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'th-1' } } });
  if (msg.method === 'turn/start') {
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(msg.params.effort ?? null) + '\\n');
    send({ id: msg.id, result: { turn: { id: 'turn-1' } } });
    send({ method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 'turn-1', status: 'completed' } } });
  }
});`;
  const adapter = new CodexAdapter((_exe, options) => spawn(
    process.execPath, ['-e', stub], { env: options?.env, stdio: 'pipe' },
  ));
  try {
    const cb = { emit: () => {}, bind: () => {}, approve: () => false };
    for (const reasoning of [undefined, 'auto', 'low', 'high']) {
      await adapter.run({
        sessionId: 's', turnId: String(reasoning), cwd: dir, executablePath: '/fake/codex',
        signal: new AbortController().signal, input: { content: 'hi' }, modelId: 'gpt-5.4', reasoning,
      }, cb);
    }
    const captured = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(captured, [null, null, 'low', 'high']);
  } finally {
    await adapter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pi Adapter 共享模式：auto 不写 reasoning:true 且不传 --thinking，high 才写入并传递', async () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pi-reasoning-')));
  const logFile = join(home, 'pi-obs.jsonl');
  const script = `const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
const agentIdx = args.indexOf('--agent-dir');
const modelsJson = agentIdx >= 0 ? JSON.parse(fs.readFileSync(path.join(args[agentIdx + 1], 'models.json'), 'utf8')) : null;
const thinkIdx = args.indexOf('--thinking');
const thinking = thinkIdx >= 0 ? args[thinkIdx + 1] : null;
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  thinking,
  reasoningFlag: modelsJson?.providers?.creaone?.models?.[0]?.reasoning ?? null,
}) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
rl.on('line', line => {
  const cmd = JSON.parse(line);
  if (cmd.type === 'get_state') {
    send({ type: 'extension_ui_request', method: 'notify', message: 'creaone-pi-approval-ready' });
    send({ type: 'response', id: cmd.id, success: true, data: { sessionId: 'pi-s1' } });
  }
  if (cmd.type === 'set_model') send({ type: 'response', id: cmd.id, success: true, data: { provider: cmd.provider, id: cmd.modelId } });
  if (cmd.type === 'prompt') {
    send({ type: 'response', id: cmd.id, success: true, data: { disposition: 'started' } });
    send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'OK' } });
    send({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }], stopReason: 'stop' } });
    send({ type: 'agent_settled', aborted: false });
  }
});`;
  const fakePi = writeTestCli(home, 'fake-pi', script);
  const adapter = new PiAdapter(home);
  const route = {
    baseUrl: 'http://127.0.0.1:45678/creaone-model/pi-1',
    token: 'pi-ticket',
    protocol: 'anthropic-messages',
    modelId: 'claude-sonnet-4-5',
    identity: 'pi-r1',
    expiresAt: Date.now() + 60_000,
  };
  try {
    const cb = { emit: () => {}, bind: () => {}, approve: () => false };
    for (const reasoning of [undefined, 'auto', 'high']) {
      await adapter.run({
        sessionId: 'sess-pi', turnId: String(reasoning), cwd: home, executablePath: fakePi,
        signal: new AbortController().signal, input: { content: 'hi' }, modelId: route.modelId,
        modelRoute: route, reasoning,
      }, cb);
    }
    const observed = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(observed, [
      { thinking: null, reasoningFlag: null },
      { thinking: null, reasoningFlag: null },
      { thinking: 'high', reasoningFlag: true },
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('排队消息完整冻结入队时的模型、连接与思考等级，出队执行不受后续修改影响', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-queue-freeze-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, scene: 'general', permissionMode: 'standard' });
  const startedInputs = [];
  let busy = true;
  const queues = new MessageQueues({
    store,
    publish: () => {},
    agent: {
      start: (_id, input, accept) => {
        startedInputs.push(input);
        accept('turn-1');
        return { turnId: 'turn-1', accepted: true, ready: Promise.resolve() };
      },
      activeTurnId: () => undefined,
      supportsSteering: () => false,
      acceptsInstruction: () => false,
      canSteer: () => false,
      usesStepSteering: () => false,
      steer: async () => { throw new Error('unused'); },
    },
    hasPending: () => false,
    acceptsInstruction: () => false,
    checkAvailable: () => {},
    isBusy: () => busy,
    startWorkflow: async () => {},
    startDag: async () => {},
  });
  queues.add(session.id, {
    content: 'queued task',
    harnessId: 'codex',
    modelSource: 'creaone',
    providerId: 'conn-A',
    modelId: 'gpt-5.4',
    reasoning: 'high',
  });
  // 入队后修改会话绑定，不应篡改队列项冻结的字段
  store.setSessionHarness(session.id, 'opencode', 'other-model', 'conn-B', 'creaone');
  const q = queues.get(session.id);
  assert.equal(q.items.length, 1);
  assert.equal(q.items[0].input.harnessId, 'codex');
  assert.equal(q.items[0].input.providerId, 'conn-A');
  assert.equal(q.items[0].input.modelId, 'gpt-5.4');
  assert.equal(q.items[0].input.reasoning, 'high');
  // 模拟上一轮结束并自动推进队列，确认实际出队参数仍为入队时冻结的值
  busy = false;
  queues.advance(session.id);
  assert.equal(startedInputs.length, 1);
  assert.equal(startedInputs[0].harnessId, 'codex');
  assert.equal(startedInputs[0].providerId, 'conn-A');
  assert.equal(startedInputs[0].modelId, 'gpt-5.4');
  assert.equal(startedInputs[0].reasoning, 'high');
});

test('SessionRouter 启动内置与外部引擎时按能力矩阵透传思考等级，不支持的组合不传覆盖参数', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-reasoning-'));
  const store = new Store(home);
  const host = {
    decrypt: value => Buffer.from(value, 'base64').toString('utf8'),
    encrypt: value => Buffer.from(value, 'utf8').toString('base64'),
  };
  const relay = await startLocalModelRelay();
  const shared = new SharedModelRouter(store, host, relay);
  const observed = [];
  const nativeObserved = [];
  const makeFakeAdapter = (id, kind = 'builtin') => ({
    id,
    name: id,
    kind,
    capabilities: {
      canBeMaster: true, canInjectMcp: false, supportsResume: true,
      supportsApprovals: true, supportsStreaming: true, supportsOfficeAndBrowser: false,
    },
    async probe() {
      throw new Error('unused');
    },
    async run(request, callbacks) {
      observed.push({ id, reasoning: request.reasoning, inputReasoning: request.input.reasoning });
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: 'ok' });
    },
  });
  const adapters = new Map([
    ['creaone-native', makeFakeAdapter('creaone-native')],
    ['codex', makeFakeAdapter('codex')],
    ['pi', makeFakeAdapter('pi')],
    ['opencode', makeFakeAdapter('opencode', 'acp')],
    ['mimo-code', makeFakeAdapter('mimo-code', 'acp')],
  ]);
  const router = new SessionRouter({
    store,
    native: {
      loop: { isActive: () => false, close: async () => {}, forget: () => {} },
      select: (providerId, modelId) => {
        const provider = store.provider(providerId);
        return { id: modelId ?? provider.models[0], provider };
      },
      run: async request => {
        nativeObserved.push({ reasoning: request.reasoning, inputReasoning: request.input.reasoning });
      },
    },
    registry: {
      get: id => adapters.get(id),
      ids: () => [...adapters.keys()],
      retain: () => () => {},
      resolveExecutable: () => process.execPath,
      cachedInfo: id => ({
        id, name: id, available: true, authenticated: true, version: id === 'opencode' ? '1.2.15' : '1.0.0',
        executablePath: process.execPath, configuredPath: '', defaultModel: '', reason: null, models: [],
        capabilities: adapters.get(id).capabilities, checkedAt: new Date().toISOString(),
      }),
      modelContextWindow: () => ({ modelId: 'm', tokens: 128000 }),
      rememberContextWindow: () => {},
      close: async () => {},
    },
    checkpoints: { captureBefore: async () => undefined, captureAfter: async () => undefined, coversPath: () => false, cleanupSession: async () => {} },
    snapshots: { home, watchExternal: () => () => undefined, trackCheckpoint: () => () => {}, settleCheckpoint: () => {} },
    gate: { wait: async () => false },
    publish: () => {},
    sharedModels: shared,
  });
  t.after(async () => {
    await router.close();
    await relay.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  const openaiProvider = store.saveProvider({
    name: 'OpenAI', apiType: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-o', models: ['gpt-5.4'],
  }, host);
  const chatProvider = store.saveProvider({
    name: 'Chat', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-c', models: ['m1'],
    reasoningModels: { m1: { levels: ['low', 'high'] } },
  }, host);
  const codexConn = shared.publicConnections().find(c => c.providerId === openaiProvider.id && c.protocol === 'openai-responses');
  const piBridgeConn = shared.publicConnections().find(c => c.providerId === chatProvider.id && c.protocol === 'anthropic-messages');
  const acpConn = shared.publicConnections().find(c => c.providerId === chatProvider.id && c.protocol === 'openai-chat-completions');

  const runCase = async (harnessId, providerId, modelId, reasoning) => {
    const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, scene: 'general', permissionMode: 'standard' });
    const started = router.start(session.id, {
      content: 'hi', harnessId, modelSource: 'creaone', providerId, modelId, reasoning,
    });
    await started.ready;
    while (router.isActive(session.id)) await new Promise(resolve => setTimeout(resolve, 10));
  };

  const runNativeCase = async (reasoning) => {
    const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, scene: 'general', permissionMode: 'standard' });
    const started = router.start(session.id, {
      content: 'hi', harnessId: 'creaone-native', modelSource: 'native', providerId: chatProvider.id, modelId: 'm1', reasoning,
    });
    await started.ready;
    while (router.isActive(session.id)) await new Promise(resolve => setTimeout(resolve, 10));
  };

  await runNativeCase('high');
  await runNativeCase('medium');
  await runCase('codex', codexConn.id, 'gpt-5.4', 'high');
  await runCase('codex', codexConn.id, 'gpt-5.4', 'auto');
  await runCase('pi', piBridgeConn.id, 'm1', 'high');
  await runCase('opencode', acpConn.id, 'm1', 'high');
  await runCase('mimo-code', acpConn.id, 'm1', 'high');

  assert.deepEqual(observed, [
    { id: 'codex', reasoning: 'high', inputReasoning: 'high' },
    { id: 'codex', reasoning: undefined, inputReasoning: 'auto' },
    { id: 'pi', reasoning: undefined, inputReasoning: 'auto' },
    { id: 'opencode', reasoning: undefined, inputReasoning: 'auto' },
    { id: 'mimo-code', reasoning: undefined, inputReasoning: 'auto' },
  ]);
  assert.deepEqual(nativeObserved, [
    { reasoning: 'high', inputReasoning: 'high' },
    { reasoning: undefined, inputReasoning: 'auto' },
  ]);

  const routeSession = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, scene: 'general', permissionMode: 'standard' });
  const routeInput = {
    content: 'hi', harnessId: 'creaone-native', modelSource: 'native',
    providerId: chatProvider.id, modelId: 'm1', reasoning: 'high',
  };
  const before = router.routeIdentity(routeSession.id, routeInput);
  store.saveProvider({
    id: chatProvider.id, name: chatProvider.name, apiType: chatProvider.apiType, baseUrl: chatProvider.baseUrl,
    models: chatProvider.models, reasoningModels: { m1: { levels: ['low'] } },
  }, host);
  assert.notEqual(router.routeIdentity(routeSession.id, routeInput), before);
});
