import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { workflowDeliveryEvidence } from '../common/workflow-delivery.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { WorkflowPipelineEngine } from '../src/runtime/workflow-pipeline.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { ApiError } from '../src/shared/errors.ts';
import { Store } from '../src/storage/db.ts';
import { GitWorktrees } from '../src/storage/git-worktrees.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';
import {
  issue, review, reviewWithoutChanges, plan, sharedReviewHarness, fixture,
  terminal, successfulProjectAction, saveRoute, saveChecks, restoreInterruptedRun,
} from './fixtures/workflow-pipeline-fixture.mjs';

test('继续或重跑进行中可以中止且请求会返回，关闭运行时不会挂起', { timeout: 60000 }, async t => {
  let hold;
  let reviews = 0;
  const f = await fixture(t, async context => {
    const key = context.task.split('\n', 1)[0];
    const text = key.startsWith('[planning/') ? plan
      : key.startsWith('[reviewing/') ? hold ? await hold.promise : ++reviews === 1 ? review(issue('backend')) : review()
        : '完成';
    // 被中止或关闭后连接可能已断开，此时不再写响应。
    return context.res.destroyed ? false : text;
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  const { data: started } = await f.launch('验证进行中中止');
  const halted = await f.latest(item => item.id === started.id && terminal(item));
  assert.equal(halted.haltReason, 'max_rounds_exceeded');
  const stalled = () => f.latest(item => item.id === started.id && item.status === 'reviewing');
  const abort = () => Promise.race([f.api(f.workflow + started.id + '/abort', 'POST', {}), delay(8000, undefined, { ref: false })]);

  // 继续运行卡在审测：中止请求要能返回。
  hold = Promise.withResolvers();
  const continuing = f.api(f.workflow + started.id + '/continue', 'POST', { extraRounds: 1 });
  await stalled();
  const aborted = await abort();
  assert.notEqual(aborted, null, '继续运行期间的中止请求没有返回');
  assert.equal(aborted.data.aborted, true);
  assert.ok(!(await f.api(f.path + '/tasks')).data.some(task => task.status === 'running'), '继续停止后仍有 Worker 运行');
  hold.resolve(review());
  assert.equal((await continuing).data.status, 'cancelled');

  // 重跑卡在审测：中止后运行回到重跑前的终态，结果里标明重跑已中止。
  hold = Promise.withResolvers();
  const retrying = f.api(f.workflow + started.id + '/stages/reviewer/retry', 'POST', {});
  await stalled();
  const retriedAbort = await abort();
  assert.notEqual(retriedAbort, null, '重跑期间的中止请求没有返回');
  assert.equal(retriedAbort.data.aborted, true);
  assert.ok(!(await f.api(f.path + '/tasks')).data.some(task => task.status === 'running'), '重跑停止后仍有 Worker 运行');
  hold.resolve(review());
  const retried = await retrying;
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.run.status, 'cancelled');
  assert.equal(retried.data.retryError, '重跑已中止');

  // 重跑进行中关闭运行时：关闭流程会等待这次重跑退出，不能挂起。
  hold = Promise.withResolvers();
  void f.api(f.workflow + started.id + '/stages/reviewer/retry', 'POST', {}).catch(() => null);
  await stalled();
  await Promise.race([f.restart(), delay(15_000, undefined, { ref: false }).then(() => { throw new Error('重跑进行中关闭运行时挂起'); })]);
  hold.resolve(review());
});

test('同一会话的继续、启动和阶段重跑只能有一个执行体', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-workflow-slot-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const run = store.createWorkflowRun({
    sessionId, workspaceId: PERSONAL_WORKSPACE_ID, turnId: 'turn-slot', mode: 'full', prompt: '独占继续',
    status: 'halted', currentPhase: 'halted', maxRounds: 1,
    profileSnapshot: store.orchestrationProfile(), graphSnapshot: undefined, activeEdgeIds: [], loopTriggered: false,
  });
  store.updateWorkflowRun(run.id, {
    specMd: '# 规格书\n实现。', tasksMd: '# 任务\n实现。', haltReason: 'max_rounds_exceeded',
    reviews: [{
      round: 1, passed: false, summary: '需要返工', issues: [issue('backend')],
      startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    }],
  });
  const pipeline = new WorkflowPipelineEngine({
    store, orchestrator: { abortSessionTasks: async () => {} }, assertSessionIdle: () => {},
    publish: () => {}, registry: { has: () => true },
  });
  let pauseReview = true;
  let reviewEntries = 0;
  let entered = Promise.withResolvers();
  let release = Promise.withResolvers();
  pipeline.reviewReuseState = async () => {
    reviewEntries += 1;
    entered.resolve();
    if (pauseReview) await release.promise;
    return 'unverified';
  };

  const first = pipeline.continueRun(run.id, 1);
  await entered.promise;
  assert.equal(pipeline.hasActiveRun(sessionId), true);
  assert.equal(reviewEntries, 1);
  await assert.rejects(pipeline.continueRun(run.id, 1), error => error.code === 40301);
  await assert.rejects(pipeline.start(sessionId, { prompt: '竞争启动' }), error => error.code === 40301);
  await assert.rejects(pipeline.retryStage(run.id, 'reviewer'), error => error.code === 40301);
  assert.equal(reviewEntries, 1, '竞争请求不能进入第二次前置复核');

  await pipeline.abortSessionRuns(sessionId);
  await assert.rejects(first, error => error.name === 'AbortError');
  assert.equal(pipeline.hasActiveRun(sessionId), false);

  // 取消后可以再次占位，旧请求的清理不能释放新请求的槽。
  pauseReview = true;
  entered = Promise.withResolvers();
  release = Promise.withResolvers();
  const second = pipeline.continueRun(run.id, 1);
  await entered.promise;
  assert.equal(pipeline.hasActiveRun(sessionId), true);
  await pipeline.abortSessionRuns(sessionId);
  await assert.rejects(second, error => error.name === 'AbortError');
  assert.equal(pipeline.hasActiveRun(sessionId), false);
});

