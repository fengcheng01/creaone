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
