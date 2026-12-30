import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildUsagePanelViewModel } from '../src/utils/usagePanel.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

test('P1-B：ModelsSecurityTab 计费币种使用紧凑分段选择，禁用原生 option，汇率设置移入人民币次级区', () => {
  const src = readFileSync(join(root, 'src/components/settings/ModelsSecurityTab.tsx'), 'utf8');
  assert.equal(/<option\s+value="(?:USD|CNY)"/u.test(src), false, '不得在自定义 Select 中使用原生 <option> 定义币种');
  assert.match(src, /className="pd-currency-segmented"/u);
  assert.match(src, /role="radiogroup"/u);
  assert.match(src, /美元 \$/u);
  assert.match(src, /人民币 ¥/u);
  assert.match(src, /costDisplayConfig\.displayCurrency === "CNY" && \(\s*<div className="pd-cny-rate-panel"/u);
});

test('P1-B：workbench 切换币种与刷新汇率后同步刷新会话统计与用量账本', () => {
  const src = readFileSync(join(root, 'src/stores/workbench.tsx'), 'utf8');
  const saveFn = src.slice(src.indexOf('const saveCostDisplayConfig ='), src.indexOf('const refreshExchangeRates ='));
  const refreshFn = src.slice(src.indexOf('const refreshExchangeRates ='), src.indexOf('const saveTrayLowMemory ='));
  assert.match(saveFn, /setGlobalCostDisplayContext\(/u);
  assert.match(saveFn, /apiClient\.getSession\(currentSid\)/u);
  assert.match(saveFn, /loadUsage\(currentSid\)/u);
  assert.match(refreshFn, /apiClient\.getSession\(currentSid\)/u);
  assert.match(refreshFn, /loadUsage\(currentSid\)/u);
});

test('P1-A：usagePanel 未设置预算时不展示虚假剩余额度或进度条，设置费用预算后正确展示 USD/CNY', () => {
  const baseRow = {
    sessionId: 's1',
    turnId: 't1',
    logicalTaskId: 'chat:s1',
    elapsedMs: 1200,
    receivedAt: Date.now(),
    running: false,
    waiting: false,
    stopping: false,
    inputTokens: 15_000_000,
    outputTokens: 50_000,
    calls: 10,
    partialCalls: 0,
    cacheReadTokens: 12_000_000,
    cacheHitRate: 80,
    sources: {},
    budget: {
      logicalTaskId: 'chat:s1',
      status: 'ok',
      controlMode: 'enforced_pre_request',
      hardCostGuaranteed: true,
      limitsConfigured: false,
      limits: {
        maxGenerationRequests: null,
        maxTotalInputTokens: null,
        maxUncachedInputTokens: null,
        maxCostUsd: null,
        warningRatio: 0.75,
      },
      used: {
        agentExecutions: 1,
        generationRequests: 145,
        totalInputTokens: 15_000_000,
        reportedInputTokens: 15_000_000,
        uncachedInputTokens: 3_000_000,
        cacheReadTokens: 12_000_000,
        cacheCreationTokens: 0,
        cacheCoverage: 'complete',
        cacheHitRate: 80,
        outputTokens: 50_000,
        knownCostUsd: 1.5,
        costStatus: 'exact',
        usageCompleteness: 'complete',
      },
      remaining: {
        generationRequests: null,
        totalInputTokens: null,
        uncachedInputTokens: null,
        costUsd: null,
      },
      warningDimensions: [],
      anomalyWarnings: ['异常消耗预警（仅提醒不暂停）：当前未命中输入较高。'],
      increaseHistory: [],
      updatedAt: '2026-12-30T06:00:00.000Z',
    },
  };

  const unsetVm = buildUsagePanelViewModel(baseRow, { elapsedMs: 1200 });
  assert.equal(unsetVm.limitsConfigured, false);
  assert.equal(unsetVm.budgetBars.length, 0, '未设置预算时不得展示任何进度条');
  assert.equal(unsetVm.controlModeBadge?.text, '仅统计');
  assert.equal(unsetVm.riskNotices.some(n => n.text.includes('仅提醒不暂停')), true);

  const costVmUsd = buildUsagePanelViewModel({
    ...baseRow,
    budget: {
      ...baseRow.budget,
      limitsConfigured: true,
      limits: { ...baseRow.budget.limits, maxCostUsd: 10 },
      remaining: { ...baseRow.budget.remaining, costUsd: 8.5 },
    },
  }, {
    elapsedMs: 1200,
    costDisplay: { displayCurrency: 'USD', rates: [] },
  });
  assert.equal(costVmUsd.limitsConfigured, true);
  assert.equal(costVmUsd.budgetBars.length, 1);
  assert.equal(costVmUsd.budgetBars[0].dimension, 'cost_usd');
  assert.match(costVmUsd.budgetBars[0].limitText, /\$10\.00/u);
  assert.match(costVmUsd.budgetBars[0].remainingText, /\$8\.50/u);

  const costVmCny = buildUsagePanelViewModel({
    ...baseRow,
    budget: {
      ...baseRow.budget,
      limitsConfigured: true,
      limits: { ...baseRow.budget.limits, maxCostUsd: 10 },
      remaining: { ...baseRow.budget.remaining, costUsd: 8.5 },
    },
  }, {
    elapsedMs: 1200,
    costDisplay: { displayCurrency: 'CNY', rates: [{ from: 'USD', to: 'CNY', rate: 7.2, source: 'manual' }] },
  });
  assert.match(costVmCny.budgetBars[0].limitText, /¥72\.00/u);
  assert.match(costVmCny.budgetBars[0].remainingText, /¥61\.20/u);
});
