import type { TablePreviewPayload } from '../src/shared/contract.ts';

type TableRow = TablePreviewPayload['rows'][number];
type TableCellValue = TableRow[string];
type TablePreviewChart = NonNullable<TablePreviewPayload['chart']>;
export type TableSort = { column: string; dir: 'asc' | 'desc' };
export type TablePage = {
  pages: number; rows: TableRow[]; indices: number[]; chart?: TablePreviewChart; chartRows: TableRow[];
};

/** 格式化单元格展示文本 */
export function formatCellText(val: TableCellValue | undefined): string {
  if (val === null || val === undefined) return "—";
  if (typeof val === "boolean") return val ? "是" : "否";
  if (typeof val === "number") {
    return Number.isInteger(val) ? val.toLocaleString() : Number(val.toFixed(2)).toLocaleString();
  }
  return String(val);
}

/** 尝试将单元格解析为有限数值 */
export function toFiniteNumber(val: TableCellValue | undefined): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string") {
    const cleaned = val.replace(/[,，%\s]/g, "");
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 自动推导或验证表格可用于渲染 SVG 的图表配置 */
export function resolveChartSpec(table: TablePreviewPayload): TablePreviewChart | null {
  if (table.chart && table.chart.labelKey && table.chart.valueKey) {
    return table.chart;
  }
  if (table.columns.length < 2 || table.rows.length === 0) return null;
  const valueKey = table.columns.find((col) =>
    table.rows.some((r) => toFiniteNumber(r[col]) !== null)
  );
  if (!valueKey) return null;
  const labelKey = table.columns.find((col) => col !== valueKey) ?? table.columns[0];
  return { type: "bar", labelKey, valueKey };
}

export function matchesRow(columns: string[], row: TableRow, query: string) {
  return !query || columns.some(col => formatCellText(row[col]).toLowerCase().includes(query));
}

export function compareCells(a: TableCellValue, b: TableCellValue, dir: TableSort['dir']) {
  const left = toFiniteNumber(a);
  const right = toFiniteNumber(b);
  const factor = dir === 'asc' ? 1 : -1;
  return factor * (left !== null && right !== null ? left - right : formatCellText(a).localeCompare(formatCellText(b), 'zh-CN'));
}

export function tablePageSize(columns: number) {
  return Math.max(1, Math.min(80, Math.floor(1440 / Math.max(1, columns))));
}
