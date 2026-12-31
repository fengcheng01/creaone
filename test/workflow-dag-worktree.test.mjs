import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { DagWorkflowEngine } from '../src/runtime/workflow-dag-engine.ts';
import { Store } from '../src/storage/db.ts';
import { GitCheckpoints } from '../src/storage/git-checkpoints.ts';

const node = (id, title, patch = {}) => ({
  id, kind: 'agent', title, modulePrompt: '', prompt: `执行 ${title}`,
  harnessId: 'creaone-native', modelId: '', modelSource: 'inherit', access: 'read_only', outputMode: 'text',
  outputFormat: '', assignmentTargets: [], approvalMessage: '', x: 0, y: 0, ...patch,
});

const mergeWorkflow = (writers) => ({
  engine: 'dag-v1', name: '真实工作树集成', description: '', globalPrompt: '',
  trigger: { mode: 'manual', useWhen: '', examples: [], workspaceIds: [], includeGroups: [], excludePhrases: [] },
  nodes: [
    node('a', 'A 写入', { access: 'worktree_write', prompt: 'WRITE_A' }),
    node('b', 'B 写入', { access: 'worktree_write', prompt: 'WRITE_B' }),
    { ...node('merge', '合并改动', { prompt: '' }), kind: 'merge', access: 'control' },
  ],
  edges: [{ id: 'e-a', from: 'a', to: 'merge' }, { id: 'e-b', from: 'b', to: 'merge' }],
  reworkRules: [], requiredActions: [],
  execution: { maxConcurrency: 4, requireIsolationForParallelWrites: true },
  ...writers,
});

async function until(read, predicate, timeout = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = read();
    if (predicate(value)) return value;
    await delay(10);
  }
  throw new Error('等待自由编排工作树状态超时');
}

async function waitWithin(promise, label, timeoutMs = 30000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`等待${label}超时`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fixture(t, write, cleanup) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-dag-worktree-')));
  const repo = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('config', 'user.name', 'CreaOne');
  git('config', 'user.email', 'creaone@example.invalid');
  writeFileSync(join(repo, 'base.txt'), '基线\n');
  git('add', '.');
  git('commit', '-q', '-m', '基线');

  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '真实仓库', kind: 'coding', rootPath: repo });
  const session = store.createSession({ workspaceId: workspace.id, scene: 'coding', permissionMode: 'full' });
  let activeWorkers = 0;
  let peakWorkers = 0;
  const orchestrator = new OrchestratorEngine({
    store, home: data, publish() {}, isMasterActive: () => true,
    checkpoints: new GitCheckpoints(store, data), gate: { async wait() { return false; } },
    withRepoLock: (_id, _repo, work) => work(),
    registry: { get: () => ({ id: 'creaone-native', async run(request, callbacks) {
      activeWorkers++;
      peakWorkers = Math.max(peakWorkers, activeWorkers);
      try {
        await delay(30);
        await write(request, callbacks, repo);
      } finally {
        activeWorkers--;
      }
    } }) },
  });
  const dag = new DagWorkflowEngine({
    store, orchestrator, publish() {}, assertCanStart() {},
  });
  t.after(async () => {
    cleanup?.();
    dag.close();
    await orchestrator.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { dag, orchestrator, store, repo, session, data, peakWorkers: () => peakWorkers };
}

test('两路真实 Git Worktree 并行写入后只由合并节点落盘', async t => {
  const workersStarted = Promise.withResolvers();
  let started = 0;
  const f = await fixture(t, async (request, callbacks) => {
    started++;
    if (started === 2) workersStarted.resolve();
    await workersStarted.promise;
    const prompt = request.input.content;
    if (prompt.includes('WRITE_A')) writeFileSync(join(request.cwd, 'a-only.txt'), '来自 A\n');
    if (prompt.includes('WRITE_B')) writeFileSync(join(request.cwd, 'b-only.txt'), '来自 B\n');
    callbacks.emit('text_delta', { delta: '写入完成' });
  });
  const saved = f.dag.createTemplate(mergeWorkflow());
  await f.dag.start(f.session.id, {
    graphId: saved.graphId, revision: saved.revision, prompt: '并行实现',
    triggerSource: 'manual', triggerReason: '真实工作树测试',
  });
  const run = await until(() => f.dag.runs(f.session.id)[0],
    item => item.status === 'completed' || item.status === 'blocked');
  assert.equal(run.status, 'completed', run.error);
  assert.equal(f.peakWorkers(), 2);
  assert.equal(run.state.nodes.merge.output, '已合并文件：\na-only.txt\nb-only.txt');
  assert.equal(f.dag.recoveryPreview(run.id).nodes.length, 0);
  assert.equal(readFileSync(join(f.repo, 'a-only.txt'), 'utf8'), '来自 A\n');
  assert.equal(readFileSync(join(f.repo, 'b-only.txt'), 'utf8'), '来自 B\n');
  const evidence = f.dag.runEvidence(run.id);
  assert.match(evidence.nodes.find(item => item.nodeId === 'a').attempts[0].files[0].diffText, /\+来自 A/u);
  const tasks = f.store.agentTasks(f.session.id);
  assert.deepEqual(tasks.map(task => task.status).sort(), ['merged', 'merged']);
  assert.ok(tasks.every(task => !task.worktreePath || !existsSync(task.worktreePath)));
  assert.ok(tasks.every(task => task.files.length === 1));
});

test('P0-1：真实合并链写库失败时保留检查点、原始错误与用户后续修改', { timeout: 30_000 }, async t => {
  const f = await fixture(t, async (request, callbacks) => {
    const prompt = request.input.content;
    if (prompt.includes('WRITE_A')) writeFileSync(join(request.cwd, 'a-only.txt'), '来自 A\n');
    if (prompt.includes('WRITE_B')) writeFileSync(join(request.cwd, 'b-only.txt'), '来自 B\n');
    callbacks.emit('text_delta', { delta: '写入完成' });
  });
  f.store.completeCheckpoint = () => { throw new Error('DB_COMPLETE_FAIL'); };
  const saved = f.dag.createTemplate(mergeWorkflow());
  await f.dag.start(f.session.id, {
    graphId: saved.graphId, revision: saved.revision, prompt: '注入写库失败',
    triggerSource: 'manual', triggerReason: 'P0-1 回归',
  });
  const blocked = await until(() => f.dag.runs(f.session.id)[0],
    item => item.status === 'completed' || item.status === 'blocked');
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.error, /DB_COMPLETE_FAIL/u, '原始合并错误必须可见');

  const records = f.store.checkpointRecords(f.session.id);
  assert.equal(records.length, 1, '尚未完成的检查点必须保留');
  const record = records[0];
  assert.equal(record.afterTree ?? null, null);
  const refValue = execFileSync('git', ['-C', f.repo, 'rev-parse', '--verify', record.beforeRef], { encoding: 'utf8' }).trim();
  assert.equal(refValue, record.beforeTree, 'beforeRef 必须仍指向原树');
  const tasks = f.store.agentTasks(f.session.id);
  assert.ok(tasks.every(task => task.status !== 'merged'), '写库失败不得标记已合并');

  // 用户后续修改与重开 Store 后核对：记录仍可查，且不会被自动重放覆盖。
  writeFileSync(join(f.repo, 'a-only.txt'), '用户后续修改\n');
  const reopened = new Store(f.data);
  try {
    assert.ok(reopened.checkpoint(record.id), '重开 Store 后检查点记录仍可查');
    const again = execFileSync('git', ['-C', f.repo, 'rev-parse', '--verify', record.beforeRef], { encoding: 'utf8' }).trim();
    assert.equal(again, record.beforeTree);
    assert.equal(readFileSync(join(f.repo, 'a-only.txt'), 'utf8'), '用户后续修改\n',
      '失败后不得自动再次合并覆盖用户修改');
  } finally {
    reopened.close();
  }
});

