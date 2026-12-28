export interface TooltipRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TooltipSize {
  width: number;
  height: number;
}

export interface TooltipPosition {
  left: number;
  top: number;
  maxHeight: number;
  placement: "top" | "bottom";
  /** 触发元素已滚出可视区域时为 true，应自动隐藏浮层防止残留重影。 */
  hidden: boolean;
}

export interface ComputeTooltipPositionOptions {
  triggerRect: TooltipRect;
  tooltipSize: TooltipSize;
  viewport: { width: number; height: number };
  /** 需要避让的固定底部/浮层区域（例如输入框 .composer-wrap）。 */
  obstacleRects?: TooltipRect[];
  gap?: number;
  margin?: number;
  preferredPlacement?: "top" | "bottom";
}

/**
 * 计算悬浮提示框的安全屏幕坐标：
 * - 自动检测可用空间并避让底部输入框等遮挡区域；
 * - 下方空间不足时自动向上展开；
 * - 水平方向夹紧到视口安全边距内；
 * - 触发元素完全离开可视区时返回 hidden: true。
 */
export function computeFloatingTooltipPosition({
  triggerRect,
  tooltipSize,
  viewport,
  obstacleRects = [],
  gap = 6,
  margin = 8,
  preferredPlacement = "bottom",
}: ComputeTooltipPositionOptions): TooltipPosition {
  const safeViewportW = Math.max(0, viewport.width);
  const safeViewportH = Math.max(0, viewport.height);

  // 计算顶部和底部的有效可用边界（扣除与触发元素水平重叠或全宽底部输入框区域）
  let effectiveBottom = safeViewportH - margin;
  for (const rect of obstacleRects) {
    if (rect.height <= 0 || rect.width <= 0) continue;
    const overlapsHorizontally =
      rect.right > triggerRect.left &&
      rect.left < Math.max(triggerRect.right, triggerRect.left + tooltipSize.width);
    const isBottomDock = rect.top >= Math.min(triggerRect.bottom - 12, safeViewportH * 0.45);
    if (overlapsHorizontally && isBottomDock && rect.top - gap < effectiveBottom) {
      effectiveBottom = rect.top - gap;
    }
  }
  effectiveBottom = Math.max(margin, effectiveBottom);

  const outOfView =
    triggerRect.bottom <= 0 ||
    triggerRect.top >= effectiveBottom + gap ||
    triggerRect.right <= 0 ||
    triggerRect.left >= safeViewportW;

  const spaceBelow = Math.max(0, effectiveBottom - (triggerRect.bottom + gap));
  const spaceAbove = Math.max(0, triggerRect.top - gap - margin);
  const neededH = Math.max(0, tooltipSize.height);

  let placement: "top" | "bottom" = preferredPlacement;
  if (preferredPlacement === "bottom") {
    if (spaceBelow < neededH && (spaceAbove >= neededH || spaceAbove > spaceBelow)) {
      placement = "top";
    }
  } else if (spaceAbove < neededH && (spaceBelow >= neededH || spaceBelow > spaceAbove)) {
    placement = "bottom";
  }

  const maxHeight = Math.max(80, Math.floor(placement === "top" ? spaceAbove : spaceBelow));
  const clampedHeight = Math.min(neededH, maxHeight);
  const rawTop = placement === "top"
    ? triggerRect.top - gap - clampedHeight
    : triggerRect.bottom + gap;
  const top = Math.round(
    Math.max(margin, Math.min(rawTop, Math.max(margin, effectiveBottom - clampedHeight))),
  );

  const maxLeft = Math.max(margin, safeViewportW - tooltipSize.width - margin);
  const left = Math.round(Math.max(margin, Math.min(triggerRect.left, maxLeft)));

  return { left, top, maxHeight, placement, hidden: outOfView };
}
