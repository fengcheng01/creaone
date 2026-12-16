import { ApiError } from '../shared/errors.ts';
import type { TablePreviewPayload } from '../shared/contract.ts';
import { compareCells, matchesRow, resolveChartSpec, tablePageSize, toFiniteNumber } from '../../common/table-view.ts';
import type { TableChartRange, TablePage, TableSort } from '../../common/table-view.ts';
import { formatToolText } from '../../common/tool-text.ts';
import { blockReader, blockWriter, checkEvent, invalid, textPage } from './artifact-text-page.ts';
import type { Key, Preview } from './artifact-text-page.ts';
export { cacheBudget } from './artifact-text-page.ts';
import { diffDetail, tableStream, toolDetail } from './artifact-view.ts';
import type { Store } from './db.ts';

type Row = TablePreviewPayload['rows'][number];
type TableIndex = Pick<TablePage, 'chart' | 'chartRows'> & {
  title?: string; sizes: number[]; columns: string[]; numericColumns?: string[];
};

function chartRow(row: Row, labelKey: string, valueKey: string): Row {
  const label = row[labelKey];
  return {
    [labelKey]: typeof label === 'string' ? label.slice(0, 128) : label,
    [valueKey]: row[valueKey]
  };
}

function indexTable(store: Store, key: Key, check?: () => void, preview?: Preview) {
  const { table, rows } = tableStream(store, key[0], key[2], check);
  const write = blockWriter(store, key, check);
  const chartRows: Row[] = [];
  const sizes: number[] = [];
  let chart = table.chart;
  let best = table.columns.length;
  const numericColumns = new Set<string>();
  const limit = tablePageSize(table.columns.length);
  let first: Row[] | undefined = preview && !Array.isArray(rows) ? [] : undefined;
  let firstBytes = 0;
  for (const row of rows) {
    // 自动图表以整表中最靠前的数值列为准。更靠前的列首次出现数值时，旧样本全部失效。
    if (!table.chart && best > 0) {
      const candidate = resolveChartSpec({ ...table, rows: [row] });
      const column = candidate ? table.columns.indexOf(candidate.valueKey) : best;
      if (candidate && column < best) {
        chart = candidate;
        best = column;
        chartRows.length = 0;
      }
    }
    for (const column of table.columns) {
      if (!numericColumns.has(column) && toFiniteNumber(row[column]) !== null) numericColumns.add(column);
    }
    if (chart && chartRows.length < 12 && toFiniteNumber(row[chart.valueKey]) !== null) {
      chartRows.push(chartRow(row, chart.labelKey, chart.valueKey));
    }
    const json = JSON.stringify(row);
    const bytes = Buffer.byteLength(json);
    if (first) {
      if (pageFull(first.length, firstBytes, bytes, limit)) {
        preview?.({ rows: first });
        first = undefined;
      } else {
        first.push(row);
        firstBytes += bytes;
      }
    }
    write.add(json);
    sizes.push(bytes);
  }
  const index = {
    sizes, title: table.title, columns: table.columns, chart, chartRows,
    numericColumns: table.columns.filter(column => numericColumns.has(column))
  };
  write.save(JSON.stringify(index), () => checkEvent(store, key));
  return index;
}

// 按工作台的筛选和排序顺序逐行解压。缓存被整理或淘汰时终止导出，避免交付半张表。
export function cachedTableExport(store: Store, session: string, id: string, indices: number[]) {
  const read = blockReader(store, [session, 'table', id, '']);
  const header = read(-1);
  if (!header) return;
  const index: TableIndex = JSON.parse(header);
  if (indices.some(i => i < 0 || i >= index.sizes.length)) throw invalid();
  // 兼容旧缓存，当时表头尚未记录标题。
  const title = index.title ?? store.get<{ title: string }>(
    `SELECT coalesce(payload_json ->> '$.payload.title',payload_json ->> 'title') AS title
     FROM events WHERE session_id=? AND id=? AND type='artifact_preview'`, session, id)?.title.trim();
  if (!title) throw new ApiError(40401, '当前会话中没有这份详情');
  function* rows() {
    for (const i of indices) yield JSON.parse(read(i)!) as Row;
  }
  return { title, columns: index.columns, rows: rows() };
}

function pageFull(count: number, bytes: number, next: number, limit: number) {
  return count >= limit || (count > 0 && bytes + next > 256 * 1024);
}

