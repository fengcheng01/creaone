import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { evaluateTurnSettlement } from '../src/runtime/harnesses/turn-outcome.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { BudgetExhaustedError, TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import { classifyDetailedErrorKind, classifyTurnError, classifyWorkflowFailure, parseRetryAfterMs } from '../src/shared/errors.ts';
import { Store } from '../src/storage/db.ts';
import { startMockModelUpstream } from './helpers/mock-model-upstream.mjs';

test('验收1：模拟 300 次大输入请求、换租约、切模型、重启恢复均无法绕过任务预算硬熔断', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-budget-300-'));
  let store = new Store(dir);
  const up = await startMockModelUpstream({
    usageFor: record => ({
      inputTokens: 200_000,
      // 模拟前 5 次命中高缓存，随后缓存骤降至 0%
      cachedTokens: record.index < 5 ? 190_000 : 0,
      outputTokens: 500,
    }),
  });
  const relay = await startLocalModelRelay();
  t.after(async () => {
    await relay.close();
    await up.close();
    try { store.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const logicalTaskId = 'workflow:cost-300-test';
  let warnings = 0;
  let pausedEvents = 0;
  let ledger = new TaskBudgetLedger({
    persistence: store,
    onWarning: () => { warnings++; },
    onPaused: () => { pausedEvents++; },
  });
  ledger.ensureTask(
    { logicalTaskId, kind: 'workflow', runId: 'cost-300-test', sessionId: 's1', phase: 'implementing', modelId: 'mimo-v2.6-flash' },
    { maxGenerationRequests: 25, maxTotalInputTokens: 20_000_000, maxUncachedInputTokens: 1_000_000, warningRatio: 0.75 },
  );

  let blockedByBudget = 0;
  let currentModel = 'mimo-v2.6-flash';
  let lease = relay.issue({
    connectionId: 'c1', revision: 'r1', protocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-test-secret', authMode: 'bearer', modelId: currentModel,
    budgetLedger: ledger,
    budgetContext: { logicalTaskId, phase: 'implementing', attempt: 1, harnessId: 'claude-code', modelSource: 'creaone', modelId: currentModel },
  });

  for (let i = 0; i < 300; i++) {
    const res = await fetch(lease.baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: currentModel, stream: true, messages: [{ role: 'user', content: `step-${i}` }] }),
    });
    const text = await res.text();
    if (res.status === 429 && (res.headers.get('x-creaone-relay-failure') === 'task_budget_exhausted' || text.includes('task_budget_exhausted'))) {
      blockedByBudget++;
      // 模拟试图通过刷新租约和切换模型绕过预算限制
      if (blockedByBudget === 1) {
        relay.revoke(lease.id);
        currentModel = 'deepseek-flash';
        lease = relay.issue({
          connectionId: 'c2', revision: 'r2', protocol: 'openai-chat-completions',
          baseUrl: up.baseUrl, apiKey: 'sk-test-secret', authMode: 'bearer', modelId: currentModel,
          budgetLedger: ledger,
          budgetContext: { logicalTaskId, phase: 'fixing', attempt: 2, harnessId: 'claude-code', modelSource: 'creaone', modelId: currentModel },
        });
      }
      continue;
    }
    assert.equal(res.status, 200);
  }

  const upstreamCountBeforeRestart = up.requests.length;
  // 前 5 次未命中 50k，第 6~10 次缓存骤降每次未命中 200k => 10 次累计未命中 1,050,000 > 1,000,000 立即熔断！
  assert.ok(upstreamCountBeforeRestart <= 10, `缓存骤降后必须在未命中输入超限时熔断，实测到达上游 ${upstreamCountBeforeRestart} 次`);
  assert.equal(blockedByBudget, 300 - upstreamCountBeforeRestart);
  assert.ok(warnings >= 1, '应触发至少一次软预警');
  assert.equal(pausedEvents, 1, '暂停事件应只触发一次');

  const snapBefore = ledger.snapshot(logicalTaskId);
  assert.equal(snapBefore.status, 'paused');
  assert.equal(snapBefore.pauseDimension, 'uncached_input_tokens');
  // 未知模型单价必须保持 null / unknown，绝不伪造 0
  assert.equal(snapBefore.used.knownCostUsd, null);
  assert.equal(snapBefore.used.costStatus, 'unknown');

  // 模拟进程重启后重新从 SQLite 加载账本：累计用量和暂停态不得归零
  store.close();
  store = new Store(dir);
  ledger = new TaskBudgetLedger({ persistence: store });
  const snapAfterRestart = ledger.snapshot(logicalTaskId);
  assert.equal(snapAfterRestart.status, 'paused');
  assert.equal(snapAfterRestart.used.generationRequests, snapBefore.used.generationRequests);
  assert.equal(snapAfterRestart.used.uncachedInputTokens, snapBefore.used.uncachedInputTokens);
  assert.throws(() => ledger.assertNotPaused(logicalTaskId), BudgetExhaustedError);

  // 未增加额度直接重试/换租约仍必须拦截
  const freshLease = relay.issue({
    connectionId: 'c3', revision: 'r3', protocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-test-secret', authMode: 'bearer', modelId: 'mimo-v2.6-flash',
    budgetLedger: ledger,
    budgetContext: { logicalTaskId, phase: 'followup', modelId: 'mimo-v2.6-flash' },
  });
  const blockedRetry = await fetch(freshLease.baseUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + freshLease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mimo-v2.6-flash', messages: [{ role: 'user', content: 'try bypass' }] }),
  });
  assert.equal(blockedRetry.status, 429);
  assert.equal(blockedRetry.headers.get('x-creaone-relay-failure'), 'task_budget_exhausted');
  assert.equal(up.requests.length, upstreamCountBeforeRestart, '重启后未经扩容不得向上游发出任何新请求');

  // 用户显式增加预算后才能继续
  const increased = ledger.increaseBudget(logicalTaskId, {
    addedUncachedInputTokens: 500_000,
    reason: '用户确认继续排查剩余问题',
  });
  assert.equal(increased.status, 'ok');
  const allowedAfterIncrease = await fetch(freshLease.baseUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + freshLease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mimo-v2.6-flash', messages: [{ role: 'user', content: 'resume' }] }),
  });
  assert.equal(allowedAfterIncrease.status, 200);
  assert.equal(up.requests.length, upstreamCountBeforeRestart + 1);
});

