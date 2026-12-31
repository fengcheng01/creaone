import { createContext, useCallback, useState, type RefObject } from "react";
import type { TaskUsage } from "../types/contract";
import { apiClient } from "../api/client";

type UsageRow = TaskUsage & { receivedAt: number };
const empty = new Map<string, UsageRow>();
export const UsageContext = createContext<ReadonlyMap<string, UsageRow>>(empty);

/** 任务用量面板的轻量动作上下文：保持 UsageContext 只读映射签名不变。 */
export interface UsageActions {
  refreshSessionUsage: (sessionId: string) => Promise<void>;
}

export const UsageActionsContext = createContext<UsageActions>({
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
  return { usage: feed.id === session.current ? feed.rows : empty, updateUsage, loadUsage };
}
