import { parentPort, workerData } from 'node:worker_threads';
import type { SQLInputValue } from 'node:sqlite';
import { apiError } from '../shared/errors.ts';
import type {
  CreateWorkflowGraphInput, ExternalSessionCapturedMessage, ExternalSessionHarness, HarnessId, Input, MemoryPatch,
  PermissionMode, Role, SaveWorkspaceProjectActionsInput, Scene, SceneCreateInput, SceneUpdateInput, Session,
  SessionStats, StreamEvents, TaskUsage, UpdateHarnessConfigInput, UpdateWorkflowGraphInput,
} from '../shared/contract.ts';
import { runWithBusyRetry } from './database-connection.ts';
import type { ExternalSessionLocalTurn, StoredAgentTask, StoredHarnessProbe } from './db.ts';
import { publicAgentTask, Store } from './db.ts';
import { ProjectControlRepository } from './project-control-repository.ts';
import type { ProjectControlWriteOp } from './project-control-repository.ts';

export type CommitTurnEventItem = {
  role: Role;
  eventType: string;
  payload: object;
  eventId?: string;
  createdAt?: string;
  /** 若为本轮助手消息，返回其 eventId 供外部会话回读绑定。 */
  isAssistantMessage?: boolean;
};

export type CommitTurnExternalSync = {
  turnId: string;
  harnessId: ExternalSessionHarness;
  externalId: string;
  evidence: unknown;
  local: ExternalSessionLocalTurn;
  assistantContent: string;
  completedSource?: {
    messages: ExternalSessionCapturedMessage[];
    userMessageId?: string;
    sourceRevision?: string;
    sourceCwd?: string;
  };
  sourceCheckDeferred: boolean;
};

