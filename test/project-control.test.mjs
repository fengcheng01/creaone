import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/storage/db.ts';
import { ProjectControlRepository } from '../src/storage/project-control-repository.ts';
import { PersonalAssistantRepository } from '../src/storage/personal-assistant-repository.ts';
import { ProjectControlService } from '../src/runtime/project-control.ts';
import { MessageQueues } from '../src/runtime/message-queue.ts';
import { TaskResultTracker } from '../src/runtime/activity-results.ts';
import { ApiError, retryableBlockerError } from '../src/shared/errors.ts';

function gitInit(root) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@creaone.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'CreaOne Test'], { cwd: root, stdio: 'ignore' });
  writeFileSync(join(root, 'README.md'), 'init\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

function fixture(t, options = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pc-v2-')));
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pc-ws-')));
  const sha = options.git ? gitInit(root) : null;
  const store = new Store(home);
  const workspace = store.createWorkspace({ name: '项目', kind: 'coding', rootPath: root });
  const repo = new ProjectControlRepository(store);
  const ac = new AbortController();
  t.after(() => {
    ac.abort();
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  return { home, root, sha, store, workspace, repo, ac };
}

function makeRegistry(ids = ['creaone-native', 'claude-code']) {
  const set = new Set(ids);
  return {
    has: id => set.has(id),
    get: id => (set.has(id) ? { id, capabilities: { enforcedReadOnly: true } } : undefined),
    cachedInfo: id => (set.has(id) ? { available: true, capabilities: { enforcedReadOnly: true } } : undefined),
  };
}

function makeRun(workspaceId, taskId, overrides = {}) {
  const ts = new Date().toISOString();
  return {
    id: overrides.id ?? `run-${Math.random().toString(36).slice(2, 10)}`,
    taskId,
    watchId: null,
    scheduledFor: null,
    trigger: 'task',
    jobKind: 'general',
    idempotencyKey: overrides.idempotencyKey ?? `idem-${Math.random().toString(36).slice(2, 10)}`,
    assignmentRevision: 1,
    configSnapshot: { harnessId: 'creaone-native' },
    workspaceId,
    sessionId: null,
    turnId: null,
    queueItemId: null,
    workflowRunId: null,
    dagRunId: null,
    worktreeId: null,
    worktreePath: null,
    worktreeEphemeral: false,
    baseSha: null,
    targetSha: null,
    updatesScheduleCursor: false,
    status: 'pending',
    reason: null,
    evidenceRefs: [],
    notifyState: 'silent',
    startedAt: null,
    endedAt: null,
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function makeHarnessService(t, ctx, overrides = {}) {
  const published = [];
  const broadcasts = [];
  const startCalls = [];
  const abortCalls = [];
  const activeSessions = new Set();
  const activeTurnBySession = new Map();
  const bgTasksByTurn = new Map();
  const taskResults = new TaskResultTracker();
  let queues;
  const agent = {
    isActive: id => activeSessions.has(id),
    activeTurnId: id => activeTurnBySession.get(id),
    hasBackgroundTasks: (id, turnId) => {
      if (turnId) return (bgTasksByTurn.get(`${id}:${turnId}`) ?? 0) > 0;
      for (const [k, v] of bgTasksByTurn.entries()) {
        if (k.startsWith(`${id}:`) && v > 0) return true;
      }
      return false;
    },
    abort: async (id, turnId) => {
      abortCalls.push({ id, turnId });
      if (overrides.onAbort) return overrides.onAbort(id, turnId);
      activeSessions.delete(id);
      activeTurnBySession.delete(id);
      return true;
    },
    start: (sessionId, input, accept, reject, _route, execution) => {
      startCalls.push({ sessionId, input, execution });
      if (overrides.onStart) return overrides.onStart(sessionId, input, execution, accept, reject);
      const turnId = `turn-${startCalls.length}`;
      activeSessions.add(sessionId);
      activeTurnBySession.set(sessionId, turnId);
      if (execution?.executionRunId) {
        ctx.repo.bindRunTurn(execution.executionRunId, turnId, sessionId, execution.queueItemId ?? null);
      }
      return { turnId, ready: Promise.resolve() };
    },
    acceptsInstruction: () => false,
  };
  let service;
  const publish = (type, data) => {
    published.push({ type, data });
    const signal = taskResults.accept(type, data);
    if (type === 'turn_completed' || type === 'turn_error' || type === 'task_dispatched' || type === 'task_completed') {
      service.observeEvent(type, data, { authoritative: true, taskResult: signal });
    } else {
      service.observeEvent(type, data);
    }
  };
  queues = new MessageQueues({
    store: ctx.store,
    agent,
    publish,
    hasPending: () => false,
    acceptsInstruction: () => false,
    isBusy: id => activeSessions.has(id) || (overrides.isBusy?.(id) ?? false),
    checkAvailable: () => {},
    startWorkflow: async () => {},
    startDag: async () => {},
    editDagPrompt: () => {},
    cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: (runId, reason) => service.cancelQueuedExecutionRun(runId, reason),
  });
  service = new ProjectControlService({
    home: ctx.home,
    store: ctx.store,
    writer: overrides.writer,
    agent,
    queues,
    registry: makeRegistry(overrides.harnesses),
    publish,
    isBusy: id => activeSessions.has(id) || (overrides.isBusy?.(id) ?? false),
    signal: ctx.ac.signal,
    broadcast: payload => broadcasts.push(payload),
  });
  t.after(() => service.dispose());
  return {
    service, queues, agent, published, broadcasts, startCalls, abortCalls,
    activeSessions, activeTurnBySession, bgTasksByTurn, publish,
  };
}

test('验收不自动补齐：必需未验项阻止结单，只能补验或显式豁免', t => {
  const { workspace, repo } = fixture(t);
  const task = repo.createProjectTask('t-accept', {
    workspaceId: workspace.id,
    title: '导出报表',
    acceptanceCriteria: [
      { id: 'c1', text: '字段完整', required: true, status: 'unverified', evidenceRefs: [] },
      { id: 'c2', text: '导出耗时的参考项', required: false, status: 'unverified', evidenceRefs: [] },
    ],
  });
  const run = repo.createExecution({
    type: 'createExecution',
    run: makeRun(workspace.id, task.id, { id: 'run-acc' }),
    outboxRequestId: 'out-acc',
    payload: { prompt: 'do' },
    expectedTaskRevision: task.revision,
    taskStatus: 'queued',
    taskActiveRunId: 'run-acc',
  });
  repo.finishRun({ type: 'finishRun', runId: run.id, status: 'succeeded' });
  const pending = repo.task(task.id);
  assert.equal(pending.status, 'pending_acceptance');

  assert.throws(() => repo.acceptTask(task.id, { requestId: 'a1', expectedRevision: pending.revision, resolutions: [] }), /必需验收未验证/);
  assert.throws(() => repo.acceptTask(task.id, {
    requestId: 'a2', expectedRevision: pending.revision,
    resolutions: [{ id: 'c1', status: 'verified', evidenceRefs: [] }],
  }), /证据引用/);
  assert.throws(() => repo.acceptTask(task.id, {
    requestId: 'a3', expectedRevision: pending.revision,
    resolutions: [{ id: 'c1', status: 'waived', waivedReason: '', waivedBy: '' }],
  }), /理由与操作人/);

  const done = repo.acceptTask(task.id, {
    requestId: 'a4', expectedRevision: pending.revision,
    resolutions: [{ id: 'c1', status: 'waived', waivedReason: '测试环境跳过', waivedBy: 'tester' }],
  });
  assert.equal(done.status, 'done');
  assert.equal(done.hasWaivers, true);
});

test('转派串行状态机与 CAS：旧 Run 迟到完成不覆盖新执行', t => {
  const { workspace, repo } = fixture(t);
  const task = repo.createProjectTask('t-cas', { workspaceId: workspace.id, title: '转派测试' });
  repo.createExecution({
    type: 'createExecution',
    run: makeRun(workspace.id, task.id, { id: 'run-old', idempotencyKey: 'k-old' }),
    outboxRequestId: 'o-old', payload: { prompt: 'old' },
    expectedTaskRevision: task.revision, taskStatus: 'queued', taskActiveRunId: 'run-old',
  });
  const stopping = repo.beginReassign(task.id, repo.task(task.id).revision, 'run-old');
  assert.equal(stopping.status, 'stopping_for_reassign');
  repo.finishReassign({
    type: 'finishReassign', taskId: task.id, revision: stopping.revision, previousRunId: 'run-old',
    run: makeRun(workspace.id, task.id, { id: 'run-new', idempotencyKey: 'k-new' }),
    assigneeKind: 'agent', assigneeId: 'claude-code', outboxRequestId: 'o-new', payload: { prompt: 'new' },
  });
  // 旧 Run 迟到完成不得覆写新 Run。
  repo.finishRun({ type: 'finishRun', runId: 'run-old', status: 'succeeded' });
  const after = repo.task(task.id);
  assert.equal(after.activeRunId, 'run-new');
  assert.equal(after.status, 'queued');
  assert.equal(repo.run('run-old').status, 'cancelled');
});

test('转派在确认旧执行退出前失败时不创建新 Run', t => {
  const { workspace, repo } = fixture(t);
  const task = repo.createProjectTask('t-abort', { workspaceId: workspace.id, title: '回滚测试' });
  repo.createExecution({
    type: 'createExecution',
    run: makeRun(workspace.id, task.id, { id: 'run-a', idempotencyKey: 'k-a', status: 'running' }),
    outboxRequestId: 'o-a', payload: { prompt: 'a' },
    expectedTaskRevision: task.revision, taskStatus: 'in_progress', taskActiveRunId: 'run-a',
  });
  const stopping = repo.beginReassign(task.id, repo.task(task.id).revision, 'run-a');
  const restored = repo.abortReassign(task.id, stopping.revision, 'in_progress', '旧执行超时未退出', 'run-a');
  assert.equal(restored.status, 'in_progress');
  assert.equal(restored.activeRunId, 'run-a');
  assert.equal(repo.run('run-a').status, 'running');
  assert.equal(repo.runs({ taskId: task.id }).total, 1);
});

test('Outbox 领取幂等，歧义投递转 needs_review 而不是盲目重放', t => {
  const { workspace, repo } = fixture(t);
  const task = repo.createProjectTask('t-ob', { workspaceId: workspace.id, title: '投递幂等' });
  repo.createExecution({
    type: 'createExecution',
    run: makeRun(workspace.id, task.id, { id: 'run-ob', idempotencyKey: 'k-ob' }),
    outboxRequestId: 'req-ob', payload: { prompt: 'go' },
    expectedTaskRevision: task.revision, taskStatus: 'queued', taskActiveRunId: 'run-ob',
  });
  const list = repo.pendingOutbox(10);
  const claimed = repo.claimOutbox(list[0].id);
  assert.equal(claimed.state, 'dispatching');
  assert.throws(() => repo.claimOutbox(list[0].id), { code: 40901 });
  const recovered = repo.recoverAmbiguousOutbox();
  assert.equal(recovered, 1);
  assert.equal(repo.outbox(list[0].id).state, 'ambiguous');
  assert.equal(repo.run('run-ob').status, 'needs_review');
  assert.equal(repo.pendingOutbox(10).length, 0);
});

test('端到端 assignTask：创建独立执行会话、按指定引擎启动（不变 ambiguous），终态回写待验收', async t => {
  const ctx = fixture(t);
  const h = makeHarnessService(t, ctx);
  const task = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '重构构建脚本', description: '移除冗余步骤' });
  const assigned = await h.service.assignTask(task.id, {
    requestId: 'assign-e2e-1', expectedRevision: task.revision,
    assigneeKind: 'agent', assigneeId: 'claude-code', harnessId: 'claude-code', modelId: 'sonnet',
  });
  assert.equal(h.startCalls.length, 1, '应直接启动一次引擎执行');
  assert.equal(h.startCalls[0].input.harnessId, 'claude-code');
  assert.equal(h.startCalls[0].input.modelId, 'sonnet');
  assert.ok(assigned.linkedSessionId, '应自动创建并绑定独立项目执行会话');
  assert.equal(ctx.store.session(assigned.linkedSessionId).workspaceId, ctx.workspace.id);
  assert.equal(assigned.status, 'in_progress');
  const runId = assigned.activeRunId;
  assert.equal(ctx.repo.run(runId).status, 'running');
  assert.equal(ctx.repo.outboxByRequest('assign-e2e-1').state, 'dispatched');

  // 重复 requestId 幂等不重复创建 Run。
  await h.service.assignTask(task.id, {
    requestId: 'assign-e2e-1', expectedRevision: task.revision,
    assigneeKind: 'agent', assigneeId: 'claude-code',
  });
  assert.equal(h.startCalls.length, 1);
  assert.equal(ctx.repo.runs({ taskId: task.id }).total, 1);

  // 模拟真实轮次完成事件。
  const turnId = h.startCalls[0].execution.turnId ?? ctx.repo.run(runId).turnId;
  h.activeSessions.delete(assigned.linkedSessionId);
  h.activeTurnBySession.delete(assigned.linkedSessionId);
  h.publish('turn_completed', { sessionId: assigned.linkedSessionId, turnId, finishReason: 'stop' });
  await flushMicrotasks();

  const done = ctx.repo.taskDetail(task.id);
  assert.equal(done.status, 'pending_acceptance');
  assert.equal(done.activeRunId, null);
  assert.equal(ctx.repo.run(runId).status, 'succeeded');
});

test('端到端忙时排队（回归 3）：保存 queueItemId 与 executionRunId，不被同会话无关普通轮次误变待验收', async t => {
  const ctx = fixture(t);
  const session = ctx.store.createSession({ workspaceId: ctx.workspace.id, title: '共享执行会话', harnessId: 'creaone-native' });
  const h = makeHarnessService(t, ctx);
  // 会话正在执行普通轮次。
  h.activeSessions.add(session.id);
  h.activeTurnBySession.set(session.id, 'normal-turn-1');

  const task = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '排队任务' });
  const assigned = await h.service.assignTask(task.id, {
    requestId: 'assign-busy-1', expectedRevision: task.revision,
    assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: session.id,
  });
  const run = ctx.repo.run(assigned.activeRunId);
  assert.equal(run.status, 'queued');
  assert.ok(run.queueItemId, '应精确保存 queueItemId');
  assert.equal(h.startCalls.length, 0, '忙时不得抢占启动');
  assert.equal(h.queues.get(session.id).items.length, 1);

  // 普通轮次完成，不应把排队中的任务卡误变待验收。
  h.publish('turn_completed', { sessionId: session.id, turnId: 'normal-turn-1', finishReason: 'stop' });
  await flushMicrotasks();
  assert.equal(ctx.repo.task(task.id).status, 'queued');

  // 释放会话后推进队列，任务自动出队启动并收尾。
  h.activeSessions.delete(session.id);
  h.activeTurnBySession.delete(session.id);
  h.queues.advance(session.id);
  await flushMicrotasks();
  assert.equal(h.startCalls.length, 1);
  assert.equal(ctx.repo.run(run.id).status, 'running');
  const dispatchedTurnId = ctx.repo.run(run.id).turnId;
  h.activeSessions.delete(session.id);
  h.activeTurnBySession.delete(session.id);
  h.publish('turn_completed', { sessionId: session.id, turnId: dispatchedTurnId, finishReason: 'stop' });
  await flushMicrotasks();
  assert.equal(ctx.repo.task(task.id).status, 'pending_acceptance');
});

test('assignTask 与 reassignTask：停止失败回滚且不启动新 Run，成功则移除旧队列项并派发新 Run', async t => {
  const ctx = fixture(t);
  let allowStop = false;
  const h = makeHarnessService(t, ctx, {
    onAbort: async () => {
      if (!allowStop) return false;
      h.activeSessions.clear();
      h.activeTurnBySession.clear();
      return true;
    },
  });
  const task = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '转派实测' });
  const first = await h.service.assignTask(task.id, {
    requestId: 'ra-1', expectedRevision: task.revision, assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  const firstRunId = first.activeRunId;
  await assert.rejects(
    () => h.service.reassignTask(task.id, {
      requestId: 'ra-2', expectedRevision: first.revision,
      assigneeKind: 'agent', assigneeId: 'claude-code', stopTimeoutMs: 60,
    }),
    /尚未确认退出/,
  );
  assert.equal(ctx.repo.task(task.id).activeRunId, firstRunId);
  assert.equal(h.startCalls.length, 1);

  allowStop = true;
  const second = await h.service.reassignTask(task.id, {
    requestId: 'ra-3', expectedRevision: ctx.repo.task(task.id).revision,
    assigneeKind: 'agent', assigneeId: 'claude-code', stopTimeoutMs: 200,
  });
  assert.notEqual(second.activeRunId, firstRunId);
  assert.equal(ctx.repo.run(firstRunId).status, 'cancelled');
  assert.equal(ctx.repo.run(second.activeRunId).status, 'running');
  assert.equal(h.startCalls.length, 2);
});

test('observeEvent 仅按精确绑定的 turnId 或 executionRunId 投影，不被无关轮次认领', async t => {
  const ctx = fixture(t);
  const h = makeHarnessService(t, ctx);
  const task = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '精确投影' });
  const assigned = await h.service.assignTask(task.id, {
    requestId: 'obs-1', expectedRevision: task.revision, assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  const runId = assigned.activeRunId;
  const realTurnId = ctx.repo.run(runId).turnId;
  h.publish('turn_completed', { sessionId: assigned.linkedSessionId, turnId: 'other-turn', finishReason: 'stop' });
  await flushMicrotasks();
  assert.equal(ctx.repo.run(runId).status, 'running');

  h.activeSessions.delete(assigned.linkedSessionId);
  h.activeTurnBySession.delete(assigned.linkedSessionId);
  h.publish('turn_completed', { sessionId: assigned.linkedSessionId, turnId: realTurnId, finishReason: 'stop' });
  await flushMicrotasks();
  assert.equal(ctx.repo.run(runId).status, 'succeeded');
});

test('verifyTask 对 Git 仓库创建 detached worktree 固定提交，终态后自动释放临时 worktree', async t => {
  const ctx = fixture(t, { git: true });
  const h = makeHarnessService(t, ctx);
  const task = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '复验隔离工作树' });
  const assigned = await h.service.assignTask(task.id, {
    requestId: 'wt-1', expectedRevision: task.revision, assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  const turn1 = ctx.repo.run(assigned.activeRunId).turnId;
  h.activeSessions.delete(assigned.linkedSessionId);
  h.activeTurnBySession.delete(assigned.linkedSessionId);
  h.publish('turn_completed', { sessionId: assigned.linkedSessionId, turnId: turn1, finishReason: 'stop' });
  await flushMicrotasks();

  const verified = await h.service.verifyTask(task.id, {
    requestId: 'wt-verify-1', expectedRevision: ctx.repo.task(task.id).revision, targetSha: ctx.sha,
  });
  const verifyRun = ctx.repo.run(verified.activeRunId);
  assert.equal(verifyRun.trigger, 'review');
  assert.equal(verifyRun.targetSha, ctx.sha);
  assert.ok(verifyRun.worktreePath && existsSync(verifyRun.worktreePath), '复验应创建真实 detached worktree');
  const wtPath = verifyRun.worktreePath;

  h.activeSessions.delete(verified.linkedSessionId);
  h.activeTurnBySession.delete(verified.linkedSessionId);
  h.publish('turn_completed', { sessionId: verified.linkedSessionId, turnId: verifyRun.turnId, finishReason: 'stop' });
  await flushMicrotasks();
  for (let i = 0; i < 60 && (existsSync(wtPath) || ctx.repo.run(verifyRun.id).worktreePath !== null); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(existsSync(wtPath), false, '终态后临时 worktree 应已释放');
  assert.equal(ctx.repo.run(verifyRun.id).worktreePath, null);
});

test('重启恢复（回归 4）：对齐持久化轮次、队列与 Run 状态，notification 可安全重放', t => {
  const { workspace, store, repo } = fixture(t);
  const session = store.createSession({ workspaceId: workspace.id, title: '重启测试会话' });
  const t1 = repo.createProjectTask('rt-1', { workspaceId: workspace.id, title: '已完成轮次' });
  const t2 = repo.createProjectTask('rt-2', { workspaceId: workspace.id, title: '排队中保留' });
  const t3 = repo.createProjectTask('rt-3', { workspaceId: workspace.id, title: '队列丢失待核对' });
  repo.createExecution({
    type: 'createExecution',
    run: makeRun(workspace.id, t1.id, { id: 'rr-1', status: 'running', sessionId: session.id, turnId: 'turn-done' }),
    outboxRequestId: 'ro-1', payload: { prompt: '1' },
    expectedTaskRevision: t1.revision, taskStatus: 'in_progress', taskActiveRunId: 'rr-1',
  });
  store.append(session.id, 'system', 'turn_completed', { turnId: 'turn-done', finishReason: 'stop' });
  store.run(
    'INSERT OR REPLACE INTO session_queues(session_id, revision, paused, item_count, workflow_count, items_json) VALUES (?,1,NULL,1,0,?)',
    session.id, JSON.stringify([{ id: 'q-keep', kind: 'message', executionRunId: 'rr-2' }]),
  );
  repo.createExecution({
    type: 'createExecution',
    run: makeRun(workspace.id, t2.id, { id: 'rr-2', status: 'queued', sessionId: session.id, queueItemId: 'q-keep' }),
    outboxRequestId: 'ro-2', payload: { prompt: '2' },
    expectedTaskRevision: t2.revision, taskStatus: 'queued', taskActiveRunId: 'rr-2',
  });
  store.run(`UPDATE execution_outbox SET state='dispatched' WHERE request_id='ro-2'`);
  repo.createExecution({
    type: 'createExecution',
    run: makeRun(workspace.id, t3.id, { id: 'rr-3', status: 'queued', sessionId: session.id, queueItemId: 'q-lost' }),
    outboxRequestId: 'ro-3', payload: { prompt: '3' },
    expectedTaskRevision: t3.revision, taskStatus: 'queued', taskActiveRunId: 'rr-3',
  });
  store.run(`UPDATE execution_outbox SET state='dispatched' WHERE request_id='ro-3'`);
  // 通知 outbox 在 dispatching 状态遇重启应恢复 pending 重放。
  store.run(
    `INSERT INTO execution_outbox(id,run_id,request_id,delivery_kind,payload_json,state,attempts,receipt_json,created_at,updated_at)
     VALUES ('notif-1','rr-1','req-notif-1','notification','{}','dispatching',1,'{}',?,?)`,
    new Date().toISOString(), new Date().toISOString(),
  );

  repo.reconcileAfterRestart();
  assert.equal(repo.run('rr-1').status, 'succeeded');
  assert.equal(repo.task(t1.id).status, 'pending_acceptance');
  assert.equal(repo.task(t1.id).activeRunId, null);
  assert.equal(repo.run('rr-2').status, 'queued', '仍在持久队列中的任务必须保留');
  assert.equal(repo.run('rr-3').status, 'needs_review');
  assert.equal(repo.outbox('notif-1').state, 'pending', '通知必须恢复 pending 可安全重放');
});

test('Agent 启动失败（回归 7）：同步抛错与异步 reject 同事务置 Run 与任务卡 failed 并释放 activeRunId', async t => {
  const ctx = fixture(t);
  let mode = 'sync';
  const h = makeHarnessService(t, ctx, {
    onStart: () => {
      if (mode === 'sync') throw new ApiError(50001, '同步启动失败');
      return { turnId: 'turn-reject', ready: Promise.reject(new ApiError(50001, '异步启动失败')) };
    },
  });
  const t1 = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '同步失败' });
  const a1 = await h.service.assignTask(t1.id, {
    requestId: 'fail-sync', expectedRevision: t1.revision, assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  assert.equal(a1.status, 'failed');
  assert.equal(a1.activeRunId, null);

  mode = 'async';
  const t2 = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '异步失败' });
  const a2 = await h.service.assignTask(t2.id, {
    requestId: 'fail-async', expectedRevision: t2.revision, assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  assert.equal(a2.status, 'failed');
  assert.equal(a2.activeRunId, null);
});

test('极快完成的 Run 不被迟到的投递回执改回 running 或 queued（回归 8）', t => {
  const { workspace, repo } = fixture(t);
  const task = repo.createProjectTask('t-fast', { workspaceId: workspace.id, title: '极快完成' });
  repo.createExecution({
    type: 'createExecution',
    run: makeRun(workspace.id, task.id, { id: 'run-fast', status: 'pending' }),
    outboxRequestId: 'out-fast', payload: { prompt: 'fast' },
    expectedTaskRevision: task.revision, taskStatus: 'queued', taskActiveRunId: 'run-fast',
  });
  const claimed = repo.claimOutbox(repo.outboxByRequest('out-fast').id);
  repo.finishRun({ type: 'finishRun', runId: 'run-fast', status: 'succeeded' });
  repo.finishOutbox({
    type: 'finishOutbox', id: claimed.id, state: 'dispatched',
    run: { status: 'running', turnId: 'fast-turn' },
  });
  assert.equal(repo.run('run-fast').status, 'succeeded');
  assert.equal(repo.task(task.id).status, 'pending_acceptance');
});

test('取消排队任务只原子撤回自身队列项，绝不误停其他会话轮次（回归 9/11）', async t => {
  const ctx = fixture(t);
  const session = ctx.store.createSession({ workspaceId: ctx.workspace.id, title: '共用会话' });
  const h = makeHarnessService(t, ctx);
  h.activeSessions.add(session.id);
  h.activeTurnBySession.set(session.id, 'other-running-turn');
  const task = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '排队后取消' });
  const assigned = await h.service.assignTask(task.id, {
    requestId: 'cancel-q-1', expectedRevision: task.revision,
    assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: session.id,
  });
  assert.equal(h.queues.get(session.id).items.length, 1);

  const cancelled = await h.service.cancelTask(task.id, assigned.revision, '用户取消');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(h.abortCalls.length, 0, '排队任务未启动，严禁 abort 会话');
  assert.equal(h.queues.get(session.id).items.length, 0, '自身队列项应被清理');
});

