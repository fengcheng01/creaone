import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { evaluateTurnSettlement } from '../src/runtime/harnesses/turn-outcome.ts';
import { COMPACTION_SYSTEM_PROMPT, estimateCompactionInputTokens } from '../src/runtime/history-messages.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { BudgetExhaustedError, defaultTaskBudgetLimits, TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import { TurnProgressGuard } from '../src/runtime/progress-guard.ts';
import { classifyDetailedErrorKind, classifyTurnError, classifyWorkflowFailure, parseRetryAfterMs } from '../src/shared/errors.ts';
import { Store } from '../src/storage/db.ts';
import { estimateTokens } from '../common/token-estimate.ts';
import { startMockModelUpstream } from './helpers/mock-model-upstream.mjs';

test('验收1：模拟 300 次大输入请求、换租约、切模型、重启恢复均无法绕过用户费用预算硬熔断', async t => {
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
  // 仅配置用户显式费用上限 $3.0（前 5 次高缓存 ~$0.4725，第 6~9 次冷缓存 ~$2.43，第 10 次触达上限熔断）
  ledger.ensureTask(
    { logicalTaskId, kind: 'workflow', runId: 'cost-300-test', sessionId: 's1', phase: 'implementing', modelId: 'claude-sonnet-4-5' },
    { maxCostUsd: 3.0, warningRatio: 0.75 },
  );

  let blockedByBudget = 0;
  let currentModel = 'claude-sonnet-4-5';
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
      // 模拟试图通过刷新租约和切换模型绕过费用预算限制
      if (blockedByBudget === 1) {
        relay.revoke(lease.id);
        currentModel = 'claude-opus-4';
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
  assert.ok(upstreamCountBeforeRestart <= 10, `缓存骤降后必须在费用上限触发熔断，实测到达上游 ${upstreamCountBeforeRestart} 次`);
  assert.equal(blockedByBudget, 300 - upstreamCountBeforeRestart);
  assert.ok(warnings >= 1, '应触发至少一次软预警');
  assert.equal(pausedEvents, 1, '暂停事件应只触发一次');

  const snapBefore = ledger.snapshot(logicalTaskId);
  assert.equal(snapBefore.status, 'paused');
  assert.equal(snapBefore.pauseDimension, 'cost_usd');
  assert.ok(snapBefore.used.knownCostUsd !== null && snapBefore.used.knownCostUsd >= 3.0);
  assert.equal(snapBefore.used.costStatus, 'estimated');

  // 模拟进程重启后重新从 SQLite 加载账本：累计用量、费用和暂停态不得归零
  store.close();
  store = new Store(dir);
  ledger = new TaskBudgetLedger({ persistence: store });
  const snapAfterRestart = ledger.snapshot(logicalTaskId);
  assert.equal(snapAfterRestart.status, 'paused');
  assert.equal(snapAfterRestart.used.generationRequests, snapBefore.used.generationRequests);
  assert.equal(snapAfterRestart.used.uncachedInputTokens, snapBefore.used.uncachedInputTokens);
  assert.equal(snapAfterRestart.used.knownCostUsd, snapBefore.used.knownCostUsd);
  assert.throws(() => ledger.assertNotPaused(logicalTaskId), BudgetExhaustedError);

  // 未增加费用预算直接重试/换租约仍必须拦截
  const freshLease = relay.issue({
    connectionId: 'c3', revision: 'r3', protocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-test-secret', authMode: 'bearer', modelId: 'claude-sonnet-4-5',
    budgetLedger: ledger,
    budgetContext: { logicalTaskId, phase: 'followup', modelId: 'claude-sonnet-4-5' },
  });
  const blockedRetry = await fetch(freshLease.baseUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + freshLease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'try bypass' }] }),
  });
  assert.equal(blockedRetry.status, 429);
  assert.equal(blockedRetry.headers.get('x-creaone-relay-failure'), 'task_budget_exhausted');
  assert.equal(up.requests.length, upstreamCountBeforeRestart, '重启后未经扩容不得向上游发出任何新请求');

  // 用户显式增加费用预算后才能继续
  const increased = ledger.increaseBudget(logicalTaskId, {
    addedCostUsd: 2.0,
    reason: '用户确认追加费用预算继续排查剩余问题',
  });
  assert.equal(increased.status, 'ok');
  const allowedAfterIncrease = await fetch(freshLease.baseUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + freshLease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'resume' }] }),
  });
  assert.equal(allowedAfterIncrease.status, 200);
  assert.equal(up.requests.length, upstreamCountBeforeRestart + 1);
});