test('重跑在标记运行中时写库失败，不会把会话留在有活跃流水线的状态', { timeout: 15000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-retry-write-failure-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const run = store.createWorkflowRun({ sessionId, workspaceId: PERSONAL_WORKSPACE_ID, turnId: 'turn-retry', mode: 'full', prompt: '重跑',
    status: 'completed', currentPhase: 'completed', maxRounds: 1, profileSnapshot: store.orchestrationProfile(),
    graphSnapshot: undefined, activeEdgeIds: [], loopTriggered: false });
  const settled = [];
  const pipeline = new WorkflowPipelineEngine({
    store, orchestrator: {}, assertSessionIdle: () => {}, publish: () => {}, registry: { has: () => true },
    onSettled: (id, status) => settled.push([id, status]),
  });
  const updateWorkflowRun = store.updateWorkflowRun.bind(store);
  let failures = 1;
  store.updateWorkflowRun = (id, patch) => {
    if (failures-- > 0) throw new Error('disk full');
    return updateWorkflowRun(id, patch);
  };

  // 写库只失败一次：重跑以失败结束，运行保持原终态，会话不再被判定为有活跃流水线。
  const result = await pipeline.retryStage(run.id, 'reviewer');
  assert.equal(result.run.status, 'completed');
  assert.equal(typeof result.retryError, 'string');
  assert.equal(pipeline.hasActiveRun(sessionId), false);
  assert.deepEqual(settled, [[sessionId, 'completed']]);
  // 持续失败时错误向上抛出，但活跃标记同样被清理。
  failures = Infinity;
  await assert.rejects(pipeline.retryStage(run.id, 'reviewer'), /disk full/u);
  assert.equal(pipeline.hasActiveRun(sessionId), false);
  assert.deepEqual(settled, [[sessionId, 'completed'], [sessionId, 'completed']]);
});

test('手动重跑审测发现重大问题后撤销旧通过结论并暂停交付', { timeout: 30000 }, async t => {
  let failing = false;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      return toolCount ? '已写入' : [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现内容',
      }]];
    }
    if (task.startsWith('[reviewing/')) return failing ? review(issue('backend', '手动复查发现重大问题')) : review();
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const { data: started } = await f.launch('重跑审测覆盖旧结论', { mode: 'full' });
  const done = await f.latest(run => run.id === started.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);

  failing = true;
  const retried = await f.api(f.workflow + started.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.run.status, 'halted');
  assert.equal(retried.data.run.haltReason, 'review_not_passed');
  assert.doesNotMatch(retried.data.run.finalReportMd, /流水线完成，审测通过/u);
  assert.deepEqual(retried.data.run.reviews.map(item => item.passed), [false]);
  assert.equal(retried.data.run.reviewAttempts?.length, 1);
  assert.equal(retried.data.run.reviewAttempts?.[0].passed, true);
  const history = await f.api(f.path + '/history');
  const reports = history.data.events.filter(event => (
    event.type === 'assistant_message' && event.payload.workflowRunId === started.id
  ));
  assert.equal(reports.length, 2, '推翻旧结论后必须向会话时间线追加更正报告');
  assert.notEqual(reports[0].payload.workflowAttemptId, reports[1].payload.workflowAttemptId);
  assert.match(reports[1].payload.content, /手动复查发现重大问题/u);
  assert.match(reports[1].payload.content, /未通过/u);
  assert.doesNotMatch(reports[1].payload.content, /流水线完成，审测通过/u);
});

test('拒绝计划后单独重跑审测不能绕过计划批准直接交付', { timeout: 30_000 }, async t => {
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) return reviewWithoutChanges('frontend', 'backend');
    return '完成';
  });
  await f.configure({ requirePlanApproval: true, useWorktreeForParallel: false, maxReviewRounds: 1 });
  const started = await f.launch('拒绝后重跑审测');
  assert.equal(started.code, 0, started.message);
  const waiting = await f.latest(run => run.id === started.data.id && run.status === 'awaiting_approval');
  assert.equal((await f.api(f.workflow + waiting.id + '/approve', 'POST', { decision: 'reject' })).code, 0);
  const rejected = await f.latest(run => run.id === waiting.id && terminal(run));
  assert.equal(rejected.haltReason, 'user_rejected');

  const retried = await f.api(f.workflow + waiting.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.run.status, 'halted');
  assert.equal(retried.data.run.haltReason, 'review_not_passed');
  assert.equal(retried.data.run.planApproval, null);
  assert.match(retried.data.run.errorMessage ?? '', /尚未获得批准/u);
});

