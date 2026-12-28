import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  anthropicSseFromChatResponse,
  chatCompletionToAnthropic,
} from '../src/runtime/anthropic-chat-bridge.ts';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { ModelStreamTelemetry } from '../src/runtime/model-stream-telemetry.ts';
import {
  collectStepStats,
  ExternalMeter,
  switchStats,
  TurnUsageAggregator,
} from '../src/runtime/telemetry.ts';
import { normalizeAiSdkStepUsage, normalizeRawUsage } from '../src/runtime/usage-normalize.ts';
import { Store } from '../src/storage/db.ts';

function emptyStats() {
  return {
    rounds: 0,
    steps: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
    lastContextTokens: 0,
    contextWindow: 128_000,
    tokensPerSec: 0,
    cacheHitRate: 0,
  };
}

test('归一化覆盖有缓存、明确零缓存、缺失缓存字段与缓存创建', () => {
  // OpenAI Chat Completions：prompt_tokens 含 cached 与 cache_write
  const chatHit = normalizeRawUsage({
    prompt_tokens: 1000,
    completion_tokens: 50,
    prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 100 },
  }, 'openai-chat-completions');
  assert.deepEqual(chatHit, {
    inputTokens: 1000,
    uncachedInputTokens: 100,
    cacheReadInputTokens: 800,
    cacheCreationInputTokens: 100,
    outputTokens: 50,
    contextTokens: 1050,
    cacheReported: true,
    cacheCreationReported: true,
  });

  // 明确零缓存：cacheReported 必须为 true，不能被当成未上报
  const chatZero = normalizeRawUsage({
    prompt_tokens: 500,
    completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 0 },
  }, 'openai-chat-completions');
  assert.equal(chatZero.cacheReported, true);
  assert.equal(chatZero.cacheReadInputTokens, 0);
  assert.equal(chatZero.uncachedInputTokens, 500);
  assert.equal(chatZero.cacheCreationInputTokens, undefined);

  // 缺失缓存字段：cacheReported 必须为 false，严禁补 0
  const chatMissing = normalizeRawUsage({
    prompt_tokens: 500,
    completion_tokens: 20,
  }, 'openai-chat-completions');
  assert.equal(chatMissing.cacheReported, false);
  assert.equal(chatMissing.cacheReadInputTokens, undefined);
  assert.equal(chatMissing.cacheCreationInputTokens, undefined);

  // DeepSeek 旧版字段：含 0 与正数
  const dsZero = normalizeRawUsage({ prompt_tokens: 300, completion_tokens: 10, prompt_cache_hit_tokens: 0 }, 'openai-chat-completions');
  assert.equal(dsZero.cacheReported, true);
  assert.equal(dsZero.cacheReadInputTokens, 0);

  const dsHit = normalizeRawUsage({ prompt_tokens: 300, completion_tokens: 10, prompt_cache_hit_tokens: 240 }, 'openai-chat-completions');
  assert.equal(dsHit.cacheReported, true);
  assert.equal(dsHit.cacheReadInputTokens, 240);
  assert.equal(dsHit.uncachedInputTokens, 60);

  // Anthropic Messages：input_tokens 不含缓存，总输入为三者之和
  const anthropic = normalizeRawUsage({
    input_tokens: 100,
    cache_read_input_tokens: 700,
    cache_creation_input_tokens: 200,
    output_tokens: 40,
  }, 'anthropic-messages');
  assert.deepEqual(anthropic, {
    inputTokens: 1000,
    uncachedInputTokens: 100,
    cacheReadInputTokens: 700,
    cacheCreationInputTokens: 200,
    outputTokens: 40,
    contextTokens: 1040,
    cacheReported: true,
    cacheCreationReported: true,
  });

  // Anthropic 明确 0 缓存读取
  const anthropicZero = normalizeRawUsage({
    input_tokens: 200,
    cache_read_input_tokens: 0,
    output_tokens: 10,
  }, 'anthropic-messages');
  assert.equal(anthropicZero.cacheReported, true);
  assert.equal(anthropicZero.cacheReadInputTokens, 0);
  assert.equal(anthropicZero.inputTokens, 200);
});