test('真实合并冲突暂停并保留首个结果，人工处理后重试不重复应用已完成分支', async t => {
  const f = await fixture(t, (request, callbacks) => {
    const prompt = request.input.content;
    if (prompt.includes('WRITE_A')) {
      writeFileSync(join(request.cwd, 'a-only.txt'), '来自 A\n');
      writeFileSync(join(request.cwd, 'conflict.txt'), 'A 版本\n');
    }
    if (prompt.includes('WRITE_B')) writeFileSync(join(request.cwd, 'conflict.txt'), 'B 版本\n');
    callbacks.emit('text_delta', { delta: '写入完成' });
  });
  const saved = f.dag.createTemplate(mergeWorkflow());
  await f.dag.start(f.session.id, {
    graphId: saved.graphId, revision: saved.revision, prompt: '制造合并冲突',
    triggerSource: 'manual', triggerReason: '冲突恢复测试',
  });
  const blocked = await until(() => f.dag.runs(f.session.id)[0],
    item => item.status === 'completed' || item.status === 'blocked');
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.error, /合并冲突|无法核对|已暂停/);
  assert.equal(blocked.state.nodes.a.status, 'completed');
  assert.equal(blocked.state.nodes.b.status, 'completed');
  assert.equal(blocked.state.nodes.merge.status, 'failed');
  assert.equal(readFileSync(join(f.repo, 'a-only.txt'), 'utf8'), '来自 A\n');
  assert.equal(readFileSync(join(f.repo, 'conflict.txt'), 'utf8'), 'A 版本\n');

  const before = f.store.agentTasks(f.session.id);
  const taskA = before.find(task => task.role === 'A 写入');
  const taskB = before.find(task => task.role === 'B 写入');
  assert.equal(taskA.status, 'merged');
  assert.equal(taskB.status, 'completed');
  assert.ok(taskB.worktreePath && existsSync(taskB.worktreePath));
  assert.equal(f.store.get("SELECT COUNT(*) AS count FROM events WHERE type='task_merged' AND json_extract(payload_json,'$.taskId')=?",
    taskA.id).count, 1);

  // 用户在暂停期间解决主工作区冲突后，只重试合并节点。已合并分支必须由凭证跳过。
  rmSync(join(f.repo, 'conflict.txt'));
  f.dag.retry(blocked.id, 'merge', blocked.revision, '已手工解决冲突，重新核对剩余分支');
  const completed = await until(() => f.dag.run(blocked.id),
    item => item.status === 'completed' || item.status === 'blocked' && item.revision > blocked.revision);
  assert.equal(completed.status, 'completed', completed.error);
  assert.equal(readFileSync(join(f.repo, 'conflict.txt'), 'utf8'), 'B 版本\n');
  assert.equal(completed.state.nodes.merge.attempts.length, 2);
  assert.equal(completed.state.nodes.merge.output, '已合并文件：\nconflict.txt');
  const after = f.store.agentTasks(f.session.id);
  assert.equal(after.find(task => task.id === taskA.id).mergedAt, taskA.mergedAt);
  assert.equal(f.store.get("SELECT COUNT(*) AS count FROM events WHERE type='task_merged' AND json_extract(payload_json,'$.taskId')=?",
    taskA.id).count, 1);
  assert.equal(after.find(task => task.id === taskB.id).status, 'merged');
});

