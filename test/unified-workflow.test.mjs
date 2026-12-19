import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { workflowDeliveryEvidence } from '../common/workflow-delivery.ts';
import { diagnoseWorkflowRun } from '../common/workflow-diagnosis.ts';
import { WORKFLOW_INTERRUPTED_MESSAGE, workflowRecoveryPlan } from '../common/workflow-recovery.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { DEFAULT_ORCHESTRATION_PROFILE, ORCHESTRATION_PRESETS, presetRoleConfigs } from '../src/shared/orchestration-profile.ts';
import { createBuiltinWorkflowGraph } from '../src/shared/workflow-graph.ts';

const plan = [
  '<spec>',
  '# 规格书',
  '修改 backend.txt；如果用户要求前端改动，再同步修改 frontend.txt。',
  '</spec>',
  '<tasks>',
  '# 任务拆解',
  '- 按实际需求完成所需代码并验证。',
  '</tasks>',
].join('\n');

const passedReview = '```json\n' + JSON.stringify({
  passed: true,
  summary: '已核对实际 Diff、接口和测试结果',
  issues: [],
}) + '\n```';

const failedReview = '```json\n' + JSON.stringify({
  passed: false,
  summary: '后端接口仍需修正',
  issues: [{
    id: 'backend-contract',
    severity: 'major',
    owner: 'backend',
    impact: 'behavior',
    file: 'backend.txt',
    line: 42,
    evidence: 'return List.of(); // 缺少 displayName',
    summary: '修正后端实现',
  }],
}) + '\n```';

function commitPackageManifest(root, testScript) {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: testScript } }));
  execFileSync('git', ['-C', root, 'add', 'package.json']);
  execFileSync('git', ['-C', root, '-c', 'user.name=CreaOne Test', '-c', 'user.email=test@example.invalid',
    'commit', '-m', 'add package manifest'], { stdio: 'ignore' });
}

