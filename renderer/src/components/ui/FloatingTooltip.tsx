import {
  useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
  type CSSProperties, type ReactElement, type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  computeFloatingTooltipPosition,
  type TooltipPosition,
  type TooltipRect,
  type TooltipSize,
} from "../../utils/floatingTooltip";

export { computeFloatingTooltipPosition };
export type { TooltipPosition, TooltipRect, TooltipSize };

function toRect(rect: DOMRect): TooltipRect {
  return {
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

function collectObstacleRects(): TooltipRect[] {
  if (typeof document === "undefined") return [];
  const selectors = ".composer-wrap";
  const nodes = document.querySelectorAll(selectors);
  const rects: TooltipRect[] = [];
  for (const node of nodes) {
    const style = window.getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) rects.push(toRect(rect));
  }
  return rects;
}

interface FloatingTooltipProps {
  content: ReactNode;
  children: (triggerProps: {
    ref: React.RefObject<HTMLSpanElement | null>;
    "aria-describedby": string | undefined;
    onMouseEnter: () => void;
    onMouseLeave: () => void;
    onFocus: () => void;
    onBlur: () => void;
    onKeyDown: (event: React.KeyboardEvent) => void;
  }) => ReactElement;
  className?: string;
  gap?: number;
  margin?: number;
  preferredPlacement?: "top" | "bottom";
}

/**
 * 统一悬浮提示浮层：通过 Portal 挂载到 body/dialog，避免滚动容器合成层与 backdrop-filter
 * 在 Windows 高 DPI 缩放下引发的历史消息重影，并自动避让底部输入框。
 */
export function FloatingTooltip({
  content,
  children,
  className = "turn-cap-tooltip",
  gap = 6,
  margin = 8,
  preferredPlacement = "bottom",
}: FloatingTooltipProps) {
  const tooltipId = useId().replace(/:/gu, "");
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TooltipPosition>({
    left: margin,
    top: margin,
    maxHeight: 280,
    placement: preferredPlacement,
    hidden: true,
  });

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const triggerRect = toRect(trigger.getBoundingClientRect());
    const tooltip = tooltipRef.current;
    const tooltipSize: TooltipSize = tooltip
      ? {
          width: Math.ceil(tooltip.offsetWidth || tooltip.getBoundingClientRect().width || 220),
          height: Math.ceil(tooltip.offsetHeight || tooltip.getBoundingClientRect().height || 88),
        }
      : { width: 240, height: 96 };
    const viewport = {
      width: window.visualViewport?.width ?? window.innerWidth,
      height: window.visualViewport?.height ?? window.innerHeight,
    };
    const next = computeFloatingTooltipPosition({
      triggerRect,
      tooltipSize,
      viewport,
      obstacleRects: collectObstacleRects(),
      gap,
      margin,
      preferredPlacement,
    });
    if (next.hidden) {
      setOpen(false);
      return;
    }
    setPosition(prev =>
      prev.left === next.left &&
      prev.top === next.top &&
      prev.maxHeight === next.maxHeight &&
      prev.placement === next.placement &&
      prev.hidden === next.hidden
        ? prev
        : next,
    );
  }, [gap, margin, preferredPlacement]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, content, updatePosition]);

  useEffect(() => {
    if (!open) return;
    let rafId = 0;
    const schedule = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        updatePosition();
      });
    };
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    if (triggerRef.current) observer?.observe(triggerRef.current);
    if (tooltipRef.current) observer?.observe(tooltipRef.current);
    observer?.observe(document.documentElement);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
      observer?.disconnect();
    };
  }, [open, updatePosition]);

  const show = useCallback(() => setOpen(true), []);
  const hide = useCallback(() => setOpen(false), []);
  const handleKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      setOpen(false);
    }
  }, []);

  const portalHost = open && triggerRef.current
    ? triggerRef.current.closest('dialog[open], [role="dialog"][aria-modal="true"]') ?? document.body
    : typeof document !== "undefined" ? document.body : null;

  const style: CSSProperties = {
    left: position.left,
    top: position.top,
    maxHeight: position.maxHeight,
    visibility: position.hidden ? "hidden" : "visible",
  };

  return (
    <>
      {children({
        ref: triggerRef,
        "aria-describedby": open ? tooltipId : undefined,
        onMouseEnter: show,
        onMouseLeave: hide,
        onFocus: show,
        onBlur: hide,
        onKeyDown: handleKeyDown,
      })}
      {open && portalHost && createPortal(
        <div
          ref={tooltipRef}
          id={tooltipId}
          role="tooltip"
          className={`${className} is-floating is-${position.placement}`}
          style={style}
        >
          {content}
        </div>,
        portalHost,
      )}
    </>
  );
}
