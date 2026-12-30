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

/**
 * 引擎栏自适应单行布局纯逻辑：
 * - 所有引擎能完整放下时全部显示，不出现「更多」；
 * - 放不下时保留当前选中引擎始终可见，其余按原顺序尽量显示，剩余统一收进「更多」菜单；
 * - 不写死引擎数量，完全由实际可用宽度与各引擎实测宽度决定。
 */
export interface EngineBarLayoutItem {
  id: string;
  width: number;
}

export interface EngineBarLayoutInput {
  availableWidth: number;
  items: readonly EngineBarLayoutItem[];
  selectedId?: string;
  moreWidth: number;
  gap?: number;
}

export interface EngineBarLayoutResult {
  visibleIds: string[];
  overflowIds: string[];
  showMore: boolean;
}

export function computeEngineBarLayout(input: EngineBarLayoutInput): EngineBarLayoutResult {
  const { availableWidth, items, selectedId, moreWidth, gap = 4 } = input;
  const allIds = items.map((item) => item.id);
  const usable = Math.max(0, availableWidth);
  const allWidth = items.reduce((sum, item, index) => sum + Math.max(0, item.width) + (index > 0 ? gap : 0), 0);
  if (allWidth <= usable) {
    return { visibleIds: allIds, overflowIds: [], showMore: false };
  }

  const selected = selectedId ? items.find((item) => item.id === selectedId) : undefined;
  const visible = new Set<string>();
  let used = 0;
  let count = 0;
  if (selected) {
    // 当前选中引擎永远可见，即使窗口宽度只够放下它。
    visible.add(selected.id);
    used = Math.max(0, selected.width);
    count = 1;
  }
  // 溢出时还要为「更多」按钮及其前置间距预留位置。
  const contentLimit = Math.max(0, usable - Math.max(0, moreWidth) - gap);
  for (const item of items) {
    if (item.id === selected?.id || visible.has(item.id)) continue;
    const next = used + Math.max(0, item.width) + (count > 0 ? gap : 0);
    if (count > 0 && next > contentLimit) continue;
    if (count === 0 && Math.max(0, item.width) > contentLimit) continue;
    visible.add(item.id);
    used = next;
    count += 1;
  }
  const visibleIds = allIds.filter((id) => visible.has(id));
  const overflowIds = allIds.filter((id) => !visible.has(id));
  return { visibleIds, overflowIds, showMore: overflowIds.length > 0 };
}
