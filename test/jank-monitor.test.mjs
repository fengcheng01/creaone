import assert from 'node:assert/strict';
import test from 'node:test';
import { MainEventLoopJankMonitor, normalizeRendererJank } from '../electron/jank-monitor.ts';

test('主进程卡顿监控按窗口峰值报告并遵守冷却时间', () => {
  const histogram = {
    max: 0, mean: 0, enabled: 0, resets: 0,
    enable() { this.enabled++; },
    disable() { this.enabled--; },
    reset() { this.resets++; },
  };
  const samples = [];
  const monitor = new MainEventLoopJankMonitor({
    thresholdMs: 200, intervalMs: 1000, cooldownMs: 5000,
    histogram, now: () => 0,
    onJank: sample => samples.push(sample),
  });
  histogram.max = 80 * 1e6;
  monitor.sample(100);
  histogram.max = 640 * 1e6;
  monitor.sample(200);
  assert.deepEqual(samples, [{ durationMs: 640, thresholdMs: 200, windowMs: 1000 }]);
  histogram.max = 900 * 1e6;
  monitor.sample(1000);
  assert.equal(samples.length, 1);
  histogram.max = 320 * 1e6;
  monitor.sample(5200);
  assert.deepEqual(samples[1], { durationMs: 320, thresholdMs: 200, windowMs: 1000 });
  assert.equal(histogram.resets, 4);
});

test('渲染线程卡顿 IPC 样本只保留合法类型与耗数字段', () => {
  assert.deepEqual(
    normalizeRendererJank({ kind: 'long-task', durationMs: 783.2, thresholdMs: 200, text: '正文', path: '/secret' }),
    { kind: 'long-task', durationMs: 783.2, thresholdMs: 200 },
  );
  for (const raw of [
    null, 'long-task', { kind: 'other', durationMs: 500, thresholdMs: 200 },
    { kind: 'long-task', durationMs: 100, thresholdMs: 200 },
    { kind: 'long-task', durationMs: NaN, thresholdMs: 200 },
    { kind: 'long-task', durationMs: Infinity, thresholdMs: 200 },
    { kind: 'long-task', durationMs: 500, thresholdMs: 0 },
    { kind: 'long-task', durationMs: 20 * 60 * 1000, thresholdMs: 200 },
  ]) assert.equal(normalizeRendererJank(raw), null);
});
