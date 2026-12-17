import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceWriteLock } from '../src/runtime/workspace-write-lock.ts';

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
