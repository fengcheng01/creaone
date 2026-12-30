import { createContext, useCallback, useState, type RefObject } from "react";
import type { TaskBudgetSnapshot, TaskUsage } from "../types/contract";
import { apiClient } from "../api/client";

type UsageRow = TaskUsage & { receivedAt: number };
const empty = new Map<string, UsageRow>();
export const UsageContext = createContext<ReadonlyMap<string, UsageRow>>(empty);

/** 任务用量面板的轻量动作上下文：保持 UsageContext 只读映射签名不变。 */
export interface UsageActions {
  patchBudgetSnapshot: (logicalTaskId: string, snapshot: TaskBudgetSnapshot) => void;
  refreshSessionUsage: (sessionId: string) => Promise<void>;
}

export const UsageActionsContext = createContext<UsageActions>({
  patchBudgetSnapshot: () => {},
  refreshSessionUsage: async () => {},
});

export function useUsageFeed(session: RefObject<string | null>, notify: (message: string, kind: "error") => void) {
  const [feed, setFeed] = useState({ id: "", rows: empty });
  const updateUsage = useCallback((id: string, rows: TaskUsage[]) => {
    if (session.current !== id) return;
    const receivedAt = Date.now();
    setFeed(old => {
      const next = new Map(old.id === id ? old.rows : empty);
      for (const row of rows) {
        const last = next.get(row.turnId);
        if (row.sessionId !== id || (last && last.revision > row.revision)) continue;
        next.set(row.turnId, { ...row, receivedAt });
      }
      return { id, rows: next };
    });
  }, [session]);
  const loadUsage = useCallback(async (id: string) => {
    try {
      updateUsage(id, await apiClient.taskUsage(id));
    } catch {
      if (id === session.current) notify("暂时无法同步任务用量", "error");
    }
  }, [session, updateUsage, notify]);
  const patchBudgetSnapshot = useCallback((logicalTaskId: string, snapshot: TaskBudgetSnapshot) => {
    setFeed(old => {
      if (!old.rows.size) return old;
      let changed = false;
      const next = new Map(old.rows);
      for (const [turnId, row] of old.rows) {
        if (row.logicalTaskId !== logicalTaskId) continue;
        changed = true;
        next.set(turnId, {
          ...row,
          agentExecutions: snapshot.used.agentExecutions,
          generationRequests: snapshot.used.generationRequests,
          cacheReadTokens: snapshot.used.cacheReadTokens,
          cacheCreationTokens: snapshot.used.cacheCreationTokens,
          uncachedInputTokens: snapshot.used.uncachedInputTokens,
          cacheHitRate: snapshot.used.cacheHitRate,
          usageCompleteness: snapshot.used.usageCompleteness,
          knownCostUsd: snapshot.used.knownCostUsd,
          costStatus: snapshot.used.costStatus,
          ...(snapshot.used.costSummary ? { costSummary: snapshot.used.costSummary } : {}),
          budget: snapshot,
        });
      }
      return changed ? { id: old.id, rows: next } : old;
    });
  }, []);
  return { usage: feed.id === session.current ? feed.rows : empty, updateUsage, loadUsage, patchBudgetSnapshot };
}
