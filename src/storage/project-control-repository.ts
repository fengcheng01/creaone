import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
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
      previousRunId?: string }
  | { type: 'finishReassign'; taskId: string; revision: number; previousRunId: string; run: ExecutionRun;
      assigneeKind?: 'agent'; assigneeId?: string | null; linkedSessionId?: string | null;
      outboxRequestId: string; payload: Record<string, unknown> }
  | { type: 'claimOutbox'; id: string }
  | { type: 'finishOutbox'; id: string; state: 'dispatched' | 'failed' | 'ambiguous'; receipt?: Record<string, unknown>;
      error?: string; run?: Partial<ExecutionRun>; eventMessage?: string }
  | { type: 'finishRun'; runId: string; status: ExecutionRunStatus; reason?: string; evidenceRefs?: string[];
      turnId?: string; sessionId?: string; eventMessage?: string; notifyState?: ExecutionRun['notifyState'] }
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
  worktree_id AS worktreeId, worktree_path AS worktreePath, worktree_ephemeral AS worktreeEphemeral,
  base_sha AS baseSha, target_sha AS targetSha,
  updates_schedule_cursor AS updatesScheduleCursor,
  schedule_target_ref AS scheduleTargetRef, schedule_cursor_generation AS scheduleCursorGeneration,
  status, reason, evidence_refs_json AS evidenceRefsJson, notify_state AS notifyState,
  started_at AS startedAt, ended_at AS endedAt, created_at AS createdAt, updated_at AS updatedAt
  FROM execution_runs`;

/** 纯项目任务、执行记录与投递队列仓储（已彻底移除旧多 Bot 与圆桌逻辑）。 */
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
      case 'abortReassign': return this.abortReassign(op.taskId, op.revision, op.previousStatus, op.reason, op.previousRunId);
      case 'finishReassign': return this.finishReassign(op);
      case 'claimOutbox': return this.claimOutbox(op.id);
      case 'finishOutbox': return this.finishOutbox(op);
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

  private appendEvent(taskId: string, kind: ProjectTaskEvent['kind'], message: string, metadata: Record<string, unknown> = {}) {
    this.store.run(
      `INSERT INTO project_task_events(id, task_id, kind, message, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      randomUUID(), taskId, kind, message, JSON.stringify(metadata), now(),
    );
  }

  tasks(filters: { workspaceId?: string; status?: string; query?: string; limit?: number; before?: string } = {}): {
    items: ProjectTask[];
    nextCursor: string | null;
  } {
    const clauses: string[] = ['t.archived_at IS NULL'];
    const params: SQLInputValue[] = [];
    if (filters.workspaceId) {
      clauses.push('t.workspace_id=?');
      params.push(filters.workspaceId);
    }
    if (filters.status) {
      clauses.push('t.status=?');
      params.push(filters.status);
    }
    if (filters.query?.trim()) {
      const like = `%${filters.query.trim()}%`;
      clauses.push('(t.title LIKE ? OR t.description LIKE ?)');
      params.push(like, like);
    }
    if (filters.before) {
      let decoded: { timestamp: string; id: string } | null;
      try {
        decoded = decodeProjectControlCursor(filters.before);
      } catch {
        throw new ApiError(40001, '无效的分页游标');
      }
      if (decoded) {
        clauses.push('(t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))');
        params.push(decoded.timestamp, decoded.timestamp, decoded.id);
      }
    }
    const limit = Math.max(1, Math.min(100, filters.limit ?? 50));
    const rows = this.store.all<TaskRow>(
      `${TASK_SELECT} WHERE ${clauses.join(' AND ')} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`,
      ...params, limit + 1,
    );
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const last = slice.at(-1);
    return {
      items: slice.map(taskValue),
      nextCursor: hasMore && last ? encodeProjectControlCursor(last.updatedAt, last.id) : null,
    };
  }

  task(id: string): ProjectTask {
    const row = this.store.get<TaskRow>(`${TASK_SELECT} WHERE t.id=? LIMIT 1`, id);
    if (!row) throw new ApiError(40401, '项目任务不存在');
    return taskValue(row);
  }

  taskDetail(id: string): ProjectTask {
    const task = this.task(id);
    const runs = this.store.all<RunRow>(
      `${RUN_SELECT} WHERE task_id=? ORDER BY created_at DESC LIMIT 50`, id,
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
    return this.store.transaction(() => {
      if (input.dedupeKey) {
        const existing = this.store.get<TaskRow>(
          `${TASK_SELECT} WHERE t.workspace_id=? AND t.dedupe_key=? AND t.archived_at IS NULL LIMIT 1`,
          input.workspaceId, input.dedupeKey,
        );
        if (existing) return taskValue(existing);
      }
      const timestamp = now();
      this.store.run(
        `INSERT INTO project_tasks(
          id, workspace_id, title, description, priority, due_at, status, assignee_kind, assignee_id,
          linked_session_id, acceptance_criteria_json, has_waivers, source_kind, source_ref, parent_id,
          dedupe_key, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'todo', ?, ?, ?, ?, 0, ?, ?, ?, ?, 1, ?, ?)`,
        id,
        input.workspaceId,
        input.title,
        input.description ?? '',
        input.priority ?? 'normal',
        input.dueAt ?? null,
        input.assigneeKind ?? 'none',
        input.assigneeId ?? null,
        input.linkedSessionId ?? null,
        JSON.stringify(input.acceptanceCriteria ?? []),
        input.sourceKind ?? 'manual',
        input.sourceRef ?? '',
        input.parentId ?? null,
        input.dedupeKey ?? null,
        timestamp, timestamp,
      );
      this.appendEvent(id, 'created', `创建任务「${input.title}」`);
      return this.task(id);
    });
  }

  updateProjectTask(id: string, raw: Record<string, unknown>, expectedRevision: number): ProjectTask {
    const input = projectTaskPatchSchema.parse(raw);
    return this.store.transaction(() => {
      const current = this.task(id);
      if (current.revision !== expectedRevision) {
        throw new ApiError(40901, '任务已被修改，请刷新后重试');
      }
      const timestamp = now();
      const criteria = input.acceptanceCriteria ?? current.acceptanceCriteria;
      const hasWaivers = criteria.some(c => c.status === 'waived') ? 1 : 0;
      const info = this.store.run(
        `UPDATE project_tasks SET
          title=?, description=?, priority=?, due_at=?, acceptance_criteria_json=?, has_waivers=?,
          revision=revision+1, updated_at=?
         WHERE id=? AND revision=?`,
        input.title ?? current.title,
        input.description !== undefined ? input.description : current.description,
        input.priority ?? current.priority,
        input.dueAt !== undefined ? input.dueAt : current.dueAt,
        JSON.stringify(criteria),
        hasWaivers,
        timestamp, id, expectedRevision,
      );
      if (Number(info.changes) === 0) throw new ApiError(40901, '任务已被修改，请刷新后重试');
      return this.task(id);
    });
  }

  archiveProjectTask(id: string, expectedRevision: number): ProjectTask {
    return this.store.transaction(() => {
      const current = this.task(id);
      if (current.revision !== expectedRevision) throw new ApiError(40901, '任务已被修改，请刷新后重试');
      if (current.activeRunId) throw new ApiError(40901, '任务仍有活跃执行，无法归档');
      const timestamp = now();
      this.store.run(
        `UPDATE project_tasks SET archived_at=?, revision=revision+1, updated_at=? WHERE id=? AND revision=?`,
        timestamp, timestamp, id, expectedRevision,
      );
      return this.task(id);
    });
  }

  runs(filters: {
    taskId?: string; watchId?: string; sessionId?: string; status?: string; workspaceId?: string;
    limit?: number; before?: string;
  } = {}): { items: ExecutionRun[]; nextCursor: string | null } {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filters.taskId) { clauses.push('task_id=?'); params.push(filters.taskId); }
    if (filters.watchId) { clauses.push('watch_id=?'); params.push(filters.watchId); }
    if (filters.sessionId) { clauses.push('session_id=?'); params.push(filters.sessionId); }
    if (filters.status) { clauses.push('status=?'); params.push(filters.status); }
    if (filters.workspaceId) { clauses.push('workspace_id=?'); params.push(filters.workspaceId); }
    if (filters.before) {
      let decoded: { timestamp: string; id: string } | null;
      try { decoded = decodeProjectControlCursor(filters.before); } catch { throw new ApiError(40001, '无效的分页游标'); }
      if (decoded) {
        clauses.push('(created_at < ? OR (created_at = ? AND id < ?))');
        params.push(decoded.timestamp, decoded.timestamp, decoded.id);
      }
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
    const rows = this.store.all<RunRow>(
      `${RUN_SELECT} ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...params, limit + 1,
    );
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const last = slice.at(-1);
    return {
      items: slice.map(runValue),
      nextCursor: hasMore && last ? encodeProjectControlCursor(last.createdAt, last.id) : null,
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

  bindRunTurn(runId: string, turnId: string, sessionId: string, queueItemId?: string | null): ExecutionRun | undefined {
    const timestamp = now();
    const info = this.store.run(
      `UPDATE execution_runs SET turn_id=?, session_id=?, queue_item_id=COALESCE(?, queue_item_id),
        status=CASE WHEN status IN ('pending','queued') THEN 'running' ELSE status END,
        started_at=COALESCE(started_at, ?), updated_at=?
       WHERE id=? AND status NOT IN ('succeeded','failed','cancelled','skipped','interrupted','needs_review')`,
      turnId, sessionId, queueItemId ?? null, timestamp, timestamp, runId,
    );
    return Number(info.changes) > 0 ? this.run(runId) : undefined;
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
          queue_item_id, workflow_run_id, dag_run_id, worktree_id, worktree_path, worktree_ephemeral,
          base_sha, target_sha, updates_schedule_cursor, schedule_target_ref, schedule_cursor_generation,
          status, reason, evidence_refs_json, notify_state, started_at, ended_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.id, r.taskId, r.watchId, r.scheduledFor, r.trigger, r.jobKind, r.idempotencyKey,
        r.assignmentRevision, JSON.stringify(r.configSnapshot), r.workspaceId, r.sessionId, r.turnId,
        r.queueItemId ?? null, r.workflowRunId, r.dagRunId, r.worktreeId, r.worktreePath, r.worktreeEphemeral ? 1 : 0,
        r.baseSha, r.targetSha, r.updatesScheduleCursor ? 1 : 0, r.scheduleTargetRef ?? null, r.scheduleCursorGeneration ?? 0,
        r.status, r.reason, JSON.stringify(r.evidenceRefs), r.notifyState, r.startedAt, r.endedAt, timestamp, timestamp,
      );
      this.store.run(
        `INSERT INTO execution_outbox(
          id, run_id, request_id, delivery_kind, payload_json, state, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, 'execution', ?, 'pending', 0, ?, ?)`,
        randomUUID(), r.id, op.outboxRequestId, JSON.stringify(op.payload), timestamp, timestamp,
      );
      if (r.taskId && op.expectedTaskRevision !== undefined) {
        const info = this.store.run(
          `UPDATE project_tasks SET
            status=?, active_run_id=?,
            assignee_kind=COALESCE(?, assignee_kind),
            assignee_id=COALESCE(?, assignee_id),
            linked_session_id=COALESCE(?, linked_session_id),
            revision=revision+1, updated_at=?
           WHERE id=? AND revision=?`,
          op.taskStatus ?? 'queued',
          op.taskActiveRunId !== undefined ? op.taskActiveRunId : r.id,
          op.assigneeKind ?? null,
          op.assigneeId !== undefined ? op.assigneeId : null,
          op.linkedSessionId !== undefined ? op.linkedSessionId : null,
          timestamp, r.taskId, op.expectedTaskRevision,
        );
        if (Number(info.changes) === 0) throw new ApiError(40901, '任务状态已变化，请刷新后重试');
        if (op.eventMessage) this.appendEvent(r.taskId, 'assigned', op.eventMessage, { runId: r.id });
      }
      return this.run(r.id);
    });
  }

  beginReassign(taskId: string, expectedRevision: number, expectedRunId: string): ProjectTask {
    return this.store.transaction(() => {
      const task = this.task(taskId);
      if (task.revision !== expectedRevision || task.activeRunId !== expectedRunId) {
        throw new ApiError(40901, '任务状态已变更，请刷新后重试');
      }
      const timestamp = now();
      this.store.run(
        `UPDATE project_tasks SET status='stopping_for_reassign', revision=revision+1, updated_at=? WHERE id=?`,
        timestamp, taskId,
      );
      this.store.run(
        `UPDATE execution_runs SET status='stopping_for_reassign', stop_requested_at=?, updated_at=? WHERE id=?`,
        timestamp, timestamp, expectedRunId,
      );
      return this.task(taskId);
    });
  }

  abortReassign(taskId: string, revision: number, previousStatus: ProjectTaskStatus, reason: string,
    previousRunId?: string): ProjectTask {
    return this.store.transaction(() => {
      const timestamp = now();
      this.store.run(
        `UPDATE project_tasks SET status=?, revision=revision+1, updated_at=? WHERE id=? AND revision=?`,
        previousStatus, timestamp, taskId, revision,
      );
      if (previousRunId) {
        this.store.run(
          `UPDATE execution_runs SET status='running', reason=?, updated_at=? WHERE id=? AND status='stopping_for_reassign'`,
          reason, timestamp, previousRunId,
        );
      }
      return this.task(taskId);
    });
  }

  finishReassign(op: Extract<ProjectControlWriteOp, { type: 'finishReassign' }>): ProjectTask {
    return this.store.transaction(() => {
      const timestamp = now();
      this.store.run(
        `UPDATE execution_runs SET status='cancelled', reason='任务已改派', ended_at=?, updated_at=? WHERE id=?`,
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
        eventMessage: '任务已改派并重新排队',
      });
      return this.task(op.taskId);
    });
  }

  pendingOutbox(limit = 20): ExecutionOutboxItem[] {
    const timestamp = now();
    return this.store.all<OutboxRow>(
      `SELECT id, run_id AS runId, request_id AS requestId, delivery_kind AS kind,
        payload_json AS payloadJson, state, attempts, last_error AS lastError,
        next_attempt_at AS nextAttemptAt, receipt_json AS receiptJson,
        created_at AS createdAt, updated_at AS updatedAt
       FROM execution_outbox
       WHERE state='pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY created_at ASC LIMIT ?`,
      timestamp, limit,
    ).map(outboxValue);
  }

  claimOutbox(id: string): ExecutionOutboxItem | null {
    return this.store.transaction(() => {
      const timestamp = now();
      const info = this.store.run(
        `UPDATE execution_outbox SET state='dispatching', attempts=attempts+1, updated_at=?
         WHERE id=? AND state='pending'`,
        timestamp, id,
      );
      if (Number(info.changes) === 0) return null;
      const row = this.store.get<OutboxRow>(
        `SELECT id, run_id AS runId, request_id AS requestId, delivery_kind AS kind,
          payload_json AS payloadJson, state, attempts, last_error AS lastError,
          next_attempt_at AS nextAttemptAt, receipt_json AS receiptJson,
          created_at AS createdAt, updated_at AS updatedAt
         FROM execution_outbox WHERE id=? LIMIT 1`,
        id,
      );
      return row ? outboxValue(row) : null;
    });
  }

  finishOutbox(op: Extract<ProjectControlWriteOp, { type: 'finishOutbox' }>): void {
    this.store.transaction(() => {
      const timestamp = now();
      this.store.run(
        `UPDATE execution_outbox SET state=?, receipt_json=?, last_error=?, updated_at=? WHERE id=?`,
        op.state, JSON.stringify(op.receipt ?? {}), op.error ?? null, timestamp, op.id,
      );
      if (op.run) {
        const outbox = this.store.get<{ runId: string }>('SELECT run_id AS runId FROM execution_outbox WHERE id=?', op.id);
        if (outbox) {
          this.store.run(
            `UPDATE execution_runs SET
              status=COALESCE(?, status),
              session_id=COALESCE(?, session_id),
              turn_id=COALESCE(?, turn_id),
              queue_item_id=COALESCE(?, queue_item_id),
              reason=COALESCE(?, reason),
              updated_at=?
             WHERE id=?`,
            op.run.status ?? null, op.run.sessionId ?? null, op.run.turnId ?? null,
            op.run.queueItemId ?? null, op.run.reason ?? null, timestamp, outbox.runId,
          );
        }
      }
    });
  }

  finishRun(op: Extract<ProjectControlWriteOp, { type: 'finishRun' }>): ExecutionRun | null {
    return this.store.transaction(() => {
      const existing = this.store.get<RunRow>(`${RUN_SELECT} WHERE id=? LIMIT 1`, op.runId);
      if (!existing) return null;
      const run = runValue(existing);
      if (TERMINAL_RUN_STATUSES.has(run.status)) return run;
      const timestamp = now();
      this.store.run(
        `UPDATE execution_runs SET
          status=?, reason=COALESCE(?, reason),
          evidence_refs_json=COALESCE(?, evidence_refs_json),
          turn_id=COALESCE(?, turn_id), session_id=COALESCE(?, session_id),
          notify_state=COALESCE(?, notify_state),
          ended_at=?, updated_at=?
         WHERE id=?`,
        op.status, op.reason ?? null,
        op.evidenceRefs ? JSON.stringify(op.evidenceRefs) : null,
        op.turnId ?? null, op.sessionId ?? null,
        op.notifyState ?? null,
        timestamp, timestamp, op.runId,
      );
      if (run.taskId) {
        const taskStatus: ProjectTaskStatus = op.status === 'succeeded'
          ? 'pending_acceptance'
          : op.status === 'cancelled'
            ? 'cancelled'
            : 'failed';
        this.store.run(
          `UPDATE project_tasks SET
            status=CASE WHEN active_run_id=? THEN ? ELSE status END,
            active_run_id=CASE WHEN active_run_id=? THEN NULL ELSE active_run_id END,
            revision=revision+1, updated_at=?
           WHERE id=?`,
          op.runId, taskStatus, op.runId, timestamp, run.taskId,
        );
        if (op.eventMessage) {
          this.appendEvent(run.taskId, op.status === 'succeeded' ? 'completed' : op.status === 'cancelled' ? 'cancelled' : 'failed',
            op.eventMessage, { runId: op.runId, status: op.status });
        }
      }
      return this.run(op.runId);
    });
  }

  cancelQueuedRun(runId: string, reason: string): ExecutionRun | null {
    return this.store.transaction(() => {
      const timestamp = now();
      this.store.run(
        `UPDATE execution_outbox SET state='cancelled', last_error=?, updated_at=?
         WHERE run_id=? AND state IN ('pending','dispatching')`,
        reason, timestamp, runId,
      );
      return this.finishRun({ type: 'finishRun', runId, status: 'cancelled', reason, eventMessage: reason });
    });
  }

  markSessionStopRequested(sessionId: string, reason: string, turnId?: string): number {
    const timestamp = now();
    const info = this.store.run(
      `UPDATE execution_runs SET stop_requested_at=?, reason=COALESCE(reason, ?), updated_at=?
       WHERE session_id=? ${turnId ? 'AND turn_id=?' : ''}
         AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')`,
      ...(turnId ? [timestamp, reason, timestamp, sessionId, turnId] : [timestamp, reason, timestamp, sessionId]),
    );
    return Number(info.changes);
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

  clearWorktree(runId: string): void {
    this.store.run(
      'UPDATE execution_runs SET worktree_id=NULL, worktree_path=NULL, updated_at=? WHERE id=?',
      now(), runId,
    );
  }

  cancelIdleTask(taskId: string, expectedRevision: number, reason: string): ProjectTask {
    return this.store.transaction(() => {
      const task = this.task(taskId);
      if (task.revision !== expectedRevision) throw new ApiError(40901, '任务状态已变更，请刷新后重试');
      if (task.activeRunId) throw new ApiError(40901, '任务仍有活跃执行');
      const timestamp = now();
      this.store.run(
        `UPDATE project_tasks SET status='cancelled', revision=revision+1, updated_at=? WHERE id=?`,
        timestamp, taskId,
      );
      this.appendEvent(taskId, 'cancelled', reason);
      return this.task(taskId);
    });
  }

  acceptTask(taskId: string, input: AcceptProjectTaskInput): ProjectTask {
    return this.store.transaction(() => {
      const task = this.task(taskId);
      if (task.revision !== input.expectedRevision) throw new ApiError(40901, '任务状态已变更，请刷新后重试');
      const resolutionMap = new Map((input.resolutions ?? []).map(r => [r.id, r]));
      const nextCriteria = task.acceptanceCriteria.map(criterion => {
        const res = resolutionMap.get(criterion.id);
        if (!res) return criterion;
        return {
          ...criterion,
          status: res.status,
          evidenceRefs: res.evidenceRefs,
          verifiedAt: res.status === 'verified' ? now() : criterion.verifiedAt,
          waivedReason: res.waivedReason,
          waivedBy: res.waivedBy,
        };
      });
      const hasWaivers = nextCriteria.some(c => c.status === 'waived') ? 1 : 0;
      const timestamp = now();
      this.store.run(
        `UPDATE project_tasks SET status='done', acceptance_criteria_json=?, has_waivers=?, active_run_id=NULL,
          revision=revision+1, updated_at=? WHERE id=?`,
        JSON.stringify(nextCriteria), hasWaivers, timestamp, taskId,
      );
      this.appendEvent(taskId, 'completed', '任务验收通过');
      return this.task(taskId);
    });
  }

  reworkTask(taskId: string, expectedRevision: number, reason: string): ProjectTask {
    return this.store.transaction(() => {
      const task = this.task(taskId);
      if (task.revision !== expectedRevision) throw new ApiError(40901, '任务状态已变更，请刷新后重试');
      const timestamp = now();
      this.store.run(
        `UPDATE project_tasks SET status='todo', active_run_id=NULL, revision=revision+1, updated_at=? WHERE id=?`,
        timestamp, taskId,
      );
      this.appendEvent(taskId, 'rework', reason);
      return this.task(taskId);
    });
  }

  recoverAmbiguousOutbox(): number {
    const timestamp = now();
    const info = this.store.run(
      `UPDATE execution_outbox SET state='pending', updated_at=? WHERE state='ambiguous'`,
      timestamp,
    );
    return Number(info.changes);
  }

  reconcileAfterRestart(): {
    ambiguousOutbox: number;
    reconciledRuns: number;
    cleanupWorktrees: Array<{ runId: string; workspaceId: string; worktreePath: string }>;
  } {
    return this.store.transaction(() => {
      const timestamp = now();
      const outboxInfo = this.store.run(
        `UPDATE execution_outbox SET state='ambiguous', last_error='进程重启导致派发状态待核对', updated_at=?
         WHERE state='dispatching'`,
        timestamp,
      );
      const staleRuns = this.store.all<{ id: string; taskId: string | null; workspaceId: string; worktreePath: string | null }>(
        `SELECT id, task_id AS taskId, workspace_id AS workspaceId, worktree_path AS worktreePath
         FROM execution_runs WHERE status IN ('running','waiting_approval','stopping_for_reassign')`,
      );
      const cleanupWorktrees: Array<{ runId: string; workspaceId: string; worktreePath: string }> = [];
      for (const run of staleRuns) {
        this.store.run(
          `UPDATE execution_runs SET status='interrupted', reason='进程重启中断', ended_at=?, updated_at=? WHERE id=?`,
          timestamp, timestamp, run.id,
        );
        if (run.taskId) {
          this.store.run(
            `UPDATE project_tasks SET status='failed', active_run_id=NULL, revision=revision+1, updated_at=?
             WHERE id=? AND active_run_id=?`,
            timestamp, run.taskId, run.id,
          );
        }
        if (run.worktreePath) {
          cleanupWorktrees.push({ runId: run.id, workspaceId: run.workspaceId, worktreePath: run.worktreePath });
        }
      }
      return {
        ambiguousOutbox: Number(outboxInfo.changes),
        reconciledRuns: staleRuns.length,
        cleanupWorktrees,
      };
    });
  }
}
