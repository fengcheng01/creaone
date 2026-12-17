import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceWriteLock } from '../src/runtime/workspace-write-lock.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('同一工作区的多个会话轮次可以并行，回滚独占而直接写入 Worker 之间串行', async () => {
  const lock = new WorkspaceWriteLock();
  const releaseA = lock.acquireTurn('/repo', 'session-a', 'turn-a');
  const releaseB = lock.acquireTurn('/repo', 'session-b', 'turn-b');
  assert.throws(() => lock.acquireSession('/repo', 'session-a', 'restore-a'), { code: 40301 });

  // 两个会话的父轮次都可能在等待自己派出的 Worker。Worker 不能等待其他会话的父轮次，
  // 否则 A 等 B 的轮次、B 又等 A 的 Worker，会形成死锁。
  const releaseWorkerA = await lock.acquireWorker('/repo', 'session-a', 'worker-a');
  let workerBAcquired = false;
  const workerB = lock.acquireWorker('/repo', 'session-b', 'worker-b').then(release => {
    workerBAcquired = true;
    return release;
  });
  await tick();
  assert.equal(workerBAcquired, false, '同一工作区仍只允许一个直接写入 Worker');
  assert.throws(() => lock.acquireSession('/repo', 'session-a', 'restore-during-worker'), { code: 40301 });
  releaseWorkerA();
  const releaseWorkerB = await workerB;
  assert.equal(workerBAcquired, true, '前一个 Worker 退出后，另一会话的 Worker 无需等待父轮次结束');
  assert.throws(() => lock.acquireSession('/repo', 'session-a', 'restore-during-worker-b'), { code: 40301 });
  releaseWorkerB();
  assert.throws(() => lock.acquireSession('/repo', 'session-a', 'restore-during-turns'), { code: 40301 });
  releaseA();
  releaseB();
  const releaseRestore = lock.acquireSession('/repo', 'session-a', 'restore-after-all');
  releaseRestore();
});

test('直接写入 Worker 占用时拒绝新的普通轮次，只允许一个 Worker 等待进入', async () => {
  const lock = new WorkspaceWriteLock();
  const releaseTurn = lock.acquireTurn('/repo', 'session-a', 'turn-a');
  const releaseFirst = await lock.acquireWorker('/repo', 'session-a', 'worker-a1');
  let secondAcquired = false;
  const second = lock.acquireWorker('/repo', 'session-a', 'worker-a2').then(release => {
    secondAcquired = true;
    return release;
  });
  await tick();
  assert.equal(secondAcquired, false);
  assert.throws(() => lock.acquireTurn('/repo', 'session-b', 'turn-b'), { code: 40301 });
  releaseFirst();
  const releaseSecond = await second;
  assert.equal(secondAcquired, true);
  releaseSecond();
  releaseTurn();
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
