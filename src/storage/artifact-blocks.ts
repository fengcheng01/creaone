import type { StatementSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { ApiError } from '../shared/errors.ts';
import type { ArtifactPreview, TablePreviewPayload } from '../shared/contract.ts';
import { compareCells, matchesRow, resolveChartSpec, tablePageSize, toFiniteNumber } from '../../common/table-view.ts';
import type { TablePage, TableSort } from '../../common/table-view.ts';
import { formatToolText, toolPageOffsets } from '../../common/tool-text.ts';
import { largeText } from './artifact-text.ts';
import { diffDetail, tableStream, toolDetail } from './artifact-view.ts';
import type { Store } from './db.ts';

type Preview = (value: ArtifactPreview) => void;
type Key = [session: string, source: string, id: string, path: string];
type Row = TablePreviewPayload['rows'][number];
type TableIndex = Pick<TablePage, 'chart' | 'chartRows'> & { title?: string; sizes: number[]; columns: string[] };
const invalid = () => new ApiError(40001, '无效的产物分页参数');

// 压缩和 JSON 解析都在取得写锁之前完成。仅缓存看过的产物，按生成顺序整份淘汰。
export const cacheBudget = 64 * 1024 * 1024;

function blockWriter(store: Store, key: Key, check?: () => void) {
  // 命令输出和差异常有连续重复页。只比较最近几页，表格行和超长字符串不保留。
  const recent: { value: string; block: Buffer }[] = [];
  const blocks: Buffer[] = [];
  let bytes = 0;
  return {
    add(value: string) {
      check?.();
      // zlib 默认的 16 KiB 输出缓冲会被每个短块的视图持有，直到整份产物写完。
      let block = recent.find(item => item.value === value)?.block;
      if (!block) {
        block = Buffer.from(deflateRawSync(value, { level: 1, chunkSize: 1024 }));
        if (key[1] !== 'table' && value.length <= 16385) {
          recent.unshift({ value, block });
          if (recent.length > 4) recent.pop();
        }
      }
      blocks.push(block);
      bytes += block.byteLength;
    },
    save(header: string, validate: () => void) {
      check?.();
      const metadata = deflateRawSync(header);
      bytes += metadata.byteLength;
      store.transaction(() => {
        validate();
        if (store.get('SELECT 1 FROM artifact_blocks WHERE session_id=? AND source=? AND owner_id=? AND path=? AND part=-1', ...key)) return;
        let total = store.get<{ n: number }>('SELECT coalesce(sum(bytes),0) AS n FROM artifact_cache')!.n;
        while (total + bytes > cacheBudget) {
          const oldest = store.get<{ session_id: string; source: string; owner_id: string; path: string; bytes: number }>(
            'SELECT * FROM artifact_cache ORDER BY rowid LIMIT 1');
          if (!oldest) break; // 单份超过预算时，仍允许查看与翻页。
          store.run('DELETE FROM artifact_blocks WHERE session_id=? AND source=? AND owner_id=? AND path=?',
            oldest.session_id, oldest.source, oldest.owner_id, oldest.path);
          total -= oldest.bytes;
        }
        const insert = store.db.prepare('INSERT INTO artifact_blocks VALUES(?,?,?,?,?,?)');
        blocks.forEach((block, part) => insert.run(...key, part, block));
        insert.run(...key, -1, metadata);
        store.run('INSERT INTO artifact_cache VALUES(?,?,?,?,?)', ...key, bytes);
      });
    },
  };
}

function checkEvent(store: Store, key: Key) {
  if (!store.get('SELECT 1 FROM events WHERE session_id=? AND id=?', key[0], key[2])) throw new ApiError(40401, '产物已删除');
}

// 只复用定位语句。每次跳页仍向 SQLite 读取当前块，避免整理或删除后复用旧内容。
const readers = new WeakMap<Store, StatementSync>();

function blockReader(store: Store, key: Key) {
  let statement = readers.get(store);
  if (!statement) {
    statement = store.db.prepare(
      'SELECT body FROM artifact_blocks WHERE session_id=? AND source=? AND owner_id=? AND path=? AND part=?');
    readers.set(store, statement);
  }
  return (part: number) => {
    const row = statement.get(...key, part) as { body: Uint8Array } | undefined;
    if (!row && part >= 0) throw new ApiError(40901, '产物已更新，请重新加载');
    return row && inflateRawSync(row.body).toString('utf8');
  };
}

// 逐段扫描。普通差异保留 160 行的边界，超长单行也有上限。
function diffOffsets(text: string, check?: () => void) {
  const offsets = [0];
  let start = 0;
  let lines = 0;
  for (let i = 0; i < text.length; i++) {
    if ((i & 65535) === 0) check?.();
    if (text[i] === '\n') lines++;
    if (lines < 160 && i + 1 - start < 16384) continue;
    if (text[i] === '\r' && text[i + 1] === '\n' || /[\uD800-\uDBFF]/u.test(text.charAt(i))) i++;
    if (i + 1 < text.length) offsets.push(i + 1);
    start = i + 1;
    lines = 0;
  }
  return offsets;
}

function indexText(store: Store, key: Key, page: number | 'last', chunks: Iterable<string>, validate: () => void, check?: () => void, preview?: Preview) {
  // 直达末页只需逐块计数并保留最后一页，无需压缩和写入所有前置页。
  const write = page === 'last' ? undefined : blockWriter(store, key, check);
  let pages = 0;
  let tail = '';
  for (const chunk of chunks) {
    const text = tail + chunk;
    const offsets = key[1] === 'args' || key[1] === 'output' ? toolPageOffsets(text) : diffOffsets(text, check);
    const local = page === 'last' ? -1 : page - pages;
    if (preview && local >= 0 && local + 1 < offsets.length) {
      preview({ text: text.slice(offsets[local], offsets[local + 1]) });
    }
    // 保留最后一个尚未定界的页面，跨块换行与代理对仍按原有规则分页。
    if (write) {
      for (let i = 1; i < offsets.length; i++) write.add(text.slice(offsets[i - 1], offsets[i]));
    }
    pages += offsets.length - 1;
    tail = text.slice(offsets.at(-1)!);
  }
  if (!write) {
    check?.();
    validate();
    return { pages: pages + 1, text: tail.toWellFormed() };
  }
  write.add(tail);
  write.save(String(pages + 1), validate);
  return { pages: pages + 1 };
}

function indexTable(store: Store, key: Key, check?: () => void, preview?: Preview) {
  const { table, rows } = tableStream(store, key[0], key[2], check);
  const write = blockWriter(store, key, check);
  const chartRows: Row[] = [];
  const sizes: number[] = [];
  let chart = table.chart;
  let best = table.columns.length;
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
    if (chart && chartRows.length < 12 && toFiniteNumber(row[chart.valueKey]) !== null) {
      const label = row[chart.labelKey];
      chartRows.push({ [chart.labelKey]: typeof label === 'string' ? label.slice(0, 128) : label,
        [chart.valueKey]: row[chart.valueKey] });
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
  const index = { sizes, title: table.title, columns: table.columns, chart, chartRows };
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
      check?.();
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
    if (pageFull(pages.at(-1)!.length, bytes, sizes[i], limit)) {
      pages.push([]);
      bytes = 0;
    }
    pages.at(-1)!.push(i);
    bytes += sizes[i];
  }
  if (!pages[page]) throw invalid();
  return { pages: pages.length, rows: pages[page].map(read), indices, chart, chartRows };
}

export function artifactPage(store: Store, sessionId: string, kind: 'output' | 'args' | 'diff' | 'table', id: string, params: URLSearchParams, check?: () => void, preview?: Preview) {
  const raw = params.get('page') ?? '';
  const last = raw === 'last' && kind !== 'table';
  if (!last && !/^(0|[1-9]\d{0,8})$/u.test(raw)) throw invalid();
  const page = last ? 0 : Number(raw);
  if (kind === 'table') return tablePage(store, [sessionId, kind, id, ''], page, params, check, page === 0 ? preview : undefined);
  const source = kind === 'diff' ? params.get('source') : kind;
  const path = kind === 'diff' ? params.get('path') : '';
  if (!source || path === null || (kind === 'diff' && !['file_snapshot', 'worktree_task', 'git_checkpoint'].includes(source))) throw invalid();
  const key: Key = [sessionId, source, id, path];
  const readBlock = blockReader(store, key);
  let pages = Number(readBlock(-1));
  if (!pages) {
    const tail = last && preview ? (text: string) => preview({ text }) : undefined;
    const chunks = largeText(store, ...key, check, tail);
    let text = '';
    if (!chunks) {
      text = kind === 'diff' ? diffDetail(store, sessionId, id, params)
        : formatToolText(toolDetail(store, sessionId, id, kind));
    }
    const result = indexText(store, key, last ? 'last' : page, chunks ?? [text], () => {
      if (kind !== 'diff') return checkEvent(store, key);
      if (source === 'file_snapshot') {
        if (!store.get('SELECT 1 FROM file_snapshots WHERE session_id=? AND id=?', sessionId, id)) throw new ApiError(40401, '快照已删除');
      } else if (diffDetail(store, sessionId, id, params) !== text) throw new ApiError(40901, '差异已更新，请重新加载');
    }, check, chunks ? preview : undefined);
    if (result.text !== undefined) return result;
    pages = result.pages;
  }
  if (page >= pages) throw invalid();
  return { pages, text: readBlock(last ? pages - 1 : page) };
}
