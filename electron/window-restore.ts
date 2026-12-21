export type WorkbenchWindowState = 'visible' | 'minimized' | 'tray';
export type WinRestoreMode = 'a0' | 'a1' | 'a2' | 'a3';

export interface WorkbenchVisibilitySnapshot {
  windowId: number;
  state: WorkbenchWindowState;
  seq: number;
  restoreSeq: number;
}

export interface WorkbenchRestoreDiagEvent {
  windowId: number;
  seq: number;
  restoreSeq: number;
  mode: WinRestoreMode;
  event: 'create' | 'minimize' | 'restore' | 'show' | 'focus' | 'hide-to-tray' | 'before-show-from-tray' | 'invalidate' | 'throttling' | 'destroy';
  throttling: boolean;
}

export function normalizeWinRestoreMode(value: unknown): WinRestoreMode {
  if (value === 'a0' || value === 'a1' || value === 'a2' || value === 'a3') return value;
  return 'a1';
}

export interface WorkbenchRestoreControllerOptions {
  platform: NodeJS.Platform;
  mode: WinRestoreMode;
  windowId: number;
  setBackgroundThrottling(allowed: boolean): void;
  invalidate(): void;
  isDestroyed(): boolean;
  onStateChange(snapshot: WorkbenchVisibilitySnapshot): void;
  scheduleImmediate?(fn: () => void): unknown;
  cancelImmediate?(handle: unknown): void;
  onDiag?(entry: WorkbenchRestoreDiagEvent): void;
}

export interface WorkbenchRestoreController {
  initialBackgroundThrottling(): boolean;
  snapshot(): WorkbenchVisibilitySnapshot;
  onMinimize(): void;
  onRestore(): void;
  onShow(): void;
  onFocus(): void;
  onHideToTray(): void;
  onBeforeShowFromTray(): void;
  onDestroy(): void;
}

/**
 * 管理工作台窗口可见状态与 Windows 恢复绘制策略（支持 a0/a1/a2/a3 对照与回退）：
 * - 仅 Windows 工作台在 a1 下关闭后台节流，显式进入托盘隐藏时恢复节流；
 * - 窗口销毁或被替换时自动取消待执行重绘回调并忽略后续事件。
 */
export function createWorkbenchRestoreController(
  options: WorkbenchRestoreControllerOptions,
): WorkbenchRestoreController {
  const isWin = options.platform === 'win32';
  const keepAliveOnMinimize = isWin && options.mode === 'a1';
  const schedule = options.scheduleImmediate ?? (fn => setImmediate(fn));
  const cancel = options.cancelImmediate ?? (handle => clearImmediate(handle as NodeJS.Immediate));

  let state: WorkbenchWindowState = 'visible';
  let seq = 1;
  let restoreSeq = 0;
  let throttling = !keepAliveOnMinimize;
  let destroyed = false;
  let pendingImmediate: unknown;

  const isAlive = () => !destroyed && !options.isDestroyed();

  const emitDiag = (event: WorkbenchRestoreDiagEvent['event']) => {
    options.onDiag?.({
      windowId: options.windowId,
      seq,
      restoreSeq,
      mode: options.mode,
      event,
      throttling,
    });
  };

  const applyThrottling = (allowed: boolean) => {
    if (!isAlive() || throttling === allowed) return;
    throttling = allowed;
    options.setBackgroundThrottling(allowed);
    emitDiag('throttling');
  };

  const clearPendingInvalidate = () => {
    if (pendingImmediate === undefined) return;
    const handle = pendingImmediate;
    pendingImmediate = undefined;
    cancel(handle);
  };

  const snapshot = (): WorkbenchVisibilitySnapshot => ({
    windowId: options.windowId,
    state,
    seq,
    restoreSeq,
  });

  const transition = (next: WorkbenchWindowState, event: WorkbenchRestoreDiagEvent['event'], bumpRestore = false) => {
    if (!isAlive()) return;
    const changed = state !== next;
    if (!changed && !bumpRestore) return;
    state = next;
    seq += 1;
    if (bumpRestore) restoreSeq += 1;
    emitDiag(event);
    options.onStateChange(snapshot());
  };

  const requestInvalidate = () => {
    if (!isWin || !isAlive()) return;
    if (options.mode === 'a3') return;
    if (options.mode === 'a0') {
      clearPendingInvalidate();
      pendingImmediate = schedule(() => {
        pendingImmediate = undefined;
        if (!isAlive()) return;
        options.invalidate();
        emitDiag('invalidate');
      });
      return;
    }
    // a1 / a2：恢复时同步请求一次重绘，避免延后调度错过展开动画窗口。
    options.invalidate();
    emitDiag('invalidate');
  };

  emitDiag('create');

  return {
    initialBackgroundThrottling: () => !keepAliveOnMinimize,
    snapshot,
    onMinimize() {
      transition('minimized', 'minimize');
    },
    onRestore() {
      if (!isAlive()) return;
      transition('visible', 'restore', true);
      requestInvalidate();
    },
    onShow() {
      transition('visible', 'show');
    },
    onFocus() {
      transition('visible', 'focus');
    },
    onHideToTray() {
      if (!isAlive()) return;
      clearPendingInvalidate();
      transition('tray', 'hide-to-tray');
      if (keepAliveOnMinimize) applyThrottling(true);
    },
    onBeforeShowFromTray() {
      if (!isAlive()) return;
      emitDiag('before-show-from-tray');
      if (keepAliveOnMinimize) applyThrottling(false);
    },
    onDestroy() {
      if (destroyed) return;
      destroyed = true;
      clearPendingInvalidate();
      emitDiag('destroy');
    },
  };
}
