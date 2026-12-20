import type { ChatEntry } from "../types/contract";

export interface SessionMessageHistory {
  before: number | null;
  pages: ChatEntry[][];
}

export interface SessionMessageSnapshot {
  liveEntries: ChatEntry[];
  history: SessionMessageHistory;
}

export interface FetchedHistoryEntries {
  entries: ChatEntry[];
  before: number | null;
}

export interface SessionLoadTicket {
  sessionId: string;
  generation: number;
}

/**
 * 当前进程内的会话消息 LRU。缓存只服务首屏与返回切换，权威数据仍由 historyPage 补齐。
 */
export class SessionMessageCache {
  private readonly entries = new Map<string, SessionMessageSnapshot>();
  private readonly capacity: number;

  constructor(capacity = 12) {
    this.capacity = capacity;
  }

  get(sessionId: string): SessionMessageSnapshot | undefined {
    const snapshot = this.entries.get(sessionId);
    if (!snapshot) return undefined;
    this.entries.delete(sessionId);
    this.entries.set(sessionId, snapshot);
    return snapshot;
  }

  set(sessionId: string, snapshot: SessionMessageSnapshot): void {
    this.entries.delete(sessionId);
    this.entries.set(sessionId, snapshot);
    while (this.entries.size > Math.max(1, this.capacity)) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * 用单调递增的代次拒绝 A→B→A 期间旧 A 请求的迟到响应。
 */
export class SessionLoadEpoch {
  private active: string | null = null;
  private generation = 0;

  activate(sessionId: string | null): void {
    this.active = sessionId;
    this.generation += 1;
  }

  begin(sessionId: string): SessionLoadTicket {
    this.generation += 1;
    return { sessionId, generation: this.generation };
  }

  invalidate(): void {
    this.generation += 1;
  }

  isCurrent(ticket: SessionLoadTicket): boolean {
    return ticket.generation === this.generation && ticket.sessionId === this.active;
  }
}

/**
 * 将沿 before 游标取回的新页面与缓存拼接。
 * 尚未接到缓存时不返回临时中间页，避免界面先从缓存跳到旧轮再回到最新轮。
 */
export function reconcileCachedTimeline(
  cached: SessionMessageSnapshot,
  fetchedNewestFirst: readonly FetchedHistoryEntries[],
  exhausted: boolean
): SessionMessageSnapshot | null {
  if (fetchedNewestFirst.length === 0) return null;
  const chronological = [...fetchedNewestFirst].reverse();
  const newest = chronological.at(-1)!;
  const cachedGroups = [...cached.history.pages, cached.liveEntries].filter(group => group.length > 0);
  if (cachedGroups.length === 0) {
    return timelineFromPages(chronological);
  }

  const fetchedIds = new Set(chronological.flatMap(page => page.entries.map(entry => entry.id)));
  const retainedGroups: ChatEntry[][] = [];
  let overlapsCache = false;
  for (const group of cachedGroups) {
    const overlapIndex = group.findIndex(entry => fetchedIds.has(entry.id));
    if (overlapIndex >= 0) {
      overlapsCache = true;
      if (overlapIndex > 0) retainedGroups.push(group.slice(0, overlapIndex));
      break;
    }
    retainedGroups.push(group);
  }

  if (!overlapsCache) {
    return exhausted ? timelineFromPages(chronological) : null;
  }

  const fetchedOlderPages = chronological.slice(0, -1).map(page => page.entries);
  const pages = [...retainedGroups, ...fetchedOlderPages].filter(page => page.length > 0);
  return {
    liveEntries: newest.entries,
    history: {
      pages,
      before: retainedGroups.length > 0
        ? cached.history.before
        : chronological[0]
          ? chronological[0].before
          : newest.before
    }
  };
}

function timelineFromPages(chronological: readonly FetchedHistoryEntries[]): SessionMessageSnapshot {
  const newest = chronological.at(-1)!;
  return {
    liveEntries: newest.entries,
    history: {
      pages: chronological.slice(0, -1).map(page => page.entries).filter(page => page.length > 0),
      before: chronological[0] ? chronological[0].before : newest.before
    }
  };
}
