import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { PERSONAL_WORKSPACE_ID } from '../shared/contract.ts';
import { ASSISTANT_PROFILE_ID } from '../shared/personal-assistant.ts';
import { ApiError } from '../shared/errors.ts';
import {
  decodeProjectControlCursor,
  encodeProjectControlCursor,
  projectTaskPatchSchema,
  type AcceptanceCriterion,
  type AcceptProjectTaskInput,
  type CreateProjectTaskInput,
  type ExecutionOutboxItem,
  type ExecutionRun,
  type ExecutionRunStatus,
  type ProjectTask,
  type ProjectTaskEvent,
  type ProjectTaskStatus,
} from '../shared/project-control.ts';
import type { Store } from './db.ts';

const now = () => new Date().toISOString();
const TERMINAL_RUN_STATUSES: ReadonlySet<ExecutionRunStatus> = new Set([
  'succeeded', 'failed', 'cancelled', 'skipped', 'interrupted', 'needs_review',
]);
const json = <T>(value: string | null | undefined, fallback: T): T => {
  try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; }
};
const bool = (value: number | null | undefined) => value === 1;

type RunRow = Omit<ExecutionRun, 'configSnapshot' | 'worktreeEphemeral' | 'updatesScheduleCursor' | 'evidenceRefs'> & {
  configSnapshotJson: string; worktreeEphemeral: number; updatesScheduleCursor: number; evidenceRefsJson: string;
};
const runValue = ({ configSnapshotJson, worktreeEphemeral, updatesScheduleCursor, evidenceRefsJson, ...row }: RunRow): ExecutionRun => ({
  ...row,
  configSnapshot: json(configSnapshotJson, {}),
  worktreeEphemeral: bool(worktreeEphemeral),
  updatesScheduleCursor: bool(updatesScheduleCursor),
  evidenceRefs: json(evidenceRefsJson, []),
});

type TaskRow = Omit<ProjectTask,
  'acceptanceCriteria' | 'hasWaivers' | 'archivedAt' | 'assigneeName' | 'runs' | 'events'
> & {
  acceptanceCriteriaJson: string;
  hasWaivers: number;
  archivedAt: string | null;
  assigneeName: string | null;
};
const taskValue = ({ acceptanceCriteriaJson, hasWaivers, assigneeName, ...row }: TaskRow): ProjectTask => ({
  ...row,
  acceptanceCriteria: json<AcceptanceCriterion[]>(acceptanceCriteriaJson, []),
  hasWaivers: bool(hasWaivers),
  assigneeName: assigneeName || null,
});

type OutboxRow = Omit<ExecutionOutboxItem, 'payload' | 'receipt'> & { payloadJson: string; receiptJson: string };
const outboxValue = ({ payloadJson, receiptJson, ...row }: OutboxRow): ExecutionOutboxItem => ({
  ...row,
  payload: json(payloadJson, {}),
  receipt: json(receiptJson, {}),
});

export type ProjectControlWriteOp =
  | { type: 'createProjectTask'; id: string; input: CreateProjectTaskInput }
  | { type: 'updateProjectTask'; id: string; input: Record<string, unknown>; expectedRevision: number }
  | { type: 'archiveProjectTask'; id: string; expectedRevision: number }
  | { type: 'createExecution'; run: ExecutionRun; outboxRequestId: string; payload: Record<string, unknown>;
      expectedTaskRevision?: number; taskStatus?: ProjectTaskStatus; taskActiveRunId?: string | null;
      assigneeKind?: 'agent'; assigneeId?: string | null; linkedSessionId?: string | null;
      eventMessage?: string }
  | { type: 'beginReassign'; taskId: string; expectedRevision: number; expectedRunId: string }
  | { type: 'abortReassign'; taskId: string; revision: number; previousStatus: ProjectTaskStatus; reason: string;
      previousRunId?: string; previousRunStopped?: boolean }
  | { type: 'finishReassign'; taskId: string; revision: number; previousRunId: string; run: ExecutionRun;
      assigneeKind?: 'agent'; assigneeId?: string | null; linkedSessionId?: string | null;
      outboxRequestId: string; payload: Record<string, unknown> }
  | { type: 'claimOutbox'; id: string }
  | { type: 'requeueDispatchingOutbox'; id: string; reason: string; nextAttemptAt?: string }
  | { type: 'finishOutbox'; id: string; state: 'dispatched' | 'failed' | 'ambiguous'; receipt?: Record<string, unknown>;
      error?: string; run?: Partial<ExecutionRun>; eventMessage?: string; keepActive?: boolean }
  | { type: 'claimNotification'; id: string }
  | { type: 'deliverNotificationAtomic'; id: string; eventId: string; createdAt: string }
  | { type: 'retryNotification'; id: string; error: string; nextAttemptAt: string }
  | { type: 'completeNotification'; id: string; runId: string }
  | { type: 'failNotification'; id: string; runId: string; error: string }
  | {
      type: 'bindRunSession';
      runId: string;
      sessionId: string;
      taskId?: string | null;
      worktree?: {
        worktreeId: string;
        worktreePath: string;
        worktreeBranch: string;
        worktreeBaseTree: string;
        worktreeRepoId?: string | null;
        worktreeInstanceId?: string | null;
        baseSha: string | null;
      };
    }
  | { type: 'finishRun'; runId: string; status: ExecutionRunStatus; reason?: string; evidenceRefs?: string[];
      turnId?: string; sessionId?: string; eventMessage?: string; notifyState?: ExecutionRun['notifyState'];
      notification?: { requestId: string; payload: Record<string, unknown> } }
  | { type: 'bindRunTurn'; runId: string; turnId: string; sessionId: string; queueItemId?: string | null }
  | { type: 'cancelQueuedRun'; runId: string; reason: string }
  | { type: 'markSessionStopRequested'; sessionId: string; reason: string; turnId?: string }
  | { type: 'recordSkippedRun'; run: ExecutionRun }
  | { type: 'clearWorktree'; runId: string }
  | { type: 'cancelIdleTask'; taskId: string; expectedRevision: number; reason: string }
  | { type: 'acceptTask'; taskId: string; input: AcceptProjectTaskInput }
  | { type: 'reworkTask'; taskId: string; expectedRevision: number; reason: string }
  | { type: 'recoverAmbiguousOutbox' }
  | { type: 'reconcileAfterRestart' };

const TASK_SELECT = `SELECT
  t.id, t.workspace_id AS workspaceId, w.name AS workspaceName, t.title, t.description,
  t.priority, t.due_at AS dueAt, t.status, t.assignee_kind AS assigneeKind, t.assignee_id AS assigneeId,
  CASE WHEN t.assignee_kind='agent' THEN t.assignee_id ELSE NULL END AS assigneeName,
  t.active_run_id AS activeRunId, t.linked_session_id AS linkedSessionId,
  t.acceptance_criteria_json AS acceptanceCriteriaJson, t.has_waivers AS hasWaivers,
  t.source_kind AS sourceKind, t.source_ref AS sourceRef, t.parent_id AS parentId,
  t.dedupe_key AS dedupeKey, t.revision, t.archived_at AS archivedAt,
  t.created_at AS createdAt, t.updated_at AS updatedAt
  FROM project_tasks t JOIN workspaces w ON w.id = t.workspace_id`;

const RUN_SELECT = `SELECT
  id, task_id AS taskId, watch_id AS watchId, scheduled_for AS scheduledFor,
  trigger, job_kind AS jobKind, idempotency_key AS idempotencyKey,
  assignment_revision AS assignmentRevision, config_snapshot_json AS configSnapshotJson,
  workspace_id AS workspaceId, session_id AS sessionId, turn_id AS turnId,
  queue_item_id AS queueItemId, stop_requested_at AS stopRequestedAt,
  workflow_run_id AS workflowRunId, dag_run_id AS dagRunId,
  worktree_id AS worktreeId, worktree_path AS worktreePath,
  worktree_branch AS worktreeBranch, worktree_base_tree AS worktreeBaseTree,
  worktree_repo_id AS worktreeRepoId, worktree_instance_id AS worktreeInstanceId,
  worktree_ephemeral AS worktreeEphemeral,
  base_sha AS baseSha, target_sha AS targetSha,
  updates_schedule_cursor AS updatesScheduleCursor,
  schedule_target_ref AS scheduleTargetRef, schedule_cursor_generation AS scheduleCursorGeneration,
  status, reason, evidence_refs_json AS evidenceRefsJson, notify_state AS notifyState,
  started_at AS startedAt, ended_at AS endedAt, created_at AS createdAt, updated_at AS updatedAt
  FROM execution_runs`;

const OUTBOX_SELECT = `SELECT
  id, run_id AS runId, request_id AS requestId, delivery_kind AS kind,
  payload_json AS payloadJson, state, attempts, last_error AS lastError,
  next_attempt_at AS nextAttemptAt, receipt_json AS receiptJson,
  created_at AS createdAt, updated_at AS updatedAt
  FROM execution_outbox`;

