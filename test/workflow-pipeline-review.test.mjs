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
import { startRuntime } from './runtime-test-support.mjs';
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

test('高频 taskTrace 合并节流减少写盘与 SSE 次数，且阶段结束时完整保留最终轨迹与输出', { timeout: 15_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-trace-throttle-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  let publishedRuns = 0;
  let capturedTask;
  let releaseWorker = Promise.withResolvers();
  let pipeline;
  const probe = async () => ({ id: 'creaone-native', name: '内置', available: true, authenticated: true,
    defaultModel: 'm1', models: [{ id: 'm1', isDefault: true }] });
  const fakeOrchestrator = {
    dispatchTask(ctx, raw) {
      capturedTask = {
        id: 'task-throttle-1', sessionId: ctx.sessionId, parentTurnId: ctx.turnId,
        masterHarness: ctx.masterHarness, workerHarness: raw.workerHarness, role: raw.role,
        taskPrompt: raw.taskPrompt, mode: raw.mode, modelId: raw.modelId ?? '', status: 'running',
        summary: null, errorMessage: null, worktreePath: null, worktreeBranch: null,
        files: [], createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), finishedAt: null, mergedAt: null,
      };
      return capturedTask;
    },
    async waitTasks() {
      await releaseWorker.promise;
      return [{ ...capturedTask, status: 'completed', summary: '# 规格书\n节流验证\n\n# 任务拆解\n完成', finishedAt: new Date().toISOString() }];
    },
    async abortSessionTasks() {},
    async discardTask() { return { discarded: true, task: capturedTask }; },
  };
  let publishedDeltas = 0;
  pipeline = new WorkflowPipelineEngine({
    store,
    orchestrator: fakeOrchestrator,
    traceFlushIntervalMs: 120,
    assertSessionIdle: () => {},
    publish: (type, payload) => {
      if (type === 'workflow_updated') publishedRuns++;
      if (type === 'workflow_delta') {
        publishedDeltas++;
        assert.equal('run' in payload, false);
        assert.ok(payload.stages.length <= 1);
      }
    },
    registry: {
      has: () => true,
      get: () => ({ name: '内置' }),
      inspect: probe,
      probe,
    },
  });
  const updateWorkflowStages = store.updateWorkflowStages.bind(store);
  let failTraceWrite = true;
  store.updateWorkflowStages = (...args) => {
    if (failTraceWrite) {
      failTraceWrite = false;
      throw new Error('injected delayed trace write failure');
    }
    return updateWorkflowStages(...args);
  };
  store.patchOrchestrationProfile({
    presetId: 'creaone-native-only',
    requirePlanApproval: false,
    roles: {
      planner: { harnessId: 'creaone-native', modelId: 'm1', extraPrompt: '' },
      frontend: { harnessId: 'creaone-native', modelId: 'm1', extraPrompt: '' },
      backend: { harnessId: 'creaone-native', modelId: 'm1', extraPrompt: '' },
      reviewer: { harnessId: 'creaone-native', modelId: 'm1', extraPrompt: '' },
    },
  });
  const run = await pipeline.start(sessionId, { prompt: '验证节流', mode: 'frontend_only' });
  while (!capturedTask) await delay(10);
  const beforeTraces = publishedRuns;
  const beforeDeltas = publishedDeltas;
  for (let i = 1; i <= 20; i++) {
    pipeline.taskTrace(capturedTask, {
      id: 'tr-' + i, lane: 'tool', title: 'run_shell', status: 'ok',
      startedAt: new Date().toISOString(), durationMs: i, payload: 'step-' + i,
    }, 'output-' + i);
  }
  const duringBurst = publishedRuns - beforeTraces;
  assert.ok(duringBurst <= 2, '高频轨迹应被节流合并，实际推送次数=' + duringBurst);
  await delay(160);
  assert.ok(publishedDeltas - beforeDeltas >= 1 && publishedDeltas - beforeDeltas <= 2,
    '实时轨迹应只推送变化阶段，实际增量推送次数=' + (publishedDeltas - beforeDeltas));
  const recoveredTrace = store.workflowRun(run.id).stages.find(stage => stage.taskId === capturedTask.id);
  assert.equal(recoveredTrace?.traces?.length, 20, '延迟写入失败后应合并最新版本并自动重试');
  assert.equal(recoveredTrace?.output, 'output-20');
  releaseWorker.resolve();
  // 让后续实施与审测阶段快速走完
  for (let tick = 0; tick < 50; tick++) {
    const current = store.workflowRun(run.id);
    if (['completed', 'halted', 'failed', 'cancelled'].includes(current.status)) break;
    if (capturedTask && current.status !== 'planning') {
      const nextReady = Promise.withResolvers();
      nextReady.resolve();
      releaseWorker = nextReady;
    }
    await delay(20);
  }
  const latest = store.workflowRun(run.id);
  const planStage = latest.stages.find(s => s.phase === 'planning');
  assert.ok(planStage);
  assert.equal(planStage.traces?.length, 20);
  assert.equal(planStage.traces?.at(-1)?.payload, 'step-20');
  assert.equal(planStage.output, 'output-20');
  await pipeline.close();
});

