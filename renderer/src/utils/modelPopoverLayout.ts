/**
 * 双栏模型选择弹层视口定位纯逻辑（零 React / DOM 依赖）。
 *
 * 目标：
 * - 任意窗口尺寸（含 768×488、560×400 等矮窗）下，弹层 100% 落在视口内，不越顶栏、不裁切底部推理强度与管理入口；
 * - 空间充足时优先在输入框上方或下方锚定展开；
 * - 上下单侧可用空间均不足以容纳舒适高度时，切换为视口居中弹层并按真实可用空间限制高度。
 */

export interface ModelPopoverAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface ModelPopoverLayoutInput {
  anchorRect: ModelPopoverAnchorRect;
  viewportWidth: number;
  viewportHeight: number;
  topBarHeight?: number;
  edgeMargin?: number;
  preferredMaxHeight?: number;
  minAnchoredHeight?: number;
}

export interface ModelPopoverLayoutResult {
  left: number;
  top: number;
  width: number;
  height: number;
  isNarrow: boolean;
  isCentered: boolean;
  isCompactHeight: boolean;
}

export function computeModelPopoverLayout(input: ModelPopoverLayoutInput): ModelPopoverLayoutResult {
  const {
    anchorRect,
    viewportWidth,
    viewportHeight,
    topBarHeight = 48,
    edgeMargin = 8,
    preferredMaxHeight = 420,
    minAnchoredHeight = 250,
  } = input;

  const isNarrow = viewportWidth < 580;
  const maxUsableWidth = Math.max(200, viewportWidth - edgeMargin * 2);
  const width = isNarrow
    ? Math.min(maxUsableWidth, 560)
    : Math.min(600, maxUsableWidth);

  const usableAbove = Math.max(0, anchorRect.top - topBarHeight - edgeMargin * 2);
  const usableBelow = Math.max(0, viewportHeight - anchorRect.bottom - edgeMargin * 2);
  const maxAnchored = Math.max(usableAbove, usableBelow);

  let height: number;
  let top: number;
  let left: number;
  let isCentered = false;

  if (maxAnchored >= minAnchoredHeight) {
    if (usableAbove >= 320 || usableAbove >= usableBelow) {
      height = Math.min(preferredMaxHeight, Math.floor(usableAbove));
      top = Math.max(topBarHeight + edgeMargin, Math.floor(anchorRect.top - edgeMargin - height));
    } else {
      height = Math.min(preferredMaxHeight, Math.floor(usableBelow));
      top = Math.min(
        Math.floor(anchorRect.bottom + edgeMargin),
        Math.max(edgeMargin, viewportHeight - edgeMargin - height)
      );
    }
    left = isNarrow
      ? Math.max(edgeMargin, Math.floor((viewportWidth - width) / 2))
      : Math.max(edgeMargin, Math.min(Math.floor(anchorRect.left), viewportWidth - width - edgeMargin));
  } else {
    // 矮窗或居中欢迎页导致上下单侧空间均不足：切换为视口内居中弹层，严格受限于真实可用高度
    isCentered = true;
    const maxAvailHeight = Math.max(120, viewportHeight - edgeMargin * 2);
    height = Math.min(preferredMaxHeight, maxAvailHeight);
    top = Math.max(edgeMargin, Math.floor((viewportHeight - height) / 2));
    left = Math.max(edgeMargin, Math.floor((viewportWidth - width) / 2));
  }

  // 最终兜底夹紧，数学上保证 top >= edgeMargin 且 top + height <= viewportHeight - edgeMargin
  const maxBottom = Math.max(edgeMargin, viewportHeight - edgeMargin);
  if (height > maxBottom - edgeMargin) {
    height = Math.max(120, maxBottom - edgeMargin);
  }
  if (top + height > maxBottom) {
    top = Math.max(edgeMargin, maxBottom - height);
  }

  return {
    left,
    top,
    width,
    height,
    isNarrow,
    isCentered,
    isCompactHeight: height < 320,
  };
}
