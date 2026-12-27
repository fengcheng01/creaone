import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectStepStats,
  ExternalMeter,
  ModelRequestMeter,
  switchStats,
  throughputStats,
  tokenRate,
  turnAverageStats,
  TurnPerformanceMeter,
} from '../src/runtime/telemetry.ts';

test('模型 TPS 与整轮平均分离：42 秒请求、首字 39 秒、261 Token', () => {
  const request = new ModelRequestMeter('request-1', 'provider', 0);
  request.output(39_000, 3);
  request.output(42_000, 4);
  request.usage(261);
  request.finish('complete');
  const model = request.snapshot(42_000);
  assert.equal(model.tokensPerSec, 87);
  assert.equal(model.ttftMs, 39_000);
  assert.equal(model.decodeMs, 3_000);
  assert.equal(model.outputTokens, 261);
  assert.equal(model.estimated, false);

  const average = turnAverageStats(261, 42_000);
  assert.equal(average.tokensPerSec, 6.2);
  assert.notEqual(model.tokensPerSec, average.tokensPerSec);
});

test('多次请求按总输出除以总解码时长，不直接平均各次 TPS', () => {
  const meter = new TurnPerformanceMeter();
  meter.accept({ type: 'start', requestId: 'a', source: 'relay', at: 0 });
  meter.accept({ type: 'output', requestId: 'a', at: 1_000, tokens: 10 });
  meter.accept({ type: 'output', requestId: 'a', at: 3_000, tokens: 10 });
  meter.accept({ type: 'usage', requestId: 'a', outputTokens: 100 });
  meter.accept({ type: 'finish', requestId: 'a', outcome: 'complete' });

  meter.accept({ type: 'start', requestId: 'b', source: 'relay', at: 4_000 });
  meter.accept({ type: 'output', requestId: 'b', at: 5_000, tokens: 10 });
  meter.accept({ type: 'output', requestId: 'b', at: 15_000, tokens: 10 });
  meter.accept({ type: 'usage', requestId: 'b', outputTokens: 200 });
  meter.accept({ type: 'finish', requestId: 'b', outcome: 'complete' });

  const result = meter.snapshot(15_000);
  assert.equal(result.outputTokens, 300);
  assert.equal(result.decodeMs, 12_000);
  assert.equal(result.tokensPerSec, 25);
  assert.notEqual(result.tokensPerSec, (50 + 20) / 2);
  assert.equal(result.requestCount, 2);
  assert.equal(result.estimated, false);
});

test('流式无 usage 使用 3 秒有界窗口估算，最终 usage 校正且不重复累计思考', () => {
  const meter = new ModelRequestMeter('stream', 'provider', 0);
  meter.output(1_000, 40);
  meter.output(2_000, 40);
  assert.equal(meter.snapshot(2_000).tokensPerSec, 80);
  meter.output(4_001, 1);
  const rolling = meter.snapshot(4_001);
  assert.equal(rolling.estimated, true);
  assert.ok(rolling.tokensPerSec > 19 && rolling.tokensPerSec < 22);

  // 同一段内容既含思考又含正文，但上游 output_tokens 已包含两者，只采用该精确值一次。
  meter.usage(17);
  meter.finish('complete');
  const corrected = meter.snapshot(4_001);
  assert.equal(corrected.outputTokens, 17);
  assert.equal(corrected.estimated, false);
  assert.equal(corrected.tokensPerSec, tokenRate(17, 3_001));
});

test('估算窗口最多保留 256 个样本，不无限保存每个 delta', () => {
  const meter = new ModelRequestMeter('bounded', 'provider', 0);
  for (let index = 0; index < 300; index++) meter.output(1_000 + index, 1);
  const snapshot = meter.snapshot(1_299);
  assert.equal(snapshot.tokensPerSec, tokenRate(256, 255));
});

