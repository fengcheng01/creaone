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

function logReader(store: Store) {
  const read = store.db.prepare(`SELECT coalesce(payload_json ->> 'content', payload_json ->> 'text',
    payload_json -> 'output', payload_json ->> 'summary', '') AS content FROM events WHERE id=?`);
  return (id: string) => String(read.get(id)?.content ?? '').toLowerCase();
}

// 只在后台小批量构建。读取、计算期间不持有写锁，若事件已被删除，UPDATE 不会重建它。
export function indexLogs(store: Store) {
  const pending = store.all<{ event_id: string }>('SELECT event_id FROM log_search WHERE signature IS NULL LIMIT 16');
  if (!pending.length) return false;
  const read = logReader(store);
  const start = performance.now();
  const batch: { id: string; bits: Uint8Array }[] = [];
  for (const { event_id } of pending) {
    batch.push({ id: event_id, bits: signature(read(event_id)) });
    if (performance.now() - start >= 12) break;
  }
  const update = store.db.prepare('UPDATE log_search SET signature=? WHERE event_id=? AND signature IS NULL');
  store.transaction(() => {
    for (const item of batch) update.run(item.bits, item.id);
  });
  return true;
}

export function matchLogs(store: Store, terms: string[], workspaceId?: string, check?: () => void) {
  const needles = terms.map(t => t.toLowerCase());
  const probes = needles.map(probe);
  const matches = terms.map(() => new Set<string>());
  const read = logReader(store);
  const sql = 'SELECT event_id,session_id,signature FROM log_search' +
    (workspaceId ? ' WHERE session_id IN (SELECT id FROM sessions WHERE workspace_id=?)' : '');
  for (const row of store.db.prepare(sql).iterate(...(workspaceId ? [workspaceId] : []))) {
    check?.();
    const id = String(row.session_id);
    const bits = row.signature as Uint8Array | null;
    let content: string | undefined;
    // 不同关键字可以出现在不同的日志中。缺失索引或哈希碰撞都要用原文确认。
    for (let i = 0; i < needles.length; i++) {
      if (matches[i].has(id)) continue;
      if (bits?.length === bytes && probes[i].some(bit => !(bits[bit >>> 3] & (1 << (bit & 7))))) continue;
      content ??= read(String(row.event_id));
      if (content.includes(needles[i])) matches[i].add(id);
    }
  }
  return matches;
}
