import { ApiError } from '../shared/errors.ts';
import type { ByteRange } from './artifact-bytes.ts';

export const chunkBytes = 128 * 1024;
const invalid = () => new ApiError(40001, '产物 JSON 格式无效');
const quote = 0x22;
const backslash = 0x5c;

export function escaped(data: ByteRange, pos: number) {
  let start = pos;
  while (start > 0 && data.at(start - 1) === backslash) start--;
  return (pos - start) % 2 === 1;
}

function stringEnd(data: ByteRange, start: number, check?: () => void) {
  let next = start + chunkBytes;
  for (let i = data.indexOf(quote, start + 1); i >= 0; i = data.indexOf(quote, i + 1)) {
    if (i >= next) { check?.(); next = i + chunkBytes; }
    if (!escaped(data, i)) return i + 1;
  }
  throw invalid();
}

function skipSpace(data: ByteRange, pos: number) {
  while (pos < data.length && data.at(pos) <= 0x20) pos++;
  return pos;
}

// 每份已序列化事件使用一个扫描器。子视图共享读取窗口，只记住大子树的结束位置，
// 避免在多层嵌套时反复扫过同一段正文。小子树和表格行直接交给 JSON.parse。
export class JsonSegments {
  readonly check?: () => void;
  private ends = new Map<number, number>();

  constructor(check?: () => void) {
    this.check = check;
  }

  private valueEnd(data: ByteRange, start: number) {
    const base = data.byteOffset;
    const cached = this.ends.get(base + start);
    if (cached !== undefined) return cached - base;
    const stack: number[] = [];
    let next = start + chunkBytes;
    for (let i = start; i < data.length; i++) {
      if (i >= next) { this.check?.(); next = i + chunkBytes; }
      const b = data.at(i);
      if (b === quote) {
        const end = stringEnd(data, i, this.check);
        if (end - i > chunkBytes) this.ends.set(base + i, base + end);
        if (!stack.length) return end;
        i = end - 1;
      } else if (b === 0x7b || b === 0x5b) stack.push(i);
      else if (b === 0x7d || b === 0x5d) {
        if (!stack.length) return i;
        const open = stack.pop()!;
        // 深层数组中一条记录常跨数千字节，保留有限数量的中型容器边界，
        // 分组排版时可直接跳到下一条，超大子树仍按原规则记录。
        const size = i + 1 - open;
        if (size > chunkBytes || (size >= 2048 && this.ends.size < 16384)) {
          this.ends.set(base + open, base + i + 1);
        }
        if (!stack.length) return i + 1;
      } else if (!stack.length && (b === 0x2c || b <= 0x20)) return i;
    }
    throw invalid();
  }

  *members(data: ByteRange) {
    const object = data.at(0) === 0x7b;
    if (!object && data.at(0) !== 0x5b) throw invalid();
    const close = object ? 0x7d : 0x5d;
    let pos = skipSpace(data, 1);
    if (data.at(pos) === close) return;
    let next = chunkBytes;
    while (pos < data.length) {
      if (pos >= next) { this.check?.(); next = pos + chunkBytes; }
      let name: string | undefined;
      if (object) {
        if (data.at(pos) !== quote) throw invalid();
        const end = stringEnd(data, pos, this.check);
        name = JSON.parse(data.toString('utf8', pos, end));
        pos = skipSpace(data, end);
        if (data.at(pos) !== 0x3a) throw invalid();
        pos = skipSpace(data, pos + 1);
      }
      const end = this.valueEnd(data, pos);
      if (end <= pos) throw invalid();
      yield { name, value: data.subarray(pos, end) };
      pos = skipSpace(data, end);
      if (data.at(pos) === close) return;
      if (data.at(pos) !== 0x2c) throw invalid();
      pos = skipSpace(data, pos + 1);
    }
    throw invalid();
  }

  field(data: ByteRange, key: string) {
    for (const { name, value } of this.members(data)) if (name === key) return value;
  }
}
