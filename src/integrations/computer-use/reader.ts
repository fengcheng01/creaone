import type { DesktopReadResult, DesktopRedaction, DesktopTruncatedReason } from '../../../common/computer-use.ts';
import { COMPUTER_USE_LIMITS } from '../../../common/computer-use.ts';
import type { WireReadResult } from './protocol.ts';

/**
 * 结构化直读的合并逻辑：把 helper 返回的当前页（或翻页后的下一页）合成一份快照。
 * 规则：
 * - 行只在有可靠身份（绝对索引或应用提供的行标识）时按身份去重，内容相同的合法多条记录不按值合并；
 * - 没有可靠身份时，绝不按显示值删除跨页行或推断重叠：原样保留各页原始记录并如实标记歧义；
 * - 表头变化、数据版本变化、重复页、顺序变化、预算用尽时停止并如实标记范围；
 * - 只有 helper 明确给出总量、确认到达末尾、且合并后的行数与总量一致时才能声明 complete；
 *   总量或末尾没有可靠依据时返回 unknown，已知缺行时返回 partial。
 * text 模式是单份正文快照，按字符偏移分页，不走这里的合并。
 */
export type ReadStopReason =
  | 'page_budget' | 'row_budget' | 'byte_budget' | 'order_changed' | 'repeated_page' | 'header_changed'
  | 'page_mismatch' | 'unsupported_virtualized' | 'pagination_unavailable';

export type ReadTruncatedReason = ReadStopReason | DesktopTruncatedReason | 'ambiguous_identity';

export type ReadMode = Exclude<DesktopReadResult['mode'], 'text'>;

export interface ReadMergeState {
  mode: ReadMode;
  headers: string[] | null;
  /** 原始显示值；保留前导 0、小数精度、空值与本地化格式。 */
  rows: string[][];
  /** 每行的身份键；为 null 表示没有可靠身份，不能跨页合并。 */
  rowKeys: Array<string | null>;
  pagesRead: number;
  pageKeys: string[];
  /** 已合并页面的完整内容签名；配合 pageKey 双保险，防止仅首末行碰撞导致误判重复页。 */
  seenPageSignatures: string[];
  /** 上一页原始行值签名；仅用于识别无行身份且原地停滞/收尾的重复读回。 */
  lastPageSignature: string | null;
  visibleRange: { start: number; end: number } | null;
  /** 上一页自己的可见范围：用来发现翻页方向倒退。合并后的总范围不能用来判断。 */
  lastRange: { start: number; end: number } | null;
  expectedTotal: number | null;
  endReached: boolean | null;
  deduped: boolean;
  ambiguousIdentity: boolean;
  redactions: Set<DesktopRedaction>;
  /** 数据版本：应用未提供时为 null。 */
  dataVersion: string | null;
  capturedAt: string;
  stopped: ReadStopReason | DesktopTruncatedReason | undefined;
}

export function newReadState(mode: ReadMode): ReadMergeState {
  return {
    mode, headers: null, rows: [], rowKeys: [], pagesRead: 0, pageKeys: [], seenPageSignatures: [],
    lastPageSignature: null,
    visibleRange: null, lastRange: null,
    expectedTotal: null, endReached: null, deduped: false, ambiguousIdentity: false, redactions: new Set(),
    dataVersion: null, capturedAt: new Date().toISOString(), stopped: undefined,
  };
}

function rowKey(row: { id: string | null; index: number | null }): string | null {
  if (row.index !== null) return 'index:' + row.index;
  if (row.id !== null) return 'id:' + row.id;
  return null;
}

function stringBytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function rowBytes(values: string[]): number {
  return values.reduce((line, cell) => line + stringBytes(cell), 0);
}

function bytesOf(state: ReadMergeState): number {
  const headerBytes = state.headers ? rowBytes(state.headers) : 0;
  return state.rows.reduce((sum, row) => sum + rowBytes(row), headerBytes);
}

/**
 * 合并 helper 返回的一页。第一页总是被接受；之后的页面要先通过表头、数据版本、重复页与范围核对。
 * 需要停止时在 stopped 里给出原因，已合并的行保留。
 */