test('已交付运行重跑规划并改变内容时归档旧审测并要求重新确认', { timeout: 60_000 }, async t => {
  let planningCalls = 0;
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) {
      planningCalls += 1;
      return planningCalls === 1 ? plan : plan.replace('实现工作流', '按新的约束实现工作流');
    }
    if (task.startsWith('[implementing/')) {
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现结果',
      }]];
    }
    if (task.startsWith('[reviewing/')) return review();
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('规划变化后重新确认');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(completed.reviews.at(-1).passed, true);
  assert.equal(completed.mergeState, 'completed');

  const retried = await f.api(f.workflow + completed.id + '/stages/planner/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  const changed = retried.data.run;
  assert.equal(changed.status, 'halted');
  assert.equal(changed.haltReason, 'plan_changed');
  assert.equal(changed.planVersion, (completed.planVersion ?? 0) + 1);
  assert.equal(changed.planApproval, null);
  assert.deepEqual(changed.reviews, []);
  assert.equal(changed.mergeState, 'idle');
  assert.equal(changed.mergeCompleted, 0);
  assert.equal(changed.mergeTotal, 0);
  assert.equal(changed.reviewAttempts?.at(-1)?.passed, true);
  assert.match(changed.reviewAttempts?.at(-1)?.reason ?? '', /旧审测结论作废/u);
  assert.match(changed.finalReportMd, /重新确认计划/u);
});

test('审测提示列出本轮改动文件，返工重新合并前合并状态回到未触发', { timeout: 60_000 }, async t => {
  let releaseFix;
  const fixGate = new Promise(resolve => { releaseFix = resolve; });
  const reviewPrompts = [];
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      const path = task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt';
      return [['write_file', { path, content: '初版实现' }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewPrompts.push(task);
      return task.startsWith('[reviewing/reviewer/1]') ? review(issue('backend')) : review();
    }
    if (task.startsWith('[fixing/backend/')) {
      if (!toolCount) await fixGate;
      return [['write_file', { path: 'backend.txt', content: '修复结果' }]];
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('审测范围与返工合并状态');
  assert.equal(started.code, 0, started.message);

  // 返工 Worker 仍在运行，上一轮完成的合并不能继续显示为当前轮次已完成。
  const fixing = await f.latest(run => run.id === started.data.id && run.status === 'fixing');
  assert.equal(fixing.mergeState, 'idle');
  assert.equal(fixing.mergeCompleted, 0);
  assert.equal(fixing.mergeTotal, 0);
  releaseFix();

  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.mergeState, 'completed');
  assert.ok(reviewPrompts.length >= 2);
  for (const prompt of reviewPrompts) {
    assert.match(prompt, /本次实现阶段记录的改动文件（共 2 个）/u);
    assert.match(prompt, /- `frontend\.txt`/u);
    assert.match(prompt, /- `backend\.txt`/u);
  }
});

test('返工时最新改动文件排在审测优先清单前面', { timeout: 60_000 }, async t => {
  const oldFiles = Array.from({ length: 40 }, (_, index) =>
    `old-${String(index + 1).padStart(2, '0')}.txt`);
  const reviewPrompts = [];
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return oldFiles.map(path => ['write_file', { path, content: '首轮实现' }]);
    }
    if (task.startsWith('[reviewing/')) {
      reviewPrompts.push(task);
      return task.startsWith('[reviewing/reviewer/1]') ? review(issue('frontend', '修复最新文件')) : review();
    }
    if (task.startsWith('[fixing/frontend/')) {
      return [['write_file', { path: 'latest.txt', content: '返工修复' }]];
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('最新返工文件优先审测清单', { mode: 'frontend_only' });
  assert.equal(started.code, 0, started.message);

  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.ok(reviewPrompts.length >= 2);
  const rerunPrompt = reviewPrompts.at(-1);
  assert.match(rerunPrompt, /本次实现阶段记录的改动文件（共 41 个）/u);
  assert.match(rerunPrompt, /- `latest\.txt`/u, '最新返工文件必须进入优先清单');
  assert.equal(oldFiles.filter(file => rerunPrompt.includes(`- \`${file}\``)).length, 39);
  assert.doesNotMatch(rerunPrompt, /- `old-40\.txt`/u, '40 个上限由最新文件优先占用');
  assert.match(rerunPrompt, /其余 1 个文件未列出/u);
});

test('计划批准写库失败可原样重试，发布事件失败也不阻止唤醒执行', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-approval-failure-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const run = store.createWorkflowRun({
    sessionId, workspaceId: PERSONAL_WORKSPACE_ID, turnId: 'turn-approval', mode: 'full', prompt: '批准失败回归',
    status: 'awaiting_approval', currentPhase: 'awaiting_approval', maxRounds: 1,
    profileSnapshot: { ...store.orchestrationProfile(), requirePlanApproval: true },
    graphSnapshot: undefined, activeEdgeIds: [], loopTriggered: false,
  });
  const publishFailure = new Error('event stream unavailable');
  const pipeline = new WorkflowPipelineEngine({
    store, orchestrator: {}, assertSessionIdle: () => {}, registry: { has: () => true },
    publish: () => { throw publishFailure; },
  });
  const approval = Promise.withResolvers();
  const execution = {
    run, context: { sessionId, turnId: run.turnId, masterHarness: PERSONAL_WORKSPACE_ID, depth: 0 },
    controller: new AbortController(), approval, done: Promise.withResolvers(),
  };
  pipeline.active.set(sessionId, execution);
  const updateWorkflowRun = store.updateWorkflowRun.bind(store);
  let failOnce = true;
  store.updateWorkflowRun = (id, patch) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('injected approval write failure');
    }
    return updateWorkflowRun(id, patch);
  };

  await assert.rejects(pipeline.approve(run.id, { decision: 'approve' }), /injected approval write failure/u);
  assert.equal(pipeline.active.get(sessionId)?.approval, approval);
  assert.equal(store.workflowRun(run.id).status, 'awaiting_approval');

  const approved = await pipeline.approve(run.id, { decision: 'approve' });
  assert.equal(approved.status, 'implementing');
  assert.equal(approved.planApproval?.version, 0);
  assert.equal(pipeline.active.get(sessionId)?.approval, undefined);
  pipeline.active.delete(sessionId);
});

