import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';
import { ProjectControlRepository } from '../src/storage/project-control-repository.ts';
import { ProjectControlService } from '../src/runtime/project-control.ts';
import { buildMemoryContext } from '../src/runtime/memory-context.ts';
import { nextScheduleDue } from '../src/shared/project-control.ts';
import { handleProjectControlRoutes } from '../src/runtime/routes/project-control-routes.ts';
import { NativeAdapter } from '../src/runtime/harnesses/native-adapter.ts';
import { CodexAdapter } from '../src/runtime/harnesses/codex-adapter.ts';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { PiAdapter } from '../src/runtime/harnesses/pi-adapter.ts';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { Readable } from 'node:stream';

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-project-control-'));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const workspace = store.createWorkspace({ name: 'ws', kind: 'coding', rootPath: home });
  return { store, repository: new ProjectControlRepository(store), workspace };
}

function runFor({ taskId = null, botId = null, scheduleId = null, workspaceId, sessionId = null,
  trigger = 'task', jobKind = 'general', updatesScheduleCursor = false, targetSha = null,
  idempotencyKey = 'request:' + Math.random() }) {
  const timestamp = new Date().toISOString();
  return {
    id: crypto.randomUUID(), taskId, botId, scheduleId, scheduledFor: null, trigger, jobKind,
    idempotencyKey, assignmentRevision: 1, configSnapshot: {}, workspaceId, sessionId, turnId: null,
    workflowRunId: null, dagRunId: null, worktreeId: null, worktreePath: null, worktreeEphemeral: false,
    baseSha: null, targetSha, updatesScheduleCursor, status: 'pending', reason: null, evidenceRefs: [],
    notifyState: 'pending', startedAt: null, endedAt: null, createdAt: timestamp, updatedAt: timestamp,
  };
}

function createRun(repository, run, requestId = 'req-' + Math.random()) {
  return repository.createExecution({
    type: 'createExecution', run, outboxRequestId: requestId, payload: { prompt: 'go' },
    ...(run.taskId ? { taskActiveRunId: run.id, taskStatus: 'queued', eventMessage: '已指派' } : {}),
  });
}

test('验收不自动补齐：必需未验项阻止结单，只能补验或显式豁免', t => {
  const { repository, workspace } = setup(t);
  const task = repository.createProjectTask(crypto.randomUUID(), {
    workspaceId: workspace.id, title: '修复登录', acceptanceCriteria: [
      { id: 'tests', text: 'Windows 实机回归通过', required: true, status: 'unverified', evidenceRefs: [] },
      { id: 'docs', text: '更新说明（可选）', required: false, status: 'unverified', evidenceRefs: [] },
    ],
  });
  assert.equal(task.status, 'todo');
  const run = createRun(repository, runFor({ taskId: task.id, workspaceId: workspace.id }));
  repository.finishRun({ type: 'finishRun', runId: run.id, status: 'succeeded' });
  const pending = repository.taskDetail(task.id);
  assert.equal(pending.status, 'pending_acceptance');
  assert.equal(pending.activeRunId, null, '终态必须释放单活跃主执行指针');
  assert.equal(pending.acceptanceCriteria[0].status, 'unverified', '完成执行不能自动改成已验证');

  assert.throws(() => repository.acceptTask(task.id, {
    requestId: 'a1', expectedRevision: pending.revision, resolutions: [],
  }), /必需验收未验证/);
  assert.throws(() => repository.acceptTask(task.id, {
    requestId: 'a2', expectedRevision: pending.revision,
    resolutions: [{ id: 'tests', status: 'verified', evidenceRefs: [] }],
  }), /必须附证据引用/);
  assert.throws(() => repository.acceptTask(task.id, {
    requestId: 'a3', expectedRevision: pending.revision,
    resolutions: [{ id: 'tests', status: 'waived' }],
  }), /理由与操作人/);

  const waived = repository.acceptTask(task.id, {
    requestId: 'a4', expectedRevision: pending.revision,
    resolutions: [{ id: 'tests', status: 'waived', waivedReason: '用户在 Windows 实机签字豁免', waivedBy: 'tangh' }],
  });
  assert.equal(waived.status, 'done');
  assert.equal(waived.hasWaivers, true);
  const criterion = waived.acceptanceCriteria.find(item => item.id === 'tests');
  assert.equal(criterion.status, 'waived', '豁免必须保持 waived，不能写成 verified');
  assert.equal(criterion.status === 'verified', false);
});

test('转派串行状态机与 CAS：旧 Run 迟到完成不覆盖新执行', t => {
  const { repository, workspace } = setup(t);
  const task = repository.createProjectTask(crypto.randomUUID(), {
    workspaceId: workspace.id, title: '重构', description: '', acceptanceCriteria: [],
  });
  const first = createRun(repository, runFor({ taskId: task.id, workspaceId: workspace.id }), 'req-1');
  const assigned = repository.createExecution.bind(repository);
  assert.ok(assigned);
  repository.finishRun({ type: 'finishRun', runId: first.id, status: 'running', turnId: 'turn-1' });
  const active = repository.taskDetail(task.id);
  assert.equal(active.status, 'in_progress');
  assert.equal(active.activeRunId, first.id);

  const stopping = repository.beginReassign(task.id, active.revision, first.id);
  assert.equal(stopping.status, 'stopping_for_reassign');
  assert.equal(repository.run(first.id).status, 'stopping_for_reassign');

  const second = runFor({ taskId: task.id, workspaceId: workspace.id });
  second.assignmentRevision = 2;
  const reassigned = repository.finishReassign({
    type: 'finishReassign', taskId: task.id, revision: stopping.revision, previousRunId: first.id,
    run: second, outboxRequestId: 'req-2', payload: { prompt: 'redo' },
  });
  assert.equal(reassigned.status, 'queued');
  assert.equal(reassigned.activeRunId, second.id);
  assert.equal(repository.run(first.id).status, 'cancelled');
  assert.equal(repository.run(second.id).status, 'pending');

  repository.finishRun({ type: 'finishRun', runId: first.id, status: 'succeeded', eventMessage: '迟到的成功' });
  const afterLate = repository.taskDetail(task.id);
  assert.equal(afterLate.status, 'queued', '旧 Run 迟到事件绝不能改任务卡状态');
  assert.equal(afterLate.activeRunId, second.id);
});

test('转派在确认旧执行退出前失败时不创建新 Run', t => {
  const { repository, workspace } = setup(t);
  const task = repository.createProjectTask(crypto.randomUUID(), {
    workspaceId: workspace.id, title: '转派失败', description: '', acceptanceCriteria: [],
  });
  const first = createRun(repository, runFor({ taskId: task.id, workspaceId: workspace.id }), 'req-x1');
  repository.finishRun({ type: 'finishRun', runId: first.id, status: 'running' });
  const current = repository.taskDetail(task.id);
  const stopping = repository.beginReassign(task.id, current.revision, first.id);
  const aborted = repository.abortReassign(task.id, stopping.revision, current.status, '旧执行超时未退出');
  assert.equal(aborted.status, 'in_progress');
  assert.equal(aborted.activeRunId, first.id);
  assert.equal(repository.runs({ taskId: task.id }).items.length, 1, '中止转派不得创建第二个 Run');
  assert.equal(repository.run(first.id).status, 'running', '中止转派应同步恢复旧 Run 状态');
});

test('Outbox 领取幂等，歧义投递转 needs_review 而不是盲目重放', t => {
  const { repository, workspace } = setup(t);
  const run = createRun(repository, runFor({ workspaceId: workspace.id }), 'req-outbox');
  const pending = repository.pendingOutbox();
  assert.equal(pending.length, 1);
  const claimed = repository.claimOutbox(pending[0].id);
  assert.equal(claimed.state, 'dispatching');
  assert.throws(() => repository.claimOutbox(pending[0].id), /已被领取/);
  assert.equal(repository.recoverAmbiguousOutbox(), 1);
  assert.equal(repository.outbox(pending[0].id).state, 'ambiguous');
  assert.equal(repository.run(run.id).status, 'needs_review');
  assert.equal(repository.run(run.id).notifyState, 'pending');
});

