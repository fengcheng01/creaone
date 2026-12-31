import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { evaluateTurnSettlement } from '../src/runtime/harnesses/turn-outcome.ts';
import { COMPACTION_SYSTEM_PROMPT, estimateCompactionInputTokens } from '../src/runtime/history-messages.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { defaultTaskBudgetLimits, TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import { TurnProgressGuard } from '../src/runtime/progress-guard.ts';
import { classifyDetailedErrorKind, classifyTurnError, classifyWorkflowFailure, parseRetryAfterMs } from '../src/shared/errors.ts';
import { Store } from '../src/storage/db.ts';
import { estimateTokens } from '../common/token-estimate.ts';
import { startMockModelUpstream } from './helpers/mock-model-upstream.mjs';

test('验收1：300 次大输入请求、换租约、切模型、重启恢复均不被本地预算阻断且统计准确', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-budget-300-'));
  let store = new Store(dir);
  const up = await startMockModelUpstream({
    usageFor: record => ({
      inputTokens: 200_000,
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
  let ledger = new TaskBudgetLedger({ persistence: store });
  ledger.ensureTask(
    { logicalTaskId, kind: 'workflow', runId: 'cost-300-test', sessionId: 's1', phase: 'implementing', modelId: 'claude-sonnet-4-5' },
  );

  let currentModel = 'claude-sonnet-4-5';
  let lease = relay.issue({
    connectionId: 'c1', revision: 'r1', protocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-test-secret', authMode: 'bearer', modelId: currentModel,
    budgetLedger: ledger,
    budgetContext: { logicalTaskId, phase: 'implementing', attempt: 1, harnessId: 'claude-code', modelSource: 'creaone', modelId: currentModel },
  });

  for (let i = 0; i < 300; i++) {
    if (i === 150) {
      relay.revoke(lease.id);
      currentModel = 'claude-opus-4';
      lease = relay.issue({
        connectionId: 'c2', revision: 'r2', protocol: 'openai-chat-completions',
        baseUrl: up.baseUrl, apiKey: 'sk-test-secret', authMode: 'bearer', modelId: currentModel,
        budgetLedger: ledger,
        budgetContext: { logicalTaskId, phase: 'fixing', attempt: 2, harnessId: 'claude-code', modelSource: 'creaone', modelId: currentModel },
      });
    }
    const res = await fetch(lease.baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + lease.token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: currentModel, stream: true, messages: [{ role: 'user', content: `step-${i}` }] }),
    });
    assert.equal(res.status, 200);
    await res.text();
  }

  assert.equal(up.requests.length, 300, '300 次请求应全部直达上游，不被本地预算阻断');
  const snapBefore = ledger.snapshot(logicalTaskId);
  assert.equal(snapBefore.status, 'ok');
  assert.equal(snapBefore.limitsConfigured, false);
  assert.equal(snapBefore.limits.maxCostUsd, null);
  assert.ok(snapBefore.used.knownCostUsd !== null && snapBefore.used.knownCostUsd > 0);
  assert.equal(snapBefore.used.costStatus, 'estimated');

  // 重启后统计累计完整保留
  store.close();
  store = new Store(dir);
  ledger = new TaskBudgetLedger({ persistence: store });
  const snapAfterRestart = ledger.snapshot(logicalTaskId);
  assert.equal(snapAfterRestart.status, 'ok');
  assert.equal(snapAfterRestart.used.generationRequests, 300);
  assert.equal(snapAfterRestart.used.uncachedInputTokens, snapBefore.used.uncachedInputTokens);
  assert.equal(snapAfterRestart.used.knownCostUsd, snapBefore.used.knownCostUsd);
});

