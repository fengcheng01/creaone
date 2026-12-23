import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { ApiError } from '../shared/errors.ts';
import {
  nextScheduleDue,
  type AcceptanceCriterion,
  type AcceptProjectTaskInput,
  type BotMemory,
  type BotProfile,
  type BotSchedule,
  type BotScheduleInput,
  type BotSessionBinding,
  type CreateBotInput,
  type CreateBotMemoryInput,
  type CreateProjectTaskInput,
  type ExecutionOutboxItem,
  type ExecutionRun,
  type ExecutionRunStatus,
  type ProjectTask,
  type ProjectTaskEvent,
  type ProjectTaskStatus,
  type ScheduleRule,
  type UpdateBotInput,
} from '../shared/project-control.ts';
import { botMemoryPatchSchema, botSchedulePatchSchema, projectTaskPatchSchema } from '../shared/project-control.ts';
import type { Store } from './db.ts';

const now = () => new Date().toISOString();
const json = <T>(value: string | null | undefined, fallback: T): T => {
  try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; }
};
const bool = (value: number | null | undefined) => value === 1;

type BotRow = Omit<BotProfile,
  'skillIds' | 'allowedHarnesses' | 'autoCreateTaskCards' | 'enabled'
> & {
  skillIdsJson: string;
  allowedHarnessesJson: string;
  autoCreateTaskCards: number;
  enabled: number;
};

function botValue({ skillIdsJson, allowedHarnessesJson, autoCreateTaskCards, enabled, ...row }: BotRow): BotProfile {
  return {
    ...row,
    skillIds: json(skillIdsJson, []),
    allowedHarnesses: json(allowedHarnessesJson, []),
    autoCreateTaskCards: bool(autoCreateTaskCards),
    enabled: bool(enabled),
  };
}

type MemoryRow = Omit<BotMemory, 'verified' | 'enabled' | 'pinned' | 'obsolete'> & {
  verified: number; enabled: number; pinned: number; obsolete: number;
};
const memoryValue = (row: MemoryRow): BotMemory => ({
  ...row,
  verified: bool(row.verified),
  enabled: bool(row.enabled),
  pinned: bool(row.pinned),
  obsolete: bool(row.obsolete),
});

type ScheduleRow = Omit<BotSchedule, 'enabled' | 'fetchBeforeRun' | 'normalizedRule'> & {
  enabled: number; fetchBeforeRun: number; normalizedRuleJson: string;
};
const scheduleValue = ({ enabled, fetchBeforeRun, normalizedRuleJson, ...row }: ScheduleRow): BotSchedule => ({
  ...row,
  enabled: bool(enabled),
  fetchBeforeRun: bool(fetchBeforeRun),
  normalizedRule: json<ScheduleRule>(normalizedRuleJson, { scheduleType: 'daily', time: '09:00' }),
});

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
  | { type: 'createBot'; id: string; input: CreateBotInput }
  | { type: 'updateBot'; id: string; input: UpdateBotInput }
  | { type: 'bindBotSession'; binding: BotSessionBinding }
  | { type: 'createBotMemory'; id: string; botId: string; input: CreateBotMemoryInput }
  | { type: 'updateBotMemory'; id: string; input: Record<string, unknown> }
  | { type: 'createSchedule'; id: string; botId: string; input: BotScheduleInput }
  | { type: 'updateSchedule'; id: string; input: Record<string, unknown> }
  | { type: 'createProjectTask'; id: string; input: CreateProjectTaskInput }
  | { type: 'updateProjectTask'; id: string; input: Record<string, unknown>; expectedRevision: number }
  | { type: 'createExecution'; run: ExecutionRun; outboxRequestId: string; payload: Record<string, unknown>;
      expectedTaskRevision?: number; taskStatus?: ProjectTaskStatus; taskActiveRunId?: string | null; eventMessage?: string }
  | { type: 'beginReassign'; taskId: string; expectedRevision: number; expectedRunId: string }
  | { type: 'abortReassign'; taskId: string; revision: number; previousStatus: ProjectTaskStatus; reason: string }
  | { type: 'finishReassign'; taskId: string; revision: number; previousRunId: string; run: ExecutionRun;
      outboxRequestId: string; payload: Record<string, unknown> }
  | { type: 'claimOutbox'; id: string }
  | { type: 'finishOutbox'; id: string; state: 'dispatched' | 'failed' | 'ambiguous'; receipt?: Record<string, unknown>;
      error?: string; run?: Partial<ExecutionRun> }
  | { type: 'finishRun'; runId: string; status: ExecutionRunStatus; reason?: string; evidenceRefs?: string[];
      turnId?: string; sessionId?: string; eventMessage?: string }
  | { type: 'recordSkippedRun'; run: ExecutionRun }
  | { type: 'clearWorktree'; runId: string }
  | { type: 'cancelIdleTask'; taskId: string; expectedRevision: number; reason: string }
  | { type: 'acceptTask'; taskId: string; input: AcceptProjectTaskInput }
  | { type: 'reworkTask'; taskId: string; expectedRevision: number; reason: string }
  | { type: 'advanceSchedule'; scheduleId: string; expectedRevision: number; cursor: string; nextDueAt: string | null }
  | { type: 'recoverAmbiguousOutbox' };

export class ProjectControlRepository {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  execute(op: ProjectControlWriteOp): unknown {
    switch (op.type) {
      case 'createBot': return this.createBot(op.id, op.input);
      case 'updateBot': return this.updateBot(op.id, op.input);
      case 'bindBotSession': return this.bindBotSession(op.binding);
      case 'createBotMemory': return this.createBotMemory(op.id, op.botId, op.input);
      case 'updateBotMemory': return this.updateBotMemory(op.id, op.input);
      case 'createSchedule': return this.createSchedule(op.id, op.botId, op.input);
      case 'updateSchedule': return this.updateSchedule(op.id, op.input);
      case 'createProjectTask': return this.createProjectTask(op.id, op.input);
      case 'updateProjectTask': return this.updateProjectTask(op.id, op.input, op.expectedRevision);
      case 'createExecution': return this.createExecution(op);
      case 'beginReassign': return this.beginReassign(op.taskId, op.expectedRevision, op.expectedRunId);
      case 'abortReassign': return this.abortReassign(op.taskId, op.revision, op.previousStatus, op.reason);
      case 'finishReassign': return this.finishReassign(op);
      case 'claimOutbox': return this.claimOutbox(op.id);
      case 'finishOutbox': return this.finishOutbox(op);
      case 'finishRun': return this.finishRun(op);
      case 'recordSkippedRun': return this.recordSkippedRun(op.run);
      case 'clearWorktree': return this.clearWorktree(op.runId);
      case 'cancelIdleTask': return this.cancelIdleTask(op.taskId, op.expectedRevision, op.reason);
      case 'acceptTask': return this.acceptTask(op.taskId, op.input);
      case 'reworkTask': return this.reworkTask(op.taskId, op.expectedRevision, op.reason);
      case 'advanceSchedule': return this.advanceSchedule(op.scheduleId, op.expectedRevision, op.cursor, op.nextDueAt);
      case 'recoverAmbiguousOutbox': return this.recoverAmbiguousOutbox();
    }
  }

