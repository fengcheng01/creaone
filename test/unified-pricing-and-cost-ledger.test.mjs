/**
 * 统一价格管理、单账本冻结快照、多币种汇总、去重与全链路费用归属验收测试。
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  attachConvertedCostEstimate,
  buildBidirectionalUsdCnyRates,
  computeHistoricalConvertedEstimate,
  computeNormalizedRequestCost,
  resolveModelPricing,
} from '../common/model-pricing.ts';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import {
  createTaskBudgetSnapshotPersistence,
  guardTaskBudgetLedgerWrites,
} from './fixtures/task-budget-snapshot-persistence.mjs';

function withStore(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-cost-')));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, store };
}

test('价格优先级、代理渠道隔离、阶梯费率、缓存创建防重复计费与缺失价格/订阅制保护', () => {
  // 1. 代理渠道命中官方参考价时 verified 必须为 false
  const proxyPricing = resolveModelPricing({
    modelId: 'gpt-4o',
    isOfficialProvider: false,
  });
  assert.equal(proxyPricing.source, 'official');
  assert.equal(proxyPricing.verified, false);

  // 2. 动态路由组无明确报价严格返回 unknown
  const autoPricing = resolveModelPricing({ modelId: 'group/coding' });
  assert.equal(autoPricing.source, 'unknown');
  assert.equal(computeNormalizedRequestCost(autoPricing, { inputTokens: 1000, outputTokens: 500 }).total, null);

  // 3. 渠道明确报价 + 缓存创建独立计价（逐笔手算对照）
  const anthropicLike = resolveModelPricing({
    modelId: 'claude-sonnet-4-5',
    providerQuote: {
      currency: 'USD',
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
    },
  });
  assert.equal(anthropicLike.source, 'provider_quote');
  assert.equal(anthropicLike.verified, true);
  // 总输入 100,000：未缓存 20,000 ($0.06) + 缓存读 60,000 ($0.018) + 缓存写 20,000 ($0.075) + 输出 10,000 ($0.15) = $0.303
  const b1 = computeNormalizedRequestCost(anthropicLike, {
    inputTokens: 100_000,
    uncachedInputTokens: 20_000,
    cacheReadInputTokens: 60_000,
    cacheCreationInputTokens: 20_000,
    outputTokens: 10_000,
    cacheReported: true,
    cacheCreationReported: true,
  });
  assert.equal(b1.inputCost, 0.06);
  assert.equal(b1.cacheReadCost, 0.018);
  assert.equal(b1.cacheWriteCost, 0.075);
  assert.equal(b1.outputCost, 0.15);
  assert.equal(b1.total, 0.303);
  assert.equal(b1.status, 'exact');

  // 4. cacheWriteIncludedInInput=true 时绝不重复加收缓存写费用
  const includedWrite = resolveModelPricing({
    modelId: 'custom-write-included',
    userPricing: {
      currency: 'CNY',
      billingMode: 'payg',
      inputPerMillion: 10,
      outputPerMillion: 20,
      cacheWritePerMillion: 99,
      cacheWriteIncludedInInput: true,
    },
  });
  // 未缓存 50k + 缓存写 50k = 共 100k 输入 * 10/M = ¥1.00；输出 50k * 20/M = ¥1.00；总计 ¥2.00（绝不按 99 重复收费）
  const b2 = computeNormalizedRequestCost(includedWrite, {
    inputTokens: 100_000,
    uncachedInputTokens: 50_000,
    cacheCreationInputTokens: 50_000,
    outputTokens: 50_000,
    cacheCreationReported: true,
  });
  assert.equal(b2.cacheWriteCost, 0);
  assert.equal(b2.inputCost, 1);
  assert.equal(b2.outputCost, 1);
  assert.equal(b2.total, 2);

  // 5. 阶梯费率按本次请求输入区间匹配
  const tiered = resolveModelPricing({
    modelId: 'tiered-model',
    userPricing: {
      currency: 'USD',
      billingMode: 'payg',
      tiers: [
        { minInputTokens: 0, maxInputTokens: 100_000, inputPerMillion: 2, outputPerMillion: 8 },
        { minInputTokens: 100_001, maxInputTokens: null, inputPerMillion: 4, outputPerMillion: 16 },
      ],
    },
  });
  const lowTier = computeNormalizedRequestCost(tiered, { inputTokens: 100_000, outputTokens: 100_000 });
  const highTier = computeNormalizedRequestCost(tiered, { inputTokens: 200_000, outputTokens: 100_000 });
  assert.equal(lowTier.total, 1.0);
  assert.equal(highTier.total, 2.4);
  assert.equal(highTier.tierApplied?.minInputTokens, 100_001);

  // 6. 订阅制/Token Plan 必须标记 subscription_reference
  const sub = resolveModelPricing({
    modelId: 'sub-model',
    userPricing: { currency: 'CNY', billingMode: 'subscription', inputPerMillion: 5, outputPerMillion: 10 },
  });
  const subCost = computeNormalizedRequestCost(sub, { inputTokens: 100_000, outputTokens: 100_000 });
  assert.equal(subCost.status, 'subscription_reference');
  assert.equal(subCost.total, 1.5);

  // 7. 缺少 outputTokens 时返回已知下界 partial
  const partial = computeNormalizedRequestCost(anthropicLike, { inputTokens: 100_000, uncachedInputTokens: 100_000 });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.total, 0.3);
  assert.ok(partial.missingFields?.includes('outputTokens'));
});

test('P1-1 独立复现：请求启动时冻结费率（改价/重启恢复/启动未知价/动态路由实际模型归属）', t => {
  const { store } = withStore(t);

  // 场景 A：reserveRequest 时 10/20 USD/M，在途改为 999/1998，结算必须为 $1.20（非 $119.88）
  let rates = { inputPerMillion: 10, outputPerMillion: 20 };
  const ledgerA = new TaskBudgetLedger({
    persistence: store,
    unifiedPricingResolver: ctx => {
      if (ctx.modelId === 'unknown-launch') return undefined;
      if (ctx.modelId?.startsWith('auto/')) return undefined;
      if (ctx.modelId === 'real-routed-model') {
        return { currency: 'USD', billingMode: 'payg', inputPerMillion: 5, outputPerMillion: 10, source: 'provider_quote', verified: true };
      }
      return {
        currency: 'USD',
        billingMode: 'payg',
        inputPerMillion: rates.inputPerMillion,
        outputPerMillion: rates.outputPerMillion,
        source: 'user',
        verified: true,
      };
    },
  });

  const ctxA = { logicalTaskId: 'p1-1-a', sessionId: 's-p1-1', turnId: 't1', modelId: 'm-freeze' };
  const resA = ledgerA.reserveRequest(ctxA, { requestId: 'req-freeze-1', estimatedInputTokens: 100_000, maxOutputTokens: 10_000 });
  // 完成前大幅涨价至 999 / 1998
  rates = { inputPerMillion: 999, outputPerMillion: 1998 };
  resA.updateStream({ inputTokens: 50_000, outputTokens: 5_000, cacheReported: false });
  resA.settle({ requestId: 'req-freeze-1', source: 'relay', inputTokens: 100_000, outputTokens: 10_000, cacheReported: false });
  const snapA = ledgerA.snapshot('p1-1-a');
  assert.equal(snapA?.used.costSummary?.byCurrency.USD?.total, 1.2, '必须按启动冻结价 10/20 计算为 $1.20，严禁按 999/1998 计算为 $119.88');
  assert.equal(snapA?.used.knownCostUsd, 1.2);

  // 场景 B：重启恢复——reserveRequest 落盘后重建 ledger 实例，改价后按相同 requestId 结算仍用冻结价并清理在途预留
  rates = { inputPerMillion: 10, outputPerMillion: 20 };
  const ctxB = { logicalTaskId: 'p1-1-restart', sessionId: 's-p1-1', turnId: 't2', modelId: 'm-freeze' };
  ledgerA.reserveRequest(ctxB, { requestId: 'req-restart-1', estimatedInputTokens: 100_000, maxOutputTokens: 10_000 });
  rates = { inputPerMillion: 999, outputPerMillion: 1998 };
  const ledgerRestarted = new TaskBudgetLedger({
    persistence: store,
    unifiedPricingResolver: () => ({
      currency: 'USD', billingMode: 'payg', inputPerMillion: 999, outputPerMillion: 1998, source: 'user', verified: true,
    }),
  });
  ledgerRestarted.recordObservedUsage(ctxB, {
    requestId: 'req-restart-1', source: 'relay', inputTokens: 100_000, outputTokens: 10_000, cacheReported: false,
  });
  const snapB = ledgerRestarted.snapshot('p1-1-restart');
  assert.equal(snapB?.used.costSummary?.byCurrency.USD?.total, 1.2, '重启恢复后必须消费持久化在途预留中的启动冻结价');
  assert.equal(store.loadTaskBudgetLedger('p1-1-restart')?.inFlightReservations?.length ?? 0, 0, '结算后必须清理持久化在途预留');

  // 场景 C：启动时价格未知（null），在途期间补上新价，普通模型仍必须保持未知，绝不回溯套用
  let unknownMode = true;
  const ledgerC = new TaskBudgetLedger({
    persistence: store,
    unifiedPricingResolver: ctx => {
      if (ctx.modelId === 'm-unknown-then-priced' && unknownMode) return undefined;
      if (ctx.modelId === 'm-unknown-then-priced') {
        return { currency: 'USD', billingMode: 'payg', inputPerMillion: 50, outputPerMillion: 100, source: 'user', verified: true };
      }
      if (ctx.modelId === 'real-routed-model') {
        return { currency: 'USD', billingMode: 'payg', inputPerMillion: 5, outputPerMillion: 10, source: 'provider_quote', verified: true };
      }
      return undefined;
    },
  });
  const ctxC = { logicalTaskId: 'p1-1-unknown', sessionId: 's-p1-1', turnId: 't3', modelId: 'm-unknown-then-priced' };
  const resC = ledgerC.reserveRequest(ctxC, { requestId: 'req-unk-1', estimatedInputTokens: 100_000 });
  unknownMode = false;
  resC.settle({ requestId: 'req-unk-1', source: 'relay', inputTokens: 100_000, outputTokens: 10_000, cacheReported: false });
  const snapC = ledgerC.snapshot('p1-1-unknown');
  assert.equal(snapC?.used.costSummary?.status, 'unknown', '启动未知价的普通模型不得回溯套用后续新价');
  assert.equal(snapC?.used.costSummary?.unknownRequests, 1);

  // 场景 D：动态路由 auto/* 启动未知，响应首次报出 actualModelId 时允许按实际模型冻结
  const ctxD = { logicalTaskId: 'p1-1-dynamic', sessionId: 's-p1-1', turnId: 't4', modelId: 'auto/smart' };
  const resD = ledgerC.reserveRequest(ctxD, { requestId: 'req-dyn-1', estimatedInputTokens: 100_000 });
  resD.settle({
    requestId: 'req-dyn-1', source: 'relay', actualModelId: 'real-routed-model',
    inputTokens: 100_000, outputTokens: 10_000, cacheReported: false,
  });
  // 100k*5/M + 10k*10/M = $0.60
  assert.equal(ledgerC.snapshot('p1-1-dynamic')?.used.costSummary?.byCurrency.USD?.total, 0.6);
});

test('P1-3 独立复现：部分未知费用绝不按输入价回退误标下界，保守估计与展示账本严格分离', () => {
  const pricingNoCacheRead = resolveModelPricing({
    modelId: 'm-no-cache-read',
    userPricing: {
      currency: 'USD',
      billingMode: 'payg',
      inputPerMillion: 10,
      outputPerMillion: 20,
      // 故意缺失 cacheReadPerMillion 和 cacheWritePerMillion
    },
  });

  // 1M 完全缓存命中、输入 $10/M、缓存读单价未知：严禁返回 $10 或标“至少 $10”！
  const allHit = computeNormalizedRequestCost(pricingNoCacheRead, {
    inputTokens: 1_000_000,
    uncachedInputTokens: 0,
    cacheReadInputTokens: 1_000_000,
    outputTokens: 0,
    cacheReported: true,
  });
  assert.equal(allHit.status, 'unknown');
  assert.equal(allHit.total, null, '缺失缓存读单价时不得把普通输入费当成已知下界');
  assert.equal(allHit.cacheReadCost, 0);
  assert.ok(allHit.missingFields?.includes('cacheReadPerMillion'));
  assert.equal(allHit.conservativeEstimate, 10, '保守估计须单独存放，绝不混入 total');

  // 1M 缓存命中（单价未知）+ 100k 输出（$20/M 已知）：已知下界严格为 $2.00（不含未知的缓存读）
  const hitPlusOut = computeNormalizedRequestCost(pricingNoCacheRead, {
    inputTokens: 1_000_000,
    uncachedInputTokens: 0,
    cacheReadInputTokens: 1_000_000,
    outputTokens: 100_000,
    cacheReported: true,
  });
  assert.equal(hitPlusOut.status, 'partial');
  assert.equal(hitPlusOut.total, 2);
  assert.equal(hitPlusOut.outputCost, 2);
  assert.equal(hitPlusOut.cacheReadCost, 0);
  assert.equal(hitPlusOut.conservativeEstimate, 12);

  // 缓存写未声明包含在输入价且单价缺失：绝不回退输入价混入 total
  const writeUnknown = computeNormalizedRequestCost(pricingNoCacheRead, {
    inputTokens: 100_000,
    uncachedInputTokens: 0,
    cacheCreationInputTokens: 100_000,
    outputTokens: 0,
    cacheCreationReported: true,
  });
  assert.equal(writeUnknown.status, 'unknown');
  assert.equal(writeUnknown.total, null);
  assert.ok(writeUnknown.missingFields?.includes('cacheWritePerMillion'));
});

test('单账本快照冻结、流式终态去重、多币种不直接相加与改价不影响历史金额', t => {
  const { store } = withStore(t);
  let usdRate = 10;
  let currentCurrency = 'USD';
  const ledger = new TaskBudgetLedger({
    persistence: store,
    unifiedPricingResolver: ctx => {
      if (ctx.modelId === 'unknown-model') return undefined;
      return {
        currency: currentCurrency,
        billingMode: 'payg',
        inputPerMillion: currentCurrency === 'CNY' ? 8 : usdRate,
        outputPerMillion: currentCurrency === 'CNY' ? 20 : usdRate * 2,
        source: 'user',
        verified: true,
      };
    },
  });

  const ctx1 = { logicalTaskId: 'workflow:r1', sessionId: 's1', turnId: 't1', phase: 'implementing', modelId: 'm-usd' };
  const r1 = ledger.reserveRequest(ctx1, { requestId: 'req-1', estimatedInputTokens: 100_000, maxOutputTokens: 10_000 });
  // 流式先报 100k 输入，终态补报 100k 输入 + 10k 输出，按唯一 requestId 去重不双计
  r1.settle({ requestId: 'req-1', source: 'relay', inputTokens: 100_000, outputTokens: 10_000, cacheReported: false });
  // 模拟同一请求重复到达（Adapter 低权威重复上报）
  ledger.recordObservedUsage(ctx1, { requestId: 'req-1', source: 'adapter', inputTokens: 100_000, outputTokens: 10_000, cacheReported: false });

  // 随后大幅涨价，已结算的 req-1 必须保留原冻结价格快照（100k*10/M + 10k*20/M = $1.20）
  usdRate = 999;
  const r1AfterPriceChange = ledger.reserveRequest(ctx1, { requestId: 'req-1', estimatedInputTokens: 1000 });
  r1AfterPriceChange.settle({ requestId: 'req-1', source: 'relay', inputTokens: 100_000, outputTokens: 20_000, cacheReported: false });

  // 切换 CNY 计费模型（Worker 返工归属同一个 logicalTaskId）
  currentCurrency = 'CNY';
  const r2 = ledger.reserveRequest({ ...ctx1, phase: 'fixing', modelId: 'm-cny' }, { requestId: 'req-2', estimatedInputTokens: 50_000, maxOutputTokens: 10_000 });
  // 50k*8/M + 10k*20/M = ¥0.60
  r2.settle({ requestId: 'req-2', source: 'relay', inputTokens: 50_000, outputTokens: 10_000, cacheReported: false });

  // 未知价格请求
  const r3 = ledger.reserveRequest({ ...ctx1, phase: 'reviewing', modelId: 'unknown-model' }, { requestId: 'req-3', estimatedInputTokens: 1000 });
  r3.settle({ requestId: 'req-3', source: 'relay', inputTokens: 1000, outputTokens: 500, cacheReported: false });

  const snap = ledger.snapshot('workflow:r1');
  const summary = snap?.used.costSummary;
  assert.ok(summary);
  // USD：100k*10/M + 20k*20/M = $1.40（仍使用冻结旧价 10/20，未受 999 新价影响！）
  assert.equal(summary.byCurrency.USD.total, 1.4);
  assert.equal(summary.byCurrency.CNY.total, 0.6);
  assert.equal(summary.unknownRequests, 1);
  assert.equal(summary.status, 'partial');
  // 验证总账 === 各阶段明细之和（无父子重复计算）
  const breakdowns = ledger.breakdowns('workflow:r1');
  const sumUsd = breakdowns.reduce((acc, b) => acc + (b.costSummary?.byCurrency.USD?.total ?? 0), 0);
  const sumCny = breakdowns.reduce((acc, b) => acc + (b.costSummary?.byCurrency.CNY?.total ?? 0), 0);
  assert.equal(Math.round(sumUsd * 1_000_000) / 1_000_000, 1.4);
  assert.equal(Math.round(sumCny * 1_000_000) / 1_000_000, 0.6);

  // 未提供汇率时绝不直接相加；提供明确汇率后标 estimated=true
  const converted = attachConvertedCostEstimate(summary, 'CNY', [
    { from: 'USD', to: 'CNY', rate: 7.2, updatedAt: '2026-12-29T00:00:00Z', source: 'test-rate' },
  ]);
  assert.equal(converted.convertedEstimate?.estimated, true);
  assert.equal(converted.convertedEstimate?.total, Math.round((1.4 * 7.2 + 0.6) * 1_000_000) / 1_000_000);

  // 会话级汇总与新轮次不混淆上一轮
  const currentTurn = ledger.sessionCostSummary('s1', 't1');
  assert.equal(currentTurn.sessionCostSummary.byCurrency.USD.total, 1.4);
  assert.equal(currentTurn.turnCostSummary.byCurrency.USD.total, 1.4);
  const newTurn = ledger.sessionCostSummary('s1', 't-new-empty');
  assert.equal(Object.keys(newTurn.turnCostSummary.byCurrency).length, 0, '新轮次绝不把上一轮当成本轮');
});

test('端到端 HTTP/SSE 回归：本轮费用在完成、多轮、重启、切会话及无 usage 新轮次中严格一致且不重复计费', { timeout: 30_000 }, async t => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  let requestIndex = 0;
  let releasePendingTurn = null;
  let notifyTurn3Entered = null;
  const turn3Entered = new Promise(resolve => { notifyTurn3Entered = resolve; });

  // 本地模拟 OpenAI-compatible SSE 服务：第 1/2 轮上报 100k 输入 / 40k 缓存 / 10k 输出；第 3 轮挂起后直接返回无正文无 usage 的 HTTP 500。
  const mockServer = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    const current = ++requestIndex;
    if (current === 3) {
      notifyTurn3Entered?.();
      await new Promise(resolve => { releasePendingTurn = resolve; });
    }
    if (current >= 3) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock turn3 upstream failure without usage' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const write = (choices, usage) => res.write('data: ' + JSON.stringify({
      id: `mock-completion-${current}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock-cny-model',
      choices,
      ...(usage ? { usage } : {}),
    }) + '\n\n');
    write([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]);
    write([{ index: 0, delta: { content: `第 ${current} 轮回复` }, finish_reason: null }]);
    write([{ index: 0, delta: {}, finish_reason: 'stop' }]);
    write([], {
      prompt_tokens: 100_000,
      completion_tokens: 10_000,
      total_tokens: 110_000,
      prompt_tokens_details: { cached_tokens: 40_000 },
    });
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));

  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-turn-cost-http-')));
  let runtime;
  const sseControllers = [];
  t.after(async () => {
    releasePendingTurn?.();
    for (const ac of sseControllers) ac.abort();
    await runtime?.close();
    await new Promise(resolve => mockServer.close(resolve));
    mockServer.closeAllConnections?.();
    rmSync(home, { recursive: true, force: true });
  });

  const makeApi = rt => async (path, method = 'GET', body) => {
    const response = await fetch(rt.config.baseUrl + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + rt.config.token,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return response.json();
  };

  /** 连接真实 SSE 流，按事件名收集帧，供断言 turn_started / turn_metrics / turn_completed。 */
  const openSse = async (rt, sessionId) => {
    const controller = new AbortController();
    sseControllers.push(controller);
    const events = [];
    const response = await fetch(`${rt.config.baseUrl}/sessions/${sessionId}/stream`, {
      headers: { Authorization: 'Bearer ' + rt.config.token, Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            let type = 'message';
            let dataLine = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) type = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
            }
            if (!dataLine) continue;
            try {
              events.push({ type, data: JSON.parse(dataLine) });
            } catch {
              // 忽略非 JSON 心跳帧
            }
          }
        }
      } catch (err) {
        if (err?.name !== 'AbortError') throw err;
      }
    })();
    const waitFor = async (predicate, label) => {
      for (let i = 0; i < 400; i++) {
        const hit = events.find(predicate);
        if (hit) return hit;
        await delay(20);
      }
      throw new Error(`等待 SSE 事件超时：${label}（已收到：${events.map(e => e.type).join(', ')}）`);
    };
    const close = async () => {
      controller.abort();
      await pump.catch(() => {});
    };
    return { events, waitFor, close };
  };

  const countSettled = (sid, turnId) => {
    const inspectStore = new Store(home);
    try {
      const ledgers = inspectStore.listSessionTaskBudgetLedgers(sid);
      return ledgers.reduce((sum, rec) => {
        const entries = Object.values(rec.settledRequests ?? {});
        return sum + (turnId ? entries.filter(item => item.turnId === turnId).length : entries.length);
      }, 0);
    } finally {
      inspectStore.close();
    }
  };

  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [] });
  let api = makeApi(runtime);

  const createdProvider = await api('/models', 'POST', {
    name: '本地模拟计费',
    apiType: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${mockServer.address().port}/v1`,
    apiKey: 'sk-local-mock',
    models: ['mock-cny-model'],
    isDefault: true,
  });
  assert.equal(createdProvider.code, 0, createdProvider.message);
  const providerId = createdProvider.data.id;

  // 自定义 CNY 价格：输入 10 / 输出 20 / 缓存读 2（每百万）
  // 100k 输入含 40k 缓存命中 + 10k 输出 => 60k*10/M + 40k*2/M + 10k*20/M = 0.60 + 0.08 + 0.20 = 0.88 CNY
  const updatedPricing = await api(`/models/${providerId}/pricing`, 'PUT', {
    modelId: 'mock-cny-model',
    currency: 'CNY',
    billingMode: 'payg',
    inputPerMillion: 10,
    outputPerMillion: 20,
    cacheReadPerMillion: 2,
  });
  assert.equal(updatedPricing.code, 0, updatedPricing.message);

  const sessionARes = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID, title: '主会话A' });
  const sessionBRes = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID, title: '空会话B' });
  assert.equal(sessionARes.code, 0, sessionARes.message);
  assert.equal(sessionBRes.code, 0, sessionBRes.message);
  const sessionA = sessionARes.data.id;
  const sessionB = sessionBRes.data.id;

  let sse = await openSse(runtime, sessionA);

  // 第 1 轮：本轮 ¥0.88 / 累计 ¥0.88
  const turn1Start = await api(`/sessions/${sessionA}/messages`, 'POST', {
    content: '第一轮测试', harnessId: 'creaone-native',
  });
  assert.equal(turn1Start.code, 0, turn1Start.message);
  const turn1Done = await sse.waitFor(
    e => e.type === 'turn_completed' && e.data?.turnId === turn1Start.data.turnId,
    'turn1 turn_completed',
  );
  assert.equal(turn1Done.data.stats.turnCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(turn1Done.data.stats.sessionCostSummary?.byCurrency?.CNY?.total, 0.88);
  const turn1Metrics = [...sse.events].reverse().find(
    e => e.type === 'turn_metrics' && e.data?.turnId === turn1Start.data.turnId,
  );
  assert.equal(turn1Metrics?.data?.stats?.turnCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(turn1Metrics?.data?.stats?.sessionCostSummary?.byCurrency?.CNY?.total, 0.88);

  const list1 = await api('/sessions');
  const rowA1 = list1.data.find(s => s.id === sessionA);
  const rowB1 = list1.data.find(s => s.id === sessionB);
  const detailA1 = await api(`/sessions/${sessionA}`);
  assert.equal(rowA1.stats.turnCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(rowA1.stats.sessionCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(detailA1.data.stats.turnCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(detailA1.data.stats.sessionCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(rowB1.stats.turnCostSummary, undefined);
  assert.equal(rowB1.stats.sessionCostSummary, undefined);
  assert.equal(countSettled(sessionA), 1, '第 1 轮结束后账本必须恰好 1 笔结算，禁止重复计费');

  // 第 2 轮：本轮 ¥0.88 / 累计 ¥1.76
  const turn2Start = await api(`/sessions/${sessionA}/messages`, 'POST', {
    content: '第二轮测试', harnessId: 'creaone-native',
  });
  assert.equal(turn2Start.code, 0, turn2Start.message);
  const turn2Done = await sse.waitFor(
    e => e.type === 'turn_completed' && e.data?.turnId === turn2Start.data.turnId,
    'turn2 turn_completed',
  );
  assert.equal(turn2Done.data.stats.turnCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(turn2Done.data.stats.sessionCostSummary?.byCurrency?.CNY?.total, 1.76);

  const list2 = await api('/sessions');
  const rowA2 = list2.data.find(s => s.id === sessionA);
  const detailA2 = await api(`/sessions/${sessionA}`);
  assert.equal(rowA2.stats.turnCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(rowA2.stats.sessionCostSummary?.byCurrency?.CNY?.total, 1.76);
  assert.equal(detailA2.data.stats.turnCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(detailA2.data.stats.sessionCostSummary?.byCurrency?.CNY?.total, 1.76);
  assert.equal(countSettled(sessionA), 2, '第 2 轮结束后账本必须恰好 2 笔结算，禁止重复计费');

  // 关闭并重启 runtime（验证重启与切会话保持最近完成值 0.88 / 1.76）
  await sse.close();
  await runtime.close();
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [] });
  api = makeApi(runtime);

  const listAfterRestart = await api('/sessions');
  const rowAAfterRestart = listAfterRestart.data.find(s => s.id === sessionA);
  const rowBAfterRestart = listAfterRestart.data.find(s => s.id === sessionB);
  const detailAAfterRestart = await api(`/sessions/${sessionA}`);
  const patchedA = await api(`/sessions/${sessionA}`, 'PATCH', { title: '主会话A-已重启' });
  assert.equal(rowAAfterRestart.stats.turnCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(rowAAfterRestart.stats.sessionCostSummary?.byCurrency?.CNY?.total, 1.76);
  assert.equal(detailAAfterRestart.data.stats.turnCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(detailAAfterRestart.data.stats.sessionCostSummary?.byCurrency?.CNY?.total, 1.76);
  assert.equal(patchedA.data.stats.turnCostSummary?.byCurrency?.CNY?.total, 0.88);
  assert.equal(patchedA.data.stats.sessionCostSummary?.byCurrency?.CNY?.total, 1.76);
  assert.equal(rowBAfterRestart.stats.turnCostSummary, undefined);
  assert.equal(rowBAfterRestart.stats.sessionCostSummary, undefined);

  // 第 3 轮：先验证执行中尚无 usage 时绝不返回上轮 0.88 或累计 1.76；再验证无 usage 完成后本轮仍为空
  sse = await openSse(runtime, sessionA);
  const turn3Start = await api(`/sessions/${sessionA}/messages`, 'POST', {
    content: '第三轮无usage测试', harnessId: 'creaone-native',
  });
  assert.equal(turn3Start.code, 0, turn3Start.message);
  await sse.waitFor(
    e => e.type === 'turn_started' && e.data?.turnId === turn3Start.data.turnId,
    'turn3 turn_started',
  );
  await turn3Entered;

  const listDuring3 = await api('/sessions');
  const rowADuring3 = listDuring3.data.find(s => s.id === sessionA);
  const detailADuring3 = await api(`/sessions/${sessionA}`);
  assert.equal(rowADuring3.stats.turnCostSummary, undefined, '第 3 轮执行中无 usage 时绝不能显示上轮金额');
  assert.equal(detailADuring3.data.stats.turnCostSummary, undefined, '第 3 轮执行中详情页绝不能显示上轮金额');
  assert.equal(rowADuring3.stats.sessionCostSummary?.byCurrency?.CNY?.total, 1.76);
  assert.equal(detailADuring3.data.stats.sessionCostSummary?.byCurrency?.CNY?.total, 1.76);
  assert.equal(countSettled(sessionA), 2, '第 3 轮尚无响应时账本应仍为 2 笔结算');

  releasePendingTurn?.();
  await sse.waitFor(
    e => e.type === 'turn_error' && e.data?.turnId === turn3Start.data.turnId,
    'turn3 turn_error',
  );

  const listAfter3 = await api('/sessions');
  const rowAAfter3 = listAfter3.data.find(s => s.id === sessionA);
  const detailAAfter3 = await api(`/sessions/${sessionA}`);
  assert.equal(rowAAfter3.stats.turnCostSummary?.byCurrency?.CNY, undefined, '第 3 轮无 usage 失败后绝不能回退显示第 2 轮或累计金额');
  assert.equal(detailAAfter3.data.stats.turnCostSummary?.byCurrency?.CNY, undefined, '第 3 轮无 usage 失败后详情页绝不能回退显示第 2 轮或累计金额');
  assert.equal(rowAAfter3.stats.sessionCostSummary?.byCurrency?.CNY?.total, 1.76);
  assert.equal(detailAAfter3.data.stats.sessionCostSummary?.byCurrency?.CNY?.total, 1.76);
  assert.equal(countSettled(sessionA, turn1Start.data.turnId), 1, '第 1 轮必须恰好 1 笔结算，禁止重复计费');
  assert.equal(countSettled(sessionA, turn2Start.data.turnId), 1, '第 2 轮必须恰好 1 笔结算，禁止重复计费');
});

test('无 provider usage 但有流式正文时：来源标为 estimated、绝不标为 provider/exact、保留保守预算下界', { timeout: 25_000 }, async t => {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const mockServer = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const write = choices => res.write('data: ' + JSON.stringify({
      id: 'mock-no-usage-text',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock-no-usage-model',
      choices,
    }) + '\n\n');
    write([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]);
    write([{ index: 0, delta: { content: '这是一段无 usage 的流式输出内容' }, finish_reason: null }]);
    write([{ index: 0, delta: {}, finish_reason: 'stop' }]);
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-est-usage-')));
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await new Promise(resolve => mockServer.close(resolve));
    mockServer.closeAllConnections?.();
    rmSync(home, { recursive: true, force: true });
  });

  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [] });
  const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })).json();

  const createdProvider = await api('/models', 'POST', {
    name: '无usage模拟渠道',
    apiType: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${mockServer.address().port}/v1`,
    apiKey: 'sk-est-mock',
    models: ['mock-no-usage-model'],
    isDefault: true,
  });
  assert.equal(createdProvider.code, 0, createdProvider.message);
  const pricing = await api(`/models/${createdProvider.data.id}/pricing`, 'PUT', {
    modelId: 'mock-no-usage-model',
    currency: 'CNY',
    billingMode: 'payg',
    inputPerMillion: 10,
    outputPerMillion: 20,
    cacheReadPerMillion: 2,
  });
  assert.equal(pricing.code, 0, pricing.message);

  const sessRes = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID, title: '估算来源校验' });
  assert.equal(sessRes.code, 0, sessRes.message);
  const sessionId = sessRes.data.id;

  const startRes = await api(`/sessions/${sessionId}/messages`, 'POST', {
    content: '触发无 usage 回复', harnessId: 'creaone-native',
  });
  assert.equal(startRes.code, 0, startRes.message);

  let terminal;
  for (let i = 0; i < 300; i++) {
    const events = await api(`/sessions/${sessionId}/events`);
    terminal = events.data.find(ev => ev.payload?.turnId === startRes.data.turnId && ev.type === 'turn_completed');
    if (terminal) break;
    await delay(20);
  }
  assert.ok(terminal, '必须收到 turn_completed');

  const detail = await api(`/sessions/${sessionId}`);
  const turnCost = detail.data.stats.turnCostSummary;
  assert.ok(turnCost, '应包含估算费用汇总');
  assert.equal(turnCost.hasEstimated, true, '无 usage 正文估算必须标记 hasEstimated=true');
  assert.notEqual(turnCost.status, 'exact', '无 usage 正文估算绝不得标记为 exact');
  assert.equal(turnCost.status, 'partial', '缺少实报 inputTokens 应标记为 partial');

  const inspectStore = new Store(home);
  try {
    const ledgers = inspectStore.listSessionTaskBudgetLedgers(sessionId);
    assert.ok(ledgers.length >= 1, '应持久化任务账本');
    const settled = Object.values(ledgers[0].settledRequests ?? {});
    assert.equal(settled.length, 1);
    const req = settled[0];
    assert.equal(req.source, 'estimated', '来源必须标为 estimated，绝非 provider');
    assert.equal(req.usageEstimated, true, '必须标记 usageEstimated=true');
    assert.equal(req.hasUsage, false, '纯估算不得计入已实报 usage');
    assert.equal(req.costBreakdown?.usageEstimated, true);
    assert.equal(req.costBreakdown?.status, 'partial');
    assert.ok(req.costBreakdown?.missingFields?.includes('inputTokens'));
    assert.ok(ledgers[0].usageUnknownRequests >= 1, '保守预算应计入 usageUnknownRequests');
    assert.ok((ledgers[0].estimatedFallbackInputTokens ?? 0) > 0, '必须保留保守预算预估下界');
  } finally {
    inspectStore.close();
  }
});

