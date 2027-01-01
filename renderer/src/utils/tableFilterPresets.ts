import type { TableChartRange, TableChartType } from "../../../common/table-view";

export type TableFilterPreset = {
  id: string;
  scope: string;
  name: string;
  search: string;
  sort: { column: string; dir: "asc" | "desc" } | null;
  chart: {
    scope: string;
    type?: TableChartType;
    labelKey?: string;
    valueKey?: string;
  };
  range: TableChartRange;
};

function isSortState(value: unknown): value is TableFilterPreset["sort"] {
  if (value === null) return true;
  if (!value || typeof value !== "object") return false;
  const sort = value as { column?: unknown; dir?: unknown };
  return typeof sort.column === "string" && (sort.dir === "asc" || sort.dir === "desc");
}

function isChart(value: unknown): value is TableFilterPreset["chart"] {
  if (!value || typeof value !== "object") return false;
  const chart = value as Partial<TableFilterPreset["chart"]>;
  return typeof chart.scope === "string" &&
    (chart.type === undefined || ["bar", "line", "pie"].includes(String(chart.type))) &&
    (chart.labelKey === undefined || typeof chart.labelKey === "string") &&
    (chart.valueKey === undefined || typeof chart.valueKey === "string");
}

export function isTableFilterPreset(value: unknown): value is TableFilterPreset {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const preset = value as Partial<TableFilterPreset>;
  return typeof preset.id === "string" && typeof preset.scope === "string" &&
    typeof preset.name === "string" && typeof preset.search === "string" &&
    isSortState(preset.sort) && isChart(preset.chart) &&
    (preset.range === "filtered" || preset.range === "all");
}

export function isTableFilterPresets(value: unknown): value is TableFilterPreset[] {
  return Array.isArray(value) && value.every(isTableFilterPreset);
}

export function upsertTableFilterPreset(
  current: readonly TableFilterPreset[],
  preset: TableFilterPreset,
): TableFilterPreset[] {
  return [
    ...current.filter(item => !(item.scope === preset.scope && item.name === preset.name)),
    preset,
  ];
}
