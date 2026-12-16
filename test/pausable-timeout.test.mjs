import assert from 'node:assert/strict';
import test from 'node:test';
import { PausableTimeout } from '../src/runtime/pausable-timeout.ts';

function fakeClock() {
  let time = 0;
  let sequence = 0;
  const timers = new Map();
  return {
    now: () => time,
    setTimeout(callback, delay) {
      const id = ++sequence;
      timers.set(id, { at: time + delay, callback });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const target = time + ms;
      while (true) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        const [id, timer] = next;
        timers.delete(id);
        time = timer.at;
        timer.callback();
      }
      time = target;
    },
  };
}

test('暂停期间不消耗总时限，恢复后只补剩余额度，嵌套暂停与重置保持正确', () => {
  const clock = fakeClock();
  let timeouts = 0;
  const timeout = new PausableTimeout(100, () => { timeouts++; }, clock);
  timeout.start();
  clock.advance(35);
  timeout.pause();
  timeout.pause();
  clock.advance(1_000);
  timeout.resume();
  clock.advance(30);
  assert.equal(timeouts, 0);
  timeout.resume();
  clock.advance(64);
  assert.equal(timeouts, 0);
  clock.advance(1);
  assert.equal(timeouts, 1);

  const idle = new PausableTimeout(50, () => { timeouts++; }, clock);
  idle.start();
  clock.advance(40);
  idle.reset();
  clock.advance(49);
  assert.equal(timeouts, 1);
  clock.advance(1);
  assert.equal(timeouts, 2);
});
