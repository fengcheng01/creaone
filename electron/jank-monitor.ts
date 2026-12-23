import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { RendererJankSample } from '../src/shared/contract.ts';

export interface EventLoopDelayHistogram {
  enable(): void;
  disable(): void;
  reset(): void;
  readonly max: number;
  readonly mean: number;
}

export interface MainJankSample {
  durationMs: number;
  thresholdMs: number;
  windowMs: number;
}

export interface MainJankMonitorOptions {
  thresholdMs?: number;
  intervalMs?: number;
  cooldownMs?: number;
  now?: () => number;
  histogram?: EventLoopDelayHistogram;
  onJank(sample: MainJankSample): void;
}

/** 采样主进程事件循环阻塞；每段窗口只保留峰值，并按冷却时间限制日志频率。 */
export class MainEventLoopJankMonitor {
  private readonly histogram: EventLoopDelayHistogram;
  private readonly onJank: (sample: MainJankSample) => void;
  private readonly thresholdMs: number;
  private readonly intervalMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private lastReportAt = -Infinity;

  constructor(options: MainJankMonitorOptions) {
    this.onJank = options.onJank;
    this.thresholdMs = Math.max(1, options.thresholdMs ?? 200);
    this.intervalMs = Math.max(10, options.intervalMs ?? 1000);
    this.cooldownMs = Math.max(0, options.cooldownMs ?? 30_000);
    this.now = options.now ?? Date.now;
    this.histogram = options.histogram ?? monitorEventLoopDelay({ resolution: 20 });
  }

  start(): void {
    if (this.timer) return;
    this.histogram.enable();
    this.histogram.reset();
    this.timer = setInterval(() => this.sample(), this.intervalMs);
    this.timer.unref?.();
  }

  sample(now = this.now()): void {
    const maxNs = this.histogram.max;
    this.histogram.reset();
    const durationMs = maxNs / 1_000_000;
    if (!Number.isFinite(durationMs) || durationMs < this.thresholdMs) return;
    if (now - this.lastReportAt < this.cooldownMs) return;
    this.lastReportAt = now;
    this.onJank({
      durationMs: Math.round(durationMs * 10) / 10,
      thresholdMs: this.thresholdMs,
      windowMs: this.intervalMs,
    });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.histogram.disable();
  }
}

const MAX_RENDERER_JANK_MS = 10 * 60 * 1000;
const MAX_JANK_THRESHOLD_MS = 60 * 1000;

/** 只接受预定义类型与合理耗时，丢弃所有附加字段，避免把正文或路径写入诊断日志。 */
export function normalizeRendererJank(raw: unknown): RendererJankSample | null {
  if (!raw || typeof raw !== 'object') return null;
  const sample = raw as Partial<RendererJankSample>;
  if (sample.kind !== 'long-task' && sample.kind !== 'animation-frame') return null;
  if (typeof sample.durationMs !== 'number' || !Number.isFinite(sample.durationMs) ||
    sample.durationMs < 0 || sample.durationMs > MAX_RENDERER_JANK_MS) return null;
  if (typeof sample.thresholdMs !== 'number' || !Number.isFinite(sample.thresholdMs) ||
    sample.thresholdMs <= 0 || sample.thresholdMs > MAX_JANK_THRESHOLD_MS) return null;
  if (sample.durationMs < sample.thresholdMs) return null;
  return { kind: sample.kind, durationMs: sample.durationMs, thresholdMs: sample.thresholdMs };
}
