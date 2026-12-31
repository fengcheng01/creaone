import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildOmpCacheBreakdown, diffOmpSessionStats, normalizeOmpCost, normalizeOmpMessageUsage,
  ompCacheHitRatePercent,
} from '../src/runtime/harnesses/omp-usage.ts';
import { ExternalMeter } from '../src/runtime/telemetry.ts';

test('OMP Usage：未命中输入与缓存读取不重复相加，缓存命中率保留一位小数', () => {
  const normalized = normalizeOmpMessageUsage({
    input: 1270,
    output: 320,
    cacheRead: 176128,
    cacheWrite: 0,
    totalTokens: 177718,
    reasoningTokens: 120,
    contextTokens: 178038,
    cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0, total: 0.006 },
  }, 'message-1', { contextWindow: 200000 });
  assert.equal(normalized.tokensMissing, false);
  assert.equal(normalized.uncachedInputTokens, 1270);
  assert.equal(normalized.cacheReadInputTokens, 176128);
  assert.equal(normalized.cacheCreationInputTokens, 0);
  assert.equal(normalized.inputTokens, 177398);
  assert.equal(normalized.outputTokens, 320);
  assert.equal(normalized.reasoningTokens, 120);
  assert.equal(normalized.contextTokens, 178038);
  assert.equal(normalized.cost?.total, 0.006);
  assert.equal(ompCacheHitRatePercent(normalized.requestUsage), 99.3);
  const breakdown = buildOmpCacheBreakdown(normalized.requestUsage);
  assert.equal(breakdown.source, 'omp');
  assert.equal(breakdown.coverage, 'complete');
  assert.equal(breakdown.totalInputTokens, 177398);
  assert.equal(breakdown.reportedInputTokens, 177398);
  assert.equal(breakdown.cacheReadTokens, 176128);
  assert.equal(breakdown.uncachedInputTokens, 1270);
  assert.equal(breakdown.hitRate, 99);
});

test('OMP Usage：真实 0 命中、未上报缓存与 tokensMissing 严格区分', () => {
  const realZero = normalizeOmpMessageUsage({
    input: 2000, output: 10, cacheRead: 0, cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }, 'zero');
  assert.equal(realZero.cacheReported, true);
  assert.equal(realZero.tokensMissing, false);
  assert.equal(realZero.inputTokens, 2000);
  assert.equal(realZero.cost?.total, 0);
  assert.equal(ompCacheHitRatePercent(realZero.requestUsage), 0);
  assert.equal(buildOmpCacheBreakdown(realZero.requestUsage).coverage, 'complete');

  const cacheMissing = normalizeOmpMessageUsage({
    input: 900, output: 40, cacheRead: 0, cacheWrite: 300, cacheReadMissing: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }, 'missing');
  assert.equal(cacheMissing.cacheReadMissing, true);
  assert.equal(cacheMissing.cacheReported, false);
  assert.equal(cacheMissing.cacheReadInputTokens, undefined);
  assert.equal(cacheMissing.cacheCreationInputTokens, 300);
  assert.equal(cacheMissing.inputTokens, 1200);
  assert.equal(ompCacheHitRatePercent(cacheMissing.requestUsage), null);
  const missingBreakdown = buildOmpCacheBreakdown(cacheMissing.requestUsage);
  assert.equal(missingBreakdown.coverage, 'unknown');
  assert.equal(missingBreakdown.reportedRequests, 0);
  assert.equal(missingBreakdown.unreportedRequests, 1);
  assert.equal(missingBreakdown.cacheCreationTokens, 300);

  const tokensMissing = normalizeOmpMessageUsage({
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    tokensMissing: true, cacheReadMissing: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }, 'unknown');
  assert.equal(tokensMissing.tokensMissing, true);
  assert.equal(tokensMissing.cost, undefined);
  assert.equal(tokensMissing.inputTokens, undefined);
  assert.equal(tokensMissing.requestUsage.inputTokens, undefined);
  assert.equal(tokensMissing.requestUsage.cost, undefined);
  assert.equal(ompCacheHitRatePercent(tokensMissing.requestUsage), null);
  assert.equal(normalizeOmpCost({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, total: 4 })?.total, 4);
});