test('流水线终态事务回滚时不通知队列按成功推进', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-terminal-transaction-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const run = store.createWorkflowRun({
    sessionId,
    workspaceId: PERSONAL_WORKSPACE_ID,
    turnId: 'turn-terminal',
    mode: 'full',
    prompt: '终态事务失败',
    status: 'reviewing',
    currentPhase: 'reviewing',
    maxRounds: 1,
    profileSnapshot: store.orchestrationProfile(),
    graphSnapshot: undefined,
    activeEdgeIds: [],
    loopTriggered: false,
  });
  const settled = [];
  const pipeline = new WorkflowPipelineEngine({
    store,
    orchestrator: {},
    assertSessionIdle: () => {},
    publish: () => {},
    registry: { has: () => true },
    onSettled: (id, status) => settled.push([id, status]),
  });
  const execution = {
    run,
    context: { sessionId, turnId: run.turnId, masterHarness: PERSONAL_WORKSPACE_ID, depth: 0 },
    controller: new AbortController(),
    done: Promise.withResolvers(),
    attemptId: 'attempt-terminal-failure',
  };
  pipeline.active.set(sessionId, execution);
  store.enqueueWorkflowChatDelivery = () => { throw new Error('injected delivery transaction failure'); };

  await assert.rejects(
    pipeline.finishExecution(execution, { status: 'completed' }),
    /injected delivery transaction failure/u,
  );
  assert.equal(store.workflowRun(run.id).status, 'reviewing');
  assert.equal(store.workflowChatDelivery(run.id, execution.attemptId), undefined);
  assert.deepEqual(settled, [[sessionId, 'failed']]);
  assert.equal(pipeline.active.has(sessionId), false);
});

test('整轮回滚只恢复已归属的工具写入，执行期间人工另存的文件会保留并列出', { timeout: 30000 }, async t => {
  const f = await fixture(t, ({ toolCount }) => {
    if (!toolCount) {
      writeFileSync(join(f.root, 'manual.txt'), '用户执行期间新建的草稿\n');
      writeFileSync(join(f.root, 'shared.txt'), '用户执行期间编辑的内容\n');
      return [['write_file', { path: 'in.txt', content: '模型写入\n' }]];
    }
    return '已完成';
  });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  writeFileSync(join(f.root, 'shared.txt'), '任务开始前的内容\n');
  const sent = await f.api(f.path + '/messages', 'POST', {
    content: '写一个文件', harnessId: 'creaone-native', modelId: 'primary',
  });
  assert.equal(sent.code, 0, sent.message);
  let checkpoint;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    checkpoint = (await f.api(f.path + '/checkpoints')).data?.find(item => item.turnId === sent.data.turnId);
    if (checkpoint) break;
    await delay(20);
  }
  assert.ok(checkpoint, '普通对话没有生成检查点');
  while (Date.now() < deadline) {
    const snap = await f.api(f.path + '/turn-input');
    if (snap.code === 0 && snap.data?.turn === null) break;
    await delay(20);
  }

  const reverted = await f.api(f.path + '/turns/' + sent.data.turnId + '/revert', 'POST', {});
  assert.equal(reverted.code, 0, reverted.message);
  assert.equal(reverted.data.reverted, true);
  assert.deepEqual(reverted.data.revertedFiles, ['in.txt']);
  assert.deepEqual(reverted.data.skippedFiles, [
    { filePath: 'manual.txt', reason: 'unowned' },
    { filePath: 'shared.txt', reason: 'unowned' },
  ]);
  assert.equal(reverted.data.partial, true);
  assert.equal(existsSync(join(f.root, 'in.txt')), false);
  assert.equal(readFileSync(join(f.root, 'manual.txt'), 'utf8'), '用户执行期间新建的草稿\n');
  assert.equal(readFileSync(join(f.root, 'shared.txt'), 'utf8'), '用户执行期间编辑的内容\n');
});

