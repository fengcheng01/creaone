import type { StatementSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { ApiError } from '../shared/errors.ts';
import type { ArtifactPreview } from '../shared/contract.ts';
import { toolPageOffsets } from '../../common/tool-text.ts';
import { largeText } from './artifact-text.ts';
import type { DatabaseConnection } from './database-connection.ts';

export type Preview = (value: ArtifactPreview) => void;
export type Key = [session: string, source: string, id: string, path: string];
export const invalid = () => new ApiError(40001, '无效的产物分页参数');

// 压缩和 JSON 解析都在取得写锁之前完成。仅缓存看过的产物，按生成顺序整份淘汰。
export const cacheBudget = 64 * 1024 * 1024;

export function blockWriter(store: DatabaseConnection, key: Key, check?: () => void) {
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

// 只保留最近四份产物各自末尾 32 页。复制最终窗口，避免字符串切片引用整个解码块。
const windowPages = 32;
type TailWindow = { version: number; pages: number; parts: Buffer[] };
const windows = new WeakMap<DatabaseConnection, Map<string, TailWindow>>();

function revision(store: DatabaseConnection) {
  return store.get<{ version: number }>('SELECT version FROM artifact_revision WHERE id=1')!.version;
}

function remember(store: DatabaseConnection, key: Key, version: number, pages: number, parts: string[]) {
  const entries = windows.get(store) ?? new Map<string, TailWindow>();
  const id = JSON.stringify(key);
  entries.delete(id);
  if (entries.size >= 4) entries.delete(entries.keys().next().value!);
  entries.set(id, { version, pages, parts: parts.map(part => Buffer.from(part)) });
  windows.set(store, entries);
}

function indexText(store: DatabaseConnection, key: Key, page: number | 'last', chunks: Iterable<string>, validate: () => void, check?: () => void, preview?: Preview) {
  // 直达末页只需逐块计数并保留最近的页面，无需压缩和写入所有前置页。
  const write = page === 'last' ? undefined : blockWriter(store, key, check);
  const version = !write && !Array.isArray(chunks) && !store.db.isTransaction ? revision(store) : undefined;
  const recent: { text: string; offsets: number[]; start: number }[] = [];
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
    } else if (version) {
      // 只保存覆盖窗口的几个解码块，不为已越过的页面分配字符串。
      if (offsets.length > 1) recent.push({ text, offsets, start: pages });
      const earliest = pages + offsets.length - windowPages;
      while (recent.length && recent[0].start + recent[0].offsets.length - 1 <= earliest) recent.shift();
    }
    pages += offsets.length - 1;
    tail = text.slice(offsets.at(-1)!);
  }
  if (!write) {
    check?.();
    validate();
    if (version && version === revision(store)) {
      const parts: string[] = [];
      for (const { text, offsets, start } of recent) {
        const first = Math.max(0, pages + 1 - windowPages - start);
        for (let i = first; i + 1 < offsets.length; i++) parts.push(text.slice(offsets[i], offsets[i + 1]));
      }
      parts.push(tail);
      remember(store, key, version, pages + 1, parts);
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
        const index = (last ? window.pages - 1 : page) - (window.pages - window.parts.length);
        const part = window.parts[index];
        if (part) return { pages: window.pages, text: part.toString('utf8') };
      }
    }
  }
  const readBlock = blockReader(store, key);
  let pages = Number(readBlock(-1));
  if (!pages) {
    const tail = last && preview ? (text: string) => preview({ text }) : undefined;
    const chunks = largeText(store, ...key, check, tail);
    if (!chunks && !detail) return;
    const text = chunks ? '' : detail!();
    const result = indexText(store, key, last ? 'last' : page, chunks ?? [text], () => {
      if (kind !== 'diff') return checkEvent(store, key);
      if (source === 'file_snapshot') {
        if (!store.get('SELECT 1 FROM file_snapshots WHERE session_id=? AND id=?', sessionId, id)) throw new ApiError(40401, '快照已删除');
      } else if (detail?.() !== text) throw new ApiError(40901, '差异已更新，请重新加载');
    }, check, chunks ? preview : undefined);
    if (result.text !== undefined) return result;
    entries?.delete(JSON.stringify(key));
    pages = result.pages;
  }
  if (page >= pages) throw invalid();
  return { pages, text: readBlock(last ? pages - 1 : page) };
}
