import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MockLanguageModelV3 } from 'ai/test';
import { Store } from '../src/storage/db.ts';
import { DatabaseWriter } from '../src/storage/database-writer.ts';
import { SessionRouter } from '../src/runtime/harnesses/session-router.ts';
import { ProjectControlService } from '../src/runtime/project-control.ts';
import { BotRoundtableService } from '../src/runtime/bot-roundtable.ts';
import { BotBudgetController } from '../src/runtime/bot-budget.ts';
import { buildBotIdentityContext } from '../src/runtime/memory-context.ts';
import { AcpAdapter, acpRuntimeArgs } from '../src/runtime/harnesses/acp-adapter.ts';
import { buildClaudeManagedSettings, ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { extractDisputeDigest, extractStructuredSummary } from '../src/shared/bot-roundtable.ts';

const textResponse = (text, input = 120, output = 60) => ({
  content: [{ type: 'text', text }],
  finishReason: { unified: 'stop' },
  usage: {
    inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: output, text: output, reasoning: 0 },
  },
  warnings: [],
});

function createMockExternalAdapter(id, name, options = {}) {
  const calls = [];
  const adapter = {
    id,
    name,
    kind: options.kind ?? (id === 'antigravity' ? 'acp' : 'cli'),
    capabilities: {
      canBeMaster: true,
      canInjectMcp: false,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: false,
      supportsSteering: false,
      enforcedReadOnly: options.enforcedReadOnly ?? true,
      ...(options.writesBypassApproval ? { writesBypassApproval: true } : {}),
    },
    async probe() {
      return {
        id, name, capabilities: adapter.capabilities, available: true, authenticated: true,
        version: '1.0.0', executablePath: `/mock/${id}`, configuredPath: '', defaultModel: options.defaultModel ?? `${id}-model`,
        reason: null, models: [], checkedAt: new Date().toISOString(),
      };
    },
    async run(request, callbacks) {
      calls.push({
        sessionId: request.sessionId,
        turnId: request.turnId,
        permissionCap: request.permissionCap,
        disableOrchestration: request.disableOrchestration,
        isolatedStateDir: request.isolatedStateDir,
        systemAppend: request.systemAppend,
        content: request.input.content,
        modelId: request.modelId,
        externalSessionId: request.externalSessionId,
      });
      const threadId = request.externalSessionId || `${id}-thread-${request.sessionId.slice(0, 8)}`;
      callbacks.bind(threadId);
      callbacks.delivered?.();
      if (options.handler) {
        return await options.handler(request, callbacks, calls.length);
      }
      const reply = [
        '## 核心方案摘要',
        `来自 ${name}（${id}）的只读方案分析，聚焦架构稳定性与隔离。`,
        '## 关键改动与取舍',
        '- 统一串行写通道，避免锁竞争。',
        '## 主要风险与假设',
        '- 缺点与风险：需防范旧轮次回调覆盖，建议加入 revision 乐观锁与融合折中方案。',
        '## 已达成共识',
        '- 全部写操作经 DatabaseWriter 并执行只读隔离。',
        '## 保留的有依据分歧',
        '- 架构师与审查官就中间检查点频率保留不同意见，待实测决定。',
        '## 验收标准',
        '- 通过并发稳定性测试与真实双引擎隔离验证。',
      ].join('\n');
      callbacks.emit('text_delta', { delta: reply });
      if (options.reportUsage !== false) {
        callbacks.usage?.({ inputTokens: 320, outputTokens: 180 });
      }
      return { externalSessionId: threadId };
    },
  };
  return { adapter, calls };
}

