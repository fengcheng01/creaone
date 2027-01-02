import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { generateText } from 'ai';
import { createKeychain } from '../electron/keychain.ts';
import { resolveSupportedReasoningLevels } from '../src/shared/reasoning-capabilities.ts';
import { schemas } from '../src/shared/contract.ts';
import { Models, reasoningProviderOptions } from '../src/runtime/models.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { startFakeModel } from './fixtures/fake-model.mjs';

const host = {
  decrypt: value => Buffer.from(value, 'base64').toString('utf8'),
  encrypt: value => Buffer.from(value, 'utf8').toString('base64'),
};

function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-model-reasoning-')));
  let store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return {
    home,
    get store() { return store; },
    reopen() {
      store.close();
      store = new Store(home);
      return store;
    },
  };
}

test('OpenAI Compatible 只有显式配置的模型档位才开放并发送', async t => {
  const captured = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    captured.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-compatible',
      object: 'chat.completion',
      created: 0,
      model: 'mock',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = fixture(t);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const provider = env.store.saveProvider({
    name: '自定义推理网关',
    apiType: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: 'sk-test',
    models: ['reasoner', 'plain'],
    reasoningModels: {
      reasoner: { levels: ['high', 'low'] },
    },
  }, host);
  assert.deepEqual(provider.reasoningModels, { reasoner: { levels: ['low', 'high'] } });

  assert.deepEqual(resolveSupportedReasoningLevels({
    harnessId: 'creaone-native',
    modelSource: 'native',
    modelId: 'reasoner',
    providerApiType: 'openai-compatible',
    configuredReasoningLevels: provider.reasoningModels.reasoner.levels,
  }), ['low', 'high']);
  assert.deepEqual(resolveSupportedReasoningLevels({
    harnessId: 'creaone-native',
    modelSource: 'native',
    modelId: 'plain',
    providerApiType: 'openai-compatible',
    configuredReasoningLevels: provider.reasoningModels.plain?.levels,
  }), []);

  const models = new Models(env.store, host);
  for (const [modelId, level] of [
    ['reasoner', 'auto'],
    ['reasoner', 'medium'],
    ['reasoner', 'high'],
    ['plain', 'high'],
  ]) {
    const selection = models.select(provider.id, modelId);
    await generateText({
      model: models.connect(selection),
      prompt: 'hi',
      providerOptions: reasoningProviderOptions(selection, level),
    });
  }

  assert.equal(captured.length, 4);
  assert.equal(Object.hasOwn(captured[0], 'reasoning_effort'), false);
  assert.equal(Object.hasOwn(captured[1], 'reasoning_effort'), false);
  assert.equal(captured[2].reasoning_effort, 'high');
  assert.equal(Object.hasOwn(captured[3], 'reasoning_effort'), false);
});

test('真实内置会话发送显式思考档位，且并发设置多个模型不会互相覆盖', { timeout: 20_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-native-reasoning-session-')));
  const fake = await startFakeModel({
    respond({ write }) {
      write({ content: 'ok' }, 'stop');
      return true;
    },
  });
  const runtime = await startRuntime({ host: createKeychain(), home });
  t.after(async () => {
    await runtime.close();
    await fake.close();
    rmSync(home, { recursive: true, force: true });
  });
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return response.json();
  };

  const created = await api('/models', 'POST', {
    name: '兼容推理网关',
    apiType: 'openai-compatible',
    baseUrl: fake.baseUrl,
    apiKey: 'smoke-secret',
    models: ['reasoner', 'other'],
  });
  assert.equal(created.code, 0, created.message);
  const providerId = created.data.id;
  const [first, second] = await Promise.all([
    api(`/models/${providerId}/reasoning`, 'PUT', { modelId: 'reasoner', levels: ['high'] }),
    api(`/models/${providerId}/reasoning`, 'PUT', { modelId: 'other', levels: ['low'] }),
  ]);
  assert.equal(first.code, 0, first.message);
  assert.equal(second.code, 0, second.message);

  const listed = await api('/models');
  assert.equal(listed.code, 0, listed.message);
  assert.deepEqual(listed.data.find(provider => provider.id === providerId).reasoningModels, {
    reasoner: { levels: ['high'] },
    other: { levels: ['low'] },
  });

  const session = await api('/sessions', 'POST', { workspaceId: 'personal' });
  assert.equal(session.code, 0, session.message);
  const sent = await api(`/sessions/${session.data.id}/messages`, 'POST', {
    content: '验证真实会话思考档位',
    providerId,
    modelId: 'reasoner',
    reasoning: 'high',
  });
  assert.equal(sent.code, 0, sent.message);

  const deadline = Date.now() + 10_000;
  while (fake.contexts.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(fake.contexts.length > 0, '真实会话没有向模拟网关发出请求');
  assert.equal(fake.contexts[0].model, 'reasoner');
  assert.equal(fake.contexts[0].reasoning_effort, 'high');
});