  bots(workspaceId?: string): BotProfile[] {
    const where = workspaceId ? ' WHERE b.workspace_id=? AND b.archived_at IS NULL' : ' WHERE b.archived_at IS NULL';
    const rows = this.store.all<BotRow & {
      workspaceName: string; homeSessionId: string | null; scheduleState: BotProfile['scheduleState']; activeRunCount: number;
    }>(
      `SELECT b.id, b.name, b.avatar, b.purpose, b.workspace_id AS workspaceId,
        b.preferred_harness_id AS preferredHarnessId, b.provider_id AS providerId, b.model_id AS modelId,
        b.model_source AS modelSource, b.reasoning, b.skill_ids_json AS skillIdsJson,
        b.collaboration_mode AS collaborationMode, b.allowed_harnesses_json AS allowedHarnessesJson,
        b.max_concurrency AS maxConcurrency, b.permission_cap AS permissionCap,
        b.auto_create_task_cards AS autoCreateTaskCards, b.tool_policy_id AS toolPolicyId, b.enabled,
        b.revision, b.archived_at AS archivedAt, b.created_at AS createdAt, b.updated_at AS updatedAt,
        w.name AS workspaceName,
        (SELECT bs.session_id FROM bot_sessions bs WHERE bs.bot_id=b.id AND bs.kind='home' LIMIT 1) AS homeSessionId,
        CASE WHEN EXISTS(SELECT 1 FROM bot_schedules s WHERE s.bot_id=b.id AND s.enabled=1) THEN 'enabled'
          WHEN EXISTS(SELECT 1 FROM bot_schedules s WHERE s.bot_id=b.id) THEN 'paused' ELSE 'none' END AS scheduleState,
        (SELECT count(*) FROM execution_runs r WHERE r.bot_id=b.id
          AND r.status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')) AS activeRunCount
        FROM bot_profiles b JOIN workspaces w ON w.id=b.workspace_id${where}
        ORDER BY b.updated_at DESC, b.name COLLATE NOCASE`,
      ...(workspaceId ? [workspaceId] : []),
    );
    return rows.map(row => ({ ...botValue(row), workspaceName: row.workspaceName,
      homeSessionId: row.homeSessionId ?? undefined, scheduleState: row.scheduleState,
      activeRunCount: Number(row.activeRunCount) }));
  }

  bot(id: string): BotProfile {
    const bot = this.bots().find(item => item.id === id);
    if (!bot) throw new ApiError(40401, 'Bot 不存在');
    return bot;
  }

