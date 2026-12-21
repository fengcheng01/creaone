export interface ResumeCoalescerOptions {
  mergeWindowMs?: number;
  deferredDelayMs?: number;
  now?: () => number;
  schedule?: (fn: () => void, delayMs: number) => unknown;
  cancel?: (handle: unknown) => void;
  onImmediate: (sessionId: string) => void;
  onDeferred?: (sessionId: string) => void;
}

export interface ResumeRefreshCoalescer {
  trigger(sessionId: string, source: "focus" | "visibility" | "host", windowSeq?: number): boolean;
  dispose(): void;
}

/**
 * 合并同一轮恢复窗口时连续触发的 focus、visibilitychange 与宿主 visible 事件：
 * - 审批与轮次输入优先立即同步；
 * - 引擎列表等低优先级刷新延后执行；
 * - 超出合并窗或失焦后的新焦点信号仍正常刷新。
 */
export function createResumeRefreshCoalescer(options: ResumeCoalescerOptions): ResumeRefreshCoalescer {
  const mergeWindowMs = options.mergeWindowMs ?? 250;
  const deferredDelayMs = options.deferredDelayMs ?? 300;
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? ((fn, delay) => setTimeout(fn, delay));
  const cancel = options.cancel ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let lastSessionId: string | null = null;
  let lastWindowSeq: number | undefined;
  let lastTriggerAt = Number.NEGATIVE_INFINITY;
  let deferredTimer: unknown;
  let disposed = false;

  const clearDeferred = () => {
    if (deferredTimer === undefined) return;
    const handle = deferredTimer;
    deferredTimer = undefined;
    cancel(handle);
  };

  return {
    trigger(sessionId, source, windowSeq) {
      if (disposed) return false;
      const currentTime = now();
      const sameRound = lastSessionId === sessionId
        && (currentTime - lastTriggerAt) < mergeWindowMs
        && (
          (windowSeq !== undefined && lastWindowSeq !== undefined && windowSeq === lastWindowSeq)
          || source !== "focus"
        );
      if (sameRound) return false;

      lastSessionId = sessionId;
      lastWindowSeq = windowSeq;
      lastTriggerAt = currentTime;
      options.onImmediate(sessionId);

      if (options.onDeferred) {
        clearDeferred();
        deferredTimer = schedule(() => {
          deferredTimer = undefined;
          if (!disposed) options.onDeferred!(sessionId);
        }, deferredDelayMs);
      }
      return true;
    },
    dispose() {
      disposed = true;
      clearDeferred();
    },
  };
}
