import type { DeferredTurnActivitySummary } from "../types/contract";

export interface ActivityPaginationView {
  total: number;
  remaining: number;
  canLoadMore: boolean;
  steps: number;
}

/** 分页是否结束以服务端实际返回的 total/hasMore 为准，初始历史摘要只用于首屏提示。 */
export function resolveActivityPagination(
  deferred: DeferredTurnActivitySummary | undefined,
  loadedOffset: number,
  serverTotal: number | null,
  serverHasMore: boolean,
  loadedSteps: number
): ActivityPaginationView {
  const total = serverTotal ?? deferred?.totalEvents ?? 0;
  const remaining = Math.max(0, total - Math.max(0, Math.trunc(loadedOffset)));
  return {
    total,
    remaining,
    canLoadMore: serverTotal === null ? remaining > 0 : serverHasMore,
    steps: deferred ? Math.max(deferred.totalSteps, loadedSteps) : loadedSteps
  };
}