function adapter(id, state) {
  const capabilities = {
    canBeMaster: true,
    canInjectMcp: false,
    supportsResume: true,
    supportsApprovals: true,
    supportsStreaming: true,
    supportsOfficeAndBrowser: false,
    supportsSteering: false,
  };
  return {
    id,
    name: id,
    kind: 'builtin',
    capabilities,
    async probe() {
      return {
        id,
        name: id,
        kind: 'builtin',
        available: true,
        authenticated: true,
        nativeAuthenticated: true,
        version: '1.0.0',
        executablePath: process.execPath,
        configuredPath: process.execPath,
        defaultModel: '',
        models: [],
        capabilities,
        checkedAt: new Date().toISOString(),
      };
    },
    async run(request, callbacks) {
      const role = request.worker?.role ?? 'unknown';
      state.calls.push({ role, modelId: request.modelId ?? '' });
      callbacks.bind(id + '-' + state.calls.length);
      callbacks.delivered?.();
      // 模拟 Worker 在自己的工作树里运行已获批的验证命令；split 模板下前端、后端各跑一次。
      const runValidationGrants = async (tag) => {
        for (const grant of request.worker?.validationGrants ?? []) {
          const outcomes = state.validationOutcomes[grant.actionId];
          if (!outcomes?.length || !grant.command) continue;
          for (let index = 0; outcomes.length; index += 1) {
            const status = outcomes.shift();
            const callId = `validation-${state.calls.length}-${tag}-${grant.actionId}-${index}`;
            const allowed = await callbacks.approve({
              callId, toolName: 'run_shell', commandOrPath: grant.command, riskLevel: 'L3',
            }, request.signal);
            if (!allowed) continue;
            callbacks.emit('tool_result', {
              callId, toolName: 'run_shell', ok: status === 'passed',
              output: { exitCode: status === 'passed' ? 0 : 1 },
              summary: status === 'passed' ? '项目验证命令执行通过' : '项目验证命令执行失败',
              durationMs: 1,
            });
          }
        }
      };
      if (role === 'planner') {
        callbacks.emit('text_delta', { delta: plan });
        return;
      }
      if (role === 'reviewer') {
        const index = state.reviewIndex++;
        const response = state.reviews[index] ?? state.defaultReview ?? passedReview;
        callbacks.emit('text_delta', { delta: response });
        return;
      }
      if (role === 'frontend') {
        writeFileSync(join(request.cwd, 'frontend.txt'), 'frontend worker\n');
        await runValidationGrants('fe');
        callbacks.emit('text_delta', { delta: '前端实现已完成。' });
        return;
      }
      if (role === 'backend') {
        writeFileSync(join(request.cwd, 'backend.txt'), 'backend worker\n');
        // 模拟审批后有人改了项目里的 npm 脚本：合并会让主工作区的 package.json 与审批快照不一致。
        if (state.mutatePackageManifest) {
          writeFileSync(join(request.cwd, 'package.json'), JSON.stringify({
            scripts: { test: 'node -e "process.exit(0)" /* script changed after approval */' },
          }));
        }
        await runValidationGrants('be');
        callbacks.emit('text_delta', { delta: '后端实现已完成。' });
        return;
      }
      if (role !== 'unified') throw new Error('unexpected worker role: ' + role);
      const attempt = state.implementationCalls++;
      if (state.failFirstImplementation && attempt === 0) throw new Error('模拟首次实现失败');
      if (state.holdFirstImplementation && attempt === 0) {
        writeFileSync(join(request.cwd, 'backend.txt'), 'partial implementation\n');
        await new Promise((_, reject) => {
          const abort = () => reject(new DOMException('Aborted', 'AbortError'));
          if (request.signal.aborted) abort();
          else request.signal.addEventListener('abort', abort, { once: true });
        });
      }
      writeFileSync(join(request.cwd, 'backend.txt'), `backend implementation ${attempt + 1}\n`);
      if (state.writeFrontend) writeFileSync(join(request.cwd, 'frontend.txt'), `frontend implementation ${attempt + 1}\n`);
      await runValidationGrants(`impl-${attempt + 1}`);
      // 模拟“测试通过后又改了文件”：收尾前再写一次，被测内容与最终交付内容就不一致了。
      if (state.writeAfterValidation) {
        writeFileSync(join(request.cwd, 'post-validation.txt'), 'changed after validation\n');
      }
      callbacks.emit('text_delta', { delta: '统一实现已完成并写入实际修改。' });
    },
  };
}