test('AI SDK 归一化优先读取 raw，区分 SDK 补零与真实 0%', () => {
  // 无 raw、无 metadata 且 cachedInputTokens 为 0 -> 保守判定未上报（防止把 SDK 补零误报 0%）
  const sdkPaddedZero = normalizeAiSdkStepUsage(
    { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, inputTokenDetails: { cacheReadTokens: 0 } },
    undefined,
    undefined,
  );
  assert.equal(sdkPaddedZero.cacheReported, false);
  assert.equal(sdkPaddedZero.cacheReadInputTokens, undefined);

  // raw 中明确有 cached_tokens: 0 -> 判定真实 0%
  const rawZero = normalizeAiSdkStepUsage(
    {
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 0,
      raw: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } },
    },
    undefined,
    undefined,
  );
  assert.equal(rawZero.cacheReported, true);
  assert.equal(rawZero.cacheReadInputTokens, 0);

  // compatibleMetadata 透传 creaone.rawUsage 中的 0 -> 同样识别真实 0%
  const metaZero = normalizeAiSdkStepUsage(
    { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0 },
    undefined,
    { creaone: { rawUsage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } } } },
  );
  assert.equal(metaZero.cacheReported, true);
  assert.equal(metaZero.cacheReadInputTokens, 0);
});

test('内置 Agent collectStepStats 支持有缓存、真实 0%、缺失字段与部分上报口径', async () => {
  // 第一步：明确命中 80%（800/1000）
  let stats = await collectStepStats(emptyStats(), {
    usage: Promise.resolve({
      inputTokens: 1000,
      outputTokens: 50,
      cachedInputTokens: 800,
      raw: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } },
    }),
    totalUsage: Promise.resolve({ inputTokens: 1000, outputTokens: 50 }),
    providerMetadata: Promise.resolve(undefined),
  }, 0, 100);
  assert.equal(stats.cacheReported, true);
  assert.equal(stats.cacheHitRate, 80);
  assert.equal(stats.cache.coverage, 'complete');

  // 第二步：未上报缓存（1000 输入），未知部分绝不能拉低已知命中率！
  stats = await collectStepStats(stats, {
    usage: Promise.resolve({
      inputTokens: 1000,
      outputTokens: 50,
      cachedInputTokens: 0,
      raw: { prompt_tokens: 1000, completion_tokens: 50 },
    }),
    totalUsage: Promise.resolve({ inputTokens: 1000, outputTokens: 50 }),
    providerMetadata: Promise.resolve(undefined),
  }, 0, 100);
  assert.equal(stats.cacheReported, true);
  assert.equal(stats.cache.coverage, 'partial');
  assert.equal(stats.cache.reportedInputTokens, 1000);
  assert.equal(stats.cache.unreportedInputTokens, 1000);
  assert.equal(stats.cacheHitRate, 80, '未知部分不得按未命中稀释命中率');

  // 独立测试：明确 0% 上报
  const zeroStats = await collectStepStats(emptyStats(), {
    usage: Promise.resolve({
      inputTokens: 500,
      outputTokens: 10,
      cachedInputTokens: 0,
      raw: { prompt_tokens: 500, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } },
    }),
    totalUsage: Promise.resolve({ inputTokens: 500, outputTokens: 10 }),
    providerMetadata: Promise.resolve(undefined),
  }, 0, 100);
  assert.equal(zeroStats.cacheReported, true);
  assert.equal(zeroStats.cacheHitRate, 0);
  assert.equal(zeroStats.cache.coverage, 'complete');
  assert.equal(zeroStats.cache.hitRate, 0);
});