test('同轮普通文件与被 Git 忽略文件由普通快照一起回滚', { timeout: 30000 }, async t => {
  const f = await fixture(t, ({ toolCount }) => toolCount ? '已完成' : [
    ['write_file', { path: 'tracked.txt', content: '普通文件\n' }],
    ['write_file', { path: 'ignored.txt', content: '忽略文件\n' }],
  ]);
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  writeFileSync(join(f.root, '.gitignore'), 'ignored.txt\n');
  const sent = await f.api(f.path + '/messages', 'POST', {
    content: '同时写普通文件和忽略文件', harnessId: 'creaone-native', modelId: 'primary',
  });
  assert.equal(sent.code, 0, sent.message);
  const deadline = Date.now() + 10_000;
  let checkpoint;
  while (Date.now() < deadline) {
    const snapshots = (await f.api(f.path + '/snapshots')).data ?? [];
    checkpoint = (await f.api(f.path + '/checkpoints')).data?.find(item => item.turnId === sent.data.turnId);
    if (checkpoint && snapshots.some(item => item.turnId === sent.data.turnId && item.filePath === 'ignored.txt')) break;
    await delay(20);
  }
  assert.ok(checkpoint, '普通对话没有生成检查点');
  assert.ok(existsSync(join(f.root, 'tracked.txt')));
  assert.ok(existsSync(join(f.root, 'ignored.txt')));
  const idleDeadline = Date.now() + 10_000;
  while (Date.now() < idleDeadline) {
    const snap = await f.api(f.path + '/turn-input');
    if (snap.code === 0 && snap.data?.turn === null) break;
    await delay(20);
  }

  const reverted = await f.api(f.path + '/turns/' + sent.data.turnId + '/revert', 'POST', {});
  assert.equal(reverted.code, 0, reverted.message);
  assert.equal(reverted.data.reverted, true);
  assert.ok(reverted.data.revertedFiles.includes('tracked.txt'));
  assert.ok(reverted.data.revertedFiles.includes('ignored.txt'));
  assert.equal(existsSync(join(f.root, 'tracked.txt')), false);
  assert.equal(existsSync(join(f.root, 'ignored.txt')), false);
});

test('继续不会执行任何阶段时明确报错且不重复落账；聊天轮次进行中不得重跑阶段或继续', { timeout: 30000 }, async t => {
  const sequence = [];
  const held = Promise.withResolvers();
  let failNextReview = true;
  const f = await fixture(t, async context => {
    const { task } = context;
    if (task.includes('挂起聊天')) {
      // 让这条聊天轮次一直停在进行中，直到运行时关闭时中止。
      held.resolve();
      await new Promise(() => {});
    }
    const key = task.split('\n', 1)[0];
    sequence.push(key);
    if (key.startsWith('[planning/')) return plan;
    if (key.startsWith('[reviewing/')) {
      if (task.includes('用户需求：\n契约继续')) return review(issue('contract'));
      const failing = failNextReview;
      failNextReview = false;
      return failing ? review(issue('backend')) : reviewWithoutChanges('frontend', 'backend');
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const countEvents = async type => (await f.api(f.path + '/events')).data.filter(event => event.type === type).length;
  const stopped = async id => f.latest(item => item.id === id && terminal(item));

  // 轮次用尽：继续不会执行任何阶段，应明确报错，而不是再落一份相同的终审报告。
  const { data: exhausted } = await f.launch('验证继续');
  const halted = await stopped(exhausted.id);
  assert.equal(halted.haltReason, 'max_rounds_exceeded');
  const before = { messages: await countEvents('assistant_message'), tasks: sequence.length };
  const refused = await f.api(f.workflow + halted.id + '/continue', 'POST', { extraRounds: 0 });
  assert.equal(refused.code, 40001);
  assert.match(refused.message, /审测轮次已用尽/u);
  assert.equal(await countEvents('assistant_message'), before.messages);
  assert.equal(sequence.length, before.tasks);
  // 提高轮次后正常继续。
  const continued = await f.api(f.workflow + halted.id + '/continue', 'POST', { extraRounds: 2 });
  assert.equal(continued.code, 0, continued.message);
  assert.equal((await f.latest(item => item.id === halted.id && item.status === 'completed')).reviews.length, 2);
  assert.deepEqual(sequence.slice(before.tasks), [
    '[fixing/frontend/1]', '[fixing/backend/1]', '[reviewing/reviewer/2]',
  ]);

  // 上一轮审测带契约冲突且开启「契约冲突即停」：继续同样不会执行任何阶段（仅审测模式没有规划产物，不能继续，故用完整运行）。
  sequence.length = 0;
  await f.configure({ maxReviewRounds: 3 });
  const { data: conflict } = await f.launch('契约继续');
  const blocked = await stopped(conflict.id);
  assert.equal(blocked.haltReason, 'contract_conflict');
  const blockedMessages = await countEvents('assistant_message');
  const blockedTasks = sequence.length;
  const refusedConflict = await f.api(f.workflow + blocked.id + '/continue', 'POST', { extraRounds: 0 });
  assert.equal(refusedConflict.code, 40001);
  assert.match(refusedConflict.message, /契约冲突/u);
  assert.equal(await countEvents('assistant_message'), blockedMessages);
  assert.equal(sequence.length, blockedTasks);

  // 聊天轮次进行中：重跑阶段与继续都应被拒绝（与「启动流水线」一致），不与聊天并发写同一工作区。
  assert.equal((await f.api(f.path + '/messages', 'POST', { content: '挂起聊天' })).code, 0);
  await held.promise;
  assert.equal((await f.api(f.path + '/messages', 'POST', { content: '挂起聊天' })).code, 40301);
  assert.equal((await f.api(f.workflow + blocked.id + '/stages/reviewer/retry', 'POST', {})).code, 40301);
  assert.equal((await f.api(f.workflow + halted.id + '/stages/reviewer/retry', 'POST', {})).code, 40301);
  assert.equal((await f.api(f.workflow + halted.id + '/continue', 'POST', { extraRounds: 0 })).code, 40301);
  assert.equal(sequence.length, blockedTasks);
});

test('达到上限后用户已手工修复，继续先只读复核且通过后不再派写 Worker', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const fixes = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      return toolCount ? '已写入' : [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初次实现',
      }]];
    }
    if (task.startsWith('[fixing/')) {
      if (!toolCount) fixes.push(task.split('\n', 1)[0]);
      return [['write_file', { path: 'backend.txt', content: '自动返工' }]];
    }
    if (task.startsWith('[reviewing/')) return ++reviewCalls === 1 ? review(issue('backend')) : review();
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('手工修复后继续');
  assert.equal(started.code, 0, started.message);
  const halted = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(halted.haltReason, 'max_rounds_exceeded');
  assert.equal(fixes.length, 0);
  writeFileSync(join(f.root, 'backend.txt'), '用户手工修复');

  const continued = await f.api(f.workflow + started.data.id + '/continue', 'POST', { extraRounds: 1 });
  assert.equal(continued.code, 0, continued.message);
  const done = await f.latest(run => run.id === started.data.id && run.status === 'completed');
  assert.equal(reviewCalls, 2, '继续前必须先复核手工修改后的工作区');
  assert.equal(fixes.length, 0, '只读复核通过后不应再派发写 Worker');
  assert.equal(done.reviews.at(-1).passed, true);
  assert.equal(readFileSync(join(f.root, 'backend.txt'), 'utf8'), '用户手工修复');
});

