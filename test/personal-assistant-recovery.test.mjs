import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { resolveCliExecutable } from '../src/platform/process.ts';
import { Store } from '../src/storage/db.ts';
import { PersonalAssistantService } from '../src/runtime/personal-assistant-service.ts';
import { hasRegisteredWorktree, makeTempDir, removeTempDir, withPrependedPath } from './fixtures/personal-assistant-helpers.mjs';
import { writeNodeCli } from './fixtures/node-cli.mjs';

test('P01：同仓库另一棵手动分支或同目标提交 detached 树复用旧路径时，重启清理严禁误删文件与引用，原树正常回收', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints, detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');

  const home = canonicalDirectory(makeTempDir());
  const parent = canonicalDirectory(makeTempDir());
  const repoDir = join(parent, 'repo');
  const movedOrigDir = join(parent, 'moved-orig');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', repoDir, 'branch', 'manual-work', commit1]);

  let store = new Store(home);
  let writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'P01Repo', kind: 'coding', rootPath: repoDir });
  let ac = new AbortController();
  let pc; let router; let queues; let assistant;
  let forceBusy = false; let busySessionId = '';
  const buildStack = () => {
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const registry = new HarnessRegistry([nativeAdapter], () => ({}));
    const publishStack = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
    router = new SessionRouter({
      store, writer, native: nativeAdapter, registry,
      checkpoints: new GitCheckpoints(store, home),
      snapshots: new Snapshots(store, home),
      gate: new PermissionGate(store, () => {}),
      publish: publishStack,
    });
    queues = new MessageQueues({
      store, agent: router, publish: publishStack, hasPending: () => false, acceptsInstruction: () => false,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
      editDagPrompt: () => {}, cancelQueuedDag: () => {},
      cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
    });
    assistant = new PersonalAssistantService({ store, signal: ac.signal });
    pc = new ProjectControlService({
      home, store, writer, agent: router, queues, registry, assistant, publish: publishStack,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      signal: ac.signal,
    });
  };
  const restartStack = async () => {
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    store.close();
    ac = new AbortController();
    store = new Store(home);
    writer = new DatabaseWriter(home);
    buildStack();
  };
  t.after(async () => {
    pc?.dispose();
    await assistant?.close();
    await router?.close();
    await writer?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(parent);
  });
  buildStack();

  const sess = store.createSession({ workspaceId: ws.id, title: 'P01-s', harnessId: 'creaone-native', permissionMode: 'standard' });
  const task = await pc.createTask({ workspaceId: ws.id, title: 'P01 同仓替换保护', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
  busySessionId = sess.id;
  forceBusy = true;
  await pc.verifyTask(task.id, {
    requestId: 'p01-r1', expectedRevision: pc.repository.task(task.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const run = pc.repository.taskDetail(task.id).runs[0];
  const wtPath = run.worktreePath;
  assert.ok(run.worktreeInstanceId, 'createDetachedWorktree 必须持久化单树实例身份 worktree_instance_id');
  store.run("UPDATE execution_runs SET status='running', turn_id='p01-t1', worktree_ephemeral=1 WHERE id=?", run.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess.id);

  // 场景 A：移除原树后，同仓库手动分支 manual-work 占用旧路径。
  execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtPath]);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', wtPath, 'manual-work']);
  writeFileSync(join(wtPath, 'local-note.txt'), 'manual-remove\n', 'utf8');
  await restartStack();
  await pc.start();
  assert.equal(existsSync(join(wtPath, 'local-note.txt')), true, '移除原树后手动分支文件必须保留');
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'manual-remove\n');
  assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', 'manual-work'], { encoding: 'utf8' }).trim(), '+ manual-work');
  assert.equal(pc.repository.run(run.id).worktreePath, wtPath);

  // 场景 B：移动原树（保留旧管理目录）后，同仓库手动分支 manual-work 占用旧路径。
  execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtPath]);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', wtPath, 'manual-work']);
  writeFileSync(join(wtPath, 'local-note.txt'), 'manual-move\n', 'utf8');
  await restartStack();
  await pc.start();
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'manual-move\n');
  assert.equal(pc.repository.run(run.id).worktreePath, wtPath);

  // 场景 C：移动后，同仓库、完全相同目标提交的新 detached 工作树占用旧路径（缺少原树 instanceId 标记）。
  execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtPath]);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '--detach', wtPath, commit1]);
  writeFileSync(join(wtPath, 'local-note.txt'), 'same-commit-detached\n', 'utf8');
  await restartStack();
  await pc.start();
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'same-commit-detached\n');
  assert.equal(pc.repository.run(run.id).worktreePath, wtPath);

  // 正常回收对照：移除手动树、重新创建带正确标记的新复验任务并正常清理。
  execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtPath]);
  assert.equal(detectGitRepo(repoDir), repoDir);
  if (existsSync(movedOrigDir)) renameSync(movedOrigDir, wtPath);
  const taskOk = await pc.createTask({ workspaceId: ws.id, title: 'P01 正常回收', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", taskOk.id);
  forceBusy = true;
  await pc.verifyTask(taskOk.id, {
    requestId: 'p01-ok', expectedRevision: pc.repository.task(taskOk.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const runOk = pc.repository.taskDetail(taskOk.id).runs[0];
  store.run("UPDATE execution_runs SET status='running', turn_id='p01-ok-t', worktree_ephemeral=1 WHERE id=?", runOk.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess.id);
  await restartStack();
  await pc.start();
  assert.equal(pc.repository.run(runOk.id).worktreePath, null, '未替换的原临时工作树必须正常回收');
  assert.equal(existsSync(runOk.worktreePath), false);
  rmSync(movedOrigDir, { recursive: true, force: true });
});

test('P02：异仓库克隆替换复验路径后，SessionRouter.forget（有/无 Worker）与 GitWorktrees.cleanupSession 均保留文件并阻断误删', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { ensureRepoIdentity, GitWorktrees } = await import('../src/storage/git-worktrees.ts');

  const home = canonicalDirectory(makeTempDir());
  const parent = canonicalDirectory(makeTempDir());
  const repoDir = join(parent, 'repo-a');
  const cloneDir = join(parent, 'clone-b');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['clone', repoDir, cloneDir]);
  ensureRepoIdentity(join(cloneDir, '.git'));

  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'P02RepoA', kind: 'coding', rootPath: repoDir });
  const ac = new AbortController();
  const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {}, forget: () => {} };
  const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
    select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
  });
  const registry = new HarnessRegistry([nativeAdapter], () => ({}));
  let pc;
  const publishStack = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
  const snapshots = new Snapshots(store, home);
  const checkpoints = new GitCheckpoints(store, home);
  const gate = new PermissionGate(store, () => {});
  const orchestrator = new OrchestratorEngine({
    store, registry, checkpoints, snapshots, gate, home, publish: publishStack,
    sessionActive: () => false,
    acquireWorkspaceLock: async () => () => {},
  });
  const router = new SessionRouter({
    store, writer, native: nativeAdapter, registry, checkpoints, snapshots, gate, orchestrator, publish: publishStack,
  });
  let forceBusy = false; let busySessionId = '';
  const queues = new MessageQueues({
    store, agent: router, publish: publishStack, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
    editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, writer, agent: router, queues, registry, assistant, publish: publishStack,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    signal: ac.signal,
  });
  t.after(async () => {
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(parent);
  });

  // 1) 无 Worker 任务：复验路径被克隆 B 复用，start() 与 SessionRouter.forget() 均保留文件并阻断删会话。
  const sess = store.createSession({ workspaceId: ws.id, title: 'P02-s', harnessId: 'creaone-native', permissionMode: 'standard' });
  const task = await pc.createTask({ workspaceId: ws.id, title: 'P02 会话删除保护', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
  busySessionId = sess.id;
  forceBusy = true;
  await pc.verifyTask(task.id, {
    requestId: 'p02-r1', expectedRevision: pc.repository.task(task.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const run = pc.repository.taskDetail(task.id).runs[0];
  const wtPath = run.worktreePath;
  store.run("UPDATE execution_runs SET status='running', turn_id='p02-t1', worktree_ephemeral=1 WHERE id=?", run.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess.id);
  rmSync(wtPath, { recursive: true, force: true });
  execFileSync('git', ['-C', cloneDir, 'worktree', 'add', '--detach', wtPath, commit1]);
  writeFileSync(join(wtPath, 'local-note.txt'), 'keep-on-forget\n', 'utf8');

  await pc.start();
  let removedDb = false;
  await assert.rejects(
    () => router.forget([sess.id], () => { removedDb = true; }),
    err => err?.code === 40901,
    '无 Worker 会话存在受保护复验树时 forget 必须阻断',
  );
  assert.equal(removedDb, false);
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'keep-on-forget\n');

  // 2) 直接将克隆路径作为 Worker 清单传给 GitWorktrees.cleanupSession -> 同样抛 40901 保留文件与登记。
  const wt = new GitWorktrees(home);
  await assert.rejects(
    () => wt.cleanupSession(sess.id, [{ repoRoot: repoDir, worktreePath: wtPath, worktreeBranch: null }], repoDir),
    err => err?.code === 40901,
    'cleanupSession 严禁绕过归属核验删除克隆工作树',
  );
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'keep-on-forget\n');
  assert.equal(hasRegisteredWorktree(cloneDir, wtPath), true);

  // 3) 有 Worker 任务：给同一会话插入一条指向该替换目录的 Worker 记录，forget 依然保留文件并阻断删会话。
  store.createAgentTask({
    id: 'p02worker1', sessionId: sess.id, parentTurnId: 'p02-pt', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: 'backend', taskPrompt: 'p', mode: 'workspace_write', modelId: 'm1',
  });
  store.updateAgentTask('p02worker1', {
    status: 'completed', worktreePath: wtPath, worktreeBranch: 'creaone/wt/p02worke', baseTree: commit1,
  });
  await assert.rejects(
    () => router.forget([sess.id], () => { removedDb = true; }),
    err => err?.code === 40901,
    '有 Worker 记录指向克隆目录时 forget 也必须阻断',
  );
  assert.equal(removedDb, false);
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'keep-on-forget\n');

  // 4) 未知子目录扫描只保留并报告，绝不盲目当成 Worker 残留删除。
  const unknownDir = join(home, 'worktrees', sess.id, 'unknown-extra-dir');
  mkdirSync(unknownDir, { recursive: true });
  writeFileSync(join(unknownDir, 'keep.txt'), 'safe\n', 'utf8');
  await wt.cleanupSession(sess.id, [], repoDir);
  assert.equal(existsSync(join(unknownDir, 'keep.txt')), true);

  // 5) 删除工作区（经 router.forget）：同样抛 40901 保留工作区记录、克隆文件与恢复信息。
  let deletedWs = false;
  await assert.rejects(
    () => router.forget(store.sessions(ws.id).map(s => s.id), () => { deletedWs = true; }),
    err => err?.code === 40901,
    '删除工作区遇到受保护复验树时必须阻断',
  );
  assert.equal(deletedWs, false);
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'keep-on-forget\n');

  // 6) 正常对照：独立会话创建正常受管 Worker 工作树与已终态复验工作树，forget 成功删除会话且两棵树均干净回收。
  const sessOk = store.createSession({ workspaceId: ws.id, title: 'P02-ok', harnessId: 'creaone-native', permissionMode: 'standard' });
  const workerWt = await wt.createWorktree(repoDir, sessOk.id, 'p02okwt1-normal', home);
  store.createAgentTask({
    id: 'p02okwt1-normal', sessionId: sessOk.id, parentTurnId: 'p02-ok-pt', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: 'backend', taskPrompt: 'p', mode: 'workspace_write', modelId: 'm1',
  });
  store.updateAgentTask('p02okwt1-normal', {
    status: 'completed',
    worktreePath: workerWt.worktreePath,
    worktreeBranch: workerWt.worktreeBranch,
    baseTree: workerWt.baseTree,
    worktreeRepoId: workerWt.worktreeRepoId,
    worktreeInstanceId: workerWt.worktreeInstanceId,
  });
  const revWt = await wt.createDetachedWorktree(repoDir, sessOk.id, 'p02okrev-normal', commit1);
  const taskOk = await pc.createTask({ workspaceId: ws.id, title: 'P02 正常回收', description: 'verify' });
  store.run(
    `INSERT INTO execution_runs(
      id, task_id, trigger, job_kind, idempotency_key, workspace_id, session_id,
      worktree_id, worktree_path, worktree_repo_id, worktree_instance_id, worktree_ephemeral,
      status, created_at, updated_at
    ) VALUES ('p02-run-ok', ?, 'review', 'regression', 'p02-run-ok', ?, ?, 'p02okrev-normal', ?, ?, ?, 1, 'succeeded', ?, ?)`,
    taskOk.id, ws.id, sessOk.id, revWt.worktreePath, revWt.worktreeRepoId, revWt.worktreeInstanceId,
    new Date().toISOString(), new Date().toISOString(),
  );
  let deletedOk = false;
  await router.forget([sessOk.id], () => { deletedOk = true; store.deleteSession(sessOk.id); });
  assert.equal(deletedOk, true);
  assert.equal(existsSync(workerWt.worktreePath), false, '正常 Worker 工作树应干净移除');
  assert.equal(existsSync(revWt.worktreePath), false, '正常已终态复验工作树应干净移除');
});

