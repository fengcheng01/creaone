import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { BackgroundSummarizer } from '../src/runtime/background-summary.ts';
import { evaluateCompactionStrategy } from '../src/runtime/compaction-policy.ts';
import { ContextDeliveryTracker } from '../src/runtime/context-delivery.ts';
import { CodexAdapter } from '../src/runtime/harnesses/codex-adapter.ts';
import { PromptCacheDiagnosticsStore } from '../src/runtime/prompt-cache-diagnostics.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import { canReuseNativeSession } from '../src/runtime/task-context.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import { McpManager } from '../src/tools/mcp-manager.ts';
import { MockLanguageModelV3 } from 'ai/test';

async function waitUntil(fn, timeoutMs = 5000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(r => setTimeout(r, stepMs));
  }
  throw new Error('等待条件超时');
}

function makeFakeResumeAdapter(onRun) {
  return {
    id: 'claude-code',
    name: 'Mock Resumable Claude',
    kind: 'cli',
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
        name: 'Mock Resumable Claude',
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

test('验收A：连续10轮同一Agent/同模型复用原生会话，未变化上下文块仅首轮投递，失败不提前标记送达', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-cont-10turns-'));
  let store = new Store(dir);
  const tracker = new ContextDeliveryTracker(store);
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }).id;
  t.after(() => {
    try { store.close(); } catch { /* 已关闭 */ }
    rmSync(dir, { recursive: true, force: true });
  });

  const staticBlocks = [
    { key: 'scene', content: '你是一个严谨的 TypeScript 工程师。' },
    { key: 'project_rules', content: '规则A：所有注释必须使用中文。\n规则B：不得跳过门禁。' },
    { key: 'skills', content: 'Skill[test]: 使用 node --test 运行单测。' },
  ];

  // 模拟第 1 轮失败未触发 commitDelivery -> 不得标记已送达
  const scope = {
    scopeKey: `chat:${sessionId}:claude-code`,
    sessionId,
    harnessId: 'claude-code',
    externalSessionId: 'ext-10turn',
    routeId: 'native:claude-sonnet-4-5',
    permissionCap: '',
    cwd: dir,
    compactionCursor: 0,
  };
  const failedPlan = tracker.planDelivery(scope, staticBlocks);
  assert.equal(failedPlan.toDeliver.length, 3, '首轮应投递全部 3 个上下文块');
  // 故意不调用 commitDelivery 模拟失败/中止

  const retryPlan = tracker.planDelivery(scope, staticBlocks);
  assert.equal(retryPlan.toDeliver.length, 3, '失败未送达的轮次绝不能提前标记已投递，重试须完整投递');
  tracker.commitDelivery(retryPlan, 'ext-10turn');

  // 第 2~10 轮：未变化块全部跳过
  let totalSkipped = 0;
  let totalSavedBytes = 0;
  for (let turn = 2; turn <= 10; turn++) {
    const plan = tracker.planDelivery(scope, staticBlocks);
    assert.equal(plan.rebuilt, false);
    assert.equal(plan.toDeliver.length, 0, `第 ${turn} 轮未变化块不应重复投递`);
    assert.equal(plan.skippedKeys.length, 3);
    totalSkipped += plan.skippedKeys.length;
    totalSavedBytes += plan.savedBytes;
    tracker.commitDelivery(plan, 'ext-10turn');
  }
  assert.equal(totalSkipped, 27);
  assert.ok(totalSavedBytes > 1000);

  // 模拟应用重启：从 SQLite 重新加载指纹仍然生效
  store.close();
  store = new Store(dir);
  const restartedTracker = new ContextDeliveryTracker(store);
  const afterRestart = restartedTracker.planDelivery(scope, staticBlocks);
  assert.equal(afterRestart.rebuilt, false);
  assert.equal(afterRestart.toDeliver.length, 0, '重启后未变化块仍应跳过重复注入');

  // 增量新增 Skill / 更新项目说明：仅投递变化块
  const updatedBlocks = [
    staticBlocks[0],
    { key: 'project_rules', content: '规则A：所有注释必须使用中文。\n规则B：不得跳过门禁。\n规则C：新增缓存诊断。' },
    staticBlocks[2],
    { key: 'skill:extra', content: 'Skill[extra]: 增量加载的新技能。' },
  ];
  const deltaPlan = restartedTracker.planDelivery(scope, updatedBlocks);
  assert.deepEqual(
    deltaPlan.toDeliver.map(b => b.key).sort(),
    ['project_rules', 'skill:extra'],
    '增量更新时只应投递变更块与新增块',
  );
  assert.deepEqual(deltaPlan.skippedKeys.sort(), ['scene', 'skills']);
});

