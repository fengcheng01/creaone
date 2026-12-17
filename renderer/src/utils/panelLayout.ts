export const RIGHT_PANEL_MIN_WIDTH = 360;
export const RIGHT_PANEL_MAX_WIDTH = 1320;
export const RIGHT_PANEL_DEFAULT_MIN = 360;
export const RIGHT_PANEL_DEFAULT_MAX = 460;
export const RIGHT_PANEL_DEFAULT_RATIO = 0.29;
export const MAIN_AREA_MIN_WIDTH = 420;
export const EXPANDED_SIDEBAR_WIDTH = 244;
export const EXPANDED_SIDEBAR_WIDTH_COMPACT = 228;
export const EXPANDED_SIDEBAR_WIDTH_NARROW = 212;

export function defaultRightPanelWidth(viewportWidth: number): number {
  if (viewportWidth <= 1120) return 350;
  return Math.round(Math.max(
    RIGHT_PANEL_DEFAULT_MIN,
    Math.min(RIGHT_PANEL_DEFAULT_MAX, viewportWidth * RIGHT_PANEL_DEFAULT_RATIO)
  ));
}

/** 与 navigation.css 的响应式侧栏轨道保持一致。 */
export function expandedSidebarWidth(viewportWidth: number): number {
  if (viewportWidth <= 1120) return EXPANDED_SIDEBAR_WIDTH_NARROW;
  if (viewportWidth <= 1360) return EXPANDED_SIDEBAR_WIDTH_COMPACT;
  return EXPANDED_SIDEBAR_WIDTH;
}

export function rightPanelWidthBounds(
  viewportWidth: number,
  reservedLeftWidth = 0
): { min: number; max: number } {
  const width = Math.max(320, viewportWidth);
  const availableWidth = Math.max(0, width - Math.max(0, reservedLeftWidth));
  const min = Math.min(RIGHT_PANEL_MIN_WIDTH, Math.max(280, availableWidth * 0.45));
  const mainMinimum = Math.min(MAIN_AREA_MIN_WIDTH, availableWidth * 0.4);
  const max = Math.max(min, Math.min(RIGHT_PANEL_MAX_WIDTH, availableWidth - mainMinimum));
  return { min: Math.round(min), max: Math.round(max) };
}

export function clampRightPanelWidth(
  viewportWidth: number,
  requested: number,
  reservedLeftWidth = 0
): number {
  const { min, max } = rightPanelWidthBounds(viewportWidth, reservedLeftWidth);
  const value = Number.isFinite(requested) ? requested : defaultRightPanelWidth(viewportWidth);
  return Math.round(Math.max(min, Math.min(max, value)));
}