test('P1-2 独立复现：历史汇率快照冻结展示，不随现时汇率变动改写历史金额', t => {
  const { store } = withStore(t);
  let currentUsdToCny = 7;
  const ledger = new TaskBudgetLedger({
    persistence: store,
    unifiedPricingResolver: () => ({
      currency: 'USD',
      billingMode: 'payg',
      inputPerMillion: 1_000_000,
      outputPerMillion: 0,
      source: 'provider_quote',
      verified: true,
    }),
    exchangeRateProvider: () => buildBidirectionalUsdCnyRates(currentUsdToCny, {
      updatedAt: '2026-12-30T00:00:00Z',
      effectiveDate: '2026-12-30',
      source: 'manual',
    }),
  });
  const ctx = {
    logicalTaskId: 'task-fx-snapshot',
    kind: 'chat_standard',
    sessionId: 'sess-fx-snapshot',
    turnId: 'turn-1',
    phase: 'main',
    harnessId: 'creaone-native',
    modelSource: 'creaone',
    providerId: 'p1',
    providerName: 'P1',
    modelId: 'm1',
    controlMode: 'enforced_pre_request',
  };

  // 第 1 笔：$1 在汇率 7 时结算并冻结快照
  const r1 = ledger.reserveRequest(ctx, { requestId: 'req-snap-1', estimatedInputTokens: 1, maxOutputTokens: 10 });
  r1.settle({ requestId: 'req-snap-1', source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });

  // 把现时汇率调为 8，验证 sessionCostSummary 与 snapshot 均坚持 ¥7（historical_snapshot）
  currentUsdToCny = 8;
  const ratesAt8 = buildBidirectionalUsdCnyRates(8, {
    updatedAt: '2026-12-31T00:00:00Z',
    effectiveDate: '2026-12-31',
    source: 'live',
  });
  const summaryAfter = ledger.sessionCostSummary('sess-fx-snapshot', 'turn-1', {
    targetCurrency: 'CNY',
    fallbackRates: ratesAt8,
  });
  assert.equal(summaryAfter.sessionCostSummary.convertedEstimate?.total, 7, '历史 $1 必须按冻结汇率 7 显示 ¥7');
  assert.equal(summaryAfter.sessionCostSummary.convertedEstimate?.rateBasis, 'historical_snapshot');
  assert.equal(summaryAfter.turnCostSummary.convertedEstimate?.total, 7);
  const snap = ledger.snapshot('task-fx-snapshot', { targetCurrency: 'CNY', fallbackRates: ratesAt8 });
  assert.equal(snap?.used.costSummary?.convertedEstimate?.total, 7);
  assert.equal(snap?.used.costSummary?.convertedEstimate?.rateBasis, 'historical_snapshot');

  // 验证混合口径（有快照 $1@7 + 无快照 $1@现时8 = ¥15，标 mixed）与纯无快照（¥8，标 current_reference）
  const mixed = computeHistoricalConvertedEstimate([
    {
      currency: 'USD', total: 1, inputCost: 1, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0,
      status: 'exact', billingMode: 'payg', source: 'provider_quote', verified: true,
      exchangeRatesSnapshot: buildBidirectionalUsdCnyRates(7, { updatedAt: '2026-12-30T00:00:00Z', source: 'manual' }),
    },
    {
      currency: 'USD', total: 1, inputCost: 1, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0,
      status: 'exact', billingMode: 'payg', source: 'provider_quote', verified: true,
    },
  ], 'CNY', ratesAt8);
  assert.equal(mixed?.total, 15);
  assert.equal(mixed?.rateBasis, 'mixed');

  const legacyOnly = computeHistoricalConvertedEstimate([
    {
      currency: 'USD', total: 1, inputCost: 1, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0,
      status: 'estimated', billingMode: 'payg', source: 'official', verified: false,
    },
  ], 'CNY', ratesAt8);
  assert.equal(legacyOnly?.total, 8);
  assert.equal(legacyOnly?.rateBasis, 'current_reference');
});