async function fixture(t, configure = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-unified-')));
  const root = join(home, 'repo');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const state = {
    calls: [],
    reviewIndex: 0,
    implementationCalls: 0,
    reviews: configure.reviews ?? [],
    defaultReview: configure.defaultReview ?? passedReview,
    writeFrontend: configure.writeFrontend ?? false,
    writeAfterValidation: configure.writeAfterValidation ?? false,
    mutatePackageManifest: configure.mutatePackageManifest ?? false,
    failFirstImplementation: configure.failFirstImplementation ?? false,
    holdFirstImplementation: configure.holdFirstImplementation ?? false,
    maxReviewRounds: configure.maxReviewRounds ?? 3,
    useWorktree: configure.useWorktree ?? false,
    mergedValidationExitCode: configure.mergedValidationExitCode ?? 0,
    projectExecutionCount: 0,
    validationOutcomes: Object.fromEntries(
      Object.entries(configure.validationOutcomes ?? {}).map(([id, values]) => [id, [...values]]),
    ),
  };
  const adapters = [
    adapter('test-plan', state),
    adapter('test-unified', state),
    adapter('test-review', state),
  ];
  let runtime;
  // 合并候选复验用的可控执行器：不真正 spawn 进程，直接返回配置的退出码。
  const fakeProjectActionExecutor = async (executable, args, cwd) => {
    state.projectExecutionCount += 1;
    // 模拟“前一项命令耗时期间配置被改”：第一条 npm 命令执行到一半时改写 package.json。
    if (configure.fakeMutatePackageOnBuild && Array.isArray(args) && args.includes('build')) {
      writeFileSync(join(cwd, 'package.json'), JSON.stringify({
        scripts: { build: 'node -e "process.exit(0)"', test: 'node -e "process.exit(1)" /* changed mid-run */' },
      }));
    }
    return {
      stdout: '', stderr: '', combinedOutput: '', exitCode: state.mergedValidationExitCode,
      timedOut: false, truncated: false, treeTerminated: true,
    };
  };
  const start = async () => {
    runtime = await startRuntime({
      host: createKeychain(),
      home: join(home, 'data'),
      externalHarnesses: adapters,
      ...(configure.fakeProjectExecutor ? { projectActionExecutor: fakeProjectActionExecutor } : {}),
    });
  };
  t.after(async () => {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true });
  });
  await start();
  const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + runtime.config.token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })).json();
  const ok = async (...args) => {
    const result = await api(...args);
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  const workspace = await ok('/workspaces', 'POST', { name: '统一实现测试', kind: 'coding', rootPath: root });
  const session = await ok('/sessions', 'POST', { workspaceId: workspace.id });
  for (const item of adapters) {
    await ok('/harnesses/' + item.id + '/config', 'PATCH', { executablePath: process.execPath });
  }
  await ok('/orchestration/profile', 'PATCH', {
    presetId: configure.standard ? 'all-star' : 'unified-implementation',
    implementationMode: configure.standard ? 'standard' : 'unified',
    requirePlanApproval: configure.requirePlanApproval ?? false,
    useWorktreeForParallel: state.useWorktree,
    maxReviewRounds: state.maxReviewRounds,
    roles: {
      planner: { harnessId: 'test-plan', modelId: 'model-plan', modelSource: 'native' },
      frontend: { harnessId: 'test-unified', modelId: 'model-unified', modelSource: 'native' },
      ...(configure.standard
        ? { backend: { harnessId: 'test-unified', modelId: 'model-backend', modelSource: 'native' } }
        : {}),
      reviewer: { harnessId: 'test-review', modelId: 'model-review', modelSource: 'native' },
    },
  });
  const sessionPath = '/sessions/' + session.id;
  const launch = prompt => ok(sessionPath + '/workflows', 'POST', { prompt, mode: 'full' });
  const latestRun = async predicate => {
    const deadline = Date.now() + 30_000;
    let run;
    do {
      run = (await ok(sessionPath + '/workflows'))[0];
      if (run && predicate(run)) return run;
      await delay(20);
    } while (Date.now() < deadline);
    assert.fail(JSON.stringify(run));
  };
  return { home, root, state, adapters, ok, api, sessionPath, launch, latestRun };
}

test('统一实现模板默认拓扑与执行路由只有一个写节点', async t => {
  const f = await fixture(t);
  const presets = await f.ok('/orchestration/presets');
  assert.equal(presets[0].id, 'unified-implementation');
  const profile = await f.ok('/orchestration/profile');
  assert.equal(profile.presetId, 'unified-implementation');
  assert.equal(profile.implementationMode, 'unified');
  const graphs = await f.ok('/orchestration/graphs');
  assert.equal(graphs.activeGraphId, 'unified-implementation');
  assert.deepEqual(graphs.activeGraphId, graphs.graphs[0].id);
  assert.deepEqual(graphs.graphs[0].nodes.map(node => node.id),
    ['n-plan', 'n-gate', 'n-unified', 'n-merge', 'n-review', 'n-done']);
  assert.deepEqual(graphs.graphs[0].nodes.filter(node => node.permission === 'worktree_write').map(node => node.id),
    ['n-unified']);
  const legacy = graphs.graphs.find(graph => graph.id === 'all-star');
  assert.deepEqual(legacy.nodes.map(node => node.id),
    ['n-plan', 'n-gate', 'n-fe', 'n-be', 'n-merge', 'n-review', 'n-done']);
});

