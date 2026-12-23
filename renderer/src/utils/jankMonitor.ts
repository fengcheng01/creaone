import type { RendererJankSample } from "../types/contract";

export const RENDERER_JANK_THRESHOLD_MS = 200;
export const RENDERER_JANK_COOLDOWN_MS = 10_000;
export const MAX_REPORTABLE_JANK_MS = 10 * 60 * 1000;
const MAX_ANIMATION_FRAME_GAP_MS = 60_000;

export interface JankSamplerOptions {
  thresholdMs?: number;
  cooldownMs?: number;
  now?: () => number;
  report(sample: RendererJankSample): void;
}

/** 合并同一类卡顿并限制上报频率，避免一次长任务在连续帧中重复刷屏。 */
export class JankSampler {
  private readonly thresholdMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly report: (sample: RendererJankSample) => void;
  private readonly lastReportAt: Record<RendererJankSample["kind"], number> = {
    "long-task": -Infinity,
    "animation-frame": -Infinity,
  };

  constructor(options: JankSamplerOptions) {
    this.thresholdMs = Math.max(1, options.thresholdMs ?? RENDERER_JANK_THRESHOLD_MS);
    this.cooldownMs = Math.max(0, options.cooldownMs ?? RENDERER_JANK_COOLDOWN_MS);
    this.now = options.now ?? (() => performance.now());
    this.report = options.report;
  }

  sample(kind: RendererJankSample["kind"], durationMs: number, now = this.now()): boolean {
    if (!Number.isFinite(durationMs) || durationMs < this.thresholdMs || durationMs > MAX_REPORTABLE_JANK_MS) {
      return false;
    }
    if (now - this.lastReportAt[kind] < this.cooldownMs) return false;
    this.lastReportAt[kind] = now;
    this.report({
      kind,
      durationMs: Math.round(durationMs * 10) / 10,
      thresholdMs: this.thresholdMs,
    });
    return true;
  }
}

/** 安装渲染线程卡顿观测：长任务 + 可见期间的帧间隔，不采集任何正文或路径。 */
export function installRendererJankMonitor(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const sampler = new JankSampler({
    report: sample => window.creaoneHost?.reportJank?.(sample),
  });
  const active = () => document.visibilityState === "visible";
  const cleanups: Array<() => void> = [];

  if (typeof PerformanceObserver !== "undefined") {
    try {
      const observer = new PerformanceObserver(list => {
        if (!active()) return;
        for (const entry of list.getEntries()) sampler.sample("long-task", entry.duration);
      });
      observer.observe({ type: "longtask", buffered: false });
      cleanups.push(() => observer.disconnect());
    } catch {
      // 当前 Chromium 不支持 longtask 时仍保留帧间隔检测。
    }
  }

  let frame = 0;
  let lastFrameAt: number | null = null;
  const resetFrame = () => {
    lastFrameAt = null;
  };
  const tick = (timestamp: number) => {
    frame = requestAnimationFrame(tick);
    if (!active()) {
      lastFrameAt = null;
      return;
    }
    if (lastFrameAt !== null) {
      const gap = timestamp - lastFrameAt;
      if (gap <= MAX_ANIMATION_FRAME_GAP_MS) sampler.sample("animation-frame", gap);
    }
    lastFrameAt = timestamp;
  };
  frame = requestAnimationFrame(tick);
  document.addEventListener("visibilitychange", resetFrame);
  window.addEventListener("pageshow", resetFrame);
  window.addEventListener("blur", resetFrame);
  cleanups.push(() => {
    cancelAnimationFrame(frame);
    document.removeEventListener("visibilitychange", resetFrame);
    window.removeEventListener("pageshow", resetFrame);
    window.removeEventListener("blur", resetFrame);
  });

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
