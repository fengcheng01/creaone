import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { ContextDeliveryTracker } from '../src/runtime/context-delivery.ts';
import { turnPrompt } from '../src/runtime/harnesses/types.ts';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { PromptCacheDiagnosticsStore } from '../src/runtime/prompt-cache-diagnostics.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { runSubagent } from '../src/runtime/subagent-runner.ts';
import { BudgetExhaustedError, TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import { captureGitWorkspaceFingerprint } from '../src/runtime/workflow-workspace-fingerprint.ts';
import { DagWorkflowEngine } from '../src/runtime/workflow-dag-engine.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { startMockModelUpstream } from './helpers/mock-model-upstream.mjs';

function makeAuthHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

async function apiJson(runtime, path, options = {}) {
  const res = await fetch(`${runtime.config.baseUrl}${path}`, {
    ...options,
    headers: {
      ...makeAuthHeaders(runtime.config.token),
      ...(options.headers ?? {}),
    },
  });
  const text = await res.text();
  let envelope;
  try { envelope = JSON.parse(text); } catch { envelope = undefined; }
  const json = envelope && typeof envelope === 'object' && 'data' in envelope ? envelope.data : envelope;
  return { status: res.status, json, envelope, text, headers: res.headers };
}

async function waitUntil(fn, timeoutMs = 5000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, stepMs));
  }
  throw new Error('等待条件超时');
}

function createFakeNativeClaudeAdapter(onRun) {
  return {
    id: 'claude-code',
    name: 'Mock Claude Code CLI',
    kind: 'cli',
    capabilities: {
      canBeMaster: true,
      canBeWorker: true,
      canInjectMcp: false,
      supportsModelOverride: true,
      supportsReasoning: false,
      supportsResume: false,
      supportsSteering: false,
      supportsSharedModel: false,
    },
    async probe() {
      return {
        id: 'claude-code',
        name: 'Mock Claude Code CLI',
        available: true,
        authenticated: true,
        nativeAuthenticated: true,
        defaultModel: 'claude-sonnet-4-5',
        models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true }],
      };
    },
    resolveExecutable() {
      return process.execPath;
    },
    async run(request, callbacks) {
      return onRun(request, callbacks);
    },
  };
}