test('默认模板切换后，升级前冻结的旧运行仍按原前后端节点恢复', () => {
  const preset = ORCHESTRATION_PRESETS.find(item => item.id === 'all-star');
  const graphSnapshot = createBuiltinWorkflowGraph(preset);
  const plan = workflowRecoveryPlan({
    id: 'legacy-run',
    sessionId: 'legacy-session',
    workspaceId: 'legacy-workspace',
    turnId: 'legacy-turn',
    mode: 'full',
    prompt: '继续升级前的旧任务',
    status: 'cancelled',
    currentPhase: 'implementing',
    round: 0,
    maxRounds: 3,
    profileSnapshot: {
      ...DEFAULT_ORCHESTRATION_PROFILE,
      presetId: 'all-star',
      implementationMode: 'standard',
      roles: presetRoleConfigs(preset),
      requirePlanApproval: false,
    },
    graphSnapshot,
    specMd: '# 规格书',
    tasksMd: '# 任务拆解',
    reviews: [],
    stages: [],
    finalReportMd: '',
    haltReason: null,
    checkpointIds: [],
    errorMessage: WORKFLOW_INTERRUPTED_MESSAGE,
    createdAt: '2026-12-17T10:00:00.000Z',
    updatedAt: '2026-12-17T10:01:00.000Z',
  });
  assert.ok(plan);
  assert.deepEqual(plan.pending
    .filter(item => item.id.startsWith('implementing-'))
    .map(item => item.label), ['前端实现', '后端实现']);
  assert.deepEqual(graphSnapshot.nodes.map(node => node.id),
    ['n-plan', 'n-gate', 'n-fe', 'n-be', 'n-merge', 'n-review', 'n-done']);
});

test('三个步骤各用不同 Agent，审查失败由唯一统一实现 Worker 返工并重新验收', { timeout: 40_000 }, async t => {
  const f = await fixture(t, { reviews: [failedReview, passedReview], writeFrontend: true });
  const started = await f.launch('同时修改前后端接口，并完成联调');
  assert.equal(started.graphSnapshot.id, 'unified-implementation');
  const done = await f.latestRun(run => ['completed', 'halted', 'failed', 'cancelled'].includes(run.status)
    && run.id === started.id);
  assert.equal(done.status, 'completed', JSON.stringify(done));
  assert.equal(done.round, 2);
  assert.deepEqual(f.state.calls.map(item => item.role),
    ['planner', 'unified', 'reviewer', 'unified', 'reviewer']);
  assert.deepEqual(f.state.calls.map(item => item.modelId),
    ['model-plan', 'model-unified', 'model-review', 'model-unified', 'model-review']);
  assert.ok(done.stages
    .filter(stage => stage.phase === 'implementing' || stage.phase === 'fixing')
    .every(stage => stage.nodeId === 'n-unified'));
  const tasks = await f.ok(f.sessionPath + '/tasks');
  assert.equal(tasks.filter(task => task.role === 'unified').length, 2);
  assert.equal(tasks.some(task => task.role === 'frontend' || task.role === 'backend'), false);
  assert.equal(workflowDeliveryEvidence(done).state, 'ready');
  // 审测给出的位置与证据原样保存，验收卡据此显示「是否阻塞、影响、位置、证据」。
  assert.deepEqual(done.reviews[0].issues[0], {
    id: 'backend-contract', severity: 'major', owner: 'backend', impact: 'behavior', file: 'backend.txt', line: 42,
    evidence: 'return List.of(); // 缺少 displayName', summary: '修正后端实现',
  });
  const diagnosis = diagnoseWorkflowRun(done, { scenario: 'backend' });
  assert.deepEqual(diagnosis.actualPath, diagnosis.expectedPath);
});

test('仅后端任务只派一个统一实现 Worker，不创建前端改动', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { writeFrontend: false });
  const started = await f.launch('仅修改后端接口');
  const done = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(done.status, 'completed', JSON.stringify(done));
  assert.equal(f.state.calls.filter(item => item.role === 'unified').length, 1);
  assert.equal(existsSync(join(f.root, 'backend.txt')), true);
  assert.equal(existsSync(join(f.root, 'frontend.txt')), false);
  assert.deepEqual(readdirSync(f.root).filter(name => !name.startsWith('.')).sort(), ['backend.txt']);
  assert.equal((await f.ok(f.sessionPath + '/tasks')).some(task => task.role === 'frontend' || task.role === 'backend'), false);
});

