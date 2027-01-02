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
import { workflowDeliveryEvidence, workflowValidationEvidence } from '../common/workflow-delivery.ts';
import { workflowRecoveryPlan } from '../common/workflow-recovery.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { formatReworkMinimalContext, recordVisibleFragments, resolveIncrementalDelivery } from '../src/runtime/task-context.ts';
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

test('后端返工后在本轮重新确认前端无需变更，可以交付新工作区', { timeout: 60_000 }, async t => {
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
  const secondReview = JSON.stringify({
    passed: true,
    summary: '已重新核对第二版接口',
    issues: [],
    roleReviews: [{
      role: 'frontend',
      decision: 'no_change_required',
      reason: '第二版接口仍与现有前端兼容',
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
    if (task.startsWith('[reviewing/')) return ++reviewCount === 1 ? firstReview : secondReview;
    return secondReview;
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('后端返工后重新确认前端兼容');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.reviews.at(-1).roleReviews?.find(item => item.role === 'frontend')?.reason, '第二版接口仍与现有前端兼容');
});

test('审测逐项复核未完成角色且确认无需变更后，可记录依据并交付现有成果', { timeout: 60_000 }, async t => {
  const accepted = JSON.stringify({
    passed: true,
    summary: '已复核后端成果，当前验收范围不需要前端改动',
    issues: [],
    roleReviews: [{ role: 'frontend', decision: 'no_change_required', reason: '本次仅交付后端接口，前端需求已明确移出范围' }],
  });
  const f = await fixture(t, async ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      return toolCount ? '' : [['write_file', { path: '../越界前端.txt', content: '不应写入' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '后端已完成' }]];
    }
    return accepted;
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('必要角色复核依据');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.deepEqual(done.reviews.at(-1).roleReviews, [{
    role: 'frontend', decision: 'no_change_required', reason: '本次仅交付后端接口，前端需求已明确移出范围',
  }]);
});

test('编排附件引用跨重跑保留、计入已引用额度，原文件缺失时明确暂停', { timeout: 90_000 }, async t => {
  const prompts = [];
  const f = await fixture(t, async ({ task }) => {
    prompts.push(task);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/frontend/')) {
      const runTag = task.match(/附件重跑 (\d+)/u)?.[1] ?? 'retry';
      return [['write_file', { path: 'frontend.txt', content: '前端实现-' + runTag }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      const runTag = task.match(/附件重跑 (\d+)/u)?.[1] ?? 'retry';
      return [['write_file', { path: 'backend.txt', content: '后端实现-' + runTag }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const upload = async (index, runIndex) => {
    const name = '需求-' + runIndex + '-' + index + '.txt';
    const content = '附件文本标记-' + runIndex + '-' + index;
    const response = await f.api(f.path + '/attachments', 'POST', {
      fileName: name, mime: 'text/plain', size: Buffer.byteLength(content), base64Data: Buffer.from(content).toString('base64'),
    });
    assert.equal(response.code, 0, response.message);
    return { ...response.data, name, content };
  };
  const runs = [];
  let firstAttachment;
  for (let runIndex = 0; runIndex < 3; runIndex++) {
    const attachments = [];
    for (let index = 0; index < 10; index++) attachments.push(await upload(index, runIndex));
    if (runIndex === 0) firstAttachment = attachments[0];
    const started = await f.launch('附件重跑 ' + runIndex, {
      attachments: attachments.map(item => ({ kind: 'file', id: item.id })),
    });
    assert.equal(started.code, 0, started.message);
    const done = await f.latest(run => run.id === started.data.id && terminal(run));
    assert.equal(done.status, 'completed', done.errorMessage);
    assert.equal(done.attachments.length, 10);
    runs.push(done);
  }

  const extra = await upload(10, 0);
  assert.ok(extra.id);

  const beforeRetry = prompts.length;
  const retried = await f.api(f.workflow + runs[0].id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.retryError, null);
  assert.ok(prompts.slice(beforeRetry).some(task => task.includes('附件文本标记-0-0')));

  rmSync(join(f.data, 'attachments', runs[0].sessionId, firstAttachment.id), { force: true });
  const missing = await f.api(f.workflow + runs[0].id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(missing.code, 0, missing.message);
  assert.match(missing.data.retryError, /编排附件缺失或内容已变化：.*需求-0-0\.txt/u);
});

test('需求、附件与规划拼接接近派单上限时按角色裁剪，保留完整需求和验收约束', { timeout: 90_000 }, async t => {
  const prompts = [];
  const longPlan = plan + '\n\n' + '补充规格资料。'.repeat(2_700);
  const f = await fixture(t, async ({ task }) => {
    prompts.push(task);
    if (task.startsWith('[planning/')) return longPlan;
    if (task.startsWith('[implementing/frontend/')) {
      return [['write_file', { path: 'frontend.txt', content: '前端实现' }]];
    }
    if (task.startsWith('[implementing/backend/')) {
      return [['write_file', { path: 'backend.txt', content: '后端实现' }]];
    }
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const attachments = [];
  for (let index = 0; index < 12; index++) {
    const content = (index === 7 ? '验收条件唯一标记：' : '') + '附件-' + index + '：' + '附'.repeat(1_997);
    const uploaded = await f.api(f.path + '/attachments', 'POST', {
      fileName: '资料-' + index + '.txt', mime: 'text/plain', size: Buffer.byteLength(content),
      base64Data: Buffer.from(content).toString('base64'),
    });
    assert.equal(uploaded.code, 0, uploaded.message);
    attachments.push({ kind: 'file', id: uploaded.data.id });
  }
  const requirement = '需求起点' + '甲'.repeat(23_990) + '需求终点';
  const started = await f.launch(requirement, { attachments });
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.ok(prompts.length > 0);
  assert.ok(prompts.every(prompt => prompt.length <= 64_000));
  const implementationPrompt = prompts.find(prompt => prompt.startsWith('[implementing/frontend/0]'));
  assert.ok(implementationPrompt);
  assert.match(implementationPrompt, /需求起点[\s\S]*需求终点/u);
  assert.match(implementationPrompt, /必须使用文件写入\/编辑工具真正修改工作区文件并落盘/u);
  assert.match(implementationPrompt, /编排文档与审测报告通过回复提交/u);
  assert.match(implementationPrompt, /本段已省略/u);
  for (let index = 0; index < 12; index++) {
    assert.match(implementationPrompt, new RegExp('\\[附件 #' + (index + 1) + '\\][^\\n]*资料-' + index + '\\.txt', 'u'));
  }
  assert.match(implementationPrompt, /read_workflow_attachment\(index, offset, limit\)/u);
});

test('审测专项中断只复用已完成结论并补跑剩余节点', { timeout: 60_000 }, async t => {
  const requests = [];
  const f = await fixture(t, ({ task }) => {
    requests.push(task);
    if (task.includes('专项要求0')) return review();
    if (task.includes('专项要求1')) {
      return review();
    }
    return review();
  });
  await saveChecks(f);
  await f.configure({ useWorktreeForParallel: false, maxReviewRounds: 1 });
  await f.restart();
  const started = await f.launch('审测恢复', { mode: 'review_only' });
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const reviewerId = completed.graphSnapshot.nodes.find(node => node.role === 'reviewer').id;
  const snapshot = {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1, reviews: [],
    stages: completed.stages.flatMap(stage => {
      if (stage.nodeId === reviewerId) return [];
      if (stage.nodeId === 'check-1') {
        return [{ ...stage, status: 'running', summary: '', finishedAt: undefined,
          reviewResult: undefined, reviewPassed: undefined, output: undefined }];
      }
      return [stage];
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, checkpointIds: [], activeEdgeIds: []
  };
  assert.ok(snapshot.stages.find(stage => stage.nodeId === 'check-0')?.reviewResult);
  await restoreInterruptedRun(f, snapshot);
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.reviews.length, 1);
  assert.equal(done.stages.filter(stage => stage.nodeId === 'check-0').length, 1);
  assert.equal(done.stages.filter(stage => stage.nodeId === 'check-1').length, 2);
  const resumedRequests = requests.slice(fromResume);
  assert.equal(resumedRequests.some(task => task.includes('专项要求0')), false);
  assert.ok(resumedRequests.some(task => task.includes('专项要求1')));
  assert.ok(resumedRequests.some(task => task.startsWith('[reviewing/reviewer/1]') && !task.includes('专项要求')));
});

test('重复问题真实阻断的恢复预览、记录与实际结算一致，不追加返工或重复审测', { timeout: 60_000 }, async t => {
  const requests = [];
  const f = await fixture(t, ({ task }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[reviewing/')) return review(issue('backend'));
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('末轮结算恢复');
  assert.equal(started.code, 0, started.message);
  const halted = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(halted.status, 'halted');
  assert.equal(halted.haltReason, 'repeated_error');

  const snapshot = {
    ...halted,
    status: 'reviewing', currentPhase: 'reviewing', round: halted.round, maxRounds: halted.round,
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const store = new Store(f.data);
  let interrupted;
  try {
    interrupted = store.workflowRun(halted.id);
  } finally {
    store.close();
  }
  const preview = workflowRecoveryPlan(interrupted);
  assert.equal(preview?.action, 'settle');
  assert.match(preview.pending.find(item => item.id === `settle-${halted.round}`).detail, /连续两轮/u);
  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const settled = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(settled.status, 'halted');
  assert.equal(settled.haltReason, 'repeated_error');
  assert.equal(settled.reviews.length, halted.reviews.length);
  assert.deepEqual(requests.slice(fromResume), []);
  assert.equal(settled.recoveryRecords?.at(-1)?.action, 'settle');
});

test('恢复预览、恢复记录与实际返工共用审测判定，超过旧轮次上限仍只派发一次', { timeout: 60_000 }, async t => {
  const requests = [];
  const f = await fixture(t, ({ task, toolCount }) => {
    requests.push(task.split('\n', 1)[0]);
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初始实现',
      }]];
    }
    if (task.startsWith('[fixing/')) {
      if (toolCount) return '修复完成';
      return [['write_file', { path: 'backend.txt', content: '修复版本' }]];
    }
    if (task.startsWith('[reviewing/reviewer/1]')) return review(issue('backend'));
    return review();
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('旧上限之后的恢复判单');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(completed.reviews.length, 2, '旧 maxReviewRounds 不得截断实际审测');

  const firstFix = completed.stages.findIndex(stage => stage.phase === 'fixing');
  assert.ok(firstFix > 0);
  writeFileSync(join(f.root, 'frontend.txt'), '初始实现');
  writeFileSync(join(f.root, 'backend.txt'), '初始实现');
  const snapshot = {
    ...completed,
    status: 'reviewing',
    currentPhase: 'reviewing',
    round: 1,
    maxRounds: 1,
    reviews: completed.reviews.filter(item => item.round === 1),
    stages: completed.stages.slice(0, firstFix).map(stage => {
      const { invalidatedAt: _at, invalidatedReason: _reason, invalidatedByRound: _round, ...clean } = stage;
      return clean;
    }),
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: [], loopTriggered: false,
  };
  await restoreInterruptedRun(f, snapshot);

  const store = new Store(f.data);
  let interrupted;
  try {
    interrupted = store.workflowRun(completed.id);
  } finally {
    store.close();
  }
  const preview = workflowRecoveryPlan(interrupted);
  assert.equal(preview?.action, 'fix');
  assert.ok(preview.pending.some(item => item.id === 'fixing-1-backend'));
  assert.equal(preview.pending.some(item => item.id === 'settle-1'), false);
  assert.doesNotMatch(preview.pending.map(item => item.detail).join('\n'), /审测上限|轮次耗尽/u);

  const fromResume = requests.length;
  const recovered = await f.api(f.workflow + completed.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === completed.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  const resumedRequests = requests.slice(fromResume);
  assert.ok(resumedRequests.some(task => task.startsWith('[fixing/backend/')));
  assert.equal(done.stages.filter(stage => stage.phase === 'fixing' && stage.role === 'backend').length, 1);
  assert.equal(resumedRequests.some(task => task.startsWith('[fixing/frontend/')), false);
  const record = done.recoveryRecords?.at(-1);
  assert.equal(record?.action, 'fix');
  assert.ok(record?.checks.some(check => check.kind === 'fix' && check.decision === 'rerun' &&
    /后端/u.test(check.label)), JSON.stringify(record?.checks));
  assert.equal(done.reviews.length, 2);
  assert.equal(readFileSync(join(f.root, 'backend.txt'), 'utf8'), '修复版本');
});

test('审测通过后恢复前修改工作区会重新只读审测再交付', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('审测新鲜度');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(reviewCalls, 1);
  assert.ok(completed.reviews[0].workspaceFingerprint);
  const snapshot = {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1,
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  writeFileSync(join(f.root, 'frontend.txt'), '恢复前人工改动');
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(reviewCalls, 2);
  assert.equal(done.reviews.length, 1);
  assert.ok(done.reviews[0].workspaceFingerprint);
  assert.match(done.stages.filter(stage => stage.phase === 'reviewing').at(-1)?.trigger ?? '',
    /工作区在审测后已变化，重新只读检查/u);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '恢复前人工改动');
  assert.equal(done.stages.filter(stage => stage.phase === 'implementing').length, 2);
  const record = done.recoveryRecords?.at(-1);
  assert.equal(record?.action, 'settle');
  assert.equal(record?.sourcePhaseLabel, '只读审测');
  assert.equal(record?.outcome, 'completed');
  assert.ok(record?.checks.some(check => check.kind === 'review' && check.decision === 'rerun' &&
    /工作区已变化/u.test(check.detail)));
  const exported = (await f.api(f.workflow + started.data.id + '/export')).data.markdown;
  assert.match(exported, /## 恢复记录[\s\S]*重新执行 · 第 1 轮审测：审测后工作区已变化/u);
  await f.restart();
  const reloaded = (await f.api(f.path + '/workflows')).data.find(run => run.id === started.data.id);
  assert.equal(reloaded?.recoveryRecords?.at(-1)?.outcome, 'completed');
});

test('审测通过后工作区未变会直接复用结论交付', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('审测复用');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(reviewCalls, 1);
  const snapshot = {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1,
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const plainStore = new Store(f.data);
  let interrupted;
  try {
    interrupted = plainStore.workflowRun(completed.id);
  } finally {
    plainStore.close();
  }
  const preview = workflowRecoveryPlan(interrupted);
  assert.equal(preview?.action, 'settle');
  assert.ok(preview.pending.some(item => item.id === 'settle-1'));
  assert.equal(preview.pending.some(item => item.id.startsWith('fixing-')), false);
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(reviewCalls, 1);
  assert.equal(done.reviews.length, 1);
  assert.equal(done.stages.filter(stage => stage.phase === 'reviewing').length, 1);
  const record = done.recoveryRecords?.at(-1);
  assert.equal(record?.outcome, 'completed');
  assert.ok(record?.checks.some(check => check.kind === 'review' && check.decision === 'reused'));
});

test('全量工作区无法读取时降级核验本次改动文件，并记录覆盖范围', { timeout: 60_000, skip: process.platform === 'win32' }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('全量扫描不可用时核验改动文件');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  const blocked = join(f.root, 'unreadable.bin');
  writeFileSync(blocked, '无法读取的无关文件');
  chmodSync(blocked, 0);
  await restoreInterruptedRun(f, {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1,
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  });
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  chmodSync(blocked, 0o600);
  assert.equal(done.status, 'completed', done.errorMessage ?? done.finalReportMd);
  assert.equal(reviewCalls, 2);
  const verification = done.reviews[0].workspaceVerification;
  assert.equal(verification?.status, 'consistent');
  assert.equal(verification?.scope, 'changed-files');
  assert.equal(verification?.files, 2);
  assert.match(verification?.reason ?? '', /全量工作区无法确认.*无法读取.*已改核验本次改动的 2 个文件/u);
  assert.equal(done.stages.findLast(stage => stage.phase === 'reviewing')?.reviewWorkspaceVerification?.scope, 'changed-files');
});

test('全量无法确认且没有可降级核验的改动文件时，在派发审测前暂停交付', { timeout: 60_000, skip: process.platform === 'win32' }, async t => {
  let f;
  let blocked;
  let reviewCalls = 0;
  f = await fixture(t, ({ task }) => {
    if (task.startsWith('[reviewing/')) reviewCalls += 1;
    return review();
  });
  blocked = join(f.root, 'unreadable.bin');
  writeFileSync(blocked, '无法读取的无关文件');
  chmodSync(blocked, 0);
  await f.configure({ maxReviewRounds: 1 });
  const started = await f.launch('无法形成稳定审测结论', { mode: 'review_only' });
  assert.equal(started.code, 0, started.message);
  const paused = await f.latest(run => run.id === started.data.id && terminal(run));
  chmodSync(blocked, 0o600);
  assert.equal(paused.status, 'halted');
  assert.equal(paused.haltReason, 'review_workspace_changed');
  assert.match(paused.errorMessage ?? '', /无法确认审测开始时工作区是否稳定.*无法读取/u);
  assert.equal(reviewCalls, 0);
  assert.equal(paused.reviews.length, 0);
});

test('审测期间工作区变化会作废结论并自动复查一次，保留人工改动后交付', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (reviewCalls === 1) {
        assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '实现版本');
        writeFileSync(join(f.root, 'frontend.txt'), '审测中人工修改');
      }
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('审测期间修改文件');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage ?? done.finalReportMd);
  assert.equal(reviewCalls, 2);
  const reviewing = done.stages.filter(stage => stage.phase === 'reviewing');
  assert.equal(reviewing.length, 2);
  assert.equal(reviewing[0].reviewPassed, false);
  assert.equal(reviewing[0].reviewResult, undefined);
  assert.match(reviewing[0].summary, /本轮结论作废.*保留当前文件并自动重新只读检查/u);
  assert.equal(reviewing[1].reviewPassed, true);
  assert.ok(reviewing[1].reviewResult?.passed);
  assert.match(reviewing[1].trigger ?? '', /自动重试.*审测期间工作区发生变化/u);
  assert.equal(done.reviews.length, 1);
  assert.ok(done.reviews[0].workspaceFingerprint);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '审测中人工修改');
  const exported = (await f.api(f.workflow + started.data.id + '/export')).data.markdown;
  assert.match(exported, /自动重试 · 审测 1/u);
});

test('审测期间连续修改工作区会暂停交付，继续后从同一轮重新只读审测', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (reviewCalls <= 2) {
        writeFileSync(join(f.root, 'frontend.txt'), '审测第 ' + reviewCalls + ' 次修改');
      }
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('审测持续修改文件');
  assert.equal(started.code, 0, started.message);
  const paused = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(paused.status, 'halted');
  assert.equal(paused.haltReason, 'review_workspace_changed');
  assert.equal(paused.reviews.length, 0);
  assert.match(paused.finalReportMd, /审测期间工作区持续变化.*暂停交付/u);
  assert.equal(reviewCalls, 2);
  const reviewing = paused.stages.filter(stage => stage.phase === 'reviewing');
  assert.equal(reviewing.length, 2);
  assert.ok(reviewing.every(stage => stage.reviewPassed === false && stage.reviewResult === undefined));
  assert.ok(reviewing.every(stage => /本轮结论作废/u.test(stage.summary)));
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '审测第 2 次修改');

  const continued = await f.api(f.workflow + paused.id + '/continue', 'POST', {});
  assert.equal(continued.code, 0, continued.message);
  assert.equal(continued.data.status, 'completed', continued.data.errorMessage);
  assert.equal(continued.data.haltReason, null);
  assert.equal(reviewCalls, 3);
  assert.equal(continued.data.reviews.length, 1);
  assert.ok(continued.data.reviews[0].workspaceFingerprint);
  assert.equal(continued.data.stages.filter(stage => stage.phase === 'reviewing').length, 3);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '审测第 2 次修改');
});

test('手动重跑审测期间持续修改工作区会撤销旧结论并暂停交付', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  let mutateDuringReview = false;
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (mutateDuringReview) {
        writeFileSync(join(f.root, 'frontend.txt'), '重审第 ' + (reviewCalls - 1) + ' 次修改');
      }
      return review();
    }
    return '完成';
  });
  writeFileSync(join(f.root, 'frontend.txt'), '初始内容');
  await f.configure({ maxReviewRounds: 1 });
  const started = await f.launch('手动重跑审测门槛', { mode: 'review_only' });
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(completed.reviews.length, 1);

  mutateDuringReview = true;
  const retried = await f.api(f.workflow + completed.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.match(retried.data.retryError ?? '', /审测期间工作区持续变化.*暂停交付/u);
  assert.equal(retried.data.run.status, 'halted');
  assert.equal(retried.data.run.haltReason, 'review_workspace_changed');
  assert.equal(retried.data.run.reviews.length, 0);
  assert.match(retried.data.run.finalReportMd ?? '', /审测期间工作区持续变化.*暂停交付/u);
  assert.equal(reviewCalls, 3);
  const reviewing = retried.data.run.stages.filter(stage => stage.phase === 'reviewing');
  assert.equal(reviewing.length, 3);
  assert.ok(reviewing.slice(1).every(stage => stage.reviewPassed === false && stage.reviewInvalidated === true &&
    stage.reviewResult === undefined && /本轮结论作废/u.test(stage.summary)));
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '重审第 2 次修改');

  mutateDuringReview = false;
  const continued = await f.api(f.workflow + completed.id + '/continue', 'POST', {});
  assert.equal(continued.code, 0, continued.message);
  assert.equal(continued.data.status, 'completed', continued.data.errorMessage);
  assert.equal(continued.data.reviews.length, 1);
  assert.equal(reviewCalls, 4);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '重审第 2 次修改');
});

test('手动重跑审测首次检测到变化后复查失败，也不会恢复旧交付结论', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  let breakRecheck = false;
  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (!breakRecheck) return review();
      if (reviewCalls === 2) {
        writeFileSync(join(f.root, 'frontend.txt'), '重审期间修改');
        return review();
      }
      return '没有结构化结果';
    }
    return '完成';
  });
  writeFileSync(join(f.root, 'frontend.txt'), '初始内容');
  await f.configure({ maxReviewRounds: 1 });
  const started = await f.launch('手动重跑复查失败', { mode: 'review_only' });
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);

  breakRecheck = true;
  const retried = await f.api(f.workflow + completed.id + '/stages/reviewer/retry', 'POST', {});
  assert.equal(retried.code, 0, retried.message);
  assert.match(retried.data.retryError ?? '', /审测代理未输出有效的审测 JSON 结果/u);
  assert.equal(retried.data.run.status, 'failed');
  assert.equal(retried.data.run.haltReason, null);
  assert.match(retried.data.run.errorMessage ?? '', /本轮审测结论已作废/u);
  assert.equal(retried.data.run.reviews.length, 0);
  assert.equal(reviewCalls, 4);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '重审期间修改');

  breakRecheck = false;
  const continued = await f.api(f.workflow + completed.id + '/continue', 'POST', {});
  assert.equal(continued.code, 0, continued.message);
  assert.equal(continued.data.status, 'completed', continued.data.errorMessage);
  assert.equal(continued.data.reviews.length, 1);
  assert.equal(reviewCalls, 5);
});

