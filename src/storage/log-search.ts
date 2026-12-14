import { randomBytes } from 'node:crypto';
import type { DatabaseConnection } from './database-connection.ts';

// 只用于排除不可能命中的记录。单字、双字、三字窗口分别占 4096、8192、16384 位。
// 索引与检索使用同一份小写文本和 UTF-16 窗口，包括跨代理对和标点的情况。
const bytes = (4096 + 8192 + 16384) / 8;
const single = (a: number) => Math.imul(a, 0x9e3779b1) >>> 20;
const pair = (a: number, b: number) => 4096 + (Math.imul((a << 16) | b, 0x9e3779b1) >>> 19);
const triple = (a: number, b: number, c: number) =>
  12288 + (Math.imul(Math.imul(Math.imul(a, 65599) + b, 65599) + c, 0x9e3779b1) >>> 18);

function mark(bits: Uint8Array, bit: number) {
  bits[bit >>> 3] |= 1 << (bit & 7);
}

function markText(bits: Uint8Array, content: string) {
  let a = 0, b = 0;
  for (let i = 0; i < content.length; i++) {
    const c = content.charCodeAt(i);
    mark(bits, single(c));
    if (i) mark(bits, pair(b, c));
    if (i >= 2) mark(bits, triple(a, b, c));
    a = b;
    b = c;
  }
}

function probe(term: string) {
  if (term.length === 1) return [single(term.charCodeAt(0))];
  if (term.length === 2) return [pair(term.charCodeAt(0), term.charCodeAt(1))];
  const bits = [];
  for (let i = 2; i < term.length; i++) {
    bits.push(triple(term.charCodeAt(i - 2), term.charCodeAt(i - 1), term.charCodeAt(i)));
  }
  return bits;
}

const logContent = `coalesce(payload_json ->> 'content', payload_json ->> 'text',
  payload_json -> 'output', payload_json ->> 'summary', '')`;

function logReader(store: DatabaseConnection) {
  const read = store.db.prepare(`SELECT ${logContent} AS content FROM events WHERE id=?`);
  return (id: string) => String(read.get(id)?.content ?? '').toLowerCase();
}

// 每个片段最多 96 个 UTF-8 字节。搜索词已按空白分隔，不能跨片段命中。
function logSample(content: string) {
  if (content.length <= 96 && Buffer.byteLength(content) <= 96) return content;
  const piece = (position: number, width: number) => {
    let start = Math.max(0, Math.floor((content.length - width) * position));
    let end = Math.min(content.length, start + width);
    if (/[\uDC00-\uDFFF]/u.test(content.charAt(start))) start++;
    if (/[\uD800-\uDBFF]/u.test(content.charAt(end - 1))) end--;
    return content.slice(start, end);
  };
  return [0, 0.5, 1].map(position => {
    const part = piece(position, 96);
    return Buffer.byteLength(part) <= 96 ? part : piece(position, 32);
  }).join('\n');
}

// 只记住已核对的词和不可变事件 ID，不保留原文。按连接隔离，在工作线程退出时释放。
const verified = new WeakMap<DatabaseConnection, Map<string, Set<string>>>();
function verifiedIds(store: DatabaseConnection, needle: string) {
  let entries = verified.get(store);
  if (!entries) {
    entries = new Map();
    verified.set(store, entries);
  }
  const ids = entries.get(needle) ?? new Set<string>();
  entries.delete(needle);
  if (entries.size >= 16) entries.delete(entries.keys().next().value!);
  entries.set(needle, ids);
  return ids;
}

// 同一批构建日志常有整段完全相同的输出。逐字比较通过后共享标识，不能用位图相等判断。
// 只保留最近 8 段。超出索引范围的长日志单独复制切片，最后一批完成即释放。
const segmentSize = 64 * 1024;
const segmentLimit = 4;
type Segment = { text: string; id?: string; bits?: Uint8Array };
const recent = new WeakMap<DatabaseConnection, Segment[]>();