test('验收1b：并发请求原子预留不超额', async () => {
  const ledger = new TaskBudgetLedger();
  const logicalTaskId = 'concurrent-test';
  ledger.ensureTask(
    { logicalTaskId, kind: 'chat_simple' },
    { maxGenerationRequests: 3, maxTotalInputTokens: 1_000_000, maxUncachedInputTokens: 1_000_000 },
  );
  const acquired = [];
  let rejected = 0;
  for (let i = 0; i < 10; i++) {
    try {
      acquired.push(ledger.reserveRequest({ logicalTaskId, phase: 'main' }, { requestId: `r-${i}`, estimatedInputTokens: 100 }));
    } catch (error) {
      assert.ok(error instanceof BudgetExhaustedError);
      rejected++;
    }
  }
  assert.equal(acquired.length, 3, '并发在途预留最多只能放行 3 个');
  assert.equal(rejected, 7, '超出硬上限的 7 个并发请求必须被同步拦截');
  for (const r of acquired) r.settle({ source: 'relay', inputTokens: 100, outputTokens: 10, cacheReported: false, outcome: 'complete' });
  assert.equal(ledger.snapshot(logicalTaskId).used.generationRequests, 3);
});

test('验收1c：外部原生 CLI 绕过 Relay 时标记 advisory_stream 并尽早触发暂停信号', () => {
  const ledger = new TaskBudgetLedger();
  const logicalTaskId = 'native-cli-test';
  ledger.ensureTask(
    { logicalTaskId, kind: 'chat_simple', controlMode: 'advisory_stream' },
    { maxGenerationRequests: 2, maxTotalInputTokens: 50_000, maxUncachedInputTokens: 50_000 },
  );
  const r1 = ledger.recordObservedUsage(
    { logicalTaskId, harnessId: 'claude-code', modelSource: 'native', modelId: 'claude-sonnet-4-5', controlMode: 'advisory_stream' },
    { requestId: 'msg-1', source: 'cli', inputTokens: 10_000, uncachedInputTokens: 2_000, cacheReadInputTokens: 8_000, outputTokens: 100, cacheReported: true },
  );
  assert.equal(r1.paused, false);
  assert.equal(r1.snapshot.controlMode, 'advisory_stream');

  const r2 = ledger.recordObservedUsage(
    { logicalTaskId, harnessId: 'claude-code', modelSource: 'native', modelId: 'claude-sonnet-4-5', controlMode: 'advisory_stream' },
    { requestId: 'msg-2', source: 'cli', inputTokens: 10_000, uncachedInputTokens: 2_000, cacheReadInputTokens: 8_000, outputTokens: 100, cacheReported: true },
  );
  assert.equal(r2.paused, false);

  const r3 = ledger.recordObservedUsage(
    { logicalTaskId, harnessId: 'claude-code', modelSource: 'native', modelId: 'claude-sonnet-4-5', controlMode: 'advisory_stream' },
    { requestId: 'msg-3', source: 'cli', inputTokens: 10_000, uncachedInputTokens: 10_000, outputTokens: 100, cacheReported: true },
  );
  assert.equal(r3.paused, true);
  assert.ok(r3.error instanceof BudgetExhaustedError);
  // 已上报已知参考单价（claude-sonnet-4-5）必须计算出真实非 null 费用，且诚实标为 estimated（非账单级 exact）
  assert.ok(r3.snapshot.used.knownCostUsd !== null && r3.snapshot.used.knownCostUsd > 0);
  assert.equal(r3.snapshot.used.costStatus, 'estimated');
});

