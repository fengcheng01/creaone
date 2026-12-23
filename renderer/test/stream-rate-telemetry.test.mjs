import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { describeStreamRate } from "../src/utils/telemetry.ts";
import {
  clearLocalStreamRate,
  getSessionTelemetry,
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
  assert.match(cards, /telemetry-rate-detail-panel/u);
  assert.match(css, /@container composer \(max-width: 680px\)[\s\S]*telemetry-cache \{ display: none/u);
  assert.match(css, /telemetry-rate-detail-panel/u);
});