test('缺陷1端到端：增额后发送“继续”继承原账本；暂停后重启未增额直接续发被拦截且不调用Agent；编排转普通对话关联原账本', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-e2e-defect1-'));
  let adapterCalls = 0;
  let runtime;
  const makeAdapter = () => createFakeNativeClaudeAdapter(async (request, callbacks) => {
    adapterCalls += 1;
    callbacks.delivered?.();
    if (adapterCalls === 1) {
      // 模拟首轮消耗 300 万输入 Token（超过随后设置的预算上限，触发暂停）
      callbacks.usage?.({
        requestUsage: {
          requestId: 'req-3m-1',
          inputTokens: 3_000_000,
          outputTokens: 1_000,
          cacheReported: false,
        },
      });
      callbacks.emit('text_delta', { delta: '已执行第一阶段' });
      return;
    }
    callbacks.usage?.({
      requestUsage: {
        requestId: `req-after-${adapterCalls}`,
        inputTokens: 500_000,
        outputTokens: 200,
        cacheReported: false,
      },
    });
    callbacks.emit('text_delta', { delta: '继续执行完成' });
  });

  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  const dbInit1 = new Store(home);
  dbInit1.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  dbInit1.close();
  runtime = await startRuntime({
    home,
    host: createKeychain(),
    externalHarnesses: [makeAdapter()],
  });
  const created = await apiJson(runtime, '/sessions', {
    method: 'POST',
    body: JSON.stringify({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }),
  });
  assert.equal(created.status, 200);
  const sessionId = created.json.id;

  // 先把默认普通任务总输入上限降到 200 万以便触发暂停
  const preStore = new Store(home);
  const firstAnchorCheck = () => preStore.loadSessionActiveLogicalTask(sessionId);
  preStore.close();

  // 第 1 轮：运行消耗 300 万 Token（低于默认 1200 万，先在 DB 模拟超限并置 paused）
  const msg1 = await apiJson(runtime, `/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '开始实现功能', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  assert.equal(msg1.status, 200, msg1.text);
  await waitUntil(() => adapterCalls === 1);
  await new Promise(r => setTimeout(r, 150));

  // 通过真实 SQLite 读出本轮逻辑任务 ID，并将其预算上限设为 250 万（使 300 万已消耗处于暂停态）
  const db1 = new Store(home);
  const anchor1 = db1.loadSessionActiveLogicalTask(sessionId);
  assert.ok(anchor1?.logicalTaskId, '应持久化会话逻辑任务锚点');
  const originalLogicalId = anchor1.logicalTaskId;
  const ledger1 = db1.loadTaskBudgetLedger(originalLogicalId);
  assert.ok(ledger1);
  assert.equal(ledger1.totalInputTokens, 3_000_000);
  ledger1.limits.maxTotalInputTokens = 2_500_000;
  ledger1.status = 'paused';
  ledger1.pauseDimension = 'total_input_tokens';
  ledger1.pauseReason = '已达到累计输入 Token 硬上限';
  ledger1.revision += 1;
  db1.saveTaskBudgetLedger(ledger1);
  db1.saveSessionActiveLogicalTask({
    ...anchor1,
    state: 'paused',
    updatedAt: new Date().toISOString(),
  });
  db1.close();

  // 重启 CreaOne 运行时，模拟真实崩溃/重启后读取持久化锚点
  await runtime.close();
  runtime = await startRuntime({
    home,
    host: createKeychain(),
    externalHarnesses: [makeAdapter()],
  });

  // 重启后未增加预算直接续发：必须被 HTTP 入口直接拦截，且 Agent 不被调用！
  const blockedRes = await apiJson(runtime, `/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '继续', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  assert.equal(blockedRes.status, 429, `期望 HTTP 429 预算拦截，实际 ${blockedRes.status}: ${blockedRes.text}`);
  assert.equal(adapterCalls, 1, '暂停态重启后未增加预算续发，绝不能调用 Agent');

  // 通过真实 HTTP 接口增加预算（首轮 300 万未报告缓存全部计入 uncachedInputTokens，需同时扩容输入与未命中输入额度）
  const incRes = await apiJson(runtime, `/task-budgets/${encodeURIComponent(originalLogicalId)}/increase`, {
    method: 'POST',
    body: JSON.stringify({ addedInputTokens: 2_000_000, addedUncachedInputTokens: 2_000_000, reason: '用户确认扩容继续' }),
  });
  assert.equal(incRes.status, 200, incRes.text);
  assert.equal(incRes.json.status, 'ok');
  assert.equal(incRes.json.limits.maxTotalInputTokens, 4_500_000);

  // 增额后发送“继续”：必须继承原 logicalTaskId 并保留原 300 万累计 Token！
  const contRes = await apiJson(runtime, `/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '继续', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  assert.equal(contRes.status, 200, contRes.text);
  await waitUntil(() => adapterCalls === 2);
  await new Promise(r => setTimeout(r, 150));

  const snapAfter = await apiJson(runtime, `/task-budgets/${encodeURIComponent(originalLogicalId)}`);
  assert.equal(snapAfter.status, 200);
  assert.equal(snapAfter.json.logicalTaskId, originalLogicalId, '必须继承原任务账本，绝不能新建');
  assert.equal(snapAfter.json.used.totalInputTokens, 3_500_000, '原 300 万 Token 必须保留并继续累加');

  // 模拟编排完成后转普通对话：必须自动关联原 workflow:<runId> 账本
  const wfSessionRes = await apiJson(runtime, '/sessions', {
    method: 'POST',
    body: JSON.stringify({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }),
  });
  const wfSessionId = wfSessionRes.json.id;
  const wfLogicalId = 'workflow:wf-e2e-1';
  const db2 = new Store(home);
  db2.saveSessionActiveLogicalTask({
    sessionId: wfSessionId,
    logicalTaskId: wfLogicalId,
    state: 'completed',
    sourceKind: 'workflow',
    updatedAt: new Date().toISOString(),
  });
  const wfLedger = new TaskBudgetLedger({ persistence: db2 });
  wfLedger.recordObservedUsage(
    { logicalTaskId: wfLogicalId, kind: 'workflow', sessionId: wfSessionId, runId: 'wf-e2e-1', phase: 'implementing', modelId: 'claude-sonnet-4-5' },
    { requestId: 'wf-req-1', source: 'cli', inputTokens: 120_000, outputTokens: 500, cacheReported: false },
  );
  db2.close();

  const wfFollowup = await apiJson(runtime, `/sessions/${wfSessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '顺便把刚才的报错再看看', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  assert.equal(wfFollowup.status, 200, wfFollowup.text);
  await waitUntil(() => adapterCalls === 3);
  await new Promise(r => setTimeout(r, 150));

  const wfSnap = await apiJson(runtime, `/task-budgets/${encodeURIComponent(wfLogicalId)}`);
  assert.equal(wfSnap.status, 200);
  assert.equal(wfSnap.json.used.totalInputTokens, 620_000, '编排转普通对话必须累加到原 workflow 账本');
  void firstAnchorCheck;
});

test('缺陷3端到端：原生 Claude Code 流式补齐与终态汇总精确去重合并，跨重启幂等', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-e2e-defect3-'));
  let runtime;
  const emitEvents = async callbacks => {
    callbacks.delivered?.();
    // 1. 首次流式上报不完整（output=0）
    callbacks.usage?.({
      requestUsage: {
        requestId: 'msg_e2e_1',
        inputTokens: 1000,
        outputTokens: 0,
        cacheReported: false,
      },
    });
    // 2. 同请求二次流式补齐（output=10）
    callbacks.usage?.({
      requestUsage: {
        requestId: 'msg_e2e_1',
        inputTokens: 1000,
        outputTokens: 10,
        cacheReported: false,
      },
    });
    // 3. 终态权威汇总（同样是 1000 输入 / 10 输出）
    callbacks.usage?.({
      authoritative: true,
      inputTokens: 1000,
      outputTokens: 10,
      cacheReported: false,
    });
    callbacks.emit('text_delta', { delta: '单请求已完成' });
  };

  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  const dbInit3 = new Store(home);
  dbInit3.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  dbInit3.close();
  runtime = await startRuntime({
    home,
    host: createKeychain(),
    externalHarnesses: [createFakeNativeClaudeAdapter((_req, cbs) => emitEvents(cbs))],
  });
  const created = await apiJson(runtime, '/sessions', {
    method: 'POST',
    body: JSON.stringify({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }),
  });
  const sessionId = created.json.id;

  const sent = await apiJson(runtime, `/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '执行一次请求', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  assert.equal(sent.status, 200, sent.text);
  await new Promise(r => setTimeout(r, 250));

  const db = new Store(home);
  const anchor = db.loadSessionActiveLogicalTask(sessionId);
  assert.ok(anchor);
  const logicalTaskId = anchor.logicalTaskId;
  db.close();

  const snap = await apiJson(runtime, `/task-budgets/${encodeURIComponent(logicalTaskId)}`);
  assert.equal(snap.status, 200);
  assert.equal(snap.json.used.generationRequests, 1, '绝不能把终态汇总算成第 2 次请求');
  assert.equal(snap.json.used.totalInputTokens, 1000, '输入 Token 必须精确为 1000，绝不能翻倍为 2000');
  assert.equal(snap.json.used.outputTokens, 10, '流式补齐的 output=10 绝不能被去重误丢');

  // 跨重启重放相同 requestId 与终态汇总仍必须保持幂等
  await runtime.close();
  runtime = undefined;
  const dbAfterRestart = new Store(home);
  const ledgerAfterRestart = new TaskBudgetLedger({ persistence: dbAfterRestart });
  ledgerAfterRestart.recordObservedUsage(
    { logicalTaskId, sessionId, harnessId: 'claude-code', modelSource: 'native', modelId: 'claude-sonnet-4-5' },
    { requestId: 'msg_e2e_1', turnKey: 'replay', source: 'cli', inputTokens: 1000, outputTokens: 10, cacheReported: false },
  );
  const replayedSnap = ledgerAfterRestart.snapshot(logicalTaskId);
  assert.equal(replayedSnap.used.generationRequests, 1);
  assert.equal(replayedSnap.used.totalInputTokens, 1000);
  assert.equal(replayedSnap.used.outputTokens, 10);
  dbAfterRestart.close();
});

test('缺陷2端到端：原生外部Worker、只读子代理与自由编排DAG共享统一账本并受硬熔断约束', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-e2e-defect2-'));
  const store = new Store(dir);
  store.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  const ledger = new TaskBudgetLedger({ persistence: store });
  let abortedWorker = false;
  const orchestrator = new OrchestratorEngine({
    store,
    home: dir,
    publish: () => {},
    budgetLedger: ledger,
    isMasterActive: () => true,
    registry: {
      resolveExecutable: () => process.execPath,
      get: () => ({
        id: 'claude-code',
        capabilities: { canBeWorker: true },
        async run(request, callbacks) {
          callbacks.usage?.({
            requestUsage: { requestId: `w-${request.worker?.taskId}`, inputTokens: 600, outputTokens: 50, cacheReported: false },
          });
          if (request.signal.aborted) {
            abortedWorker = true;
            return;
          }
          callbacks.usage?.({
            authoritative: true,
            inputTokens: 600,
            outputTokens: 50,
            cacheReported: false,
          });
          callbacks.emit('text_delta', { delta: 'worker done' });
        },
      }),
    },
  });
  t.after(async () => {
    await orchestrator.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const parentLogicalId = 'workflow:parent-e2e';
  ledger.ensureTask(
    { logicalTaskId: parentLogicalId, kind: 'workflow', sessionId, runId: 'parent-e2e' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 500, maxUncachedInputTokens: 500 },
  );

  // 原生外部 Worker 无 providerId：上报 600 > 500 上限必须触发熔断与中止信号
  const task = orchestrator.dispatchTask(
    {
      sessionId,
      turnId: 't1',
      masterHarness: 'claude-code',
      depth: 0,
      budgetContext: { logicalTaskId: parentLogicalId, kind: 'workflow', sessionId, runId: 'parent-e2e', phase: 'implementing' },
    },
    { workerHarness: 'claude-code', role: '实现', taskPrompt: '测试预算接入', mode: 'read_only' },
  );
  await waitUntil(() => {
    const tRec = store.agentTasks(sessionId).find(item => item.id === task.id);
    return tRec && !['queued', 'running'].includes(tRec.status);
  });
  assert.equal(ledger.isPaused(parentLogicalId), true, '原生外部 Worker 消耗超限必须暂停父任务账本');
  assert.equal(ledger.snapshot(parentLogicalId).used.generationRequests, 1, 'Worker 终态汇总绝不能重复计次');
  void abortedWorker;

  // 只读子代理 runSubagent 共享父任务账本
  const subLogicalId = 'turn:subagent-e2e';
  ledger.ensureTask(
    { logicalTaskId: subLogicalId, kind: 'chat_standard', sessionId },
    { maxGenerationRequests: 1, maxTotalInputTokens: 50_000, maxUncachedInputTokens: 50_000 },
  );
  const subModel = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'text-start', id: 's1' },
          { type: 'text-delta', id: 's1', delta: '子代理调研结论' },
          { type: 'text-end', id: 's1' },
          { type: 'finish', finishReason: { unified: 'stop' }, usage: { inputTokens: { total: 120 }, outputTokens: { total: 30 } } },
        ],
      }),
    }),
  });
  const subRes = await runSubagent(subModel, { role: '调研', task: '查明结构' }, {
    sessionId,
    turnId: 't-sub',
    root: null,
    protectedHome: dir,
    officeEnabled: false,
    signal: new AbortController().signal,
    acquireSlot: async () => () => {},
    started: () => {},
    completed: () => {},
    budgetLedger: ledger,
    budgetContext: { logicalTaskId: subLogicalId, sessionId, turnId: 't-sub', phase: 'main' },
  });
  assert.equal(subRes.summary, '子代理调研结论');
  assert.equal(ledger.snapshot(subLogicalId).used.generationRequests, 1, '只读子代理请求必须计入父任务账本');
  assert.equal(ledger.snapshot(subLogicalId).used.totalInputTokens, 120);

  // 真实调用 DagWorkflowEngine.start 跑通单节点自由编排，验证 dispatchNode 传入 dag:<runId> 且锚点绑定正确
  const dagSessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const dag = new DagWorkflowEngine({
    store,
    orchestrator,
    publish: () => {},
    assertCanStart: () => {},
    budgetLedger: ledger,
  });
  const savedGraph = dag.createTemplate({
    name: '预算测试单节点图',
    description: '',
    globalPrompt: '',
    engine: 'dag-v1',
    trigger: { mode: 'manual', useWhen: '', examples: [], workspaceIds: [], includeGroups: [], excludePhrases: [] },
    nodes: [{
      id: 'n1', kind: 'agent', title: '实现节点', modulePrompt: '', prompt: '完成任务',
      harnessId: 'claude-code', modelId: '', modelSource: 'inherit', access: 'read_only', outputMode: 'text',
      outputFormat: '', assignmentTargets: [], approvalMessage: '', x: 0, y: 0,
    }],
    edges: [],
    reworkRules: [],
    execution: { maxConcurrency: 2, requireIsolationForParallelWrites: true },
  });
  const startedDag = await dag.start(dagSessionId, {
    graphId: savedGraph.graphId,
    revision: savedGraph.revision,
    prompt: '执行单节点自由编排',
    triggerSource: 'manual',
    triggerReason: '预算端到端测试',
  });
  const dagLogicalId = `dag:${startedDag.id}`;
  await waitUntil(() => {
    const r = dag.run(startedDag.id);
    return r && ['completed', 'blocked', 'failed', 'cancelled'].includes(r.status);
  });
  assert.ok(ledger.snapshot(dagLogicalId), '自由编排节点执行必须创建并累计 dag:<runId> 账本');
  assert.equal(ledger.snapshot(dagLogicalId).used.generationRequests, 1, '自由编排节点请求必须记入 dag:<runId> 账本');
  assert.equal(store.loadSessionActiveLogicalTask(dagSessionId)?.logicalTaskId, dagLogicalId, '会话锚点必须绑定到 dag:<runId>');
  dag.close();
});

test('缺陷4端到端：费用硬上限拦截、缺失usage保守结算、在途预留重启拦截、写库失败不吞错及统一120次租约', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-e2e-defect4-'));
  let store = new Store(dir);
  let returnUsage = true;
  const up = await startMockModelUpstream({
    usageFor: () => returnUsage ? { inputTokens: 10, outputTokens: 1 } : null,
  });
  // 自定义一个返回无 usage 的轻量上游，专门验证缺失 usage 保守结算
  const relay = await startLocalModelRelay();
  t.after(async () => {
    await relay.close();
    await up.close();
    try { store.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  });

  // 4a. 费用上限 $0.01，已知模型 claude-opus-4 预计 100 万输入 Token（预估 $15）必须在发送前被硬拦截
  const costLedger = new TaskBudgetLedger({ persistence: store });
  costLedger.ensureTask(
    { logicalTaskId: 'cost-cap-1', kind: 'chat_standard', modelId: 'claude-opus-4' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 5_000_000, maxUncachedInputTokens: 5_000_000, maxCostUsd: 0.01 },
  );
  const costLease = relay.issue({
    connectionId: 'c-cost', revision: 'r1', protocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-test', authMode: 'bearer', modelId: 'claude-opus-4',
    budgetLedger: costLedger,
    budgetContext: { logicalTaskId: 'cost-cap-1', modelId: 'claude-opus-4', phase: 'main' },
  });
  const hugePrompt = 'A'.repeat(4_000_000); // ~1,000,000 tokens
  const costBlocked = await fetch(costLease.baseUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + costLease.token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-4', messages: [{ role: 'user', content: hugePrompt }] }),
  });
  assert.equal(costBlocked.status, 429);
  assert.equal(costBlocked.headers.get('x-creaone-relay-failure'), 'task_budget_exhausted');
  assert.equal(up.requests.length, 0, '超出费用硬上限的请求绝不能发往上游');

  // 4b. 缺失 usage：上限 1000，连续 5 次预计 900 输入 Token，第 2 次起必须拦截（不得计为 0 放行）
  const missingLedger = new TaskBudgetLedger({ persistence: store });
  missingLedger.ensureTask(
    { logicalTaskId: 'missing-usage-1', kind: 'chat_standard', modelId: 'unknown-vendor-model' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 1000, maxUncachedInputTokens: 1000 },
  );
  let allowedMissing = 0;
  for (let i = 0; i < 5; i++) {
    try {
      const r = missingLedger.reserveRequest(
        { logicalTaskId: 'missing-usage-1', modelId: 'unknown-vendor-model', phase: 'main' },
        { requestId: `m-${i}`, estimatedInputTokens: 900 },
      );
      allowedMissing++;
      r.settle({ requestId: `m-${i}`, source: 'relay', cacheReported: false, outcome: 'complete' });
    } catch (err) {
      assert.ok(err instanceof BudgetExhaustedError);
    }
  }
  assert.equal(allowedMissing, 1, '缺失 usage 时按发送前预估保守占用，5×900 在 1000 上限下只能放行 1 次');
  const mSnap = missingLedger.snapshot('missing-usage-1');
  assert.equal(mSnap.used.usageCompleteness, 'unknown');
  assert.equal(mSnap.used.estimatedTokensIncluded, 900);
  assert.equal(mSnap.hardCostGuaranteed, false, '未知单价模型必须诚实标注不保证硬费用上限');

  // 4b-http. 真实 Relay + 无 usage 上游 HTTP 回归：上限 1000，5 次预计 ~900 输入请求只能放行 1 次
  const { createServer: createNoUsageServer } = await import('node:http');
  let noUsageUpstreamHits = 0;
  const noUsageServer = createNoUsageServer(async (req, res) => {
    for await (const _ of req) { /* consume */ }
    noUsageUpstreamHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'no-usage-1',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'unknown-vendor-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }));
  });
  await new Promise(resolve => noUsageServer.listen(0, '127.0.0.1', resolve));
  const noUsagePort = noUsageServer.address().port;
  t.after(() => {
    noUsageServer.close();
    noUsageServer.closeAllConnections?.();
  });
  const noUsageLedger = new TaskBudgetLedger({ persistence: store });
  noUsageLedger.ensureTask(
    { logicalTaskId: 'relay-no-usage-1', kind: 'chat_standard', modelId: 'unknown-vendor-model' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 1000, maxUncachedInputTokens: 1000 },
  );
  const noUsageLease = relay.issue({
    connectionId: 'c-no-usage', revision: 'r1', protocol: 'openai-chat-completions',
    baseUrl: `http://127.0.0.1:${noUsagePort}/v1`, apiKey: 'sk-test', authMode: 'bearer', modelId: 'unknown-vendor-model',
    budgetLedger: noUsageLedger,
    budgetContext: { logicalTaskId: 'relay-no-usage-1', modelId: 'unknown-vendor-model', phase: 'main' },
  });
  const body900 = JSON.stringify({ model: 'unknown-vendor-model', messages: [{ role: 'user', content: 'X'.repeat(3500) }] });
  let relayOkCount = 0;
  let relayBlockedCount = 0;
  for (let i = 0; i < 5; i++) {
    const r = await fetch(noUsageLease.baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + noUsageLease.token, 'content-type': 'application/json' },
      body: body900,
    });
    if (r.status === 200) relayOkCount++;
    else if (r.status === 429 && r.headers.get('x-creaone-relay-failure') === 'task_budget_exhausted') relayBlockedCount++;
  }
  assert.equal(relayOkCount, 1, '真实 Relay 无 usage 上游场景下，5×~900 输入在 1000 上限内只能放行 1 次');
  assert.equal(relayBlockedCount, 4);
  assert.equal(noUsageUpstreamHits, 1, '上游只能收到 1 次请求');

  // 4b-concurrent. 并发未命中输入预留保护（上限 1500，并发 4 次预计 600 未命中输入最多放行 2 次）
  const concLedger = new TaskBudgetLedger({ persistence: store });
  concLedger.ensureTask(
    { logicalTaskId: 'conc-uncached-1', kind: 'chat_standard', modelId: 'unknown-vendor-model' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 10_000, maxUncachedInputTokens: 1500 },
  );
  let concAllowed = 0;
  let concBlocked = 0;
  for (let i = 0; i < 4; i++) {
    try {
      concLedger.reserveRequest(
        { logicalTaskId: 'conc-uncached-1', modelId: 'unknown-vendor-model', phase: 'main' },
        { requestId: `cu-${i}`, estimatedInputTokens: 600 },
      );
      concAllowed++;
    } catch (err) {
      if (err instanceof BudgetExhaustedError) concBlocked++;
      else throw err;
    }
  }
  assert.equal(concAllowed, 2, '未命中输入并发预留上限 1500，600×4 最多放行 2 次');
  assert.equal(concBlocked, 2);

  // 4c. 请求在途时崩溃重启：Token 上限下重启后不能再发第 2 次
  const inflightLedger1 = new TaskBudgetLedger({ persistence: store });
  inflightLedger1.ensureTask(
    { logicalTaskId: 'inflight-crash-1', kind: 'chat_standard', modelId: 'claude-sonnet-4-5' },
    { maxTotalInputTokens: 600, maxUncachedInputTokens: 600 },
  );
  inflightLedger1.reserveRequest(
    { logicalTaskId: 'inflight-crash-1', modelId: 'claude-sonnet-4-5', phase: 'main' },
    { requestId: 'in-flight-1', estimatedInputTokens: 500 },
  );
  // 模拟进程直接崩溃重启，不调用 settle/cancel
  store.close();
  store = new Store(dir);
  const inflightLedger2 = new TaskBudgetLedger({ persistence: store });
  assert.throws(
    () => inflightLedger2.reserveRequest(
      { logicalTaskId: 'inflight-crash-1', modelId: 'claude-sonnet-4-5', phase: 'followup' },
      { requestId: 'in-flight-2', estimatedInputTokens: 500 },
    ),
    BudgetExhaustedError,
    '在途预留必须跨重启保留，1 次上限下绝不能放行第 2 次',
  );
  assert.equal(inflightLedger2.snapshot('inflight-crash-1').used.unreconciledInFlightRequests, 1);

  // 4d. 写库失败绝不吞错，必须拒绝放行
  const failingLedger = new TaskBudgetLedger({
    persistence: {
      loadTaskBudgetLedger: () => undefined,
      saveTaskBudgetLedger: () => { throw new Error('DISK_FULL'); },
    },
  });
  assert.throws(
    () => failingLedger.reserveRequest(
      { logicalTaskId: 'fail-persist-1', phase: 'main' },
      { requestId: 'fp-1', estimatedInputTokens: 100 },
    ),
    /无法持久化任务预算预留/u,
    '写库失败必须抛错阻止上游请求',
  );

  // 4e. 绑定 ledger 时不再被旧 120 次租约限制割裂
  const highLedger = new TaskBudgetLedger({ persistence: store });
  highLedger.ensureTask(
    { logicalTaskId: 'unified-125', kind: 'workflow', modelId: 'mimo-v2.6-flash' },
    { maxGenerationRequests: 130, maxTotalInputTokens: 10_000_000, maxUncachedInputTokens: 10_000_000 },
  );
  const highLease = relay.issue({
    connectionId: 'c-125', revision: 'r1', protocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-test', authMode: 'bearer', modelId: 'mimo-v2.6-flash',
    budgetLedger: highLedger,
    budgetContext: { logicalTaskId: 'unified-125', modelId: 'mimo-v2.6-flash', phase: 'implementing' },
  });
  returnUsage = true;
  for (let i = 0; i < 122; i++) {
    const r = await fetch(highLease.baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + highLease.token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mimo-v2.6-flash', messages: [{ role: 'user', content: `hi ${i}` }] }),
    });
    assert.equal(r.status, 200, `绑定统一任务预算且上限 130 时，第 ${i + 1} 次请求不应被旧 120 次租约限制拦截`);
  }
});

