import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { PromptCacheDiagnosticsStore } from '../src/runtime/prompt-cache-diagnostics.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import { TaskUsageTracker } from '../src/runtime/task-usage.ts';
import { Store } from '../src/storage/db.ts';
import {
  createTaskBudgetSnapshotPersistence,
  guardTaskBudgetLedgerWrites,
} from './fixtures/task-budget-snapshot-persistence.mjs';

test('P2-6：阶段明细、Agent/API 次数分离、加权缓存、零值与未上报区分、Relay+CLI 防重复累计', () => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-diag-'));
  const store = new Store(dir);
  const prefixStore = new PromptCacheDiagnosticsStore();
  const ledger = new TaskBudgetLedger({ persistence: store, prefixStore });
  try {
    const logicalTaskId = 'workflow:diag-1';
    ledger.ensureTask({ logicalTaskId, kind: 'workflow', runId: 'diag-1', sessionId: 's1' });
    // 1 次 Agent 执行内部包含多次 API 请求
    ledger.recordAgentExecution({ logicalTaskId, phase: 'planning', harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' });
    ledger.recordAgentExecution({ logicalTaskId, phase: 'implementing', harnessId: 'claude-code', modelSource: 'creaone', modelId: 'mimo-v2.6-flash' });

    // 规划请求：100,000 输入、90,000 缓存命中（90%）
    const r1 = ledger.reserveRequest(
      { logicalTaskId, phase: 'planning', stageId: 'st1', harnessId: 'claude-code', modelSource: 'creaone', modelId: 'mimo-v2.6-flash' },
      { requestId: 'req-1' },
    );
    r1.settle({ source: 'relay', inputTokens: 100_000, cacheReadInputTokens: 90_000, uncachedInputTokens: 10_000, outputTokens: 200, cacheReported: true, outcome: 'complete' });

    // 同一请求再被 CLI 上报一次 -> 必须被去重抑制！
    ledger.recordObservedUsage(
      { logicalTaskId, phase: 'planning', stageId: 'st1', harnessId: 'claude-code', modelSource: 'creaone', modelId: 'mimo-v2.6-flash' },
      { requestId: 'req-1', source: 'cli', inputTokens: 100_000, cacheReadInputTokens: 90_000, outputTokens: 200, cacheReported: true },
    );

    // 实现请求：10,000 输入、0 缓存命中（真实 0%）
    const r2 = ledger.reserveRequest(
      { logicalTaskId, phase: 'implementing', stageId: 'st2', harnessId: 'claude-code', modelSource: 'creaone', modelId: 'mimo-v2.6-flash' },
      { requestId: 'req-2' },
    );
    r2.settle({ source: 'relay', inputTokens: 10_000, cacheReadInputTokens: 0, uncachedInputTokens: 10_000, outputTokens: 500, cacheReported: true, outcome: 'complete' });

    // 返工请求：未上报缓存字段 -> 计入 totalInputTokens，但不拉低已上报加权缓存分母
    const r3 = ledger.reserveRequest(
      { logicalTaskId, phase: 'fixing', stageId: 'st3', harnessId: 'claude-code', modelSource: 'creaone', modelId: 'mimo-v2.6-flash' },
      { requestId: 'req-3' },
    );
    r3.settle({ source: 'relay', inputTokens: 50_000, outputTokens: 100, cacheReported: false, outcome: 'complete' });

    // 写入一条模拟前缀诊断（故意包含看似敏感的字符串以检验绝不泄漏原文）
    prefixStore.record({
      logicalTaskId,
      requestId: 'req-1',
      protocol: 'openai-chat-completions',
      phase: 'planning',
      modelId: 'mimo-v2.6-flash',
      body: {
        messages: [
          { role: 'system', content: 'SECRET_SOURCE_CODE_AND_sk-1234567890abcdef' },
          { role: 'user', content: 'Authorization: Bearer super-secret-token' },
        ],
      },
    });

    const snap = ledger.snapshot(logicalTaskId);
    assert.equal(snap.used.agentExecutions, 2);
    assert.equal(snap.used.generationRequests, 3, '重复 CLI 上报不得增加真实 API 请求数');
    assert.equal(snap.used.totalInputTokens, 160_000);
    assert.equal(snap.used.reportedInputTokens, 110_000);
    assert.equal(snap.used.cacheReadTokens, 90_000);
    // 加权命中率 = 90,000 / 110,000 = 81.8%（而非简单平均 (90%+0%)/2 = 45%）
    assert.equal(snap.used.cacheHitRate, 81.8);
    assert.equal(snap.used.cacheCoverage, 'partial');
    assert.equal(snap.used.knownCostUsd, null);
    assert.equal(snap.used.costStatus, 'unknown');

    const report = ledger.exportDiagnostics(logicalTaskId);
    const serialized = JSON.stringify(report);
    assert.doesNotMatch(serialized, /sk-1234567890abcdef|super-secret-token|SECRET_SOURCE_CODE/u, '诊断导出绝不得包含密钥、鉴权头或源码正文');
    assert.ok(report.requests.some(r => r.duplicateSuppressed === true), '应保留重复上报抑制记录');
    assert.equal(report.prefixDiagnostics.length, 1);
    assert.match(report.notice, /simulatedPrefixRatio/u);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-6b：未上报缓存与真实 0% 严格区分', () => {
  const ledger = new TaskBudgetLedger();
  // 全未上报 -> null / unknown
  ledger.recordObservedUsage(
    { logicalTaskId: 'unreported-task' },
    { requestId: 'u1', source: 'cli', inputTokens: 1000, outputTokens: 10, cacheReported: false },
  );
  assert.equal(ledger.snapshot('unreported-task').used.cacheHitRate, null);
  assert.equal(ledger.snapshot('unreported-task').used.cacheCoverage, 'unknown');

  // 显式上报 0 -> 0 / complete
  ledger.recordObservedUsage(
    { logicalTaskId: 'zero-task' },
    { requestId: 'z1', source: 'cli', inputTokens: 1000, cacheReadInputTokens: 0, uncachedInputTokens: 1000, outputTokens: 10, cacheReported: true },
  );
  assert.equal(ledger.snapshot('zero-task').used.cacheHitRate, 0);
  assert.equal(ledger.snapshot('zero-task').used.cacheCoverage, 'complete');
});

test('P2-6c：HTTP 路由 /task-budgets/:id/limits 与 /increase 已下线返回 404，/diagnostics 正常响应', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-budget-api-'));
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [] });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const missing = await fetch(`${runtime.config.baseUrl}/task-budgets/non-existent/diagnostics`, {
    headers: { Authorization: `Bearer ${runtime.config.token}` },
  });
  assert.equal(missing.status, 404);
  const removedLimits = await fetch(`${runtime.config.baseUrl}/task-budgets/non-existent/limits`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxCostUsd: 1 }),
  });
  assert.equal(removedLimits.status, 404);
  const removedInc = await fetch(`${runtime.config.baseUrl}/task-budgets/non-existent/increase`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ addedCostUsd: 1 }),
  });
  assert.equal(removedInc.status, 404);
});

