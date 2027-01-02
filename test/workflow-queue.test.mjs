import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { MessageQueues } from '../src/runtime/message-queue.ts';
import { WorkspaceWriteLock } from '../src/runtime/workspace-write-lock.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { WorkflowPipelineEngine } from '../src/runtime/workflow-pipeline.ts';
import { Store } from '../src/storage/db.ts';
import { startFakeModel } from './fixtures/fake-model.mjs';

const passedReview = '审测结果\n```json\n{"passed":true,"summary":"审测通过","issues":[]}\n```';

const unavailableCodex = {
  id: 'codex',
  name: '不可用 Codex',
  capabilities: {
    canBeMaster: false, canInjectMcp: false, supportsResume: false, supportsApprovals: false,
    supportsStreaming: true, supportsOfficeAndBrowser: false,
  },
  async probe() {
    return {
      id: 'codex', name: '不可用 Codex', capabilities: this.capabilities, available: false, authenticated: false,
      version: '', executablePath: process.execPath, configuredPath: process.execPath, defaultModel: '',
      reason: '测试引擎不可用', models: [], checkedAt: new Date().toISOString(),
    };
  },
  async run() { throw new Error('unavailable'); },
};

async function until(check, message = '等待队列状态超时', timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail(message);
}

async function fixture(t, options = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-workflow-queue-')));
  const chatHold = Promise.withResolvers();
  const reviewHold = Promise.withResolvers();
  const recoveryHold = Promise.withResolvers();
  const seen = [];
  const fake = await startFakeModel({ async respond({ task, write }) {
    seen.push(task);
    if (task === '等待') await chatHold.promise;
    else if (task.startsWith('[reviewing/') && task.includes('停止测试')) await reviewHold.promise;
    else if (task.startsWith('[reviewing/') && task.includes('恢复第一项')) await recoveryHold.promise;
    if (task.startsWith('[reviewing/')) write({ content: passedReview }, 'stop');
    else write({ content: '已完成' }, 'stop');
    return true;
  } });
  const dataHome = join(home, 'data');
  const workspaceRoot = join(home, 'repo');
  mkdirSync(workspaceRoot);
  let runtime;
  const start = () => startRuntime({
    home: dataHome,
    host: createKeychain(),
    islandBridgePath: null,
    externalHarnesses: options.reviewerUnavailable ? [options.reviewer ?? unavailableCodex] : [],
  });
  runtime = await start();
  t.after(async () => {
    chatHold.resolve();
    reviewHold.resolve();
    recoveryHold.resolve();
    await runtime?.close();
    await fake.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function api(path, method = 'GET', body) {
    const res = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.json();
  }
  const call = async (path, method = 'GET', body) => {
    const response = await api(path, method, body);
    assert.equal(response.code, 0, path + ' ' + response.message);
    return response.data;
  };
  await call('/models', 'POST', {
    name: '离线模型', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret',
    models: ['primary'], isDefault: true,
  });
  await call('/orchestration/profile', 'PATCH', {
    presetId: 'creaone-native-only',
    requirePlanApproval: false,
    ...(options.reviewerUnavailable ? { roles: { reviewer: { harnessId: 'codex' } } } : {}),
  });
  const workspace = await call('/workspaces', 'POST', { name: '队列工作区', kind: 'coding', rootPath: workspaceRoot });
  const session = await call('/sessions', 'POST', { workspaceId: workspace.id, title: '编排排队' });
  const path = '/sessions/' + session.id;
  return {
    api: call, request: api, path, seen, dataHome,
    releaseChat: chatHold.resolve,
    releaseRecovery: recoveryHold.resolve,
    queue: () => call(path + '/queue'),
    workflows: () => call(path + '/workflows'),
    enqueueWorkflow: (prompt, extra = {}) => call(path + '/queue/workflows', 'POST', { prompt, mode: 'review_only', ...extra }),
    enqueueMessage: content => call(path + '/queue', 'POST', { content }),
    editQueue: (q, op, extra = {}) => call(path + '/queue', 'PATCH', { revision: q.revision, op, ...extra }),
    newSession: title => call('/sessions', 'POST', { workspaceId: 'personal', title }),
    stop: async () => { await runtime.close(); runtime = undefined; },
    start: async () => { runtime = await start(); },
    restart: async () => { await runtime.close(); runtime = await start(); },
  };
}

test('队列可编辑、调序、撤回并隔离；普通轮次结束后依次自动执行编排、消息和下一条编排', { timeout: 45_000 }, async t => {
  const f = await fixture(t);
  await f.api(f.path + '/messages', 'POST', { content: '等待' });
  await f.enqueueWorkflow('第一项审测');
  await f.enqueueWorkflow('第二项审测');
  await f.enqueueMessage('后续消息');
  const queued = await f.queue();
  assert.deepEqual(queued.items.map(item => item.kind), ['workflow', 'workflow', 'message']);
  const [activity] = await f.api('/activity');
  assert.equal(activity.queueCount, 3);
  assert.equal(activity.queueWorkflowCount, 2);
  assert.equal(activity.queueRevision, queued.revision);
  assert.equal(activity.queuePaused, false);
  assert.equal(activity.queuePausedReason, undefined);
  const other = await f.newSession('隔离会话');
  assert.deepEqual((await f.api('/sessions/' + other.id + '/queue')).items, []);

  const firstId = queued.items[0].id;
  const secondId = queued.items[1].id;
  const edited = await f.editQueue(queued, 'edit', { id: firstId, content: '修订后的第一项审测' });
  assert.equal(edited.items[0].workflow.prompt, '修订后的第一项审测');
  const movedUp = await f.editQueue(edited, 'move', { id: secondId, direction: 'up' });
  assert.deepEqual(movedUp.items.map(item => item.id), [secondId, firstId, queued.items[2].id]);
  const movedDown = await f.editQueue(movedUp, 'move', { id: secondId, direction: 'down' });
  assert.deepEqual(movedDown.items.map(item => item.id), [firstId, secondId, queued.items[2].id]);
  const removed = await f.editQueue(movedDown, 'remove', { id: secondId });
  assert.deepEqual(removed.items.map(item => item.kind), ['workflow', 'message']);
  const added = await f.enqueueWorkflow('第三项审测');
  assert.deepEqual(added.items.map(item => item.kind), ['workflow', 'message', 'workflow']);

  f.releaseChat();
  await until(async () => {
    const [queue, runs] = await Promise.all([f.queue(), f.workflows()]);
    return queue.items.length === 0 && runs.length === 2 && runs.every(run => run.status === 'completed') &&
      f.seen.some(task => task === '后续消息');
  });
  const firstReview = f.seen.findIndex(task => task.startsWith('[reviewing/') && task.includes('修订后的第一项审测'));
  const message = f.seen.findIndex(task => task === '后续消息');
  const secondReview = f.seen.findIndex(task => task.startsWith('[reviewing/') && task.includes('第三项审测'));
  assert.ok(firstReview >= 0 && message > firstReview && secondReview > message, JSON.stringify(f.seen));
  assert.equal(f.seen.some(task => task.includes('第二项审测')), false, '撤回的编排不应执行');
});

test('队列预检失败时保留队首并暂停，修复后手动继续只启动一次', { timeout: 30_000 }, async t => {
  const f = await fixture(t, { reviewerUnavailable: true });
  await f.api(f.path + '/messages', 'POST', { content: '等待' });
  await f.enqueueWorkflow('失败后重试');
  f.releaseChat();
  await until(async () => Boolean((await f.queue()).paused));
  const paused = await f.queue();
  assert.match(paused.paused, /不可用/u);
  assert.equal(paused.items.length, 1);
  assert.equal(paused.items[0].kind, 'workflow');
  assert.deepEqual(await f.workflows(), []);

  await f.api('/orchestration/profile', 'PATCH', { roles: { reviewer: { harnessId: 'creaone-native' } } });
  await f.editQueue(paused, 'resume');
  await until(async () => {
    const [queue, runs] = await Promise.all([f.queue(), f.workflows()]);
    return queue.items.length === 0 && runs.length === 1 && runs[0].status === 'completed';
  });
});

test('会话空闲时加入编排队列会立即启动', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.enqueueWorkflow('空闲立即启动');
  await until(async () => {
    const [queue, runs] = await Promise.all([f.queue(), f.workflows()]);
    return queue.items.length === 0 && runs.length === 1 && runs[0].status === 'completed';
  });
});

test('运行时重启后保留编排队列并暂停，不会自动重发，手动继续后正常启动', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.api(f.path + '/messages', 'POST', { content: '等待' });
  await f.enqueueWorkflow('重启后的审测');
  await f.restart();
  await delay(100);
  const restored = await f.queue();
  assert.match(restored.paused, /应用已重启|上一轮已停止/u);
  assert.equal(restored.items.length, 1);
  assert.equal(restored.items[0].kind, 'workflow');
  assert.deepEqual(await f.workflows(), []);

  await f.editQueue(restored, 'resume');
  await until(async () => {
    const [queue, runs] = await Promise.all([f.queue(), f.workflows()]);
    return queue.items.length === 0 && runs.length === 1 && runs[0].status === 'completed';
  });
});