test('编排流水线启动后自动总结会话标题，review_only 空提示词回退语义标题', { timeout: 20_000 }, async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : review());
  assert.equal((await f.configure({ requirePlanApproval: false })).code, 0);
  const { data: sessionsBefore } = await f.api('/sessions');
  const sessionId = sessionsBefore[0].id;
  assert.equal(sessionsBefore[0].title, '新会话');

  assert.equal((await f.launch('优化编排面板并修复只读审批', { mode: 'frontend_only' })).code, 0);
  const done1 = await f.latest(terminal);
  assert.ok(done1);
  let title1 = '';
  for (let i = 0; i < 40; i++) {
    title1 = (await f.api('/sessions')).data.find(s => s.id === sessionId).title;
    if (title1 !== '新会话') break;
    await delay(50);
  }
  assert.notEqual(title1, '新会话');

  const { data: s2 } = await f.api('/sessions', 'POST', { workspaceId: f.workspace.id });
  assert.equal((await f.api('/sessions/' + s2.id + '/workflows', 'POST', { prompt: '请对当前工作区执行只读审测', mode: 'review_only' })).code, 0);
  let title2 = '';
  for (let i = 0; i < 40; i++) {
    title2 = (await f.api('/sessions')).data.find(s => s.id === s2.id).title;
    if (title2 !== '新会话') break;
    await delay(50);
  }
  assert.notEqual(title2, '新会话');
  assert.ok(title2.length > 0);
  for (let i = 0; i < 60; i++) {
    const runs = (await f.api('/sessions/' + s2.id + '/workflows')).data;
    if (runs[0] && terminal(runs[0])) break;
    await delay(50);
  }
});

test('执行规则按依赖先合并后端，前端读到上游结果，运行中的规则不受模板切换影响', { timeout: 30000 }, async t => {
  let upstream;
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) return review();
    if (task.startsWith('[implementing/frontend/')) {
      upstream = readFileSync(join(f.root, 'api.txt'), 'utf8');
      return [['write_file', { path: 'client.txt', content: 'UI' }]];
    }
    return [['write_file', { path: 'api.txt', content: 'API' }]];
  });
  const graph = await saveRoute(f);
  assert.equal((await f.launch('检查实际依赖顺序')).code, 0);
  const pending = await f.latest(run => run.status === 'awaiting_approval');
  await saveRoute(f, { first: 'frontend' });
  const approved = await f.api(f.workflow + pending.id + '/approve', 'POST', { decision: 'approve' });
  assert.deepEqual(approved.data.activeEdgeIds, ['e3']);
  const done = await f.latest(terminal);
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(upstream, 'API');
  assert.deepEqual(done.stages.map(s => s.role), ['planner', 'backend', 'frontend', 'reviewer']);
  assert.equal(done.checkpointIds.length, 2);
  assert.deepEqual(done.graphSnapshot, graph);
});

test('只改前端样式时定向返工，后端不重跑且终审读取本轮前端 Diff 与验证结果', { timeout: 60_000 }, async t => {
  let frontendStarts = 0;
  let backendStarts = 0;
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return reviewCalls === 1
        ? review({
            id: 'style-only', owner: 'frontend', severity: 'major', impact: 'style',
            file: 'frontend.css', summary: '只调整卡片间距，接口不变化',
          })
        : review();
    }
    if (task.startsWith('[implementing/frontend/')) {
      if (!toolCount) frontendStarts += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'frontend.css', content: frontendStarts === 1 ? '.card{padding:8px}' : '.card{padding:12px}' }]];
    }
    if (task.startsWith('[fixing/frontend/')) {
      if (!toolCount) frontendStarts += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'frontend.css', content: '.card{padding:12px}' }]];
    }
    if (task.startsWith('[implementing/backend/') || task.startsWith('[fixing/backend/')) {
      if (!toolCount) backendStarts += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'backend.txt', content: '接口保持不变' }]];
    }
    return '完成';
  });
  await saveRoute(f, { first: 'frontend' });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('前端样式定向返工');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(backendStarts, 1, '接口不变的纯样式返工不得再次启动后端');
  assert.equal(frontendStarts, 2);
  assert.deepEqual(done.stages.filter(stage => stage.phase === 'fixing').map(stage => stage.role), ['frontend']);
  const initialFrontend = done.stages.find(stage => stage.phase === 'implementing' && stage.role === 'frontend');
  const initialBackend = done.stages.find(stage => stage.phase === 'implementing' && stage.role === 'backend');
  assert.ok(initialFrontend.invalidatedAt);
  assert.equal(initialBackend.invalidatedAt, undefined);
  assert.equal(initialBackend.reuseEvidence.version, 1);

  const finalReview = done.stages.filter(stage => stage.phase === 'reviewing' && stage.role === 'reviewer').at(-1);
  assert.match(finalReview.handoff.contract, /前端实现返工：已完成写入/u);
  assert.match(finalReview.handoff.contract, /frontend\.css/u);
  assert.equal(finalReview.reuseEvidence.version, 1);
});