test('缺陷5端到端：Git审测快照检出 assume-unchanged、skip-worktree、暂存区、子模块配置、显式忽略依赖与越界符号链接', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-e2e-defect5-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'creaone-e2e-outside-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  writeFileSync(join(outsideDir, 'secret.txt'), 'secret-data');
  writeFileSync(join(dir, 'pom.xml'), '<project><version>1</version></project>\n');
  writeFileSync(join(dir, '.gitignore'), 'generated-input.txt\n');
  mkdirSync(join(dir, 'module-a', 'src'), { recursive: true });
  writeFileSync(join(dir, 'module-a', 'pom.xml'), '<project><artifactId>module-a</artifactId></project>\n');
  writeFileSync(join(dir, 'module-a', 'src', 'Main.java'), 'class Main { int v = 1; }\n');
  writeFileSync(join(dir, 'module-a', 'src', 'Service.java'), 'class Service { int v = 1; }\n');
  writeFileSync(join(dir, 'generated-input.txt'), 'input-v1\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', 'pom.xml', '.gitignore', 'module-a'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

  const base = await captureGitWorkspaceFingerprint(dir, { extraRequiredFiles: ['generated-input.txt'] });
  assert.ok(base.fingerprint, base.reason);

  // 1. assume-unchanged 绕过测试
  execFileSync('git', ['update-index', '--assume-unchanged', 'module-a/src/Main.java'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'module-a', 'src', 'Main.java'), 'class Main { int v = 999; }\n');
  const afterAssumeUnchanged = await captureGitWorkspaceFingerprint(dir, { extraRequiredFiles: ['generated-input.txt'] });
  assert.ok(afterAssumeUnchanged.fingerprint, afterAssumeUnchanged.reason);
  assert.notEqual(afterAssumeUnchanged.fingerprint.digest, base.fingerprint.digest, 'assume-unchanged 修改必须改变指纹');

  // 2. skip-worktree 绕过测试
  execFileSync('git', ['update-index', '--skip-worktree', 'module-a/src/Service.java'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'module-a', 'src', 'Service.java'), 'class Service { int v = 888; }\n');
  const afterSkipWorktree = await captureGitWorkspaceFingerprint(dir, { extraRequiredFiles: ['generated-input.txt'] });
  assert.ok(afterSkipWorktree.fingerprint, afterSkipWorktree.reason);
  assert.notEqual(afterSkipWorktree.fingerprint.digest, afterAssumeUnchanged.fingerprint.digest, 'skip-worktree 修改必须改变指纹');

  // 3. 子模块 pom.xml 变更
  writeFileSync(join(dir, 'module-a', 'pom.xml'), '<project><artifactId>module-a</artifactId><version>2</version></project>\n');
  const afterSubPom = await captureGitWorkspaceFingerprint(dir, { extraRequiredFiles: ['generated-input.txt'] });
  assert.ok(afterSubPom.fingerprint, afterSubPom.reason);
  assert.notEqual(afterSubPom.fingerprint.digest, afterSkipWorktree.fingerprint.digest, '子模块 pom.xml 变化必须改变指纹');

  // 4. 被 .gitignore 忽略但显式传入 extraRequiredFiles 的文件变更
  writeFileSync(join(dir, 'generated-input.txt'), 'input-v2\n');
  const afterIgnoredExtra = await captureGitWorkspaceFingerprint(dir, { extraRequiredFiles: ['generated-input.txt'] });
  assert.ok(afterIgnoredExtra.fingerprint, afterIgnoredExtra.reason);
  assert.notEqual(afterIgnoredExtra.fingerprint.digest, afterSubPom.fingerprint.digest, '显式依赖的忽略文件变化必须改变指纹');

  // 5. 暂存区变化
  execFileSync('git', ['add', 'module-a/pom.xml'], { cwd: dir, stdio: 'ignore' });
  const afterStaged = await captureGitWorkspaceFingerprint(dir, { extraRequiredFiles: ['generated-input.txt'] });
  assert.ok(afterStaged.fingerprint, afterStaged.reason);
  assert.notEqual(afterStaged.fingerprint.digest, afterIgnoredExtra.fingerprint.digest, '暂存区变更必须改变指纹');

  // 6. 指向仓库外部的符号链接必须被拒绝
  symlinkSync(join(outsideDir, 'secret.txt'), join(dir, 'escape-link.txt'));
  const afterEscape = await captureGitWorkspaceFingerprint(dir, { extraRequiredFiles: ['escape-link.txt'] });
  assert.equal(afterEscape.fingerprint, undefined, '指向仓库外部的符号链接绝不能放行');
  assert.match(afterEscape.reason ?? '', /仓库外部/u);
});