function indexContent(store: DatabaseConnection, content: string, existing: Uint8Array | null, check?: () => void) {
  const segments = recent.get(store) ?? [];
  recent.set(store, segments);
  const parts: Segment[] = [];
  for (let i = 0; i < content.length && parts.length < segmentLimit; i += segmentSize) {
    const text = content.slice(i, i + segmentSize);
    const pos = segments.findIndex(item => item.text === text);
    const item: Segment = pos >= 0 ? segments.splice(pos, 1)[0] : {
      text: content.length <= segmentLimit * segmentSize ? text : Buffer.from(text, 'utf16le').toString('utf16le'),
    };
    segments.unshift(item);
    if (segments.length > 8) segments.pop();
    // 没有对照片段时不存占位标识，独有日志继续在 SQLite 内直接确认。
    if (pos >= 0) item.id ??= randomBytes(12).toString('base64url');
    parts.push(item);
  }
  const shared = parts.some(part => part.id);
  const ids = shared ? parts.map(part => part.id ?? '').join(',') : '';
  if (existing?.length === bytes) return { bits: existing, segments: ids };

  const bits = new Uint8Array(bytes);
  let offset = 0;
  if (shared) {
    // 仅重复片段需要单独保存位图。重新计算跨边界的二元和三元窗口。
    const words = new Uint32Array(bits.buffer);
    for (const part of parts) {
      if (!part.id) markText(bits, part.text);
      else {
        if (!part.bits) {
          part.bits = new Uint8Array(bytes);
          markText(part.bits, part.text);
        }
        const cached = new Uint32Array(part.bits.buffer);
        for (let j = 0; j < words.length; j++) words[j] |= cached[j];
      }
      if (offset) markText(bits, content.slice(offset - 2, offset + 2));
      offset += part.text.length;
    }
  }
  // 独有日志直接扫描原字符串。超长正文每批保留两个码元的重叠区。
  for (; offset < content.length; offset += segmentSize * segmentLimit) {
    check?.();
    markText(bits, content.slice(Math.max(0, offset - 2), offset + segmentSize * segmentLimit));
  }
  return { bits, segments: ids };
}

// 只在后台小批量构建。读取、计算期间不持有写锁，若事件已被删除，UPDATE 不会重建它。
export function indexLogs(store: DatabaseConnection, check?: () => void, yieldIndex?: () => boolean) {
  const limit = yieldIndex ? 32 : 16;
  const pending = store.all<{ event_id: string; signature: Uint8Array | null }>(
    'SELECT event_id,signature FROM log_search WHERE raw_start IS NULL OR segments IS NULL OR sample IS NULL LIMIT ?', limit + 1);
  if (!pending.length) { recent.delete(store); return false; }
  // 仅在原始事件中能逐字节找到检索正文时记录范围。转义或格式不同的旧记录仍走原查询。
  const read = store.db.prepare(`SELECT body, instr(CAST(payload_json AS BLOB), CAST(body AS BLOB)) AS pos
    FROM (SELECT payload_json, ${logContent} AS body FROM events WHERE id=?)`);
  const start = performance.now();
  const batch: { id: string; bits: Uint8Array; sample: string; segments: string; pos: number; size: number }[] = [];
  for (const { event_id, signature: existing } of pending) {
    check?.();
    const row = read.get(event_id);
    const raw = String(row?.body ?? '');
    const content = raw.toLowerCase();
    batch.push({ id: event_id, ...indexContent(store, content, existing, check), sample: logSample(content),
      pos: Number(row?.pos ?? 0), size: Buffer.byteLength(raw) });
    if (yieldIndex?.() || batch.length === limit || performance.now() - start >= 12) break;
  }
  if (batch.length === pending.length) recent.delete(store);
  check?.();
  const update = store.db.prepare('UPDATE log_search SET signature=?,sample=?,segments=?,raw_start=?,raw_bytes=? WHERE event_id=? AND (raw_start IS NULL OR segments IS NULL OR sample IS NULL)');
  store.transaction(() => {
    for (const item of batch) update.run(item.bits, item.sample, item.segments, item.pos, item.size, item.id);
  });
  return true;
}

