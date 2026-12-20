import type { ChatEntry } from "../types/contract";

/** 缓存追赶历史页的上限：超出后不再串行拉取，直接采用权威新页并保留向上翻页游标。 */
export const MAX_CACHE_RECONCILE_PAGES = 5;

const MAX_ENDED_TURN_IDS = 64;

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

/** 仅允许普通发送产生的本地临时用户消息按“会话 + 消息类型 + turnId”兜底去重。 */
function isLocalOptimisticUserMessage(entry: ChatEntry): boolean {
  if (entry.role !== "user" || entry.imported || !entry.turnId) return false;
  return entry.id.startsWith("user-opt-") || entry.id === `user-${entry.turnId}`;
}

function userTurnFallbackKey(sessionId: string, turnId: string): string {
  return `${sessionId}:user:${turnId}`;
}

/**
 * 将沿 before 游标取回的新页面与缓存拼接。
 * - 已确认消息优先按服务端事件 ID 精确匹配；
 * - 仅普通发送产生的本地临时用户消息允许按“同一会话 + 消息类型 + turnId”兜底匹配，
 *   不误合并同轮引导、导入历史或未确认草稿；
 * - 尚未接到缓存且未耗尽/未超上限时返回 null，避免先跳到旧中间页；
 * - 耗尽或超过追赶上限仍未接上时仅返回权威新页并保留向上翻页游标，不拼不连续区段。
 */
