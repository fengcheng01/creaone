export interface TrayLowMemoryOptions {
  /** 返回 false 表示渲染层未确认保存完成，本轮不释放窗口。 */
  prepare(): boolean | Promise<boolean>;
  suspend(): void | Promise<void>;
  canSuspend(): boolean;
  onError?(error: unknown): void;
}

export interface TrayLowMemoryController {
  /** 重新开始隐藏计时，已有计时会被取消。 */
  schedule(delayMs: number): void;
  /** 取消尚未执行的释放，不改变当前是否已经释放。 */
  cancel(): void;
  /** 窗口重新可见或应用退出时恢复为活跃状态。 */
  resume(): void;
  dispose(): void;
  readonly scheduled: boolean;
  readonly suspended: boolean;
}

/**
 * 管理“隐藏一段时间后释放工作台渲染进程”的计时与竞态。
 * 真正释放前再次检查窗口状态，避免保存期间用户重新唤起后误销毁。
 */
export function createTrayLowMemoryController(options: TrayLowMemoryOptions): TrayLowMemoryController {
  let timer: NodeJS.Timeout | undefined;
  let generation = 0;
  let disposed = false;
  let preparing = false;
  let suspended = false;

  const cancel = () => {
    generation += 1;
    if (timer) clearTimeout(timer);
    timer = undefined;
  };

  return {
    get scheduled() {
      return timer !== undefined || preparing;
    },
    get suspended() {
      return suspended;
    },
    schedule(delayMs) {
      cancel();
      if (disposed || suspended || !Number.isFinite(delayMs) || delayMs <= 0) return;
      const token = generation;
      timer = setTimeout(() => {
        timer = undefined;
        if (disposed || suspended || preparing || token !== generation || !options.canSuspend()) return;
        preparing = true;
        void Promise.resolve()
          .then(() => options.prepare())
          .then(async ready => {
            if (!ready || disposed || suspended || token !== generation || !options.canSuspend()) return;
            await options.suspend();
            suspended = true;
          })
          .catch(error => options.onError?.(error))
          .finally(() => { preparing = false; });
      }, delayMs);
      timer.unref();
    },
    cancel,
    resume() {
      cancel();
      suspended = false;
    },
    dispose() {
      disposed = true;
      cancel();
    },
  };
}
