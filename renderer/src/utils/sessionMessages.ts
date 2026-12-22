import type { ChatEntry } from "../types/contract";

/** 缓存追赶历史页的上限：超出后不再串行拉取，直接采用权威新页并保留向上翻页游标。 */
export const MAX_CACHE_RECONCILE_PAGES = 5;

const MAX_ENDED_TURN_IDS = 64;
const MAX_TRACKED_TURN_EPOCHS = 128;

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

/** 估算单个聊天条目的内存占用（字节，按 UTF-16 字符计，避免 JSON.stringify 开销）。 */
function estimateEntryBytes(entry: ChatEntry): number {
  let bytes = 128;
  if (entry.content) bytes += entry.content.length * 2;
  if (entry.reasoning) bytes += entry.reasoning.length * 2;
  if (entry.errorMessage) bytes += entry.errorMessage.length * 2;
  if (entry.toolCalls?.length) {
    for (const tool of entry.toolCalls) {
      bytes += 96 + (tool.toolName?.length ?? 0) * 2 + (tool.summary?.length ?? 0) * 2;
      if (tool.args) bytes += 160;
      if (tool.output !== undefined) bytes += typeof tool.output === "string" ? tool.output.length * 2 : 160;
    }
  }
  if (entry.approvals?.length) {
    for (const appr of entry.approvals) {
      bytes += 96 + (appr.title?.length ?? 0) * 2 + (appr.commandOrPath?.length ?? 0) * 2 +
        (appr.detail?.length ?? 0) * 2;
    }
  }
  if (entry.instructions?.length) {
    for (const item of entry.instructions) bytes += 48 + item.content.length * 2;
  }
  if (entry.activity?.length) bytes += entry.activity.length * 48;
  return bytes;
}

export function estimateSnapshotBytes(snapshot: SessionMessageSnapshot): number {
  let bytes = 64;
  for (const entry of snapshot.liveEntries) bytes += estimateEntryBytes(entry);
  for (const page of snapshot.history.pages) {
    for (const entry of page) bytes += estimateEntryBytes(entry);
  }
  return bytes;
}

function isValidHistoryCursorEntry(entry: ChatEntry): boolean {
  return (
    entry.role === "user" &&
    (!entry.type || entry.type === "user_message") &&
    !entry.id.startsWith("user-opt-") &&
    typeof entry.eventSeq === "number" &&
    Number.isFinite(entry.eventSeq) &&
    entry.eventSeq > 0
  );
}

function earliestUserSeq(groups: readonly (readonly ChatEntry[])[]): number | null {
  let min: number | null = null;
  for (const group of groups) {
    for (const entry of group) {
      if (!isValidHistoryCursorEntry(entry)) continue;
      const seq = entry.eventSeq!;
      if (min === null || seq < min) min = seq;
    }
  }
  return min;
}

/** 裁掉最早保留 user_message 游标之前的孤立前导条目，保证与服务端 seq < before 严格衔接。 */
function trimLeadingBefore(entries: readonly ChatEntry[], minSeq: number): ChatEntry[] {
  const startIndex = entries.findIndex(entry => typeof entry.eventSeq === "number" && entry.eventSeq >= minSeq);
  if (startIndex < 0) return [];
  return startIndex === 0 ? [...entries] : entries.slice(startIndex);
}

/**
 * 当前进程内的会话消息 LRU，同时限制最大会话数与总字节预算。
 * 超大单会话自动裁剪较早的 history.pages（保留 before 游标以便向上翻页）。
 */
export class SessionMessageCache {
  private readonly entries = new Map<string, { snapshot: SessionMessageSnapshot; bytes: number }>();
  private readonly capacity: number;
  private readonly maxTotalBytes: number;
  private totalBytes = 0;

  constructor(capacity = 12, maxTotalBytes = 8 * 1024 * 1024) {
    this.capacity = Math.max(1, Math.trunc(capacity));
    this.maxTotalBytes = Math.max(1024, Math.trunc(maxTotalBytes));
  }

  get(sessionId: string): SessionMessageSnapshot | undefined {
    const record = this.entries.get(sessionId);
    if (!record) return undefined;
    this.entries.delete(sessionId);
    this.entries.set(sessionId, record);
    return record.snapshot;
  }

  set(sessionId: string, snapshot: SessionMessageSnapshot): void {
    const existing = this.entries.get(sessionId);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(sessionId);
    }

    let stored = snapshot;
    let bytes = estimateSnapshotBytes(stored);
    // 若单条会话超出总字节预算，按最旧历史页顺序裁剪，并把 before 游标更新为最早保留的有效 user_message 序号。
    if (bytes > this.maxTotalBytes && stored.history.pages.length > 0) {
      let remainingPages = [...stored.history.pages];
      let liveEntries = stored.liveEntries;
      let before = stored.history.before;
      while (remainingPages.length > 0 && bytes > this.maxTotalBytes) {
        const candidatePages = remainingPages.slice(1);
        const nextBefore = earliestUserSeq([...candidatePages, liveEntries]);
        if (nextBefore === null) break;
        remainingPages = candidatePages
          .map(page => trimLeadingBefore(page, nextBefore))
          .filter(page => page.length > 0);
        if (remainingPages.length === 0) {
          liveEntries = trimLeadingBefore(liveEntries, nextBefore);
        }
        before = nextBefore;
        stored = { liveEntries, history: { before, pages: remainingPages } };
        bytes = estimateSnapshotBytes(stored);
      }
    }