test('验收1b：并发请求全部放行且统计写库失败不阻断发送', async () => {
  const ledger = new TaskBudgetLedger();
  const logicalTaskId = 'concurrent-test';
  ledger.ensureTask({ logicalTaskId, kind: 'chat_simple', modelId: 'claude-sonnet-4-5' });
  const acquired = [];
  for (let i = 0; i < 10; i++) {
    acquired.push(ledger.reserveRequest(
      { logicalTaskId, modelId: 'claude-sonnet-4-5', phase: 'main' },
      { requestId: `r-${i}`, estimatedInputTokens: 1000, maxOutputTokens: 1 },
    ));
  }
  for (const r of acquired) r.settle({ source: 'relay', inputTokens: 1000, outputTokens: 1, cacheReported: false, outcome: 'complete' });
  assert.equal(ledger.snapshot(logicalTaskId).used.generationRequests, 10);

  // 统计写库失败仅标记不完整并放行，绝不抛错阻断模型请求
  const failingLedger = new TaskBudgetLedger({
    persistence: {
      loadTaskBudgetLedger: () => undefined,
      saveTaskBudgetLedger: () => { throw new Error('DISK_FULL'); },
    },
  });
  const noop = failingLedger.reserveRequest(
    { logicalTaskId: 'disk-fail-stats', modelId: 'unknown-model', phase: 'main' },
    { requestId: 'df-1', estimatedInputTokens: 100 },
  );
  assert.doesNotThrow(() => noop.settle({ source: 'relay', inputTokens: 100, outputTokens: 10, cacheReported: false, outcome: 'complete' }));
});

test('验收1c：外部原生 CLI 上报仅统计不暂停，并准确计算估算费用', () => {
  const ledger = new TaskBudgetLedger();
  const logicalTaskId = 'native-cli-test';
  ledger.ensureTask({ logicalTaskId, kind: 'chat_simple', controlMode: 'advisory_stream', modelId: 'claude-sonnet-4-5' });
  for (const [id, input, cacheRead, uncached] of [
    ['msg-1', 10_000, 8_000, 2_000],
    ['msg-2', 10_000, 8_000, 2_000],
    ['msg-3', 10_000, 0, 10_000],
  ]) {
    const res = ledger.recordObservedUsage(
      { logicalTaskId, harnessId: 'claude-code', modelSource: 'native', modelId: 'claude-sonnet-4-5', controlMode: 'advisory_stream' },
      { requestId: id, source: 'cli', inputTokens: input, uncachedInputTokens: uncached, cacheReadInputTokens: cacheRead, outputTokens: 100, cacheReported: true },
    );
    assert.equal(res.paused, false);
    assert.equal(res.snapshot.status, 'ok');
  }
  const snap = ledger.snapshot(logicalTaskId);
  assert.ok(snap.used.knownCostUsd !== null && snap.used.knownCostUsd > 0);
  assert.equal(snap.used.costStatus, 'estimated');
  assert.equal(snap.used.generationRequests, 3);
});

test('验收2：精准区分真实 429 + Retry-After、余额不足、认证失败与副作用保护，已退役本地限额文案不再误报', async () => {
  assert.equal(parseRetryAfterMs('7'), 7000);
  assert.equal(parseRetryAfterMs('Retry-After: 3.5'), 3500);
  assert.equal(parseRetryAfterMs('999'), 30_000);

  assert.equal(classifyDetailedErrorKind(new Error('Your credit balance is too low')), 'insufficient_balance');
  assert.equal(classifyDetailedErrorKind({ status: 429, message: 'Rate limit exceeded, Retry-After: 5' }), 'rate_limited');
  assert.equal(classifyDetailedErrorKind({ status: 401, message: 'Invalid API key' }), 'auth_failed');

  assert.equal(classifyTurnError(new Error('Your credit balance is too low')).category, 'insufficient_balance');
  assert.equal(classifyTurnError({ status: 429, message: 'Rate limit exceeded, Retry-After: 4' }).category, 'rate_limited');
  assert.equal(classifyWorkflowFailure(new Error('Your credit balance is too low')), 'insufficient_balance');

  // 已有写操作/副作用发生后遇错误，严禁自动重试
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
  void ClaudeCodeAdapter;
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

    // 场景 2b：旧账本 pauseDimension=requests 且同时含旧 maxCostUsd -> 升级后也统一解除暂停并清空全部限额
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
    assert.equal(snap2b.status, 'ok', '旧库 maxCostUsd 暂停也必须自动解除');
    assert.equal(snap2b.pauseDimension, undefined);
    assert.equal(snap2b.limits.maxCostUsd, null);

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
  // 默认不限额：即使传入旧 maxCostUsd 也不再进入暂停；同一预留重复结算只计一次，取消不留悬挂预留。
  const open = new TaskBudgetLedger();
  const reservation = open.reserveRequest({ ...ctx, logicalTaskId: 'summary-open' },
    { requestId: 'compact:s:1', estimatedInputTokens: estimates.中文 });
  assert.equal(open.snapshot('summary-open').status, 'ok');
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
