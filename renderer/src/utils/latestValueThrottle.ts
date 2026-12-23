export const STREAM_PREVIEW_INTERVAL_MS = 150;

export interface LatestValueThrottleOptions<T> {
  intervalMs: number;
  now: () => number;
  schedule: (callback: () => void, delayMs: number) => unknown;
  cancel: (handle: unknown) => void;
  commit: (value: T) => void;
}

export interface LatestValueThrottle<T> {
  push: (value: T) => void;
  dispose: () => void;
}

export function createLatestValueThrottle<T>(
  options: LatestValueThrottleOptions<T>,
): LatestValueThrottle<T> {
  let timer: unknown = null;
  let latest!: T;
  let committed!: T;
  let hasCommitted = false;
  let pending = false;
  let lastCommitAt = Number.NEGATIVE_INFINITY;

  const clearTimer = () => {
    if (timer === null) return;
    options.cancel(timer);
    timer = null;
  };

  const flush = () => {
    clearTimer();
    if (!pending) return;
    pending = false;
    hasCommitted = true;
    committed = latest;
    lastCommitAt = options.now();
    options.commit(latest);
  };

  return {
    push(value) {
      latest = value;
      if (hasCommitted && Object.is(value, committed)) {
        pending = false;
        clearTimer();
        return;
      }
      pending = true;
      if (timer !== null) return;
      const elapsed = options.now() - lastCommitAt;
      if (elapsed >= options.intervalMs) {
        flush();
        return;
      }
      timer = options.schedule(flush, options.intervalMs - elapsed);
    },
    dispose() {
      pending = false;
      clearTimer();
    },
  };
}