test('手工修改仍未解决问题时，继续先只读复核，再按新结论返工', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const sequence = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    if (!toolCount) sequence.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      return toolCount ? '已写入' : [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初次实现',
      }]];
    }
    if (task.startsWith('[fixing/')) return [['write_file', { path: 'backend.txt', content: '按最新复核返工' }]];
    if (task.startsWith('[reviewing/')) return ++reviewCalls < 3 ? review(issue('backend')) : review();
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('手工修复仍失败后继续');
  assert.equal(started.code, 0, started.message);
  const halted = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(halted.haltReason, 'max_rounds_exceeded');
  writeFileSync(join(f.root, 'backend.txt'), '尚未完成的手工修复');
  const fromContinue = sequence.length;

  const continued = await f.api(f.workflow + started.data.id + '/continue', 'POST', { extraRounds: 1 });
  assert.equal(continued.code, 0, continued.message);
  const done = await f.latest(run => run.id === started.data.id && run.status === 'completed');
  assert.deepEqual(sequence.slice(fromContinue), [
    '[reviewing/reviewer/1]', '[fixing/backend/1]', '[reviewing/reviewer/2]',
  ]);
  assert.equal(done.reviews.at(-1).passed, true);
});

test('内置 Worker 不再自设 20 分钟硬上限，超时由编排器控制并透出真实原因', { timeout: 30000 }, async t => {
  // 通过环境变量把编排器的 Worker 硬超时缩短到可测范围，并记录运行期间创建过的限时信号。
  const requestedTimeouts = [];
  const originalTimeout = AbortSignal.timeout;
  process.env.CREAONE_WORKER_TIMEOUT_MS = '1200';
  try {
    AbortSignal.timeout = ms => { requestedTimeouts.push(ms); return originalTimeout(ms); };
    const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review());
    await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false });
    // 实现阶段的模型请求一直挂起，直到编排器按硬超时中止；两次尝试都超时后整条运行失败。
    const { data: started } = await f.launch('中止测试', { mode: 'backend_only' });
    const failed = await f.latest(run => run.id === started.id && terminal(run));
    assert.equal(failed.status, 'failed');
    assert.match(failed.errorMessage, /后端实现任务未完成：Worker 执行超时，已自动中止/u);
    assert.equal(requestedTimeouts.includes(20 * 60_000), false);
  } finally {
    AbortSignal.timeout = originalTimeout;
    delete process.env.CREAONE_WORKER_TIMEOUT_MS;
  }
});