export function reconcileCachedTimeline(
  cached: SessionMessageSnapshot,
  fetchedNewestFirst: readonly FetchedHistoryEntries[],
  exhausted: boolean,
  sessionId = ""
): SessionMessageSnapshot | null {
  if (fetchedNewestFirst.length === 0) return null;
  const chronological = [...fetchedNewestFirst].reverse();
  const newest = chronological.at(-1)!;
  const cachedGroups = [...cached.history.pages, cached.liveEntries].filter(group => group.length > 0);
  if (cachedGroups.length === 0) {
    return timelineFromPages(chronological);
  }

  const fetchedIds = new Set<string>();
  const fetchedUserTurnKeys = new Set<string>();
  for (const page of chronological) {
    for (const entry of page.entries) {
      fetchedIds.add(entry.id);
      if (entry.role === "user" && !entry.imported && entry.turnId) {
        fetchedUserTurnKeys.add(userTurnFallbackKey(sessionId, entry.turnId));
      }
    }
  }

  const matchesFetched = (entry: ChatEntry): boolean => {
    if (fetchedIds.has(entry.id)) return true;
    if (isLocalOptimisticUserMessage(entry)) {
      return fetchedUserTurnKeys.has(userTurnFallbackKey(sessionId, entry.turnId!));
    }
    return false;
  };

  const retainedGroups: ChatEntry[][] = [];
  let overlapsCache = false;
  for (const group of cachedGroups) {
    const overlapIndex = group.findIndex(matchesFetched);
    if (overlapIndex >= 0) {
      overlapsCache = true;
      if (overlapIndex > 0) {
        const prefix = group.slice(0, overlapIndex).filter(entry => !matchesFetched(entry));
        if (prefix.length > 0) retainedGroups.push(prefix);
      }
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

export interface SessionTurnSnapshot {
  sessionId: string;
  epoch: number;
}

interface SessionTurnEntry {
  epoch: number;
  activeTurnId: string | null;
  stoppingTurnId: string | null;
  endedTurnIds: Set<string>;
}

/**
 * 跟踪各会话实时轮次代次与活跃/停止状态，防止旧历史 REST 响应晚到时覆盖新轮停止态或复活已结束轮次。
 */
export class SessionTurnRuntimeState {
  private readonly sessions = new Map<string, SessionTurnEntry>();

  private ensure(sessionId: string): SessionTurnEntry {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = { epoch: 0, activeTurnId: null, stoppingTurnId: null, endedTurnIds: new Set() };
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  snapshot(sessionId: string): SessionTurnSnapshot {
    const entry = this.sessions.get(sessionId);
    return { sessionId, epoch: entry?.epoch ?? 0 };
  }

  matches(sessionId: string, snap: SessionTurnSnapshot): boolean {
    if (snap.sessionId !== sessionId) return false;
    return (this.sessions.get(sessionId)?.epoch ?? 0) === snap.epoch;
  }

  getActiveTurnId(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.activeTurnId ?? null;
  }

  getStoppingTurnId(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.stoppingTurnId ?? null;
  }

  isTurnEnded(sessionId: string, turnId: string): boolean {
    return this.sessions.get(sessionId)?.endedTurnIds.has(turnId) ?? false;
  }

  markTurnStarted(sessionId: string, turnId: string): void {
    const entry = this.ensure(sessionId);
    entry.endedTurnIds.delete(turnId);
    if (entry.activeTurnId !== turnId) {
      entry.activeTurnId = turnId;
      if (entry.stoppingTurnId !== turnId) entry.stoppingTurnId = null;
    }
    entry.epoch += 1;
  }

  markTurnStopping(sessionId: string, turnId: string): void {
    const entry = this.ensure(sessionId);
    if (entry.endedTurnIds.has(turnId)) return;
    entry.stoppingTurnId = turnId;
    entry.epoch += 1;
  }

  clearStopping(sessionId: string, turnId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.stoppingTurnId !== turnId) return;
    entry.stoppingTurnId = null;
    entry.epoch += 1;
  }

  markTurnEnded(sessionId: string, turnId: string): void {
    const entry = this.ensure(sessionId);
    entry.endedTurnIds.delete(turnId);
    entry.endedTurnIds.add(turnId);
    while (entry.endedTurnIds.size > MAX_ENDED_TURN_IDS) {
      const oldest = entry.endedTurnIds.values().next().value as string | undefined;
      if (oldest === undefined) break;
      entry.endedTurnIds.delete(oldest);
    }
    if (entry.activeTurnId === turnId) entry.activeTurnId = null;
    if (entry.stoppingTurnId === turnId) entry.stoppingTurnId = null;
    entry.epoch += 1;
  }

  hydrateFromSnapshot(sessionId: string, activeTurnId: string | null): void {
    const entry = this.ensure(sessionId);
    entry.activeTurnId = activeTurnId;
    if (entry.stoppingTurnId && entry.stoppingTurnId !== activeTurnId) {
      entry.stoppingTurnId = null;
    }
  }

  resetSession(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.activeTurnId = null;
    entry.stoppingTurnId = null;
    entry.epoch += 1;
  }

  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}

export interface ReconcileHistoryTurnInput {
  sessionId: string;
  currentEntries: ChatEntry[];
  reloadedEntries: ChatEntry[];
  requestSnapshot: SessionTurnSnapshot;
  runtimeState: SessionTurnRuntimeState;
}

export interface ReconcileHistoryTurnResult {
  entries: ChatEntry[];
  streamingTurnId: string | null;
  stoppingTurnId: string | null;
  stale: boolean;
}

/**
 * 以同一份会话轮次代次原子合并历史快照与实时流式态：
 * - 旧快照不能把已结束的新轮复活为 isStreaming / active；
 * - 旧快照在途期间新开始的流式轮次及其停止态必须保留，确保“停止”按钮不消失。
 */
export function reconcileHistoryWithLiveTurnState({
  sessionId,
  currentEntries,
  reloadedEntries,
  requestSnapshot,
  runtimeState,
}: ReconcileHistoryTurnInput): ReconcileHistoryTurnResult {
  const stale = !runtimeState.matches(sessionId, requestSnapshot);
  const currentByTurnAssistant = new Map<string, ChatEntry>();
  const liveStreamingAssistants = new Map<string, ChatEntry>();
  const liveUserByTurn = new Map<string, ChatEntry>();

  for (const entry of currentEntries) {
    if (!entry.turnId) continue;
    if (entry.role === "assistant") {
      currentByTurnAssistant.set(entry.turnId, entry);
      if (entry.isStreaming && !runtimeState.isTurnEnded(sessionId, entry.turnId)) {
        liveStreamingAssistants.set(entry.turnId, entry);
      }
    } else if (entry.role === "user") {
      liveUserByTurn.set(entry.turnId, entry);
    }
  }

  const seenAssistantTurns = new Set<string>();
  const seenUserTurns = new Set<string>();
  const merged: ChatEntry[] = reloadedEntries.map(entry => {
    if (entry.role === "user" && !entry.imported && entry.turnId) {
      seenUserTurns.add(entry.turnId);
    }
    if (entry.role === "assistant" && entry.turnId) {
      seenAssistantTurns.add(entry.turnId);
      const local = currentByTurnAssistant.get(entry.turnId);
      if (entry.isStreaming && runtimeState.isTurnEnded(sessionId, entry.turnId)) {
        // 新轮结束后旧历史响应晚到：优先保留本地已结束条目，否则剥离运行态。
        if (local && !local.isStreaming) return local;
        return { ...entry, isStreaming: false };
      }
      const live = liveStreamingAssistants.get(entry.turnId);
      if (live && entry.isStreaming) {
        return live;
      }
    }
    return entry;
  });

  // 保留请求在途期间新启动且旧快照尚未收录的流式回合（含其用户消息）。
  const newestReloadedAt = reloadedEntries.reduce((latest, entry) => {
    const timestamp = entry.createdAt ? Date.parse(entry.createdAt) : Number.NaN;
    return Number.isFinite(timestamp) ? Math.max(latest, timestamp) : latest;
  }, Number.NEGATIVE_INFINITY);
  for (const [turnId, live] of liveStreamingAssistants) {
    if (seenAssistantTurns.has(turnId)) continue;
    const liveAt = live.createdAt ? Date.parse(live.createdAt) : Number.NaN;
    const stillNewest = stale
      || !Number.isFinite(newestReloadedAt)
      || !Number.isFinite(liveAt)
      || liveAt >= newestReloadedAt;
    if (!stillNewest) continue;
    const liveUser = liveUserByTurn.get(turnId);
    if (liveUser && !seenUserTurns.has(turnId)) {
      merged.push(liveUser);
      seenUserTurns.add(turnId);
    }
    merged.push(live);
  }

  if (stale) {
    const activeTurnId = runtimeState.getActiveTurnId(sessionId);
    const stoppingTurnId = runtimeState.getStoppingTurnId(sessionId);
    return {
      entries: merged,
      streamingTurnId: activeTurnId,
      stoppingTurnId: stoppingTurnId && stoppingTurnId === activeTurnId ? stoppingTurnId : null,
      stale: true,
    };
  }

  const runningEntry = merged.find(entry => entry.role === "assistant" && entry.isStreaming && entry.turnId);
  const nextStreamingTurnId = runningEntry?.turnId ?? null;
  const currentStopping = runtimeState.getStoppingTurnId(sessionId);
  const nextStoppingTurnId = currentStopping && currentStopping === nextStreamingTurnId ? currentStopping : null;
  runtimeState.hydrateFromSnapshot(sessionId, nextStreamingTurnId);
  return {
    entries: merged,
    streamingTurnId: nextStreamingTurnId,
    stoppingTurnId: nextStoppingTurnId,
    stale: false,
  };
}
