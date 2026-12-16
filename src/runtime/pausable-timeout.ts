type Clock = {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
};

const systemClock: Clock = {
  now: () => performance.now(),
  setTimeout: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return timer;
  },
  clearTimeout: handle => clearTimeout(handle),
};

/**
 * 可暂停的单调计时预算。pause/resume 可嵌套，暂停时间不消耗额度；
 * reset 用于空闲看门狗在真实活动后重新获得完整窗口。
 */
export class PausableTimeout {
  private readonly limitMs: number;
  private readonly onTimeout: () => void;
  private readonly clock: Clock;
  private remainingMs: number;
  private activeAt: number | undefined;
  private pausedCount = 0;
  private started = false;
  private expired = false;
  private handle: ReturnType<typeof setTimeout> | undefined;

  constructor(limitMs: number, onTimeout: () => void, clock: Clock = systemClock) {
    this.limitMs = limitMs;
    this.onTimeout = onTimeout;
    this.clock = clock;
    this.remainingMs = Math.max(0, limitMs);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.arm();
  }

  pause() {
    this.pausedCount++;
    if (this.pausedCount === 1) this.stopClock();
  }

  resume() {
    if (this.pausedCount > 0) this.pausedCount--;
    if (this.started && this.pausedCount === 0) this.arm();
  }

  reset() {
    this.stopClock();
    this.expired = false;
    this.remainingMs = Math.max(0, this.limitMs);
    if (!this.started) return;
    this.arm();
  }

  dispose() {
    this.stopClock();
    this.expired = true;
  }

  private consume() {
    if (this.activeAt !== undefined) {
      this.remainingMs = Math.max(0, this.remainingMs - (this.clock.now() - this.activeAt));
      this.activeAt = undefined;
    }
  }

  private stopClock() {
    this.consume();
    if (this.handle !== undefined) this.clock.clearTimeout(this.handle);
    this.handle = undefined;
  }

  private arm() {
    if (!this.started || this.pausedCount > 0 || this.expired || this.limitMs <= 0) return;
    if (this.remainingMs <= 0) {
      this.expired = true;
      this.onTimeout();
      return;
    }
    this.activeAt = this.clock.now();
    this.handle = this.clock.setTimeout(() => {
      this.handle = undefined;
      this.activeAt = undefined;
      this.remainingMs = 0;
      this.expired = true;
      this.onTimeout();
    }, this.remainingMs);
  }
}