test('合并期间其他分支阻塞时保存补丁凭证，恢复后只处理剩余补丁', async t => {
  const releaseGateFailure = Promise.withResolvers();
  const releaseFirstMergeReceipt = Promise.withResolvers();
  const firstMergeApplied = Promise.withResolvers();
  let gateAttempts = 0;
  let mergeCalls = 0;
  const f = await fixture(t, async (request, callbacks) => {
    const prompt = request.input.content;
    if (prompt.includes('WRITE_A')) writeFileSync(join(request.cwd, 'a-only.txt'), '来自 A\n');
    if (prompt.includes('WRITE_B')) writeFileSync(join(request.cwd, 'b-only.txt'), '来自 B\n');
    if (prompt.includes('WRITE_C')) writeFileSync(join(request.cwd, 'c-only.txt'), '来自 C\n');
    if (prompt.includes('FAIL_ONCE')) {
      gateAttempts++;
      if (gateAttempts === 1) {
        await releaseGateFailure.promise;
        throw new Error('门禁第一次失败');
      }
    }
    callbacks.emit('text_delta', { delta: '写入完成' });
  }, () => {
    releaseGateFailure.resolve();
    releaseFirstMergeReceipt.resolve();
  });
  const originalMergeTask = f.orchestrator.mergeTask.bind(f.orchestrator);
  f.orchestrator.mergeTask = async (sessionId, taskId) => {
    mergeCalls++;
    const result = await originalMergeTask(sessionId, taskId);
    if (mergeCalls === 1) {
      firstMergeApplied.resolve();
      await releaseFirstMergeReceipt.promise;
    }
    return result;
  };
  const gateway = node('gate', '无关门禁', { prompt: 'FAIL_ONCE' });
  const merge = { ...node('merge', '合并改动', { prompt: '' }), kind: 'merge', access: 'control' };
  const saved = f.dag.createTemplate(mergeWorkflow({
    nodes: [
      node('a', 'A 写入', { access: 'worktree_write', prompt: 'WRITE_A' }),
      node('b', 'B 写入', { access: 'worktree_write', prompt: 'WRITE_B' }),
      node('c', 'C 写入', { access: 'worktree_write', prompt: 'WRITE_C' }),
      gateway,
      merge,
    ],
    edges: [
      { id: 'e-a', from: 'a', to: 'merge' },
      { id: 'e-b', from: 'b', to: 'merge' },
      { id: 'e-c', from: 'c', to: 'merge' },
    ],
  }));
  await f.dag.start(f.session.id, {
    graphId: saved.graphId, revision: saved.revision, prompt: '验证合并阻塞恢复',
    triggerSource: 'manual', triggerReason: '合并回执阻塞回归',
  });

  await waitWithin(firstMergeApplied.promise, '首个合并任务落盘');
  const firstTask = f.store.agentTasks(f.session.id).find(task => task.role === 'A 写入');
  assert.equal(firstTask.status, 'merged');
  releaseGateFailure.resolve();
  const blocked = await until(() => f.dag.runs(f.session.id)[0], run =>
    run.status === 'blocked' && run.state.nodes.gate.status === 'failed');
  // 合并器已经把 A 落盘，但回执尚未返回；此时 DAG 不能丢弃这个正在执行的结果。
  assert.equal(blocked.state.nodes.merge.status, 'running');
  assert.equal(mergeCalls, 1);

  releaseFirstMergeReceipt.resolve();
  const paused = await until(() => f.dag.run(blocked.id), run =>
    run.state.nodes.merge.status === 'waiting' &&
    run.state.nodes.merge.attempts.at(-1)?.status === 'paused');
  const credentials = paused.state.nodes.merge.attempts.at(-1)?.mergeCredentials ?? [];
  assert.equal(credentials.length, 1);
  assert.equal(credentials[0].taskId, firstTask.id);
  assert.match(paused.state.nodes.merge.error ?? '', /只处理剩余补丁/);
  await delay(40);
  assert.equal(mergeCalls, 1, '整图阻塞后不能继续派发剩余合并补丁');

  // 模拟合并器已提交任务与事件、DAG 凭证尚未写入就退出。恢复时必须从
  // task_merged 事件取回落盘时的摘要，不能把当前工作区内容当成新预期。
  const recoveredState = structuredClone(paused.state);
  for (const attempt of recoveredState.nodes.merge.attempts) delete attempt.mergeCredentials;
  f.store.run('UPDATE dag_workflow_runs SET state_json=? WHERE id=?', JSON.stringify(recoveredState), paused.id);

  f.dag.retry(paused.id, 'gate', paused.revision);
  rmSync(join(f.repo, 'a-only.txt'));
  const missingArtifact = await until(() => f.dag.run(paused.id), run =>
    run.status === 'completed' || run.status === 'blocked' && run.revision > paused.revision);
  assert.equal(missingArtifact.status, 'blocked');
  assert.equal(missingArtifact.state.nodes.merge.status, 'blocked');
  assert.equal(missingArtifact.state.nodes.merge.attempts[0].mergeCredentials.length, 1);
  assert.match(missingArtifact.error ?? '', /a-only\.txt（文件已被删除）/u);
  assert.equal(mergeCalls, 1, '发现已合入文件被删除后不能继续合入 B、C');
  assert.equal(existsSync(join(f.repo, 'b-only.txt')), false);
  assert.equal(existsSync(join(f.repo, 'c-only.txt')), false);
  assert.equal(f.store.get("SELECT COUNT(*) AS count FROM events WHERE type='assistant_message' AND json_extract(payload_json,'$.dagRunId')=?",
    missingArtifact.id).count, 0);

  // 只恢复用户文件后显式重试，系统不会自动回写已删除的产物。
  writeFileSync(join(f.repo, 'a-only.txt'), '来自 A\n');
  f.dag.retry(missingArtifact.id, 'merge', missingArtifact.revision, '已恢复 A 的合并产物');
  const completed = await until(() => f.dag.run(paused.id), run =>
    run.status === 'completed' || run.status === 'blocked' && run.revision > missingArtifact.revision);
  assert.equal(completed.status, 'completed', completed.error);
  assert.equal(mergeCalls, 3, '恢复后只处理 B、C，不重复合入 A');
  assert.equal(completed.state.nodes.merge.attempts.length, 2);
  assert.equal(completed.state.nodes.merge.attempts[0].status, 'failed');
  assert.equal(completed.state.nodes.merge.attempts[1].status, 'completed');
  assert.equal(completed.state.nodes.merge.output, '已合并文件：\nb-only.txt\nc-only.txt');
  assert.equal(f.store.get("SELECT COUNT(*) AS count FROM events WHERE type='task_merged' AND json_extract(payload_json,'$.taskId')=?",
    firstTask.id).count, 1);
});

test('同一路径以最后补丁为准，交付前变化只暂停且不覆盖用户文件', async t => {
  const f = await fixture(t, (request, callbacks) => {
    const prompt = request.input.content;
    if (prompt.includes('WRITE_FIRST')) writeFileSync(join(request.cwd, 'shared.txt'), '第一版\n');
    if (prompt.includes('WRITE_SECOND')) {
      assert.equal(readFileSync(join(request.cwd, 'shared.txt'), 'utf8'), '第一版\n');
      writeFileSync(join(request.cwd, 'shared.txt'), '最新版\n');
    }
    callbacks.emit('text_delta', { delta: '写入完成' });
  });
  const firstMerge = { ...node('merge-1', '首次合并', { prompt: '' }), kind: 'merge', access: 'control' };
  const secondMerge = { ...node('merge-2', '更新合并', { prompt: '' }), kind: 'merge', access: 'control' };
  const approval = {
    ...node('approve', '交付确认', { prompt: '', approvalMessage: '确认最终文件' }),
    kind: 'approval', access: 'control',
  };
  const saved = f.dag.createTemplate(mergeWorkflow({
    nodes: [
      node('first', '首次写入', { access: 'worktree_write', prompt: 'WRITE_FIRST' }),
      firstMerge,
      node('second', '后续写入', { access: 'worktree_write', prompt: 'WRITE_SECOND' }),
      secondMerge,
      approval,
    ],
    edges: [
      { id: 'e-first', from: 'first', to: 'merge-1' },
      { id: 'e-update', from: 'merge-1', to: 'second' },
      { id: 'e-second', from: 'second', to: 'merge-2' },
      { id: 'e-approve', from: 'merge-2', to: 'approve' },
    ],
  }));
  await f.dag.start(f.session.id, {
    graphId: saved.graphId, revision: saved.revision, prompt: '验证后续补丁更新同一路径',
    triggerSource: 'manual', triggerReason: '交付前产物核对',
  });
  const waiting = await until(() => f.dag.runs(f.session.id)[0], run => run.status === 'awaiting_approval');
  assert.equal(readFileSync(join(f.repo, 'shared.txt'), 'utf8'), '最新版\n');
  const credentials = ['merge-1', 'merge-2'].map(nodeId =>
    waiting.state.nodes[nodeId].attempts.at(-1).mergeCredentials.find(item => item.files.includes('shared.txt')));
  assert.ok(credentials.every(Boolean));
  assert.ok(credentials[0].sequence < credentials[1].sequence);
  assert.notEqual(credentials[0].fileStates[0].sha256, credentials[1].fileStates[0].sha256);

  // 文件在最终交付前被用户修改。审批只允许继续检查，不能把最后一次合并内容再覆盖回来。
  writeFileSync(join(f.repo, 'shared.txt'), '手工改\n');
  const gate = waiting.state.nodes.approve;
  f.dag.decide(waiting.id, {
    nodeId: 'approve', attemptId: gate.attempts[0].id, decision: 'approve', feedback: '',
    expectedRevision: waiting.revision,
  });
  const changed = await until(() => f.dag.run(waiting.id), run =>
    run.status === 'blocked' && run.state.nodes['merge-2'].status === 'blocked');
  assert.match(changed.error ?? '', /shared\.txt（文件内容已变化）/u);
  assert.equal(readFileSync(join(f.repo, 'shared.txt'), 'utf8'), '手工改\n');
  assert.equal(f.store.get("SELECT COUNT(*) AS count FROM events WHERE type='assistant_message' AND json_extract(payload_json,'$.dagRunId')=?",
    changed.id).count, 0);

  writeFileSync(join(f.repo, 'shared.txt'), '最新版\n');
  f.dag.retry(changed.id, 'merge-2', changed.revision, '已恢复最后一次合并产物');
  const completed = await until(() => f.dag.run(waiting.id), run => run.status === 'completed');
  assert.equal(readFileSync(join(f.repo, 'shared.txt'), 'utf8'), '最新版\n');
  assert.equal(completed.state.nodes['merge-2'].attempts.at(-1).output, '已核对合并文件：\nshared.txt');
  assert.equal(f.store.get("SELECT COUNT(*) AS count FROM events WHERE type='assistant_message' AND json_extract(payload_json,'$.dagRunId')=?",
    completed.id).count, 1);
});

