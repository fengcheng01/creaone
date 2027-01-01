type StorageReader = Pick<Storage, "getItem">;
type StorageWriter = Pick<Storage, "setItem">;

const VERSION = "v1";
const SLOT_PATTERN = /^[a-z][a-z0-9-]*$/u;

export function sessionPanelStorageKey(sessionId: string, slot: string): string {
  if (!sessionId || !SLOT_PATTERN.test(slot)) throw new Error("无效的会话面板状态键");
  return "creaone.session-ui." + VERSION + "." + encodeURIComponent(sessionId) + "." + slot;
}

export function readSessionPanelState<T>(
  storage: StorageReader,
  sessionId: string,
  slot: string,
  fallback: T,
  validate?: (value: unknown) => value is T,
): T {
  try {
    const raw = storage.getItem(sessionPanelStorageKey(sessionId, slot));
    if (raw === null) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (validate && !validate(parsed)) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
}

export function writeSessionPanelState<T>(
  storage: StorageWriter,
  sessionId: string,
  slot: string,
  value: T,
): void {
  try {
    storage.setItem(sessionPanelStorageKey(sessionId, slot), JSON.stringify(value));
  } catch {
    // 存储配额或隐私模式不可用时保留本次内存状态。
  }
}

export type ScopedCollectionCursor = { sessionId: string; count: number };

/**
 * 计算按会话恢复的多项选择索引是否需要校正。
 * 切会话或列表尚未加载时保留已保存索引；同一会话新增条目时跟随到最新一项。
 * 返回 null 表示当前索引仍然有效，无需写入状态。
 */
export function reconcileScopedCollectionIndex(
  previous: ScopedCollectionCursor | null,
  sessionId: string,
  count: number,
  selected: number,
  preserveOnFirstLoad = true,
): number | null {
  if (count <= 0) return null;
  const inRange = Number.isInteger(selected) && selected >= 0 && selected < count;
  const sameSession = Boolean(previous && previous.sessionId === sessionId);
  if (sameSession && previous!.count > 0 && count > previous!.count) return count - 1;
  if ((!sameSession || previous!.count === 0) && !preserveOnFirstLoad) return count - 1;
  if (!inRange) return count - 1;
  return null;
}