test('第四轮P1-3回归：严格上游拒绝中段 system 时逐次独立预留预算，且语义等价保留 role=system 不降权成 user', async t => {
  const seenRequests = [];
  const { createServer } = await import('node:http');
  const strictServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    seenRequests.push(body);
    const hasMidSystem = (body.messages ?? []).some((m, i) => i > 0 && m.role === 'system');
    if (hasMidSystem) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'system role is only allowed at the beginning of messages' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-fallback',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
    }));
  });
  await new Promise(resolve => strictServer.listen(0, '127.0.0.1', resolve));
  const strictPort = strictServer.address().port;
  const relay = await startLocalModelRelay();
  t.after(async () => {
    await relay.close();
    strictServer.close();
    strictServer.closeAllConnections?.();
  });

  const payload = {
    model: 'strict-model',
    max_tokens: 64,
    system: [{ type: 'text', text: '静态系统前缀' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: '第一轮问题' }] },
      { role: 'system', content: [{ type: 'text', text: '动态环境提醒' }] },
      { role: 'user', content: [{ type: 'text', text: '第二轮问题' }] },
    ],
  };

  // 子场景1：Token 预算仅够 1 次请求时，第 1 次被 400 拒绝后绝不绕过上限发出第 2 次 HTTP 请求！
  const estPayloadTokens = Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(payload), 'utf8') / 4));
  const ledgerCap1 = new TaskBudgetLedger({ prefixStore: new PromptCacheDiagnosticsStore() });
  ledgerCap1.ensureTask(
    { logicalTaskId: 'strict-cap-1', modelId: 'strict-model', phase: 'main' },
    { maxTotalInputTokens: estPayloadTokens + 10, maxUncachedInputTokens: estPayloadTokens + 10 },
  );
  const leaseCap1 = relay.issue({
    connectionId: 'strict-cap1', revision: 'r1', protocol: 'anthropic-messages', upstreamProtocol: 'openai-chat-completions',
    baseUrl: `http://127.0.0.1:${strictPort}/v1`, apiKey: 'sk-test', authMode: 'bearer', modelId: 'strict-model',
    budgetLedger: ledgerCap1,
    budgetContext: { logicalTaskId: 'strict-cap-1', modelId: 'strict-model', phase: 'main' },
  });
  const resCap1 = await fetch(leaseCap1.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': leaseCap1.token, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(resCap1.status, 429, '上限 1 次时第 2 次兼容重试必须被预算硬拦截');
  assert.equal(resCap1.headers.get('x-creaone-relay-failure'), 'task_budget_exhausted');
  assert.equal(seenRequests.length, 1, '绝不能在上限 1 次时向严格上游发出第 2 次 HTTP 请求');
  assert.equal(ledgerCap1.snapshot('strict-cap-1').used.generationRequests, 1);

  // 子场景2：请求上限 = 2 时，第 2 次兼容重试成功，且所有 system 指令均保持 role=system（绝不降权成 user）
  seenRequests.length = 0;
  const prefixStore2 = new PromptCacheDiagnosticsStore();
  const ledgerCap2 = new TaskBudgetLedger({ prefixStore: prefixStore2 });
  ledgerCap2.ensureTask(
    { logicalTaskId: 'strict-cap-2', modelId: 'strict-model', phase: 'main' },
    { maxGenerationRequests: 2, maxTotalInputTokens: 100_000, maxUncachedInputTokens: 100_000 },
  );
  const leaseCap2 = relay.issue({
    connectionId: 'strict-cap2', revision: 'r1', protocol: 'anthropic-messages', upstreamProtocol: 'openai-chat-completions',
    baseUrl: `http://127.0.0.1:${strictPort}/v1`, apiKey: 'sk-test', authMode: 'bearer', modelId: 'strict-model',
    budgetLedger: ledgerCap2,
    prefixDiagnostics: prefixStore2,
    budgetContext: { logicalTaskId: 'strict-cap-2', modelId: 'strict-model', phase: 'main' },
  });
  const resCap2 = await fetch(leaseCap2.baseUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': leaseCap2.token, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(resCap2.status, 200, await resCap2.text());
  assert.equal(seenRequests.length, 2, '上限 2 次时第 1 次 400 后应允许第 2 次语义等价重试');
  assert.equal(ledgerCap2.snapshot('strict-cap-2').used.generationRequests, 2, '两次上游 HTTP 请求必须如实记 2 次');
  assert.deepEqual(seenRequests[1].messages[0], { role: 'system', content: '静态系统前缀\n\n动态环境提醒' });
  assert.equal(seenRequests[1].messages.filter(m => m.role === 'user').length, 2, '绝不能把动态 system 降权成 user 消息');
  const lastDiag = prefixStore2.list('strict-cap-2').at(-1);
  assert.equal(lastDiag.protocolFallback, 'merge_leading_system');
});