test('A-5：合并落盘后遭遇取消或已失效尝试时仍幂等补证且不复活终态', async t => {
  const f = await fixture(t, (request, callbacks) => {
    if (request.input.content.includes('WRITE_A5')) {
      writeFileSync(join(request.cwd, 'a5.txt'), 'a5\n');
    }
    callbacks.emit('text_delta', { delta: '写入完成' });
  });
  const saved = f.dag.createTemplate(mergeWorkflow({
    nodes: [
      node('w1', '写入', { access: 'worktree_write', prompt: 'WRITE_A5' }),
      { ...node('m1', '合并', { prompt: '' }), kind: 'merge', access: 'control' },
    ],
    edges: [{ id: 'e-w1-m1', from: 'w1', to: 'm1' }],
  }));
  await f.dag.start(f.session.id, {
    graphId: saved.graphId, revision: saved.revision, prompt: '验证取消与失效尝试补证',
    triggerSource: 'manual', triggerReason: 'A-5 回归',
  });
  const done = await until(() => f.dag.runs(f.session.id)[0], r => r.status === 'completed' || r.status === 'blocked');
  const mergedTaskId = done.state.nodes.w1.attempts.filter(a => a.status === 'completed').at(-1)?.taskId;
  assert.ok(mergedTaskId, '应存在已完成写入任务');

  // 模拟合并器已落盘产生 task_merged 事件，但凭证尚未写入原 attempt（且该 attempt 已失效）
  const invalidatedAttempt = {
    id: 'attempt-invalidated-a5',
    number: 99,
    status: 'cancelled',
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    finishedAt: new Date().toISOString(),
    invalidatedAt: new Date().toISOString(),
  };
  const mutated = f.dag.run(done.id);
  mutated.status = 'running';
  mutated.state.nodes.m1.status = 'running';
  mutated.state.nodes.m1.attempts = [invalidatedAttempt];
  f.store.run(
    'UPDATE dag_workflow_runs SET status=?,state_json=? WHERE id=?',
    mutated.status, JSON.stringify(mutated.state), mutated.id,
  );
  f.store.append(f.session.id, 'system', 'task_merged', {
    taskId: mergedTaskId,
    mergedFiles: ['a5.txt'],
    mergedFileStates: [{ path: 'a5.txt', state: 'missing' }],
  });

  // 触发 abort() 应补证到原 attempt，保持终态 cancelled，且重复恢复不新增重复凭证
  const aborted = await f.dag.abort(done.id);
  assert.equal(aborted.status, 'cancelled');
  const creds1 = aborted.state.nodes.m1.attempts.find(a => a.id === invalidatedAttempt.id)?.mergeCredentials ?? [];
  assert.equal(creds1.filter(c => c.taskId === mergedTaskId && c.sourceNodeId === 'w1').length, 1);

  // 再次执行恢复扫描应保持幂等不重复追加
  f.dag.recoverInterrupted();
  const afterRecover = f.dag.run(done.id);
  const creds2 = afterRecover.state.nodes.m1.attempts.find(a => a.id === invalidatedAttempt.id)?.mergeCredentials ?? [];
  assert.equal(creds2.filter(c => c.taskId === mergedTaskId && c.sourceNodeId === 'w1').length, 1);
});

test('P1-1：completeCheckpoint 抛 DB_COMPLETE_FAIL 后保留现场，恢复数据库写入后显式重试合并成功且只合并一次', async t => {
  const f = await fixture(t, (request, callbacks) => {
    const prompt = request.input.content;
    if (prompt.includes('WRITE_A')) writeFileSync(join(request.cwd, 'p11-a.txt'), '来自 A\n');
    if (prompt.includes('WRITE_B')) writeFileSync(join(request.cwd, 'p11-b.txt'), '来自 B\n');
    callbacks.emit('text_delta', { delta: '写入完成' });
  });
  const origComplete = f.store.completeCheckpoint.bind(f.store);
  let failNext = true;
  f.store.completeCheckpoint = (...args) => {
    if (failNext) {
      failNext = false;
      throw new Error('DB_COMPLETE_FAIL');
    }
    return origComplete(...args);
  };
  const saved = f.dag.createTemplate(mergeWorkflow());
  await f.dag.start(f.session.id, {
    graphId: saved.graphId, revision: saved.revision, prompt: '验证 DB_COMPLETE_FAIL 后安全重试合并',
    triggerSource: 'manual', triggerReason: 'P1-1 回归',
  });
  const blocked = await until(() => f.dag.runs(f.session.id)[0],
    item => item.status === 'completed' || item.status === 'blocked');
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.error ?? '', /DB_COMPLETE_FAIL/u);
  assert.equal(existsSync(join(f.repo, 'p11-a.txt')), false, '回滚后目标文件 A 不得留在主仓库');
  assert.equal(existsSync(join(f.repo, 'p11-b.txt')), false, '回滚后目标文件 B 不得留在主仓库');
  const taskA = f.store.agentTasks(f.session.id).find(task => task.role === 'A 写入');
  assert.ok(taskA);
  assert.equal(f.store.turnCheckpoints(f.session.id, taskA.id).length, 1, '异常后必须保留占位检查点');

  // 数据库恢复后显式重试合并节点，并验证复用既有检查点完成合并且不报 Git 128
  f.dag.retry(blocked.id, 'merge', blocked.revision, '数据库已恢复，重试合并');
  const completed = await until(() => f.dag.run(blocked.id),
    item => item.status === 'completed' || (item.status === 'blocked' && item.revision > blocked.revision));
  assert.equal(completed.status, 'completed', completed.error);
  assert.equal(readFileSync(join(f.repo, 'p11-a.txt'), 'utf8'), '来自 A\n');
  assert.equal(readFileSync(join(f.repo, 'p11-b.txt'), 'utf8'), '来自 B\n');
  assert.equal(f.store.get("SELECT COUNT(*) AS count FROM events WHERE type='task_merged' AND json_extract(payload_json,'$.taskId')=?",
    taskA.id).count, 1, '每个任务只能合并一次');
});