test('验收B：统一实现 Worker 原生会话持久化绑定与返工复用，跨角色/模型/权限/目录严格隔离', t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-worker-bind-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  store.saveWorkerSessionBinding({
    runId: 'wf-reuse-1',
    role: 'unified',
    harnessId: 'claude-code',
    modelSource: 'creaone',
    modelId: 'mimo-v2.6-flash',
    routeId: 'conn-1:mimo-v2.6-flash',
    permissionCap: '',
    cwd: '/repo/app',
    externalSessionId: 'ext-worker-001',
  });
  const loaded = store.loadWorkerSessionBinding('wf-reuse-1', 'unified');
  assert.ok(loaded);
  assert.equal(loaded.externalSessionId, 'ext-worker-001');

  const prev = {
    role: loaded.role,
    harnessId: loaded.harnessId,
    modelSource: loaded.modelSource,
    modelId: loaded.modelId,
    connectionIdentity: loaded.routeId,
    permissionCap: loaded.permissionCap,
    cwd: loaded.cwd,
  };

  // 同角色/同引擎/同模型/同连接/同权限/同目录 -> 允许复用
  assert.equal(canReuseNativeSession(prev, { ...prev }), true);
  // 权限隔离：只读审查角色绝不可复用可写实现会话
  assert.equal(canReuseNativeSession(prev, { ...prev, role: 'reviewer', permissionCap: 'read_only' }), false);
  // 换连接/换模型/换引擎/换目录 -> 严禁复用
  assert.equal(canReuseNativeSession(prev, { ...prev, connectionIdentity: 'conn-2:mimo-v2.6-flash' }), false);
  assert.equal(canReuseNativeSession(prev, { ...prev, modelId: 'deepseek-flash' }), false);
  assert.equal(canReuseNativeSession(prev, { ...prev, harnessId: 'codex' }), false);
  assert.equal(canReuseNativeSession(prev, { ...prev, cwd: '/repo/other' }), false);
});