test('验收1b：并发请求按用户费用预算原子预留不超额', async () => {
  const ledger = new TaskBudgetLedger();
  const logicalTaskId = 'concurrent-test';
  // claude-sonnet-4-5 精确输入按缓存写入溢价 $3.75/M + maxOutputTokens=1 ($15/M)：每次预留 $0.003765，上限 $0.012 最多放行 3 个
  ledger.ensureTask(
    { logicalTaskId, kind: 'chat_simple', modelId: 'claude-sonnet-4-5' },
    { maxCostUsd: 0.012 },
  );
  const acquired = [];
  let rejected = 0;
  for (let i = 0; i < 10; i++) {
    try {
      acquired.push(ledger.reserveRequest(
        { logicalTaskId, modelId: 'claude-sonnet-4-5', phase: 'main' },
        { requestId: `r-${i}`, estimatedInputTokens: 1000, maxOutputTokens: 1, inputTokenExact: true, pricingVerified: true },
      ));
    } catch (error) {
      assert.ok(error instanceof BudgetExhaustedError);
      rejected++;
    }
  }
  assert.equal(acquired.length, 3, '并发在途预留最多只能放行 3 个');
  assert.equal(rejected, 7, '超出费用硬上限的 7 个并发请求必须被同步拦截');
  for (const r of acquired) r.settle({ source: 'relay', inputTokens: 1000, outputTokens: 1, cacheReported: false, outcome: 'complete' });
  assert.equal(ledger.snapshot(logicalTaskId).used.generationRequests, 3);
});