test('会话删除进行中拒绝办公导出，避免与删除竞态', { timeout: 30000 }, async t => {
  // Worker 何时结束由用例掌控：删除会话需先等它退出，因此「删除中」窗口何时关闭完全可控，断言不依赖时序。
  const worker = Promise.withResolvers();
  const held = {
    id: 'antigravity',
    name: 'Antigravity 测试引擎',
    capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'test-model' }; },
    run() { return worker.promise; },
  };
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review(), { externalHarnesses: [held] });
  await f.configure({ requirePlanApproval: false, roles: { backend: { harnessId: 'antigravity', modelId: 'test-model' } } });
  assert.equal((await f.launch('验证删除竞态', { mode: 'backend_only' })).code, 0);
  await f.latest(run => run.stages.some(stage => stage.phase === 'implementing' && stage.status === 'running'));
  const route = f.path + '/export/word';
  const payload = { title: '删除竞态报告', summary: '已复核', items: [{ level: '测试', text: '删除竞态', done: true }] };
  // 流水线运行中仍可导出：删除态校验不应连带拦截活跃流水线的会话。
  assert.equal((await f.api(route, 'POST', payload)).code, 0);
  const deleting = f.api(f.path, 'DELETE');
  try {
    // 删除请求被处理前导出仍会成功，因此轮询到被拒绝为止；进入删除中后必须返回 40301，而不是等到会话删除后的 40401。
    let code = 0;
    for (let i = 0; i < 20 && code === 0; i++) code = (await f.api(route, 'POST', payload)).code;
    assert.equal(code, 40301);
  } finally {
    worker.resolve();
  }
  assert.equal((await deleting).code, 0);
  assert.equal((await f.api(route, 'POST', payload)).code, 40401);
});

test('规划正式产物不沿用实时预览截断，超过 24000 字符时开头约束仍进入批准与派单', { timeout: 60_000 }, async t => {
  const prompts = [];
  const longPlan = '# 规格书\n唯一开头约束：必须保留 Java 8。\n' +
    '规格正文。'.repeat(4_900) + '\n\n# 任务拆解\n按规格实现并验证。';
  const f = await fixture(t, async ({ task }) => {
    prompts.push(task);
    if (task.startsWith('[planning/')) return longPlan;
    if (task.startsWith('[implementing/frontend/')) return [['write_file', { path: 'frontend.txt', content: '实现' }]];
    if (task.startsWith('[implementing/backend/')) return [['write_file', { path: 'backend.txt', content: '实现' }]];
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('保留完整规划');
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.match(done.specMd, /唯一开头约束：必须保留 Java 8/u);
  assert.match(done.specMd, /规格正文/u);
  const implementation = prompts.find(prompt => prompt.startsWith('[implementing/frontend/0]'));
  assert.ok(implementation);
  assert.match(implementation, /唯一开头约束：必须保留 Java 8/u);
});

test('规划产物优先按显式标签切分，未命中时回退标题，缺失任务拆解时在规划阶段告警', { timeout: 30000 }, async t => {
  const plans = [
    ['<spec>\n# 规格书\n标签规格正文\n</spec>\n<tasks>\n# 任务拆解\n- 标签任务一\n</tasks>', '标签规格正文', '- 标签任务一'],
    ['## 2. 规格说明\n回退规格\n\n## 任务清单\n回退任务', '回退规格', '回退任务'],
    ['<spec>仅标签规格</spec>', '仅标签规格', ''],
    ['只有一段规划说明，没有任何分区标记', '只有一段规划说明，没有任何分区标记', ''],
  ];
  const planningPrompts = [];
  const f = await fixture(t, ({ task }) => {
    if (!task.startsWith('[planning/')) return review();
    planningPrompts.push(task);
    return plans[planningPrompts.length - 1][0];
  });
  await f.configure({});
  for (const [output, specMd, tasksMd] of plans) {
    const { data: run } = await f.launch('切分规划产物');
    const gate = await f.latest(item => item.id === run.id && item.status === 'awaiting_approval');
    assert.equal(gate.specMd, specMd, output);
    assert.equal(gate.tasksMd, tasksMd, output);
    const summary = gate.stages.find(stage => stage.phase === 'planning').summary;
    if (tasksMd) assert.doesNotMatch(summary, /未识别到「任务拆解」/u);
    else assert.ok(summary.startsWith('⚠️ 规划输出中未识别到「任务拆解」分区'), summary);
    await f.api(f.workflow + run.id + '/abort', 'POST', {});
  }
  assert.match(planningPrompts[0], /<spec><\/spec>.*<tasks><\/tasks>/u);
});

test('规划代理无文本输出时标记规划阶段为失败并透出失败工具原因', { timeout: 20000 }, async t => {
  const emptyPlanner = {
    id: 'antigravity',
    name: 'Antigravity 测试引擎',
    capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true, supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'test-model' }; },
    async run(_request, callbacks) {
      callbacks.bind('empty-planner');
      callbacks.emit('tool_call', { callId: 'c1', toolName: 'mcp_fast_search', args: {}, riskLevel: 'L3' });
      callbacks.emit('tool_result', { callId: 'c1', toolName: 'mcp_fast_search', ok: false, output: null, summary: '权限拒绝：mcp_fast', durationMs: 12 });
    },
  };
  const f = await fixture(t, () => review(), { externalHarnesses: [emptyPlanner] });
  await f.configure({ roles: { planner: { harnessId: 'antigravity', modelId: 'test-model' } } });
  const { code } = await f.launch('触发空规划', { mode: 'frontend_only' });
  assert.equal(code, 0);
  const failed = await f.latest(terminal);
  assert.equal(failed.status, 'failed');
  assert.match(failed.errorMessage ?? '', /规划代理未输出规格书/u);
  assert.match(failed.errorMessage ?? '', /权限拒绝：mcp_fast/u);
  const planStage = failed.stages.find(stage => stage.phase === 'planning');
  assert.equal(planStage?.status, 'failed');
});

