import type { HistoryEvent } from '../shared/contract.ts';

export type WorkflowReportVersion = {
  runId: string;
  turnId: string;
  revision?: number;
};

const text = (value: unknown) => typeof value === 'string' ? value : '';

/**
 * 仅过滤会进入模型请求的过期编排报告，原始时间线保持不变。
 * 无版本旧报告只有在运行未进入后续版本且没有同运行的新格式报告时，才作为兼容回退保留。
 */
export function filterCurrentWorkflowReports<T extends HistoryEvent>(
  events: readonly T[],
  origins: readonly WorkflowReportVersion[],
): T[] {
  const versionedOrigins = origins.filter(origin => typeof origin.revision === 'number');
  const originByRunId = new Map(versionedOrigins.map(origin => [origin.runId, origin]));
  const originByTurnId = new Map(versionedOrigins.map(origin => [origin.turnId, origin]));
  const originOfReport = (event: HistoryEvent) => {
    if (event.type !== 'assistant_message') return undefined;
    const runId = text(event.payload.workflowRunId);
    const turnId = text(event.payload.turnId);
    return (runId ? originByRunId.get(runId) : undefined) ??
      (turnId ? originByTurnId.get(turnId) : undefined);
  };
  const currentVersionedReportRuns = new Set(events.flatMap(event => {
    const origin = originOfReport(event);
    return origin && event.payload.runRevision === origin.revision ? [origin.runId] : [];
  }));
  return events.filter(event => {
    const origin = originOfReport(event);
    if (!origin) return true;
    const deliveredRevision = typeof event.payload.runRevision === 'number' ? event.payload.runRevision : undefined;
    if (deliveredRevision !== undefined) return deliveredRevision === origin.revision;
    return (origin.revision ?? 0) <= 1 && !currentVersionedReportRuns.has(origin.runId);
  });
}
