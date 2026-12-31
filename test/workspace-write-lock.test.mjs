import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionRouter } from '../src/runtime/harnesses/session-router.ts';
import { WorkspaceWriteLock } from '../src/runtime/workspace-write-lock.ts';
import { Store } from '../src/storage/db.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('同一工作区一次只允许一个普通会话，同会话 Worker 可重入且不同会话继续等待', async () => {
  const lock = new WorkspaceWriteLock();
  const releaseSession = lock.acquireSession('/repo', 'session-a', 'turn-a');
  assert.throws(() => lock.acquireSession('/repo', 'session-b', 'turn-b'), { code: 40301 },
    '同一目录的第二个普通会话不能进入');
  assert.throws(() => lock.acquireSession('/repo', 'session-a', 'restore-a'), { code: 40301 },
    '普通轮次进行中不能回滚');

  const releaseFirst = await lock.acquireWorker('/repo', 'session-a', 'worker-a1');
  let sameSessionAcquired = false;
  let otherSessionAcquired = false;
  const sameSession = lock.acquireWorker('/repo', 'session-a', 'worker-a2').then(release => {
    sameSessionAcquired = true;
    return release;
  });
  const otherSession = lock.acquireWorker('/repo', 'session-b', 'worker-b').then(release => {
    otherSessionAcquired = true;
    return release;
  });
  await tick();
  assert.equal(sameSessionAcquired, false, '同一工作区仍只允许一个直接写入 Worker');
  assert.equal(otherSessionAcquired, false);

  releaseFirst();
  const releaseSameSession = await sameSession;
  assert.equal(sameSessionAcquired, true, '同会话父轮次内可以继续派发直接写入 Worker');
  assert.equal(otherSessionAcquired, false, '父轮次仍占用时不能让其他会话进入同一工作区');
  assert.throws(() => lock.acquireSession('/repo', 'session-a', 'restore-during-worker'), { code: 40301 });
  releaseSameSession();
  await tick();
  assert.equal(otherSessionAcquired, false);

  releaseSession();
  const releaseOther = await otherSession;
  assert.equal(otherSessionAcquired, true);
  releaseOther();
  const releaseRestore = lock.acquireSession('/repo', 'session-b', 'restore-after-all');
  releaseRestore();
});

test('回滚与普通轮次和直接写入 Worker 共享独占边界', async () => {
  const lock = new WorkspaceWriteLock();
  const releaseRestore = lock.acquireSession('/repo', 'session-a', 'restore-a');
  assert.throws(() => lock.acquireSession('/repo', 'session-a', 'turn-a'), { code: 40301 });
  let workerAcquired = false;
  const worker = lock.acquireWorker('/repo', 'session-b', 'worker-b').then(release => {
    workerAcquired = true;
    return release;
  });
  await tick();
  assert.equal(workerAcquired, false);
  releaseRestore();
  const releaseWorker = await worker;
  assert.equal(workerAcquired, true);
  releaseWorker();
});

test('不同工作区可以并行，取消等待不会遗留占用', async () => {
  const lock = new WorkspaceWriteLock();
  const releaseA = lock.acquireSession('/repo-a', 'session-a', 'restore-a');
  const releaseB = await lock.acquireWorker('/repo-b', 'session-b', 'worker-b');
  const controller = new AbortController();
  const waiting = lock.acquireWorker('/repo-a', 'session-b', 'worker-cancelled', controller.signal);
  controller.abort(new Error('用户停止'));
  await assert.rejects(waiting, /用户停止/);
  releaseA();
  const releaseRetry = await lock.acquireWorker('/repo-a', 'session-b', 'worker-retry');
  releaseRetry();
  releaseB();
});