test('仅 incremental_review 成功且 updatesScheduleCursor=true 才推进计划游标', t => {
  const { repository, workspace } = setup(t);
  const bot = repository.createBot(crypto.randomUUID(), {
    name: '守护', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  const schedule = repository.createSchedule(crypto.randomUUID(), bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查变更', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  const cursorSha = 'a'.repeat(40);
  const nextSha = 'b'.repeat(40);

  const first = createRun(repository, runFor({
    botId: bot.id, scheduleId: schedule.id, workspaceId: workspace.id, trigger: 'scheduled',
    jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: cursorSha,
  }), 'sched-1');
  repository.finishRun({ type: 'finishRun', runId: first.id, status: 'failed', reason: '超时' });
  assert.equal(repository.schedule(schedule.id).lastSuccessfulCursor, null, '失败不得推进游标');

  const second = createRun(repository, runFor({
    botId: bot.id, scheduleId: schedule.id, workspaceId: workspace.id, trigger: 'scheduled',
    jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: cursorSha,
  }), 'sched-2');
  repository.finishRun({
    type: 'finishRun', runId: second.id, status: 'succeeded',
    allowCursorAdvance: true, expectedCursor: null,
  });
  assert.equal(repository.schedule(schedule.id).lastSuccessfulCursor, cursorSha);

  // 未显式通过祖先校验（allowCursorAdvance !== true）不得推进游标
  const unverified = createRun(repository, runFor({
    botId: bot.id, scheduleId: schedule.id, workspaceId: workspace.id, trigger: 'scheduled',
    jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: nextSha,
  }), 'sched-unverified');
  repository.finishRun({ type: 'finishRun', runId: unverified.id, status: 'succeeded' });
  assert.equal(repository.schedule(schedule.id).lastSuccessfulCursor, cursorSha,
    '未经过祖先校验不得推进计划游标');

  const manual = createRun(repository, runFor({
    botId: bot.id, workspaceId: workspace.id, trigger: 'review', jobKind: 'regression',
    updatesScheduleCursor: false, targetSha: nextSha,
  }), 'manual-review');
  repository.finishRun({ type: 'finishRun', runId: manual.id, status: 'succeeded' });
  assert.equal(repository.schedule(schedule.id).lastSuccessfulCursor, cursorSha,
    '手动复验修复分支绝不能推进定时调度游标');
});

test('三层记忆 12KB 分桶：Bot 经验不挤出用户/项目硬规则，且严格隔离 Bot 与工作空间', t => {
  const { store, repository, workspace } = setup(t);
  const otherWorkspace = store.createWorkspace({ name: 'other', kind: 'coding', rootPath: workspace.rootPath });
  const botA = repository.createBot(crypto.randomUUID(), {
    name: 'BotA', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  const botB = repository.createBot(crypto.randomUUID(), {
    name: 'BotB', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  store.createMemory({ scope: 'user', title: '用户硬规则', content: 'USER-RULE-MARKER 永不自动发布' });
  store.createMemory({ scope: 'project', workspaceId: workspace.id, title: '项目规范', content: 'PROJECT-RULE-MARKER 双平台验证' });
  repository.createBotMemory(crypto.randomUUID(), botA.id, {
    workspaceId: workspace.id, kind: 'rule', title: 'BotA 规则', content: 'BOT-A-RULE-MARKER 只读审查',
  });
  repository.createBotMemory(crypto.randomUUID(), botB.id, {
    workspaceId: workspace.id, kind: 'rule', title: 'BotB 规则', content: 'BOT-B-SECRET-MARKER',
  });
  for (let index = 0; index < 40; index += 1) {
    repository.createBotMemory(crypto.randomUUID(), botA.id, {
      workspaceId: workspace.id, kind: 'experience', title: `经验 ${index}`, content: 'EXPERIENCE'.repeat(200),
    });
  }
  const botOther = repository.createBot(crypto.randomUUID(), {
    name: 'OtherBot', workspaceId: otherWorkspace.id, preferredHarnessId: 'creaone-native',
  });
  repository.createBotMemory(crypto.randomUUID(), botOther.id, {
    workspaceId: otherWorkspace.id, kind: 'rule', title: '跨空间秘密', content: 'OTHER-WORKSPACE-MARKER',
  });

  const context = buildMemoryContext(store, workspace.id, botA.id);
  assert.match(context, /USER-RULE-MARKER/);
  assert.match(context, /PROJECT-RULE-MARKER/);
  assert.match(context, /BOT-A-RULE-MARKER/);
  assert.ok(context.indexOf('USER-RULE-MARKER') < context.indexOf('PROJECT-RULE-MARKER'),
    '用户硬规则必须优先排在项目共享规则之前');
  assert.ok(context.indexOf('PROJECT-RULE-MARKER') < context.indexOf('BOT-A-RULE-MARKER'),
    '项目共享规则必须排在 Bot 规则之前');
  assert.doesNotMatch(context, /BOT-B-SECRET-MARKER/);
  assert.doesNotMatch(context, /OTHER-WORKSPACE-MARKER/);
  assert.ok(Buffer.byteLength(context) <= 12_000, `记忆上下文超过 12KB：${Buffer.byteLength(context)}`);
});

test('只有 Bot 记忆时也能注入上下文', t => {
  const { store, repository, workspace } = setup(t);
  const bot = repository.createBot(crypto.randomUUID(), {
    name: 'Solo', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  repository.createBotMemory(crypto.randomUUID(), bot.id, {
    workspaceId: workspace.id, kind: 'rule', title: '单独规则', content: 'SOLO-BOT-RULE',
  });
  assert.match(buildMemoryContext(store, workspace.id, bot.id), /SOLO-BOT-RULE/);
  assert.equal(buildMemoryContext(store, workspace.id), '', '无 Bot 身份时不注入 Bot 私有记忆');
});

test('nextScheduleDue 精确命中今天与目标星期，不偏移 +1 天', () => {
  // 2026-12-25 为周五，北京时间 09:00 = UTC 01:00
  const fridayMorning = new Date('2026-12-25T01:00:00.000Z');
  assert.equal(
    nextScheduleDue({ scheduleType: 'daily', time: '19:00' }, 'Asia/Shanghai', fridayMorning),
    '2026-12-25T11:00:00.000Z',
  );
  assert.equal(
    nextScheduleDue({ scheduleType: 'daily', time: '08:00' }, 'Asia/Shanghai', fridayMorning),
    '2026-12-26T00:00:00.000Z',
  );
  assert.equal(
    nextScheduleDue({ scheduleType: 'weekly', time: '17:00', weekdays: [5] }, 'Asia/Shanghai', fridayMorning),
    '2026-12-25T09:00:00.000Z',
  );
  // 周五 18:00（UTC 10:00）后的下一个工作日为周一 09:00（2026-12-28 UTC 01:00）
  const fridayEvening = new Date('2026-12-25T10:00:00.000Z');
  assert.equal(
    nextScheduleDue({ scheduleType: 'weekdays', time: '09:00' }, 'Asia/Shanghai', fridayEvening),
    '2026-12-28T01:00:00.000Z',
  );
});

function fakeRegistry(overrides = {}) {
  const caps = {
    'creaone-native': { enforcedReadOnly: true },
    codex: { enforcedReadOnly: true },
    'claude-code': { enforcedReadOnly: false },
    ...overrides,
  };
  return {
    has: id => id in caps,
    get: id => ({ id, capabilities: caps[id] }),
    cachedInfo: id => (id in caps ? { id, available: true, capabilities: caps[id] } : undefined),
  };
}

function makeService(t, opts = {}) {
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const startedTurns = [];
  let active = opts.active ?? false;
  let abortOk = opts.abortOk ?? true;
  const service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => active,
      hasBackgroundTasks: () => opts.background ?? active,
      abort: async () => { if (!abortOk) throw new Error('stop failed'); active = false; },
      start: (sessionId, message) => {
        const turnId = 'turn-' + (startedTurns.length + 1);
        startedTurns.push({ sessionId, message, turnId });
        return { turnId, ready: Promise.resolve() };
      },
    },
    queues: {
      get: () => ({ items: opts.queued ? [{}] : [], revision: 1, paused: null }),
      add: () => ({ revision: 2, paused: null }),
    },
    registry: opts.registry ?? fakeRegistry(),
    publish: () => {},
    isBusy: () => opts.busy ?? false,
    signal: controller.signal,
  });
  return {
    ...ctx, service, startedTurns,
    setActive: value => { active = value; },
    setAbortOk: value => { abortOk = value; },
  };
}

test('assignTask 与 reassignTask 写回执行者，停止失败回滚且不启动新 Run，自然退出竞态可安全完成转派', async t => {
  const { service, repository, workspace, setActive, setAbortOk, startedTurns } = makeService(t);
  const task = await service.createTask({ workspaceId: workspace.id, title: '执行者写回测试' });
  const assigned = await service.assignTask(task.id, {
    requestId: 'assign-1', expectedRevision: task.revision, assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex',
  });
  assert.equal(assigned.assigneeKind, 'agent');
  assert.equal(assigned.assigneeId, 'codex');
  assert.ok(assigned.linkedSessionId);
  const firstRunId = assigned.activeRunId;
  assert.equal(startedTurns.length, 1);

  // 停止旧执行失败：回滚任务与旧 Run，不启动新执行
  setActive(true);
  setAbortOk(false);
  await assert.rejects(() => service.reassignTask(task.id, {
    requestId: 'reassign-fail', expectedRevision: assigned.revision,
    assigneeKind: 'agent', assigneeId: 'claude-code', harnessId: 'claude-code', stopTimeoutMs: 50,
  }), /尚未确认退出/);
  const afterFail = repository.taskDetail(task.id);
  assert.equal(afterFail.assigneeId, 'codex');
  assert.equal(afterFail.activeRunId, firstRunId);
  assert.equal(repository.run(firstRunId).status, 'running');
  assert.equal(startedTurns.length, 1);

  // 正常转派 + 竞态：旧 Run 在 stopping_for_reassign 期间收到完成事件不覆盖任务卡状态
  const stopping = repository.beginReassign(task.id, afterFail.revision, firstRunId);
  repository.finishRun({ type: 'finishRun', runId: firstRunId, status: 'succeeded' });
  assert.equal(repository.run(firstRunId).status, 'succeeded');
  assert.equal(repository.taskDetail(task.id).status, 'stopping_for_reassign', '旧 Run 终态不能覆写转派中任务');
  assert.equal(repository.taskDetail(task.id).activeRunId, firstRunId);
  repository.abortReassign(task.id, stopping.revision, 'in_progress', '恢复演示测试', firstRunId);

  setAbortOk(true);
  const current = repository.taskDetail(task.id);
  const reassigned = await service.reassignTask(task.id, {
    requestId: 'reassign-ok', expectedRevision: current.revision,
    assigneeKind: 'agent', assigneeId: 'claude-code', harnessId: 'claude-code', stopTimeoutMs: 200,
  });
  assert.equal(reassigned.assigneeKind, 'agent');
  assert.equal(reassigned.assigneeId, 'claude-code');
  assert.notEqual(reassigned.activeRunId, firstRunId);
  assert.equal(startedTurns.length, 2);
});

test('observeEvent 仅按精确绑定的 turnId 或 executionRunId 投影，不被无关轮次认领', async t => {
  const { service, repository, store, workspace } = makeService(t);
  const session = store.createSession({ workspaceId: workspace.id, title: '精确绑定测试', harnessId: 'creaone-native', permissionMode: 'standard' });
  const t1 = await service.createTask({ workspaceId: workspace.id, title: '排队任务' });
  const queuedRun = runFor({ taskId: t1.id, workspaceId: workspace.id, sessionId: session.id });
  createRun(repository, queuedRun, 'exact-1');

  // 同会话上出现无关普通轮次（未携带 executionRunId）绝不能认领排队 Run 或推进任务卡为 pending_acceptance
  service.observeEvent('turn_started', { sessionId: session.id, turnId: 'unrelated-turn' });
  service.observeEvent('approval_required', { sessionId: session.id, turnId: 'unrelated-turn', title: '无关审批' });
  service.observeEvent('turn_completed', { sessionId: session.id, turnId: 'unrelated-turn', finishReason: 'stop' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(repository.run(queuedRun.id).turnId, null, '无关轮次绝不能绑定排队 Run');
  assert.equal(repository.run(queuedRun.id).status, 'pending');
  assert.equal(repository.taskDetail(t1.id).status, 'queued');

  // 显式携带 executionRunId 或先绑定 turnId 后，状态与审批事件精确投影
  service.observeEvent('turn_started', { sessionId: session.id, turnId: 'bound-turn-1', executionRunId: queuedRun.id });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(repository.run(queuedRun.id).turnId, 'bound-turn-1');
  assert.equal(repository.run(queuedRun.id).status, 'running');

  service.observeEvent('approval_required', { sessionId: session.id, turnId: 'bound-turn-1', title: '确认操作' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(repository.run(queuedRun.id).status, 'waiting_approval');
  assert.equal(repository.taskDetail(t1.id).status, 'waiting_approval');

  service.observeEvent('approval_resolved', { sessionId: session.id, turnId: 'bound-turn-1', decision: 'allow' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(repository.run(queuedRun.id).status, 'running');
  assert.equal(repository.taskDetail(t1.id).status, 'in_progress');
});

test('verifyTask 使用显式指定的复验 Bot 且不推进定时游标', async t => {
  const { service, repository, workspace, startedTurns } = makeService(t);
  const bot = await service.createBot({
    name: '项目守护 Bot', workspaceId: workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
  });
  const task = await service.createTask({ workspaceId: workspace.id, title: '待复验任务' });
  const r = createRun(repository, runFor({ taskId: task.id, workspaceId: workspace.id }), 'v-init');
  repository.finishRun({ type: 'finishRun', runId: r.id, status: 'succeeded' });
  const pending = repository.taskDetail(task.id);
  const verified = await service.verifyTask(task.id, {
    requestId: 'verify-bot', expectedRevision: pending.revision,
    assigneeKind: 'bot', assigneeId: bot.id,
  });
  const verifyRun = repository.run(verified.activeRunId);
  assert.equal(verifyRun.botId, bot.id);
  assert.equal(verifyRun.trigger, 'review');
  assert.equal(verifyRun.updatesScheduleCursor, false);
  assert.equal(startedTurns.length, 1);
});

test('出队单调收紧：排队后 Bot 停用或移出引擎池会阻断执行', async t => {
  const { service, repository, workspace, startedTurns } = makeService(t, { busy: true });
  const bot = await service.createBot({
    name: '守护', workspaceId: workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
    allowedHarnesses: ['codex'],
  });
  const task = await service.createTask({ workspaceId: workspace.id, title: '权限收紧' });
  const assigned = await service.assignTask(task.id, {
    requestId: 'tighten-1', expectedRevision: task.revision, assigneeKind: 'bot', assigneeId: bot.id,
  });
  const run = runFor({
    taskId: null, botId: bot.id, workspaceId: workspace.id, sessionId: assigned.linkedSessionId,
  });
  createRun(repository, run, 'tighten-2');
  await service.updateBot(bot.id, { enabled: false });
  await service.deliverOutbox(run.id);
  assert.equal(repository.run(run.id).status, 'failed');
  assert.match(repository.run(run.id).reason ?? '', /已停用/);
  assert.equal(startedTurns.length, 0);
});

test('跨工作空间修改记忆/活跃 Bot 被拦截，路由校验 Bot 父子归属', async t => {
  const { service, repository, store, workspace } = makeService(t);
  const otherWs = store.createWorkspace({ name: 'other', kind: 'coding', rootPath: workspace.rootPath });
  const botA = await service.createBot({ name: 'BotA', workspaceId: workspace.id, preferredHarnessId: 'codex' });
  const botB = await service.createBot({ name: 'BotB', workspaceId: workspace.id, preferredHarnessId: 'codex' });
  const mem = await service.createBotMemory(botA.id, {
    workspaceId: workspace.id, kind: 'rule', title: 'r', content: 'c',
  });
  const sched = await service.createSchedule(botA.id, {
    jobKind: 'weekly_report', enabled: false, prompt: '周报', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '17:00' },
  });

  await assert.rejects(() => service.updateBotMemory(mem.id, { workspaceId: otherWs.id }), /不能跨工作空间/);
  await assert.rejects(() => service.updateBot(botA.id, { workspaceId: otherWs.id }), /不能直接更改工作空间/);

  const invokeRoute = async (urlPath, method, id, action, nested, body) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    const res = { statusCode: 200, setHeader() {}, writeHead() {}, end() {} };
    await handleProjectControlRoutes({
      req, res, url: new URL('http://localhost' + urlPath), method, resource: 'bots',
      id, action, nested, operation: undefined, count: 4, projectControl: service,
    });
  };
  await assert.rejects(() => invokeRoute(`/bots/${botB.id}/memories/${mem.id}`, 'PATCH', botB.id, 'memories', mem.id, { title: 'x' }), /不存在/);
  await assert.rejects(() => invokeRoute(`/bots/${botB.id}/schedules/${sched.id}`, 'PATCH', botB.id, 'schedules', sched.id, { enabled: true }), /不存在/);
  await assert.rejects(() => service.runScheduleNow(sched.id, botB.id), /不存在/);
});

test('正向只读能力白名单：仅内置与 Codex 声明 enforcedReadOnly，只读 Bot 派单禁止未验证引擎', t => {
  const { store, workspace } = setup(t);
  const nativeCap = new NativeAdapter({ loop: {}, store }).capabilities.enforcedReadOnly;
  const codexCap = new CodexAdapter().capabilities.enforcedReadOnly;
  const claudeCap = new ClaudeCodeAdapter().capabilities.enforcedReadOnly;
  const piCap = new PiAdapter().capabilities.enforcedReadOnly;
  assert.equal(nativeCap, true);
  assert.equal(codexCap, true);
  assert.notEqual(claudeCap, true);
  assert.notEqual(piCap, true);

  const engine = new OrchestratorEngine({
    home: workspace.rootPath,
    store,
    registry: fakeRegistry(),
    isMasterActive: () => true,
  });
  assert.throws(() => engine.dispatchTask({
    sessionId: 's', turnId: 't', masterHarness: 'codex', depth: 0, permissionCap: 'read_only',
  }, { workerHarness: 'claude-code', role: 'r', taskPrompt: 'p', mode: 'workspace_write' }), /五维只读保护验证/);
});

test('triggerSchedule 在目标分支不存在时记录跳过并推进 nextDueAt，防止每秒死循环重试', async t => {
  const { execFileSync } = await import('node:child_process');
  const { service, repository, store, workspace } = makeService(t);
  execFileSync('git', ['init', '-b', 'main'], { cwd: workspace.rootPath });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace.rootPath });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace.rootPath });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: workspace.rootPath });
  const bot = await service.createBot({
    name: '守护', workspaceId: workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
  });
  const sched = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查', targetRef: 'refs/heads/non-existent-branch',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  const dueAt = '2026-12-23T00:00:00.000Z';
  store.run('UPDATE bot_schedules SET next_due_at=? WHERE id=?', dueAt, sched.id);

  await service.runDueSchedules();
  const updated = repository.schedule(sched.id);
  assert.notEqual(updated.nextDueAt, dueAt, '异常后必须推进 nextDueAt 防止死循环');
  assert.ok(Date.parse(updated.nextDueAt) > Date.parse(dueAt));
  const runs = repository.runs({ scheduleId: sched.id }).items;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'skipped');
  assert.match(runs[0].reason ?? '', /定时触发失败/);
});

test('回归 1（P1）：只读 Bot 关联普通会话强制继承 read_only，且禁止跨 Bot 或普通 Agent 错关 Bot 会话', async t => {
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { service, repository, store, workspace } = makeService(t);
  const botA = await service.createBot({
    name: '只读BotA', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native', 'codex'], permissionCap: 'read_only',
  });
  const botB = await service.createBot({
    name: 'BotB', workspaceId: workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
  });
  const botASession = await service.openBotChat(botA.id);
  const plainSession = store.createSession({
    workspaceId: workspace.id, title: '普通会话', harnessId: 'creaone-native', permissionMode: 'standard',
  });

  // 禁止跨 Bot 关联会话（createProjectTask 与 assignTask）
  assert.throws(() => repository.createProjectTask(crypto.randomUUID(), {
    workspaceId: workspace.id, title: '错关BotB', assigneeKind: 'bot', assigneeId: botB.id, linkedSessionId: botASession.id,
  }), /属于其他 Bot/);
  assert.throws(() => repository.createProjectTask(crypto.randomUUID(), {
    workspaceId: workspace.id, title: '普通Agent错关Bot', assigneeKind: 'agent', assigneeId: 'codex', linkedSessionId: botASession.id,
  }), /普通 Agent 任务不能关联 Bot/);
  const taskB = await service.createTask({ workspaceId: workspace.id, title: '任务B' });
  await assert.rejects(() => service.assignTask(taskB.id, {
    requestId: 'cross-bot-assign', expectedRevision: taskB.revision,
    assigneeKind: 'bot', assigneeId: botB.id, linkedSessionId: botASession.id,
  }), /属于其他 Bot/);
  await assert.rejects(() => service.assignTask(taskB.id, {
    requestId: 'agent-bot-assign', expectedRevision: taskB.revision,
    assigneeKind: 'agent', assigneeId: 'codex', linkedSessionId: botASession.id,
  }), /普通 Agent 任务不能关联 Bot/);

  // 只读 Bot 关联普通会话后，通过真实 SessionRouter.start 启动（即使不传 bot_sessions 记录）也必须强制 read_only
  const taskA = await service.createTask({ workspaceId: workspace.id, title: '只读关联普通会话' });
  const run = runFor({
    taskId: taskA.id, botId: botA.id, workspaceId: workspace.id, sessionId: plainSession.id,
  });
  run.configSnapshot = { permissionCap: 'read_only' };
  createRun(repository, run, 'plain-ro-1');

  const capturedRequests = [];
  const fakeNative = {
    id: 'creaone-native',
    capabilities: { enforcedReadOnly: true, canBeMaster: false, canInjectMcp: true, supportsSteering: true },
    loop: { isActive: () => false, usage: undefined },
    select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai', baseUrl: 'http://localhost', reasoningModels: {} } }),
    contextWindow: () => 32000,
    run(request, _callbacks, options) {
      capturedRequests.push(request);
      options?.onAccept?.({ turnId: request.turnId, content: request.input.content, attachedFiles: [], attachments: [] });
      return Promise.resolve();
    },
  };
  const router = new SessionRouter({
    store,
    native: fakeNative,
    registry: {
      has: id => id === 'creaone-native' || id === 'claude-code',
      get: id => id === 'creaone-native'
        ? fakeNative
        : { id, capabilities: { enforcedReadOnly: false, canBeMaster: false } },
      cachedInfo: id => id === 'creaone-native'
        ? { id, available: true, capabilities: fakeNative.capabilities }
        : { id, available: true, capabilities: { enforcedReadOnly: false } },
      modelContextWindow: () => ({ modelId: 'm1', tokens: 32000 }),
    },
    checkpoints: { captureBefore: async () => undefined, captureAfter: async () => undefined, coversPath: () => false },
    snapshots: { trackCheckpoint: () => () => {}, settleCheckpoint: () => {}, watchExternal: () => ({ dispose() {} }) },
    gate: { pending: () => false, wait: async () => true },
    publish: () => {},
  });

  // 未验证只读引擎即使在普通会话上也必须被拒绝
  assert.throws(() => router.start(plainSession.id, { content: '尝试提权', harnessId: 'claude-code' }), /引擎|只读/);
  // 内置只读引擎启动时强制下发 permissionCap: 'read_only'，并在同事务内绑定 turnId
  const started = router.start(plainSession.id, { content: '执行只读检查', harnessId: 'creaone-native' },
    undefined, undefined, undefined, { executionRunId: run.id });
  await started.ready;
  assert.equal(capturedRequests.length, 1);
  assert.equal(capturedRequests[0].permissionCap, 'read_only', '关联普通会话的只读 Bot Run 必须继承 read_only');
  assert.equal(capturedRequests[0].botId, botA.id, '必须传递执行 Run 的精确 botId');
  assert.equal(repository.run(run.id).turnId, started.turnId, '应在启动时原子绑定 turnId');
});

test('回归 2（P1）：无人值守计划独立校验只读能力，不受 standard 模式影响，且运行时强制收紧为 read_only', async t => {
  const { service, repository, store, workspace, startedTurns } = makeService(t);
  const unsafeBot = await service.createBot({
    name: '标准ClaudeBot', workspaceId: workspace.id, preferredHarnessId: 'claude-code',
    allowedHarnesses: ['claude-code'], permissionCap: 'standard',
  });
  // 未启用计划允许先存草稿，但启用创建/启用更新/立即运行均须拒绝
  const draft = await service.createSchedule(unsafeBot.id, {
    jobKind: 'weekly_report', enabled: false, prompt: '周报', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  await assert.rejects(() => service.createSchedule(unsafeBot.id, {
    jobKind: 'weekly_report', enabled: true, prompt: '周报', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '09:00' },
  }), /五维只读保护验证/);
  await assert.rejects(() => service.updateSchedule(draft.id, { enabled: true }), /五维只读保护验证/);
  await assert.rejects(() => service.runScheduleNow(draft.id), /五维只读保护验证/);

  // 即使绕过创建直接落库启用，触发时也必须记录跳过且不启动 Agent
  store.run('UPDATE bot_schedules SET enabled=1, next_due_at=? WHERE id=?', '2026-12-20T01:00:00.000Z', draft.id);
  await service.runDueSchedules();
  assert.equal(startedTurns.length, 0);
  const skippedRuns = repository.runs({ scheduleId: draft.id }).items;
  assert.equal(skippedRuns.length, 1);
  assert.equal(skippedRuns[0].status, 'skipped');
  assert.match(skippedRuns[0].reason ?? '', /只读校验未通过/);

  // standard + codex 的 Bot 可以运行无人值守计划，但 Run 快照与投递均强制 read_only
  const codexStandardBot = await service.createBot({
    name: '标准CodexBot', workspaceId: workspace.id, preferredHarnessId: 'codex',
    allowedHarnesses: ['codex'], permissionCap: 'standard',
  });
  const safeSched = await service.createSchedule(codexStandardBot.id, {
    jobKind: 'weekly_report', enabled: true, prompt: '生成周报', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  const run = await service.runScheduleNow(safeSched.id);
  assert.equal(run.trigger, 'scheduled');
  assert.equal(run.configSnapshot.permissionCap, 'read_only', '无人值守执行必须强制 read_only 快照');
  assert.equal(startedTurns.length, 1);
});

test('回归 3（P1）：排队任务精确保存 queueItemId 与 executionRunId，不被同会话无关普通轮次误变待验收', async t => {
  const queuedItems = [];
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => true,
      hasBackgroundTasks: () => false,
      abort: async () => {},
      start: () => ({ turnId: 'should-not-start', ready: Promise.resolve() }),
    },
    queues: {
      get: () => ({ items: queuedItems, revision: queuedItems.length, paused: null }),
      add: (_sessionId, input, options) => {
        const item = { id: 'q-' + (queuedItems.length + 1), kind: 'message', input, executionRunId: options?.executionRunId };
        queuedItems.push(item);
        return { items: [...queuedItems], revision: queuedItems.length, paused: null };
      },
    },
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => true,
    signal: controller.signal,
  });

  const session = ctx.store.createSession({
    workspaceId: ctx.workspace.id, title: '排队防误认领', harnessId: 'creaone-native', permissionMode: 'standard',
  });
  const task = await service.createTask({ workspaceId: ctx.workspace.id, title: '等待排队任务' });
  const assigned = await service.assignTask(task.id, {
    requestId: 'queue-exact-1', expectedRevision: task.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex', linkedSessionId: session.id,
  });
  const run = ctx.repository.run(assigned.activeRunId);
  assert.equal(run.status, 'queued');
  assert.equal(run.queueItemId, 'q-1', '排队后必须精确记录 queueItemId');
  assert.equal(queuedItems[0].executionRunId, run.id, '队列项必须绑定 executionRunId');

  // 无关普通轮次启动并完成，绝不能认领该排队任务或变成 pending_acceptance
  service.observeEvent('turn_started', { sessionId: session.id, turnId: 'normal-chat-turn' });
  service.observeEvent('turn_completed', { sessionId: session.id, turnId: 'normal-chat-turn', finishReason: 'stop' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.repository.run(run.id).status, 'queued');
  assert.equal(ctx.repository.run(run.id).turnId, null);
  assert.equal(ctx.repository.taskDetail(task.id).status, 'queued');
});

test('回归 4（P2）：重启恢复对齐持久化轮次、队列与 Run 状态，并释放任务卡 active_run_id', t => {
  const { store, repository, workspace } = setup(t);
  const session = store.createSession({
    workspaceId: workspace.id, title: '重启对账', harnessId: 'creaone-native', permissionMode: 'standard',
  });

  // 1) running + 有 turnId + 无终态事件 → interrupted
  const tRunning = repository.createProjectTask(crypto.randomUUID(), { workspaceId: workspace.id, title: '中断任务' });
  const rRunning = createRun(repository, runFor({ taskId: tRunning.id, workspaceId: workspace.id, sessionId: session.id }), 'rc-1');
  repository.finishRun({ type: 'finishRun', runId: rRunning.id, status: 'running', turnId: 'turn-interrupted' });

  // 2) queued + outbox dispatched + 队列已丢失 + 无 turnId → needs_review
  const tLostQueue = repository.createProjectTask(crypto.randomUUID(), { workspaceId: workspace.id, title: '丢队任务' });
  const rLostQueue = createRun(repository, runFor({ taskId: tLostQueue.id, workspaceId: workspace.id, sessionId: session.id }), 'rc-2');
  const ob2 = repository.pendingOutbox(50).find(item => item.runId === rLostQueue.id);
  repository.claimOutbox(ob2.id);
  repository.finishOutbox({
    type: 'finishOutbox', id: ob2.id, state: 'dispatched',
    run: { sessionId: session.id, status: 'queued', queueItemId: 'missing-q' },
  });

  // 3) queued + outbox dispatched + 仍在 session_queues 中 → 保持 queued
  const tKeptQueue = repository.createProjectTask(crypto.randomUUID(), { workspaceId: workspace.id, title: '保留队列' });
  const rKeptQueue = createRun(repository, runFor({ taskId: tKeptQueue.id, workspaceId: workspace.id, sessionId: session.id }), 'rc-3');
  const ob3 = repository.pendingOutbox(50).find(item => item.runId === rKeptQueue.id);
  repository.claimOutbox(ob3.id);
  repository.finishOutbox({
    type: 'finishOutbox', id: ob3.id, state: 'dispatched',
    run: { sessionId: session.id, status: 'queued', queueItemId: 'kept-q' },
  });
  store.run(`INSERT INTO session_queues(session_id, revision, paused, item_count, workflow_count, items_json)
    VALUES(?, 1, '应用已重启，请确认后继续', 1, 0, ?)`,
  session.id, JSON.stringify([{ id: 'kept-q', kind: 'message', executionRunId: rKeptQueue.id, input: { content: 'hi' } }]));

  // 4) running + events 已有 turn_completed(aborted) → cancelled
  const tAborted = repository.createProjectTask(crypto.randomUUID(), { workspaceId: workspace.id, title: '已中止任务' });
  const rAborted = createRun(repository, runFor({ taskId: tAborted.id, workspaceId: workspace.id, sessionId: session.id }), 'rc-4');
  repository.finishRun({ type: 'finishRun', runId: rAborted.id, status: 'running', turnId: 'turn-aborted' });
  store.append(session.id, 'system', 'turn_completed', { sessionId: session.id, turnId: 'turn-aborted', finishReason: 'aborted' });

  // 5) stopping_for_reassign → failed 且释放 active_run_id
  const tStopping = repository.createProjectTask(crypto.randomUUID(), { workspaceId: workspace.id, title: '转派中断' });
  const rStopping = createRun(repository, runFor({ taskId: tStopping.id, workspaceId: workspace.id, sessionId: session.id }), 'rc-5');
  repository.finishRun({ type: 'finishRun', runId: rStopping.id, status: 'running', turnId: 'turn-stopping' });
  repository.beginReassign(tStopping.id, repository.taskDetail(tStopping.id).revision, rStopping.id);

  const summary = repository.reconcileAfterRestart();
  assert.equal(summary.reconciledRuns, 4);
  assert.equal(repository.run(rRunning.id).status, 'interrupted');
  assert.equal(repository.taskDetail(tRunning.id).activeRunId, null);
  assert.equal(repository.run(rLostQueue.id).status, 'needs_review');
  assert.equal(repository.taskDetail(tLostQueue.id).activeRunId, null);
  assert.equal(repository.run(rKeptQueue.id).status, 'queued');
  assert.equal(repository.taskDetail(tKeptQueue.id).activeRunId, rKeptQueue.id);
  assert.equal(repository.run(rAborted.id).status, 'cancelled');
  assert.equal(repository.taskDetail(tAborted.id).activeRunId, null);
  assert.equal(repository.run(rStopping.id).status, 'failed');
  assert.equal(repository.taskDetail(tStopping.id).activeRunId, null);
});

test('回归 5（P2）：停机 3 天连续触发 3 次，latest 最多补跑 1 次，skip 0 次，均推进至未来', async t => {
  const { service, repository, store, workspace, startedTurns } = makeService(t);
  const bot = await service.createBot({
    name: '巡检Bot', workspaceId: workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
  });
  const latestSched = await service.createSchedule(bot.id, {
    jobKind: 'weekly_report', enabled: true, prompt: 'latest 补跑', timezone: 'Asia/Shanghai',
    catchUpPolicy: 'latest', rule: { scheduleType: 'daily', time: '09:00' },
  });
  const skipSched = await service.createSchedule(bot.id, {
    jobKind: 'weekly_report', enabled: true, prompt: 'skip 跳过', timezone: 'Asia/Shanghai',
    catchUpPolicy: 'skip', rule: { scheduleType: 'daily', time: '09:00' },
  });
  const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString();
  store.run('UPDATE bot_schedules SET next_due_at=? WHERE id IN (?, ?)', threeDaysAgo, latestSched.id, skipSched.id);

  await service.runDueSchedules();
  await service.runDueSchedules();
  await service.runDueSchedules();

  assert.equal(startedTurns.length, 1, 'latest 停机 3 天连续触发 3 次最多只应启动 1 次，skip 应启动 0 次');
  const latestAfter = repository.schedule(latestSched.id);
  const skipAfter = repository.schedule(skipSched.id);
  assert.ok(Date.parse(latestAfter.nextDueAt) > Date.now(), 'latest 应直接推进至未来计划时间');
  assert.ok(Date.parse(skipAfter.nextDueAt) > Date.now(), 'skip 应直接推进至未来计划时间');
  const skipRuns = repository.runs({ scheduleId: skipSched.id }).items;
  assert.equal(skipRuns.length, 1);
  assert.equal(skipRuns[0].status, 'skipped');
  assert.match(skipRuns[0].reason ?? '', /skip 不补跑/);
});

test('回归 6（P2）：同计划互斥与真实 Git 仓库乱序完成不回退游标', async t => {
  const { execFileSync } = await import('node:child_process');
  const { service, repository, store, workspace, startedTurns } = makeService(t);
  execFileSync('git', ['init', '-b', 'main'], { cwd: workspace.rootPath });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace.rootPath });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace.rootPath });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'c0'], { cwd: workspace.rootPath });
  const sha0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace.rootPath }).toString('utf8').trim();
  execFileSync('git', ['commit', '--allow-empty', '-m', 'c1'], { cwd: workspace.rootPath });
  const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace.rootPath }).toString('utf8').trim();
  execFileSync('git', ['commit', '--allow-empty', '-m', 'c2'], { cwd: workspace.rootPath });
  const sha2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace.rootPath }).toString('utf8').trim();

  const bot = await service.createBot({
    name: '增量审查Bot', workspaceId: workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
  });
  const sched = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查提交', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  const session = await service.openBotChat(bot.id);

  // 同计划互斥：已有活跃 Run 时数据库唯一索引与 runScheduleNow 均拒绝并发
  const activeRun = runFor({
    botId: bot.id, scheduleId: sched.id, workspaceId: workspace.id, sessionId: session.id,
    trigger: 'scheduled', jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: sha2,
  });
  activeRun.scheduledFor = '2026-12-23T01:00:00.000Z';
  createRun(repository, activeRun, 'sched-mutex-1');
  repository.finishRun({ type: 'finishRun', runId: activeRun.id, status: 'running', turnId: 'turn-sha2' });
  await assert.rejects(() => service.runScheduleNow(sched.id), /已有活跃执行/);
  const dupRun = runFor({
    botId: bot.id, scheduleId: sched.id, workspaceId: workspace.id, sessionId: session.id,
    trigger: 'scheduled', jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: sha1,
  });
  dupRun.scheduledFor = '2026-12-23T02:00:00.000Z';
  assert.throws(() => createRun(repository, dupRun, 'sched-mutex-2'), /同一计划已有活跃执行/);

  // 触发期间应跳过而不是启动第二个 Agent
  store.run('UPDATE bot_schedules SET next_due_at=? WHERE id=?', '2026-12-23T03:00:00.000Z', sched.id);
  await service.runDueSchedules();
  assert.equal(startedTurns.length, 0);

  // 模拟乱序完成：sha0 → sha2 先完成推进游标到 sha2，再让旧提交 sha1 完成，游标绝不能回退
  store.run('UPDATE bot_schedules SET last_successful_cursor=? WHERE id=?', sha0, sched.id);
  service.observeEvent('turn_completed', { sessionId: session.id, turnId: 'turn-sha2', finishReason: 'stop' });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(repository.schedule(sched.id).lastSuccessfulCursor, sha2, '新提交完成应推进游标至 sha2');

  const olderRun = runFor({
    botId: bot.id, scheduleId: sched.id, workspaceId: workspace.id, sessionId: session.id,
    trigger: 'scheduled', jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: sha1,
  });
  olderRun.scheduledFor = '2026-12-22T01:00:00.000Z';
  createRun(repository, olderRun, 'sched-late-sha1');
  repository.finishRun({ type: 'finishRun', runId: olderRun.id, status: 'running', turnId: 'turn-sha1' });
  service.observeEvent('turn_completed', { sessionId: session.id, turnId: 'turn-sha1', finishReason: 'stop' });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(repository.schedule(sched.id).lastSuccessfulCursor, sha2, '旧提交迟到完成绝不能覆盖新游标 sha2');

  // CAS 直接校验：expectedCursor 与当前库中游标不一致时 SQL 拒绝回退
  const staleRun = runFor({
    botId: bot.id, scheduleId: sched.id, workspaceId: workspace.id, sessionId: session.id,
    trigger: 'scheduled', jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: sha1,
  });
  createRun(repository, staleRun, 'sched-cas-stale');
  repository.finishRun({
    type: 'finishRun', runId: staleRun.id, status: 'succeeded',
    allowCursorAdvance: true, expectedCursor: sha0,
  });
  assert.equal(repository.schedule(sched.id).lastSuccessfulCursor, sha2, 'CAS 不匹配时绝不能回退游标');
});