test('上一轮命中 80%，新一轮正在执行尚未上报时仍保留历史数据', () => {
  const round1 = new ExternalMeter();
  round1.metric({
    type: 'usage',
    requestId: 'r1',
    source: 'relay',
    inputTokens: 1000,
    uncachedInputTokens: 200,
    cacheReadInputTokens: 800,
    outputTokens: 100,
    cacheReported: true,
    final: true,
  });
  const afterRound1 = round1.snapshot(emptyStats(), 'group/qwenwork', true);
  assert.equal(afterRound1.cacheReported, true);
  assert.equal(afterRound1.cacheHitRate, 80);
  assert.equal(afterRound1.cache.coverage, 'complete');

  // 第二轮刚启动，尚未收到任何模型 usage
  const round2 = new ExternalMeter();
  round2.begin('继续', afterRound1.lastContextTokens);
  const round2Pending = round2.snapshot(afterRound1, 'group/qwenwork', false);
  assert.equal(round2Pending.cacheReported, true, '新一轮开始不得重置缓存状态为未知');
  assert.equal(round2Pending.cacheHitRate, 80, '上一轮 80% 命中率必须保留');
  assert.equal(round2Pending.cache.coverage, 'complete');
  assert.equal(round2Pending.lastTurnTelemetry.tokens.cache.reportedRequests, 0);

  // 若第二轮收到一条缺失缓存字段的请求，变为 partial 但仍保持已知命中率 80%
  round2.metric({
    type: 'usage',
    requestId: 'r2',
    source: 'relay',
    inputTokens: 500,
    uncachedInputTokens: 500,
    outputTokens: 20,
    cacheReported: false,
    final: true,
  });
  const round2Partial = round2.snapshot(afterRound1, 'group/qwenwork', true);
  assert.equal(round2Partial.cache.coverage, 'partial');
  assert.equal(round2Partial.cache.reportedInputTokens, 1000);
  assert.equal(round2Partial.cache.unreportedInputTokens, 500);
  assert.equal(round2Partial.cacheHitRate, 80);
});

test('多次请求、重复流式帧、最终 result 校准与 Relay 双轨均不重复计数', () => {
  const aggregator = new TurnUsageAggregator();
  // 同一请求重复上报两次（例如流式多块 + 结束帧），只算一次
  aggregator.recordRequest({
    requestId: 'msg-1',
    source: 'claude-code',
    inputTokens: 1000,
    uncachedInputTokens: 300,
    cacheReadInputTokens: 700,
    outputTokens: 10,
    cacheReported: true,
  });
  aggregator.recordRequest({
    requestId: 'msg-1',
    source: 'claude-code',
    inputTokens: 1000,
    uncachedInputTokens: 300,
    cacheReadInputTokens: 700,
    outputTokens: 50,
    cacheReported: true,
    final: true,
  });
  aggregator.recordRequest({
    requestId: 'msg-2',
    source: 'claude-code',
    inputTokens: 500,
    uncachedInputTokens: 500,
    outputTokens: 30,
    cacheReported: false,
    final: true,
  });
  const live = aggregator.summarize();
  assert.equal(live.inputTokens, 1500);
  assert.equal(live.outputTokens, 80);
  assert.equal(live.cache.coverage, 'partial');
  assert.equal(live.cache.hitRate, 70);

  // result 终态校准：替换总输入输出但不再次加总，且保留已确认的 partial 覆盖状态
  aggregator.setAuthoritative({
    inputTokens: 1500,
    outputTokens: 80,
    cachedInputTokens: 700,
    cacheReported: true,
    authoritative: true,
  });
  const settled = aggregator.summarize();
  assert.equal(settled.inputTokens, 1500);
  assert.equal(settled.outputTokens, 80);
  assert.equal(settled.cache.coverage, 'partial');
  assert.equal(settled.cache.hitRate, 70);

  // 若存在 Relay 观测，Relay 优先且绝不与 adapter/result 相加
  aggregator.recordRequest({
    requestId: 'relay:1',
    source: 'relay',
    inputTokens: 1565,
    uncachedInputTokens: 29,
    cacheReadInputTokens: 1536,
    outputTokens: 16,
    cacheReported: true,
    final: true,
  });
  const relayWon = aggregator.summarize();
  assert.equal(relayWon.inputTokens, 1565);
  assert.equal(relayWon.cacheReadTokens, 1536);
  assert.equal(relayWon.cache.source, 'relay');
  assert.equal(relayWon.cache.hitRate, 98);
});

