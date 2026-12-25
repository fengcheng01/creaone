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
