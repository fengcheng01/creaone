import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { ApiError } from '../shared/errors.ts';
import { tablePreviewSchema } from '../shared/contract.ts';
import type { TablePreviewPayload } from '../shared/contract.ts';
import { compareCells, matchesRow, resolveChartSpec, tablePageSize, toFiniteNumber } from '../../common/table-view.ts';
import type { TablePage, TableSort } from '../../common/table-view.ts';
import { formatToolText, toolPageOffsets } from '../../common/tool-text.ts';
import { diffDetail, tableDetail, toolDetail } from './artifact-view.ts';
import type { Store } from './db.ts';

type Key = [session: string, source: string, id: string, path: string];
type Row = TablePreviewPayload['rows'][number];
type TableIndex = Pick<TablePage, 'chart' | 'chartRows'> & { sizes: number[]; columns: string[] };
const invalid = () => new ApiError(40001, '无效的产物分页参数');

function blockWriter(store: Store, key: Key) {
  const statement = store.db.prepare('INSERT INTO artifact_blocks VALUES(?,?,?,?,?,?)');
  return (part: number, value: string) => {
    statement.run(...key, part, deflateRawSync(value, { level: 1 }));
  };
}

function blockReader(store: Store, key: Key) {
  const statement = store.db.prepare(
    'SELECT body FROM artifact_blocks WHERE session_id=? AND source=? AND owner_id=? AND path=? AND part=?');
  return (part: number) => {
    const row = statement.get(...key, part) as { body: Uint8Array } | undefined;
    return row && inflateRawSync(row.body).toString('utf8');
  };
}

// 逐段扫描。普通差异保留 160 行的边界，超长单行也有上限。
function diffOffsets(text: string) {
  const offsets = [0];
  let start = 0;
  let lines = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') lines++;
    if (lines < 160 && i + 1 - start < 16384) continue;
    if (text[i] === '\r' && text[i + 1] === '\n' || /[\uD800-\uDBFF]/u.test(text.charAt(i))) i++;
    if (i + 1 < text.length) offsets.push(i + 1);
    start = i + 1;
    lines = 0;
  }
  return offsets;
}

export function indexText(store: Store, key: Key, text: string) {
  const offsets = key[1] === 'args' || key[1] === 'output' ? toolPageOffsets(text) : diffOffsets(text);
  const write = blockWriter(store, key);
  offsets.forEach((start, part) => write(part, text.slice(start, offsets[part + 1])));
  write(-1, String(offsets.length));
  return offsets.length;
}

function indexTable(store: Store, key: Key, table: TablePreviewPayload) {
  const write = blockWriter(store, key);
  const chart = resolveChartSpec(table) ?? undefined;
  const chartRows: Row[] = [];
  const sizes = table.rows.map((row, part) => {
    if (chart && chartRows.length < 12 && toFiniteNumber(row[chart.valueKey]) !== null) {
      const label = row[chart.labelKey];
      chartRows.push({ [chart.labelKey]: typeof label === 'string' ? label.slice(0, 128) : label,
        [chart.valueKey]: row[chart.valueKey] });
    }
    const json = JSON.stringify(row);
    write(part, json);
    return Buffer.byteLength(json);
  });
  const index = { sizes, columns: table.columns, chart, chartRows };
  write(-1, JSON.stringify(index));
  return index;
}

// 新增的大对象在原始事件写入事务中生成分块，旧记录仅在首次展开时生成。
export function indexEvent(store: Store, sessionId: string, type: string, id: string, payload: Record<string, unknown>) {
  if (type === 'artifact_preview' && payload.kind === 'table') {
    const parsed = tablePreviewSchema.safeParse(payload.payload ?? payload);
    if (parsed.success) indexTable(store, [sessionId, 'table', id, ''], { ...parsed.data, kind: 'table' });
  } else if (type === 'tool_call' || type === 'tool_result') {
    const field = type === 'tool_call' ? 'args' : 'output';
    if (payload[field] != null) indexText(store, [sessionId, field, id, ''], formatToolText(payload[field]));
  }
}

function tablePage(store: Store, key: Key, page: number, params: URLSearchParams): TablePage {
  const readBlock = blockReader(store, key);
  const cached = readBlock(-1);
  const index: TableIndex = cached ? JSON.parse(cached) :
    store.transaction(() => indexTable(store, key, tableDetail(store, key[0], key[2])));
  const { columns, sizes, chart, chartRows } = index;
  const query = (params.get('q') ?? '').trim().toLowerCase();
  const column = params.get('column');
  const dir = params.get('dir');
  if (column !== null && (!columns.includes(column) || (dir !== 'asc' && dir !== 'desc'))) throw invalid();
  const read = (i: number) => JSON.parse(readBlock(i)!) as Row;
  // 普通翻页只取当前行。全表操作逐行保留匹配行号和排序键。
  const indices: number[] = [];
  const values: Row[string][] = [];
  for (let i = 0; i < sizes.length; i++) {
    if (query || column) {
      const row = read(i);
      if (!matchesRow(columns, row, query)) continue;
      if (column) values[i] = row[column];
    }
    indices.push(i);
  }
  if (column) indices.sort((a, b) => compareCells(values[a], values[b], dir as TableSort['dir']));
  const limit = tablePageSize(columns.length);
  let bytes = 0;
  const pages: number[][] = [[]];
  for (const i of indices) {
    if (pages.at(-1)!.length >= limit || (bytes && bytes + sizes[i] > 256 * 1024)) {
      pages.push([]);
      bytes = 0;
    }
    pages.at(-1)!.push(i);
    bytes += sizes[i];
  }
  if (!pages[page]) throw invalid();
  return { pages: pages.length, rows: pages[page].map(read), indices, chart, chartRows };
}

export function artifactPage(store: Store, sessionId: string, kind: 'output' | 'args' | 'diff' | 'table', id: string, params: URLSearchParams) {
  const raw = params.get('page') ?? '';
  if (!/^(0|[1-9]\d{0,8})$/u.test(raw)) throw invalid();
  const page = Number(raw);
  if (kind === 'table') return tablePage(store, [sessionId, kind, id, ''], page, params);
  const source = kind === 'diff' ? params.get('source') : kind;
  const path = kind === 'diff' ? params.get('path') : '';
  if (!source || path === null || (kind === 'diff' && !['file_snapshot', 'worktree_task', 'git_checkpoint'].includes(source))) throw invalid();
  const key: Key = [sessionId, source, id, path];
  const readBlock = blockReader(store, key);
  const pages = Number(readBlock(-1)) || store.transaction(() => {
    const text = kind === 'diff' ? diffDetail(store, sessionId, id, params)
      : formatToolText(toolDetail(store, sessionId, id, kind));
    return indexText(store, key, text);
  });
  if (page >= pages) throw invalid();
  return { pages, text: readBlock(page) };
}