test('回归 7（P1）：Agent 启动失败（同步抛错与异步 reject）同事务置 Run 与任务卡 failed 并释放 activeRunId', async t => {
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  let mode = 'throw';
  let startCount = 0;
  const service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => false,
      hasBackgroundTasks: () => false,
      abort: async () => {},
      start: () => {
        startCount += 1;
        if (mode === 'throw') throw new Error('同步启动失败');
        if (mode === 'reject') return { turnId: 'turn-reject', ready: Promise.reject(new Error('异步续接失败')) };
        return { turnId: 'turn-ok-' + startCount, ready: Promise.resolve() };
      },
    },
    queues: {
      get: () => ({ items: [], revision: 0, paused: null }),
      add: () => ({ items: [], revision: 1, paused: null }),
    },
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => false,
    signal: controller.signal,
  });

  // 1) 同步抛错
  const task1 = await service.createTask({ workspaceId: ctx.workspace.id, title: '同步启动失败任务' });
  const assigned1 = await service.assignTask(task1.id, {
    requestId: 'fail-sync-1', expectedRevision: task1.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex',
  });
  const run1 = ctx.repository.runs({ taskId: task1.id }).items[0];
  const outbox1 = ctx.repository.outboxByRequest('fail-sync-1');
  assert.equal(outbox1.state, 'failed');
  assert.equal(run1.status, 'failed');
  assert.equal(assigned1.status, 'failed');
  assert.equal(assigned1.activeRunId, null, '同步启动失败后必须同步释放 activeRunId');

  // 2) 异步 ready reject
  mode = 'reject';
  const task2 = await service.createTask({ workspaceId: ctx.workspace.id, title: '异步启动失败任务' });
  const assigned2 = await service.assignTask(task2.id, {
    requestId: 'fail-async-1', expectedRevision: task2.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex',
  });
  const run2 = ctx.repository.runs({ taskId: task2.id }).items[0];
  const outbox2 = ctx.repository.outboxByRequest('fail-async-1');
  assert.equal(outbox2.state, 'failed');
  assert.equal(run2.status, 'failed');
  assert.equal(assigned2.status, 'failed');
  assert.equal(assigned2.activeRunId, null, '异步启动失败后必须同步释放 activeRunId');

  // 释放后可立即重新指派
  mode = 'ok';
  const retried = await service.assignTask(task1.id, {
    requestId: 'fail-sync-retry', expectedRevision: assigned1.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex',
  });
  assert.equal(retried.status, 'in_progress');
  assert.ok(retried.activeRunId);
  assert.notEqual(retried.activeRunId, run1.id);
});

