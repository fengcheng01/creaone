import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { describeCacheTelemetry, describeStreamRate, resolveSessionRateTelemetry } from "../src/utils/telemetry.ts";
import {
  clearLocalStreamRate,
  getSessionTelemetry,
  markSessionTurnWaiting,
  setSessionTelemetry
} from "../src/stores/streamRate.ts";

const exact = {
  phase: "complete",
  model: {
    tokensPerSec: 87,
    ttftMs: 3_200,
    outputTokens: 261,
    decodeMs: 3_000,
    requestCount: 1,
    estimated: false,
    source: "provider",
    phase: "complete"
  },
  turnAverage: {
    tokensPerSec: 6.2,
    outputTokens: 261,
    elapsedMs: 42_000,
    estimated: false
  }
};

test("默认单行显示模型 TPS 与 TTFT，详情单独标明本轮平均和数据来源", () => {
  const shown = describeStreamRate({ throughput: exact, isStreaming: false });
  assert.equal(shown.compact, "87 tok/s · 首字 3.2s");
  assert.match(shown.detail, /本轮平均：6\.2 tok\/s/u);
  assert.match(shown.detail, /261 输出 Token/u);
  assert.match(shown.detail, /CreaOne 内置模型 · 上游用量/u);
  assert.equal(shown.compact.includes("6.2"), false);
});

test("无请求级数据时显示本轮估算或整轮平均，不伪造模型 TPS 与 0", () => {
  const estimated = describeStreamRate({
    throughput: { phase: "decoding", turnAverage: { tokensPerSec: 24.5, estimated: true } },
    isStreaming: true
  });
  assert.equal(estimated.compact, "本轮≈24.5 tok/s");
  assert.match(estimated.detail, /模型速度：—/u);
  const average = describeStreamRate({
    throughput: { turnAverage: { tokensPerSec: 24.5, estimated: false } },
    isStreaming: false
  });
  assert.equal(average.compact, "本轮平均 24.5 tok/s");
  assert.equal(describeStreamRate({ isStreaming: false }).compact, "—");
  const estimatedModel = describeStreamRate({
    throughput: {
      phase: "decoding",
      model: { tokensPerSec: 24.5, estimated: true, source: "relay", phase: "decoding" }
    },
    isStreaming: true
  });
  assert.equal(estimatedModel.compact, "≈24.5 tok/s");
  assert.match(estimatedModel.detail, /CreaOne 模型 Relay · 流式估算/u);
});

test("等待首 Token、工具执行、停止状态如实呈现", () => {
  assert.equal(describeStreamRate({
    throughput: { phase: "waiting", model: { phase: "waiting" } },
    isStreaming: true
  }).compact, "等待首字…");
  assert.equal(describeStreamRate({
    throughput: { phase: "tool", model: { tokensPerSec: 87, phase: "tool" } },
    isStreaming: true
  }).compact, "工具执行中");
  assert.equal(describeStreamRate({
    throughput: exact,
    isStreaming: true,
    isStopping: true
  }).compact, "正在停止…");
});

test("新一轮实时数据未到达时显示等待首字，不回退到上一轮速度或污染详情", () => {
  const fallback = { tokensPerSec: 198, rateEstimated: false, throughput: exact, totalTokens: 12_000 };
  const waiting = resolveSessionRateTelemetry({ isStreaming: true, fallback });
  const waitingShown = describeStreamRate({ ...waiting, isStreaming: true });
  assert.equal(waitingShown.compact, "等待首字…");
  assert.doesNotMatch(waitingShown.detail, /198|87|6\.2/u);
  assert.equal(fallback.totalTokens, 12_000);

  const current = resolveSessionRateTelemetry({
    isStreaming: true,
    live: { throughput: { phase: "decoding", model: { tokensPerSec: 131, estimated: true, phase: "decoding", source: "mixed" } } },
    fallback
  });
  assert.equal(describeStreamRate({ ...current, isStreaming: true }).compact, "≈131 tok/s");

  const measured = resolveSessionRateTelemetry({
    isStreaming: true,
    live: { throughput: exact, stats: { tokensPerSec: 198, rateEstimated: false } },
    fallback
  });
  assert.equal(measured.serverTokensPerSec, 0);
  assert.match(describeStreamRate({ ...measured, isStreaming: true }).compact, /^87 tok\/s/u);

  const completed = resolveSessionRateTelemetry({ isStreaming: false, fallback });
  assert.equal(describeStreamRate({ ...completed, isStreaming: false }).compact, "87 tok/s · 首字 3.2s");
});

test("新一轮等待态保留累计统计，并允许紧随其后的实时指标立即发布", () => {
  clearLocalStreamRate();
  const originalNow = Date.now;
  Date.now = () => 20_000;
  try {
    const cumulative = { totalTokens: 12_000, tokensPerSec: 198, rounds: 2, steps: 7 };
    setSessionTelemetry("turn-wait", exact, { stats: cumulative, force: true });
    markSessionTurnWaiting("turn-wait");
    assert.deepEqual(getSessionTelemetry("turn-wait").throughput, { phase: "waiting" });
    assert.equal(getSessionTelemetry("turn-wait").stats, cumulative);
    setSessionTelemetry("turn-wait", {
      phase: "decoding",
      model: { tokensPerSec: 131, estimated: true, phase: "decoding", source: "mixed" }
    });
    assert.equal(getSessionTelemetry("turn-wait").throughput.model.tokensPerSec, 131);
    assert.equal(getSessionTelemetry("turn-wait").stats.totalTokens, 12_000);
  } finally {
    Date.now = originalNow;
    clearLocalStreamRate();
  }
});