test('P1-2：captureAfter 完成后 updateAgentTask 失败并完整回滚，重试创建独立尝试、保留旧检查点且可撤销', async t => {
  const f = await fixture(t, (request, callbacks) => {
    const prompt = request.input.content;
    if (prompt.includes('WRITE_A')) writeFileSync(join(request.cwd, 'p12-a.txt'), '来自 A\n');
    if (prompt.includes('WRITE_B')) writeFileSync(join(request.cwd, 'p12-b.txt'), '来自 B\n');
    callbacks.emit('text_delta', { delta: '写入完成' });
  });
  const origUpdateTask = f.store.updateAgentTask.bind(f.store);
  let failMergedOnce = true;
  f.store.updateAgentTask = (id, patch) => {
    if (failMergedOnce && patch?.status === 'merged') {
      failMergedOnce = false;
      throw new Error('DB_TASK_MERGED_FAIL');
    }
    return origUpdateTask(id, patch);
  };
  const saved = f.dag.createTemplate(mergeWorkflow());
  await f.dag.start(f.session.id, {
    graphId: saved.graphId, revision: saved.revision, prompt: '验证检查点完成后任务登记失败的完整回滚重试',
    triggerSource: 'manual', triggerReason: 'P1-2 回归',
  });
  const blocked = await until(() => f.dag.runs(f.session.id)[0],
    item => item.status === 'completed' || item.status === 'blocked');
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.error ?? '', /DB_TASK_MERGED_FAIL/u);
  assert.equal(existsSync(join(f.repo, 'p12-a.txt')), false, '完整回滚后目标文件 A 不得残留');
  assert.equal(existsSync(join(f.repo, 'p12-b.txt')), false, '完整回滚后目标文件 B 不得残留');

  const taskA = f.store.agentTasks(f.session.id).find(task => task.role === 'A 写入');
  assert.ok(taskA);
  const firstCheckpoints = f.store.taskCheckpoints(f.session.id, taskA.id);
  assert.equal(firstCheckpoints.length, 1);
  assert.ok(firstCheckpoints[0].afterTree, '首次检查点已写入 afterTree');
  const firstCpId = firstCheckpoints[0].id;

  // 解除故障后显式重试合并节点：必须保留旧检查点并创建独立尝试完成合并
  f.dag.retry(blocked.id, 'merge', blocked.revision, '任务登记故障已恢复，重试合并');
  const completed = await until(() => f.dag.run(blocked.id),
    item => item.status === 'completed' || (item.status === 'blocked' && item.revision > blocked.revision));
  assert.equal(completed.status, 'completed', completed.error);
  assert.equal(readFileSync(join(f.repo, 'p12-a.txt'), 'utf8'), '来自 A\n');
  assert.equal(readFileSync(join(f.repo, 'p12-b.txt'), 'utf8'), '来自 B\n');

  const allCps = f.store.taskCheckpoints(f.session.id, taskA.id);
  assert.equal(allCps.length, 2, '重试应保留旧检查点并新增独立尝试检查点');
  assert.equal(allCps[0].id, firstCpId);
  assert.match(allCps[1].beforeRef, /\/attempts\/2\/before$/u);
  assert.ok(allCps[1].afterTree);
  const mergedEvents = f.store.all(
    "SELECT payload_json AS payload FROM events WHERE session_id=? AND type='task_merged' AND json_extract(payload_json,'$.taskId')=?",
    f.session.id, taskA.id,
  );
  assert.equal(mergedEvents.length, 1, '每个任务只能产生一条 task_merged 事件');
  assert.equal(JSON.parse(mergedEvents[0].payload).previousCheckpointId, firstCpId);

  // 通过 taskId 撤销必须命中最新重试尝试的检查点并精确还原文件
  const cpService = new GitCheckpoints(f.store, f.home);
  await cpService.revertTurn(f.session.id, taskA.id, false);
  assert.equal(existsSync(join(f.repo, 'p12-a.txt')), false, '撤销重试尝试后 p12-a.txt 应被精确还原');
});

test('P1-2：task_merged 事件写入失败回滚后可重试；部分回滚或用户编辑后拒绝重试并给出核对原因', async t => {
  const f = await fixture(t, (request, callbacks) => {
    const prompt = request.input.content;
    if (prompt.includes('WRITE_A')) writeFileSync(join(request.cwd, 'p12e-a.txt'), '来自 A\n');
    if (prompt.includes('WRITE_B')) writeFileSync(join(request.cwd, 'p12e-b.txt'), '来自 B\n');
    callbacks.emit('text_delta', { delta: '写入完成' });
  });
  const origAppend = f.store.append.bind(f.store);
  let failEventOnce = true;
  f.store.append = (sessionId, role, type, payload) => {
    if (failEventOnce && type === 'task_merged') {
      failEventOnce = false;
      throw new Error('DB_EVENT_APPEND_FAIL');
    }
    return origAppend(sessionId, role, type, payload);
  };
  const saved = f.dag.createTemplate(mergeWorkflow());
  await f.dag.start(f.session.id, {
    graphId: saved.graphId, revision: saved.revision, prompt: '验证事件写入失败回滚重试',
    triggerSource: 'manual', triggerReason: 'P1-2 事件写库回归',
  });
  const blocked = await until(() => f.dag.runs(f.session.id)[0],
    item => item.status === 'completed' || item.status === 'blocked');
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.error ?? '', /DB_EVENT_APPEND_FAIL/u);
  assert.equal(existsSync(join(f.repo, 'p12e-a.txt')), false);

  f.dag.retry(blocked.id, 'merge', blocked.revision, '事件写库已恢复，重试合并');
  const completed = await until(() => f.dag.run(blocked.id),
    item => item.status === 'completed' || (item.status === 'blocked' && item.revision > blocked.revision));
  assert.equal(completed.status, 'completed', completed.error);
  assert.equal(readFileSync(join(f.repo, 'p12e-a.txt'), 'utf8'), '来自 A\n');
  assert.equal(readFileSync(join(f.repo, 'p12e-b.txt'), 'utf8'), '来自 B\n');

  const taskA = f.store.agentTasks(f.session.id).find(task => task.role === 'A 写入');
  assert.equal(f.store.get("SELECT COUNT(*) AS count FROM events WHERE type='task_merged' AND json_extract(payload_json,'$.taskId')=?",
    taskA.id).count, 1);
});