/** 纯项目任务、执行记录与投递队列仓储（已彻底移除旧多 Bot 与圆桌逻辑，完整保留任务派发、重派、隔离工作树、队列与重启恢复能力）。 */
export class ProjectControlRepository {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  execute(op: ProjectControlWriteOp): unknown {
    switch (op.type) {
      case 'createProjectTask': return this.createProjectTask(op.id, op.input);
      case 'updateProjectTask': return this.updateProjectTask(op.id, op.input, op.expectedRevision);
      case 'archiveProjectTask': return this.archiveProjectTask(op.id, op.expectedRevision);
      case 'createExecution': return this.createExecution(op);
      case 'beginReassign': return this.beginReassign(op.taskId, op.expectedRevision, op.expectedRunId);
      case 'abortReassign': return this.abortReassign(op.taskId, op.revision, op.previousStatus, op.reason, op.previousRunId, op.previousRunStopped);
      case 'finishReassign': return this.finishReassign(op);
      case 'claimOutbox': return this.claimOutbox(op.id);
      case 'requeueDispatchingOutbox': return this.requeueDispatchingOutbox(op.id, op.reason, op.nextAttemptAt);
      case 'finishOutbox': return this.finishOutbox(op);
      case 'claimNotification': return this.claimNotification(op.id);
      case 'deliverNotificationAtomic': return this.deliverNotificationAtomic(op.id, op.eventId, op.createdAt);
      case 'retryNotification': return this.retryNotification(op.id, op.error, op.nextAttemptAt);
      case 'completeNotification': return this.completeNotification(op.id, op.runId);
      case 'failNotification': return this.failNotification(op.id, op.runId, op.error);
      case 'bindRunSession': return this.bindRunSession(op.runId, op.sessionId, op.taskId, op.worktree);
      case 'finishRun': return this.finishRun(op);
      case 'bindRunTurn': return this.bindRunTurn(op.runId, op.turnId, op.sessionId, op.queueItemId);
      case 'cancelQueuedRun': return this.cancelQueuedRun(op.runId, op.reason);
      case 'markSessionStopRequested': return this.markSessionStopRequested(op.sessionId, op.reason, op.turnId);
      case 'recordSkippedRun': return this.recordSkippedRun(op.run);
      case 'clearWorktree': return this.clearWorktree(op.runId);
      case 'cancelIdleTask': return this.cancelIdleTask(op.taskId, op.expectedRevision, op.reason);
      case 'acceptTask': return this.acceptTask(op.taskId, op.input);
      case 'reworkTask': return this.reworkTask(op.taskId, op.expectedRevision, op.reason);
      case 'recoverAmbiguousOutbox': return this.recoverAmbiguousOutbox();
      case 'reconcileAfterRestart': return this.reconcileAfterRestart();
    }
  }

