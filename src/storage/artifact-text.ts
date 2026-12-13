import { randomUUID } from 'node:crypto';
import { formatToolText } from '../../common/tool-text.ts';
import type { Store } from './db.ts';

const threshold = 2 * 1024 * 1024;
const chunk = 128 * 1024;
const metadataLimit = 64 * 1024;
const quote = 0x22;
const backslash = 0x5c;

// 从 SQLite 取一个 UTF-8 字节视图。只对大字段启用，避免同时保留全量 UTF-16、解析结果和排版后的副本。
function asBuffer(row?: { body: Uint8Array }) {
  if (!row) return;
  const { body } = row;
  return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
}

function escaped(data: Buffer, pos: number) {
  let start = pos;
  while (start > 0 && data[start - 1] === backslash) start--;
  return (pos - start) % 2 === 1;
}

// 只识别首尾元数据很小、正文由单个长字符串构成的工具事件。其余结构沿用标准渲染。
function literal(data: Buffer, check?: () => void) {
  let open = -1;
  let nextCheck = 0;
  for (let i = data.indexOf(quote); i >= 0; i = data.indexOf(quote, i + 1)) {
    if (i >= nextCheck) {
      check?.();
      nextCheck = i + chunk;
    }
    if (escaped(data, i)) continue;
    if (open < 0) {
      if (i > metadataLimit) break;
      open = i;
    } else {
      if (i >= data.length - metadataLimit) return { start: open + 1, end: i };
      if (i > metadataLimit) break;
      open = -1;
    }
  }
}

function* decode(data: Buffer, json: boolean) {
  for (let start = 0; start < data.length;) {
    let end = Math.min(start + chunk, data.length);
    if (end < data.length) {
      while ((data[end] & 0xc0) === 0x80) end--;
      if (json) {
        // 边界不能落在转义序列（包括 \uXXXX）内部。由 JSON.parse 负责实际解码。
        if (escaped(data, end)) end--;
        else {
          for (let i = end - 2; i >= end - 5; i--) {
            if (data[i] === backslash && data[i + 1] === 0x75 && !escaped(data, i)) {
              end = i;
              break;
            }
          }
        }
      }
    }
    const text = data.toString('utf8', start, end);
    yield json ? JSON.parse('"' + text + '"') as string : text;
    start = end;
  }
}

function* surround(prefix: string, first: string, rest: Iterable<string>, suffix: string) {
  yield prefix + first;
  yield* rest;
  if (suffix) yield suffix;
}

export function largeText(store: Store, session: string, source: string, id: string, path: string, check?: () => void) {
  if (source === 'file_snapshot') {
    const data = asBuffer(store.get<{ body: Uint8Array }>(
      'SELECT CAST(diff_text AS BLOB) body FROM file_snapshots WHERE session_id=? AND id=? AND file_path=? AND octet_length(diff_text)>=?',
      session, id, path, threshold));
    return data && decode(data, false);
  }
  if (source !== 'args' && source !== 'output') return;
  const data = asBuffer(store.get<{ body: Uint8Array }>(
    'SELECT CAST(payload_json AS BLOB) body FROM events WHERE session_id=? AND id=? AND type=? AND octet_length(payload_json)>=?',
    session, id, source === 'args' ? 'tool_call' : 'tool_result', threshold));
  if (!data) return;
  const range = literal(data, check);
  if (!range) return;
  const parts = decode(data.subarray(range.start, range.end), true);
  const first = parts.next().value!;
  // 用同一排版函数处理字段顺序、标签及其他值。只有标记原样出现在输出中时才可分段替换。
  const marker = randomUUID() + (first.includes('\n') ? '\n' : '');
  const event = JSON.parse(data.toString('utf8', 0, range.start - 1) + JSON.stringify(marker) +
    data.toString('utf8', range.end + 1));
  const value = event[source];
  if (value === marker) return surround('', first, parts, '');
  if (!first.includes('\n') || !value || typeof value !== 'object' || !Object.values(value).includes(marker)) return;
  const formatted = formatToolText(value);
  const pos = formatted.indexOf(marker);
  if (pos >= 0) return surround(formatted.slice(0, pos), first, parts, formatted.slice(pos + marker.length));
}
