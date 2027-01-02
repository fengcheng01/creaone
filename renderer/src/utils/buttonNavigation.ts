import type { KeyboardEvent } from "react";

export interface ButtonNavigationNode {
  tagName: string;
  children: ArrayLike<ButtonNavigationNode>;
  disabled?: boolean;
  hidden?: boolean;
  getAttribute?: (name: string) => string | null;
}

/**
 * 收集当前按钮组内可参与方向键移动的按钮。包装层里的触发器可以进入循环，
 * 触发器展开的菜单子树不混入同层顺序，避免“更多”菜单项抢占主标签位置。
 */
export function collectNavigableButtons<T extends ButtonNavigationNode>(root: T): T[] {
  const buttons: T[] = [];
  const visit = (node: T) => {
    const hiddenAttribute = typeof node.getAttribute === "function"
      ? node.getAttribute("hidden")
      : null;
    const role = node.getAttribute?.("role")?.toLowerCase();
    const hidden = Boolean(node.hidden) || hiddenAttribute !== null;
    if (node !== root && (role === "menu" || hidden)) return;
    if (node.tagName.toLowerCase() === "button" && !node.disabled && !hidden &&
      node.getAttribute?.("aria-disabled")?.toLowerCase() !== "true") {
      buttons.push(node);
    }
    for (let index = 0; index < node.children.length; index++) visit(node.children[index] as T);
  };
  visit(root);
  return buttons;
}

/**
 * 只移动焦点，Enter / Space 交给原生按钮。避免方向键触发请求或丢弃编辑。
 * 横向按钮组用左右键，纵向菜单用上下键；两者都支持 Home/End 并循环。
 */
export function focusAdjacentButton(
  event: KeyboardEvent<HTMLElement>,
  orientation: "horizontal" | "vertical" = "horizontal",
) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey ||
    event.ctrlKey || event.metaKey || event.shiftKey) return;
  const forwardKey = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
  const backwardKey = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
  if (![backwardKey, forwardKey, "Home", "End"].includes(event.key)) return;
  const buttons = collectNavigableButtons(event.currentTarget);
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (index < 0 || buttons.length === 0) return;
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
    : (index + (event.key === forwardKey ? 1 : -1) + buttons.length) % buttons.length;
  event.preventDefault();
  event.stopPropagation();
  buttons[next].focus();
}