  private event(taskId: string, kind: ProjectTaskEvent['kind'], message: string, metadata: Record<string, unknown> = {}) {
    this.store.run(
      `INSERT INTO project_task_events(id, task_id, kind, message, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      randomUUID(), taskId, kind, message, JSON.stringify(metadata), now(),
    );
  }

  /** 判断会话是否属于个人助手专属话题（普通项目任务不得误绑到助手话题）。 */
  isAssistantTopicSession(sessionId: string): boolean {
    return Boolean(this.store.get('SELECT 1 AS present FROM assistant_topics WHERE session_id=? LIMIT 1', sessionId));
  }

  tasks(filters: { workspaceId?: string; status?: string; query?: string; limit?: number; before?: string } = {}): {
    items: ProjectTask[];
    total: number;
    nextBefore?: string;
  } {
    const baseClauses: string[] = ['t.archived_at IS NULL'];
    const baseParams: SQLInputValue[] = [];
    if (filters.workspaceId) {
      baseClauses.push('t.workspace_id=?');
      baseParams.push(filters.workspaceId);
    }
    if (filters.status) {
      baseClauses.push('t.status=?');
      baseParams.push(filters.status);
    }
    if (filters.query?.trim()) {
      const like = `%${filters.query.trim()}%`;
      baseClauses.push('(t.title LIKE ? OR t.description LIKE ?)');
      baseParams.push(like, like);
    }
    const total = this.store.get<{ count: number }>(
      `SELECT count(*) AS count FROM project_tasks t WHERE ${baseClauses.join(' AND ')}`,
      ...baseParams,
    )?.count ?? 0;

    const pageClauses = [...baseClauses];
    const pageParams = [...baseParams];
    if (filters.before) {
      let decoded: { timestamp: string; id: string } | null;
      try {
        decoded = decodeProjectControlCursor(filters.before);
      } catch {
        throw new ApiError(40001, '无效的分页游标');
      }
      if (decoded) {
        pageClauses.push('(t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))');
        pageParams.push(decoded.timestamp, decoded.timestamp, decoded.id);
      }
    }
    const limit = Math.max(1, Math.min(100, filters.limit ?? 50));
    const rows = this.store.all<TaskRow>(
      `${TASK_SELECT} WHERE ${pageClauses.join(' AND ')} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`,
      ...pageParams, limit + 1,
    );
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const last = slice.at(-1);
    return {
      items: slice.map(taskValue),
      total,
      ...(hasMore && last ? { nextBefore: encodeProjectControlCursor(last.updatedAt, last.id) } : {}),
    };
  }

  task(id: string): ProjectTask {
    const row = this.store.get<TaskRow>(`${TASK_SELECT} WHERE t.id=? LIMIT 1`, id);
    if (!row) throw new ApiError(40401, '项目任务不存在');
    return taskValue(row);
  }

  taskByDedupe(workspaceId: string, dedupeKey: string): ProjectTask | undefined {
    const row = this.store.get<TaskRow>(
      `${TASK_SELECT} WHERE t.workspace_id=? AND t.dedupe_key=? AND t.archived_at IS NULL LIMIT 1`,
      workspaceId, dedupeKey,
    );
    return row ? taskValue(row) : undefined;
  }

  taskDetail(id: string): ProjectTask {
    const task = this.task(id);
    const runs = this.store.all<RunRow>(
      `${RUN_SELECT} WHERE task_id=? ORDER BY created_at DESC, id DESC LIMIT 50`, id,
    ).map(runValue);
    const events = this.store.all<{
      id: string; taskId: string; kind: ProjectTaskEvent['kind']; message: string;
      metadataJson: string; createdAt: string;
    }>(
      `SELECT id, task_id AS taskId, kind, message, metadata_json AS metadataJson, created_at AS createdAt
       FROM project_task_events WHERE task_id=? ORDER BY created_at DESC, id DESC LIMIT 100`, id,
    ).map(e => ({ id: e.id, taskId: e.taskId, kind: e.kind, message: e.message, metadata: json(e.metadataJson, {}), createdAt: e.createdAt }));
    return { ...task, runs, events };
  }

  createProjectTask(id: string, input: CreateProjectTaskInput): ProjectTask {
    if (input.linkedSessionId) {
      if (this.isAssistantTopicSession(input.linkedSessionId)) {
        throw new ApiError(40301, '普通项目任务不能关联个人助手专属话题会话');
      }
      const session = this.store.session(input.linkedSessionId);
      if (session.workspaceId !== input.workspaceId) {
        throw new ApiError(40301, '关联会话不属于任务卡所在工作空间');
      }
    }
    const criteria = input.acceptanceCriteria ?? [];
    const criterionIds = criteria.map(item => item.id);
    if (new Set(criterionIds).size !== criterionIds.length) {
      throw new ApiError(40001, '验收条件编号不能重复');
    }
    const timestamp = now();
    this.store.transaction(() => {
      try {
        this.store.run(
          `INSERT INTO project_tasks(
            id, workspace_id, title, description, priority, due_at, status, assignee_kind, assignee_id,
            linked_session_id, acceptance_criteria_json, has_waivers, source_kind, source_ref, parent_id,
            dedupe_key, revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'todo', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          id,
          input.workspaceId,
          input.title,
          input.description ?? '',
          input.priority ?? 'normal',
          input.dueAt ?? null,
          input.assigneeKind ?? 'none',
          input.assigneeId ?? null,
          input.linkedSessionId ?? null,
          JSON.stringify(criteria),
          criteria.some(item => item.status === 'waived') ? 1 : 0,
          input.sourceKind ?? 'manual',
          input.sourceRef ?? '',
          input.parentId ?? null,
          input.dedupeKey ?? null,
          timestamp, timestamp,
        );
      } catch (error) {
        if (String(error).includes('UNIQUE')) {
          throw new ApiError(40901, '同一来源的任务卡已经存在');
        }
        throw error;
      }
      this.event(id, 'created', '任务已创建', { sourceKind: input.sourceKind ?? 'manual' });
    });
    return this.taskDetail(id);
  }

  updateProjectTask(id: string, raw: Record<string, unknown>, expectedRevision: number): ProjectTask {
    const input = projectTaskPatchSchema.parse(raw);
    const current = this.task(id);
    if (current.revision !== expectedRevision) {
      throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    }
    if (current.status === 'done' && input.acceptanceCriteria !== undefined) {
      throw new ApiError(40901, '已完成任务的验收清单已锁定，不能修改；请新建关联任务跟进新增要求');
    }
    const columns: string[] = [];
    const values: SQLInputValue[] = [];
    const add = (column: string, value: SQLInputValue) => { columns.push(`${column}=?`); values.push(value); };
    if (input.title !== undefined) add('title', input.title);
    if (input.description !== undefined) add('description', input.description);
    if (input.priority !== undefined) add('priority', input.priority);
    if (input.dueAt !== undefined) add('due_at', input.dueAt);
    const rewrittenHistoryNotes: string[] = [];
    if (input.acceptanceCriteria !== undefined) {
      const ids = input.acceptanceCriteria.map(item => item.id);
      if (new Set(ids).size !== ids.length) {
        throw new ApiError(40001, '验收条件编号不能重复');
      }
      const existingById = new Map<string, AcceptanceCriterion>();
      for (const item of current.acceptanceCriteria) {
        if (!existingById.has(item.id)) existingById.set(item.id, item);
      }
      const normalizedCriteria = input.acceptanceCriteria.map(item => {
        const previous = existingById.get(item.id);
        if (previous && previous.text !== item.text && previous.status !== 'unverified') {
          rewrittenHistoryNotes.push(
            `验收条件「${previous.text}」已改写为「${item.text}」，原结论（${previous.status}）已重置为未验证`,
          );
          return {
            ...item,
            status: 'unverified' as const,
            evidenceRefs: [],
            verifiedAt: undefined,
            waivedReason: undefined,
            waivedBy: undefined,
          };
        }
        return item;
      });
      add('acceptance_criteria_json', JSON.stringify(normalizedCriteria));
      add('has_waivers', normalizedCriteria.some(item => item.status === 'waived') ? 1 : 0);
    }
    columns.push('revision=revision+1', 'updated_at=?');
    values.push(now(), id, expectedRevision);
    this.store.transaction(() => {
      const result = this.store.run(
        `UPDATE project_tasks SET ${columns.join(', ')} WHERE id=? AND revision=?`,
        ...values,
      );
      if (Number(result.changes) !== 1) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
      for (const note of rewrittenHistoryNotes) {
        this.event(id, 'comment', note);
      }
    });
    return this.taskDetail(id);
  }

  archiveProjectTask(id: string, expectedRevision: number): ProjectTask {
    const timestamp = now();
    this.store.transaction(() => {
      const current = this.task(id);
      if (current.revision !== expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
      if (current.activeRunId) throw new ApiError(40901, '任务仍有活跃执行，无法归档');
      const info = this.store.run(
        `UPDATE project_tasks SET archived_at=?, revision=revision+1, updated_at=? WHERE id=? AND revision=? AND active_run_id IS NULL`,
        timestamp, timestamp, id, expectedRevision,
      );
      if (Number(info.changes) !== 1) throw new ApiError(40901, '任务卡已变化或仍有活跃执行');
    });
    return this.task(id);
  }

  runs(filters: {
    taskId?: string; watchId?: string; sessionId?: string; status?: string; workspaceId?: string;
    limit?: number; before?: string;
  } = {}): { items: ExecutionRun[]; total: number; nextBefore?: string } {
    const baseClauses: string[] = [];
    const baseParams: SQLInputValue[] = [];
    if (filters.taskId) { baseClauses.push('task_id=?'); baseParams.push(filters.taskId); }
    if (filters.watchId) { baseClauses.push('watch_id=?'); baseParams.push(filters.watchId); }
    if (filters.sessionId) { baseClauses.push('session_id=?'); baseParams.push(filters.sessionId); }
    if (filters.status) { baseClauses.push('status=?'); baseParams.push(filters.status); }
    if (filters.workspaceId) { baseClauses.push('workspace_id=?'); baseParams.push(filters.workspaceId); }
    const baseWhere = baseClauses.length ? `WHERE ${baseClauses.join(' AND ')}` : '';
    const total = this.store.get<{ count: number }>(
      `SELECT count(*) AS count FROM execution_runs ${baseWhere}`,
      ...baseParams,
    )?.count ?? 0;

    const pageClauses = [...baseClauses];
    const pageParams = [...baseParams];
    if (filters.before) {
      let decoded: { timestamp: string; id: string } | null;
      try { decoded = decodeProjectControlCursor(filters.before); } catch { throw new ApiError(40001, '无效的分页游标'); }
      if (decoded) {
        pageClauses.push('(created_at < ? OR (created_at = ? AND id < ?))');
        pageParams.push(decoded.timestamp, decoded.timestamp, decoded.id);
      }
    }
    const where = pageClauses.length ? `WHERE ${pageClauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
    const rows = this.store.all<RunRow>(
      `${RUN_SELECT} ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...pageParams, limit + 1,
    );
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const last = slice.at(-1);
    return {
      items: slice.map(runValue),
      total,
      ...(hasMore && last ? { nextBefore: encodeProjectControlCursor(last.createdAt, last.id) } : {}),
    };
  }

  run(id: string): ExecutionRun {
    const row = this.store.get<RunRow>(`${RUN_SELECT} WHERE id=? LIMIT 1`, id);
    if (!row) throw new ApiError(40401, '执行记录不存在');
    return runValue(row);
  }

  runByTurnId(turnId: string): ExecutionRun | undefined {
    const row = this.store.get<RunRow>(`${RUN_SELECT} WHERE turn_id=? ORDER BY created_at DESC LIMIT 1`, turnId);
    return row ? runValue(row) : undefined;
  }

  runByQueueItemId(queueItemId: string): ExecutionRun | undefined {
    const row = this.store.get<RunRow>(`${RUN_SELECT} WHERE queue_item_id=? ORDER BY created_at DESC LIMIT 1`, queueItemId);
    return row ? runValue(row) : undefined;
  }

  activeRunsForSession(sessionId: string): ExecutionRun[] {
    return this.store.all<RunRow>(
      `${RUN_SELECT} WHERE session_id=? AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')
       ORDER BY created_at DESC`,
      sessionId,
    ).map(runValue);
  }

  activeRunForSession(sessionId: string): ExecutionRun | undefined {
    return this.activeRunsForSession(sessionId)[0];
  }

  stoppingRunsForSession(sessionId: string, turnId?: string): ExecutionRun[] {
    return this.store.all<RunRow>(
      `${RUN_SELECT} WHERE session_id=?
         AND stop_requested_at IS NOT NULL
         AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')
         ${turnId ? 'AND (turn_id=? OR turn_id IS NULL)' : ''}
       ORDER BY created_at DESC`,
      ...(turnId ? [sessionId, turnId] : [sessionId]),
    ).map(runValue);
  }

  bindRunSession(
    runId: string,
    sessionId: string,
    taskId?: string | null,
    worktree?: {
      worktreeId: string;
      worktreePath: string;
      worktreeBranch: string;
      worktreeBaseTree: string;
      worktreeRepoId?: string | null;
      worktreeInstanceId?: string | null;
      baseSha: string | null;
    },
  ): ExecutionRun {
    return this.store.transaction(() => {
      const current = this.run(runId);
      // T04：异步准备期间若运行已取消/终态或正在转派，严禁继续绑定会话或孤立工作树。
      if (TERMINAL_RUN_STATUSES.has(current.status) || current.status === 'stopping_for_reassign') {
        throw new ApiError(40901, '执行已取消或已进入终态，拒绝绑定会话与工作树');
      }
      const outbox = this.store.get<{ state: string }>(
        `SELECT state FROM execution_outbox WHERE run_id=? AND delivery_kind='execution' ORDER BY created_at DESC LIMIT 1`,
        runId,
      );
      if (outbox && outbox.state !== 'pending' && outbox.state !== 'dispatching') {
        throw new ApiError(40901, '执行投递已取消或状态已变化，拒绝绑定会话与工作树');
      }
      const timestamp = now();
      if (worktree) {
        this.store.run(
          `UPDATE execution_runs SET
            session_id=coalesce(session_id, ?),
            worktree_id=coalesce(worktree_id, ?),
            worktree_path=coalesce(worktree_path, ?),
            worktree_branch=coalesce(worktree_branch, ?),
            worktree_base_tree=coalesce(worktree_base_tree, ?),
            worktree_repo_id=coalesce(worktree_repo_id, ?),
            worktree_instance_id=coalesce(worktree_instance_id, ?),
            base_sha=coalesce(base_sha, ?),
            updated_at=?
           WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','skipped','interrupted','needs_review','stopping_for_reassign')`,
          sessionId,
          worktree.worktreeId,
          worktree.worktreePath,
          worktree.worktreeBranch,
          worktree.worktreeBaseTree,
          worktree.worktreeRepoId ?? null,
          worktree.worktreeInstanceId ?? null,
          worktree.baseSha,
          timestamp,
          runId,
        );
      } else {
        this.store.run(
          `UPDATE execution_runs SET session_id=coalesce(session_id, ?), updated_at=?
           WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','skipped','interrupted','needs_review','stopping_for_reassign')`,
          sessionId, timestamp, runId,
        );
      }
      if (taskId) {
        // G02：仅在当前运行仍是任务 active_run_id 时写入新绑定的执行会话，避免旧绑定迟到覆盖或长期残留旧会话。
        this.store.run(
          `UPDATE project_tasks SET linked_session_id=?, updated_at=?
           WHERE id=? AND active_run_id=?`,
          sessionId, timestamp, taskId, runId,
        );
      }
      return this.run(runId);
    });
  }

  bindRunTurn(runId: string, turnId: string, sessionId: string, queueItemId?: string | null): ExecutionRun | undefined {
    const timestamp = now();
    return this.store.transaction(() => {
      const info = this.store.run(
        `UPDATE execution_runs SET turn_id=?, session_id=?, queue_item_id=COALESCE(?, queue_item_id),
          status=CASE WHEN status IN ('pending','queued') THEN 'running' ELSE status END,
          started_at=COALESCE(started_at, ?), updated_at=?
         WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','skipped','interrupted','needs_review')`,
        turnId, sessionId, queueItemId ?? null, timestamp, timestamp, runId,
      );
      if (Number(info.changes) === 0) return undefined;
      const updated = this.run(runId);
      if (updated.status === 'running' && updated.taskId && updated.trigger !== 'watch') {
        this.store.run(
          `UPDATE project_tasks SET status='in_progress', revision=revision+1, updated_at=?
           WHERE id=? AND active_run_id=? AND status='queued'`,
          timestamp, updated.taskId, updated.id,
        );
      }
      return updated;
    });
  }

  createExecution(op: Extract<ProjectControlWriteOp, { type: 'createExecution' }>): ExecutionRun {
    return this.store.transaction(() => {
      const existing = this.store.get<RunRow>(
        `${RUN_SELECT} WHERE idempotency_key=? LIMIT 1`, op.run.idempotencyKey,
      );
      if (existing) return runValue(existing);
      const r = op.run;
      const timestamp = now();
      this.store.run(
        `INSERT INTO execution_runs(
          id, task_id, watch_id, scheduled_for, trigger, job_kind, idempotency_key,
          assignment_revision, config_snapshot_json, workspace_id, session_id, turn_id,
          queue_item_id, workflow_run_id, dag_run_id, worktree_id, worktree_path,
          worktree_branch, worktree_base_tree, worktree_repo_id, worktree_instance_id, worktree_ephemeral,
          base_sha, target_sha, updates_schedule_cursor, schedule_target_ref, schedule_cursor_generation,
          status, reason, evidence_refs_json, notify_state, started_at, ended_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.id, r.taskId, r.watchId, r.scheduledFor, r.trigger, r.jobKind, r.idempotencyKey,
        r.assignmentRevision, JSON.stringify(r.configSnapshot), r.workspaceId, r.sessionId, r.turnId,
        r.queueItemId ?? null, r.workflowRunId, r.dagRunId, r.worktreeId, r.worktreePath,
        r.worktreeBranch ?? null, r.worktreeBaseTree ?? null, r.worktreeRepoId ?? null, r.worktreeInstanceId ?? null, r.worktreeEphemeral ? 1 : 0,
        r.baseSha, r.targetSha, r.updatesScheduleCursor ? 1 : 0, r.scheduleTargetRef ?? null, r.scheduleCursorGeneration ?? 0,
        r.status, r.reason, JSON.stringify(r.evidenceRefs), r.notifyState, r.startedAt, r.endedAt, timestamp, timestamp,
      );
      this.store.run(
        `INSERT INTO execution_outbox(
          id, run_id, request_id, delivery_kind, payload_json, state, attempts, receipt_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'execution', ?, 'pending', 0, '{}', ?, ?)`,
        randomUUID(), r.id, op.outboxRequestId, JSON.stringify(op.payload), timestamp, timestamp,
      );
      if (r.taskId && op.expectedTaskRevision !== undefined) {
        const info = this.store.run(
          `UPDATE project_tasks SET
            status=?, active_run_id=?,
            assignee_kind=COALESCE(?, assignee_kind),
            assignee_id=COALESCE(?, assignee_id),
            linked_session_id=CASE WHEN ? THEN ? ELSE linked_session_id END,
            revision=revision+1, updated_at=?
           WHERE id=? AND revision=?`,
          op.taskStatus ?? 'queued',
          op.taskActiveRunId !== undefined ? op.taskActiveRunId : r.id,
          op.assigneeKind ?? null,
          op.assigneeId !== undefined ? op.assigneeId : null,
          op.linkedSessionId !== undefined ? 1 : 0,
          op.linkedSessionId !== undefined ? op.linkedSessionId : null,
          timestamp, r.taskId, op.expectedTaskRevision,
        );
        if (Number(info.changes) === 0) throw new ApiError(40901, '任务状态已变化，请刷新后重试');
        if (op.eventMessage) this.event(r.taskId, 'assigned', op.eventMessage, { runId: r.id });
      }
      return this.run(r.id);
    });
  }

  beginReassign(taskId: string, expectedRevision: number, expectedRunId: string): ProjectTask {
    return this.store.transaction(() => {
      const task = this.task(taskId);
      if (task.revision !== expectedRevision || task.activeRunId !== expectedRunId) {
        throw new ApiError(40901, '任务卡状态已变更，请刷新后重试');
      }
      const timestamp = now();
      const updated = this.store.run(
        `UPDATE project_tasks SET status='stopping_for_reassign', revision=revision+1, updated_at=?
         WHERE id=? AND revision=? AND active_run_id=?`,
        timestamp, taskId, expectedRevision, expectedRunId,
      );
      if (Number(updated.changes) !== 1) throw new ApiError(40901, '任务卡状态已变更，请刷新后重试');
      this.store.run(
        `UPDATE execution_runs SET status='stopping_for_reassign', stop_requested_at=coalesce(stop_requested_at, ?), updated_at=?
         WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','skipped','interrupted','needs_review')`,
        timestamp, timestamp, expectedRunId,
      );
      return this.task(taskId);
    });
  }

  abortReassign(taskId: string, revision: number, previousStatus: ProjectTaskStatus, reason: string,
    previousRunId?: string, previousRunStopped?: boolean): ProjectTask {
    return this.store.transaction(() => {
      const timestamp = now();
      // I05：回滚转派前必须重检旧运行是否仍存活；若已停止、终态或无有效执行载体，严禁恢复为虚假排队/运行占用。
      if (previousRunId) {
        let prevRun: ExecutionRun | undefined;
        try { prevRun = this.run(previousRunId); } catch { prevRun = undefined; }
        let hasLiveCarrier = false;
        if (prevRun && !previousRunStopped && !TERMINAL_RUN_STATUSES.has(prevRun.status)) {
          if (prevRun.turnId) {
            hasLiveCarrier = true;
          } else {
            if (prevRun.sessionId) {
              const queueRow = this.store.get<{ itemsJson: string }>(
                'SELECT items_json AS itemsJson FROM session_queues WHERE session_id=?',
                prevRun.sessionId,
              );
              const items = json<Array<{ id?: string; executionRunId?: string }>>(queueRow?.itemsJson, []);
              if (items.some(item => item.executionRunId === prevRun!.id || (Boolean(prevRun!.queueItemId) && item.id === prevRun!.queueItemId))) {
                hasLiveCarrier = true;
              }
            }
            if (!hasLiveCarrier) {
              const liveOutbox = this.store.get<{ present: number }>(
                `SELECT 1 AS present FROM execution_outbox
                 WHERE run_id=? AND delivery_kind='execution' AND state IN ('pending','dispatching') LIMIT 1`,
                prevRun.id,
              );
              hasLiveCarrier = Boolean(liveOutbox);
            }
          }
        }
        if (!hasLiveCarrier) {
          if (prevRun && !TERMINAL_RUN_STATUSES.has(prevRun.status)) {
            this.store.run(
              `UPDATE execution_outbox SET state='cancelled', last_error=?, updated_at=?
               WHERE run_id=? AND delivery_kind='execution' AND state IN ('pending','dispatching')`,
              reason, timestamp, prevRun.id,
            );
            this.store.run(
              `UPDATE execution_runs SET status='cancelled', reason=?, ended_at=coalesce(ended_at, ?), updated_at=?
               WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','skipped','interrupted','needs_review')`,
              reason, timestamp, timestamp, prevRun.id,
            );
          }
          const nextTaskStatus: ProjectTaskStatus = prevRun?.status === 'succeeded' ? 'pending_acceptance' : 'failed';
          this.store.run(
            `UPDATE project_tasks SET status=?, active_run_id=NULL, revision=revision+1, updated_at=?
             WHERE id=? AND revision=? AND status='stopping_for_reassign'`,
            nextTaskStatus, timestamp, taskId, revision,
          );
          this.event(taskId, nextTaskStatus === 'pending_acceptance' ? 'verification' : 'failed',
            `转派未完成且原执行已终止：${reason}`);
          return this.task(taskId);
        }
        const restoredStatus: ExecutionRunStatus = previousStatus === 'queued' ? 'queued'
          : previousStatus === 'waiting_approval' ? 'waiting_approval' : 'running';
        this.store.run(
          `UPDATE execution_runs SET status=?, stop_requested_at=NULL, reason=?, updated_at=?
           WHERE id=? AND status='stopping_for_reassign'`,
          restoredStatus, reason, timestamp, previousRunId,
        );
      }
      this.store.run(
        `UPDATE project_tasks SET status=?, revision=revision+1, updated_at=?
         WHERE id=? AND revision=? AND status='stopping_for_reassign'`,
        previousStatus, timestamp, taskId, revision,
      );
      this.event(taskId, 'reassigned', `转派已中止：${reason}`);
      return this.task(taskId);
    });
  }

  finishReassign(op: Extract<ProjectControlWriteOp, { type: 'finishReassign' }>): ProjectTask {
    return this.store.transaction(() => {
      const timestamp = now();
      // H01：转派同步关闭旧运行的 pending 与在途 dispatching 投递，避免重启误处置旧投递。
      this.store.run(
        `UPDATE execution_outbox SET state='cancelled', last_error='任务已转派', updated_at=?
         WHERE run_id=? AND delivery_kind='execution' AND state IN ('pending','dispatching')`,
        timestamp, op.previousRunId,
      );
      this.store.run(
        `UPDATE execution_runs SET status='cancelled', reason='任务已转派', ended_at=coalesce(ended_at, ?), updated_at=?
         WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','skipped','interrupted','needs_review')`,
        timestamp, timestamp, op.previousRunId,
      );
      this.createExecution({
        type: 'createExecution',
        run: op.run,
        outboxRequestId: op.outboxRequestId,
        payload: op.payload,
        expectedTaskRevision: op.revision,
        taskStatus: 'queued',
        taskActiveRunId: op.run.id,
        assigneeKind: op.assigneeKind,
        assigneeId: op.assigneeId,
        linkedSessionId: op.linkedSessionId,
        eventMessage: '任务已转派并重新排队',
      });
      return this.taskDetail(op.taskId);
    });
  }

  outbox(id: string): ExecutionOutboxItem {
    const row = this.store.get<OutboxRow>(`${OUTBOX_SELECT} WHERE id=? LIMIT 1`, id);
    if (!row) throw new ApiError(40401, '投递记录不存在');
    return outboxValue(row);
  }

  outboxByRequest(requestId: string): ExecutionOutboxItem | undefined {
    const row = this.store.get<OutboxRow>(`${OUTBOX_SELECT} WHERE request_id=? LIMIT 1`, requestId);
    return row ? outboxValue(row) : undefined;
  }

  pendingOutboxByRun(runId: string): ExecutionOutboxItem | undefined {
    const row = this.store.get<OutboxRow>(
      `${OUTBOX_SELECT} WHERE run_id=? AND delivery_kind='execution' AND state='pending' ORDER BY created_at ASC LIMIT 1`,
      runId,
    );
    return row ? outboxValue(row) : undefined;
  }

  pendingOutbox(limit = 50, after?: { createdAt: string; id: string }): ExecutionOutboxItem[] {
    const timestamp = now();
    const params: SQLInputValue[] = [timestamp];
    const cursorClause = after ? 'AND (created_at > ? OR (created_at = ? AND id > ?))' : '';
    if (after) params.push(after.createdAt, after.createdAt, after.id);
    params.push(limit);
    return this.store.all<OutboxRow>(
      `${OUTBOX_SELECT}
       WHERE delivery_kind='execution' AND state='pending'
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ${cursorClause}
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      ...params,
    ).map(outboxValue);
  }

  pendingNotifications(limit = 50, nowAt = now()): ExecutionOutboxItem[] {
    return this.store.all<OutboxRow>(
      `${OUTBOX_SELECT}
       WHERE delivery_kind='notification' AND state IN ('pending','retry_wait')
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY created_at ASC, id ASC LIMIT ?`,
      nowAt, limit,
    ).map(outboxValue);
  }

  claimOutbox(id: string): ExecutionOutboxItem {
    return this.store.transaction(() => {
      const timestamp = now();
      const info = this.store.run(
        `UPDATE execution_outbox SET state='dispatching', attempts=attempts+1, updated_at=?
         WHERE id=? AND state='pending'`,
        timestamp, id,
      );
      if (Number(info.changes) !== 1) throw new ApiError(40901, '投递记录已被领取或状态已变化');
      return this.outbox(id);
    });
  }

  /** G05/H05：仅在正面证明运行尚未启动且未入队时，将因读取失败滞留的 dispatching 投递带退避安全退回 pending。 */
  requeueDispatchingOutbox(id: string, reason: string, nextAttemptAt?: string): boolean {
    return this.store.transaction(() => {
      const timestamp = now();
      const row = this.store.get<{ runId: string; state: string }>(
        'SELECT run_id AS runId, state FROM execution_outbox WHERE id=? LIMIT 1',
        id,
      );
      if (!row || row.state !== 'dispatching') return false;
      const run = this.run(row.runId);
      if (run.turnId || run.queueItemId || run.status !== 'pending') return false;
      const info = this.store.run(
        `UPDATE execution_outbox SET state='pending', last_error=?, next_attempt_at=?, updated_at=?
         WHERE id=? AND state='dispatching'`,
        reason, nextAttemptAt ?? timestamp, timestamp, id,
      );
      return Number(info.changes) === 1;
    });
  }

  claimNotification(id: string): ExecutionOutboxItem {
    return this.store.transaction(() => {
      const timestamp = now();
      const info = this.store.run(
        `UPDATE execution_outbox SET state='dispatching', attempts=attempts+1, updated_at=?
         WHERE id=? AND delivery_kind='notification' AND state IN ('pending','retry_wait')`,
        timestamp, id,
      );
      if (Number(info.changes) !== 1) throw new ApiError(40901, '通知记录已被领取或状态已变化');
      return this.outbox(id);
    });
  }

  /**
   * R02：单事务原子完成通知复核、写入事件与完结状态。
   * 来源项目严格锁定创建时的 `execution_runs.workspace_id`，绝不读取可变的 `assistant_watches.workspace_id`。
   */
  deliverNotificationAtomic(id: string, eventId: string, createdAt: string):
    | { status: 'skipped' }
    | { status: 'failed'; runId: string; error: string }
    | {
        status: 'delivered';
        topicId: string;
        content: string;
        eventId: string;
        createdAt: string;
        runId: string;
        watchId: string | null;
        taskId: string | null;
        workspaceId: string | null;
        evidence: unknown;
      } {
    return this.store.transaction(() => {
      const row = this.store.get<OutboxRow>(
        `SELECT id, run_id AS runId, request_id AS requestId, delivery_kind AS deliveryKind,
           payload_json AS payloadJson, state, attempts, next_attempt_at AS nextAttemptAt,
           last_error AS lastError, receipt_json AS receiptJson, created_at AS createdAt, updated_at AS updatedAt
         FROM execution_outbox WHERE id=? AND delivery_kind='notification' LIMIT 1`,
        id,
      );
      if (!row || (row.state !== 'pending' && (row.state as string) !== 'retry_wait')) {
        return { status: 'skipped' as const };
      }
      const item = outboxValue(row);
      const failInTx = (error: string) => {
        this.store.run(
          `UPDATE execution_outbox SET state='failed', attempts=attempts+1, last_error=?, updated_at=?
           WHERE id=? AND delivery_kind='notification'`,
          error, createdAt, id,
        );
        this.store.run(
          `UPDATE execution_runs SET notify_state='failed', updated_at=? WHERE id=?`,
          createdAt, item.runId,
        );
        return { status: 'failed' as const, runId: item.runId, error };
      };
      const topicId = typeof item.payload.topicId === 'string' ? item.payload.topicId : '';
      const title = typeof item.payload.title === 'string' ? item.payload.title : '通知';
      const summary = typeof item.payload.summary === 'string' ? item.payload.summary : '';
      if (!topicId) return failInTx('通知缺少目标话题会话 ID');
      const runRow = this.store.get<{ workspaceId: string | null }>(
        'SELECT workspace_id AS workspaceId FROM execution_runs WHERE id=? LIMIT 1',
        item.runId,
      );
      if (!runRow) return failInTx('通知关联的执行记录不存在');
      if (!this.store.get('SELECT 1 AS present FROM assistant_topics WHERE session_id=? LIMIT 1', topicId)) {
        return failInTx(`目标会话已不是有效的个人助手话题（${topicId}）`);
      }
      const originWorkspaceId = runRow.workspaceId ?? null;
      if (originWorkspaceId && originWorkspaceId !== PERSONAL_WORKSPACE_ID) {
        const profileRow = this.store.get<{ authorizedWorkspaceIdsJson: string }>(
          'SELECT authorized_workspace_ids_json AS authorizedWorkspaceIdsJson FROM assistant_profile WHERE id=? LIMIT 1',
          ASSISTANT_PROFILE_ID,
        );
        const authorized = json<string[]>(profileRow?.authorizedWorkspaceIdsJson, []);
        if (!authorized.includes(originWorkspaceId)) {
          return failInTx('目标项目授权已撤销，已停止通知回流');
        }
      }
      const watchId = typeof item.payload.watchId === 'string' ? item.payload.watchId : null;
      const taskId = typeof item.payload.taskId === 'string' ? item.payload.taskId : null;
      const evidence = item.payload.evidence ?? null;
      const content = `**${title}**\n\n${summary}`;
      this.store.append(
        topicId,
        'assistant',
        'assistant_message',
        {
          content,
          watchId,
          taskId,
          runId: item.runId,
          workspaceId: originWorkspaceId,
          evidence,
        },
        eventId,
        createdAt,
      );
      this.store.run(
        `UPDATE execution_outbox SET state='dispatched', attempts=attempts+1, last_error=NULL, receipt_json=?, updated_at=?
         WHERE id=? AND delivery_kind='notification'`,
        JSON.stringify({ deliveredAt: createdAt, eventId, workspaceId: originWorkspaceId }),
        createdAt,
        id,
      );
      this.store.run(
        `UPDATE execution_runs SET notify_state='notified', updated_at=? WHERE id=?`,
        createdAt, item.runId,
      );
      return {
        status: 'delivered' as const,
        topicId,
        content,
        eventId,
        createdAt,
        runId: item.runId,
        watchId,
        taskId,
        workspaceId: originWorkspaceId,
        evidence,
      };
    });
  }

  retryNotification(id: string, error: string, nextAttemptAt: string): ExecutionOutboxItem {
    // T08：限制允许的前态，绝不把已 dispatched / failed / cancelled 的通知回退回 retry_wait。
    this.store.run(
      `UPDATE execution_outbox SET state='retry_wait', last_error=?, next_attempt_at=?, updated_at=?
       WHERE id=? AND delivery_kind='notification' AND state IN ('pending','dispatching','retry_wait')`,
      error, nextAttemptAt, now(), id,
    );
    return this.outbox(id);
  }

  completeNotification(id: string, runId: string): ExecutionOutboxItem {
    return this.store.transaction(() => {
      const timestamp = now();
      this.store.run(
        `UPDATE execution_outbox SET state='dispatched', last_error=NULL, receipt_json=?, updated_at=?
         WHERE id=? AND delivery_kind='notification'`,
        JSON.stringify({ deliveredAt: timestamp }), timestamp, id,
      );
      this.store.run(
        `UPDATE execution_runs SET notify_state='notified', updated_at=? WHERE id=?`,
        timestamp, runId,
      );
      return this.outbox(id);
    });
  }

  failNotification(id: string, runId: string, error: string): ExecutionOutboxItem {
    return this.store.transaction(() => {
      const timestamp = now();
      this.store.run(
        `UPDATE execution_outbox SET state='failed', last_error=?, updated_at=?
         WHERE id=? AND delivery_kind='notification'`,
        error, timestamp, id,
      );
      this.store.run(
        `UPDATE execution_runs SET notify_state='failed', updated_at=? WHERE id=?`,
        timestamp, runId,
      );
      return this.outbox(id);
    });
  }

  finishOutbox(op: Extract<ProjectControlWriteOp, { type: 'finishOutbox' }>): ExecutionOutboxItem {
    const timestamp = now();
    this.store.transaction(() => {
      const existingOutbox = this.outbox(op.id);
      const current = this.run(existingOutbox.runId);
      // T04：条件写守卫——已被撤权/取消、正在转派或离开 dispatching 的投递记录绝不允许被迟到回执改写为 dispatched。
      // 注意：极快启动并已完成（succeeded/failed 等）的运行允许迟到回执安全收口 outbox，第二步仍保证终态不被回退（回归 8）。
      if (op.state === 'dispatched' && (current.status === 'cancelled' || current.status === 'stopping_for_reassign')) {
        throw new ApiError(40901, '执行已取消或正在转派，拒绝置为已派发');
      }
      const info = this.store.run(
        `UPDATE execution_outbox SET state=?, last_error=?, receipt_json=?, updated_at=?
         WHERE id=? AND state='dispatching'`,
        op.state, op.error ?? null, JSON.stringify(op.receipt ?? {}), timestamp, op.id,
      );
      if (Number(info.changes) !== 1) {
        throw new ApiError(40901, '投递记录状态已变更或已取消，拒绝写回派发回执');
      }
      const item = this.outbox(op.id);
      if (op.state === 'failed') {
        if (!TERMINAL_RUN_STATUSES.has(current.status)) {
          this.finishRun({
            type: 'finishRun',
            runId: item.runId,
            status: 'failed',
            reason: op.error ?? op.run?.reason ?? '执行启动失败',
            ...(op.run?.sessionId ? { sessionId: op.run.sessionId } : {}),
            eventMessage: op.eventMessage ?? (op.error ? `执行启动失败：${op.error}` : '执行启动失败'),
          });
        }
        return;
      }
      if (op.state === 'ambiguous') {
        if (!TERMINAL_RUN_STATUSES.has(current.status)) {
          // G01：若引擎轮次已启动且仍在运行或无法确认退出，保留任务占用与运行绑定，阻止重复启动双活执行。
          if (op.keepActive && (op.run?.turnId || current.turnId)) {
            this.store.run(
              `UPDATE execution_runs SET
                session_id=coalesce(session_id, ?),
                turn_id=coalesce(turn_id, ?),
                status=CASE WHEN status IN ('pending','queued') THEN 'running' ELSE status END,
                started_at=coalesce(started_at, ?),
                reason=?,
                updated_at=?
               WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','skipped','interrupted','needs_review')`,
              op.run?.sessionId ?? null,
              op.run?.turnId ?? null,
              timestamp,
              op.error ?? '派发回执写入失败，轮次仍在运行，已保留占用',
              timestamp,
              item.runId,
            );
            if (current.taskId && current.trigger !== 'watch') {
              this.store.run(
                `UPDATE project_tasks SET
                  status=CASE WHEN status='queued' THEN 'in_progress' ELSE status END,
                  revision=CASE WHEN status='queued' THEN revision+1 ELSE revision END,
                  updated_at=?
                 WHERE id=? AND active_run_id=?`,
                timestamp, current.taskId, item.runId,
              );
              this.event(
                current.taskId,
                'progress',
                op.eventMessage ?? '引擎已启动但派发回执写入失败，已保留运行占用并禁止重复启动',
                { runId: item.runId, ambiguous: true },
              );
            }
            return;
          }
          this.finishRun({
            type: 'finishRun',
            runId: item.runId,
            status: 'needs_review',
            reason: op.error ?? '派发状态无法确认，已停止自动重试',
            ...(op.run?.sessionId ? { sessionId: op.run.sessionId } : {}),
            ...(op.run?.turnId ? { turnId: op.run.turnId } : {}),
            eventMessage: op.eventMessage ?? '执行投递状态无法确认，已停止自动重试，请人工核对',
          });
        }
        return;
      }
      if (op.run) {
        // 第一步：仅补齐缺失的元数据字段，不修改终态、ended_at，也不覆写已有 turn_id / queue_item_id。
        const metaColumns: string[] = [];
        const metaValues: SQLInputValue[] = [];
        if (op.run.sessionId) { metaColumns.push('session_id=coalesce(session_id, ?)'); metaValues.push(op.run.sessionId); }
        if (op.run.turnId) { metaColumns.push('turn_id=coalesce(turn_id, ?)'); metaValues.push(op.run.turnId); }
        if (op.run.queueItemId) { metaColumns.push('queue_item_id=coalesce(queue_item_id, ?)'); metaValues.push(op.run.queueItemId); }
        if (op.run.worktreeId !== undefined) { metaColumns.push('worktree_id=?'); metaValues.push(op.run.worktreeId); }
        if (op.run.worktreePath !== undefined) { metaColumns.push('worktree_path=?'); metaValues.push(op.run.worktreePath); }
        if (op.run.baseSha !== undefined) { metaColumns.push('base_sha=?'); metaValues.push(op.run.baseSha); }
        if (op.run.targetSha !== undefined) { metaColumns.push('target_sha=?'); metaValues.push(op.run.targetSha); }
        if (metaColumns.length) {
          metaColumns.push('updated_at=?');
          metaValues.push(timestamp);
          this.store.run(`UPDATE execution_runs SET ${metaColumns.join(', ')} WHERE id=?`, ...metaValues, item.runId);
        }
        // 第二步：仅在非终态时单调推进状态，终态绝不能被迟到投递回执回退或覆盖。
        if (!TERMINAL_RUN_STATUSES.has(current.status)) {
          if (op.run.status === 'queued') {
            this.store.run(
              `UPDATE execution_runs SET status='queued', reason=coalesce(?, reason), updated_at=?
               WHERE id=? AND status='pending'`,
              op.run.reason ?? null, timestamp, item.runId,
            );
          } else if (op.run.status === 'running') {
            this.store.run(
              `UPDATE execution_runs SET status='running', started_at=coalesce(started_at, ?), updated_at=?
               WHERE id=? AND status IN ('pending','queued')`,
              timestamp, timestamp, item.runId,
            );
            const afterRun = this.run(item.runId);
            if (afterRun.status === 'running' && current.taskId && current.trigger !== 'watch') {
              this.store.run(
                `UPDATE project_tasks SET status='in_progress', revision=revision+1, updated_at=?
                 WHERE id=? AND active_run_id=? AND status='queued'`,
                timestamp, current.taskId, item.runId,
              );
            }
          }
        }
      }
    });
    return this.outbox(op.id);
  }

  recoverAmbiguousOutbox(): number {
    return this.store.transaction(() => {
      const rows = this.store.all<{ id: string; runId: string }>(
        `SELECT id, run_id AS runId FROM execution_outbox WHERE delivery_kind='execution' AND state='dispatching'`,
      );
      const timestamp = now();
      let ambiguousCount = 0;
      for (const row of rows) {
        // I04：重启前若运行已成功写入会话队列，直接补齐 dispatched 回执而非误标为 ambiguous。
        let reconciledQueued = false;
        try {
          const run = this.run(row.runId);
          if (run.sessionId) {
            const queueRow = this.store.get<{ revision: number; itemsJson: string }>(
              'SELECT revision, items_json AS itemsJson FROM session_queues WHERE session_id=?',
              run.sessionId,
            );
            const items = json<Array<{ id?: string; executionRunId?: string }>>(queueRow?.itemsJson, []);
            const queuedItem = items.find(item => item.executionRunId === run.id);
            if (queuedItem?.id) {
              this.store.run(
                `UPDATE execution_outbox SET state='dispatched', last_error=NULL, receipt_json=?, updated_at=? WHERE id=?`,
                JSON.stringify({
                  mode: 'queued',
                  sessionId: run.sessionId,
                  queueItemId: queuedItem.id,
                  queueRevision: queueRow?.revision ?? 0,
                }),
                timestamp, row.id,
              );
              this.store.run(
                `UPDATE execution_runs SET status='queued', queue_item_id=?, updated_at=?
                 WHERE id=? AND status IN ('pending','queued')`,
                queuedItem.id, timestamp, run.id,
              );
              reconciledQueued = true;
            }
          }
        } catch {
          // 无法读取关联运行或队列时保持保守 ambiguous 逻辑。
        }
        if (reconciledQueued) continue;
        this.store.run(
          `UPDATE execution_outbox SET state='ambiguous', last_error='进程在派发中退出，状态无法确认，已停止自动重试', updated_at=?
           WHERE id=?`,
          timestamp, row.id,
        );
        this.finishRun({
          type: 'finishRun',
          runId: row.runId,
          status: 'needs_review',
          reason: '派发期间进程重启，状态待人工核对',
          eventMessage: '执行投递状态因重启待核对，已停止自动重试',
        });
        ambiguousCount += 1;
      }
      return ambiguousCount;
    });
  }

  reconcileAfterRestart(): {
    ambiguousOutbox: number;
    reconciledRuns: number;
    cleanupWorktrees: Array<{
      runId: string;
      workspaceId: string;
      worktreePath: string;
      worktreeBranch?: string | null;
      worktreeRepoId?: string | null;
      worktreeInstanceId?: string | null;
      baseSha?: string | null;
      targetSha?: string | null;
    }>;
  } {
    const timestamp = now();
    const cleanupWorktrees: Array<{
      runId: string;
      workspaceId: string;
      worktreePath: string;
      worktreeBranch?: string | null;
      worktreeRepoId?: string | null;
      worktreeInstanceId?: string | null;
      baseSha?: string | null;
      targetSha?: string | null;
    }> = [];
    const seenWorktrees = new Set<string>();
    const collectWorktree = (run: ExecutionRun) => {
      // J02/K07：硬不变量——只回收已进入终态运行的临时工作树，严禁删除已恢复排队或仍在执行的复验工作树。
      if (!TERMINAL_RUN_STATUSES.has(run.status)) return;
      if (run.worktreeEphemeral && run.worktreePath && !seenWorktrees.has(run.id)) {
        seenWorktrees.add(run.id);
        cleanupWorktrees.push({
          runId: run.id,
          workspaceId: run.workspaceId,
          worktreePath: run.worktreePath,
          ...(run.worktreeBranch ? { worktreeBranch: run.worktreeBranch } : {}),
          worktreeRepoId: run.worktreeRepoId ?? null,
          worktreeInstanceId: run.worktreeInstanceId ?? null,
          baseSha: run.baseSha ?? null,
          targetSha: run.targetSha ?? null,
        });
      }
    };
    const reconcileTurnState = (run: ExecutionRun): { status: ExecutionRunStatus; reason: string; eventMessage: string } => {
      if (run.stopRequestedAt) {
        return {
          status: 'cancelled',
          reason: run.reason || '应用重启前已请求停止，任务已取消',
          eventMessage: '重启恢复确认停止意图，执行已取消',
        };
      }
      if (run.turnId && run.sessionId) {
        const terminalEvent = this.store.get<{ type: string; payloadJson: string }>(
          `SELECT type, payload_json AS payloadJson FROM events
           WHERE session_id=? AND type IN ('turn_completed', 'turn_error')
             AND json_extract(payload_json, '$.turnId')=?
           ORDER BY seq DESC LIMIT 1`,
          run.sessionId, run.turnId,
        );
        if (terminalEvent) {
          const payload = json<Record<string, unknown>>(terminalEvent.payloadJson, {});
          if (terminalEvent.type === 'turn_completed') {
            if (payload.finishReason === 'aborted') {
              return { status: 'cancelled', reason: '应用重启前已取消', eventMessage: '应用重启前执行已取消' };
            }
            if (payload.stepLimitReached === true) {
              return {
                status: 'failed',
                reason: '模型达到最大步数上限，任务未完成',
                eventMessage: '重启恢复确认执行失败：模型达到最大步数上限',
              };
            }
            const unfinishedTasks = this.store.get<{ count: number }>(
              `SELECT count(*) AS count FROM agent_tasks
               WHERE session_id=? AND parent_turn_id=? AND status IN ('queued', 'running')`,
              run.sessionId, run.turnId,
            )?.count ?? 0;
            if (unfinishedTasks > 0) {
              return {
                status: 'interrupted',
                reason: '应用重启时后台协作任务尚未完成，请核对后继续',
                eventMessage: '应用重启时后台协作任务尚未完成，执行已中断',
              };
            }
            if (payload.awaitingWorkers === true) {
              const failedWorkers = this.store.get<{ count: number }>(
                `SELECT count(*) AS count FROM agent_tasks
                 WHERE session_id=? AND parent_turn_id=? AND status='failed'`,
                run.sessionId, run.turnId,
              )?.count ?? 0;
              if (failedWorkers > 0) {
                return {
                  status: 'failed',
                  reason: '后台协作者执行失败，任务未完成',
                  eventMessage: '重启恢复确认执行失败：后台协作者未成功完成',
                };
              }
            }
            return { status: 'succeeded', reason: '重启恢复确认已完成', eventMessage: '重启恢复确认执行已完成，等待验收' };
          }
          if (payload.recoverable !== true) {
            const message = typeof payload.message === 'string' && payload.message.trim()
              ? payload.message : '执行失败';
            return { status: 'failed', reason: message, eventMessage: `重启恢复确认执行失败：${message}` };
          }
        }
        if (run.status === 'stopping_for_reassign') {
          return {
            status: 'failed',
            reason: '应用重启，转派前原执行停止状态未完成，请核对后重新指派',
            eventMessage: '应用重启，转派停止未完成',
          };
        }
        return {
          status: 'interrupted',
          reason: '应用重启，本轮执行已中断',
          eventMessage: '应用重启，本轮执行已中断',
        };
      }
      return {
        status: 'needs_review',
        reason: '应用重启，执行缺少轮次绑定，已转人工核对',
        eventMessage: '应用重启，执行缺少轮次绑定，请人工核对',
      };
    };

    return this.store.transaction(() => {
      const ambiguousRows = this.store.all<{ runId: string }>(
        `SELECT run_id AS runId FROM execution_outbox WHERE delivery_kind='execution' AND state='dispatching'`,
      );
      const ambiguousOutbox = this.recoverAmbiguousOutbox();
      // 通知有确定性事件 ID，重启后可安全重放；不能像未知派发一样转人工后永久丢失。
      this.store.run(
        `UPDATE execution_outbox SET state='pending', next_attempt_at=NULL, updated_at=?
         WHERE delivery_kind='notification' AND state='dispatching'`,
        timestamp,
      );
      for (const row of ambiguousRows) {
        try { collectWorktree(this.run(row.runId)); } catch { /* 忽略已删除记录 */ }
      }
      let reconciledRuns = 0;
      const activeRows = this.store.all<{ id: string }>(
        `SELECT id FROM execution_runs
         WHERE status IN ('queued','running','waiting_approval','stopping_for_reassign')
         ORDER BY created_at ASC`,
      );
      for (const row of activeRows) {
        const run = this.run(row.id);
        let outcome: { status: ExecutionRunStatus; reason: string; eventMessage: string } | undefined;
        if (run.status === 'queued') {
          const outbox = this.store.get<{ state: string }>(
            `SELECT state FROM execution_outbox
             WHERE run_id=? AND delivery_kind='execution' ORDER BY created_at DESC LIMIT 1`,
            run.id,
          );
          if (outbox?.state === 'pending') continue;
          if (outbox?.state === 'dispatched' && run.sessionId) {
            const queueRow = this.store.get<{ itemsJson: string }>(
              'SELECT items_json AS itemsJson FROM session_queues WHERE session_id=?',
              run.sessionId,
            );
            const items = json<Array<{ id?: string; executionRunId?: string }>>(queueRow?.itemsJson, []);
            const stillQueued = items.some(item =>
              item.executionRunId === run.id || (Boolean(run.queueItemId) && item.id === run.queueItemId));
            if (stillQueued) continue;
          }
          outcome = run.turnId
            ? reconcileTurnState(run)
            : {
              status: 'needs_review',
              reason: '应用重启，排队记录已丢失且无对应执行轮次，已转人工核对',
              eventMessage: '应用重启，排队记录已丢失，请人工核对',
            };
        } else {
          outcome = reconcileTurnState(run);
        }
        const wasStopping = run.status === 'stopping_for_reassign';
        this.finishRun({
          type: 'finishRun',
          runId: run.id,
          status: outcome.status,
          reason: outcome.reason,
          eventMessage: outcome.eventMessage,
        });
        if (wasStopping && run.taskId) {
          const result = this.store.run(
            `UPDATE project_tasks SET status='failed', active_run_id=NULL,
              revision=revision+1, updated_at=?
             WHERE id=? AND active_run_id=? AND status='stopping_for_reassign'`,
            timestamp, run.taskId, run.id,
          );
          if (Number(result.changes)) {
            this.event(run.taskId, 'failed', outcome.eventMessage, { runId: run.id });
          }
        }
        // K07：必须重新读取 finishRun 提交后的终态运行对象，严禁传入更新前处于 running 的旧快照。
        collectWorktree(this.run(run.id));
        reconciledRuns += 1;
      }
      // K07：兜底补扫所有已处于终态但仍残留临时工作树路径的运行，确保重复重启幂等清理完成。
      const leftoverTerminalWorktrees = this.store.all<{ id: string }>(
        `SELECT id FROM execution_runs
         WHERE worktree_ephemeral=1 AND worktree_path IS NOT NULL
           AND status IN ('succeeded','failed','cancelled','interrupted','needs_review')`,
      );
      for (const row of leftoverTerminalWorktrees) {
        try { collectWorktree(this.run(row.id)); } catch { /* 忽略已删除记录 */ }
      }
      // I05：重启兜底清理所有仍指向已终态或缺失运行的悬挂 active_run_id，确保状态机强不变量成立。
      const danglingTasks = this.store.all<{ id: string; activeRunId: string; runStatus: string | null }>(
        `SELECT t.id, t.active_run_id AS activeRunId, r.status AS runStatus
         FROM project_tasks t
         LEFT JOIN execution_runs r ON r.id = t.active_run_id
         WHERE t.active_run_id IS NOT NULL`,
      );
      for (const dt of danglingTasks) {
        if (dt.runStatus && !TERMINAL_RUN_STATUSES.has(dt.runStatus as ExecutionRunStatus)) continue;
        const nextStatus: ProjectTaskStatus = dt.runStatus === 'succeeded'
          ? 'pending_acceptance'
          : dt.runStatus === 'cancelled'
            ? 'cancelled'
            : 'failed';
        this.store.run(
          `UPDATE project_tasks SET status=?, active_run_id=NULL, revision=revision+1, updated_at=?
           WHERE id=? AND active_run_id=?`,
          nextStatus, timestamp, dt.id, dt.activeRunId,
        );
        this.event(dt.id, nextStatus === 'pending_acceptance' ? 'verification' : nextStatus === 'cancelled' ? 'cancelled' : 'failed',
          '重启恢复清理已终止的旧运行占用', { runId: dt.activeRunId });
      }
      return { ambiguousOutbox, reconciledRuns, cleanupWorktrees };
    });
  }

  finishRun(op: Extract<ProjectControlWriteOp, { type: 'finishRun' }>): ExecutionRun | undefined {
    const timestamp = now();
    this.store.transaction(() => {
      const current = this.run(op.runId);
      if (TERMINAL_RUN_STATUSES.has(current.status)) {
        if (op.notifyState === 'notified' && current.notifyState === 'pending') {
          this.store.run(
            'UPDATE execution_runs SET notify_state=?, updated_at=? WHERE id=?',
            op.notifyState, timestamp, op.runId,
          );
        }
        return;
      }
      const columns: string[] = ['status=?', 'reason=?', 'updated_at=?'];
      const values: SQLInputValue[] = [op.status, op.reason ?? current.reason, timestamp];
      if (op.turnId) { columns.push('turn_id=?'); values.push(op.turnId); }
      if (op.sessionId) { columns.push('session_id=?'); values.push(op.sessionId); }
      if (op.evidenceRefs) { columns.push('evidence_refs_json=?'); values.push(JSON.stringify(op.evidenceRefs)); }
      if (op.notifyState) { columns.push('notify_state=?'); values.push(op.notifyState); }
      if (op.status === 'running') { columns.push('started_at=coalesce(started_at,?)'); values.push(timestamp); }
      if (TERMINAL_RUN_STATUSES.has(op.status)) {
        columns.push('ended_at=?'); values.push(timestamp);
      }
      this.store.run(`UPDATE execution_runs SET ${columns.join(', ')} WHERE id=?`, ...values, op.runId);
      if (op.status === 'cancelled') {
        // H01：取消运行同步关闭遗留的 pending/dispatching 执行投递，避免重启后再处理旧投递。
        this.store.run(
          `UPDATE execution_outbox SET state='cancelled', last_error=coalesce(?, last_error), updated_at=?
           WHERE run_id=? AND delivery_kind='execution' AND state IN ('pending','dispatching')`,
          op.reason ?? '执行已取消', timestamp, op.runId,
        );
      }
      if (op.notification) {
        this.store.run(
          `INSERT OR IGNORE INTO execution_outbox(
            id, run_id, request_id, delivery_kind, payload_json, state, attempts, receipt_json, created_at, updated_at
          ) VALUES (?, ?, ?, 'notification', ?, 'pending', 0, '{}', ?, ?)`,
          randomUUID(), op.runId, op.notification.requestId,
          JSON.stringify(op.notification.payload), timestamp, timestamp,
        );
      }
      if (current.taskId && current.trigger !== 'watch') {
        const taskStatus: ProjectTaskStatus | undefined = op.status === 'running' ? 'in_progress'
          : op.status === 'waiting_approval' ? 'waiting_approval'
            : op.status === 'succeeded' ? 'pending_acceptance'
              : op.status === 'cancelled' ? 'cancelled'
                : op.status === 'failed' || op.status === 'interrupted' || op.status === 'needs_review' ? 'failed'
                  : undefined;
        if (taskStatus) {
          const terminal = taskStatus === 'pending_acceptance' || taskStatus === 'cancelled' || taskStatus === 'failed';
          // 转派等待旧执行退出期间，旧 Run 终态只能更新自身记录，不能覆写任务卡转派状态。
          const result = this.store.run(
            `UPDATE project_tasks SET status=?, active_run_id=?,
              revision=revision+1, updated_at=?
             WHERE id=? AND active_run_id=? AND status <> 'stopping_for_reassign'`,
            taskStatus, terminal ? null : op.runId, timestamp, current.taskId, op.runId,
          );
          if (Number(result.changes) && op.eventMessage) {
            this.event(
              current.taskId,
              taskStatus === 'pending_acceptance' ? 'verification'
                : taskStatus === 'failed' ? 'failed'
                  : taskStatus === 'cancelled' ? 'cancelled' : 'progress',
              op.eventMessage,
              { runId: op.runId },
            );
          }
        }
      }
    });
    return this.run(op.runId);
  }

  recordSkippedRun(run: ExecutionRun): ExecutionRun {
    const timestamp = now();
    this.store.run(
      `INSERT OR IGNORE INTO execution_runs(
        id, task_id, watch_id, scheduled_for, trigger, job_kind, idempotency_key,
        assignment_revision, config_snapshot_json, workspace_id, status, reason,
        evidence_refs_json, notify_state, started_at, ended_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', ?, '[]', 'silent', ?, ?, ?, ?)`,
      run.id, run.taskId, run.watchId, run.scheduledFor, run.trigger, run.jobKind, run.idempotencyKey,
      run.assignmentRevision, JSON.stringify(run.configSnapshot), run.workspaceId, run.reason,
      timestamp, timestamp, timestamp, timestamp,
    );
    return this.run(run.id);
  }

  clearWorktree(runId: string): ExecutionRun {
    this.store.run(
      'UPDATE execution_runs SET worktree_id=NULL, worktree_path=NULL, worktree_repo_id=NULL, worktree_instance_id=NULL, updated_at=? WHERE id=?',
      now(), runId,
    );
    return this.run(runId);
  }

  markSessionStopRequested(sessionId: string, reason: string, turnId?: string): ExecutionRun[] {
    const timestamp = now();
    return this.store.transaction(() => {
      const affected = this.store.all<RunRow>(
        `${RUN_SELECT} WHERE session_id=?
           AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')
           ${turnId ? 'AND turn_id=?' : ''}`,
        ...(turnId ? [sessionId, turnId] : [sessionId]),
      );
      for (const row of affected) {
        this.store.run(
          `UPDATE execution_runs SET stop_requested_at=coalesce(stop_requested_at, ?),
            reason=coalesce(reason, ?), updated_at=? WHERE id=?`,
          timestamp, reason, timestamp, row.id,
        );
      }
      return affected.map(row => this.run(row.id));
    });
  }

  cancelQueuedRun(runId: string, reason: string): boolean {
    return this.store.transaction(() => {
      const timestamp = now();
      const current = this.run(runId);
      if (current.turnId || (current.status !== 'pending' && current.status !== 'queued')) {
        return false;
      }
      this.store.run(
        `UPDATE execution_outbox SET state='cancelled', last_error=?, updated_at=?
         WHERE run_id=? AND delivery_kind='execution' AND state IN ('pending','dispatching')`,
        reason, timestamp, runId,
      );
      this.finishRun({
        type: 'finishRun',
        runId,
        status: 'cancelled',
        reason,
        eventMessage: '任务已取消',
      });
      return true;
    });
  }

  cancelIdleTask(taskId: string, expectedRevision: number, reason: string): ProjectTask {
    const timestamp = now();
    this.store.transaction(() => {
      const result = this.store.run(
        `UPDATE project_tasks SET status='cancelled', revision=revision+1, updated_at=?
         WHERE id=? AND revision=? AND active_run_id IS NULL AND status IN ('todo','failed')`,
        timestamp, taskId, expectedRevision,
      );
      if (Number(result.changes) !== 1) throw new ApiError(40901, '任务卡已有活跃执行或状态已变化');
      this.event(taskId, 'cancelled', '任务已取消', { reason });
    });
    return this.taskDetail(taskId);
  }

  acceptTask(taskId: string, input: AcceptProjectTaskInput): ProjectTask {
    const task = this.task(taskId);
    if (task.revision !== input.expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    if (task.status !== 'pending_acceptance') throw new ApiError(40901, '只有待验收任务可以确认完成');
    const criterionIds = task.acceptanceCriteria.map(item => item.id);
    if (new Set(criterionIds).size !== criterionIds.length) {
      throw new ApiError(40901, '任务存在重复编号的验收条件，请先在编辑中核对区分后再验收');
    }
    const rawResolutions = input.resolutions ?? [];
    if (new Set(rawResolutions.map(item => item.id)).size !== rawResolutions.length) {
      throw new ApiError(40001, '验收决议编号不能重复');
    }
    const resolutions = new Map(rawResolutions.map(item => [item.id, item]));
    const currentIds = new Set(criterionIds);
    if ([...resolutions.keys()].some(id => !currentIds.has(id))) throw new ApiError(40001, '验收项不属于当前任务');
    const criteria = task.acceptanceCriteria.map(item => {
      const resolution = resolutions.get(item.id);
      if (!resolution) return item;
      if (resolution.status === 'verified') {
        const evidenceRefs = resolution.evidenceRefs ?? [];
        if (!evidenceRefs.length) throw new ApiError(40001, '实测通过必须附证据引用');
        return {
          ...item, status: 'verified' as const, evidenceRefs, verifiedAt: now(),
          waivedReason: undefined, waivedBy: undefined,
        };
      }
      if (!resolution.waivedReason || !resolution.waivedBy) throw new ApiError(40001, '显式豁免必须填写理由与操作人');
      return {
        ...item, status: 'waived' as const, waivedReason: resolution.waivedReason, waivedBy: resolution.waivedBy,
        verifiedAt: undefined,
      };
    });
    const blocked = criteria.filter(item => item.required && item.status === 'unverified');
    if (blocked.length) throw new ApiError(40901, `仍有 ${blocked.length} 项必需验收未验证；请补验或显式签字豁免`);
    const timestamp = now();
    this.store.transaction(() => {
      const result = this.store.run(
        `UPDATE project_tasks SET status='done', acceptance_criteria_json=?, has_waivers=?,
          revision=revision+1, updated_at=? WHERE id=? AND revision=? AND status='pending_acceptance'`,
        JSON.stringify(criteria), criteria.some(item => item.status === 'waived') ? 1 : 0, timestamp, taskId, input.expectedRevision,
      );
      if (Number(result.changes) !== 1) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
      this.event(
        taskId,
        'completed',
        criteria.some(item => item.status === 'waived') ? '用户确认完成（含豁免项）' : '用户确认完成',
        { hasWaivers: criteria.some(item => item.status === 'waived') },
      );
    });
    return this.taskDetail(taskId);
  }

  reworkTask(taskId: string, expectedRevision: number, reason: string): ProjectTask {
    this.store.transaction(() => {
      const result = this.store.run(
        `UPDATE project_tasks SET status='todo', revision=revision+1, updated_at=?
         WHERE id=? AND revision=? AND status IN ('pending_acceptance','failed')`,
        now(), taskId, expectedRevision,
      );
      if (Number(result.changes) !== 1) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
      this.event(taskId, 'rework', '验收未通过，已退回返工', { reason });
    });
    return this.taskDetail(taskId);
  }
}
