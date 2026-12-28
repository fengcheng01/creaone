import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';
import { ProjectControlRepository } from '../src/storage/project-control-repository.ts';
import { ProjectControlService } from '../src/runtime/project-control.ts';
import { buildBotIdentityContext, buildMemoryContext } from '../src/runtime/memory-context.ts';
import { nextScheduleDue } from '../src/shared/project-control.ts';
import { handleProjectControlRoutes } from '../src/runtime/routes/project-control-routes.ts';
import { NativeAdapter } from '../src/runtime/harnesses/native-adapter.ts';
import { CodexAdapter } from '../src/runtime/harnesses/codex-adapter.ts';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { PiAdapter } from '../src/runtime/harnesses/pi-adapter.ts';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { Readable } from 'node:stream';

function setup(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-project-control-')));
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
  scheduleTargetRef = null, scheduleCursorGeneration = 0,
  idempotencyKey = 'request:' + Math.random() }) {
  const timestamp = new Date().toISOString();
  return {
    id: crypto.randomUUID(), taskId, botId, scheduleId, scheduledFor: null, trigger, jobKind,
    idempotencyKey, assignmentRevision: 1, configSnapshot: {}, workspaceId, sessionId, turnId: null,
    workflowRunId: null, dagRunId: null, worktreeId: null, worktreePath: null, worktreeEphemeral: false,
    baseSha: null, targetSha, updatesScheduleCursor, scheduleTargetRef, scheduleCursorGeneration,
    status: 'pending', reason: null, evidenceRefs: [],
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
    home: opts.home ?? ctx.workspace.rootPath,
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
    writer: opts.writer,
    broadcast: opts.broadcast,
  });
  return {
    ...ctx, service, startedTurns,
    setActive: value => { active = value; },
    setAbortOk: value => { abortOk = value; },
  };
}

test('Bot 会话绑定失败时原子回滚，不能留下无权限上限的普通会话', async t => {
  const { store, service, workspace } = makeService(t);
  const bot = await service.createBot({ name: '只读', workspaceId: workspace.id, permissionCap: 'read_only' });
  const before = store.sessions(workspace.id);
  store.run(`CREATE TEMP TRIGGER reject_binding BEFORE INSERT ON bot_sessions
    BEGIN SELECT RAISE(ABORT, '模拟绑定失败'); END`);
  await assert.rejects(service.openBotChat(bot.id), /模拟绑定失败/);
  await assert.rejects(service.newBotChat(bot.id), /模拟绑定失败/);
  assert.deepEqual(store.sessions(workspace.id), before);
  store.run('DROP TRIGGER reject_binding');
  const home = await service.openBotChat(bot.id);
  assert.equal(home.botId, bot.id);
  assert.equal(store.sessions(workspace.id).length, before.length + 1);
});

test('Bot 并发打开共用固定主对话，独立空对话和运行会话在重读后仍精确绑定', async t => {
  const { service, store, workspace, repository } = makeService(t);
  const plain = store.createSession({ workspaceId: workspace.id });
  const bot = await service.createBot({ name: '守护', workspaceId: workspace.id, permissionCap: 'read_only' });
  const [home, concurrent] = await Promise.all([service.openBotChat(bot.id), service.openBotChat(bot.id)]);
  assert.equal(home.id, concurrent.id);
  const first = await service.newBotChat(bot.id, home.title);
  const second = await service.newBotChat(bot.id);
  const run = store.createSession({ workspaceId: workspace.id });
  repository.bindBotSession({ botId: bot.id, sessionId: run.id, workspaceId: workspace.id,
    kind: 'run', profileRevision: bot.revision, createdAt: run.updatedAt });
  assert.equal((await service.openBotChat(bot.id)).id, home.id);
  const other = await service.createBot({ name: '另一个 Bot', workspaceId: workspace.id });
  assert.throws(() => repository.bindBotSession({ ...repository.botSession(bot.id, 'home'), botId: other.id }),
    /不能更改既有会话/);
  assert.throws(() => repository.bindBotSession({ ...repository.botSession(bot.id, 'home'), sessionId: plain.id }),
    /已有主对话/);
  const sessions = store.sessions(workspace.id);
  assert.equal(sessions.length, 5);
  assert.ok(!sessions.find(session => session.id === plain.id).botId);
  for (const [session, kind] of [[home, 'home'], [first, 'extra'], [second, 'extra'], [store.session(run.id), 'run']]) {
    assert.equal(session.botSessionKind, kind);
    assert.equal(session.botId, bot.id);
    assert.equal(session.botName, bot.name);
    assert.equal(session.botPermissionCap, 'read_only');
    assert.deepEqual(sessions.find(item => item.id === session.id), session);
  }
});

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

