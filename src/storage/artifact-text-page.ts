import type { StatementSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { ApiError } from '../shared/errors.ts';
import type { ArtifactPreview } from '../shared/contract.ts';
import { toolPageOffsets } from '../../common/tool-text.ts';
import { SeekIndex } from './artifact-seek.ts';
import { largeText } from './artifact-text.ts';
import type { DatabaseConnection } from './database-connection.ts';

export type Preview = (value: ArtifactPreview) => void;
export type Key = [session: string, source: string, id: string, path: string];
export const invalid = () => new ApiError(40001, '无效的产物分页参数');

// 压缩和 JSON 解析都在取得写锁之前完成。仅缓存看过的产物，按生成顺序整份淘汰。
export const cacheBudget = 64 * 1024 * 1024;

export function blockWriter(store: DatabaseConnection, key: Key, check?: () => void) {
  // 命令输出和差异常有连续重复页。只比较最近几页，表格行和超长字符串不保留。
  // 文本页按 8–16K 字符切分，缩小压缩字典和哈希表。表格行长度不定，保留默认值。
  const compression = key[1] === 'table' ? { level: 1, chunkSize: 1024 }
    : { level: 1, chunkSize: 1024, windowBits: 13, memLevel: 5 };
  const recent: { value: string; block: Buffer }[] = [];
  const blocks: Buffer[] = [];
  let bytes = 0;
  return {
    add(value: string) {
      check?.();
      // zlib 默认的 16 KiB 输出缓冲会被每个短块的视图持有，直到整份产物写完。
      let block = recent.find(item => item.value === value)?.block;
      if (!block) {
        block = Buffer.from(deflateRawSync(value, compression));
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

export function checkEvent(store: DatabaseConnection, key: Key) {
  if (!store.get('SELECT 1 FROM events WHERE session_id=? AND id=?', key[0], key[2])) throw new ApiError(40401, '产物已删除');
}

// 只复用定位语句。每次跳页仍向 SQLite 读取当前块，避免整理或删除后复用旧内容。
const readers = new WeakMap<DatabaseConnection, StatementSync>();

export function blockReader(store: DatabaseConnection, key: Key) {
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
  let newline = text.indexOf('\n');
  for (let start = 0; start < text.length;) {
    check?.();
    let end = start + 16384;
    let lines = 0;
    // 复用尚未到达的换行位置，避免为每页重复搜索一整条超长单行。
    while (newline >= 0 && newline < end) {
      const after = newline + 1;
      newline = text.indexOf('\n', after);
      if (++lines === 160) {
        end = after;
        break;
      }
    }
    if (end >= text.length) break;
    if (text[end - 1] === '\r' && text[end] === '\n') {
      end++;
      newline = text.indexOf('\n', end);
    } else if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end++;
    if (end < text.length) offsets.push(end);
    start = end;
  }
  return offsets;
}

// 复用固定大小的环形缓冲区。按 UTF-16 码元记录位置，避免字符串切片长期引用解码块。
const windowPages = 256;
const windowChars = 2 * 1024 * 1024;
const distantPageCache = 16;

class TailWindow {
  readonly version: number;
  readonly index: SeekIndex;
  private readonly buffer = Buffer.allocUnsafeSlow(windowChars * 2);
  private readonly starts = new Float64Array(windowPages);
  // 用户常在前几页、中间和末尾之间来回跳。只缓存按需重放过的远页，固定容量避免长期持有整份正文。
  private readonly recent = new Map<number, string>();
  private end = 0;
  pages = 0;

  constructor(version: number, index: SeekIndex) {
    this.index = index;
    this.version = version;
  }

  add(text: string) {
    const offset = this.end % windowChars;
    const count = Math.min(text.length, windowChars - offset);
    this.starts[this.pages++ % windowPages] = this.end;
    this.buffer.write(text, offset * 2, count * 2, 'utf16le');
    if (count < text.length) this.buffer.write(text.slice(count), 0, 'utf16le');
    this.end += text.length;
    this.index.page(this.end);
  }

  read(page: number) {
    if (page < this.pages - windowPages || page >= this.pages) return;
    const start = this.starts[page % windowPages];
    if (start < this.end - windowChars) return;
    const end = page + 1 === this.pages ? this.end : this.starts[(page + 1) % windowPages];
    const offset = (start % windowChars) * 2;
    const stop = offset + (end - start) * 2;
    const text = this.buffer.toString('utf16le', offset, stop);
    return (stop > this.buffer.length ? text + this.buffer.toString('utf16le', 0, stop - this.buffer.length) : text).toWellFormed();
  }

  cached(page: number) {
    const text = this.recent.get(page);
    if (text === undefined) return;
    this.recent.delete(page);
    this.recent.set(page, text);
    return text;
  }

  remember(page: number, text: string) {
    this.recent.delete(page);
    this.recent.set(page, text);
    if (this.recent.size > distantPageCache) this.recent.delete(this.recent.keys().next().value!);
  }
}

const windows = new WeakMap<DatabaseConnection, Map<string, TailWindow>>();

function revision(store: DatabaseConnection) {
  return store.get<{ version: number }>('SELECT version FROM artifact_revision WHERE id=1')!.version;
}

function remember(store: DatabaseConnection, key: Key, window: TailWindow) {
  const entries = windows.get(store) ?? new Map<string, TailWindow>();
  const id = JSON.stringify(key);
  entries.delete(id);
  if (entries.size >= 4) entries.delete(entries.keys().next().value!);
  entries.set(id, window);
  windows.set(store, entries);
}

function indexText(store: DatabaseConnection, key: Key, page: number | 'last', chunks: Iterable<string>, validate: () => void, check?: () => void, preview?: Preview, index?: SeekIndex) {
  // 直达末页只需逐块计数并保留最近的页面，无需压缩和写入所有前置页。
  const write = page === 'last' ? undefined : blockWriter(store, key, check);
  const window = index && !Array.isArray(chunks) ? new TailWindow(revision(store), index) : undefined;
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
    const sink = write ?? window;
    if (sink) {
      for (let i = 1; i < offsets.length; i++) sink.add(text.slice(offsets[i - 1], offsets[i]));
    }
    pages += offsets.length - 1;
    tail = text.slice(offsets.at(-1)!);
  }
  if (!write) {
    check?.();
    validate();
    if (window && window.version === revision(store)) {
      window.add(tail);
      remember(store, key, window);
    }
    return { pages: pages + 1, text: tail.toWellFormed() };
  }
  write.add(tail);
  write.save(String(pages + 1), validate);
  return { pages: pages + 1 };
}

export function textPage(store: DatabaseConnection, sessionId: string, kind: 'output' | 'args' | 'diff', id: string, params: URLSearchParams, check?: () => void, preview?: Preview, detail?: () => string) {
  const raw = params.get('page') ?? '';
  const last = raw === 'last';
  if (!last && !/^(0|[1-9]\d{0,8})$/u.test(raw)) throw invalid();
  const page = last ? 0 : Number(raw);
  const source = kind === 'diff' ? params.get('source') : kind;
  const path = kind === 'diff' ? params.get('path') : '';
  if (!source || path === null || (kind === 'diff' && !['file_snapshot', 'worktree_task', 'git_checkpoint'].includes(source))) throw invalid();
  const key: Key = [sessionId, source, id, path];
  const entries = windows.get(store);
  if (entries && !store.db.isTransaction) {
    const id = JSON.stringify(key);
    const window = entries.get(id);
    if (window) {
      check?.();
      if (window.version !== revision(store)) entries.delete(id);
      else {
        const text = window.read(last ? window.pages - 1 : page);
        if (text !== undefined) return { pages: window.pages, text };
        if (page >= window.pages) throw invalid();
        const target = last ? window.pages - 1 : page;
        const cached = window.cached(target);
        if (cached !== undefined) return { pages: window.pages, text: cached };
        const distant = window.index.read(store, key, target, check);
        if (distant !== undefined && window.version === revision(store)) {
          window.remember(target, distant);
          return { pages: window.pages, text: distant };
        }
      }
    }
  }
  const readBlock = blockReader(store, key);
  let pages = Number(readBlock(-1));
  if (!pages) {
    const tail = last && preview ? (text: string) => preview({ text }) : undefined;
    const index = last && !store.db.isTransaction ? new SeekIndex() : undefined;
    const chunks = largeText(store, ...key, check, tail, index);
    if (!chunks && !detail) return;
    const text = chunks ? '' : detail!();
    const result = indexText(store, key, last ? 'last' : page, chunks ?? [text], () => {
      if (kind !== 'diff') return checkEvent(store, key);
      if (source === 'file_snapshot') {
        if (!store.get('SELECT 1 FROM file_snapshots WHERE session_id=? AND id=?', sessionId, id)) throw new ApiError(40401, '快照已删除');
      } else if (detail?.() !== text) throw new ApiError(40901, '差异已更新，请重新加载');
    }, check, chunks ? preview : undefined, index);
    if (result.text !== undefined) return result;
    entries?.delete(JSON.stringify(key));
    pages = result.pages;
  }
  if (page >= pages) throw invalid();
  return { pages, text: readBlock(last ? pages - 1 : page) };
}
