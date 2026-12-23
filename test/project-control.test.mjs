import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';
import { ProjectControlRepository } from '../src/storage/project-control-repository.ts';
import { buildMemoryContext } from '../src/runtime/memory-context.ts';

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
  assert.equal(repository.run(first.id).status, 'stopping_for_reassign');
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
  repository.finishRun({ type: 'finishRun', runId: second.id, status: 'succeeded' });
  assert.equal(repository.schedule(schedule.id).lastSuccessfulCursor, cursorSha);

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
