import type { Store } from './db.ts';
import { chunkBytes, escaped, JsonSegments, largeEvent } from './json-segments.ts';

const threshold = 2 * 1024 * 1024;
const backslash = 0x5c;

function* decode(data: Buffer, json: boolean) {
  for (let start = 0; start < data.length;) {
    let end = Math.min(start + chunkBytes, data.length);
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

function stringParts(data: Buffer) {
  return decode(data.subarray(1, -1), true);
}

function multiline(data: Buffer, scan: JsonSegments) {
  if (data[0] !== 0x22) return false;
  // 只检查未被转义的换行编码，避免为了判断排版重复解码整条字符串。
  let next = chunkBytes;
  for (let i = data.indexOf(backslash); i >= 0; i = data.indexOf(backslash, i + 1)) {
    if (i >= next) { scan.check?.(); next = i + chunkBytes; }
    if (data[i + 1] === backslash) i++;
    else if (data[i + 1] === 0x6e || (data[i + 1] === 0x75 &&
      data.toString('ascii', i + 2, i + 6).toLowerCase() === '000a')) return true;
  }
  return false;
}

// 一批连续的小元素交给原生 JSON 排版，避免大数组逐个解析标量。
function* arrayGroups(data: Buffer, scan: JsonSegments) {
  let start = 0;
  let end = 0;
  for (const { value } of scan.members(data)) {
    const pos = value.byteOffset - data.byteOffset;
    const single = value.length > 1024;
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
function* pretty(data: Buffer, indent: string, scan: JsonSegments): Generator<string> {
  if (data.length <= chunkBytes) {
    const formatted = JSON.stringify(JSON.parse(data.toString()), null, 2);
    yield indent ? formatted.replaceAll('\n', '\n' + indent) : formatted;
    return;
  }
  if (data[0] === 0x22) {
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
  const object = data[0] === 0x7b;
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
function* toolParts(data: Buffer, scan: JsonSegments): Generator<string> {
  if (data[0] === 0x22) return yield* stringParts(data);
  if (data[0] === 0x7b) {
    for (const entry of scan.members(data)) {
      if (!multiline(entry.value, scan)) continue;
      let first = true;
      for (const { name, value } of scan.members(data)) {
        yield (first ? '' : '\n\n') + name + (multiline(value, scan) ? ':\n' : ': ');
        first = false;
        if (value[0] === 0x22) yield* stringParts(value);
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
  if (source === 'file_snapshot') {
    const row = store.get<{ body: Uint8Array }>(
      'SELECT CAST(diff_text AS BLOB) body FROM file_snapshots WHERE session_id=? AND id=? AND file_path=? AND octet_length(diff_text)>=?',
      session, id, path, threshold);
    if (!row) return;
    const { body } = row;
    return decode(Buffer.from(body.buffer, body.byteOffset, body.byteLength), false);
  }
  if (source !== 'args' && source !== 'output') return;
  const data = largeEvent(store, session, id, source === 'args' ? 'tool_call' : 'tool_result', threshold);
  if (!data) return;
  const scan = new JsonSegments(check);
  const value = scan.field(data, source);
  return value && coalesce(toolParts(value, scan));
}