test('末位等待者交接后第三方会话被拒绝、其他 Worker 必须串行等待', async () => {
  const lock = new WorkspaceWriteLock();
  const releaseA = lock.acquireSession('/repo', 'A', 'turn-A');
  const waitingB = lock.acquireWorker('/repo', 'B', 'worker-B');
  releaseA();
  // 重复释放旧持有者必须保持幂等，不能误释放新持有者 B。
  releaseA();
  const releaseB = await waitingB;

  assert.throws(() => lock.acquireSession('/repo', 'C', 'turn-C'), { code: 40301 },
    'B 已通过末位交接获锁后，C 会话必须被拒绝');

  let dEntries = 0;
  const waitingD = lock.acquireWorker('/repo', 'D', 'worker-D').then(release => {
    dEntries += 1;
    return release;
  });
  await tick();
  assert.equal(dEntries, 0, 'B 持有期间 D Worker 必须等待');

  releaseB();
  releaseB();
  const releaseD = await waitingD;
  assert.equal(dEntries, 1, 'B 释放后 D 只能进入一次');
  assert.throws(() => lock.acquireSession('/repo', 'C', 'turn-C-during-D'), { code: 40301 });

  releaseD();
  const releaseC = lock.acquireSession('/repo', 'C', 'turn-C-after-D');
  releaseC();
});

test('多等待者交接与取消最后等待者后均不破坏互斥状态', async () => {
  const lock = new WorkspaceWriteLock();
  const releaseA = lock.acquireSession('/repo', 'A', 'turn-A');
  const controllerB = new AbortController();
  const waitingB = lock.acquireWorker('/repo', 'B', 'worker-B', controllerB.signal);
  const waitingC = lock.acquireWorker('/repo', 'C', 'worker-C');
  controllerB.abort(new Error('B 取消'));
  await assert.rejects(waitingB, /B 取消/);

  releaseA();
  const releaseC = await waitingC;
  assert.throws(() => lock.acquireSession('/repo', 'D', 'turn-D'), { code: 40301 });

  const waitingE = lock.acquireWorker('/repo', 'E', 'worker-E');
  releaseC();
  const releaseE = await waitingE;
  assert.throws(() => lock.acquireSession('/repo', 'F', 'turn-F'), { code: 40301 });
  releaseE();

  // 最后等待者取消并释放后，可正常重新获取。
  const releaseG = lock.acquireSession('/repo', 'G', 'turn-G');
  const controllerH = new AbortController();
  const waitingH = lock.acquireWorker('/repo', 'H', 'worker-H', controllerH.signal);
  controllerH.abort(new Error('H 取消'));
  await assert.rejects(waitingH, /H 取消/);
  releaseG();
  const releaseI = lock.acquireSession('/repo', 'I', 'turn-I');
  releaseI();
});

test('R00 SessionRouter 路由层：withCheckpointLock 交接给末位等待 Worker 后，第三方检查点回调不得进入', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-router-lock-')));
  const repoDir = join(home, 'repo');
  mkdirSync(repoDir);
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const ws = store.createWorkspace({ name: '锁测试空间', kind: 'coding', rootPath: repoDir });
  const sA = store.createSession({ workspaceId: ws.id, title: 'A' });
  const sB = store.createSession({ workspaceId: ws.id, title: 'B' });
  const sC = store.createSession({ workspaceId: ws.id, title: 'C' });

  const router = new SessionRouter({
    store,
    native: { loop: { active: () => false, isActive: () => false, forget() {} } },
    registry: { has: () => false, get: () => { throw new Error('unused'); } },
    checkpoints: {},
    snapshots: {},
    gate: { hasPending: () => false },
    publish() {},
  });

  const holdA = Promise.withResolvers();
  const enteredA = Promise.withResolvers();
  const checkpointA = router.withCheckpointLock(sA.id, repoDir, async () => {
    enteredA.resolve();
    await holdA.promise;
  });
  await enteredA.promise;

  const controllerB = new AbortController();
  const waitingB = router.acquireWorkspaceWriteLock(sB.id, repoDir, 'worker-B', controllerB.signal);
  holdA.resolve();
  await checkpointA;
  const releaseB = await waitingB;

  let cEntered = 0;
  await assert.rejects(
    router.withCheckpointLock(sC.id, repoDir, async () => {
      cEntered += 1;
    }),
    error => error?.code === 40301,
    'Worker B 持有写锁期间，检查点 C 必须被拒绝',
  );
  assert.equal(cEntered, 0, '检查点 C 回调绝不得进入');

  releaseB();
  await router.withCheckpointLock(sC.id, repoDir, async () => {
    cEntered += 1;
  });
  assert.equal(cEntered, 1, 'Worker B 释放后检查点 C 可正常进入一次');
});