export type DatabaseWriteOp =
  | { type: 'saveHarnessProbes'; records: Record<string, StoredHarnessProbe> }
  | { type: 'createSession'; input: Input<'session'> }
  | { type: 'updateSession'; id: string; input: Input<'sessionUpdate'> }
  | { type: 'deleteSession'; id: string }
  | { type: 'appendEvent'; sessionId: string; role: Role; eventType: string; payload: object; eventId?: string; createdAt?: string; turnId?: string }
  | { type: 'saveTaskUsage'; usage: TaskUsage }
  | { type: 'saveTaskBudgetLedger'; record: import('../runtime/task-budget.ts').PersistedTaskBudgetRecord }
  | { type: 'saveSessionActiveLogicalTask'; anchor: import('../runtime/task-budget.ts').SessionLogicalTaskAnchor }
  | {
      type: 'commitUserMessage';
      sessionId: string;
      turnId: string;
      message: object;
      eventId: string;
      createdAt: string;
      scene?: Scene;
      permissionMode?: PermissionMode;
      claimHandoff?: { target: HarnessId; selectedIds: string[] };
      selection?: {
        target: HarnessId;
        modelId: string;
        providerId?: string;
        modelSource?: Session['activeModelSource'];
        stats?: SessionStats;
        switchedEvent?: { payload: object; eventId: string; createdAt: string };
      };
    }
  | { type: 'releaseHandoffSelections'; sessionId: string; selectedIds: string[]; turnId: string }
  | { type: 'assignSessionTitle'; sessionId: string; title: string; eventId?: string; createdAt?: string }
  | { type: 'assignProvisionalSessionTitle'; sessionId: string; title: string; eventId?: string; createdAt?: string }
  | { type: 'finalizeSessionTitle'; sessionId: string }
  | { type: 'completeAgentTask'; taskId: string; sessionId: string; patch: Record<string, unknown>; finishedAt: string; eventId?: string; createdAt?: string }
  | { type: 'markHandoffDelivered'; sessionId: string; selectedIds: string[]; turnId: string }
  | {
      type: 'saveHarnessBinding';
      sessionId: string;
      harnessId: HarnessId;
      externalSessionId: string;
      syncedSeq?: number;
      deliveredThroughSeq?: number;
      receiverVersion: number;
      routeId?: string;
    }
  | {
      type: 'saveSessionCompaction';
      sessionId: string;
      summaryText: string;
      compactedBeforeSeq: number;
      stats: SessionStats;
      eventPayload: object;
      eventId?: string;
      createdAt?: string;
    }
  | {
      type: 'commitTurnEvents';
      sessionId: string;
      events: CommitTurnEventItem[];
      stats?: SessionStats;
      markHandoffDelivered?: { selectedIds: string[]; turnId: string };
      releaseHandoffSelections?: { selectedIds: string[]; turnId: string };
      harnessBinding?: {
        harnessId: HarnessId;
        externalSessionId: string;
        syncedSeq?: number;
        deliveredThroughSeq?: number;
        receiverVersion: number;
        routeId?: string;
      };
      externalSync?: CommitTurnExternalSync;
    }
  | {
      type: 'recoverTurnError';
      sessionId: string;
      output: CommitTurnEventItem[];
      failure: StreamEvents['turn_error'];
      releaseHandoffSelections?: { selectedIds: string[]; turnId: string };
      eventId: string;
      createdAt: string;
    }
  | { type: 'editReview'; sessionId: string; input: Input<'reviewEdit'> }
  | { type: 'createWorkspace'; input: Input<'workspace'> }
  | { type: 'saveWorkspaceProjectActions'; id: string; input: SaveWorkspaceProjectActionsInput }
  | { type: 'createScene'; input: SceneCreateInput }
  | { type: 'updateScene'; id: string; input: SceneUpdateInput }
  | { type: 'deleteScene'; id: string }
  | { type: 'saveHarnessConfig'; id: HarnessId; patch: Pick<UpdateHarnessConfigInput, 'executablePath' | 'defaultModel' | 'sharedConnectionId' | 'sharedModelId' | 'protocol'> }
  | { type: 'saveInstalledHarnessExecutable'; id: HarnessId; executablePath: string }
  | { type: 'saveSkill'; input: Input<'skill'> }
  | { type: 'setSkillEnabled'; id: string; enabled?: boolean; scene?: string; always?: boolean }
  | { type: 'createMemory'; input: Input<'memory'> }
  | { type: 'updateMemory'; id: string; input: MemoryPatch }
  | { type: 'deleteMemory'; id: string }
  | { type: 'createWorkflowGraph'; input: CreateWorkflowGraphInput }
  | { type: 'updateWorkflowGraph'; id: string; input: UpdateWorkflowGraphInput }
  | { type: 'deleteWorkflowGraph'; id: string }
  | ProjectControlWriteOp
  | { type: 'execTransaction'; statements: Array<{ sql: string; values?: SQLInputValue[] }> };

const port = parentPort!;
const { home, busyTimeoutMs = 50, maxWaitMs = 10_000 } = workerData as {
  home: string;
  busyTimeoutMs?: number;
  maxWaitMs?: number;
};
let store: Store | undefined;

function getStore(): Store {
  // 写入 Worker 始终使用 short busy_timeout + 异步指数退避，既不丢写也不阻塞主进程。
  store ??= new Store(home, true, { busyTimeoutMs });
  return store;
}

