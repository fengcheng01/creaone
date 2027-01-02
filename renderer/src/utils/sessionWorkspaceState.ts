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

export interface FirstVisitRightTabContext<T extends string> {
  /** 明确工具定位请求的目标面板（如本轮变更/表格直达），优先于一切默认落点。 */
  explicitTab?: T | null;
  /** 当前会话场景配置的默认右栏。 */
  sceneDefaultTab?: T | null;
  /** 该默认右栏是否为用户主动配置（自定义场景或改过内置默认）；出厂默认不覆盖概览。 */
  sceneDefaultConfigured?: boolean;
}

/**
 * 首次访问某会话时的右栏落点，优先级：
 * 明确工具定位请求 > 本会话已存选择 > 用户主动配置的场景默认面板 > 产品默认值概览。
 * 普通会话（内置场景出厂默认）落概览，不继承上个会话的标签，
 * 也不把默认落点落盘冒充该会话的选择。
 */
export function resolveFirstVisitRightTab<T extends string>(
  stored: T | null,
  context: FirstVisitRightTabContext<T> = {},
): T | "overview" {
  if (context.explicitTab) return context.explicitTab;
  if (stored) return stored;
  if (context.sceneDefaultConfigured && context.sceneDefaultTab) return context.sceneDefaultTab;
  return "overview";
}

/**
 * 场景默认右栏是否为用户主动配置：自定义场景由用户创建并选定面板；
 * 内置场景只有改过出厂默认面板才算主动配置，仅改指令等其他字段不算。
 */
export function isUserConfiguredSceneDefault(
  scene: { isBuiltin?: boolean; defaultRightTab: string } | undefined,
  builtinDefaultTab: string | undefined,
): boolean {
  if (!scene) return false;
  // 只有明确标记为自定义场景才算主动配置；isBuiltin 未知时不默认成已配置，
  // 回退到与出厂默认面板比对。
  if (scene.isBuiltin === false) return true;
  return builtinDefaultTab !== undefined && scene.defaultRightTab !== builtinDefaultTab;
}

/** 首次访问的右栏宽度：无存档返回 null（用默认宽度），不沿用上个会话宽度。 */
export function resolveFirstVisitPanelWidth(stored: number | null): number | null {
  return stored !== null && Number.isFinite(stored) && stored > 0 ? stored : null;
}

type StorageEnumerator = Pick<Storage, "length" | "key" | "removeItem">;

/**
 * 删除会话时清理其全部 session-ui 键与按会话右栏宽度键，避免只增不删无界增长。
 * 只删该会话前缀的键，不误伤其他会话；存储不可用时返回 0 不抛错。
 */
export function clearSessionPanelState(storage: StorageEnumerator, sessionId: string): number {
  if (!sessionId) return 0;
  const prefix = "creaone.session-ui." + VERSION + "." + encodeURIComponent(sessionId) + ".";
  const widthKey = "creaone:right-panel-width:" + encodeURIComponent(sessionId);
  let removed = 0;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && (key.startsWith(prefix) || key === widthKey)) keys.push(key);
    }
    for (const key of keys) {
      storage.removeItem(key);
      removed += 1;
    }
  } catch {
    // 存储不可用时不阻断删会话主流程。
  }
  return removed;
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