test('推理能力配置按模型持久化、随模型列表裁剪，并支持显式清除', t => {
  const env = fixture(t);
  const baseUrl = 'http://127.0.0.1:9/v1';
  const saved = env.store.saveProvider({
    name: '兼容网关',
    apiType: 'openai-compatible',
    baseUrl,
    apiKey: 'sk-test',
    models: ['m1', 'm2'],
    reasoningModels: {
      m1: { levels: ['medium', 'low'] },
      m2: { levels: ['high'] },
    },
  }, host);
  assert.deepEqual(saved.reasoningModels, {
    m1: { levels: ['low', 'medium'] },
    m2: { levels: ['high'] },
  });

  const refreshed = env.store.saveProvider({
    id: saved.id,
    name: '兼容网关',
    apiType: 'openai-compatible',
    baseUrl,
    models: ['m1', 'm2', 'm3'],
  }, host);
  assert.deepEqual(refreshed.reasoningModels, saved.reasoningModels);

  const pruned = env.store.saveProvider({
    id: saved.id,
    name: '兼容网关',
    apiType: 'openai-compatible',
    baseUrl,
    models: ['m2'],
  }, host);
  assert.deepEqual(pruned.reasoningModels, { m2: { levels: ['high'] } });

  const reopened = env.reopen();
  assert.deepEqual(reopened.provider(saved.id).reasoningModels, { m2: { levels: ['high'] } });
  const cleared = reopened.saveProvider({
    id: saved.id,
    name: '兼容网关',
    apiType: 'openai-compatible',
    baseUrl,
    models: ['m2'],
    reasoningModels: {},
  }, host);
  assert.deepEqual(cleared.reasoningModels, {});
});

test('模型配置契约拒绝非法或重复档位', () => {
  const base = {
    name: '兼容网关',
    apiType: 'openai-compatible',
    baseUrl: 'https://example.com/v1',
    models: ['m1'],
  };
  assert.equal(schemas.provider.safeParse({
    ...base,
    reasoningModels: { m1: { levels: ['low', 'high'] } },
  }).success, true);
  assert.equal(schemas.provider.safeParse({
    ...base,
    reasoningModels: { m1: { levels: ['ultra'] } },
  }).success, false);
  assert.equal(schemas.provider.safeParse({
    ...base,
    reasoningModels: { m1: { levels: ['high', 'high'] } },
  }).success, false);
});

test('旧版模型供应商表升级后新增可用的推理配置列', t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-model-reasoning-migration-')));
  const old = new DatabaseSync(join(home, 'creaone.sqlite'));
  old.exec(`
    CREATE TABLE model_providers (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, api_type TEXT NOT NULL, base_url TEXT NOT NULL,
      key_cipher TEXT, models_json TEXT NOT NULL, is_default INTEGER NOT NULL, is_utility INTEGER NOT NULL
    );
    INSERT INTO model_providers VALUES (
      'legacy', '旧网关', 'openai-compatible', 'http://127.0.0.1:9/v1', NULL, '["legacy-model"]', 1, 0
    );
  `);
  old.close();

  const store = new Store(home);
  try {
    assert.deepEqual(store.provider('legacy').reasoningModels, {});
    assert.ok(store.db.prepare('PRAGMA table_info(model_providers)').all()
      .some(column => column.name === 'reasoning_models_json'));
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
