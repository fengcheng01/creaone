import type {
  PendingApprovalTarget,
  Session,
  SessionActivity,
} from "../types/contract";

export const ATTENTION_PREVIEW_LIMIT = 3;

export interface PendingAttentionItem {
  row: SessionActivity;
  session: Session;
  target?: PendingApprovalTarget;
  totalTargets: number;
}

export type TaskAttentionBucket = "confirm" | "verify" | "interrupted" | "failed" | null;

/** 与任务中心 taskActionLabel 的互斥次序保持一致：每个会话只进入一个桶。 */
export function taskAttentionBucket(
  row: Pick<SessionActivity, "status" | "recoveryCount">
): TaskAttentionBucket {
  if (row.status === "pending") return "confirm";
  if (row.recoveryCount) return "verify";
  if (row.status === "interrupted") return "interrupted";
  if (row.status === "failed") return "failed";
  return null;
}

export function formatAttentionSummary(counts: { pending: number; failed: number; verify: number; interrupted: number }): string {
  const parts: string[] = [];
  if (counts.pending > 0) parts.push(`${counts.pending} 待确认`);
  if (counts.verify > 0) parts.push(`${counts.verify} 待核对`);
  if (counts.interrupted > 0) parts.push(`${counts.interrupted} 中断`);
  if (counts.failed > 0) parts.push(`${counts.failed} 失败`);
  return parts.length <= 2 ? parts.join(" · ") : `${parts.length} 类需处理`;
}

export function countAttentionBuckets(rows: Iterable<Pick<SessionActivity, "status" | "recoveryCount">>) {
  const counts = { pending: 0, failed: 0, verify: 0, interrupted: 0 };
  for (const row of rows) {
    const bucket = taskAttentionBucket(row);
    if (bucket === "confirm") counts.pending += 1;
    else if (bucket === "failed") counts.failed += 1;
    else if (bucket === "verify") counts.verify += 1;
    else if (bucket === "interrupted") counts.interrupted += 1;
  }
  return counts;
}

export interface AttentionOrderTracker {
  readonly firstSeen: Map<string, number>;
  sequence: number;
}

export function createAttentionOrderTracker(): AttentionOrderTracker {
  return { firstSeen: new Map(), sequence: 0 };
}

/**
 * 只把 status === "pending" 的会话放进「待确认」；按首次进入等待态的顺序稳定排列。
 * 同一 sessionId 去重，同会话多个审批目标时保留首目标并暴露总数。
 */
export function selectPendingAttentionItems(
  rows: Iterable<SessionActivity>,
  sessionsById: ReadonlyMap<string, Session>,
  tracker: AttentionOrderTracker,
  previous?: readonly PendingAttentionItem[]
): PendingAttentionItem[] {
  const previousRank = new Map<string, number>();
  previous?.forEach((item, index) => previousRank.set(item.session.id, index));
  const bySessionId = new Map<string, PendingAttentionItem>();
  for (const row of rows) {
    if (row.status !== "pending") continue;
    const session = sessionsById.get(row.sessionId);
    if (!session || bySessionId.has(row.sessionId)) continue;
    const targetCount = Math.max(
      row.approvalTargets?.length ?? 0,
      row.approvalIds.length
    );
    const target = row.approvalTargets?.[0] ?? (
      row.approvalIds[0]
        ? { approvalId: row.approvalIds[0], sessionId: row.sessionId }
        : undefined
    );
    if (!tracker.firstSeen.has(row.sessionId)) {
      tracker.firstSeen.set(row.sessionId, ++tracker.sequence);
    }
    bySessionId.set(row.sessionId, { row, session, target, totalTargets: targetCount });
  }
  for (const sessionId of tracker.firstSeen.keys()) {
    if (!bySessionId.has(sessionId)) tracker.firstSeen.delete(sessionId);
  }
  return [...bySessionId.values()].sort((a, b) => {
    const aRank = previousRank.get(a.session.id);
    const bRank = previousRank.get(b.session.id);
    if (aRank !== undefined && bRank !== undefined && aRank !== bRank) return aRank - bRank;
    return (tracker.firstSeen.get(a.session.id) ?? 0) - (tracker.firstSeen.get(b.session.id) ?? 0);
  });
}

/** 展开待确认区时普通列表暂时去重；折叠待确认区时露回原行。 */
export function excludeSessionIds<T extends { id: string }>(
  items: readonly T[],
  excludedIds: ReadonlySet<string>
): T[] {
  return excludedIds.size ? items.filter(item => !excludedIds.has(item.id)) : [...items];
}

/** 合并服务端 approvalTargets 与 approvalIds，保证多目标列表包含所有可定位的审批项。 */
export function attentionTargetsForItem(
  item: Pick<PendingAttentionItem, "row" | "totalTargets">
): PendingApprovalTarget[] {
  const result: PendingApprovalTarget[] = [];
  const seen = new Set<string>();
  for (const target of item.row.approvalTargets ?? []) {
    if (!target.approvalId || seen.has(target.approvalId)) continue;
    seen.add(target.approvalId);
    result.push(target);
  }
  for (const approvalId of item.row.approvalIds) {
    if (!approvalId || seen.has(approvalId)) continue;
    seen.add(approvalId);
    result.push({ approvalId, sessionId: item.row.sessionId });
  }
  return result;
}

export function attentionTargetSummary(item: Pick<PendingAttentionItem, "row" | "target" | "totalTargets">): string {
  const label = item.target?.label?.trim() || item.target?.dagNodeId || item.target?.workflowId || "操作待确认";
  if (item.totalTargets > 1) {
    return `${label} · 共 ${item.totalTargets} 项`;
  }
  return label;
}
