import { ApiError } from '../shared/errors.ts';
import type { Store } from './db.ts';
import { largeEvent, largeDiff } from './artifact-bytes.ts';
import type { ByteRange } from './artifact-bytes.ts';
import { chunkBytes, escaped, JsonSegments } from './json-segments.ts';

const threshold = 2 * 1024 * 1024;
const backslash = 0x5c;

function* decode(data: ByteRange, json: boolean) {
  for (let start = 0; start < data.length;) {
    let end = Math.min(start + chunkBytes, data.length);
    if (end < data.length) {
      while ((data.at(end) & 0xc0) === 0x80) end--;
      if (json) {
        // 边界不能落在转义序列（包括 \uXXXX）内部。由 JSON.parse 负责实际解码。
        if (escaped(data, end)) end--;
        else {
          for (let i = end - 2; i >= end - 5; i--) {
            if (data.at(i) === backslash && data.at(i + 1) === 0x75 && !escaped(data, i)) {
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

function stringParts(data: ByteRange) {
  return decode(data.subarray(1, data.length - 1), true);
}

function multiline(data: ByteRange, scan: JsonSegments) {
  if (data.at(0) !== 0x22) return false;
  // 只检查未被转义的换行编码，避免为了判断排版重复解码整条字符串。
  let next = chunkBytes;
  for (let i = data.indexOf(backslash); i >= 0; i = data.indexOf(backslash, i + 1)) {
    if (i >= next) { scan.check?.(); next = i + chunkBytes; }
    if (data.at(i + 1) === backslash) i++;
    else if (data.at(i + 1) === 0x6e || (data.at(i + 1) === 0x75 &&
      data.toString('ascii', i + 2, i + 6).toLowerCase() === '000a')) return true;
  }
  return false;
}

// 一批连续的小元素交给原生 JSON 排版，避免大数组逐个解析标量。
function* arrayGroups(data: ByteRange, scan: JsonSegments) {
  let start = 0;
  let end = 0;
  for (const { value } of scan.members(data)) {
    const pos = value.byteOffset - data.byteOffset;
    const single = value.length > chunkBytes;
    if (start && (single || pos + value.length - start > chunkBytes)) {
      yield { group: data.subarray(start, end) };
      start = 0;
    }
    if (single) {
      yield { value };
    } else {
      if (!start) start = pos;
      end = pos + value.length;
    }
  }
  if (start) yield { group: data.subarray(start, end) };
}

// 小子树仍使用原生排版。大容器只展开当前一层，超长字符串分段转义。
function* pretty(data: ByteRange, indent: string, scan: JsonSegments): Generator<string> {
  if (data.length <= chunkBytes) {
    const formatted = JSON.stringify(JSON.parse(data.toString()), null, 2);
    yield indent ? formatted.replaceAll('\n', '\n' + indent) : formatted;
    return;
  }
  if (data.at(0) === 0x22) {
    yield '"';
    let tail = '';
    for (const part of stringParts(data)) {
      scan.check?.();
      let text = tail + part;
      tail = /[\uD800-\uDBFF]$/u.test(text) ? text.slice(-1) : '';
      if (tail) text = text.slice(0, -1);
      yield JSON.stringify(text).slice(1, -1);
    }
    if (tail) yield JSON.stringify(tail).slice(1, -1);
    yield '"';
    return;
  }
  const object = data.at(0) === 0x7b;
  yield object ? '{' : '[';
  const next = indent + '  ';
  let first = true;
  if (object) {
    for (const { name, value } of scan.members(data)) {
      yield (first ? '\n' : ',\n') + next + JSON.stringify(name) + ': ';
      first = false;
      yield* pretty(value, next, scan);
    }
  } else {
    for (const { group, value } of arrayGroups(data, scan)) {
      scan.check?.();
      yield (first ? '\n' : ',\n') + next;
      first = false;
      if (group) {
        const batch = JSON.parse('[' + group.toString() + ']');
        // 略去外层数组括号、换行以及首行两个缩进空格。
        yield JSON.stringify(batch, null, 2).slice(4, -2).replaceAll('\n', '\n' + indent);
      } else yield* pretty(value, next, scan);
    }
  }
  if (!first) yield '\n' + indent;
  yield object ? '}' : ']';
}

// 与 formatToolText 一致：只有直接字段中存在多行字符串才使用命令日志布局。
function* toolParts(data: ByteRange, scan: JsonSegments): Generator<string> {
  if (data.at(0) === 0x22) return yield* stringParts(data);
  if (data.at(0) === 0x7b) {
    for (const entry of scan.members(data)) {
      if (!multiline(entry.value, scan)) continue;
      let first = true;
      for (const { name, value } of scan.members(data)) {
        yield (first ? '' : '\n\n') + name + (multiline(value, scan) ? ':\n' : ': ');
        first = false;
        if (value.at(0) === 0x22) yield* stringParts(value);
        else yield* pretty(value, '', scan);
      }
      return;
    }
  }
  yield* pretty(data, '', scan);
}

function* coalesce(parts: Iterable<string>) {
  let pending = '';
  for (const part of parts) {
    pending += part;
    if (pending.length >= chunkBytes / 2) {
      yield pending;
      pending = '';
    }
  }
  if (pending) yield pending;
}

export function largeText(store: Store, session: string, source: string, id: string, path: string, check?: () => void) {
  if (source !== 'file_snapshot' && source !== 'args' && source !== 'output') return;
  const reader = source === 'file_snapshot'
    ? largeDiff(store, session, id, path, threshold, check)
    : largeEvent(store, session, id, source === 'args' ? 'tool_call' : 'tool_result', threshold, check);
  if (!reader) return;
  const { data, close } = reader;
  return (function* () {
    try {
      if (source === 'file_snapshot') return yield* decode(data, false);
      const scan = new JsonSegments(check);
      const value = scan.field(data, source);
      if (!value) throw new ApiError(40401, '当前会话中没有这份详情');
      yield* coalesce(toolParts(value, scan));
    } finally { close(); }
  })();
}