test('回归 8（P1）：极快完成的 Run 不被迟到的投递回执改回 running 或 queued', async t => {
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  let service;
  service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => false,
      hasBackgroundTasks: () => false,
      abort: async () => {},
      start: (sessionId, _message, _accept, _reject, _route, execution) => {
        const turnId = 'fast-turn-1';
        if (execution?.executionRunId) {
          ctx.repository.bindRunTurn(execution.executionRunId, turnId, sessionId);
        }
        // 在 ready resolve 之前就已完成，模拟极快结束与迟到回执竞态
        const ready = Promise.resolve().then(async () => {
          service.observeEvent('turn_completed', { sessionId, turnId, finishReason: 'stop' });
          await new Promise(resolve => setImmediate(resolve));
        });
        return { turnId, ready };
      },
    },
    queues: {
      get: () => ({ items: [], revision: 0, paused: null }),
      add: () => ({ items: [], revision: 1, paused: null }),
    },
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => false,
    signal: controller.signal,
  });

  const task = await service.createTask({ workspaceId: ctx.workspace.id, title: '极快完成任务' });
  const assigned = await service.assignTask(task.id, {
    requestId: 'fast-done-1', expectedRevision: task.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex',
  });
  const run = ctx.repository.runs({ taskId: task.id }).items[0];
  assert.equal(run.status, 'succeeded', '迟到投递回执绝不能把 succeeded 改回 running');
  assert.equal(assigned.status, 'pending_acceptance');
  assert.equal(assigned.activeRunId, null);

  // 直接校验仓储层 finishOutbox：终态 Run 不可被 dispatched 回执改回 queued 或 running
  const ob = ctx.repository.outboxByRequest('fast-done-1');
  ctx.repository.finishOutbox({
    type: 'finishOutbox', id: ob.id, state: 'dispatched',
    run: { status: 'queued', reason: '迟到排队回执' },
  });
  assert.equal(ctx.repository.run(run.id).status, 'succeeded');
  ctx.repository.finishOutbox({
    type: 'finishOutbox', id: ob.id, state: 'dispatched',
    run: { status: 'running', turnId: 'late-other-turn' },
  });
  assert.equal(ctx.repository.run(run.id).status, 'succeeded');
  assert.equal(ctx.repository.run(run.id).turnId, 'fast-turn-1', '迟到回执不得覆盖已有 turnId');
  assert.equal(ctx.repository.taskDetail(task.id).status, 'pending_acceptance');
  assert.equal(ctx.repository.taskDetail(task.id).activeRunId, null);
});

