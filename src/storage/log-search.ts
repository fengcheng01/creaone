import type { Store } from './db.ts';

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

function signature(content: string) {
  const bits = new Uint8Array(bytes);
  let a = 0, b = 0;
  for (let i = 0; i < content.length; i++) {
    const c = content.charCodeAt(i);
    mark(bits, single(c));
    if (i) mark(bits, pair(b, c));
    if (i >= 2) mark(bits, triple(a, b, c));
    a = b;
    b = c;
  }
  return bits;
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

function logReader(store: Store) {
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
const verified = new WeakMap<Store, Map<string, Set<string>>>();
function verifiedIds(store: Store, needle: string) {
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

// 只在后台小批量构建。读取、计算期间不持有写锁，若事件已被删除，UPDATE 不会重建它。
export function indexLogs(store: Store) {
  const pending = store.all<{ event_id: string; signature: Uint8Array | null }>(
    'SELECT event_id,signature FROM log_search WHERE sample IS NULL LIMIT 16');
  if (!pending.length) return false;
  const read = logReader(store);
  const start = performance.now();
  const batch: { id: string; bits: Uint8Array; sample: string }[] = [];
  for (const { event_id, signature: existing } of pending) {
    const content = read(event_id);
    batch.push({ id: event_id, bits: existing?.length === bytes ? existing : signature(content), sample: logSample(content) });
    if (performance.now() - start >= 12) break;
  }
  const update = store.db.prepare('UPDATE log_search SET signature=?,sample=? WHERE event_id=? AND sample IS NULL');
  store.transaction(() => {
    for (const item of batch) update.run(item.bits, item.sample, item.id);
  });
  return true;
}

export function matchLogs(store: Store, terms: string[], workspaceId?: string, check?: () => void) {
  const needles = terms.map(t => t.toLowerCase());
  const probes = needles.map(probe);
  const hits = needles.map(term => verifiedIds(store, term));
  const matches = terms.map(() => new Set<string>());
  let read: ReturnType<typeof logReader> | undefined;
  let confirm: ReturnType<typeof store.db.prepare> | undefined;
  const sql = 'SELECT event_id,session_id,signature,sample FROM log_search' +
    (workspaceId ? ' WHERE session_id IN (SELECT id FROM sessions WHERE workspace_id=?)' : '');
  for (const row of store.db.prepare(sql).iterate(...(workspaceId ? [workspaceId] : []))) {
    check?.();
    const id = String(row.session_id);
    const event = String(row.event_id);
    const sample = row.sample as string | null;
    const bits = row.signature as Uint8Array | null;
    let content: string | undefined;
    // 同一会话可分散命中。位图只用于排除，样本或已核对的事件 ID 才能直接确认。
    for (let i = 0; i < needles.length; i++) {
      if (matches[i].has(id)) continue;
      if (hits[i].has(event) || sample?.includes(needles[i])) {
        matches[i].add(id);
        continue;
      }
      if (bits?.length === bytes && probes[i].some(bit => !(bits[bit >>> 3] & (1 << (bit & 7))))) continue;
      // 单词候选先在 SQLite 核实字面命中，避免将大量整份日志搬入 JS 堆。
      // 若大小写不同，仍使用与位图相同的 Unicode 小写规则复核。
      let found: boolean;
      if (bits && needles.length === 1) {
        confirm ??= store.db.prepare(`SELECT CASE WHEN instr(body,?) THEN NULL ELSE body END AS content
          FROM (SELECT ${logContent} AS body FROM events WHERE id=?)`);
        const raw = confirm.get(needles[i], event)?.content;
        found = raw === null || String(raw ?? '').toLowerCase().includes(needles[i]);
      } else {
        read ??= logReader(store);
        content ??= read(event);
        found = content.includes(needles[i]);
      }
      if (found) {
        matches[i].add(id);
        if (hits[i].size < 2048) hits[i].add(event);
      }
    }
  }
  return matches;
}