export function mergeReadPage(
  state: ReadMergeState, page: WireReadResult, limits: { maxRows: number; maxPages: number },
): ReadMergeState {
  if (state.stopped) return state;
  // 行、身份、页键与签名都要复制：合并结果是新状态，不能改动调用方手里的上一份状态。
  const next: ReadMergeState = {
    ...state, redactions: new Set(state.redactions), rows: [...state.rows], rowKeys: [...state.rowKeys],
    pageKeys: [...state.pageKeys], seenPageSignatures: [...state.seenPageSignatures],
  };
  for (const redaction of page.redactions) next.redactions.add(redaction);
  if (!first(next) && page.headers !== null && next.headers !== null &&
      JSON.stringify(page.headers) !== JSON.stringify(next.headers)) {
    return { ...next, stopped: 'header_changed' };
  }
  if (!first(next) && page.dataVersion !== next.dataVersion) return { ...next, stopped: 'page_mismatch' };
  const pageSignature = JSON.stringify(page.rows.map(row => row.values));
  const seenKeys = new Set<string>();
  next.rowKeys.forEach(key => { if (key !== null) seenKeys.add(key); });
  const allRowsHaveSeenIdentity = page.rows.length > 0 && page.rows.every(row => {
    const key = rowKey(row);
    return key !== null && seenKeys.has(key);
  });
  // pageKey 重复必须同时满足完整内容签名已见过（或整页行都有可靠身份且全部已在已合并集合中），
  // 防止首行/末行/行数碰撞误判重复页并丢掉中间新记录。
  // 滚动步骤已确认到达末尾时，再次读到同一页是正常的收尾，不算重复页。
  if (!first(next) && page.endReached !== true && page.pageKey !== null && next.pageKeys.includes(page.pageKey) &&
      (next.seenPageSignatures.includes(pageSignature) || allRowsHaveSeenIdentity)) {
    return { ...next, stopped: 'repeated_page' };
  }
  if (!first(next) && page.visibleRange && next.lastRange && page.visibleRange.end <= next.lastRange.start) {
    return { ...next, stopped: 'page_mismatch' };
  }
  // 无可靠身份且未产生新页标识（或页标识已见过）时，整页与上一页完全一致说明滚动停在原地：
  // 已确认末尾则直接收尾不重复追加，未确认末尾则按重复页停止。
  // 不同 pageKey 的同值无身份记录会被视为合法新页并完整保留。
  const sameSpotPage = !first(next) && page.rows.length > 0 && page.rows.every(row => rowKey(row) === null) &&
    (page.pageKey === null || next.pageKeys.includes(page.pageKey)) && pageSignature === state.lastPageSignature;
  if (sameSpotPage) {
    if (page.endReached === true) {
      return { ...next, endReached: true, capturedAt: page.capturedAt, lastRange: page.visibleRange };
    }
    return { ...next, stopped: 'repeated_page' };
  }
  next.lastRange = page.visibleRange;
  next.capturedAt = page.capturedAt;
  next.dataVersion = page.dataVersion;
  next.lastPageSignature = pageSignature;
  next.seenPageSignatures.push(pageSignature);
  if (page.headers !== null) next.headers = page.headers;
  next.pagesRead += 1;
  if (page.pageKey !== null) next.pageKeys.push(page.pageKey);
  const seen = new Map<string, string>();
  next.rowKeys.forEach((key, index) => { if (key !== null) seen.set(key, JSON.stringify(next.rows[index])); });
  let usedBytes = bytesOf(next);
  let byteBudgetHit = false;
  for (const row of page.rows) {
    const key = rowKey(row);
    const currentRowBytes = rowBytes(row.values);
    if (key === null) {
      if (usedBytes + currentRowBytes > COMPUTER_USE_LIMITS.read.maxBytes) {
        byteBudgetHit = true;
        break;
      }
      // 没有可靠身份：绝不按显示值去重，原样保留并如实标记歧义。
      next.ambiguousIdentity = true;
      next.rowKeys.push(null);
      next.rows.push(row.values);
      usedBytes += currentRowBytes;
      continue;
    }
    const previous = seen.get(key);
    if (previous !== undefined) {
      if (previous !== JSON.stringify(row.values)) return { ...next, stopped: 'order_changed' };
      next.deduped = true;
      continue;
    }
    if (usedBytes + currentRowBytes > COMPUTER_USE_LIMITS.read.maxBytes) {
      byteBudgetHit = true;
      break;
    }
    seen.set(key, JSON.stringify(row.values));
    next.rowKeys.push(key);
    next.rows.push(row.values);
    usedBytes += currentRowBytes;
  }
  if (byteBudgetHit) return { ...next, stopped: 'byte_budget' };
  // 翻页后没有出现任何新行，helper 又没有确认末尾：再翻也不会有新内容。
  if (next.rows.length === state.rows.length && page.rows.length > 0 && page.endReached !== true) {
    return { ...next, stopped: 'repeated_page' };
  }
  if (page.visibleRange) {
    next.visibleRange = next.visibleRange
      ? {
        start: Math.min(next.visibleRange.start, page.visibleRange.start),
        end: Math.max(next.visibleRange.end, page.visibleRange.end),
      }
      : page.visibleRange;
  }
  next.expectedTotal = page.expectedTotal;
  next.endReached = page.endReached;
  if (page.truncatedReason) return { ...next, stopped: page.truncatedReason };
  if (next.rows.length >= limits.maxRows) return { ...next, stopped: 'row_budget' };
  if (usedBytes >= COMPUTER_USE_LIMITS.read.maxBytes) return { ...next, stopped: 'byte_budget' };
  if (next.pagesRead >= limits.maxPages && page.endReached !== true) return { ...next, stopped: 'page_budget' };
  return next;
}

function first(state: ReadMergeState): boolean {
  return state.pagesRead === 0;
}

export interface ReadCompleteness {
  completeness: DesktopReadResult['completeness'];
  truncatedReason: ReadTruncatedReason | undefined;
}

/**
 * 根据合并状态判定完整性。complete 需要三个可靠依据同时成立：helper 明确给出总量、确认到达末尾、
 * 合并后的行数与总量一致。只要有一项没有依据就是 unknown；已知还有没读到的行时是 partial 并说明原因。
 */
export function readCompleteness(state: ReadMergeState): ReadCompleteness {
  if (state.stopped) return { completeness: 'partial', truncatedReason: state.stopped };
  // 末尾未确认：明确还有下一页而这次没有翻完，是已知的部分。
  if (state.endReached === false) return { completeness: 'partial', truncatedReason: 'page_budget' };
  // 跨页行没有可靠身份：保留原始分页记录但无法证明没有重复或漏行，不能声明 complete。
  if (state.ambiguousIdentity && state.pagesRead > 1) return { completeness: 'unknown', truncatedReason: 'ambiguous_identity' };
  const total = state.expectedTotal;
  if (total === null || state.endReached !== true) return { completeness: 'unknown', truncatedReason: undefined };
  if (state.rows.length < total) return { completeness: 'partial', truncatedReason: 'unsupported_virtualized' };
  if (state.rows.length > total) return { completeness: 'partial', truncatedReason: 'page_mismatch' };
  return { completeness: 'complete', truncatedReason: undefined };
}