// 上一次命中的位置仅用于选择读取窗口，必须在每条记录各自的正文范围内重新验证。
// 日志布局不一致时停止猜测，回到全范围字节匹配。大小写等差异仍由原检索规则处理。
function rangeMatcher(store: DatabaseConnection, needle: string) {
  const scan = store.db.prepare('SELECT creaone_find(payload_json,?,?,?) AS pos FROM events WHERE id=?');
  const nearby = store.db.prepare('SELECT instr(creaone_chunk(0,rowid,?,?),CAST(? AS BLOB)) AS pos FROM events WHERE id=?');
  const width = Buffer.byteLength(needle);
  let offset = -1;
  let misses = 0;
  return (event: string, start: number, size: number) => {
    if (offset >= 0 && misses < 3 && offset < size && width <= 4096) {
      const left = Math.max(0, offset - 2048);
      const length = Math.min(size - left, 4096 + width);
      const pos = Number(nearby.get(start - 1 + left, length, needle, event)?.pos);
      if (pos > 0) {
        offset = left + pos - 1;
        return true;
      }
      misses++;
    }
    offset = Number(scan.get(start, size, needle, event)?.pos) - 1;
    return offset >= 0;
  };
}

export function matchLogs(store: DatabaseConnection, terms: string[], workspaceId?: string, check?: () => void) {
  const needles = terms.map(t => t.toLowerCase());
  const probes = needles.map(probe);
  const hits = needles.map(term => verifiedIds(store, term));
  const confirmed = terms.map(() => new Set<string>());
  const matches = terms.map(() => new Set<string>());
  let read: ReturnType<typeof logReader> | undefined;
  let ranged: ReturnType<typeof rangeMatcher> | undefined;
  let literal: ReturnType<typeof store.db.prepare> | undefined;
  const sql = 'SELECT event_id,session_id,signature,sample,segments,raw_start,raw_bytes FROM log_search' +
    (workspaceId ? ' WHERE session_id IN (SELECT id FROM sessions WHERE workspace_id=?)' : '');
  for (const row of store.db.prepare(sql).iterate(...(workspaceId ? [workspaceId] : []))) {
    check?.();
    const id = String(row.session_id);
    const event = String(row.event_id);
    const sample = row.sample as string | null;
    const bits = row.signature as Uint8Array | null;
    let content: string | undefined;
    let segments: string[] | undefined;
    // 同一会话可分散命中。位图只用于排除，样本、已核实的事件或相同片段可以确认命中。
    for (let i = 0; i < needles.length; i++) {
      if (matches[i].has(id)) continue;
      if (hits[i].has(event) || sample?.includes(needles[i])) {
        matches[i].add(id);
        continue;
      }
      if (bits?.length === bytes && probes[i].some(bit => !(bits[bit >>> 3] & (1 << (bit & 7))))) continue;
      segments ??= row.segments ? String(row.segments).split(',') : [];

      // 没有共享片段的单词候选先在 SQLite 核实字面命中，避免将大量整份日志搬入 JS 堆。
      // 若大小写不同，仍使用与位图相同的 Unicode 小写规则复核。
      let found: boolean;
      if (segments.some(key => confirmed[i].has(key))) {
        found = true;
      } else if (!segments.length && bits && needles.length === 1 && store.incrementalReader && row.raw_start && row.raw_bytes) {
        ranged ??= rangeMatcher(store, needles[i]);
        found = ranged(event, Number(row.raw_start), Number(row.raw_bytes));
        if (!found) {
          read ??= logReader(store);
          found = read(event).includes(needles[i]);
        }
      } else if (!segments.length && bits && needles.length === 1) {
        literal ??= store.db.prepare(`SELECT CASE WHEN instr(substr(CAST(payload_json AS BLOB),?,?),CAST(? AS BLOB))
          THEN NULL ELSE ${logContent} END AS content FROM events WHERE id=?`);
        const raw = literal.get(row.raw_start, row.raw_start ? row.raw_bytes : 0, needles[i], event)?.content;
        found = raw === null || String(raw ?? '').toLowerCase().includes(needles[i]);
      } else {
        read ??= logReader(store);
        content ??= read(event);
        const offset = content.indexOf(needles[i]);
        found = offset !== -1;
        const part = Math.floor(offset / segmentSize);
        // 跨段关键词必须逐条复核，不能将相邻两个片段的交界当成单段命中。
        if (found && confirmed[i].size < 2048 && segments[part] && offset + needles[i].length <= (part + 1) * segmentSize) {
          confirmed[i].add(segments[part]);
        }
      }
      if (found) {
        matches[i].add(id);
        if (hits[i].size < 2048) hits[i].add(event);
      }
    }
  }
  return matches;
}