test('正向只读能力白名单：仅通过真实只读验证的引擎声明 enforcedReadOnly，只读 Bot 派单禁止未验证引擎', t => {
  const { store, workspace } = setup(t);
  const nativeCap = new NativeAdapter({ loop: {}, store }).capabilities.enforcedReadOnly;
  const codexCap = new CodexAdapter().capabilities.enforcedReadOnly;
  const claudeCap = new ClaudeCodeAdapter().capabilities.enforcedReadOnly;
  const piCap = new PiAdapter().capabilities.enforcedReadOnly;
  assert.equal(nativeCap, true);
  assert.equal(codexCap, true);
  assert.equal(claudeCap, true);
  assert.notEqual(piCap, true);

  const engine = new OrchestratorEngine({
    home: workspace.rootPath,
    store,
    registry: fakeRegistry(),
    isMasterActive: () => true,
  });
  assert.throws(() => engine.dispatchTask({
    sessionId: 's', turnId: 't', masterHarness: 'codex', depth: 0, permissionCap: 'read_only',
  }, { workerHarness: 'pi', role: 'r', taskPrompt: 'p', mode: 'workspace_write' }), /五维只读保护验证/);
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
  assert.match(runs[0].reason ?? '', /无法解析目标引用/);
  assert.equal(updated.lastSuccessfulCursor ?? null, null, '目标引用无法解析时绝不能推进游标');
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
    orchestrator: {},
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
  const waitRunSucceeded = async runId => {
    for (let attempt = 0; attempt < 500 && repository.run(runId).status !== 'succeeded'; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(repository.run(runId).status, 'succeeded', `Run ${runId} 应在超时前完成`);
  };
  store.run('UPDATE bot_schedules SET last_successful_cursor=? WHERE id=?', sha0, sched.id);
  service.observeEvent('turn_completed', { sessionId: session.id, turnId: 'turn-sha2', finishReason: 'stop' });
  await waitRunSucceeded(activeRun.id);
  assert.equal(repository.schedule(sched.id).lastSuccessfulCursor, sha2, '新提交完成应推进游标至 sha2');

  const olderRun = runFor({
    botId: bot.id, scheduleId: sched.id, workspaceId: workspace.id, sessionId: session.id,
    trigger: 'scheduled', jobKind: 'incremental_review', updatesScheduleCursor: true, targetSha: sha1,
  });
  olderRun.scheduledFor = '2026-12-22T01:00:00.000Z';
  createRun(repository, olderRun, 'sched-late-sha1');
  repository.finishRun({ type: 'finishRun', runId: olderRun.id, status: 'running', turnId: 'turn-sha1' });
  service.observeEvent('turn_completed', { sessionId: session.id, turnId: 'turn-sha1', finishReason: 'stop' });
  await waitRunSucceeded(olderRun.id);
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
  const repoDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-wt-repo-17-')));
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
  for (let i = 0; i < 200 && (
    existsSync(wt.worktreePath) ||
    ctx.repository.run(run.id).worktreePath !== null
  ); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(ctx.repository.run(run.id).status, 'cancelled');
  assert.equal(ctx.repository.taskDetail(task.id).status, 'cancelled');
  assert.equal(ctx.repository.taskDetail(task.id).activeRunId, null);
  assert.equal(existsSync(wt.worktreePath), false, '全部退出后应清理临时 Worktree');
  assert.equal(ctx.repository.run(run.id).worktreePath, null, 'Git 清理未完成前不能释放 Worktree 记录');
});

test('回归 18（P1）：失败路径（turn_error）在后台 Worker 未退出前同样等待，全部退出后再释放 Run 与 Worktree', async t => {
  const { execFileSync } = await import('node:child_process');
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');
  const ctx = setup(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const repoDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-wt-repo-18-')));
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
  for (let i = 0; i < 200 && (
    existsSync(wt.worktreePath) ||
    ctx.repository.run(run.id).worktreePath !== null
  ); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(ctx.repository.run(run.id).status, 'failed');
  assert.match(ctx.repository.run(run.id).reason ?? '', /主模型断流失败/);
  assert.equal(ctx.repository.taskDetail(task.id).status, 'failed');
  assert.equal(ctx.repository.taskDetail(task.id).activeRunId, null);
  assert.equal(existsSync(wt.worktreePath), false);
  assert.equal(ctx.repository.run(run.id).worktreePath, null, 'Git 清理未完成前不能释放 Worktree 记录');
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

test('内置引擎使用冻结工作树 cwd，replyTo 结构化持久化且引用模板不污染用户正文', { timeout: 20_000 }, async t => {
  const { MockLanguageModelV3, simulateReadableStream } = await import('ai/test');
  const { AgentLoop } = await import('../src/runtime/agent-loop.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { resolveDefaultMaxOutputTokens } = await import('../src/runtime/models.ts');
  const { store, workspace } = setup(t);
  const worktree = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-frozen-wt-')));
  t.after(() => rmSync(worktree, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  writeFileSync(join(worktree, 'only-in-worktree.txt'), 'frozen-version-content');
  store.togglePlugin('coding-essentials', true);
  const usage = { inputTokens: { total: 10 }, outputTokens: { total: 5 } };
  const toolResponse = () => ({ stream: simulateReadableStream({ chunks: [
    { type: 'tool-call', toolCallId: 'call-read', toolName: 'read_file',
      input: JSON.stringify({ path: 'only-in-worktree.txt', startLine: 1, endLine: 5 }) },
    { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
  ] }) });
  const textResponse = () => ({ stream: simulateReadableStream({ chunks: [
    { type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: '完成' }, { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: { unified: 'stop' }, usage },
  ] }) });
  const model = new MockLanguageModelV3({ doStream: [toolResponse(), textResponse(), textResponse()] });
  const events = [];
  const agent = new AgentLoop(store, new Snapshots(store, workspace.rootPath), {
    select: () => ({ id: model.modelId, provider: { apiType: 'openai-compatible' } }),
    contextWindow: () => 128_000,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    utility: selection => selection,
    connect: () => model,
  }, (type, data) => events.push({ type, data }));
  t.after(async () => { await agent.close(); });
  const session = store.createSession({ workspaceId: workspace.id, permissionMode: 'standard', scene: 'coding' });
  const waitTurn = async (before) => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const ended = events.slice(before).find(event => event.type === 'turn_completed' || event.type === 'turn_error');
      if (ended) {
        assert.equal(ended.type, 'turn_completed', JSON.stringify(ended.data));
        return events.slice(before);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('轮次未结束');
  };

  const firstStart = events.length;
  agent.start(session.id, { content: '读一下冻结版本' }, { cwd: worktree });
  const first = await waitTurn(firstStart);
  const toolResult = first.find(event => event.type === 'tool_result' && event.data.callId === 'call-read');
  assert.equal(toolResult?.data.ok, true, JSON.stringify(toolResult?.data));
  assert.match(JSON.stringify(toolResult?.data.output), /frozen-version-content/u,
    '内置引擎必须从传入的隔离工作树读取，而不是原工作区');

  const replyTo = { messageId: 'msg-1', role: 'assistant', excerpt: '旧结论', createdAt: new Date().toISOString() };
  const secondStart = events.length;
  agent.start(session.id, { content: '继续审查' }, { replyTo, replyContext: '以下是引用上下文：\n<quoted-message>旧结论</quoted-message>\n\n' });
  const second = await waitTurn(secondStart);
  assert.ok(second.length > 0, '第二轮应有事件');
  const userMessage = store.events(session.id).filter(event => event.type === 'user_message').at(-1);
  assert.equal(userMessage?.payload.content, '继续审查', '数据库与界面中的用户正文必须保持纯净');
  assert.equal(userMessage?.payload.replyTo?.messageId, 'msg-1');
  assert.doesNotMatch(String(userMessage?.payload.content), /<quoted-message>/u);
  const lastPrompt = JSON.stringify(model.doStreamCalls.at(-1).prompt);
  assert.match(lastPrompt, /<quoted-message>旧结论<\/quoted-message>/u, '发给模型的输入必须包含引用上下文');
  assert.match(lastPrompt, /继续审查/u);
});

test('createExecution 与计划推进同事务：修订冲突整笔回滚，游标保持 NULL 而非空串', t => {
  const { repository, workspace } = setup(t);
  const bot = repository.createBot(crypto.randomUUID(), {
    name: '原子计划', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    collaborationMode: 'single', allowedHarnesses: ['creaone-native'],
  });
  const schedule = repository.createSchedule(crypto.randomUUID(), bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  assert.equal(schedule.lastSuccessfulCursor, null);
  const run = runFor({
    botId: bot.id, scheduleId: schedule.id, workspaceId: workspace.id,
    jobKind: 'incremental_review', updatesScheduleCursor: true,
  });
  assert.throws(() => repository.createExecution({
    type: 'createExecution', run, outboxRequestId: 'atomic-conflict', payload: { prompt: '审查' },
    advanceSchedule: {
      scheduleId: schedule.id, expectedRevision: schedule.revision + 1,
      cursor: null, nextDueAt: '2030-01-01T00:00:00.000Z',
    },
  }), /定时计划已变化/);
  assert.equal(repository.runs({ scheduleId: schedule.id }).items.length, 0, '冲突必须整笔回滚，不残留 Run');
  assert.equal(repository.outboxByRequest('atomic-conflict'), undefined, '冲突必须整笔回滚，不残留 Outbox');
  assert.equal(repository.schedule(schedule.id).nextDueAt, schedule.nextDueAt);
  assert.equal(repository.schedule(schedule.id).lastSuccessfulCursor, null, '未建立游标必须保持 SQL NULL');

  const committed = repository.createExecution({
    type: 'createExecution', run, outboxRequestId: 'atomic-ok', payload: { prompt: '审查' },
    advanceSchedule: {
      scheduleId: schedule.id, expectedRevision: schedule.revision,
      cursor: null, nextDueAt: '2030-01-01T00:00:00.000Z',
    },
  });
  assert.ok(committed.id);
  assert.equal(repository.schedule(schedule.id).lastSuccessfulCursor, null);
  assert.equal(repository.schedule(schedule.id).nextDueAt, '2030-01-01T00:00:00.000Z');
});

test('runScheduleNow 对非 HEAD 分支做隔离审查：创建 detached worktree、注入 base..target 摘要且不推进游标', async t => {
  const { store, repository, workspace } = setup(t);
  const appHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-app-home-')));
  t.after(() => rmSync(appHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const repo = realpathSync.native(workspace.rootPath);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const startedTurns = [];
  const service = new ProjectControlService({
    home: appHome,
    store,
    agent: {
      isActive: () => false,
      hasBackgroundTasks: () => false,
      abort: async () => {},
      start: (sessionId, message) => {
        const turnId = 'turn-' + (startedTurns.length + 1);
        startedTurns.push({ sessionId, message, turnId });
        return { turnId, ready: Promise.resolve() };
      },
    },
    queues: { get: () => ({ items: [], revision: 1, paused: null }), add: () => ({ revision: 2, paused: null }) },
    registry: fakeRegistry(),
    publish: () => {},
    isBusy: () => false,
    signal: controller.signal,
  });
  const gitSync = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  gitSync(['init', '-b', 'main']);
  gitSync(['config', 'user.email', 'test@example.com']);
  gitSync(['config', 'user.name', 'Test']);
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  gitSync(['add', 'a.txt']);
  gitSync(['commit', '-m', 'base commit']);
  const baseSha = gitSync(['rev-parse', 'HEAD']);
  gitSync(['checkout', '-b', 'feature']);
  writeFileSync(join(repo, 'b.txt'), 'feature change\n');
  gitSync(['add', 'b.txt']);
  gitSync(['commit', '-m', 'feature change']);
  const featureSha = gitSync(['rev-parse', 'HEAD']);
  gitSync(['checkout', 'main']);

  const bot = await service.createBot({
    name: '分支审查', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '请审查这段变更', targetRef: 'feature',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  repository.advanceSchedule(schedule.id, schedule.revision, baseSha, '2030-01-01T00:00:00.000Z');
  const run = await service.runScheduleNow(schedule.id);
  assert.equal(run.trigger, 'scheduled');
  assert.equal(run.configSnapshot.manual, true);
  assert.equal(run.updatesScheduleCursor, false);
  assert.equal(run.baseSha, baseSha);
  assert.equal(run.targetSha, featureSha);
  assert.ok(run.worktreePath && existsSync(run.worktreePath), '非 HEAD 目标必须创建隔离工作树');
  assert.equal(gitSync(['-C', run.worktreePath, 'rev-parse', 'HEAD']), featureSha);
  assert.equal(repository.schedule(schedule.id).lastSuccessfulCursor, baseSha, '手动运行不得推进计划游标');
  assert.equal(startedTurns.length, 1);
  const prompt = startedTurns[0].message.content;
  assert.match(prompt, /手动立即运行/u);
  assert.match(prompt, new RegExp(baseSha, 'u'));
  assert.match(prompt, new RegExp(featureSha, 'u'));
  assert.match(prompt, /feature change/u, '必须注入提交摘要');
  assert.match(prompt, /b\.txt/u, '必须注入 diff stat');
  assert.match(prompt, /全程只读/u);
});

test('Git 拉取失败与目标分支历史重写：明确跳过、不误报最新代码且不推进游标', async t => {
  const { service, repository, store, workspace } = makeService(t);
  const repo = workspace.rootPath;
  const gitSync = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  gitSync(['init', '-b', 'main']);
  gitSync(['config', 'user.email', 'test@example.com']);
  gitSync(['config', 'user.name', 'Test']);
  gitSync(['commit', '--allow-empty', '-m', 'init']);
  const baseSha = gitSync(['rev-parse', 'HEAD']);
  const bot = await service.createBot({
    name: 'Git守门', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });

  // 1) fetchBeforeRun + 不可达远端：拉取失败必须跳过，游标保持原值。
  gitSync(['remote', 'add', 'origin', join(workspace.rootPath, 'missing-remote')]);
  const fetchSchedule = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查', targetRef: 'origin/main',
    fetchBeforeRun: true, timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  repository.advanceSchedule(fetchSchedule.id, fetchSchedule.revision, baseSha, '2026-12-23T00:00:00.000Z');
  store.run('UPDATE bot_schedules SET next_due_at=? WHERE id=?', '2026-12-23T00:00:00.000Z', fetchSchedule.id);
  await service.runDueSchedules();
  const fetchSkipped = repository.runs({ scheduleId: fetchSchedule.id }).items;
  assert.equal(fetchSkipped.length, 1);
  assert.equal(fetchSkipped[0].status, 'skipped');
  assert.match(fetchSkipped[0].reason ?? '', /Git 拉取失败/u);
  assert.equal(repository.schedule(fetchSchedule.id).lastSuccessfulCursor, baseSha);

  // 2) 历史重写：游标不在目标提交的祖先链上，必须跳过并保留游标等待用户重置。
  gitSync(['checkout', '--orphan', 'rewritten']);
  gitSync(['commit', '--allow-empty', '-m', 'rewritten history']);
  const rewrittenSha = gitSync(['rev-parse', 'HEAD']);
  gitSync(['checkout', 'main']);
  const rewriteSchedule = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  repository.advanceSchedule(rewriteSchedule.id, rewriteSchedule.revision, rewrittenSha, '2026-12-23T00:00:00.000Z');
  store.run('UPDATE bot_schedules SET next_due_at=? WHERE id=?', '2026-12-23T00:00:00.000Z', rewriteSchedule.id);
  await service.runDueSchedules();
  const rewriteSkipped = repository.runs({ scheduleId: rewriteSchedule.id }).items;
  assert.equal(rewriteSkipped.length, 1);
  assert.equal(rewriteSkipped[0].status, 'skipped');
  assert.match(rewriteSkipped[0].reason ?? '', /历史已被重写/u);
  assert.equal(repository.schedule(rewriteSchedule.id).lastSuccessfulCursor, rewrittenSha, '历史重写不得自动推进游标');
});

test('Bot purpose 注入身份上下文；Bot 会话继承默认模型/思考/技能，协同快照按 single 与授权池单调收紧', async t => {
  const { service, store, repository, workspace } = makeService(t);
  const bot = await service.createBot({
    name: '守护一号', purpose: '持续审查 main 分支并给出可核验证据', workspaceId: workspace.id,
    preferredHarnessId: 'creaone-native', allowedHarnesses: ['creaone-native'],
    permissionCap: 'read_only', collaborationMode: 'single', maxConcurrency: 2,
    modelId: 'm-bot', modelSource: 'native', reasoning: 'high', skillIds: ['skill-bot'],
  });
  const identity = buildBotIdentityContext(store, workspace.id, bot.id);
  assert.match(identity, /守护一号/u);
  assert.match(identity, /只读保护/u);
  assert.match(identity, /持续审查 main 分支/u);
  assert.ok(Buffer.byteLength(identity, 'utf8') <= 2048);

  const session = await service.openBotChat(bot.id);
  const captured = [];
  const fakeNative = {
    id: 'creaone-native',
    capabilities: { enforcedReadOnly: true, canBeMaster: true, canInjectMcp: true, supportsSteering: true },
    loop: { isActive: () => false, usage: undefined },
    select: (_providerId, modelId) => ({
      id: modelId || 'm-default',
    provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://localhost',
        reasoningModels: { 'm-bot': { levels: ['low', 'medium', 'high'] } } },
    }),
    contextWindow: () => 32000,
    run(request, _callbacks, options) {
      captured.push({ request, options });
      options?.onAccept?.({ turnId: request.turnId, content: request.input.content, attachedFiles: [], attachments: [] });
      return Promise.resolve();
    },
  };
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const router = new SessionRouter({
    store,
    native: fakeNative,
    registry: {
      has: id => id === 'creaone-native',
      get: () => fakeNative,
      cachedInfo: () => ({ id: 'creaone-native', available: true, capabilities: fakeNative.capabilities }),
      modelContextWindow: () => ({ modelId: 'm-bot', tokens: 32000 }),
    },
    checkpoints: { captureBefore: async () => undefined, captureAfter: async () => undefined, coversPath: () => false },
    snapshots: { trackCheckpoint: () => () => {}, settleCheckpoint: () => {}, watchExternal: () => ({ dispose() {} }) },
    gate: { pending: () => false, wait: async () => true },
    publish: () => {},
    orchestrator: {},
  });
  const expectedBot = { sessionId: session.id, botId: bot.id, permissionCap: 'read_only' };
  const extra = await service.newBotChat(bot.id);
  const input = { content: '开始审查', expectedBot };
  assert.throws(() => router.start(extra.id, input), /会话或权限已变化/);
  assert.throws(() => router.start(session.id, { ...input, expectedBot: { ...expectedBot, botId: 'other' } }),
    /会话或权限已变化/);
  repository.updateBot(bot.id, { permissionCap: 'standard' });
  assert.throws(() => router.start(session.id, input), /会话或权限已变化/);
  assert.throws(() => router.routeIdentity(session.id, input), /会话或权限已变化/);
  assert.equal(captured.length, 0);
  repository.updateBot(bot.id, { permissionCap: 'read_only' });
  const started = router.start(session.id, input);
  await started.ready;
  assert.equal(captured.length, 1);
  const { request, options } = captured[0];
  assert.equal(request.botId, bot.id);
  assert.equal(request.permissionCap, 'read_only');
  assert.equal(request.input.modelId, 'm-bot');
  assert.equal(request.input.reasoning, 'high');
  assert.ok(request.input.skillIds.includes('skill-bot'));
  assert.equal(options.orchestration.context.collaborationMode, 'single');
  assert.deepEqual(options.orchestration.context.allowedHarnesses, ['creaone-native']);
  assert.equal(options.orchestration.context.botId, bot.id);
  assert.equal(options.orchestration.context.workspaceRoot, workspace.rootPath);

  // 授权引擎池为空（显式 []）不是“无限制”：Bot 会话直接拒绝启动。
  const emptyBot = await service.createBot({
    name: '空池Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: [], permissionCap: 'standard',
  });
  const emptySession = await service.openBotChat(emptyBot.id);
  assert.throws(() => router.start(emptySession.id, { content: '禁止派单' }), /未授权任何引擎/);
  // 库表迁移语义：历史 'manual' 收敛为 'single'，空字符串游标清洗为 NULL。
  assert.equal(repository.bot(bot.id).collaborationMode, 'single');
});

test('OrchestratorEngine.dispatchTask 强制校验 Bot 授权引擎池：空数组表示一个都不允许', async t => {
  const { store, workspace } = setup(t);
  const session = store.createSession({ workspaceId: workspace.id, permissionMode: 'standard' });
  const workerCwds = [];
  const native = {
    id: 'creaone-native', capabilities: { enforcedReadOnly: true, canBeMaster: true },
    async run(request) { workerCwds.push(request.cwd); },
  };
  const engine = new OrchestratorEngine({
    home: workspace.rootPath,
    store,
    publish: () => {},
    registry: {
      has: id => id === 'creaone-native' || id === 'codex',
      get: id => id === 'creaone-native' ? native
        : { id, capabilities: { enforcedReadOnly: true } },
      cachedInfo: id => ({ id, available: true, capabilities: id === 'creaone-native'
        ? native.capabilities : { enforcedReadOnly: true } }),
    },
    isMasterActive: () => true,
  });
  t.after(() => engine.close().catch(() => {}));
  const base = { sessionId: session.id, turnId: 'turn-guard', masterHarness: 'creaone-native', depth: 0 };
  assert.throws(() => engine.dispatchTask({ ...base, permissionCap: 'read_only', allowedHarnesses: ['creaone-native'] },
    { workerHarness: 'codex', role: 'r', taskPrompt: 'p', mode: 'read_only' }), /授权协同池/u);
  assert.throws(() => engine.dispatchTask({ ...base, allowedHarnesses: [] },
    { workerHarness: 'creaone-native', role: 'r', taskPrompt: 'p', mode: 'read_only' }), /未授权任何引擎/u);
  // 冻结工作目录贯穿 Worker：传入隔离目录时以它为根，而不是原工作空间根。
  const frozen = join(workspace.rootPath, 'frozen-review');
  mkdirSync(frozen, { recursive: true });
  const task = engine.dispatchTask({ ...base, turnId: 'turn-frozen', permissionCap: 'read_only',
    allowedHarnesses: ['creaone-native'], workspaceRoot: frozen },
  { workerHarness: 'creaone-native', role: 'r', taskPrompt: 'p', mode: 'read_only' });
  assert.ok(task.id);
  for (let attempt = 0; attempt < 200 && workerCwds.length === 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(workerCwds[0], frozen, '冻结审查目录必须贯穿主 Agent 与所有 Worker');
});

test('maxConcurrency Bot 级限流原子预留额度：第 2 个 Run 保持 pending，第 1 个终态后自动唤醒', async t => {
  const { service, repository, workspace, startedTurns } = makeService(t);
  const bot = await service.createBot({
    name: '限流Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], maxConcurrency: 1,
  });
  const taskA = await service.createTask({ workspaceId: workspace.id, title: '任务A' });
  const assignedA = await service.assignTask(taskA.id, {
    requestId: 'limit-a', expectedRevision: taskA.revision, assigneeKind: 'bot', assigneeId: bot.id,
  });
  assert.equal(startedTurns.length, 1);
  const taskB = await service.createTask({ workspaceId: workspace.id, title: '任务B' });
  const assignedB = await service.assignTask(taskB.id, {
    requestId: 'limit-b', expectedRevision: taskB.revision, assigneeKind: 'bot', assigneeId: bot.id,
  });
  assert.equal(repository.run(assignedB.activeRunId).status, 'pending', '额度不足时保持 pending 而不是失败');
  assert.equal(repository.pendingOutbox().length, 1, 'Outbox 保持 pending 等待额度释放');
  assert.equal(startedTurns.length, 1);

  await service.reconcileTurn(startedTurns[0].turnId, 'succeeded');
  for (let attempt = 0; attempt < 200 && startedTurns.length < 2; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(startedTurns.length, 2, '第 1 个 Run 终态后必须自动唤醒第 2 个待投递执行');
  assert.equal(repository.run(assignedA.activeRunId).status, 'succeeded');
  assert.equal(repository.run(assignedB.activeRunId).status, 'running');
});

test('maxConcurrency=1 且有 3 个任务时依次运行：未领取的 pending 等待者不得互相占用额度卡死', async t => {
  const { service, repository, workspace, startedTurns } = makeService(t);
  const bot = await service.createBot({
    name: '三任务限流Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], maxConcurrency: 1,
  });
  const assigned = [];
  for (const title of ['任务A', '任务B', '任务C']) {
    const task = await service.createTask({ workspaceId: workspace.id, title });
    assigned.push(await service.assignTask(task.id, {
      requestId: `limit3-${title}`, expectedRevision: task.revision, assigneeKind: 'bot', assigneeId: bot.id,
    }));
  }
  assert.equal(startedTurns.length, 1, '仅任务 A 启动');
  assert.equal(repository.run(assigned[1].activeRunId).status, 'pending', '任务 B 等待额度');
  assert.equal(repository.run(assigned[2].activeRunId).status, 'pending', '任务 C 等待额度');
  assert.equal(repository.pendingOutbox().length, 2, 'B/C 的 Outbox 均保持 pending');

  await service.reconcileTurn(startedTurns[0].turnId, 'succeeded');
  for (let attempt = 0; attempt < 200 && startedTurns.length < 2; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(startedTurns.length, 2, 'A 终态后 B 必须被唤醒并启动，不能被 C 的 pending 卡住');
  assert.equal(repository.run(assigned[1].activeRunId).status, 'running');
  assert.equal(repository.run(assigned[2].activeRunId).status, 'pending', 'B 运行期间 C 继续等待');

  await service.reconcileTurn(startedTurns[1].turnId, 'succeeded');
  for (let attempt = 0; attempt < 200 && startedTurns.length < 3; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(startedTurns.length, 3, 'B 终态后 C 必须启动');
  assert.equal(repository.run(assigned[2].activeRunId).status, 'running');
  await service.reconcileTurn(startedTurns[2].turnId, 'succeeded');
  assert.equal(repository.run(assigned[2].activeRunId).status, 'succeeded');
  assert.equal(repository.pendingOutbox().length, 0);
});

test('requestBackgroundStop 与 reconcileTurn 的 markSessionStopRequested 统一经 DatabaseWriter 单通道写入', async t => {
  const ops = [];
  let repoRef;
  const writer = { run: async op => { ops.push(op); return repoRef.execute(op); } };
  const { service, repository, store, workspace } = makeService(t, { active: true, writer });
  repoRef = repository;
  const session = store.createSession({ workspaceId: workspace.id, permissionMode: 'standard' });
  const run = runFor({ workspaceId: workspace.id, sessionId: session.id });
  createRun(repository, run, 'writer-1');
  repository.finishRun({ type: 'finishRun', runId: run.id, status: 'running', turnId: 'turn-writer', sessionId: session.id });
  service.requestBackgroundStop(session.id, true, 'turn-writer');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(ops.some(op => op.type === 'markSessionStopRequested'), '停止意图必须经 DatabaseWriter 写入');
  await service.reconcileTurn('turn-writer', 'cancelled', '用户停止');
  const opsAfterFirst = ops.filter(op => op.type === 'markSessionStopRequested').length;
  const secondRun = runFor({ workspaceId: workspace.id, sessionId: session.id });
  createRun(repository, secondRun, 'writer-2');
  repository.finishRun({ type: 'finishRun', runId: secondRun.id, status: 'running', turnId: 'turn-writer-2', sessionId: session.id });
  await service.reconcileTurn('turn-writer-2', 'cancelled', '用户停止');
  assert.ok(ops.filter(op => op.type === 'markSessionStopRequested').length > opsAfterFirst,
    '主轮仍活跃时的取消也必须经 DatabaseWriter');
});

test('SSE project_control_updated 广播覆盖 Bot/计划/记忆/任务/Run 的创建、更新、归档与删除', async t => {
  const events = [];
  const { service, workspace, startedTurns } = makeService(t, { broadcast: payload => events.push(payload) });
  const pairs = () => events.map(event => `${event.entity}:${event.action}`);
  const bot = await service.createBot({
    name: '广播Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], maxConcurrency: 2,
  });
  await service.updateBot(bot.id, { purpose: '长期职责' });
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'weekly_report', enabled: false, prompt: '周报', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  await service.updateSchedule(schedule.id, { resetCursor: true }, bot.id);
  await service.deleteSchedule(schedule.id, bot.id);
  const memory = await service.createBotMemory(bot.id, {
    workspaceId: workspace.id, kind: 'rule', title: '规则', content: '内容',
  });
  await service.updateBotMemory(memory.id, { title: '规则2' }, bot.id);
  await service.deleteBotMemory(memory.id, bot.id);
  const task = await service.createTask({ workspaceId: workspace.id, title: '任务' });
  await service.updateTask(task.id, { description: '更新描述' }, task.revision);
  const fresh = await service.task(task.id);
  const assigned = await service.assignTask(task.id, {
    requestId: 'broadcast-1', expectedRevision: fresh.revision, assigneeKind: 'agent', assigneeId: 'creaone-native',
    harnessId: 'creaone-native',
  });
  assert.equal(startedTurns.length, 1);
  await service.reconcileTurn(startedTurns[0].turnId, 'succeeded');
  const afterRun = await service.task(task.id);
  await service.archiveTask(task.id, afterRun.revision);
  await service.archiveBot(bot.id);

  for (const expected of [
    'bot:created', 'bot:updated', 'bot:archived',
    'schedule:created', 'schedule:updated', 'schedule:deleted',
    'memory:created', 'memory:updated', 'memory:deleted',
    'task:created', 'task:updated', 'task:archived',
    'run:created', 'run:status_changed',
  ]) {
    assert.ok(pairs().includes(expected), `缺少 SSE 广播 ${expected}（实际：${pairs().join(', ')}）`);
  }
  assert.equal(assigned.id, task.id);
});

test('管理闭环：归档 Bot 活跃时 40901、成功后暂停定时；删除记忆/计划校验归属；execution-runs 按 sessionId 精确过滤', async t => {
  const { service, repository, store, workspace, startedTurns } = makeService(t);
  const bot = await service.createBot({
    name: '管理Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], maxConcurrency: 2,
  });
  const otherBot = await service.createBot({
    name: '另一个Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'],
  });
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'weekly_report', enabled: true, prompt: '周报', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  const memory = await service.createBotMemory(bot.id, {
    workspaceId: workspace.id, kind: 'rule', title: '规则', content: '内容',
  });
  const task = await service.createTask({ workspaceId: workspace.id, title: '活跃任务' });
  const assigned = await service.assignTask(task.id, {
    requestId: 'manage-1', expectedRevision: task.revision, assigneeKind: 'bot', assigneeId: bot.id,
  });
  const scheduleRun = await service.runScheduleNow(schedule.id);
  await assert.rejects(() => service.archiveBot(bot.id), /活跃执行/u);
  await assert.rejects(() => service.deleteSchedule(schedule.id, bot.id), /活跃执行/u);
  await service.reconcileTurn(startedTurns[0].turnId, 'succeeded');
  await service.reconcileTurn(startedTurns[1].turnId, 'succeeded');
  assert.ok(scheduleRun.id);

  const callRoute = async (urlPath, method, resource, id, action, nested, body, count = 1) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    let payload;
    const res = { statusCode: 200, setHeader() {}, writeHead(code) { this.statusCode = code; }, end(chunk) { if (chunk) payload = chunk; } };
    await handleProjectControlRoutes({
      req, res, url: new URL('http://localhost' + urlPath), method, resource, id, action, nested,
      operation: undefined, count, projectControl: service,
    });
    return payload ? JSON.parse(String(payload)).data : undefined;
  };
  const page = await callRoute(`/execution-runs?sessionId=${assigned.linkedSessionId}&limit=10`, 'GET', 'execution-runs', undefined, undefined, undefined, undefined);
  assert.ok(page.items.length >= 1);
  assert.ok(page.items.every(run => run.sessionId === assigned.linkedSessionId), '必须按 sessionId 精确过滤');
  await assert.rejects(() => service.deleteBotMemory(memory.id, otherBot.id), /不存在/u);
  await service.deleteBotMemory(memory.id, bot.id);
  await service.deleteSchedule(schedule.id, bot.id);
  const archivedTask = await callRoute(`/project-tasks/${task.id}/archive`, 'POST', 'project-tasks', task.id, 'archive',
    undefined, { expectedRevision: (await service.task(task.id)).revision }, 3);
  assert.ok(archivedTask.archivedAt);
  assert.equal((await service.tasks({ workspaceId: workspace.id })).items.some(item => item.id === task.id), false);
  const keepSchedule = await service.createSchedule(bot.id, {
    jobKind: 'weekly_report', enabled: true, prompt: '归档后应暂停', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '10:00' },
  });
  const archived = await callRoute(`/bots/${bot.id}/archive`, 'POST', 'bots', bot.id, 'archive',
    undefined, { expectedRevision: (await service.bot(bot.id)).revision }, 3);
  assert.ok(archived.archivedAt);
  const archivedSchedules = store.all('SELECT id, enabled FROM bot_schedules WHERE bot_id=?', bot.id);
  assert.deepEqual(archivedSchedules.map(row => row.id), [keepSchedule.id]);
  assert.ok(archivedSchedules.every(row => Number(row.enabled) === 0), '归档 Bot 后其计划必须暂停');
  assert.equal((await service.bots(workspace.id)).some(item => item.id === bot.id), false, '归档 Bot 不出现在列表');
});

test('增量审查目标恰为当前干净 HEAD 时仍创建 detached worktree 固定提交，不随主工作区后续提交漂移', async t => {
  const appHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-app-home-')));
  t.after(() => rmSync(appHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const { service, repository, workspace } = makeService(t, { home: appHome });
  const repo = realpathSync.native(workspace.rootPath);
  const gitSync = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  gitSync(['init', '-b', 'main']);
  gitSync(['config', 'user.email', 'test@example.com']);
  gitSync(['config', 'user.name', 'Test']);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  gitSync(['add', 'a.txt']);
  gitSync(['commit', '-m', 'one']);
  const baseSha = gitSync(['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'a.txt'), 'two\n');
  gitSync(['add', 'a.txt']);
  gitSync(['commit', '-m', 'two']);
  const targetSha = gitSync(['rev-parse', 'HEAD']);
  const bot = await service.createBot({
    name: 'HEAD冻结', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查最新提交', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  repository.advanceSchedule(schedule.id, schedule.revision, baseSha, '2030-01-01T00:00:00.000Z');
  const run = await service.runScheduleNow(schedule.id);
  assert.equal(run.targetSha, targetSha);
  assert.ok(run.worktreePath && existsSync(run.worktreePath), '目标等于当前 HEAD 且工作区干净时也必须使用隔离 worktree');
  assert.notEqual(realpathSync(run.worktreePath), repo);
  assert.equal(gitSync(['-C', run.worktreePath, 'rev-parse', 'HEAD']), targetSha);

  writeFileSync(join(repo, 'a.txt'), 'three\n');
  gitSync(['add', 'a.txt']);
  gitSync(['commit', '-m', 'three']);
  assert.equal(gitSync(['-C', run.worktreePath, 'rev-parse', 'HEAD']), targetSha,
    '主工作区继续提交后，已创建的审查 worktree 仍停在冻结提交');
});

test('手动立即运行遇到历史重写：40901 拒绝、不创建 Run、不推进游标', async t => {
  const { service, repository, store, workspace } = makeService(t);
  const repo = workspace.rootPath;
  const gitSync = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  gitSync(['init', '-b', 'main']);
  gitSync(['config', 'user.email', 'test@example.com']);
  gitSync(['config', 'user.name', 'Test']);
  gitSync(['commit', '--allow-empty', '-m', 'init']);
  gitSync(['checkout', '--orphan', 'rewritten']);
  gitSync(['commit', '--allow-empty', '-m', 'rewritten']);
  const orphanSha = gitSync(['rev-parse', 'HEAD']);
  gitSync(['checkout', 'main']);
  const bot = await service.createBot({
    name: '手动重写守门', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  repository.advanceSchedule(schedule.id, schedule.revision, orphanSha, '2030-01-01T00:00:00.000Z');
  await assert.rejects(() => service.runScheduleNow(schedule.id), error => {
    assert.equal(error.code, 40901);
    assert.match(error.message, /历史已被重写/u);
    return true;
  });
  assert.equal(repository.runs({ scheduleId: schedule.id }).items.length, 0, '历史重写时不得创建手工 Run');
  assert.equal(repository.schedule(schedule.id).lastSuccessfulCursor, orphanSha, '拒绝派发后游标保持原值');
});

test('Bot 会话创建时即写入 Bot 默认模型、供应商与模型来源', async t => {
  const { service, store, workspace } = makeService(t);
  const bot = await service.createBot({
    name: '模型默认', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
    modelId: 'm-bot', providerId: 'p-bot', modelSource: 'native',
  });
  const session = await service.openBotChat(bot.id);
  const stored = store.session(session.id);
  assert.equal(stored.activeModel, 'm-bot');
  assert.equal(stored.activeProvider, 'p-bot');
  assert.equal(stored.activeModelSource, 'native');
});

test('旧库迁移：collaboration_mode manual 收敛为 single，空字符串游标恢复为 NULL', t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-project-control-migrate-')));
  const stores = [];
  // 先关闭所有 SQLite 连接再清理临时目录，避免 Windows 上 FIFO 钩子触发 EPERM。
  t.after(() => {
    for (const s of stores) {
      try { s.close(); } catch { /* 已关闭 */ }
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  let botId;
  let scheduleId;
  {
    const store = new Store(home);
    stores.push(store);
    const repository = new ProjectControlRepository(store);
    const workspace = store.createWorkspace({ name: 'legacy', kind: 'coding', rootPath: home });
    const bot = repository.createBot(crypto.randomUUID(), {
      name: '旧库 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
      allowedHarnesses: ['creaone-native'], collaborationMode: 'single',
    });
    botId = bot.id;
    const schedule = repository.createSchedule(crypto.randomUUID(), bot.id, {
      jobKind: 'incremental_review', enabled: true, prompt: '审查', timezone: 'Asia/Shanghai',
      rule: { scheduleType: 'daily', time: '03:00' },
    });
    scheduleId = schedule.id;
    store.run("UPDATE bot_profiles SET collaboration_mode='manual' WHERE id=?", botId);
    store.run("UPDATE bot_schedules SET last_successful_cursor='' WHERE id=?", scheduleId);
    store.close();
  }
  const reopened = new Store(home);
  stores.push(reopened);
  const repository = new ProjectControlRepository(reopened);
  assert.equal(repository.bot(botId).collaborationMode, 'single');
  const row = reopened.get('SELECT last_successful_cursor AS cursor FROM bot_schedules WHERE id=?', scheduleId);
  assert.equal(row.cursor, null);
});

test('Bot 授权池优先于全局 auto_all：快照收敛为 manual，未授权引擎不得标记为可自主派单', async t => {
  const { service, store, workspace } = makeService(t);
  store.patchOrchestrationProfile({
    autonomous: { defaultMode: 'auto', harnessPolicy: 'auto_all', enabledHarnesses: [], maxConcurrency: 4 },
  });
  const bot = await service.createBot({
    name: '只读池', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only', collaborationMode: 'parallel',
  });
  const session = await service.openBotChat(bot.id);
  const captured = [];
  const fakeNative = {
    id: 'creaone-native',
    capabilities: { enforcedReadOnly: true, canBeMaster: true, canInjectMcp: true, supportsSteering: true },
    loop: { isActive: () => false, usage: undefined },
    select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://localhost' } }),
    contextWindow: () => 32000,
    run(request, _callbacks, options) {
      captured.push({ request, options });
      options?.onAccept?.({ turnId: request.turnId, content: request.input.content, attachedFiles: [], attachments: [] });
      return Promise.resolve();
    },
  };
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const router = new SessionRouter({
    store,
    native: fakeNative,
    registry: {
      has: id => ['creaone-native', 'codex', 'claude-code'].includes(id),
      ids: () => ['creaone-native', 'codex', 'claude-code'],
      get: id => id === 'creaone-native' ? fakeNative : {
        id, capabilities: { enforcedReadOnly: false, canBeMaster: true },
      },
      cachedInfo: id => id === 'creaone-native'
        ? { id, name: id, available: true, authenticated: true, defaultModel: 'm1', capabilities: fakeNative.capabilities }
        : { id, name: id, available: true, authenticated: true, defaultModel: 'm1',
          capabilities: { enforcedReadOnly: false, canBeMaster: true } },
      modelContextWindow: () => ({ modelId: 'm1', tokens: 32000 }),
    },
    checkpoints: { captureBefore: async () => undefined, captureAfter: async () => undefined, coversPath: () => false },
    snapshots: { trackCheckpoint: () => () => {}, settleCheckpoint: () => {}, watchExternal: () => ({ dispose() {} }) },
    gate: { pending: () => false, wait: async () => true },
    publish: () => {},
    orchestrator: {},
  });
  const started = router.start(session.id, { content: '检查当前提交' });
  await started.ready;
  const context = captured[0].options.orchestration.context;
  assert.equal(context.autonomousSnapshot.harnessPolicy, 'manual');
  assert.deepEqual(context.autonomousSnapshot.enabledHarnesses, ['creaone-native']);
  assert.deepEqual(context.allowedHarnesses, ['creaone-native']);
  assert.equal(context.collaborationMode, 'parallel', 'Bot 的协作模式应覆盖全局默认 auto');

  const engine = new OrchestratorEngine({
    home: workspace.rootPath,
    store,
    isMasterActive: () => true,
    registry: {
      list: async () => ['creaone-native', 'codex', 'claude-code'].map(id => ({
        id, name: id, available: true, authenticated: true,
        capabilities: id === 'creaone-native'
          ? { enforcedReadOnly: true, canBeMaster: true }
          : { enforcedReadOnly: false, canBeMaster: true },
      })),
    },
  });
  t.after(() => engine.close().catch(() => {}));
  const agents = await engine.listAgents(context);
  assert.deepEqual(agents.filter(agent => agent.enabledForAutonomous).map(agent => agent.id), ['creaone-native']);
});

test('deliverPending 排空超过单页 200 条：前面的额度等待任务不遮住后面的可运行 Bot', async t => {
  const { service, repository, store, workspace, startedTurns } = makeService(t);
  const botA = await service.createBot({
    name: '饱和Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], maxConcurrency: 1,
  });
  const botB = await service.createBot({
    name: '空闲Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], maxConcurrency: 1,
  });
  const sessionA = await service.openBotChat(botA.id);
  const sessionB = await service.openBotChat(botB.id);
  const activeA = createRun(repository, runFor({
    botId: botA.id, workspaceId: workspace.id, sessionId: sessionA.id,
  }), 'page-active-a');
  repository.finishRun({ type: 'finishRun', runId: activeA.id, status: 'running' });
  for (const item of repository.pendingOutbox(200)) {
    if (item.runId !== activeA.id) continue;
    repository.claimOutbox(item.id);
    repository.finishOutbox({ type: 'finishOutbox', id: item.id, state: 'dispatched',
      run: { sessionId: sessionA.id, status: 'running', turnId: 'turn-active-a' } });
  }

  const waitingA = [];
  for (let index = 0; index < 201; index += 1) {
    const run = runFor({ botId: botA.id, workspaceId: workspace.id, sessionId: sessionA.id });
    createRun(repository, run, `page-wait-a-${index}`);
    waitingA.push(run);
  }
  const runnableB = runFor({ botId: botB.id, workspaceId: workspace.id, sessionId: sessionB.id });
  createRun(repository, runnableB, 'page-runnable-b');
  store.run('UPDATE execution_outbox SET created_at=? WHERE run_id IN (' +
    waitingA.map(() => '?').join(',') + ')', '2000-01-01T00:00:00.000Z', ...waitingA.map(run => run.id));
  store.run('UPDATE execution_outbox SET created_at=? WHERE run_id=?', '2030-01-01T00:00:00.000Z', runnableB.id);

  await service.deliverPending();
  for (let attempt = 0; attempt < 100 && repository.run(runnableB.id).status !== 'running'; attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(repository.run(runnableB.id).status, 'running',
    '第 201 条之后的空闲 Bot 必须被扫描并派发，不能被前 200 条额度等待永久遮挡');
  assert.ok(startedTurns.some(item => item.sessionId === sessionB.id));
});

test('deliverPending 扫描期间收到额度释放唤醒会再扫一轮，不漏掉已越过的等待 Run', async t => {
  const { service, repository, store, workspace, startedTurns } = makeService(t);
  const bot = await service.createBot({
    name: '唤醒Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], maxConcurrency: 1,
  });
  const session = await service.openBotChat(bot.id);
  const firstTask = await service.createTask({ workspaceId: workspace.id, title: '占用额度' });
  const first = await service.assignTask(firstTask.id, {
    requestId: 'wake-first', expectedRevision: firstTask.revision, assigneeKind: 'bot', assigneeId: bot.id,
  });
  const runB = runFor({ botId: bot.id, workspaceId: workspace.id, sessionId: session.id });
  const runC = runFor({ botId: bot.id, workspaceId: workspace.id, sessionId: session.id });
  createRun(repository, runB, 'wake-b');
  createRun(repository, runC, 'wake-c');
  store.run('UPDATE execution_outbox SET created_at=? WHERE run_id=?', '2000-01-01T00:00:00.000Z', runB.id);
  store.run('UPDATE execution_outbox SET created_at=? WHERE run_id=?', '2000-01-02T00:00:00.000Z', runC.id);

  const original = service.deliverOutbox.bind(service);
  let released = false;
  service.deliverOutbox = async runId => {
    if (!released && runId === runC.id) {
      released = true;
      await service.reconcileTurn(startedTurns[0].turnId, 'succeeded');
      return;
    }
    return original(runId);
  };
  await service.deliverPending();
  for (let attempt = 0; attempt < 100 && repository.run(runB.id).status !== 'running'; attempt += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(released, true);
  assert.equal(repository.run(first.activeRunId).status, 'succeeded');
  assert.equal(repository.run(runB.id).status, 'running', '重入唤醒必须触发第二轮扫描并启动此前被跳过的 Run B');
  assert.equal(repository.run(runC.id).status, 'pending');
});

test('workspaceLocked 投影覆盖记忆、非 home 会话与活跃执行', async t => {
  const { service, repository, workspace } = makeService(t);
  const fresh = await service.createBot({
    name: '未使用', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  assert.equal(repository.bot(fresh.id).workspaceLocked, false);

  const withMemory = await service.createBot({
    name: '有记忆', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  await service.createBotMemory(withMemory.id, {
    workspaceId: workspace.id, kind: 'fact', title: '事实', content: '内容',
  });
  assert.equal(repository.bot(withMemory.id).workspaceLocked, true);
  assert.equal(repository.bots().find(bot => bot.id === withMemory.id)?.workspaceLocked, true);

  const withSession = await service.createBot({
    name: '有会话', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  await service.newBotChat(withSession.id);
  assert.equal(repository.bot(withSession.id).workspaceLocked, true);

  const withRun = await service.createBot({
    name: '有任务', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  const task = await service.createTask({ workspaceId: workspace.id, title: '活跃任务' });
  await service.assignTask(task.id, {
    requestId: 'lock-run', expectedRevision: task.revision, assigneeKind: 'bot', assigneeId: withRun.id,
  });
  assert.equal(repository.bot(withRun.id).workspaceLocked, true);
});

test('计划编辑：普通配置保留旧游标，只有显式 resetCursor 才清空基准', async t => {
  const { service, repository, workspace } = makeService(t);
  const bot = await service.createBot({
    name: '游标Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  const cursor = 'a'.repeat(40);
  repository.advanceSchedule(schedule.id, schedule.revision, cursor, null);
  const promptUpdated = await service.updateSchedule(schedule.id, { prompt: '新的提示词' }, bot.id);
  assert.equal(promptUpdated.lastSuccessfulCursor, cursor, '修改提示词必须保留旧游标');
  const targetUpdated = await service.updateSchedule(schedule.id, {
    targetRef: 'release', resetCursor: true,
  }, bot.id);
  assert.equal(targetUpdated.lastSuccessfulCursor, null, '用户明确确认后重置游标');
  assert.equal(targetUpdated.targetRef, 'release');
});

test('记忆预算快照与真实注入逐字节一致，Bot 经验上限为扣除其他桶后的动态剩余值', async t => {
  const { service, store, repository, workspace } = makeService(t);
  const bot = await service.createBot({
    name: '预算Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  const empty = service.botMemoryBudget(bot.id);
  assert.equal(empty.totalUsed, 0);
  assert.equal(empty.buckets.botExperience.used, 0);
  assert.equal(empty.buckets.botExperience.cap, 12_000 - Buffer.byteLength('会话记忆：'));
  assert.equal(buildMemoryContext(store, workspace.id, bot.id), '');

  store.createMemory({ scope: 'user', title: '用户规则', content: '用户规则内容' });
  store.createMemory({ scope: 'project', workspaceId: workspace.id, title: '项目规则', content: '项目规则内容' });
  repository.createBotMemory(crypto.randomUUID(), bot.id, {
    workspaceId: workspace.id, kind: 'rule', title: 'Bot 规则', content: '只读审查',
  });
  for (let index = 0; index < 5; index += 1) {
    repository.createBotMemory(crypto.randomUUID(), bot.id, {
      workspaceId: workspace.id, kind: 'experience', title: `经验${index}`, content: '经验内容'.repeat(80),
    });
  }
  const context = buildMemoryContext(store, workspace.id, bot.id);
  const snapshot = service.botMemoryBudget(bot.id);
  assert.equal(snapshot.totalUsed, Buffer.byteLength(context), '总用量必须是实际注入文本的字节数');
  assert.equal(
    snapshot.totalUsed,
    snapshot.headerBytes + Object.values(snapshot.buckets).reduce((sum, bucket) => sum + bucket.used, 0),
  );
  const { user, project, botRule, botExperience } = snapshot.buckets;
  assert.equal(botExperience.cap, 12_000 - snapshot.headerBytes - user.used - project.used - botRule.used);
  assert.equal(botExperience.used, Buffer.byteLength(context) - snapshot.headerBytes - user.used - project.used - botRule.used);
  assert.ok(botExperience.cap < 12_000 && botExperience.cap > 3_500,
    'Bot 经验额度应随实际已注入内容动态变化，而不是固定 3.5KB');
});

test('复验创建隔离工作树后校验 HEAD：检出提交不一致时清理工作树且不创建 Run', async t => {
  const appHome = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-review-verify-')));
  t.after(() => rmSync(appHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const { service, repository, workspace } = makeService(t, { home: appHome });
  const repo = realpathSync.native(workspace.rootPath);
  const gitSync = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  gitSync(['init', '-b', 'main']);
  gitSync(['config', 'user.email', 'test@example.com']);
  gitSync(['config', 'user.name', 'Test']);
  gitSync(['commit', '--allow-empty', '-m', 'base']);
  const baseSha = gitSync(['rev-parse', 'HEAD']);
  gitSync(['commit', '--allow-empty', '-m', 'target']);
  const targetSha = gitSync(['rev-parse', 'HEAD']);
  const bot = await service.createBot({
    name: '复验Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const task = await service.createTask({ workspaceId: workspace.id, title: '待复验' });
  const initial = createRun(repository, runFor({ taskId: task.id, workspaceId: workspace.id }), 'verify-init-run');
  repository.finishRun({ type: 'finishRun', runId: initial.id, status: 'succeeded' });
  const pending = repository.taskDetail(task.id);

  let wrongWorktree = null;
  service.worktrees.createDetachedWorktree = async (_repo, sessionId, worktreeId) => {
    wrongWorktree = join(service.worktrees.pool, sessionId, worktreeId);
    mkdirSync(join(wrongWorktree, '..'), { recursive: true });
    gitSync(['worktree', 'add', '--detach', '--', wrongWorktree, baseSha]);
    return { worktreePath: wrongWorktree, worktreeBranch: '', baseTree: baseSha };
  };
  await assert.rejects(() => service.verifyTask(task.id, {
    requestId: 'verify-wrong-commit', expectedRevision: pending.revision,
    assigneeKind: 'bot', assigneeId: bot.id, targetSha,
  }), /未检出目标提交/u);
  assert.equal(repository.runs({ taskId: task.id }).items.length, 1, '检出校验失败不得落库新的复验 Run');
  assert.equal(existsSync(wrongWorktree), false, '校验失败必须清理刚创建的隔离工作树');
});

test('Worker 身份注入：内置引擎由 AgentLoop 处理，外部 Codex Worker 只在 systemAppend 注入一次', async t => {
  const { store, repository, workspace } = setup(t);
  const bot = repository.createBot(crypto.randomUUID(), {
    name: '去重Bot', purpose: '只读审查', workspaceId: workspace.id,
    preferredHarnessId: 'creaone-native', allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const session = store.createSession({
    workspaceId: workspace.id, title: 'Worker 身份', harnessId: 'creaone-native', permissionMode: 'standard',
  });
  const systemAppends = [];
  const externalAppends = [];
  const native = {
    id: 'creaone-native', capabilities: { enforcedReadOnly: true, canBeMaster: true },
    async run(request) { systemAppends.push(request.systemAppend); },
  };
  const codex = {
    id: 'codex', capabilities: { enforcedReadOnly: true, canBeMaster: true },
    async run(request) { externalAppends.push(request.systemAppend); },
  };
  const engine = new OrchestratorEngine({
    home: workspace.rootPath,
    store,
    publish: () => {},
    registry: {
      has: id => id === 'creaone-native' || id === 'codex',
      get: id => id === 'creaone-native' ? native : codex,
      cachedInfo: id => ({ id, available: true, authenticated: true,
        capabilities: id === 'creaone-native' ? native.capabilities : codex.capabilities }),
      resolveExecutable: () => process.execPath,
      resolveExecutableAsync: async () => process.execPath,
    },
    isMasterActive: () => true,
  });
  t.after(() => engine.close().catch(() => {}));
  engine.dispatchTask({
    sessionId: session.id, turnId: 'turn-native-identity', masterHarness: 'creaone-native', depth: 0,
    permissionCap: 'read_only', allowedHarnesses: ['creaone-native'], botId: bot.id,
  }, { workerHarness: 'creaone-native', role: 'reviewer', taskPrompt: '检查', mode: 'read_only' });
  for (let attempt = 0; attempt < 200 && systemAppends.length === 0; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(systemAppends.length, 1);
  assert.equal(systemAppends[0].includes('当前 Bot 身份：'), false,
    '内置 Worker 的身份由 AgentLoop.systemPrompt 注入，Orchestrator 不得重复追加');

  engine.dispatchTask({
    sessionId: session.id, turnId: 'turn-codex-identity', masterHarness: 'creaone-native', depth: 0,
    permissionCap: 'read_only', allowedHarnesses: ['creaone-native', 'codex'], botId: bot.id,
  }, { workerHarness: 'codex', role: 'reviewer', taskPrompt: '检查', mode: 'read_only' });
  for (let attempt = 0; attempt < 200 && externalAppends.length === 0; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(externalAppends.length, 1);
  assert.equal((externalAppends[0].match(/当前 Bot 身份：/gu) ?? []).length, 1,
    '外部 Worker 必须在 systemAppend 中恰好注入一次 Bot 身份');
});

test('游标推进绑定计划目标与重置代次：旧运行不覆盖已改分支或已重置的计划，普通编辑不影响', async t => {
  const { service, repository, workspace } = makeService(t);
  const bot = await service.createBot({
    name: '游标绑定Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const makeSchedule = () => service.createSchedule(bot.id, {
    jobKind: 'incremental_review', enabled: true, prompt: '审查', targetRef: 'main',
    timezone: 'Asia/Shanghai', rule: { scheduleType: 'daily', time: '03:00' },
  });
  const makeBoundRun = async (schedule, suffix) => {
    const session = await service.newBotChat(bot.id);
    const run = createRun(repository, runFor({
      botId: bot.id, scheduleId: schedule.id, workspaceId: workspace.id, sessionId: session.id,
      trigger: 'scheduled', jobKind: 'incremental_review', updatesScheduleCursor: true,
      targetSha: suffix.repeat(40).slice(0, 40), scheduleTargetRef: schedule.targetRef,
      scheduleCursorGeneration: schedule.cursorGeneration,
    }), `bound-${schedule.id}-${suffix}`);
    repository.finishRun({ type: 'finishRun', runId: run.id, status: 'running', turnId: `turn-bound-${suffix}` });
    return `turn-bound-${suffix}`;
  };

  const targetChanged = await makeSchedule();
  const turnTarget = await makeBoundRun(targetChanged, 'a');
  const afterTarget = await service.updateSchedule(targetChanged.id, { targetRef: 'release' }, bot.id);
  assert.equal(afterTarget.cursorGeneration, targetChanged.cursorGeneration, '仅改目标不应悄悄递增重置代次');
  await service.reconcileTurn(turnTarget, 'succeeded');
  assert.equal(repository.schedule(targetChanged.id).lastSuccessfulCursor, null,
    '旧 main 运行不得把游标写到已改为 release 的计划');

  const cursorReset = await makeSchedule();
  const turnReset = await makeBoundRun(cursorReset, 'b');
  const afterReset = await service.updateSchedule(cursorReset.id, { resetCursor: true }, bot.id);
  assert.equal(afterReset.cursorGeneration, cursorReset.cursorGeneration + 1);
  await service.reconcileTurn(turnReset, 'succeeded');
  assert.equal(repository.schedule(cursorReset.id).lastSuccessfulCursor, null,
    '重置游标后，重置前启动的旧运行不得重新写回游标');

  const ordinaryEdit = await makeSchedule();
  const turnOrdinary = await makeBoundRun(ordinaryEdit, 'c');
  await service.updateSchedule(ordinaryEdit.id, { prompt: '新提示词' }, bot.id);
  await service.reconcileTurn(turnOrdinary, 'succeeded');
  assert.equal(repository.schedule(ordinaryEdit.id).lastSuccessfulCursor, 'c'.repeat(40),
    '仅修改提示词等普通配置不应使进行中的运行失效');
});

test('定时计划同事务提交后投递异常直接返回，不重复清理或覆盖已推进的计划状态', async t => {
  const { service, repository, store, workspace } = makeService(t);
  const bot = await service.createBot({
    name: '提交隔离Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'weekly_report', enabled: true, prompt: '周报', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  store.run('UPDATE bot_schedules SET next_due_at=? WHERE id=?', '2026-12-20T01:00:00.000Z', schedule.id);
  const originalDeliver = service.deliverOutbox.bind(service);
  service.deliverOutbox = async () => { throw new Error('投递阶段故障'); };
  await service.runDueSchedules();
  const runs = repository.runs({ scheduleId: schedule.id }).items;
  assert.equal(runs.length, 1, '已提交的定时 Run 不得因后续投递异常被重复创建或清理');
  assert.equal(runs[0].status, 'pending');
  const updated = repository.schedule(schedule.id);
  assert.ok(Date.parse(updated.nextDueAt) > Date.parse('2026-12-20T01:00:00.000Z'));
  assert.equal(updated.lastSuccessfulCursor ?? null, null);
  assert.equal(repository.runs({ scheduleId: schedule.id }).items.some(run => run.status === 'skipped'), false,
    '提交后异常不得再写一条重复的 skip 记录');
  service.deliverOutbox = originalDeliver;
});

test('R03 同名验收条件保持独立 ID，拒绝重复 ID，且存量重复 ID 不可批量结单', t => {
  const { repository, store, workspace } = setup(t);
  const { projectTaskCreateSchema, projectTaskPatchSchema, projectTaskAcceptSchema } = store
    ? { projectTaskCreateSchema: null, projectTaskPatchSchema: null, projectTaskAcceptSchema: null }
    : {};
  void projectTaskCreateSchema; void projectTaskPatchSchema; void projectTaskAcceptSchema;

  const task = repository.createProjectTask(crypto.randomUUID(), {
    workspaceId: workspace.id,
    title: '同名条件任务',
    acceptanceCriteria: [
      { id: 'c1', text: '检查导出', required: true, status: 'unverified', evidenceRefs: [] },
      { id: 'c2', text: '检查导出', required: true, status: 'unverified', evidenceRefs: [] },
    ],
  });
  const run = createRun(repository, runFor({ taskId: task.id, workspaceId: workspace.id }));
  repository.finishRun({ type: 'finishRun', runId: run.id, status: 'succeeded' });
  const pending = repository.taskDetail(task.id);

  // 仅提交 c2 的证据，c1 仍未验证，必须阻止结单。
  assert.throws(() => repository.acceptTask(task.id, {
    requestId: 'r03-partial',
    expectedRevision: pending.revision,
    resolutions: [{ id: 'c2', status: 'verified', evidenceRefs: ['test:export-2'] }],
  }), /仍有 1 项必需验收未验证/u);

  // 更新时拒绝重复 ID。
  assert.throws(() => repository.updateProjectTask(task.id, {
    acceptanceCriteria: [
      { id: 'c2', text: '检查导出', required: true, status: 'unverified', evidenceRefs: [] },
      { id: 'c2', text: '检查导出', required: true, status: 'unverified', evidenceRefs: [] },
    ],
  }, pending.revision), /不能重复/u);

  // 存量重复 ID 脏数据：验收时必须拒绝批量放行。
  store.run(
    'UPDATE project_tasks SET acceptance_criteria_json=? WHERE id=?',
    JSON.stringify([
      { id: 'dup', text: '检查导出', required: true, status: 'unverified', evidenceRefs: [] },
      { id: 'dup', text: '检查导出', required: true, status: 'unverified', evidenceRefs: [] },
    ]),
    task.id,
  );
  const dirty = repository.task(task.id);
  assert.throws(() => repository.acceptTask(task.id, {
    requestId: 'r03-dirty',
    expectedRevision: dirty.revision,
    resolutions: [{ id: 'dup', status: 'verified', evidenceRefs: ['test:one'] }],
  }), error => error?.code === 40901 && /重复编号/u.test(error.message));
});

test('R06 已完成任务锁定验收清单但仍可更正标题，原验收记录保留', t => {
  const { repository, workspace } = setup(t);
  const task = repository.createProjectTask(crypto.randomUUID(), {
    workspaceId: workspace.id,
    title: '报表导出回归',
    acceptanceCriteria: [
      { id: 'c1', text: '核对列顺序', required: true, status: 'unverified', evidenceRefs: [] },
    ],
  });
  const run = createRun(repository, runFor({ taskId: task.id, workspaceId: workspace.id }));
  repository.finishRun({ type: 'finishRun', runId: run.id, status: 'succeeded' });
  const pending = repository.taskDetail(task.id);
  const done = repository.acceptTask(task.id, {
    requestId: 'r06-accept',
    expectedRevision: pending.revision,
    resolutions: [{ id: 'c1', status: 'verified', evidenceRefs: ['test:columns'] }],
  });
  assert.equal(done.status, 'done');

  assert.throws(() => repository.updateProjectTask(task.id, {
    acceptanceCriteria: [
      ...done.acceptanceCriteria,
      { id: 'c2', text: '验证 macOS 导出', required: true, status: 'unverified', evidenceRefs: [] },
    ],
  }, done.revision), error => error?.code === 40901 && /已锁定/u.test(error.message));

  const renamed = repository.updateProjectTask(task.id, { title: '报表导出回归（更正标题）' }, done.revision);
  assert.equal(renamed.title, '报表导出回归（更正标题）');
  assert.equal(renamed.status, 'done');
  assert.equal(renamed.acceptanceCriteria.length, 1);
  assert.equal(renamed.acceptanceCriteria[0].status, 'verified');
  assert.ok(renamed.events.some(event => event.kind === 'completed'));
});

test('R07 复合游标分页在同毫秒、不同时间与执行记录下无漏项无重复且总数恒定', t => {
  const { repository, store, workspace } = setup(t);
  const insertTask = (id, updatedAt, status = 'todo') => {
    store.run(
      `INSERT INTO project_tasks(id,workspace_id,title,description,priority,status,assignee_kind,acceptance_criteria_json,
        has_waivers,source_kind,source_ref,revision,created_at,updated_at)
       VALUES(?,?,?,'','normal',?,'none','[]',0,'manual','',1,?,?)`,
      id, workspace.id, `任务 ${id}`, status, updatedAt, updatedAt,
    );
  };
  const collectAll = (filters, limit) => {
    const collected = [];
    const totals = new Set();
    let before;
    for (let i = 0; i < 20; i += 1) {
      const page = repository.tasks({ ...filters, limit, ...(before ? { before } : {}) });
      totals.add(page.total);
      collected.push(...page.items);
      if (!page.nextBefore) break;
      before = page.nextBefore;
    }
    return { ids: collected.map(item => item.id), totals: [...totals] };
  };

  // 同毫秒 35 张 f-00..f-34
  const sameTs = '2026-12-27T10:00:00.000Z';
  for (let i = 0; i < 35; i += 1) insertTask(`f-${String(i).padStart(2, '0')}`, sameTs);
  const resF = collectAll({ workspaceId: workspace.id }, 30);
  assert.equal(resF.ids.length, 35);
  assert.equal(new Set(resF.ids).size, 35);
  assert.deepEqual(resF.totals, [35]);

  // 旧版纯时间游标安全降级回首屏
  const legacyFallback = repository.tasks({ workspaceId: workspace.id, limit: 30, before: sameTs });
  assert.equal(legacyFallback.items.length, 30);
  assert.equal(legacyFallback.total, 35);

  // 非法 v1: 游标拒绝
  assert.throws(() => repository.tasks({ workspaceId: workspace.id, before: 'v1:invalid!!!' }), error => error?.code === 40001);

  // 清空后测试 0-00..0-34 同毫秒
  store.run('DELETE FROM project_tasks');
  for (let i = 0; i < 35; i += 1) insertTask(`0-${String(i).padStart(2, '0')}`, sameTs);
  const res0 = collectAll({ workspaceId: workspace.id }, 30);
  assert.equal(res0.ids.length, 35);
  assert.equal(new Set(res0.ids).size, 35);
  assert.deepEqual(res0.totals, [35]);

  // 不同时间 35 张
  store.run('DELETE FROM project_tasks');
  for (let i = 0; i < 35; i += 1) {
    insertTask(`0-diff-${String(i).padStart(2, '0')}`, new Date(Date.parse(sameTs) - i * 1000).toISOString());
  }
  const resDiff = collectAll({ workspaceId: workspace.id }, 30);
  assert.equal(resDiff.ids.length, 35);
  assert.equal(new Set(resDiff.ids).size, 35);
  assert.deepEqual(resDiff.totals, [35]);

  // 4 条同毫秒执行记录，每页 2 条
  for (let i = 0; i < 4; i += 1) {
    const run = runFor({ workspaceId: workspace.id, idempotencyKey: `r07-run-${i}` });
    run.id = `r07-run-${i}`;
    run.createdAt = sameTs;
    run.updatedAt = sameTs;
    createRun(repository, run, `r07-out-${i}`);
  }
  const page1 = repository.runs({ workspaceId: workspace.id, limit: 2 });
  assert.equal(page1.items.length, 2);
  assert.ok(page1.nextBefore);
  const page2 = repository.runs({ workspaceId: workspace.id, limit: 2, before: page1.nextBefore });
  assert.equal(page2.items.length, 2);
  assert.equal(page2.nextBefore, undefined);
  assert.equal(new Set([...page1.items, ...page2.items].map(item => item.id)).size, 4);
});

test('R09 更新定时计划文案保留原间隔触发锚点，改周期/启停/时区则重算', t => {
  const { repository, workspace } = setup(t);
  const bot = repository.createBot(crypto.randomUUID(), {
    name: '间隔锚点Bot', kind: 'project', workspaceId: workspace.id,
    preferredHarnessId: 'creaone-native', allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const base = new Date('2026-12-27T01:00:00.000Z'); // 上海时间 09:00
  const schedule = repository.createSchedule(crypto.randomUUID(), bot.id, {
    jobKind: 'general', enabled: true, prompt: '原提示词', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'interval', everyMinutes: 60 },
  });
  // 固定锚点为 10:00（02:00Z）
  const anchor = new Date(base.getTime() + 60 * 60_000).toISOString();
  repository.advanceSchedule(schedule.id, schedule.revision, null, anchor);

  // 在 09:55 仅修改提示词 -> 必须保留 10:00（02:00Z）
  const at0955 = new Date('2026-12-27T01:55:00.000Z');
  const updatedPrompt = repository.updateSchedule(schedule.id, { prompt: '新提示词' }, bot.id, at0955);
  assert.equal(updatedPrompt.nextDueAt, anchor, '仅改提示词不得推迟间隔计划');

  // 已过到期点 10:01 仅修改提示词 -> 仍保留 10:00 交由调度器按策略处理，不吞槽
  const at1001 = new Date('2026-12-27T02:01:00.000Z');
  const updatedAfterDue = repository.updateSchedule(schedule.id, { prompt: '再次改文案' }, bot.id, at1001);
  assert.equal(updatedAfterDue.nextDueAt, anchor);

  // 显式修改间隔 -> 重算
  const changedInterval = repository.updateSchedule(schedule.id, {
    rule: { scheduleType: 'interval', everyMinutes: 30 },
  }, bot.id, at0955);
  assert.equal(changedInterval.nextDueAt, new Date(at0955.getTime() + 30 * 60_000).toISOString());

  // 显式暂停 -> 清空 nextDueAt，再启用 -> 重算
  const paused = repository.updateSchedule(schedule.id, { enabled: false }, bot.id, at0955);
  assert.equal(paused.nextDueAt, null);
  const resumed = repository.updateSchedule(schedule.id, { enabled: true }, bot.id, at0955);
  assert.equal(resumed.nextDueAt, new Date(at0955.getTime() + 30 * 60_000).toISOString());
});
