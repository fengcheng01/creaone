import assert from "node:assert/strict";
import test from "node:test";
import {
  formatCurrencyAmount,
  formatDisplayAmount,
  formatFooterCostChip,
  formatMultiCurrencyCostSummary,
  setGlobalCostDisplayContext,
} from "../src/utils/costFormat.ts";

test("费用格式化：默认 USD，支持切换 CNY，极小非零不舍为 0，缺汇率不伪造", () => {
  // 默认 USD
  setGlobalCostDisplayContext({ displayCurrency: "USD", rates: [] });
  assert.equal(formatCurrencyAmount(0.00004, "USD"), "<$0.0001");
  assert.equal(formatCurrencyAmount(0.00004, "CNY"), "<¥0.0001");
  assert.equal(formatCurrencyAmount(0.0042, "USD"), "$0.0042");
  assert.equal(formatCurrencyAmount(0.16, "CNY"), "¥0.16");

  // 切换为 CNY 且提供有效汇率
  const rates = [{ from: "USD", to: "CNY", rate: 7.2, updatedAt: "2026-12-30T00:00:00Z", source: "manual" }];
  setGlobalCostDisplayContext({ displayCurrency: "CNY", rates });
  assert.equal(formatDisplayAmount(0.02, "USD"), "≈¥0.14");
  assert.equal(formatDisplayAmount(1.5, "CNY"), "¥1.50"); // 原币种已是 CNY 不重复换算

  const summary = {
    byCurrency: {
      USD: {
        currency: "USD", total: 0.02, inputCost: 0.015, outputCost: 0.005,
        cacheReadCost: 0, cacheWriteCost: 0, knownRequests: 1, partialRequests: 0,
        freeRequests: 0, subscriptionReferenceRequests: 0, sources: ["models_dev"],
        hasEstimated: true, hasSubscriptionReference: false, incomplete: false,
      },
    },
    unknownRequests: 0, partialRequests: 0, hasEstimated: true,
    hasSubscriptionReference: false, status: "estimated",
  };
  assert.equal(formatMultiCurrencyCostSummary(summary), "≈¥0.14（估算）");
  assert.equal(formatFooterCostChip(summary, summary).text, "≈¥0.14");

  // 缺汇率时保留原币种 USD，绝不伪造人民币金额
  setGlobalCostDisplayContext({ displayCurrency: "CNY", rates: [] });
  assert.equal(formatDisplayAmount(0.02, "USD"), "$0.02");
  assert.equal(formatMultiCurrencyCostSummary(summary), "$0.02（估算 · 待换算为 CNY）");
  assert.equal(formatFooterCostChip(summary, summary).text, "≈$0.02");

  // 恢复默认 USD
  setGlobalCostDisplayContext({ displayCurrency: "USD", rates: [] });
});