test('第一项运行中断且后续队列暂停时可直接恢复，恢复完成不自动启动后续项', { timeout: 75_000 }, async t => {
  const f = await fixture(t);
  await f.enqueueWorkflow('恢复第一项');
  await until(async () => (await f.workflows()).some(run => run.status === 'reviewing')
    && f.seen.some(task => task.startsWith('[reviewing/') && task.includes('恢复第一项')));
  const original = (await f.workflows()).find(run => run.status === 'reviewing');
  const queued = await f.enqueueWorkflow('暂停的第二项');
  await f.editQueue(queued, 'pause');
  await f.stop();
  const store = new Store(f.dataHome);
  store.updateWorkflowRun(original.id, {
    status: 'reviewing', currentPhase: 'reviewing', errorMessage: null,
  });
  store.close();
  await f.start();

  const restored = await f.queue();
  assert.match(restored.paused, /暂停|应用已重启/u);
  assert.deepEqual(restored.items.map(item => item.workflow.prompt), ['暂停的第二项']);
  const interrupted = (await f.workflows()).find(run => run.id === original.id);
  assert.equal(interrupted.status, 'cancelled');
  assert.match(interrupted.errorMessage, /运行时退出/u);

  const recovered = await f.api('/workflows/' + original.id + '/recover', 'POST', {});
  assert.equal(recovered.id, original.id);
  assert.equal(recovered.status, 'reviewing');
  await until(
    () => f.seen.filter(task => task.startsWith('[reviewing/') && task.includes('恢复第一项')).length >= 2,
    '等待恢复审测任务启动超时',
    45_000
  );
  assert.equal(f.seen.some(task => task === '暂停的第二项'), false);
  assert.equal((await f.queue()).paused, restored.paused);

  f.releaseRecovery();
  await until(async () => (await f.workflows()).find(run => run.id === original.id)?.status === 'completed');
  await delay(100);
  const stillPaused = await f.queue();
  assert.equal(stillPaused.paused, restored.paused);
  assert.deepEqual(stillPaused.items.map(item => item.workflow.prompt), ['暂停的第二项']);
  assert.equal(f.seen.some(task => task === '暂停的第二项'), false);

  await f.editQueue(stillPaused, 'resume');
  await until(async () => {
    const [queue, runs] = await Promise.all([f.queue(), f.workflows()]);
    return queue.items.length === 0 && runs.length === 2 && runs.every(run => run.status === 'completed');
  });
});