test('恢复后的重审期间再次修改文件，也会作废结论并自动复查', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (reviewCalls === 2) {
        assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '恢复前人工修改');
        writeFileSync(join(f.root, 'frontend.txt'), '重审期间再次修改');
      }
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('恢复重审期间修改文件');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(reviewCalls, 1);
  const snapshot = {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1,
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  writeFileSync(join(f.root, 'frontend.txt'), '恢复前人工修改');
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(reviewCalls, 3);
  assert.equal(done.reviews.length, 1);
  assert.ok(done.reviews[0].workspaceFingerprint);
  assert.equal(done.stages.filter(stage => stage.phase === 'reviewing').length, 3);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '重审期间再次修改');
  assert.ok(done.recoveryRecords?.at(-1)?.checks.some(check =>
    check.kind === 'review' && check.decision === 'rerun' && /工作区已变化/u.test(check.detail)));
});

test('自动重审稳定的结论仍按真实问题触发返工', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初始实现'
      }]];
    }
    if (task.startsWith('[fixing/')) {
      if (toolCount) return '修复完成';
      return [['write_file', { path: 'frontend.txt', content: '修复版本' }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      if (reviewCalls === 1) writeFileSync(join(f.root, 'frontend.txt'), '审测期间变化');
      return reviewCalls === 2 ? review(issue('frontend', '需要返工')) : review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('重审保留真实阻塞');
  assert.equal(started.code, 0, started.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(reviewCalls, 3);
  assert.equal(done.reviews.length, 2);
  assert.equal(done.reviews[0].passed, false);
  assert.deepEqual(done.stages.filter(stage => stage.phase === 'fixing').map(stage => stage.role), ['frontend']);
  assert.equal(readFileSync(join(f.root, 'frontend.txt'), 'utf8'), '修复版本');
});

test('旧审测记录缺少工作区摘要时恢复会保守重跑只读审测', { timeout: 60_000 }, async t => {
  let reviewCalls = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '实现版本'
      }]];
    }
    if (task.startsWith('[reviewing/')) {
      reviewCalls += 1;
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('旧审测记录');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(reviewCalls, 1);
  const snapshot = {
    ...completed,
    status: 'reviewing', currentPhase: 'reviewing', round: 1,
    reviews: completed.reviews.map(({ workspaceFingerprint: _ignored, ...item }) => item),
    stages: completed.stages.map(({ reviewWorkspaceFingerprint: _ignored, ...item }) => item),
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(reviewCalls, 2);
  assert.equal(done.reviews.length, 1);
  assert.ok(done.reviews[0].workspaceFingerprint);
  assert.match(done.stages.filter(stage => stage.phase === 'reviewing').at(-1)?.trigger ?? '',
    /无法确认工作区未变化，重新只读检查/u);
  const record = done.recoveryRecords?.at(-1);
  assert.ok(record?.checks.some(check => check.kind === 'review' && check.decision === 'rerun' &&
    /无法确认/u.test(check.detail)));
});

