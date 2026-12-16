import type { TablePreviewPayload } from '../src/shared/contract.ts';

type TableRow = TablePreviewPayload['rows'][number];
type TableCellValue = TableRow[string];
export type TablePreviewChart = NonNullable<TablePreviewPayload['chart']>;
export type TableChartType = TablePreviewChart['type'];
export type TableChartRange = 'all' | 'filtered';
export type TableChartPoint = { label: string; value: number };
export type TableSort = { column: string; dir: 'asc' | 'desc' };
export type TablePage = {
  pages: number; rows: TableRow[]; indices: number[];
  chart?: TablePreviewChart; chartRange?: TableChartRange;
  chartRows: TableRow[]; numericColumns: string[];
};

export const TABLE_CHART_TYPES: ReadonlyArray<{ value: TableChartType; label: string }> = [
  { value: 'bar', label: '柱状图' },
  { value: 'line', label: '折线图' },
  { value: 'horizontalBar', label: '横向条形' },
  { value: 'donut', label: '环形图' }
];
export const TABLE_CHART_HORIZONTAL_LIMIT = 60;
export const TABLE_CHART_DONUT_LIMIT = 8;
export const TABLE_CHART_MAX_AXIS_LABELS = 8;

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

/** 推导表中至少出现过一个有限数值的列，供侧栏图表字段选择器使用 */
export function tableNumericColumns(table: Pick<TablePreviewPayload, 'columns' | 'rows'>): string[] {
  return table.columns.filter(column =>
    table.rows.some(row => toFiniteNumber(row[column]) !== null)
  );
}

/** 自动推导或验证表格可用于渲染统计图的图表配置 */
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

/** 按原始行顺序提取图表点，不截断长趋势序列 */
export function tableChartPoints(
  table: Pick<TablePreviewPayload, 'rows'>,
  labelKey: string,
  valueKey: string
): TableChartPoint[] {
  const points: TableChartPoint[] = [];
  for (const row of table.rows) {
    const value = toFiniteNumber(row[valueKey]);
    if (value === null) continue;
    points.push({ label: formatCellText(row[labelKey]), value });
  }
  return points;
}

/** 横向条形保留足够类目以容纳模块列表，超出展示上限时明确由界面提示 */
export function horizontalChartPoints(points: TableChartPoint[]): TableChartPoint[] {
  return points.slice(0, TABLE_CHART_HORIZONTAL_LIMIT);
}

/** 环形图只展示正数，并将长尾合并为“其他” */
export function donutChartPoints(points: TableChartPoint[]): TableChartPoint[] {
  const positive = points.filter(point => point.value > 0)
    .sort((a, b) => b.value - a.value);
  if (positive.length <= TABLE_CHART_DONUT_LIMIT) return positive;
  const head = positive.slice(0, TABLE_CHART_DONUT_LIMIT);
  const rest = positive.slice(TABLE_CHART_DONUT_LIMIT);
  return [...head, { label: '其他', value: rest.reduce((sum, point) => sum + point.value, 0) }];
}

/** ECharts 的 interval 表示“跳过几个标签”，长序列仍保留全部数据点 */
export function lineAxisLabelInterval(count: number, maxLabels = TABLE_CHART_MAX_AXIS_LABELS): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.ceil(count / Math.max(1, maxLabels)) - 1);
}

/** 明确标注图表与当前筛选或整张表格的范围关系 */
export function tableChartRangeLabel(range: TableChartRange, count: number): string {
  return `${range === 'filtered' ? '筛选结果' : '全表'} · ${count} 项`;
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