test('P03 & P06：旧版自动键用返回的幂等键重试不得降级为 explicit（三种时序均仅建 1 个任务）；无关任务不阻断旧版显式键直接确认', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { computeProjectTaskAutoDigest } = await import('../src/storage/personal-assistant-repository.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'P03RepoA', kind: 'coding', rootPath: makeTempDir() });
  const wsB = store.createWorkspace({ name: 'P03RepoB', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
    removeTempDir(wsB.rootPath);
  });

  // P03：模拟 1d0a73c 产生的两张缺少 _idempotencyKeySource 的等价旧自动键卡（省略 modelId vs modelId: ''）。
  for (const mode of ['direct', 'retry_then_confirm', 'confirm_first_then_retry']) {
    const turnId = `p03-${mode}`;
    const title = `P03 等价旧卡-${mode}`;
    const dOmit = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const dEmpty = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: '', modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [wsB.id], permissionCap: 'standard' });
    const c1 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${dOmit}`,
    }).draft;
    const c2 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title, modelId: '' }, idempotencyKey: `proj:${turnId}:confirm:${dEmpty}`,
    }).draft;
    await reopen();

    let r1;
    if (mode === 'retry_then_confirm') {
      const retry = tools.requestProjectTask(
        { sessionId: topic.sessionId, turnId },
        { workspaceId: wsA.id, title, description: title, modelId: '', idempotencyKey: c2.idempotencyKey },
      );
      assert.equal(retry.duplicate, true);
      const afterRetryPayload = JSON.parse(store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', c2.id).payload_json);
      assert.notEqual(afterRetryPayload._idempotencyKeySource, 'explicit', '重放旧自动键严禁将其降级改写为 explicit');
      r1 = svc.confirmDraft(c1.id, { expectedRevision: c1.revision, workspaceId: wsB.id });
    } else if (mode === 'confirm_first_then_retry') {
      r1 = svc.confirmDraft(c1.id, { expectedRevision: c1.revision, workspaceId: wsB.id });
      const retry = tools.requestProjectTask(
        { sessionId: topic.sessionId, turnId },
        { workspaceId: wsA.id, title, description: title, modelId: '', idempotencyKey: c2.idempotencyKey },
      );
      assert.equal(retry.duplicate, true);
      const afterRetryPayload = JSON.parse(store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', c2.id).payload_json);
      assert.notEqual(afterRetryPayload._idempotencyKeySource, 'explicit', '先确认后重试旧自动键严禁降级为 explicit');
    } else {
      r1 = svc.confirmDraft(c1.id, { expectedRevision: c1.revision, workspaceId: wsB.id });
    }

    const r2 = svc.confirmDraft(c2.id, { expectedRevision: c2.revision, workspaceId: wsB.id });
    assert.equal(r2.duplicate, true, `${mode}：第二张必须复用第一张唯一任务`);
    assert.equal(r2.taskId, r1.taskId);
    assert.equal(store.get('SELECT count(*) AS cnt FROM project_tasks WHERE title=?', title).cnt, 1);
  }

  // P03 补充：当前版本新建自动键卡用返回的 idempotencyKey 重试时，同样绝不能将 'auto' 改写为 'explicit'。
  {
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const created = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'p03-curr' },
      { workspaceId: wsA.id, title: 'P03 当前卡' },
    );
    assert.equal(created.status, 'awaiting_confirmation');
    tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'p03-curr' },
      { workspaceId: wsA.id, title: 'P03 当前卡', idempotencyKey: created.draft.idempotencyKey },
    );
    const p = JSON.parse(store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', created.draft.id).payload_json);
    assert.equal(p._idempotencyKeySource, 'auto', '当前版本 auto 卡重放后必须保持 auto');
  }

  // P06：旧版 9b87fe2 缺少键来源标记的 24 位显式键待确认卡 + 同话题同前缀不同标题的已执行任务 -> 直接确认成功。
  {
    const key1 = 'proj:build:req:0123456789abcdef01234567';
    const keyOther = 'proj:build:req:fedcba9876543210fedcba98';
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const card = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'p06-t1' },
      { workspaceId: wsA.id, title: 'P06 目标任务', idempotencyKey: key1 },
    );
    assert.equal(card.status, 'awaiting_confirmation');
    const stripSource = (id) => {
      const row = store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', id);
      const parsed = JSON.parse(row.payload_json);
      delete parsed._idempotencyKeySource;
      store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify(parsed), id);
    };
    stripSource(card.draft.id);

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id], permissionCap: 'standard' });
    const other = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'p06-t2' },
      { workspaceId: wsA.id, title: 'P06 无关已执行任务', idempotencyKey: keyOther },
    );
    assert.equal(other.status, 'started');
    stripSource(other.draft.id);

    await reopen();
    const confirmed = svc.confirmDraft(card.draft.id, { expectedRevision: card.draft.revision, workspaceId: wsA.id });
    assert.ok(confirmed.taskId, '同前缀无关不同标题任务不得阻断旧版显式键直接确认');
    assert.notEqual(confirmed.taskId, other.taskId);
  }
});

test('P04：预检结果保存失败后改名/暂停/删除守望，恢复后 A 豁免（用量 0）且 B 自动执行恰好一次；真实启动迟到反例', async t => {
  for (const action of ['rename', 'pause', 'delete']) {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let onceStarts = 0;
    const svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('P04-A')) {
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId: `p04-pre-${action}` });
          return {
            status: 'failed', matched: false, anomaly: false,
            error: '未找到可执行程序', summary: '启动前失败',
            evidence: { sessionId: watch.originTopicId, turnId: `p04-pre-${action}` },
            usageTrackedByRuntime: true, noModelExecution: true, prestartFailed: true,
          };
        }
        onceStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'p04-once-ok',
          evidence: { sessionId: watch.originTopicId, turnId: `p04-b-${action}` },
          usageTrackedByRuntime: true,
        };
      },
    });
    t.after(async () => {
      await svc.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });

    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `P04-A-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `p04-a-${action}`,
    }).watch;
    const onceDue = new Date(nowMs).toISOString();
    const wB = svc.createWatch({
      kind: 'periodic', title: `P04-B-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: onceDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: `p04-b-${action}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', onceDue, wB.id);

    // 仅阻断已绑定 runtime_turn_id 的 claimed 槽位写入 evaluated。
    store.run(`
      CREATE TRIGGER fail_p04_eval BEFORE UPDATE OF phase ON assistant_watch_occurrences
      WHEN OLD.phase = 'claimed' AND NEW.phase = 'evaluated' AND OLD.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'p04_eval_write_failed');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /p04_eval_write_failed/);
    // 已移除每日次数配额：独立计划 B 不受 A 的故障阻断，直接执行恰好一次并正常结束。
    assert.equal(onceStarts, 1);
    assert.equal(svc.repository.getWatch(wB.id).enabled, false);

    if (action === 'rename') {
      svc.updateWatch(wA.id, { title: 'P04-A-renamed', expectedRevision: svc.repository.getWatch(wA.id).revision });
    } else if (action === 'pause') {
      svc.updateWatch(wA.id, { enabled: false, expectedRevision: svc.repository.getWatch(wA.id).revision });
    } else {
      svc.deleteWatch(wA.id);
    }

    // 解除故障并再次 tickWatches：A 自动收口为 abandoned/waived 并清除轮次绑定，B 不重复执行。
    store.run('DROP TRIGGER fail_p04_eval');
    await svc.tickWatches();
    const occA = store.get('SELECT phase, usage_state, runtime_turn_id FROM assistant_watch_occurrences WHERE watch_id=?', wA.id);
    assert.equal(occA.phase, 'abandoned', `${action}：A 恢复后应标记 abandoned`);
    assert.equal(occA.usage_state, 'waived', `${action}：A 恢复后必须豁免不占当日统计`);
    assert.equal(occA.runtime_turn_id, null, `${action}：A 豁免后应清除未启动的轮次绑定`);
    assert.equal(onceStarts, 1, `${action}：B 仅执行恰好一次`);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1, `${action}：当日主动统计仅来自 B`);
    assert.equal(
      store.get("SELECT count(*) AS cnt FROM assistant_watch_occurrences WHERE watch_id=? AND usage_state='pending'", wA.id).cnt,
      0,
    );
    assert.equal(
      store.get("SELECT count(*) AS cnt FROM assistant_watch_occurrences WHERE watch_id=? AND usage_state='pending'", wB.id).cnt,
      1,
    );
  }

  // 反例：已真实启动模型、用量迟到（无 prestartFailed）时，保存 evaluated 失败期间改名或删除 A，
  // 恢复后 A 必须保持 abandoned/pending 且保留 runtime_turn_id，迟到用量准确入账为 recorded。
  for (const action of ['rename', 'delete']) {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const turnId = `p04-real-late-${action}`;
    const svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId });
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'real-started',
          evidence: { sessionId: watch.originTopicId, turnId },
          usageTrackedByRuntime: true,
        };
      },
    });
    t.after(async () => {
      await svc.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `P04-Real-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `p04-real-${action}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run(`
      CREATE TRIGGER fail_p04_real_eval BEFORE UPDATE OF phase ON assistant_watch_occurrences
      WHEN OLD.phase = 'claimed' AND NEW.phase = 'evaluated' AND OLD.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'p04_real_eval_failed');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /p04_real_eval_failed/);
    if (action === 'rename') {
      svc.updateWatch(wA.id, { title: 'P04-Real-renamed', expectedRevision: svc.repository.getWatch(wA.id).revision });
    } else {
      svc.deleteWatch(wA.id);
    }
    store.run('DROP TRIGGER fail_p04_real_eval');
    await svc.tickWatches();
    const kept = store.get('SELECT phase, usage_state, runtime_turn_id FROM assistant_watch_occurrences WHERE watch_id=?', wA.id);
    assert.equal(kept.phase, 'abandoned');
    assert.equal(kept.usage_state, 'pending', `${action}：真实已启动轮次用量未到账时绝不可豁免`);
    assert.equal(kept.runtime_turn_id, turnId);
    const late = svc.observeTaskUsage({
      sessionId: topic.sessionId, turnId,
      usage: { calls: 1, inputTokens: 66, outputTokens: 11, durationMs: 120 },
    }, new Date(nowMs + 5000));
    assert.equal(late.recorded, true);
    assert.equal(
      store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?', wA.id).usage_state,
      'recorded',
    );
  }
});