test('返工中断恢复保留有效失败审测作为返工依据，并复用已完成返工', { timeout: 60_000 }, async t => {
  let firstRoundReviews = 0;
  const f = await fixture(t, ({ task, toolCount }) => {
    if (task.startsWith('[planning/')) return plan;
    if (task.startsWith('[implementing/')) {
      if (toolCount) return '已完成写入';
      return [['write_file', {
        path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
        content: '初始实现'
      }]];
    }
    if (task.startsWith('[fixing/')) {
      if (toolCount) return '修复完成';
      return [['write_file', { path: 'backend.txt', content: '修复版本' }]];
    }
    if (task.startsWith('[reviewing/')) {
      if (task.startsWith('[reviewing/reviewer/1]')) {
        firstRoundReviews += 1;
        return review(issue('backend'));
      }
      return review();
    }
    return '完成';
  });
  await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 2 });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
  const started = await f.launch('返工中断审计');
  assert.equal(started.code, 0, started.message);
  const completed = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(completed.status, 'completed', completed.errorMessage);
  assert.equal(firstRoundReviews, 1);
  const fix = completed.stages.find(stage => stage.phase === 'fixing' && stage.role === 'backend');
  assert.ok(fix);
  const snapshot = {
    ...completed,
    status: 'fixing', currentPhase: 'fixing', round: 1,
    reviews: completed.reviews.filter(item => item.round === 1),
    stages: completed.stages.slice(0, completed.stages.indexOf(fix) + 1),
    finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: []
  };
  await restoreInterruptedRun(f, snapshot);
  const plainStore = new Store(f.data);
  let interrupted;
  try {
    interrupted = plainStore.workflowRun(completed.id);
  } finally {
    plainStore.close();
  }
  const preview = workflowRecoveryPlan(interrupted);
  assert.equal(preview?.action, 'review');
  assert.ok(preview.completed.some(item => item.id === 'fixing-1-backend'));
  assert.equal(preview.pending.some(item => item.id.startsWith('fixing-')), false);
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const done = await f.latest(run => run.id === started.data.id && terminal(run));
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(firstRoundReviews, 1, '返工后的文件变化不得让原失败审测重复执行');
  assert.equal(done.reviews.length, 2);
  assert.equal(done.stages.filter(stage => stage.phase === 'fixing').length, 1);
  assert.equal(readFileSync(join(f.root, 'backend.txt'), 'utf8'), '修复版本');
  const record = done.recoveryRecords?.at(-1);
  assert.equal(record?.action, 'review');
  assert.ok(record?.checks.some(check => check.kind === 'review' && check.decision === 'reused'));
  assert.ok(record?.checks.some(check => check.kind === 'fix' && check.decision === 'reused'));
});