test('回归 9（P2）：手动撤回队列中任务同步取消 Run 并释放任务卡；转派与取消清除旧队列项', async t => {
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  let service;
  let busy = true;
  const queues = new MessageQueues({
    store: ctx.store,
    publish: () => {},
    agent: {
      isActive: () => false,
      activeTurnId: () => undefined,
      supportsSteering: () => false,
      canSteer: () => false,
      usesStepSteering: () => false,
      start: () => ({ turnId: 't-unused', ready: Promise.resolve() }),
    },
    hasPending: () => false,
    acceptsInstruction: () => true,
    checkAvailable: () => {},
    isBusy: () => busy,
    startWorkflow: async () => {},
    startDag: async () => {},
    cancelQueuedExecutionRun: (runId, reason) => { service.cancelQueuedExecutionRun(runId, reason); },
  });
  service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => false,
      hasBackgroundTasks: () => false,
      abort: async () => {},
      start: () => ({ turnId: 'turn-reassigned', ready: Promise.resolve() }),
    },
    queues,
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => busy,
    signal: controller.signal,
  });

  const session = ctx.store.createSession({
    workspaceId: ctx.workspace.id, title: '队列生命周期', harnessId: 'creaone-native', permissionMode: 'standard',
  });

  // 1) 手动撤回队列中任务 → 同步取消 Run 并释放任务卡
  const taskRemove = await service.createTask({ workspaceId: ctx.workspace.id, title: '待撤回任务' });
  const assignedRemove = await service.assignTask(taskRemove.id, {
    requestId: 'q-remove-1', expectedRevision: taskRemove.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex', linkedSessionId: session.id,
  });
  const runRemoveId = assignedRemove.activeRunId;
  const q1 = queues.get(session.id);
  assert.equal(q1.items.length, 1);
  queues.edit(session.id, { op: 'remove', id: q1.items[0].id, revision: q1.revision });
  assert.equal(queues.get(session.id).items.length, 0);
  assert.equal(ctx.repository.run(runRemoveId).status, 'cancelled');
  assert.equal(ctx.repository.taskDetail(taskRemove.id).status, 'cancelled');
  assert.equal(ctx.repository.taskDetail(taskRemove.id).activeRunId, null);

  // 2) 转派任务 → 清除原队列项，不留僵尸条目
  const taskReassign = await service.createTask({ workspaceId: ctx.workspace.id, title: '待转派排队任务' });
  const assignedReassign = await service.assignTask(taskReassign.id, {
    requestId: 'q-reassign-1', expectedRevision: taskReassign.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex', linkedSessionId: session.id,
  });
  const oldRunId = assignedReassign.activeRunId;
  assert.equal(queues.get(session.id).items.filter(item => item.executionRunId === oldRunId).length, 1);
  const reassigned = await service.reassignTask(taskReassign.id, {
    requestId: 'q-reassign-2', expectedRevision: assignedReassign.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex', linkedSessionId: session.id,
    stopTimeoutMs: 200,
  });
  const afterReassignQueue = queues.get(session.id).items;
  assert.equal(afterReassignQueue.some(item => item.executionRunId === oldRunId), false, '转派必须清除旧队列项');
  assert.equal(afterReassignQueue.some(item => item.executionRunId === reassigned.activeRunId), true);

  // 3) 取消任务 → 同步清除队列项
  await service.cancelTask(taskReassign.id, reassigned.revision, '测试取消清理队列');
  assert.equal(queues.get(session.id).items.length, 0, '取消任务必须清除对应队列项');
  assert.equal(ctx.repository.taskDetail(taskReassign.id).status, 'cancelled');
  assert.equal(ctx.repository.taskDetail(taskReassign.id).activeRunId, null);
});

test('回归 10（P1）：只读 Bot 排队任务禁止转为普通轮次补充指令，且 takeInstruction 绝不注入', async t => {
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const queues = new MessageQueues({
    store: ctx.store,
    publish: () => {},
    agent: {
      isActive: () => false,
      activeTurnId: () => 'normal-rw-turn',
      supportsSteering: () => false,
      canSteer: () => false,
      usesStepSteering: () => false,
      start: () => ({ turnId: 't-unused', ready: Promise.resolve() }),
    },
    hasPending: () => false,
    acceptsInstruction: () => true,
    checkAvailable: () => {},
    isBusy: () => true,
    startWorkflow: async () => {},
    startDag: async () => {},
  });
  const service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => true,
      hasBackgroundTasks: () => false,
      abort: async () => {},
      start: () => ({ turnId: 'should-not-run', ready: Promise.resolve() }),
    },
    queues,
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => true,
    signal: controller.signal,
  });

  const plainSession = ctx.store.createSession({
    workspaceId: ctx.workspace.id, title: '普通可写会话', harnessId: 'creaone-native', permissionMode: 'standard',
  });
  const bot = await service.createBot({
    name: '只读Bot', workspaceId: ctx.workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
  });
  const task = await service.createTask({ workspaceId: ctx.workspace.id, title: '只读审查排队任务' });
  const assigned = await service.assignTask(task.id, {
    requestId: 'ro-queue-supp-1', expectedRevision: task.revision,
    assigneeKind: 'bot', assigneeId: bot.id, linkedSessionId: plainSession.id,
  });
  const queue = queues.get(plainSession.id);
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].executionRunId, assigned.activeRunId);

  assert.throws(() => queues.edit(plainSession.id, {
    op: 'supplement', id: queue.items[0].id, turnId: 'normal-rw-turn', revision: queue.revision,
  }), error => error?.code === 40301 && /不能转为当前轮次的补充指令/.test(error.message));

  const afterAttempt = queues.get(plainSession.id);
  assert.equal(afterAttempt.items[0].targetTurnId, undefined, '被拒绝后不得残留 targetTurnId');

  // 纵深防御：即使数据被人为篡改写入 targetTurnId，takeInstruction 也不得注入带 executionRunId 的任务消息
  const tampered = [{ ...afterAttempt.items[0], targetTurnId: 'normal-rw-turn' }];
  ctx.store.run('UPDATE session_queues SET paused=NULL, items_json=? WHERE session_id=?',
    JSON.stringify(tampered), plainSession.id);
  assert.equal(queues.takeInstruction(plainSession.id, 'normal-rw-turn'), undefined);
});