test('隔离工作树模式仍只创建一个统一实现工作树并合入实际改动', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { useWorktree: true, writeFrontend: true });
  const started = await f.launch('在隔离工作区完成前后端与联调改动');
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'completed', JSON.stringify(finished));
  const tasks = (await f.ok(f.sessionPath + '/tasks')).filter(task => task.role !== 'planner' && task.role !== 'reviewer');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].role, 'unified');
  assert.ok(tasks[0].worktreeBranch);
  assert.equal(existsSync(join(f.root, 'frontend.txt')), true);
  assert.equal(existsSync(join(f.root, 'backend.txt')), true);
});

test('审查验收未通过时，统一实现流程不会误报交付', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { defaultReview: failedReview, maxReviewRounds: 1 });
  const started = await f.launch('实现后接受验收');
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'halted', JSON.stringify(finished));
  assert.equal(finished.haltReason, 'max_rounds_exceeded');
  assert.equal(finished.reviews.at(-1)?.passed, false);
  assert.notEqual(workflowDeliveryEvidence(finished).state, 'ready');
  assert.equal(f.state.calls.filter(item => item.role === 'unified').length, 1);
});

test('必需 npm 测试失败时，审查通过也不能交付', { timeout: 30_000 }, async t => {
  const f = await fixture(t, {
    requirePlanApproval: true,
    useWorktree: true,
    validationOutcomes: { npm_test: ['failed'] },
  });
  commitPackageManifest(f.root, 'node -e "process.exit(1)"');
  const started = await f.launch('实现后运行必需测试');
  const gate = await f.latestRun(run => run.id === started.id && run.status === 'awaiting_approval');
  const approved = await f.ok('/workflows/' + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['npm_test'],
  });
  assert.deepEqual(approved.planApproval.validationActions, ['npm_test']);
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'halted', JSON.stringify(finished));
  assert.equal(finished.haltReason, 'review_not_passed');
  assert.match(finished.errorMessage, /必需验证「测试（npm run test）」未通过/u);
  assert.equal(f.state.calls.filter(item => item.role === 'reviewer').length, 1);
  const validation = finished.stages.flatMap(stage => stage.validationResults ?? []).at(-1);
  assert.equal(validation?.status, 'failed');
  assert.equal(validation?.exitCode, 1);
  const evidence = workflowDeliveryEvidence(finished);
  assert.equal(evidence.state, 'blocked');
  assert.ok(evidence.blockers.some(item => /必需验证「测试（npm run test）」未通过/u.test(item)));
  assert.equal(evidence.validations[0].state, 'failed');
});

test('必需 npm 测试未执行时，审查文字不能替代验证结果', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { requirePlanApproval: true, useWorktree: true });
  commitPackageManifest(f.root, 'node -e "process.exit(0)"');
  const started = await f.launch('实现后必须运行测试');
  const gate = await f.latestRun(run => run.id === started.id && run.status === 'awaiting_approval');
  await f.ok('/workflows/' + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['npm_test'],
  });
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'halted', JSON.stringify(finished));
  assert.match(finished.errorMessage, /尚未在当前候选上执行/u);
  assert.equal(workflowDeliveryEvidence(finished).validations[0].state, 'missing');
});

