import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';

export const chunkBytes = 128 * 1024;
const invalid = () => new ApiError(40001, '产物 JSON 格式无效');
const quote = 0x22;
const backslash = 0x5c;

export function largeEvent(store: Store, session: string, id: string, type: string, threshold: number) {
  const row = store.get<{ body: Uint8Array }>(
    'SELECT CAST(payload_json AS BLOB) body FROM events WHERE session_id=? AND id=? AND type=? AND octet_length(payload_json)>=?',
    session, id, type, threshold);
  if (!row) return;
  const { body } = row;
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

export function escaped(data: Buffer, pos: number) {
  let start = pos;
  while (start > 0 && data[start - 1] === backslash) start--;
  return (pos - start) % 2 === 1;
}

function stringEnd(data: Buffer, start: number, check?: () => void) {
  let next = start + chunkBytes;
  for (let i = data.indexOf(quote, start + 1); i >= 0; i = data.indexOf(quote, i + 1)) {
    if (i >= next) { check?.(); next = i + chunkBytes; }
    if (!escaped(data, i)) return i + 1;
  }
  throw invalid();
}

function skipSpace(data: Buffer, pos: number) {
  while (data[pos] <= 0x20) pos++;
  return pos;
}

// 每份已序列化事件使用一个扫描器。子视图共享原始 Buffer，只记住大子树的结束位置，
// 避免在多层嵌套时反复扫过同一段正文。小子树和表格行直接交给 JSON.parse。
export class JsonSegments {
  readonly check?: () => void;
  private ends = new Map<number, number>();

  constructor(check?: () => void) {
    this.check = check;
  }

  private valueEnd(data: Buffer, start: number) {
    const base = data.byteOffset;
    const cached = this.ends.get(base + start);
    if (cached !== undefined) return cached - base;
    const stack: number[] = [];
    let next = start + chunkBytes;
    for (let i = start; i < data.length; i++) {
      if (i >= next) { this.check?.(); next = i + chunkBytes; }
      const b = data[i];
      if (b === quote) {
        const end = stringEnd(data, i, this.check);
        if (end - i > chunkBytes) this.ends.set(base + i, base + end);
        if (!stack.length) return end;
        i = end - 1;
      } else if (b === 0x7b || b === 0x5b) stack.push(i);
      else if (b === 0x7d || b === 0x5d) {
        if (!stack.length) return i;
        const open = stack.pop()!;
        if (i + 1 - open > chunkBytes) this.ends.set(base + open, base + i + 1);
        if (!stack.length) return i + 1;
      } else if (!stack.length && (b === 0x2c || b <= 0x20)) return i;
    }
    throw invalid();
  }

  *members(data: Buffer) {
    const object = data[0] === 0x7b;
    if (!object && data[0] !== 0x5b) throw invalid();
    const close = object ? 0x7d : 0x5d;
    let pos = skipSpace(data, 1);
    if (data[pos] === close) return;
    let next = chunkBytes;
    while (pos < data.length) {
      if (pos >= next) { this.check?.(); next = pos + chunkBytes; }
      let name: string | undefined;
      if (object) {
        if (data[pos] !== quote) throw invalid();
        const end = stringEnd(data, pos, this.check);
        name = JSON.parse(data.toString('utf8', pos, end));
        pos = skipSpace(data, end);
        if (data[pos] !== 0x3a) throw invalid();
        pos = skipSpace(data, pos + 1);
      }
      const end = this.valueEnd(data, pos);
      if (end <= pos) throw invalid();
      yield { name, value: data.subarray(pos, end) };
      pos = skipSpace(data, end);
      if (data[pos] === close) return;
      if (data[pos] !== 0x2c) throw invalid();
      pos = skipSpace(data, pos + 1);
    }
    throw invalid();
  }

  field(data: Buffer, key: string) {
    for (const { name, value } of this.members(data)) if (name === key) return value;
  }
}
