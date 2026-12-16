import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceWriteLock } from '../src/runtime/workspace-write-lock.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('同一工作区一次只允许一个直接写入 Worker，同会话父轮次内可重入且不同会话必须等待', async () => {
  const lock = new WorkspaceWriteLock();
  const releaseSession = lock.acquireSession('/repo', 'session-a', 'turn-a');
  const releaseFirst = await lock.acquireWorker('/repo', 'session-a', 'worker-a1');
  let secondAcquired = false;
  let otherAcquired = false;
  const second = lock.acquireWorker('/repo', 'session-a', 'worker-a2').then(release => {
    secondAcquired = true;
    return release;
  });
  const other = lock.acquireWorker('/repo', 'session-b', 'worker-b').then(release => {
    otherAcquired = true;
    return release;
  });
  await tick();
  assert.equal(secondAcquired, false);
  assert.equal(otherAcquired, false);

  releaseFirst();
  const releaseSecond = await second;
  assert.equal(secondAcquired, true);
  assert.equal(otherAcquired, false, '父轮次仍占用时不能让其他会话进入同一工作区');
  releaseSecond();
  await tick();
  assert.equal(otherAcquired, false);
  releaseSession();
  const releaseOther = await other;
  assert.equal(otherAcquired, true);
  releaseOther();
});

test('不同工作区可以并行，取消等待不会遗留占用', async () => {
  const lock = new WorkspaceWriteLock();
  const releaseA = lock.acquireSession('/repo-a', 'session-a', 'turn-a');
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