test('第四轮 P1-2 + P2-1 + P2-2：串行写入前置基线、同步屏障防无关污染、回读完整字段与失败清缓存', async t => {
  const serialGraph = () => ({
    engine: 'dag-v1', name: '串行写入回归', description: '', globalPrompt: '',
    trigger: { mode: 'manual', useWhen: '', examples: [], workspaceIds: [], includeGroups: [], excludePhrases: [] },
    nodes: [
      node('writer', '实现', { access: 'serial_write', prompt: 'WRITE_SERIAL' }),
      node('review', '审查', { access: 'read_only', outputMode: 'review', prompt: 'REVIEW_SERIAL' }),
    ],
    edges: [{ id: 'e-wr', from: 'writer', to: 'review' }],
    reworkRules: [{ id: 'r-wr', from: 'review', to: 'writer', maxReturns: 8, label: '返工' }],
    requiredActions: [],
    execution: { maxConcurrency: 4, requireIsolationForParallelWrites: true },
  });

  // 1) 快速写入 + 无文件报告：派发前已拍基线，执行后检测到 base.txt 同期变更但无归属记录 → 暂停提示无法核验，不误判未变化，且不污染 trackedArtifactPaths
  let fastRound = 0;
  const f1 = await fixture(t, async (request, callbacks) => {
    if (request.input.content.includes('REVIEW_SERIAL')) {
      callbacks.emit('text_delta', { delta: JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '请修改' }) });
    } else {
      callbacks.emit('text_delta', { delta: '实现完成' });
    }
  });
  const origDispatch1 = f1.orchestrator.dispatchTask.bind(f1.orchestrator);
  f1.orchestrator.dispatchTask = (ctx, input, auth) => {
    if (input.role === '实现') {
      fastRound++;
      writeFileSync(join(f1.repo, 'base.txt'), `value=${fastRound}\n`);
    }
    return origDispatch1(ctx, input, auth);
  };
  const saved1 = f1.dag.createTemplate(serialGraph());
  await f1.dag.start(f1.session.id, {
    graphId: saved1.graphId, revision: saved1.revision, prompt: '快速写入归属核验',
    triggerSource: 'manual', triggerReason: 'R4 P1-2 时序1',
  });
  const paused1 = await until(() => f1.dag.runs(f1.session.id)[0], item => item.status === 'blocked' || item.status === 'completed');
  assert.equal(paused1.status, 'blocked');
  assert.match(paused1.error ?? '', /无法核验|无法确认产物归属/u);
  assert.equal(paused1.state.nodes.writer.trackedArtifactPaths, undefined, '未核验同期变化不得写入 trackedArtifactPaths');
  assert.equal(paused1.state.nodes.writer.attempts[0].artifactEvidenceStatus, 'unverified');
  assert.ok(paused1.state.nodes.writer.attempts[0].finishedAt, 'P2-1：完成时间必须持久化');
  assert.deepEqual(paused1.state.nodes.writer.attempts[0].files, [], 'P2-1：空文件摘要应保存为 []');
  assert.equal(f1.dag.serialBeforeStates.size, 0, 'P2-2：完成后基线缓存必须清空');

  // 2) 同步屏障固定：实现节点执行期间外部修改 unrelated.log（任务不报告文件）→ 第 1 次审查即暂停提示未核验，不放行 5 轮空转
  const externalStarted = Promise.withResolvers();
  const externalDone = Promise.withResolvers();
  let writerCalls2 = 0;
  let reviewCalls2 = 0;
  const f2 = await fixture(t, async (request, callbacks) => {
    if (request.input.content.includes('WRITE_SERIAL')) {
      writerCalls2++;
      externalStarted.resolve();
      await externalDone.promise;
      callbacks.emit('text_delta', { delta: '相同文本' });
    } else {
      reviewCalls2++;
      callbacks.emit('text_delta', { delta: JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '继续修改' }) });
    }
  });
  const saved2 = f2.dag.createTemplate(serialGraph());
  await f2.dag.start(f2.session.id, {
    graphId: saved2.graphId, revision: saved2.revision, prompt: '执行期间外部写无关日志',
    triggerSource: 'manual', triggerReason: 'R4 P1-2 时序2',
  });
  await externalStarted.promise;
  writeFileSync(join(f2.repo, 'unrelated.log'), 'external noise\n');
  externalDone.resolve();
  const paused2 = await until(() => f2.dag.runs(f2.session.id)[0], item => item.status === 'blocked' || item.status === 'completed');
  assert.equal(paused2.status, 'blocked');
  assert.equal(writerCalls2, 1);
  assert.equal(reviewCalls2, 1);
  assert.match(paused2.error ?? '', /无法确认产物归属|无法核验/u);
  assert.equal(paused2.state.nodes.writer.trackedArtifactPaths, undefined, '无关日志不得进入 trackedArtifactPaths');
  assert.equal(f2.dag.serialBeforeStates.size, 0, 'P2-2：基线缓存必须清空');

  // 3) P2-1 回读持久化 Store：报告 file_writes 的成功串行尝试保留 finishedAt、files 与完整 artifactPaths
  let w3 = 0;
  let r3 = 0;
  const f3 = await fixture(t, async (request, callbacks) => {
    if (request.input.content.includes('WRITE_SERIAL')) {
      w3++;
      writeFileSync(join(f3.repo, 'base.txt'), `ok=${w3}\n`);
      const activeTask = f3.store.agentTasks(f3.session.id).find(task => task.role === '实现' && task.status === 'running');
      f3.store.run(
        `INSERT INTO file_writes(id,session_id,turn_id,file_path,source,before_hash,after_hash,status,created_at)
         VALUES(?,?,?,'base.txt','file','b','a','applied',?)`,
        `fw-${w3}`, f3.session.id, activeTask.id, new Date().toISOString(),
      );
      callbacks.emit('text_delta', { delta: '更新完成' });
    } else {
      r3++;
      const decision = r3 < 3 ? 'rework' : 'pass';
      callbacks.emit('text_delta', { delta: JSON.stringify({ decision, targetId: 'writer', reason: '再改' }) });
    }
  });
  const saved3 = f3.dag.createTemplate(serialGraph());
  await f3.dag.start(f3.session.id, {
    graphId: saved3.graphId, revision: saved3.revision, prompt: '验证三轮成功回读完整字段',
    triggerSource: 'manual', triggerReason: 'R4 P2-1 持久化验证',
  });
  const done3 = await until(() => f3.dag.runs(f3.session.id)[0], item => item.status === 'completed' || item.status === 'blocked');
  assert.equal(done3.status, 'completed', done3.error);
  const persisted3 = f3.dag.run(done3.id);
  for (const att of persisted3.state.nodes.writer.attempts) {
    assert.equal(att.status, 'completed');
    assert.ok(att.finishedAt, '每次成功尝试必须保存 finishedAt');
    assert.ok(Array.isArray(att.files), '每次成功尝试必须保存 files 数组');
    assert.deepEqual(att.artifactPaths, ['base.txt']);
    assert.equal(att.artifactEvidenceStatus, 'verified');
  }
  assert.equal(f3.dag.serialBeforeStates.size, 0);

  // 4) P2-2 专项：串行任务失败后 serialBeforeStates 立即释放，不残留快照
  const f4 = await fixture(t, async (request, callbacks) => {
    if (request.input.content.includes('WRITE_SERIAL')) {
      throw new Error('模拟串行写入失败');
    }
    callbacks.emit('text_delta', { delta: 'ok' });
  });
  const saved4 = f4.dag.createTemplate(serialGraph());
  await f4.dag.start(f4.session.id, {
    graphId: saved4.graphId, revision: saved4.revision, prompt: '验证失败清理快照',
    triggerSource: 'manual', triggerReason: 'R4 P2-2 失败清理',
  });
  const failed4 = await until(() => f4.dag.runs(f4.session.id)[0], item => item.status === 'blocked' || item.status === 'completed');
  assert.equal(failed4.status, 'blocked');
  assert.equal(f4.dag.serialBeforeStates.size, 0, 'P2-2：串行任务失败后必须释放工作区基线快照');
});