test('P05：跨午夜轮次绑定持续失败期间改名或删除 A，不记 0-token 假账且不阻断 B，恢复后仅在领取日保留真实轮次用量', async t => {
  for (const action of ['rename', 'delete']) {
    const home = makeTempDir();
    let store = new Store(home);
    let nowMs = Date.parse('2026-12-28T23:59:59.000Z');
    let bStarts = 0;
    let svc;
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('P05-A')) {
          const turnId = `p05-a-turn-${action}`;
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId });
          // 推进跨午夜并模拟真实用量先按次日 29 日落库。
          nowMs = Date.parse('2026-12-29T00:00:01.000Z');
          svc.repository.recordUsageTurn({
            sessionId: watch.originTopicId,
            turnId,
            kind: 'watch',
            usage: { calls: 1, inputTokens: 88, outputTokens: 22, durationMs: 300 },
          }, new Date(nowMs));
          return {
            status: 'normal', matched: false, anomaly: false, summary: 'p05-a-done',
            evidence: { sessionId: watch.originTopicId, turnId },
            usageTrackedByRuntime: true,
          };
        }
        bStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'p05-b-done',
          evidence: { sessionId: watch.originTopicId, turnId: `p05-b-turn-${action}` },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });

    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ timezone: 'UTC', proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `P05-A-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `p05-a-${action}`,
    }).watch;
    const bDue = '2026-12-29T00:00:00.000Z';
    const wB = svc.createWatch({
      kind: 'periodic', title: `P05-B-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: bDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: `p05-b-${action}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', bDue, wB.id);

    // 阻止将空的 runtime_turn_id 写成非空（同时覆盖首次绑定与保存结果补绑）。
    store.run(`
      CREATE TRIGGER fail_p05_bind BEFORE UPDATE OF runtime_turn_id ON assistant_watch_occurrences
      WHEN OLD.runtime_turn_id IS NULL AND NEW.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'p05_bind_blocked');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /p05_bind_blocked/);

    if (action === 'rename') {
      svc.updateWatch(wA.id, { title: 'P05-A-renamed', expectedRevision: svc.repository.getWatch(wA.id).revision });
    } else {
      svc.deleteWatch(wA.id);
    }

    // 确认没有生成 occurrenceKey 0-token 假账。
    const fakeRows = store.all("SELECT * FROM assistant_usage_turns WHERE turn_id LIKE 'watch:%'");
    assert.equal(fakeRows.length, 0, `${action}：严禁生成 0-token 计划时点假账`);

    // 解除故障并再次 tickWatches：A 的真实轮次校正回 28 日，B 在 29 日正常执行一次。
    store.run('DROP TRIGGER fail_p05_bind');
    await svc.tickWatches();
    const aUsage = store.get('SELECT usage_day, usage_json FROM assistant_usage_turns WHERE turn_id=?', `p05-a-turn-${action}`);
    assert.equal(aUsage.usage_day, '2026-12-28', `${action}：A 的真实轮次必须归回领取日 2026-12-28`);
    assert.equal(JSON.parse(aUsage.usage_json).inputTokens, 88);
    assert.equal(bStarts, 1, `${action}：次日 B 必须正常执行恰好一次`);
    assert.equal(store.all("SELECT * FROM assistant_usage_turns WHERE turn_id LIKE 'watch:%'").length, 0);

    // 重启核验两天数据不变。
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    assert.equal(store.get('SELECT usage_day FROM assistant_usage_turns WHERE turn_id=?', `p05-a-turn-${action}`).usage_day, '2026-12-28');
  }
});

test('P07：基线引用锁冲突时，创建原子回滚零分支残留，清理显式报错保留重试记录，解锁后均成功；已有同名分支原子拒绝', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');

  const home = canonicalDirectory(makeTempDir());
  const repoDir = canonicalDirectory(makeTempDir());
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const initSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  t.after(() => {
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  const wt = new GitWorktrees(home);
  const repo = detectGitRepo(repoDir);

  // 1) 创建时锁定 baseRef -> 原子失败且零分支、零工作树残留；解锁后同 ID 再建成功。
  const taskId = 'p07task1-create';
  const baseLockPath = join(repoDir, '.git', 'refs', 'creaone', 'worktree-bases', 'sess-p07', `${taskId}.lock`);
  mkdirSync(dirname(baseLockPath), { recursive: true });
  writeFileSync(baseLockPath, 'locked\n', 'utf8');
  await assert.rejects(() => wt.createWorktree(repo, 'sess-p07', taskId, home));
  assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', 'creaone/wt/p07task1'], { encoding: 'utf8' }).trim(), '', '创建锁冲突不得遗留分支');
  assert.equal(existsSync(join(home, 'worktrees', 'sess-p07', taskId)), false);
  rmSync(baseLockPath, { force: true });
  const created = await wt.createWorktree(repo, 'sess-p07', taskId, home);
  assert.equal(existsSync(created.worktreePath), true);

  // 2) 清理时锁定 baseRef -> 显式抛 40901 保留重试记录；解锁后再次清理彻底删除。
  writeFileSync(baseLockPath, 'locked\n', 'utf8');
  await assert.rejects(
    () => wt.removeWorktree(repo, created.worktreePath, created.worktreeBranch, {
      expectedRepoId: created.worktreeRepoId,
      expectedWorktreeId: created.worktreeInstanceId,
    }),
    err => err?.code === 40901,
    '基线引用删除被锁时必须显式报错',
  );
  const baseRef = `refs/creaone/worktree-bases/sess-p07/${taskId}`;
  assert.ok(execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { encoding: 'utf8' }).trim());
  rmSync(baseLockPath, { force: true });
  await wt.removeWorktree(repo, created.worktreePath, created.worktreeBranch, {
    expectedRepoId: created.worktreeRepoId,
    expectedWorktreeId: created.worktreeInstanceId,
  });
  assert.throws(() => execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { stdio: 'ignore' }));

  // 3) 反例：已有同名分支时原子拒绝且保留既有分支不变。
  const clashId = 'p07clash-branch';
  execFileSync('git', ['-C', repoDir, 'branch', 'creaone/wt/p07clash', initSha]);
  await assert.rejects(() => wt.createWorktree(repo, 'sess-p07', clashId, home));
  assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', 'refs/heads/creaone/wt/p07clash'], { encoding: 'utf8' }).trim(), initSha);
});

test('Q01：删会话或删工作区被拒时零部分删除（排队复验/克隆占用/跨会话正反序），目录消失且改指克隆保留原路径', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints, detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { ensureRepoIdentity, GitWorktrees } = await import('../src/storage/git-worktrees.ts');

  const home = canonicalDirectory(makeTempDir());
  const parent = canonicalDirectory(makeTempDir());
  const repoDir = join(parent, 'repo-a');
  const cloneDir = join(parent, 'clone-b');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['clone', repoDir, cloneDir]);
  ensureRepoIdentity(join(cloneDir, '.git'));

  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'Q01RepoA', kind: 'coding', rootPath: repoDir });
  const ac = new AbortController();
  const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {}, forget: () => {} };
  const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
    select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
  });
  const registry = new HarnessRegistry([nativeAdapter], () => ({}));
  let pc;
  const publishStack = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
  const snapshots = new Snapshots(store, home);
  const checkpoints = new GitCheckpoints(store, home);
  const gate = new PermissionGate(store, () => {});
  const orchestrator = new OrchestratorEngine({
    store, registry, checkpoints, snapshots, gate, home, publish: publishStack,
    sessionActive: () => false,
    acquireWorkspaceLock: async () => () => {},
  });
  const router = new SessionRouter({
    store, writer, native: nativeAdapter, registry, checkpoints, snapshots, gate, orchestrator, publish: publishStack,
  });
  let forceBusy = false; let busySessionId = '';
  const queues = new MessageQueues({
    store, agent: router, publish: publishStack, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
    editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, writer, agent: router, queues, registry, assistant, publish: publishStack,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    signal: ac.signal,
  });
  const wt = new GitWorktrees(home);
  t.after(async () => {
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(parent);
  });

  const makeWorker = async (sessId, taskId, content) => {
    const w = await wt.createWorktree(detectGitRepo(repoDir), sessId, taskId, home);
    writeFileSync(join(w.worktreePath, 'result.txt'), content, 'utf8');
    store.createAgentTask({
      id: taskId, sessionId: sessId, parentTurnId: `${taskId}-pt`, masterHarness: 'creaone-native',
      workerHarness: 'creaone-native', role: 'backend', taskPrompt: 'p', mode: 'workspace_write', modelId: 'm1',
    });
    store.updateAgentTask(taskId, {
      status: 'completed',
      worktreePath: w.worktreePath,
      worktreeBranch: w.worktreeBranch,
      baseTree: w.baseTree,
      worktreeRepoId: w.worktreeRepoId,
      worktreeInstanceId: w.worktreeInstanceId,
    });
    return w;
  };

  // 场景 1：同会话有已完成 Worker + 排队中复验 -> forget 抛 40901 且 Worker 文件/分支/登记均完整保留。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'Q01-queued', harnessId: 'creaone-native', permissionMode: 'standard' });
    const worker = await makeWorker(sess.id, 'q01wk001-queued', 'keep-queued\n');
    const task = await pc.createTask({ workspaceId: ws.id, title: 'Q01 排队复验', description: 'verify' });
    store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
    busySessionId = sess.id;
    forceBusy = true;
    await pc.verifyTask(task.id, {
      requestId: 'q01-r1', expectedRevision: pc.repository.task(task.id).revision,
      targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
    });
    forceBusy = false;
    let deleted = false;
    await assert.rejects(() => router.forget([sess.id], () => { deleted = true; }), err => err?.code === 40901);
    assert.equal(deleted, false);
    assert.equal(readFileSync(join(worker.worktreePath, 'result.txt'), 'utf8'), 'keep-queued\n');
    assert.equal(hasRegisteredWorktree(repoDir, worker.worktreePath), true);
    assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', worker.worktreeBranch], { encoding: 'utf8' }).trim(), `+ ${worker.worktreeBranch}`);
  }

  // 场景 2：同会话有已完成 Worker + 已终态复验路径被克隆占用 -> forget 抛 40901 且两边文件均完整保留。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'Q01-clone', harnessId: 'creaone-native', permissionMode: 'standard' });
    const worker = await makeWorker(sess.id, 'q01wk002-clone', 'keep-worker-clone\n');
    const rev = await wt.createDetachedWorktree(detectGitRepo(repoDir), sess.id, 'q01rev02-clone', commit1);
    const task = await pc.createTask({ workspaceId: ws.id, title: 'Q01 克隆复验', description: 'verify' });
    store.run(
      `INSERT INTO execution_runs(
        id, task_id, trigger, job_kind, idempotency_key, workspace_id, session_id,
        worktree_id, worktree_path, worktree_repo_id, worktree_instance_id, worktree_ephemeral,
        status, created_at, updated_at
      ) VALUES ('q01-run-clone', ?, 'review', 'regression', 'q01-run-clone', ?, ?, 'q01rev02-clone', ?, ?, ?, 1, 'succeeded', ?, ?)`,
      task.id, ws.id, sess.id, rev.worktreePath, rev.worktreeRepoId, rev.worktreeInstanceId,
      new Date().toISOString(), new Date().toISOString(),
    );
    rmSync(rev.worktreePath, { recursive: true, force: true });
    execFileSync('git', ['-C', cloneDir, 'worktree', 'add', '--detach', rev.worktreePath, commit1]);
    writeFileSync(join(rev.worktreePath, 'local-note.txt'), 'keep-clone-note\n', 'utf8');

    let deleted = false;
    await assert.rejects(() => router.forget([sess.id], () => { deleted = true; }), err => err?.code === 40901);
    assert.equal(deleted, false);
    assert.equal(readFileSync(join(worker.worktreePath, 'result.txt'), 'utf8'), 'keep-worker-clone\n');
    assert.equal(readFileSync(join(rev.worktreePath, 'local-note.txt'), 'utf8'), 'keep-clone-note\n');

    // 场景 3：跨会话删除工作区（正反顺序均测试）：受保护复验会话绝不能导致另一会话的 Worker 被先删掉。
    const sessW = store.createSession({ workspaceId: ws.id, title: 'Q01-ws-worker', harnessId: 'creaone-native', permissionMode: 'standard' });
    const otherWorker = await makeWorker(sessW.id, 'q01wk003-other', 'keep-other-session\n');
    for (const ids of [[sessW.id, sess.id], [sess.id, sessW.id]]) {
      let deletedWs = false;
      await assert.rejects(() => router.forget(ids, () => { deletedWs = true; }), err => err?.code === 40901);
      assert.equal(deletedWs, false);
      assert.equal(readFileSync(join(otherWorker.worktreePath, 'result.txt'), 'utf8'), 'keep-other-session\n');
      assert.equal(readFileSync(join(rev.worktreePath, 'local-note.txt'), 'utf8'), 'keep-clone-note\n');
    }
  }

  // 场景 4：已终态复验目录消失 + 工作区改指另一克隆后删除会话 -> 必须报 40901 且保留原路径与原仓库登记，切回原仓后成功清理。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'Q01-missing', harnessId: 'creaone-native', permissionMode: 'standard' });
    const rev = await wt.createDetachedWorktree(detectGitRepo(repoDir), sess.id, 'q01rev04-missing', commit1);
    const task = await pc.createTask({ workspaceId: ws.id, title: 'Q01 消失复验', description: 'verify' });
    store.run(
      `INSERT INTO execution_runs(
        id, task_id, trigger, job_kind, idempotency_key, workspace_id, session_id,
        worktree_id, worktree_path, worktree_repo_id, worktree_instance_id, worktree_ephemeral,
        status, created_at, updated_at
      ) VALUES ('q01-run-miss', ?, 'review', 'regression', 'q01-run-miss', ?, ?, 'q01rev04-missing', ?, ?, ?, 1, 'succeeded', ?, ?)`,
      task.id, ws.id, sess.id, rev.worktreePath, rev.worktreeRepoId, rev.worktreeInstanceId,
      new Date().toISOString(), new Date().toISOString(),
    );
    rmSync(rev.worktreePath, { recursive: true, force: true });
    store.run('UPDATE workspaces SET root_path=? WHERE id=?', cloneDir, ws.id);
    let deleted = false;
    await assert.rejects(() => router.forget([sess.id], () => { deleted = true; }), err => err?.code === 40901);
    assert.equal(deleted, false);
    assert.equal(store.get('SELECT worktree_path FROM execution_runs WHERE id=?', 'q01-run-miss').worktree_path, rev.worktreePath, '不可核实时严禁清空运行路径');
    assert.equal(hasRegisteredWorktree(repoDir, rev.worktreePath), true);

    store.run('UPDATE workspaces SET root_path=? WHERE id=?', repoDir, ws.id);
    await router.forget([sess.id], () => { deleted = true; store.deleteSession(sess.id); });
    assert.equal(deleted, true);
    assert.equal(store.get('SELECT worktree_path FROM execution_runs WHERE id=?', 'q01-run-miss').worktree_path, null);
    assert.equal(hasRegisteredWorktree(repoDir, rev.worktreePath), false);
  }
});