test('P1-6 / P2-1 / P2-2 独立复现：已派发后中止保留请求与未知费用，幂等计轮与 Worker load_skill 契约', t => {
  const { store } = withStore(t);
  const ledger = new TaskBudgetLedger({
    persistence: store,
    unifiedPricingResolver: () => ({
      currency: 'USD',
      billingMode: 'payg',
      inputPerMillion: 10,
      outputPerMillion: 20,
      source: 'provider_quote',
      verified: true,
    }),
  });
  const ctx = {
    logicalTaskId: 'task-abort-unknown',
    kind: 'chat_standard',
    sessionId: 'sess-abort-unknown',
    turnId: 'turn-abort',
    phase: 'main',
    harnessId: 'creaone-native',
    modelSource: 'creaone',
    providerId: 'p1',
    providerName: 'P1',
    modelId: 'm1',
    controlMode: 'enforced_pre_request',
  };

  // 已派发后未收到 usage 即被用户停止：调用 settle({ outcome: 'cancelled' }) 保留请求次数与未知费用状态
  const r = ledger.reserveRequest(ctx, { requestId: 'req-dispatched-abort', estimatedInputTokens: 100, maxOutputTokens: 100 });
  r.settle({
    requestId: 'req-dispatched-abort',
    source: 'provider',
    cacheReported: false,
    outcome: 'cancelled',
  });
  const snap = ledger.snapshot('task-abort-unknown');
  assert.equal(snap?.used.generationRequests, 1, '已派发后中止的请求必须计入请求次数');
  assert.equal(snap?.used.costSummary?.unknownRequests, 1, '无 usage 的已派发中止请求必须保留未知费用状态');

  // 源码级契约核对：避免回归到未区分派发状态的直接 cancel、全量 extraEnabledPluginIds、Worker manual_only 或重复计轮
  const agentLoopSrc = readFileSync(new URL('../src/runtime/agent-loop.ts', import.meta.url), 'utf8');
  assert.match(agentLoopSrc, /let requestDispatched = false;/u);
  assert.match(agentLoopSrc, /stepSignal\.throwIfAborted\(\);\s*requestDispatched = true;/u);
  assert.match(agentLoopSrc, /if \(!requestDispatched\) \{\s*budgetReservation\?\.cancel\(\);/u);
  assert.match(agentLoopSrc, /const countRoundOnce = \(\) => \{/u);
  assert.match(agentLoopSrc, /turn\.extraEnabledPluginIds = extraToolGroupPluginIds;/u);
  assert.doesNotMatch(agentLoopSrc, /request\.permissionCap, request\.botId, undefined, undefined, undefined, 'manual_only'/u);
  assert.doesNotMatch(agentLoopSrc, /if \(!worker\) \{\s*const loadSkillSpec = createLoadSkillToolSpec/u);
});

test('P1 独立复现：超过 512 笔结算明细淘汰后，原币种、冻结汇率换算、阶段/轮次汇总与重复结算去重全部守恒', t => {
  const { home, store } = withStore(t);
  const snapshot = createTaskBudgetSnapshotPersistence();
  let currentUsdToCny = 7;
  let provideRates = true;
  const makeLedger = (persistence) => new TaskBudgetLedger({
    persistence,
    defaultLimitOverride: () => ({
      maxGenerationRequests: 2000,
      maxTotalInputTokens: 1_000_000,
      maxUncachedInputTokens: 1_000_000,
      maxCostUsd: 2000,
    }),
    unifiedPricingResolver: () => ({
      currency: 'USD',
      billingMode: 'payg',
      inputPerMillion: 1_000_000,
      outputPerMillion: 0,
      source: 'provider_quote',
      verified: true,
    }),
    exchangeRateProvider: () => provideRates
      ? buildBidirectionalUsdCnyRates(currentUsdToCny, {
          updatedAt: '2026-12-30T00:00:00Z',
          effectiveDate: '2026-12-30',
          source: 'manual',
        })
      : [],
  });

  const ledger = makeLedger(snapshot.persistence);
  const baseCtx = {
    logicalTaskId: 'task-evict-513',
    kind: 'chat_standard',
    sessionId: 'sess-evict-513',
    turnId: 'turn-long',
    harnessId: 'creaone-native',
    modelSource: 'creaone',
    providerId: 'p1',
    providerName: 'P1',
    modelId: 'm1',
    controlMode: 'enforced_pre_request',
  };

  // 第 1 笔走 planning 阶段（稍后将成为最早被淘汰的旧阶段请求），第 2~512 笔走 main 阶段，全部 $1、冻结汇率 7
  for (let i = 1; i <= 512; i++) {
    const reqCtx = { ...baseCtx, phase: i === 1 ? 'planning' : 'main' };
    const r = ledger.reserveRequest(reqCtx, { requestId: `req-${i}`, estimatedInputTokens: 1, maxOutputTokens: 1 });
    r.settle({ requestId: `req-${i}`, source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  }

  const ratesAt8 = buildBidirectionalUsdCnyRates(8, {
    updatedAt: '2026-12-31T00:00:00Z',
    effectiveDate: '2026-12-31',
    source: 'live',
  });
  const at512 = ledger.sessionCostSummary('sess-evict-513', 'turn-long', { targetCurrency: 'CNY', fallbackRates: ratesAt8 });
  assert.equal(at512.sessionCostSummary.byCurrency.USD?.total, 512);
  assert.equal(at512.sessionCostSummary.convertedEstimate?.total, 3584);
  assert.equal(at512.sessionCostSummary.convertedEstimate?.rateBasis, 'historical_snapshot');

  // 第 513 笔：现时汇率调整为 8，触发淘汰第 1 笔（planning 阶段 $1@7）出有限 settledRequests 窗口
  currentUsdToCny = 8;
  const r513 = ledger.reserveRequest({ ...baseCtx, phase: 'main' }, { requestId: 'req-513', estimatedInputTokens: 1, maxOutputTokens: 1 });
  r513.settle({ requestId: 'req-513', source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });

  assert.ok(snapshot.saveCount() > 1000, '大批量淘汰夹具应使用快照适配器而非逐笔同步写 SQLite');
  const dbPersistence = guardTaskBudgetLedgerWrites(store, 2);
  snapshot.checkpointToStore(dbPersistence, 'task-evict-513');
  assert.equal(dbPersistence.writeCount(), 1, '筛查过程只允许单次 SQLite 迁移检查点');
  const persistedAfter513 = store.loadTaskBudgetLedger('task-evict-513');
  assert.equal(Object.keys(persistedAfter513?.settledRequests ?? {}).length, 512, '活跃明细窗口必须保持 512 不膨胀');
  assert.equal(persistedAfter513?.settledRequests?.['req-1'], undefined, '第 1 笔应已从活跃窗口淘汰');

  const snap513 = ledger.snapshot('task-evict-513', { targetCurrency: 'CNY', fallbackRates: ratesAt8 });
  assert.equal(snap513?.used.generationRequests, 513);
  assert.equal(snap513?.used.knownCostUsd, 513);
  assert.equal(snap513?.used.costSummary?.byCurrency.USD?.total, 513, '展示原币种费用必须完整等于 513');
  assert.equal(snap513?.used.costSummary?.convertedEstimate?.total, 3592, '512*7 + 1*8 = 3592，被淘汰的第 1 笔保持 ¥7 不被挤掉或改写');
  assert.equal(snap513?.used.costSummary?.convertedEstimate?.rateBasis, 'historical_snapshot');

  const session513 = ledger.sessionCostSummary('sess-evict-513', 'turn-long', { targetCurrency: 'CNY', fallbackRates: ratesAt8 });
  assert.equal(session513.sessionCostSummary.byCurrency.USD?.total, 513);
  assert.equal(session513.sessionCostSummary.convertedEstimate?.total, 3592);
  assert.equal(session513.turnCostSummary.byCurrency.USD?.total, 513, '同轮次超 512 笔累计同样不得少计');
  assert.equal(session513.turnCostSummary.convertedEstimate?.total, 3592);

  // 阶段级汇总：被完全淘汰出活跃窗口的 planning 阶段仍保留 $1，main 阶段为 $512
  const bds = ledger.breakdowns('task-evict-513');
  const planning = bds.find(b => b.phase === 'planning');
  const main = bds.find(b => b.phase === 'main');
  assert.equal(planning?.costSummary?.byCurrency.USD?.total, 1, '已全部淘汰的 planning 阶段费用不得归零');
  assert.equal(main?.costSummary?.byCurrency.USD?.total, 512);

  // 重复结算校验：内存态与重启重新加载后，重放已淘汰的 req-1 必须被幂等拦截
  const replayMem = ledger.reserveRequest({ ...baseCtx, phase: 'planning' }, { requestId: 'req-1', estimatedInputTokens: 1, maxOutputTokens: 1 });
  replayMem.settle({ requestId: 'req-1', source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  assert.equal(ledger.snapshot('task-evict-513')?.used.generationRequests, 513, '内存态重放已淘汰 req-1 不得双计');
  assert.equal(ledger.snapshot('task-evict-513')?.used.costSummary?.byCurrency.USD?.total, 513);

  const reopenedStore = new Store(home);
  try {
    const reopenedPersistence = guardTaskBudgetLedgerWrites(reopenedStore, 4);
    const reloadedLedger = makeLedger(reopenedPersistence);
    const replayDisk = reloadedLedger.reserveRequest({ ...baseCtx, phase: 'planning' }, { requestId: 'req-1', estimatedInputTokens: 1, maxOutputTokens: 1 });
    replayDisk.settle({ requestId: 'req-1', source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });
    const afterReload = reloadedLedger.snapshot('task-evict-513', { targetCurrency: 'CNY', fallbackRates: ratesAt8 });
    assert.equal(afterReload?.used.generationRequests, 513, '重启后重放已淘汰 req-1 不得双计');
    assert.equal(afterReload?.used.costSummary?.byCurrency.USD?.total, 513);
    assert.equal(afterReload?.used.costSummary?.convertedEstimate?.total, 3592);
    assert.ok(reopenedPersistence.writeCount() <= 4);
  } finally {
    reopenedStore.close();
  }

  // 验证无快照记录被淘汰后标注为 mixed 并走 fallbackRates
  const mixedSnapshot = createTaskBudgetSnapshotPersistence();
  const mixedLedger = makeLedger(mixedSnapshot.persistence);
  const mixedCtx = { ...baseCtx, logicalTaskId: 'task-evict-mixed', sessionId: 'sess-evict-mixed', turnId: 'turn-mixed', phase: 'main' };
  provideRates = false;
  const rm1 = mixedLedger.reserveRequest(mixedCtx, { requestId: 'm-1', estimatedInputTokens: 1, maxOutputTokens: 1 });
  rm1.settle({ requestId: 'm-1', source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  provideRates = true;
  currentUsdToCny = 7;
  for (let i = 2; i <= 513; i++) {
    const r = mixedLedger.reserveRequest(mixedCtx, { requestId: `m-${i}`, estimatedInputTokens: 1, maxOutputTokens: 1 });
    r.settle({ requestId: `m-${i}`, source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  }
  const mixedSnap = mixedLedger.snapshot('task-evict-mixed', { targetCurrency: 'CNY', fallbackRates: ratesAt8 });
  assert.equal(mixedSnap?.used.costSummary?.byCurrency.USD?.total, 513);
  assert.equal(mixedSnap?.used.costSummary?.convertedEstimate?.total, 512 * 7 + 1 * 8);
  assert.equal(mixedSnap?.used.costSummary?.convertedEstimate?.rateBasis, 'mixed');
  assert.ok(mixedSnapshot.saveCount() > 1000, 'mixed 大批量夹具不得逐笔同步写 SQLite');
});

test('P1 独立复现：归档后未知费用补报、更权威结算覆盖与重复事件拦截（含重启后补报）', t => {
  const { home, store } = withStore(t);
  let currentUsdToCny = 7;
  const makeLedger = (persistence) => new TaskBudgetLedger({
    persistence,
    defaultLimitOverride: () => ({
      maxGenerationRequests: 2000,
      maxTotalInputTokens: 1_000_000,
      maxUncachedInputTokens: 1_000_000,
      maxCostUsd: 2000,
    }),
    unifiedPricingResolver: () => ({
      currency: 'USD',
      billingMode: 'payg',
      inputPerMillion: 1_000_000,
      outputPerMillion: 0,
      source: 'provider_quote',
      verified: true,
    }),
    exchangeRateProvider: () => buildBidirectionalUsdCnyRates(currentUsdToCny, {
      updatedAt: '2026-12-30T00:00:00Z',
      effectiveDate: '2026-12-30',
      source: 'manual',
    }),
  });
  const ratesAt8 = buildBidirectionalUsdCnyRates(8, {
    updatedAt: '2026-12-31T00:00:00Z',
    effectiveDate: '2026-12-31',
    source: 'live',
  });
  const baseCtx = {
    kind: 'chat_standard',
    harnessId: 'creaone-native',
    modelSource: 'creaone',
    providerId: 'p1',
    providerName: 'P1',
    modelId: 'm1',
    controlMode: 'enforced_pre_request',
  };

  // 1. 窗口内未知补报对照（10 笔）：$9 + unknown 1 -> $10 + unknown 0
  const l10 = makeLedger(store);
  const ctx10 = { ...baseCtx, logicalTaskId: 'task-backfill-10', sessionId: 'sess-bf-10', turnId: 'turn-bf-10', phase: 'main' };
  l10.reserveRequest(ctx10, { requestId: 'b-1', estimatedInputTokens: 1, maxOutputTokens: 1 })
    .settle({ requestId: 'b-1', source: 'provider', cacheReported: false, outcome: 'cancelled' });
  for (let i = 2; i <= 10; i++) {
    l10.reserveRequest(ctx10, { requestId: `b-${i}`, estimatedInputTokens: 1, maxOutputTokens: 1 })
      .settle({ requestId: `b-${i}`, source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  }
  const before10 = l10.snapshot('task-backfill-10');
  assert.equal(before10?.used.costSummary?.byCurrency.USD?.total, 9);
  assert.equal(before10?.used.costSummary?.unknownRequests, 1);

  l10.recordObservedUsage(ctx10, { requestId: 'b-1', source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  const after10 = l10.snapshot('task-backfill-10');
  assert.equal(after10?.used.generationRequests, 10);
  assert.equal(after10?.used.costSummary?.byCurrency.USD?.total, 10);
  assert.equal(after10?.used.costSummary?.unknownRequests, 0);
  assert.equal(after10?.used.costSummary?.status, 'exact');

  // 2. 超 512 笔归档后真实补报（513 笔 + 改汇率 8 + 关闭重开 Store 后补报第 1 笔）
  const backfillSnapshot = createTaskBudgetSnapshotPersistence();
  const l513 = makeLedger(backfillSnapshot.persistence);
  const ctx513 = { ...baseCtx, logicalTaskId: 'task-backfill-513', sessionId: 'sess-bf-513', turnId: 'turn-bf-513' };
  l513.reserveRequest({ ...ctx513, phase: 'planning' }, { requestId: 'bf-1', estimatedInputTokens: 1, maxOutputTokens: 1 })
    .settle({ requestId: 'bf-1', source: 'provider', cacheReported: false, outcome: 'cancelled' });
  for (let i = 2; i <= 513; i++) {
    l513.reserveRequest({ ...ctx513, phase: 'main' }, { requestId: `bf-${i}`, estimatedInputTokens: 1, maxOutputTokens: 1 })
      .settle({ requestId: `bf-${i}`, source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  }
  const before513 = l513.snapshot('task-backfill-513', { targetCurrency: 'CNY', fallbackRates: ratesAt8 });
  assert.equal(before513?.used.generationRequests, 513);
  assert.equal(before513?.used.costSummary?.byCurrency.USD?.total, 512);
  assert.equal(before513?.used.costSummary?.unknownRequests, 1);
  assert.ok(backfillSnapshot.saveCount() > 1000, '归档补报批量夹具不得逐笔同步写 SQLite');

  currentUsdToCny = 8;
  const backfillDbPersistence = guardTaskBudgetLedgerWrites(store, 2);
  backfillSnapshot.checkpointToStore(backfillDbPersistence, 'task-backfill-513');
  assert.equal(backfillDbPersistence.writeCount(), 1);
  const reopened = new Store(home);
  try {
    const reopenedPersistence = guardTaskBudgetLedgerWrites(reopened, 4);
    const reloaded = makeLedger(reopenedPersistence);
    reloaded.recordObservedUsage(
      { ...ctx513, phase: 'planning' },
      { requestId: 'bf-1', source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' },
    );
    const after513 = reloaded.snapshot('task-backfill-513', { targetCurrency: 'CNY', fallbackRates: ratesAt8 });
    assert.equal(after513?.used.generationRequests, 513, '补报不得增加请求次数');
    assert.equal(after513?.used.knownCostUsd, 513);
    assert.equal(after513?.used.costSummary?.byCurrency.USD?.total, 513, '归档后补报必须将总计更新为 $513');
    assert.equal(after513?.used.costSummary?.unknownRequests, 0, '未知项必须归零');
    assert.equal(after513?.used.costSummary?.status, 'exact');
    assert.equal(after513?.used.costSummary?.convertedEstimate?.total, 513 * 7, '补报仍应沿用第 1 笔当初冻结的汇率 7');
    assert.equal(after513?.used.costSummary?.convertedEstimate?.rateBasis, 'historical_snapshot');

    const sess513 = reloaded.sessionCostSummary('sess-bf-513', 'turn-bf-513', { targetCurrency: 'CNY', fallbackRates: ratesAt8 });
    assert.equal(sess513.turnCostSummary.byCurrency.USD?.total, 513);
    assert.equal(sess513.turnCostSummary.unknownRequests, 0);
    assert.equal(sess513.turnCostSummary.convertedEstimate?.total, 513 * 7);

    const planningBd = reloaded.breakdowns('task-backfill-513').find(b => b.phase === 'planning');
    assert.equal(planningBd?.costSummary?.byCurrency.USD?.total, 1, '旧 planning 阶段金额必须同步补正为 $1');
    assert.equal(planningBd?.costSummary?.unknownRequests, 0, '旧 planning 阶段未知项必须归零');

    // 再次重放相同的第 1 笔补报：必须被幂等拦截
    reloaded.recordObservedUsage(
      { ...ctx513, phase: 'planning' },
      { requestId: 'bf-1', source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' },
    );
    const afterDup = reloaded.snapshot('task-backfill-513');
    assert.equal(afterDup?.used.generationRequests, 513);
    assert.equal(afterDup?.used.costSummary?.byCurrency.USD?.total, 513);
    assert.ok(reopenedPersistence.writeCount() <= 4);
  } finally {
    reopened.close();
  }

  // 3. 超 512 笔归档后更权威来源覆盖（adapter $0.50 -> relay $1.00，以及低权威重复拦截）
  currentUsdToCny = 7;
  const authSnapshot = createTaskBudgetSnapshotPersistence();
  const lAuth = makeLedger(authSnapshot.persistence);
  const ctxAuth = { ...baseCtx, logicalTaskId: 'task-auth-513', sessionId: 'sess-auth-513', turnId: 'turn-auth-513', phase: 'main' };
  lAuth.recordObservedUsage(ctxAuth, { requestId: 'a-1', source: 'adapter', inputTokens: 0.5, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  for (let i = 2; i <= 513; i++) {
    lAuth.reserveRequest(ctxAuth, { requestId: `a-${i}`, estimatedInputTokens: 1, maxOutputTokens: 1 })
      .settle({ requestId: `a-${i}`, source: 'provider', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  }
  assert.equal(lAuth.snapshot('task-auth-513')?.used.costSummary?.byCurrency.USD?.total, 512.5);

  lAuth.recordObservedUsage(ctxAuth, { requestId: 'a-1', source: 'relay', inputTokens: 1, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  const afterAuth = lAuth.snapshot('task-auth-513', { targetCurrency: 'CNY', fallbackRates: ratesAt8 });
  assert.equal(afterAuth?.used.generationRequests, 513);
  assert.equal(afterAuth?.used.costSummary?.byCurrency.USD?.total, 513, '更高权威 relay 覆盖应将 $512.50 精准校正为 $513');
  assert.equal(afterAuth?.used.costSummary?.convertedEstimate?.total, 513 * 7);

  // 低权威 adapter/provider 重放不得覆盖已达终态的 relay 结算
  lAuth.recordObservedUsage(ctxAuth, { requestId: 'a-1', source: 'adapter', inputTokens: 2, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  lAuth.recordObservedUsage(ctxAuth, { requestId: 'a-1', source: 'provider', inputTokens: 3, outputTokens: 0, cacheReported: false, outcome: 'complete' });
  assert.equal(lAuth.snapshot('task-auth-513')?.used.costSummary?.byCurrency.USD?.total, 513);
  assert.equal(lAuth.snapshot('task-auth-513')?.used.generationRequests, 513);
  assert.ok(authSnapshot.saveCount() > 1000, '权威覆盖大批量夹具不得逐笔同步写 SQLite');
});
