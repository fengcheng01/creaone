/**
 * 前后端模型上下文窗口推断规则对照单测（覆盖 ISS-001）
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  effectiveContextBudget,
  isMagpieModelProvider,
  resolveModelContextWindow,
  shouldShowMagpie,
} from "../src/utils/telemetry.ts";
import { resolveContextWindow } from "../../src/runtime/models.ts";

test("ISS-001: 前端 resolveModelContextWindow 与后端 resolveContextWindow 逐项严格一致", () => {
  const cases = [
    ["group/workbudy", undefined, 128_000],
    ["GROUP/trae", undefined, 128_000],
    ["group/workbudy", 256_000, 256_000],
    ["group/workbudy", 1_000_000, 1_000_000],
    ["auto/glm-5.3", undefined, 128_000],
    ["mimo-v2.6-pro", undefined, 1_048_576],
    ["mimo-v2.6-pro", 131_072, 131_072],
    ["glm-5.4", undefined, 128_000],
    ["glm-5", undefined, 204_800],
    ["claude-sonnet-4-5", undefined, 200_000],
    ["gemini-2.0-flash", undefined, 128_000],
    ["gemini-1.5-pro", undefined, 128_000],
    ["glm-4-long", undefined, 128_000],
    ["moonshot-v1-32k", undefined, 128_000],
    ["deepseek-chat", undefined, 128_000],
    ["gemini-2.0-flash", 1_048_576, 1_048_576],
    ["moonshot-v1-32k", 32_768, 32_768]
  ];

  for (const [modelId, explicitWindow, expected] of cases) {
    const feValue = resolveModelContextWindow(modelId, explicitWindow);
    const beValue = resolveContextWindow(modelId, explicitWindow);
    assert.equal(feValue, beValue, `模型 ${modelId} (explicit=${explicitWindow}) 前后端不一致`);
    assert.equal(feValue, expected, `模型 ${modelId} 未命中预期上下文窗口`);
  }
});

test("前端上下文占用与 75% 提醒使用后端实际有效输入预算，旧会话才回退总窗口", () => {
  assert.equal(effectiveContextBudget({ contextWindow: 1_000_000, contextInputLimit: 800_000 }), 800_000);
  assert.equal(effectiveContextBudget({ contextWindow: 128_000, contextInputLimit: 119_808 }), 119_808);
  assert.equal(effectiveContextBudget({ contextWindow: 128_000 }), 128_000);
  assert.equal(effectiveContextBudget({ contextWindow: 0 }), 0);
});

test("旧外部会话用可见记录估算，微量占用显示小于 1%，未知窗口保留缺失状态", async () => {
  const { recoverLegacyStats, contextPercentLabel } = await import("../src/utils/telemetry.ts");
  const raw = { steps: 0, totalTokens: 0, lastContextTokens: 0 };
  const entries = [{ role: "user", turnId: "a", content: "测试" },
    { role: "assistant", turnId: "a", harnessId: "codex", content: "已完成", toolCalls: [{}, {}], finishReason: "stop" }];
  const stats = recoverLegacyStats(raw, entries, "codex");
  assert.equal(stats.totalTokens, 5);
  assert.equal(stats.steps, 2);
  assert.equal(stats.contextEstimated, true);
  assert.equal(recoverLegacyStats(raw, entries, "claude-code"), raw);
  assert.equal(contextPercentLabel(4, 128000), "<1%");
  assert.equal(contextPercentLabel(0, 128000), "—");
  assert.equal(contextPercentLabel(100, 0), "—");
});

test("未安装、未配置且没有已保存供应商时不展示 Magpie 入口", () => {
  const hidden = { installed: false, configured: false, online: false };
  assert.equal(shouldShowMagpie(hidden, false), false);
  assert.equal(shouldShowMagpie(null, false), false);
  assert.equal(shouldShowMagpie({ ...hidden, installed: true }, false), true);
  assert.equal(shouldShowMagpie({ ...hidden, configured: true }, false), true);
  assert.equal(shouldShowMagpie({ ...hidden, online: true }, false), true);
  assert.equal(shouldShowMagpie(hidden, true), true, "已保存供应商仍应可管理");
  assert.equal(isMagpieModelProvider({ id: "magpie-router", baseUrl: "https://example.com" }), true);
  assert.equal(isMagpieModelProvider({ id: "custom", baseUrl: "http://localhost:3425/v1" }), true);
  assert.equal(isMagpieModelProvider({ id: "custom", baseUrl: "https://example.com" }), false);
});

test("底栏缓存展示严格区分命中、真实 0%、部分上报、统计中与未上报，并保留历史数据", async () => {
  const { describeCacheTelemetry } = await import("../src/utils/telemetry.ts");
  const base = {
    rounds: 1,
    steps: 1,
    inputTokens: 1000,
    outputTokens: 50,
    cachedInputTokens: 0,
    totalTokens: 1050,
    lastContextTokens: 1050,
    contextWindow: 128_000,
    tokensPerSec: 0,
    cacheHitRate: 0
  };

  // 1. 已确认命中 86%
  const hit = describeCacheTelemetry({
    stats: {
      ...base,
      cachedInputTokens: 860,
      cacheCreationInputTokens: 40,
      cacheReported: true,
      cacheHitRate: 86,
      cache: {
        coverage: "complete",
        totalInputTokens: 1000,
        reportedInputTokens: 1000,
        unreportedInputTokens: 0,
        cacheReadTokens: 860,
        cacheCreationTokens: 40,
        uncachedInputTokens: 100,
        cacheCreationReported: true,
        hitRate: 86,
        reportedRequests: 2,
        unreportedRequests: 0,
        source: "relay"
      }
    },
    isStreaming: false,
    harness: "claude-code"
  });
  assert.equal(hit.state, "hit");
  assert.equal(hit.compactLabel, "缓存命中 86%");
  assert.equal(hit.highlightHit, true);
  assert.match(hit.tooltip, /缓存读取 860 \(86%\)/);
  assert.match(hit.tooltip, /缓存创建 40/);
  assert.match(hit.tooltip, /CreaOne 本机模型 Relay/);
  assert.match(hit.tooltip, /不等同于.*实际计费 Token/);

  // 2. 内置 Agent 明确上报 0%：必须显示“缓存命中 0%”而非“未上报”
  const zero = describeCacheTelemetry({
    stats: {
      ...base,
      cachedInputTokens: 0,
      cacheReported: true,
      cacheHitRate: 0,
      cache: {
        coverage: "complete",
        totalInputTokens: 1000,
        reportedInputTokens: 1000,
        unreportedInputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        uncachedInputTokens: 1000,
        hitRate: 0,
        reportedRequests: 1,
        unreportedRequests: 0,
        source: "provider"
      }
    },
    isStreaming: false,
    harness: "creaone-native"
  });
  assert.equal(zero.state, "zero");
  assert.equal(zero.compactLabel, "缓存命中 0%");
  assert.equal(zero.highlightHit, false);

  // 3. 首次执行流式中尚未收到数据：显示“缓存统计中”
  const pending = describeCacheTelemetry({
    stats: {
      ...base,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      lastContextTokens: 0
    },
    isStreaming: true,
    harness: "claude-code"
  });
  assert.equal(pending.state, "pending");
  assert.equal(pending.compactLabel, "缓存统计中");
  assert.match(pending.tooltip, /当前轮：统计中/);

  // 4. 厂商或引擎未提供缓存字段：显示“缓存未上报”
  const unreported = describeCacheTelemetry({
    stats: {
      ...base,
      cacheReported: false,
      cache: {
        coverage: "unknown",
        totalInputTokens: 1000,
        reportedInputTokens: 0,
        unreportedInputTokens: 1000,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        uncachedInputTokens: 1000,
        hitRate: null,
        reportedRequests: 0,
        unreportedRequests: 1,
        source: "acp"
      }
    },
    isStreaming: false,
    harness: "acp-demo"
  });
  assert.equal(unreported.state, "unreported");
  assert.equal(unreported.compactLabel, "缓存未上报");

  // 5. 部分上报：展示已知命中率并注明部分上报
  const partial = describeCacheTelemetry({
    stats: {
      ...base,
      inputTokens: 1500,
      cachedInputTokens: 800,
      cacheReported: true,
      cacheHitRate: 80,
      cache: {
        coverage: "partial",
        totalInputTokens: 1500,
        reportedInputTokens: 1000,
        unreportedInputTokens: 500,
        cacheReadTokens: 800,
        cacheCreationTokens: 0,
        uncachedInputTokens: 700,
        hitRate: 80,
        reportedRequests: 1,
        unreportedRequests: 1,
        source: "codex"
      }
    },
    isStreaming: true,
    harness: "codex"
  });
  assert.equal(partial.state, "partial");
  assert.equal(partial.compactLabel, "缓存命中 80%（部分上报）");
  assert.equal(partial.highlightHit, true);
  assert.match(partial.tooltip, /未知部分未按未命中计入/);
  assert.match(partial.tooltip, /Codex 原生事件/);

  // 6. P1-2：仅上报缓存创建 100 Token（无读取字段）时必须显示“缓存未上报”，绝不伪造 0%
  const creationOnly = describeCacheTelemetry({
    stats: {
      ...base,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 100,
      cacheReported: false,
      cacheHitRate: 0,
      cache: {
        coverage: "unknown",
        totalInputTokens: 1000,
        reportedInputTokens: 0,
        unreportedInputTokens: 1000,
        cacheReadTokens: 0,
        cacheCreationTokens: 100,
        uncachedInputTokens: 900,
        cacheCreationReported: true,
        hitRate: null,
        reportedRequests: 0,
        unreportedRequests: 1,
        source: "claude-code"
      }
    },
    isStreaming: false,
    harness: "claude-code"
  });
  assert.equal(creationOnly.state, "unreported");
  assert.equal(creationOnly.compactLabel, "缓存未上报");
  assert.equal(creationOnly.highlightHit, false);
  assert.match(creationOnly.tooltip, /缓存读取 未上报/);
  assert.match(creationOnly.tooltip, /缓存创建 100/);
  assert.match(creationOnly.tooltip, /未上报缓存读取（仅上报缓存创建，命中率未知）/);
});
