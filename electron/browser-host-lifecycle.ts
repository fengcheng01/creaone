export const DEFAULT_HIDDEN_WINDOW_IDLE_MS = 5 * 60_000;
export const DEFAULT_MAX_HIDDEN_WINDOWS = 2;
export const DEFAULT_MAX_HIDDEN_MEMORY_MB = 256;

export type HiddenWindowState = {
  destroyed: boolean;
  visible: boolean;
  interaction: number;
  handoffPending: boolean;
};

export type HiddenWindowCandidate<T = unknown> = HiddenWindowState & {
  item: T;
  lastActiveAt: number;
  memoryMb?: number;
};

export type HiddenWindowBudget = {
  maxHiddenWindows: number;
  maxHiddenMemoryMb: number;
};

export function shouldReclaimHiddenWindow(state: HiddenWindowState) {
  return !state.destroyed && !state.visible && state.interaction === 0 && !state.handoffPending;
}

/** 仅对隐藏且无交互、无人工接管的空闲窗口启用后台节流。 */
export function shouldThrottleHiddenWindow(state: HiddenWindowState) {
  return !state.destroyed && !state.visible && state.interaction === 0 && !state.handoffPending;
}

/** 按 LRU 选出超出数量或内存预算的可回收隐藏窗口；可见、正在操作或人工接管中的窗口绝不回收。 */
export function selectHiddenWindowsToEvict<T>(
  candidates: readonly HiddenWindowCandidate<T>[],
  budget: HiddenWindowBudget,
): T[] {
  const maxHiddenWindows = Math.max(0, Math.trunc(budget.maxHiddenWindows));
  const maxHiddenMemoryMb = Math.max(0, budget.maxHiddenMemoryMb);
  const reclaimable = candidates
    .filter(shouldReclaimHiddenWindow)
    .sort((left, right) => left.lastActiveAt - right.lastActiveAt);

  let remainingCount = reclaimable.length;
  let remainingMemoryMb = reclaimable.reduce((sum, entry) => sum + Math.max(0, entry.memoryMb ?? 0), 0);
  const evicted: T[] = [];
  for (const entry of reclaimable) {
    const overCount = remainingCount > maxHiddenWindows;
    const overMemory = maxHiddenMemoryMb > 0 && remainingMemoryMb > maxHiddenMemoryMb;
    if (!overCount && !overMemory) break;
    evicted.push(entry.item);
    remainingCount -= 1;
    remainingMemoryMb -= Math.max(0, entry.memoryMb ?? 0);
  }
  return evicted;
}

export function markBlockedWindow(entry: { windowBlocked: boolean }) {
  entry.windowBlocked = true;
}

export function consumeBlockedWindow(entry: { windowBlocked: boolean }) {
  if (!entry.windowBlocked) return false;
  entry.windowBlocked = false;
  return true;
}

export function clearBlockedWindow(entry: { windowBlocked: boolean }) {
  entry.windowBlocked = false;
}