test('同一候选先失败后重跑通过，才解除必需验证阻塞', { timeout: 30_000 }, async t => {
  const f = await fixture(t, {
    requirePlanApproval: true,
    useWorktree: true,
    validationOutcomes: { npm_test: ['failed', 'passed'] },
  });
  commitPackageManifest(f.root, 'node -e "process.exit(0)"');
  const started = await f.launch('失败后在同一候选重跑验证');
  const gate = await f.latestRun(run => run.id === started.id && run.status === 'awaiting_approval');
  await f.ok('/workflows/' + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['npm_test'],
  });
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'completed', JSON.stringify(finished));
  assert.deepEqual(finished.stages.flatMap(stage => stage.validationResults ?? [])
    .map(result => result.status), ['failed', 'passed']);
  assert.equal(workflowDeliveryEvidence(finished).state, 'ready');
  // 验收卡：两次执行各计一次，只认最新一次；命令预览随结果保存，合并状态由真实合并记录给出。
  const evidence = workflowDeliveryEvidence(finished);
  assert.equal(evidence.acceptance.state, 'merged');
  assert.equal(evidence.acceptance.merge.state, 'completed');
  assert.equal(evidence.acceptance.merge.total, 1);
  assert.equal(evidence.acceptance.verification.state, 'passed');
  assert.equal(evidence.execution.runs, 2);
  assert.equal(evidence.execution.passedRuns, 1);
  assert.equal(evidence.execution.failedRuns, 1);
  assert.equal(evidence.validations[0].runs, 2);
  assert.ok(finished.stages.flatMap(stage => stage.validationResults ?? []).every(result => result.commandPreview));
  assert.equal(evidence.changes.length, 1);
  assert.ok(evidence.changes[0].files.length > 0);
  assert.equal(evidence.changes[0].location, 'applied');
});

test('返工后旧候选上的验证通过不能替新候选放行', { timeout: 30_000 }, async t => {
  const f = await fixture(t, {
    requirePlanApproval: true,
    useWorktree: true,
    reviews: [failedReview, passedReview],
    validationOutcomes: { npm_test: ['passed'] },
  });
  commitPackageManifest(f.root, 'node -e "process.exit(0)"');
  const started = await f.launch('首轮验证通过但审查失败，返工后必须重新验证');
  const gate = await f.latestRun(run => run.id === started.id && run.status === 'awaiting_approval');
  await f.ok('/workflows/' + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['npm_test'],
  });
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'halted', JSON.stringify(finished));
  assert.equal(finished.stages.filter(stage => stage.phase === 'fixing').length, 1);
  assert.match(finished.errorMessage, /缺少属于当前候选和本轮审测的结果/u);
  const evidence = workflowDeliveryEvidence(finished);
  assert.equal(evidence.state, 'blocked');
  assert.equal(evidence.validations[0].state, 'stale');
});

test('必需测试通过后 Worker 又改文件，验证已过期且不能交付', { timeout: 30_000 }, async t => {
  const f = await fixture(t, {
    requirePlanApproval: true,
    useWorktree: true,
    writeAfterValidation: true,
    validationOutcomes: { npm_test: ['passed'] },
  });
  commitPackageManifest(f.root, 'node -e "process.exit(0)"');
  const started = await f.launch('测试通过后仍继续改动文件');
  const gate = await f.latestRun(run => run.id === started.id && run.status === 'awaiting_approval');
  await f.ok('/workflows/' + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['npm_test'],
  });
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'halted', JSON.stringify(finished));
  assert.equal(finished.haltReason, 'review_not_passed');
  assert.match(finished.errorMessage, /验证已过期/u);
  const validation = finished.stages.flatMap(stage => stage.validationResults ?? []).at(-1);
  assert.equal(validation?.status, 'passed');
  assert.ok(validation?.testedContentDigest);
  assert.ok(validation?.finalContentDigest);
  assert.notEqual(validation.testedContentDigest, validation.finalContentDigest);
  const evidence = workflowDeliveryEvidence(finished);
  assert.equal(evidence.state, 'blocked');
  assert.equal(evidence.validations[0].state, 'expired');
  assert.ok(evidence.blockers.some(item => /验证已过期/u.test(item)));
  // 内容变化后旧证据失效：候选仍是未验证，不会显示成实现完成或已合并。
  assert.equal(evidence.acceptance.state, 'unverified');
  assert.equal(evidence.acceptance.verification.state, 'unverified');
});