test('第五轮 P2-1：审查节点设为 serial_write 时 rework（允许/无进展/证据不足）、pass 与 block 均保留自身文件摘要与归属证据', async t => {
  const reviewGraph = () => ({
    engine: 'dag-v1', name: '审查写证回归', description: '', globalPrompt: '',
    trigger: { mode: 'manual', useWhen: '', examples: [], workspaceIds: [], includeGroups: [], excludePhrases: [] },
    nodes: [
      node('writer', '实现', { access: 'serial_write', prompt: 'IMPL_NODE' }),
      node('review', '审查', { access: 'serial_write', outputMode: 'review', prompt: 'REVIEW_NODE' }),
    ],
    edges: [{ id: 'e-wr', from: 'writer', to: 'review' }],
    reworkRules: [{ id: 'r-wr', from: 'review', to: 'writer', maxReturns: 8, label: '返工' }],
    requiredActions: [],
    execution: { maxConcurrency: 4, requireIsolationForParallelWrites: true },
  });

  // 1) rework（允许返工） -> pass：首轮与次轮审查均保留 files、artifactEvidenceStatus='verified' 与 artifactPaths=['proof.txt']
  let implCount = 0;
  let reviewCount = 0;
  const f1 = await fixture(t, async (request, callbacks) => {
    if (request.input.content.includes('IMPL_NODE')) {
      implCount++;
      writeFileSync(join(f1.repo, 'base.txt'), `impl=${implCount}\n`);
      const activeTask = f1.store.agentTasks(f1.session.id).find(task => task.role === '实现' && task.status === 'running');
      f1.store.run(
        `INSERT INTO file_writes(id,session_id,turn_id,file_path,source,before_hash,after_hash,status,created_at)
         VALUES(?,?,?,'base.txt','file','b','a','applied',?)`,
        `impl-fw-${implCount}`, f1.session.id, activeTask.id, new Date().toISOString(),
      );
      callbacks.emit('text_delta', { delta: '实现完成' });
    } else {
      reviewCount++;
      writeFileSync(join(f1.repo, 'proof.txt'), `proof=${reviewCount}\n`);
      const activeTask = f1.store.agentTasks(f1.session.id).find(task => task.role === '审查' && task.status === 'running');
      f1.store.run(
        `INSERT INTO file_writes(id,session_id,turn_id,file_path,source,before_hash,after_hash,status,created_at)
         VALUES(?,?,?,'proof.txt','file','b','a','applied',?)`,
        `rev-fw-${reviewCount}`, f1.session.id, activeTask.id, new Date().toISOString(),
      );
      const decision = reviewCount === 1 ? 'rework' : 'pass';
      callbacks.emit('text_delta', { delta: JSON.stringify({ decision, targetId: 'writer', reason: '核验意见' }) });
    }
  });
  const saved1 = f1.dag.createTemplate(reviewGraph());
  await f1.dag.start(f1.session.id, {
    graphId: saved1.graphId, revision: saved1.revision, prompt: '验证 rework 与 pass 证据保留',
    triggerSource: 'manual', triggerReason: 'R5 P2-1',
  });
  const done1 = await until(() => f1.dag.runs(f1.session.id)[0], item => item.status === 'completed' || item.status === 'blocked');
  assert.equal(done1.status, 'completed', done1.error);
  const persisted1 = f1.dag.run(done1.id);
  assert.equal(persisted1.state.nodes.review.attempts.length, 2);
  for (const [idx, att] of persisted1.state.nodes.review.attempts.entries()) {
    assert.ok(att.finishedAt, `审查第 ${idx + 1} 轮必须保留 finishedAt`);
    assert.deepEqual(att.files, [], `审查第 ${idx + 1} 轮 files 应保留为 [] 而不是 undefined`);
    assert.equal(att.artifactEvidenceStatus, 'verified', `审查第 ${idx + 1} 轮必须保留 verified`);
    assert.deepEqual(att.artifactPaths, ['proof.txt'], `审查第 ${idx + 1} 轮必须保留 ['proof.txt']`);
  }
  assert.equal(persisted1.state.nodes.review.attempts[0].reviewDecision, 'rework');
  assert.equal(persisted1.state.nodes.review.attempts[1].reviewDecision, 'pass');
  assert.deepEqual(persisted1.state.nodes.review.trackedArtifactPaths, ['proof.txt']);
  assert.deepEqual(persisted1.state.nodes.writer.trackedArtifactPaths, ['base.txt'], '审查节点产物与目标节点产物必须严格区分');

  // 2) rework（无进展暂停）出口同样保留审查节点自身证据
  let rev2 = 0;
  let impl2 = 0;
  const f2 = await fixture(t, async (request, callbacks) => {
    if (request.input.content.includes('IMPL_NODE')) {
      impl2++;
      if (impl2 === 1) {
        writeFileSync(join(f2.repo, 'base.txt'), 'fixed\n');
        const activeTask = f2.store.agentTasks(f2.session.id).find(task => task.role === '实现' && task.status === 'running');
        f2.store.run(
          `INSERT INTO file_writes(id,session_id,turn_id,file_path,source,before_hash,after_hash,status,created_at)
           VALUES(?,?,?,'base.txt','file','b','a','applied',?)`,
          `impl2-fw-${impl2}`, f2.session.id, activeTask.id, new Date().toISOString(),
        );
      }
      callbacks.emit('text_delta', { delta: '相同实现' });
    } else {
      rev2++;
      writeFileSync(join(f2.repo, 'proof.txt'), `proof2=${rev2}\n`);
      const activeTask = f2.store.agentTasks(f2.session.id).find(task => task.role === '审查' && task.status === 'running');
      f2.store.run(
        `INSERT INTO file_writes(id,session_id,turn_id,file_path,source,before_hash,after_hash,status,created_at)
         VALUES(?,?,?,'proof.txt','file','b','a','applied',?)`,
        `rev2-fw-${rev2}`, f2.session.id, activeTask.id, new Date().toISOString(),
      );
      callbacks.emit('text_delta', { delta: JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '无变化意见' }) });
    }
  });
  const saved2 = f2.dag.createTemplate(reviewGraph());
  await f2.dag.start(f2.session.id, {
    graphId: saved2.graphId, revision: saved2.revision, prompt: '验证无进展暂停出口证据保留',
    triggerSource: 'manual', triggerReason: 'R5 P2-1 无进展',
  });
  const blocked2 = await until(() => f2.dag.runs(f2.session.id)[0], item => item.status === 'completed' || item.status === 'blocked');
  assert.equal(blocked2.status, 'blocked');
  assert.match(blocked2.error ?? '', /未发生变化/u);
  const latestRev2 = f2.dag.run(blocked2.id).state.nodes.review.attempts.at(-1);
  assert.equal(latestRev2.artifactEvidenceStatus, 'verified');
  assert.deepEqual(latestRev2.artifactPaths, ['proof.txt']);
  assert.deepEqual(latestRev2.files, []);

  // 3) block 出口同样保留证据
  const f3 = await fixture(t, async (request, callbacks) => {
    if (request.input.content.includes('IMPL_NODE')) {
      callbacks.emit('text_delta', { delta: '实现完成' });
    } else {
      writeFileSync(join(f3.repo, 'proof.txt'), 'block-proof\n');
      const activeTask = f3.store.agentTasks(f3.session.id).find(task => task.role === '审查' && task.status === 'running');
      f3.store.run(
        `INSERT INTO file_writes(id,session_id,turn_id,file_path,source,before_hash,after_hash,status,created_at)
         VALUES(?,?,?,'proof.txt','file','b','a','applied',?)`,
        'rev3-fw-1', f3.session.id, activeTask.id, new Date().toISOString(),
      );
      callbacks.emit('text_delta', { delta: JSON.stringify({ decision: 'block', reason: '阻断理由' }) });
    }
  });
  const saved3 = f3.dag.createTemplate(reviewGraph());
  await f3.dag.start(f3.session.id, {
    graphId: saved3.graphId, revision: saved3.revision, prompt: '验证 block 出口证据保留',
    triggerSource: 'manual', triggerReason: 'R5 P2-1 block',
  });
  const blocked3 = await until(() => f3.dag.runs(f3.session.id)[0], item => item.status === 'completed' || item.status === 'blocked');
  assert.equal(blocked3.status, 'blocked');
  const latestRev3 = f3.dag.run(blocked3.id).state.nodes.review.attempts.at(-1);
  assert.equal(latestRev3.artifactEvidenceStatus, 'verified');
  assert.deepEqual(latestRev3.artifactPaths, ['proof.txt']);
  assert.deepEqual(latestRev3.files, []);
});

