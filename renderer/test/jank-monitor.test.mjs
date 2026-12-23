import assert from "node:assert/strict";
import test from "node:test";
import { JankSampler } from "../src/utils/jankMonitor.ts";

test("渲染线程卡顿采样只上报超过阈值的长任务与帧间隔并限制频率", () => {
  const samples = [];
  let now = 0;
  const sampler = new JankSampler({
    thresholdMs: 200,
    cooldownMs: 1000,
    now: () => now,
    report: sample => samples.push(sample),
  });
  assert.equal(sampler.sample("long-task", 120), false);
  assert.equal(sampler.sample("long-task", 783.24), true);
  assert.deepEqual(samples[0], { kind: "long-task", durationMs: 783.2, thresholdMs: 200 });
  assert.equal(sampler.sample("long-task", 350, (now = 500)), false);
  assert.equal(sampler.sample("long-task", 350, (now = 1001)), true);
  assert.equal(sampler.sample("animation-frame", 240, (now = 1100)), true);
  assert.equal(sampler.sample("animation-frame", 240, (now = 1200)), false);
  assert.equal(samples.length, 3);
  assert.equal(samples[2].kind, "animation-frame");
});

test("渲染线程卡顿采样丢弃非有限值和后台恢复级别的异常帧间隔", () => {
  const samples = [];
  const sampler = new JankSampler({ report: sample => samples.push(sample) });
  for (const value of [NaN, Infinity, -1, 11 * 60 * 1000]) {
    assert.equal(sampler.sample("animation-frame", value, 0), false);
  }
  assert.equal(samples.length, 0);
});