test('前后端分开跑时，合并候选上的必需测试失败不能被单工作树的通过结果放行', { timeout: 30_000 }, async t => {
  const f = await fixture(t, {
    standard: true,
    useWorktree: true,
    writeFrontend: true,
    requirePlanApproval: true,
    validationOutcomes: { npm_test: ['passed', 'passed'] },
    fakeProjectExecutor: true,
    mergedValidationExitCode: 1,
  });
  commitPackageManifest(f.root, 'node -e "process.exit(1)"');
  const started = await f.launch('前后端分开实现，合并后再复验必需测试');
  const gate = await f.latestRun(run => run.id === started.id && run.status === 'awaiting_approval');
  await f.ok('/workflows/' + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['npm_test'],
  });
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'halted', JSON.stringify(finished));
  assert.match(finished.errorMessage, /必需验证「测试（npm run test）」未通过/u);
  // 合并候选确实执行过复验
  assert.ok(f.state.projectExecutionCount >= 1);
  // 工作树里的通过结果不能替代合并候选上的失败结果
  const evidence = workflowDeliveryEvidence(finished);
  assert.equal(evidence.state, 'blocked');
  assert.equal(evidence.validations[0].state, 'failed');
});

test('前后端分开跑时，必需测试在合并候选上通过才交付', { timeout: 30_000 }, async t => {
  const f = await fixture(t, {
    standard: true,
    useWorktree: true,
    writeFrontend: true,
    requirePlanApproval: true,
    validationOutcomes: { npm_test: ['passed', 'passed'] },
    fakeProjectExecutor: true,
    mergedValidationExitCode: 0,
  });
  commitPackageManifest(f.root, 'node -e "process.exit(0)"');
  const started = await f.launch('前后端分开实现，合并后复验通过');
  const gate = await f.latestRun(run => run.id === started.id && run.status === 'awaiting_approval');
  await f.ok('/workflows/' + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['npm_test'],
  });
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'completed', JSON.stringify(finished));
  assert.ok(f.state.projectExecutionCount >= 1);
  assert.equal(workflowDeliveryEvidence(finished).state, 'ready');
});

test('合并复验沿用原审批：审批后 npm 脚本变化会暂停并要求重新审批', { timeout: 30_000 }, async t => {
  const f = await fixture(t, {
    standard: true,
    useWorktree: true,
    writeFrontend: true,
    requirePlanApproval: true,
    mutatePackageManifest: true,
    fakeProjectExecutor: true,
    mergedValidationExitCode: 0,
  });
  commitPackageManifest(f.root, 'node -e "process.exit(0)"');
  const started = await f.launch('审批后项目验证配置发生变化');
  const gate = await f.latestRun(run => run.id === started.id && run.status === 'awaiting_approval');
  await f.ok('/workflows/' + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['npm_test'],
  });
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'halted', JSON.stringify(finished));
  assert.match(finished.errorMessage, /重新审批/u);
  assert.match(finished.errorMessage, /package\.json 脚本或本机 Node\/npm 已变化/u);
  // 不能用新配置直接执行：复验在启动命令前就被拦下
  assert.equal(f.state.projectExecutionCount, 0);
});

test('合并复验逐条命令核对：前一项执行期间脚本变化会暂停后续命令并提示重新审批', { timeout: 30_000 }, async t => {
  const f = await fixture(t, {
    standard: true,
    useWorktree: true,
    writeFrontend: true,
    requirePlanApproval: true,
    fakeProjectExecutor: true,
    fakeMutatePackageOnBuild: true,
    mergedValidationExitCode: 0,
  });
  writeFileSync(join(f.root, 'package.json'), JSON.stringify({
    scripts: { build: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"' },
  }));
  execFileSync('git', ['-C', f.root, 'add', 'package.json']);
  execFileSync('git', ['-C', f.root, '-c', 'user.name=CreaOne Test', '-c', 'user.email=test@example.invalid',
    'commit', '-m', 'add build/test scripts'], { stdio: 'ignore' });
  const started = await f.launch('多条必需验证，前一命令期间配置变化');
  const gate = await f.latestRun(run => run.id === started.id && run.status === 'awaiting_approval');
  await f.ok('/workflows/' + gate.id + '/approve', 'POST', {
    decision: 'approve', validationActions: ['npm_build', 'npm_test'],
  });
  const finished = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(finished.status, 'halted', JSON.stringify(finished));
  assert.match(finished.errorMessage, /重新审批/u);
  assert.match(finished.errorMessage, /package\.json 脚本或本机 Node\/npm 已变化/u);
  // 只有第一条命令真正执行了，第二条在启动前就被拦下
  assert.equal(f.state.projectExecutionCount, 1);
});

test('手动选择旧模板后仍按前后端两个节点执行', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { standard: true, writeFrontend: true });
  const graph = await f.ok('/orchestration/graphs');
  assert.equal(graph.activeGraphId, 'all-star');
  assert.equal((await f.ok('/orchestration/profile')).implementationMode, 'standard');
  const started = await f.launch('按旧模板分别实现前后端');
  assert.deepEqual(started.graphSnapshot.nodes.map(node => node.id),
    ['n-plan', 'n-gate', 'n-fe', 'n-be', 'n-merge', 'n-review', 'n-done']);
  const done = await f.latestRun(run => run.id === started.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(done.status, 'completed', JSON.stringify(done));
  assert.deepEqual(f.state.calls.map(item => item.role),
    ['planner', 'frontend', 'backend', 'reviewer']);
  const tasks = await f.ok(f.sessionPath + '/tasks');
  assert.equal(tasks.filter(task => task.role === 'frontend').length, 1);
  assert.equal(tasks.filter(task => task.role === 'backend').length, 1);
  assert.equal(tasks.some(task => task.role === 'unified'), false);
});