test("等待新轮与仅有速度事件时保留会话80%但不冒充本轮缓存用量", () => {
  clearLocalStreamRate();
  try {
    const cache = { coverage: "complete", totalInputTokens: 1000, reportedInputTokens: 1000, unreportedInputTokens: 0, cacheReadTokens: 800, cacheCreationTokens: 0, uncachedInputTokens: 200, hitRate: 80, reportedRequests: 1, unreportedRequests: 0 };
    const stats = { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 800, cacheReported: true, cacheHitRate: 80, cache, lastTurnTelemetry: { tokens: { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 800, cache } } };
    const read = () => {
      const live = getSessionTelemetry("cache-wait");
      return describeCacheTelemetry({ stats: live.stats, isStreaming: true, harness: "claude-code", currentTurnStatsAvailable: live.currentTurnStatsAvailable });
    };
    setSessionTelemetry("cache-wait", exact, { stats, force: true });
    markSessionTurnWaiting("cache-wait");
    assert.equal(read().compactLabel, "缓存命中 80%");
    assert.match(read().turnLine, /当前轮：统计中/u);
    setSessionTelemetry("cache-wait", { phase: "decoding" }, { force: true });
    assert.match(read().turnLine, /当前轮：统计中/u);
    const current = { ...stats, inputTokens: 1200, outputTokens: 130, lastTurnTelemetry: { tokens: { inputTokens: 200, outputTokens: 30, cachedInputTokens: 100, cache: { ...cache, totalInputTokens: 200, reportedInputTokens: 200, cacheReadTokens: 100, hitRate: 50 } } } };
    setSessionTelemetry("cache-wait", { phase: "decoding" }, { stats: current, force: true });
    assert.ok(read().turnLine.includes("当前轮：输入 200") && read().turnLine.includes("缓存读取 100 (50%)"));
    assert.doesNotMatch(read().turnLine, /1,000/u);
  } finally { clearLocalStreamRate(); }
});

test("遥测 store 按会话隔离并限制到 250ms 一次，终态可强制校正", () => {
  clearLocalStreamRate();
  const originalNow = Date.now;
  let now = 10_000;
  Date.now = () => now;
  try {
    setSessionTelemetry("a", {
      phase: "decoding",
      model: { tokensPerSec: 10, estimated: true, phase: "decoding", source: "mixed" }
    }, { force: true });
    setSessionTelemetry("b", {
      phase: "decoding",
      model: { tokensPerSec: 90, estimated: false, phase: "decoding", source: "relay" }
    }, { force: true });
    now += 100;
    setSessionTelemetry("a", {
      phase: "decoding",
      model: { tokensPerSec: 11, estimated: true, phase: "decoding", source: "mixed" }
    });
    assert.equal(getSessionTelemetry("a").throughput.model.tokensPerSec, 10);
    assert.equal(getSessionTelemetry("b").throughput.model.tokensPerSec, 90);
    now += 150;
    setSessionTelemetry("a", {
      phase: "decoding",
      model: { tokensPerSec: 12, estimated: true, phase: "decoding", source: "mixed" }
    });
    assert.equal(getSessionTelemetry("a").throughput.model.tokensPerSec, 12);
    setSessionTelemetry("a", exact, { force: true });
    assert.equal(getSessionTelemetry("a").throughput.model.tokensPerSec, 87);
  } finally {
    Date.now = originalNow;
    clearLocalStreamRate();
  }
});

test("ChatStage 不把瞬时指标写回全局会话 Map，窄窗口隐藏次要字段但保留详情入口", () => {
  const chatStage = readFileSync(new URL("../src/components/ChatStage.tsx", import.meta.url), "utf8");
  const workbench = readFileSync(new URL("../src/stores/workbench.tsx", import.meta.url), "utf8");
  const cards = readFileSync(new URL("../src/components/chat/ChatMessageCards.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/styles/app.css", import.meta.url), "utf8");
  assert.match(chatStage, /<SessionStatsReadout/u);
  assert.doesNotMatch(chatStage, /<StreamRateReadout/u);
  const metricsHandler = workbench.slice(workbench.indexOf("onTurnMetrics:"));
  assert.match(metricsHandler.slice(0, 800), /setSessionTelemetry/u);
  assert.doesNotMatch(metricsHandler.slice(0, 800), /setSessionStatsMap/u);
  const startedHandler = workbench.slice(workbench.indexOf("onTurnStarted:"));
  assert.match(startedHandler.slice(0, 900), /markTurnStarted\(sid, p\.turnId\)\) return;[\s\S]*markSessionTurnWaiting\(p\.sessionId\)/u);
  assert.doesNotMatch(cards, /throughput=\{live\?\.throughput \?\? stats\.throughput\}/u);
  assert.match(cards, /telemetry-detail-popover/u);
  assert.match(css, /@container composer \(max-width: 440px\)[\s\S]*telemetry-cache-part \{ display: none; \}/u);
  assert.match(css, /telemetry-rate-detail-panel/u);
});