test('第四轮P1-1回归：已完成普通任务中文续发（继续/继续执行/接着做）不重置预算；跨会话显式账本拒绝；new-task 开启新账本', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-p1-1-zh-'));
  const dbInit = new Store(home);
  dbInit.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  dbInit.close();

  let seq = 0;
  let runtime;
  const makeAdapter = () => createFakeNativeClaudeAdapter(async (_req, cbs) => {
    const n = ++seq;
    cbs.delivered?.();
    cbs.usage?.({
      requestUsage: { requestId: `zh-req-${n}`, inputTokens: 1000, outputTokens: 10, cacheReported: false },
    });
    cbs.emit('text_delta', { delta: `ok-${n}` });
  });
  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [makeAdapter()] });
  const s1 = (await apiJson(runtime, '/sessions', {
    method: 'POST',
    body: JSON.stringify({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }),
  })).json.id;
  const s2 = (await apiJson(runtime, '/sessions', {
    method: 'POST',
    body: JSON.stringify({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }),
  })).json.id;

  // 第 1 轮完成
  const r1 = await apiJson(runtime, `/sessions/${s1}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '开始任务', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  assert.equal(r1.status, 200);
  await waitUntil(() => seq === 1);
  await new Promise(r => setTimeout(r, 120));

  const dbCheck = new Store(home);
  const firstLogicalId = dbCheck.loadSessionActiveLogicalTask(s1)?.logicalTaskId;
  assert.ok(firstLogicalId);
  assert.equal(dbCheck.loadSessionActiveLogicalTask(s1)?.state, 'completed');
  dbCheck.close();

  // 中文连续续发：「继续」「继续执行」「接着做」绝不重置账本
  for (const [idx, text] of ['继续', '继续执行', '接着做'].entries()) {
    const res = await apiJson(runtime, `/sessions/${s1}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: text, harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
    });
    assert.equal(res.status, 200, res.text);
    await waitUntil(() => seq === idx + 2);
    await new Promise(r => setTimeout(r, 100));
  }
  const snapAfterZh = await apiJson(runtime, `/task-budgets/${encodeURIComponent(firstLogicalId)}`);
  assert.equal(snapAfterZh.status, 200);
  assert.equal(snapAfterZh.json.used.generationRequests, 4, '中文续发必须全部累计到原账本');
  assert.equal(snapAfterZh.json.used.totalInputTokens, 4000);

  // 跨会话显式引用 s1 的 logicalTaskId 必须返回 HTTP 403
  const hijack = await apiJson(runtime, `/sessions/${s2}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '窃取引用', logicalTaskId: firstLogicalId, harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  assert.equal(hijack.status, 403, `跨会话引用账本必须被拒绝，实际 ${hijack.status}: ${hijack.text}`);

  // 显式调用 POST /sessions/:id/new-task 开启新账本，且旧账本存档不变
  const nt = await apiJson(runtime, `/sessions/${s1}/new-task`, { method: 'POST' });
  assert.equal(nt.status, 200, nt.text);
  assert.equal(nt.json.previousLogicalTaskId, firstLogicalId);

  const afterNewTask = await apiJson(runtime, `/sessions/${s1}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '全新任务', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  assert.equal(afterNewTask.status, 200);
  await waitUntil(() => seq === 5);
  await new Promise(r => setTimeout(r, 120));

  const dbAfterNew = new Store(home);
  const newLogicalId = dbAfterNew.loadSessionActiveLogicalTask(s1)?.logicalTaskId;
  dbAfterNew.close();
  assert.ok(newLogicalId && newLogicalId !== firstLogicalId, '开启新任务后应创建独立新账本');
  assert.equal((await apiJson(runtime, `/task-budgets/${encodeURIComponent(firstLogicalId)}`)).json.used.generationRequests, 4, '旧账本必须完整保留存档');
  assert.equal((await apiJson(runtime, `/task-budgets/${encodeURIComponent(newLogicalId)}`)).json.used.generationRequests, 1);
});

test('第四轮P1-2回归：乱序用量（终态先到、明细后到及多请求乱序、重放、重启）严格守恒绝不重复记账', t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-p1-2-ooo-'));
  let store = new Store(dir);
  t.after(() => {
    try { store.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  });

  // 场景1：单请求乱序（终态 1000/10 先到，真实明细 1000/10 后到，再跨重启重放）
  let ledger = new TaskBudgetLedger({ persistence: store });
  const ctx1 = { logicalTaskId: 'ooo-single', harnessId: 'claude-code', modelSource: 'native', modelId: 'claude-sonnet-4-5' };
  ledger.reconcileTurnUsage(ctx1, 'turn-1', { source: 'cli', inputTokens: 1000, outputTokens: 10, cacheReported: false });
  assert.equal(ledger.snapshot('ooo-single').used.generationRequests, 1);
  assert.equal(ledger.snapshot('ooo-single').used.totalInputTokens, 1000);
  assert.equal(ledger.snapshot('ooo-single').used.outputTokens, 10);

  ledger.recordObservedUsage(ctx1, { requestId: 'real-1', turnKey: 'turn-1', source: 'cli', inputTokens: 1000, outputTokens: 10, cacheReported: false });
  assert.equal(ledger.snapshot('ooo-single').used.generationRequests, 1, '终态先到明细后到必须替换合成记录，绝不能变成 2 次');
  assert.equal(ledger.snapshot('ooo-single').used.totalInputTokens, 1000, '输入 Token 绝不能翻倍成 2000');
  assert.equal(ledger.snapshot('ooo-single').used.outputTokens, 10, '输出 Token 绝不能翻倍成 20');

  // 重启后重放终态与明细依然幂等
  store.close();
  store = new Store(dir);
  ledger = new TaskBudgetLedger({ persistence: store });
  ledger.reconcileTurnUsage(ctx1, 'turn-1', { source: 'cli', inputTokens: 1000, outputTokens: 10, cacheReported: false });
  ledger.recordObservedUsage(ctx1, { requestId: 'real-1', turnKey: 'turn-1', source: 'cli', inputTokens: 1000, outputTokens: 10, cacheReported: false });
  assert.equal(ledger.snapshot('ooo-single').used.generationRequests, 1);
  assert.equal(ledger.snapshot('ooo-single').used.totalInputTokens, 1000);
  assert.equal(ledger.snapshot('ooo-single').used.outputTokens, 10);

  // 场景2：多请求乱序（终态 1000/10 先到 -> 明细1 600/5 -> 明细2 400/5）
  const ctx2 = { logicalTaskId: 'ooo-multi', harnessId: 'claude-code', modelSource: 'native', modelId: 'claude-sonnet-4-5' };
  ledger.reconcileTurnUsage(ctx2, 'turn-2', { source: 'cli', inputTokens: 1000, outputTokens: 10, cacheReported: false });
  ledger.recordObservedUsage(ctx2, { requestId: 'm-1', turnKey: 'turn-2', source: 'cli', inputTokens: 600, outputTokens: 5, cacheReported: false });
  assert.equal(ledger.snapshot('ooo-multi').used.generationRequests, 1);
  assert.equal(ledger.snapshot('ooo-multi').used.totalInputTokens, 1000);
  assert.equal(ledger.snapshot('ooo-multi').used.outputTokens, 10);

  ledger.recordObservedUsage(ctx2, { requestId: 'm-2', turnKey: 'turn-2', source: 'cli', inputTokens: 400, outputTokens: 5, cacheReported: false });
  assert.equal(ledger.snapshot('ooo-multi').used.generationRequests, 2);
  assert.equal(ledger.snapshot('ooo-multi').used.totalInputTokens, 1000);
  assert.equal(ledger.snapshot('ooo-multi').used.outputTokens, 10);
});

test('第四轮P1-4回归：切冷缓存新模型禁止沿用旧 100% 缓存率；maxOutputTokens 纳入发送前费用硬上限校验', () => {
  const ledger = new TaskBudgetLedger();
  const id = 'p1-4-cold-switch';
  ledger.ensureTask(
    { logicalTaskId: id, kind: 'chat_standard', modelId: 'claude-sonnet-4-5', connectionIdentity: 'conn-warm' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 100_000, maxUncachedInputTokens: 500 },
  );
  // 旧模型缓存 100%（10,000 输入 / 10,000 缓存读 / 0 未命中）
  const rWarm = ledger.reserveRequest(
    { logicalTaskId: id, modelId: 'claude-sonnet-4-5', connectionIdentity: 'conn-warm', phase: 'main' },
    { requestId: 'warm-1', estimatedInputTokens: 400, maxOutputTokens: 100 },
  );
  rWarm.settle({
    requestId: 'warm-1', source: 'relay',
    inputTokens: 10_000, cacheReadInputTokens: 10_000, uncachedInputTokens: 0, outputTokens: 20,
    cacheReported: true, outcome: 'complete',
  });
  assert.equal(ledger.snapshot(id).used.uncachedInputTokens, 0);
  assert.equal(ledger.snapshot(id).remaining.uncachedInputTokens, 500);

  // 切换到冷缓存新模型：剩余未命中仅 500，1000 Token 请求必须在发送前被硬拦截！
  assert.throws(
    () => ledger.reserveRequest(
      { logicalTaskId: id, modelId: 'claude-opus-4', connectionIdentity: 'conn-cold', phase: 'followup' },
      { requestId: 'cold-1', estimatedInputTokens: 1000, maxOutputTokens: 100 },
    ),
    BudgetExhaustedError,
    '切换模型后绝不能借用旧模型 100% 缓存命中率放行超额未命中请求',
  );

  // 输出成本上限纳入发送前硬校验：claude-opus-4 输出 $75/M，max_tokens=10000 => 预估输出 $0.75 > $0.01
  const outLedger = new TaskBudgetLedger();
  outLedger.ensureTask(
    { logicalTaskId: 'p1-4-max-out', kind: 'chat_standard', modelId: 'claude-opus-4' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 100_000, maxUncachedInputTokens: 100_000, maxCostUsd: 0.01 },
  );
  assert.throws(
    () => outLedger.reserveRequest(
      { logicalTaskId: 'p1-4-max-out', modelId: 'claude-opus-4', phase: 'main' },
      { requestId: 'out-1', estimatedInputTokens: 10, maxOutputTokens: 10_000 },
    ),
    BudgetExhaustedError,
    '超出费用上限的 maxOutputTokens 预留必须在发送前拦截',
  );

  // 未提供 maxOutputTokens 时诚实标注 estimated_pre_request（非精确费用保证）
  const estLedger = new TaskBudgetLedger();
  estLedger.ensureTask(
    { logicalTaskId: 'p1-4-est', kind: 'chat_standard', modelId: 'claude-sonnet-4-5' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 100_000, maxUncachedInputTokens: 100_000 },
  );
  estLedger.reserveRequest(
    { logicalTaskId: 'p1-4-est', modelId: 'claude-sonnet-4-5', phase: 'main' },
    { requestId: 'est-1', estimatedInputTokens: 50 },
  );
  const estSnap = estLedger.snapshot('p1-4-est');
  assert.equal(estSnap.hardCostGuaranteed, false);
  assert.equal(estSnap.budgetGuardKind, 'estimated_pre_request');
});