test('第六轮 P1-2：上游长正文损坏、元数据缺失或无效 JSON 时阻断依赖节点，下游模型调用为 0，恢复后显式继续不重跑上游', { timeout: 30_000 }, async t => {
  const { readFileSync, unlinkSync, writeFileSync: writeSyncFile } = await import('node:fs');
  const midMarker = '中段关键标记999';
  const fullUpstream = 'A'.repeat(33_000) + midMarker + 'B'.repeat(33_000);
  const scenarios = [
    { name: '正文损坏', corrupt: (txtPath) => writeSyncFile(txtPath, 'tampered-' + 'X'.repeat(fullUpstream.length - 9), 'utf8') },
    { name: '元数据缺失', corrupt: (_txtPath, metaPath) => unlinkSync(metaPath) },
    { name: '元数据无效 JSON', corrupt: (_txtPath, metaPath) => writeSyncFile(metaPath, '{broken-json', 'utf8') },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async st => {
      let writerCalls = 0;
      let reviewCalls = 0;
      let reviewSawMidMarker = false;
      const f = await fixture(st, async (request, callbacks) => {
        if (request.input.content.includes('WRITER_NODE')) {
          writerCalls += 1;
          callbacks.emit('text_delta', { delta: fullUpstream });
        } else if (request.input.content.includes('REVIEW_NODE')) {
          reviewCalls += 1;
          reviewSawMidMarker = request.input.content.includes(midMarker);
          callbacks.emit('text_delta', { delta: JSON.stringify({ decision: 'pass', reason: '完整审查通过' }) });
        }
      });
      const graph = {
        engine: 'dag-v1',
        name: `P1-2-${scenario.name}`,
        description: '验证上游读取失败绝不降级为预览',
        globalPrompt: '',
        trigger: { mode: 'manual', useWhen: '', examples: [], workspaceIds: [], includeGroups: [], excludePhrases: [] },
        nodes: [
          node('writer', '写入节点', { access: 'read_only', prompt: 'WRITER_NODE' }),
          node('review', '审查节点', { access: 'read_only', outputMode: 'review', prompt: 'REVIEW_NODE' }),
        ],
        edges: [{ id: 'e1', from: 'writer', to: 'review' }],
        reworkRules: [],
        requiredActions: [],
        execution: { maxConcurrency: 4, requireIsolationForParallelWrites: true },
      };
      // 在派发审查节点前注入故障：包裹 orchestrator.dispatchTask 对审查节点首次派发前篡改上游产物。
      const origGetRef = f.orchestrator.getTaskOutputRef.bind(f.orchestrator);
      const origReadOutput = f.orchestrator.readTaskOutput.bind(f.orchestrator);
      let injected = false;
      let savedTxt;
      let savedMeta;
      let txtPath;
      let metaPath;
      f.orchestrator.getTaskOutputRef = (sessionId, taskId) => {
        const ref = origGetRef(sessionId, taskId);
        if (ref && !injected) {
          injected = true;
          txtPath = ref.path;
          metaPath = ref.path.replace(/\.txt$/u, '.meta.json');
          savedTxt = readFileSync(txtPath);
          savedMeta = readFileSync(metaPath);
          scenario.corrupt(txtPath, metaPath);
        }
        return ref;
      };
      f.orchestrator.readTaskOutput = (sessionId, taskId) => origReadOutput(sessionId, taskId);

      const saved = f.dag.createTemplate(graph);
      await f.dag.start(f.session.id, {
        graphId: saved.graphId, revision: saved.revision, prompt: '验证上游完整性校验',
        triggerSource: 'manual', triggerReason: `R6 P1-2 ${scenario.name}`,
      });
      const blocked = await until(() => f.dag.runs(f.session.id)[0], item => item.status === 'blocked' || item.status === 'completed');
      assert.equal(blocked.status, 'blocked', `${scenario.name} 必须阻断依赖节点，绝不得完成`);
      assert.equal(writerCalls, 1);
      assert.equal(reviewCalls, 0, `${scenario.name} 下游模型调用次数必须为 0`);
      assert.equal(blocked.state.nodes.review.status, 'failed');
      assert.match(blocked.state.nodes.review.error ?? '', /读取或校验失败/u);
      assert.equal(blocked.state.nodes.writer.status, 'completed');

      // 恢复正确数据后显式重试依赖节点：审查通过且上游写入不重跑
      writeSyncFile(txtPath, savedTxt);
      writeSyncFile(metaPath, savedMeta);
      await f.dag.retry(blocked.id, 'review', blocked.revision, '已恢复上游正式输出，继续审查');
      const done = await until(() => f.dag.run(blocked.id), item => item.status === 'completed' || item.status === 'blocked');
      assert.equal(done.status, 'completed', done.error);
      assert.equal(writerCalls, 1, '显式重试下游节点不得重跑已完成的上游写入节点');
      assert.equal(reviewCalls, 1);
      assert.equal(reviewSawMidMarker, true, '恢复后审查节点必须收到包含中段关键标记的完整正文');
    });
  }
});
