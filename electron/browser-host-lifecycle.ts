export type HiddenWindowState = {
  destroyed: boolean;
  visible: boolean;
  interaction: number;
  handoffPending: boolean;
};

export function shouldReclaimHiddenWindow(state: HiddenWindowState) {
  return !state.destroyed && !state.visible && state.interaction === 0 && !state.handoffPending;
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