function executeWrite(db: Store, op: DatabaseWriteOp): unknown {
  switch (op.type) {
    case 'saveHarnessProbes':
      db.saveHarnessProbes(op.records);
      return true;
    case 'createSession':
      return db.createSession(op.input);
    case 'updateSession':
      return db.updateSession(op.id, op.input);
    case 'deleteSession':
      db.deleteSession(op.id);
      return true;
    case 'appendEvent':
      return db.append(op.sessionId, op.role, op.eventType, op.payload, op.eventId, op.createdAt);
    case 'saveTaskUsage':
      db.saveTaskUsage(op.usage);
      return true;
    case 'saveTaskBudgetLedger':
      db.saveTaskBudgetLedger(op.record);
      return true;
    case 'saveSessionActiveLogicalTask':
      db.saveSessionActiveLogicalTask(op.anchor);
      return true;
    case 'commitUserMessage':
      return db.transaction(() => {
        let switchedEventId: string | undefined;
        if (op.selection) {
          const current = db.session(op.sessionId);
          const currentProvider = db.sessionProvider(op.sessionId);
          const nextModelSource = op.selection.modelSource ?? (op.selection.target === current.activeHarness ? current.activeModelSource : undefined);
          if (current.activeHarness !== op.selection.target || current.activeModel !== op.selection.modelId ||
              currentProvider !== op.selection.providerId || current.activeModelSource !== nextModelSource) {
            db.setSessionHarness(op.sessionId, op.selection.target, op.selection.modelId, op.selection.providerId, nextModelSource);
            if (op.selection.stats) db.updateSessionStats(op.sessionId, op.selection.stats);
          }
          if (op.selection.switchedEvent) {
            switchedEventId = db.append(
              op.sessionId, 'system', 'harness_switched',
              op.selection.switchedEvent.payload,
              op.selection.switchedEvent.eventId,
              op.selection.switchedEvent.createdAt,
            );
          }
        }
        if (op.claimHandoff?.selectedIds.length) {
          db.claimPendingHandoffSelections(op.sessionId, op.claimHandoff.target, op.claimHandoff.selectedIds, op.turnId);
        }
        const session = op.scene || op.permissionMode
          ? db.updateSession(op.sessionId, { scene: op.scene, permissionMode: op.permissionMode })
          : db.session(op.sessionId);
        const userEventId = db.append(op.sessionId, 'user', 'user_message', op.message, op.eventId, op.createdAt);
        return { session, userEventId, switchedEventId };
      });
    case 'releaseHandoffSelections':
      db.releaseSendingHandoffSelections(op.sessionId, op.selectedIds, op.turnId);
      return true;
    case 'assignSessionTitle':
      return db.transaction(() => {
        if (!db.assignTitle(op.sessionId, op.title)) return false;
        db.append(op.sessionId, 'system', 'session_title_updated', { sessionId: op.sessionId, title: op.title }, op.eventId, op.createdAt);
        return true;
      });
    case 'assignProvisionalSessionTitle':
      return db.transaction(() => {
        if (!db.assignProvisionalTitle(op.sessionId, op.title)) return false;
        db.append(op.sessionId, 'system', 'session_title_updated', { sessionId: op.sessionId, title: op.title }, op.eventId, op.createdAt);
        return true;
      });
    case 'finalizeSessionTitle':
      return db.finalizeTitle(op.sessionId);
    case 'completeAgentTask':
      return db.transaction(() => {
        const record = db.updateAgentTask(op.taskId, {
          ...(op.patch as Partial<StoredAgentTask>),
          finishedAt: op.finishedAt,
        });
        db.append(record.sessionId, 'tool', 'task_completed', {
          sessionId: record.sessionId,
          turnId: record.parentTurnId,
          task: publicAgentTask(record),
        }, op.eventId, op.createdAt);
        return record;
      });
    case 'markHandoffDelivered':
      db.markHandoffSelectionsDelivered(op.sessionId, op.selectedIds, op.turnId);
      return true;
    case 'saveHarnessBinding':
      db.saveHarnessBinding(op.sessionId, op.harnessId, {
        externalSessionId: op.externalSessionId,
        lastSyncedSeq: op.syncedSeq ?? db.latestEventSeq(op.sessionId),
        deliveredThroughSeq: op.deliveredThroughSeq,
        receiverVersion: op.receiverVersion,
        routeId: op.routeId,
      });
      return true;
    case 'saveSessionCompaction':
      return db.transaction(() => {
        db.saveSessionCompaction(op.sessionId, op.summaryText, op.compactedBeforeSeq, op.stats);
        return db.append(op.sessionId, 'system', 'session_compacted', op.eventPayload, op.eventId, op.createdAt);
      });
    case 'recoverTurnError':
      return db.transaction(() => {
        const session = db.get<{ updatedAt: string }>('SELECT updated_at AS updatedAt FROM sessions WHERE id=?', op.sessionId);
        if (!session) return;
        const historical = db.isSupersededTurn(op.sessionId, op.failure.turnId);
        const payload = historical ? { ...op.failure, historical: true } : op.failure;
        for (const item of op.output) {
          db.append(op.sessionId, item.role, item.eventType, item.payload, item.eventId, item.createdAt);
        }
        // Worker 在 COMMIT 后丢失回执时，沿用原 ID 纠正终态，正文由 append 幂等去重。
        db.run("UPDATE events SET type='turn_error', payload_json=? WHERE id=? AND session_id=? AND type='turn_completed'",
          JSON.stringify(payload), op.eventId, op.sessionId);
        db.append(op.sessionId, 'system', 'turn_error', payload, op.eventId, op.createdAt);
        if (op.releaseHandoffSelections?.selectedIds.length) {
          db.releaseSendingHandoffSelections(
            op.sessionId,
            op.releaseHandoffSelections.selectedIds,
            op.releaseHandoffSelections.turnId,
          );
        }
        if (historical) db.run('UPDATE sessions SET updated_at=? WHERE id=?', session.updatedAt, op.sessionId);
      });
    case 'commitTurnEvents':
      return db.transaction(() => {
        const eventIds: string[] = [];
        let assistantEventId: string | undefined;
        for (const item of op.events) {
          const eventId = db.append(op.sessionId, item.role, item.eventType, item.payload, item.eventId, item.createdAt);
          eventIds.push(eventId);
          if (item.isAssistantMessage) assistantEventId = eventId;
        }
        if (op.stats) db.updateSessionStats(op.sessionId, op.stats);
        if (op.harnessBinding) {
          db.saveHarnessBinding(op.sessionId, op.harnessBinding.harnessId, {
            externalSessionId: op.harnessBinding.externalSessionId,
            lastSyncedSeq: op.harnessBinding.syncedSeq ?? db.latestEventSeq(op.sessionId),
            deliveredThroughSeq: op.harnessBinding.deliveredThroughSeq,
            receiverVersion: op.harnessBinding.receiverVersion,
            routeId: op.harnessBinding.routeId,
          });
        }
        if (op.markHandoffDelivered?.selectedIds.length) {
          db.markHandoffSelectionsDelivered(
            op.sessionId,
            op.markHandoffDelivered.selectedIds,
            op.markHandoffDelivered.turnId,
          );
        }
        if (op.releaseHandoffSelections?.selectedIds.length) {
          db.releaseSendingHandoffSelections(
            op.sessionId,
            op.releaseHandoffSelections.selectedIds,
            op.releaseHandoffSelections.turnId,
          );
        }
        const ext = op.externalSync;
        if (ext) {
          if (ext.completedSource && !ext.sourceCheckDeferred) {
            const local: ExternalSessionLocalTurn = {
              ...ext.local,
              ...(ext.completedSource.userMessageId ? { userSourceMessageId: ext.completedSource.userMessageId } : {}),
              ...(assistantEventId ? { assistantEventId, assistantContent: ext.assistantContent } : {}),
            };
            const recorded = db.recordExternalSessionTurn(op.sessionId, ext.completedSource.messages, local);
            const recordedIncomplete = Boolean(ext.assistantContent.trim()) && !recorded.assistantComplete;
            if (!recordedIncomplete && ext.completedSource.sourceRevision) {
              db.updateExternalSessionRevision(
                op.sessionId,
                ext.completedSource.sourceRevision,
                ext.completedSource.sourceCwd,
              );
            }
            if (recordedIncomplete) {
              db.recordPendingExternalSessionTurn(
                op.sessionId, ext.turnId, ext.harnessId, ext.externalId, ext.evidence, local,
              );
            }
          } else if (ext.sourceCheckDeferred) {
            const local: ExternalSessionLocalTurn = {
              ...ext.local,
              ...(assistantEventId ? { assistantEventId, assistantContent: ext.assistantContent } : {}),
            };
            db.recordPendingExternalSessionTurn(
              op.sessionId, ext.turnId, ext.harnessId, ext.externalId, ext.evidence, local,
            );
          }
        }
        return { eventIds, assistantEventId };
      });
    case 'editReview':
      return db.editReview(op.sessionId, op.input);
    case 'createWorkspace':
      return db.createWorkspace(op.input);
    case 'saveWorkspaceProjectActions':
      db.saveWorkspaceProjectActions(op.id, op.input);
      return true;
    case 'createScene':
      return db.createScene(op.input);
    case 'updateScene':
      return db.updateScene(op.id, op.input);
    case 'deleteScene':
      db.deleteScene(op.id);
      return true;
    case 'saveHarnessConfig':
      return db.saveHarnessConfig(op.id, op.patch);
    case 'saveInstalledHarnessExecutable':
      return db.saveInstalledHarnessExecutable(op.id, op.executablePath);
    case 'saveSkill':
      return db.saveSkill(op.input);
    case 'setSkillEnabled':
      return db.setSkillEnabled(op.id, op.enabled, op.scene, op.always);
    case 'createMemory':
      return db.createMemory(op.input);
    case 'updateMemory':
      return db.updateMemory(op.id, op.input);
    case 'deleteMemory':
      db.deleteMemory(op.id);
      return true;
    case 'createWorkflowGraph':
      return db.createWorkflowGraph(op.input);
    case 'updateWorkflowGraph':
      return db.updateWorkflowGraph(op.id, op.input);
    case 'deleteWorkflowGraph':
      return db.deleteWorkflowGraph(op.id);
    case 'createProjectTask':
    case 'updateProjectTask':
    case 'archiveProjectTask':
    case 'createExecution':
    case 'beginReassign':
    case 'abortReassign':
    case 'finishReassign':
    case 'claimOutbox':
    case 'requeueDispatchingOutbox':
    case 'finishOutbox':
    case 'claimNotification':
    case 'deliverNotificationAtomic':
    case 'retryNotification':
    case 'completeNotification':
    case 'failNotification':
    case 'bindRunSession':
    case 'finishRun':
    case 'recordSkippedRun':
    case 'clearWorktree':
    case 'cancelIdleTask':
    case 'acceptTask':
    case 'reworkTask':
    case 'bindRunTurn':
    case 'cancelQueuedRun':
    case 'markSessionStopRequested':
    case 'reconcileAfterRestart':
    case 'recoverAmbiguousOutbox':
      return new ProjectControlRepository(db).execute(op);
    case 'execTransaction':
      return db.transaction(() => {
        const results: Array<{ changes: number; lastInsertRowid: number | bigint }> = [];
        for (const stmt of op.statements) {
          const res = db.run(stmt.sql, ...(stmt.values ?? []));
          results.push({ changes: Number(res.changes), lastInsertRowid: res.lastInsertRowid });
        }
        return results;
      });
  }
  const exhaustive: never = op;
  throw new Error(`未处理的数据库写入操作：${(exhaustive as { type?: string }).type ?? 'unknown'}`);
}

port.on('message', async (request: { id: number; op: DatabaseWriteOp } | null) => {
  if (!request) {
    store?.close();
    store = undefined;
    port.close();
    return;
  }
  try {
    const db = getStore();
    const recovery = request.op.type === 'recoverTurnError';
    const result = await runWithBusyRetry(() => executeWrite(db, request.op), {
      maxWaitMs: recovery ? 0 : maxWaitMs,
      onBusy: event => port.postMessage({
        kind: 'busy', id: request.id, op: request.op.type, attempt: event.attempt, delayMs: event.delayMs,
      }),
    });
    port.postMessage({ kind: 'reply', id: request.id, result });
  } catch (cause) {
    const { code, message } = apiError(cause);
    port.postMessage({ kind: 'reply', id: request.id, error: { code, message } });
  }
});