test('验收C：真实 startRuntime 入口跨重启恢复外部原生会话与持久化增量指纹', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-cont-restart-'));
  const dbInit = new Store(home);
  dbInit.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  dbInit.close();

  const seenRequests = [];
  let runtime;
  const makeAdapter = () => makeFakeResumeAdapter(async (request, callbacks) => {
    seenRequests.push({
      externalSessionId: request.externalSessionId,
      systemAppend: request.systemAppend ?? '',
      prompt: request.input.content,
    });
    callbacks.delivered?.();
    callbacks.bind(request.externalSessionId || 'native-sid-123');
    callbacks.emit('text_delta', { delta: `reply-${seenRequests.length}` });
  });

  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [makeAdapter()] });
  const createRes = await fetch(`${runtime.config.baseUrl}/sessions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }),
  });
  const created = (await createRes.json()).data;
  const sessionId = created.id;

  // 第 1 轮：新建原生会话，提交初始指纹
  await fetch(`${runtime.config.baseUrl}/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '第一轮建立上下文', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  await waitUntil(() => seenRequests.length === 1);
  await new Promise(r => setTimeout(r, 150));

  // 重启 CreaOne 运行时
  await runtime.close();
  runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [makeAdapter()] });

  // 第 2 轮：重启后继续，必须携带原 externalSessionId 且未变化 systemAppend 大幅精简
  await fetch(`${runtime.config.baseUrl}/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '继续', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' }),
  });
  await waitUntil(() => seenRequests.length === 2);
  assert.equal(seenRequests[1].externalSessionId, 'native-sid-123', '重启后必须精确恢复原外部原生会话ID');
  assert.ok(
    seenRequests[1].systemAppend.length <= seenRequests[0].systemAppend.length,
    '重启后恢复会话不应重复扩大 systemAppend',
  );
});

test('验收D：MCP 工具 schema 确定性排序与摘要稳定，工具变更准确归因 tool_schema_changed', () => {
  const digestA = McpManager.toolSchemaDigest([
    { name: 'z_tool', description: 'Z', inputSchema: { b: 2, a: 1 } },
    { name: 'a_tool', description: 'A', inputSchema: { d: 4, c: 3 } },
  ]);
  const digestB = McpManager.toolSchemaDigest([
    { name: 'a_tool', description: 'A', inputSchema: { c: 3, d: 4 } },
    { name: 'z_tool', description: 'Z', inputSchema: { a: 1, b: 2 } },
  ]);
  assert.equal(digestA, digestB, '不同输入顺序与键序的相同工具表必须生成完全相同的摘要');

  const store = new PromptCacheDiagnosticsStore();
  const r1 = store.record({
    logicalTaskId: 'mcp-diag',
    requestId: 'r1',
    protocol: 'openai-chat-completions',
    modelId: 'mimo-v2.6-flash',
    connectionIdentity: 'c1',
    body: {
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
    },
  });
  assert.equal(r1.invalidationReason, 'new_session');

  const r2 = store.record({
    logicalTaskId: 'mcp-diag',
    requestId: 'r2',
    protocol: 'openai-chat-completions',
    modelId: 'mimo-v2.6-flash',
    connectionIdentity: 'c1',
    body: {
      tools: [
        { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } },
        { type: 'function', function: { name: 'mcp_new_tool', parameters: { type: 'object' } } },
      ],
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
    },
  });
  assert.equal(r2.invalidationReason, 'tool_schema_changed');
});

test('验收E：压缩成本策略绝不发送保活ping；后台压缩受同一任务预算约束（暂停则跳过）', async t => {
  const cold = evaluateCompactionStrategy({
    contextWindow: 200_000,
    usedTokens: 170_000,
    tokenGrowthPerTurn: 10_000,
    recentUncachedTokens: 150_000,
    observedCacheHitRate: 10,
    idleMs: 10 * 60_000,
    providerCacheCapability: 'ephemeral_short',
    remainingWorkEstimate: 'large',
    supportsNativeCompaction: true,
  });
  assert.equal(cold.coldCacheRisk, true);
  assert.equal(cold.action, 'structured_handoff', '冷缓存高占比时优先结构化交接避免大额冷写入');
  assert.equal(cold.neverSendKeepAlivePing, true);

  const warm = evaluateCompactionStrategy({
    contextWindow: 200_000,
    usedTokens: 170_000,
    tokenGrowthPerTurn: 15_000,
    recentUncachedTokens: 5_000,
    observedCacheHitRate: 92,
    idleMs: 30_000,
    providerCacheCapability: 'disk_prefix',
    remainingWorkEstimate: 'medium',
    supportsNativeCompaction: true,
  });
  assert.equal(warm.coldCacheRisk, false);
  assert.equal(warm.action, 'native_compact');
  assert.equal(warm.neverSendKeepAlivePing, true);

  const smallLeft = evaluateCompactionStrategy({
    contextWindow: 200_000,
    usedTokens: 160_000,
    tokenGrowthPerTurn: 5_000,
    recentUncachedTokens: 5_000,
    observedCacheHitRate: 90,
    idleMs: 10_000,
    providerCacheCapability: 'disk_prefix',
    remainingWorkEstimate: 'small',
    supportsNativeCompaction: true,
  });
  assert.equal(smallLeft.action, 'none', '剩余工作量小且未逼近上限时不额外压缩');

  // 后台压缩受 TaskBudgetLedger 约束：已暂停任务跳过后台付费请求
  const dir = mkdtempSync(join(tmpdir(), 'creaone-bg-budget-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  for (let i = 0; i < 6; i++) {
    store.append(sessionId, i % 2 === 0 ? 'user' : 'assistant', i % 2 === 0 ? 'user_message' : 'assistant_message', {
      turnId: `t-${i}`, content: `message ${i}`,
    });
  }
  const ledger = new TaskBudgetLedger({ persistence: store });
  ledger.bindSessionLogicalTask(sessionId, 'paused-task-1', 'paused', 'chat_standard');
  ledger.ensureTask(
    { logicalTaskId: 'paused-task-1', sessionId, phase: 'main', modelId: 'claude-sonnet-4-5' },
    { maxCostUsd: 0.0005 },
  );
  // 强制触发用户费用预算 paused（200 输入 + 10 输出，参考单价约 $0.00075 > $0.0005）
  ledger.recordObservedUsage(
    { logicalTaskId: 'paused-task-1', sessionId, phase: 'main', modelId: 'claude-sonnet-4-5' },
    { requestId: 'p1', source: 'provider', inputTokens: 200, outputTokens: 10, cacheReported: false },
  );
  assert.equal(ledger.isPaused('paused-task-1'), true);

  let modelCalled = 0;
  const mockModels = {
    utility: () => ({ id: 'util-model', provider: { id: 'p1', name: 'Mock', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1' } }),
    connect: () => new MockLanguageModelV3({
      doGenerate: async () => {
        modelCalled++;
        return { content: [{ type: 'text', text: 'summary' }], finishReason: { unified: 'stop' }, usage: { inputTokens: { total: 50 }, outputTokens: { total: 20 } }, warnings: [] };
      },
    }),
  };
  const summarizer = new BackgroundSummarizer({
    store,
    models: mockModels,
    signal: new AbortController().signal,
    budgetLedger: ledger,
  });
  await summarizer.runNow(sessionId, mockModels.utility());
  assert.equal(modelCalled, 0, '任务预算暂停后后台压缩绝不能发起付费模型请求');
});

test('验收F：CodexAdapter 与 AcpAdapter 受控空闲回收与连接池复用（事件路由切换正确）', async () => {
  const adapter = new CodexAdapter(undefined, { idleTimeoutMs: 5 * 60_000, maxIdleConnections: 2 });
  assert.equal(adapter.id, 'codex');
  await adapter.close();

  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { AcpAdapter } = await import('../src/runtime/harnesses/acp-adapter.ts');
  let spawns = 0;
  let killed = 0;
  let promptSeq = 0;
  const mockSpawn = () => {
    spawns += 1;
    const child = new EventEmitter();
    // 内存模拟进程不分配真实 OS PID，避免 stopCli 在 Windows 上调用 taskkill 误杀或超时。
    child.pid = undefined;
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      killed += 1;
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      return true;
    };
    let buf = '';
    child.stdin.on('data', chunk => {
      buf += chunk.toString('utf8');
      for (;;) {
        const idx = buf.indexOf('\n');
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          }) + '\n');
        } else if (msg.method === 'session/new' || msg.method === 'session/load') {
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { sessionId: 'acp-pool-sid' },
          }) + '\n');
        } else if (msg.method === 'session/prompt') {
          const seq = ++promptSeq;
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { sessionId: 'acp-pool-sid', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `turn-${seq}` } } },
          }) + '\n');
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: { stopReason: 'end_turn' },
          }) + '\n');
        }
      }
    });
    return child;
  };

  const acp = new AcpAdapter(
    { id: 'acp-mock', name: 'Mock ACP', command: 'mock-acp', args: [], envKeys: [] },
    mockSpawn,
    { idleTimeoutMs: 200, maxIdleConnections: 2 },
  );
  const texts1 = [];
  await acp.run({
    sessionId: 's-pool', turnId: 't1', cwd: tmpdir(), input: { content: 'hi 1' },
    signal: new AbortController().signal, executablePath: process.execPath, depth: 0,
  }, {
    bind: () => {}, approve: async () => false,
    emit: (type, data) => { if (type === 'text_delta' && 'delta' in data) texts1.push(data.delta); },
  });
  assert.equal(spawns, 1);
  assert.equal(texts1.join(''), 'turn-1');

  const texts2 = [];
  await acp.run({
    sessionId: 's-pool', turnId: 't2', cwd: tmpdir(), input: { content: 'hi 2' },
    signal: new AbortController().signal, executablePath: process.execPath, depth: 0,
    externalSessionId: 'acp-pool-sid',
  }, {
    bind: () => {}, approve: async () => false,
    emit: (type, data) => { if (type === 'text_delta' && 'delta' in data) texts2.push(data.delta); },
  });
  assert.equal(spawns, 1, '空闲窗口内连续 2 轮同会话必须复用同一存活 ACP 进程');
  assert.equal(texts2.join(''), 'turn-2', '复用进程后第 2 轮通知必须准确路由到第 2 轮回调');

  // 使用有界条件等待取代固定延时，确认空闲窗口到期后自动回收进程。
  await waitUntil(() => killed >= 1, 5_000, 20);
  assert.ok(killed >= 1, '超过完整空闲窗口后必须自动销毁空闲 ACP 进程');
  await acp.close();
});

test('验收G：P2-5 诊断准确区分全部 7 类缓存失效归因且不泄露敏感正文', () => {
  const diag = new PromptCacheDiagnosticsStore();
  const baseBody = {
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    messages: [{ role: 'system', content: 'SECRET_TOKEN_SHOULD_NOT_APPEAR' }, { role: 'user', content: 'u1' }],
  };
  const r1 = diag.record({
    logicalTaskId: 'diag-all', requestId: 'd1', protocol: 'openai-chat-completions',
    modelId: 'mimo-v2.6-flash', connectionIdentity: 'c1', observedCacheReadTokens: 1000, body: baseBody,
  });
  assert.equal(r1.invalidationReason, 'new_session');

  const r2 = diag.record({
    logicalTaskId: 'diag-all', requestId: 'd2', protocol: 'openai-chat-completions',
    modelId: 'mimo-v2.6-flash', connectionIdentity: 'c1', observedCacheReadTokens: 1000,
    body: { ...baseBody, messages: [...baseBody.messages, { role: 'assistant', content: 'a1' }] },
  });
  assert.equal(r2.invalidationReason, 'none');

  const r3 = diag.record({
    logicalTaskId: 'diag-all', requestId: 'd3', protocol: 'openai-chat-completions',
    modelId: 'mimo-v2.6-flash', connectionIdentity: 'c1', observedCacheReadTokens: 100, idleMs: 600_000,
    body: { ...baseBody, messages: [...baseBody.messages, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'u2' }] },
  });
  assert.equal(r3.invalidationReason, 'possible_cache_expiry');

  const r4 = diag.record({
    logicalTaskId: 'diag-all', requestId: 'd4', protocol: 'openai-chat-completions',
    modelId: 'mimo-v2.6-flash', connectionIdentity: 'c2', body: baseBody,
  });
  assert.equal(r4.invalidationReason, 'model_or_route_changed');

  diag.markCompacted('diag-all');
  const r5 = diag.record({
    logicalTaskId: 'diag-all', requestId: 'd5', protocol: 'openai-chat-completions',
    modelId: 'mimo-v2.6-flash', connectionIdentity: 'c2', body: baseBody,
  });
  assert.equal(r5.invalidationReason, 'context_compacted');

  const r6 = diag.record({
    logicalTaskId: 'diag-all', requestId: 'd6', protocol: 'openai-chat-completions',
    modelId: 'mimo-v2.6-flash', connectionIdentity: 'c2',
    body: { ...baseBody, messages: [{ role: 'system', content: 'CHANGED' }, { role: 'user', content: 'u1' }] },
  });
  assert.equal(r6.invalidationReason, 'prefix_changed');

  const r7 = diag.record({
    logicalTaskId: 'diag-all', requestId: 'd7', protocol: 'external_cli',
    modelId: 'claude-sonnet-4-5', modelSource: 'native', unobservableExternal: true,
  });
  assert.equal(r7.invalidationReason, 'unobservable_external_prefix');

  const serialized = JSON.stringify(diag.list('diag-all'));
  assert.equal(serialized.includes('SECRET_TOKEN_SHOULD_NOT_APPEAR'), false, '诊断记录严禁包含敏感正文');
});

test('验收H：连续10轮中等复杂度任务修复前后模拟前缀稳定率与未命中字节对照', () => {
  const staticSys = 'S'.repeat(16_000);
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
  const beforeDiag = new PromptCacheDiagnosticsStore();
  const afterDiag = new PromptCacheDiagnosticsStore();
  const history = [];
  let beforeUncached = 0;
  let afterUncached = 0;

  for (let i = 0; i < 10; i++) {
    history.push({ role: 'user', content: `step-${i}-` + 'U'.repeat(200) });
    const dynamicNote = `提醒: 第${i}轮时间=${1700000000 + i}`;
    // 修复前：每轮把动态提醒拼进首条 system -> 每轮前缀 0% 命中
    const bRec = beforeDiag.record({
      logicalTaskId: 'bench-before', requestId: `b-${i}`, protocol: 'openai-chat-completions', modelId: 'm',
      body: { tools, messages: [{ role: 'system', content: `${staticSys}\n${dynamicNote}` }, ...history] },
    });
    beforeUncached += Math.max(0, bRec.totalBytes - bRec.stablePrefixBytes);

    // 修复后：首条 system 与工具 schema 固定不动，仅末尾追加消息 -> 仅追加部分未命中
    const aRec = afterDiag.record({
      logicalTaskId: 'bench-after', requestId: `a-${i}`, protocol: 'openai-chat-completions', modelId: 'm',
      body: { tools, messages: [{ role: 'system', content: staticSys }, ...history] },
    });
    afterUncached += Math.max(0, aRec.totalBytes - aRec.stablePrefixBytes);
  }
  const afterLast = afterDiag.list('bench-after').at(-1);
  console.log(`BENCH_10TURN_CONTINUITY: beforeUncachedBytes=${beforeUncached} afterUncachedBytes=${afterUncached} afterLastSimRatio=${afterLast.simulatedPrefixRatio}%`);
  assert.ok(afterUncached < beforeUncached * 0.25, '修复后 10 轮累计模拟未命中字节应大幅下降');
  assert.ok((afterLast.simulatedPrefixRatio ?? 0) >= 95);
});