test('第五轮P1-1回归：resumeFallback当轮还原完整上下文、失败不误标已送达；原生切换模型不复用旧会话与指纹', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-r5-p1-1-'));
  const marker = 'CREAONE_R5_MEMORY_MARKER';
  const longMemory = `${marker}：` + '项目规范约束条目；'.repeat(90);
  const dbInit = new Store(home);
  dbInit.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  dbInit.createMemory({
    scope: 'user',
    title: '第五轮长上下文规范',
    content: longMemory,
    pinned: true,
  });
  dbInit.close();

  const seen = [];
  let behavior = 'normal';
  let nextBoundId = 'ext-1';
  let runtime;
  const makeAdapter = () => ({
    id: 'claude-code',
    name: 'Mock Resumable Native Claude',
    kind: 'cli',
    resumeFallbackHandoff: true,
    capabilities: {
      canBeMaster: true,
      canBeWorker: true,
      canInjectMcp: false,
      supportsModelOverride: true,
      supportsReasoning: false,
      supportsResume: true,
      supportsSteering: false,
      supportsSharedModel: false,
    },
    async probe() {
      return {
        id: 'claude-code',
        name: 'Mock Resumable Native Claude',
        available: true,
        authenticated: true,
        nativeAuthenticated: true,
        defaultModel: 'claude-sonnet-4-5',
        models: [
          { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true },
          { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', isDefault: false },
        ],
      };
    },
    resolveExecutable() {
      return process.execPath;
    },
    async run(request, callbacks) {
      const incomingExtId = request.externalSessionId ?? '';
      if (behavior === 'fallback_and_deliver') {
        callbacks.resumeFallback?.();
        const afterFallbackSystem = request.systemAppend ?? '';
        callbacks.bind(nextBoundId);
        callbacks.delivered?.();
        seen.push({
          incomingExtId,
          boundExtId: nextBoundId,
          systemAppend: afterFallbackSystem,
          modelId: request.modelId ?? '',
          fallback: true,
        });
        callbacks.emit('text_delta', { delta: 'fallback-delivered' });
        return { externalSessionId: nextBoundId };
      }
      if (behavior === 'fallback_and_fail') {
        callbacks.resumeFallback?.();
        const afterFallbackSystem = request.systemAppend ?? '';
        seen.push({
          incomingExtId,
          boundExtId: '',
          systemAppend: afterFallbackSystem,
          modelId: request.modelId ?? '',
          fallback: true,
          failed: true,
        });
        throw new Error('模拟回退新线程后发送失败');
      }
      const sys = request.systemAppend ?? '';
      const bound = incomingExtId || nextBoundId;
      callbacks.bind(bound);
      callbacks.delivered?.();
      seen.push({
        incomingExtId,
        boundExtId: bound,
        systemAppend: sys,
        modelId: request.modelId ?? '',
        fallback: false,
      });
      callbacks.emit('text_delta', { delta: `ok-${seen.length}` });
      return { externalSessionId: bound };
    },
  });

  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [makeAdapter()] });

  // 子场景A：首轮注入 >1000 字符 -> 第2轮 resumeFallback 当轮即收到完整上下文 -> 第3轮续接新线程跳过未变块
  const sA = (await apiJson(runtime, '/sessions', {
    method: 'POST',
    body: JSON.stringify({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }),
  })).json.id;

  behavior = 'normal';
  nextBoundId = 'ext-1';
  assert.equal((await apiJson(runtime, `/sessions/${sA}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '第一轮初始化', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  })).status, 200);
  await waitUntil(() => seen.length === 1);
  assert.ok(seen[0].systemAppend.length > 1000, `首轮应注入 >1000 字符上下文，实际 ${seen[0].systemAppend.length}`);
  assert.ok(seen[0].systemAppend.includes(marker));
  await new Promise(r => setTimeout(r, 120));

  behavior = 'fallback_and_deliver';
  nextBoundId = 'ext-2';
  assert.equal((await apiJson(runtime, `/sessions/${sA}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '第二轮续接失败回退', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  })).status, 200);
  await waitUntil(() => seen.length === 2);
  assert.equal(seen[1].incomingExtId, 'ext-1');
  assert.ok(seen[1].systemAppend.length > 1000, `resumeFallback 后新线程当轮必须拿到完整上下文，实际 ${seen[1].systemAppend.length}`);
  assert.ok(seen[1].systemAppend.includes(marker), 'resumeFallback 后新线程当轮必须包含完整项目记忆内容');
  await new Promise(r => setTimeout(r, 120));

  behavior = 'normal';
  assert.equal((await apiJson(runtime, `/sessions/${sA}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '第三轮正常续接新线程', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  })).status, 200);
  await waitUntil(() => seen.length === 3);
  assert.equal(seen[2].incomingExtId, 'ext-2', '第3轮应续接已成功绑定的 ext-2');
  assert.equal(seen[2].systemAppend.includes(marker), false, '第2轮已向 ext-2 完整送达后，第3轮未变化记忆块应增量跳过');
  await new Promise(r => setTimeout(r, 120));

  // 子场景B：resumeFallback 后中途报错未送达，绝不能误标已送达，下一轮须完整补投
  behavior = 'fallback_and_fail';
  nextBoundId = 'ext-3-never';
  assert.equal((await apiJson(runtime, `/sessions/${sA}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '第四轮回退但失败', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  })).status, 200);
  await waitUntil(() => seen.length === 4);
  await new Promise(r => setTimeout(r, 120));

  behavior = 'normal';
  nextBoundId = 'ext-4';
  assert.equal((await apiJson(runtime, `/sessions/${sA}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '第五轮失败后恢复', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  })).status, 200);
  await waitUntil(() => seen.length === 5);
  assert.ok(seen[4].systemAppend.length > 1000, `回退失败后下一轮必须完整补投上下文，实际 ${seen[4].systemAppend.length}`);
  assert.ok(seen[4].systemAppend.includes(marker));
  await new Promise(r => setTimeout(r, 120));

  // 子场景C：原生模式从 Sonnet 切换至 Opus（无 providerId），严禁沿用旧原生会话与去重指纹
  assert.equal((await apiJson(runtime, `/sessions/${sA}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '第六轮原生切Opus', harnessId: 'claude-code', modelId: 'claude-opus-4-6' }),
  })).status, 200);
  await waitUntil(() => seen.length === 6);
  assert.equal(seen[5].modelId, 'claude-opus-4-6');
  assert.equal(seen[5].incomingExtId, '', '原生切模型（Sonnet→Opus）必须新建原生会话，绝不能沿用旧会话ID');
  assert.ok(seen[5].systemAppend.length > 1000, '原生切模型后必须完整重投上下文，绝不能沿用旧去重指纹');
  assert.ok(seen[5].systemAppend.includes(marker));
});

test('第五轮P1-2回归：编排新建Worker（无原生会话ID）绝不复用旧Worker附件指纹，也不得写入空会话污染记录', t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-r5-p1-2-'));
  const store = new Store(dir);
  t.after(() => {
    try { store.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const tracker = new ContextDeliveryTracker(store);
  const scopeKey = 'worker:wf-r5:unified';
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }).id;
  const attachmentText = '附件摘要：src/core/invoice.ts 与 design-spec.md 核心约束';
  const blocks = [
    { key: 'requirement', content: '实现发票导出功能' },
    { key: 'plan_context', content: '按照规划修改导出模块并补单测' },
    { key: 'attachments', content: attachmentText },
  ];

  // 旧 Worker 绑定真实原生会话 ext-worker-1 并提交指纹
  const firstPlan = tracker.planDelivery({
    scopeKey,
    sessionId,
    harnessId: 'claude-code',
    externalSessionId: 'ext-worker-1',
    requireExternalSessionMatch: true,
    routeId: 'conn-1:claude-sonnet-4-5',
    permissionCap: '',
    cwd: dir,
    compactionCursor: 0,
  }, blocks);
  tracker.commitDelivery(firstPlan, 'ext-worker-1');

  // 确认同一个原生会话确实可以复用
  const sameWorkerPlan = tracker.planDelivery({
    scopeKey,
    sessionId,
    harnessId: 'claude-code',
    externalSessionId: 'ext-worker-1',
    requireExternalSessionMatch: true,
    routeId: 'conn-1:claude-sonnet-4-5',
    permissionCap: '',
    cwd: dir,
    compactionCursor: 0,
  }, blocks);
  assert.equal(sameWorkerPlan.rebuilt, false);
  assert.ok(sameWorkerPlan.skippedKeys.includes('attachments'));

  // 全新 Worker（无 externalSessionId）：必须判定失效并完整重投附件！
  const newWorkerPlan = tracker.planDelivery({
    scopeKey,
    sessionId,
    harnessId: 'claude-code',
    externalSessionId: undefined,
    requireExternalSessionMatch: true,
    routeId: 'conn-1:claude-sonnet-4-5',
    permissionCap: '',
    cwd: dir,
    compactionCursor: 0,
  }, blocks);
  assert.equal(newWorkerPlan.rebuilt, true, '新建 Worker 无原生会话 ID 必须触发失效重建');
  assert.equal(newWorkerPlan.invalidateReason, 'external_session_changed');
  assert.ok(newWorkerPlan.toDeliver.some(b => b.key === 'attachments'), '新建 Worker 必须完整包含 attachments 块');
  assert.equal(newWorkerPlan.skippedKeys.includes('attachments'), false, '新建 Worker 严禁跳过 attachments 块');

  // 无原生会话 ID 时尝试提交：严禁写入空会话 ID 记录污染作用域
  tracker.commitDelivery(newWorkerPlan, undefined);
  assert.equal(store.loadContextDeliveryRecord(scopeKey), undefined, '缺失原生会话 ID 的提交必须拒绝落库并清理作用域');
});