test('接口契约变化会使前后端旧结果失效，并在新一轮终审通过前保持不可交付', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const fixStarts = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return reviewCalls === 1
        ? review({
            id: 'contract-change', owner: 'backend', severity: 'major', impact: 'contract',
            file: 'backend.txt', summary: '响应字段必须从前端旧名称切换为新契约',
          })
        : review();
    }
    if (task.startsWith('[fixing/')) {
      if (!toolCount) fixStarts.push(task.split('\n', 1)[0]);
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '按新契约更新',
      }]];
    }
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '旧契约实现',
      }]];
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('接口契约定向返工');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.deepEqual(new Set(fixStarts), new Set([
    '[fixing/frontend/1]',
    '[fixing/backend/1]',
  ]));
  for (const role of ['frontend', 'backend']) {
    const initial = done.stages.find(stage => stage.phase === 'implementing' && stage.role === role);
    assert.ok(initial.invalidatedAt, role + ' 旧实现必须因契约变化失效');
    assert.match(initial.invalidatedReason, /定向返工|契约/u);
  }
  assert.equal(done.reviews[0].passed, false);
  assert.equal(done.reviews.at(-1).passed, true);
  const roles = workflowDeliveryEvidence(done).roles;
  assert.ok(roles.every(role => role.state === 'delivered'), JSON.stringify(roles));
});

test('并行返工恢复跳过我已验证分支，迟到的旧记录不会覆盖当前结果', { timeout: 65_000 }, async t => {
  let reviewCalls = 0;
  let fixingStarts = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return reviewCalls === 1
        ? review({ id: 'contract', owner: 'backend', severity: 'major', impact: 'contract', summary: '接口契约变化' })
        : review();
    }
    if (task.startsWith('[fixing/')) {
      if (!toolCount) fixingStarts += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '并行返工-' + (task.includes('/frontend/') ? 'frontend' : 'backend'),
      }]];
    }
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初始实现',
      }]];
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: true, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('并行返工恢复');
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const currentFixes = completed.stages.filter(stage => stage.phase === 'fixing');
  assert.equal(currentFixes.length, 2);
  const stale = {
    ...currentFixes.find(stage => stage.role === 'backend'),
    id: 'late-stale-backend-fix',
    taskId: undefined,
    attemptId: 'stale-attempt',
    summary: '迟到旧尝试不得覆盖',
    invalidatedAt: new Date().toISOString(),
    invalidatedReason: '被本轮并行返工替代',
  };
  const snapshot = {
    ...completed,
    status: 'fixing',
    currentPhase: 'fixing',
    round: 1,
    reviews: completed.reviews.slice(0, 1),
    stages: [
      ...completed.stages.filter(stage => stage.phase !== 'reviewing' || stage.round === 1),
      stale,
    ],
    finalReportMd: '',
    haltReason: null,
    errorMessage: null,
    activeEdgeIds: [],
  };
  await restoreInterruptedRun(f, snapshot);
  const callsAtResume = fixingStarts;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', JSON.stringify({
    haltReason: done.haltReason, errorMessage: done.errorMessage, reviewCalls, fixingStarts,
    reviews: done.reviews.map(item => ({ round: item.round, passed: item.passed, summary: item.summary, issues: item.issues })),
    checks: done.recoveryRecords.at(-1)?.checks,
  }));
  assert.equal(fixingStarts, callsAtResume, '已核验的并行返工分支不得重复启动');
  assert.equal(done.stages.find(stage => stage.id === stale.id)?.invalidatedReason, '被本轮并行返工替代');
  for (const current of currentFixes) {
    assert.equal(done.stages.find(stage => stage.id === current.id)?.summary, '已完成写入');
  }
  const checks = done.recoveryRecords.at(-1).checks;
  assert.ok(checks.some(check => check.kind === 'fix' && check.decision === 'reused'), JSON.stringify(checks));
});

test('执行规则在上游重试失败后不会启动下游或审测', { timeout: 30000 }, async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan : '没有产生改动');
  await saveRoute(f, { first: 'frontend' });
  await f.configure({ requirePlanApproval: false });
  assert.equal((await f.launch('检查依赖失败')).code, 0);
  const failed = await f.latest(terminal);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.stages.map(s => s.role), ['planner', 'frontend', 'frontend']);
});

test('用户主动修订没有次数上限：连续修订每次重新等待批准，最终批准后只执行一次', async t => {
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '实现完成';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本',
      }]];
    }
    return review();
  });
  await saveRoute(f, { maxRevisions: 1 });
  assert.equal((await f.launch('检查重规划上限')).code, 0);
  const pending = await f.latest(run => run.status === 'awaiting_approval');
  const route = f.workflow + pending.id;
  for (let round = 0; round < 3; round++) {
    const { data } = await f.api(route + '/approve', 'POST', { decision: 'revise', feedback: '继续修改' });
    assert.equal(data.status, 'planning');
    const again = await f.latest(run => run.status === 'awaiting_approval'
      && run.stages.filter(stage => stage.role === 'planner').length >= round + 2);
    assert.equal(again.haltReason ?? null, null, '超过旧配置次数后不得再以 revision_limit 停止');
    assert.equal(again.stages.some(stage => stage.role === 'frontend' || stage.role === 'backend'), false,
      '修订后再次等待批准前不得进入实现');
  }
  assert.equal((await f.api(route + '/approve', 'POST', { decision: 'approve' })).code, 0);
  const done = await f.latest(terminal);
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.stages.filter(stage => stage.role === 'frontend').length, 1, '最终批准后只执行一次实现');
});

