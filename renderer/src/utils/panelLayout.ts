export const RIGHT_PANEL_MIN_WIDTH = 360;
export const RIGHT_PANEL_MAX_WIDTH = 1320;
export const RIGHT_PANEL_DEFAULT_MIN = 360;
export const RIGHT_PANEL_DEFAULT_MAX = 460;
export const RIGHT_PANEL_DEFAULT_RATIO = 0.29;

export function defaultRightPanelWidth(viewportWidth: number): number {
  if (viewportWidth <= 1120) return 350;
  return Math.round(Math.max(
    RIGHT_PANEL_DEFAULT_MIN,
    Math.min(RIGHT_PANEL_DEFAULT_MAX, viewportWidth * RIGHT_PANEL_DEFAULT_RATIO)
  ));
}

export function rightPanelWidthBounds(viewportWidth: number): { min: number; max: number } {
  const width = Math.max(320, viewportWidth);
  const min = Math.min(RIGHT_PANEL_MIN_WIDTH, Math.max(280, width * 0.45));
  const mainMinimum = Math.min(420, width * 0.4);
  const max = Math.max(min, Math.min(RIGHT_PANEL_MAX_WIDTH, width - mainMinimum));
  return { min: Math.round(min), max: Math.round(max) };
}

export function clampRightPanelWidth(viewportWidth: number, requested: number): number {
  const { min, max } = rightPanelWidthBounds(viewportWidth);
  const value = Number.isFinite(requested) ? requested : defaultRightPanelWidth(viewportWidth);
  return Math.round(Math.max(min, Math.min(max, value)));
}
