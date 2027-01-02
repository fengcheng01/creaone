import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { AgentLoop } from '../src/runtime/agent-loop.ts';
import { resolveDefaultMaxOutputTokens } from '../src/runtime/models.ts';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { createValidationGrants, validationGrantCommand } from '../src/runtime/validation-grant.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { ApiError } from '../src/shared/errors.ts';
import { Store } from '../src/storage/db.ts';
import { fileConflictConfirmation } from '../src/storage/file-conflict-preview.ts';
import { detectGitRepo } from '../src/storage/git-checkpoints.ts';
import { GitWorktrees } from '../src/storage/git-worktrees.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { WorkspaceWriteLock } from '../src/runtime/workspace-write-lock.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

const usage = { inputTokens: { total: 10 }, outputTokens: { total: 5 } };
const toolCallResponse = (toolCallId, content) => ({ stream: simulateReadableStream({ chunks: [
  { type: 'tool-call', toolCallId, toolName: 'write_file', input: JSON.stringify({ path: 'note.txt', content }) },
  { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
] }) });
const shellCallResponse = (toolCallId, command) => ({ stream: simulateReadableStream({ chunks: [
  { type: 'tool-call', toolCallId, toolName: 'run_shell', input: JSON.stringify({ command }) },
  { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
] }) });
const textResponse = id => ({ stream: simulateReadableStream({ chunks: [
  { type: 'text-start', id }, { type: 'text-delta', id, delta: '已完成' }, { type: 'text-end', id },
  { type: 'finish', finishReason: { unified: 'stop' }, usage },
] }) });

test('同一会话最多并行四个 Worker，级联中止覆盖运行中和排队任务', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-task-queue-'));
  const store = new Store(home);
  let running = 0;
  let ended = 0;
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    registry: { get: () => ({ async run({ signal, depth, mcpServers }) {
      assert.equal(depth, 1);
      assert.equal(mcpServers, undefined);
      running++;
      const stopped = Promise.withResolvers();
      signal.addEventListener('abort', stopped.resolve, { once: true });
      await stopped.promise;
      ended++;
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const otherId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const input = { workerHarness: 'creaone-native', role: '调研', taskPrompt: '查看任务' };
  assert.throws(() => engine.dispatchTask({ ...context, depth: 1 }, input), { code: 40301 });
  const tasks = Array.from({ length: 5 }, () => engine.dispatchTask(context, input));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(running, 4);
  assert.equal(engine.getTaskOutput(context, tasks[4].id).status, 'queued');
  assert.throws(() => engine.getTaskOutput({ ...context, sessionId: otherId }, tasks[0].id), { code: 40401 });
  await engine.abortSessionTasks(sessionId);
  assert.equal(ended, 4);
  assert.deepEqual(store.agentTasks(sessionId).map(task => task.status), Array(5).fill('cancelled'));
});

test('写入工具不经过审批的引擎不能承担写入型 Worker，只读派单不受影响', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-bypass-'));
  const store = new Store(home);
  let runs = 0;
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    registry: { get: () => ({ capabilities: { writesBypassApproval: true }, async run() { runs++; } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  store.saveHarnessConfig('acp-omp', { executablePath: process.execPath });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const input = { workerHarness: 'acp-omp', role: '编辑', taskPrompt: '修改文件' };
  assert.throws(() => engine.dispatchTask(context, { ...input, mode: 'workspace_write' }),
    error => error.code === 40301 && /不经过 CreaOne 审批/u.test(error.message));
  assert.deepEqual(store.agentTasks(sessionId), []);
  engine.dispatchTask(context, { ...input, mode: 'read_only' });
  for (let i = 0; i < 200 && runs === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(runs, 1);
});

test('受限预设不是沙箱的引擎不承担写入型 Worker，是否使用工作树都被拒绝，只读派单不受影响', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-no-write-worker-'));
  const store = new Store(home);
  let runs = 0;
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    registry: { get: () => ({ capabilities: { supportsWriteWorker: false }, async run() { runs++; } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  store.saveHarnessConfig('acp-omp', { executablePath: process.execPath });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const input = { workerHarness: 'acp-omp', role: '编辑', taskPrompt: '修改文件' };
  for (const useWorktree of [undefined, true, false]) {
    assert.throws(() => engine.dispatchTask(context, { ...input, mode: 'workspace_write', useWorktree }),
      error => error.code === 40301 && /暂不承担写入型 Worker.*不是沙箱/u.test(error.message));
  }
  assert.deepEqual(store.agentTasks(sessionId), []);
  engine.dispatchTask(context, { ...input, mode: 'read_only' });
  for (let i = 0; i < 200 && runs === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(runs, 1);
});

test('最后一个后台 Worker 退出时通知会话由忙转闲且只通知一次', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-worker-settled-'));
  const store = new Store(home);
  const release = Promise.withResolvers();
  const settled = [];
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    onSettled: sessionId => settled.push(sessionId),
    registry: { get: () => ({ async run() { await release.promise; } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, { workerHarness: 'creaone-native', role: '收尾', taskPrompt: '等待完成' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(settled, []);
  assert.equal(engine.hasActiveTasks(sessionId), true);
  release.resolve();
  await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
  assert.deepEqual(settled, [sessionId]);
  assert.equal(engine.hasActiveTasks(sessionId), false);
});

test('Worker 终态写库失败时停止后续调度并返回明确的恢复错误', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-worker-persistence-failure-'));
  const store = new Store(home);
  const release = Promise.withResolvers();
  const runs = [];
  const settled = [];
  const engine = new OrchestratorEngine({
    store,
    home,
    publish: () => {},
    isMasterActive: () => true,
    onSettled: sessionId => settled.push(sessionId),
    registry: { get: () => ({ async run(request) {
      const prompt = request.input.content;
      runs.push(prompt);
      if (prompt === '终态写库失败') {
        await release.promise;
        return;
      }
      await new Promise(resolve => request.signal?.addEventListener('abort', resolve, { once: true }));
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const tasks = [
    engine.dispatchTask(context, { workerHarness: 'creaone-native', role: '收尾', taskPrompt: '终态写库失败', mode: 'read_only' }),
    ...Array.from({ length: 4 }, (_, index) => engine.dispatchTask(context, {
      workerHarness: 'creaone-native',
      role: '等待',
      taskPrompt: '占位任务 ' + index,
      mode: 'read_only',
    })),
  ];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs.length, 4);
  assert.equal(store.agentTasks(sessionId).find(task => task.id === tasks[4].id).status, 'queued');

  const updateAgentTask = store.updateAgentTask.bind(store);
  store.updateAgentTask = (id, patch) => {
    if (id === tasks[0].id && patch.status === 'completed') throw new Error('injected task terminal write failure');
    return updateAgentTask(id, patch);
  };
  release.resolve();
  await assert.rejects(
    engine.waitTasks(context, { taskIds: [tasks[0].id], timeoutMs: 5_000 }),
    /Worker 终态未能写入存储.*暂停自动推进/u,
  );
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runs.length, 4, '终态写库失败后不应启动排队中的第五个 Worker');
  assert.equal(store.agentTasks(sessionId).find(task => task.id === tasks[4].id).status, 'queued');
  assert.equal(store.agentTasks(sessionId).find(task => task.id === tasks[0].id).status, 'running');
  assert.deepEqual(settled, []);
});

test('不同会话直接写入同一非 Git 工作区时串行执行，写前采集到完成始终持有锁', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-direct-write-lock-'));
  const root = join(home, 'workspace');
  mkdirSync(root);
  const workspaceRoot = realpathSync.native(root);
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: '直接写入', kind: 'coding', rootPath: workspaceRoot });
  const firstSession = store.createSession({ workspaceId: workspace.id }).id;
  const secondSession = store.createSession({ workspaceId: workspace.id }).id;
  const lock = new WorkspaceWriteLock();
  let active = 0;
  let peak = 0;
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true, withRepoLock: (_id, _repo, work) => work(),
    acquireWorkspaceLock: (sessionId, rootPath, taskId, signal) => {
      assert.equal(realpathSync.native(rootPath), workspaceRoot);
      return lock.acquireWorker(rootPath, sessionId, taskId, signal);
    },
    registry: { get: () => ({ async run() {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 25));
      active--;
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const tasks = [firstSession, secondSession].map(sessionId =>
    engine.dispatchTask({ sessionId, turnId: sessionId, masterHarness: 'codex', depth: 0 },
      { workerHarness: 'codex', role: '修改', taskPrompt: '直接写入', mode: 'workspace_write', useWorktree: false }));
  const done = await Promise.all(tasks.map(task =>
    engine.waitTasks({ sessionId: task.sessionId, turnId: task.sessionId, masterHarness: 'codex', depth: 0 },
      { taskIds: [task.id], timeoutMs: 5_000 })));
  assert.deepEqual(done.flat().map(task => task.status), ['completed', 'completed'],
    done.flat().map(task => task.errorMessage).join('；'));
  assert.equal(peak, 1);
});

test('写入阶段 Git 探测或起始快照失败会明确失败，不伪装成空改动', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-write-git-failure-'));
  const root = join(home, 'repo');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: '写入失败', kind: 'coding', rootPath: realpathSync.native(root) });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  let adapterRuns = 0;
  let probes = 0;
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    detectWorkingTreeRepo: async () => {
      probes += 1;
      if (probes === 1) throw new ApiError(50001, 'Git 仓库探测失败（操作超时）');
      rmSync(join(root, '.git'), { recursive: true, force: true });
      return realpathSync.native(root);
    },
    registry: { get: () => ({ async run() { adapterRuns += 1; } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const wait = async turnId => {
    const context = { sessionId, turnId, masterHarness: 'codex', depth: 0, captureWorkspaceDiff: true };
    const task = engine.dispatchTask(context, {
      workerHarness: 'codex', role: 'frontend', taskPrompt: '写入文件', mode: 'workspace_write', useWorktree: false,
    });
    const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
    return done;
  };

  const failedProbe = await wait('probe-failure');
  assert.equal(failedProbe.status, 'failed');
  assert.match(failedProbe.errorMessage ?? '', /Git 仓库探测失败（操作超时）/u);
  const failedSnapshot = await wait('snapshot-failure');
  assert.equal(failedSnapshot.status, 'failed');
  assert.match(failedSnapshot.errorMessage ?? '', /Git 检查点操作失败/u);
  assert.equal(adapterRuns, 0);
});

test('Worker 工具轨迹保存真实操作类型与脱敏失败摘要', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-trace-operation-'));
  const store = new Store(home);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const traces = new Map();
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    onTaskTrace(_task, trace) { traces.set(trace.id, trace); },
    registry: { get: () => ({ async run(_request, callbacks) {
      for (const [callId, command, summary] of [
        ['install', 'npm install --no-audit', 'ERR! token=secret-value'],
        ['build', 'npm run build', 'ERR! build failed'],
        ['test', 'mvn -B test', 'ERR! Tests run: 1, Failures: 1'],
        ['unknown', './custom-verifier --check', 'ERR! verifier failed'],
        ['read', '', 'ERR! cannot read file'],
      ]) {
        callbacks.emit('tool_call', {
          callId, toolName: callId === 'read' ? 'read_file' : 'run_shell',
          args: callId === 'read' ? { path: 'src/main.ts' } : { command }, riskLevel: 'L1',
        });
        callbacks.emit('tool_result', {
          callId, toolName: callId === 'read' ? 'read_file' : 'run_shell',
          ok: false, summary, durationMs: 2, output: '完整原始输出不应进入摘要',
        });
      }
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '验证', taskPrompt: '验证命令分类' });
  await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 15_000 });

  const byCall = Object.fromEntries([...traces.values()].map(trace => [trace.id.split(':').at(-1), trace]));
  assert.equal(byCall.install.operationKind, 'install');
  assert.equal(byCall.build.operationKind, 'build');
  assert.equal(byCall.test.operationKind, 'test');
  assert.equal(byCall.read.operationKind, 'other');
  assert.equal(byCall.unknown.operationKind, 'unknown');
  assert.match(byCall.install.errorSummary, /\[已隐藏\]/u);
  assert.doesNotMatch(byCall.install.errorSummary, /secret-value|完整原始输出/u);
});

test('外部编排 Worker 每次派单读取最新项目记忆，并优先于个人记忆', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-worker-memory-'));
  const store = new Store(home);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const prompts = [];
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    registry: { get: () => ({ id: 'codex', async run(request) { prompts.push(request.systemAppend); } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const workspace = store.createWorkspace({ name: '测试项目', kind: 'coding', rootPath: home });
  const session = store.createSession({ workspaceId: workspace.id });
  const memory = store.createMemory({ workspaceId: workspace.id, scope: 'project', title: '项目规则', content: '保留迁移兼容性' });
  store.createMemory({ scope: 'user', title: '个人偏好', content: '输出简洁' });
  const context = { sessionId: session.id, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const run = async () => {
    const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '审测', taskPrompt: '核对改动' });
    await engine.waitTasks(context, { taskIds: [task.id] });
  };
  await run();
  store.deleteMemory(memory.id);
  await run();
  assert.match(prompts[0], /项目规则[\s\S]*保留迁移兼容性[\s\S]*个人偏好/u);
  assert.doesNotMatch(prompts[1], /项目规则/u);
  assert.match(prompts[1], /个人偏好/u);
});

test('历史回查限定当前会话、按序分页，只返回对话与脱敏后的工具摘要', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-history-'));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const engine = new OrchestratorEngine({ store, home, isMasterActive: () => true });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const other = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  store.append(other, 'user', 'user_message', { content: '其他会话' });
  const userEventId = store.append(sessionId, 'user', 'user_message', { content: '开始验证' });
  store.append(sessionId, 'tool', 'tool_call', { callId: 'call-verify', args: { secret: 'argument' } });
  const toolEventId = store.append(sessionId, 'tool', 'tool_result', {
    callId: 'call-verify', toolName: 'run_project_action', ok: false, code: 'TEST_FAILED',
    failureReason: 'verification failed token=meta-secret',
    summary: '验证未通过 token=example-value', output: '原始输出',
  });
  store.append(sessionId, 'assistant', 'assistant_message', { content: '验证完成' });
  assert.throws(() => engine.readSessionHistory(context, { sessionId: other }), { code: 40301 });
  const first = engine.readSessionHistory(context, { query: '验证', includeToolSummaries: true, limit: 1 });
  assert.deepEqual(first.entries.map(entry => entry.seq), [1]);
  assert.equal(first.nextFromSeq, 2);
  const next = engine.readSessionHistory(context, { fromSeq: first.nextFromSeq, includeToolSummaries: true });
  assert.deepEqual(next.entries.map(entry => entry.seq), [3, 4]);
  assert.match(next.entries[0].text, /验证未通过/u);
  assert.doesNotMatch(JSON.stringify(next), /example-value|原始输出|argument|其他会话/u);
  const byEvent = engine.readSessionHistory(context, { eventId: userEventId });
  assert.deepEqual(byEvent.entries.map(entry => [entry.eventId, entry.text]), [[userEventId, '开始验证']]);
  const byTool = engine.readSessionHistory(context, { toolCallId: 'call-verify', includeToolOutput: true });
  assert.equal(byTool.entries[0].eventId, toolEventId);
  assert.equal(byTool.entries[0].toolCallId, 'call-verify');
  const output = '长文🚀'.repeat(3100);
  const duplicate = store.append(sessionId, 'tool', 'tool_result', { callId: 'call-verify', output });
  let page = engine.readSessionHistory(context, { eventId: duplicate, includeToolOutput: true }).entries[0];
  let complete = page.text;
  while (page.nextPage) {
    assert.equal(page.nextPage.eventId, duplicate);
    assert.equal(engine.readSessionHistory({ ...context, sessionId: other }, page.nextPage).entries.length, 0);
    page = engine.readSessionHistory(context, page.nextPage).entries[0];
    complete += page.text;
  }
  assert.equal(complete, output);
  assert.match(byTool.entries[0].text, /原始输出/u, '精确工具引用应能读取已保存的原结果');
  assert.match(byTool.entries[0].text, /ok=false/u);
  assert.match(byTool.entries[0].text, /code=TEST_FAILED/u);
  assert.match(byTool.entries[0].text, /failureReason=verification failed/u);
  assert.doesNotMatch(byTool.entries[0].text, /example-value|meta-secret/u, '完整结果的摘要和元数据都必须脱敏');
  assert.throws(() => engine.readSessionHistory(context, { includeToolOutput: true }), { code: 40001 });
});

test('Worktree 自动放行静态只读复合命令，完整访问自动放行非红线命令', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worker-permissions-')));
  const store = new Store(home);
  const root = join(home, 'repo');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  const context = { sessionId: session.id, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const approvals = [];
  const traces = [];
  const progress = [];
  const results = [];
  const engine = new OrchestratorEngine({
    store, home, isMasterActive: () => true,
    publish(type, event) { if (type === 'task_progress') progress.push(event.message); },
    onTaskTrace(_task, trace) { if (trace.lane === 'tool') traces.push(trace); },
    gate: { wait(request) { approvals.push(request); return false; } },
    registry: { get: () => ({ async run({ worker }, callbacks) {
      assert.ok(worker.worktreeRoot);
      callbacks.emit('tool_call', { callId: 'read', toolName: 'Read', args: {}, riskLevel: 'L1' });
      callbacks.emit('tool_call', { callId: 'read', toolName: 'Read', args: { file_path: 'src/example.ts' }, riskLevel: 'L1' });
      callbacks.emit('tool_result', { callId: 'read', toolName: 'Read', ok: true, summary: '工具执行完成', durationMs: 1, output: null });
      for (const command of ['dir /b', 'git config user.name', 'pwd && pwd', 'node -e "console.log(1)"', 'rm -rf /']) {
        results.push(await callbacks.approve({ callId: command, toolName: 'run_shell', commandOrPath: command, riskLevel: 'L3' }));
      }
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  for (const mode of ['full', 'standard']) {
    store.updateSession(session.id, { permissionMode: mode });
    const task = engine.dispatchTask(context, {
      workerHarness: 'creaone-native', role: '实现', taskPrompt: '测试', mode: 'workspace_write',
    });
    const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 15_000 });
    assert.equal(done.status, 'completed', done.errorMessage);
  }
  // 两轮依次为 full、standard：完整访问除硬拒绝外全部自动放行；标准模式仍按既有规则审批。
  assert.deepEqual(results, [true, true, true, true, false, true, false, true, false, false]);
  assert.equal(approvals.some(item => item.commandOrPath === 'dir /b'), false);
  const ordinary = approvals.filter(item => item.commandOrPath === 'git config user.name');
  assert.equal(ordinary.length, 1);
  assert.equal(ordinary[0].permissionMode, 'standard');
  assert.equal(ordinary[0].guardrail, undefined);
  assert.equal(ordinary[0].allowSession, undefined);
  assert.ok(approvals.filter(item => item !== ordinary[0]).every(item => item.guardrail === 'force_confirm'));
  const inline = approvals.filter(item => item.commandOrPath === 'node -e "console.log(1)"');
  assert.deepEqual(inline.map(item => item.permissionMode), ['standard']);
  assert.deepEqual(traces.slice(0, 3).map(trace => [trace.status, trace.payload]),
    [['running', '读取 文件'], ['running', '读取 example.ts'], ['ok', '读取 example.ts · 完成']]);
  assert.match(traces[0].id, /^[\w-]+:read$/u);
  assert.equal(traces[0].id, traces[1].id);
  assert.equal(traces[1].id, traces[2].id);
  assert.ok(progress.includes('读取 example.ts'));
  assert.ok(progress.includes('读取 example.ts · 完成'));
});

test('编排 Worker 自动放行静态只读命令链，研发命令须本次授权，动态语法和写文件重定向仍审批', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worker-safe-compound-')));
  const data = join(home, 'data');
  const store = new Store(data);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const root = join(home, 'repo');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  const context = { sessionId: session.id, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const approvals = [];
  const observed = [];
  const engine = new OrchestratorEngine({
    store, home: data, isMasterActive: () => true, publish() {},
    gate: { wait(request) { approvals.push(request); return false; } },
    registry: { get: () => ({ async run(request, callbacks) {
      const mode = request.worker.mode;
      const commands = mode === 'read_only'
        ? ['cat AGENTS.md 2>/dev/null | head -100', 'npm test && npm run lint']
        : [
          'cat AGENTS.md 2>/dev/null | head -100',
          'ls -la meeting-parent 2>/dev/null || echo "meeting-parent missing"',
          'npm test && npm run lint',
          'cat "$FILE" || echo missing',
          'ls > out.txt',
        ];
      const results = {};
      for (const command of commands) {
        results[command] = await callbacks.approve({
          callId: command, toolName: 'run_shell', commandOrPath: command, riskLevel: 'L3',
        });
      }
      observed.push({ mode, results });
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });

  for (const mode of ['workspace_write', 'read_only']) {
    const task = engine.dispatchTask(context, {
      workerHarness: 'creaone-native', role: '实现', taskPrompt: '权限链测试', mode,
    });
    const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 15_000 });
    assert.equal(done.status, 'completed', done.errorMessage);
  }

  const writable = observed.find(item => item.mode === 'workspace_write').results;
  assert.equal(writable['cat AGENTS.md 2>/dev/null | head -100'], true);
  assert.equal(writable['ls -la meeting-parent 2>/dev/null || echo "meeting-parent missing"'], true);
  assert.equal(writable['npm test && npm run lint'], false);
  assert.equal(writable['cat "$FILE" || echo missing'], false);
  assert.equal(writable['ls > out.txt'], false);

  const readOnly = observed.find(item => item.mode === 'read_only').results;
  assert.equal(readOnly['cat AGENTS.md 2>/dev/null | head -100'], true);
  assert.equal(readOnly['npm test && npm run lint'], false);
  assert.deepEqual(approvals.map(item => item.commandOrPath), [
    'npm test && npm run lint', 'ls > out.txt',
  ]);
});

test('计划中选定的 Maven 验证动作只绑定当前运行和实际 Worktree，参数变化仍重新审批', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worker-validation-')));
  const data = join(home, 'data');
  const repo = join(home, 'repo');
  const root = join(repo, 'backend');
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q']);
  const jdkHome = join(home, 'JDK 8');
  const mavenHome = join(home, 'Maven');
  for (const directory of [join(jdkHome, 'bin'), join(mavenHome, 'bin'), join(mavenHome, 'boot')]) {
    mkdirSync(directory, { recursive: true });
  }
  for (const file of [join(jdkHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'),
    join(mavenHome, 'bin', 'm2.conf'), join(mavenHome, 'boot', 'plexus-classworlds-2.6.0.jar')]) {
    writeFileSync(file, '');
  }
  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  const config = store.saveWorkspaceProjectActions(workspace.id, {
    trusted: true, jdkHome, mavenHome, modulePath: '', testClass: 'OrderServiceTest', timeoutSec: 120,
  });
  const grants = createValidationGrants(['compile'], config);
  const requests = [];
  const outcomes = [];
  const approvals = [];
  const commands = [];
  const workdirs = [];
  const engine = new OrchestratorEngine({
    store, home: data, isMasterActive: () => true, publish() {},
    gate: {
      wait(request) { approvals.push(request.commandOrPath); return false; },
      hasPendingTask() { return true; },
    },
    registry: { get: () => ({ async run(request, callbacks) {
      requests.push(request.worker.validationGrants?.map(grant => grant.actionId) ?? []);
      workdirs.push(request.cwd);
      const approved = validationGrantCommand('compile', config, request.cwd);
      commands.push(approved);
      if (request.worker.validationGrants?.length) {
        assert.equal(request.worker.validationGrants[0].command, approved);
      }
      const exact = await callbacks.approve({
        callId: 'exact', toolName: 'run_shell', commandOrPath: approved, riskLevel: 'L3',
      });
      const changed = await callbacks.approve({
        callId: 'changed', toolName: 'run_shell', commandOrPath: approved + ' -DskipTests', riskLevel: 'L3',
      });
      outcomes.push({ exact, changed });
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const context = { sessionId: session.id, turnId: 'turn', masterHarness: 'codex', depth: 0 };

  const first = engine.dispatchTask(context, {
    workerHarness: 'creaone-native', role: 'frontend', taskPrompt: '编译并测试', mode: 'workspace_write',
  });
  await engine.waitTasks(context, { taskIds: [first.id], timeoutMs: 15_000 });
  const second = engine.dispatchTask(context, {
    workerHarness: 'creaone-native', role: 'frontend', taskPrompt: '失败后重试', mode: 'workspace_write',
  }, { validationGrants: grants });
  await engine.waitTasks(context, { taskIds: [second.id], timeoutMs: 15_000 });

  assert.deepEqual(requests, [[], ['compile']]);
  assert.deepEqual(outcomes, [
    { exact: false, changed: false },
    { exact: true, changed: false },
  ], JSON.stringify({ commands, outcomes, approvals }));
  assert.deepEqual(approvals, [commands[0], commands[0] + ' -DskipTests', commands[1] + ' -DskipTests']);
  assert.match(commands[1], /JDK 8/u);
  assert.match(commands[1], /Maven/u);
  assert.match(workdirs[1], /[\\/]backend$/u);
  assert.notEqual(workdirs[1], undefined);
  assert.ok(commands[1].includes('-Dmaven.multiModuleProjectDirectory=' + workdirs[1]));
});

test('外部 Worker 的验证授权在配置 Maven 不可用时不会回退到系统 mvn', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worker-validation-broken-')));
  const data = join(home, 'data');
  const repo = join(home, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  const jdkHome = join(home, 'JDK 8');
  const mavenHome = join(home, 'Maven 缺少启动文件');
  for (const directory of [join(jdkHome, 'bin'), join(mavenHome, 'bin')]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(jdkHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'), '');
  writeFileSync(join(mavenHome, 'bin', 'm2.conf'), '');
  const store = new Store(data);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: repo });
  const session = store.createSession({ workspaceId: workspace.id });
  const config = store.saveWorkspaceProjectActions(workspace.id, {
    trusted: true, jdkHome, mavenHome, modulePath: '', testClass: 'DemoTest', timeoutSec: 120,
  });
  const grants = createValidationGrants(['compile'], config);
  const approvals = [];
  const outcomes = [];
  const prompts = [];
  const engine = new OrchestratorEngine({
    store, home: data, isMasterActive: () => true, publish() {},
    gate: {
      wait(request) { approvals.push(request.commandOrPath); return false; },
      hasPendingTask() { return true; },
    },
    registry: { get: () => ({ async run(request, callbacks) {
      prompts.push(request.systemAppend ?? '');
      outcomes.push(await callbacks.approve({
        callId: 'bare-mvn', toolName: 'run_shell',
        commandOrPath: 'mvn -B -Dstyle.color=never test-compile', riskLevel: 'L3',
      }));
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const context = { sessionId: session.id, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, {
    workerHarness: 'codex', role: 'frontend', taskPrompt: '验证', mode: 'workspace_write',
  }, { validationGrants: grants });
  await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 15_000 });
  assert.deepEqual(outcomes, [false]);
  assert.equal(approvals.length, 1);
  assert.match(prompts[0], /当前不可执行/u);
  assert.match(prompts[0], /不要改用系统 PATH 中的 mvn/u);
});

test('外部 Worker 的动态只读探查首次不弹窗，原样重试才审批，拒绝后改写也不重复申请', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-external-guidance-')));
  const data = join(home, 'data');
  const root = join(home, 'repo');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const store = new Store(data);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  const first = 'C=src; cat $C/hello.txt 2>/dev/null | head';
  const rewritten = 'D=src; cat $D/hello.txt 2>/dev/null | head';
  const approvals = [];
  const approvalTraces = [];
  let results = [];
  const engine = new OrchestratorEngine({
    store, home: data, isMasterActive: () => true, publish() {},
    onTaskTrace: (_task, trace) => { if (trace.approvalAudit) approvalTraces.push(trace.approvalAudit); },
    gate: {
      wait(request) { approvals.push(request.commandOrPath); return false; },
      hasPendingTask() { return true; },
    },
    registry: { get: () => ({ async run(_request, callbacks) {
      results = [
        await callbacks.approve({ callId: 'one', toolName: 'run_shell', commandOrPath: first, riskLevel: 'L3' }),
        await callbacks.approve({ callId: 'two', toolName: 'run_shell', commandOrPath: first, riskLevel: 'L3' }),
        await callbacks.approve({ callId: 'three', toolName: 'run_shell', commandOrPath: rewritten, riskLevel: 'L3' }),
      ];
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const context = { sessionId: session.id, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, {
    workerHarness: 'codex', role: 'frontend', taskPrompt: '动态探查', mode: 'workspace_write',
  });
  await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 15_000 });
  assert.deepEqual(results, [false, false, false]);
  assert.deepEqual(approvals, [first]);
  assert.deepEqual(approvalTraces.map(item => item.outcome), ['guided', 'manual_reject', 'auto_deny']);
  assert.equal(approvalTraces[0].reason.includes(first), false);
});

test('工作树内借 iex 写文件不再自动放行；完整访问下非红线操作在工作树内外均自动放行', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worker-guardrail-')));
  const external = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worker-guardrail-outside-')));
  const store = new Store(home);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const root = join(home, 'repo');
  const plain = join(external, 'repo');
  mkdirSync(root);
  mkdirSync(plain);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const victim = join(external, 'victim.txt');
  writeFileSync(victim, '原始');
  t.after(async () => { store.close(); rmSync(home, { recursive: true, force: true }); rmSync(external, { recursive: true, force: true }); });
  // 仅调用审批判定、不执行任何命令，返回各命令的放行结果与进入审批时的护栏。
  const scenario = async (name, workspaceRoot, permissionMode, useWorktree, commands) => {
    const workspace = store.createWorkspace({ name, kind: 'coding', rootPath: workspaceRoot });
    const session = store.createSession({ workspaceId: workspace.id });
    store.updateSession(session.id, { permissionMode });
    const approvals = [];
    const results = new Map();
    const engine = new OrchestratorEngine({
      store, home, isMasterActive: () => true, publish: () => {},
      gate: { wait(request) { approvals.push(request); return false; } },
      registry: { get: () => ({ async run(_options, callbacks) {
        for (const command of commands) {
          results.set(command, await callbacks.approve({ callId: command, toolName: 'run_shell', commandOrPath: command, riskLevel: 'L3' }));
        }
      } }) },
    });
    try {
      const context = { sessionId: session.id, turnId: 'turn', masterHarness: 'codex', depth: 0 };
      const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '实现', taskPrompt: '审批测试', mode: 'workspace_write', useWorktree });
      const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 15_000 });
      assert.equal(done.status, 'completed', done.errorMessage);
      return { results, approvals };
    } finally {
      await engine.close();
    }
  };
  const prompted = (run, commands, guardrail) => {
    for (const command of commands) {
      assert.equal(run.results.get(command), false, command);
      const asked = run.approvals.find(item => item.commandOrPath === command);
      if (guardrail) assert.equal(asked?.guardrail, 'force_confirm', command);
      else assert.ok(asked, command);
    }
  };
  const pureWrite = 'New-Item -ItemType Directory -Force lib; Set-Content lib/a.txt x';
  const link = `New-Item -ItemType SymbolicLink -Path link -Target ${victim}`;
  const viaIex = [`iex "Set-Content -Path ${victim} -Value x"`, 'iex "Set-Content s2.txt x"', 'iex "Out-File x; Get-ChildItem C:\\Windows"'];

  // 标准审批（默认）：iex 借道写文件 cmdlet、子表达式、夹带删除动词都须强制确认，创建链接项须审批；纯写文件的复合命令仍自动放行。
  const standard = await scenario('工作树', root, 'standard', undefined, [...viaIex, link,
    `Set-Content -Path s.txt -Value (Get-Content ${victim})`, 'Set-Content -Path note.txt -Value x; Remove-Item note.txt', pureWrite]);
  prompted(standard, viaIex, true);
  prompted(standard, ['Set-Content -Path s.txt -Value (Get-Content ' + victim + ')', 'Set-Content -Path note.txt -Value x; Remove-Item note.txt'], true);
  assert.equal(standard.results.get(pureWrite), true);
  prompted(standard, [link]);

  // 完整访问：硬拒绝之外全部直接放行，包含强制推送、内联代码、动态求值、管道喂给解释器和工作空间外写入。
  const protectedCommands = ['git push -f origin main', 'git reset --hard',
    'node -e "console.log(1)"', 'iex "Get-Date"', 'echo "a;b" | sh', 'Set-Content -Path "' + victim + '" -Value x'];
  const worktreeFull = await scenario('工作树完整访问', root, 'full', undefined,
    [...protectedCommands, 'git status && git log', 'git config user.name']);
  for (const command of protectedCommands) assert.equal(worktreeFull.results.get(command), true, command);
  assert.deepEqual(worktreeFull.approvals, []);
  assert.equal(worktreeFull.results.get('git status && git log'), true);
  assert.equal(worktreeFull.results.get('git config user.name'), true);
  // 不使用工作树时完整访问的放行语义保持一致。
  const plainCommands = ['git push -f origin main', 'node -e "console.log(1)"', 'iex "Get-Date"', 'python -c pass'];
  const plainFull = await scenario('主工作区完整访问', plain, 'full', false, [...plainCommands, 'git status']);
  for (const command of plainCommands) assert.equal(plainFull.results.get(command), true, command);
  assert.deepEqual(plainFull.approvals, []);
  assert.equal(plainFull.results.get('git status'), true);
});

test('原工作区丢失时丢弃与异常恢复清理工作树并重置任务记录', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-task-recovery-')));
  const store = new Store(home);
  const engine = new OrchestratorEngine({ store, home, publish: () => {} });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const root = join(home, 'repo');
  const common = join(home, 'git-data');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q', '--separate-git-dir', common]);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const trees = new GitWorktrees(home);
  const tasks = [];
  for (const [id, status] of [['discarded1', 'completed'], ['recovery1', 'running']]) {
    store.createAgentTask({ id, sessionId, parentTurnId: 'turn', masterHarness: 'codex',
      workerHarness: 'codex', role: '测试', taskPrompt: '测试', mode: 'workspace_write', modelId: '' });
    const tree = await trees.createWorktree(detectGitRepo(root), sessionId, id);
    store.updateAgentTask(id, { ...tree, status });
    tasks.push(tree);
  }
  renameSync(root, join(home, 'removed'));
  const discarded = await engine.discardTask(sessionId, 'discarded1');
  assert.equal(discarded.task.worktreePath, null);
  assert.deepEqual(await engine.discardTask(sessionId, 'discarded1'), discarded);
  await engine.recoverInterruptedTasks();
  for (const [id, status] of [['discarded1', 'discarded'], ['recovery1', 'cancelled']]) {
    const { worktreePath, worktreeBranch, baseTree, status: actual } = store.agentTask(id);
    assert.deepEqual({ worktreePath, worktreeBranch, baseTree, status: actual },
      { worktreePath: null, worktreeBranch: null, baseTree: null, status });
  }
  assert.equal(tasks.some(tree => existsSync(tree.worktreePath)), false);
  assert.equal(execFileSync('git', ['--git-dir', common, 'branch', '--list', 'creaone/wt/*'], { encoding: 'utf8' }).trim(), '');
});

test('内置 Master 和 Worker 用真实模型工具链完成隔离写入，Worker 无派单工具', { timeout: 60000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-native-worker-'));
  const root = join(home, 'repo');
  const islandBridgePath = join(home, 'island.json');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  writeFileSync(join(root, 'note.txt'), '基线');
  const fake = await startFakeModel({ respond({ task, toolCount, write, body }) {
    if (task === '隔离修改') {
      if (!toolCount) writeToolCalls(write, ['write_file', { path: 'note.txt', content: '内置 Worker 改动' }]);
      else write({ content: '工作树修改已完成' }, 'stop');
    } else if (!toolCount) {
      // 普通聊天的写入派单必须声明 fileScope：这里只允许改动 note.txt。
      writeToolCalls(write, ['orchestrator_dispatch_task', {
        workerHarness: 'creaone-native', role: '编辑', taskPrompt: '隔离修改', mode: 'workspace_write', fileScope: ['note.txt'],
      }]);
    } else if (toolCount === 1) {
      const output = JSON.parse(body.messages.find(message => message.role === 'tool').content).output;
      if (output) writeToolCalls(write, ['orchestrator_wait_tasks', { taskIds: [output.id], timeoutMs: 30000 }]);
      else write({ content: '派单失败' }, 'stop');
    } else write({ content: '主轮次已完成' }, 'stop');
    return true;
  } });
  let runtime;
  t.after(async () => { await runtime?.close(); await fake.close(); rmSync(home, { recursive: true, force: true }); });
  runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data'), islandBridgePath });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, { method, headers, body: JSON.stringify(body) })).json();
  const provider = await api('/models', 'POST', {
    name: '离线模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret', models: ['primary'], isDefault: true,
  });
  assert.equal(provider.code, 0);
  const { data: workspace } = await api('/workspaces', 'POST', { name: '代码', kind: 'coding', rootPath: root });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: workspace.id, title: '隔离测试' });
  const path = '/sessions/' + session.id;
  const events = stream(await fetch(baseUrl + path + '/stream', { headers, signal: AbortSignal.timeout(50000) }));
  const accepted = await api(path + '/messages', 'POST', { content: '发起委派' });
  assert.equal(accepted.code, 0);
  const observed = [];
  for await (const event of events) {
    observed.push(event.type);
    if (event.type === 'turn_error') assert.fail(JSON.stringify(event.data));
    if (event.type === 'turn_completed') break;
  }
  assert.ok(observed.includes('worktree_ready') && observed.includes('task_completed'));
  assert.ok(!observed.includes('approval_required'));
  const { data: tasks } = await api(path + '/tasks');
  assert.equal(tasks[0].status, 'completed', tasks[0].errorMessage);
  const islandState = readFileSync(islandBridgePath, 'utf8');
  assert.deepEqual(JSON.parse(islandState).agents.map(({ id, provider, phase, cwd }) => [id, provider, phase, cwd]), [
    ['turn-' + accepted.data.turnId, 'creaone', 'completed', realpathSync.native(root)],
    [tasks[0].id, 'creaone', 'completed', tasks[0].worktreePath],
  ]);
  assert.doesNotMatch(islandState, /smoke-secret|内置 Worker 改动|发起委派|工作树修改已完成/u);
  assert.equal(tasks[0].files[0].filePath, 'note.txt');
  assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), '基线');
  assert.equal(readFileSync(join(tasks[0].worktreePath, 'note.txt'), 'utf8'), '内置 Worker 改动');
  const ownTools = fake.contexts[0].tools.map(tool => tool.function.name);
  const workerTools = fake.contexts.find(body => body.messages[0].content.includes('独立 Worker')).tools.map(tool => tool.function.name);
  assert.ok(ownTools.includes('spawn_subagent') && ownTools.includes('orchestrator_dispatch_task'));
  assert.ok(workerTools.includes('office_export_word') && workerTools.includes('write_file'));
  assert.ok(workerTools.every(name => !name.startsWith('orchestrator_') && name !== 'spawn_subagent'));
  assert.equal((await api(path + '/tasks/' + tasks[0].id + '/discard', 'POST', {})).data.task.status, 'discarded');
});

test('外部 Master 派单、等待、采纳及回滚使用真实 HTTP 契约', { timeout: 45000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-orchestrator-'));
  const root = join(home, 'repo');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  writeFileSync(join(root, 'note.txt'), '基线');
  writeFileSync(join(root, '.gitignore'), 'note.txt\n');
  execFileSync('git', ['-C', root, 'add', '-f', 'note.txt']);
  let dispatch;
  let masterFailure;
  const fake = {
    id: 'codex', name: 'Codex', capabilities: { canBeMaster: true, canInjectMcp: true },
    async probe() { return { id: 'codex', available: true }; },
    async run(request, callbacks) {
      if (request.depth === 1) {
        assert.equal(request.mcpServers, undefined);
        assert.equal(await callbacks.approve({ callId: 'normal', toolName: 'Edit', riskLevel: 'L2',
          commandOrPath: 'note.txt', writePaths: ['note.txt'] }), true);
        writeFileSync(join(request.cwd, 'note.txt'), '已修改');
        callbacks.emit('text_delta', { delta: '工作树任务已完成' });
        return;
      }
      try {
        callbacks.bind('thread');
        assert.match(request.systemAppend, /通过 creaone-orchestrator/u);
        assert.match(request.systemAppend, /dispatch_task \/ wait_tasks/u);
        assert.match(request.systemAppend, /CreaOne 宿主工具遵守当前会话审批权限/u);
        assert.match(request.systemAppend, /任务明确匹配时用 load_skill/u);
        assert.doesNotMatch(request.systemAppend, /Word\/Excel\/PDF/u,
          '普通委派任务不应注入与任务无关的办公工具清单');
        const { url, headers } = request.mcpServers['creaone-orchestrator'];
        const call = async (name, args) => {
          const response = await fetch(url, { method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
          });
          const { result, error } = await response.json();
          assert.equal(error, undefined);
          assert.equal(result.isError, undefined, JSON.stringify(result));
          return result.structuredContent.result;
        };
        const task = await call('dispatch_task', {
          workerHarness: 'codex', role: '编辑', taskPrompt: '修改文件', mode: 'workspace_write', fileScope: ['note.txt'],
        });
        const [completed] = await call('wait_tasks', { taskIds: [task.id] });
        assert.equal(completed.status, 'completed', completed.errorMessage);
        assert.equal(completed.files.length, 1);
        dispatch = completed;
      } catch (error) {
        masterFailure = error;
        throw error;
      }
    },
  };
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true });
  });
  runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data'), externalHarnesses: [fake] });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })).json();
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const { data: workspace } = await api('/workspaces', 'POST', { name: '项目', kind: 'coding', rootPath: root });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: workspace.id });
  const path = '/sessions/' + session.id;
  assert.equal((await api(path + '/messages', 'POST', { content: '委派编辑', harnessId: 'codex' })).code, 0);
  let events = [];
  for (let round = 0; round < 150; round++) {
    events = (await api(path + '/events')).data;
    if (events.some(event => ['turn_error', 'turn_completed'].includes(event.type))) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (masterFailure) throw masterFailure;
  assert.ok(dispatch, JSON.stringify(events));
  assert.deepEqual((await api(path + '/tasks')).data, [dispatch]);
  assert.equal('baseTree' in dispatch, false);
  assert.deepEqual(events.filter(event => event.type.startsWith('task_')).map(event => [event.role, event.type]),
    [['tool', 'task_dispatched'], ['tool', 'task_completed']]);
  writeFileSync(join(root, 'note.txt'), '主区冲突');
  const conflict = await api(path + '/tasks/' + dispatch.id + '/merge', 'POST', {});
  assert.equal(conflict.code, 40901);
  assert.deepEqual(conflict.data.files.map(file => file.filePath), ['note.txt']);
  const confirmation = fileConflictConfirmation(conflict.data.files);
  const { data: result } = await api(
    path + '/tasks/' + dispatch.id + '/merge', 'POST', { force: true, confirmation },
  );
  assert.deepEqual(result.mergedFiles, ['note.txt']);
  assert.equal(result.task.status, 'merged');
  assert.ok(result.checkpointId);
  assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), '已修改');
  assert.equal((await api(path + '/checkpoints/' + result.checkpointId + '/revert', 'POST', {})).code, 0);
  assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), '主区冲突');
});

test('Worker 无进展空闲看门狗超时自动中止并标记 failed', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-idle-watchdog-'));
  const store = new Store(home);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  let aborted = false;
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 120, workerTimeoutMs: 5000, workerAbortGraceMs: 100,
    registry: { get: () => ({ async run({ signal }) {
      const done = Promise.withResolvers();
      signal.addEventListener('abort', () => { aborted = true; done.resolve(); }, { once: true });
      await done.promise;
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '后端', taskPrompt: '模拟挂起', mode: 'read_only' });
  const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
  assert.equal(aborted, true);
  assert.equal(done.status, 'failed');
  assert.match(done.errorMessage ?? '', /长时间无输出或工具进展/);
});

test('等待人工审批期间暂停空闲看门狗，审批放行后任务正常完成', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-approval-watchdog-'));
  const store = new Store(home);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 120, workerTimeoutMs: 5000,
    gate: { async wait() {
      await new Promise(resolve => setTimeout(resolve, 220));
      return true;
    } },
    registry: { get: () => ({ async run(_req, callbacks) {
      const ok = await callbacks.approve({ callId: 'c1', toolName: 'apply_patch', commandOrPath: 'a.txt', writePaths: ['a.txt'], riskLevel: 'L2' });
      assert.equal(ok, true);
      callbacks.emit('text_delta', { delta: '审批后完成' });
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '编辑', taskPrompt: '审批测试', mode: 'workspace_write' });
  const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.summary, '审批后完成');
});

test('自动放行的工具调用不阻断空闲超时，总时长硬上限已取消', { timeout: 10_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-auto-approve-timeout-')));
  const store = new Store(home);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const approvals = [];
  const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); });
  let waiting = false;
  const engine = new OrchestratorEngine({
    store, home, gate, publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 400,
    registry: { get: () => ({ async run(request, callbacks) {
      assert.equal(await callbacks.approve({ callId: 'c1', toolName: 'Read', commandOrPath: 'a.txt', riskLevel: 'L1' }), true);
      waiting = true;
      await new Promise(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '审测', taskPrompt: '自动放行', mode: 'workspace_write' });
  const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 8_000 });
  assert.equal(approvals.length, 0);
  assert.equal(waiting, true);
  assert.equal(done.status, 'failed');
  assert.match(done.errorMessage, /长时间无输出或工具进展/u);
});

test('只读 Worker 读取工作空间外的文件：标准与工作空间模式交由用户逐次审批，完整访问自动放行，凭据路径一律拒绝',
  { timeout: 15_000 }, async t => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-readonly-outside-')));
    const external = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-readonly-outside-ext-')));
    const store = new Store(home);
    store.saveHarnessConfig('codex', { executablePath: process.execPath });
    // 工作空间必须放在运行时数据目录之外：数据目录本身受保护，放在里面会让所有读取都被拒绝。
    const root = join(external, 'repo');
    mkdirSync(root);
    const outside = join(external, 'notes.txt');
    writeFileSync(outside, '外部文件');
    t.after(async () => { store.close(); rmSync(home, { recursive: true, force: true }); rmSync(external, { recursive: true, force: true }); });
    const requests = {
      '空间内读取': { callId: 'c1', toolName: 'Read', commandOrPath: 'a.txt', riskLevel: 'L1' },
      '空间外读取': { callId: 'c2', toolName: 'Read', commandOrPath: outside, riskLevel: 'L1' },
      '凭据路径': { callId: 'c3', toolName: 'Read', commandOrPath: join(homedir(), '.ssh', 'id_rsa'), riskLevel: 'L1' },
      '写入文件': { callId: 'c4', toolName: 'write_file', commandOrPath: 'a.txt', writePaths: ['a.txt'], riskLevel: 'L2' },
      '空间内只读命令': { callId: 'c5', toolName: 'run_shell', commandOrPath: 'git status', riskLevel: 'L1' },
      '空间外只读命令': { callId: 'c6', toolName: 'run_shell',
        commandOrPath: (process.platform === 'win32' ? 'type "' : 'cat "') + outside + '"', riskLevel: 'L1' },
    };
    // 只调用审批判定、不执行任何操作：结果为 auto（自动放行）、prompt（进入人工审批，此处一律放行）或 deny（直接拒绝）。
    const scenario = async permissionMode => {
      const workspace = store.createWorkspace({ name: '只读' + permissionMode, kind: 'coding', rootPath: root });
      const session = store.createSession({ workspaceId: workspace.id });
      store.updateSession(session.id, { permissionMode });
      const approvals = [];
      const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); });
      const outcomes = new Map();
      let task;
      const engine = new OrchestratorEngine({
        store, home, gate, isMasterActive: () => true, publish: () => {},
        registry: { get: () => ({ async run(_options, callbacks) {
          for (const [label, tool] of Object.entries(requests)) {
            const decision = callbacks.approve(tool);
            const prompted = gate.hasPendingTask(task.id);
            if (prompted) gate.resolve(approvals.at(-1).approvalId, 'allow_once');
            outcomes.set(label, await decision ? (prompted ? 'prompt' : 'auto') : 'deny');
          }
        } }) },
      });
      try {
        const context = { sessionId: session.id, turnId: 'turn', masterHarness: 'codex', depth: 0 };
        task = engine.dispatchTask(context, { workerHarness: 'codex', role: '审测', taskPrompt: '只读越界', mode: 'read_only' });
        const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 10_000 });
        assert.equal(done.status, 'completed', done.errorMessage);
        return outcomes;
      } finally {
        await engine.close();
      }
    };
    // 文件工具读取工作空间外的文件交由用户审批；终端命令一旦越界则直接拒绝，不给审批机会。
    const matrix = {
      standard: { '空间内读取': 'auto', '空间外读取': 'prompt', '凭据路径': 'deny', '写入文件': 'deny', '空间内只读命令': 'auto', '空间外只读命令': 'deny' },
      workspace: { '空间内读取': 'auto', '空间外读取': 'prompt', '凭据路径': 'deny', '写入文件': 'deny', '空间内只读命令': 'auto', '空间外只读命令': 'deny' },
      full: { '空间内读取': 'auto', '空间外读取': 'auto', '凭据路径': 'deny', '写入文件': 'deny', '空间内只读命令': 'auto', '空间外只读命令': 'deny' },
    };
    for (const [mode, expected] of Object.entries(matrix)) {
      assert.deepEqual(await scenario(mode), new Map(Object.entries(expected)), mode);
    }
  });

test('后台 Worker 的审批挂起到用户处理，等待期间不计入空闲与总时限', { timeout: 10_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-approval-suspend-')));
  const store = new Store(home);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const approvals = [];
  // 闸门默认超时远短于等待时长：Worker 审批须按任务改为不限时，否则会被判为审批超时。
  const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); }, 50);
  const workerRequests = [];
  const engine = new OrchestratorEngine({
    store, home, gate, publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 150, workerTimeoutMs: 300,
    registry: { get: () => ({ async run(request, callbacks) {
      workerRequests.push(request.worker);
      const ok = await callbacks.approve({ callId: 'c1', toolName: 'apply_patch', commandOrPath: 'a.txt', writePaths: ['a.txt'], riskLevel: 'L2' });
      assert.equal(ok, true);
      callbacks.emit('text_delta', { delta: '审批后完成' });
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '编辑', taskPrompt: '挂起测试', mode: 'workspace_write' });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(approvals.length, 1);
  assert.equal(gate.hasPendingTask(task.id), true);
  assert.equal(store.agentTask(task.id).status, 'running');
  assert.equal(workerRequests[0].approvalTimeoutMs, 0);
  gate.resolve(approvals[0].approvalId, 'allow_once');
  const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
  assert.equal(done.status, 'completed', done.errorMessage);
  assert.equal(done.summary, '审批后完成');
});

test('并行只读 Worker 的相同人工审批共用一张卡，并各自保留审批日志', { timeout: 15_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-parallel-approval-')));
  const data = join(home, 'data');
  const root = join(home, 'repo');
  const outside = join(home, 'shared-notes.txt');
  mkdirSync(root);
  writeFileSync(outside, '并行读取');
  const store = new Store(data);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  const approvals = [];
  const approvalTraces = [];
  const gate = new PermissionGate((type, payload) => {
    if (type === 'approval_required') approvals.push(payload);
  });
  const engine = new OrchestratorEngine({
    store, home: data, gate, isMasterActive: () => true, publish: () => {},
    onTaskTrace: (_task, trace) => { if (trace.approvalAudit) approvalTraces.push(trace.approvalAudit); },
    registry: { get: () => ({ async run(_request, callbacks) {
      assert.equal(await callbacks.approve({
        callId: 'same-read', toolName: 'Read', commandOrPath: outside, riskLevel: 'L1',
      }), true);
    } }) },
  });
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const context = { sessionId: session.id, turnId: 'turn-parallel', masterHarness: 'codex', depth: 0 };
  const frontend = engine.dispatchTask(context, {
    workerHarness: 'codex', role: '前端', taskPrompt: '读取共享说明', mode: 'read_only',
  });
  const backend = engine.dispatchTask(context, {
    workerHarness: 'codex', role: '后端', taskPrompt: '读取共享说明', mode: 'read_only',
  });

  for (let round = 0; round < 200 && approvals.at(-1)?.applicants?.length !== 2; round++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(gate.listPending().length, 1);
  const grouped = gate.listPending()[0];
  assert.equal(grouped.approvalId, approvals[0].approvalId);
  assert.deepEqual(grouped.applicants.map(item => [item.taskId, item.role, item.cwd]), [
    [frontend.id, '前端', root],
    [backend.id, '后端', root],
  ]);

  gate.resolve(grouped.approvalId, 'allow_once');
  const done = await engine.waitTasks(context, { taskIds: [frontend.id, backend.id], timeoutMs: 8_000 });
  assert.deepEqual(done.map(task => task.status), ['completed', 'completed']);
  assert.deepEqual(
    approvalTraces.filter(item => item.outcome === 'manual_allow').map(item => item.workerTaskId).sort(),
    [frontend.id, backend.id].sort()
  );
});

test('审批等待暂停空闲超时计时，批准后继续使用此前剩余额度', { timeout: 10_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-approval-budget-')));
  const store = new Store(home);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const approvals = [];
  const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); });
  const engine = new OrchestratorEngine({
    store, home, gate, publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 260, workerAbortGraceMs: 0,
    registry: { get: () => ({ async run(request, callbacks) {
      await new Promise(resolve => setTimeout(resolve, 130));
      assert.equal(await callbacks.approve({
        callId: 'c1', toolName: 'apply_patch', commandOrPath: 'a.txt', writePaths: ['a.txt'], riskLevel: 'L2',
      }), true);
      await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '实现', taskPrompt: '累计预算', mode: 'workspace_write' });
  for (let round = 0; round < 100 && !approvals.length; round++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(approvals.length, 1);
  // 审批等待远长于空闲时限，暂停期间不应被中止。
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(store.agentTask(task.id).status, 'running');
  gate.resolve(approvals[0].approvalId, 'allow_once');
  const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
  assert.equal(done.status, 'failed');
  assert.match(done.errorMessage, /长时间无输出或工具进展/u);
});

test('内置 Worker 的审批直接经过闸门时同样挂起，审批结束后恢复剩余计时额度', { timeout: 10_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-native-approval-suspend-')));
  const store = new Store(home);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const approvals = [];
  const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); });
  const engine = new OrchestratorEngine({
    store, home, gate, publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 120, workerTimeoutMs: 240,
    registry: { get: () => ({ async run(request, callbacks) {
      // 模拟内置 Worker：工具审批直接走闸门并通知编排器，不经过 approve 回调。
      callbacks.approvalPending();
      assert.equal(await gate.wait({ sessionId: request.sessionId, turnId: request.turnId, taskId: request.worker.taskId,
        workspaceId: PERSONAL_WORKSPACE_ID, callId: 'c1', toolName: 'run_shell', commandOrPath: 'npm test', riskLevel: 'L3' },
      request.signal, { rejectOnTimeout: true, timeoutMs: request.worker.approvalTimeoutMs }), true);
      callbacks.approvalSettled();
      // 放行后再无任何输出：恢复剩余空闲额度后应中止该 Worker。
      await new Promise(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }));
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '实现', taskPrompt: '内置挂起', mode: 'workspace_write' });
  for (let round = 0; round < 100 && !approvals.length; round++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(approvals.length, 1);
  // 等待时长超过空闲与总时限，审批挂起期间不应被中止。
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(store.agentTask(task.id).status, 'running');
  gate.resolve(approvals[0].approvalId, 'allow_once');
  const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
  assert.equal(done.status, 'failed');
  assert.match(done.errorMessage, /长时间无输出/);
});

test('内置 Worker 的工具审批沿用任务下发的挂起策略，普通轮次保持默认审批超时', { timeout: 10_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worker-gate-policy-')));
  const data = join(home, 'data');
  const store = new Store(data);
  t.after(async () => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const root = join(home, 'repo');
  mkdirSync(root);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  const waits = [];
  let settled = 0;
  const agent = new AgentLoop(store, new Snapshots(store, data), {
    select: () => ({ id: 'policy-model', provider: { apiType: 'openai-compatible' } }),
    contextWindow: () => 128_000,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    connect: () => new MockLanguageModelV3({ doStream: [toolCallResponse('w1', '一'), textResponse('a'), toolCallResponse('w2', '二'), textResponse('b')] }),
  }, () => {}, undefined, undefined, undefined, {
    async wait(_request, _signal, options) { waits.push(options); return true; },
    hasPendingTask(taskId) { return taskId === 'task-1'; },
    forget() {},
  });
  t.after(() => agent.close());
  await agent.runWorker({ sessionId: session.id, turnId: 'worker-turn', cwd: root, input: { content: '写入文件' },
    signal: AbortSignal.timeout(5000), depth: 1,
    worker: { taskId: 'task-1', mode: 'workspace_write', hasWorkspace: true, approvalTimeoutMs: 0 } },
  { emit: () => {}, bind: () => {}, approvalSettled: () => { settled++; },
    approve: () => assert.fail('内置 Worker 的工具审批直接走闸门') });
  agent.start(session.id, { content: '再次写入' }, { turnId: 'main-turn' });
  await agent.waitForTurn(session.id);
  assert.deepEqual(waits, [{ rejectOnTimeout: true, timeoutMs: 0 }, { rejectOnTimeout: true }]);
  // 挂起过的 Worker 审批结束后通知编排器；未挂起的普通轮次不通知。
  assert.equal(settled, 1);
});

test('内置 Worker 的静态复合命令直接放行，不进入审批闸门', { timeout: 10_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-native-safe-compound-')));
  const data = join(home, 'data');
  const root = join(home, 'repo');
  mkdirSync(root);
  const store = new Store(data);
  t.after(async () => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  const command = process.platform === 'win32'
    ? 'Test-Path . ; Write-Output ok' : 'ls . 2>/dev/null || echo missing';
  let waits = 0;
  const agent = new AgentLoop(store, new Snapshots(store, data), {
    select: () => ({ id: 'safe-compound-model', provider: { apiType: 'openai-compatible' } }),
    contextWindow: () => 128_000,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    connect: () => new MockLanguageModelV3({ doStream: [
      shellCallResponse('safe-shell', command), textResponse('完成'),
    ] }),
  }, () => {}, undefined, undefined, undefined, {
    async wait() { waits++; return false; },
    hasPendingTask() { return false; },
    forget() {},
  });
  t.after(() => agent.close());
  await agent.runWorker({
    sessionId: session.id, turnId: 'worker-turn', cwd: root, input: { content: '检查目录' },
    signal: AbortSignal.timeout(5000), depth: 1,
    worker: { taskId: 'task-1', mode: 'workspace_write', worktreeRoot: root, hasWorkspace: true, approvalTimeoutMs: 0 },
  }, {
    emit: () => {}, bind: () => {},
    approve: () => assert.fail('静态复合命令应由内置 Worker 直接放行'),
  });
  assert.equal(waits, 0);
});

test('内置 Worker 按预设执行器运行获批 Maven 动作，不依赖系统 PATH 且不进入审批闸门', { timeout: 10_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-native-validation-')));
  const data = join(home, 'data');
  const repo = join(home, 'repo');
  const root = join(repo, 'backend');
  const jdkHome = join(home, 'JDK 8');
  const mavenHome = join(home, 'Maven');
  const java = process.platform === 'win32' ? 'java.exe' : 'java';
  for (const directory of [root, join(jdkHome, 'bin'), join(mavenHome, 'bin'), join(mavenHome, 'boot')]) {
    mkdirSync(directory, { recursive: true });
  }
  for (const file of [join(jdkHome, 'bin', java), join(mavenHome, 'bin', 'm2.conf'),
    join(mavenHome, 'boot', 'plexus-classworlds-2.6.0.jar')]) writeFileSync(file, '');
  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  const config = store.saveWorkspaceProjectActions(workspace.id, {
    trusted: true, jdkHome, mavenHome, modulePath: '', testClass: 'DemoTest', timeoutSec: 120,
  });
  const grants = createValidationGrants(['compile'], config);
  const command = grants[0].command;
  const executed = [];
  const executor = async (program, args, cwd) => {
    if (args.length === 1 && args[0] === '-version') {
      return { stdout: '', stderr: 'openjdk version "1.8.0_402"', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null };
    }
    if (args.at(-1) === '--version') {
      return { stdout: 'Apache Maven 3.9.9', stderr: '', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null };
    }
    executed.push({ program, args, cwd });
    return { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null };
  };
  const projectActionResponse = {
    stream: simulateReadableStream({ chunks: [
      { type: 'tool-call', toolCallId: 'approved-project', toolName: 'run_project_action',
        input: JSON.stringify({ actionId: 'compile' }) },
      { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
    ] }),
  };
  const results = [];
  let waits = 0;
  let connection = 0;
  const agent = new AgentLoop(store, new Snapshots(store, data), {
    select: () => ({ id: 'validation-model', provider: { apiType: 'openai-compatible' } }),
    contextWindow: () => 128_000,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    connect: () => new MockLanguageModelV3({ doStream: connection++ === 0
      ? [shellCallResponse('approved-shell', command), textResponse('命令形式验证完成')]
      : [projectActionResponse, textResponse('预设工具验证完成')] }),
  }, () => {}, undefined, undefined, executor, {
    async wait() { waits++; return false; },
    hasPendingTask() { return false; },
    forget() {},
  });
  t.after(async () => { await agent.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  await agent.runWorker({
    sessionId: session.id, turnId: 'worker-turn', cwd: root, input: { content: '运行已批准验证' },
    signal: AbortSignal.timeout(5000), depth: 1,
    worker: {
      taskId: 'task-validation', mode: 'workspace_write', worktreeRoot: repo, hasWorkspace: true, approvalTimeoutMs: 0,
      validationGrants: grants,
    },
  }, { emit: (type, data) => { if (type === 'tool_result') results.push(data); }, bind: () => {},
    approve: () => assert.fail('已批准的验证命令不应进入审批') });
  await agent.runWorker({
    sessionId: session.id, turnId: 'worker-tool-turn', cwd: root, input: { content: '按预设 ID 运行验证' },
    signal: AbortSignal.timeout(5000), depth: 1,
    worker: {
      taskId: 'task-project-tool', mode: 'workspace_write', worktreeRoot: repo, hasWorkspace: true, approvalTimeoutMs: 0,
      validationGrants: grants,
    },
  }, { emit: (type, data) => { if (type === 'tool_result') results.push(data); }, bind: () => {},
    approve: () => assert.fail('已批准的项目预设不应进入审批') });
  assert.equal(waits, 0);
  assert.equal(executed.length, 2);
  for (const call of executed) {
    assert.equal(call.program, join(jdkHome, 'bin', java));
    assert.equal(call.cwd, root);
    assert.ok(call.args.some(arg => arg === '-Dmaven.home=' + mavenHome));
  }
  assert.ok(results.every(result => result.output?.status === 'passed'));
  assert.ok(results.some(result => result.toolName === 'run_shell' && result.output?.status === 'passed'));
  assert.ok(results.some(result => result.toolName === 'run_project_action' && result.output?.status === 'passed'),
    JSON.stringify(results.map(result => ({ toolName: result.toolName, ok: result.ok, summary: result.summary,
      status: result.output?.status }))));
});

test('内置 Worker 首次把动态只读探查改写为工具建议，重试才审批，拒绝后同类改写不再重提', { timeout: 10_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-native-guidance-')));
  const data = join(home, 'data');
  const root = join(home, 'repo');
  mkdirSync(root);
  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  const first = process.platform === 'win32'
    ? 'Set-Location .; Get-Content $env:USERPROFILE'
    : 'C=src; cat $C/hello.txt 2>/dev/null | head';
  const rewritten = process.platform === 'win32'
    ? 'Set-Location .; Get-ChildItem $env:TEMP'
    : 'D=src; cat $D/hello.txt 2>/dev/null | head';
  const requests = [];
  const results = [];
  const agent = new AgentLoop(store, new Snapshots(store, data), {
    select: () => ({ id: 'guidance-model', provider: { apiType: 'openai-compatible' } }),
    contextWindow: () => 128_000,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    connect: () => new MockLanguageModelV3({ doStream: [
      shellCallResponse('probe-guide', first),
      shellCallResponse('probe-retry', first),
      shellCallResponse('probe-rewritten', rewritten),
      textResponse('改用结构化工具'),
    ] }),
  }, () => {}, undefined, undefined, undefined, {
    async wait(request) { requests.push(request.commandOrPath); return false; },
    hasPendingTask() { return false; },
    forget() {},
  });
  t.after(async () => { await agent.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  await agent.runWorker({
    sessionId: session.id, turnId: 'worker-turn', cwd: root, input: { content: '检查文件' },
    signal: AbortSignal.timeout(5000), depth: 1,
    worker: { taskId: 'task-guidance', mode: 'workspace_write', worktreeRoot: root, hasWorkspace: true, approvalTimeoutMs: 0 },
  }, {
    emit: (type, data) => { if (type === 'tool_result') results.push(data); },
    bind: () => {},
    approve: () => assert.fail('内置 Worker 应直接使用共享闸门'),
  });
  assert.deepEqual(requests, [first]);
  assert.equal(results[0].output.code, 'use_structured_read_tools');
  assert.equal(results[2].output.lockedAfterRejection, true);
});

test('Worker 中止后若底层 Adapter 死锁不退出，超过 workerAbortGraceMs 后自动强退并释放任务', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-abort-grace-'));
  const store = new Store(home);
  store.saveHarnessConfig('antigravity', { executablePath: process.execPath });
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 80, workerAbortGraceMs: 80,
    registry: { get: () => ({ async run() {
      // 故意忽略 signal 且永不返回，模拟底层进程死锁
      await new Promise(() => {});
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const started = Date.now();
  const task = engine.dispatchTask(context, { workerHarness: 'antigravity', role: '前端', taskPrompt: '死锁测试', mode: 'read_only' });
  const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
  assert.equal(done.status, 'failed');
  assert.ok(Date.now() - started < 3_000, '应在宽限期结束后迅速释放任务');
});

test('宽限期后未确认退出的可写 Worker 保留工作区锁，直到适配器真正结束', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-abort-lock-'));
  const root = join(home, 'workspace');
  mkdirSync(root);
  const workspaceRoot = realpathSync.native(root);
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('antigravity', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: '写锁回归', kind: 'coding', rootPath: workspaceRoot });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const otherSession = store.createSession({ workspaceId: workspace.id }).id;
  const lock = new WorkspaceWriteLock();
  const started = Promise.withResolvers();
  const releaseAdapter = Promise.withResolvers();
  let releases = 0;
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 0, workerAbortGraceMs: 40,
    acquireWorkspaceLock: async (id, rootPath, taskId, signal) => {
      const release = await lock.acquireWorker(rootPath, id, taskId, signal);
      return () => { releases++; release(); };
    },
    registry: { get: () => ({ async run() {
      started.resolve();
      await releaseAdapter.promise;
    } }) },
  });
  t.after(async () => {
    releaseAdapter.resolve();
    await engine.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, {
    workerHarness: 'antigravity', role: '修改', taskPrompt: '宽限期写锁', mode: 'workspace_write', useWorktree: false,
  });
  await started.promise;
  const cancelled = await engine.cancelSessionTask(sessionId, task.id);
  assert.equal(cancelled.task.status, 'cancelled');
  assert.equal(releases, 0, '未确认退出时不能释放写锁');

  let acquired = false;
  const next = lock.acquireWorker(workspaceRoot, otherSession, 'next-task').then(release => {
    acquired = true;
    release();
  });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(acquired, false, '适配器尚未退出时后继写任务不能取得锁');
  releaseAdapter.resolve();
  await next;
  assert.equal(acquired, true);
});

test('P1-2：内置 Worker 取消后先结束任务，未退出的写工具结算前保留隔离工作树并隔离迟到结果', { timeout: 15_000 }, async t => {
  const withTimeout = (promise, ms, message) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]).finally(() => clearTimeout(timer));
  };
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-native-cancel-lock-')));
  const data = join(home, 'data');
  const root = join(home, 'repo');
  const jdkHome = join(home, 'JDK 8');
  const mavenHome = join(home, 'Maven');
  const java = process.platform === 'win32' ? 'java.exe' : 'java';
  for (const directory of [root, join(jdkHome, 'bin'), join(mavenHome, 'bin'), join(mavenHome, 'boot')]) {
    mkdirSync(directory, { recursive: true });
  }
  execFileSync('git', ['-C', root, 'init', '-q']);
  writeFileSync(join(root, 'note.txt'), '基线');
  for (const file of [join(jdkHome, 'bin', java), join(mavenHome, 'bin', 'm2.conf'),
    join(mavenHome, 'boot', 'plexus-classworlds-2.6.0.jar')]) writeFileSync(file, '');
  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '取消写锁回归', kind: 'coding', rootPath: root });
  const config = store.saveWorkspaceProjectActions(workspace.id, {
    trusted: true, jdkHome, mavenHome, modulePath: '', testClass: '', timeoutSec: 120,
  });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const grants = createValidationGrants(['compile'], config);
  const toolStarted = Promise.withResolvers();
  const releaseTool = Promise.withResolvers();
  const executor = async (_program, args) => {
    if (args.length === 1 && args[0] === '-version') {
      return { stdout: '', stderr: 'openjdk version "1.8.0_402"', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null };
    }
    if (args.at(-1) === '--version') {
      return { stdout: 'Apache Maven 3.9.9', stderr: '', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null };
    }
    toolStarted.resolve();
    // 模拟忽略取消、直到测试主动放行才退出的写工具。
    await releaseTool.promise;
    return { stdout: '迟到完成', stderr: '', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null };
  };
  const model = new MockLanguageModelV3({ doStream: [
    { stream: simulateReadableStream({ chunks: [
      { type: 'tool-call', toolCallId: 'compile-hang', toolName: 'run_project_action',
        input: JSON.stringify({ actionId: 'compile' }) },
      { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
    ] }) },
    textResponse('迟到回复'),
  ] });
  const selection = {
    id: model.modelId,
    provider: { id: 'provider-cancel', name: '取消测试', apiType: 'openai-compatible' },
  };
  const gate = {
    async wait() { return true; },
    hasPendingTask() { return false; },
    hasPendingTurn() { return false; },
    forget() {},
  };
  const agent = new AgentLoop(store, new Snapshots(store, join(home, 'agent')), {
    select: () => selection,
    contextWindow: () => 128_000,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    connect: () => model,
  }, () => {}, undefined, undefined, executor, gate);
  agent.cleanupGraceMs = 20;
  const emittedToolResults = [];
  let adapterRun;
  const adapter = {
    id: 'creaone-native', name: '内置',
    capabilities: { enforcedReadOnly: true },
    async run(request, callbacks) {
      adapterRun = agent.runWorker(request, {
        ...callbacks,
        emit: (type, payload) => {
          if (type === 'tool_result') emittedToolResults.push(payload);
          callbacks.emit(type, payload);
        },
      });
      return adapterRun;
    },
  };
  const engine = new OrchestratorEngine({
    store, home: join(home, 'orchestrator'), publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 0, workerTimeoutMs: 5_000, workerAbortGraceMs: 40,
    registry: { get: () => adapter, async list() { return []; } },
    gate,
    withRepoLock: (_session, _repo, work) => work(),
  });
  t.after(async () => {
    releaseTool.resolve();
    await adapterRun?.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 20));
    await agent.close();
    await engine.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const context = { sessionId, turnId: 'turn', masterHarness: 'creaone-native', depth: 0 };
  const task = engine.dispatchTask(context, {
    workerHarness: 'creaone-native', role: 'backend', taskPrompt: '取消顽固验证', mode: 'workspace_write', useWorktree: true,
  }, { validationGrants: grants });
  await withTimeout(toolStarted.promise, 3000, '内置 Worker 写工具未进入执行态');
  const cancelled = await withTimeout(engine.cancelSessionTask(sessionId, task.id), 2000,
    '取消后任务终态仍被未退出写工具阻塞');
  assert.equal(cancelled.task.status, 'cancelled');
  assert.ok(cancelled.task.worktreePath, '未确认退出前必须保留隔离工作树');
  assert.ok(existsSync(cancelled.task.worktreePath), '未确认退出前不能删除仍在使用的隔离目录');
  assert.ok(store.agentTask(task.id).baseTree, '未确认退出前必须保留工作树基线与恢复依据');
  assert.throws(() => engine.discardTask(sessionId, task.id), /Worker 仍在退出/u,
    '未确认退出前不得通过丢弃改动绕过隔离');

  releaseTool.resolve();
  await engine.waitForTaskWorkerExit(task.id);
  const cleaned = store.agentTask(task.id);
  assert.equal(cleaned.worktreePath, null, '迟到写工具退出后才能清理隔离工作树');
  assert.equal(existsSync(cancelled.task.worktreePath), false);
  assert.equal(emittedToolResults.length, 0, '迟到写工具的 tool_result 不得回写已取消任务');
  assert.equal(store.agentTask(task.id).status, 'cancelled', '迟到完成不得把已取消任务改写为成功');
});

test('隔离 Worker 超过停止宽限期后才报错退出，仍保留引用并完成工作树清理', { timeout: 10_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worktree-cancel-')));
  const root = join(home, 'repo');
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('antigravity', { executablePath: process.execPath });
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  writeFileSync(join(root, 'note.txt'), '基线');
  const workspace = store.createWorkspace({ name: '隔离取消回归', kind: 'coding', rootPath: root });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const started = Promise.withResolvers();
  const finishAdapter = Promise.withResolvers();
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 0, workerAbortGraceMs: 30,
    registry: { get: () => ({ async run() {
      started.resolve();
      await finishAdapter.promise;
      throw new Error('adapter cancelled after grace');
    } }) },
  });
  t.after(async () => {
    finishAdapter.resolve();
    await engine.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, {
    workerHarness: 'antigravity', role: '修改', taskPrompt: '宽限期后报错退出', mode: 'workspace_write', useWorktree: true,
  });
  await started.promise;
  const cancelled = await engine.cancelSessionTask(sessionId, task.id);
  assert.equal(cancelled.task.status, 'cancelled');
  assert.ok(cancelled.task.worktreePath, '适配器退出未确认前必须保留工作树引用');
  assert.ok(existsSync(cancelled.task.worktreePath), '适配器退出未确认前不能删除仍在使用的目录');
  assert.throws(() => engine.discardTask(sessionId, task.id), /Worker 仍在退出/u);
  assert.ok(existsSync(cancelled.task.worktreePath), '手动丢弃也必须等待适配器退出确认');

  finishAdapter.resolve();
  await engine.waitForTaskWorkerExit(task.id);
  const cleaned = store.agentTask(task.id);
  assert.deepEqual({ worktreePath: cleaned.worktreePath, worktreeBranch: cleaned.worktreeBranch, baseTree: cleaned.baseTree },
    { worktreePath: null, worktreeBranch: null, baseTree: null });
  assert.equal(existsSync(cancelled.task.worktreePath), false);
  assert.equal(execFileSync('git', ['-C', root, 'branch', '--list', 'creaone/wt/*'], { encoding: 'utf8' }).trim(), '');
});

test('A-2：延迟退出 Worker 写入真实改动时不误删工作树；差异读取失败时保留目录与引用；恢复幂等不覆写终态', { timeout: 15_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-a2-cleanup-')));
  const root = join(home, 'repo');
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('antigravity', { executablePath: process.execPath });
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  writeFileSync(join(root, 'note.txt'), '基线');
  const workspace = store.createWorkspace({ name: 'A2清理回归', kind: 'coding', rootPath: root });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const started = Promise.withResolvers();
  const finishAdapter = Promise.withResolvers();
  let capturedCwd;
  const engine = new OrchestratorEngine({
    store, home, publish: () => {}, isMasterActive: () => true,
    workerIdleTimeoutMs: 0, workerAbortGraceMs: 30,
    registry: { get: () => ({ async run(request) {
      capturedCwd = request.cwd;
      started.resolve();
      await finishAdapter.promise;
      // 模拟适配器在停止宽限期后仍写入了真实改动再退出
      writeFileSync(join(capturedCwd, 'late-change.txt'), '真实改动');
      throw new Error('late exit after write');
    } }) },
  });
  t.after(async () => {
    finishAdapter.resolve();
    await engine.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const context = { sessionId, turnId: 'turn-a2', masterHarness: 'codex', depth: 0 };
  const task = engine.dispatchTask(context, {
    workerHarness: 'antigravity', role: '修改', taskPrompt: '延迟退出写改动', mode: 'workspace_write', useWorktree: true,
  });
  await started.promise;
  const cancelled = await engine.cancelSessionTask(sessionId, task.id);
  finishAdapter.resolve();
  await engine.waitForTaskWorkerExit(task.id);
  const kept = store.agentTask(task.id);
  assert.equal(kept.status, 'cancelled');
  assert.equal(kept.worktreePath, cancelled.task.worktreePath, '延迟退出存在真实改动时必须保留工作树');
  assert.ok(existsSync(kept.worktreePath));
  assert.ok(kept.files.some(file => file.filePath === 'late-change.txt'), '延迟退出后必须保留改动文件证据');

  // 差异读取失败时判定 keep_unknown，保留工作树目录与分支引用
  const origPreview = GitWorktrees.prototype.previewWorktree;
  t.mock.method(GitWorktrees.prototype, 'previewWorktree', async () => {
    throw new Error('mock diff failure');
  });
  assert.equal(await engine.cleanupTaskWorktreeIfEmpty(sessionId, task.id), 'kept');
  assert.ok(existsSync(kept.worktreePath));
  assert.ok(store.agentTask(task.id).worktreeBranch);
  t.mock.restoreAll();
  void origPreview;

  // 连续两次调用 recoverInterruptedTasks：已终态任务状态与改动证据不被覆写，且不重复发事件
  const beforeEvents = store.events(sessionId).length;
  await engine.recoverInterruptedTasks();
  await engine.recoverInterruptedTasks();
  const afterTwice = store.agentTask(task.id);
  assert.equal(afterTwice.status, 'cancelled');
  assert.ok(afterTwice.worktreePath && existsSync(afterTwice.worktreePath));
  assert.ok(afterTwice.files.some(file => file.filePath === 'late-change.txt'));
  assert.equal(store.events(sessionId).length, beforeEvents, '已终态任务恢复不得重复追加 task_completed 事件');
});

test('工作区自动与只读模式下编排子任务执行 Test-Path node_modules 直接放行不弹窗', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-test-path-orchestrator-'));
  const data = join(home, 'data');
  const root = join(home, 'repo');
  mkdirSync(root);
  const store = new Store(data);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id, permissionMode: 'workspace' });
  const context = { sessionId: session.id, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const approvals = [];
  const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); });
  const engine = new OrchestratorEngine({
    store, home: data, publish: () => {}, isMasterActive: () => true,
    gate,
    registry: { get: () => ({ async run(_req, callbacks) {
      const ok = await callbacks.approve({ callId: 'tp', toolName: 'run_shell', commandOrPath: 'Test-Path node_modules', riskLevel: 'L3' });
      assert.equal(ok, true);
      callbacks.emit('text_delta', { delta: 'ok' });
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  for (const mode of ['read_only', 'workspace_write']) {
    const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '核查', taskPrompt: '检查依赖', mode, useWorktree: false });
    const [done] = await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 5_000 });
    assert.equal(done.status, 'completed', done.errorMessage);
  }
  assert.equal(approvals.length, 0);
});

test('第五轮 P1-3：取消 100 万字符失败限制，支持分块落盘、emoji 完整回读、先写文件不失败、重启回读与取消/损坏校验', { timeout: 20_000 }, async t => {
  const { chmodSync, readFileSync, writeFileSync } = await import('node:fs');
  const { readTaskOutput, readTaskOutputSlice, removeSessionTaskOutputs } = await import('../src/storage/task-output-store.ts');
  const home = mkdtempSync(join(tmpdir(), 'creaone-r5-p13-'));
  const data = join(home, 'data');
  const root = join(home, 'repo');
  mkdirSync(root);
  mkdirSync(data);
  const store = new Store(data);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: '长输出仓库', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id, permissionMode: 'workspace' });
  const context = { sessionId: session.id, turnId: 'turn-r5-p13', masterHarness: 'codex', depth: 0 };
  const published = [];
  let mode = 'over_million_with_write';
  const engine = new OrchestratorEngine({
    store, home: data,
    publish: (type, dataPayload) => published.push({ type, data: dataPayload }),
    isMasterActive: () => true,
    gate: new PermissionGate(() => {}),
    withRepoLock: (_id, _repo, work) => work(),
    registry: { get: () => ({ async run(_req, callbacks) {
      if (mode === 'exact_million') {
        for (let i = 0; i < 20; i++) callbacks.emit('text_delta', { delta: '文'.repeat(50_000) });
      } else if (mode === 'over_million_with_write') {
        writeFileSync(join(root, 'written-before-long.txt'), '已落盘修改\n', 'utf8');
        for (let i = 0; i < 20; i++) callbacks.emit('text_delta', { delta: '文'.repeat(50_000) });
        callbacks.emit('text_delta', { delta: '尾🚀🎉' });
      } else if (mode === 'cancel') {
        callbacks.emit('text_delta', { delta: '甲'.repeat(80_000) });
        await new Promise((_, reject) => _req.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      }
    } }) },
  });
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  // 1) 恰好 1,000,000 字符：成功并可完整回读
  mode = 'exact_million';
  const t1 = engine.dispatchTask(context, { workerHarness: 'codex', role: '长写', taskPrompt: '恰好百万字', mode: 'read_only' });
  const [done1] = await engine.waitTasks(context, { taskIds: [t1.id], timeoutMs: 10_000 });
  assert.equal(done1.status, 'completed', done1.errorMessage);
  assert.ok(done1.outputRef, '超过内联阈值的正式输出应返回 outputRef');
  assert.equal(done1.outputRef.totalChars, 1_000_000);
  assert.ok(done1.summary.length < 20_000, '事件摘要必须保持有界，避免复制百万字');
  assert.equal(engine.readTaskOutput(session.id, t1.id).length, 1_000_000);

  // 2) 先写文件再输出 1,000,005 字符（含中文 + 尾标 + emoji）：直接完成、尾标不丢、文件改动保留
  mode = 'over_million_with_write';
  const t2 = engine.dispatchTask(context, { workerHarness: 'codex', role: '长写', taskPrompt: '超过百万字且先写文件', mode: 'workspace_write', useWorktree: false });
  const [done2] = await engine.waitTasks(context, { taskIds: [t2.id], timeoutMs: 10_000 });
  assert.equal(done2.status, 'completed', done2.errorMessage);
  assert.equal(readFileSync(join(root, 'written-before-long.txt'), 'utf8'), '已落盘修改\n');
  assert.ok(done2.outputRef && done2.outputRef.totalChars === 1_000_005);
  const full2 = engine.readTaskOutput(session.id, t2.id);
  assert.equal(full2.length, 1_000_005);
  assert.ok(full2.endsWith('尾🚀🎉'), '超百万字正式输出不得丢失尾部与 emoji');
  assert.equal(readTaskOutputSlice(data, session.id, t2.id, 1_000_000, 10), '尾🚀🎉');

  // 3) 重启回读（新建 Store + OrchestratorEngine）仍可校验并还原完整正文
  const reopenedStore = new Store(data);
  const reopenedEngine = new OrchestratorEngine({
    store: reopenedStore, home: data, publish: () => {}, isMasterActive: () => true,
    gate: new PermissionGate(() => {}),
    registry: { get: () => ({ async run() {} }) },
  });
  try {
    assert.equal(reopenedEngine.getTaskOutputRef(session.id, t2.id)?.totalChars, 1_000_005);
    assert.equal(reopenedEngine.readTaskOutput(session.id, t2.id), full2);
  } finally {
    await reopenedEngine.close();
    reopenedStore.close();
  }

  // 4) 取消超过内联阈值的任务：标 cancelled 且不得留下已完成元信息
  mode = 'cancel';
  const t3 = engine.dispatchTask(context, { workerHarness: 'codex', role: '长写取消', taskPrompt: '取消测试', mode: 'read_only' });
  await new Promise(resolve => setTimeout(resolve, 60));
  const cancelled = await engine.cancelSessionTask(session.id, t3.id);
  assert.equal(cancelled.task.status, 'cancelled');
  assert.equal(engine.getTaskOutputRef(session.id, t3.id), undefined, '取消任务不得留下已完成的 outputRef');

  // 5) 落盘文件被篡改时显式报校验错误，绝不静默返回残缺文本
  writeFileSync(done1.outputRef.path, 'tampered', 'utf8');
  assert.throws(() => readTaskOutput(data, session.id, t1.id), /校验失败/u);

  // 6) 写入目录只读失败（非 root）：任务必须明确失败而非标为完成
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roHome = mkdtempSync(join(tmpdir(), 'creaone-r5-p13-ro-'));
    const roData = join(roHome, 'data');
    mkdirSync(join(roData, 'task-outputs'), { recursive: true });
    chmodSync(join(roData, 'task-outputs'), 0o500);
    const roStore = new Store(roData);
    roStore.saveHarnessConfig('codex', { executablePath: process.execPath });
    const roWs = roStore.createWorkspace({ name: 'ro', kind: 'coding', rootPath: root });
    const roSession = roStore.createSession({ workspaceId: roWs.id, permissionMode: 'workspace' });
    const roEngine = new OrchestratorEngine({
      store: roStore, home: roData, publish: () => {}, isMasterActive: () => true,
      gate: new PermissionGate(() => {}),
      registry: { get: () => ({ async run(_req, callbacks) {
        callbacks.emit('text_delta', { delta: '写'.repeat(80_000) });
      } }) },
    });
    try {
      const tFail = roEngine.dispatchTask(
        { sessionId: roSession.id, turnId: 'ro-turn', masterHarness: 'codex', depth: 0 },
        { workerHarness: 'codex', role: '落盘失败', taskPrompt: '触发写盘失败', mode: 'read_only' },
      );
      const [failed] = await roEngine.waitTasks(
        { sessionId: roSession.id, turnId: 'ro-turn', masterHarness: 'codex', depth: 0 },
        { taskIds: [tFail.id], timeoutMs: 5_000 },
      );
      assert.equal(failed.status, 'failed', '写盘失败不得标为 completed');
      assert.match(failed.errorMessage ?? '', /落盘失败/u);
    } finally {
      await roEngine.close();
      roStore.close();
      chmodSync(join(roData, 'task-outputs'), 0o700);
      rmSync(roHome, { recursive: true, force: true });
    }
  }

  // 7) 会话清理回收磁盘落盘文件；持久 outputRef 仍存在时，元数据已被删除，必须严格报错而不是静默回退预览。
  removeSessionTaskOutputs(data, session.id);
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(done2.outputRef.path), false);
  assert.equal(existsSync(done2.outputRef.path.replace(/\.txt$/u, '.meta.json')), false);
  assert.ok(engine.getTaskOutputRef(session.id, t2.id)?.digest);
  assert.throws(() => engine.readTaskOutput(session.id, t2.id), /元数据已缺失/u);
});

test('第六轮 P1-2 / P2-2：编排器持久化 outputRef 重启后严禁降级预览，且内联任务分片读取正常', { timeout: 20_000 }, async t => {
  const { unlinkSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'creaone-r6-orch-'));
  const data = join(home, 'data');
  mkdirSync(data, { recursive: true });
  const store = new Store(data);
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: '编排分片验证', kind: 'coding', rootPath: home });
  const session = store.createSession({ workspaceId: workspace.id, permissionMode: 'workspace' });
  const context = { sessionId: session.id, turnId: 'turn-r6-orch', masterHarness: 'codex', depth: 0 };
  let payload = 'hello';
  const engine = new OrchestratorEngine({
    store, home: data, publish: () => {}, isMasterActive: () => true,
    gate: new PermissionGate(() => {}),
    registry: { get: () => ({ async run(_req, callbacks) {
      callbacks.emit('text_delta', { delta: payload });
    } }) },
  });
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  // 内联结果 hello -> offset=1, length=3 应返回 ell
  const tInline = engine.dispatchTask(context, { workerHarness: 'codex', role: '内联', taskPrompt: '返回 hello', mode: 'read_only' });
  const [doneInline] = await engine.waitTasks(context, { taskIds: [tInline.id], timeoutMs: 5_000 });
  assert.equal(doneInline.status, 'completed');
  assert.equal(doneInline.outputRef, undefined);
  assert.equal(engine.readTaskOutput(session.id, tInline.id), 'hello');
  assert.equal(engine.readTaskOutputSlice(session.id, tInline.id, 1, 3), 'ell');

  // 长结果落盘并持久化 outputRef，重启后删掉元数据仍必须报错
  payload = 'A'.repeat(65_000) + 'TAIL';
  const tLong = engine.dispatchTask(context, { workerHarness: 'codex', role: '长结果', taskPrompt: '返回长正文', mode: 'read_only' });
  const [doneLong] = await engine.waitTasks(context, { taskIds: [tLong.id], timeoutMs: 5_000 });
  assert.equal(doneLong.status, 'completed');
  assert.ok(doneLong.outputRef?.digest);
  const storedTask = store.agentTask(tLong.id);
  assert.deepEqual(storedTask?.outputRef, doneLong.outputRef);

  const metaPath = join(data, 'task-outputs', session.id, `${tLong.id}.meta.json`);
  unlinkSync(metaPath);

  const reopenedStore = new Store(data);
  const reopenedEngine = new OrchestratorEngine({
    store: reopenedStore, home: data, publish: () => {}, isMasterActive: () => true,
    gate: new PermissionGate(() => {}),
    registry: { get: () => ({ async run() {} }) },
  });
  try {
    assert.throws(() => reopenedEngine.readTaskOutput(session.id, tLong.id), /元数据已缺失/u);
    assert.throws(() => reopenedEngine.readTaskOutputSlice(session.id, tLong.id, 0, 100), /元数据已缺失/u);
  } finally {
    await reopenedEngine.close();
    reopenedStore.close();
  }
});