test('OMP Usage：get_session_stats 校准只并入差值，会话变化/回退不误作增量', () => {
  const first = diffOmpSessionStats(undefined, {
    sessionId: 's1', tokens: { input: 100, output: 20, cacheRead: 900, cacheWrite: 50, reasoning: 10 },
    cost: 0.1, tokensMissingCalls: 1,
  });
  assert.equal(first.comparable, false);
  assert.equal(first.inputTokens, 1050);
  assert.equal(first.uncachedInputTokens, 100);
  assert.equal(first.cacheReadInputTokens, 900);

  const next = diffOmpSessionStats({
    sessionId: 's1', tokens: { input: 100, output: 20, cacheRead: 900, cacheWrite: 50, reasoning: 10 },
    cost: 0.1, tokensMissingCalls: 1,
  }, {
    sessionId: 's1', tokens: { input: 100, output: 20, cacheRead: 900, cacheWrite: 50, reasoning: 10 },
    cost: 0.1, tokensMissingCalls: 1,
  });
  assert.equal(next.comparable, true);
  assert.equal(next.inputTokens, 0);
  assert.equal(next.tokensMissingCalls, 0);

  const reset = diffOmpSessionStats({ sessionId: 's1', tokens: { input: 500, output: 50 } }, {
    sessionId: 's1', tokens: { input: 100, output: 10 },
  });
  assert.equal(reset.comparable, false);
  assert.equal(reset.inputTokens, 100);

  const reasoningRegressed = diffOmpSessionStats(
    { sessionId: 's1', tokens: { input: 100, output: 20, reasoning: 50 }, cost: 0.1 },
    { sessionId: 's1', tokens: { input: 100, output: 20, reasoning: 10 }, cost: 0.1 },
  );
  assert.equal(reasoningRegressed.comparable, false);
  assert.equal(reasoningRegressed.reasoningTokens, 10);
  assert.equal(reasoningRegressed.cost, 0.1);
});

test('OMP Usage：非共享模型原生请求经 ExternalMeter 正确统计缓存命中', () => {
  const normalized = normalizeOmpMessageUsage({
    input: 1270,
    output: 320,
    cacheRead: 176128,
    cacheWrite: 0,
    totalTokens: 177718,
    contextTokens: 178038,
    cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0, total: 0.006 },
  }, 'omp-native-1', { contextWindow: 200000 });
  const meter = new ExternalMeter();
  meter.begin('hi', 0);
  meter.metric({ type: 'start', requestId: 'omp-native-1', source: 'adapter' });
  meter.metric({
    type: 'usage', requestId: 'omp-native-1', source: normalized.requestUsage.source,
    inputTokens: normalized.inputTokens, uncachedInputTokens: normalized.uncachedInputTokens,
    outputTokens: normalized.outputTokens, cacheReadInputTokens: normalized.cacheReadInputTokens,
    cacheCreationInputTokens: normalized.cacheCreationInputTokens,
    cacheReported: normalized.cacheReported, cacheCreationReported: normalized.cacheCreationReported,
    contextTokens: normalized.contextTokens, contextWindow: 200000, final: true,
  });
  meter.metric({ type: 'finish', requestId: 'omp-native-1', outcome: 'complete' });
  const stats = meter.snapshot({
    rounds: 0, steps: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0,
    lastContextTokens: 0, contextWindow: 0, tokensPerSec: 0, cacheHitRate: 0,
  }, 'native/model-a', true);
  assert.equal(stats.inputTokens, 177398);
  assert.equal(stats.outputTokens, 320);
  assert.equal(stats.cachedInputTokens, 176128);
  assert.equal(stats.cacheReported, true);
  assert.equal(stats.cacheHitRate, 99);
  assert.equal(stats.cache.source, 'omp');
  assert.equal(stats.cache.coverage, 'complete');
  assert.equal(stats.lastTurnTelemetry.modelRequests, 1);
});