test('空输出不产生首 Token；取消保留估算但 TTFT 仍来自首个有效增量', () => {
  const meter = new ModelRequestMeter('cancel', 'provider', 0);
  meter.output(400, 0);
  assert.equal(meter.snapshot(400).ttftMs, undefined);
  meter.output(1_200, 4);
  meter.output(2_200, 4);
  meter.finish('cancelled');
  const result = meter.snapshot(2_200);
  assert.equal(result.ttftMs, 1_200);
  assert.equal(result.estimated, true);
  assert.equal(result.outcome, 'cancelled');
  assert.equal(result.tokensPerSec, 8);
  meter.usage(20);
  assert.equal(meter.snapshot(2_200).tokensPerSec, 20);
});

test('输入、缓存和工具返回不进入输出；collectStepStats 保留独立吞吐统计', async () => {
  const base = {
    rounds: 0, steps: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0,
    lastContextTokens: 0, contextWindow: 0, tokensPerSec: 5, cacheHitRate: 0,
  };
  const throughput = throughputStats(
    { tokensPerSec: 87, ttftMs: 39_000, outputTokens: 261, decodeMs: 3_000, requestCount: 1,
      estimated: false, source: 'provider', phase: 'complete' },
    turnAverageStats(261, 42_000),
  );
  const result = {
    usage: Promise.resolve({ inputTokens: 900, outputTokens: 261, cachedInputTokens: 700 }),
    totalUsage: Promise.resolve({ inputTokens: 900, outputTokens: 261, cachedInputTokens: 700 }),
    providerMetadata: Promise.resolve(undefined),
  };
  const stats = await collectStepStats({ ...base }, result, 99_999, 1_000, throughput);
  assert.equal(stats.outputTokens, 261);
  assert.equal(stats.inputTokens, 900);
  assert.equal(stats.cachedInputTokens, 700);
  assert.equal(stats.throughput.model.tokensPerSec, 87);
  assert.equal(stats.tokensPerSec, 5);
});

test('ExternalMeter 整轮平均包含工具等待，模型请求速度不包含', () => {
  const originalNow = Date.now;
  let now = 1_000;
  Date.now = () => now;
  try {
    const meter = new ExternalMeter();
    meter.begin('测试', 0);
    meter.metric({ type: 'start', requestId: 'r', source: 'adapter', at: performance.now() });
    meter.append('中文代码🙂'.repeat(20));
    meter.phase('tool');
    now += 300_000;
    meter.phase('complete');
    const stats = meter.snapshot({
      rounds: 0, steps: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0,
      lastContextTokens: 0, contextWindow: 0, tokensPerSec: 0, cacheHitRate: 0,
    }, 'model', true);
    assert.ok(stats.tokensPerSec < 1);
    assert.equal(stats.throughput.model.tokensPerSec, undefined);
    assert.equal(stats.throughput.turnAverage.estimated, true);
  } finally {
    Date.now = originalNow;
  }
});

test('ExternalMeter 将排队、模型名额、工具、验证和审批等待写入同一轮诊断', () => {
  const meter = new ExternalMeter({ queueWaitMs: 400, taskTier: 'light' });
  meter.markSetup();
  meter.providerWait(35);
  meter.approvalWait(80);
  meter.metric({ type: 'start', requestId: 'r', source: 'adapter', at: performance.now() });
  meter.tool('c1');
  meter.toolDone('c1', 120, false, true);
  meter.markOutput();
  const stats = meter.snapshot({
    rounds: 0, steps: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0,
    lastContextTokens: 0, contextWindow: 0, tokensPerSec: 0, cacheHitRate: 0,
  }, 'model', true);
  const telemetry = stats.lastTurnTelemetry;
  assert.equal(telemetry.taskTier, 'light');
  assert.equal(telemetry.queueWaitMs, 400);
  assert.equal(telemetry.providerWaitMs, 35);
  assert.equal(telemetry.approvalWaitMs, 80);
  assert.equal(telemetry.modelRequests, 1);
  assert.equal(telemetry.modelRequestsReported, true);
  assert.equal(telemetry.toolCalls, 1);
  assert.equal(telemetry.toolFailures, 1);
  assert.equal(telemetry.toolDurationMs, 0);
  assert.equal(telemetry.validationMs, 120);
  assert.ok(telemetry.firstTokenLatencyMs >= 400);
});