test('旧限额停止的任务继续时重新进入审批，不自动执行', async t => {
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '实现完成';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本',
      }]];
    }
    return review();
  });
  await saveRoute(f);
  assert.equal((await f.launch('恢复旧限额任务')).code, 0);
  const pending = await f.latest(run => run.status === 'awaiting_approval');
  await f.restart(async () => {
    const { Store } = await import('../src/storage/db.ts');
    const store = new Store(f.data);
    try {
      store.updateWorkflowRun(pending.id, {
        status: 'halted', currentPhase: 'halted', haltReason: 'revision_limit',
        errorMessage: '历史版本达到重新规划次数上限', activeEdgeIds: [], loopTriggered: false,
      });
    } finally { store.close(); }
  });
  const continuing = f.api(f.workflow + pending.id + '/continue', 'POST', { extraRounds: 0 });
  const awaiting = await f.latest(run => run.id === pending.id && run.status === 'awaiting_approval');
  assert.equal(awaiting.haltReason ?? null, null);
  assert.equal(awaiting.stages.some(stage => stage.role === 'frontend' || stage.role === 'backend'), false,
    '旧限额停止记录继续后必须先重新批准，不得自动实现');
  const approved = await f.api(f.workflow + pending.id + '/approve', 'POST', { decision: 'approve' });
  assert.equal(approved.code, 0, approved.message);
  assert.equal((await continuing).code, 0);
  const done = await f.latest(run => run.id === pending.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
});

test('执行规则按责任方阻断整轮返工，禁用的回跳在重启和继续时仍然无效', async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[planning/') ? plan :
    task.startsWith('[reviewing/') ? review(issue('frontend'), issue('backend')) : '完成');
  await saveRoute(f, { backend: false });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false });
  await f.restart();
  assert.equal((await f.launch('检查条件分支')).code, 0);
  const halted = await f.latest(terminal);
  assert.equal(halted.haltReason, 'route_blocked');
  assert.equal(halted.graphSnapshot.edges.some(edge => edge.id === 'e10'), false,
    '禁用的后端自动返工不得保留');
  assert.equal(halted.graphSnapshot.edges.some(edge => edge.id === 'e9'), true,
    '人工门禁原有的显式审批回跳必须保留');
  assert.deepEqual(halted.stages.map(s => s.role), ['planner', 'backend', 'frontend', 'reviewer']);
  assert.equal((await f.api(f.workflow + halted.id + '/continue', 'POST', { extraRounds: 1 })).code, 40001);
});

test('执行规则拒绝双向依赖、缺失合并与非法跳转，并兼容旧图遗留字段', async t => {
  const f = await fixture(t);
  const graph = await saveRoute(f);
  const { edges } = graph;
  const path = '/orchestration/graphs';
  for (const patch of [
    { edges: [...edges, { id: 'opposite', from: 'n-fe', to: 'n-be', label: '', kind: 'normal' }] },
    { edges: edges.filter(e => e.id !== 'e4') },
    { nodes: graph.nodes.map(node => node.role === 'reviewer' ? { ...node, onFail: 'block' } : node) },
    { edges: [...edges, { id: 'bypass', from: 'n-plan', to: 'n-done', label: '', kind: 'loop' }] },
    { execution: { maxRevisions: 6 } },
  ]) assert.equal((await f.api(path + '/' + graph.id, 'PATCH', patch)).code, 40001);
  // 旧图遗留的 maxRevisions（含 0）仍可读取保存，但不再决定回跳连线或运行时上限。
  const legacy = await f.api(path + '/' + graph.id, 'PATCH', { execution: { ...graph.execution, maxRevisions: 0 } });
  assert.equal(legacy.code, 0, legacy.message);
  const clone = await f.api(path, 'POST', { name: '复用依赖', sourceGraphId: graph.id });
  assert.deepEqual(clone.data.edges, edges);
  assert.deepEqual(clone.data.execution, { ...graph.execution, maxRevisions: 0 });
});

test('执行规则仅审测时无需为不会派发的返工分支配置引擎', async t => {
  const f = await fixture(t, () => review());
  await saveRoute(f, { frontend: false, backend: true });
  const input = { mode: 'review_only', roleOverrides: { frontend: { harnessId: 'not-installed' } } };
  assert.equal((await f.api('/orchestration/preflight', 'POST', input)).data.ok, true);
  assert.equal((await f.launch('只做审测', input)).code, 0);
  const done = await f.latest(terminal);
  assert.equal(done.status, 'completed');
  assert.deepEqual(done.stages.map(stage => stage.role), ['reviewer']);
});

