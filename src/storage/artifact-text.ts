import { ApiError } from '../shared/errors.ts';
import type { DatabaseConnection } from './database-connection.ts';
import { largeEvent, largeDiff } from './artifact-bytes.ts';
import type { ByteRange } from './artifact-bytes.ts';
import { textPart } from './artifact-seek.ts';
import type { SeekIndex, TextPart } from './artifact-seek.ts';
import { chunkBytes, escaped, JsonSegments } from './json-segments.ts';

const threshold = 2 * 1024 * 1024;
const backslash = 0x5c;
// 缩短解码字符串及跨段拼接时的临时副本。
const decodeBytes = 32 * 1024;

// 无论顺序解码还是从末尾截取，边界都不能落在 UTF-8 字符或 JSON 转义内部。
function boundary(data: ByteRange, pos: number, json: boolean) {
  if (pos >= data.length) return data.length;
  while ((data.at(pos) & 0xc0) === 0x80) pos--;
  if (!json) return pos;
  if (escaped(data, pos)) return pos - 1;
  for (let i = pos - 2; i >= pos - 5; i--) {
    if (data.at(i) === backslash && data.at(i + 1) === 0x75 && !escaped(data, i)) return i;
  }
  return pos;
}

function* decode(data: ByteRange, json: boolean) {
  for (let start = 0; start < data.length;) {
    const end = boundary(data, start + decodeBytes, json);
    yield textPart(data, json ? 'string' : 'diff', start, end);
    start = end;
  }
}

// 末尾片段只供定位期间先读。按 UTF-16 截取时保留完整的代理对与 CRLF。
function excerpt(text: string) {
  let start = Math.max(0, text.length - 4096);
  if (start && (/[\uDC00-\uDFFF]/u.test(text[start]) || (text[start] === '\n' && text[start - 1] === '\r'))) start++;
  return text.slice(start);
}

const tailBytes = decodeBytes;

function stringTail(value: ByteRange): string {
  const body = value.subarray(1, value.length - 1);
  const start = boundary(body, Math.max(0, body.length - tailBytes), true);
  return JSON.parse('"' + body.toString('utf8', start) + '"');
}

// 从结尾反向匹配括号，在完整成员之间截断。补齐缺失的外层容器后交给原生
// JSON 排版，去掉补出的行，只展示真实后缀。无法确认边界时等常规分页。
function prettyTail(data: ByteRange) {
  if (data.length <= chunkBytes) return;
  const start = boundary(data, data.length - tailBytes, true);
  const source = data.toString('utf8', start);
  const containers: string[] = [];
  let quoted = false;
  let cut = 0;
  for (let i = source.length - 1; i >= 0; i--) {
    const c = source[i];
    if (c === '"') {
      let j = i;
      while (j && source[j - 1] === '\\') j--;
      if ((i - j) % 2 === 0) quoted = !quoted;
    } else if (!quoted) {
      if (c === '}' || c === ']') containers.push(c);
      else if (c === '{' || c === '[') containers.pop();
      else if (c === ',' && source.length - i >= 8192) {
        cut = i + 1;
        break;
      }
      if (containers.length > 128) return;
    }
  }
  if (!containers.length || (!cut && !quoted)) return;
  // 截在超长字符串内部时，最内层也需要占位键；保留足够余量再丢弃占位部分。
  const prefix = containers.map((c, i) => c === ']' ? '[' :
    i === containers.length - 1 && !quoted ? '{' : '{"":').join('');
  try {
    const pretty = JSON.stringify(JSON.parse(prefix + (quoted ? '"' : '') + source.slice(cut)), null, 2);
    const suffix = pretty.split('\n').slice(containers.length).join('\n');
    if (quoted && suffix.length < 4096 + containers.length * 2 + 8) return;
    return excerpt(suffix);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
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
function* pretty(data: ByteRange, indent: string, scan: JsonSegments): Generator<TextPart> {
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
      let text = tail + part.text;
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
        yield textPart(group, 'array', 0, group.length, indent);
      } else yield* pretty(value, next, scan);
    }
  }
  if (!first) yield '\n' + indent;
  yield object ? '}' : ']';
}

// 与 formatToolText 一致：只有直接字段中存在多行字符串才使用命令日志布局。
function* toolParts(data: ByteRange, scan: JsonSegments, tail?: (text: string) => void): Generator<TextPart> {
  if (data.at(0) === 0x22) {
    if (tail && data.length > tailBytes) tail(excerpt(stringTail(data)));
    return yield* stringParts(data);
  }
  if (data.at(0) === 0x7b) {
    for (const entry of scan.members(data)) {
      if (!multiline(entry.value, scan)) continue;
      // 常见命令输出在长 stdout 后还有 exitCode 等字段，按原布局保留这些字段。
      if (tail) {
        let suffix = '';
        for (const { name, value } of scan.members(data)) {
          const rest = data.byteOffset + data.length - value.byteOffset - value.length;
          if (value.at(0) === 0x22 && value.length > tailBytes && rest <= 8192) suffix = stringTail(value);
          else if (suffix) {
            const item = JSON.parse(value.toString());
            suffix += '\n\n' + name + (multiline(value, scan) ? ':\n' : ': ') +
              (typeof item === 'string' ? item : JSON.stringify(item, null, 2));
          }
        }
        if (suffix) tail(excerpt(suffix));
      }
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
  if (tail) {
    const suffix = prettyTail(data);
    if (suffix) tail(suffix);
  }
  yield* pretty(data, '', scan);
}

function* coalesce(parts: Iterable<TextPart>, index?: SeekIndex) {
  let pending = '';
  for (const part of parts) {
    index?.add(part);
    pending += typeof part === 'string' ? part : part.text;
    if (pending.length >= decodeBytes) {
      yield pending;
      pending = '';
    }
  }
  if (pending) yield pending;
}

export function largeText(store: DatabaseConnection, session: string, source: string, id: string, path: string, check?: () => void, tail?: (text: string) => void, index?: SeekIndex) {
  if (source !== 'file_snapshot' && source !== 'args' && source !== 'output') return;
  const reader = source === 'file_snapshot'
    ? largeDiff(store, session, id, path, threshold, check)
    : largeEvent(store, session, id, source === 'args' ? 'tool_call' : 'tool_result', threshold, check);
  if (!reader) return;
  const { data, close } = reader;
  return (function* () {
    try {
      if (source === 'file_snapshot') {
        if (tail) {
          const end = excerpt(data.toString('utf8', data.length - tailBytes));
          tail(end.replace(/\r?\n$/u, '').split('\n').slice(-160).join('\n') + (end.match(/\r?\n$/u)?.[0] ?? ''));
        }
        for (const part of decode(data, false)) {
          index?.add(part);
          yield part.text;
        }
        return;
      }
      const scan = new JsonSegments(check);
      const value = scan.field(data, source);
      if (!value) throw new ApiError(40401, '当前会话中没有这份详情');
      yield* coalesce(toolParts(value, scan, tail), index);
    } finally { close(); }
  })();
}
