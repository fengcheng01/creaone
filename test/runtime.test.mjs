import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { verifySmoke } from '../scripts/verify-smoke.mjs';
import { resolveContextWindow } from '../src/runtime/models.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { collectStepStats } from '../src/runtime/telemetry.ts';
import { Store } from '../src/storage/db.ts';
import { fakeSummary, startFakeModel } from './fixtures/fake-model.mjs';

test('本地模型跑通 HTTP、SSE、审批、快照、检索和中断', { timeout: 30_000 }, verifySmoke);

test('模型窗口优先使用发现值，缺失时按模型系列估算', () => {
  assert.deepEqual([
    resolveContextWindow('claude-test', 180000), resolveContextWindow('claude-test', NaN),
    resolveContextWindow('mimo-test'), resolveContextWindow('glm-5-test'), resolveContextWindow('auto/test'),
    resolveContextWindow('group/test'), resolveContextWindow('deepseek-test'), resolveContextWindow('gpt-4o-test'),
  ], [180000, 200000, 256000, 256000, 256000, 128000, 128000, 128000]);
});

test('厂商缓存字段兼容且输出用量缺失时按字符估算', async () => {
  const initial = {
    rounds: 1, steps: 1, inputTokens: 10, outputTokens: 2, cachedInputTokens: 5, totalTokens: 12,
    lastContextTokens: 12, contextWindow: 128000, tokensPerSec: 2, cacheHitRate: 50,
  };
  for (const providerMetadata of [
    { anthropic: { cacheReadInputTokens: 25 } }, { openai: { cachedPromptTokens: 25 } },
    { deepseek: { promptCacheHitTokens: 25 } }, { openrouter: { usage: { prompt_tokens_details: { cached_tokens: 25 } } } },
  ]) {
    const stats = await collectStepStats(initial, {
      usage: { inputTokens: NaN, outputTokens: undefined, cachedInputTokens: 0 }, totalUsage: { inputTokens: 40 },
      providerMetadata,
    }, 20, 500);
    assert.deepEqual(stats, {
      ...initial, inputTokens: 50, outputTokens: 7, cachedInputTokens: 30, totalTokens: 57,
      lastContextTokens: 45, cacheHitRate: 60, tokensPerSec: 10,
    });
  }
  const reportedZero = await collectStepStats(initial, {
    usage: { inputTokens: 40, outputTokens: 0 }, totalUsage: {}, providerMetadata: undefined,
  }, 20, 500);
  assert.equal(reportedZero.outputTokens, initial.outputTokens);
});

test('模型连通测试按统一分类给出鉴权失败原因，无法归类时沿用通用提示', { timeout: 20_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-model-test-')));
  const fake = await startFakeModel();
  let runtime;
  t.after(async () => { await runtime?.close(); await fake.close(); rmSync(home, { recursive: true, force: true }); });
  runtime = await startRuntime({ host: createKeychain(), home });
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method, body: JSON.stringify(body ?? {}),
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    return res.json();
  };
  const denied = (await api('/models', 'POST', {
    name: '密钥错误', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'wrong-key', models: ['group/test'],
  })).data;
  const failure = await api('/models/' + denied.id + '/test', 'POST', {});
  assert.equal(failure.code, 50001);
  assert.equal(failure.message, '模型连通测试失败：模型或引擎鉴权失败，请检查 API Key、登录态或权限配置');
  const unreachable = (await api('/models', 'POST', {
    name: '无法连接', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', apiKey: 'key', models: ['m'],
  })).data;
  const fallback = await api('/models/' + unreachable.id + '/test', 'POST', {});
  assert.equal(fallback.code, 50001);
  assert.equal(fallback.message, '模型连通测试失败：请检查地址、模型名称和密钥');
});

test('压缩期间阻止新轮次，模型失败可重试且无辅助模型时使用主模型', { timeout: 10_000 }, async () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-compact-test-')));
  const pending = Promise.withResolvers();
  const requested = Promise.withResolvers();
  let runtime;
  let fake;
  try {
    const seed = new Store(home);
    let id;
    try {
      ({ id } = seed.createSession({ workspaceId: 'personal', title: '已有会话' }));
      seed.append(id, 'user', 'user_message', { turnId: 'last-turn', content: '之前的要求' });
      seed.append(id, 'assistant', 'assistant_message', { turnId: 'last-turn', content: '之前的回答' });
    } finally { seed.close(); }

    fake = await startFakeModel({
      summarize(body) {
        requested.resolve(body);
        return fake.contexts.length === 1 ? pending.promise : fakeSummary;
      },
    });
    runtime = await startRuntime({ host: createKeychain(), home });
    const { baseUrl, token } = runtime.config;
    const request = async (path, method, data) => {
      const response = await fetch(baseUrl + path, {
        method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(5000),
      });
      return response.json();
    };
    const route = '/sessions/' + id;
    assert.equal((await request(route + '/compact', 'POST')).code, 40001);
    assert.equal((await request('/models', 'POST', {
      name: '模拟主模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret',
      models: ['primary'], isDefault: true,
    })).code, 0);
    const first = request(route + '/compact', 'POST');
    const body = await Promise.race([requested.promise, first.then(result => assert.fail(JSON.stringify(result)))]);
    assert.equal(body.model, 'primary');
    assert.equal((await request(route + '/messages', 'POST', { content: '新的请求' })).code, 40301);
    assert.equal((await request(route + '/compact', 'POST')).code, 40301);
    pending.resolve('');
    assert.equal((await first).code, 50001);
    const [unchanged] = (await request('/sessions', 'GET')).data;
    assert.equal(unchanged.summaryText, null);
    assert.equal(unchanged.compactedBeforeSeq, 0);
    assert.equal((await request(route + '/events', 'GET')).data.length, 2);
    const retried = await request(route + '/compact', 'POST');
    assert.equal(retried.code, 0);
    assert.equal(retried.data.summaryText, fakeSummary);
    assert.equal(retried.data.compactedBeforeSeq, 2);
  } finally {
    pending.resolve('');
    await runtime?.close();
    await fake?.close();
    rmSync(home, { recursive: true, force: true });
  }
});
