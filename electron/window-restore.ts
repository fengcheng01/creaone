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

/**
 * 解析 Windows 最小化恢复实验模式；在未完成 Windows 实机对照采样前默认回退至安全基线 a0。
 * 实验组严格遵循“一组只改一项”：
 * - a0（默认）：默认后台节流 + setImmediate 延后重绘；
 * - a1：仅关闭 Windows 工作台后台节流（托盘隐藏时恢复），保留 setImmediate 延后重绘；
 * - a2：默认后台节流 + restore 同步请求重绘一次；
 * - a3：默认后台节流 + 不额外强制重绘。
 */
export function normalizeWinRestoreMode(value: unknown): WinRestoreMode {
  if (value === 'a0' || value === 'a1' || value === 'a2' || value === 'a3') return value;
  return 'a0';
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
    if (options.mode === 'a2') {
      // a2：保持默认节流，仅把重绘时机改为 restore 同步请求一次。
      options.invalidate();
      emitDiag('invalidate');
      return;
    }
    // a0 / a1：保留原 setImmediate 延后重绘，确保 a1 只改变后台节流这一项变量。
    clearPendingInvalidate();
    pendingImmediate = schedule(() => {
      pendingImmediate = undefined;
      if (!isAlive()) return;
      options.invalidate();
      emitDiag('invalidate');
    });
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