test('运行时中断后规划重做，审批中断后重新确认且不重复规划', { timeout: 60_000 }, async t => {
  let planningCalls = 0;
  let implementationVersion = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) {
      planningCalls += 1;
      return plan;
    }
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '已实现-' + (++implementationVersion),
      }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: true, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);

  const started = await f.launch('规划中断恢复');
  assert.equal(started.code, 0, started.message);
  const snapshot = {
    ...started.data,
    status: 'planning', currentPhase: 'planning', round: 0, specMd: '', tasksMd: '',
    reviews: [], stages: [], finalReportMd: '', haltReason: null, errorMessage: null,
    checkpointIds: [], activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const interrupted = (await f.api(f.path + '/workflows')).data.find(run => run.id === started.data.id);
  assert.equal(interrupted.status, 'cancelled');
  assert.equal(interrupted.errorMessage, '运行时退出，流水线已中止');

  planningCalls = 0;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const waiting = await f.latest(run => run.id === started.data.id && run.status === 'awaiting_approval');
  assert.equal(planningCalls, 1);
  assert.equal(waiting.specMd, plan.split('# 任务拆解')[0].replace('# 规格书\n', '').trim());
  const waitingRecord = waiting.recoveryRecords?.at(-1);
  assert.ok(waitingRecord?.checks.some(check => check.kind === 'plan' && check.decision === 'rerun'));
  assert.ok(waitingRecord?.checks.some(check => check.kind === 'approval' && check.decision === 'approval'));
  assert.equal((await f.api(f.workflow + waiting.id + '/approve', 'POST', { decision: 'approve' })).code, 0);
  const done = await f.latest(run => run.id === waiting.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.recoveryRecords?.at(-1)?.outcome, 'completed');

  // 等待规划确认时退出：重启恢复后必须重新进入确认门禁，规划本身不重跑。
  const second = await f.launch('审批中断恢复');
  assert.equal(second.code, 0, second.message);
  const approvalSnapshot = await f.latest(run => run.id === second.data.id && run.status === 'awaiting_approval');
  const callsBeforeApproval = planningCalls;
  await restoreInterruptedRun(f, approvalSnapshot);
  const approvalStopped = (await f.api(f.path + '/workflows')).data.find(run => run.id === second.data.id);
  assert.equal(approvalStopped.status, 'cancelled');
  assert.equal(approvalStopped.errorMessage, '运行时退出，流水线已中止');
  const resumed = await f.api(f.workflow + second.data.id + '/recover', 'POST', {});
  assert.equal(resumed.code, 0, resumed.message);
  const reWaiting = await f.latest(run => run.id === second.data.id && run.status === 'awaiting_approval');
  assert.equal(planningCalls, callsBeforeApproval);
  assert.equal(reWaiting.specMd, approvalSnapshot.specMd);
  const reWaitingRecord = reWaiting.recoveryRecords?.at(-1);
  assert.ok(reWaitingRecord?.checks.some(check => check.kind === 'plan' && check.decision === 'reused'));
  assert.ok(reWaitingRecord?.checks.some(check => check.kind === 'approval' && check.decision === 'approval'));
  assert.equal((await f.api(f.workflow + reWaiting.id + '/approve', 'POST', { decision: 'approve' })).code, 0);
  const secondDone = await f.latest(run => run.id === reWaiting.id && terminal(run));
  assert.equal(secondDone.status, 'completed', secondDone.errorMessage);
});

test('实现中断只补未应用角色，已完成且文件未变的阶段不重复执行', { timeout: 60_000 }, async t => {
  const requests = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'frontend.txt', content: '前端首版' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'backend.txt', content: '后端恢复版' }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('实现中断恢复');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  rmSync(join(f.root, 'backend.txt'), { force: true });
  const snapshot = {
    ...completed,
    status: 'implementing', currentPhase: 'implementing', round: 0, reviews: [],
    stages: completed.stages.flatMap(stage => {
      if (stage.phase === 'reviewing' || stage.phase === 'fixing') return [];
      if (stage.phase === 'implementing' && stage.role === 'backend') {
        return [{ ...stage, status: 'running', summary: '', finishedAt: undefined, files: undefined,
          fileFingerprints: undefined, changeApplied: undefined, output: undefined }];
      }
      return [stage];
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, checkpointIds: [], activeEdgeIds: []
  };
  assert.equal(snapshot.stages.find(stage => stage.role === 'frontend' && stage.phase === 'implementing').changeApplied, true);
  await restoreInterruptedRun(f, snapshot);
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  const resumedRequests = requests.slice(fromResume);
  assert.ok(resumedRequests.some(task => task.startsWith('[implementing/backend/0]')));
  assert.ok(resumedRequests.some(task => task.startsWith('[reviewing/reviewer/1]')));
  assert.equal(resumedRequests.some(task => task.startsWith('[implementing/frontend/0]')), false);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '前端首版');
  assert.equal(readFileSync(join(f.root, 'backend.txt'), 'utf8'), '后端恢复版');
});

test('恢复时上游实现重新执行后，依赖它的下游会重新核对并重跑', { timeout: 90_000 }, async t => {
  for (const first of ['backend', 'frontend']) {
    const downstream = first === 'backend' ? 'frontend' : 'backend';
    const calls = { frontend: 0, backend: 0 };
    const upstreamFile = first + '.txt';
    const downstreamFile = downstream + '.txt';
    const f = await fixture(t, ({ task, toolCount }) => {
      if (task.startsWith('[planning/')) return plan;
      if (task.startsWith('[reviewing/')) return review();
      const role = task.includes('/frontend/') ? 'frontend' : task.includes('/backend/') ? 'backend' : undefined;
      if (!role || !task.startsWith('[implementing/')) return '完成';
      if (toolCount) return '已完成写入';
      calls[role]++;
      if (role === first) {
        return [['write_file', { path: upstreamFile, content: `上游第 ${calls[first]} 版` }]];
      }
      const source = readFileSync(join(f.root, upstreamFile), 'utf8');
      return [['write_file', { path: downstreamFile, content: `消费 ${source}` }]];
    });
    await saveRoute(f, { first, frontend: true, backend: true });
    await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
    assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
    const started = await f.launch(`${first} 先行依赖恢复`);
    assert.equal(started.code, 0, started.message);
    const completed = await f.latest(run => run.id === started.data.id && terminal(run));
    assert.equal(completed.status, 'completed', completed.errorMessage);
    assert.equal(readFileSync(join(f.root, downstreamFile), 'utf8'), `消费 上游第 1 版`);
    const snapshot = {
      ...completed,
      status: 'implementing',
      currentPhase: 'implementing',
      round: 0,
      reviews: [],
      stages: completed.stages.filter(stage => stage.phase === 'implementing'),
      finalReportMd: '',
      haltReason: null,
      errorMessage: null,
      checkpointIds: [],
      activeEdgeIds: [],
    };
    await restoreInterruptedRun(f, snapshot);
    const snapshotStageIds = new Set(snapshot.stages.map(stage => stage.id));
    writeFileSync(join(f.root, upstreamFile), '恢复前人工修改');
    const fromResume = { ...calls };
    const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
    assert.equal(recovered.code, 0, recovered.message);
    const done = await f.latest(run => run.id === started.data.id && terminal(run));
    assert.equal(done.status, 'completed', done.errorMessage);
    const resumedStages = done.stages.filter(stage =>
      stage.phase === 'implementing' && stage.status === 'completed' && !snapshotStageIds.has(stage.id));
    assert.equal(resumedStages.filter(stage => stage.role === first).length, 1, `${first} 应重新执行一次并完成`);
    assert.ok(calls[first] > fromResume[first], `${first} 应重新执行`);
    assert.equal(resumedStages.filter(stage => stage.role === downstream).length, 1, `${downstream} 的旧上游依赖已失效`);
    assert.ok(calls[downstream] > fromResume[downstream], `${downstream} 的旧上游依赖已失效`);
    assert.equal(readFileSync(join(f.root, downstreamFile), 'utf8'), `消费 上游第 ${calls[first]} 版`);
    const checks = done.recoveryRecords.at(-1)?.checks ?? [];
    assert.ok(checks.some(check =>
      check.kind === 'implement' && check.decision === 'rerun' && check.label.includes(
        downstream === 'frontend' ? '前端' : '后端'
      )), JSON.stringify(checks));
  }
});