test('手动停止编排会保留后续队列并暂停，确认后才继续下一条', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  await f.api(f.path + '/messages', 'POST', { content: '等待' });
  await f.enqueueWorkflow('停止测试');
  f.releaseChat();
  await until(async () => (await f.workflows()).some(run => run.status === 'reviewing'));
  const run = (await f.workflows()).find(item => item.status === 'reviewing');
  await f.enqueueMessage('停止后不自动发送');
  const during = await f.enqueueMessage('编排运行中新增');
  assert.equal(during.paused, null, '编排运行中新增消息不应被误判为空闲队列');
  assert.deepEqual(during.items.map(item => item.input.content), ['停止后不自动发送', '编排运行中新增']);
  await f.api('/workflows/' + run.id + '/abort', 'POST', {});
  await until(async () => Boolean((await f.queue()).paused));
  const paused = await f.queue();
  assert.match(paused.paused, /编排已停止/u);
  assert.deepEqual(paused.items.map(item => item.input.content), ['停止后不自动发送', '编排运行中新增']);
  const [activity] = await f.api('/activity');
  assert.equal(activity.queueCount, 2);
  assert.equal(activity.queueRevision, paused.revision);
  assert.equal(activity.queuePaused, true);
  assert.match(activity.queuePausedReason, /编排已停止/u);
  assert.equal(f.seen.some(task => task === '停止后不自动发送'), false);

  await f.editQueue(paused, 'resume');
  await until(async () => f.seen.some(task => task === '停止后不自动发送') &&
    f.seen.some(task => task === '编排运行中新增') && (await f.queue()).items.length === 0);
  assert.ok(f.seen.indexOf('停止后不自动发送') < f.seen.indexOf('编排运行中新增'));
});

