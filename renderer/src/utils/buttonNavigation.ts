import type { KeyboardEvent } from "react";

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
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(
    ":scope > button:enabled:not([hidden]):not([aria-disabled=true])"
  ));
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (index < 0 || buttons.length === 0) return;
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
    : (index + (event.key === forwardKey ? 1 : -1) + buttons.length) % buttons.length;
  event.preventDefault();
  event.stopPropagation();
  buttons[next].focus();
}
