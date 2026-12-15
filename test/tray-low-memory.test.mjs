import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrayLowMemoryController } from '../electron/tray-low-memory.ts';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('托盘低内存只在可释放时等待确认后销毁，重复计时会重新开始', async () => {
  const calls = [];
  let allowed = true;
  const controller = createTrayLowMemoryController({
    canSuspend: () => allowed,
    prepare: async () => { calls.push('prepare'); return true; },
    suspend: () => { calls.push('suspend'); },
  });
  controller.schedule(5);
  controller.schedule(20);
  await wait(10);
  assert.deepEqual(calls, []);
  assert.equal(controller.scheduled, true);
  await wait(30);
  assert.deepEqual(calls, ['prepare', 'suspend']);
  assert.equal(controller.suspended, true);
  assert.equal(controller.scheduled, false);

  controller.resume();
  assert.equal(controller.suspended, false);
  allowed = false;
  controller.schedule(5);
  await wait(20);
  assert.deepEqual(calls, ['prepare', 'suspend']);
  controller.dispose();
});

test('保存期间重新显示或保存失败时不销毁界面，退出时取消待执行释放', async () => {
  const gate = Promise.withResolvers();
  const events = [];
  let suspended = 0;
  const controller = createTrayLowMemoryController({
    canSuspend: () => true,
    prepare: async () => { events.push('prepare'); await gate.promise; return true; },
    suspend: () => { suspended += 1; },
  });
  controller.schedule(5);
  await wait(15);
  assert.deepEqual(events, ['prepare']);
  controller.resume();
  gate.resolve();
  await wait(10);
  assert.equal(suspended, 0);

  let failed = false;
  const rejected = createTrayLowMemoryController({
    canSuspend: () => true,
    prepare: () => false,
    suspend: () => { failed = true; },
  });
  rejected.schedule(5);
  await wait(20);
  assert.equal(failed, false);
  rejected.dispose();

  let disposed = false;
  const exiting = createTrayLowMemoryController({
    canSuspend: () => true,
    prepare: () => true,
    suspend: () => { disposed = true; },
  });
  exiting.schedule(15);
  exiting.dispose();
  await wait(25);
  assert.equal(disposed, false);
});