test('写锁 busy 带内部临时阻塞标记且不进枚举序列化，释放回调恰好一次且 Worker 等待者优先', async () => {
  const order = [];
  let releases = 0;
  const lock = new WorkspaceWriteLock({
    onRelease: () => {
      releases += 1;
      order.push('onRelease');
      // 回调执行时等待者应已获锁，第三方会话仍被拒绝。
      assert.throws(() => lock.acquireSession('/repo', 'session-c', 'turn-c'),
        error => error.blocker === 'workspace_write_busy');
    },
  });
  const releaseA = lock.acquireSession('/repo', 'session-a', 'turn-a');
  let busyError;
  try {
    lock.acquireSession('/repo', 'session-b', 'turn-b');
  } catch (error) {
    busyError = error;
  }
  assert.equal(busyError.code, 40301);
  assert.equal(busyError.blocker, 'workspace_write_busy');
  assert.equal(Object.keys(busyError).includes('blocker'), false, '内部标记不得进入枚举序列化');
  const waitingWorker = lock.acquireWorker('/repo', 'session-b', 'worker-b').then(release => {
    order.push('worker');
    return release;
  });
  releaseA();
  releaseA();
  const releaseWorker = await waitingWorker;
  await tick();
  assert.equal(releases, 1, '重复释放不得重复触发回调');
  assert.deepEqual(order, ['worker', 'onRelease'], 'Worker 等待者必须先于唤醒回调获锁');
  releaseWorker();
  await tick();
  assert.equal(releases, 2);
});

test('SessionRouter 透传写锁释放回调，后台可写任务带 background_write_active 标记', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-router-blocker-')));
  const repoDir = join(home, 'repo');
  mkdirSync(repoDir);
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const ws = store.createWorkspace({ name: '阻塞标记空间', kind: 'coding', rootPath: repoDir });
  const session = store.createSession({ workspaceId: ws.id, title: '后台任务会话' });
  let released = 0;
  const router = new SessionRouter({
    store,
    native: {
      loop: { active: () => false, isActive: () => false, forget() {} },
      select: () => ({ id: 'model-1', provider: { id: 'provider-1' } }),
    },
    registry: {
      has: () => true,
      ids: () => [],
      get: () => ({ id: 'creaone-native', capabilities: {} }),
      cachedInfo: () => undefined,
    },
    checkpoints: {},
    snapshots: { home },
    gate: { hasPending: () => false },
    publish() {},
    onWorkspaceWriteReleased: () => { released += 1; },
  });
  await router.withCheckpointLock(session.id, repoDir, async () => {});
  await tick();
  assert.equal(released, 1, '检查点锁释放应透传唤醒回调恰好一次');

  store.createAgentTask({
    id: 'bg-write-1', sessionId: session.id, parentTurnId: 'turn-0',
    masterHarness: 'creaone-native', workerHarness: 'creaone-native', role: 'worker',
    taskPrompt: '后台写入', mode: 'workspace_write', modelId: 'model-1',
    fileScope: null, modelSource: null, sharedConnectionId: null, providerName: null, connectionName: null,
  });
  assert.throws(
    () => router.start(session.id, { content: '等后台任务完成' }),
    error => error.code === 40901 && error.blocker === 'background_write_active'
      && /仍有可写后台任务/u.test(error.message),
  );
});