test('Q02：createWorktree 在预检后并发出现普通目录或同仓 detached 树时，失败回滚严禁误删目标目录', async t => {
  const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');

  const home = canonicalDirectory(makeTempDir());
  const repoDir = canonicalDirectory(makeTempDir());
  const binDir = canonicalDirectory(makeTempDir());
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const initSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const realGit = resolveCliExecutable('git');
  assert.ok(realGit, '测试环境必须存在 git 可执行文件');
  t.after(() => {
    removeTempDir(home);
    removeTempDir(repoDir);
    removeTempDir(binDir);
  });

  const wt = new GitWorktrees(home);
  const repo = detectGitRepo(repoDir);

  // 1) 调用前已存在普通目录 -> 拒绝创建且文件完好保留。
  {
    const taskId = 'q02pre01-plain';
    const targetPath = join(home, 'worktrees', 'sess-q02', taskId);
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, 'keep.txt'), 'preexisting\n', 'utf8');
    await assert.rejects(() => wt.createWorktree(repo, 'sess-q02', taskId, home));
    assert.equal(readFileSync(join(targetPath, 'keep.txt'), 'utf8'), 'preexisting\n');
  }

  // 2) 通过首次检查后、git worktree add 前并发出现普通目录 / 同仓 detached 树。
  for (const kind of ['plain', 'detached']) {
    const taskId = kind === 'plain' ? 'q02race1-plain' : 'q02race2-detach';
    const targetPath = join(home, 'worktrees', 'sess-q02', taskId);
    const branch = `creaone/wt/${taskId.slice(0, 8)}`;
    const baseRef = `refs/creaone/worktree-bases/sess-q02/${taskId}`;
    const iterBinDir = join(binDir, kind);
    mkdirSync(iterBinDir, { recursive: true });
    const flagFile = join(binDir, `injected-${kind}`);
    const injectSnippet = kind === 'plain'
      ? `mkdirSync(${JSON.stringify(targetPath)}, { recursive: true });\n      writeFileSync(join(${JSON.stringify(targetPath)}, 'note.txt'), 'keep-plain\\n', 'utf8');`
      : `const add = spawnSync(realGit, ['-C', ${JSON.stringify(repoDir)}, 'worktree', 'add', '--detach', ${JSON.stringify(targetPath)}, ${JSON.stringify(initSha)}], { stdio: 'ignore' });\n      if (add.status !== 0) process.exit(add.status ?? 1);\n      writeFileSync(join(${JSON.stringify(targetPath)}, 'note.txt'), 'keep-detach\\n', 'utf8');`;
    const wrapperSource = `'use strict';
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const realGit = ${JSON.stringify(realGit)};
const flagFile = ${JSON.stringify(flagFile)};
const args = process.argv.slice(2);
const matchIndex = args.findIndex((arg, idx) => arg === 'update-ref' && args[idx + 1] === '--stdin');
if (matchIndex !== -1 && !existsSync(flagFile)) {
  const res = spawnSync(realGit, args, { stdio: 'inherit' });
  if (res.status === 0) {
    ${injectSnippet}
    writeFileSync(flagFile, ${JSON.stringify(`injected:${kind}`)}, 'utf8');
  }
  process.exit(res.status ?? 1);
}
const res = spawnSync(realGit, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);
`;
    writeNodeCli(iterBinDir, 'git', wrapperSource);
    // 在独立子进程中运行，确保 git-checkpoints.ts 首次解析 git 时命中临时 PATH 包装脚本。
    const script = `
      import assert from 'node:assert/strict';
      import { GitWorktrees } from './src/storage/git-worktrees.ts';
      const wt = new GitWorktrees(${JSON.stringify(home)});
      let err;
      try {
        await wt.createWorktree(${JSON.stringify(repoDir)}, 'sess-q02', ${JSON.stringify(taskId)}, ${JSON.stringify(home)});
      } catch (e) {
        err = e;
      }
      assert.ok(err, 'createWorktree 必须失败');
      process.stdout.write(JSON.stringify({ code: err?.code ?? null, message: String(err?.message ?? err) }));
    `;
    let errInfo = { code: null, message: '' };
    const { fileURLToPath } = await import('node:url');
    const repoCwd = fileURLToPath(new URL('..', import.meta.url));
    try {
      const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: repoCwd,
        env: withPrependedPath(process.env, iterBinDir),
        encoding: 'utf8',
      });
      errInfo = JSON.parse(stdout);
    } finally {
      removeTempDir(iterBinDir);
    }
    assert.equal(existsSync(flagFile), true, `${kind}：必须命中 update-ref --stdin 并发注入点（实际错误：${errInfo.message}）`);
    assert.equal(readFileSync(flagFile, 'utf8'), `injected:${kind}`, `${kind}：必须真实完成故障注入`);
    assert.notEqual(errInfo.code, 'EINVAL', `${kind}：不得因夹具启动异常误判失败（实际错误：${errInfo.message}）`);
    assert.equal(existsSync(join(targetPath, 'note.txt')), true, `${kind}：并发出现的目录与文件严禁被回滚误删（实际错误：${errInfo.message}）`);
    assert.equal(readFileSync(join(targetPath, 'note.txt'), 'utf8'), kind === 'plain' ? 'keep-plain\n' : 'keep-detach\n');
    assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', branch], { encoding: 'utf8' }).trim(), '', `${kind}：本次创建的分支必须干净回滚`);
    assert.throws(() => execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { stdio: 'ignore' }), `${kind}：本次创建的 baseRef 必须干净回滚`);
    if (kind === 'detached') {
      assert.equal(hasRegisteredWorktree(repoDir, targetPath), true);
      execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', targetPath]);
    }
  }

  // 3) 正常建树对照：不发生并发替换时正常建树并写入单树标记。
  {
    const ok = await wt.createWorktree(repo, 'sess-q02', 'q02ok001-normal', home);
    assert.equal(existsSync(ok.worktreePath), true);
    assert.ok(ok.worktreeInstanceId);
    await wt.removeWorktree(repo, ok.worktreePath, ok.worktreeBranch, {
      expectedRepoId: ok.worktreeRepoId,
      expectedWorktreeId: ok.worktreeInstanceId,
    });
    assert.equal(existsSync(ok.worktreePath), false);
  }
});