test('恢复时独立分支不会因另一分支重跑而扩大返工', { timeout: 60_000 }, async t => {
  const calls = { frontend: 0, backend: 0 };
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) return review();
    const role = task.includes('/frontend/') ? 'frontend' : task.includes('/backend/') ? 'backend' : undefined;
    if (!role || !task.startsWith('[implementing/')) return '完成';
    if (toolCount) return '已完成写入';
    calls[role]++;
    return [['write_file', { path: role + '.txt', content: `${role} 第 ${calls[role]} 版` }]];
  });
  await saveRoute(f, { first: 'independent', frontend: true, backend: true });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('独立分支恢复');
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const snapshot = {
    ...completed,
    status: 'implementing',
    currentPhase: 'implementing',
    round: 0,
    reviews: [],
    stages: completed.stages.filter(stage => stage.phase === 'implementing'),
    finalReportMd: '',
    haltReason: null,
    errorMessage: null,
    checkpointIds: [],
    activeEdgeIds: [],
  };
  await restoreInterruptedRun(f, snapshot);
  writeFileSync(join(f.root, 'backend.txt'), '恢复前人工修改后端');
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(calls.backend, 2);
  assert.equal(calls.frontend, 1, '独立前端分支不应被后端重跑连带执行');
});

test('旧运行缺少复用证据时恢复会重跑该阶段，不把旧完成状态当作已核验结果', { timeout: 60_000 }, async t => {
  let frontendCalls = 0;
  let backendCalls = 0;
  const requests = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      if (toolCount) return '已完成写入';
      frontendCalls += 1;
      return [['write_file', { path: 'frontend.txt', content: '前端恢复版-' + frontendCalls }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      if (toolCount) return '已完成写入';
      backendCalls += 1;
      return [['write_file', { path: 'backend.txt', content: '后端恢复版' }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('旧运行复用证据恢复');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const snapshot = {
    ...completed,
    status: 'implementing', currentPhase: 'implementing', round: 0, reviews: [],
    stages: completed.stages.flatMap(stage => {
      if (stage.phase === 'reviewing' || stage.phase === 'fixing') return [];
      if (stage.phase === 'implementing' && stage.role === 'frontend') {
        return [{ ...stage, reuseEvidence: undefined }];
      }
      return [stage];
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, checkpointIds: [], activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(frontendCalls, 2, '缺少证据的前端阶段必须重新执行');
  assert.equal(backendCalls, 1, '证据完整且文件未变的后端阶段应继续复用');
  const resumedRequests = requests.slice(fromResume);
  assert.ok(resumedRequests.some(task => task.startsWith('[implementing/frontend/0]')));
  assert.equal(resumedRequests.some(task => task.startsWith('[implementing/backend/0]')), false);
  const checks = done.recoveryRecords.at(-1).checks;
  assert.ok(checks.some(check => check.kind === 'implement' && check.label.includes('前端') && check.decision === 'rerun'));
  assert.ok(checks.some(check => check.kind === 'implement' && check.label.includes('后端') && check.decision === 'reused'));
});

test('恢复时重算角色补充要求和附件内容，只复用输入仍一致的实现分支', { timeout: 90_000 }, async t => {
  let frontendCalls = 0;
  let backendCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      if (toolCount) return '前端已完成写入';
      frontendCalls += 1;
      return [['write_file', { path: 'frontend.txt', content: '前端实现 ' + frontendCalls }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      if (toolCount) return '后端已完成写入';
      backendCalls += 1;
      return [['write_file', { path: 'backend.txt', content: '后端实现 ' + backendCalls }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  writeFileSync(join(f.root, 'requirements.txt'), '需求附件版本 A');

  const restoreImplementing = async (completed, patch = {}) => {
    const snapshot = {
      ...completed,
      status: 'implementing',
      currentPhase: 'implementing',
      round: 0,
      reviews: [],
      stages: completed.stages.filter(stage => stage.phase === 'implementing'),
      finalReportMd: '',
      haltReason: null,
      errorMessage: null,
      checkpointIds: [],
      activeEdgeIds: [],
    };
    await f.restart(() => {
      const store = new Store(f.data);
      try {
        const attachments = patch.attachments;
        const { attachments: _attachments, ...runPatch } = patch;
        store.updateWorkflowRun(snapshot.id, {
          status: snapshot.status,
          currentPhase: snapshot.currentPhase,
          round: snapshot.round,
          maxRounds: snapshot.maxRounds,
          specMd: snapshot.specMd,
          tasksMd: snapshot.tasksMd,
          reviews: snapshot.reviews,
          stages: snapshot.stages,
          finalReportMd: '',
          haltReason: null,
          checkpointIds: snapshot.checkpointIds,
          errorMessage: null,
          activeEdgeIds: [],
          loopTriggered: false,
          ...runPatch,
        });
        if (attachments) {
          store.run('UPDATE workflow_runs SET attachments_json=? WHERE id=?', JSON.stringify(attachments), snapshot.id);
        }
      } finally {
        store.close();
      }
    });
  };

  const first = await f.launch('角色要求变化', {
    attachments: [{ kind: 'file', path: 'requirements.txt' }],
  });
  assert.equal(first.code, 0, first.message);
  const firstDone = await f.latest(run => run.id === first.data.id && terminal(run));
  assert.equal(firstDone.status, 'completed', firstDone.errorMessage);
  const beforeRoleChange = { frontendCalls, backendCalls };
  const changedProfile = structuredClone(firstDone.profileSnapshot);
  changedProfile.roles.backend.extraPrompt = '恢复前新增的后端输入';
  await restoreImplementing(firstDone, { profileSnapshot: changedProfile });
  assert.equal((await f.api(f.workflow + firstDone.id + '/recover', 'POST', {})).code, 0);
  const afterRoleChange = await f.latest(run => run.id === firstDone.id && terminal(run));
  assert.equal(afterRoleChange.status, 'completed', afterRoleChange.errorMessage);
  assert.equal(frontendCalls, beforeRoleChange.frontendCalls, '角色补充要求未变的前端分支应继续复用');
  assert.equal(backendCalls, beforeRoleChange.backendCalls + 1, '角色补充要求变化的后端分支必须重跑');

  writeFileSync(join(f.root, 'requirements.txt'), '需求附件版本 A');
  const second = await f.launch('附件内容变化', {
    attachments: [{ kind: 'file', path: 'requirements.txt' }],
  });
  assert.equal(second.code, 0, second.message);
  const secondDone = await f.latest(run => run.id === second.data.id && terminal(run));
  assert.equal(secondDone.status, 'completed', secondDone.errorMessage);
  const beforeAttachmentChange = { frontendCalls, backendCalls };
  writeFileSync(join(f.root, 'requirements.txt'), '需求附件版本 B');
  const bytes = Buffer.from('需求附件版本 B');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const changedAttachments = [{
    ...secondDone.attachments[0],
    size: bytes.length,
    sha256,
  }];
  await restoreImplementing(secondDone, { attachments: changedAttachments });
  assert.equal((await f.api(f.workflow + secondDone.id + '/recover', 'POST', {})).code, 0);
  const afterAttachmentChange = await f.latest(run => run.id === secondDone.id && terminal(run));
  assert.equal(afterAttachmentChange.status, 'completed', afterAttachmentChange.errorMessage);
  assert.equal(frontendCalls, beforeAttachmentChange.frontendCalls + 1);
  assert.equal(backendCalls, beforeAttachmentChange.backendCalls + 1);
});

test('恢复前发现已落盘文件被外部修改时会重跑对应阶段', { timeout: 60_000 }, async t => {
  let frontendCalls = 0;
  const requests = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      frontendCalls += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'frontend.txt', content: frontendCalls === 1 ? '前端首版' : '核对后重跑前端' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'backend.txt', content: '后端恢复版' }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('文件指纹核对');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  rmSync(join(f.root, 'backend.txt'), { force: true });
  const snapshot = {
    ...completed,
    status: 'implementing', currentPhase: 'implementing', round: 0, reviews: [],
    stages: completed.stages.flatMap(stage => {
      if (stage.phase === 'reviewing' || stage.phase === 'fixing') return [];
      if (stage.phase === 'implementing' && stage.role === 'backend') {
        return [{ ...stage, status: 'running', summary: '', finishedAt: undefined, files: undefined,
          fileFingerprints: undefined, changeApplied: undefined, output: undefined }];
      }
      return [stage];
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, checkpointIds: [], activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  writeFileSync(join(f.root, 'frontend.txt'), '外部修改');
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  const resumedRequests = requests.slice(fromResume);
  assert.ok(resumedRequests.some(task => task.startsWith('[implementing/frontend/0]')));
  assert.ok(resumedRequests.some(task => task.startsWith('[implementing/backend/0]')));
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '核对后重跑前端');
});

test('子目录工作区的 Git 文件指纹按工作区根解释，交付文件缺失后不会复用旧阶段', { timeout: 60_000 }, async t => {
  let frontendCalls = 0;
  let backendCalls = 0;
  const requests = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      frontendCalls += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'frontend.txt', content: frontendCalls === 1 ? '前端首版' : '子目录恢复版' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      backendCalls += 1;
      if (toolCount) return '已完成写入';
      return [['write_file', { path: 'backend.txt', content: '后端恢复版-' + backendCalls }]];
    }
    return review();
  }, { subdir: 'pkg' });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('子目录文件指纹');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const frontend = completed.stages.find(stage => (
    stage.phase === 'implementing' && stage.role === 'frontend'
  ));
  assert.equal(frontend.fileFingerprints[0].filePath, 'frontend.txt');
  rmSync(join(f.root, 'frontend.txt'), { force: true });
  const snapshot = {
    ...completed,
    status: 'implementing', currentPhase: 'implementing', round: 0, reviews: [],
    stages: completed.stages.flatMap(stage => {
      if (stage.phase === 'reviewing' || stage.phase === 'fixing') return [];
      if (stage.phase === 'implementing' && stage.role === 'backend') {
        return [{ ...stage, status: 'running', summary: '', finishedAt: undefined, files: undefined,
          fileFingerprints: undefined, changeApplied: undefined, output: undefined }];
      }
      return [stage];
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, checkpointIds: [], activeEdgeIds: [],
  };
  await restoreInterruptedRun(f, snapshot);
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.ok(requests.slice(fromResume).some(task => task.startsWith('[implementing/frontend/0]')));
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '子目录恢复版');
});

test('必要实现角色失败后，综合审测通过也不能直接交付', { timeout: 60_000 }, async t => {
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return toolCount ? '' : [['write_file', { path: '../越界前端.txt', content: '不应写入' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '后端已完成' }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('必要角色交付门槛');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'halted');
  assert.equal(done.haltReason, 'repeated_error');
  assert.match(done.finalReportMd, /未完成|必要角色|重复/u);
  assert.match(done.finalReportMd, /未完成|必要角色/u);
  assert.ok(done.reviews.at(-1).issues.some(item => item.owner === 'frontend' && /实现阶段未完成/u.test(item.summary)));
});

test('必要角色只返工文字、没有落盘证据时，第二轮普通通过仍不能解除交付阻断', { timeout: 60_000 }, async t => {
  let reviewCount = 0;
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return toolCount ? '' : [['write_file', { path: '../越界前端.txt', content: '不应写入' }]];
    }
    if (task.startsWith('[fixing/frontend/')) return '已核对，当前没有文件需要修改';
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '后端已完成' }]];
    }
    if (task.startsWith('[reviewing/')) return ++reviewCount === 1 ? review(issue('frontend')) : review();
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('零文件返工不能解除阻断');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'halted');
  assert.equal(done.haltReason, 'repeated_error');
  const fixes = done.stages.filter(stage => stage.phase === 'fixing' && stage.role === 'frontend');
  assert.ok(fixes.length >= 1);
  assert.equal(fixes[0].files.length, 0);
  assert.ok(done.reviews.at(-1).issues.some(item => (
    item.owner === 'frontend' && item.id === 'required-role/frontend' && /无需变更/u.test(item.summary)
  )));
});

test('后端返工后，旧的前端无需变更结论不能替新工作区放行', { timeout: 60_000 }, async t => {
  let reviewCount = 0;
  const firstReview = JSON.stringify({
    passed: false,
    summary: '第一版接口需要后端修改',
    issues: [issue('backend', '修正接口契约')],
    roleReviews: [{
      role: 'frontend',
      decision: 'no_change_required',
      reason: '第一版接口与现有前端兼容',
    }],
  });
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return toolCount ? '' : [['write_file', { path: '../越界前端.txt', content: '不应写入' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '第一版接口' }]];
    }
    if (task.startsWith('[fixing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '第二版接口' }]];
    }
    if (task.startsWith('[reviewing/')) return ++reviewCount === 1 ? firstReview : review();
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('后端返工后旧前端复核失效');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'halted');
  assert.notEqual(done.status, 'completed');
  assert.ok(done.reviews.at(-1).issues.some(item => (
    item.owner === 'frontend' && item.id === 'required-role/frontend' && /无需变更/u.test(item.summary)
  )));
});

test('第六轮 P1-1：review_only 合法超长 JSON（summary 含 60k / 65k 个 a）均一次解析通过完成', { timeout: 60_000 }, async t => {
  for (const repeatCount of [60_000, 65_000]) {
    let reviewCalls = 0;
    const expectedSummary = 'ok' + 'a'.repeat(repeatCount);
    const f = await fixture(t, ({ task }) => {
      if (task.startsWith('[reviewing/')) {
        reviewCalls += 1;
        return JSON.stringify({ passed: true, summary: expectedSummary, issues: [] });
      }
      return '已完成';
    });
    await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false });
    const started = await f.launch(`验证审测合法长 JSON ${repeatCount}`, { mode: 'review_only' });
    assert.equal(started.code, 0, started.message);
    const done = await f.latest(item => item.id === started.data.id && terminal(item));
    assert.equal(done.status, 'completed', `${repeatCount} 长度合法审测 JSON 应直接通过：${done.errorMessage ?? ''}`);
    assert.equal(reviewCalls, 1, `${repeatCount} 长度合法审测 JSON 必须只调用 1 次`);
    assert.equal(done.reviews.at(-1)?.passed, true);
    assert.equal(done.reviews.at(-1)?.summary.length, expectedSummary.length);
  }
});
