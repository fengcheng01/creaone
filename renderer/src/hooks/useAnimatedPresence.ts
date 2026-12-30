/**
 * 轻量退场过渡 Hook（零依赖，仅用于下拉菜单与普通弹层的短时收尾动画）。
 *
 * 原则：
 * - 打开时立即清除退场定时器，保证快速反向开关零滞后、不闪烁；
 * - 关闭时若处于减少动态效果模式或无 DOM 环境，立即卸载；
 * - 否则维持 closing 状态 exitMs（默认 115ms），配合 CSS `pointer-events: none` 确保不拦截后续点击；
 * - 严禁用于审批提示条、流式正文、代码块、长列表或实时统计数值。
 */

import { useEffect, useRef, useState } from "react";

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
}

export function useAnimatedPresence(open: boolean, exitMs = 115): AnimatedPresenceState {
  const [closing, setClosing] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasOpenRef = useRef(open);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    if (open) {
      clearTimer();
      wasOpenRef.current = true;
      setClosing(false);
      return;
    }

    // 仅在由打开切向关闭且未开启减少动态效果时进入短退场状态。
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      if (exitMs <= 0 || isReducedMotionPreferred()) {
        clearTimer();
        setClosing(false);
        return;
      }
      setClosing(true);
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setClosing(false);
      }, exitMs);
    }

    return clearTimer;
  }, [open, exitMs]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  if (open) return { mounted: true, state: "open" };
  return { mounted: closing, state: "closing" };
}
