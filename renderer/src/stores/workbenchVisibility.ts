import { useSyncExternalStore } from "react";
import type { WorkbenchVisibilitySnapshot, WorkbenchWindowState } from "../types/contract";
import { WorkbenchVisibilityTracker } from "../utils/workbenchVisibilityTracker";
import { composerTextStore } from "./composerDrafts";

export { WorkbenchVisibilityTracker };

const tracker = new WorkbenchVisibilityTracker();
const listeners = new Set<() => void>();
let initialized = false;

function notify() {
  for (const listener of listeners) {
    try { listener(); } catch { /* 单个订阅方异常不影响其余组件 */ }
  }
}

function applySnapshot(snapshot: WorkbenchVisibilitySnapshot | null | undefined) {
  const prevState = tracker.getState(typeof document === "undefined" ? true : !document.hidden);
  if (!tracker.accept(snapshot)) return;
  const nextState = snapshot!.state;
  if (prevState !== nextState && (nextState === "minimized" || nextState === "tray")) {
    composerTextStore.flush();
  }
  notify();
}

function ensureInitialized() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  const host = window.creaoneHost;
  // 严格先订阅再查询初值，避免初始化期间漏掉状态切换或被旧初值覆盖。
  if (host?.onWorkbenchWindowState) {
    host.onWorkbenchWindowState(applySnapshot);
  }
  if (host?.getWorkbenchWindowState) {
    void host.getWorkbenchWindowState().then(applySnapshot).catch(() => {});
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (!tracker.getSnapshot()) notify();
    });
  }
}

export function getWorkbenchWindowState(): WorkbenchWindowState {
  ensureInitialized();
  return tracker.getState(typeof document === "undefined" ? true : !document.hidden);
}

export function getWorkbenchVisibilitySnapshot(): WorkbenchVisibilitySnapshot | null {
  ensureInitialized();
  return tracker.getSnapshot();
}

export function isWorkbenchVisible(): boolean {
  return getWorkbenchWindowState() === "visible";
}

export function subscribeWorkbenchWindowState(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useWorkbenchWindowState(): WorkbenchWindowState {
  return useSyncExternalStore(
    subscribeWorkbenchWindowState,
    getWorkbenchWindowState,
    () => "visible" as WorkbenchWindowState,
  );
}