test('编排在启动返回前结束并触发推进时，下一条仍会在启动标记释放后运行', async () => {
  const rows = new Map();
  const store = {
    get(_sql, id) { return rows.get(id); },
    run(sql, ...args) {
      if (sql.startsWith('UPDATE session_queues')) return;
      const [sessionId, revision, paused, itemCount, workflowCount, itemsJson, pauseKind, pauseItemId] = args;
      rows.set(sessionId, {
        revision, paused, pauseKind: pauseKind ?? null, pauseItemId: pauseItemId ?? null,
        item_count: itemCount, workflow_count: workflowCount, items_json: itemsJson,
      });
    },
    session() { return { permissionMode: 'standard' }; },
  };
  const release = Promise.withResolvers();
  const started = [];
  let queues;
  queues = new MessageQueues({
    store,
    publish() {},
    agent: {},
    hasPending: () => false,
    acceptsInstruction: () => true,
    checkAvailable() {},
    isBusy: () => false,
    async startWorkflow(_id, input, consumeQueueItem) {
      started.push(input.prompt);
      consumeQueueItem();
      if (started.length === 1) {
        // 队首在启动事务内出队；模拟编排在启动返回前就完成，完成回调先尝试推进队列。
        queues.advance('fast');
        await release.promise;
      }
    },
  });
  queues.addWorkflow('fast', { prompt: '第一条', mode: 'review_only' });
  queues.addWorkflow('fast', { prompt: '第二条', mode: 'review_only' });
  release.resolve();
  await delay(0);
  assert.deepEqual(started, ['第一条', '第二条']);
  assert.deepEqual(queues.get('fast').items, []);
});