test('回归 11（P1）：取消与转派排队任务只原子撤回自身队列项，绝不误停其他会话轮次', async t => {
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const abortCalls = [];
  let service;
  const queues = new MessageQueues({
    store: ctx.store,
    publish: () => {},
    agent: {
      isActive: () => true,
      activeTurnId: () => 'other-active-turn',
      supportsSteering: () => false,
      canSteer: () => false,
      usesStepSteering: () => false,
      start: () => ({ turnId: 't-unused', ready: Promise.resolve() }),
    },
    hasPending: () => false,
    acceptsInstruction: () => true,
    checkAvailable: () => {},
    isBusy: () => true,
    startWorkflow: async () => {},
    startDag: async () => {},
    cancelQueuedExecutionRun: (runId, reason) => { service.cancelQueuedExecutionRun(runId, reason); },
  });
  service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => true,
      activeTurnId: () => 'other-active-turn',
      hasBackgroundTasks: () => false,
      abort: async (sessionId, turnId) => { abortCalls.push({ sessionId, turnId }); },
      start: () => ({ turnId: 'should-not-start', ready: Promise.resolve() }),
    },
    queues,
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => true,
    signal: controller.signal,
  });

  const session = ctx.store.createSession({
    workspaceId: ctx.workspace.id, title: '共享忙碌会话', harnessId: 'creaone-native', permissionMode: 'standard',
  });

  // 1) 取消排队任务 A：绝不调用 abort，队列项已清除，Run 与任务卡置 cancelled
  const taskA = await service.createTask({ workspaceId: ctx.workspace.id, title: '排队任务 A' });
  const assignedA = await service.assignTask(taskA.id, {
    requestId: 'q-cancel-safe-a', expectedRevision: taskA.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex', linkedSessionId: session.id,
  });
  const cancelledA = await service.cancelTask(taskA.id, assignedA.revision, '不再需要');
  assert.equal(abortCalls.length, 0, '取消排队任务绝不能调用 abort 误停其他轮次');
  assert.equal(queues.get(session.id).items.length, 0);
  assert.equal(cancelledA.status, 'cancelled');
  assert.equal(cancelledA.activeRunId, null);

  // 2) 转派排队任务 B：绝不调用 abort，旧队列项已清除，新执行已排队
  const taskB = await service.createTask({ workspaceId: ctx.workspace.id, title: '排队任务 B' });
  const assignedB = await service.assignTask(taskB.id, {
    requestId: 'q-reassign-safe-b', expectedRevision: taskB.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex', linkedSessionId: session.id,
  });
  const oldRunBId = assignedB.activeRunId;
  const reassignedB = await service.reassignTask(taskB.id, {
    requestId: 'q-reassign-safe-b2', expectedRevision: assignedB.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex', linkedSessionId: session.id,
    stopTimeoutMs: 200,
  });
  assert.equal(abortCalls.length, 0, '转派排队任务绝不能调用 abort 误停其他轮次');
  const itemsB = queues.get(session.id).items;
  assert.equal(itemsB.some(item => item.executionRunId === oldRunBId), false);
  assert.equal(itemsB.some(item => item.executionRunId === reassignedB.activeRunId), true);
});

test('回归 12（P1）：转派或停止失败时旧队列项完好保留；运行中任务按精确 turnId 停止', async t => {
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const abortCalls = [];
  let activeTurn = 'other-turn-2';
  let abortShouldFail = true;
  let service;
  const queues = new MessageQueues({
    store: ctx.store,
    publish: () => {},
    agent: {
      isActive: () => true,
      activeTurnId: () => activeTurn,
      supportsSteering: () => false,
      canSteer: () => false,
      usesStepSteering: () => false,
      start: () => ({ turnId: 't-unused', ready: Promise.resolve() }),
    },
    hasPending: () => false,
    acceptsInstruction: () => true,
    checkAvailable: () => {},
    isBusy: () => true,
    startWorkflow: async () => {},
    startDag: async () => {},
    cancelQueuedExecutionRun: (runId, reason) => { service.cancelQueuedExecutionRun(runId, reason); },
  });
  service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => Boolean(activeTurn),
      activeTurnId: () => activeTurn,
      hasBackgroundTasks: () => false,
      abort: async (sessionId, turnId) => {
        abortCalls.push({ sessionId, turnId });
        if (abortShouldFail) throw new Error('stop timeout');
        if (activeTurn === turnId) activeTurn = undefined;
      },
      start: () => ({ turnId: 'should-not-start', ready: Promise.resolve() }),
    },
    queues,
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => true,
    signal: controller.signal,
  });

  const session = ctx.store.createSession({
    workspaceId: ctx.workspace.id, title: '转派失败保护队列', harnessId: 'creaone-native', permissionMode: 'standard',
  });
  const bot = await service.createBot({
    name: '只读Bot', workspaceId: ctx.workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
  });
  const taskQueued = await service.createTask({ workspaceId: ctx.workspace.id, title: '排队转派失败' });
  const assignedQueued = await service.assignTask(taskQueued.id, {
    requestId: 'q-fail-keep-1', expectedRevision: taskQueued.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex', linkedSessionId: session.id,
  });
  // 目标为不存在的 Bot 会话导致前置校验失败，原队列项完好无损
  const botSession = await service.openBotChat(bot.id);
  await assert.rejects(() => service.reassignTask(taskQueued.id, {
    requestId: 'q-fail-keep-2', expectedRevision: assignedQueued.revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex', linkedSessionId: botSession.id,
  }), /不能关联 Bot/);
  assert.equal(queues.get(session.id).items.filter(item => item.executionRunId === assignedQueued.activeRunId).length, 1);

  // 运行中任务停止失败：必须传精确 turnId，且旧任务与队列项保持不变
  const taskRunning = await service.createTask({ workspaceId: ctx.workspace.id, title: '运行中停止失败' });
  const runRunning = runFor({
    taskId: taskRunning.id, workspaceId: ctx.workspace.id, sessionId: session.id,
  });
  createRun(ctx.repository, runRunning, 'run-stop-exact-1');
  ctx.repository.finishRun({ type: 'finishRun', runId: runRunning.id, status: 'running', turnId: 'run-turn-1' });
  activeTurn = 'run-turn-1';
  await assert.rejects(() => service.reassignTask(taskRunning.id, {
    requestId: 'run-stop-exact-2', expectedRevision: ctx.repository.taskDetail(taskRunning.id).revision,
    assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex', linkedSessionId: session.id,
    stopTimeoutMs: 50,
  }), /尚未确认退出/);
  assert.equal(abortCalls.length, 1);
  assert.equal(abortCalls[0].turnId, 'run-turn-1', '必须按精确 turnId 停止');
  assert.equal(queues.get(session.id).items.filter(item => item.executionRunId === assignedQueued.activeRunId).length, 1);

  // 若会话当前已换成其他轮次 other-turn-2 且 run-turn-1 无后台任务，绝不误停 other-turn-2
  abortCalls.length = 0;
  activeTurn = 'other-turn-2';
  abortShouldFail = false;
  await service.cancelTask(taskRunning.id, ctx.repository.taskDetail(taskRunning.id).revision, '旧轮次已不在运行');
  assert.equal(abortCalls.length, 0, '旧轮次已不在运行时绝不能调用 abort 误停 other-turn-2');
  assert.equal(ctx.repository.run(runRunning.id).status, 'cancelled');
});

