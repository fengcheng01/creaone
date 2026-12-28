import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { ApiError } from '../shared/errors.ts';
import {
  decodeProjectControlCursor,
  encodeProjectControlCursor,
  nextScheduleDue,
  resolveUpdatedScheduleNextDue,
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
  type BotConsultation,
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
const TERMINAL_RUN_STATUSES: ReadonlySet<ExecutionRunStatus> = new Set([
  'succeeded', 'failed', 'cancelled', 'skipped', 'interrupted', 'needs_review',
]);
const json = <T>(value: string | null | undefined, fallback: T): T => {
  try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; }
};
const bool = (value: number | null | undefined) => value === 1;
const assertTimezone = (value: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
  } catch {
    throw new ApiError(40001, '请输入有效的 IANA 时区');
  }
};

type BotRow = Omit<BotProfile,
  'skillIds' | 'allowedHarnesses' | 'autoCreateTaskCards' | 'enabled' | 'workspaceLocked' | 'authorizedWorkspaceIds'
> & {
  skillIdsJson: string;
  allowedHarnessesJson: string;
  authorizedWorkspaceIdsJson: string;
  autoCreateTaskCards: number;
  enabled: number;
};

function botValue({
  skillIdsJson, allowedHarnessesJson, authorizedWorkspaceIdsJson, autoCreateTaskCards, enabled, ...row
}: BotRow): BotProfile {
  return {
    ...row,
    skillIds: json(skillIdsJson, []),
    allowedHarnesses: json(allowedHarnessesJson, []),
    authorizedWorkspaceIds: json(authorizedWorkspaceIdsJson, []),
    autoCreateTaskCards: bool(autoCreateTaskCards),
    enabled: bool(enabled),
    dailyTokenBudget: row.dailyTokenBudget ?? undefined,
    dailyCallBudget: row.dailyCallBudget ?? undefined,
    dailyDurationMsBudget: row.dailyDurationMsBudget ?? undefined,
    dailyCostBudgetUsd: row.dailyCostBudgetUsd ?? undefined,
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
  | { type: 'archiveBot'; id: string; expectedRevision?: number }
  | { type: 'createBotSession'; botId: string; expectedRevision: number; kind: BotSessionBinding['kind']; title: string;
      workspaceId?: string }
  | { type: 'bindBotSession'; binding: BotSessionBinding }
  | { type: 'createBotMemory'; id: string; botId: string; input: CreateBotMemoryInput }
  | { type: 'updateBotMemory'; id: string; input: Record<string, unknown>; expectedBotId?: string }
  | { type: 'deleteBotMemory'; id: string; expectedBotId?: string }
  | { type: 'touchBotMemoryUsage'; ids: string[]; usedAt: string; threshold: string }
  | { type: 'createSchedule'; id: string; botId: string; input: BotScheduleInput }
  | { type: 'updateSchedule'; id: string; input: Record<string, unknown>; expectedBotId?: string }
  | { type: 'deleteSchedule'; id: string; expectedBotId?: string }
  | { type: 'createProjectTask'; id: string; input: CreateProjectTaskInput }
  | { type: 'updateProjectTask'; id: string; input: Record<string, unknown>; expectedRevision: number }
  | { type: 'archiveProjectTask'; id: string; expectedRevision: number }
  | { type: 'createExecution'; run: ExecutionRun; outboxRequestId: string; payload: Record<string, unknown>;
      expectedTaskRevision?: number; taskStatus?: ProjectTaskStatus; taskActiveRunId?: string | null;
      assigneeKind?: 'agent' | 'bot'; assigneeId?: string | null; linkedSessionId?: string | null;
      eventMessage?: string;
      advanceSchedule?: { scheduleId: string; expectedRevision: number; cursor: string | null; nextDueAt: string | null } }
  | { type: 'beginReassign'; taskId: string; expectedRevision: number; expectedRunId: string }
  | { type: 'abortReassign'; taskId: string; revision: number; previousStatus: ProjectTaskStatus; reason: string;
      previousRunId?: string }
  | { type: 'finishReassign'; taskId: string; revision: number; previousRunId: string; run: ExecutionRun;
      assigneeKind?: 'agent' | 'bot'; assigneeId?: string | null; linkedSessionId?: string | null;
      outboxRequestId: string; payload: Record<string, unknown> }
  | { type: 'claimOutbox'; id: string; botId?: string; maxConcurrency?: number }
  | { type: 'finishOutbox'; id: string; state: 'dispatched' | 'failed' | 'ambiguous'; receipt?: Record<string, unknown>;
      error?: string; run?: Partial<ExecutionRun>; eventMessage?: string }
  | { type: 'finishRun'; runId: string; status: ExecutionRunStatus; reason?: string; evidenceRefs?: string[];
      turnId?: string; sessionId?: string; eventMessage?: string;
      allowCursorAdvance?: boolean; expectedCursor?: string | null;
      notifyState?: ExecutionRun['notifyState'];
      scheduleNotification?: { requestId: string; payload: Record<string, unknown> } }
  | { type: 'claimScheduleNotification'; id: string }
  | { type: 'retryScheduleNotification'; id: string; error: string; nextAttemptAt: string }
  | { type: 'completeScheduleNotification'; id: string; runId: string }
  | { type: 'failScheduleNotification'; id: string; runId: string; error: string }
  | { type: 'bindRunTurn'; runId: string; turnId: string; sessionId: string; queueItemId?: string | null }
  | { type: 'cancelQueuedRun'; runId: string; reason: string }
  | { type: 'markSessionStopRequested'; sessionId: string; reason: string; turnId?: string }
  | { type: 'recordSkippedRun'; run: ExecutionRun }
  | { type: 'clearWorktree'; runId: string }
  | { type: 'cancelIdleTask'; taskId: string; expectedRevision: number; reason: string }
  | { type: 'acceptTask'; taskId: string; input: AcceptProjectTaskInput }
  | { type: 'reworkTask'; taskId: string; expectedRevision: number; reason: string }
  | { type: 'advanceSchedule'; scheduleId: string; expectedRevision: number; cursor: string | null; nextDueAt: string | null }
  | { type: 'createConsultation'; consultation: BotConsultation }
  | { type: 'finishConsultation'; id: string; patch: Partial<Pick<BotConsultation,
      'answer' | 'status' | 'error' | 'inputTokens' | 'outputTokens' | 'durationMs'>> }
  | { type: 'recordBotUsage'; botId: string; sessionId: string; turnId: string; usageDay: string;
      timezone: string; usage: Record<string, unknown>; revision: number; updatedAt: string }
  | { type: 'recoverAmbiguousOutbox' }
  | { type: 'reconcileAfterRestart' };

export class ProjectControlRepository {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  execute(op: ProjectControlWriteOp): unknown {
    switch (op.type) {
      case 'createBot': return this.createBot(op.id, op.input);
      case 'updateBot': return this.updateBot(op.id, op.input);
      case 'archiveBot': return this.archiveBot(op.id, op.expectedRevision);
      case 'createBotSession': return this.createBotSession(op);
      case 'bindBotSession': return this.bindBotSession(op.binding);
      case 'createBotMemory': return this.createBotMemory(op.id, op.botId, op.input);
      case 'updateBotMemory': return this.updateBotMemory(op.id, op.input, op.expectedBotId);
      case 'deleteBotMemory': return this.deleteBotMemory(op.id, op.expectedBotId);
      case 'touchBotMemoryUsage': return this.touchBotMemoryUsage(op.ids, op.usedAt, op.threshold);
      case 'createSchedule': return this.createSchedule(op.id, op.botId, op.input);
      case 'updateSchedule': return this.updateSchedule(op.id, op.input, op.expectedBotId);
      case 'deleteSchedule': return this.deleteSchedule(op.id, op.expectedBotId);
      case 'createProjectTask': return this.createProjectTask(op.id, op.input);
      case 'updateProjectTask': return this.updateProjectTask(op.id, op.input, op.expectedRevision);
      case 'archiveProjectTask': return this.archiveProjectTask(op.id, op.expectedRevision);
      case 'createExecution': return this.createExecution(op);
      case 'beginReassign': return this.beginReassign(op.taskId, op.expectedRevision, op.expectedRunId);
      case 'abortReassign': return this.abortReassign(op.taskId, op.revision, op.previousStatus, op.reason, op.previousRunId);
      case 'finishReassign': return this.finishReassign(op);
      case 'claimOutbox': return this.claimOutbox(op.id, op.botId, op.maxConcurrency);
      case 'finishOutbox': return this.finishOutbox(op);
      case 'finishRun': return this.finishRun(op);
      case 'claimScheduleNotification': return this.claimScheduleNotification(op.id);
      case 'retryScheduleNotification': return this.retryScheduleNotification(op.id, op.error, op.nextAttemptAt);
      case 'completeScheduleNotification': return this.completeScheduleNotification(op.id, op.runId);
      case 'failScheduleNotification': return this.failScheduleNotification(op.id, op.runId, op.error);
      case 'bindRunTurn': return this.bindRunTurn(op.runId, op.turnId, op.sessionId, op.queueItemId);
      case 'cancelQueuedRun': return this.cancelQueuedRun(op.runId, op.reason);
      case 'markSessionStopRequested': return this.markSessionStopRequested(op.sessionId, op.reason, op.turnId);
      case 'recordSkippedRun': return this.recordSkippedRun(op.run);
      case 'clearWorktree': return this.clearWorktree(op.runId);
      case 'cancelIdleTask': return this.cancelIdleTask(op.taskId, op.expectedRevision, op.reason);
      case 'acceptTask': return this.acceptTask(op.taskId, op.input);
      case 'reworkTask': return this.reworkTask(op.taskId, op.expectedRevision, op.reason);
      case 'advanceSchedule': return this.advanceSchedule(op.scheduleId, op.expectedRevision, op.cursor, op.nextDueAt);
      case 'createConsultation': return this.createConsultation(op.consultation);
      case 'finishConsultation': return this.finishConsultation(op.id, op.patch);
      case 'recordBotUsage': return this.recordBotUsage(op);
      case 'recoverAmbiguousOutbox': return this.recoverAmbiguousOutbox();
      case 'reconcileAfterRestart': return this.reconcileAfterRestart();
    }
  }

  bots(workspaceId?: string): BotProfile[] {
    const where = workspaceId
      ? ` WHERE b.archived_at IS NULL AND (b.workspace_id=? OR (b.bot_kind='personal'
          AND EXISTS (SELECT 1 FROM json_each(b.authorized_workspace_ids_json) WHERE value=?)))`
      : ' WHERE b.archived_at IS NULL';
    const rows = this.store.all<BotRow & {
      workspaceName: string; homeSessionId: string | null; scheduleState: BotProfile['scheduleState'];
      activeRunCount: number; workspaceLocked: number;
    }>(
      `SELECT b.id, b.bot_kind AS kind, b.name, b.avatar, b.purpose, b.workspace_id AS workspaceId,
        b.authorized_workspace_ids_json AS authorizedWorkspaceIdsJson,
        b.preferred_harness_id AS preferredHarnessId, b.provider_id AS providerId, b.model_id AS modelId,
        b.model_source AS modelSource, b.reasoning, b.skill_ids_json AS skillIdsJson,
        b.collaboration_mode AS collaborationMode, b.allowed_harnesses_json AS allowedHarnessesJson,
        b.max_concurrency AS maxConcurrency, b.permission_cap AS permissionCap,
        b.auto_create_task_cards AS autoCreateTaskCards, b.tool_policy_id AS toolPolicyId, b.timezone,
        b.daily_token_budget AS dailyTokenBudget, b.daily_call_budget AS dailyCallBudget,
        b.daily_duration_ms_budget AS dailyDurationMsBudget, b.daily_cost_budget_usd AS dailyCostBudgetUsd,
        b.budget_exceeded_action AS budgetExceededAction, b.enabled,
        b.revision, b.archived_at AS archivedAt, b.created_at AS createdAt, b.updated_at AS updatedAt,
        w.name AS workspaceName,
        (SELECT bs.session_id FROM bot_sessions bs WHERE bs.bot_id=b.id AND bs.kind='home' LIMIT 1) AS homeSessionId,
        CASE WHEN EXISTS(SELECT 1 FROM bot_schedules s WHERE s.bot_id=b.id AND s.enabled=1) THEN 'enabled'
          WHEN EXISTS(SELECT 1 FROM bot_schedules s WHERE s.bot_id=b.id) THEN 'paused' ELSE 'none' END AS scheduleState,
        (SELECT count(*) FROM execution_runs r WHERE r.bot_id=b.id
          AND r.status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')) AS activeRunCount,
        (CASE WHEN EXISTS(SELECT 1 FROM bot_sessions bs WHERE bs.bot_id=b.id)
          OR EXISTS(SELECT 1 FROM bot_memories bm WHERE bm.bot_id=b.id)
          OR EXISTS(SELECT 1 FROM execution_runs r WHERE r.bot_id=b.id
            AND r.status IN ('pending','queued','running','waiting_approval','stopping_for_reassign'))
          THEN 1 ELSE 0 END) AS workspaceLocked
        FROM bot_profiles b JOIN workspaces w ON w.id=b.workspace_id${where}
        ORDER BY b.updated_at DESC, b.name COLLATE NOCASE`,
      ...(workspaceId ? [workspaceId, workspaceId] : []),
    );
    return rows.map(row => ({ ...botValue(row), workspaceName: row.workspaceName,
      homeSessionId: row.homeSessionId ?? undefined, scheduleState: row.scheduleState,
      activeRunCount: Number(row.activeRunCount), workspaceLocked: bool(row.workspaceLocked) }));
  }

  bot(id: string): BotProfile {
    const bot = this.bots().find(item => item.id === id);
    if (!bot) throw new ApiError(40401, 'Bot 不存在');
    return bot;
  }

  botCanAccessWorkspace(bot: Pick<BotProfile, 'kind' | 'workspaceId' | 'authorizedWorkspaceIds'>, workspaceId: string) {
    if (bot.kind === 'project') return bot.workspaceId === workspaceId;
    return workspaceId === 'personal' || bot.authorizedWorkspaceIds.includes(workspaceId);
  }

  createBot(id: string, input: CreateBotInput): BotProfile {
    const timezone = input.timezone ?? 'UTC';
    assertTimezone(timezone);
    const kind = input.kind ?? 'project';
    if (kind === 'project' && !input.workspaceId) {
      throw new ApiError(40001, '项目专家必须绑定工作空间');
    }
    const workspaceId = kind === 'personal' ? 'personal' : input.workspaceId!;
    const authorizedWorkspaceIds = kind === 'personal' ? [...new Set(input.authorizedWorkspaceIds ?? [])] : [];
    this.store.workspace(workspaceId);
    for (const authorizedId of authorizedWorkspaceIds) {
      const workspace = this.store.workspace(authorizedId);
      if (workspace.kind === 'personal') throw new ApiError(40001, '个人助理只能显式授权项目工作空间');
    }
    const timestamp = now();
    this.store.transaction(() => {
      this.store.run(`INSERT INTO bot_profiles(
          id,bot_kind,name,avatar,purpose,workspace_id,authorized_workspace_ids_json,
          preferred_harness_id,provider_id,model_id,model_source,reasoning,
          skill_ids_json,collaboration_mode,allowed_harnesses_json,max_concurrency,permission_cap,
          auto_create_task_cards,tool_policy_id,timezone,daily_token_budget,daily_call_budget,
          daily_duration_ms_budget,daily_cost_budget_usd,budget_exceeded_action,
          enabled,revision,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, kind, input.name, input.avatar ?? '', input.purpose ?? '', workspaceId,
      JSON.stringify(authorizedWorkspaceIds), input.preferredHarnessId ?? 'creaone-native',
      input.providerId ?? '', input.modelId ?? '', input.modelSource ?? 'default', input.reasoning ?? 'auto',
      JSON.stringify(input.skillIds ?? []), input.collaborationMode ?? 'auto', JSON.stringify(input.allowedHarnesses ?? []),
      input.maxConcurrency ?? 1, input.permissionCap ?? 'read_only', input.autoCreateTaskCards ? 1 : 0,
      input.toolPolicyId ?? '', timezone, input.dailyTokenBudget ?? null, input.dailyCallBudget ?? null,
      input.dailyDurationMsBudget ?? null, input.dailyCostBudgetUsd ?? null,
      input.budgetExceededAction ?? 'block_new', input.enabled === false ? 0 : 1, 1, timestamp, timestamp);
    });
    return this.bot(id);
  }

  updateBot(id: string, input: UpdateBotInput): BotProfile {
    const current = this.bot(id);
    const nextKind = input.kind ?? current.kind;
    if (nextKind === 'project' && !(input.workspaceId ?? current.workspaceId)) {
      throw new ApiError(40001, '项目专家必须绑定工作空间');
    }
    const desiredWorkspaceId = nextKind === 'personal'
      ? 'personal'
      : (input.workspaceId ?? current.workspaceId);
    if (nextKind === 'personal' && desiredWorkspaceId !== 'personal') {
      throw new ApiError(40001, '个人助理必须使用个人空间，项目访问请显式授权');
    }
    const nextAuthorized = nextKind === 'project'
      ? [] : [...new Set(input.authorizedWorkspaceIds ?? current.authorizedWorkspaceIds)];
    for (const authorizedId of nextAuthorized) {
      const workspace = this.store.workspace(authorizedId);
      if (workspace.kind === 'personal') throw new ApiError(40001, '个人助理只能显式授权项目工作空间');
    }
    const columns: string[] = [];
    const values: SQLInputValue[] = [];
    const add = (column: string, value: SQLInputValue) => { columns.push(column + '=?'); values.push(value); };
    if (input.kind !== undefined) add('bot_kind', nextKind);
    if (input.name !== undefined) add('name', input.name);
    if (input.avatar !== undefined) add('avatar', input.avatar ?? '');
    if (input.purpose !== undefined) add('purpose', input.purpose ?? '');
    if (input.authorizedWorkspaceIds !== undefined || nextKind !== current.kind) {
      add('authorized_workspace_ids_json', JSON.stringify(nextAuthorized));
    }
    if (desiredWorkspaceId !== current.workspaceId) {
      this.store.workspace(desiredWorkspaceId);
      {
        if ((current.activeRunCount ?? 0) > 0) {
          throw new ApiError(40901, '该 Bot 存在活跃执行，不能更换工作空间');
        }
        const boundSessions = this.store.get<{ count: number }>(
          'SELECT count(*) AS count FROM bot_sessions WHERE bot_id=?', id)?.count ?? 0;
        const boundMemories = this.store.get<{ count: number }>(
          'SELECT count(*) AS count FROM bot_memories WHERE bot_id=?', id)?.count ?? 0;
        if (boundSessions > 0 || boundMemories > 0) {
          throw new ApiError(40301, '已存在绑定会话或记忆的 Bot 不能直接更改工作空间');
        }
      }
      add('workspace_id', desiredWorkspaceId);
    }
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
    if (input.timezone !== undefined) {
      assertTimezone(input.timezone);
      add('timezone', input.timezone);
    }
    if (input.dailyTokenBudget !== undefined) add('daily_token_budget', input.dailyTokenBudget ?? null);
    if (input.dailyCallBudget !== undefined) add('daily_call_budget', input.dailyCallBudget ?? null);
    if (input.dailyDurationMsBudget !== undefined) add('daily_duration_ms_budget', input.dailyDurationMsBudget ?? null);
    if (input.dailyCostBudgetUsd !== undefined) add('daily_cost_budget_usd', input.dailyCostBudgetUsd ?? null);
    if (input.budgetExceededAction !== undefined) add('budget_exceeded_action', input.budgetExceededAction);
    if (input.enabled !== undefined) add('enabled', input.enabled ? 1 : 0);
    if (!columns.length) return this.bot(id);
    columns.push('revision=revision+1', 'updated_at=?');
    values.push(now(), id);
    this.store.run(`UPDATE bot_profiles SET ${columns.join(', ')} WHERE id=?`, ...values);
    return this.bot(id);
  }

  archiveBot(id: string, expectedRevision?: number): BotProfile {
    const timestamp = now();
    this.store.transaction(() => {
      const current = this.store.get<{ revision: number }>('SELECT revision FROM bot_profiles WHERE id=? AND archived_at IS NULL', id);
      if (!current) throw new ApiError(40401, 'Bot 不存在');
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw new ApiError(40901, 'Bot 配置已变化，请刷新后重试');
      }
      const active = this.store.get<{ count: number }>(
        `SELECT count(*) AS count FROM execution_runs WHERE bot_id=?
          AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')`, id,
      )?.count ?? 0;
      if (active > 0) throw new ApiError(40901, '该 Bot 仍有活跃执行，请等待完成或停止后再归档');
      this.store.run(`UPDATE bot_profiles SET archived_at=?, revision=revision+1, updated_at=? WHERE id=?`,
        timestamp, timestamp, id);
      // 归档同一事务暂停全部定时计划，避免归档后仍有到期计划被调度。
      this.store.run(`UPDATE bot_schedules SET enabled=0, next_due_at=NULL, revision=revision+1, updated_at=?
        WHERE bot_id=?`, timestamp, id);
    });
    const row = this.store.get<BotRow & {
      workspaceName: string; homeSessionId: string | null; scheduleState: BotProfile['scheduleState'];
      activeRunCount: number; workspaceLocked: number;
    }>(
      `SELECT b.id, b.bot_kind AS kind, b.name, b.avatar, b.purpose, b.workspace_id AS workspaceId,
        b.authorized_workspace_ids_json AS authorizedWorkspaceIdsJson,
        b.preferred_harness_id AS preferredHarnessId, b.provider_id AS providerId, b.model_id AS modelId,
        b.model_source AS modelSource, b.reasoning, b.skill_ids_json AS skillIdsJson,
        b.collaboration_mode AS collaborationMode, b.allowed_harnesses_json AS allowedHarnessesJson,
        b.max_concurrency AS maxConcurrency, b.permission_cap AS permissionCap,
        b.auto_create_task_cards AS autoCreateTaskCards, b.tool_policy_id AS toolPolicyId, b.timezone,
        b.daily_token_budget AS dailyTokenBudget, b.daily_call_budget AS dailyCallBudget,
        b.daily_duration_ms_budget AS dailyDurationMsBudget, b.daily_cost_budget_usd AS dailyCostBudgetUsd,
        b.budget_exceeded_action AS budgetExceededAction, b.enabled,
        b.revision, b.archived_at AS archivedAt, b.created_at AS createdAt, b.updated_at AS updatedAt,
        w.name AS workspaceName,
        (SELECT bs.session_id FROM bot_sessions bs WHERE bs.bot_id=b.id AND bs.kind='home' LIMIT 1) AS homeSessionId,
        'none' AS scheduleState,
        (SELECT count(*) FROM execution_runs r WHERE r.bot_id=b.id
          AND r.status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')) AS activeRunCount,
        (CASE WHEN EXISTS(SELECT 1 FROM bot_sessions bs WHERE bs.bot_id=b.id)
          OR EXISTS(SELECT 1 FROM bot_memories bm WHERE bm.bot_id=b.id)
          OR EXISTS(SELECT 1 FROM execution_runs r WHERE r.bot_id=b.id
            AND r.status IN ('pending','queued','running','waiting_approval','stopping_for_reassign'))
          THEN 1 ELSE 0 END) AS workspaceLocked
       FROM bot_profiles b JOIN workspaces w ON w.id=b.workspace_id WHERE b.id=?`, id,
    );
    if (!row) throw new ApiError(40401, 'Bot 不存在');
    return { ...botValue(row), workspaceName: row.workspaceName, homeSessionId: row.homeSessionId ?? undefined,
      scheduleState: row.scheduleState, activeRunCount: Number(row.activeRunCount),
      workspaceLocked: bool(row.workspaceLocked) };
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
       FROM bot_sessions bs JOIN bot_profiles b ON b.id=bs.bot_id WHERE bs.session_id=?
       ORDER BY CASE bs.kind WHEN 'home' THEN 0 ELSE 1 END, bs.created_at, bs.rowid LIMIT 1`,
      sessionId,
    );
    return row ? { ...row, botEnabled: bool(row.botEnabled) } : undefined;
  }

  private createBotSession(op: Extract<ProjectControlWriteOp, { type: 'createBotSession' }>) {
    // 普通会话和 Bot 绑定必须同时可见。写锁内再次核对配置及主会话，覆盖并发打开和工作空间变更。
    return this.store.transaction(() => {
      const bot = this.bot(op.botId);
      if (bot.revision !== op.expectedRevision) throw new ApiError(40901, 'Bot 配置已变化，请刷新后重试');
      if (op.kind === 'home') {
        const existing = this.botSession(bot.id, 'home');
        if (existing) return this.store.session(existing.sessionId);
      }
      const workspaceId = bot.kind === 'personal' ? (op.workspaceId ?? 'personal') : bot.workspaceId;
      if (!this.botCanAccessWorkspace(bot, workspaceId)) {
        throw new ApiError(40301, '该 Bot 未获准访问所选工作空间');
      }
      const session = this.store.createSession({
        workspaceId, title: op.title, harnessId: bot.preferredHarnessId, permissionMode: 'standard',
      });
      this.bindBotSession({
        botId: bot.id, sessionId: session.id, workspaceId,
        kind: op.kind, profileRevision: bot.revision, createdAt: now(),
      });
      return this.store.session(session.id);
    });
  }

  bindBotSession(binding: BotSessionBinding) {
    return this.store.transaction(() => {
      const bot = this.bot(binding.botId);
      const session = this.store.session(binding.sessionId);
      if (session.workspaceId !== binding.workspaceId || !this.botCanAccessWorkspace(bot, binding.workspaceId)) {
        throw new ApiError(40301, '该 Bot 未获准访问会话所在工作空间');
      }
      if (session.botId && (session.botId !== bot.id || session.botSessionKind !== binding.kind)) {
        throw new ApiError(40901, '不能更改既有会话的 Bot 绑定或类型');
      }
      if (binding.kind === 'home' && bot.homeSessionId && bot.homeSessionId !== session.id) {
        throw new ApiError(40901, 'Bot 已有主对话');
      }
      this.store.run(`INSERT INTO bot_sessions(bot_id,session_id,kind,workspace_id,profile_revision,created_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(bot_id,session_id) DO UPDATE SET kind=excluded.kind,
        workspace_id=excluded.workspace_id, profile_revision=excluded.profile_revision`,
      binding.botId, binding.sessionId, binding.kind, binding.workspaceId, binding.profileRevision, binding.createdAt);
      // Bot 会话创建即带上 Bot 的默认模型，避免首屏/路由身份在首次发送前回退到引擎默认值。
      if (bot.modelId || bot.providerId) {
        this.store.run('UPDATE sessions SET active_model=?, active_provider=?, active_model_source=? WHERE id=?',
          bot.modelId, bot.providerId, bot.modelSource, binding.sessionId);
      }
      return binding;
    });
  }

  botMemories(botId: string, workspaceId?: string, includeDisabled = false): BotMemory[] {
    this.bot(botId);
    return this.store.all<MemoryRow>(
      `SELECT id, bot_id AS botId, workspace_id AS workspaceId, kind, title, content, verified,
        source_session_id AS sourceSessionId, source_turn_id AS sourceTurnId, source_task_id AS sourceTaskId,
        source_commit AS sourceCommit, enabled, pinned, obsolete, archived_at AS archivedAt,
        last_used_at AS lastUsedAt, created_at AS createdAt, updated_at AS updatedAt
       FROM bot_memories WHERE bot_id=? ${workspaceId ? 'AND workspace_id=?' : ''}
        ${includeDisabled ? '' : 'AND enabled=1 AND archived_at IS NULL'}
       ORDER BY pinned DESC, obsolete ASC, updated_at DESC`,
      ...(workspaceId ? [botId, workspaceId] : [botId]),
    ).map(memoryValue);
  }

  private touchBotMemoryUsage(ids: string[], usedAt: string, threshold: string) {
    if (ids.length === 0) return 0;
    return Number(this.store.run(
      `UPDATE bot_memories SET last_used_at=?
        WHERE id IN (${ids.map(() => '?').join(',')})
          AND (last_used_at IS NULL OR last_used_at < ?)`,
      usedAt, ...ids, threshold,
    ).changes);
  }

  createBotMemory(id: string, botId: string, input: CreateBotMemoryInput): BotMemory {
    const bot = this.bot(botId);
    if (!this.botCanAccessWorkspace(bot, input.workspaceId)) throw new ApiError(40301, 'Bot 记忆不能跨工作空间');
    const timestamp = now();
    this.store.run(`INSERT INTO bot_memories(id,bot_id,workspace_id,kind,title,content,verified,
        source_session_id,source_turn_id,source_task_id,source_commit,enabled,pinned,obsolete,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, botId, input.workspaceId, input.kind, input.title, input.content, input.verified ? 1 : 0,
    input.sourceSessionId ?? null, input.sourceTurnId ?? null, input.sourceTaskId ?? null, input.sourceCommit ?? null,
    input.enabled === false ? 0 : 1, input.pinned ? 1 : 0, input.obsolete ? 1 : 0, timestamp, timestamp);
    return this.botMemories(botId, undefined, true).find(item => item.id === id)!;
  }

  updateBotMemory(id: string, raw: Record<string, unknown>, expectedBotId?: string): BotMemory {
    const input = botMemoryPatchSchema.parse(raw);
    const current = this.store.get<{ botId: string; workspaceId: string }>(
      'SELECT bot_id AS botId, workspace_id AS workspaceId FROM bot_memories WHERE id=?', id);
    if (!current || (expectedBotId && current.botId !== expectedBotId)) {
      throw new ApiError(40401, 'Bot 记忆不存在');
    }
    const bot = this.bot(current.botId);
    if (input.workspaceId !== undefined && !this.botCanAccessWorkspace(bot, input.workspaceId)) {
      throw new ApiError(40301, 'Bot 记忆不能跨工作空间');
    }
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
    if (input.archived !== undefined) add('archived_at', input.archived ? now() : null);
    columns.push('updated_at=?'); values.push(now(), id);
    this.store.run(`UPDATE bot_memories SET ${columns.join(', ')} WHERE id=?`, ...values);
    return this.botMemories(current.botId, undefined, true).find(item => item.id === id)!;
  }

  deleteBotMemory(id: string, expectedBotId?: string): { id: string } {
    const current = this.store.get<{ botId: string }>(
      'SELECT bot_id AS botId FROM bot_memories WHERE id=?', id);
    if (!current || (expectedBotId && current.botId !== expectedBotId)) {
      throw new ApiError(40401, 'Bot 记忆不存在');
    }
    this.store.run('DELETE FROM bot_memories WHERE id=?', id);
    return { id };
  }

  schedules(botId: string): BotSchedule[] {
    this.bot(botId);
    return this.store.all<ScheduleRow>(
      `SELECT id, bot_id AS botId, job_kind AS jobKind, enabled, prompt, template,
        target_ref AS targetRef, fetch_before_run AS fetchBeforeRun,
        COALESCE(workspace_id,(SELECT workspace_id FROM bot_profiles WHERE id=bot_id)) AS workspaceId,
        delivery_mode AS deliveryMode, origin_session_id AS originSessionId, notify_policy AS notifyPolicy,
        timezone, catch_up_policy AS catchUpPolicy,
        normalized_rule_json AS normalizedRuleJson, next_due_at AS nextDueAt,
        last_successful_cursor AS lastSuccessfulCursor, cursor_generation AS cursorGeneration,
        revision, created_at AS createdAt, updated_at AS updatedAt
       FROM bot_schedules WHERE bot_id=? ORDER BY created_at DESC`, botId,
    ).map(scheduleValue);
  }

  schedule(id: string): BotSchedule {
    const row = this.store.get<ScheduleRow>(
      `SELECT id, bot_id AS botId, job_kind AS jobKind, enabled, prompt, template,
        target_ref AS targetRef, fetch_before_run AS fetchBeforeRun,
        COALESCE(workspace_id,(SELECT workspace_id FROM bot_profiles WHERE id=bot_id)) AS workspaceId,
        delivery_mode AS deliveryMode, origin_session_id AS originSessionId, notify_policy AS notifyPolicy,
        timezone, catch_up_policy AS catchUpPolicy,
        normalized_rule_json AS normalizedRuleJson, next_due_at AS nextDueAt,
        last_successful_cursor AS lastSuccessfulCursor, cursor_generation AS cursorGeneration,
        revision, created_at AS createdAt, updated_at AS updatedAt
       FROM bot_schedules WHERE id=?`, id,
    );
    if (!row) throw new ApiError(40401, '定时计划不存在');
    return scheduleValue(row);
  }

  createSchedule(id: string, botId: string, input: BotScheduleInput): BotSchedule {
    assertTimezone(input.timezone);
    const bot = this.bot(botId);
    const workspaceId = input.workspaceId ?? bot.workspaceId;
    if (!this.botCanAccessWorkspace(bot, workspaceId)) {
      throw new ApiError(40301, '该 Bot 未获准在所选工作空间执行定时任务');
    }
    this.store.workspace(workspaceId);
    if (input.originSessionId) {
      const session = this.store.session(input.originSessionId);
      const binding = this.botSessionContext(session.id);
      if (session.workspaceId !== workspaceId || binding?.botId !== botId) {
        throw new ApiError(40301, '计划只能投递到该 Bot 在同一工作空间的原对话');
      }
    }
    const timestamp = now();
    const rule = input.rule;
    const nextDueAt = input.enabled ? nextScheduleDue(rule, input.timezone, new Date()) : null;
    if (input.enabled && !nextDueAt) {
      throw new ApiError(40001, '一次性计划的执行时间已经过去，请指定未来时间');
    }
    this.store.run(`INSERT INTO bot_schedules(id,bot_id,job_kind,enabled,prompt,template,target_ref,
        fetch_before_run,workspace_id,delivery_mode,origin_session_id,notify_policy,
        timezone,catch_up_policy,normalized_rule_json,next_due_at,revision,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, botId, input.jobKind ?? 'general', input.enabled ? 1 : 0, input.prompt, input.template ?? '',
    input.targetRef ?? '', input.fetchBeforeRun ? 1 : 0, workspaceId,
    input.deliveryMode ?? 'run_record', input.originSessionId ?? null, input.notifyPolicy ?? 'always',
    input.timezone, input.catchUpPolicy ?? 'latest',
    JSON.stringify(rule), nextDueAt, 1, timestamp, timestamp);
    return this.schedule(id);
  }

  updateSchedule(id: string, raw: Record<string, unknown>, expectedBotId?: string, nowDate = new Date()): BotSchedule {
    const input = botSchedulePatchSchema.parse(raw);
    const current = this.schedule(id);
    if (expectedBotId && current.botId !== expectedBotId) {
      throw new ApiError(40401, '定时计划不存在');
    }
    const rule = input.rule ?? current.normalizedRule;
    const timezone = input.timezone ?? current.timezone;
    assertTimezone(timezone);
    const enabled = input.enabled ?? current.enabled;
    const jobKind = input.jobKind ?? current.jobKind;
    const targetRef = input.targetRef ?? current.targetRef;
    const bot = this.bot(current.botId);
    const workspaceId = input.workspaceId ?? current.workspaceId;
    const deliveryMode = input.deliveryMode ?? current.deliveryMode;
    const originSessionId = input.originSessionId === undefined ? current.originSessionId : input.originSessionId;
    if (!this.botCanAccessWorkspace(bot, workspaceId)) {
      throw new ApiError(40301, '该 Bot 未获准在所选工作空间执行定时任务');
    }
    this.store.workspace(workspaceId);
    if (deliveryMode === 'origin_chat') {
      if (!originSessionId) throw new ApiError(40001, '投递到原对话时必须指定该 Bot 的会话');
      const session = this.store.session(originSessionId);
      if (session.workspaceId !== workspaceId || this.botSessionContext(session.id)?.botId !== bot.id) {
        throw new ApiError(40301, '计划只能投递到该 Bot 在同一工作空间的原对话');
      }
    }
    if (enabled && jobKind === 'incremental_review' && !targetRef) {
      throw new ApiError(40001, '增量审查必须指定目标分支');
    }
    const nextDueAt = resolveUpdatedScheduleNextDue(current, { enabled, timezone, rule }, nowDate);
    if (enabled && !nextDueAt) {
      throw new ApiError(40001, '一次性计划的执行时间已经过去，请先修改为未来时间');
    }
    const columns: string[] = [];
    const values: SQLInputValue[] = [];
    const add = (column: string, value: SQLInputValue) => { columns.push(column + '=?'); values.push(value); };
    if (input.enabled !== undefined) add('enabled', enabled ? 1 : 0);
    if (input.prompt !== undefined) add('prompt', input.prompt);
    if (input.template !== undefined) add('template', input.template);
    if (input.targetRef !== undefined) add('target_ref', targetRef);
    if (input.fetchBeforeRun !== undefined) add('fetch_before_run', input.fetchBeforeRun ? 1 : 0);
    if (input.workspaceId !== undefined) add('workspace_id', workspaceId);
    if (input.deliveryMode !== undefined) add('delivery_mode', deliveryMode);
    if (input.originSessionId !== undefined) add('origin_session_id', originSessionId);
    if (input.notifyPolicy !== undefined) add('notify_policy', input.notifyPolicy);
    if (input.timezone !== undefined) add('timezone', timezone);
    if (input.catchUpPolicy !== undefined) add('catch_up_policy', input.catchUpPolicy);
    if (input.jobKind !== undefined) add('job_kind', jobKind);
    if (input.rule !== undefined) add('normalized_rule_json', JSON.stringify(rule));
    if (input.resetCursor === true) {
      add('last_successful_cursor', null);
      columns.push('cursor_generation=cursor_generation+1');
    }
    add('next_due_at', nextDueAt);
    columns.push('revision=revision+1', 'updated_at=?');
    values.push(now(), id);
    this.store.run(`UPDATE bot_schedules SET ${columns.join(', ')} WHERE id=?`, ...values);
    return this.schedule(id);
  }

  deleteSchedule(id: string, expectedBotId?: string): { id: string } {
    const current = this.schedule(id);
    if (expectedBotId && current.botId !== expectedBotId) throw new ApiError(40401, '定时计划不存在');
    if (this.activeRunForSchedule(id)) {
      throw new ApiError(40901, '该定时计划仍有活跃执行，请等待完成或停止后再删除');
    }
    this.store.run('DELETE FROM bot_schedules WHERE id=?', id);
    return { id };
  }

  tasks(filters: { workspaceId?: string; status?: string; query?: string; limit?: number; before?: string } = {}): {
    items: ProjectTask[]; total: number; nextBefore?: string;
  } {
    const filterWhere = ['t.archived_at IS NULL'];
    const filterValues: SQLInputValue[] = [];
    if (filters.workspaceId) { filterWhere.push('t.workspace_id=?'); filterValues.push(filters.workspaceId); }
    if (filters.status) { filterWhere.push('t.status=?'); filterValues.push(filters.status); }
    if (filters.query?.trim()) {
      filterWhere.push('(t.title LIKE ? ESCAPE \'\\\' OR t.description LIKE ? ESCAPE \'\\\')');
      const escaped = filters.query.trim().replace(/[\\%_]/gu, '\\$&');
      filterValues.push(`%${escaped}%`, `%${escaped}%`);
    }
    const pageWhere = [...filterWhere];
    const pageValues = [...filterValues];
    if (filters.before) {
      let cursor: { timestamp: string; id: string } | null;
      try {
        cursor = decodeProjectControlCursor(filters.before);
      } catch {
        throw new ApiError(40001, '无效的分页游标');
      }
      if (cursor) {
        pageWhere.push('(t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))');
        pageValues.push(cursor.timestamp, cursor.timestamp, cursor.id);
      }
    }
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
       WHERE ${pageWhere.join(' AND ')} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`,
      ...pageValues, limit + 1,
    );
    const items = rows.slice(0, limit).map(taskValue);
    const total = this.store.get<{ total: number }>(
      `SELECT count(*) AS total FROM project_tasks t WHERE ${filterWhere.join(' AND ')}`,
      ...filterValues,
    )?.total ?? 0;
    const last = items.at(-1);
    return {
      items,
      total,
      ...(rows.length > limit && last ? { nextBefore: encodeProjectControlCursor(last.updatedAt, last.id) } : {}),
    };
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
      const existingBinding = this.botSessionContext(input.linkedSessionId);
      if (input.assigneeKind === 'bot' && existingBinding && existingBinding.botId !== input.assigneeId) {
        throw new ApiError(40301, '关联会话已属于其他 Bot，禁止跨 Bot 关联');
      }
      if (input.assigneeKind === 'agent' && existingBinding) {
        throw new ApiError(40301, '普通 Agent 任务不能关联 Bot 专属会话');
      }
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
    if (current.status === 'done' && input.acceptanceCriteria !== undefined) {
      throw new ApiError(40901, '已完成任务的验收清单已锁定，不能修改；请新建关联任务跟进新增要求');
    }
    const columns: string[] = [];
    const values: SQLInputValue[] = [];
    const add = (column: string, value: SQLInputValue) => { columns.push(column + '=?'); values.push(value); };
    if (input.title !== undefined) add('title', input.title);
    if (input.description !== undefined) add('description', input.description);
    if (input.priority !== undefined) add('priority', input.priority);
    if (input.dueAt !== undefined) add('due_at', input.dueAt);
    const rewrittenHistoryNotes: string[] = [];
    if (input.acceptanceCriteria !== undefined) {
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
      const result = this.store.run(`UPDATE project_tasks SET ${columns.join(', ')} WHERE id=? AND revision=?`, ...values);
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
      if (current.activeRunId || current.status === 'stopping_for_reassign') {
        throw new ApiError(40901, '仍有活跃执行的任务卡不能归档，请先等待或取消执行');
      }
      const result = this.store.run(`UPDATE project_tasks SET archived_at=?, revision=revision+1, updated_at=?
        WHERE id=? AND revision=? AND active_run_id IS NULL AND status <> 'stopping_for_reassign'`,
      timestamp, timestamp, id, expectedRevision);
      if (Number(result.changes) !== 1) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
      this.event(id, 'comment', '任务卡已归档');
    });
    return this.taskDetail(id);
  }

  runs(filters: { botId?: string; taskId?: string; scheduleId?: string; sessionId?: string; status?: string; workspaceId?: string;
    limit?: number; before?: string } = {}): { items: ExecutionRun[]; nextBefore?: string } {
    const where: string[] = [];
    const values: SQLInputValue[] = [];
    if (filters.botId) { where.push('bot_id=?'); values.push(filters.botId); }
    if (filters.taskId) { where.push('task_id=?'); values.push(filters.taskId); }
    if (filters.scheduleId) { where.push('schedule_id=?'); values.push(filters.scheduleId); }
    if (filters.sessionId) { where.push('session_id=?'); values.push(filters.sessionId); }
    if (filters.status) { where.push('status=?'); values.push(filters.status); }
    if (filters.workspaceId) { where.push('workspace_id=?'); values.push(filters.workspaceId); }
    if (filters.before) {
      let cursor: { timestamp: string; id: string } | null;
      try {
        cursor = decodeProjectControlCursor(filters.before);
      } catch {
        throw new ApiError(40001, '无效的分页游标');
      }
      if (cursor) {
        where.push('(created_at < ? OR (created_at = ? AND id < ?))');
        values.push(cursor.timestamp, cursor.timestamp, cursor.id);
      }
    }
    const limit = Math.max(1, Math.min(200, filters.limit ?? 50));
    const rows = this.store.all<RunRow>(
      `SELECT id, task_id AS taskId, bot_id AS botId, schedule_id AS scheduleId, scheduled_for AS scheduledFor,
        trigger, job_kind AS jobKind, idempotency_key AS idempotencyKey, assignment_revision AS assignmentRevision,
        config_snapshot_json AS configSnapshotJson, workspace_id AS workspaceId, session_id AS sessionId,
        turn_id AS turnId, queue_item_id AS queueItemId, stop_requested_at AS stopRequestedAt, workflow_run_id AS workflowRunId, dag_run_id AS dagRunId, worktree_id AS worktreeId,
        worktree_path AS worktreePath, worktree_ephemeral AS worktreeEphemeral, base_sha AS baseSha, target_sha AS targetSha,
        updates_schedule_cursor AS updatesScheduleCursor, schedule_target_ref AS scheduleTargetRef,
        schedule_cursor_generation AS scheduleCursorGeneration,
        status, reason, evidence_refs_json AS evidenceRefsJson,
        notify_state AS notifyState, started_at AS startedAt, ended_at AS endedAt, created_at AS createdAt, updated_at AS updatedAt
       FROM execution_runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY created_at DESC, id DESC LIMIT ?`, ...values, limit + 1,
    );
    const items = rows.slice(0, limit).map(runValue);
    const last = items.at(-1);
    return {
      items,
      ...(rows.length > limit && last ? { nextBefore: encodeProjectControlCursor(last.createdAt, last.id) } : {}),
    };
  }

  run(id: string): ExecutionRun {
    const row = this.store.get<RunRow>(
      `SELECT id, task_id AS taskId, bot_id AS botId, schedule_id AS scheduleId, scheduled_for AS scheduledFor,
        trigger, job_kind AS jobKind, idempotency_key AS idempotencyKey, assignment_revision AS assignmentRevision,
        config_snapshot_json AS configSnapshotJson, workspace_id AS workspaceId, session_id AS sessionId,
        turn_id AS turnId, queue_item_id AS queueItemId, stop_requested_at AS stopRequestedAt, workflow_run_id AS workflowRunId, dag_run_id AS dagRunId, worktree_id AS worktreeId,
        worktree_path AS worktreePath, worktree_ephemeral AS worktreeEphemeral, base_sha AS baseSha, target_sha AS targetSha,
        updates_schedule_cursor AS updatesScheduleCursor, schedule_target_ref AS scheduleTargetRef,
        schedule_cursor_generation AS scheduleCursorGeneration,
        status, reason, evidence_refs_json AS evidenceRefsJson,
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

  runByQueueItemId(queueItemId: string): ExecutionRun | undefined {
    const id = this.store.get<{ id: string }>('SELECT id FROM execution_runs WHERE queue_item_id=? LIMIT 1', queueItemId);
    return id ? this.run(id.id) : undefined;
  }

  activeRunForSchedule(scheduleId: string): ExecutionRun | undefined {
    const row = this.store.get<{ id: string }>(
      `SELECT id FROM execution_runs WHERE schedule_id=?
       AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')
       ORDER BY created_at DESC LIMIT 1`, scheduleId,
    );
    return row ? this.run(row.id) : undefined;
  }

  bindRunTurn(runId: string, turnId: string, sessionId: string, queueItemId?: string | null): ExecutionRun | undefined {
    const timestamp = now();
    const result = this.store.run(`UPDATE execution_runs SET turn_id=?, queue_item_id=coalesce(?, queue_item_id),
      status=CASE WHEN status IN ('pending','queued') THEN 'running' ELSE status END,
      started_at=coalesce(started_at, ?), updated_at=?
      WHERE id=? AND session_id=? AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')`,
    turnId, queueItemId ?? null, timestamp, timestamp, runId, sessionId);
    if (!Number(result.changes)) return undefined;
    const run = this.run(runId);
    if (run.taskId && run.trigger !== 'scheduled' && run.status === 'running') {
      this.store.run(`UPDATE project_tasks SET status='in_progress', revision=revision+1, updated_at=?
        WHERE id=? AND active_run_id=? AND status='queued'`, timestamp, run.taskId, run.id);
    }
    return run;
  }

  activeRunsForSession(sessionId: string): ExecutionRun[] {
    return this.runs({ limit: 200 }).items.filter(run => run.sessionId === sessionId &&
      ['pending', 'queued', 'running', 'waiting_approval', 'stopping_for_reassign'].includes(run.status));
  }

  dueSchedules(at: string): Array<BotSchedule & { botEnabled: boolean; botRevision: number; permissionCap: 'read_only' | 'standard' }> {
    return this.store.all<ScheduleRow & { botEnabled: number; botRevision: number; permissionCap: 'read_only' | 'standard' }>(
      `SELECT s.id, s.bot_id AS botId, s.job_kind AS jobKind, s.enabled, s.prompt, s.template,
        s.target_ref AS targetRef, s.fetch_before_run AS fetchBeforeRun,
        COALESCE(s.workspace_id,b.workspace_id) AS workspaceId,
        s.delivery_mode AS deliveryMode, s.origin_session_id AS originSessionId, s.notify_policy AS notifyPolicy,
        s.timezone, s.catch_up_policy AS catchUpPolicy,
        s.normalized_rule_json AS normalizedRuleJson, s.next_due_at AS nextDueAt,
        s.last_successful_cursor AS lastSuccessfulCursor, s.cursor_generation AS cursorGeneration,
        s.revision, s.created_at AS createdAt, s.updated_at AS updatedAt,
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
        turn_id AS turnId, queue_item_id AS queueItemId, stop_requested_at AS stopRequestedAt, workflow_run_id AS workflowRunId, dag_run_id AS dagRunId, worktree_id AS worktreeId,
        worktree_path AS worktreePath, worktree_ephemeral AS worktreeEphemeral, base_sha AS baseSha, target_sha AS targetSha,
        updates_schedule_cursor AS updatesScheduleCursor, schedule_target_ref AS scheduleTargetRef,
        schedule_cursor_generation AS scheduleCursorGeneration,
        status, reason, evidence_refs_json AS evidenceRefsJson,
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
      try {
        this.store.run(`INSERT INTO execution_runs(id,task_id,bot_id,schedule_id,scheduled_for,trigger,job_kind,
            idempotency_key,assignment_revision,config_snapshot_json,workspace_id,session_id,worktree_id,worktree_path,
            worktree_ephemeral,base_sha,target_sha,updates_schedule_cursor,schedule_target_ref,schedule_cursor_generation,
            status,reason,evidence_refs_json,notify_state,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        run.id, run.taskId, run.botId, run.scheduleId, run.scheduledFor, run.trigger, run.jobKind,
        run.idempotencyKey, run.assignmentRevision, JSON.stringify(run.configSnapshot), run.workspaceId, run.sessionId,
        run.worktreeId, run.worktreePath, run.worktreeEphemeral ? 1 : 0, run.baseSha, run.targetSha,
        run.updatesScheduleCursor ? 1 : 0, run.scheduleTargetRef ?? null, run.scheduleCursorGeneration ?? 0,
        run.status, run.reason, JSON.stringify(run.evidenceRefs), run.notifyState, timestamp, timestamp);
      } catch (error) {
        if (String(error).includes('UNIQUE')) {
          throw new ApiError(40901, run.scheduleId ? '同一计划已有活跃执行或该计划时间点已登记' : '存在冲突的活跃执行记录');
        }
        throw error;
      }
      if (run.taskId && op.taskActiveRunId !== undefined) {
        const status = op.taskStatus ?? 'queued';
        const setParts = ['active_run_id=?', 'status=?', 'revision=revision+1', 'updated_at=?'];
        const setValues: SQLInputValue[] = [op.taskActiveRunId, status, timestamp];
        if (op.assigneeKind !== undefined) { setParts.push('assignee_kind=?'); setValues.push(op.assigneeKind); }
        if (op.assigneeId !== undefined) { setParts.push('assignee_id=?'); setValues.push(op.assigneeId); }
        if (op.linkedSessionId !== undefined) { setParts.push('linked_session_id=?'); setValues.push(op.linkedSessionId); }
        const result = op.expectedTaskRevision === undefined
          ? this.store.run(`UPDATE project_tasks SET ${setParts.join(', ')} WHERE id=?`, ...setValues, run.taskId)
          : this.store.run(`UPDATE project_tasks SET ${setParts.join(', ')}
              WHERE id=? AND revision=? AND active_run_id IS NULL`, ...setValues, run.taskId, op.expectedTaskRevision);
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
      if (op.advanceSchedule) {
        // 与 Run/Outbox 同事务推进计划：修订号已变化则整笔回滚，绝不残留未对应的执行记录。
        const advanced = this.store.run(`UPDATE bot_schedules SET last_successful_cursor=?, next_due_at=?,
          revision=revision+1, updated_at=? WHERE id=? AND revision=? AND enabled=1`,
        op.advanceSchedule.cursor, op.advanceSchedule.nextDueAt, timestamp,
        op.advanceSchedule.scheduleId, op.advanceSchedule.expectedRevision);
        if (Number(advanced.changes) !== 1) throw new ApiError(40901, '定时计划已变化，本次触发已回滚');
      }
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

  abortReassign(taskId: string, revision: number, previousStatus: ProjectTaskStatus, reason: string,
    previousRunId?: string): ProjectTask {
    const timestamp = now();
    this.store.transaction(() => {
      const task = this.task(taskId);
      const targetRunId = previousRunId ?? task.activeRunId;
      const result = this.store.run(`UPDATE project_tasks SET status=?, revision=revision+1, updated_at=?
        WHERE id=? AND revision=? AND status='stopping_for_reassign'`, previousStatus, timestamp, taskId, revision);
      if (!Number(result.changes)) throw new ApiError(40901, '任务卡转派状态已变化');
      if (targetRunId) {
        const restoredRunStatus: ExecutionRunStatus = previousStatus === 'waiting_approval' ? 'waiting_approval'
          : previousStatus === 'queued' ? 'queued' : 'running';
        this.store.run(`UPDATE execution_runs SET status=?, updated_at=?
          WHERE id=? AND task_id=? AND status='stopping_for_reassign'`,
        restoredRunStatus, timestamp, targetRunId, taskId);
      }
      this.event(taskId, 'failed', `转派已中止：${reason}`, { reason, runId: targetRunId ?? undefined });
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
      const previousRun = this.store.get<{ status: ExecutionRunStatus }>(
        'SELECT status FROM execution_runs WHERE id=? AND task_id=?', op.previousRunId, op.taskId,
      );
      if (!previousRun) throw new ApiError(40901, '原执行记录不存在，不能启动新执行');
      const terminalStates: readonly ExecutionRunStatus[] = ['succeeded', 'failed', 'cancelled', 'skipped', 'interrupted', 'needs_review'];
      if (!terminalStates.includes(previousRun.status)) {
        const stopped = this.store.run(`UPDATE execution_runs SET status='cancelled', reason=?, ended_at=?, updated_at=?
          WHERE id=? AND task_id=? AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')`,
        '因转派已停止原执行', timestamp, timestamp, op.previousRunId, op.taskId);
        if (!Number(stopped.changes)) throw new ApiError(40901, '原执行未能确认退出，不能启动新执行');
      }
      this.store.run(`INSERT INTO execution_runs(id,task_id,bot_id,schedule_id,scheduled_for,trigger,job_kind,
          idempotency_key,assignment_revision,config_snapshot_json,workspace_id,session_id,worktree_id,worktree_path,
          worktree_ephemeral,base_sha,target_sha,updates_schedule_cursor,status,reason,evidence_refs_json,notify_state,
          created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,'[]','pending',?,?)`,
      op.run.id, op.run.taskId, op.run.botId, op.run.scheduleId, op.run.scheduledFor, op.run.trigger, op.run.jobKind,
      op.run.idempotencyKey, op.run.assignmentRevision, JSON.stringify(op.run.configSnapshot), op.run.workspaceId,
      op.run.sessionId, op.run.worktreeId, op.run.worktreePath, op.run.worktreeEphemeral ? 1 : 0, op.run.baseSha,
      op.run.targetSha, op.run.updatesScheduleCursor ? 1 : 0, op.run.reason, timestamp, timestamp);
      const setParts = ['active_run_id=?', "status='queued'", 'revision=revision+1', 'updated_at=?'];
      const setValues: SQLInputValue[] = [op.run.id, timestamp];
      if (op.assigneeKind !== undefined) { setParts.push('assignee_kind=?'); setValues.push(op.assigneeKind); }
      if (op.assigneeId !== undefined) { setParts.push('assignee_id=?'); setValues.push(op.assigneeId); }
      if (op.linkedSessionId !== undefined) { setParts.push('linked_session_id=?'); setValues.push(op.linkedSessionId); }
      this.store.run(`UPDATE project_tasks SET ${setParts.join(', ')}
        WHERE id=? AND revision=? AND status='stopping_for_reassign'`, ...setValues, op.taskId, op.revision);
      this.store.run(`INSERT INTO execution_outbox(id,run_id,request_id,payload_json,state,attempts,receipt_json,created_at,updated_at)
        VALUES(?,?,?,?,'pending',0,'{}',?,?)`, randomUUID(), op.run.id, op.outboxRequestId,
      JSON.stringify(op.payload), timestamp, timestamp);
      this.event(op.taskId, 'reassigned', '原执行已退出，新执行已排队', { previousRunId: op.previousRunId, runId: op.run.id });
    });
    return this.taskDetail(op.taskId);
  }

  outbox(id: string): ExecutionOutboxItem {
    const row = this.store.get<OutboxRow>(
      `SELECT id, run_id AS runId, request_id AS requestId, delivery_kind AS kind,
        payload_json AS payloadJson, state, attempts, last_error AS lastError,
        next_attempt_at AS nextAttemptAt, receipt_json AS receiptJson,
        created_at AS createdAt, updated_at AS updatedAt
       FROM execution_outbox WHERE id=?`, id,
    );
    if (!row) throw new ApiError(40401, '投递记录不存在');
    return outboxValue(row);
  }

  outboxByRequest(requestId: string): ExecutionOutboxItem | undefined {
    const row = this.store.get<OutboxRow>(
      `SELECT id, run_id AS runId, request_id AS requestId, delivery_kind AS kind,
        payload_json AS payloadJson, state, attempts, last_error AS lastError,
        next_attempt_at AS nextAttemptAt, receipt_json AS receiptJson,
        created_at AS createdAt, updated_at AS updatedAt
       FROM execution_outbox WHERE request_id=?`, requestId,
    );
    return row ? outboxValue(row) : undefined;
  }

  pendingOutbox(limit = 50, after?: { createdAt: string; id: string }): ExecutionOutboxItem[] {
    const cursor = after ? ' AND (created_at > ? OR (created_at = ? AND id > ?))' : '';
    const values: SQLInputValue[] = after
      ? [after.createdAt, after.createdAt, after.id, limit]
      : [limit];
    return this.store.all<OutboxRow>(
      `SELECT id, run_id AS runId, request_id AS requestId, delivery_kind AS kind,
        payload_json AS payloadJson, state, attempts, last_error AS lastError,
        next_attempt_at AS nextAttemptAt, receipt_json AS receiptJson,
        created_at AS createdAt, updated_at AS updatedAt
       FROM execution_outbox WHERE delivery_kind='execution' AND state IN ('pending','dispatching')${cursor}
       ORDER BY created_at, id LIMIT ?`, ...values,
    ).map(outboxValue);
  }

  pendingOutboxByRun(runId: string): ExecutionOutboxItem | undefined {
    const row = this.store.get<OutboxRow>(
      `SELECT id, run_id AS runId, request_id AS requestId, delivery_kind AS kind,
        payload_json AS payloadJson, state, attempts, last_error AS lastError,
        next_attempt_at AS nextAttemptAt, receipt_json AS receiptJson,
        created_at AS createdAt, updated_at AS updatedAt
       FROM execution_outbox WHERE run_id=? AND delivery_kind='execution'
         AND state IN ('pending','dispatching')
       ORDER BY created_at, id LIMIT 1`, runId,
    );
    return row ? outboxValue(row) : undefined;
  }

  pendingScheduleNotifications(limit = 50, nowAt = now()): ExecutionOutboxItem[] {
    return this.store.all<OutboxRow>(
      `SELECT id, run_id AS runId, request_id AS requestId, delivery_kind AS kind,
        payload_json AS payloadJson, state, attempts, last_error AS lastError,
        next_attempt_at AS nextAttemptAt, receipt_json AS receiptJson,
        created_at AS createdAt, updated_at AS updatedAt
       FROM execution_outbox
       WHERE delivery_kind='schedule_notification' AND state='pending'
         AND (next_attempt_at IS NULL OR next_attempt_at<=?)
       ORDER BY created_at, id LIMIT ?`,
      nowAt, limit,
    ).map(outboxValue);
  }

  nextScheduleNotificationAt(): string | null {
    return this.store.get<{ nextAt: string | null }>(
      `SELECT min(coalesce(next_attempt_at, created_at)) AS nextAt FROM execution_outbox
       WHERE delivery_kind='schedule_notification' AND state='pending'`,
    )?.nextAt ?? null;
  }

  claimScheduleNotification(id: string): ExecutionOutboxItem {
    const timestamp = now();
    const result = this.store.run(
      `UPDATE execution_outbox SET state='dispatching', attempts=attempts+1,
        next_attempt_at=NULL, updated_at=?
       WHERE id=? AND delivery_kind='schedule_notification' AND state='pending'`,
      timestamp, id,
    );
    if (Number(result.changes) !== 1) throw new ApiError(40901, '通知投递记录已被领取');
    return this.outbox(id);
  }

  retryScheduleNotification(id: string, error: string, nextAttemptAt: string): ExecutionOutboxItem {
    this.store.run(
      `UPDATE execution_outbox SET state='pending', last_error=?, next_attempt_at=?, updated_at=?
       WHERE id=? AND delivery_kind='schedule_notification' AND state='dispatching'`,
      error, nextAttemptAt, now(), id,
    );
    return this.outbox(id);
  }

  completeScheduleNotification(id: string, runId: string): ExecutionOutboxItem {
    const timestamp = now();
    this.store.transaction(() => {
      this.store.run(
        `UPDATE execution_outbox SET state='dispatched', last_error=NULL, next_attempt_at=NULL, updated_at=?
         WHERE id=? AND delivery_kind='schedule_notification' AND state IN ('pending','dispatching')`,
        timestamp, id,
      );
      this.store.run(
        `UPDATE execution_runs SET notify_state='notified', updated_at=?
         WHERE id=? AND notify_state='pending'`,
        timestamp, runId,
      );
    });
    return this.outbox(id);
  }

  /** 目标失效或快照损坏时结束投递，保留失败原因，避免待通知记录被永久重试。 */
  failScheduleNotification(id: string, runId: string, error: string): ExecutionOutboxItem {
    const timestamp = now();
    this.store.transaction(() => {
      this.store.run(
        `UPDATE execution_outbox SET state='failed', last_error=?, next_attempt_at=NULL, updated_at=?
         WHERE id=? AND delivery_kind='schedule_notification' AND state IN ('pending','dispatching')`,
        error, timestamp, id,
      );
      this.store.run(
        `UPDATE execution_runs SET notify_state='failed', updated_at=?
         WHERE id=? AND notify_state='pending'`,
        timestamp, runId,
      );
    });
    return this.outbox(id);
  }

  /** 领取待投递记录；如绑定 Bot，在同一事务内预留并发额度（含尚未真正启动的 pending/queued Run）。 */
  claimOutbox(id: string, botId?: string, maxConcurrency?: number): ExecutionOutboxItem {
    const timestamp = now();
    return this.store.transaction(() => {
      if (botId && maxConcurrency !== undefined) {
        const row = this.store.get<{ runId: string }>(
          `SELECT run_id AS runId FROM execution_outbox
           WHERE id=? AND delivery_kind='execution' AND state='pending'`, id);
        if (!row) throw new ApiError(40901, '投递记录已被领取');
        // 只统计已经预留（Outbox 已领取/投递中）或已经启动的执行；
        // 尚未领取的 pending Run 必须保持为等待者，否则多个等待者会互相计入额度导致永久卡死。
        const occupied = this.store.get<{ count: number }>(
          `SELECT count(*) AS count FROM execution_runs r WHERE r.bot_id=? AND r.id<>?
            AND r.status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')
            AND (r.status<>'pending' OR EXISTS (
              SELECT 1 FROM execution_outbox o WHERE o.run_id=r.id AND o.state='dispatching'
            ))`,
          botId, row.runId,
        )?.count ?? 0;
        if (occupied >= maxConcurrency) throw new ApiError(42901, 'Bot 并发额度已满，等待空闲额度');
      }
      const result = this.store.run(`UPDATE execution_outbox SET state='dispatching', attempts=attempts+1, updated_at=?
        WHERE id=? AND delivery_kind='execution' AND state='pending'`, timestamp, id);
      if (Number(result.changes) !== 1) throw new ApiError(40901, '投递记录已被领取');
      return this.outbox(id);
    });
  }

  occupiedRunCountForBot(botId: string): number {
    return this.store.get<{ count: number }>(
      `SELECT count(*) AS count FROM execution_runs WHERE bot_id=?
        AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')`, botId,
    )?.count ?? 0;
  }

  finishOutbox(op: Extract<ProjectControlWriteOp, { type: 'finishOutbox' }>): ExecutionOutboxItem {
    const timestamp = now();
    this.store.transaction(() => {
      this.store.run(`UPDATE execution_outbox SET state=?, last_error=?, receipt_json=?, updated_at=? WHERE id=?`,
        op.state, op.error ?? null, JSON.stringify(op.receipt ?? {}), timestamp, op.id);
      const item = this.outbox(op.id);
      const current = this.run(item.runId);
      if (op.state === 'failed') {
        // 失败状态与任务卡活跃指针清理必须在同一事务内原子完成。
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
          this.finishRun({
            type: 'finishRun',
            runId: item.runId,
            status: 'needs_review',
            reason: op.error ?? '派发状态无法确认，已停止自动重试',
            eventMessage: op.eventMessage ?? '执行投递状态无法确认，已停止自动重试，请人工核对',
          });
        }
        return;
      }
      if (op.run) {
        // 第一步：仅补齐缺失的元数据字段，不修改终态、ended_at，也不覆写已有 turn_id / queue_item_id。
        const metaColumns: string[] = [];
        const metaValues: SQLInputValue[] = [];
        const addMeta = (column: string, value: SQLInputValue) => {
          metaColumns.push(column);
          metaValues.push(value);
        };
        if (op.run.sessionId) addMeta('session_id=coalesce(session_id, ?)', op.run.sessionId);
        if (op.run.turnId) addMeta('turn_id=coalesce(turn_id, ?)', op.run.turnId);
        if (op.run.queueItemId) addMeta('queue_item_id=coalesce(queue_item_id, ?)', op.run.queueItemId);
        if (op.run.worktreeId !== undefined) addMeta('worktree_id=?', op.run.worktreeId);
        if (op.run.worktreePath !== undefined) addMeta('worktree_path=?', op.run.worktreePath);
        if (op.run.baseSha !== undefined) addMeta('base_sha=?', op.run.baseSha);
        if (op.run.targetSha !== undefined) addMeta('target_sha=?', op.run.targetSha);
        if (metaColumns.length) {
          metaColumns.push('updated_at=?');
          metaValues.push(timestamp);
          this.store.run(`UPDATE execution_runs SET ${metaColumns.join(', ')} WHERE id=?`, ...metaValues, item.runId);
        }
        // 第二步：仅在非终态时按单调条件推进状态，终态绝不能被迟到投递回执回退或覆盖。
        if (!TERMINAL_RUN_STATUSES.has(current.status)) {
          if (op.run.status === 'queued') {
            this.store.run(`UPDATE execution_runs
              SET status='queued', reason=coalesce(?, reason), updated_at=?
              WHERE id=? AND status='pending'`,
            op.run.reason ?? null, timestamp, item.runId);
          } else if (op.run.status === 'running') {
            const promoted = this.store.run(`UPDATE execution_runs
              SET status='running', started_at=coalesce(started_at, ?), updated_at=?
              WHERE id=? AND status IN ('pending','queued')`,
            timestamp, timestamp, item.runId);
            if (Number(promoted.changes) === 1 && current.taskId && current.trigger !== 'scheduled') {
              this.store.run(`UPDATE project_tasks SET status='in_progress', revision=revision+1, updated_at=?
                WHERE id=? AND active_run_id=? AND status='queued'`,
              timestamp, current.taskId, item.runId);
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
        "SELECT id, run_id AS runId FROM execution_outbox WHERE delivery_kind='execution' AND state='dispatching'",
      );
      for (const row of rows) {
        this.finishOutbox({ type: 'finishOutbox', id: row.id, state: 'ambiguous',
          error: '进程在投递回执前退出，无法确认是否已启动；已转人工核对，未自动重放' });
      }
      return rows.length;
    });
  }

  /** 软件重启后对齐持久化轮次、队列与执行状态，释放挂起的活跃指针。 */
  reconcileAfterRestart(): {
    ambiguousOutbox: number;
    reconciledRuns: number;
    cleanupWorktrees: Array<{ runId: string; workspaceId: string; worktreePath: string }>;
  } {
    const timestamp = now();
    const cleanupWorktrees: Array<{ runId: string; workspaceId: string; worktreePath: string }> = [];
    const seenWorktrees = new Set<string>();
    const collectWorktree = (run: ExecutionRun) => {
      if (run.worktreeEphemeral && run.worktreePath && !seenWorktrees.has(run.id)) {
        seenWorktrees.add(run.id);
        cleanupWorktrees.push({ runId: run.id, workspaceId: run.workspaceId, worktreePath: run.worktreePath });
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
        "SELECT run_id AS runId FROM execution_outbox WHERE delivery_kind='execution' AND state='dispatching'",
      );
      const ambiguousOutbox = this.recoverAmbiguousOutbox();
      // 通知有确定性事件 ID，重启后可安全重放；不能像未知派发一样转人工后永久丢失。
      this.store.run(
        `UPDATE execution_outbox SET state='pending', next_attempt_at=NULL, updated_at=?
         WHERE delivery_kind='schedule_notification' AND state='dispatching'`,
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
             WHERE run_id=? AND delivery_kind='execution' ORDER BY created_at DESC LIMIT 1`, run.id,
          );
          if (outbox?.state === 'pending') continue;
          if (outbox?.state === 'dispatched' && run.sessionId) {
            const queueRow = this.store.get<{ itemsJson: string }>(
              'SELECT items_json AS itemsJson FROM session_queues WHERE session_id=?', run.sessionId,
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
          const result = this.store.run(`UPDATE project_tasks SET status='failed', active_run_id=NULL,
            revision=revision+1, updated_at=? WHERE id=? AND active_run_id=? AND status='stopping_for_reassign'`,
          timestamp, run.taskId, run.id);
          if (Number(result.changes)) {
            this.event(run.taskId, 'failed', outcome.eventMessage, { runId: run.id });
          }
        }
        collectWorktree(run);
        reconciledRuns += 1;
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
          this.store.run('UPDATE execution_runs SET notify_state=?, updated_at=? WHERE id=?',
            op.notifyState, timestamp, op.runId);
        }
        return;
      }
      const columns: string[] = ['status=?', 'reason=?', 'updated_at=?'];
      const values: SQLInputValue[] = [op.status, op.reason ?? current.reason, timestamp];
      if (op.turnId) { columns.push('turn_id=?'); values.push(op.turnId); }
      if (op.sessionId) { columns.push('session_id=?'); values.push(op.sessionId); }
      if (op.evidenceRefs) { columns.push('evidence_refs_json=?'); values.push(JSON.stringify(op.evidenceRefs)); }
      if (op.notifyState) { columns.push('notify_state=?'); values.push(op.notifyState); }
      if (op.status === 'running') columns.push('started_at=coalesce(started_at,?)'), values.push(timestamp);
      if (TERMINAL_RUN_STATUSES.has(op.status)) {
        columns.push('ended_at=?'); values.push(timestamp);
      }
      this.store.run(`UPDATE execution_runs SET ${columns.join(', ')} WHERE id=?`, ...values, op.runId);
      if (op.scheduleNotification) {
        this.store.run(
          `INSERT OR IGNORE INTO execution_outbox(id,run_id,request_id,delivery_kind,payload_json,
              state,attempts,receipt_json,created_at,updated_at)
           VALUES(?,?,?,'schedule_notification',?,'pending',0,'{}',?,?)`,
          randomUUID(), op.runId, op.scheduleNotification.requestId,
          JSON.stringify(op.scheduleNotification.payload), timestamp, timestamp,
        );
      }
      if (current.taskId && current.trigger !== 'scheduled') {
        const taskStatus: ProjectTaskStatus | undefined = op.status === 'running' ? 'in_progress'
          : op.status === 'waiting_approval' ? 'waiting_approval'
            : op.status === 'succeeded' ? 'pending_acceptance'
              : op.status === 'cancelled' ? 'cancelled'
                : op.status === 'failed' || op.status === 'interrupted' || op.status === 'needs_review' ? 'failed'
                  : undefined;
        if (taskStatus) {
          const terminal = taskStatus === 'pending_acceptance' || taskStatus === 'cancelled' || taskStatus === 'failed';
          // 转派等待旧执行退出期间，旧 Run 终态只能更新自身记录，不能覆写任务卡转派状态。
          const result = this.store.run(`UPDATE project_tasks SET status=?, active_run_id=?,
            revision=revision+1, updated_at=? WHERE id=? AND active_run_id=? AND status <> 'stopping_for_reassign'`,
          taskStatus, terminal ? null : op.runId, timestamp, current.taskId, op.runId);
          if (Number(result.changes) && op.eventMessage) {
            this.event(current.taskId, taskStatus === 'pending_acceptance' ? 'verification'
              : taskStatus === 'failed' ? 'failed' : taskStatus === 'cancelled' ? 'cancelled' : 'progress',
            op.eventMessage, { runId: op.runId });
          }
        }
      }
      if (op.status === 'succeeded' && current.updatesScheduleCursor && current.scheduleId && current.targetSha
          && current.jobKind === 'incremental_review' && op.allowCursorAdvance === true) {
        const expected = op.expectedCursor ?? null;
        const schedule = this.schedule(current.scheduleId);
        const boundTarget = current.scheduleTargetRef
          ?? (typeof current.configSnapshot.targetRef === 'string' ? current.configSnapshot.targetRef : null);
        const targetMatches = boundTarget === null || schedule.targetRef.trim() === boundTarget.trim();
        const generationMatches = (current.scheduleCursorGeneration ?? 0) === (schedule.cursorGeneration ?? 0);
        if (targetMatches && generationMatches && schedule.jobKind === 'incremental_review') {
          this.store.run(`UPDATE bot_schedules SET last_successful_cursor=?, updated_at=?,
            revision=revision+1 WHERE id=? AND enabled=1 AND target_ref=? AND cursor_generation=?
            AND ((? IS NULL AND last_successful_cursor IS NULL) OR last_successful_cursor = ?)`,
          current.targetSha, timestamp, current.scheduleId, schedule.targetRef, schedule.cursorGeneration,
          expected, expected);
        }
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

  /** 持久化会话停止意图：避免主 Agent 结束后仅取消后台 Worker 时 Run 永久停留在 running。 */
  markSessionStopRequested(sessionId: string, reason: string, turnId?: string): ExecutionRun[] {
    const timestamp = now();
    return this.store.transaction(() => {
      const rows = turnId
        ? this.store.all<{ id: string }>(
          `SELECT id FROM execution_runs
           WHERE session_id=? AND turn_id=? AND status IN ('running','waiting_approval')`,
          sessionId, turnId,
        )
        : this.store.all<{ id: string }>(
          `SELECT id FROM execution_runs
           WHERE session_id=? AND turn_id IS NOT NULL AND status IN ('running','waiting_approval')`,
          sessionId,
        );
      for (const row of rows) {
        this.store.run(
          `UPDATE execution_runs
           SET stop_requested_at=coalesce(stop_requested_at, ?),
               reason=coalesce(reason, ?),
               updated_at=?
           WHERE id=? AND status IN ('running','waiting_approval')`,
          timestamp, reason, timestamp, row.id,
        );
      }
      return rows.map(row => this.run(row.id));
    });
  }

  stoppingRunsForSession(sessionId: string, turnId?: string): ExecutionRun[] {
    const rows = turnId
      ? this.store.all<{ id: string }>(
        `SELECT id FROM execution_runs
         WHERE session_id=? AND turn_id=? AND stop_requested_at IS NOT NULL
           AND status IN ('running','waiting_approval')`,
        sessionId, turnId,
      )
      : this.store.all<{ id: string }>(
        `SELECT id FROM execution_runs
         WHERE session_id=? AND stop_requested_at IS NOT NULL
           AND status IN ('running','waiting_approval')`,
        sessionId,
      );
    return rows.map(row => this.run(row.id));
  }

  /** 仅在 Run 尚未绑定轮次且仍处于 pending/queued 时原子取消，绝不触碰已启动或已终态的执行。 */
  cancelQueuedRun(runId: string, reason: string): boolean {
    return this.store.transaction(() => {
      const current = this.store.get<{ turnId: string | null; status: ExecutionRunStatus }>(
        'SELECT turn_id AS turnId, status FROM execution_runs WHERE id=?', runId,
      );
      if (!current || current.turnId !== null || (current.status !== 'pending' && current.status !== 'queued')) {
        return false;
      }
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

  advanceSchedule(scheduleId: string, expectedRevision: number, cursor: string | null, nextDueAt: string | null): BotSchedule {
    const result = this.store.run(`UPDATE bot_schedules SET last_successful_cursor=?, next_due_at=?,
      revision=revision+1, updated_at=? WHERE id=? AND revision=? AND enabled=1`,
    cursor, nextDueAt, now(), scheduleId, expectedRevision);
    if (Number(result.changes) !== 1) throw new ApiError(40901, '定时计划已变化');
    return this.schedule(scheduleId);
  }

  createConsultation(consultation: BotConsultation): BotConsultation {
    this.bot(consultation.botId);
    this.store.workspace(consultation.workspaceId);
    this.store.run(`INSERT INTO bot_consultations(id,bot_id,caller_bot_id,source_session_id,workspace_id,
        question,answer,provider_id,model_id,status,error,input_tokens,output_tokens,duration_ms,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    consultation.id, consultation.botId, consultation.callerBotId, consultation.sourceSessionId,
    consultation.workspaceId, consultation.question, consultation.answer, consultation.providerId,
    consultation.modelId, consultation.status, consultation.error, consultation.inputTokens,
    consultation.outputTokens, consultation.durationMs, consultation.createdAt);
    return consultation;
  }

  finishConsultation(
    id: string,
    patch: Partial<Pick<BotConsultation,
      'answer' | 'status' | 'error' | 'inputTokens' | 'outputTokens' | 'durationMs'>>,
  ): BotConsultation {
    const current = this.store.get<BotConsultation>(
      `SELECT id, bot_id AS botId, caller_bot_id AS callerBotId, source_session_id AS sourceSessionId,
        workspace_id AS workspaceId, question, answer, provider_id AS providerId, model_id AS modelId,
        status, error, input_tokens AS inputTokens, output_tokens AS outputTokens,
        duration_ms AS durationMs, created_at AS createdAt
       FROM bot_consultations WHERE id=?`, id,
    );
    if (!current) throw new ApiError(40401, '咨询记录不存在');
    this.store.run(`UPDATE bot_consultations SET answer=?, status=?, error=?, input_tokens=?, output_tokens=?,
      duration_ms=? WHERE id=?`,
    patch.answer ?? current.answer, patch.status ?? current.status, patch.error ?? current.error,
    patch.inputTokens ?? current.inputTokens, patch.outputTokens ?? current.outputTokens,
    patch.durationMs ?? current.durationMs, id);
    return this.store.get<BotConsultation>(
      `SELECT id, bot_id AS botId, caller_bot_id AS callerBotId, source_session_id AS sourceSessionId,
        workspace_id AS workspaceId, question, answer, provider_id AS providerId, model_id AS modelId,
        status, error, input_tokens AS inputTokens, output_tokens AS outputTokens,
        duration_ms AS durationMs, created_at AS createdAt
       FROM bot_consultations WHERE id=?`, id,
    )!;
  }

  recordBotUsage(op: Extract<ProjectControlWriteOp, { type: 'recordBotUsage' }>) {
    this.store.run(`INSERT INTO bot_usage_turns(session_id,turn_id,bot_id,usage_day,usage_timezone,
        usage_json,revision,updated_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(session_id,turn_id) DO UPDATE SET bot_id=excluded.bot_id, usage_day=excluded.usage_day,
        usage_timezone=excluded.usage_timezone, usage_json=excluded.usage_json,
        revision=excluded.revision, updated_at=excluded.updated_at
      WHERE excluded.revision > bot_usage_turns.revision`,
    op.sessionId, op.turnId, op.botId, op.usageDay, op.timezone, JSON.stringify(op.usage),
    op.revision, op.updatedAt);
    return { recorded: true };
  }

  botUsageRecords(botId: string, day: string): Array<Record<string, unknown>> {
    return this.store.all<{ usageJson: string }>(
      'SELECT usage_json AS usageJson FROM bot_usage_turns WHERE bot_id=? AND usage_day=?',
      botId, day,
    ).map(row => json<Record<string, unknown>>(row.usageJson, {}));
  }

  botConsultationUsageRecords(botId: string, from: string, to: string): Array<{
    status: BotConsultation['status'];
    inputTokens: number | null;
    outputTokens: number | null;
    durationMs: number;
    createdAt: string;
  }> {
    return this.store.all(
      `SELECT status, input_tokens AS inputTokens, output_tokens AS outputTokens,
        duration_ms AS durationMs, created_at AS createdAt
       FROM bot_consultations WHERE bot_id=? AND created_at>=? AND created_at<=?`,
      botId, from, to,
    );
  }

  taskByDedupe(workspaceId: string, dedupeKey: string): ProjectTask | undefined {
    const row = this.store.get<{ id: string }>(
      `SELECT id FROM project_tasks WHERE workspace_id=? AND dedupe_key=? AND archived_at IS NULL`,
      workspaceId, dedupeKey,
    );
    return row ? this.taskDetail(row.id) : undefined;
  }
}