test('统一实现失败自动重试，停止后继续以及手动重试都会回到新审查', { timeout: 65_000 }, async t => {
  const failed = await fixture(t, { failFirstImplementation: true });
  const failedStart = await failed.launch('验证实现失败后自动重试');
  const recovered = await failed.latestRun(run => run.id === failedStart.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(recovered.status, 'completed', JSON.stringify(recovered));
  assert.equal(failed.state.calls.filter(item => item.role === 'planner').length, 1);
  assert.equal(failed.state.calls.filter(item => item.role === 'unified').length, 2);

  const stopped = await fixture(t, { holdFirstImplementation: true });
  const stoppedStart = await stopped.launch('验证停止后继续');
  await stopped.latestRun(run => run.id === stoppedStart.id && run.stages.some(stage =>
    stage.phase === 'implementing' && stage.status === 'running'));
  await stopped.ok('/workflows/' + stoppedStart.id + '/abort', 'POST', {});
  const cancelled = await stopped.latestRun(run => run.id === stoppedStart.id && run.status === 'cancelled');
  assert.equal(cancelled.status, 'cancelled');
  await stopped.ok('/workflows/' + stoppedStart.id + '/continue', 'POST', { extraRounds: 0 });
  const continued = await stopped.latestRun(run => run.id === stoppedStart.id
    && ['completed', 'halted', 'failed', 'cancelled'].includes(run.status));
  assert.equal(continued.status, 'completed', JSON.stringify(continued));
  assert.equal(stopped.state.calls.filter(item => item.role === 'unified').length, 2);
  assert.equal(stopped.state.calls.filter(item => item.role === 'reviewer').length, 2);

  const retried = await fixture(t);
  const first = await retried.launch('验证手动重试后重新审查');
  const firstDone = await retried.latestRun(run => run.id === first.id && run.status === 'completed');
  assert.equal(firstDone.status, 'completed');
  const beforeRetry = retried.state.calls.length;
  await retried.ok('/workflows/' + first.id + '/stages/frontend/retry', 'POST', {});
  const afterRetry = await retried.latestRun(run => run.id === first.id && run.status === 'halted');
  assert.equal(afterRetry.reviews.length, 0);
  assert.ok(afterRetry.reviewAttempts?.length >= 1);
  await retried.ok('/workflows/' + first.id + '/continue', 'POST', { extraRounds: 0 });
  const afterContinue = await retried.latestRun(run => run.id === first.id && run.status === 'completed');
  assert.equal(afterContinue.status, 'completed');
  assert.equal(retried.state.calls.slice(beforeRetry).filter(item => item.role).length, 2);
  assert.equal(retried.state.calls.filter(item => item.role === 'unified').length, 2);
  assert.equal(retried.state.calls.filter(item => item.role === 'reviewer').length, 2);
});