test('回归 13（P1）：模型达到步数上限（stepLimitReached）标为失败、不进待验收且不推进游标', async t => {
  const { execFileSync } = await import('node:child_process');
  const { service, repository, store, workspace } = makeService(t);
  execFileSync('git', ['init', '-b', 'main'], { cwd: workspace.rootPath });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace.rootPath });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace.rootPath });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'c0'], { cwd: workspace.rootPath });
  const sha0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace.rootPath }).toString('utf8').trim();
  execFileSync('git', ['commit', '--allow-empty', '-m', 'c1'], { cwd: workspace.rootPath });
  const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace.rootPath }).toString('utf8').trim();

  const session = store.createSession({
    workspaceId: workspace.id, title: '步数上限测试', harnessId: 'creaone-native', permissionMode: 'standard',
  });
  const task = await service.createTask({ workspaceId: workspace.id, title: '达到步数上限' });
  const run = runFor({ taskId: task.id, workspaceId: workspace.id, sessionId: session.id });
  createRun(repository, run, 'step-limit-1');
  repository.finishRun({ type: 'finishRun', runId: run.id, status: 'running', turnId: 'turn-step-limit' });

  service.observeEvent('turn_completed', {
    sessionId: session.id, turnId: 'turn-step-limit', finishReason: 'stop', stepLimitReached: true,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(repository.run(run.id).status, 'failed');
  assert.match(repository.run(run.id).reason ?? '', /步数上限/);
  assert.equal(repository.taskDetail(task.id).status, 'failed', '达到步数上限绝不能进入 pending_acceptance');
  assert.equal(repository.taskDetail(task.id).activeRunId, null);

  // 增量审查同样不得更新游标
  const bot = await service.createBot({
    name: '增量审查Bot', workspaceId: workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
  });
  const sched = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  store.run('UPDATE bot_schedules SET last_successful_cursor=? WHERE id=?', sha0, sched.id);
  const schedRun = runFor({
    botId: bot.id, scheduleId: sched.id, workspaceId: workspace.id, sessionId: session.id,
    trigger: 'scheduled', jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: sha1,
  });
  createRun(repository, schedRun, 'step-limit-sched');
  repository.finishRun({ type: 'finishRun', runId: schedRun.id, status: 'running', turnId: 'turn-step-limit-sched' });
  service.observeEvent('turn_completed', {
    sessionId: session.id, turnId: 'turn-step-limit-sched', finishReason: 'stop', stepLimitReached: true,
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(repository.run(schedRun.id).status, 'failed');
  assert.equal(repository.schedule(sched.id).lastSuccessfulCursor, sha0, '步数上限失败绝不能推进游标');
});

test('回归 14（P1）：后台 Worker 失败经 TaskResultTracker 权威汇总为 failed 且不推进游标，重启恢复亦一致', async t => {
  const { execFileSync } = await import('node:child_process');
  const { service, repository, store, workspace } = makeService(t);
  execFileSync('git', ['init', '-b', 'main'], { cwd: workspace.rootPath });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace.rootPath });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workspace.rootPath });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'c0'], { cwd: workspace.rootPath });
  const sha0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace.rootPath }).toString('utf8').trim();
  execFileSync('git', ['commit', '--allow-empty', '-m', 'c1'], { cwd: workspace.rootPath });
  const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace.rootPath }).toString('utf8').trim();

  const session = store.createSession({
    workspaceId: workspace.id, title: 'Worker失败测试', harnessId: 'creaone-native', permissionMode: 'standard',
  });
  const task = await service.createTask({ workspaceId: workspace.id, title: '后台Worker失败' });
  const run = runFor({ taskId: task.id, workspaceId: workspace.id, sessionId: session.id });
  createRun(repository, run, 'worker-fail-1');
  repository.finishRun({ type: 'finishRun', runId: run.id, status: 'running', turnId: 'turn-worker-fail' });

  service.observeEvent('task_dispatched', { sessionId: session.id, turnId: 'turn-worker-fail', task: { id: 'w-1' } });
  service.observeEvent('turn_completed', {
    sessionId: session.id, turnId: 'turn-worker-fail', finishReason: 'stop', awaitingWorkers: true,
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(repository.run(run.id).status, 'running', '后台 Worker 仍在运行时不得提前结单');

  service.observeEvent('task_completed', {
    sessionId: session.id, turnId: 'turn-worker-fail',
    task: { id: 'w-1', status: 'failed', errorMessage: '单测未通过' },
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(repository.run(run.id).status, 'failed');
  assert.match(repository.run(run.id).reason ?? '', /单测未通过/);
  assert.equal(repository.taskDetail(task.id).status, 'failed', 'Worker 失败绝不能进入 pending_acceptance');
  assert.equal(repository.taskDetail(task.id).activeRunId, null);

  // 增量审查遇到 Worker 失败不得推进游标
  const bot = await service.createBot({
    name: '增量WorkerBot', workspaceId: workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
  });
  const sched = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  store.run('UPDATE bot_schedules SET last_successful_cursor=? WHERE id=?', sha0, sched.id);
  const schedRun = runFor({
    botId: bot.id, scheduleId: sched.id, workspaceId: workspace.id, sessionId: session.id,
    trigger: 'scheduled', jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: sha1,
  });
  createRun(repository, schedRun, 'worker-fail-sched');
  repository.finishRun({ type: 'finishRun', runId: schedRun.id, status: 'running', turnId: 'turn-worker-sched' });
  service.observeEvent('task_dispatched', { sessionId: session.id, turnId: 'turn-worker-sched', task: { id: 'w-2' } });
  service.observeEvent('turn_completed', {
    sessionId: session.id, turnId: 'turn-worker-sched', finishReason: 'stop', awaitingWorkers: true,
  });
  service.observeEvent('task_completed', {
    sessionId: session.id, turnId: 'turn-worker-sched',
    task: { id: 'w-2', status: 'failed', errorMessage: '构建报错' },
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(repository.run(schedRun.id).status, 'failed');
  assert.equal(repository.schedule(sched.id).lastSuccessfulCursor, sha0, 'Worker 失败绝不能推进游标');

  // 重启恢复对齐：持久化 stepLimitReached 与 awaitingWorkers+failed Worker 均判定 failed
  const tRestartStep = repository.createProjectTask(crypto.randomUUID(), { workspaceId: workspace.id, title: '重启步数上限' });
  const rRestartStep = createRun(repository, runFor({ taskId: tRestartStep.id, workspaceId: workspace.id, sessionId: session.id }), 'rs-step');
  repository.finishRun({ type: 'finishRun', runId: rRestartStep.id, status: 'running', turnId: 'turn-rs-step' });
  store.append(session.id, 'system', 'turn_completed', {
    sessionId: session.id, turnId: 'turn-rs-step', finishReason: 'stop', stepLimitReached: true,
  });

  const tRestartWorker = repository.createProjectTask(crypto.randomUUID(), { workspaceId: workspace.id, title: '重启Worker失败' });
  const rRestartWorker = createRun(repository, runFor({ taskId: tRestartWorker.id, workspaceId: workspace.id, sessionId: session.id }), 'rs-worker');
  repository.finishRun({ type: 'finishRun', runId: rRestartWorker.id, status: 'running', turnId: 'turn-rs-worker' });
  store.append(session.id, 'system', 'turn_completed', {
    sessionId: session.id, turnId: 'turn-rs-worker', finishReason: 'stop', awaitingWorkers: true,
  });
  store.createAgentTask({
    id: 'rs-worker-task', sessionId: session.id, parentTurnId: 'turn-rs-worker',
    masterHarness: 'creaone-native', workerHarness: 'codex', role: 'tester', taskPrompt: 'run tests',
    mode: 'read_only', modelId: 'm1',
  });
  store.updateAgentTask('rs-worker-task', { status: 'failed' });

  repository.reconcileAfterRestart();
  assert.equal(repository.run(rRestartStep.id).status, 'failed');
  assert.equal(repository.taskDetail(tRestartStep.id).status, 'failed');
  assert.equal(repository.run(rRestartWorker.id).status, 'failed');
  assert.equal(repository.taskDetail(tRestartWorker.id).status, 'failed');
});

test('回归 15（P1）：主 Agent 已结束仅后台 Worker 运行时从会话停止，持久化停止意图并在全部 Worker 退出后收尾为 cancelled', async t => {
  const { execFileSync } = await import('node:child_process');
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  execFileSync('git', ['init', '-b', 'main'], { cwd: ctx.workspace.rootPath });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ctx.workspace.rootPath });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ctx.workspace.rootPath });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'c0'], { cwd: ctx.workspace.rootPath });
  const sha0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ctx.workspace.rootPath }).toString('utf8').trim();
  execFileSync('git', ['commit', '--allow-empty', '-m', 'c1'], { cwd: ctx.workspace.rootPath });
  const sha1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ctx.workspace.rootPath }).toString('utf8').trim();

  const activeWorkers = new Map();
  const service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => false,
      activeTurnId: () => undefined,
      hasBackgroundTasks: (sessionId, turnId) => [...activeWorkers.values()].some(
        item => item.sessionId === sessionId && (!turnId || item.turnId === turnId),
      ),
      abort: async () => {},
      start: () => ({ turnId: 'unused', ready: Promise.resolve() }),
    },
    queues: {
      get: () => ({ items: [], revision: 0, paused: null }),
      add: () => ({ items: [], revision: 1, paused: null }),
    },
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => false,
    signal: controller.signal,
  });

  const session = ctx.store.createSession({
    workspaceId: ctx.workspace.id, title: '仅后台Worker停止', harnessId: 'creaone-native', permissionMode: 'standard',
  });
  const task = await service.createTask({ workspaceId: ctx.workspace.id, title: '等待后台Worker任务' });
  const run = runFor({ taskId: task.id, workspaceId: ctx.workspace.id, sessionId: session.id });
  createRun(ctx.repository, run, 'bg-stop-1');
  ctx.repository.finishRun({ type: 'finishRun', runId: run.id, status: 'running', turnId: 'turn-bg-stop' });

  // 2 个后台 Worker 在运行，主轮已带 awaitingWorkers 结束
  ctx.store.createAgentTask({
    id: 'bg-w1', sessionId: session.id, parentTurnId: 'turn-bg-stop',
    masterHarness: 'creaone-native', workerHarness: 'codex', role: 'r1', taskPrompt: 'p1', mode: 'read_only', modelId: 'm1',
  });
  ctx.store.createAgentTask({
    id: 'bg-w2', sessionId: session.id, parentTurnId: 'turn-bg-stop',
    masterHarness: 'creaone-native', workerHarness: 'codex', role: 'r2', taskPrompt: 'p2', mode: 'read_only', modelId: 'm1',
  });
  ctx.store.updateAgentTask('bg-w1', { status: 'running' });
  ctx.store.updateAgentTask('bg-w2', { status: 'running' });
  activeWorkers.set('bg-w1', { sessionId: session.id, turnId: 'turn-bg-stop' });
  activeWorkers.set('bg-w2', { sessionId: session.id, turnId: 'turn-bg-stop' });

  service.observeEvent('task_dispatched', { sessionId: session.id, turnId: 'turn-bg-stop', task: { id: 'bg-w1' } });
  service.observeEvent('task_dispatched', { sessionId: session.id, turnId: 'turn-bg-stop', task: { id: 'bg-w2' } });
  service.observeEvent('turn_completed', {
    sessionId: session.id, turnId: 'turn-bg-stop', finishReason: 'stop', awaitingWorkers: true,
  });

  // 同时准备增量审查计划，确认停止后绝不推进游标
  const bot = await service.createBot({
    name: '停止审查Bot', workspaceId: ctx.workspace.id, preferredHarnessId: 'codex', permissionCap: 'read_only',
  });
  const sched = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  ctx.store.run('UPDATE bot_schedules SET last_successful_cursor=? WHERE id=?', sha0, sched.id);
  const schedSession = await service.openBotChat(bot.id);
  const schedRun = runFor({
    botId: bot.id, scheduleId: sched.id, workspaceId: ctx.workspace.id, sessionId: schedSession.id,
    trigger: 'scheduled', jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: sha1,
  });
  createRun(ctx.repository, schedRun, 'bg-stop-sched');
  ctx.repository.finishRun({ type: 'finishRun', runId: schedRun.id, status: 'running', turnId: 'turn-bg-sched' });
  ctx.store.createAgentTask({
    id: 'bg-ws', sessionId: schedSession.id, parentTurnId: 'turn-bg-sched',
    masterHarness: 'creaone-native', workerHarness: 'codex', role: 'rs', taskPrompt: 'ps', mode: 'read_only', modelId: 'm1',
  });
  ctx.store.updateAgentTask('bg-ws', { status: 'running' });
  activeWorkers.set('bg-ws', { sessionId: schedSession.id, turnId: 'turn-bg-sched' });

  // 模拟从会话界面点击停止：持久化停止意图，但仍有 2 个 Worker 未退出时不得提前释放
  service.requestBackgroundStop(session.id, false);
  service.requestBackgroundStop(schedSession.id, false);
  assert.ok(ctx.repository.run(run.id).stopRequestedAt, '必须同步持久化 stopRequestedAt');
  assert.equal(ctx.repository.run(run.id).status, 'running');
  assert.equal(ctx.repository.taskDetail(task.id).activeRunId, run.id);

  // 第 1 个 Worker 退出（还有第 2 个活跃 Worker）→ Run 仍保持 running
  ctx.store.updateAgentTask('bg-w1', { status: 'cancelled' });
  activeWorkers.delete('bg-w1');
  service.observeEvent('task_completed', {
    sessionId: session.id, turnId: 'turn-bg-stop', task: { id: 'bg-w1', status: 'cancelled' },
  }, { authoritative: true, taskResult: undefined });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(ctx.repository.run(run.id).status, 'running', '尚有未退出 Worker 时不得提前收尾');

  // 第 2 个 Worker 退出（模拟 Orchestrator 先发 task_completed 再删 active 集合的微任务窗口）
  ctx.store.updateAgentTask('bg-w2', { status: 'cancelled' });
  service.observeEvent('task_completed', {
    sessionId: session.id, turnId: 'turn-bg-stop', task: { id: 'bg-w2', status: 'cancelled' },
  }, { authoritative: true, taskResult: undefined });
  activeWorkers.delete('bg-w2');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(ctx.repository.run(run.id).status, 'cancelled');
  assert.equal(ctx.repository.taskDetail(task.id).status, 'cancelled');
  assert.equal(ctx.repository.taskDetail(task.id).activeRunId, null);

  // 增量审查 Worker 退出 → Run 为 cancelled 且游标保持 sha0 不推进
  ctx.store.updateAgentTask('bg-ws', { status: 'cancelled' });
  activeWorkers.delete('bg-ws');
  service.observeEvent('task_completed', {
    sessionId: schedSession.id, turnId: 'turn-bg-sched', task: { id: 'bg-ws', status: 'cancelled' },
  }, { authoritative: true, taskResult: undefined });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(ctx.repository.run(schedRun.id).status, 'cancelled');
  assert.equal(ctx.repository.schedule(sched.id).lastSuccessfulCursor, sha0, '停止取消的增量审查绝不能推进游标');
});

test('回归 16（P1）：登记停止意图后进程重启，reconcileAfterRestart 遵循停止意图置 cancelled 并释放任务卡', t => {
  const { store, repository, workspace } = setup(t);
  const session = store.createSession({
    workspaceId: workspace.id, title: '停止意图重启恢复', harnessId: 'creaone-native', permissionMode: 'standard',
  });
  const task = repository.createProjectTask(crypto.randomUUID(), {
    workspaceId: workspace.id, title: '已点停止后重启',
  });
  const run = createRun(repository, runFor({ taskId: task.id, workspaceId: workspace.id, sessionId: session.id }), 'stop-restart-1');
  repository.finishRun({ type: 'finishRun', runId: run.id, status: 'running', turnId: 'turn-stop-restart' });
  store.append(session.id, 'system', 'turn_completed', {
    sessionId: session.id, turnId: 'turn-stop-restart', finishReason: 'stop', awaitingWorkers: true,
  });
  store.createAgentTask({
    id: 'stop-restart-w1', sessionId: session.id, parentTurnId: 'turn-stop-restart',
    masterHarness: 'creaone-native', workerHarness: 'codex', role: 'r', taskPrompt: 'p', mode: 'read_only', modelId: 'm1',
  });
  store.updateAgentTask('stop-restart-w1', { status: 'running' });

  const marked = repository.markSessionStopRequested(session.id, '用户从会话界面停止了后台执行');
  assert.equal(marked.length, 1);
  assert.ok(marked[0].stopRequestedAt);

  repository.reconcileAfterRestart();
  assert.equal(repository.run(run.id).status, 'cancelled', '重启恢复必须遵循停止意图置 cancelled');
  assert.equal(repository.taskDetail(task.id).status, 'cancelled');
  assert.equal(repository.taskDetail(task.id).activeRunId, null);
});