    this.entries.set(sessionId, { snapshot: stored, bytes });
    this.totalBytes += bytes;

    while (this.entries.size > this.capacity || (this.totalBytes > this.maxTotalBytes && this.entries.size > 1)) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.totalBytes -= oldest.bytes;
      this.entries.delete(oldestKey);
    }
  }

  delete(sessionId: string): void {
    const record = this.entries.get(sessionId);
    if (!record) return;
    this.totalBytes -= record.bytes;
    this.entries.delete(sessionId);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats(): { size: number; totalBytes: number; maxTotalBytes: number } {
    return { size: this.entries.size, totalBytes: this.totalBytes, maxTotalBytes: this.maxTotalBytes };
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
  turnEpochs: Map<string, number>;
}

/**
 * 跟踪各会话实时轮次代次与活跃/停止状态，防止旧历史 REST 响应晚到时覆盖新轮停止态、
 * 丢弃请求发出后已完成的实时轮次，或让迟到启动回执复活已结束轮次。
 */
export class SessionTurnRuntimeState {
  private readonly sessions = new Map<string, SessionTurnEntry>();

  private ensure(sessionId: string): SessionTurnEntry {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = {
        epoch: 0,
        activeTurnId: null,
        stoppingTurnId: null,
        endedTurnIds: new Set(),
        turnEpochs: new Map(),
      };
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  private recordTurnEpoch(entry: SessionTurnEntry, turnId: string): void {
    entry.epoch += 1;
    entry.turnEpochs.delete(turnId);
    entry.turnEpochs.set(turnId, entry.epoch);
    while (entry.turnEpochs.size > MAX_TRACKED_TURN_EPOCHS) {
      const oldest = entry.turnEpochs.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      entry.turnEpochs.delete(oldest);
    }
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

  /** 记录实时轮次活动，用于判断旧历史快照晚到时是否应保留该轮消息。 */
  noteTurnActivity(sessionId: string, turnId: string): void {
    const entry = this.ensure(sessionId);
    this.recordTurnEpoch(entry, turnId);
  }

  isTurnAfterSnapshot(sessionId: string, turnId: string, snap: SessionTurnSnapshot): boolean {
    if (snap.sessionId !== sessionId) return false;
    const turnEpoch = this.sessions.get(sessionId)?.turnEpochs.get(turnId);
    return typeof turnEpoch === "number" && turnEpoch > snap.epoch;
  }

  hasTrackedTurn(sessionId: string, turnId: string): boolean {
    return this.sessions.get(sessionId)?.turnEpochs.has(turnId) ?? false;
  }

  /**
   * 标记轮次开始。终态优先：已结束轮次拒绝被迟到的 turn_started 或 HTTP 发送回执复活为运行中。
   */
  markTurnStarted(sessionId: string, turnId: string): boolean {
    const entry = this.ensure(sessionId);
    if (entry.endedTurnIds.has(turnId)) return false;
    if (entry.activeTurnId !== turnId) {
      entry.activeTurnId = turnId;
      if (entry.stoppingTurnId !== turnId) entry.stoppingTurnId = null;
    }
    this.recordTurnEpoch(entry, turnId);
    return true;
  }

  markTurnStopping(sessionId: string, turnId: string): void {
    const entry = this.ensure(sessionId);
    if (entry.endedTurnIds.has(turnId)) return;
    entry.stoppingTurnId = turnId;
    this.recordTurnEpoch(entry, turnId);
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
    this.recordTurnEpoch(entry, turnId);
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
  /** 实时补拉（replayGap / 结束兜底）时保留本进程已收到但尚未出现在快照中的近期轮次。 */
  preserveRecentTurns?: boolean;
}

export interface ReconcileHistoryTurnResult {
  entries: ChatEntry[];
  streamingTurnId: string | null;
  stoppingTurnId: string | null;
  stale: boolean;
}

function isTerminalAssistantEntry(entry: ChatEntry): boolean {
  return entry.role === "assistant" && !entry.isStreaming && Boolean(entry.finishReason || entry.errorMessage);
}

/**
 * 以同一份会话轮次代次原子合并历史快照与实时流式态：
 * - 旧快照不能把已结束的新轮复活为 isStreaming / active；
 * - 旧快照在途期间新收到但旧快照尚未收录的轮次（含已完成终态轮次与流式轮次）必须按原顺序保留；
 * - 终态优先，且确保“停止”按钮不因旧历史晚到而消失。
 */
export function reconcileHistoryWithLiveTurnState({
  sessionId,
  currentEntries,
  reloadedEntries,
  requestSnapshot,
  runtimeState,
  preserveRecentTurns = false,
}: ReconcileHistoryTurnInput): ReconcileHistoryTurnResult {
  const stale = !runtimeState.matches(sessionId, requestSnapshot);
  const currentByTurnAssistant = new Map<string, ChatEntry>();
  const liveStreamingAssistants = new Map<string, ChatEntry>();

  for (const entry of currentEntries) {
    if (!entry.turnId || entry.role !== "assistant") continue;
    currentByTurnAssistant.set(entry.turnId, entry);
    if (entry.isStreaming && !runtimeState.isTurnEnded(sessionId, entry.turnId)) {
      liveStreamingAssistants.set(entry.turnId, entry);
    }
  }

  let reloadedMaxSeq: number | null = null;
  let newestReloadedAt = Number.NEGATIVE_INFINITY;
  for (const entry of reloadedEntries) {
    if (typeof entry.eventSeq === "number" && Number.isFinite(entry.eventSeq)) {
      reloadedMaxSeq = reloadedMaxSeq === null ? entry.eventSeq : Math.max(reloadedMaxSeq, entry.eventSeq);
    }
    const timestamp = entry.createdAt ? Date.parse(entry.createdAt) : Number.NaN;
    if (Number.isFinite(timestamp)) newestReloadedAt = Math.max(newestReloadedAt, timestamp);
  }

  const seenIds = new Set<string>();
  const seenAssistantTurns = new Set<string>();
  const seenUserTurns = new Set<string>();
  const merged: ChatEntry[] = reloadedEntries.map(entry => {
    seenIds.add(entry.id);
    if (entry.role === "user" && !entry.imported && entry.turnId) {
      seenUserTurns.add(entry.turnId);
    }
    if (entry.role === "assistant" && entry.turnId) {
      seenAssistantTurns.add(entry.turnId);
      const local = currentByTurnAssistant.get(entry.turnId);
      const localEnded = runtimeState.isTurnEnded(sessionId, entry.turnId)
        || Boolean(local && isTerminalAssistantEntry(local));
      const reloadedTerminal = isTerminalAssistantEntry(entry);
      if (localEnded) {
        // 终态优先：本地已结束时，优先保留本地终态条目（尤其旧快照仍为流式或尚未带终态标记）。
        if (local && (entry.isStreaming || !reloadedTerminal)) {
          return local.isStreaming ? { ...local, isStreaming: false } : local;
        }
        return entry.isStreaming ? { ...entry, isStreaming: false } : entry;
      }
      if (reloadedTerminal) {
        return entry;
      }
      const live = liveStreamingAssistants.get(entry.turnId);
      if (live && entry.isStreaming) {
        return live;
      }
    }
    return entry;
  });

  // 按原始顺序补回请求发出后新收到、且旧快照完全未收录的消息（包括已完成轮次与运行中轮次）。
  for (const entry of currentEntries) {
    if (seenIds.has(entry.id)) continue;
    const isUnconfirmedOptimistic = entry.role === "user"
      && !entry.imported
      && !entry.turnId
      && entry.id.startsWith("user-opt-");
    if (isUnconfirmedOptimistic) {
      merged.push(entry);
      seenIds.add(entry.id);
      continue;
    }

    const hasNewerSeq = reloadedMaxSeq !== null
      && typeof entry.eventSeq === "number"
      && Number.isFinite(entry.eventSeq)
      && entry.eventSeq > reloadedMaxSeq;

    if (!entry.turnId) {
      if (hasNewerSeq) {
        merged.push(entry);
        seenIds.add(entry.id);
      }
      continue;
    }

    if (entry.role === "user" && !entry.imported && seenUserTurns.has(entry.turnId)) continue;
    if (entry.role === "assistant" && seenAssistantTurns.has(entry.turnId)) continue;

    const afterSnapshot = runtimeState.isTurnAfterSnapshot(sessionId, entry.turnId, requestSnapshot);
    const trackedRecent = preserveRecentTurns && runtimeState.hasTrackedTurn(sessionId, entry.turnId);
    let fallbackStreamingNew = false;
    if (!afterSnapshot && !trackedRecent && !hasNewerSeq && liveStreamingAssistants.has(entry.turnId)) {
      const live = liveStreamingAssistants.get(entry.turnId)!;
      const liveAt = live.createdAt ? Date.parse(live.createdAt) : Number.NaN;
      fallbackStreamingNew = stale
        || !Number.isFinite(newestReloadedAt)
        || !Number.isFinite(liveAt)
        || liveAt >= newestReloadedAt;
    }
    if (!afterSnapshot && !trackedRecent && !hasNewerSeq && !fallbackStreamingNew) continue;

    const retained = entry.role === "assistant"
      && entry.isStreaming
      && runtimeState.isTurnEnded(sessionId, entry.turnId)
      ? { ...entry, isStreaming: false }
      : entry;
    merged.push(retained);
    seenIds.add(retained.id);
    if (retained.role === "user" && !retained.imported && retained.turnId) {
      seenUserTurns.add(retained.turnId);
    } else if (retained.role === "assistant" && retained.turnId) {
      seenAssistantTurns.add(retained.turnId);
    }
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

  const runningEntry = merged.find(
    entry => entry.role === "assistant"
      && entry.isStreaming
      && entry.turnId
      && !runtimeState.isTurnEnded(sessionId, entry.turnId)
  );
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