function tablePage(store: Store, key: Key, page: number, params: URLSearchParams, check?: () => void, preview?: Preview): TablePage {
  const readBlock = blockReader(store, key);
  const cached = readBlock(-1);
  const index: TableIndex = cached ? JSON.parse(cached) :
    indexTable(store, key, check, !params.get('q')?.trim() && !params.has('column') ? preview : undefined);
  const { columns, sizes, chart } = index;
  const query = (params.get('q') ?? '').trim().toLowerCase();
  const column = params.get('column');
  const dir = params.get('dir');
  if (column !== null && (!columns.includes(column) || (dir !== 'asc' && dir !== 'desc'))) throw invalid();
  const chartLabel = params.get('chartLabel');
  const chartValue = params.get('chartValue');
  const requestedChart = chartLabel !== null || chartValue !== null;
  if (requestedChart && (!chartLabel || !chartValue || chartLabel === chartValue
    || !columns.includes(chartLabel) || !columns.includes(chartValue))) throw invalid();
  const rawChartRange = params.get('chartRange');
  if (rawChartRange !== null && rawChartRange !== 'all' && rawChartRange !== 'filtered') throw invalid();
  if (rawChartRange !== null && !requestedChart) throw invalid();
  const selectedChartRange = rawChartRange as TableChartRange | null;
  const selectedChart: TablePage['chart'] = requestedChart ? {
    type: chart?.type ?? 'bar',
    labelKey: chartLabel!,
    valueKey: chartValue!,
    ...(chart?.valueKey === chartValue && chart.unit ? { unit: chart.unit } : {})
  } : chart;
  let chartRows = requestedChart ? [] : index.chartRows;
  let numericColumns = index.numericColumns;
  if (!numericColumns) numericColumns = [];
  const discoverNumeric = !index.numericColumns;
  const read = (i: number) => JSON.parse(readBlock(i)!) as Row;
  // 普通翻页只取当前行。全表操作逐行保留匹配行号和排序键。
  const indices: number[] = [];
  const values: Row[string][] = [];
  const scan = Boolean(query || column || requestedChart || discoverNumeric);
  for (let i = 0; i < sizes.length; i++) {
    if (scan) {
      check?.();
      const row = read(i);
      if (discoverNumeric) {
        for (const name of columns) {
          if (!numericColumns!.includes(name) && toFiniteNumber(row[name]) !== null) numericColumns!.push(name);
        }
      }
      const matches = !query || matchesRow(columns, row, query);
      if (requestedChart && (selectedChartRange !== 'filtered' || matches)
        && toFiniteNumber(row[chartValue!]) !== null) {
        chartRows.push(chartRow(row, chartLabel!, chartValue!));
      }
      if (!matches) continue;
      if (column) values[i] = row[column];
    }
    indices.push(i);
  }
  if (column) indices.sort((a, b) => compareCells(values[a], values[b], dir as TableSort['dir']));
  const limit = tablePageSize(columns.length);
  let bytes = 0;
  const pages: number[][] = [[]];
  for (const i of indices) {
    if (pageFull(pages.at(-1)!.length, bytes, sizes[i], limit)) {
      pages.push([]);
      bytes = 0;
    }
    pages.at(-1)!.push(i);
    bytes += sizes[i];
  }
  if (!pages[page]) throw invalid();
  return {
    pages: pages.length, rows: pages[page].map(read), indices,
    chart: selectedChart, chartRange: selectedChartRange ?? undefined, chartRows,
    numericColumns: columns.filter(column => numericColumns!.includes(column))
  };
}

export function artifactPage(store: Store, sessionId: string, kind: 'output' | 'args' | 'diff' | 'table', id: string, params: URLSearchParams, check?: () => void, preview?: Preview) {
  if (kind !== 'table') {
    return textPage(store, sessionId, kind, id, params, check, preview, () =>
      kind === 'diff' ? diffDetail(store, sessionId, id, params) : formatToolText(toolDetail(store, sessionId, id, kind)))!;
  }
  const raw = params.get('page') ?? '';
  if (!/^(0|[1-9]\d{0,8})$/u.test(raw)) throw invalid();
  const page = Number(raw);
  return tablePage(store, [sessionId, kind, id, ''], page, params, check, page === 0 ? preview : undefined);
}