test('编排创建运行记录与消费队首同事务，提交失败不会留下半启动状态', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-workflow-atomic-')));
  const workspaceRoot = join(home, 'repo');
  mkdirSync(workspaceRoot);
  const store = new Store(home);
  const workspace = store.createWorkspace({ name: '事务工作区', kind: 'coding', rootPath: workspaceRoot });
  const session = store.createSession({ workspaceId: workspace.id, title: '事务编排' });
  store.patchOrchestrationProfile({ presetId: 'creaone-native-only', requirePlanApproval: false });
  let task;
  const orchestrator = {
    dispatchTask(context, raw) {
      const timestamp = new Date().toISOString();
      task = {
        id: 'task-atomic', sessionId: context.sessionId, parentTurnId: context.turnId,
        masterHarness: context.masterHarness, workerHarness: raw.workerHarness, role: raw.role,
        taskPrompt: raw.taskPrompt, mode: raw.mode, modelId: raw.modelId ?? '', status: 'running',
        summary: null, errorMessage: null, worktreePath: null, worktreeBranch: null,
        files: [], createdAt: timestamp, startedAt: timestamp, finishedAt: null, mergedAt: null,
      };
      return task;
    },
    async waitTasks(context) {
      if (!context.signal.aborted) {
        await new Promise(resolve => context.signal.addEventListener('abort', resolve, { once: true }));
      }
      return [{ ...task, status: 'cancelled', finishedAt: new Date().toISOString() }];
    },
    async abortSessionTasks() {},
    async discardTask() { return { discarded: true, task }; },
    async mergeTask() { return { merged: true, task }; },
  };
  const registry = {
    has: id => id === 'creaone-native',
    get: () => ({ name: '内置引擎' }),
    inspect: async () => ({
      id: 'creaone-native', name: '内置引擎', available: true, authenticated: true, defaultModel: 'm1',
      models: [{ id: 'm1', isDefault: true }], version: '', executablePath: '', configuredPath: '',
      reason: null, checkedAt: new Date().toISOString(),
    }),
  };
  const pipeline = new WorkflowPipelineEngine({
    store, registry, orchestrator, assertSessionIdle: () => {}, publish: () => {},
  });
  let failCommit = true;
  let blocked = true;
  const queues = new MessageQueues({
    store, publish() {}, agent: {}, hasPending: () => false, acceptsInstruction: () => false,
    checkAvailable() {}, isBusy: id => blocked || pipeline.hasActiveRun(id),
    startWorkflow: async (id, input, consumeQueueItem) => {
      await pipeline.startQueued(id, input, () => {
        consumeQueueItem();
        if (failCommit) throw new Error('模拟队首出队写库失败');
      });
    },
  });
  t.after(async () => {
    await pipeline.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  queues.addWorkflow(session.id, { prompt: '原子性回归', mode: 'review_only' });
  blocked = false;
  queues.advance(session.id, true);
  await until(() => Boolean(queues.get(session.id).paused));
  const rolledBack = queues.get(session.id);
  assert.ok(rolledBack.paused);
  assert.equal(rolledBack.items.length, 1);
  assert.deepEqual(store.workflowRuns(session.id), []);
  assert.equal(pipeline.hasActiveRun(session.id), false);

  failCommit = false;
  queues.edit(session.id, { revision: rolledBack.revision, op: 'resume' });
  await until(() => store.workflowRuns(session.id).length === 1);
  const run = store.workflowRuns(session.id)[0];
  assert.equal(run.status, 'reviewing');
  assert.deepEqual(queues.get(session.id).items, []);
  assert.equal(pipeline.hasActiveRun(session.id), true);
  await pipeline.abort(run.id);
});

test('编排创建运行记录与工作区写锁交接互斥', async () => {
  const lock = new WorkspaceWriteLock();
  const releaseA = lock.acquireSession('/repo-stability', 'session-a', 'turn-a');
  const waitingB = lock.acquireWorker('/repo-stability', 'session-b', 'worker-b');
  releaseA();
  releaseA();
  const releaseB = await waitingB;
  assert.throws(() => lock.acquireSession('/repo-stability', 'session-c', 'turn-c'), { code: 40301 },
    '末位等待者获锁后第三方会话必须被拒绝');
  let dAcquired = false;
  const waitingD = lock.acquireWorker('/repo-stability', 'session-d', 'worker-d').then(release => {
    dAcquired = true;
    return release;
  });
  await delay(0);
  assert.equal(dAcquired, false, 'B 持有期间 D Worker 必须等待');
  releaseB();
  const releaseD = await waitingD;
  assert.equal(dAcquired, true);
  releaseD();
  const releaseC = lock.acquireSession('/repo-stability', 'session-c', 'turn-c-after');
  releaseC();
});

test('异步探测期间暂停流水线，显式继续前不创建运行或消费队首', { timeout: 20000 }, async t => {
  const hold = Promise.withResolvers();
  const probing = Promise.withResolvers();
  let armed = false;
  const reviewer = {
    ...unavailableCodex,
    async probe() {
      if (armed) {
        probing.resolve();
        await hold.promise;
      }
      return unavailableCodex.probe();
    },
  };
  const f = await fixture(t, { reviewerUnavailable: true, reviewer });
  armed = true;
  try {
    const queued = await f.enqueueWorkflow('暂停探测', { fallbackUnavailableToNative: true });
    await probing.promise;
    const paused = await f.editQueue(await f.queue(), 'pause');
    assert.equal(paused.paused, '已手动暂停');
    hold.resolve();
    await delay(100);
    assert.deepEqual(await f.workflows(), []);
    assert.equal(f.seen.length, 0);
    assert.equal((await f.queue()).items[0].id, queued.items[0].id);
    await until(async () => {
      const resumed = await f.request(f.path + '/queue', 'PATCH', {
        revision: paused.revision, op: 'resume',
      });
      if (resumed.code === 0) return true;
      assert.equal(resumed.code, 40301);
      assert.match(resumed.message, /队列项正在启动/u);
      return false;
    });
    await until(async () => (await f.workflows())[0]?.status === 'completed');
    assert.equal(f.seen.length, 1);
    assert.equal((await f.queue()).items.length, 0);
  } finally {
    hold.resolve();
  }
});
