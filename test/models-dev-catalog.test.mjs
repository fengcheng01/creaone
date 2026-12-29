/**
 * models.dev 动态规格库缓存、退避、并发合并与安全匹配验收测试。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { matchModelsDevEntry, parseModelsDevApiJson } from '../common/models-dev-match.ts';
import { ModelsDevCatalog } from '../src/runtime/models-dev-catalog.ts';

function withTempDir(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-models-dev-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sampleApiJson = {
  openai: {
    name: 'OpenAI',
    api: 'https://api.openai.com/v1',
    models: {
      'gpt-4o': {
        id: 'gpt-4o',
        name: 'GPT-4o',
        limit: { context: 128_000, output: 16_384 },
        cost: { input: 2.5, output: 10, cache_read: 1.25 },
        modalities: { input: ['text', 'image'], output: ['text'] },
        tool_call: true,
        structured_output: true,
        reasoning: false,
      },
    },
  },
  anthropic: {
    name: 'Anthropic',
    models: {
      'claude-3-5-sonnet-20241022': {
        id: 'claude-3-5-sonnet-20241022',
        limit: { context: 200_000, output: 8_192 },
        cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
        modalities: { input: ['text', 'image'], output: ['text'] },
        tool_call: true,
      },
    },
  },
  deepseek: {
    name: 'DeepSeek',
    models: {
      'deepseek-flash': {
        id: 'deepseek-flash',
        limit: { context: 1_048_576, output: 393_216 },
        cost: { input: 0.27, output: 1.1 },
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
    },
  },
  minimax: {
    name: 'MiniMax',
    models: {
      'deepseek-flash': {
        id: 'deepseek-flash',
        limit: { context: 1_000_000, output: 131_072 },
        cost: { input: 0.5, output: 2.0 },
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
    },
  },
};

test('models.dev 原子落盘、TTL 复用、并发请求合并、负缓存退避与畸形响应保护', async t => {
  const dir = withTempDir(t);
  let nowMs = Date.parse('2026-12-29T10:00:00Z');
  let callCount = 0;
  let mode = 'ok';
  const cachePath = join(dir, 'cache', 'models-dev-catalog.json');

  const catalog = new ModelsDevCatalog(dir, {
    cachePath,
    ttlMs: 12 * 60 * 60 * 1000,
    now: () => nowMs,
    fetchFn: async () => {
      callCount += 1;
      await new Promise(r => setTimeout(r, 20));
      if (mode === 'ok') {
        return new Response(JSON.stringify(sampleApiJson), {
          status: 200,
          headers: { 'Content-Type': 'application/json', etag: '"v1"' },
        });
      }
      if (mode === 'empty') {
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('boom', { status: 503 });
    },
  });

  // 并发三次刷新应合并为一次网络请求
  const [s1, s2, s3] = await Promise.all([
    catalog.refresh({ force: true }),
    catalog.refresh({ force: true }),
    catalog.refresh({ force: true }),
  ]);
  assert.equal(callCount, 1);
  assert.equal(s1.available, true);
  assert.equal(s2.providerCount, 4);
  assert.equal(s3.modelCount, 4);
  assert.equal(existsSync(cachePath), true);
  assert.ok(readFileSync(cachePath, 'utf8').includes('gpt-4o'));

  // TTL 内再次非强制刷新直接复用缓存
  await catalog.refresh({ force: false });
  assert.equal(callCount, 1);

  // 超过 TTL 后上游返回空对象，不得覆盖上次有效缓存，并进入退避期
  nowMs += 13 * 60 * 60 * 1000;
  mode = 'empty';
  const failedEmpty = await catalog.refresh({ force: false });
  assert.equal(failedEmpty.available, true);
  assert.equal(failedEmpty.modelCount, 4, '空数据严禁覆盖有效缓存');
  assert.ok(failedEmpty.lastError?.includes('为空'));
  assert.ok(failedEmpty.nextRetryAt !== null);

  // 负缓存退避期内非强制刷新不发请求
  await catalog.refresh({ force: false });
  assert.equal(callCount, 2);

  // 离线重启加载磁盘有效缓存
  const reloaded = new ModelsDevCatalog(dir, {
    cachePath,
    now: () => nowMs,
    fetchFn: async () => { throw new Error('offline'); },
  });
  const offlineStatus = reloaded.status();
  assert.equal(offlineStatus.available, true);
  assert.equal(offlineStatus.modelCount, 4);
});

test('models.dev 厂商隔离、可信官方别名匹配与拒绝粗暴归并变体/聚合模型', () => {
  const doc = parseModelsDevApiJson(sampleApiJson, { fetchedAt: '2026-12-29T10:00:00Z' });
  assert.ok(doc);

  // 同名模型按厂商域名精确区分（DeepSeek vs MiniMax）
  const dsHit = matchModelsDevEntry({
    modelId: 'deepseek-flash',
    provider: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
    catalog: doc,
  });
  assert.equal(dsHit?.matchedProviderKey, 'deepseek');
  assert.equal(dsHit?.entry.totalContextWindow, 1_048_576);
  assert.equal(dsHit?.isDirectProviderMatch, true);

  const mmHit = matchModelsDevEntry({
    modelId: 'deepseek-flash',
    provider: { name: 'MiniMax', baseUrl: 'https://api.minimax.io/v1' },
    catalog: doc,
  });
  assert.equal(mmHit?.matchedProviderKey, 'minimax');
  assert.equal(mmHit?.entry.totalContextWindow, 1_000_000);

  // 可信官方别名
  const aliasHit = matchModelsDevEntry({
    modelId: 'claude-3-5-sonnet-latest',
    provider: { name: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1' },
    catalog: doc,
  });
  assert.equal(aliasHit?.confidence, 'official_alias');
  assert.equal(aliasHit?.matchedModelId, 'claude-3-5-sonnet-20241022');

  // 严格拒绝变体与聚合模型误匹配
  for (const variant of [
    'auto/coding',
    'group/workbudy',
    'openrouter/auto',
    'gpt-4o-preview',
    'gpt-4o-thinking',
    'gpt-4o-q4_k_m',
    'gpt-4o-gguf',
    'gpt-4o-fp8',
    'ft:gpt-4o:my-org',
  ]) {
    const miss = matchModelsDevEntry({ modelId: variant, catalog: doc });
    assert.equal(miss, undefined, `不得误匹配变体或聚合模型：${variant}`);
  }

  // 同名模型跨厂商规格冲突且未识别官方域名时拒绝瞎猜
  const ambiguous = matchModelsDevEntry({
    modelId: 'deepseek-flash',
    provider: { name: 'SomeProxy', baseUrl: 'https://proxy.example.com/v1' },
    catalog: doc,
  });
  assert.equal(ambiguous, undefined, '跨厂商规格冲突的同名模型不得盲目匹配');
});