test('协议桥接保留真实 0% 与 cache_write，缺失字段不伪造 0', async () => {
  // 真实 0% + cache_write
  const zeroMsg = chatCompletionToAnthropic({
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 10,
      prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 20 },
    },
  }, 'group/qwenwork');
  assert.deepEqual(zeroMsg.usage, {
    input_tokens: 80,
    output_tokens: 10,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 20,
  });

  // 缺失缓存字段：SSE 的 message_start 与 message_delta 均不得伪造 cache_*_input_tokens: 0
  const response = new Response(
    'data: ' + JSON.stringify({
      choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 62, completion_tokens: 3 },
    }) + '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
  const frames = await Array.fromAsync(
    anthropicSseFromChatResponse(response, 'group/qwenwork', new AbortController().signal, 10_000),
  );
  const start = JSON.parse(frames.find(frame => frame.includes('event: message_start')).split('data: ')[1]);
  const delta = JSON.parse(frames.find(frame => frame.includes('event: message_delta')).split('data: ')[1]);
  assert.equal('cache_read_input_tokens' in start.message.usage, false);
  assert.equal('cache_creation_input_tokens' in start.message.usage, false);
  assert.equal('cache_read_input_tokens' in delta.usage, false);
  assert.equal('cache_creation_input_tokens' in delta.usage, false);
});

test('ModelStreamTelemetry 跨 Anthropic message_start 与 message_delta 合并缓存字段', () => {
  const events = [];
  const observer = new ModelStreamTelemetry('req-anthropic', 'anthropic-messages', event => events.push(event));
  observer.feed(Buffer.from(
    'data: ' + JSON.stringify({
      type: 'message_start',
      message: {
        id: 'm1',
        usage: { input_tokens: 100, cache_read_input_tokens: 800, cache_creation_input_tokens: 100, output_tokens: 1 },
      },
    }) + '\n\n' +
    'data: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } }) + '\n\n' +
    'data: ' + JSON.stringify({ type: 'message_delta', usage: { output_tokens: 25 } }) + '\n\n' +
    'data: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n',
  ));
  observer.end('complete');
  const usageEvent = events.find(event => event.type === 'usage');
  assert.ok(usageEvent);
  assert.equal(usageEvent.inputTokens, 1000);
  assert.equal(usageEvent.uncachedInputTokens, 100);
  assert.equal(usageEvent.cacheReadInputTokens, 800);
  assert.equal(usageEvent.cacheCreationInputTokens, 100);
  assert.equal(usageEvent.outputTokens, 25);
  assert.equal(usageEvent.cacheReported, true);
  assert.equal(usageEvent.cacheCreationReported, true);
});

