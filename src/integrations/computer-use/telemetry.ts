import type { ComputerUseClockSample, ComputerUseTelemetrySummary } from '../../shared/contract.ts';

export type TelemetryCategory = 'semantic' | 'read' | 'delta' | 'visual' | 'drive';

export interface Clocks {
  wallMs: number;
  observeMs?: number;
  transportMs?: number;
  inferenceMs?: number;
  dispatchMs?: number;
  appResponseMs?: number;
  feedbackMs?: number;
  ok: boolean;
  /** 稳定原因码；不记录任何控件内容。 */
  failureReason?: string;
  staleRef?: boolean;
}

const ringSize = 256;

class Ring {
  private readonly values: number[] = [];

  push(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.values.push(Math.round(value));
    if (this.values.length > ringSize) this.values.shift();
  }

  sample(): ComputerUseClockSample {
    const sorted = [...this.values].sort((left, right) => left - right);
    const at = (ratio: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] : 0;
    return { samples: sorted.length, p50: at(0.5), p95: at(0.95) };
  }

  clear(): void {
    this.values.length = 0;
  }
}

interface CategoryStats {
  wall: Ring;
  observe: Ring;
  transport: Ring;
  inference: Ring;
  dispatch: Ring;
  appResponse: Ring;
  feedback: Ring;
  failures: number;
  staleRefs: number;
  failureReasons: Map<string, number>;
}

const categories: readonly TelemetryCategory[] = ['semantic', 'read', 'delta', 'visual', 'drive'];

function newStats(): CategoryStats {
  return {
    wall: new Ring(), observe: new Ring(), transport: new Ring(), inference: new Ring(), dispatch: new Ring(),
    appResponse: new Ring(), feedback: new Ring(), failures: 0, staleRefs: 0, failureReasons: new Map(),
  };
}

/**
 * Six Clocks 脱敏统计：observeMs、transportMs、inferenceMs、dispatchMs、appResponseMs、feedbackMs，
 * 另记端到端 wall time 与失败原因。只保留计数与分位数，不含任何窗口内容。
 * 分段含重叠异步时间，所以各段不相加冒充总耗时，wall time 单独记录。
 */
export class ComputerUseTelemetry {
  private readonly stats = new Map<TelemetryCategory, CategoryStats>(categories.map(category => [category, newStats()]));

  record(category: TelemetryCategory, clocks: Clocks): void {
    const stats = this.stats.get(category) ?? newStats();
    this.stats.set(category, stats);
    stats.wall.push(clocks.wallMs);
    for (const [ring, value] of [
      [stats.observe, clocks.observeMs], [stats.transport, clocks.transportMs], [stats.inference, clocks.inferenceMs],
      [stats.dispatch, clocks.dispatchMs], [stats.appResponse, clocks.appResponseMs], [stats.feedback, clocks.feedbackMs],
    ] as Array<[Ring, number | undefined]>) {
      if (value !== undefined) ring.push(value);
    }
    if (!clocks.ok) {
      stats.failures += 1;
      const reason = clocks.failureReason ?? 'unknown';
      stats.failureReasons.set(reason, (stats.failureReasons.get(reason) ?? 0) + 1);
    }
    if (clocks.staleRef) stats.staleRefs += 1;
  }

  summary(): ComputerUseTelemetrySummary {
    return {
      categories: categories.flatMap(category => {
        const stats = this.stats.get(category)!;
        if (stats.wall.sample().samples === 0) return [];
        return [{
          category,
          wallMs: stats.wall.sample(),
          observeMs: stats.observe.sample(),
          transportMs: stats.transport.sample(),
          inferenceMs: stats.inference.sample(),
          dispatchMs: stats.dispatch.sample(),
          appResponseMs: stats.appResponse.sample(),
          feedbackMs: stats.feedback.sample(),
          failures: stats.failures,
          staleRefs: stats.staleRefs,
        }];
      }),
    };
  }

  /** 按稳定原因码返回脱敏失败计数，独立于 summary() 以保持既有汇总契约不变。 */
  failureSummary(): Record<string, Record<string, number>> {
    const out: Record<string, Record<string, number>> = {};
    for (const category of categories) {
      const stats = this.stats.get(category)!;
      if (stats.failureReasons.size > 0) {
        out[category] = Object.fromEntries(stats.failureReasons.entries());
      }
    }
    return out;
  }

  reset(): void {
    for (const category of categories) this.stats.set(category, newStats());
  }
}
