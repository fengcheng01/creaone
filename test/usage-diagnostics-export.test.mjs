import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { PromptCacheDiagnosticsStore } from '../src/runtime/prompt-cache-diagnostics.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import { Store } from '../src/storage/db.ts';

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

test('P2-6c：HTTP 路由 /task-budgets/:id/increase 与 /diagnostics 端到端返回标准响应', async t => {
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
  const badInc = await fetch(`${runtime.config.baseUrl}/task-budgets/non-existent/increase`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ addedRequests: 10 }),
  });
  assert.equal(badInc.status, 404);
});