test('只读专项逐一执行，综合审测不能覆盖专项阻塞，返工后按快照复审，来源和依据可回放', async t => {
  const f = await fixture(t, ({ task }) => task.startsWith('[fixing/') ? '完成' :
    task.includes('专项要求0') && task.startsWith('[reviewing/reviewer/1]') ? review(issue('backend')) : review());
  await saveChecks(f);
  await f.configure({ useWorktreeForParallel: false });
  await f.restart();
  assert.equal((await f.launch('检查文档', { mode: 'review_only' })).code, 0);
  const done = await f.latest(terminal);
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.deepEqual(done.stages.map(stage => stage.nodeId),
    ['check-0', 'check-1', 'n-review', 'n-be', 'n-fe', 'check-0', 'check-1', 'n-review']);
  assert.equal(done.reviews.length, 2);
  assert.equal(done.reviews[0].passed, false);
  assert.equal(done.reviews[0].issues[0].sourceTitle, '文档检查');
  assert.match(done.stages[3].trigger, /文档检查.*补齐校验/u);
  const route = f.workflow + done.id;
  const exported = (await f.api(route + '/export')).data.markdown;
  assert.match(exported, /执行依据[\s\S]*性能审查/u);
  assert.match(exported, /## 运行诊断[\s\S]*### 实际执行路径[\s\S]*文档检查 → 性能审查 → 审测 1 → 后端返工/u);
  assert.match(exported, /### 专项审查汇总[\s\S]*\| 文档检查 \| 通过 \| 2 \|[\s\S]*\| 性能审查 \| 通过 \| 2 \|/u);
  assert.match(exported, /### 交付核对[\s\S]*- 状态：交付依据齐全[\s\S]*- 有效审测：当前版本审测通过/u);
  const replay = await f.api(route + '/stages/reviewer/retry', 'POST', {});
  assert.deepEqual(replay.data.run.stages.slice(-3).map(stage => stage.nodeId), ['check-0', 'check-1', 'n-review']);
});

test('专项失败时原地重试后停止，拒绝提权、绕过、空提示与额外连线', async t => {
  const f = await fixture(t, () => '格式不正确');
  const graph = await saveChecks(f);
  const path = '/orchestration/graphs/' + graph.id;
  const change = patch => ({ nodes: graph.nodes.map(n => n.id === 'check-0' ? { ...n, ...patch } : n) });
  for (const patch of [change({ permission: 'worktree_write' }), change({ worktreeGroup: true }), change({ prompt: '  ' }),
    change({ title: '性能审查' }), { edges: graph.edges.filter(edge => edge.from !== 'check-1') },
    { edges: [...graph.edges, { id: 'skip', from: 'n-merge', to: 'n-review', kind: 'normal', label: '' }] }]) {
    assert.equal((await f.api(path, 'PATCH', patch)).code, 40001);
  }
  assert.equal((await f.launch('无效专项', { mode: 'review_only' })).code, 0);
  const run = await f.latest(terminal);
  assert.equal(run.status, 'failed');
  assert.match(run.errorMessage, /文档检查/u);
  assert.equal(run.reviews.length, 0);
  assert.deepEqual(run.stages.map(s => s.nodeId), ['check-0', 'check-0']);
});

test('返工上下文的验证结论与交付门禁同源：同动作以最新结论为准，失败、全跳过、过期、范围不足都不提示可复用', () => {
  const at = minute => `2026-12-19T00:${String(minute).padStart(2, '0')}:00.000Z`;
  const passed = {
    actionId: 'npm_test', status: 'passed', summary: '项目验证通过', executedAt: at(1), recordedAt: at(1),
    testedContentDigest: 'a'.repeat(64), finalContentDigest: 'a'.repeat(64), contentScope: 'worktree',
  };
  const reviewRound = { round: 1, passed: false, summary: '', issues: [], finishedAt: at(9) };
  // 与 workflow-pipeline 返工入口相同的接线：必需验证取 workflowValidationEvidence，其余记录作为线索。
  const reworkContext = (validationResults, review = reviewRound) => {
    const run = {
      planApproval: { validationActions: ['npm_test'] },
      stages: [{ id: 's1', phase: 'implementing', status: 'completed', round: 1, validationResults }],
      reviews: review ? [review] : [],
    };
    const evidence = workflowValidationEvidence(run);
    return {
      state: evidence[0].state,
      text: formatReworkMinimalContext({ issues: [], changedFiles: [], validationEvidence: evidence, validationResults }),
    };
  };

  // 同一动作依次通过、通过、失败：只认最新失败，不再列出两条旧通过记录。
  const failedLatest = reworkContext([
    passed,
    { ...passed, executedAt: at(2), recordedAt: at(2) },
    { ...passed, status: 'failed', summary: 'AssertionError: expected 1 to equal 2', exitCode: 1, executedAt: at(3), recordedAt: at(3) },
  ]);
  assert.equal(failedLatest.state, 'failed');
  assert.match(failedLatest.text, /不可复用[\s\S]*npm_test: 失败：AssertionError: expected 1 to equal 2/u);
  assert.doesNotMatch(failedLatest.text, /可优先复用|其他验证线索/u);
  // 测试全部跳过：退出码为 0 也不算通过。
  const skipped = reworkContext([{ ...passed, testStats: { run: 3, failures: 0, errors: 0, skipped: 3 } }]);
  assert.equal(skipped.state, 'failed');
  assert.match(skipped.text, /不可复用[\s\S]*npm_test: 测试全部被跳过/u);
  assert.doesNotMatch(skipped.text, /可优先复用/u);
  // 只核对合并文件、审测时内容已变化：通过也不能复用。
  assert.equal(reworkContext([{ ...passed, contentScope: 'changed-files' }]).state, 'insufficient-scope');
  const expired = reworkContext([{ ...passed, contentScope: 'workspace' }], {
    ...reviewRound,
    workspaceFingerprint: { digest: 'b'.repeat(64), files: 3, bytes: 9 },
    workspaceVerification: { status: 'consistent', scope: 'workspace', files: 3, bytes: 9 },
  });
  assert.equal(expired.state, 'expired');
  assert.match(expired.text, /不可复用[\s\S]*npm_test: 验证通过后工作区内容又发生变化，验证已过期/u);
  assert.doesNotMatch(expired.text, /可优先复用/u);

  // 仍然有效的通过才提示复用；不属于必需验证的探索性命令只作线索，并有多次结果时只保留最新一条。
  const valid = reworkContext([
    passed,
    { actionId: 'compile', status: 'failed', summary: '旧错误', executedAt: at(2), recordedAt: at(2) },
    { actionId: 'compile', status: 'passed', summary: '编译通过', executedAt: at(4), recordedAt: at(4) },
  ]);
  assert.equal(valid.state, 'passed');
  assert.match(valid.text, /可优先复用[\s\S]*- npm_test: 项目验证通过/u);
  assert.match(valid.text, /其他验证线索（非验收依据，以修复后重新运行为准）：\n- compile: passed（编译通过）/u);
  assert.doesNotMatch(valid.text, /旧错误/u);
  // 没有配置必需验证时，全部记录都只是线索，不提示可复用。
  const clueOnly = formatReworkMinimalContext({
    issues: [], changedFiles: [], validationResults: [passed, { actionId: 'compile', status: 'failed', summary: 'tsc 报错', executedAt: at(2), recordedAt: at(2) }],
  });
  assert.doesNotMatch(clueOnly, /可优先复用/u);
  assert.match(clueOnly, /其他验证线索[\s\S]*- npm_test: passed（项目验证通过）\n- compile: failed（tsc 报错）/u);
});

test('返工增量按块分别决定是否重发：需求未变不推断规划与角色补充未变，裁剪后的块只按可见片段确认', () => {
  const roleInstructions = '范围与验收条件。\n\n角色补充要求：必须保持接口兼容';
  // 需求与附件已确认送达，规划与角色要求有变化：角色补充要求必须完整发送，不能因需求未变被丢弃。
  const changed = resolveIncrementalDelivery({ canReuseDelivered: true, skippedKeys: ['requirement', 'attachments'], roleInstructions });
  assert.deepEqual([changed.requirementSkipped, changed.attachmentsSkipped], [true, true]);
  assert.equal(changed.roleInstructions,
    '[增量返工] 沿用原实现会话（以下未变化内容已在本线程中，不再重复注入：原始需求、附件清单与摘录）\n\n' + roleInstructions);
  // 三个块都已确认且未变化：只发一行说明，不再整段重发规划文档。
  const allSkipped = resolveIncrementalDelivery({ canReuseDelivered: true, skippedKeys: ['requirement', 'plan_context', 'attachments'], roleInstructions });
  assert.equal(allSkipped.roleInstructions,
    '[增量返工] 沿用原实现会话（以下未变化内容已在本线程中，不再重复注入：原始需求、规划与角色要求（含角色补充要求）、附件清单与摘录）');
  assert.ok(!allSkipped.roleInstructions.includes('范围与验收条件'));
  // 新建 Worker 或原线程失效：不跳过任何块，完整发送且不带增量说明。
  const fresh = resolveIncrementalDelivery({ canReuseDelivered: false, skippedKeys: ['requirement', 'plan_context'], roleInstructions });
  assert.deepEqual([fresh.requirementSkipped, fresh.attachmentsSkipped, fresh.roleInstructions], [false, false, roleInstructions]);

  // 投递确认只反映实际可见片段：角色要求被派单上限裁剪时按裁剪后文本记哈希，未裁剪的块保持原哈希。
  const plan = { pendingHashes: { requirement: 'r', plan_context: 'full-role', attachments: 'full-attach' } };
  const digest = text => 'digest:' + text;
  const unclipped = { roleClipped: false, roleText: '', excerptsClipped: false, attachmentsText: '' };
  assert.equal(recordVisibleFragments(plan, unclipped, digest), plan, '未裁剪时原样返回');
  const clipped = recordVisibleFragments(plan, { ...unclipped, roleClipped: true, roleText: '角色要求（片段）' }, digest);
  assert.deepEqual(clipped.pendingHashes, { requirement: 'r', plan_context: 'digest:角色要求（片段）', attachments: 'full-attach' });
  assert.notEqual(clipped.pendingHashes.plan_context, digest(roleInstructions), '下一轮按完整内容比较不会命中，未看全的块仍会重发');
  assert.deepEqual(plan.pendingHashes, { requirement: 'r', plan_context: 'full-role', attachments: 'full-attach' }, '不改动原计划');
});

for (const staleMode of ['zero', 'missing']) {
  test(`P1-4：planVersion=1 时旧审测 planVersion ${staleMode === 'zero' ? '为 0' : '缺失'}必须先重新只读审测，不得直接触发返工写入`, { timeout: 60_000 }, async t => {
    const requests = [];
    let recoverPhase = false;
    const writeTasksDuringRecoverBeforeReviewDone = [];
    let reviewCompletedDuringRecover = false;
    const f = await fixture(t, ({ task, toolCount }) => {
      const tag = task.split('\n', 1)[0];
      requests.push(tag);
      if (recoverPhase && (tag.startsWith('[fixing/') || tag.startsWith('[implementing/')) && !reviewCompletedDuringRecover) {
        writeTasksDuringRecoverBeforeReviewDone.push(tag);
      }
      if (task.startsWith('[planning/')) return plan;
      if (task.startsWith('[implementing/')) {
        if (toolCount) return '已完成写入';
        return [['write_file', {
          path: task.includes('/frontend/') ? 'frontend.txt' : 'backend.txt',
          content: '初始实现',
        }]];
      }
      if (task.startsWith('[fixing/')) {
        if (toolCount) return '修复完成';
        return [['write_file', { path: 'backend.txt', content: '不应触发的旧返工写入' }]];
      }
      if (task.startsWith('[reviewing/reviewer/1]') && !recoverPhase) {
        return review(issue('backend'));
      }
      // 恢复后新审测直接通过：绝不得执行旧返工写入。
      if (recoverPhase && task.startsWith('[reviewing/reviewer/')) {
        reviewCompletedDuringRecover = true;
        return review();
      }
      return review();
    });
    await f.configure({ requirePlanApproval: false, useWorktreeForParallel: false, maxReviewRounds: 1 });
    assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);
    const started = await f.launch('P1-4 过期审测反例');
    assert.equal(started.code, 0, started.message);
    const completed = await f.latest(run => run.id === started.data.id && terminal(run));
    assert.equal(completed.status, 'completed', completed.errorMessage);

    const firstFix = completed.stages.findIndex(stage => stage.phase === 'fixing');
    assert.ok(firstFix > 0);
    writeFileSync(join(f.root, 'frontend.txt'), '初始实现');
    writeFileSync(join(f.root, 'backend.txt'), '初始实现');
    const round1Review = { ...completed.reviews.find(item => item.round === 1) };
    if (staleMode === 'zero') round1Review.planVersion = 0;
    else delete round1Review.planVersion;
    const snapshot = {
      ...completed,
      status: 'reviewing',
      currentPhase: 'reviewing',
      round: 1,
      maxRounds: 1,
      planVersion: 1,
      reviews: [round1Review],
      stages: completed.stages.slice(0, firstFix).map(stage => {
        const { invalidatedAt: _at, invalidatedReason: _reason, invalidatedByRound: _round, ...clean } = stage;
        return clean;
      }),
      finalReportMd: '', haltReason: null, errorMessage: null, activeEdgeIds: [], loopTriggered: false,
    };
    await restoreInterruptedRun(f, snapshot);

    const store = new Store(f.data);
    let interrupted;
    try {
      interrupted = store.workflowRun(completed.id);
    } finally {
      store.close();
    }
    const preview = workflowRecoveryPlan(interrupted);
    assert.equal(preview?.action, 'review', '预览必须要求重新只读审测');

    recoverPhase = true;
    const fromResume = requests.length;
    const recovered = await f.api(f.workflow + completed.id + '/recover', 'POST', {});
    assert.equal(recovered.code, 0, recovered.message);
    const done = await f.latest(run => run.id === completed.id && terminal(run));
    assert.equal(done.status, 'completed', done.errorMessage);

    const resumedRequests = requests.slice(fromResume);
    assert.ok(resumedRequests.length > 0);
    assert.match(resumedRequests[0], /^\[reviewing\//u, `首个模型请求必须是只读审测，实际为: ${resumedRequests[0]}`);
    assert.deepEqual(writeTasksDuringRecoverBeforeReviewDone, [], '审测结束前写任务数必须为 0');
    assert.equal(resumedRequests.some(tag => tag.startsWith('[fixing/')), false, '新审测通过后不得执行旧返工');
    const record = done.recoveryRecords?.at(-1);
    assert.equal(record?.checks.some(check => check.kind === 'review' && check.decision === 'reused'), false,
      `过期审测不得标记为 reused: ${JSON.stringify(record?.checks)}`);
    assert.equal(record?.checks.some(check => check.kind === 'review' && check.decision === 'rerun'), true,
      `过期审测必须标记为 rerun: ${JSON.stringify(record?.checks)}`);
    assert.equal(readFileSync(join(f.root, 'backend.txt'), 'utf8'), '初始实现', '最终文件不得被旧意见改动');
  });
}