test('回归 17（P1）：主轮与后台 Worker 同时停止且主轮先退出时，Worker 未退出前不提前取消且不清理 Worktree', async t => {
  const { execFileSync } = await import('node:child_process');
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-wt-repo-17-')));
  t.after(() => rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: repoDir });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString('utf8').trim();
  const repoWs = ctx.store.createWorkspace({ name: 'wt-repo-17', kind: 'coding', rootPath: repoDir });

  const activeWorkers = new Map();
  let activeTurn = 'turn-joint-stop';
  const service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => Boolean(activeTurn),
      activeTurnId: () => activeTurn,
      hasBackgroundTasks: (sessionId, turnId) => [...activeWorkers.values()].some(
        item => item.sessionId === sessionId && (!turnId || item.turnId === turnId),
      ),
      abort: async () => {},
      start: () => ({ turnId: 'unused', ready: Promise.resolve() }),
    },
    queues: {
      get: () => ({ items: [], revision: 0, paused: null }),
      add: () => ({ items: [], revision: 1, paused: null }),
    },
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => false,
    signal: controller.signal,
  });

  const session = ctx.store.createSession({
    workspaceId: repoWs.id, title: '主轮与Worker同时停止', harnessId: 'creaone-native', permissionMode: 'standard',
  });
  const worktrees = new GitWorktrees(ctx.workspace.rootPath);
  const wt = await worktrees.createDetachedWorktree(repoDir, session.id, 'wt-stop-1', headSha);
  assert.equal(existsSync(wt.worktreePath), true);

  const task = await service.createTask({ workspaceId: repoWs.id, title: '同时停止保护Worktree' });
  const run = runFor({ taskId: task.id, workspaceId: repoWs.id, sessionId: session.id });
  run.worktreeId = 'wt-stop-1';
  run.worktreePath = wt.worktreePath;
  run.worktreeEphemeral = true;
  createRun(ctx.repository, run, 'joint-stop-1');
  ctx.repository.finishRun({ type: 'finishRun', runId: run.id, status: 'running', turnId: 'turn-joint-stop' });

  ctx.store.createAgentTask({
    id: 'joint-w1', sessionId: session.id, parentTurnId: 'turn-joint-stop',
    masterHarness: 'creaone-native', workerHarness: 'codex', role: 'w1', taskPrompt: 'p1', mode: 'read_only', modelId: 'm1',
  });
  ctx.store.updateAgentTask('joint-w1', { status: 'running' });
  activeWorkers.set('joint-w1', { sessionId: session.id, turnId: 'turn-joint-stop' });
  service.observeEvent('task_dispatched', { sessionId: session.id, turnId: 'turn-joint-stop', task: { id: 'joint-w1' } });

  // 同时停止：先请求停止，主轮先发 aborted，但 Worker 尚未退出
  service.requestBackgroundStop(session.id, true);
  activeTurn = undefined;
  service.observeEvent('turn_completed', { sessionId: session.id, turnId: 'turn-joint-stop', finishReason: 'aborted' });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.ok(ctx.repository.run(run.id).stopRequestedAt, '必须持久化 stopRequestedAt');
  assert.equal(ctx.repository.run(run.id).status, 'running', 'Worker 未退出前绝不能提前标记 cancelled');
  assert.equal(ctx.repository.taskDetail(task.id).activeRunId, run.id, 'Worker 未退出前绝不能释放任务卡');
  assert.equal(existsSync(wt.worktreePath), true, 'Worker 未退出前绝不能清理仍在使用的 Worktree');

  // Worker 退出后才统一收尾为 cancelled 并清理 Worktree
  ctx.store.updateAgentTask('joint-w1', { status: 'cancelled' });
  activeWorkers.delete('joint-w1');
  service.observeEvent('task_completed', {
    sessionId: session.id, turnId: 'turn-joint-stop', task: { id: 'joint-w1', status: 'cancelled' },
  }, { authoritative: true, taskResult: undefined });
  for (let i = 0; i < 100 && existsSync(wt.worktreePath); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(ctx.repository.run(run.id).status, 'cancelled');
  assert.equal(ctx.repository.taskDetail(task.id).status, 'cancelled');
  assert.equal(ctx.repository.taskDetail(task.id).activeRunId, null);
  assert.equal(existsSync(wt.worktreePath), false, '全部退出后应清理临时 Worktree');
});

test('回归 18（P1）：失败路径（turn_error）在后台 Worker 未退出前同样等待，全部退出后再释放 Run 与 Worktree', async t => {
  const { execFileSync } = await import('node:child_process');
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-wt-repo-18-')));
  t.after(() => rmSync(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: repoDir });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir }).toString('utf8').trim();
  const repoWs = ctx.store.createWorkspace({ name: 'wt-repo-18', kind: 'coding', rootPath: repoDir });

  const activeWorkers = new Map();
  let activeTurn = 'turn-err-wait';
  const service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => Boolean(activeTurn),
      activeTurnId: () => activeTurn,
      hasBackgroundTasks: (sessionId, turnId) => [...activeWorkers.values()].some(
        item => item.sessionId === sessionId && (!turnId || item.turnId === turnId),
      ),
      abort: async () => {},
      start: () => ({ turnId: 'unused', ready: Promise.resolve() }),
    },
    queues: {
      get: () => ({ items: [], revision: 0, paused: null }),
      add: () => ({ items: [], revision: 1, paused: null }),
    },
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => false,
    signal: controller.signal,
  });

  const session = ctx.store.createSession({
    workspaceId: repoWs.id, title: '失败等待Worker', harnessId: 'creaone-native', permissionMode: 'standard',
  });
  const worktrees = new GitWorktrees(ctx.workspace.rootPath);
  const wt = await worktrees.createDetachedWorktree(repoDir, session.id, 'wt-err-1', headSha);

  const task = await service.createTask({ workspaceId: repoWs.id, title: '失败路径门槛' });
  const run = runFor({ taskId: task.id, workspaceId: repoWs.id, sessionId: session.id });
  run.worktreeId = 'wt-err-1';
  run.worktreePath = wt.worktreePath;
  run.worktreeEphemeral = true;
  createRun(ctx.repository, run, 'err-wait-1');
  ctx.repository.finishRun({ type: 'finishRun', runId: run.id, status: 'running', turnId: 'turn-err-wait' });

  ctx.store.createAgentTask({
    id: 'err-w1', sessionId: session.id, parentTurnId: 'turn-err-wait',
    masterHarness: 'creaone-native', workerHarness: 'codex', role: 'w1', taskPrompt: 'p1', mode: 'read_only', modelId: 'm1',
  });
  ctx.store.updateAgentTask('err-w1', { status: 'running' });
  activeWorkers.set('err-w1', { sessionId: session.id, turnId: 'turn-err-wait' });
  service.observeEvent('task_dispatched', { sessionId: session.id, turnId: 'turn-err-wait', task: { id: 'err-w1' } });

  // 主轮先发生不可恢复错误退出，但 Worker 尚未退出
  activeTurn = undefined;
  service.observeEvent('turn_error', {
    sessionId: session.id, turnId: 'turn-err-wait', recoverable: false, message: '主模型断流失败',
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(ctx.repository.run(run.id).status, 'running', 'Worker 未退出前失败路径绝不能提前收尾');
  assert.equal(ctx.repository.taskDetail(task.id).activeRunId, run.id);
  assert.equal(existsSync(wt.worktreePath), true, 'Worker 未退出前绝不能清理 Worktree');

  // Worker 退出后立即落盘 failed 并清理 Worktree
  ctx.store.updateAgentTask('err-w1', { status: 'completed' });
  activeWorkers.delete('err-w1');
  service.observeEvent('task_completed', {
    sessionId: session.id, turnId: 'turn-err-wait', task: { id: 'err-w1', status: 'completed' },
  });
  for (let i = 0; i < 100 && existsSync(wt.worktreePath); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(ctx.repository.run(run.id).status, 'failed');
  assert.match(ctx.repository.run(run.id).reason ?? '', /主模型断流失败/);
  assert.equal(ctx.repository.taskDetail(task.id).status, 'failed');
  assert.equal(ctx.repository.taskDetail(task.id).activeRunId, null);
  assert.equal(existsSync(wt.worktreePath), false);
});

test('回归 19（P1）：模拟 Orchestrator 先发 task_completed 再微任务移出 active，succeeded 与 failed 均不卡死', async t => {
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const activeWorkers = new Map();
  const service = new ProjectControlService({
    home: ctx.workspace.rootPath,
    store: ctx.store,
    agent: {
      isActive: () => false,
      activeTurnId: () => undefined,
      hasBackgroundTasks: (sessionId, turnId) => [...activeWorkers.values()].some(
        item => item.sessionId === sessionId && (!turnId || item.turnId === turnId),
      ),
      abort: async () => {},
      start: () => ({ turnId: 'unused', ready: Promise.resolve() }),
    },
    queues: {
      get: () => ({ items: [], revision: 0, paused: null }),
      add: () => ({ items: [], revision: 1, paused: null }),
    },
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => false,
    signal: controller.signal,
  });

  const session = ctx.store.createSession({
    workspaceId: ctx.workspace.id, title: '微任务时序收尾', harnessId: 'creaone-native', permissionMode: 'standard',
  });

  // 任务 A：succeeded 微任务窗口
  const taskOk = await service.createTask({ workspaceId: ctx.workspace.id, title: '成功不卡死' });
  const runOk = runFor({ taskId: taskOk.id, workspaceId: ctx.workspace.id, sessionId: session.id });
  createRun(ctx.repository, runOk, 'micro-ok');
  ctx.repository.finishRun({ type: 'finishRun', runId: runOk.id, status: 'running', turnId: 'turn-micro-ok' });
  ctx.store.createAgentTask({
    id: 'micro-w-ok', sessionId: session.id, parentTurnId: 'turn-micro-ok',
    masterHarness: 'creaone-native', workerHarness: 'codex', role: 'w', taskPrompt: 'p', mode: 'read_only', modelId: 'm1',
  });
  ctx.store.updateAgentTask('micro-w-ok', { status: 'running' });
  activeWorkers.set('micro-w-ok', { sessionId: session.id, turnId: 'turn-micro-ok' });
  service.observeEvent('task_dispatched', { sessionId: session.id, turnId: 'turn-micro-ok', task: { id: 'micro-w-ok' } });
  service.observeEvent('turn_completed', {
    sessionId: session.id, turnId: 'turn-micro-ok', finishReason: 'stop', awaitingWorkers: true,
  });
  ctx.store.updateAgentTask('micro-w-ok', { status: 'completed' });
  // 先发 task_completed，后从 activeWorkers 移除
  service.observeEvent('task_completed', {
    sessionId: session.id, turnId: 'turn-micro-ok', task: { id: 'micro-w-ok', status: 'completed' },
  });
  activeWorkers.delete('micro-w-ok');

  // 任务 B：failed 微任务窗口
  const taskFail = await service.createTask({ workspaceId: ctx.workspace.id, title: '失败不卡死' });
  const runFail = runFor({ taskId: taskFail.id, workspaceId: ctx.workspace.id, sessionId: session.id });
  createRun(ctx.repository, runFail, 'micro-fail');
  ctx.repository.finishRun({ type: 'finishRun', runId: runFail.id, status: 'running', turnId: 'turn-micro-fail' });
  ctx.store.createAgentTask({
    id: 'micro-w-fail', sessionId: session.id, parentTurnId: 'turn-micro-fail',
    masterHarness: 'creaone-native', workerHarness: 'codex', role: 'w', taskPrompt: 'p', mode: 'read_only', modelId: 'm1',
  });
  ctx.store.updateAgentTask('micro-w-fail', { status: 'running' });
  activeWorkers.set('micro-w-fail', { sessionId: session.id, turnId: 'turn-micro-fail' });
  service.observeEvent('task_dispatched', { sessionId: session.id, turnId: 'turn-micro-fail', task: { id: 'micro-w-fail' } });
  service.observeEvent('turn_completed', {
    sessionId: session.id, turnId: 'turn-micro-fail', finishReason: 'stop', awaitingWorkers: true,
  });
  ctx.store.updateAgentTask('micro-w-fail', { status: 'failed' });
  // 先发 task_completed，后从 activeWorkers 移除
  service.observeEvent('task_completed', {
    sessionId: session.id, turnId: 'turn-micro-fail', task: { id: 'micro-w-fail', status: 'failed', errorMessage: '断言失败' },
  });
  activeWorkers.delete('micro-w-fail');

  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(ctx.repository.run(runOk.id).status, 'succeeded');
  assert.equal(ctx.repository.taskDetail(taskOk.id).status, 'pending_acceptance');
  assert.equal(ctx.repository.run(runFail.id).status, 'failed');
  assert.equal(ctx.repository.taskDetail(taskFail.id).status, 'failed');
});
