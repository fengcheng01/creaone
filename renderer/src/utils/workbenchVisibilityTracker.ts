import type { WorkbenchVisibilitySnapshot, WorkbenchWindowState } from "../types/contract";

/**
 * 纯状态跟踪器：按窗口实例标识与递增序号过滤过期回包。
 * 新窗口的快照可直接接替旧窗口，同一窗口仅接受更大 seq。
 */
export class WorkbenchVisibilityTracker {
  private current: WorkbenchVisibilitySnapshot | null = null;

  accept(next: WorkbenchVisibilitySnapshot | null | undefined): boolean {
    if (!next) return false;
    if (this.current && next.windowId === this.current.windowId && next.seq <= this.current.seq) {
      return false;
    }
    this.current = next;
    return true;
  }

  getSnapshot(): WorkbenchVisibilitySnapshot | null {
    return this.current;
  }

  getState(fallbackVisible = true): WorkbenchWindowState {
    if (this.current) return this.current.state;
    return fallbackVisible ? "visible" : "minimized";
  }

  isVisible(fallbackVisible = true): boolean {
    return this.getState(fallbackVisible) === "visible";
  }
}
