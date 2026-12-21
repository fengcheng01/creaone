import assert from 'node:assert/strict';
import test from 'node:test';
import { AUTO_UPDATE_CHECK_INTERVAL_MS, createBackgroundUpdateScheduler } from '../electron/background-update-scheduler.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function fixture({ enabled = true, lastCheckedAt = null, random = 0 } = {}) {
  const preferences = { enabled, lastCheckedAt };
  const timers = new Map();
  const requests = [];
  let clock = 10 * HOUR;
  let ident = 0;

  const scheduler = createBackgroundUpdateScheduler({
    readPreferences: () => preferences,
    check: () => new Promise((resolve, reject) => {
      requests.push({
        resolve() {
          preferences.lastCheckedAt = clock;
          resolve();
        },
        reject,
      });
    }),
    now: () => clock,
    random: () => random,
    setTimer: (fn, delay) => {
      const id = ++ident;
      timers.set(id, { fn, at: clock + delay });
      return id;
    },
    clearTimer: id => { timers.delete(id); },
  });

  function advance(ms) {
    clock += ms;
    for (const [id, timer] of timers) {
      if (timer.at <= clock) {
        timers.delete(id);
        timer.fn();
      }
    }
  }

  return {
    scheduler,
    preferences,
    requests,
    advance,
    now: () => clock,
    nextDelay: () => timers.size ? Math.min(...Array.from(timers.values(), item => item.at - clock)) : null,
    timerCount: () => timers.size,
  };
}

test('启动随机错峰；定时约四小时，同轮唤醒只发一次', async () => {
  const f = fixture({ random: .5 });
  f.scheduler.start();
  assert.equal(f.nextDelay(), 30_000);
  f.advance(29_999);
  assert.equal(f.requests.length, 0);
  f.advance(1);
  assert.equal(f.requests.length, 1);
  f.scheduler.wake();
  f.scheduler.refresh();
  assert.equal(f.requests.length, 1);
  assert.equal(f.timerCount(), 0);

  f.requests[0].resolve();
  await Promise.resolve();
  assert.equal(f.nextDelay(), AUTO_UPDATE_CHECK_INTERVAL_MS + MINUTE);
  f.advance(AUTO_UPDATE_CHECK_INTERVAL_MS - 1);
  f.scheduler.wake();
  assert.equal(f.nextDelay(), MINUTE + 1);
  f.advance(1);
  f.scheduler.wake();
  f.scheduler.wake();
  assert.equal(f.timerCount(), 1);
  assert.equal(f.nextDelay(), 15_000);
  f.advance(15_000);
  assert.equal(f.requests.length, 2);
  f.scheduler.dispose();
});

test('连续失败指数退避，从 15 分钟递增至 4 小时，唤醒不绕开冷却', async () => {
  const f = fixture();
  f.scheduler.start();
  f.advance(15_000);
  for (const [index, minutes] of [15, 30, 60, 120, 240, 240].entries()) {
    assert.equal(f.requests.length, index + 1);
    f.requests[index].reject(new Error('feed unavailable'));
    await Promise.resolve();
    assert.equal(f.nextDelay(), minutes * MINUTE);
    f.scheduler.wake();
    assert.equal(f.nextDelay(), minutes * MINUTE);
    f.advance(minutes * MINUTE);
  }
  f.requests.at(-1).resolve();
  await Promise.resolve();
  assert.equal(f.nextDelay(), 4 * HOUR);
  f.scheduler.dispose();
});

test('手动检查成功后刷新调度；关闭和销毁都会取消任务', async () => {
  const f = fixture({ enabled: false });
  f.scheduler.start();
  f.scheduler.wake();
  assert.equal(f.nextDelay(), null);

  f.preferences.enabled = true;
  f.scheduler.refresh();
  assert.equal(f.nextDelay(), 0);
  f.advance(0);
  assert.equal(f.requests.length, 1);
  f.requests[0].reject(new Error('feed unavailable'));
  await Promise.resolve();
  assert.equal(f.nextDelay(), 15 * MINUTE);

  f.preferences.lastCheckedAt = f.now();
  f.scheduler.refresh();
  assert.equal(f.nextDelay(), 4 * HOUR);
  f.preferences.enabled = false;
  f.scheduler.refresh();
  assert.equal(f.nextDelay(), null);
  f.advance(4 * HOUR);
  assert.equal(f.requests.length, 1);
  f.preferences.enabled = true;
  f.scheduler.refresh();
  f.advance(0);
  assert.equal(f.requests.length, 2);
  f.scheduler.dispose();
  f.requests[1].resolve();
  await Promise.resolve();
  f.scheduler.start();
  f.scheduler.wake();
  assert.equal(f.nextDelay(), null);
});

test('最近查过的启动不重复请求；未成功检查过时向后校时不致永久停查', () => {
  const fresh = fixture({ lastCheckedAt: 9 * HOUR });
  fresh.scheduler.start();
  assert.equal(fresh.nextDelay(), 3 * HOUR);
  fresh.scheduler.dispose();

  const future = fixture({ lastCheckedAt: 11 * HOUR });
  future.scheduler.start();
  assert.equal(future.nextDelay(), 15_000);
  future.advance(15_000);
  assert.equal(future.requests.length, 1);
  future.scheduler.dispose();
});