test('ClaudeCodeAdapter 实时累计每次模型请求并用 result 权威校准', async () => {
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield {
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: { id: 'm1', usage: { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 1 } },
      },
    };
    yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'A' } } };
    yield { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 12 } } };
    yield {
      type: 'assistant',
      message: { id: 'm1', content: [], usage: { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 12 } },
    };
    yield {
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: { id: 'm2', usage: { input_tokens: 100, cache_read_input_tokens: 900, output_tokens: 1 } },
      },
    };
    yield { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 8 } } };
    yield {
      type: 'result',
      subtype: 'success',
      modelUsage: { primary: { contextWindow: 200_000 } },
      usage: { input_tokens: 300, cache_read_input_tokens: 1700, cache_creation_input_tokens: 50, output_tokens: 20 },
    };
  });

  const meter = new ExternalMeter();
  const snapshots = [];
  await adapter.run(
    {
      executablePath: process.execPath,
      signal: new AbortController().signal,
      input: { content: '测试实时累计' },
      cwd: process.cwd(),
    },
    {
      bind: () => {},
      emit: () => {},
      approve: () => false,
      usage: report => {
        meter.report(report);
        snapshots.push(meter.snapshot(emptyStats(), 'claude-sonnet', false));
      },
    },
  );
  // 第一条请求到达后就能实时看到 80%
  assert.equal(snapshots[0].cacheHitRate, 80);
  // 第二条请求后实时累计为 1700 / 2000 = 85%
  assert.equal(snapshots.at(-2).cacheHitRate, 85);
  assert.equal(snapshots.at(-2).inputTokens, 2000);
  // result 校准替换（不再次加总）：1700 / (300 + 1700 + 50) = 1700 / 2050 ≈ 83%
  const finalStats = meter.snapshot(emptyStats(), 'claude-sonnet', true);
  assert.equal(finalStats.inputTokens, 2050);
  assert.equal(finalStats.cachedInputTokens, 1700);
  assert.equal(finalStats.cacheCreationInputTokens, 50);
  assert.equal(finalStats.outputTokens, 20);
  assert.equal(finalStats.cacheHitRate, 83);
  assert.equal(finalStats.cache.coverage, 'complete');
});