test('验收1c：外部原生 CLI 绕过 Relay 时标记 advisory_stream 并在超过用户费用预算时尽早触发暂停信号', () => {
  const ledger = new TaskBudgetLedger();
  const logicalTaskId = 'native-cli-test';
  // r1 ~$0.0099, r2 ~$0.0099, r3 ~$0.0315 => 累计 ~$0.0513 > $0.05 触发暂停
  ledger.ensureTask(
    { logicalTaskId, kind: 'chat_simple', controlMode: 'advisory_stream', modelId: 'claude-sonnet-4-5' },
    { maxCostUsd: 0.05 },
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

test('取消固定 API 请求次数硬上限：普通/编排/外部 Agent/共享代理跨过 40/80/160 次均不中断，仅保留统计', async t => {
  for (const kind of ['chat_simple', 'chat_standard', 'workflow', 'workflow_free']) {
    const limits = defaultTaskBudgetLimits(kind);
    assert.equal(limits.maxGenerationRequests, null, `${kind} 不应设默认固定请求次数上限`);
    assert.equal(JSON.parse(JSON.stringify(limits)).maxGenerationRequests, null);
  }

  const ledger = new TaskBudgetLedger();
  for (const [kind, controlMode] of [
    ['chat_simple', 'enforced_pre_request'],
    ['workflow', 'enforced_pre_request'],
    ['chat_standard', 'advisory_stream'],
  ]) {
    const logicalTaskId = `no-req-cap-${kind}`;
    const snapInit = ledger.ensureTask({ logicalTaskId, kind, controlMode }, { maxGenerationRequests: 5 });
    assert.equal(snapInit.limits.maxGenerationRequests, null, '即使传入覆盖参数也不得重新启用固定次数硬上限');
    assert.equal(snapInit.remaining.generationRequests, null);
    for (let i = 1; i <= 170; i++) {
      if (controlMode === 'advisory_stream') {
        const obs = ledger.recordObservedUsage(
          { logicalTaskId, phase: 'main', controlMode: 'advisory_stream' },
          { requestId: `${kind}-${i}`, source: 'cli', inputTokens: 100, outputTokens: 10, cacheReported: false },
        );
        assert.equal(obs.paused, false, `${kind} 第 ${i} 次请求不得因请求次数暂停`);
      } else {
        const res = ledger.reserveRequest({ logicalTaskId, phase: 'main' }, { requestId: `${kind}-${i}`, estimatedInputTokens: 100 });
        res.settle({ source: 'relay', inputTokens: 100, outputTokens: 10, cacheReported: false, outcome: 'complete' });
      }
    }
    const snap = ledger.snapshot(logicalTaskId);
    assert.equal(snap.status, 'ok');
    assert.equal(snap.used.generationRequests, 170, '请求次数应继续精确累计用于统计与诊断');
    assert.equal(snap.limits.maxGenerationRequests, null);
    assert.equal(snap.remaining.generationRequests, null);
    assert.doesNotMatch(JSON.stringify(snap), /Infinity|NaN/u);
    assert.ok(!snap.warningDimensions.includes('requests'));
  }

  // 共享代理（未绑定账本）跨过旧 120 次生成请求和旧 600 次 count_tokens 均不被本地 429 拦截
  const up = await startMockModelUpstream({
    usageFor: () => ({ inputTokens: 10, cachedTokens: 0, outputTokens: 5 }),
  });
  const relay = await startLocalModelRelay();
  t.after(async () => {
    await relay.close();
    await up.close();
  });
  const lease = relay.issue({
    connectionId: 'no-cap-relay', revision: 'r1', protocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-test', authMode: 'bearer', modelId: 'm-no-cap',
  });
  for (let i = 0; i < 125; i++) {
    const r = await fetch(lease.baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm-no-cap', messages: [{ role: 'user', content: `q-${i}` }] }),
    });
    assert.equal(r.status, 200, `第 ${i + 1} 次代理生成请求不得被默认 120 次限制拦截`);
  }
  const anthLease = relay.issue({
    connectionId: 'no-cap-count', revision: 'r1', protocol: 'anthropic-messages', upstreamProtocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-test', authMode: 'bearer', modelId: 'm-no-cap',
  });
  for (let i = 0; i < 602; i++) {
    const r = await fetch(anthLease.baseUrl + '/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'x-api-key': anthLease.token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm-no-cap', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 200, `第 ${i + 1} 次 count_tokens 不得被默认 600 次限制拦截`);
  }
});

test('旧账本兼容恢复：仅因 requests 暂停自动解除并保留累计用量；同时超 Token/费用则保持暂停并切换维度；无进展循环仍拦截', () => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-legacy-req-pause-'));
  const store = new Store(dir);
  try {
    // 场景 1：旧账本仅因 requests 暂停 -> 自动恢复 ok，保留累计用量与检查点，锚点同步 active
    const sid = store.createSession({ workspaceId: store.workspaces()[0].id, title: '旧请求暂停恢复' }).id;
    const taskId = `turn:${sid}:legacy-req`;
    const ledger1 = new TaskBudgetLedger({ persistence: store });
    ledger1.ensureTask(
      { logicalTaskId: taskId, kind: 'chat_standard', sessionId: sid, phase: 'main' },
      { maxTotalInputTokens: 1_000_000, maxUncachedInputTokens: 1_000_000 },
    );
    ledger1.setCheckpoint(taskId, 'cp-legacy-1');
    const r1 = ledger1.reserveRequest({ logicalTaskId: taskId, sessionId: sid, phase: 'main' }, { requestId: 'lr-1', estimatedInputTokens: 500 });
    r1.settle({ source: 'relay', inputTokens: 1200, cacheReadInputTokens: 800, uncachedInputTokens: 400, outputTokens: 50, cacheReported: true, outcome: 'complete' });
    const raw1 = store.loadTaskBudgetLedger(taskId);
    raw1.limits.maxGenerationRequests = 80;
    raw1.requests = 80;
    raw1.status = 'paused';
    raw1.pauseDimension = 'requests';
    raw1.pauseReason = '已达到任务级生成请求次数硬上限';
    raw1.warningDimensions = ['requests'];
    store.saveTaskBudgetLedger(raw1);
    store.saveSessionActiveLogicalTask({
      sessionId: sid, logicalTaskId: taskId, state: 'paused', sourceKind: 'chat_standard', updatedAt: new Date().toISOString(),
    });

    const ledger2 = new TaskBudgetLedger({ persistence: store });
    const snap = ledger2.snapshot(taskId);
    assert.equal(snap.status, 'ok', '仅因 requests 暂停的旧账本必须自动恢复');
    assert.equal(snap.pauseDimension, undefined);
    assert.equal(snap.pauseReason, undefined);
    assert.equal(snap.limits.maxGenerationRequests, null);
    assert.equal(snap.remaining.generationRequests, null);
    assert.equal(snap.used.generationRequests, 80, '保留原累计请求数');
    assert.equal(snap.used.totalInputTokens, 1200, '保留原累计 Token');
    assert.equal(snap.checkpointId, 'cp-legacy-1', '保留原检查点');
    assert.equal(store.loadSessionActiveLogicalTask(sid)?.state, 'active', '会话锚点同步恢复 active');
    const r2 = ledger2.reserveRequest({ logicalTaskId: taskId, sessionId: sid, phase: 'followup' }, { requestId: 'lr-2', estimatedInputTokens: 500 });
    r2.settle({ source: 'relay', inputTokens: 500, uncachedInputTokens: 500, outputTokens: 20, cacheReported: false, outcome: 'complete' });
    assert.equal(ledger2.snapshot(taskId).used.generationRequests, 81);

    // 场景 2：旧账本 pauseDimension=requests 且同时记录了旧 Token 上限与超额 Token（无 maxCostUsd）-> 升级后统一解除暂停
    const taskId2 = 'chat:legacy-req-plus-tok';
    const ledger3 = new TaskBudgetLedger({ persistence: store });
    ledger3.ensureTask(
      { logicalTaskId: taskId2, kind: 'chat_standard', phase: 'main' },
    );
    const raw2 = store.loadTaskBudgetLedger(taskId2);
    raw2.limits.maxGenerationRequests = 80;
    raw2.limits.maxTotalInputTokens = 1000;
    raw2.limits.maxUncachedInputTokens = 1000;
    raw2.requests = 80;
    raw2.totalInputTokens = 1500;
    raw2.status = 'paused';
    raw2.pauseDimension = 'requests';
    raw2.pauseReason = '已达到请求次数上限';
    store.saveTaskBudgetLedger(raw2);

    const ledger4 = new TaskBudgetLedger({ persistence: store });
    const snap2 = ledger4.snapshot(taskId2);
    assert.equal(snap2.status, 'ok', '无用户费用预算时旧请求数与 Token 暂停必须统一解除');
    assert.equal(snap2.pauseDimension, undefined);
    assert.equal(snap2.limits.maxTotalInputTokens, null);
    assert.equal(snap2.limits.maxUncachedInputTokens, null);
    assert.equal(snap2.limits.maxGenerationRequests, null);

    // 场景 2b：旧账本 pauseDimension=requests 但同时超出用户显式设置的 maxCostUsd -> 保持 paused 并切换 pauseDimension=cost_usd
    const taskId2b = 'chat:legacy-req-plus-cost';
    ledger4.ensureTask({ logicalTaskId: taskId2b, kind: 'chat_standard', phase: 'main' });
    const raw2b = store.loadTaskBudgetLedger(taskId2b);
    raw2b.limits.maxGenerationRequests = 80;
    raw2b.limits.maxCostUsd = 1.0;
    raw2b.requests = 80;
    raw2b.knownCostSumUsd = 1.5;
    raw2b.status = 'paused';
    raw2b.pauseDimension = 'requests';
    raw2b.pauseReason = '已达到请求次数上限';
    store.saveTaskBudgetLedger(raw2b);

    const ledger5 = new TaskBudgetLedger({ persistence: store });
    const snap2b = ledger5.snapshot(taskId2b);
    assert.equal(snap2b.status, 'paused', '仍超用户显式费用预算时必须保持暂停');
    assert.equal(snap2b.pauseDimension, 'cost_usd');

    // 场景 3：无进展死循环守卫仍正常触发 stop
    const guard = new TurnProgressGuard();
    let lastAction = { action: 'continue' };
    for (let i = 0; i < 6; i++) {
      lastAction = guard.record({
        toolName: 'run_command',
        input: { command: 'npm test' },
        ok: false,
        code: 1,
        summary: 'AssertionError: boom',
      });
    }
    assert.equal(lastAction.action, 'stop');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('摘要预留按 estimateTokens 计量：中英文与混合代码口径统一，显式费用上限下预检更早生效，默认不限额不新增拦截', () => {
  const legacyEstimate = payload => Math.max(64, Math.ceil((COMPACTION_SYSTEM_PROMPT.length + payload.length) / 4));
  const samples = {
    中文: JSON.stringify({ 已有摘要: null, 新增对话: [{ role: 'user', content: '请保留用户约束并验证结果'.repeat(250) }] }),
    英文: JSON.stringify({ 已有摘要: null, 新增对话: [{ role: 'user', content: 'Keep the constraints and verify the result. '.repeat(250) }] }),
    混合代码: JSON.stringify({ 已有摘要: null, 新增对话: [{ role: 'assistant', content: 'const label = "订单";\nassert.ok(check());\n'.repeat(250) }] }),
  };
  const estimates = {};
  for (const [name, payload] of Object.entries(samples)) {
    estimates[name] = estimateCompactionInputTokens(payload);
    // 指令与载荷分别按通用口径计量后求和，保留 64 的最低预留；仍是估算而非精确计数。
    assert.equal(estimates[name], Math.max(64, estimateTokens(COMPACTION_SYSTEM_PROMPT) + estimateTokens(payload)), name);
    assert.equal(estimates[name], estimateCompactionInputTokens(payload), `${name} 估值应确定`);
    assert.ok(estimates[name] >= 64, name);
  }
  // 中文约 1 字 1 token：旧字符算法低估近四倍；纯英文两者接近，不应被放大。
  assert.ok(estimates.中文 >= legacyEstimate(samples.中文) * 3, `中文 ${estimates.中文} 对旧值 ${legacyEstimate(samples.中文)}`);
  assert.ok(estimates.英文 <= legacyEstimate(samples.英文) * 1.1, `英文 ${estimates.英文} 对旧值 ${legacyEstimate(samples.英文)}`);

  const ctx = { sessionId: 's-summary', phase: 'compaction', harnessId: 'creaone-native', modelSource: 'creaone', controlMode: 'enforced_pre_request' };
  // 账本创建记录时把累计输入与未命中上限固定为 null，用户能显式配置的只有费用上限。单价固定时输入估值
  // 低估近四倍会让费用预留同比例偏低：上限落在两者之间时，旧估值放行、新估值被拦截，预检因此更早生效。
  const pricing = { inputPerMillionUsd: 3, outputPerMillionUsd: 15 };
  const reserveCostUsd = tokens => tokens * 3 * 1.2 / 1e6 + 2048 * 15 / 1e6;
  const maxCostUsd = (reserveCostUsd(legacyEstimate(samples.中文)) + reserveCostUsd(estimates.中文)) / 2;
  const costCtx = { ...ctx, modelId: 'priced-model' };
  const legacy = new TaskBudgetLedger({ pricingResolver: () => pricing });
  legacy.reserveRequest({ ...costCtx, logicalTaskId: 'summary-legacy' }, {
    requestId: 'compact:s:1', estimatedInputTokens: legacyEstimate(samples.中文), maxOutputTokens: 2048, limitsOverride: { maxCostUsd },
  });
  assert.notEqual(legacy.snapshot('summary-legacy').status, 'paused');
  const limited = new TaskBudgetLedger({ pricingResolver: () => pricing });
  assert.throws(() => limited.reserveRequest({ ...costCtx, logicalTaskId: 'summary-limited' }, {
    requestId: 'compact:s:1', estimatedInputTokens: estimates.中文, maxOutputTokens: 2048, limitsOverride: { maxCostUsd },
  }), BudgetExhaustedError);
  assert.equal(limited.snapshot('summary-limited').pauseDimension, 'cost_usd');

  // 默认不限额：预留直接放行，不进入暂停；同一预留重复结算只计一次，取消不留悬挂预留。
  const open = new TaskBudgetLedger();
  const reservation = open.reserveRequest({ ...ctx, logicalTaskId: 'summary-open' },
    { requestId: 'compact:s:1', estimatedInputTokens: estimates.中文 });
  assert.notEqual(open.snapshot('summary-open').status, 'paused');
  const settled = { requestId: 'compact:s:1', source: 'provider', inputTokens: 12_136, outputTokens: 100, cacheReported: false, outcome: 'complete' };
  reservation.settle(settled);
  reservation.settle(settled);
  const cancelled = open.reserveRequest({ ...ctx, logicalTaskId: 'summary-open' },
    { requestId: 'compact:s:2', estimatedInputTokens: estimates.中文 });
  cancelled.cancel();
  const snapshot = open.snapshot('summary-open');
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.used.generationRequests, 1, '重复结算与取消的预留都不应计入请求数');
  assert.equal(snapshot.used.totalInputTokens, 12_136, '实报结算替换估值且只计一次');
});
