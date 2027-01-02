/**
 * 共享滑动指示器几何计算纯函数（对应 motion.dev layoutId 思路）
 * 宽度 <= 0 时返回 null，避免元素尚未布局时从 0 宽度飞入。
 */
export interface SlidingIndicatorMetrics {
  left: number;
  width: number;
  ready: boolean;
}

export function computeSlidingIndicatorMetrics(
  targetOffsetLeft: number,
  targetOffsetWidth: number,
  prevReady: boolean,
): SlidingIndicatorMetrics | null {
  if (!Number.isFinite(targetOffsetLeft) || !Number.isFinite(targetOffsetWidth)) {
    return null;
  }
  if (targetOffsetWidth <= 0) {
    return null;
  }
  return {
    left: Math.round(targetOffsetLeft),
    width: Math.round(targetOffsetWidth),
    ready: prevReady,
  };
}
