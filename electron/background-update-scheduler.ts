export const AUTO_UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1_000;
const FIRST_RETRY_MS = 15 * 60 * 1_000;
const STARTUP_DELAY_MS = 15_000;
const STARTUP_JITTER_MS = 30_000;
const WAKE_JITTER_MS = 30_000;
const PERIODIC_JITTER_MS = 2 * 60 * 1_000;

export interface BackgroundUpdatePreferences {
  enabled: boolean;
  lastCheckedAt: number | null;
}

export interface BackgroundUpdateSchedulerOptions {
  readPreferences(): BackgroundUpdatePreferences;
  /** Resolve after recording a successful check; reject when the check failed. */
  check(): Promise<void>;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface BackgroundUpdateScheduler {
  start(): void;
  wake(): void;
  refresh(): void;
  dispose(): void;
}

/** One app-lifetime scheduling loop, shared by startup, timer and system/desktop wake events. */
export function createBackgroundUpdateScheduler(options: BackgroundUpdateSchedulerOptions): BackgroundUpdateScheduler {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const setTimer = options.setTimer ?? ((fn, delay) => setTimeout(fn, delay));
  const clearTimer = options.clearTimer ?? (handle => clearTimeout(handle as NodeJS.Timeout));

  let running = false;
  let disposed = false;
  let checking = false;
  let observedSuccess: number | null | undefined;
  let retryAt: number | null = null;
  let failures = 0;
  let pending: { handle: unknown; at: number; due: number } | null = null;

  const jitter = (max: number) => Math.floor(Math.max(0, Math.min(1, random())) * max);

  function cancelTimer() {
    const previous = pending;
    pending = null;
    if (previous) clearTimer(previous.handle);
  }

  function readDue() {
    const { enabled, lastCheckedAt } = options.readPreferences();
    if (lastCheckedAt !== observedSuccess) {
      observedSuccess = lastCheckedAt;
      retryAt = null;
      failures = 0;
    }
    if (!enabled) {
      retryAt = null;
      failures = 0;
      return null;
    }
    const current = now();
    if (retryAt !== null) return retryAt;
    // A wall-clock correction must not suppress future checks indefinitely.
    if (lastCheckedAt === null || !Number.isFinite(lastCheckedAt) || lastCheckedAt > current) return 0;
    return lastCheckedAt + AUTO_UPDATE_CHECK_INTERVAL_MS;
  }

  function schedule(source: 'start' | 'wake' | 'normal') {
    if (!running || disposed || checking) return;
    const current = now();
    const due = readDue();
    if (due === null) {
      cancelTimer();
      return;
    }
    if (source === 'wake' && due > current) return;
    const delay = Math.max(0, due - current) + (source === 'start' && due <= current
      ? STARTUP_DELAY_MS + jitter(STARTUP_JITTER_MS)
      : source === 'wake' ? jitter(WAKE_JITTER_MS)
      : retryAt !== null ? 0 : jitter(PERIODIC_JITTER_MS));
    const at = current + delay;
    // Repeated focus/resume events may advance a due check, but must never postpone it.
    if (pending?.due === due && pending.at <= at) return;
    cancelTimer();
    const ticket = { handle: undefined as unknown, at, due };
    pending = ticket;
    ticket.handle = setTimer(() => {
      if (pending !== ticket) return;
      pending = null;
      void run();
    }, delay);
  }

  async function run() {
    if (!running || disposed || checking) return;
    const due = readDue();
    if (due === null) return;
    if (due > now()) {
      schedule('normal');
      return;
    }
    checking = true;
    try {
      await options.check();
      retryAt = null;
      failures = 0;
    } catch {
      if (!disposed && options.readPreferences().lastCheckedAt === observedSuccess) {
        failures = Math.min(failures + 1, 5);
        retryAt = now() + Math.min(AUTO_UPDATE_CHECK_INTERVAL_MS, FIRST_RETRY_MS * 2 ** (failures - 1));
      }
    } finally {
      checking = false;
      schedule('normal');
    }
  }

  return {
    start() {
      if (running || disposed) return;
      running = true;
      schedule('start');
    },
    wake: () => schedule('wake'),
    refresh: () => schedule('normal'),
    dispose() {
      disposed = true;
      running = false;
      cancelTimer();
    },
  };
}