test('Q03：守望评估或轮次绑定写入失败后改名/删除并重启，独立恢复证据表保证零假账、准确豁免与校正回领取日', async t => {
  // 1) 预检失败 + 阻写 evaluated -> 覆盖「故障持续到重启」与「删除后解除故障立即正常 close() 再重启」两种时序。
  for (const mode of ['restart_while_broken', 'unblock_close_restart']) {
    const home = makeTempDir();
    let store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let bStarts = 0;
    let svc;
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('Q03-A')) {
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId: `q03-pre-${mode}` });
          return {
            status: 'failed', matched: false, anomaly: false,
            error: '未找到可执行程序', summary: '启动前失败',
            evidence: { sessionId: watch.originTopicId, turnId: `q03-pre-${mode}` },
            usageTrackedByRuntime: true, noModelExecution: true, prestartFailed: true,
          };
        }
        bStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'q03-b-ok',
          evidence: { sessionId: watch.originTopicId, turnId: `q03-b-${mode}` },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `Q03-A-${mode}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `q03-a-${mode}`,
    }).watch;
    const onceDue = new Date(nowMs).toISOString();
    const wB = svc.createWatch({
      kind: 'periodic', title: `Q03-B-${mode}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: onceDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: `q03-b-${mode}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', onceDue, wB.id);
    store.run(`
      CREATE TRIGGER fail_q03_eval BEFORE UPDATE OF phase ON assistant_watch_occurrences
      WHEN OLD.phase = 'claimed' AND NEW.phase = 'evaluated' AND OLD.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'q03_eval_blocked');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /q03_eval_blocked/);
    svc.deleteWatch(wA.id);
    assert.equal(store.all('SELECT * FROM assistant_watch_recovery_evidence WHERE watch_id=?', wA.id).length, 1, '故障期间删除守望必须保留独立恢复证据');

    if (mode === 'unblock_close_restart') {
      store.run('DROP TRIGGER fail_q03_eval');
    }
    await svc.close();
    store.close();
    store = new Store(home);
    if (mode === 'restart_while_broken') {
      store.run('DROP TRIGGER fail_q03_eval');
    }
    svc = buildSvc();
    await svc.tickWatches();
    assert.equal(store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?', wA.id).usage_state, 'waived');
    assert.equal(bStarts, 1, `${mode}：重启对账后 B 必须自动执行恰好一次`);
    assert.equal(store.all('SELECT * FROM assistant_watch_recovery_evidence WHERE watch_id=?', wA.id).length, 0);
  }

  // 2) 跨午夜 + 阻写 runtime_turn_id -> 删除 A 后关闭重启，仍将真实用量校正回 28 日且零 watch: 假账。
  for (const mode of ['restart_while_broken', 'unblock_close_restart']) {
    const home = makeTempDir();
    let store = new Store(home);
    let nowMs = Date.parse('2026-12-28T23:59:59.000Z');
    let bStarts = 0;
    let svc;
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('Q03-Mid-A')) {
          const turnId = `q03-mid-a-${mode}`;
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId });
          nowMs = Date.parse('2026-12-29T00:00:01.000Z');
          svc.repository.recordUsageTurn({
            sessionId: watch.originTopicId, turnId, kind: 'watch',
            usage: { calls: 1, inputTokens: 77, outputTokens: 19, durationMs: 220 },
          }, new Date(nowMs));
          return {
            status: 'normal', matched: false, anomaly: false, summary: 'done',
            evidence: { sessionId: watch.originTopicId, turnId },
            usageTrackedByRuntime: true,
          };
        }
        bStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'b-done',
          evidence: { sessionId: watch.originTopicId, turnId: `q03-mid-b-${mode}` },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ timezone: 'UTC', proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `Q03-Mid-A-${mode}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `q03-mid-a-${mode}`,
    }).watch;
    const bDue = '2026-12-29T00:00:00.000Z';
    const wB = svc.createWatch({
      kind: 'periodic', title: `Q03-Mid-B-${mode}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: bDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: `q03-mid-b-${mode}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', bDue, wB.id);
    store.run(`
      CREATE TRIGGER fail_q03_bind BEFORE UPDATE OF runtime_turn_id ON assistant_watch_occurrences
      WHEN OLD.runtime_turn_id IS NULL AND NEW.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'q03_bind_blocked');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /q03_bind_blocked/);
    svc.deleteWatch(wA.id);
    if (mode === 'unblock_close_restart') {
      store.run('DROP TRIGGER fail_q03_bind');
    }
    await svc.close();
    store.close();
    store = new Store(home);
    if (mode === 'restart_while_broken') {
      store.run('DROP TRIGGER fail_q03_bind');
    }
    svc = buildSvc();
    await svc.tickWatches();
    assert.equal(store.all("SELECT * FROM assistant_usage_turns WHERE turn_id LIKE 'watch:%'").length, 0, `${mode}：重启后严禁生成 0-token 假账`);
    assert.equal(store.get('SELECT usage_day FROM assistant_usage_turns WHERE turn_id=?', `q03-mid-a-${mode}`).usage_day, '2026-12-28');
    assert.equal(bStarts, 1, `${mode}：重启对账后次日 B 必须正常执行一次`);
  }
});

