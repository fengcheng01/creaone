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

/**
 * 生成挂载在滑动容器上的数据属性与 CSS 自定义变量。
 * 配合 `.crea-sliding-tabs::before` 伪元素渲染滑块，实现零 DOM 子节点侵入，
 * 避免破坏既有 `:first-child` / `:last-child` 选择器与语义结构。
 */
export function buildSlidingContainerProps(state: {
  left: number;
  width: number;
  ready: boolean;
  visible: boolean;
}) {
  return {
    "data-indicator-ready": state.ready ? "true" : "false",
    "data-indicator-visible": state.visible ? "true" : "false",
    style: {
      "--indicator-x": `${state.left}px`,
      "--indicator-w": `${state.width}px`,
    },
  };
}
