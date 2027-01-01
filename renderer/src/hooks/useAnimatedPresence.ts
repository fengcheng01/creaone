/**
 * 轻量退场过渡 Hook（零依赖，仅用于下拉菜单与普通弹层的短时收尾动画）。
 *
 * 原则：
 * - 在 open 由 true→false 的首次渲染中同步切换为 closing，保留原 DOM 节点身份（不先卸载再重挂载）；
 * - 退场期间附加 `data-state="closing"`、`aria-hidden="true"` 与原生 `inert`，同时配合 CSS `pointer-events: none`，
 *   彻底禁用鼠标与键盘（Tab / Enter / Space）交互并移出焦点；
 * - 打开时立即取消退场定时器并切回 open，保证快速反向开关零滞后、不闪烁；
 * - 减少动态效果模式或无 DOM 环境时，关闭首帧直接卸载；
 * - 严禁用于审批提示条、流式正文、代码块、长列表或实时统计数值。
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";

export function isReducedMotionPreferred(): boolean {
  if (typeof document === "undefined") return true;
  if (document.documentElement?.dataset?.reducedMotion === "on") return true;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

export interface AnimatedPresenceState {
  mounted: boolean;
  state: "open" | "closing";
  /** 透传到退场容器的标准属性：退场期间禁用鼠标与键盘交互并标记对辅助技术隐藏。 */
  props: {
    "data-state": "open" | "closing";
    "aria-hidden"?: true;
    inert?: boolean;
  };
}

export function useAnimatedPresence(open: boolean, exitMs = 115): AnimatedPresenceState {
  const [prevOpen, setPrevOpen] = useState(open);
  const [phase, setPhase] = useState<"closed" | "open" | "closing">(open ? "open" : "closed");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 使用 render 期同步状态迁移，避免关闭时先渲染未挂载再在 effect 中补挂载播放退场动画。
  let effectivePhase = phase;
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      effectivePhase = "open";
      setPhase("open");
    } else {
      effectivePhase = exitMs <= 0 || isReducedMotionPreferred() ? "closed" : "closing";
      setPhase(effectivePhase);
    }
  }

  // Chromium 可能到下一帧才清除 inert 子树中的焦点，退场提交时立即移出。
  useLayoutEffect(() => {
    if (effectivePhase !== "closing") return;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest('[data-state="closing"][inert]')) {
      focused.blur();
    }
  }, [effectivePhase]);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    if (effectivePhase === "closing") {
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setPhase("closed");
      }, exitMs);
    } else {
      // 打开或已关闭时立刻取消遗留退场定时器，确保快速重开不会被旧定时器误卸载。
      clearTimer();
    }
    return clearTimer;
  }, [effectivePhase, exitMs]);

  const state: "open" | "closing" = effectivePhase === "closing" ? "closing" : "open";
  const mounted = effectivePhase !== "closed";
  const props: AnimatedPresenceState["props"] = state === "closing"
    ? { "data-state": "closing", "aria-hidden": true, inert: true }
    : { "data-state": "open" };
  return { mounted, state, props };
}