test('验收2：精准区分本地上限、真实 429 + Retry-After、余额不足、认证失败与模型不匹配', async () => {
  assert.equal(parseRetryAfterMs('7'), 7000);
  assert.equal(parseRetryAfterMs('Retry-After: 3.5'), 3500);
  assert.equal(parseRetryAfterMs('999'), 30_000);

  assert.equal(classifyDetailedErrorKind(new Error('creaone_model_relay ticket_request_limit: 本次任务的模型生成请求次数已达上限')), 'ticket_request_limit');
  assert.equal(classifyDetailedErrorKind(new Error('task_budget_exhausted')), 'task_budget_exhausted');
  assert.equal(classifyDetailedErrorKind(new Error('ticket_count_limit')), 'ticket_count_limit');
  assert.equal(classifyDetailedErrorKind(new Error('Your credit balance is too low')), 'insufficient_balance');
  assert.equal(classifyDetailedErrorKind({ status: 429, message: 'Rate limit exceeded, Retry-After: 5' }), 'rate_limited');
  assert.equal(classifyDetailedErrorKind({ status: 401, message: 'Invalid API key' }), 'auth_failed');

  assert.equal(classifyTurnError(new Error('ticket_request_limit')).category, 'budget_exhausted');
  assert.equal(classifyTurnError(new Error('Your credit balance is too low')).category, 'insufficient_balance');
  assert.equal(classifyTurnError({ status: 429, message: 'Rate limit exceeded, Retry-After: 4' }).category, 'rate_limited');
  assert.equal(classifyWorkflowFailure(new Error('ticket_request_limit')), 'budget_exhausted');
  assert.equal(classifyWorkflowFailure(new Error('Your credit balance is too low')), 'insufficient_balance');

  // 验证 ClaudeCodeAdapter 不再误报登录态，且保留脱敏真实错误
  const adapter = new ClaudeCodeAdapter(async function* () {
    yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['ticket_request_limit: 本次任务的模型生成请求次数已达上限'] };
  });
  await assert.rejects(
    adapter.run({ executablePath: process.execPath, signal: new AbortController().signal, input: { content: 'x' }, cwd: process.cwd() }, { bind() {}, emit() {}, approve: () => false }),
    error => {
      assert.equal(error.code, 42901);
      assert.doesNotMatch(error.message, /请检查登录态或会话配置/u);
      assert.match(error.message, /本地保护限制|生成请求次数已达上限/u);
      return true;
    },
  );

  // 已有写操作/副作用发生后遇错误或预算耗尽，严禁自动重试
  const decisionAfterWrite = evaluateTurnSettlement({
    hasUserTask: true,
    dispatched: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 2,
    toolResultCount: 1,
    sideEffectToolCount: 1,
    adapterError: new Error('socket hang up'),
  });
  assert.equal(decisionAfterWrite.canAutoRetry, false);
  assert.equal(decisionAfterWrite.lifecycle, 'outcome_unknown');

  const budgetDecision = evaluateTurnSettlement({
    hasUserTask: true,
    dispatched: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 0,
    toolResultCount: 0,
    sideEffectToolCount: 0,
    adapterError: new Error('task_budget_exhausted: 已达到上限'),
  });
  assert.equal(budgetDecision.canAutoRetry, false);
  assert.equal(budgetDecision.errorCategory, 'budget_exhausted');
});

test('验收2b：Relay 透传上游真实 429 的 Retry-After 头并标记 upstream-status', async t => {
  const up = await startMockModelUpstream({
    handler(_record, _req, res) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '12' });
      res.end(JSON.stringify({ error: { message: 'upstream rate limit' } }));
      return true;
    },
  });
  const relay = await startLocalModelRelay();
  t.after(async () => {
    await relay.close();
    await up.close();
  });
  const lease = relay.issue({
    connectionId: 'r429', revision: 'r1', protocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-test', authMode: 'bearer', modelId: 'm1',
  });
  const res = await fetch(lease.baseUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '12');
  assert.equal(res.headers.get('x-creaone-upstream-status'), '429');
  assert.equal(res.headers.get('x-creaone-relay-failure'), null);
});