  createBot(id: string, input: CreateBotInput): BotProfile {
    this.store.workspace(input.workspaceId);
    const timestamp = now();
    this.store.transaction(() => {
      this.store.run(`INSERT INTO bot_profiles(
          id,name,avatar,purpose,workspace_id,preferred_harness_id,provider_id,model_id,model_source,reasoning,
          skill_ids_json,collaboration_mode,allowed_harnesses_json,max_concurrency,permission_cap,
          auto_create_task_cards,tool_policy_id,enabled,revision,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, input.name, input.avatar ?? '', input.purpose ?? '', input.workspaceId, input.preferredHarnessId ?? 'creaone-native',
      input.providerId ?? '', input.modelId ?? '', input.modelSource ?? 'default', input.reasoning ?? 'auto',
      JSON.stringify(input.skillIds ?? []), input.collaborationMode ?? 'auto', JSON.stringify(input.allowedHarnesses ?? []),
      input.maxConcurrency ?? 1, input.permissionCap ?? 'read_only', input.autoCreateTaskCards ? 1 : 0,
      input.toolPolicyId ?? '', input.enabled === false ? 0 : 1, 1, timestamp, timestamp);
    });
    return this.bot(id);
  }

  updateBot(id: string, input: UpdateBotInput): BotProfile {
    this.bot(id);
    const columns: string[] = [];
    const values: SQLInputValue[] = [];
    const add = (column: string, value: SQLInputValue) => { columns.push(column + '=?'); values.push(value); };
    if (input.name !== undefined) add('name', input.name);
    if (input.avatar !== undefined) add('avatar', input.avatar ?? '');
    if (input.purpose !== undefined) add('purpose', input.purpose ?? '');
    if (input.workspaceId !== undefined) { this.store.workspace(input.workspaceId); add('workspace_id', input.workspaceId); }
    if (input.preferredHarnessId !== undefined) add('preferred_harness_id', input.preferredHarnessId ?? 'creaone-native');
    if (input.providerId !== undefined) add('provider_id', input.providerId ?? '');
    if (input.modelId !== undefined) add('model_id', input.modelId ?? '');
    if (input.modelSource !== undefined) add('model_source', input.modelSource ?? 'default');
    if (input.reasoning !== undefined) add('reasoning', input.reasoning ?? 'auto');
    if (input.skillIds !== undefined) add('skill_ids_json', JSON.stringify(input.skillIds));
    if (input.collaborationMode !== undefined) add('collaboration_mode', input.collaborationMode ?? 'auto');
    if (input.allowedHarnesses !== undefined) add('allowed_harnesses_json', JSON.stringify(input.allowedHarnesses));
    if (input.maxConcurrency !== undefined) add('max_concurrency', input.maxConcurrency ?? 1);
    if (input.permissionCap !== undefined) add('permission_cap', input.permissionCap ?? 'read_only');
    if (input.autoCreateTaskCards !== undefined) add('auto_create_task_cards', input.autoCreateTaskCards ? 1 : 0);
    if (input.toolPolicyId !== undefined) add('tool_policy_id', input.toolPolicyId ?? '');
    if (input.enabled !== undefined) add('enabled', input.enabled ? 1 : 0);
    if (!columns.length) return this.bot(id);
    columns.push('revision=revision+1', 'updated_at=?');
    values.push(now(), id);
    this.store.run(`UPDATE bot_profiles SET ${columns.join(', ')} WHERE id=?`, ...values);
    return this.bot(id);
  }

  botSession(botId: string, kind?: BotSessionBinding['kind']): BotSessionBinding | undefined {
    const row = this.store.get<BotSessionBinding>(
      `SELECT bot_id AS botId, session_id AS sessionId, kind, workspace_id AS workspaceId,
        profile_revision AS profileRevision, created_at AS createdAt
       FROM bot_sessions WHERE bot_id=?${kind ? ' AND kind=?' : ''} ORDER BY created_at DESC LIMIT 1`,
      ...(kind ? [botId, kind] : [botId]),
    );
    return row;
  }

  botSessionContext(sessionId: string): (BotSessionBinding & {
    botName: string; permissionCap: BotProfile['permissionCap']; botEnabled: boolean; botRevision: number;
  }) | undefined {
    const row = this.store.get<BotSessionBinding & {
      botName: string; permissionCap: BotProfile['permissionCap']; botEnabled: number; botRevision: number;
    }>(
      `SELECT bs.bot_id AS botId, bs.session_id AS sessionId, bs.kind, bs.workspace_id AS workspaceId,
        bs.profile_revision AS profileRevision, bs.created_at AS createdAt, b.name AS botName,
        b.permission_cap AS permissionCap, b.enabled AS botEnabled, b.revision AS botRevision
       FROM bot_sessions bs JOIN bot_profiles b ON b.id=bs.bot_id WHERE bs.session_id=? LIMIT 1`,
      sessionId,
    );
    return row ? { ...row, botEnabled: bool(row.botEnabled) } : undefined;
  }

  bindBotSession(binding: BotSessionBinding) {
    this.bot(binding.botId);
    this.store.session(binding.sessionId);
    this.store.transaction(() => {
      if (binding.kind === 'home') {
        this.store.run("DELETE FROM bot_sessions WHERE bot_id=? AND kind='home' AND session_id<>?", binding.botId, binding.sessionId);
      }
      this.store.run(`INSERT INTO bot_sessions(bot_id,session_id,kind,workspace_id,profile_revision,created_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(bot_id,session_id) DO UPDATE SET kind=excluded.kind,
        workspace_id=excluded.workspace_id, profile_revision=excluded.profile_revision`,
      binding.botId, binding.sessionId, binding.kind, binding.workspaceId, binding.profileRevision, binding.createdAt);
    });
    return this.botSession(binding.botId, binding.kind);
  }

  botMemories(botId: string, workspaceId?: string, includeDisabled = false): BotMemory[] {
    this.bot(botId);
    return this.store.all<MemoryRow>(
      `SELECT id, bot_id AS botId, workspace_id AS workspaceId, kind, title, content, verified,
        source_session_id AS sourceSessionId, source_turn_id AS sourceTurnId, source_task_id AS sourceTaskId,
        source_commit AS sourceCommit, enabled, pinned, obsolete, created_at AS createdAt, updated_at AS updatedAt
       FROM bot_memories WHERE bot_id=? ${workspaceId ? 'AND workspace_id=?' : ''} ${includeDisabled ? '' : 'AND enabled=1'}
       ORDER BY pinned DESC, obsolete ASC, updated_at DESC`,
      ...(workspaceId ? [botId, workspaceId] : [botId]),
    ).map(memoryValue);
  }

  createBotMemory(id: string, botId: string, input: CreateBotMemoryInput): BotMemory {
    const bot = this.bot(botId);
    if (input.workspaceId !== bot.workspaceId) throw new ApiError(40301, 'Bot 记忆不能跨工作空间');
    const timestamp = now();
    this.store.run(`INSERT INTO bot_memories(id,bot_id,workspace_id,kind,title,content,verified,
        source_session_id,source_turn_id,source_task_id,source_commit,enabled,pinned,obsolete,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, botId, input.workspaceId, input.kind, input.title, input.content, input.verified ? 1 : 0,
    input.sourceSessionId ?? null, input.sourceTurnId ?? null, input.sourceTaskId ?? null, input.sourceCommit ?? null,
    input.enabled === false ? 0 : 1, input.pinned ? 1 : 0, input.obsolete ? 1 : 0, timestamp, timestamp);
    return this.botMemories(botId, undefined, true).find(item => item.id === id)!;
  }

  updateBotMemory(id: string, raw: Record<string, unknown>): BotMemory {
    const input = botMemoryPatchSchema.parse(raw);
    const current = this.store.get<{ botId: string }>('SELECT bot_id AS botId FROM bot_memories WHERE id=?', id);
    if (!current) throw new ApiError(40401, 'Bot 记忆不存在');
    const columns: string[] = [];
    const values: SQLInputValue[] = [];
    const add = (column: string, value: SQLInputValue) => { columns.push(column + '=?'); values.push(value); };
    if (input.workspaceId !== undefined) add('workspace_id', input.workspaceId);
    if (input.kind !== undefined) add('kind', input.kind);
    if (input.title !== undefined) add('title', input.title);
    if (input.content !== undefined) add('content', input.content);
    if (input.verified !== undefined) add('verified', input.verified ? 1 : 0);
    if (input.sourceSessionId !== undefined) add('source_session_id', input.sourceSessionId);
    if (input.sourceTurnId !== undefined) add('source_turn_id', input.sourceTurnId);
    if (input.sourceTaskId !== undefined) add('source_task_id', input.sourceTaskId);
    if (input.sourceCommit !== undefined) add('source_commit', input.sourceCommit);
    if (input.enabled !== undefined) add('enabled', input.enabled ? 1 : 0);
    if (input.pinned !== undefined) add('pinned', input.pinned ? 1 : 0);
    if (input.obsolete !== undefined) add('obsolete', input.obsolete ? 1 : 0);
    columns.push('updated_at=?'); values.push(now(), id);
    this.store.run(`UPDATE bot_memories SET ${columns.join(', ')} WHERE id=?`, ...values);
    return this.botMemories(current.botId, undefined, true).find(item => item.id === id)!;
  }

  schedules(botId: string): BotSchedule[] {
    this.bot(botId);
    return this.store.all<ScheduleRow>(
      `SELECT id, bot_id AS botId, job_kind AS jobKind, enabled, prompt, template,
        target_ref AS targetRef, fetch_before_run AS fetchBeforeRun, timezone, catch_up_policy AS catchUpPolicy,
        normalized_rule_json AS normalizedRuleJson, next_due_at AS nextDueAt,
        last_successful_cursor AS lastSuccessfulCursor, revision, created_at AS createdAt, updated_at AS updatedAt
       FROM bot_schedules WHERE bot_id=? ORDER BY created_at DESC`, botId,
    ).map(scheduleValue);
  }

  schedule(id: string): BotSchedule {
    const row = this.store.get<ScheduleRow>(
      `SELECT id, bot_id AS botId, job_kind AS jobKind, enabled, prompt, template,
        target_ref AS targetRef, fetch_before_run AS fetchBeforeRun, timezone, catch_up_policy AS catchUpPolicy,
        normalized_rule_json AS normalizedRuleJson, next_due_at AS nextDueAt,
        last_successful_cursor AS lastSuccessfulCursor, revision, created_at AS createdAt, updated_at AS updatedAt
       FROM bot_schedules WHERE id=?`, id,
    );
    if (!row) throw new ApiError(40401, '定时计划不存在');
    return scheduleValue(row);
  }

  createSchedule(id: string, botId: string, input: BotScheduleInput): BotSchedule {
    this.bot(botId);
    const timestamp = now();
    const rule = input.rule;
    const nextDueAt = input.enabled ? nextScheduleDue(rule, input.timezone, new Date()) : null;
    this.store.run(`INSERT INTO bot_schedules(id,bot_id,job_kind,enabled,prompt,template,target_ref,
        fetch_before_run,timezone,catch_up_policy,normalized_rule_json,next_due_at,revision,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, botId, input.jobKind ?? 'general', input.enabled ? 1 : 0, input.prompt, input.template ?? '',
    input.targetRef ?? '', input.fetchBeforeRun ? 1 : 0, input.timezone, input.catchUpPolicy ?? 'latest',
    JSON.stringify(rule), nextDueAt, 1, timestamp, timestamp);
    return this.schedule(id);
  }

  updateSchedule(id: string, raw: Record<string, unknown>): BotSchedule {
    const input = botSchedulePatchSchema.parse(raw);
    const current = this.schedule(id);
    const rule = input.rule ?? current.normalizedRule;
    const timezone = input.timezone ?? current.timezone;
    const enabled = input.enabled ?? current.enabled;
    const jobKind = input.jobKind ?? current.jobKind;
    const targetRef = input.targetRef ?? current.targetRef;
    if (enabled && jobKind === 'incremental_review' && !targetRef) {
      throw new ApiError(40001, '增量审查必须指定目标分支');
    }
    const nextDueAt = enabled ? nextScheduleDue(rule, timezone, new Date()) : null;
    const columns: string[] = [];
    const values: SQLInputValue[] = [];
    const add = (column: string, value: SQLInputValue) => { columns.push(column + '=?'); values.push(value); };
    if (input.enabled !== undefined) add('enabled', enabled ? 1 : 0);
    if (input.prompt !== undefined) add('prompt', input.prompt);
    if (input.template !== undefined) add('template', input.template);
    if (input.targetRef !== undefined) add('target_ref', targetRef);
    if (input.fetchBeforeRun !== undefined) add('fetch_before_run', input.fetchBeforeRun ? 1 : 0);
    if (input.timezone !== undefined) add('timezone', timezone);
    if (input.catchUpPolicy !== undefined) add('catch_up_policy', input.catchUpPolicy);
    if (input.jobKind !== undefined) add('job_kind', jobKind);
    if (input.rule !== undefined) add('normalized_rule_json', JSON.stringify(rule));
    add('next_due_at', nextDueAt);
    columns.push('revision=revision+1', 'updated_at=?');
    values.push(now(), id);
    this.store.run(`UPDATE bot_schedules SET ${columns.join(', ')} WHERE id=?`, ...values);
    return this.schedule(id);
  }

  tasks(filters: { workspaceId?: string; status?: string; query?: string; limit?: number; before?: string } = {}): {
    items: ProjectTask[]; total: number; nextBefore?: string;
  } {
    const where = ['t.archived_at IS NULL'];
    const values: SQLInputValue[] = [];
    if (filters.workspaceId) { where.push('t.workspace_id=?'); values.push(filters.workspaceId); }
    if (filters.status) { where.push('t.status=?'); values.push(filters.status); }
    if (filters.query?.trim()) {
      where.push('(t.title LIKE ? ESCAPE \'\\\' OR t.description LIKE ? ESCAPE \'\\\')');
      const escaped = filters.query.trim().replace(/[\\%_]/gu, '\\$&');
      values.push(`%${escaped}%`, `%${escaped}%`);
    }
    if (filters.before) { where.push('(t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))'); values.push(filters.before, filters.before, filters.before); }
    const limit = Math.max(1, Math.min(100, filters.limit ?? 50));
    const rows = this.store.all<TaskRow>(
      `SELECT t.id, t.workspace_id AS workspaceId, w.name AS workspaceName, t.title, t.description, t.priority,
        t.due_at AS dueAt, t.status, t.assignee_kind AS assigneeKind, t.assignee_id AS assigneeId,
        CASE WHEN t.assignee_kind='bot' THEN (SELECT b.name FROM bot_profiles b WHERE b.id=t.assignee_id) ELSE t.assignee_id END AS assigneeName,
        t.active_run_id AS activeRunId, t.linked_session_id AS linkedSessionId,
        t.acceptance_criteria_json AS acceptanceCriteriaJson, t.has_waivers AS hasWaivers,
        t.source_kind AS sourceKind, t.source_ref AS sourceRef, t.parent_id AS parentId, t.dedupe_key AS dedupeKey,
        t.revision, t.archived_at AS archivedAt, t.created_at AS createdAt, t.updated_at AS updatedAt
       FROM project_tasks t JOIN workspaces w ON w.id=t.workspace_id
       WHERE ${where.join(' AND ')} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`,
      ...values, limit + 1,
    );
    const items = rows.slice(0, limit).map(taskValue);
    const total = this.store.get<{ total: number }>(`SELECT count(*) AS total FROM project_tasks t WHERE ${where.join(' AND ')}`,
      ...values)?.total ?? 0;
    return { items, total, ...(rows.length > limit ? { nextBefore: items.at(-1)!.updatedAt } : {}) };
  }

  task(id: string): ProjectTask {
    const row = this.store.get<TaskRow>(
      `SELECT t.id, t.workspace_id AS workspaceId, w.name AS workspaceName, t.title, t.description, t.priority,
        t.due_at AS dueAt, t.status, t.assignee_kind AS assigneeKind, t.assignee_id AS assigneeId,
        CASE WHEN t.assignee_kind='bot' THEN (SELECT b.name FROM bot_profiles b WHERE b.id=t.assignee_id) ELSE t.assignee_id END AS assigneeName,
        t.active_run_id AS activeRunId, t.linked_session_id AS linkedSessionId,
        t.acceptance_criteria_json AS acceptanceCriteriaJson, t.has_waivers AS hasWaivers,
        t.source_kind AS sourceKind, t.source_ref AS sourceRef, t.parent_id AS parentId, t.dedupe_key AS dedupeKey,
        t.revision, t.archived_at AS archivedAt, t.created_at AS createdAt, t.updated_at AS updatedAt
       FROM project_tasks t JOIN workspaces w ON w.id=t.workspace_id WHERE t.id=?`, id,
    );
    if (!row) throw new ApiError(40401, '任务卡不存在');
    return taskValue(row);
  }

  taskDetail(id: string): ProjectTask {
    return {
      ...this.task(id),
      runs: this.runs({ taskId: id, limit: 100 }).items,
      events: this.store.all<{
        id: string; taskId: string; kind: ProjectTaskEvent['kind']; message: string; metadataJson: string; createdAt: string;
      }>(`SELECT id, task_id AS taskId, kind, message, metadata_json AS metadataJson, created_at AS createdAt
          FROM project_task_events WHERE task_id=? ORDER BY created_at DESC, id DESC LIMIT 200`, id)
        .map(({ metadataJson, ...event }) => ({ ...event, metadata: json(metadataJson, {}) })),
    };
  }

  private event(taskId: string, kind: ProjectTaskEvent['kind'], message: string, metadata: Record<string, unknown> = {}) {
    this.store.run(`INSERT INTO project_task_events(id,task_id,kind,message,metadata_json,created_at)
      VALUES(?,?,?,?,?,?)`, randomUUID(), taskId, kind, message, JSON.stringify(metadata), now());
  }

  createProjectTask(id: string, input: CreateProjectTaskInput): ProjectTask {
    this.store.workspace(input.workspaceId);
    if (input.linkedSessionId) {
      const session = this.store.session(input.linkedSessionId);
      if (session.workspaceId !== input.workspaceId) throw new ApiError(40301, '关联会话不属于该任务的工作空间');
    }
    const timestamp = now();
    this.store.transaction(() => {
      try {
        this.store.run(`INSERT INTO project_tasks(id,workspace_id,title,description,priority,due_at,status,
            assignee_kind,assignee_id,linked_session_id,acceptance_criteria_json,has_waivers,source_kind,source_ref,parent_id,
            dedupe_key,revision,created_at,updated_at)
          VALUES(?,?,?,?,?,?,'todo',?,?,?,?,?,?,?,?,?,1,?,?)`,
        id, input.workspaceId, input.title, input.description ?? '', input.priority ?? 'normal', input.dueAt ?? null,
        input.assigneeKind ?? 'none', input.assigneeId ?? null, input.linkedSessionId ?? null,
        JSON.stringify(input.acceptanceCriteria ?? []), (input.acceptanceCriteria ?? []).some(item => item.status === 'waived') ? 1 : 0,
        input.sourceKind ?? 'manual', input.sourceRef ?? '', input.parentId ?? null, input.dedupeKey ?? null,
        timestamp, timestamp);
      } catch (error) {
        if (String(error).includes('UNIQUE')) throw new ApiError(40901, '同一来源的任务卡已经存在');
        throw error;
      }
      this.event(id, 'created', '任务已创建', { sourceKind: input.sourceKind ?? 'manual' });
    });
    return this.taskDetail(id);
  }

  updateProjectTask(id: string, raw: Record<string, unknown>, expectedRevision: number): ProjectTask {
    const input = projectTaskPatchSchema.parse(raw);
    const current = this.task(id);
    if (current.revision !== expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    const columns: string[] = [];
    const values: SQLInputValue[] = [];
    const add = (column: string, value: SQLInputValue) => { columns.push(column + '=?'); values.push(value); };
    if (input.title !== undefined) add('title', input.title);
    if (input.description !== undefined) add('description', input.description);
    if (input.priority !== undefined) add('priority', input.priority);
    if (input.dueAt !== undefined) add('due_at', input.dueAt);
    if (input.acceptanceCriteria !== undefined) {
      add('acceptance_criteria_json', JSON.stringify(input.acceptanceCriteria));
      add('has_waivers', input.acceptanceCriteria.some(item => item.status === 'waived') ? 1 : 0);
    }
    columns.push('revision=revision+1', 'updated_at=?');
    values.push(now(), id, expectedRevision);
    this.store.transaction(() => {
      const result = this.store.run(`UPDATE project_tasks SET ${columns.join(', ')} WHERE id=? AND revision=?`, ...values);
      if (Number(result.changes) !== 1) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    });
    return this.taskDetail(id);
  }

  runs(filters: { botId?: string; taskId?: string; scheduleId?: string; status?: string; workspaceId?: string;
    limit?: number; before?: string } = {}): { items: ExecutionRun[]; nextBefore?: string } {
    const where: string[] = [];
    const values: SQLInputValue[] = [];
    if (filters.botId) { where.push('bot_id=?'); values.push(filters.botId); }
    if (filters.taskId) { where.push('task_id=?'); values.push(filters.taskId); }
    if (filters.scheduleId) { where.push('schedule_id=?'); values.push(filters.scheduleId); }
    if (filters.status) { where.push('status=?'); values.push(filters.status); }
    if (filters.workspaceId) { where.push('workspace_id=?'); values.push(filters.workspaceId); }
    if (filters.before) { where.push('created_at < ?'); values.push(filters.before); }
    const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
    const rows = this.store.all<RunRow>(
      `SELECT id, task_id AS taskId, bot_id AS botId, schedule_id AS scheduleId, scheduled_for AS scheduledFor,
        trigger, job_kind AS jobKind, idempotency_key AS idempotencyKey, assignment_revision AS assignmentRevision,
        config_snapshot_json AS configSnapshotJson, workspace_id AS workspaceId, session_id AS sessionId,
        turn_id AS turnId, workflow_run_id AS workflowRunId, dag_run_id AS dagRunId, worktree_id AS worktreeId,
        worktree_path AS worktreePath, worktree_ephemeral AS worktreeEphemeral, base_sha AS baseSha, target_sha AS targetSha,
        updates_schedule_cursor AS updatesScheduleCursor, status, reason, evidence_refs_json AS evidenceRefsJson,
        notify_state AS notifyState, started_at AS startedAt, ended_at AS endedAt, created_at AS createdAt, updated_at AS updatedAt
       FROM execution_runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY created_at DESC, id DESC LIMIT ?`, ...values, limit + 1,
    );
    const items = rows.slice(0, limit).map(runValue);
    return { items, ...(rows.length > limit ? { nextBefore: items.at(-1)!.createdAt } : {}) };
  }

  run(id: string): ExecutionRun {
    const row = this.store.get<RunRow>(
      `SELECT id, task_id AS taskId, bot_id AS botId, schedule_id AS scheduleId, scheduled_for AS scheduledFor,
        trigger, job_kind AS jobKind, idempotency_key AS idempotencyKey, assignment_revision AS assignmentRevision,
        config_snapshot_json AS configSnapshotJson, workspace_id AS workspaceId, session_id AS sessionId,
        turn_id AS turnId, workflow_run_id AS workflowRunId, dag_run_id AS dagRunId, worktree_id AS worktreeId,
        worktree_path AS worktreePath, worktree_ephemeral AS worktreeEphemeral, base_sha AS baseSha, target_sha AS targetSha,
        updates_schedule_cursor AS updatesScheduleCursor, status, reason, evidence_refs_json AS evidenceRefsJson,
        notify_state AS notifyState, started_at AS startedAt, ended_at AS endedAt, created_at AS createdAt, updated_at AS updatedAt
       FROM execution_runs WHERE id=?`, id,
    );
    if (!row) throw new ApiError(40401, '执行记录不存在');
    return runValue(row);
  }

  runByTurnId(turnId: string): ExecutionRun | undefined {
    const id = this.store.get<{ id: string }>('SELECT id FROM execution_runs WHERE turn_id=? LIMIT 1', turnId);
    return id ? this.run(id.id) : undefined;
  }

  activeRunsForSession(sessionId: string): ExecutionRun[] {
    return this.runs({ limit: 200 }).items.filter(run => run.sessionId === sessionId &&
      ['pending', 'queued', 'running', 'waiting_approval', 'stopping_for_reassign'].includes(run.status));
  }

  dueSchedules(at: string): Array<BotSchedule & { botEnabled: boolean; botRevision: number; permissionCap: 'read_only' | 'standard' }> {
    return this.store.all<ScheduleRow & { botEnabled: number; botRevision: number; permissionCap: 'read_only' | 'standard' }>(
      `SELECT s.id, s.bot_id AS botId, s.job_kind AS jobKind, s.enabled, s.prompt, s.template,
        s.target_ref AS targetRef, s.fetch_before_run AS fetchBeforeRun, s.timezone, s.catch_up_policy AS catchUpPolicy,
        s.normalized_rule_json AS normalizedRuleJson, s.next_due_at AS nextDueAt,
        s.last_successful_cursor AS lastSuccessfulCursor, s.revision, s.created_at AS createdAt, s.updated_at AS updatedAt,
        b.enabled AS botEnabled, b.revision AS botRevision, b.permission_cap AS permissionCap
       FROM bot_schedules s JOIN bot_profiles b ON b.id=s.bot_id
       WHERE s.enabled=1 AND b.enabled=1 AND b.archived_at IS NULL AND s.next_due_at IS NOT NULL AND s.next_due_at<=?
       ORDER BY s.next_due_at LIMIT 100`, at,
    ).map(row => ({
      ...scheduleValue(row),
      botEnabled: bool(row.botEnabled),
      botRevision: row.botRevision,
      permissionCap: row.permissionCap,
    }));
  }

  nextScheduleDueAt(): string | null {
    return this.store.get<{ value: string | null }>(
      `SELECT min(s.next_due_at) AS value FROM bot_schedules s JOIN bot_profiles b ON b.id=s.bot_id
       WHERE s.enabled=1 AND b.enabled=1 AND b.archived_at IS NULL AND s.next_due_at IS NOT NULL`,
    )?.value ?? null;
  }

  activeRunForSession(sessionId: string): ExecutionRun | undefined {
    const row = this.store.get<RunRow>(
      `SELECT id, task_id AS taskId, bot_id AS botId, schedule_id AS scheduleId, scheduled_for AS scheduledFor,
        trigger, job_kind AS jobKind, idempotency_key AS idempotencyKey, assignment_revision AS assignmentRevision,
        config_snapshot_json AS configSnapshotJson, workspace_id AS workspaceId, session_id AS sessionId,
        turn_id AS turnId, workflow_run_id AS workflowRunId, dag_run_id AS dagRunId, worktree_id AS worktreeId,
        worktree_path AS worktreePath, worktree_ephemeral AS worktreeEphemeral, base_sha AS baseSha, target_sha AS targetSha,
        updates_schedule_cursor AS updatesScheduleCursor, status, reason, evidence_refs_json AS evidenceRefsJson,
        notify_state AS notifyState, started_at AS startedAt, ended_at AS endedAt, created_at AS createdAt, updated_at AS updatedAt
       FROM execution_runs WHERE session_id=? AND worktree_path IS NOT NULL
        AND status IN ('pending','queued','running','waiting_approval') ORDER BY created_at DESC LIMIT 1`, sessionId,
    );
    return row ? runValue(row) : undefined;
  }

  createExecution(op: Extract<ProjectControlWriteOp, { type: 'createExecution' }>): ExecutionRun {
    const { run } = op;
    this.store.workspace(run.workspaceId);
    const timestamp = now();
    this.store.transaction(() => {
      if (op.expectedTaskRevision !== undefined && run.taskId) {
        const task = this.task(run.taskId);
        if (task.revision !== op.expectedTaskRevision || task.activeRunId) {
          throw new ApiError(40901, '任务卡状态已变化，请先刷新');
        }
      }
      this.store.run(`INSERT INTO execution_runs(id,task_id,bot_id,schedule_id,scheduled_for,trigger,job_kind,
          idempotency_key,assignment_revision,config_snapshot_json,workspace_id,session_id,worktree_id,worktree_path,
          worktree_ephemeral,base_sha,target_sha,updates_schedule_cursor,status,reason,evidence_refs_json,notify_state,
          created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      run.id, run.taskId, run.botId, run.scheduleId, run.scheduledFor, run.trigger, run.jobKind,
      run.idempotencyKey, run.assignmentRevision, JSON.stringify(run.configSnapshot), run.workspaceId, run.sessionId,
      run.worktreeId, run.worktreePath, run.worktreeEphemeral ? 1 : 0, run.baseSha, run.targetSha,
      run.updatesScheduleCursor ? 1 : 0, run.status, run.reason, JSON.stringify(run.evidenceRefs), run.notifyState,
      timestamp, timestamp);
      if (run.taskId && op.taskActiveRunId !== undefined) {
        const status = op.taskStatus ?? 'queued';
        const result = op.expectedTaskRevision === undefined
          ? this.store.run(`UPDATE project_tasks SET active_run_id=?, status=?, revision=revision+1, updated_at=? WHERE id=?`,
            op.taskActiveRunId, status, timestamp, run.taskId)
          : this.store.run(`UPDATE project_tasks SET active_run_id=?, status=?, revision=revision+1, updated_at=?
              WHERE id=? AND revision=? AND active_run_id IS NULL`, op.taskActiveRunId, status, timestamp, run.taskId,
            op.expectedTaskRevision);
        if (!Number(result.changes)) throw new ApiError(40901, '任务卡状态已变化，请先刷新');
      }
      if (run.taskId) {
        this.event(run.taskId!, 'assigned', op.eventMessage ?? '已创建执行记录', {
          runId: run.id, trigger: run.trigger, botId: run.botId,
        });
      }
      this.store.run(`INSERT INTO execution_outbox(id,run_id,request_id,payload_json,state,attempts,receipt_json,created_at,updated_at)
        VALUES(?,?,?,?,'pending',0,'{}',?,?)`, randomUUID(), run.id, op.outboxRequestId,
      JSON.stringify(op.payload), timestamp, timestamp);
    });
    return this.run(run.id);
  }

  beginReassign(taskId: string, expectedRevision: number, expectedRunId: string): ProjectTask {
    const timestamp = now();
    this.store.transaction(() => {
      const result = this.store.run(`UPDATE project_tasks SET status='stopping_for_reassign', revision=revision+1, updated_at=?
        WHERE id=? AND revision=? AND active_run_id=? AND status IN ('queued','in_progress','waiting_approval')`,
      timestamp, taskId, expectedRevision, expectedRunId);
      if (!Number(result.changes)) throw new ApiError(40901, '任务卡状态或其他转派请求已变化');
      this.store.run("UPDATE execution_runs SET status='stopping_for_reassign', updated_at=? WHERE id=? AND task_id=?",
        timestamp, expectedRunId, taskId);
      this.event(taskId, 'progress', '正在等待原执行与全部协作者退出后转派', { runId: expectedRunId });
    });
    return this.taskDetail(taskId);
  }

  abortReassign(taskId: string, revision: number, previousStatus: ProjectTaskStatus, reason: string): ProjectTask {
    this.store.transaction(() => {
      const result = this.store.run(`UPDATE project_tasks SET status=?, revision=revision+1, updated_at=?
        WHERE id=? AND revision=? AND status='stopping_for_reassign'`, previousStatus, now(), taskId, revision);
      if (!Number(result.changes)) throw new ApiError(40901, '任务卡转派状态已变化');
      this.event(taskId, 'failed', `转派已中止：${reason}`, { reason });
    });
    return this.taskDetail(taskId);
  }

  finishReassign(op: Extract<ProjectControlWriteOp, { type: 'finishReassign' }>): ProjectTask {
    const timestamp = now();
    this.store.transaction(() => {
      const task = this.task(op.taskId);
      if (task.revision !== op.revision || task.status !== 'stopping_for_reassign') {
        throw new ApiError(40901, '任务卡转派状态已变化');
      }
      const stopped = this.store.run(`UPDATE execution_runs SET status='cancelled', reason=?, ended_at=?, updated_at=?
        WHERE id=? AND task_id=? AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')`,
      '因转派已停止原执行', timestamp, timestamp, op.previousRunId, op.taskId);
      if (!Number(stopped.changes)) throw new ApiError(40901, '原执行未能确认退出，不能启动新执行');
      this.store.run(`INSERT INTO execution_runs(id,task_id,bot_id,schedule_id,scheduled_for,trigger,job_kind,
          idempotency_key,assignment_revision,config_snapshot_json,workspace_id,session_id,worktree_id,worktree_path,
          worktree_ephemeral,base_sha,target_sha,updates_schedule_cursor,status,reason,evidence_refs_json,notify_state,
          created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,'[]','pending',?,?)`,
      op.run.id, op.run.taskId, op.run.botId, op.run.scheduleId, op.run.scheduledFor, op.run.trigger, op.run.jobKind,
      op.run.idempotencyKey, op.run.assignmentRevision, JSON.stringify(op.run.configSnapshot), op.run.workspaceId,
      op.run.sessionId, op.run.worktreeId, op.run.worktreePath, op.run.worktreeEphemeral ? 1 : 0, op.run.baseSha,
      op.run.targetSha, op.run.updatesScheduleCursor ? 1 : 0, op.run.reason, timestamp, timestamp);
      this.store.run(`UPDATE project_tasks SET active_run_id=?, status='queued', revision=revision+1, updated_at=?
        WHERE id=? AND revision=? AND status='stopping_for_reassign'`, op.run.id, timestamp, op.taskId, op.revision);
      this.store.run(`INSERT INTO execution_outbox(id,run_id,request_id,payload_json,state,attempts,receipt_json,created_at,updated_at)
        VALUES(?,?,?,?,'pending',0,'{}',?,?)`, randomUUID(), op.run.id, op.outboxRequestId,
      JSON.stringify(op.payload), timestamp, timestamp);
      this.event(op.taskId, 'reassigned', '原执行已退出，新执行已排队', { previousRunId: op.previousRunId, runId: op.run.id });
    });
    return this.taskDetail(op.taskId);
  }

  outbox(id: string): ExecutionOutboxItem {
    const row = this.store.get<OutboxRow>(
      `SELECT id, run_id AS runId, request_id AS requestId, payload_json AS payloadJson, state,
        attempts, last_error AS lastError, receipt_json AS receiptJson, created_at AS createdAt, updated_at AS updatedAt
       FROM execution_outbox WHERE id=?`, id,
    );
    if (!row) throw new ApiError(40401, '投递记录不存在');
    return outboxValue(row);
  }

  outboxByRequest(requestId: string): ExecutionOutboxItem | undefined {
    const row = this.store.get<OutboxRow>(
      `SELECT id, run_id AS runId, request_id AS requestId, payload_json AS payloadJson, state,
        attempts, last_error AS lastError, receipt_json AS receiptJson, created_at AS createdAt, updated_at AS updatedAt
       FROM execution_outbox WHERE request_id=?`, requestId,
    );
    return row ? outboxValue(row) : undefined;
  }

  pendingOutbox(limit = 50): ExecutionOutboxItem[] {
    return this.store.all<OutboxRow>(
      `SELECT id, run_id AS runId, request_id AS requestId, payload_json AS payloadJson, state,
        attempts, last_error AS lastError, receipt_json AS receiptJson, created_at AS createdAt, updated_at AS updatedAt
       FROM execution_outbox WHERE state IN ('pending','dispatching') ORDER BY created_at LIMIT ?`, limit,
    ).map(outboxValue);
  }

  claimOutbox(id: string): ExecutionOutboxItem {
    const result = this.store.run(`UPDATE execution_outbox SET state='dispatching', attempts=attempts+1, updated_at=?
      WHERE id=? AND state='pending'`, now(), id);
    if (Number(result.changes) !== 1) throw new ApiError(40901, '投递记录已被领取');
    return this.outbox(id);
  }

  finishOutbox(op: Extract<ProjectControlWriteOp, { type: 'finishOutbox' }>): ExecutionOutboxItem {
    const timestamp = now();
    this.store.transaction(() => {
      this.store.run(`UPDATE execution_outbox SET state=?, last_error=?, receipt_json=?, updated_at=? WHERE id=?`,
        op.state, op.error ?? null, JSON.stringify(op.receipt ?? {}), timestamp, op.id);
      const item = this.outbox(op.id);
      if (op.run) {
        const columns: string[] = [];
        const values: SQLInputValue[] = [];
        const add = (column: string, value: SQLInputValue) => { columns.push(column + '=?'); values.push(value); };
        if (op.run.sessionId !== undefined) add('session_id', op.run.sessionId);
        if (op.run.turnId !== undefined) add('turn_id', op.run.turnId);
        if (op.run.status !== undefined) add('status', op.run.status);
        if (op.run.reason !== undefined) add('reason', op.run.reason);
        if (op.run.worktreeId !== undefined) add('worktree_id', op.run.worktreeId);
        if (op.run.worktreePath !== undefined) add('worktree_path', op.run.worktreePath);
        if (op.run.baseSha !== undefined) add('base_sha', op.run.baseSha);
        if (op.run.targetSha !== undefined) add('target_sha', op.run.targetSha);
        add('updated_at', timestamp);
        if (columns.length > 1) this.store.run(`UPDATE execution_runs SET ${columns.join(', ')} WHERE id=?`, ...values, item.runId);
      }
      if (op.state === 'ambiguous') {
        this.store.run(`UPDATE execution_runs SET status='needs_review', reason=?, ended_at=?, updated_at=? WHERE id=?`,
          op.error ?? '派发状态无法确认，已停止自动重试', timestamp, timestamp, item.runId);
        const run = this.run(item.runId);
        if (run.taskId) {
          const result = this.store.run(`UPDATE project_tasks SET status='failed', active_run_id=NULL,
            revision=revision+1, updated_at=? WHERE id=? AND active_run_id=?`,
          timestamp, run.taskId, run.id);
          if (Number(result.changes)) {
            this.event(run.taskId, 'failed', '执行投递状态无法确认，已停止自动重试，请人工核对',
              { runId: run.id });
          }
        }
      }
    });
    return this.outbox(op.id);
  }

  recoverAmbiguousOutbox(): number {
    return this.store.transaction(() => {
      const rows = this.store.all<{ id: string; runId: string }>(
        "SELECT id, run_id AS runId FROM execution_outbox WHERE state='dispatching'",
      );
      for (const row of rows) {
        this.finishOutbox({ type: 'finishOutbox', id: row.id, state: 'ambiguous',
          error: '进程在投递回执前退出，无法确认是否已启动；已转人工核对，未自动重放' });
      }
      return rows.length;
    });
  }

  finishRun(op: Extract<ProjectControlWriteOp, { type: 'finishRun' }>): ExecutionRun | undefined {
    const timestamp = now();
    this.store.transaction(() => {
      const current = this.run(op.runId);
      if (['succeeded', 'failed', 'cancelled', 'skipped', 'interrupted', 'needs_review'].includes(current.status)) return;
      const columns: string[] = ['status=?', 'reason=?', 'updated_at=?'];
      const values: SQLInputValue[] = [op.status, op.reason ?? current.reason, timestamp];
      if (op.turnId) { columns.push('turn_id=?'); values.push(op.turnId); }
      if (op.sessionId) { columns.push('session_id=?'); values.push(op.sessionId); }
      if (op.evidenceRefs) { columns.push('evidence_refs_json=?'); values.push(JSON.stringify(op.evidenceRefs)); }
      if (op.status === 'running') columns.push('started_at=coalesce(started_at,?)'), values.push(timestamp);
      if (['succeeded', 'failed', 'cancelled', 'skipped', 'interrupted', 'needs_review'].includes(op.status)) {
        columns.push('ended_at=?'); values.push(timestamp);
      }
      this.store.run(`UPDATE execution_runs SET ${columns.join(', ')} WHERE id=?`, ...values, op.runId);
      if (current.taskId && current.trigger !== 'scheduled') {
        const taskStatus: ProjectTaskStatus | undefined = op.status === 'running' ? 'in_progress'
          : op.status === 'succeeded' ? 'pending_acceptance'
            : op.status === 'cancelled' ? 'cancelled'
              : op.status === 'failed' || op.status === 'interrupted' || op.status === 'needs_review' ? 'failed'
                : undefined;
        if (taskStatus) {
          const terminal = taskStatus === 'pending_acceptance' || taskStatus === 'cancelled' || taskStatus === 'failed';
          const result = this.store.run(`UPDATE project_tasks SET status=?, active_run_id=?,
            revision=revision+1, updated_at=? WHERE id=? AND active_run_id=?`,
          taskStatus, terminal ? null : op.runId, timestamp, current.taskId, op.runId);
          if (Number(result.changes) && op.eventMessage) {
            this.event(current.taskId, taskStatus === 'pending_acceptance' ? 'verification'
              : taskStatus === 'failed' ? 'failed' : taskStatus === 'cancelled' ? 'cancelled' : 'progress',
            op.eventMessage, { runId: op.runId });
          }
        }
      }
      if (op.status === 'succeeded' && current.updatesScheduleCursor && current.scheduleId && current.targetSha
          && current.jobKind === 'incremental_review') {
        this.store.run(`UPDATE bot_schedules SET last_successful_cursor=?, updated_at=?,
          revision=revision+1 WHERE id=? AND enabled=1`, current.targetSha, timestamp, current.scheduleId);
      }
    });
    return this.run(op.runId);
  }

  recordSkippedRun(run: ExecutionRun): ExecutionRun {
    const timestamp = now();
    this.store.run(`INSERT INTO execution_runs(id,task_id,bot_id,schedule_id,scheduled_for,trigger,job_kind,
        idempotency_key,assignment_revision,config_snapshot_json,workspace_id,session_id,worktree_id,worktree_path,
        worktree_ephemeral,base_sha,target_sha,updates_schedule_cursor,status,reason,evidence_refs_json,notify_state,
        started_at,ended_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'skipped',?,'[]','silent',?,?,?,?)`,
    run.id, run.taskId, run.botId, run.scheduleId, run.scheduledFor, run.trigger, run.jobKind,
    run.idempotencyKey, run.assignmentRevision, JSON.stringify(run.configSnapshot), run.workspaceId,
    run.sessionId, run.worktreeId, run.worktreePath, run.worktreeEphemeral ? 1 : 0, run.baseSha, run.targetSha,
    run.updatesScheduleCursor ? 1 : 0, run.reason, timestamp, timestamp, timestamp, timestamp);
    return this.run(run.id);
  }

  clearWorktree(runId: string): ExecutionRun {
    this.store.run(`UPDATE execution_runs SET worktree_path=NULL, updated_at=? WHERE id=?`, now(), runId);
    return this.run(runId);
  }

  cancelIdleTask(taskId: string, expectedRevision: number, reason: string): ProjectTask {
    const timestamp = now();
    this.store.transaction(() => {
      const result = this.store.run(`UPDATE project_tasks SET status='cancelled', revision=revision+1, updated_at=?
        WHERE id=? AND revision=? AND active_run_id IS NULL AND status IN ('todo','failed')`,
      timestamp, taskId, expectedRevision);
      if (Number(result.changes) !== 1) throw new ApiError(40901, '任务卡已有活跃执行或状态已变化');
      this.event(taskId, 'cancelled', '任务已取消', { reason });
    });
    return this.taskDetail(taskId);
  }

  acceptTask(taskId: string, input: AcceptProjectTaskInput): ProjectTask {
    const task = this.task(taskId);
    if (task.revision !== input.expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    if (task.status !== 'pending_acceptance') throw new ApiError(40901, '只有待验收任务可以确认完成');
    const resolutions = new Map((input.resolutions ?? []).map(item => [item.id, item]));
    const currentIds = new Set(task.acceptanceCriteria.map(item => item.id));
    if ([...resolutions.keys()].some(id => !currentIds.has(id))) throw new ApiError(40001, '验收项不属于当前任务');
    const criteria = task.acceptanceCriteria.map(item => {
      const resolution = resolutions.get(item.id);
      if (!resolution) return item;
      if (resolution.status === 'verified') {
        const evidenceRefs = resolution.evidenceRefs ?? [];
        if (!evidenceRefs.length) throw new ApiError(40001, '实测通过必须附证据引用');
        return { ...item, status: 'verified' as const, evidenceRefs, verifiedAt: now(),
          waivedReason: undefined, waivedBy: undefined };
      }
      if (!resolution.waivedReason || !resolution.waivedBy) throw new ApiError(40001, '显式豁免必须填写理由与操作人');
      return { ...item, status: 'waived' as const, waivedReason: resolution.waivedReason, waivedBy: resolution.waivedBy,
        verifiedAt: undefined };
    });
    const blocked = criteria.filter(item => item.required && item.status === 'unverified');
    if (blocked.length) throw new ApiError(40901, `仍有 ${blocked.length} 项必需验收未验证；请补验或显式签字豁免`);
    const timestamp = now();
    this.store.transaction(() => {
      const result = this.store.run(`UPDATE project_tasks SET status='done', acceptance_criteria_json=?, has_waivers=?,
        revision=revision+1, updated_at=? WHERE id=? AND revision=? AND status='pending_acceptance'`,
      JSON.stringify(criteria), criteria.some(item => item.status === 'waived') ? 1 : 0, timestamp, taskId, input.expectedRevision);
      if (Number(result.changes) !== 1) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
      this.event(taskId, 'completed', criteria.some(item => item.status === 'waived') ? '用户确认完成（含豁免项）' : '用户确认完成',
        { hasWaivers: criteria.some(item => item.status === 'waived') });
    });
    return this.taskDetail(taskId);
  }

  reworkTask(taskId: string, expectedRevision: number, reason: string): ProjectTask {
    this.store.transaction(() => {
      const result = this.store.run(`UPDATE project_tasks SET status='todo', revision=revision+1, updated_at=?
        WHERE id=? AND revision=? AND status IN ('pending_acceptance','failed')`, now(), taskId, expectedRevision);
      if (Number(result.changes) !== 1) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
      this.event(taskId, 'rework', '验收未通过，已退回返工', { reason });
    });
    return this.taskDetail(taskId);
  }

  advanceSchedule(scheduleId: string, expectedRevision: number, cursor: string, nextDueAt: string | null): BotSchedule {
    const result = this.store.run(`UPDATE bot_schedules SET last_successful_cursor=?, next_due_at=?,
      revision=revision+1, updated_at=? WHERE id=? AND revision=? AND enabled=1`,
    cursor, nextDueAt, now(), scheduleId, expectedRevision);
    if (Number(result.changes) !== 1) throw new ApiError(40901, '定时计划已变化');
    return this.schedule(scheduleId);
  }
}