test('ExternalMeter 的准备时间不重复计入模型名额等待，并如实标记未报告的模型请求', async () => {
  const startedAt = performance.now();
  const meter = new ExternalMeter({ startedAt, taskTier: 'light' });
  await new Promise(resolve => setTimeout(resolve, 30));
  meter.providerWait(20);
  meter.markSetup();
  const stats = meter.snapshot({
    rounds: 0, steps: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0,
    lastContextTokens: 0, contextWindow: 0, tokensPerSec: 0, cacheHitRate: 0,
  }, 'model', false);
  const telemetry = stats.lastTurnTelemetry;
  assert.ok(telemetry.setupMs + telemetry.providerWaitMs <= telemetry.totalElapsedMs + 2,
    `准备与名额等待应互斥：${telemetry.setupMs}+${telemetry.providerWaitMs} > ${telemetry.totalElapsedMs}`);
  assert.equal(telemetry.modelRequests, 0);
  assert.equal(telemetry.modelRequestsReported, false);
});

test('切换引擎时不把旧引擎的模型 TPS/TTFT 显示到新上下文，切回后可恢复', () => {
  const base = {
    rounds: 1, steps: 1, inputTokens: 10, outputTokens: 20, cachedInputTokens: 0, totalTokens: 30,
    lastContextTokens: 30, contextWindow: 128_000, tokensPerSec: 4, cacheHitRate: 0,
  };
  const throughput = throughputStats(
    { tokensPerSec: 87, ttftMs: 3_200, outputTokens: 261, decodeMs: 3_000, estimated: false,
      source: 'provider', phase: 'complete' },
    turnAverageStats(261, 42_000),
  );
  const switched = switchStats({ ...base, throughput }, 'codex', 'claude-code');
  assert.equal(switched.throughput, undefined);
  assert.equal(switched.otherContexts.codex.throughput.model.tokensPerSec, 87);
  const restored = switchStats(switched, 'claude-code', 'codex');
  assert.equal(restored.throughput.model.tokensPerSec, 87);
  assert.equal(restored.throughput.model.ttftMs, 3_200);
});

test('单个有效增量在等待 250ms 后也可产生有界估算，不会一直退回整轮平均', () => {
  const meter = new ModelRequestMeter('one-sample', 'provider', 0);
  meter.output(1_000, 10);
  assert.equal(meter.snapshot(1_100).tokensPerSec, undefined);
  assert.equal(meter.snapshot(1_250).tokensPerSec, tokenRate(10, 250));
  assert.equal(meter.snapshot(4_100).tokensPerSec, undefined, '超出滚动窗口后不能继续显示陈旧速度');
});

test('新请求只有首个增量时不借用上一请求的精确模型 TPS', () => {
  const meter = new TurnPerformanceMeter();
  meter.accept({ type: 'start', requestId: 'old', source: 'relay', at: 0 });
  meter.accept({ type: 'output', requestId: 'old', at: 1_000, tokens: 10 });
  meter.accept({ type: 'output', requestId: 'old', at: 2_000, tokens: 10 });
  meter.accept({ type: 'usage', requestId: 'old', outputTokens: 100 });
  meter.accept({ type: 'finish', requestId: 'old', outcome: 'complete' });
  meter.accept({ type: 'start', requestId: 'new', source: 'relay', at: 3_000 });
  meter.accept({ type: 'output', requestId: 'new', at: 3_100, tokens: 4 });
  const snapshot = meter.snapshot(3_200);
  assert.equal(snapshot.tokensPerSec, undefined);
  assert.equal(snapshot.phase, 'decoding');
});