test('SQLite 持久化重新打开与引擎切换均保留完整缓存明细且不串线', () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-cache-persist-')));
  try {
    let store = new Store(home);
    const session = store.createSession({ workspaceId: 'personal', title: '缓存持久化' });
    const meter = new ExternalMeter();
    meter.metric({
      type: 'usage',
      requestId: 'r1',
      source: 'relay',
      inputTokens: 1000,
      uncachedInputTokens: 200,
      cacheReadInputTokens: 700,
      cacheCreationInputTokens: 100,
      outputTokens: 30,
      cacheReported: true,
      cacheCreationReported: true,
      final: true,
    });
    const stats = meter.snapshot(session.stats, 'group/qwenwork', true);
    const switched = switchStats(stats, 'claude-code', 'codex');
    assert.equal(switched.cacheHitRate, 70);
    assert.equal(switched.cache.coverage, 'complete');
    assert.equal(switched.lastContextTokens, 0, '引擎切换后重置当前窗口占用');
    store.updateSessionStats(session.id, switched);
    store.close();

    // 重新打开数据库模拟客户端重启
    store = new Store(home);
    const reloaded = store.session(session.id);
    assert.equal(reloaded.stats.cacheReported, true);
    assert.equal(reloaded.stats.cacheHitRate, 70);
    assert.equal(reloaded.stats.cacheCreationInputTokens, 100);
    assert.deepEqual(reloaded.stats.cache, switched.cache);
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('P1-1: 终态缺失缓存字段保留已确认实时数据并标注覆盖范围；终态明确权威值不被 Math.max 覆盖', () => {
  // 场景 A1：实时 800/1000（80%），终态只报输入输出 { inputTokens: 1000, outputTokens: 50 }
  const aggMissingSameInput = new TurnUsageAggregator();
  aggMissingSameInput.recordRequest({
    requestId: 'm1',
    source: 'claude-code',
    inputTokens: 1000,
    uncachedInputTokens: 200,
    cacheReadInputTokens: 800,
    outputTokens: 20,
    cacheReported: true,
    final: true,
  });
  aggMissingSameInput.setAuthoritative({
    inputTokens: 1000,
    outputTokens: 50,
    authoritative: true,
  });
  const settledA1 = aggMissingSameInput.summarize();
  assert.equal(settledA1.inputTokens, 1000);
  assert.equal(settledA1.outputTokens, 50);
  assert.equal(settledA1.cacheReadTokens, 800, '终态缺缓存字段不得把已知 800 归零');
  assert.equal(settledA1.cache.coverage, 'complete');
  assert.equal(settledA1.cache.hitRate, 80);

  // 场景 A2：实时 800/1000（80%），终态总输入扩到 1500 且缺缓存字段 -> 保留 800 并标 partial
  const aggMissingLargerInput = new TurnUsageAggregator();
  aggMissingLargerInput.recordRequest({
    requestId: 'm1',
    source: 'claude-code',
    inputTokens: 1000,
    uncachedInputTokens: 200,
    cacheReadInputTokens: 800,
    outputTokens: 20,
    cacheReported: true,
    final: true,
  });
  aggMissingLargerInput.setAuthoritative({
    inputTokens: 1500,
    outputTokens: 50,
    authoritative: true,
  });
  const settledA2 = aggMissingLargerInput.summarize();
  assert.equal(settledA2.inputTokens, 1500);
  assert.equal(settledA2.cacheReadTokens, 800);
  assert.equal(settledA2.cache.reportedInputTokens, 1000);
  assert.equal(settledA2.cache.unreportedInputTokens, 500);
  assert.equal(settledA2.cache.coverage, 'partial');
  assert.equal(settledA2.cache.hitRate, 80);

  // 场景 B1：实时部分上报（请求1: 800/1000，请求2: 500 未报），终态权威值为 600 -> 必须取 600 而非 Math.max(800, 600)
  const aggAuthLowerPartial = new TurnUsageAggregator();
  aggAuthLowerPartial.recordRequest({
    requestId: 'm1',
    source: 'claude-code',
    inputTokens: 1000,
    uncachedInputTokens: 200,
    cacheReadInputTokens: 800,
    cacheCreationInputTokens: 150,
    cacheCreationReported: true,
    outputTokens: 30,
    cacheReported: true,
    final: true,
  });
  aggAuthLowerPartial.recordRequest({
    requestId: 'm2',
    source: 'claude-code',
    inputTokens: 500,
    uncachedInputTokens: 500,
    outputTokens: 50,
    cacheReported: false,
    final: true,
  });
  aggAuthLowerPartial.setAuthoritative({
    inputTokens: 1500,
    outputTokens: 80,
    cachedInputTokens: 600,
    cacheCreationInputTokens: 100,
    cacheReported: true,
    cacheCreationReported: true,
    authoritative: true,
  });
  const settledB1 = aggAuthLowerPartial.summarize();
  assert.equal(settledB1.cacheReadTokens, 600, '权威缓存读取值 600 绝不能被旧值 800 覆盖');
  assert.equal(settledB1.cacheCreationTokens, 100, '权威缓存创建值 100 绝不能被旧值 150 覆盖');
  assert.equal(settledB1.cache.reportedInputTokens, 1000);
  assert.equal(settledB1.cache.unreportedInputTokens, 500);
  assert.equal(settledB1.cache.coverage, 'partial');
  assert.equal(settledB1.cache.hitRate, 60);

  // 场景 B2：实时完整上报 800/1000，终态权威值为 600/1000 -> 必须取权威 600（60%）
  const aggAuthLowerComplete = new TurnUsageAggregator();
  aggAuthLowerComplete.recordRequest({
    requestId: 'm1',
    source: 'claude-code',
    inputTokens: 1000,
    uncachedInputTokens: 200,
    cacheReadInputTokens: 800,
    outputTokens: 20,
    cacheReported: true,
    final: true,
  });
  aggAuthLowerComplete.setAuthoritative({
    inputTokens: 1000,
    outputTokens: 20,
    cachedInputTokens: 600,
    cacheReported: true,
    authoritative: true,
  });
  const settledB2 = aggAuthLowerComplete.summarize();
  assert.equal(settledB2.cacheReadTokens, 600);
  assert.equal(settledB2.cache.coverage, 'complete');
  assert.equal(settledB2.cache.hitRate, 60);
});

test('P1-2: 仅上报缓存创建字段时不得伪装成明确 0% 读取命中率（全链路验证）', async () => {
  // 1. normalizeRawUsage：Anthropic / OpenAI Chat / Responses
  const anthropicCreationOnly = normalizeRawUsage({
    input_tokens: 400,
    cache_creation_input_tokens: 100,
    output_tokens: 20,
  }, 'anthropic-messages');
  assert.equal(anthropicCreationOnly.cacheReported, false);
  assert.equal(anthropicCreationOnly.cacheReadInputTokens, undefined);
  assert.equal(anthropicCreationOnly.cacheCreationReported, true);
  assert.equal(anthropicCreationOnly.cacheCreationInputTokens, 100);
  assert.equal(anthropicCreationOnly.inputTokens, 500);

  const chatCreationOnly = normalizeRawUsage({
    prompt_tokens: 500,
    completion_tokens: 20,
    prompt_tokens_details: { cache_write_tokens: 100 },
  }, 'openai-chat-completions');
  assert.equal(chatCreationOnly.cacheReported, false);
  assert.equal(chatCreationOnly.cacheReadInputTokens, undefined);
  assert.equal(chatCreationOnly.cacheCreationReported, true);
  assert.equal(chatCreationOnly.cacheCreationInputTokens, 100);
  assert.equal(chatCreationOnly.uncachedInputTokens, 400);

  const responsesCreationOnly = normalizeRawUsage({
    input_tokens: 500,
    output_tokens: 20,
    input_tokens_details: { cache_write_tokens: 100 },
  }, 'openai-responses');
  assert.equal(responsesCreationOnly.cacheReported, false);
  assert.equal(responsesCreationOnly.cacheReadInputTokens, undefined);
  assert.equal(responsesCreationOnly.cacheCreationReported, true);
  assert.equal(responsesCreationOnly.cacheCreationInputTokens, 100);

  // 2. normalizeAiSdkStepUsage：raw / providerMetadata / positive fallback
  const sdkRawCreationOnly = normalizeAiSdkStepUsage(
    {
      inputTokens: 500,
      outputTokens: 20,
      cachedInputTokens: 0,
      inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 100 },
      raw: { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cache_write_tokens: 100 } },
    },
    undefined,
    undefined,
  );
  assert.equal(sdkRawCreationOnly.cacheReported, false);
  assert.equal(sdkRawCreationOnly.cacheReadInputTokens, undefined);
  assert.equal(sdkRawCreationOnly.cacheCreationReported, true);
  assert.equal(sdkRawCreationOnly.cacheCreationInputTokens, 100);

  const sdkMetaCreationOnly = normalizeAiSdkStepUsage(
    { inputTokens: 500, outputTokens: 20, cachedInputTokens: 0 },
    undefined,
    { anthropic: { cacheCreationInputTokens: 100 } },
  );
  assert.equal(sdkMetaCreationOnly.cacheReported, false);
  assert.equal(sdkMetaCreationOnly.cacheReadInputTokens, undefined);
  assert.equal(sdkMetaCreationOnly.cacheCreationReported, true);
  assert.equal(sdkMetaCreationOnly.cacheCreationInputTokens, 100);

  const sdkFallbackCreationOnly = normalizeAiSdkStepUsage(
    { inputTokens: 500, outputTokens: 20, cachedInputTokens: 0, inputTokenDetails: { cacheWriteTokens: 100 } },
    undefined,
    undefined,
  );
  assert.equal(sdkFallbackCreationOnly.cacheReported, false);
  assert.equal(sdkFallbackCreationOnly.cacheReadInputTokens, undefined);
  assert.equal(sdkFallbackCreationOnly.cacheCreationReported, true);
  assert.equal(sdkFallbackCreationOnly.cacheCreationInputTokens, 100);

  // 3. collectStepStats
  const stepStats = await collectStepStats(emptyStats(), {
    usage: Promise.resolve({
      inputTokens: 500,
      outputTokens: 20,
      cachedInputTokens: 0,
      raw: { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cache_write_tokens: 100 } },
    }),
    totalUsage: Promise.resolve({ inputTokens: 500, outputTokens: 20 }),
    providerMetadata: Promise.resolve(undefined),
  }, 0, 100);
  assert.equal(stepStats.cacheReported, false);
  assert.equal(stepStats.cacheCreationInputTokens, 100);
  assert.equal(stepStats.cache.coverage, 'unknown');
  assert.equal(stepStats.cache.hitRate, null);
  assert.equal(stepStats.cache.cacheCreationReported, true);
  assert.equal(stepStats.cache.cacheCreationTokens, 100);

  // 4. anthropic-chat-bridge：只透传 cache_creation_input_tokens，不得伪造 cache_read_input_tokens: 0
  const bridged = chatCompletionToAnthropic({
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cache_write_tokens: 100 } },
  }, 'demo');
  assert.equal('cache_read_input_tokens' in bridged.usage, false);
  assert.equal(bridged.usage.cache_creation_input_tokens, 100);
  assert.equal(bridged.usage.input_tokens, 400);

  // 5. ModelStreamTelemetry + ExternalMeter
  const events = [];
  const observer = new ModelStreamTelemetry('req-create-only', 'anthropic-messages', event => events.push(event));
  observer.feed(Buffer.from(
    'data: ' + JSON.stringify({
      type: 'message_start',
      message: { id: 'm1', usage: { input_tokens: 400, cache_creation_input_tokens: 100, output_tokens: 1 } },
    }) + '\n\n' +
    'data: ' + JSON.stringify({ type: 'message_delta', usage: { output_tokens: 20 } }) + '\n\n' +
    'data: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n',
  ));
  observer.end('complete');
  const usageEvent = events.find(event => event.type === 'usage');
  assert.equal(usageEvent.cacheReported, false);
  assert.equal(usageEvent.cacheReadInputTokens, undefined);
  assert.equal(usageEvent.cacheCreationReported, true);
  assert.equal(usageEvent.cacheCreationInputTokens, 100);

  const meter = new ExternalMeter();
  meter.metric(usageEvent);
  const meterStats = meter.snapshot(emptyStats(), 'demo', true);
  assert.equal(meterStats.cacheReported, false);
  assert.equal(meterStats.cacheCreationInputTokens, 100);
  assert.equal(meterStats.cache.coverage, 'unknown');
  assert.equal(meterStats.cache.hitRate, null);
  assert.equal(meterStats.cache.cacheCreationReported, true);
  assert.equal(meterStats.cache.cacheCreationTokens, 100);

  // 6. ClaudeCodeAdapter：result 仅含 cache_creation_input_tokens 不得标记 cacheReported: true
  const claudeAdapter = new ClaudeCodeAdapter(async function* () {
    yield {
      type: 'result',
      subtype: 'success',
      modelUsage: { primary: { contextWindow: 200_000 } },
      usage: { input_tokens: 400, cache_creation_input_tokens: 100, output_tokens: 20 },
    };
  });
  const claudeMeter = new ExternalMeter();
  await claudeAdapter.run(
    {
      executablePath: process.execPath,
      signal: new AbortController().signal,
      input: { content: '测试仅创建' },
      cwd: process.cwd(),
    },
    {
      bind: () => {},
      emit: () => {},
      approve: () => false,
      usage: report => claudeMeter.report(report),
    },
  );
  const claudeStats = claudeMeter.snapshot(emptyStats(), 'claude-sonnet', true);
  assert.equal(claudeStats.cacheReported, false);
  assert.equal(claudeStats.cacheCreationInputTokens, 100);
  assert.equal(claudeStats.cache.coverage, 'unknown');
  assert.equal(claudeStats.cache.hitRate, null);
});