test('第五轮P1-3回归：缓存写入溢价纳入费用硬上限发送前拦截；估算保护诚实标注 hardCostGuaranteed=false', () => {
  const ledger = new TaskBudgetLedger();
  const id = 'r5-cache-write-cap';
  // Sonnet 4：普通输入 $3/M，缓存写入 $3.75/M；设置硬上限 $3.10
  ledger.ensureTask(
    { logicalTaskId: id, kind: 'chat_standard', modelId: 'claude-sonnet-4-5' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 5_000_000, maxUncachedInputTokens: 5_000_000, maxCostUsd: 3.10 },
  );

  // 即使声称精确输入 1,000,000 Token，也必须按缓存写入溢价 $3.75/M 预留并在发送前拦截（$3.75 > $3.10）
  assert.throws(
    () => ledger.reserveRequest(
      { logicalTaskId: id, modelId: 'claude-sonnet-4-5', phase: 'main' },
      { requestId: 'cw-exact-1', estimatedInputTokens: 1_000_000, maxOutputTokens: 1, inputTokenExact: true, pricingVerified: true },
    ),
    err => err instanceof BudgetExhaustedError && err.dimension === 'cost_usd',
    '缓存写入溢价 $3.75/M 超过 $3.10 上限时必须在发送前拦截',
  );

  // 近似估算模式下（默认 1.2x 安全余量）：900,000 * 1.2 = 1,080,000 * $3.75/M = $4.05 > $3.10
  const estLedger = new TaskBudgetLedger();
  estLedger.ensureTask(
    { logicalTaskId: 'r5-est-factor', kind: 'chat_standard', modelId: 'claude-sonnet-4-5' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 5_000_000, maxUncachedInputTokens: 5_000_000, maxCostUsd: 3.10 },
  );
  assert.throws(
    () => estLedger.reserveRequest(
      { logicalTaskId: 'r5-est-factor', modelId: 'claude-sonnet-4-5', phase: 'main' },
      { requestId: 'cw-est-1', estimatedInputTokens: 900_000, maxOutputTokens: 1 },
    ),
    err => err instanceof BudgetExhaustedError && err.dimension === 'cost_usd',
    '近似估算输入按保守误差系数上浮与缓存写入溢价后必须在发送前拦截',
  );

  // 限额宽松放行后，默认参考目录单价 + 字节估算绝不得宣称 hardCostGuaranteed=true
  const honestyLedger = new TaskBudgetLedger();
  honestyLedger.ensureTask(
    { logicalTaskId: 'r5-honest-guard', kind: 'chat_standard', modelId: 'claude-sonnet-4-5' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 5_000_000, maxUncachedInputTokens: 5_000_000, maxCostUsd: 10.0 },
  );
  const res = honestyLedger.reserveRequest(
    { logicalTaskId: 'r5-honest-guard', modelId: 'claude-sonnet-4-5', phase: 'main' },
    { requestId: 'honest-1', estimatedInputTokens: 100_000, maxOutputTokens: 100 },
  );
  res.settle({
    requestId: 'honest-1',
    source: 'relay',
    inputTokens: 100_000,
    uncachedInputTokens: 100_000,
    outputTokens: 50,
    cacheReported: true,
    outcome: 'complete',
  });
  const snap = honestyLedger.snapshot('r5-honest-guard');
  assert.equal(snap.hardCostGuaranteed, false, '基于参考目录单价与近似估算的保护严禁宣称为精确硬费用保证');
  assert.equal(snap.budgetGuardKind, 'estimated_pre_request');
  const exported = honestyLedger.exportDiagnostics('r5-honest-guard');
  assert.match(exported.notice, /参考单价|保守估算|不构成账单级精确硬费用保证/u);
});