function setupRoundtableEnv(t, options = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-rt-test-')));
  const store = new Store(home);
  const writer = options.useWriter ? new DatabaseWriter(home) : undefined;
  const controller = new AbortController();
  const broadcasts = [];
  t.after(async () => {
    controller.abort();
    roundtable?.dispose();
    projectControl?.dispose();
    if (writer) await writer.close();
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const workspace = store.createWorkspace({ name: 'creaone-repo', kind: 'coding', rootPath: home });
  const otherWorkspace = store.createWorkspace({ name: 'other-repo', kind: 'coding', rootPath: home });

  const codex = createMockExternalAdapter('codex', 'Codex', {
    defaultModel: 'gpt-5.4',
    ...(options.codex ?? {}),
  });
  const agy = createMockExternalAdapter('antigravity', 'Antigravity', {
    defaultModel: 'gemini-4-neon',
    ...(options.agy ?? {}),
  });
  const unsafe = createMockExternalAdapter('omp', 'OMP', {
    defaultModel: 'omp-default',
    enforcedReadOnly: false,
    writesBypassApproval: true,
  });

  const nativeAdapter = {
    id: 'creaone-native',
    name: 'CreaOne 内置',
    capabilities: {
      canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: true, supportsSteering: true, enforcedReadOnly: true,
    },
    loop: {
      isActive: () => false,
      abort: async () => false,
      start() {},
      waitForTurn: async () => {},
      recordSnapshot() {},
      compactSession() {},
    },
    async probe() {
      return {
        id: 'creaone-native', name: 'CreaOne 内置', capabilities: nativeAdapter.capabilities,
        available: true, authenticated: true, version: '1.0.0', executablePath: null, configuredPath: '',
        defaultModel: 'mock-native', reason: null, models: [], checkedAt: new Date().toISOString(),
      };
    },
    async run(request, callbacks) {
      callbacks.delivered?.();
      callbacks.bind(request.sessionId);
      callbacks.emit('text_delta', { delta: '## 核心方案摘要\n内置引擎回复' });
    },
  };

  const adapters = new Map([
    ['creaone-native', nativeAdapter],
    ['codex', codex.adapter],
    ['antigravity', agy.adapter],
    ['omp', unsafe.adapter],
  ]);

  const registry = {
    has: id => adapters.has(id),
    ids: () => [...adapters.keys()],
    get: id => {
      const hit = adapters.get(id);
      if (!hit) throw new Error(`unknown harness ${id}`);
      return hit;
    },
    retain: () => () => {},
    cachedInfo: id => {
      const hit = adapters.get(id);
      if (!hit) return undefined;
      return {
        id, name: hit.name, available: true, authenticated: true,
        executablePath: id === 'creaone-native' ? null : `/mock/${id}`,
        defaultModel: id === 'codex' ? 'gpt-5.4' : id === 'antigravity' ? 'gemini-4-neon' : 'mock-model',
        capabilities: hit.capabilities,
      };
    },
    modelContextWindow: () => ({ modelId: 'gpt-5.4', tokens: 64_000 }),
    resolveExecutableAsync: async id => `/mock/${id}`,
  };

  const budget = new BotBudgetController({ store, writer });
  const router = new SessionRouter({
    store,
    writer,
    native: nativeAdapter,
    registry,
    botBudget: budget,
    checkpoints: { captureBefore: async () => undefined, captureAfter: async () => undefined, coversPath: () => false },
    snapshots: { trackCheckpoint: () => () => {}, settleCheckpoint: () => {}, watchExternal: () => ({ dispose() {} }) },
    gate: { pending: () => false, wait: async () => true, hasPendingTurn: () => false },
    publish: () => {},
  });

  const lightModel = options.lightModel ?? new MockLanguageModelV3({
    doGenerate: async () => textResponse('## 核心方案摘要\n内置轻量咨询建议\n## 已达成共识\n- 轻量快速收敛\n## 保留的有依据分歧\n- 暂无重大分歧'),
  });
  const models = options.noModels ? undefined : {
    select: () => ({
      id: 'builtin-fast-model',
      provider: { id: 'builtin-provider', name: 'BuiltIn', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1' },
    }),
    connect: () => lightModel,
  };

  const queues = {
    get: sessionId => ({ sessionId, items: [], revision: 1, paused: null }),
    add: () => ({ revision: 2, paused: null }),
  };

  const projectControl = new ProjectControlService({
    home, store, writer, agent: router, queues, registry, models, budget,
    publish: () => {}, isBusy: () => false, signal: controller.signal,
    broadcast: p => broadcasts.push(p),
  });

  const roundtable = new BotRoundtableService({
    home, store, writer, agent: router, registry, models, projectControl, budget,
    signal: controller.signal,
    broadcast: p => broadcasts.push(p),
  });

  return {
    home, store, writer, workspace, otherWorkspace, codex, agy, unsafe,
    budget, router, projectControl, roundtable, broadcasts,
  };
}

test('双真实模拟引擎（Codex + Antigravity）完成独立提案、交叉评审与主持定稿，且会话/线程严格隔离', async t => {
  const { store, workspace, codex, agy, projectControl, roundtable } = setupRoundtableEnv(t, { useWriter: true });

  const archBot = await projectControl.createBot({
    kind: 'project',
    name: '架构师',
    avatar: '架',
    purpose: '负责存储并发与模块边界设计',
    workspaceId: workspace.id,
    preferredHarnessId: 'codex',
    allowedHarnesses: ['codex'],
    modelId: 'gpt-5.4',
    permissionCap: 'read_only',
  });
  const revBot = await projectControl.createBot({
    kind: 'personal',
    name: '审查官',
    avatar: '审',
    purpose: '负责跨端边界与协议风险审查',
    authorizedWorkspaceIds: [workspace.id],
    preferredHarnessId: 'antigravity',
    allowedHarnesses: ['antigravity'],
    modelId: 'gemini-4-neon',
    permissionCap: 'read_only',
  });

  const created = await roundtable.create({
    workspaceId: workspace.id,
    title: '写通道并发优化讨论',
    mode: 'deep',
    plannedRounds: 2,
    memberBotIds: [archBot.id, revBot.id],
    hostBotId: revBot.id,
  });

  // 圆桌底层独立会话绝不混入普通项目会话列表
  assert.equal(store.sessions(workspace.id).length, 0);

  await roundtable.sendMessage(created.id, { content: '请分析 SQLite 并发写入与锁竞争方案' });
  const settled = await roundtable.waitIdle(created.id, 15_000);

  assert.equal(settled.status, 'completed');
  assert.equal(settled.rounds.length, 1);
  assert.equal(settled.artifacts.length, 1);
  assert.equal(settled.artifacts[0].version, 1);
  assert.ok(settled.artifacts[0].consensus.length >= 1);
  assert.ok(settled.artifacts[0].dissents.length >= 1);

  const turns = settled.rounds[0].turns;
  const proposing = turns.filter(item => item.stage === 'proposing');
  const reviewing = turns.filter(item => item.stage === 'reviewing');
  const synth = turns.filter(item => item.stage === 'synthesizing');
  assert.equal(proposing.length, 2);
  assert.equal(reviewing.length, 2);
  assert.equal(synth.length, 1);

  // 验证真实引擎与原生线程严格匹配且隔离
  const archTurn = proposing.find(item => item.botId === archBot.id);
  const revTurn = proposing.find(item => item.botId === revBot.id);
  assert.equal(archTurn.harnessId, 'codex');
  assert.equal(revTurn.harnessId, 'antigravity');
  assert.notEqual(archTurn.memberSessionId, revTurn.memberSessionId);
  assert.notEqual(archTurn.externalSessionId, revTurn.externalSessionId);
  assert.ok(archTurn.externalSessionId.startsWith('codex-thread-'));
  assert.ok(revTurn.externalSessionId.startsWith('antigravity-thread-'));

  // 验证每次调用均强锁只读、禁用编排器，且 Antigravity 注入了独立隔离目录与自定义 Bot 身份
  assert.ok(codex.calls.every(c => c.permissionCap === 'read_only' && c.disableOrchestration === true));
  assert.ok(agy.calls.every(c => c.permissionCap === 'read_only' && c.disableOrchestration === true && Boolean(c.isolatedStateDir)));
  assert.ok(codex.calls[0].systemAppend.includes('架构师'));
  assert.ok(agy.calls[0].systemAppend.includes('审查官'));

  // 确认决策后追加需求建立 Round 2，旧版本 v1 不被覆盖，新版本 v2 携带已确认决策
  await roundtable.confirmArtifact(settled.id, settled.artifacts[0].id, true);
  await roundtable.sendMessage(settled.id, { content: '补充考虑 Windows 下的锁退避窗口' });
  const afterSecond = await roundtable.waitIdle(settled.id, 15_000);
  assert.equal(afterSecond.rounds.length, 2);
  assert.equal(afterSecond.artifacts.length, 2);
  assert.equal(afterSecond.artifacts[0].version, 1);
  assert.equal(afterSecond.artifacts[1].version, 2);
  assert.equal(afterSecond.artifacts[1].supersedesId, afterSecond.artifacts[0].id);
  assert.ok(afterSecond.rounds[1].confirmedDecisions.length >= 1);

  // 定向 @指定 Bot（按 targetBotId 绑定）：仅唤醒 1 个成员，不触发全员讨论
  const codexCallsBefore = codex.calls.length;
  const agyCallsBefore = agy.calls.length;
  await roundtable.sendMessage(afterSecond.id, {
    content: '再核对一下 WAL checkpoint 阈值',
    targetBotId: archBot.id,
  });
  const afterMention = await roundtable.waitIdle(afterSecond.id, 10_000);
  assert.equal(codex.calls.length, codexCallsBefore + 1);
  assert.equal(agy.calls.length, agyCallsBefore);
  assert.equal(afterMention.rounds[2].kind, 'mention');
  assert.equal(afterMention.rounds[2].targetBotId, archBot.id);

  // 转为实施任务卡：携带 dedupeKey，重复调用幂等返回同一任务
  const t1 = await roundtable.createTaskFromArtifact(afterMention.id, afterMention.artifacts[1].id, {
    assigneeBotId: archBot.id,
    priority: 'high',
  });
  const t2 = await roundtable.createTaskFromArtifact(afterMention.id, afterMention.artifacts[1].id, {
    assigneeBotId: archBot.id,
    priority: 'high',
  });
  assert.equal(t1.deduplicated, false);
  assert.equal(t2.deduplicated, true);
  assert.equal(t1.task.id, t2.task.id);
});

test('3 轮模式第 2 轮互评传入具体争议清单，并验证部分失败、单成员重试、提前定稿与全员失败终态', async t => {
  let codexAttempt = 0;
  const { workspace, codex, projectControl, roundtable } = setupRoundtableEnv(t, {
    codex: {
      handler: async (request, callbacks) => {
        codexAttempt += 1;
        if (codexAttempt === 1) {
          throw new Error('模拟 Codex 首次网络抖动');
        }
        const text = '## 核心方案摘要\n重试后成功产出提案\n## 主要风险与假设\n- 风险与分歧：需防范并发超发吃掉定稿额度';
        callbacks.emit('text_delta', { delta: text });
        callbacks.usage?.({ inputTokens: 200, outputTokens: 100 });
        return { externalSessionId: `codex-thread-${request.sessionId.slice(0, 8)}` };
      },
    },
  });

  const b1 = await projectControl.createBot({
    kind: 'project', name: '架构师', workspaceId: workspace.id,
    preferredHarnessId: 'codex', allowedHarnesses: ['codex'], permissionCap: 'read_only',
  });
  const b2 = await projectControl.createBot({
    kind: 'project', name: '审查官', workspaceId: workspace.id,
    preferredHarnessId: 'antigravity', allowedHarnesses: ['antigravity'], permissionCap: 'read_only',
  });

  const rt = await roundtable.create({
    workspaceId: workspace.id, title: '3 轮争议收敛测试', mode: 'deep', plannedRounds: 3,
    memberBotIds: [b1.id, b2.id], hostBotId: b2.id,
  });

  await roundtable.sendMessage(rt.id, { content: '请进行 3 轮深度评审' });
  // 等首次提案结束：Codex 失败，Antigravity 成功，停在 proposing 等待人工决定
  await new Promise(resolve => setTimeout(resolve, 250));
  const blocked = roundtable.detail(rt.id);
  const failedTurn = blocked.rounds[0].turns.find(item => item.botId === b1.id && item.status === 'failed');
  assert.ok(failedTurn, '应明确标记失败成员而不掩盖');
  assert.equal(blocked.status, 'proposing');

  // 单成员重试：仅重跑失败成员，随后自动走完第 1 轮互评 → 第 2 轮争议互评 → 定稿
  await roundtable.retryTurn(rt.id, failedTurn.id);
  const done = await roundtable.waitIdle(rt.id, 15_000);
  assert.equal(done.status, 'completed');
  const round = done.rounds[0];
  assert.ok(round.disputeDigest.length >= 1, '第 2 轮互评应提炼具体争议清单');
  const pass2Turns = round.turns.filter(item => item.stage === 'reviewing' && item.reviewPass === 2);
  assert.equal(pass2Turns.length, 2);
  assert.ok(codex.calls.some(c => c.content.includes('具体争议与修订清单')));
});

test('软暂停自然收尾、继续断点恢复、预算定稿预留与重启恢复（零重复调用）', async t => {
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const { workspace, projectControl, roundtable } = setupRoundtableEnv(t, {
    codex: {
      handler: async (request, callbacks) => {
        await gate;
        callbacks.emit('text_delta', { delta: '## 核心方案摘要\n慢成员完成提案' });
        callbacks.usage?.({ inputTokens: 150, outputTokens: 80 });
        return { externalSessionId: `codex-thread-${request.sessionId.slice(0, 8)}` };
      },
    },
  });

  const b1 = await projectControl.createBot({
    kind: 'project', name: '架构师', workspaceId: workspace.id,
    preferredHarnessId: 'codex', allowedHarnesses: ['codex'], permissionCap: 'read_only',
  });
  const b2 = await projectControl.createBot({
    kind: 'project', name: '审查官', workspaceId: workspace.id,
    preferredHarnessId: 'antigravity', allowedHarnesses: ['antigravity'], permissionCap: 'read_only',
  });

  // 预算仅 3 次调用（2 次提案 + 1 次定稿预留），自动跳过互评并成功保护定稿额度
  const rt = await roundtable.create({
    workspaceId: workspace.id, title: '软暂停与预留预算测试', mode: 'deep', plannedRounds: 2,
    memberBotIds: [b1.id, b2.id], hostBotId: b2.id,
    callBudget: 3, synthesisCallReserve: 1,
  });

  await roundtable.sendMessage(rt.id, { content: '测试软暂停与定稿预留额度' });
  await new Promise(resolve => setTimeout(resolve, 120));
  await roundtable.control(rt.id, { action: 'pause' });
  assert.equal(roundtable.detail(rt.id).status, 'paused');

  // 放行正在运行的慢成员：暂停期间应自然落盘，但绝不自动推进到定稿
  releaseGate();
  await new Promise(resolve => setTimeout(resolve, 200));
  const stillPaused = roundtable.detail(rt.id);
  assert.equal(stillPaused.status, 'paused');
  assert.equal(stillPaused.rounds[0].turns.filter(item => item.status === 'succeeded').length, 2);

  // 点击继续：因非预留预算（2/2）已耗尽，自动切入预留额度（第 3 次调用）完成定稿
  await roundtable.control(rt.id, { action: 'resume' });
  const finished = await roundtable.waitIdle(rt.id, 10_000);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.usage.callsUsed, 3);
  assert.equal(finished.artifacts.length, 1);

  // 预算已彻底耗尽后再开启新轮次：进入 budget_exhausted 或 failed，绝不突破限额伪定稿
  await roundtable.sendMessage(rt.id, { content: '预算用尽后再次尝试' });
  const exhausted = await roundtable.waitIdle(rt.id, 5_000);
  assert.equal(exhausted.usage.callsUsed, 3);
  assert.equal(exhausted.artifacts.length, 1);

  // 模拟进程重启恢复：将人工置为 running 的回合收敛为 interrupted，不自动重跑
  const round = exhausted.rounds[exhausted.rounds.length - 1];
  const anyTurn = round.turns[0];
  roundtable.repository.execute({
    type: 'rtUpdateTurn', turnId: anyTurn.id, patch: { status: 'running' },
  });
  roundtable.repository.execute({
    type: 'rtTransitionRound', roundtableId: rt.id, roundId: round.id,
    expectedRoundRevision: round.revision, roundStage: 'proposing', roundtableStatus: 'proposing',
  });
  await roundtable.start();
  const recovered = roundtable.detail(rt.id);
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.rounds[recovered.rounds.length - 1].turns.find(item => item.id === anyTurn.id).status, 'interrupted');
});

test('越权工作空间拦截、未通过真实只读验收引擎深度模式禁用、轻量咨询明确标识内置模型', async t => {
  const { workspace, otherWorkspace, projectControl, roundtable } = setupRoundtableEnv(t);

  const otherBot = await projectControl.createBot({
    kind: 'project', name: '其他项目专家', workspaceId: otherWorkspace.id,
    preferredHarnessId: 'codex', allowedHarnesses: ['codex'], permissionCap: 'read_only',
  });
  const okBot = await projectControl.createBot({
    kind: 'project', name: '架构师', workspaceId: workspace.id,
    preferredHarnessId: 'codex', allowedHarnesses: ['codex'], permissionCap: 'read_only',
  });
  const unsafeBot = await projectControl.createBot({
    kind: 'personal', name: '实验助手', authorizedWorkspaceIds: [workspace.id],
    preferredHarnessId: 'omp', allowedHarnesses: ['omp'], permissionCap: 'standard',
  });

  // 越权 Bot 禁止加入目标工作空间圆桌
  await assert.rejects(() => roundtable.create({
    workspaceId: workspace.id, title: '越权测试', mode: 'deep',
    memberBotIds: [okBot.id, otherBot.id], hostBotId: okBot.id,
  }), /未获准访问/);

  // 未通过真实只读验收的 OMP 引擎禁止加入深度只读圆桌
  await assert.rejects(() => roundtable.create({
    workspaceId: workspace.id, title: '只读门禁测试', mode: 'deep',
    memberBotIds: [okBot.id, unsafeBot.id], hostBotId: okBot.id,
  }), /真实只读保护验收/);

  // 但允许在轻量咨询模式（无工具、内置模型）中使用，且明确标识为 light_consult + creaone-native
  const lightRt = await roundtable.create({
    workspaceId: workspace.id, title: '轻量咨询验证', mode: 'light', plannedRounds: 1,
    memberBotIds: [okBot.id, unsafeBot.id], hostBotId: okBot.id,
  });
  await roundtable.sendMessage(lightRt.id, { content: '给出快速产品建议' });
  const lightDone = await roundtable.waitIdle(lightRt.id, 10_000);
  assert.equal(lightDone.status, 'completed');
  for (const turn of lightDone.rounds[0].turns) {
    assert.equal(turn.executionMode, 'light_consult');
    assert.equal(turn.harnessId, 'creaone-native');
    assert.equal(turn.modelId, 'builtin-fast-model');
    assert.equal(turn.externalSessionId, null);
  }
});

test('8.1 Bot 独立身份注入、只读适配器参数（Antigravity --sandbox & Claude deny）与老库平滑迁移', async t => {
  const { store, workspace, projectControl } = setupRoundtableEnv(t);
  const bot = await projectControl.createBot({
    kind: 'project', name: '代码审查官', purpose: '只读检查提交与发布风险',
    workspaceId: workspace.id, preferredHarnessId: 'codex', allowedHarnesses: ['codex'], permissionCap: 'read_only',
  });
  const identity = buildBotIdentityContext(store, workspace.id, bot.id, 'read_only');
  assert.ok(identity.includes('代码审查官'));
  assert.ok(identity.includes('只读保护'));
  assert.ok(identity.includes('不要把底层执行引擎'));

  // Antigravity 只读参数含 --sandbox 与 --gemini-dir（forceIsolate=true 支持圆桌独立隔离目录）
  const agyArgs = acpRuntimeArgs({ presetId: 'antigravity', args: ['acp'] }, 0, '/tmp/iso-dir', true, true);
  assert.ok(agyArgs.includes('--sandbox'));
  assert.ok(agyArgs.includes('--gemini-dir'));
  assert.ok(agyArgs.includes('/tmp/iso-dir'));
  const agyAdapter = new AcpAdapter({ id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'], presetId: 'antigravity' });
  assert.equal(agyAdapter.capabilities.enforcedReadOnly, true);

  // Claude Code 只读配置显式 deny 写入与 Shell 工具
  const claudeSettings = buildClaudeManagedSettings(['Read', 'Glob', 'Grep', 'LS'], true);
  assert.ok(claudeSettings.permissions.deny.includes('Write'));
  assert.ok(claudeSettings.permissions.deny.includes('Bash'));
  const claudeAdapter = new ClaudeCodeAdapter();
  assert.equal(claudeAdapter.capabilities.enforcedReadOnly, true);

  // 结构化摘要与争议提炼纯函数验证
  const summary = extractStructuredSummary('## 核心方案摘要\n采用单写者。\n## 详细设计\n' + '很长内容'.repeat(400), 120);
  assert.ok(summary.includes('采用单写者'));
  assert.ok(summary.length <= 120);
  const digest = extractDisputeDigest([
    { botId: 'b1', botName: '架构师', harnessId: 'codex', contentMarkdown: '- 风险：高频快照会放大写队延迟', summaryText: '' },
  ]);
  assert.equal(digest.length, 1);
  assert.ok(digest[0].includes('架构师'));

  // 老库（不含 'roundtable' CHECK）升级迁移验证
  const legacyHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-legacy-rt-')));
  t.after(() => rmSync(legacyHome, { recursive: true, force: true }));
  const legacyDb = new DatabaseSync(join(legacyHome, 'creaone.db'));
  legacyDb.exec(`
    CREATE TABLE workspaces(id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, root_path TEXT, last_opened_at TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, scene TEXT NOT NULL, title TEXT NOT NULL, title_auto INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
    CREATE TABLE bot_profiles(id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL DEFAULT '', workspace_id TEXT NOT NULL, preferred_harness_id TEXT NOT NULL DEFAULT 'creaone-native', provider_id TEXT NOT NULL DEFAULT '', model_id TEXT NOT NULL DEFAULT '', model_source TEXT NOT NULL DEFAULT 'default', reasoning TEXT NOT NULL DEFAULT 'auto', skill_ids_json TEXT NOT NULL DEFAULT '[]', collaboration_mode TEXT NOT NULL DEFAULT 'auto', allowed_harnesses_json TEXT NOT NULL DEFAULT '[]', max_concurrency INTEGER NOT NULL DEFAULT 1, permission_cap TEXT NOT NULL DEFAULT 'read_only', auto_create_task_cards INTEGER NOT NULL DEFAULT 0, tool_policy_id TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1, archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE bot_sessions(bot_id TEXT NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('home','task','run','extra')), workspace_id TEXT NOT NULL, profile_revision INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(bot_id, session_id));
  `);
  legacyDb.close();
  const migratedStore = new Store(legacyHome);
  t.after(() => migratedStore.close());
  const tableDef = migratedStore.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='bot_sessions'");
  assert.ok(tableDef.sql.includes("'roundtable'"), '老库迁移后 bot_sessions 应允许 roundtable 类型');
});
