import type { Store } from '../storage/db.ts';

/** 自动补偿的最大尝试次数，超过后保留错误码等人工排查，不再无限重试。 */
export const workflowChatDeliveryMaxAttempts = 5;

function recordFailure(store: Store, runId: string, attemptId: string, code: string) {
  try {
    store.recordWorkflowChatDeliveryFailure(runId, attemptId, code);
  } catch {
    // 记录失败本身不能阻塞运行终态落库或会话打开。
  }
}

/**
 * 幂等写入编排终态后的会话总结。
 * 先在同一事务内检查是否已有对应报告，再写入助手消息和结束事件，最后标记已投递。
 * 只记录脱敏后的固定错误码，不保存可能包含路径或正文的异常文本。
 */
export function deliverWorkflowChatResult(
  store: Store,
  runId: string,
  attemptId: string,
  renderSummary: (runId: string) => string,
): boolean {
  const delivery = store.workflowChatDelivery(runId, attemptId);
  if (!delivery || delivery.status === 'delivered') return true;
  let content: string;
  try {
    // 新记录携带提交时的完整报告快照；延迟补偿不会误用后来产生的版本。
    content = (delivery.reportMd ?? renderSummary(runId)).trim() || '编排已结束。';
  } catch {
    recordFailure(store, runId, attemptId, 'summary_generation_failed');
    return false;
  }
  try {
    const run = store.workflowRun(runId);
    const runRevision = typeof delivery.runRevision === 'number' ? delivery.runRevision : undefined;
    const createdAt = new Date().toISOString();
    store.transaction(() => {
      if (!store.hasWorkflowChatDeliveryEvent(runId, attemptId, run.turnId, run.sessionId)) {
        store.append(run.sessionId, 'assistant', 'assistant_message', {
          turnId: run.turnId, content, sourceKind: 'workflow', workflowRunId: run.id, workflowAttemptId: attemptId,
          ...(runRevision !== undefined && { runRevision }),
        });
        store.append(run.sessionId, 'system', 'turn_completed', {
          sessionId: run.sessionId, turnId: run.turnId, finishReason: 'stop', createdAt,
        }, undefined, createdAt);
      }
      store.markWorkflowChatDeliveryDelivered(runId, attemptId);
    });
    return true;
  } catch {
    recordFailure(store, runId, attemptId, 'timeline_write_failed');
    return false;
  }
}

/** 打开会话或运行时启动时补偿未投递的总结，按最近失败优先且限制单次处理量。 */
export function recoverWorkflowChatDeliveries(
  store: Store,
  renderSummary: (runId: string) => string,
  sessionId?: string,
  limit = 20,
): number {
  let delivered = 0;
  for (const record of store.retriableWorkflowChatDeliveries(sessionId, workflowChatDeliveryMaxAttempts, limit)) {
    if (deliverWorkflowChatResult(store, record.runId, record.attemptId, renderSummary)) delivered++;
  }
  return delivered;
}
