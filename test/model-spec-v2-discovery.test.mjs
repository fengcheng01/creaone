/**
 * 统一模型管理 V2 验收测试：多协议元数据发现、规范化、冲突检测、迟到结果失效与凭据隔离。
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  normalizeTokenUnitString,
  parseDiscoveredModelMetadata,
  resolveUnifiedModelSpec,
} from '../common/model-specs.ts';
import { discoverModelList, Models } from '../src/runtime/models.ts';
import { ModelsDevCatalog } from '../src/runtime/models-dev-catalog.ts';
import { Store } from '../src/storage/db.ts';

const host = {
  encrypt: value => `enc:${value}`,
  decrypt: cipher => cipher.replace(/^enc:/u, ''),
};

function withStore(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-v2-disc-')));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, store };
}

test('多协议元数据规范化：OpenAI-compatible / Anthropic / Gemini / Ollama / OpenRouter 与异常值过滤', () => {
  assert.equal(normalizeTokenUnitString('128k'), 131_072);
  assert.equal(normalizeTokenUnitString('1M'), 1_000_000);
  assert.equal(normalizeTokenUnitString('200,000'), 200_000);
  assert.equal(normalizeTokenUnitString('1000000'), undefined, '裸数字字符串仍须拒绝以防误吞');
  assert.equal(normalizeTokenUnitString('-10k'), undefined);

  // OpenRouter 风格：architecture.modality + supported_parameters + pricing(per-token 字符串)
  const orMeta = parseDiscoveredModelMetadata({
    id: 'openai/gpt-4o',
    context_length: 128_000,
    top_provider: { max_completion_tokens: 16_384 },
    architecture: { modality: 'text+image->text' },
    supported_parameters: ['tools', 'structured_outputs', 'reasoning'],
    pricing: { prompt: '0.0000025', completion: '0.00001', input_cache_read: '0.00000125' },
  });
  assert.equal(orMeta.totalContextWindow, 128_000);
  assert.equal(orMeta.maxOutputTokens, 16_384);
  assert.equal(orMeta.supportsVision, true);
  assert.deepEqual(orMeta.inputModalities, ['text', 'image']);
  assert.equal(orMeta.supportsTools, true);
  assert.equal(orMeta.supportsStructuredOutput, true);
  assert.equal(orMeta.supportsReasoning, true);
  assert.equal(orMeta.providerPricing?.inputPerMillion, 2.5);
  assert.equal(orMeta.providerPricing?.outputPerMillion, 10);
  assert.equal(orMeta.providerPricing?.cacheReadPerMillion, 1.25);

  // Gemini 风格
  const geminiMeta = parseDiscoveredModelMetadata({
    id: 'gemini-2.5-pro',
    inputTokenLimit: 1_048_576,
    outputTokenLimit: 65_536,
    input_modalities: ['text', 'image'],
  });
  assert.equal(geminiMeta.maxInputTokens, 1_048_576);
  assert.equal(geminiMeta.maxOutputTokens, 65_536);
  assert.equal(geminiMeta.supportsVision, true);

  // Ollama /api/show 风格
  const ollamaMeta = parseDiscoveredModelMetadata({
    id: 'qwen2.5vl:7b',
    context_length: '32k',
    capabilities: ['completion', 'vision', 'tools', 'thinking'],
  });
  assert.equal(ollamaMeta.totalContextWindow, 32_768);
  assert.equal(ollamaMeta.supportsVision, true);
  assert.equal(ollamaMeta.supportsTools, true);
  assert.equal(ollamaMeta.supportsReasoning, true);

  // 异常值拒绝（不把未知当作 0 或 false）
  const badMeta = parseDiscoveredModelMetadata({ id: 'weird', context_window: -5, max_output_tokens: 0 });
  assert.equal(badMeta.totalContextWindow, undefined);
  assert.equal(badMeta.maxOutputTokens, undefined);
  assert.equal(badMeta.supportsVision, undefined);
  assert.equal(badMeta.supportsTools, undefined);
});

test('字段级解析优先级、来源冲突检测与实测不支持能力不被目录覆盖', () => {
  const spec = resolveUnifiedModelSpec({
    identity: { providerId: 'p1', modelId: 'gpt-4o' },
    provider: { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
    override: { totalContextWindow: 64_000, maxOutputTokens: 4_096, lockedFields: ['totalContextWindow', 'maxOutputTokens'] },
    discovered: { totalContextWindow: 200_000, supportsVision: true, supportsTools: true },
    verifiedVision: { support: 'unsupported', source: 'verified_test', detail: '合成测试图失败' },
  });
  assert.equal(spec.totalContextWindow.value, 64_000);
  assert.equal(spec.totalContextWindow.source, 'user_locked');
  assert.equal(spec.totalContextWindow.locked, true);
  assert.equal(spec.totalContextWindow.conflict?.value, 200_000);
  assert.equal(spec.totalContextWindow.conflict?.source, 'provider_api');
  // 实测不支持视觉绝不能被接口/官方的理论支持覆盖
  assert.equal(spec.vision.support, 'unsupported');
  assert.equal(spec.vision.source, 'verified');
  assert.equal(spec.vision.conflict?.support, 'supported');
  assert.equal(spec.effectiveInputLimit, 64_000 - 4_096);
});

test('本机 Ollama 自动回退 /api/tags + /api/show 只读发现', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(404).end();
      return;
    }
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        models: [{ name: 'llava:13b', model: 'llava:13b' }],
      }));
      return;
    }
    if (req.url === '/api/show') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        model_info: { 'llama.context_length': 16_384 },
        capabilities: ['completion', 'vision'],
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const models = await discoverModelList(`http://127.0.0.1:${port}/v1`, 'openai-compatible', undefined, new AbortController().signal, true);
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'llava:13b');
    assert.equal(models[0].contextWindow, 16_384);
    assert.equal(models[0].supportsVision, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('连接地址或 Key 变更后迟到发现结果自动失效，且 Key 绝不发送到 models.dev', async t => {
  const { home, store } = withStore(t);
  let sawAuthHeaderOnCatalog = false;
  const catalog = new ModelsDevCatalog(home, {
    url: 'https://models.dev.local/api.json',
    fetchFn: async (_url, init) => {
      const headers = new Headers(init?.headers);
      if (headers.has('authorization') || headers.has('x-api-key') || headers.has('x-goog-api-key')) {
        sawAuthHeaderOnCatalog = true;
      }
      return new Response(JSON.stringify({
        openai: {
          name: 'OpenAI',
          models: { 'gpt-4o': { id: 'gpt-4o', limit: { context: 128_000, output: 16_384 }, modalities: { input: ['text', 'image'] } } },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  await catalog.refresh({ force: true });
  assert.equal(sawAuthHeaderOnCatalog, false, '严禁向 models.dev 发送任何凭据请求头');

  let releaseSlowFetch;
  const slowFetchStarted = new Promise(resolve => { releaseSlowFetch = resolve; });
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      releaseSlowFetch();
      await new Promise(r => setTimeout(r, 80));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        data: [{ id: 'gpt-4o', context_window: 999_000 }],
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const provider = store.saveProvider({
      name: 'TestRelay',
      apiType: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      models: ['gpt-4o'],
      apiKey: 'sk-old-secret-123456',
      isDefault: false,
      isUtility: false,
    }, host);
    const models = new Models(store, host, {}, { catalog });
    const pending = models.discover({ providerId: provider.id }, new AbortController().signal);
    await slowFetchStarted;
    // 在拉取完成前轮换 API Key
    store.saveProvider({
      id: provider.id,
      name: provider.name,
      apiType: provider.apiType,
      baseUrl: provider.baseUrl,
      models: provider.models,
      apiKey: 'sk-new-secret-999999',
      isDefault: false,
      isUtility: false,
    }, host);
    await assert.rejects(pending, /已变更|已丢弃/u);
    const cached = store.modelConnectionSpecs();
    assert.equal(JSON.stringify(cached).includes('999000'), false, '迟到结果绝不得写入新凭据缓存');
    assert.equal(JSON.stringify(cached).includes('sk-old-secret'), false, '缓存严禁包含明文凭据');
    assert.equal(JSON.stringify(cached).includes('sk-new-secret'), false, '缓存严禁包含明文凭据');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
