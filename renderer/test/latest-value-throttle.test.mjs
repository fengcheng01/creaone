import assert from "node:assert/strict";
import test from "node:test";
import {
  createLatestValueThrottle, STREAM_PREVIEW_INTERVAL_MS,
} from "../src/utils/latestValueThrottle.ts";

function fakeClock() {
  let now = 0;
  let nextHandle = 1;
  const timers = new Map();
  return {
    now: () => now,
    schedule(callback, delayMs) {
      const handle = nextHandle++;
      timers.set(handle, { callback, due: now + delayMs });
      return handle;
    },
    cancel(handle) {
      timers.delete(handle);
    },
    advance(ms) {
      now += ms;
      for (const [handle, timer] of timers) {
        if (timer.due > now) continue;
        timers.delete(handle);
        timer.callback();
      }
    },
    get pending() {
      return timers.size;
    },
  };
}

test("流式预览窗口保持在 100–200ms，快速追加只提交最后一条", () => {
  assert.ok(STREAM_PREVIEW_INTERVAL_MS >= 100 && STREAM_PREVIEW_INTERVAL_MS <= 200);
  const clock = fakeClock();
  const committed = [];
  const throttle = createLatestValueThrottle({
    intervalMs: STREAM_PREVIEW_INTERVAL_MS,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
    commit: value => committed.push(value),
  });

  throttle.push("第一段");
  assert.deepEqual(committed, ["第一段"]);

  clock.advance(20);
  throttle.push("第二段");
  throttle.push("第三段");
  clock.advance(50);
  throttle.push("第四段");
  assert.deepEqual(committed, ["第一段"]);
  assert.equal(clock.pending, 1);

  clock.advance(STREAM_PREVIEW_INTERVAL_MS - 70);
  assert.deepEqual(committed, ["第一段", "第四段"]);
  assert.equal(clock.pending, 0);
});

test("预览恢复为已显示内容时取消待提交内容，销毁后不再触发", () => {
  const clock = fakeClock();
  const committed = [];
  const throttle = createLatestValueThrottle({
    intervalMs: STREAM_PREVIEW_INTERVAL_MS,
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel,
    commit: value => committed.push(value),
  });

  throttle.push("稳定内容");
  clock.advance(20);
  throttle.push("暂时追加");
  assert.equal(clock.pending, 1);
  throttle.push("稳定内容");
  assert.equal(clock.pending, 0);
  assert.deepEqual(committed, ["稳定内容"]);

  clock.advance(10);
  throttle.push("待销毁");
  assert.equal(clock.pending, 1);
  throttle.dispose();
  clock.advance(STREAM_PREVIEW_INTERVAL_MS);
  assert.deepEqual(committed, ["稳定内容"]);
});
