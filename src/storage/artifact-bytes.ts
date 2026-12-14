import { isMarkedAsUntransferable } from 'node:worker_threads';
import { ApiError } from '../shared/errors.ts';
import type { DatabaseConnection } from './database-connection.ts';

const windowBytes = 512 * 1024;
const unavailable = () => new ApiError(40401, '当前会话中没有这份详情');

// 一个游标对应一次顺序扫描。macOS 和 Windows 工作线程通过 SQLite 增量读取原始列。
// 通用路径使用只求值一次的标量子查询，避免每读一块都重新读取整条记录。
function openBytes(store: DatabaseConnection, column: string, from: string, params: string[], threshold: number, check?: () => void) {
  const row = store.get<{ id: number; size: number }>(`SELECT rowid AS id, octet_length(${column}) size FROM ${from}`, ...params);
  if (!row || row.size < threshold) return;
  const { size } = row;
  const read = store.incrementalReader
    ? `creaone_chunk(${column === 'diff_text' ? 1 : 0}, ?, pos, ?)`
    : `substr((SELECT CAST(${column} AS BLOB) FROM ${from}),pos+1,?)`;
  // 重新定位时也要在同一读快照中校验所有者，防止删除、整理后 rowid 被复用。
  const guard = store.incrementalReader ? `WHERE EXISTS(SELECT 1 FROM ${from} AND rowid=?)` : '';
  const args = store.incrementalReader ? [row.id, windowBytes, ...params, row.id] : [...params, windowBytes];
  const statement = store.db.prepare(`WITH RECURSIVE offsets(pos) AS (
    VALUES(?) UNION ALL SELECT pos+? FROM offsets WHERE pos+? < ?
  ) SELECT ${read} AS body FROM offsets ${guard}`);
  let cursor: ReturnType<typeof statement.iterate> | undefined;
  let next = 0;
  let first: Buffer | undefined;
  let current: Buffer | undefined;
  let previous: Buffer | undefined;
  // SQLite 为每次读取分配独立的字节数组。ByteRange 只对外提供位置和字符串，
  // 换窗时可立即释放旧窗口，避免并发扫描积压到下一次 GC。
  const release = (chunk?: Buffer) => {
    if (chunk && chunk.buffer instanceof ArrayBuffer && chunk.byteLength === chunk.buffer.byteLength &&
        !isMarkedAsUntransferable(chunk.buffer)) {
      chunk.buffer.transfer(0);
    }
  };
  const reset = () => {
    cursor?.return?.();
    cursor = undefined;
    if (previous !== first) release(previous);
    if (current !== first) release(current);
    current = previous = undefined;
  };
  const close = () => {
    reset();
    release(first);
    first = undefined;
  };
  const window = (offset: number) => {
    const start = offset - offset % windowBytes;
    if (start === 0 && first) return first;
    if (start === next - windowBytes && current) return current;
    if (start === next - 2 * windowBytes && previous) return previous;
    check?.();
    if (!cursor || start !== next) {
      reset();
      cursor = statement.iterate(start, windowBytes, windowBytes, size, ...args);
    }
    const body = cursor.next().value?.body;
    if (!(body instanceof Uint8Array) || body.byteLength !== Math.min(windowBytes, size - start)) throw unavailable();
    if (previous !== first) release(previous);
    previous = current;
    current = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    if (start === 0) first = current;
    next = start + windowBytes;
    return current;
  };
  return { data: new ByteRange(window, 0, size), close };
}

export function largeEvent(store: DatabaseConnection, session: string, id: string, type: string, threshold: number, check?: () => void) {
  return openBytes(store, 'payload_json', 'events WHERE session_id=? AND id=? AND type=?', [session, id, type], threshold, check);
}

export function largeDiff(store: DatabaseConnection, session: string, id: string, path: string, threshold: number, check?: () => void) {
  return openBytes(store, 'diff_text', 'file_snapshots WHERE session_id=? AND id=? AND file_path=?', [session, id, path], threshold, check);
}

// 切片只保存位置，不持有读过的窗口。仅请求跨块的一段文本时才拼接字节。
export class ByteRange {
  readonly byteOffset: number;
  readonly length: number;
  private readonly window: (offset: number) => Buffer;

  constructor(window: (offset: number) => Buffer, start: number, length: number) {
    this.window = window;
    this.byteOffset = start;
    this.length = length;
  }

  at(i: number) {
    if (i < 0 || i >= this.length) return -1;
    const offset = this.byteOffset + i;
    return this.window(offset)[offset % windowBytes];
  }

  subarray(start: number, end = this.length) {
    return new ByteRange(this.window, this.byteOffset + start, end - start);
  }

  indexOf(byte: number, start = 0) {
    const end = this.byteOffset + this.length;
    for (let offset = this.byteOffset + start; offset < end;) {
      const pos = offset % windowBytes;
      const chunk = this.window(offset);
      // 大容器内扫描引号时直接搜索当前窗口，避免为每个键和值分配切片。
      const limit = pos + end - offset;
      const found = (limit >= chunk.length ? chunk : chunk.subarray(0, limit)).indexOf(byte, pos);
      if (found >= 0) return offset + found - pos - this.byteOffset;
      offset += windowBytes - pos;
    }
    return -1;
  }

  toString(encoding: BufferEncoding = 'utf8', start = 0, end = this.length) {
    if (end <= start) return '';
    const offset = this.byteOffset + start;
    const pos = offset % windowBytes;
    const size = end - start;
    if (pos + size <= windowBytes) return this.window(offset).toString(encoding, pos, pos + size);
    const bytes = Buffer.allocUnsafe(size);
    for (let n = 0; n < size;) {
      const source = this.window(offset + n);
      n += source.copy(bytes, n, (offset + n) % windowBytes);
    }
    return bytes.toString(encoding);
  }
}
