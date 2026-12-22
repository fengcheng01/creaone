import { shouldFollowChatBottom } from "./chatScroll.ts";
export const TRAY_SNAPSHOT_STORAGE_KEY = "creaone.traySnapshot.v1";

export interface StoredChatScroll {
  sessionId: string;
  atBottom: boolean;
  messageId?: string;
  offset: number;
  scrollTop: number;
}

export interface TrayUiSnapshot {
  activeSessionId?: string;
  activeWorkspaceId?: string;
  scroll?: StoredChatScroll;
  savedAt: number;
}

export interface SnapshotStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function browserStorage(): SnapshotStorage | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis
      ? (globalThis.localStorage as SnapshotStorage)
      : null;
  } catch {
    return null;
  }
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

export function parseTraySnapshot(raw: string | null): TrayUiSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const snapshot: TrayUiSnapshot = {
      savedAt: typeof parsed.savedAt === "number" && Number.isFinite(parsed.savedAt)
        ? Math.max(0, Math.floor(parsed.savedAt))
        : 0
    };
    if (validId(parsed.activeSessionId)) snapshot.activeSessionId = parsed.activeSessionId;
    if (validId(parsed.activeWorkspaceId)) snapshot.activeWorkspaceId = parsed.activeWorkspaceId;
    const rawScroll = parsed.scroll;
    if (rawScroll && typeof rawScroll === "object" && !Array.isArray(rawScroll)) {
      const scroll = rawScroll as Record<string, unknown>;
      if (validId(scroll.sessionId) && typeof scroll.atBottom === "boolean") {
        snapshot.scroll = {
          sessionId: scroll.sessionId,
          atBottom: scroll.atBottom,
          offset: typeof scroll.offset === "number" && Number.isFinite(scroll.offset) ? scroll.offset : 0,
          scrollTop: typeof scroll.scrollTop === "number" && Number.isFinite(scroll.scrollTop)
            ? Math.max(0, scroll.scrollTop)
            : 0
        };
        if (validId(scroll.messageId)) snapshot.scroll.messageId = scroll.messageId;
      }
    }
    return snapshot;
  } catch {
    return null;
  }
}

export function readTraySnapshot(storage = browserStorage()): TrayUiSnapshot | null {
  if (!storage) return null;
  try { return parseTraySnapshot(storage.getItem(TRAY_SNAPSHOT_STORAGE_KEY)); }
  catch { return null; }
}

export function patchTraySnapshot(
  patch: Partial<Omit<TrayUiSnapshot, "savedAt">>,
  storage = browserStorage()
): TrayUiSnapshot | null {
  if (!storage) return null;
  const next: TrayUiSnapshot = {
    ...(readTraySnapshot(storage) ?? {}),
    ...patch,
    savedAt: Date.now()
  };
  try { storage.setItem(TRAY_SNAPSHOT_STORAGE_KEY, JSON.stringify(next)); }
  catch { return null; }
  return next;
}

export function clearTraySnapshot(storage = browserStorage()): void {
  if (!storage) return;
  try { storage.removeItem(TRAY_SNAPSHOT_STORAGE_KEY); }
  catch { /* 本机存储不可用时忽略清理失败 */ }
}

export function captureChatScroll(
  sessionId: string,
  container: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    getBoundingClientRect(): { top: number };
    querySelectorAll(selector: string): ArrayLike<{
      dataset: { messageId?: string };
      getBoundingClientRect(): { top: number; bottom: number };
    }>;
  }
): StoredChatScroll {
  const atBottom = shouldFollowChatBottom(container.scrollHeight - container.scrollTop - container.clientHeight);
  if (atBottom) {
    return { sessionId, atBottom: true, offset: 0, scrollTop: container.scrollTop };
  }
  const rootTop = container.getBoundingClientRect().top;
  for (const node of Array.from(container.querySelectorAll("[data-message-id]"))) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom <= rootTop) continue;
    const messageId = node.dataset.messageId;
    if (!messageId) continue;
    return {
      sessionId,
      atBottom: false,
      messageId,
      offset: rect.top - rootTop,
      scrollTop: container.scrollTop
    };
  }
  return { sessionId, atBottom: false, offset: 0, scrollTop: container.scrollTop };
}

export function restoreChatScroll(
  container: {
    scrollTop: number;
    scrollHeight: number;
    getBoundingClientRect(): { top: number };
    querySelectorAll(selector: string): ArrayLike<{
      dataset: { messageId?: string };
      getBoundingClientRect(): { top: number; bottom: number };
    }>;
  },
  snapshot: StoredChatScroll
): void {
  if (snapshot.atBottom) {
    container.scrollTop = container.scrollHeight;
    return;
  }
  if (snapshot.messageId) {
    const rootTop = container.getBoundingClientRect().top;
    for (const node of Array.from(container.querySelectorAll("[data-message-id]"))) {
      if (node.dataset.messageId !== snapshot.messageId) continue;
      container.scrollTop += node.getBoundingClientRect().top - rootTop - snapshot.offset;
      return;
    }
  }
  container.scrollTop = Math.min(snapshot.scrollTop, container.scrollHeight);
}