test('Q04：被中间版本 cd3ff56 误标为 explicit 的旧自动键可密码学自愈复用唯一任务；跨项目同名旧任务独立确认', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { computeProjectTaskAutoDigest } = await import('../src/storage/personal-assistant-repository.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'Q04RepoA', kind: 'coding', rootPath: makeTempDir() });
  const wsB = store.createWorkspace({ name: 'Q04RepoB', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
    removeTempDir(wsB.rootPath);
  });

  // 1) 中间版 cd3ff56 将等价旧自动键卡 2 误写为 _idempotencyKeySource='explicit' -> 直接确认与升级后再重放均只建唯一任务。
  for (const mode of ['direct_after_polluted', 'replay_after_polluted']) {
    const turnId = `q04-poll-${mode}`;
    const title = `Q04 污染旧卡-${mode}`;
    const dOmit = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const dEmpty = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: '', modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [wsB.id], permissionCap: 'standard' });
    const c1 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${dOmit}`,
    }).draft;
    const c2 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title, modelId: '' }, idempotencyKey: `proj:${turnId}:confirm:${dEmpty}`,
    }).draft;
    // 模拟 cd3ff56 重放写入的假 explicit 标记。
    const pollutedPayload = { ...c2.payload, _idempotencyKeySource: 'explicit' };
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify(pollutedPayload), c2.id);
    await reopen();

    if (mode === 'replay_after_polluted') {
      const retry = tools.requestProjectTask(
        { sessionId: topic.sessionId, turnId },
        { workspaceId: wsA.id, title, description: title, modelId: '', idempotencyKey: c2.idempotencyKey },
      );
      assert.equal(retry.duplicate, true);
      const healed = JSON.parse(store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', c2.id).payload_json);
      assert.equal(healed._idempotencyKeySource, 'auto', '密码学命中的假 explicit 应自愈恢复为 auto');
    }
    const r1 = svc.confirmDraft(c1.id, { expectedRevision: c1.revision, workspaceId: wsB.id });
    const r2 = svc.confirmDraft(c2.id, { expectedRevision: c2.revision, workspaceId: wsB.id });
    assert.equal(r2.duplicate, true, `${mode}：污染旧卡必须复用唯一任务`);
    assert.equal(r2.taskId, r1.taskId);
    assert.equal(store.get('SELECT count(*) AS cnt FROM project_tasks WHERE title=?', title).cnt, 1);
  }

  // 2) 跨项目同名旧任务：给 A 创建旧版显式键 proj:build:req:0123456789abcdef01234567，
  //    另一轮给 B 用 turnId='build' 自动键启动完全同名同正文同引擎任务 -> 直接确认 A 成功且独立。
  {
    const title = 'Q04 跨项目同名任务';
    const explicitKeyA = 'proj:build:req:0123456789abcdef01234567';
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const cardA = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'q04-a' },
      { workspaceId: wsA.id, title, description: title, idempotencyKey: explicitKeyA },
    );
    const stripSource = (id) => {
      const row = store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', id);
      const parsed = JSON.parse(row.payload_json);
      delete parsed._idempotencyKeySource;
      store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify(parsed), id);
    };
    stripSource(cardA.draft.id);

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
    const startedB = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'build' },
      { workspaceId: wsB.id, title, description: title },
    );
    assert.equal(startedB.status, 'started');
    stripSource(startedB.draft.id);

    await reopen();
    const confirmedA = svc.confirmDraft(cardA.draft.id, { expectedRevision: cardA.draft.revision, workspaceId: wsA.id });
    assert.ok(confirmedA.taskId, '跨项目同名旧任务不得互相阻断直接确认');
    assert.notEqual(confirmedA.taskId, startedB.taskId);
  }
});

test('默认名称统一与旧库安全迁移：全新默认「我的 Bot」、旧默认安全迁移不丢数据、绝不覆盖用户改名', () => {
  // 场景 1：全新隔离库首次启动默认名称为「我的 Bot」。
  {
    const home = makeTempDir();
    try {
      const store = new Store(home);
      const svc = new PersonalAssistantService({ store });
      try {
        assert.equal(svc.getProfile().name, '我的 Bot');
        assert.equal(svc.getProfile().revision, 1);
      } finally {
        svc.dispose();
        store.close();
      }
    } finally {
      removeTempDir(home);
    }
  }

  // 场景 2：旧系统默认记录（name='小一', revision=1, avatar='', 默认 style_prompt）升级后迁移为「我的 Bot」，数据零丢失。
  {
    const home = makeTempDir();
    try {
      const firstStore = new Store(home);
      const firstSvc = new PersonalAssistantService({ store: firstStore });
      const homeTopic = firstSvc.ensureHomeTopic();
      const mem = firstSvc.createMemory({ kind: 'rule', scope: 'personal', title: '保留规则', content: '升级不丢失' });
      const watch = firstSvc.createWatch({
        kind: 'periodic', title: '保留提醒', prompt: 'check',
        originTopicId: homeTopic.sessionId, rule: { scheduleType: 'daily', time: '09:00' },
        idempotencyKey: 'keep-watch-1',
      }).watch;
      const draft = firstSvc.createDraft({
        topicId: homeTopic.sessionId, draftKind: 'project_task', title: '保留草案', summary: 's',
        idempotencyKey: 'keep-draft-1',
      }).draft;
      // 模拟旧版数据库初始化状态与未执行迁移标记。
      firstStore.run(
        `UPDATE assistant_profile
         SET name='小一', revision=1, avatar='', style_prompt='自然、简洁、主动跟进重要事项'
         WHERE id='default'`,
      );
      firstStore.run("DELETE FROM app_settings WHERE key='assistant-default-name-v1'");
      firstSvc.dispose();
      firstStore.close();

      const upgraded = new Store(home);
      const upgradedSvc = new PersonalAssistantService({ store: upgraded });
      try {
        assert.equal(upgradedSvc.getProfile().name, '我的 Bot');
        assert.equal(upgradedSvc.getProfile().revision, 1);
        assert.ok(upgradedSvc.listMemories().some(item => item.id === mem.id));
        assert.ok(upgradedSvc.listTopics().some(item => item.sessionId === homeTopic.sessionId));
        assert.ok(upgradedSvc.listWatches().some(item => item.id === watch.id));
        assert.ok(upgradedSvc.listDrafts().some(item => item.id === draft.id));
      } finally {
        upgradedSvc.dispose();
        upgraded.close();
      }
    } finally {
      removeTempDir(home);
    }
  }

  // 场景 3：用户自定义名称，或用户显式修改过记录（revision > 1），升级后一律保留不被覆盖。
  for (const caseItem of [
    { name: '研发助手', revision: 2 },
    { name: '小一', revision: 2 },
  ]) {
    const home = makeTempDir();
    try {
      const store = new Store(home);
      store.run(
        `UPDATE assistant_profile SET name=?, revision=? WHERE id='default'`,
        caseItem.name,
        caseItem.revision,
      );
      store.run("DELETE FROM app_settings WHERE key='assistant-default-name-v1'");
      store.close();

      const reopened = new Store(home);
      const svc = new PersonalAssistantService({ store: reopened });
      try {
        assert.equal(svc.getProfile().name, caseItem.name);
        assert.equal(svc.getProfile().revision, caseItem.revision);
      } finally {
        svc.dispose();
        reopened.close();
      }
    } finally {
      removeTempDir(home);
    }
  }
});

test('R01：会话删除与工作区批量删除采用 Commit-First 持久化清理队列（DB 失败零删除、锁冲突保留 ready/base 并支持重启续做）', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { detectGitRepo, GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { ensureRepoIdentity, GitWorktrees } = await import('../src/storage/git-worktrees.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');

  const hasRef = (repoDir, ref) => {
    try {
      execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', ref], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };

  for (const scope of ['session', 'workspace']) {
    for (const scenario of ['normal', 'preflight_blocked', 'branch_lock', 'base_lock', 'db_fail']) {
      const home = canonicalDirectory(makeTempDir());
      const repoDir = canonicalDirectory(makeTempDir());
      execFileSync('git', ['init', '-b', 'main', repoDir]);
      execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
      execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
      writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf8');
      execFileSync('git', ['-C', repoDir, 'add', '.']);
      execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
      const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      ensureRepoIdentity(join(repoDir, '.git'));

      const store = new Store(home);
      const writer = new DatabaseWriter(home);
      const ws = store.createWorkspace({ name: `R01-${scope}-${scenario}`, kind: 'coding', rootPath: repoDir });
      const ac = new AbortController();
      const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {}, forget: () => {} };
      const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
        select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
      });
      const registry = new HarnessRegistry([nativeAdapter], () => ({}));
      let pc;
      const publishStack = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
      const snapshots = new Snapshots(store, home);
      const checkpoints = new GitCheckpoints(store, home);
      const gate = new PermissionGate(store, () => {});
      const orchestrator = new OrchestratorEngine({
        store, registry, checkpoints, snapshots, gate, home, publish: publishStack,
        sessionActive: () => false,
        acquireWorkspaceLock: async () => () => {},
      });
      const router = new SessionRouter({
        store, writer, native: nativeAdapter, registry, checkpoints, snapshots, gate, orchestrator, publish: publishStack,
      });
      let forceBusy = false;
      let busySessionId = '';
      const queues = new MessageQueues({
        store, agent: router, publish: publishStack, hasPending: () => false, acceptsInstruction: () => false,
        isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
        checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
        editDagPrompt: () => {}, cancelQueuedDag: () => {},
        cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
      });
      const assistant = new PersonalAssistantService({ store, signal: ac.signal });
      pc = new ProjectControlService({
        home, store, writer, agent: router, queues, registry, assistant, publish: publishStack,
        isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
        signal: ac.signal,
      });
      const wt = new GitWorktrees(home);
      t.after(async () => {
        pc.dispose();
        await assistant.close();
        await router.close();
        await writer.close();
        try { store.close(); } catch { /* 已关闭 */ }
        removeTempDir(home);
        removeTempDir(repoDir);
      });

      const sess = store.createSession({ workspaceId: ws.id, title: `R01-${scope}-${scenario}`, harnessId: 'creaone-native', permissionMode: 'standard' });
      const taskId = `r01${scope[0]}${scenario.slice(0, 4)}-task`;
      const worker = await wt.createWorktree(detectGitRepo(repoDir), sess.id, taskId, home);
      writeFileSync(join(worker.worktreePath, 'result.txt'), `keep-${scope}-${scenario}\n`, 'utf8');
      store.createAgentTask({
        id: taskId, sessionId: sess.id, parentTurnId: `${taskId}-pt`, masterHarness: 'creaone-native',
        workerHarness: 'creaone-native', role: 'backend', taskPrompt: 'p', mode: 'workspace_write', modelId: 'm1',
      });
      store.updateAgentTask(taskId, {
        status: 'completed',
        worktreePath: worker.worktreePath,
        worktreeBranch: worker.worktreeBranch,
        baseTree: worker.baseTree,
        worktreeRepoId: worker.worktreeRepoId,
        worktreeInstanceId: worker.worktreeInstanceId,
      });
      const files = await wt.diffWorktree(worker.worktreePath, worker.baseTree);
      assert.equal(files.length, 1);

      const readyRef = `refs/creaone/worktrees/${sess.id}/${taskId}/ready`;
      const baseRef = `refs/creaone/worktree-bases/${sess.id}/${taskId}`;
      const branchRef = `refs/heads/${worker.worktreeBranch}`;
      assert.equal(hasRef(repoDir, readyRef), true);
      assert.equal(hasRef(repoDir, baseRef), true);

      const rev = await wt.createDetachedWorktree(detectGitRepo(repoDir), sess.id, `r01rev-${scope[0]}${scenario.slice(0, 3)}`, commit1);
      const runId = `r01-run-${scope}-${scenario}`;
      const pTask = await pc.createTask({ workspaceId: ws.id, title: `R01 复验 ${scope}-${scenario}`, description: 'verify' });
      store.run(
        `INSERT INTO execution_runs(
          id, task_id, trigger, job_kind, idempotency_key, workspace_id, session_id,
          worktree_id, worktree_path, worktree_repo_id, worktree_instance_id, worktree_ephemeral,
          status, created_at, updated_at
        ) VALUES (?, ?, 'review', 'regression', ?, ?, ?, ?, ?, ?, ?, 1, 'succeeded', ?, ?)`,
        runId, pTask.id, runId, ws.id, sess.id, runId, rev.worktreePath, rev.worktreeRepoId, rev.worktreeInstanceId,
        new Date().toISOString(), new Date().toISOString(),
      );

      const removeFn = scope === 'session'
        ? () => store.deleteSession(sess.id)
        : () => store.deleteWorkspace(ws.id);
      const label = `${scope}/${scenario}`;

      if (scenario === 'preflight_blocked') {
        store.run("UPDATE project_tasks SET status='failed' WHERE id=?", pTask.id);
        busySessionId = sess.id;
        forceBusy = true;
        await pc.verifyTask(pTask.id, {
          requestId: `${runId}-q`, expectedRevision: pc.repository.task(pTask.id).revision,
          targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
        });
        forceBusy = false;
        await assert.rejects(() => router.forget([sess.id], removeFn), err => err?.code === 40901);
        assert.equal(readFileSync(join(worker.worktreePath, 'result.txt'), 'utf8'), `keep-${scope}-${scenario}\n`, `${label}：成果文件保留`);
        assert.equal(hasRef(repoDir, readyRef), true, `${label}：readyRef 保留`);
        assert.equal(hasRef(repoDir, baseRef), true, `${label}：baseRef 保留`);
        assert.equal(store.listPendingWorktreeCleanups().length, 0, `${label}：预检拒绝不得写入清理队列`);
        assert.ok(store.get('SELECT id FROM sessions WHERE id=?', sess.id));
        continue;
      }

      if (scenario === 'db_fail') {
        const table = scope === 'session' ? 'sessions' : 'workspaces';
        store.run(`
          CREATE TRIGGER fail_r01_del BEFORE DELETE ON ${table}
          BEGIN
            SELECT RAISE(ABORT, 'r01_db_delete_failed');
          END;
        `);
        await assert.rejects(() => router.forget([sess.id], removeFn), /r01_db_delete_failed/);
        assert.ok(store.get('SELECT id FROM sessions WHERE id=?', sess.id), `${label}：会话记录保留`);
        assert.ok(store.get('SELECT id FROM agent_tasks WHERE id=?', taskId), `${label}：Worker 记录保留`);
        assert.equal(store.get('SELECT worktree_path FROM execution_runs WHERE id=?', runId).worktree_path, rev.worktreePath, `${label}：复验路径保留`);
        assert.equal(readFileSync(join(worker.worktreePath, 'result.txt'), 'utf8'), `keep-${scope}-${scenario}\n`, `${label}：成果文件完好`);
        assert.equal(hasRef(repoDir, readyRef), true, `${label}：readyRef 完好`);
        assert.equal(hasRef(repoDir, baseRef), true, `${label}：baseRef 完好`);
        assert.equal(hasRef(repoDir, branchRef), true, `${label}：任务分支完好`);
        assert.equal(store.listPendingWorktreeCleanups().length, 0, `${label}：事务回滚后清理队列必须为空`);
        store.run('DROP TRIGGER fail_r01_del');
        continue;
      }

      if (scenario === 'branch_lock' || scenario === 'base_lock') {
        const lockFile = scenario === 'branch_lock'
          ? join(repoDir, '.git', 'refs', 'heads', `${worker.worktreeBranch}.lock`)
          : join(repoDir, '.git', 'refs', 'creaone', 'worktree-bases', sess.id, `${taskId}.lock`);
        mkdirSync(dirname(lockFile), { recursive: true });
        writeFileSync(lockFile, 'locked\n', 'utf8');

        await router.forget([sess.id], removeFn);
        assert.equal(store.get('SELECT id FROM sessions WHERE id=?', sess.id), undefined, `${label}：DB 已提交删除`);
        assert.equal(hasRef(repoDir, readyRef), true, `${label}：锁冲突期间必须保留 readyRef 成果快照`);
        assert.equal(hasRef(repoDir, baseRef), true, `${label}：锁冲突期间必须保留 baseRef`);
        if (scenario === 'branch_lock') {
          assert.equal(hasRef(repoDir, branchRef), true, `${label}：分支锁冲突期间必须保留任务分支`);
        }
        const pending = store.listPendingWorktreeCleanups();
        assert.equal(pending.some(p => p.kind === 'worker_worktree' && p.attempts >= 1 && Boolean(p.lastError)), true, `${label}：必须持久化失败记录`);
        assert.equal(pending.some(p => p.kind === 'session_dir'), true, `${label}：仍有未完成工作树清理时必须保留 session_dir 记录`);

        // 解锁并模拟重启执行 recoverInterruptedTasks() 续做清净。
        rmSync(lockFile, { force: true });
        const restartedOrchestrator = new OrchestratorEngine({
          store, registry, checkpoints, snapshots, gate, home, publish: publishStack,
          sessionActive: () => false,
          acquireWorkspaceLock: async () => () => {},
        });
        restartedOrchestrator.setCheckpointCleaner((sid, rp, opts) => checkpoints.cleanupSessionRepo(sid, rp, opts));
        await restartedOrchestrator.recoverInterruptedTasks();
        assert.equal(hasRef(repoDir, readyRef), false, `${label}：续做后 readyRef 清理完毕`);
        assert.equal(hasRef(repoDir, baseRef), false, `${label}：续做后 baseRef 清理完毕`);
        assert.equal(hasRef(repoDir, branchRef), false, `${label}：续做后分支清理完毕`);
        assert.equal(store.listPendingWorktreeCleanups().length, 0, `${label}：续做后队列完全清空`);
        continue;
      }

      // normal
      await router.forget([sess.id], removeFn);
      assert.equal(store.get('SELECT id FROM sessions WHERE id=?', sess.id), undefined, `${label}：会话已删除`);
      assert.equal(existsSync(worker.worktreePath), false, `${label}：Worker 目录已删除`);
      assert.equal(existsSync(rev.worktreePath), false, `${label}：复验目录已删除`);
      assert.equal(hasRef(repoDir, readyRef), false, `${label}：readyRef 已删除`);
      assert.equal(hasRef(repoDir, baseRef), false, `${label}：baseRef 已删除`);
      assert.equal(hasRef(repoDir, branchRef), false, `${label}：分支已删除`);
      if (scope === 'session') {
        assert.equal(store.get('SELECT worktree_path FROM execution_runs WHERE id=?', runId).worktree_path, null, `${label}：复验路径已清空`);
      }
      assert.equal(store.listPendingWorktreeCleanups().length, 0, `${label}：队列为空`);
    }
  }
});

test('R02：两个不同项目均使用形似自动键的旧显式键时直接确认不误拒，缺快照冲突卡仍拦截', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'R02RepoA', kind: 'coding', rootPath: makeTempDir() });
  const wsB = store.createWorkspace({ name: 'R02RepoB', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  const stripSource = (id) => {
    const row = store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', id);
    const parsed = JSON.parse(row.payload_json);
    delete parsed._idempotencyKeySource;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify(parsed), id);
  };

  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
    removeTempDir(wsB.rootPath);
  });

  // 1) A 待确认旧显式键，B 直接启动旧显式键（两者均剥离 _idempotencyKeySource）-> 直接确认 A 成功且独立。
  {
    const title = 'R02 双旧显式键同名任务';
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const cardA = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'r02-a' },
      { workspaceId: wsA.id, title, description: title, idempotencyKey: 'proj:build:req:0123456789abcdef01234567' },
    );
    stripSource(cardA.draft.id);

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
    const startedB = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'r02-b' },
      { workspaceId: wsB.id, title, description: title, idempotencyKey: 'proj:build:req:fedcba9876543210fedcba98' },
    );
    assert.equal(startedB.status, 'started');
    stripSource(startedB.draft.id);

    await reopen();
    const confirmedA = svc.confirmDraft(cardA.draft.id, { expectedRevision: cardA.draft.revision, workspaceId: wsA.id });
    assert.ok(confirmedA.taskId, '两个不同项目的合法旧显式键不得互相阻断直接确认');
    assert.notEqual(confirmedA.taskId, startedB.taskId);
  }

  // 2) 反例：B 指纹损坏/缺失快照 -> 判定 ambiguous，直接确认 A 必须仍返回 40901。
  {
    const title = 'R02 缺快照冲突卡';
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const cardA = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'r02-amb-a' },
      { workspaceId: wsA.id, title, description: title, idempotencyKey: 'proj:build2:req:0123456789abcdef01234567' },
    );
    stripSource(cardA.draft.id);

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
    const startedB = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'r02-amb-b' },
      { workspaceId: wsB.id, title, description: title, idempotencyKey: 'proj:build2:req:fedcba9876543210fedcba98' },
    );
    assert.equal(startedB.status, 'started');
    stripSource(startedB.draft.id);
    store.run("UPDATE assistant_action_drafts SET request_fingerprint='v1:broken' WHERE id=?", startedB.draft.id);

    await reopen();
    assert.throws(
      () => svc.confirmDraft(cardA.draft.id, { expectedRevision: cardA.draft.revision, workspaceId: wsA.id }),
      err => err?.code === 40901,
      '存在模糊来源的同语义已确认记录时必须继续拦截',
    );
  }
});

test('Q02 补充：git worktree add 成功但写入单树标记失败时，完整回滚目录、登记、分支与基线引用', async t => {
  const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');

  const home = canonicalDirectory(makeTempDir());
  const repoDir = canonicalDirectory(makeTempDir());
  const binDir = canonicalDirectory(makeTempDir());
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const realGit = resolveCliExecutable('git');
  assert.ok(realGit, '测试环境必须存在 git 可执行文件');
  t.after(() => {
    removeTempDir(home);
    removeTempDir(repoDir);
    removeTempDir(binDir);
  });

  const taskId = 'q02mark1-fail';
  const targetPath = join(home, 'worktrees', 'sess-q02m', taskId);
  const branch = `creaone/wt/${taskId.slice(0, 8)}`;
  const baseRef = `refs/creaone/worktree-bases/sess-q02m/${taskId}`;
  const flagFile = join(binDir, 'injected-marker-fail');
  const wrapperSource = `'use strict';
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { isAbsolute, join, resolve } = require('node:path');
const realGit = ${JSON.stringify(realGit)};
const targetPath = ${JSON.stringify(targetPath)};
const flagFile = ${JSON.stringify(flagFile)};
const args = process.argv.slice(2);
const matchIndex = args.findIndex((arg, idx) => arg === 'worktree' && args[idx + 1] === 'add' && args[idx + 2] === '--');
if (matchIndex !== -1 && !existsSync(flagFile)) {
  const res = spawnSync(realGit, args, { stdio: 'inherit' });
  const gitFile = join(targetPath, '.git');
  if (res.status === 0 && existsSync(gitFile)) {
    const match = /^gitdir:\\s*(.+)$/mu.exec(readFileSync(gitFile, 'utf8'));
    if (match) {
      const rawAdminDir = match[1].trim();
      const adminDir = isAbsolute(rawAdminDir) ? rawAdminDir : resolve(targetPath, rawAdminDir);
      mkdirSync(join(adminDir, 'creaone-worktree-id'), { recursive: true });
      writeFileSync(flagFile, 'injected:marker-dir', 'utf8');
    }
  }
  process.exit(res.status ?? 1);
}
const res = spawnSync(realGit, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);
`;
  writeNodeCli(binDir, 'git', wrapperSource);

  const script = `
    import assert from 'node:assert/strict';
    import { GitWorktrees } from './src/storage/git-worktrees.ts';
    const wt = new GitWorktrees(${JSON.stringify(home)});
    let err;
    try {
      await wt.createWorktree(${JSON.stringify(repoDir)}, 'sess-q02m', ${JSON.stringify(taskId)}, ${JSON.stringify(home)});
    } catch (e) {
      err = e;
    }
    assert.ok(err, '写标记失败时 createWorktree 必须抛错');
    process.stdout.write(JSON.stringify({ code: err?.code ?? null, message: String(err?.message ?? err) }));
  `;
  const { fileURLToPath } = await import('node:url');
  const repoCwd = fileURLToPath(new URL('..', import.meta.url));
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoCwd,
    env: withPrependedPath(process.env, binDir),
    encoding: 'utf8',
  });
  const errInfo = JSON.parse(stdout);

  assert.equal(existsSync(flagFile), true, `必须命中 worktree add 成功后注入标记目录故障点（实际错误：${errInfo.message}）`);
  assert.equal(readFileSync(flagFile, 'utf8'), 'injected:marker-dir', '必须真实完成标记目录故障注入');
  assert.ok(['EISDIR', 'EPERM', 'EACCES'].includes(errInfo.code), `应为写身份标记遇到同名目录触发的真实失败，实际：${JSON.stringify(errInfo)}`);
  assert.equal(existsSync(targetPath), false, '刚建目录必须干净回滚移除');
  assert.equal(hasRegisteredWorktree(repoDir, targetPath), false, 'Git 工作树登记必须回滚移除');
  assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', branch], { encoding: 'utf8' }).trim(), '', '本次创建分支必须回滚');
  assert.throws(() => execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { stdio: 'ignore' }), '本次创建 baseRef 必须回滚');
});

test('Q03 补充：改名 A 重启对账、主表与独立证据表双写失败拒改 40901、重启后真实用量迟到按轮次去重归回领取日', async t => {
  // 1) 改名 A + 解除故障后立即 close() 再重启 -> A 豁免、B 执行恰好一次、独立证据清空。
  {
    const home = makeTempDir();
    let store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let bStarts = 0;
    let svc;
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('Q03R-A')) {
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId: 'q03r-pre' });
          return {
            status: 'failed', matched: false, anomaly: false,
            error: '未找到可执行程序', summary: '启动前失败',
            evidence: { sessionId: watch.originTopicId, turnId: 'q03r-pre' },
            usageTrackedByRuntime: true, noModelExecution: true, prestartFailed: true,
          };
        }
        bStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'b-ok',
          evidence: { sessionId: watch.originTopicId, turnId: 'q03r-b' },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: 'Q03R-A', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'q03r-a',
    }).watch;
    const onceDue = new Date(nowMs).toISOString();
    const wB = svc.createWatch({
      kind: 'periodic', title: 'Q03R-B', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: onceDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: 'q03r-b',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', onceDue, wB.id);
    store.run(`
      CREATE TRIGGER fail_q03r_eval BEFORE UPDATE OF phase ON assistant_watch_occurrences
      WHEN OLD.phase = 'claimed' AND NEW.phase = 'evaluated' AND OLD.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'q03r_eval_blocked');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /q03r_eval_blocked/);
    svc.updateWatch(wA.id, { title: 'Q03R-A-renamed' });
    assert.equal(store.all('SELECT * FROM assistant_watch_recovery_evidence WHERE watch_id=?', wA.id).length, 1);

    // 2) 主表 + 独立恢复证据表同时写失败 -> updateWatch / deleteWatch 必须明确抛 40901 拒绝丢证据。
    store.run(`
      CREATE TRIGGER fail_q03r_ev_upd BEFORE UPDATE ON assistant_watch_recovery_evidence
      BEGIN
        SELECT RAISE(ABORT, 'q03r_ev_blocked');
      END;
    `);
    assert.throws(() => svc.updateWatch(wA.id, { title: 'Q03R-A-dual-fail' }), err => err?.code === 40901);
    assert.throws(() => svc.deleteWatch(wA.id), err => err?.code === 40901);

    // 解除全部写故障后立即关闭并重启。
    store.run('DROP TRIGGER fail_q03r_ev_upd');
    store.run('DROP TRIGGER fail_q03r_eval');
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    await svc.tickWatches();
    assert.equal(store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?', wA.id).usage_state, 'waived');
    assert.equal(bStarts, 1, '改名 A 并重启对账后 B 必须恰好执行一次');
    assert.equal(store.all('SELECT * FROM assistant_watch_recovery_evidence WHERE watch_id=?', wA.id).length, 0);
  }

  // 3) 跨午夜阻写 runtime_turn_id 后删除 A 并重启，再投递真实迟到用量 -> 按轮次去重且归回 2026-12-28，次日 B 执行一次。
  {
    const home = makeTempDir();
    let store = new Store(home);
    let nowMs = Date.parse('2026-12-28T23:59:59.000Z');
    let bStarts = 0;
    let svc;
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('Q03L-A')) {
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId: 'q03l-late-turn' });
          nowMs = Date.parse('2026-12-29T00:00:01.000Z');
          return {
            status: 'normal', matched: false, anomaly: false, summary: 'done-late',
            evidence: { sessionId: watch.originTopicId, turnId: 'q03l-late-turn' },
            usageTrackedByRuntime: true,
          };
        }
        bStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'b-done',
          evidence: { sessionId: watch.originTopicId, turnId: 'q03l-b' },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ timezone: 'UTC', proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: 'Q03L-A', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'q03l-a',
    }).watch;
    const bDue = '2026-12-29T00:00:00.000Z';
    const wB = svc.createWatch({
      kind: 'periodic', title: 'Q03L-B', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: bDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: 'q03l-b',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', bDue, wB.id);
    store.run(`
      CREATE TRIGGER fail_q03l_bind BEFORE UPDATE OF runtime_turn_id ON assistant_watch_occurrences
      WHEN OLD.runtime_turn_id IS NULL AND NEW.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'q03l_bind_blocked');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /q03l_bind_blocked/);
    svc.deleteWatch(wA.id);
    store.run('DROP TRIGGER fail_q03l_bind');
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    await svc.tickWatches();
    // 重启后模拟适配器真实用量迟到（经 observeTaskUsage 入口），重复投递两次验证按轮次去重且归回领取日 2026-12-28。
    const latePayload = { calls: 1, inputTokens: 88, outputTokens: 22, durationMs: 180 };
    const ev1 = svc.observeTaskUsage({ sessionId: topic.sessionId, turnId: 'q03l-late-turn', usage: latePayload });
    const ev2 = svc.observeTaskUsage({ sessionId: topic.sessionId, turnId: 'q03l-late-turn', usage: latePayload });
    assert.equal(ev1.recorded, true, '重启后迟到真实用量必须被记录');
    assert.equal(ev2.recorded, true, '重复投递按轮次去重幂等处理');
    const rows = store.all('SELECT usage_day FROM assistant_usage_turns WHERE turn_id=?', 'q03l-late-turn');
    assert.equal(rows.length, 1, '重启后迟到用量必须按真实轮次去重');
    assert.equal(rows[0].usage_day, '2026-12-28', '重启后迟到用量必须归回领取日 2026-12-28');
    assert.equal(store.all("SELECT * FROM assistant_usage_turns WHERE turn_id LIKE 'watch:%'").length, 0, '严禁生成 0-token watch: 假账');
    assert.equal(bStarts, 1, '次日 B 必须正常执行一次');
  }
});

test('S01：检查点恢复清理区分仓库离线、替换仓库保护与原仓库回归续做', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, renameSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { detectGitRepo, ensureRepoIdentity, GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');

  const home = canonicalDirectory(makeTempDir());
  const parent = canonicalDirectory(makeTempDir());
  const repoDir = join(parent, 'repo');
  const backupDir = join(parent, 'repo-offline');
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const initSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const origRepoId = ensureRepoIdentity(join(repoDir, '.git'));
  assert.ok(origRepoId);

  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'S01Repo', kind: 'coding', rootPath: repoDir });
  const sess = store.createSession({ workspaceId: ws.id, title: 'S01-session', harnessId: 'creaone-native', permissionMode: 'standard' });

  const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {}, forget: () => {} };
  const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
    select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
  });
  const registry = new HarnessRegistry([nativeAdapter], () => ({}));
  const snapshots = new Snapshots(store, home);
  const checkpoints = new GitCheckpoints(store, home);
  const gate = new PermissionGate(store, () => {});
  const orchestrator = new OrchestratorEngine({
    store, registry, checkpoints, snapshots, gate, home, publish: () => {},
    sessionActive: () => false,
    acquireWorkspaceLock: async () => () => {},
  });
  const router = new SessionRouter({
    store, writer, native: nativeAdapter, registry, checkpoints, snapshots, gate, orchestrator, publish: () => {},
  });
  t.after(async () => {
    await router.close();
    await writer.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(parent);
  });

  // 1) 真实生成 before/after 检查点引用。
  const repo = detectGitRepo(repoDir);
  assert.ok(repo);
  const before = await checkpoints.captureBefore(sess.id, 'savedturn', 'creaone-native', repo);
  writeFileSync(join(repoDir, 'a.txt'), 'after\n', 'utf8');
  await checkpoints.captureAfter(before, repo);
  const listCheckpointRefs = (dir) => execFileSync(
    'git', ['-C', dir, 'for-each-ref', '--format=%(refname)', `refs/creaone/checkpoints/${sess.id}/`],
    { encoding: 'utf8' },
  ).trim().split(/\r?\n/u).filter(Boolean);
  const beforeRefs = listCheckpointRefs(repoDir);
  assert.equal(beforeRefs.length, 2, '应生成 before/after 两条检查点引用');

  // 2) 通过 SessionRouter.forget 提交删除，但模拟首次物理清理前进程中断。
  const origDrain = orchestrator.drainPendingWorktreeCleanups.bind(orchestrator);
  orchestrator.drainPendingWorktreeCleanups = async () => ({ completed: 0, failed: 0 });
  await router.forget([sess.id], () => store.deleteSession(sess.id));
  orchestrator.drainPendingWorktreeCleanups = origDrain;
  assert.equal(store.get('SELECT id FROM sessions WHERE id=?', sess.id), undefined);
  const queued = store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].expectedRepoId, origRepoId, '入队时必须固化原仓库私有身份标记');

  // 3) 仓库离线场景：移走原仓库后连续恢复两次，清理记录必须保留且尝试次数递增。
  renameSync(repoDir, backupDir);
  const buildRestarted = () => {
    const restarted = new OrchestratorEngine({
      store, registry, checkpoints, snapshots, gate, home, publish: () => {},
      sessionActive: () => false,
      acquireWorkspaceLock: async () => () => {},
    });
    restarted.setCheckpointCleaner((sid, rp, opts) => checkpoints.cleanupSessionRepo(sid, rp, opts));
    return restarted;
  };
  await buildRestarted().recoverInterruptedTasks();
  await buildRestarted().recoverInterruptedTasks();
  const afterOffline = store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
  assert.equal(afterOffline.length, 1, '仓库离线时严禁误删 checkpoints 清理记录');
  assert.equal(afterOffline[0].attempts, 2, '连续两次恢复均应保留并累加尝试次数');
  assert.ok(afterOffline[0].lastError);

  // 4) 替换仓库保护：在原路径放置带不同 creaone-repo-id 且含同名检查点探针引用的克隆/独立仓库。
  execFileSync('git', ['clone', backupDir, repoDir]);
  const replacedRepoId = ensureRepoIdentity(join(repoDir, '.git'));
  assert.notEqual(replacedRepoId, origRepoId);
  const probeRef = `refs/creaone/checkpoints/${sess.id}/savedturn/before`;
  execFileSync('git', ['-C', repoDir, 'update-ref', probeRef, initSha]);
  await buildRestarted().recoverInterruptedTasks();
  assert.deepEqual(listCheckpointRefs(repoDir), [probeRef], '原路径被替换仓库占用时严禁改动替换仓库检查点引用');
  const afterReplaced = store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
  assert.equal(afterReplaced.length, 1, '身份不匹配时必须继续保留清理记录');

  // 5) 原仓库回归：移回原仓库并执行恢复，原仓库检查点引用彻底清理完毕且队列归零。
  removeTempDir(repoDir);
  renameSync(backupDir, repoDir);
  assert.equal(existsSync(repoDir), true);
  await buildRestarted().recoverInterruptedTasks();
  assert.deepEqual(listCheckpointRefs(repoDir), [], '原仓库回归后检查点引用必须清理干净');
  assert.equal(store.listPendingWorktreeCleanups().length, 0, '全部恢复完成后清理队列必须清空');
});

test('S02：原仓库离线或身份未知时删会话保留检查点清理边界，严禁误标完成或误绑替换仓库', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, renameSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { detectGitRepo, ensureRepoIdentity, GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');

  const initRepo = (dir) => {
    execFileSync('git', ['init', '-b', 'main', dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
    writeFileSync(join(dir, 'a.txt'), 'init\n', 'utf8');
    execFileSync('git', ['-C', dir, 'add', '.']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'init']);
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  };
  const listCheckpointRefs = (dir, sessionId) => execFileSync(
    'git', ['-C', dir, 'for-each-ref', '--format=%(refname)', `refs/creaone/checkpoints/${sessionId}/`],
    { encoding: 'utf8' },
  ).trim().split(/\r?\n/u).filter(Boolean);

  const setup = async (tag) => {
    const home = canonicalDirectory(makeTempDir());
    const parent = canonicalDirectory(makeTempDir());
    const repoDir = join(parent, `${tag}-repo`);
    const backupDir = join(parent, `${tag}-offline`);
    const initSha = initRepo(repoDir);
    const origRepoId = ensureRepoIdentity(join(repoDir, '.git'));
    assert.ok(origRepoId);

    const store = new Store(home);
    const writer = new DatabaseWriter(home);
    const ws = store.createWorkspace({ name: `S02-${tag}`, kind: 'coding', rootPath: repoDir });
    const sess = store.createSession({ workspaceId: ws.id, title: `S02-${tag}`, harnessId: 'creaone-native', permissionMode: 'standard' });
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {}, forget: () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const registry = new HarnessRegistry([nativeAdapter], () => ({}));
    const snapshots = new Snapshots(store, home);
    const checkpoints = new GitCheckpoints(store, home);
    const gate = new PermissionGate(store, () => {});
    const orchestrator = new OrchestratorEngine({
      store, registry, checkpoints, snapshots, gate, home, publish: () => {},
      sessionActive: () => false,
      acquireWorkspaceLock: async () => () => {},
    });
    const router = new SessionRouter({
      store, writer, native: nativeAdapter, registry, checkpoints, snapshots, gate, orchestrator, publish: () => {},
    });
    const buildRestarted = () => {
      const restarted = new OrchestratorEngine({
        store, registry, checkpoints, snapshots, gate, home, publish: () => {},
        sessionActive: () => false,
        acquireWorkspaceLock: async () => () => {},
      });
      restarted.setCheckpointCleaner((sid, rp, opts) => checkpoints.cleanupSessionRepo(sid, rp, opts));
      return restarted;
    };
    const cleanup = async () => {
      await router.close();
      await writer.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
      removeTempDir(parent);
    };
    const repo = detectGitRepo(repoDir);
    assert.ok(repo);
    const before = await checkpoints.captureBefore(sess.id, 'savedturn', 'creaone-native', repo);
    writeFileSync(join(repoDir, 'a.txt'), 'after\n', 'utf8');
    await checkpoints.captureAfter(before, repo);
    assert.equal(listCheckpointRefs(repoDir, sess.id).length, 2);
    return { repoDir, backupDir, initSha, origRepoId, store, sess, checkpoints, router, buildRestarted, cleanup };
  };

  // 场景 1：新检查点固化 git_checkpoints.repo_id，原仓库已离线后删会话仍能保护替换仓库并在回归后清理。
  {
    const ctx = await setup('persisted-id');
    t.after(ctx.cleanup);
    const saved = ctx.store.checkpointRecords(ctx.sess.id);
    assert.equal(saved[0].repoId, ctx.origRepoId, '创建检查点时必须持久化原仓库私有身份标记');

    renameSync(ctx.repoDir, ctx.backupDir);
    await ctx.router.forget([ctx.sess.id], () => ctx.store.deleteSession(ctx.sess.id));
    const queued = ctx.store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].expectedRepoId, ctx.origRepoId, '原仓库离线后删会话仍须从检查点记录读取精确 expectedRepoId');

    execFileSync('git', ['clone', ctx.backupDir, ctx.repoDir]);
    const replacedRepoId = ensureRepoIdentity(join(ctx.repoDir, '.git'));
    assert.notEqual(replacedRepoId, ctx.origRepoId);
    const probeRef = `refs/creaone/checkpoints/${ctx.sess.id}/savedturn/before`;
    execFileSync('git', ['-C', ctx.repoDir, 'update-ref', probeRef, ctx.initSha]);
    await ctx.buildRestarted().recoverInterruptedTasks();
    assert.deepEqual(listCheckpointRefs(ctx.repoDir, ctx.sess.id), [probeRef], '替换仓库中的同名检查点引用必须受到保护');
    assert.equal(ctx.store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints').length, 1);

    removeTempDir(ctx.repoDir);
    renameSync(ctx.backupDir, ctx.repoDir);
    assert.equal(existsSync(ctx.repoDir), true);
    await ctx.buildRestarted().recoverInterruptedTasks();
    assert.deepEqual(listCheckpointRefs(ctx.repoDir, ctx.sess.id), []);
    assert.equal(ctx.store.listPendingWorktreeCleanups().length, 0);
  }

  // 场景 2：存量旧检查点（repo_id 为 NULL）在原仓库离线后删会话，恢复时遇到无引用的替换仓库严禁误标完成。
  {
    const ctx = await setup('legacy-offline');
    t.after(ctx.cleanup);
    ctx.store.run('UPDATE git_checkpoints SET repo_id=NULL WHERE session_id=?', ctx.sess.id);

    renameSync(ctx.repoDir, ctx.backupDir);
    await ctx.router.forget([ctx.sess.id], () => ctx.store.deleteSession(ctx.sess.id));
    const queued = ctx.store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].expectedRepoId, null, '存量旧检查点在原仓库离线时 expectedRepoId 应保持为 null');

    initRepo(ctx.repoDir);
    ensureRepoIdentity(join(ctx.repoDir, '.git'));
    assert.deepEqual(listCheckpointRefs(ctx.repoDir, ctx.sess.id), []);
    const attemptsBefore = queued[0].attempts;
    await ctx.buildRestarted().recoverInterruptedTasks();
    const afterReplaced = ctx.store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
    assert.equal(afterReplaced.length, 1, '身份未知且无匹配引用时严禁误标完成并删除队列记录');
    assert.equal(afterReplaced[0].attempts, attemptsBefore + 1, '恢复尝试失败必须递增 attempts');

    removeTempDir(ctx.repoDir);
    renameSync(ctx.backupDir, ctx.repoDir);
    await ctx.buildRestarted().recoverInterruptedTasks();
    assert.deepEqual(listCheckpointRefs(ctx.repoDir, ctx.sess.id), []);
    assert.equal(ctx.store.listPendingWorktreeCleanups().length, 0);
  }

  // 场景 3：存量旧检查点（repo_id 为 NULL）在删会话前原路径已被替换仓库占位，绝不误绑替换仓库身份提前销账。
  {
    const ctx = await setup('legacy-replaced-before-forget');
    t.after(ctx.cleanup);
    ctx.store.run('UPDATE git_checkpoints SET repo_id=NULL WHERE session_id=?', ctx.sess.id);

    renameSync(ctx.repoDir, ctx.backupDir);
    initRepo(ctx.repoDir);
    ensureRepoIdentity(join(ctx.repoDir, '.git'));

    await ctx.router.forget([ctx.sess.id], () => ctx.store.deleteSession(ctx.sess.id));
    const queued = ctx.store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
    assert.equal(queued.length, 1, '原路径被替换仓库占位时严禁提前销账');
    assert.equal(queued[0].expectedRepoId, null, '未命中该会话检查点引用时绝不能把替换仓库身份误绑为 expectedRepoId');

    removeTempDir(ctx.repoDir);
    renameSync(ctx.backupDir, ctx.repoDir);
    await ctx.buildRestarted().recoverInterruptedTasks();
    assert.deepEqual(listCheckpointRefs(ctx.repoDir, ctx.sess.id), []);
    assert.equal(ctx.store.listPendingWorktreeCleanups().length, 0);
  }
});
