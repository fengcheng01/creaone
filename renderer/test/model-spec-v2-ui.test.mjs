/**
 * 统一模型管理 V2 前端费用格式化与 UI 渲染契约测试。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearTurnCostFromStats,
  formatBillingModeLabel,
  formatCurrencyAmount,
  formatFooterCostChip,
  formatModelPriceTag,
  formatMultiCurrencyCostSummary,
  formatPricingSourceLabel,
  formatSessionCostPill,
  resolveEffectiveTurnCostSummary,
} from '../src/utils/costFormat.ts';
import {
  describeCacheTelemetry,
  formatCompactCacheLabel,
  formatCompactSpeedLabel,
} from '../src/utils/telemetry.ts';
import { formatVisionCapabilityBadge } from '../src/utils/modelCheck.ts';
import { buildUnifiedModelOptionGroups } from '../src/utils/unifiedModelSelection.ts';

test('视觉徽章区分手动声明与实测已验证，部分未知且 total=0 不误显“至少 $0.00”，隐藏模型从普通选择排除', () => {
  const manualYes = formatVisionCapabilityBadge({
    support: 'supported',
    source: 'user',
    detail: '用户手动声明支持图片输入（非实测验证）',
  });
  assert.equal(manualYes.label, '手动支持图片');
  assert.ok(manualYes.tooltip.includes('手动声明'));
  assert.equal(manualYes.label.includes('已验证'), false, '手动声明绝不能显示为已验证');

  const manualNo = formatVisionCapabilityBadge({
    support: 'unsupported',
    source: 'user',
    detail: '用户手动声明仅支持文本输入（非实测验证）',
  });
  assert.equal(manualNo.label, '手动不支持图片');

  const realVerified = formatVisionCapabilityBadge({
    support: 'supported',
    source: 'verified',
    detail: '合成测试图实测支持图片理解',
  });
  assert.equal(realVerified.label, '图片已验证');

  // total=0 且 incomplete 时绝不输出“至少 $0.00”
  const zeroPartial = formatMultiCurrencyCostSummary({
    byCurrency: {
      USD: {
        currency: 'USD', total: 0, inputCost: 0, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0,
        knownRequests: 1, partialRequests: 1, freeRequests: 0, subscriptionReferenceRequests: 0,
        sources: ['user'], hasEstimated: false, hasSubscriptionReference: false, incomplete: true,
      },
    },
    unknownRequests: 0,
    partialRequests: 1,
    hasEstimated: false,
    hasSubscriptionReference: false,
    status: 'partial',
  });
  assert.equal(zeroPartial.includes('至少 $0.00'), false);
  assert.ok(zeroPartial.includes('部分未知'));

  // 隐藏模型从普通选择入口排除，但保留当前已绑定选中项
  const groups = buildUnifiedModelOptionGroups({
    harnessId: 'creaone-native',
    harnesses: [],
    models: [{
      id: 'p1',
      name: 'Provider 1',
      apiType: 'openai-compatible',
      baseUrl: 'https://example.com/v1',
      models: ['visible-model', 'hidden-model'],
      hiddenModels: ['hidden-model'],
      reasoningModels: {},
      isDefault: true,
      isUtility: false,
      hasApiKey: true,
      maskedKey: '••••',
    }],
    connections: [],
  });
  assert.equal(groups[0].options.some(o => o.modelId === 'visible-model'), true);
  assert.equal(groups[0].options.some(o => o.modelId === 'hidden-model'), false);

  const groupsWithBound = buildUnifiedModelOptionGroups({
    harnessId: 'creaone-native',
    harnesses: [],
    models: [{
      id: 'p1',
      name: 'Provider 1',
      apiType: 'openai-compatible',
      baseUrl: 'https://example.com/v1',
      models: ['visible-model', 'hidden-model'],
      hiddenModels: ['hidden-model'],
      reasoningModels: {},
      isDefault: true,
      isUtility: false,
      hasApiKey: true,
      maskedKey: '••••',
    }],
    connections: [],
    selectedModelId: 'hidden-model',
  });
  assert.equal(groupsWithBound[0].options.some(o => o.modelId === 'hidden-model'), true);
});

test('金额与多币种格式化：严格分币种、未知不伪造 0、部分已知标至少 X、订阅制明确提示参考估算', () => {
  assert.equal(formatCurrencyAmount(0.1234, 'CNY'), '¥0.12');
  assert.equal(formatCurrencyAmount(0.0025, 'USD'), '$0.0025');
  assert.equal(formatPricingSourceLabel('provider_quote'), '渠道价');
  assert.equal(formatPricingSourceLabel('models_dev'), 'models.dev 参考');
  assert.equal(formatBillingModeLabel('subscription'), '订阅/Token Plan');

  assert.equal(formatModelPriceTag(undefined).label, '价格未知');
  assert.equal(formatModelPriceTag({ currency: 'USD', billingMode: 'free', source: 'user', verified: true }).label, '免费');
  const subTag = formatModelPriceTag({
    currency: 'CNY',
    billingMode: 'subscription',
    inputPerMillion: 5,
    outputPerMillion: 15,
    source: 'subscription',
    verified: false,
  });
  assert.ok(subTag.label.includes('订阅'));
  assert.ok(subTag.tooltip.includes('非实际扣费'));

  assert.equal(formatMultiCurrencyCostSummary(undefined), '未知');
  const multi = formatMultiCurrencyCostSummary({
    byCurrency: {
      CNY: { currency: 'CNY', total: 0.85, inputCost: 0.5, outputCost: 0.35, cacheReadCost: 0, cacheWriteCost: 0, knownRequests: 1, partialRequests: 0, freeRequests: 0, subscriptionReferenceRequests: 0, sources: ['user'], hasEstimated: false, hasSubscriptionReference: false, incomplete: false },
      USD: { currency: 'USD', total: 0.12, inputCost: 0.1, outputCost: 0.02, cacheReadCost: 0, cacheWriteCost: 0, knownRequests: 1, partialRequests: 0, freeRequests: 0, subscriptionReferenceRequests: 0, sources: ['models_dev'], hasEstimated: true, hasSubscriptionReference: false, incomplete: false },
    },
    unknownRequests: 1,
    partialRequests: 0,
    hasEstimated: true,
    hasSubscriptionReference: false,
    status: 'partial',
  });
  assert.ok(multi.includes('至少 ¥0.85'));
  assert.ok(multi.includes('至少 $0.12'));
  assert.ok(multi.includes('+'));
  assert.ok(multi.includes('估算'));

  const emptyPill = formatSessionCostPill(undefined, undefined);
  assert.equal(emptyPill.text, '费用未知');
  assert.equal(emptyPill.hasData, false);

  const streamPill = formatSessionCostPill(undefined, {
    byCurrency: {
      CNY: { currency: 'CNY', total: 1.83, inputCost: 1, outputCost: 0.83, cacheReadCost: 0, cacheWriteCost: 0, knownRequests: 2, partialRequests: 0, freeRequests: 0, subscriptionReferenceRequests: 0, sources: ['models_dev'], hasEstimated: true, hasSubscriptionReference: false, incomplete: false },
    },
    unknownRequests: 0,
    partialRequests: 0,
    hasEstimated: true,
    hasSubscriptionReference: false,
    status: 'estimated',
  }, { streaming: true });
  assert.ok(streamPill.text.includes('本轮 暂估中'));
  assert.ok(streamPill.text.includes('累计 ¥1.83（估算）'));
});

test('会话本轮费用投影回归：多轮累计、刷新保持、新轮次流式隔离与无 usage 不冒充累计', () => {
  const makeCnySummary = (total, requests = 1) => ({
    byCurrency: {
      CNY: {
        currency: 'CNY',
        total,
        inputCost: Math.round(total * 0.6818 * 100) / 100,
        outputCost: Math.round(total * 0.2273 * 100) / 100,
        cacheReadCost: Math.round(total * 0.0909 * 100) / 100,
        cacheWriteCost: 0,
        knownRequests: requests,
        partialRequests: 0,
        freeRequests: 0,
        subscriptionReferenceRequests: 0,
        sources: ['user'],
        hasEstimated: false,
        hasSubscriptionReference: false,
        incomplete: false,
      },
    },
    unknownRequests: 0,
    partialRequests: 0,
    hasEstimated: false,
    hasSubscriptionReference: false,
    status: 'exact',
  });

  // 1. 首次完成：本轮 ¥0.88 · 累计 ¥0.88
  const round1Stats = {
    turnCostSummary: makeCnySummary(0.88, 1),
    sessionCostSummary: makeCnySummary(0.88, 1),
  };
  const round1Pill = formatSessionCostPill(
    resolveEffectiveTurnCostSummary({ stats: round1Stats, isStreaming: false }),
    round1Stats.sessionCostSummary,
  );
  assert.equal(round1Pill.text, '本轮 ¥0.88 · 累计 ¥0.88');

  // 2. 第二轮完成 & 切会话/刷新恢复：本轮 ¥0.88 · 累计 ¥1.76
  const round2Stats = {
    turnCostSummary: makeCnySummary(0.88, 1),
    sessionCostSummary: makeCnySummary(1.76, 2),
  };
  const round2Pill = formatSessionCostPill(
    resolveEffectiveTurnCostSummary({ stats: round2Stats, isStreaming: false }),
    round2Stats.sessionCostSummary,
  );
  assert.equal(round2Pill.text, '本轮 ¥0.88 · 累计 ¥1.76');

  // 3. 第三轮启动（尚无 usage）：即便 stats 残留上轮 turnCostSummary，流式隔离也必须显示“暂估中”
  const leakyStreamingTurn = resolveEffectiveTurnCostSummary({
    stats: round2Stats,
    isStreaming: true,
    currentTurnStatsAvailable: false,
  });
  assert.equal(leakyStreamingTurn, undefined);
  assert.equal(
    formatSessionCostPill(leakyStreamingTurn, round2Stats.sessionCostSummary, { streaming: true }).text,
    '本轮 暂估中 · 累计 ¥1.76',
  );

  // 4. 启动时主动清除残留 turnCostSummary：保留累计 ¥1.76 且绝不原地修改原对象
  const cleared = clearTurnCostFromStats(round2Stats);
  assert.equal(cleared.turnCostSummary, undefined);
  assert.equal(cleared.sessionCostSummary.byCurrency.CNY.total, 1.76);
  assert.equal(round2Stats.turnCostSummary?.byCurrency.CNY.total, 0.88);

  // 5. 无 usage 轮次结束后：本轮显示 —，严禁用累计 ¥1.76 冒充本轮
  const noUsageDonePill = formatSessionCostPill(
    resolveEffectiveTurnCostSummary({ stats: cleared, isStreaming: false }),
    cleared.sessionCostSummary,
  );
  assert.equal(noUsageDonePill.text, '本轮 — · 累计 ¥1.76');
});

test('精简底栏单行格式化：实时/上轮速度、缓存命中未知不假装0、费用估算/计费中/无数据隔离', () => {
  // 1. 速度：生成中实时、结束上轮、无数据不伪造 0
  assert.equal(
    formatCompactSpeedLabel({ isStreaming: true, throughput: { phase: 'decoding', model: { tokensPerSec: 42, estimated: true } } }).text,
    '≈42 tok/s',
  );
  assert.equal(
    formatCompactSpeedLabel({ isStreaming: true, throughput: { phase: 'decoding', model: { tokensPerSec: 42, estimated: false } } }).live,
    true,
  );
  const doneSpeed = formatCompactSpeedLabel({
    isStreaming: false,
    throughput: { phase: 'complete', model: { tokensPerSec: 42, estimated: false } },
  });
  assert.equal(doneSpeed.text, '42 tok/s');
  assert.equal(doneSpeed.live, false);
  assert.equal(doneSpeed.detailLabel, '上轮 42 tok/s');
  assert.equal(formatCompactSpeedLabel({ isStreaming: false }).text, '—');
  assert.equal(formatCompactSpeedLabel({ isStreaming: true, throughput: { phase: 'waiting' } }).text, '等待首字…');
  assert.equal(formatCompactSpeedLabel({ isStreaming: true, throughput: { phase: 'tool' } }).text, '工具执行中');

  // 2. 缓存命中：已上报显示百分比，未上报绝不假装 0%
  const baseStats = { rounds: 1, steps: 1, inputTokens: 100_000, outputTokens: 10_000, cachedInputTokens: 40_000, totalTokens: 110_000, lastContextTokens: 110_000, contextWindow: 1_000_000, tokensPerSec: 42 };
  assert.equal(formatCompactCacheLabel(describeCacheTelemetry({ stats: { ...baseStats, cacheReported: true }, isStreaming: false, harness: 'creaone-native' }), { ...baseStats, cacheReported: true }), '命中 40%');
  assert.equal(formatCompactCacheLabel(describeCacheTelemetry({ stats: { ...baseStats, cachedInputTokens: 0, cacheReported: false }, isStreaming: false, harness: 'creaone-native' }), { ...baseStats, cachedInputTokens: 0, cacheReported: false }), '命中未知');
  assert.equal(formatCompactCacheLabel(describeCacheTelemetry({ stats: { ...baseStats, cachedInputTokens: 0, cacheReported: false }, isStreaming: true, harness: 'creaone-native' }), { ...baseStats, cachedInputTokens: 0, cacheReported: false }), '命中统计中');

  // 3. 底栏单行费用：精确、估算、流式计费中、空闲无本轮不冒充累计、多币种不相加
  const exactTurn = {
    byCurrency: {
      CNY: { currency: 'CNY', total: 0.88, inputCost: 0.6, outputCost: 0.2, cacheReadCost: 0.08, cacheWriteCost: 0, knownRequests: 1, partialRequests: 0, freeRequests: 0, subscriptionReferenceRequests: 0, sources: ['user'], hasEstimated: false, hasSubscriptionReference: false, incomplete: false },
    },
    unknownRequests: 0,
    partialRequests: 0,
    hasEstimated: false,
    hasSubscriptionReference: false,
    status: 'exact',
  };
  assert.equal(formatFooterCostChip(exactTurn, exactTurn).text, '¥0.88');
  assert.equal(formatFooterCostChip(exactTurn, exactTurn, { streaming: true }).text, '≈¥0.88');
  assert.equal(formatFooterCostChip({ ...exactTurn, hasEstimated: true, status: 'estimated' }, exactTurn).text, '≈¥0.88');
  assert.equal(formatFooterCostChip(undefined, exactTurn, { streaming: true }).text, '计费中…');
  assert.equal(formatFooterCostChip(undefined, exactTurn, { streaming: false }).text, '本轮 —');
  assert.equal(formatFooterCostChip(undefined, undefined, { streaming: false }).text, '费用未知');
  const partialZero = {
    byCurrency: {
      CNY: { ...exactTurn.byCurrency.CNY, total: 0, inputCost: 0, outputCost: 0, cacheReadCost: 0, partialRequests: 1, incomplete: true },
    },
    unknownRequests: 0,
    partialRequests: 1,
    hasEstimated: true,
    hasSubscriptionReference: false,
    status: 'partial',
  };
  assert.equal(formatFooterCostChip(partialZero, partialZero).text, '部分未知');
});
