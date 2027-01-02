/**
 * 通用共享滑动指示器 Hook
 * 仅在激活项变化或容器尺寸变更时测量一次，空闲态零定时器与零 rAF。
 */
import { useLayoutEffect, useState, type CSSProperties, type DependencyList, type RefObject } from "react";
import { buildSlidingContainerProps, computeSlidingIndicatorMetrics } from "../utils/slidingIndicator";

export interface SlidingIndicatorState {
  left: number;
  width: number;
  ready: boolean;
  visible: boolean;
}

/** 转为可直接展开到容器节点上的 React props（零额外子节点侵入）。 */
export function slidingContainerProps(state: SlidingIndicatorState): {
  "data-indicator-ready": "true" | "false";
  "data-indicator-visible": "true" | "false";
  style: CSSProperties;
} {
  const props = buildSlidingContainerProps(state);
  return {
    "data-indicator-ready": props["data-indicator-ready"] as "true" | "false",
    "data-indicator-visible": props["data-indicator-visible"] as "true" | "false",
    style: props.style as CSSProperties,
  };
}

export function useSlidingIndicator(
  containerRef: RefObject<HTMLElement | null>,
  activeSelector: string,
  deps: DependencyList,
): SlidingIndicatorState {
  const [state, setState] = useState<SlidingIndicatorState>({
    left: 0,
    width: 0,
    ready: false,
    visible: false,
  });

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const measure = (markReady: boolean) => {
      const target = container.querySelector<HTMLElement>(activeSelector);
      if (!target) {
        setState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const next = computeSlidingIndicatorMetrics(
        target.offsetLeft,
        target.offsetWidth,
        markReady,
      );
      if (!next) {
        setState((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      setState((prev) => {
        if (
          prev.left === next.left &&
          prev.width === next.width &&
          prev.ready === (markReady || prev.ready) &&
          prev.visible
        ) {
          return prev;
        }
        return {
          left: next.left,
          width: next.width,
          ready: markReady || prev.ready,
          visible: true,
        };
      });
    };

    measure(state.ready);
    let rafId = 0;
    if (!state.ready) {
      rafId = requestAnimationFrame(() => measure(true));
    }

    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => measure(true));
    observer?.observe(container);
    for (const child of container.children) {
      observer?.observe(child);
    }
    const activeTarget = container.querySelector<HTMLElement>(activeSelector);
    if (activeTarget) observer?.observe(activeTarget);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef, activeSelector, ...deps]);

  return state;
}