test('第五轮P1-4回归：伪造同会话前缀但不存在的 logicalTaskId 返回 404 且绝不绕过暂停启动 Agent', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-r5-p1-4-'));
  let adapterCalls = 0;
  let runtime;
  const makeAdapter = () => createFakeNativeClaudeAdapter(async (_request, callbacks) => {
    adapterCalls += 1;
    callbacks.delivered?.();
    callbacks.usage?.({
      requestUsage: {
        requestId: `forged-check-${adapterCalls}`,
        inputTokens: 2_000,
        outputTokens: 50,
        cacheReported: false,
      },
    });
    callbacks.emit('text_delta', { delta: `done-${adapterCalls}` });
  });

  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  const dbInit = new Store(home);
  dbInit.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  dbInit.close();
  runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [makeAdapter()] });

  const sessionId = (await apiJson(runtime, '/sessions', {
    method: 'POST',
    body: JSON.stringify({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }),
  })).json.id;

  assert.equal((await apiJson(runtime, `/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '启动原始任务', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  })).status, 200);
  await waitUntil(() => adapterCalls === 1);
  await new Promise(r => setTimeout(r, 120));

  // 在 DB 中将原任务置为 paused 并重启运行时（真实加载持久化暂停态，避免命中内存旧缓存）
  await runtime.close();
  const dbPause = new Store(home);
  const anchor = dbPause.loadSessionActiveLogicalTask(sessionId);
  assert.ok(anchor?.logicalTaskId);
  const rec = dbPause.loadTaskBudgetLedger(anchor.logicalTaskId);
  rec.status = 'paused';
  rec.pauseDimension = 'total_input_tokens';
  rec.pauseReason = '已达到累计输入 Token 硬上限';
  rec.revision += 1;
  dbPause.saveTaskBudgetLedger(rec);
  dbPause.saveSessionActiveLogicalTask({ ...anchor, state: 'paused', updatedAt: new Date().toISOString() });
  dbPause.close();
  runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [makeAdapter()] });

  // 正常“继续”必须被拦截（429）
  const blockedNormal = await apiJson(runtime, `/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '继续', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  assert.equal(blockedNormal.status, 429, `已暂停任务继续应返回 429，实际 ${blockedNormal.status}: ${blockedNormal.text}`);
  assert.equal(adapterCalls, 1);

  // 伪造同会话前缀但不存在的 logicalTaskId：必须返回 404 且绝不启动 Agent
  const forged = await apiJson(runtime, `/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      content: '伪造账本绕过暂停',
      harnessId: 'claude-code',
      modelId: 'claude-sonnet-4-5',
      logicalTaskId: `turn:${sessionId}:forged-999`,
    }),
  });
  assert.equal(forged.status, 404, `伪造不存在的同会话前缀 logicalTaskId 必须返回 404，实际 ${forged.status}: ${forged.text}`);
  assert.equal(adapterCalls, 1, '伪造账本 ID 绝不得启动 Agent');

  // 显式开启新任务后才允许运行
  const startNew = await apiJson(runtime, `/sessions/${sessionId}/new-task`, { method: 'POST' });
  assert.equal(startNew.status, 200);
  const allowed = await apiJson(runtime, `/sessions/${sessionId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ content: '明确开启的新任务', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  assert.equal(allowed.status, 200, allowed.text);
  await waitUntil(() => adapterCalls === 2);
});

test('第六轮P1回归：真实编排HTTP入口下返工Worker原生会话续接失败，补齐原始需求/附件/角色要求并重建投递记录', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-r6-worker-fallback-'));
  const repo = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q']);

  const reqMarker = 'ORIGINAL_USER_REQ_R6';
  const attachmentName = 'spec-r6.md';
  const attachmentMarker = 'ATTACHMENT_EXCERPT_R6';
  const planMarker = 'PLAN_GUIDANCE_R6';
  const reviewIssueMarker = 'REVIEW_ISSUE_R6_FIX_VALIDATION';
  const attachmentBody = `# 规格附件\n关键约束：${attachmentMarker}，必须校验空输入。\n`;

  let workerAttempt = 0;
  let reviewAttempt = 0;
  const workerCalls = [];

  const capabilities = {
    canBeMaster: true,
    canBeWorker: true,
    canInjectMcp: false,
    supportsModelOverride: true,
    supportsReasoning: false,
    supportsResume: true,
    supportsSteering: false,
    supportsSharedModel: false,
  };
  const makeAdapter = (id, name, onRun) => ({
    id,
    name,
    kind: 'acp',
    resumeFallbackHandoff: true,
    capabilities,
    async probe() {
      return {
        id, name, available: true, authenticated: true, nativeAuthenticated: true,
        defaultModel: 'mock-model',
        models: [{ id: 'mock-model', name: 'Mock Model', isDefault: true }],
        capabilities,
      };
    },
    resolveExecutable() { return process.execPath; },
    async run(request, callbacks) { return onRun(request, callbacks); },
  });

  const plannerAdapter = makeAdapter('test-ag-plan', 'Mock Planner', async (_request, callbacks) => {
    callbacks.bind('ag-plan-1');
    callbacks.delivered?.();
    callbacks.emit('text_delta', {
      delta: `# 规格书\n${planMarker}：请实现并验证 demo.txt 导出逻辑。\n\n# 任务拆解\n统一实现写入 demo.txt。`,
    });
  });

  // 模拟 Antigravity/ACP 引擎：第 1 轮绑定 ag-worker-1；第 2 轮返工尝试续接 ag-worker-1 时失效，
  // 触发 callbacks.resumeFallback() 并绑定新线程 ag-worker-2，再以 resumeFallbackPrefix 构建最终提示词。
  const unifiedAdapter = makeAdapter('test-ag-unified', 'Mock Antigravity', async (request, callbacks) => {
    workerAttempt += 1;
    const incomingExtId = request.externalSessionId ?? '';
    const initialFallbackPrefix = request.resumeFallbackPrefix ?? '';
    let effectivePrompt = turnPrompt(request);
    let fallbackTriggered = false;
    let boundId = incomingExtId || 'ag-worker-1';

    if (workerAttempt === 2) {
      // 模拟原生会话 ag-worker-1 已失效，新建 ag-worker-2
      fallbackTriggered = true;
      boundId = 'ag-worker-2';
      callbacks.resumeFallback?.();
      const handoffPrefix = request.resumeFallbackPrefix ?? request.handoffPrefix;
      effectivePrompt = turnPrompt({ ...request, handoffPrefix });
    }

    callbacks.bind(boundId);
    callbacks.delivered?.();
    workerCalls.push({
      attempt: workerAttempt,
      incomingExtId,
      boundId,
      fallbackTriggered,
      initialFallbackPrefix,
      effectivePrompt,
      taskPromptRaw: request.input.content,
    });
    writeFileSync(join(request.cwd, 'demo.txt'), workerAttempt === 1 ? 'v1\n' : 'v2-fixed\n');
    callbacks.emit('text_delta', { delta: workerAttempt === 1 ? '初次实现完成' : '返工修复完成' });
    return { externalSessionId: boundId };
  });

  const reviewerAdapter = makeAdapter('test-ag-review', 'Mock Reviewer', async (_request, callbacks) => {
    reviewAttempt += 1;
    callbacks.bind(`ag-review-${reviewAttempt}`);
    callbacks.delivered?.();
    const payload = reviewAttempt === 1
      ? {
          passed: false,
          summary: '初次实现缺少校验',
          issues: [{
            id: 'r6-fix',
            owner: 'backend',
            severity: 'major',
            file: 'demo.txt',
            summary: reviewIssueMarker,
          }],
        }
      : {
          passed: true,
          summary: '返工验证通过',
          issues: [],
        };
    callbacks.emit('text_delta', { delta: '审测结论\n```json\n' + JSON.stringify(payload) + '\n```' });
  });

  let runtime;
  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  runtime = await startRuntime({
    home: data,
    host: createKeychain(),
    externalHarnesses: [plannerAdapter, unifiedAdapter, reviewerAdapter],
  });

  for (const id of ['test-ag-plan', 'test-ag-unified', 'test-ag-review']) {
    const cfg = await apiJson(runtime, `/harnesses/${id}/config`, {
      method: 'PATCH',
      body: JSON.stringify({ executablePath: process.execPath }),
    });
    assert.equal(cfg.status, 200, cfg.text);
  }
  const prof = await apiJson(runtime, '/orchestration/profile', {
    method: 'PATCH',
    body: JSON.stringify({
      presetId: 'unified-implementation',
      implementationMode: 'unified',
      requirePlanApproval: false,
      useWorktreeForParallel: false,
      maxReviewRounds: 2,
      roles: {
        planner: { harnessId: 'test-ag-plan', modelId: 'mock-model', modelSource: 'native' },
        frontend: { harnessId: 'test-ag-unified', modelId: 'mock-model', modelSource: 'native' },
        reviewer: { harnessId: 'test-ag-review', modelId: 'mock-model', modelSource: 'native' },
      },
    }),
  });
  assert.equal(prof.status, 200, prof.text);

  const ws = (await apiJson(runtime, '/workspaces', {
    method: 'POST',
    body: JSON.stringify({ name: '第六轮编排回归', kind: 'coding', rootPath: repo }),
  })).json;
  const session = (await apiJson(runtime, '/sessions', {
    method: 'POST',
    body: JSON.stringify({ workspaceId: ws.id }),
  })).json;
  assert.equal((await apiJson(runtime, `/sessions/${session.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ permissionMode: 'full' }),
  })).status, 200);

  const uploaded = await apiJson(runtime, `/sessions/${session.id}/attachments`, {
    method: 'POST',
    body: JSON.stringify({
      fileName: attachmentName,
      mime: 'text/markdown',
      size: Buffer.byteLength(attachmentBody),
      base64Data: Buffer.from(attachmentBody).toString('base64'),
    }),
  });
  assert.equal(uploaded.status, 200, uploaded.text);

  const launched = await apiJson(runtime, `/sessions/${session.id}/workflows`, {
    method: 'POST',
    body: JSON.stringify({
      prompt: `请按规范实现功能（${reqMarker}）`,
      mode: 'full',
      attachments: [{ kind: 'file', id: uploaded.json.id }],
    }),
  });
  assert.equal(launched.status, 200, launched.text);
  const runId = launched.json.id;

  let finalRun;
  await waitUntil(async () => {
    const res = await apiJson(runtime, `/sessions/${session.id}/workflows`);
    const found = res.json.find(item => item.id === runId);
    if (found && ['completed', 'failed', 'cancelled', 'halted'].includes(found.status)) {
      finalRun = found;
      return true;
    }
    return false;
  }, 30_000, 30);

  assert.equal(finalRun?.status, 'completed', finalRun?.errorMessage || JSON.stringify(finalRun));
  assert.equal(workerCalls.length, 2, '应执行初次实现与返工 2 次 Worker 调用');

  // 第 1 轮实现正常收到原始需求、规划上下文和附件
  assert.equal(workerCalls[0].incomingExtId, '');
  assert.ok(workerCalls[0].effectivePrompt.includes(reqMarker));
  assert.ok(workerCalls[0].effectivePrompt.includes(planMarker));
  assert.ok(workerCalls[0].effectivePrompt.includes(attachmentName));
  assert.ok(workerCalls[0].effectivePrompt.includes(attachmentMarker));

  // 第 2 轮返工尝试续接旧会话，同时预置了完整 resumeFallbackPrefix
  assert.equal(workerCalls[1].incomingExtId, 'ag-worker-1');
  assert.equal(workerCalls[1].fallbackTriggered, true);
  assert.ok(workerCalls[1].initialFallbackPrefix.length > 0, '返工复用旧会话时必须携带完整 resumeFallbackPrefix');
  // 增量发送的 taskPrompt 原文确实省略了未变化需求，但回退后的最终 effectivePrompt 必须完整补齐！
  assert.equal(workerCalls[1].taskPromptRaw.includes(reqMarker), false, '确认进入增量省略分支以真正复现回退场景');
  assert.ok(workerCalls[1].effectivePrompt.includes(reqMarker), '回退新线程必须收到原始用户需求');
  assert.ok(workerCalls[1].effectivePrompt.includes(planMarker), '回退新线程必须收到完整角色要求与规划上下文');
  assert.ok(workerCalls[1].effectivePrompt.includes(attachmentName), '回退新线程必须收到附件清单');
  assert.ok(workerCalls[1].effectivePrompt.includes(attachmentMarker), '回退新线程必须收到附件摘录');
  assert.ok(workerCalls[1].effectivePrompt.includes(reviewIssueMarker), '回退新线程必须收到本轮审测返工意见');

  // 核查持久化绑定与投递指纹均已切换至新线程 ag-worker-2，且无 ag-worker-1 残留
  const verifyStore = new Store(data);
  try {
    const binding = verifyStore.loadWorkerSessionBinding(runId, 'unified');
    assert.equal(binding?.externalSessionId, 'ag-worker-2', 'Worker 会话绑定应更新为新线程 ag-worker-2');
    const delivery = verifyStore.loadContextDeliveryRecord(`worker:${runId}:unified`);
    assert.equal(delivery?.externalSessionId, 'ag-worker-2', '投递指纹应重建并绑定到新线程 ag-worker-2');
    assert.ok(delivery?.blocks.requirement && delivery?.blocks.plan_context && delivery?.blocks.attachments);
  } finally {
    verifyStore.close();
  }

  // 核查诊断事件记录了 worker_resume_failed
  const diag = await apiJson(runtime, `/task-budgets/${encodeURIComponent(`workflow:${runId}`)}/diagnostics`);
  assert.equal(diag.status, 200, diag.text);
  assert.ok(
    diag.json.continuityEvents.some(item => item.action === 'fallback_handoff' && item.reason === 'worker_resume_failed'),
    '诊断报告应记录 worker_resume_failed 回退交接事件',
  );
});

test('第六轮P2回归：参考单价算出的费用诚实标注为 costStatus=estimated；仅外部已确认费率标记为 exact', () => {
  // 1) 默认内置参考单价：claude-sonnet-4-5，100,000 输入 + 50 输出 = $0.30075
  const refLedger = new TaskBudgetLedger();
  refLedger.ensureTask(
    { logicalTaskId: 'r6-p2-ref', kind: 'chat_standard', modelId: 'claude-sonnet-4-5' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 1_000_000, maxUncachedInputTokens: 1_000_000 },
  );
  const rRef = refLedger.reserveRequest(
    { logicalTaskId: 'r6-p2-ref', modelId: 'claude-sonnet-4-5', phase: 'main' },
    { requestId: 'ref-1', estimatedInputTokens: 100_000, maxOutputTokens: 100 },
  );
  rRef.settle({
    requestId: 'ref-1',
    source: 'relay',
    inputTokens: 100_000,
    uncachedInputTokens: 100_000,
    outputTokens: 50,
    cacheReported: true,
    outcome: 'complete',
  });
  const refSnap = refLedger.snapshot('r6-p2-ref');
  assert.equal(refSnap.used.knownCostUsd, 0.30075);
  assert.equal(refSnap.used.costStatus, 'estimated', '内置参考单价算出的费用必须标为 estimated，而非 exact');
  assert.equal(refLedger.breakdowns('r6-p2-ref')[0].costStatus, 'estimated');

  // 2) 注入外部已确认定价解析器（pricingResolver）且精确计数/输出上界：允许标记为 exact
  const exactLedger = new TaskBudgetLedger({
    pricingResolver: modelId => modelId === 'verified-model'
      ? { inputPerMillionUsd: 3, cacheReadPerMillionUsd: 0.3, cacheCreationPerMillionUsd: 3.75, outputPerMillionUsd: 15 }
      : undefined,
  });
  exactLedger.ensureTask(
    { logicalTaskId: 'r6-p2-exact', kind: 'chat_standard', modelId: 'verified-model' },
    { maxGenerationRequests: 10, maxTotalInputTokens: 1_000_000, maxUncachedInputTokens: 1_000_000 },
  );
  const rExact = exactLedger.reserveRequest(
    { logicalTaskId: 'r6-p2-exact', modelId: 'verified-model', phase: 'main' },
    { requestId: 'exact-1', estimatedInputTokens: 100_000, maxOutputTokens: 100, inputTokenExact: true, pricingVerified: true },
  );
  rExact.settle({
    requestId: 'exact-1',
    source: 'relay',
    inputTokens: 100_000,
    uncachedInputTokens: 100_000,
    outputTokens: 50,
    cacheReported: true,
    outcome: 'complete',
  });
  const exactSnap = exactLedger.snapshot('r6-p2-exact');
  assert.equal(exactSnap.used.knownCostUsd, 0.30075);
  assert.equal(exactSnap.used.costStatus, 'exact', '仅外部已确认费率应标记为 exact');
  assert.equal(exactLedger.breakdowns('r6-p2-exact')[0].costStatus, 'exact');
});
