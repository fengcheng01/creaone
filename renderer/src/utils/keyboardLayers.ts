export type EscapeLayer = "dialog" | "menu" | "drawer";

/**
 * Esc 逐层关闭的唯一判定：模态弹窗最先，其次浮层菜单，最后窄窗抽屉。
 * 任一层打开时 Esc 只关最上层，绝不整体吞掉（否则菜单+抽叠开时按什么都不关）。
 */
export function resolveEscapeLayer(state: {
  dialogOpen: boolean;
  menuOpen: boolean;
  drawerOpen: boolean;
}): EscapeLayer | null {
  if (state.dialogOpen) return "dialog";
  if (state.menuOpen) return "menu";
  if (state.drawerOpen) return "drawer";
  return null;
}

/**
 * 关闭窄窗抽屉后恢复焦点：触发器在抽屉打开期间处于 inert 子树中，
 * 同步 focus 会失败、焦点停留在已收起的抽屉按钮上。等渲染解除 inert
 * 后的下一帧再聚焦；仍 inert 时有限重试，目标消失则放弃不抛错。
 */
export function restoreFocusAfterRender(
  findTarget: () => { isConnected: boolean; closest: (selector: string) => unknown; focus: () => void } | null,
  schedule: (callback: () => void) => void = callback => requestAnimationFrame(callback),
  attempts = 0,
): void {
  schedule(() => {
    const target = findTarget();
    if (target?.isConnected && !target.closest("[inert]")) {
      target.focus();
      return;
    }
    if (attempts < 5) restoreFocusAfterRender(findTarget, schedule, attempts + 1);
  });
}