test('阶段缓存计数器持久化、补报不漂移、冻结汇率透传与纯统计模式一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-usage-consistency-'));
  const store = new Store(dir);
  const frozenRate = { from: 'USD', to: 'CNY', rate: 7.0, updatedAt: '2026-12-30T00:00:00Z', source: 'manual' };
  const liveRate = { from: 'USD', to: 'CNY', rate: 8.0, updatedAt: '2026-12-31T00:00:00Z', source: 'live' };
  let activeRates = [frozenRate];
  const makeLedger = () => new TaskBudgetLedger({
    persistence: store,
    unifiedPricingResolver: () => ({
      currency: 'USD',
      billingMode: 'payg',
      inputPerMillion: 10,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      source: 'provider_quote',
      verified: true,
    }),
    exchangeRateProvider: () => activeRates,
  });

  try {
    const logicalTaskId = 'chat:consistency-1';
    const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id, title: '口径一致性验证' }).id;
    const ledger1 = makeLedger();
    ledger1.ensureTask(
      { logicalTaskId, kind: 'chat', sessionId, turnId: 't1', phase: 'main', modelId: 'model-a' },
      { maxCostUsd: 1.5 },
    );

    // 请求 1（主对话）：已上报缓存 100,000 输入 / 80,000 命中（80%），冻结汇率 7.0
    const r1 = ledger1.reserveRequest(
      { logicalTaskId, sessionId, turnId: 't1', phase: 'main', modelId: 'model-a' },
      { requestId: 'c-req-1' },
    );
    r1.settle({
      source: 'relay',
      inputTokens: 100_000,
      cacheReadInputTokens: 80_000,
      uncachedInputTokens: 20_000,
      outputTokens: 500,
      cacheReported: true,
      outcome: 'complete',
    });

    // 请求 2（同一主对话阶段）：未上报缓存 50,000 输入，不得拉低该阶段加权命中率分母
    const r2 = ledger1.reserveRequest(
      { logicalTaskId, sessionId, turnId: 't1', phase: 'main', modelId: 'model-a' },
      { requestId: 'c-req-2' },
    );
    r2.settle({
      source: 'cli',
      inputTokens: 50_000,
      outputTokens: 200,
      cacheReported: false,
      outcome: 'complete',
    });

    // 切换现时汇率到 8.0 并模拟进程重启重建账本
    activeRates = [liveRate];
    const ledger2 = makeLedger();
    const beforeFollowup = ledger2.breakdowns(logicalTaskId).find(item => item.phase === 'main');
    assert.ok(beforeFollowup);
    assert.equal(beforeFollowup.cacheCoverage, 'partial');
    assert.equal(beforeFollowup.reportedInputTokens, 100_000);
    assert.equal(beforeFollowup.cacheHitRate, 80);

    // 同 requestId 补报请求 2 的真实缓存（10,000 命中）-> 阶段与顶层必须同步收敛到 90,000 / 150,000 = 60%
    ledger2.recordObservedUsage(
      { logicalTaskId, sessionId, turnId: 't1', phase: 'main', modelId: 'model-a' },
      {
        requestId: 'c-req-2',
        source: 'relay',
        inputTokens: 50_000,
        cacheReadInputTokens: 10_000,
        uncachedInputTokens: 40_000,
        outputTokens: 200,
        cacheReported: true,
      },
    );

    const snap = ledger2.snapshot(logicalTaskId, { targetCurrency: 'CNY', fallbackRates: activeRates });
    const mainBreakdown = ledger2.breakdowns(logicalTaskId, { targetCurrency: 'CNY', fallbackRates: activeRates })
      .find(item => item.phase === 'main');
    const diag = ledger2.exportDiagnostics(logicalTaskId);
    assert.equal(snap.used.cacheCoverage, 'complete');
    assert.equal(snap.used.reportedInputTokens, 150_000);
    assert.equal(snap.used.cacheHitRate, 60);
    assert.equal(mainBreakdown.cacheCoverage, 'complete');
    assert.equal(mainBreakdown.reportedInputTokens, 150_000);
    assert.equal(mainBreakdown.cacheHitRate, 60);
    assert.equal(diag.budget.used.totalInputTokens, snap.used.totalInputTokens);
    assert.equal(diag.breakdowns[0].cacheHitRate, 60);

    // 验证 TaskUsageTracker 透传冻结汇率快照：请求 1 与请求 2 首次结算均在汇率 7.0 时发生，补报后仍冻结为 7.0（(0.2 + 0.4) * 7 = 4.2）
    const tracker = new TaskUsageTracker({
      store,
      publish() {},
      budgetLedger: ledger2,
      resolveCostConversion: () => ({ targetCurrency: 'CNY', fallbackRates: activeRates }),
    });
    tracker.bindLogicalTask({ sessionId, turnId: 't1' }, logicalTaskId);
    store.saveTaskUsage({
      sessionId, turnId: 't1', calls: 1, inputTokens: 50_000, outputTokens: 200, partialCalls: 0,
      sources: { external: { calls: 1, inputTokens: 50_000, outputTokens: 200, partialCalls: 0 } },
      elapsedMs: 1200, running: false, waiting: false, tokenLimit: 0, timeLimitMs: 0, tokenIncrement: 0, timeIncrementMs: 0, revision: 1,
    });
    const [usageRow] = tracker.list(sessionId);
    assert.equal(usageRow.budget.used.totalInputTokens, 150_000, '账本累计应与本轮 50,000 分离');
    assert.equal(usageRow.inputTokens, 50_000, '本轮输入保持原值');
    assert.equal(usageRow.budget.used.costSummary.convertedEstimate.currency, 'CNY');
    assert.equal(usageRow.budget.used.costSummary.convertedEstimate.rateBasis, 'historical_snapshot');
    assert.equal(usageRow.budget.used.costSummary.convertedEstimate.total, 4.2, '补报不得把首次冻结汇率 7.0 改写成现时汇率 8.0');

    // 新增在汇率 8.0 时发生的请求 3（100,000 未命中 -> $1.00 * 8 = ¥8.00），验证多笔冻结汇率严格叠加为 4.2 + 8.0 = 12.2
    const r3 = ledger2.reserveRequest(
      { logicalTaskId, sessionId, turnId: 't2', phase: 'followup', modelId: 'model-a' },
      { requestId: 'c-req-3' },
    );
    r3.settle({
      source: 'relay',
      inputTokens: 400_000,
      cacheReadInputTokens: 300_000,
      uncachedInputTokens: 100_000,
      outputTokens: 300,
      cacheReported: true,
      outcome: 'complete',
    });
    const [usageRowAfter] = tracker.list(sessionId);
    assert.equal(usageRowAfter.budget.used.costSummary.convertedEstimate.rateBasis, 'historical_snapshot');
    assert.equal(usageRowAfter.budget.used.costSummary.convertedEstimate.total, 12.2);
    const ledgerSnap = ledger2.snapshot(logicalTaskId);
    assert.equal(ledgerSnap.status, 'ok', '已移除本地费用/Token 预算暂停，账本始终保持 ok 纯统计');
    assert.equal(ledgerSnap.limitsConfigured, false);
    assert.equal(ledgerSnap.limits.maxCostUsd, null);
    assert.equal(ledgerSnap.limits.maxTotalInputTokens, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1a：513 笔同阶段超窗淘汰后阶段人民币费用保留历史冻结汇率并在补报时差额校正', () => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-p1-1a-'));
  const store = new Store(dir);
  const snapshot = createTaskBudgetSnapshotPersistence();
  const rate7 = { from: 'USD', to: 'CNY', rate: 7.0, updatedAt: '2026-12-30T00:00:00Z', source: 'manual' };
  const rate8 = { from: 'USD', to: 'CNY', rate: 8.0, updatedAt: '2026-12-31T00:00:00Z', source: 'live' };
  let activeRates = [rate7];
  const makeLedger = persistence => new TaskBudgetLedger({
    persistence,
    unifiedPricingResolver: () => ({
      currency: 'USD',
      billingMode: 'payg',
      inputPerMillion: 1000, // 1000 tok = $1.00
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      source: 'provider_quote',
      verified: true,
    }),
    exchangeRateProvider: () => activeRates,
  });

  try {
    const logicalTaskId = 'chat:p1-1a-513';
    const ledger1 = makeLedger(snapshot.persistence);
    ledger1.ensureTask(
      { logicalTaskId, kind: 'chat', sessionId: 's-p1-1a', turnId: 't1', phase: 'main', modelId: 'model-x' },
      { maxGenerationRequests: 1000, maxTotalInputTokens: 10_000_000, maxUncachedInputTokens: 10_000_000 },
    );
    // 同一阶段连续结算 513 笔各 $1（冻结汇率 7.0），第 1 笔用可校正来源 cli，确保超窗淘汰后仍支持补报校正
    for (let i = 1; i <= 513; i++) {
      const r = ledger1.reserveRequest(
        { logicalTaskId, sessionId: 's-p1-1a', turnId: 't1', phase: 'main', modelId: 'model-x' },
        { requestId: `r-${i}` },
      );
      r.settle({
        source: i === 1 ? 'cli' : 'relay',
        inputTokens: 1000,
        uncachedInputTokens: 1000,
        cacheReadInputTokens: 0,
        outputTokens: 0,
        cacheReported: true,
        outcome: 'complete',
      });
    }

    // 切换现时汇率到 8.0 并模拟进程重启重建账本
    assert.ok(snapshot.saveCount() > 1000, '513 笔快照夹具不得逐笔同步写 SQLite');
    activeRates = [rate8];
    const guardedStore = guardTaskBudgetLedgerWrites(store, 8);
    snapshot.checkpointToStore(guardedStore, logicalTaskId);
    const ledger2 = makeLedger(guardedStore);
    const conv = { targetCurrency: 'CNY', fallbackRates: activeRates };
    const snap = ledger2.snapshot(logicalTaskId, conv);
    const [phase] = ledger2.breakdowns(logicalTaskId, conv);
    assert.equal(snap.used.costSummary.convertedEstimate.rateBasis, 'historical_snapshot');
    assert.equal(snap.used.costSummary.convertedEstimate.total, 3591, '顶部 513 * $1 * 7 = ¥3,591');
    assert.equal(phase.costSummary.convertedEstimate.rateBasis, 'historical_snapshot');
    assert.equal(phase.costSummary.convertedEstimate.total, 3591, '阶段不得丢失历史汇率退化为 ¥4,104');

    // 对已淘汰的第 1 笔发起更权威来源 relay 补报（$1 -> $2），验证阶段与顶部同步差额校正为 ¥3,598
    ledger2.recordObservedUsage(
      { logicalTaskId, sessionId: 's-p1-1a', turnId: 't1', phase: 'main', modelId: 'model-x' },
      {
        requestId: 'r-1',
        source: 'relay',
        inputTokens: 2000,
        uncachedInputTokens: 2000,
        cacheReadInputTokens: 0,
        outputTokens: 0,
        cacheReported: true,
      },
    );
    const snapAfter = ledger2.snapshot(logicalTaskId, conv);
    const [phaseAfter] = ledger2.breakdowns(logicalTaskId, conv);
    assert.equal(snapAfter.used.costSummary.convertedEstimate.rateBasis, 'historical_snapshot');
    assert.equal(snapAfter.used.costSummary.convertedEstimate.total, 3598);
    assert.equal(phaseAfter.costSummary.convertedEstimate.rateBasis, 'historical_snapshot');
    assert.equal(phaseAfter.costSummary.convertedEstimate.total, 3598);
    assert.ok(guardedStore.writeCount() <= 8, '大批量淘汰夹具不得逐笔同步写 SQLite');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1b：旧账本多阶段均超窗且缺阶段级汇率归档时明确标为参考换算，绝不伪称 historical_snapshot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-p1-1b-'));
  const store = new Store(dir);
  const snapshot = createTaskBudgetSnapshotPersistence();
  const rate7 = { from: 'USD', to: 'CNY', rate: 7.0, updatedAt: '2026-12-30T00:00:00Z', source: 'manual' };
  const rate8 = { from: 'USD', to: 'CNY', rate: 8.0, updatedAt: '2026-12-31T00:00:00Z', source: 'live' };
  let activeRates = [rate7];
  const makeLedger = persistence => new TaskBudgetLedger({
    persistence,
    unifiedPricingResolver: () => ({
      currency: 'USD',
      billingMode: 'payg',
      inputPerMillion: 1000,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      source: 'provider_quote',
      verified: true,
    }),
    exchangeRateProvider: () => activeRates,
  });

  try {
    const logicalTaskId = 'chat:p1-1b-legacy';
    const ledger1 = makeLedger(snapshot.persistence);
    ledger1.ensureTask(
      { logicalTaskId, kind: 'chat', sessionId: 's-p1-1b', turnId: 't1', phase: 'main', modelId: 'model-x' },
      { maxGenerationRequests: 1000, maxTotalInputTokens: 10_000_000, maxUncachedInputTokens: 10_000_000 },
    );
    for (let i = 1; i <= 514; i++) {
      const phase = i <= 2 ? 'main' : 'followup';
      const r = ledger1.reserveRequest(
        { logicalTaskId, sessionId: 's-p1-1b', turnId: 't1', phase, modelId: 'model-x' },
        { requestId: `lb-${i}` },
      );
      r.settle({
        source: 'relay',
        inputTokens: 1000,
        uncachedInputTokens: 1000,
        cacheReadInputTokens: 0,
        outputTokens: 0,
        cacheReported: true,
        outcome: 'complete',
      });
    }

    // 模拟旧账本：删除阶段级冻结汇率归档账本，仅保留 archivedBreakdownCostSummaries
    assert.ok(snapshot.saveCount() > 1000, '514 笔快照夹具不得逐笔同步写 SQLite');
    const raw = snapshot.load(logicalTaskId);
    assert.ok(raw);
    delete raw.archivedBreakdownConversionLedgers;
    raw.archivedBreakdownCostSummaries['followup||1||model-x'] = structuredClone(raw.archivedBreakdownCostSummaries['main||1||model-x']);
    snapshot.save(raw);

    activeRates = [rate8];
    const guardedStore = guardTaskBudgetLedgerWrites(store, 4);
    snapshot.checkpointToStore(guardedStore, logicalTaskId);
    const ledger2 = makeLedger(guardedStore);
    const conv = { targetCurrency: 'CNY', fallbackRates: activeRates };
    const mainPhase = ledger2.breakdowns(logicalTaskId, conv).find(item => item.phase === 'main');
    assert.ok(mainPhase?.costSummary?.convertedEstimate);
    assert.notEqual(
      mainPhase.costSummary.convertedEstimate.rateBasis,
      'historical_snapshot',
      '旧账本多阶段缺失阶段级冻结汇率归档时严禁伪称 historical_snapshot',
    );
    assert.ok(guardedStore.writeCount() <= 4, '旧账本升级夹具只允许迁移检查点写 SQLite');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-2：旧账本升级并续发时阶段缓存分母纳入历史归档，绝不跳到 100%', () => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-p1-2-'));
  const store = new Store(dir);
  const snapshot = createTaskBudgetSnapshotPersistence();
  const makeLedger = persistence => new TaskBudgetLedger({ persistence });

  try {
    // 场景 A：单阶段超 512 笔淘汰，累计真实缓存率 80%（含已淘汰请求），升级后删除 breakdownCacheCounters 再续发
    const taskA = 'chat:p1-2-a';
    const l1 = makeLedger(snapshot.persistence);
    l1.ensureTask(
      { logicalTaskId: taskA, kind: 'chat', sessionId: 's-p1-2a', turnId: 't1', phase: 'main', modelId: 'model-c' },
      { maxGenerationRequests: 1000, maxTotalInputTokens: 100_000_000, maxUncachedInputTokens: 100_000_000 },
    );
    for (let i = 1; i <= 513; i++) {
      const r = l1.reserveRequest(
        { logicalTaskId: taskA, sessionId: 's-p1-2a', turnId: 't1', phase: 'main', modelId: 'model-c' },
        { requestId: `a-${i}` },
      );
      r.settle({
        source: 'relay',
        inputTokens: 1000,
        cacheReadInputTokens: 800,
        uncachedInputTokens: 200,
        outputTokens: 10,
        cacheReported: true,
        outcome: 'complete',
      });
    }
    assert.ok(snapshot.saveCount() > 1000, '场景 A 的 513 笔快照夹具不得逐笔同步写 SQLite');
    const rawA = snapshot.load(taskA);
    assert.ok(rawA);
    delete rawA.breakdownCacheCounters;
    for (const item of Object.values(rawA.breakdowns)) {
      delete item.cacheCoverage;
      delete item.reportedInputTokens;
    }
    snapshot.save(rawA);

    const guardedStore = guardTaskBudgetLedgerWrites(store, 8);
    snapshot.checkpointToStore(guardedStore, taskA);
    const l2 = makeLedger(guardedStore);
    const rA = l2.reserveRequest(
      { logicalTaskId: taskA, sessionId: 's-p1-2a', turnId: 't1', phase: 'main', modelId: 'model-c' },
      { requestId: 'a-514' },
    );
    rA.settle({
      source: 'relay',
      inputTokens: 1000,
      cacheReadInputTokens: 800,
      uncachedInputTokens: 200,
      outputTokens: 10,
      cacheReported: true,
      outcome: 'complete',
    });
    const phaseA = l2.breakdowns(taskA).find(item => item.phase === 'main');
    assert.equal(phaseA.cacheHitRate, 80, '升级并续发后阶段缓存率应保持 80%');
    assert.equal(phaseA.reportedInputTokens, 514_000);
    assert.equal(phaseA.cacheCoverage, 'complete');

    // 场景 B：多阶段同时存在已淘汰历史且混合上报/未上报，升级后删除 breakdownCacheCounters 再续发 -> 诚实保持 partial，绝不伪造 complete 或跳到 100%
    const taskB = 'chat:p1-2-b';
    const l3 = makeLedger(snapshot.persistence);
    l3.ensureTask(
      { logicalTaskId: taskB, kind: 'chat', sessionId: 's-p1-2b', turnId: 't1', phase: 'main', modelId: 'model-c' },
      { maxGenerationRequests: 1000, maxTotalInputTokens: 100_000_000, maxUncachedInputTokens: 100_000_000 },
    );
    for (let i = 1; i <= 520; i++) {
      const phase = i <= 4 ? (i <= 2 ? 'main' : 'followup') : 'main';
      const cacheReported = i !== 3; // 第 3 笔（followup 已淘汰）未上报缓存
      const r = l3.reserveRequest(
        { logicalTaskId: taskB, sessionId: 's-p1-2b', turnId: 't1', phase, modelId: 'model-c' },
        { requestId: `b-${i}` },
      );
      r.settle({
        source: 'relay',
        inputTokens: 1000,
        cacheReadInputTokens: cacheReported ? 800 : undefined,
        uncachedInputTokens: cacheReported ? 200 : 1000,
        outputTokens: 10,
        cacheReported,
        outcome: 'complete',
      });
    }
    assert.ok(snapshot.saveCount() > 2000, '场景 B 的 520 笔快照夹具不得逐笔同步写 SQLite');
    const rawB = snapshot.load(taskB);
    assert.ok(rawB);
    delete rawB.breakdownCacheCounters;
    for (const item of Object.values(rawB.breakdowns)) {
      delete item.cacheCoverage;
      delete item.reportedInputTokens;
    }
    snapshot.save(rawB);

    snapshot.checkpointToStore(guardedStore, taskB);
    const l4 = makeLedger(guardedStore);
    const rB = l4.reserveRequest(
      { logicalTaskId: taskB, sessionId: 's-p1-2b', turnId: 't1', phase: 'main', modelId: 'model-c' },
      { requestId: 'b-521' },
    );
    rB.settle({
      source: 'relay',
      inputTokens: 1000,
      cacheReadInputTokens: 800,
      uncachedInputTokens: 200,
      outputTokens: 10,
      cacheReported: true,
      outcome: 'complete',
    });
    const phaseBMain = l4.breakdowns(taskB).find(item => item.phase === 'main');
    const phaseBFollowup = l4.breakdowns(taskB).find(item => item.phase === 'followup');
    assert.ok(phaseBMain.cacheHitRate !== null && phaseBMain.cacheHitRate < 100, '多阶段淘汰升级后不得跳到 100%');
    assert.equal(phaseBMain.cacheCoverage, 'partial', '无法唯一还原历史时必须保持 partial，绝不伪造 complete');
    assert.equal(phaseBFollowup.cacheCoverage, 'unknown', 'followup 历史均已淘汰且无活跃样本时必须诚实显示 unknown');
    assert.equal(phaseBFollowup.cacheHitRate, null);
    assert.ok(guardedStore.writeCount() <= 8, '大批量迁移检查点之外不得逐笔同步写 SQLite');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧账本 513 笔升级后继续第 514 笔及补报：阶段与顶部冻结汇率归档严格守恒', () => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-legacy-513-514-'));
  const store = new Store(dir);
  const snapshot = createTaskBudgetSnapshotPersistence();
  const rate7 = { from: 'USD', to: 'CNY', rate: 7.0, updatedAt: '2026-12-30T00:00:00Z', source: 'manual' };
  const rate8 = { from: 'USD', to: 'CNY', rate: 8.0, updatedAt: '2026-12-31T00:00:00Z', source: 'live' };
  let activeRates = [rate7];
  const makeLedger = persistence => new TaskBudgetLedger({
    persistence,
    unifiedPricingResolver: () => ({
      currency: 'USD',
      billingMode: 'payg',
      inputPerMillion: 1000, // 1000 tok = $1.00
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      source: 'provider_quote',
      verified: true,
    }),
    exchangeRateProvider: () => activeRates,
  });

  try {
    // 场景 1：旧账本单归档阶段 513 笔（汇率 7）-> 删除 archivedBreakdownConversionLedgers 模拟旧格式 -> 升级加载 -> 续发 514/515 -> 补报第 1 笔
    const taskSingle = 'chat:legacy-513-single';
    const l1 = makeLedger(snapshot.persistence);
    l1.ensureTask(
      { logicalTaskId: taskSingle, kind: 'chat', sessionId: 's-leg-1', turnId: 't1', phase: 'main', modelId: 'model-x' },
      { maxGenerationRequests: 1000, maxTotalInputTokens: 10_000_000, maxUncachedInputTokens: 10_000_000 },
    );
    for (let i = 1; i <= 513; i++) {
      const r = l1.reserveRequest(
        { logicalTaskId: taskSingle, sessionId: 's-leg-1', turnId: 't1', phase: 'main', modelId: 'model-x' },
        { requestId: `ls-${i}` },
      );
      r.settle({
        source: i === 1 ? 'cli' : 'relay',
        inputTokens: 1000,
        uncachedInputTokens: 1000,
        cacheReadInputTokens: 0,
        outputTokens: 0,
        cacheReported: true,
        outcome: 'complete',
      });
    }
    assert.ok(snapshot.saveCount() > 1000, '场景 1 的 513 笔快照夹具不得逐笔同步写 SQLite');
    const rawSingle = snapshot.load(taskSingle);
    assert.ok(rawSingle);
    delete rawSingle.archivedBreakdownConversionLedgers;
    snapshot.save(rawSingle);

    // 升级后仍显示 ¥3,591
    const guardedSingle = guardTaskBudgetLedgerWrites(store, 8);
    snapshot.checkpointToStore(guardedSingle, taskSingle);
    const l2 = makeLedger(guardedSingle);
    const conv7 = { targetCurrency: 'CNY', fallbackRates: activeRates };
    assert.equal(l2.snapshot(taskSingle, conv7).used.costSummary.convertedEstimate.total, 3591);
    assert.equal(l2.breakdowns(taskSingle, conv7)[0].costSummary.convertedEstimate.total, 3591);

    // 继续第 514 笔（汇率 7，$1）-> 顶部与阶段必须同时变为 ¥3,598
    const r514 = l2.reserveRequest(
      { logicalTaskId: taskSingle, sessionId: 's-leg-1', turnId: 't1', phase: 'main', modelId: 'model-x' },
      { requestId: 'ls-514' },
    );
    r514.settle({
      source: 'relay',
      inputTokens: 1000,
      uncachedInputTokens: 1000,
      cacheReadInputTokens: 0,
      outputTokens: 0,
      cacheReported: true,
      outcome: 'complete',
    });
    assert.equal(l2.snapshot(taskSingle, conv7).used.costSummary.convertedEstimate.total, 3598);
    assert.equal(l2.breakdowns(taskSingle, conv7)[0].costSummary.convertedEstimate.total, 3598);
    assert.equal(l2.breakdowns(taskSingle, conv7)[0].costSummary.convertedEstimate.rateBasis, 'historical_snapshot');

    // 切现时汇率 8 继续第 515 笔（$1 -> ¥8）-> 顶部与阶段同步为 ¥3,606（historical_snapshot）
    activeRates = [rate8];
    const conv8 = { targetCurrency: 'CNY', fallbackRates: activeRates };
    const r515 = l2.reserveRequest(
      { logicalTaskId: taskSingle, sessionId: 's-leg-1', turnId: 't1', phase: 'main', modelId: 'model-x' },
      { requestId: 'ls-515' },
    );
    r515.settle({
      source: 'relay',
      inputTokens: 1000,
      uncachedInputTokens: 1000,
      cacheReadInputTokens: 0,
      outputTokens: 0,
      cacheReported: true,
      outcome: 'complete',
    });
    assert.equal(l2.snapshot(taskSingle, conv8).used.costSummary.convertedEstimate.total, 3606);
    assert.equal(l2.breakdowns(taskSingle, conv8)[0].costSummary.convertedEstimate.total, 3606);
    assert.equal(l2.breakdowns(taskSingle, conv8)[0].costSummary.convertedEstimate.rateBasis, 'historical_snapshot');

    // 对已淘汰的第 1 笔（可校正来源 cli，冻结汇率 7）发起更权威补报（$1 -> $2）-> 顶部与阶段同步为 ¥3,613
    l2.recordObservedUsage(
      { logicalTaskId: taskSingle, sessionId: 's-leg-1', turnId: 't1', phase: 'main', modelId: 'model-x' },
      {
        requestId: 'ls-1',
        source: 'relay',
        inputTokens: 2000,
        uncachedInputTokens: 2000,
        cacheReadInputTokens: 0,
        outputTokens: 0,
        cacheReported: true,
      },
    );
    assert.equal(l2.snapshot(taskSingle, conv8).used.costSummary.convertedEstimate.total, 3613);
    assert.equal(l2.breakdowns(taskSingle, conv8)[0].costSummary.convertedEstimate.total, 3613);
    assert.equal(l2.breakdowns(taskSingle, conv8)[0].costSummary.convertedEstimate.rateBasis, 'historical_snapshot');
    assert.ok(guardedSingle.writeCount() <= 8, '批量旧账本场景不得逐笔同步写 SQLite');

    // 场景 2：多归档阶段旧账本（含 1 笔已淘汰可校正 cli + 1 笔不可校正 relay），删除 archivedBreakdownConversionLedgers 后续发淘汰与补报
    activeRates = [rate7];
    const taskMulti = 'chat:legacy-multi-archived';
    const l3 = makeLedger(snapshot.persistence);
    l3.ensureTask(
      { logicalTaskId: taskMulti, kind: 'chat', sessionId: 's-leg-2', turnId: 't1', phase: 'main', modelId: 'model-x' },
      { maxGenerationRequests: 1000, maxTotalInputTokens: 10_000_000, maxUncachedInputTokens: 10_000_000 },
    );
    for (let i = 1; i <= 516; i++) {
      const phase = i <= 2 ? 'main' : (i <= 4 ? 'followup' : 'main');
      const r = l3.reserveRequest(
        { logicalTaskId: taskMulti, sessionId: 's-leg-2', turnId: 't1', phase, modelId: 'model-x' },
        { requestId: `lm-${i}` },
      );
      r.settle({
        source: i === 1 ? 'cli' : 'relay',
        inputTokens: 1000,
        uncachedInputTokens: 1000,
        cacheReadInputTokens: 0,
        outputTokens: 0,
        cacheReported: true,
        outcome: 'complete',
      });
    }
    assert.ok(snapshot.saveCount() > 2000, '场景 2 的 516 笔快照夹具不得逐笔同步写 SQLite');
    const rawMulti = snapshot.load(taskMulti);
    assert.ok(rawMulti);
    delete rawMulti.archivedBreakdownConversionLedgers;
    snapshot.save(rawMulti);

    activeRates = [rate8];
    const guardedMulti = guardTaskBudgetLedgerWrites(store, 8);
    snapshot.checkpointToStore(guardedMulti, taskMulti);
    const l4 = makeLedger(guardedMulti);
    const convMulti = { targetCurrency: 'CNY', fallbackRates: activeRates };
    // 继续第 517 笔（main 阶段，汇率 8，$1）-> 不得丢失旧归档且不得伪称 historical_snapshot
    const r517 = l4.reserveRequest(
      { logicalTaskId: taskMulti, sessionId: 's-leg-2', turnId: 't1', phase: 'main', modelId: 'model-x' },
      { requestId: 'lm-517' },
    );
    r517.settle({
      source: 'relay',
      inputTokens: 1000,
      uncachedInputTokens: 1000,
      cacheReadInputTokens: 0,
      outputTokens: 0,
      cacheReported: true,
      outcome: 'complete',
    });
    const mainBefore = l4.breakdowns(taskMulti, convMulti).find(item => item.phase === 'main');
    // main 共 515 笔：1 笔可校正历史冻结 7（¥7）+ 1 笔不可校正旧归档按参考 8（¥8）+ 512 笔窗口冻结 7（¥3,584）+ 1 笔续发冻结 8（¥8）= ¥3,607
    assert.equal(mainBefore.costSummary.convertedEstimate.total, 3607);
    assert.notEqual(mainBefore.costSummary.convertedEstimate.rateBasis, 'historical_snapshot');

    // 对已淘汰可校正的第 1 笔（冻结汇率 7）补报 $1 -> $2 -> 精确增加 ¥7 = ¥3,614，且仍不伪称 historical_snapshot
    l4.recordObservedUsage(
      { logicalTaskId: taskMulti, sessionId: 's-leg-2', turnId: 't1', phase: 'main', modelId: 'model-x' },
      {
        requestId: 'lm-1',
        source: 'relay',
        inputTokens: 2000,
        uncachedInputTokens: 2000,
        cacheReadInputTokens: 0,
        outputTokens: 0,
        cacheReported: true,
      },
    );
    const mainAfter = l4.breakdowns(taskMulti, convMulti).find(item => item.phase === 'main');
    assert.equal(mainAfter.costSummary.convertedEstimate.total, 3614);
    assert.notEqual(mainAfter.costSummary.convertedEstimate.rateBasis, 'historical_snapshot');
    assert.ok(guardedMulti.writeCount() <= 8, '批量多阶段旧账本场景不得逐笔同步写 SQLite');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