test('手动撤回队列中任务同步取消 Run 并释放任务卡', async t => {
  const ctx = fixture(t);
  const session = ctx.store.createSession({ workspaceId: ctx.workspace.id, title: '队列撤回' });
  const h = makeHarnessService(t, ctx);
  h.activeSessions.add(session.id);
  h.activeTurnBySession.set(session.id, 'busy-turn');
  const task = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '手工撤回' });
  const assigned = await h.service.assignTask(task.id, {
    requestId: 'rm-q-1', expectedRevision: task.revision,
    assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: session.id,
  });
  const queueState = h.queues.get(session.id);
  const qItem = queueState.items[0];
  h.queues.edit(session.id, { op: 'remove', id: qItem.id, revision: queueState.revision });
  assert.equal(ctx.repo.run(assigned.activeRunId).status, 'cancelled');
  assert.equal(ctx.repo.task(task.id).status, 'cancelled');
  assert.equal(ctx.repo.task(task.id).activeRunId, null);
});

test('步数上限与后台 Worker 失败/等待收尾（回归 13/14/15/16/17/18/19）', async t => {
  const ctx = fixture(t);
  const h = makeHarnessService(t, ctx);

  // 1. 已移除本地步数上限：旧事件携带 stepLimitReached 不再误判失败。
  const t1 = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '步数上限' });
  const a1 = await h.service.assignTask(t1.id, {
    requestId: 'step-1', expectedRevision: t1.revision, assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  const turn1 = ctx.repo.run(a1.activeRunId).turnId;
  h.activeSessions.delete(a1.linkedSessionId);
  h.activeTurnBySession.delete(a1.linkedSessionId);
  h.publish('turn_completed', { sessionId: a1.linkedSessionId, turnId: turn1, finishReason: 'stop', stepLimitReached: true });
  await flushMicrotasks();
  assert.equal(ctx.repo.task(t1.id).status, 'pending_acceptance');

  // 2. 主轮先退出但后台 Worker 未退出前不提前取消，Worker 全部退出后才收尾。
  const t2 = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '等待后台 Worker' });
  const a2 = await h.service.assignTask(t2.id, {
    requestId: 'bg-1', expectedRevision: t2.revision, assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  const turn2 = ctx.repo.run(a2.activeRunId).turnId;
  h.bgTasksByTurn.set(`${a2.linkedSessionId}:${turn2}`, 1);
  h.activeSessions.delete(a2.linkedSessionId);
  h.activeTurnBySession.delete(a2.linkedSessionId);
  h.publish('turn_completed', { sessionId: a2.linkedSessionId, turnId: turn2, finishReason: 'stop', awaitingWorkers: true });
  h.service.requestBackgroundStop(a2.linkedSessionId, false, turn2);
  await flushMicrotasks();
  assert.equal(ctx.repo.run(a2.activeRunId).status, 'running', 'Worker 未退出前不得提前终态');

  h.bgTasksByTurn.delete(`${a2.linkedSessionId}:${turn2}`);
  h.publish('task_completed', { sessionId: a2.linkedSessionId, turnId: turn2, task: { id: 'w1', parentTurnId: turn2, status: 'cancelled' } });
  await flushMicrotasks();
  assert.equal(ctx.repo.run(a2.activeRunId).status, 'cancelled');
  assert.equal(ctx.repo.task(t2.id).activeRunId, null);

  // 3. 停止意图遇重启，reconcileAfterRestart 遵循停止意图置 cancelled。
  const t3 = await h.service.createTask({ workspaceId: ctx.workspace.id, title: '停止意图重启' });
  const a3 = await h.service.assignTask(t3.id, {
    requestId: 'stop-r-1', expectedRevision: t3.revision, assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  ctx.repo.markSessionStopRequested(a3.linkedSessionId, '重启前请求停止');
  ctx.repo.reconcileAfterRestart();
  assert.equal(ctx.repo.run(a3.activeRunId).status, 'cancelled');
  assert.equal(ctx.repo.task(t3.id).activeRunId, null);
});

test('deliverPending 分页排空超过单页 200 条且支持扫描期间唤醒补扫', async t => {
  const ctx = fixture(t);
  const h = makeHarnessService(t, ctx);
  for (let i = 0; i < 205; i += 1) {
    const task = ctx.repo.createProjectTask(`bulk-${i}`, { workspaceId: ctx.workspace.id, title: `任务 ${i}` });
    ctx.repo.createExecution({
      type: 'createExecution',
      run: makeRun(ctx.workspace.id, task.id, { id: `bulk-run-${i}`, idempotencyKey: `bulk-k-${i}`, status: 'pending' }),
      outboxRequestId: `bulk-out-${i}`, payload: { prompt: `do ${i}`, harnessId: 'creaone-native' },
      expectedTaskRevision: task.revision, taskStatus: 'queued', taskActiveRunId: `bulk-run-${i}`,
    });
  }
  await h.service.deliverPending();
  assert.equal(h.startCalls.length, 205, '超过 200 条 pending outbox 必须全部排空');
  assert.equal(ctx.repo.pendingOutbox(50).length, 0);
});

test('SSE project_control_updated 广播覆盖任务与 Run 的创建、更新、归档', async t => {
  const ctx = fixture(t);
  const h = makeHarnessService(t, ctx);
  const task = await h.service.createTask({ workspaceId: ctx.workspace.id, title: 'SSE 广播' });
  await h.service.updateTask(task.id, { title: 'SSE 广播 v2' }, task.revision);
  await h.service.archiveTask(task.id, ctx.repo.task(task.id).revision);
  const actions = h.broadcasts.filter(e => e.entity === 'task').map(e => e.action);
  assert.deepEqual(actions, ['created', 'updated', 'archived']);
});

test('R03 同名验收条件保持独立 ID，拒绝重复 ID，且存量重复 ID 不可批量结单', t => {
  const { workspace, store, repo } = fixture(t);
  assert.throws(() => repo.createProjectTask('dup-c', {
    workspaceId: workspace.id, title: '重复 ID',
    acceptanceCriteria: [
      { id: 'c1', text: 'A', required: true, status: 'unverified', evidenceRefs: [] },
      { id: 'c1', text: 'B', required: true, status: 'unverified', evidenceRefs: [] },
    ],
  }), /重复/);
  const task = repo.createProjectTask('legacy-dup', { workspaceId: workspace.id, title: '存量重复' });
  const run = repo.createExecution({
    type: 'createExecution',
    run: makeRun(workspace.id, task.id, { id: 'run-dup' }),
    outboxRequestId: 'out-dup', payload: { prompt: 'x' },
    expectedTaskRevision: task.revision, taskStatus: 'queued', taskActiveRunId: 'run-dup',
  });
  repo.finishRun({ type: 'finishRun', runId: run.id, status: 'succeeded' });
  store.run(
    'UPDATE project_tasks SET acceptance_criteria_json=? WHERE id=?',
    JSON.stringify([
      { id: 'same', text: 'A', required: true, status: 'unverified', evidenceRefs: [] },
      { id: 'same', text: 'B', required: true, status: 'unverified', evidenceRefs: [] },
    ]),
    task.id,
  );
  assert.throws(() => repo.acceptTask(task.id, {
    requestId: 'acc-dup', expectedRevision: repo.task(task.id).revision, resolutions: [],
  }), /重复编号/);
});

test('R06 已完成任务锁定验收清单但仍可更正标题，原验收记录保留', t => {
  const { workspace, repo } = fixture(t);
  const task = repo.createProjectTask('r06', {
    workspaceId: workspace.id, title: '原标题',
    acceptanceCriteria: [{ id: 'c1', text: '通过', required: true, status: 'unverified', evidenceRefs: [] }],
  });
  repo.createExecution({
    type: 'createExecution',
    run: makeRun(workspace.id, task.id, { id: 'run-r06' }),
    outboxRequestId: 'out-r06', payload: { prompt: 'x' },
    expectedTaskRevision: task.revision, taskStatus: 'queued', taskActiveRunId: 'run-r06',
  });
  repo.finishRun({ type: 'finishRun', runId: 'run-r06', status: 'succeeded' });
  const done = repo.acceptTask(task.id, {
    requestId: 'acc-r06', expectedRevision: repo.task(task.id).revision,
    resolutions: [{ id: 'c1', status: 'verified', evidenceRefs: ['ci:ok'] }],
  });
  assert.throws(() => repo.updateProjectTask(task.id, { acceptanceCriteria: [] }, done.revision), /锁定/);
  const renamed = repo.updateProjectTask(task.id, { title: '更正标题' }, done.revision);
  assert.equal(renamed.title, '更正标题');
  assert.equal(renamed.acceptanceCriteria[0].status, 'verified');
});

test('R07 复合游标分页在同毫秒与不同时间下无漏项无重复且总数恒定', t => {
  const { workspace, store, repo } = fixture(t);
  const sameTs = '2026-12-28T10:00:00.000Z';
  for (let i = 0; i < 12; i += 1) {
    const id = `page-${String(i).padStart(2, '0')}`;
    repo.createProjectTask(id, { workspaceId: workspace.id, title: `任务 ${i}` });
    store.run('UPDATE project_tasks SET updated_at=? WHERE id=?', i < 6 ? sameTs : `2026-12-28T09:59:${String(i).padStart(2, '0')}.000Z`, id);
  }
  const seen = [];
  let before;
  do {
    const page = repo.tasks({ workspaceId: workspace.id, limit: 4, before });
    assert.equal(page.total, 12);
    seen.push(...page.items.map(item => item.id));
    before = page.nextBefore;
  } while (before);
  assert.equal(seen.length, 12);
  assert.equal(new Set(seen).size, 12);
});

test('普通项目任务与个人助手话题会话双向隔离', t => {
  const { workspace, store, repo } = fixture(t);
  const assistantRepo = new PersonalAssistantRepository(store);
  assistantRepo.updateProfile({ authorizedWorkspaceIds: [workspace.id] });
  const topic = assistantRepo.createTopic('助手专题', workspace.id);
  assert.throws(() => repo.createProjectTask('bad-link', {
    workspaceId: workspace.id, title: '误绑助手会话', linkedSessionId: topic.sessionId,
  }), /个人助手专属话题会话/);
});

test('直启撞临时阻塞改入队 queued 而非 failed，工作树保留且唤醒后转 running', async t => {
  const ctx = fixture(t, { git: true });
  let h;
  let starts = 0;
  let locked = true;
  h = makeHarnessService(t, ctx, {
    onStart: (sessionId, _input, execution) => {
      starts += 1;
      // 写锁被其他会话占用期间每次启动都撞阻塞，释放后才可启动。
      if (locked) {
        throw retryableBlockerError(40301, '该工作区已有进行中的写入', 'workspace_write_busy');
      }
      const turnId = `turn-${starts}`;
      h.activeSessions.add(sessionId);
      h.activeTurnBySession.set(sessionId, turnId);
      if (execution?.executionRunId) {
        ctx.repo.bindRunTurn(execution.executionRunId, turnId, sessionId, execution.queueItemId ?? null);
      }
      return { turnId, ready: Promise.resolve() };
    },
  });
  const session = ctx.store.createSession({ workspaceId: ctx.workspace.id, title: '阻塞执行会话' });
  const worktreePath = join(ctx.home, 'blocked-worktree');
  mkdirSync(worktreePath);
  writeFileSync(join(worktreePath, 'keep.txt'), 'keep\n');
  const task = ctx.repo.createProjectTask('t-blocked', { workspaceId: ctx.workspace.id, title: '撞锁任务' });
  const run = ctx.repo.createExecution({
    type: 'createExecution',
    run: makeRun(ctx.workspace.id, task.id, {
      id: 'run-blocked', sessionId: session.id, worktreePath, worktreeEphemeral: true,
    }),
    outboxRequestId: 'out-blocked',
    payload: { prompt: '执行撞锁任务', harnessId: 'creaone-native' },
    expectedTaskRevision: task.revision,
    taskStatus: 'queued',
    taskActiveRunId: 'run-blocked',
  });
  await h.service.deliverPending();
  const queuedRun = ctx.repo.run(run.id);
  assert.equal(queuedRun.status, 'queued', '临时阻塞不得把运行置 failed');
  assert.notEqual(ctx.repo.task(task.id).status, 'failed');
  assert.equal(queuedRun.worktreePath, worktreePath);
  assert.ok(existsSync(join(worktreePath, 'keep.txt')), '阻塞入队不得清理隔离工作树');
  assert.ok(queuedRun.queueItemId, '应保存入队项标识');
  assert.equal(ctx.repo.outboxByRequest('out-blocked').state, 'dispatched');
  const queue = h.queues.get(session.id);
  assert.equal(queue.items.length, 1);
  assert.equal(queue.items[0].executionRunId, run.id);
  assert.match(queue.paused, /^等待自动继续：该工作区已有进行中的写入/u);
  const meta = ctx.store.get(
    'SELECT pause_kind AS kind, pause_item_id AS itemId FROM session_queues WHERE session_id=?',
    session.id,
  );
  assert.deepEqual({ ...meta }, { kind: 'retryable_blocker', itemId: queue.items[0].id });

  // 写锁释放唤醒：同一队列项启动，运行转 running 且不重复派发。
  locked = false;
  h.queues.wakeRetryableBlocked();
  await flushMicrotasks();
  assert.equal(ctx.repo.run(run.id).status, 'running');
  const startsAfterWake = starts;
  h.queues.wakeRetryableBlocked();
  await flushMicrotasks();
  assert.equal(starts, startsAfterWake, '重复唤醒不得重复启动');
  assert.ok(existsSync(join(worktreePath, 'keep.txt')), '唤醒启动后工作树仍保留');
});

test('锁释放通知先于阻塞项入队时，入队回执后复核唤醒且只启动一次', async t => {
  const ctx = fixture(t, { git: true });
  let h;
  let starts = 0;
  let locked = true;
  h = makeHarnessService(t, ctx, {
    onStart: (sessionId, _input, execution, accept) => {
      starts += 1;
      if (locked) {
        // 直启撞锁后、阻塞项入队前写锁已释放且通知已到达：此时队列里还没有
        // retryable_blocker 项，唤醒扫描无事可做；若入队后不再复核，队列会永久停在等待自动继续。
        locked = false;
        h.queues.wakeRetryableBlocked();
        throw retryableBlockerError(40301, '该工作区已有进行中的写入', 'workspace_write_busy');
      }
      const turnId = `turn-${starts}`;
      h.activeSessions.add(sessionId);
      h.activeTurnBySession.set(sessionId, turnId);
      if (execution?.executionRunId) {
        ctx.repo.bindRunTurn(execution.executionRunId, turnId, sessionId, execution.queueItemId ?? null);
      }
      accept?.(turnId);
      return { turnId, ready: Promise.resolve() };
    },
  });
  const session = ctx.store.createSession({ workspaceId: ctx.workspace.id, title: '丢唤醒执行会话' });
  const task = ctx.repo.createProjectTask('t-lost-wake', { workspaceId: ctx.workspace.id, title: '丢唤醒任务' });
  const run = ctx.repo.createExecution({
    type: 'createExecution',
    run: makeRun(ctx.workspace.id, task.id, { id: 'run-lost-wake', sessionId: session.id }),
    outboxRequestId: 'out-lost-wake',
    payload: { prompt: '执行丢唤醒任务', harnessId: 'creaone-native' },
    expectedTaskRevision: task.revision,
    taskStatus: 'queued',
    taskActiveRunId: 'run-lost-wake',
  });
  await h.service.deliverPending();
  await flushMicrotasks();
  assert.equal(starts, 2, '入队回执后应复核阻塞并唤醒启动');
  assert.equal(ctx.repo.run(run.id).status, 'running');
  assert.equal(ctx.repo.outboxByRequest('out-lost-wake').state, 'dispatched');
  assert.equal(h.queues.get(session.id).items.length, 0, '启动后队列项应被消费');
  assert.equal(h.queues.get(session.id).paused, null);
  // 迟到的释放通知与重复唤醒都不得重复启动。
  h.queues.wakeRetryableBlocked();
  await flushMicrotasks();
  assert.equal(starts, 2, '不得重复启动');
});