test('规划代理首次空输出时自动带纠偏提示重试 1 次并成功推进', { timeout: 20000 }, async t => {
  const prompts = [];
  const retryPlanner = {
    id: 'antigravity',
    name: 'Antigravity 测试引擎',
    capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true, supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'test-model' }; },
    async run(request, callbacks) {
      prompts.push(request.input.content);
      callbacks.bind('retry-planner-' + prompts.length);
      if (prompts.length === 1) {
        callbacks.emit('tool_call', { callId: 'c1', toolName: 'run_shell', args: {}, riskLevel: 'L3' });
        callbacks.emit('tool_result', { callId: 'c1', toolName: 'run_shell', ok: false, output: null, summary: '复合命令被拒', durationMs: 8 });
        return;
      }
      callbacks.emit('text_delta', { delta: plan });
    },
  };
  const f = await fixture(t, () => review(), { externalHarnesses: [retryPlanner] });
  await f.configure({ roles: { planner: { harnessId: 'antigravity', modelId: 'test-model' } } });
  const { code, data: started } = await f.launch('触发空输出重试', { mode: 'frontend_only' });
  assert.equal(code, 0);
  const gate = await f.latest(run => run.id === started.id && run.status === 'awaiting_approval');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /上次尝试未产出有效回复内容/u);
  assert.match(prompts[1], /复合命令被拒/u);
  const planStages = gate.stages.filter(stage => stage.phase === 'planning');
  assert.deepEqual(planStages.map(stage => stage.status), ['failed', 'completed']);
  assert.match(gate.specMd, /实现工作流/u);
  await f.api(f.workflow + gate.id + '/abort', 'POST', {});
});

for (const phase of ['implementing', 'fixing']) {
  for (const succeeds of [true, false]) {
    test(`${phase} 空产出且工具失败时只重试一次，${succeeds ? '成功后继续' : '仍为空时失败'}`, { timeout: 30000 }, async t => {
      const attempts = [];
      let planningPrompt;
      const worker = {
        id: 'antigravity',
        name: 'Antigravity 测试引擎',
        capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: false, supportsApprovals: true,
          supportsStreaming: true, supportsOfficeAndBrowser: false },
        async probe() { return { id: this.id, name: this.name, available: true, authenticated: true, defaultModel: 'test-model' }; },
        async run(request, callbacks) {
          const writeImpl = () => {
            try {
              mkdirSync(request.cwd, { recursive: true });
              writeFileSync(join(request.cwd, 'impl-change.txt'), 'changed-' + attempts.length);
            } catch { /* 忽略写入失败 */ }
          };
          if (!request.input.content.startsWith('[' + phase + '/')) {
            writeImpl();
            callbacks.emit('text_delta', { delta: '已实现' });
            return;
          }
          attempts.push(request);
          if (attempts.length === 2) {
            if (succeeds) { writeImpl(); callbacks.emit('text_delta', { delta: '纠偏后完成' }); }
            return;
          }
          callbacks.emit('tool_call', { callId: 'c1', toolName: 'run_shell', args: {}, riskLevel: 'L3' });
          callbacks.emit('tool_result', { callId: 'c1', toolName: 'run_shell', ok: false, output: null,
            summary: '复合命令被拒', durationMs: 8 });
        },
      };
      const f = await fixture(t, ({ task }) => {
        if (task.startsWith('[planning/')) {
          planningPrompt = task;
          return plan;
        }
        if (phase === 'fixing' && task.startsWith('[reviewing/reviewer/1]')) return review(issue('backend'));
        return review();
      }, { externalHarnesses: [worker] });
      await f.configure({ requirePlanApproval: false, roles: { backend: { harnessId: 'antigravity', modelId: 'test-model' } } });
      assert.equal((await f.launch('验证实现空产出', { mode: 'backend_only' })).code, 0);
      const done = await f.latest(terminal);
      assert.equal(done.status, succeeds ? 'completed' : 'failed', done.errorMessage);
      assert.equal(attempts.length, 2);
      assert.match(planningPrompt, /文件引用和修改目标.*相对路径/u);
      assert.match(attempts[0].systemAppend, /相对路径.*构建和测试会执行项目代码.*本次计划勾选/u);
      assert.match(attempts[1].input.content, /run_shell.*复合命令被拒/u);
      assert.match(attempts[1].input.content, /禁止.*复合命令.*绝对路径/u);
      const stages = done.stages.filter(stage => stage.phase === phase);
      assert.deepEqual(stages.map(stage => stage.status), ['failed', succeeds ? 'completed' : 'failed']);
      assert.match(stages[0].summary, /run_shell.*复合命令被拒/u);
      if (!succeeds) {
        assert.match(stages[1].summary, /run_shell.*复合命令被拒/u);
        assert.match(done.errorMessage, /run_shell.*复合命令被拒/u);
      }
    });
  }
}
