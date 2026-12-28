import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { PERSONAL_WORKSPACE_ID } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import {
  ASSISTANT_PROFILE_ID,
  assistantDraftCreateSchema,
  assistantMemoryCreateSchema,
  assistantMemoryPatchSchema,
  assistantProfilePatchSchema,
  assistantWatchCreateSchema,
  assistantWatchPatchSchema,
  type AssistantActionDraft,
  type AssistantDraftConfirm,
  type AssistantDraftConfirmResult,
  type AssistantDraftCreate,
  type AssistantEngineSpec,
  type AssistantMemory,
  type AssistantMemoryCreate,
  type AssistantMemoryPatch,
  type AssistantProfile,
  type AssistantProfilePatch,
  type AssistantTopic,
  type AssistantUsageSummary,
  type AssistantWatch,
  type AssistantWatchCreate,
  type AssistantWatchPatch,
  type AssistantWatchTriggerResult,
} from '../shared/personal-assistant.ts';
import { nextScheduleDue, type ScheduleRule } from '../shared/project-control.ts';
import type { Store } from './db.ts';

const nowIso = () => new Date().toISOString();

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** 基础敏感信息检测：严禁将 API Key、私钥、Bearer Token 等写入长期记忆。 */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/i,
  /(?:api[_-]?key|access[_-]?token|secret|password)\s*[:=]\s*["']?[A-Za-z0-9._-]{12,}/i,
];

function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some(pattern => pattern.test(text));
}

function localDay(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? '01';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** 将自由文本检索词安全转换为 SQLite FTS5 查询表达式。 */
function buildFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map(token => token.replaceAll(/["*^():]/g, '').trim())
    .filter(token => token.length > 0)
    .slice(0, 8);
  return tokens.map(token => `"${token}"`).join(' OR ');
}

type ProfileRow = {
  id: string;
  name: string;
  avatar: string;
  stylePrompt: string;
  defaultHarnessId: string;
  defaultProviderId: string;
  defaultModelId: string;
  defaultModelSource: 'default' | 'native' | 'creaone';
  defaultReasoning: 'auto' | 'low' | 'medium' | 'high';
  permissionCap: 'read_only' | 'standard';
  authorizedWorkspaceIdsJson: string;
  timezone: string;
  dailyTokenBudget: number | null;
  dailyCallBudget: number | null;
  dailyDurationMsBudget: number | null;
  dailyCostBudgetUsd: number | null;
  budgetExceededAction: 'block_new' | 'pause_proactive';
  proactiveDailyCap: number;
  memoryUpkeepDailyCap: number;
  ambientMemoryEnabled: number;
  proactiveEnabled: number;
  memoryUpkeepEnabled: number;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

type TopicRow = {
  sessionId: string;
  topicKind: 'home' | 'extra';
  title: string;
  workspaceId: string | null;
  overrideHarnessId: string | null;
  overrideProviderId: string | null;
  overrideModelId: string | null;
  overrideModelSource: string | null;
  queuedHarnessJson: string | null;
  createdAt: string;
  updatedAt: string;
};

type MemoryRow = {
  id: string;
  kind: 'rule' | 'fact' | 'experience';
  scope: string;
  title: string;
  content: string;
  pinned: number;
  sourceTopicId: string | null;
  sourceTurnId: string | null;
  confidence: number;
  expiresAt: string | null;
  revision: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

type WatchRow = {
  id: string;
  kind: 'watch' | 'periodic';
  title: string;
  prompt: string;
  workspaceId: string | null;
  originTopicId: string | null;
  ruleJson: string;
  timezone: string;
  stopPolicy: 'manual' | 'once_on_trigger' | 'until_at';
  watchConditionJson: string;
  checkMode: 'lightweight_probe' | 'full_turn';
  notifyPolicy: 'always' | 'on_anomaly';
  catchUpPolicy: 'skip' | 'latest';
  enabled: number;
  nextDueAt: string | null;
  cursorGeneration: number;
  lastResultJson: string | null;
  idempotencyKey: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
};

type DraftRow = {
  id: string;
  topicId: string | null;
  originMessageId: string | null;
  workspaceId: string | null;
  draftKind: 'watch' | 'periodic' | 'project_task';
  title: string;
  summary: string;
  payloadJson: string;
  status: 'pending' | 'confirmed' | 'cancelled' | 'expired';
  revision: number;
  idempotencyKey: string;
  resultEntityKind: 'watch' | 'project_task' | null;
  resultEntityId: string | null;
  executionRunId: string | null;
  outboxId: string | null;
  expiresAt: string;
  createdAt: string;
  resolvedAt: string | null;
};

function mapProfile(row: ProfileRow): AssistantProfile {
  return {
    id: ASSISTANT_PROFILE_ID,
    name: row.name,
    avatar: row.avatar,
    stylePrompt: row.stylePrompt,
    defaultHarnessId: row.defaultHarnessId,
    defaultProviderId: row.defaultProviderId,
    defaultModelId: row.defaultModelId,
    defaultModelSource: row.defaultModelSource,
    defaultReasoning: row.defaultReasoning,
    permissionCap: row.permissionCap,
    authorizedWorkspaceIds: safeJson<string[]>(row.authorizedWorkspaceIdsJson, []),
    timezone: row.timezone,
    dailyTokenBudget: row.dailyTokenBudget,
    dailyCallBudget: row.dailyCallBudget,
    dailyDurationMsBudget: row.dailyDurationMsBudget,
    dailyCostBudgetUsd: row.dailyCostBudgetUsd,
    budgetExceededAction: row.budgetExceededAction,
    proactiveDailyCap: row.proactiveDailyCap,
    memoryUpkeepDailyCap: row.memoryUpkeepDailyCap,
    ambientMemoryEnabled: Boolean(row.ambientMemoryEnabled),
    proactiveEnabled: Boolean(row.proactiveEnabled),
    memoryUpkeepEnabled: Boolean(row.memoryUpkeepEnabled),
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapTopic(row: TopicRow): AssistantTopic {
  const overrideEngine: AssistantEngineSpec | null = row.overrideHarnessId
    ? {
        harnessId: row.overrideHarnessId,
        providerId: row.overrideProviderId ?? '',
        modelId: row.overrideModelId ?? '',
        modelSource: (row.overrideModelSource === 'native' || row.overrideModelSource === 'creaone'
          ? row.overrideModelSource : 'default'),
      }
    : null;
  return {
    sessionId: row.sessionId,
    topicKind: row.topicKind,
    title: row.title,
    workspaceId: row.workspaceId,
    overrideEngine,
    queuedEngine: safeJson<AssistantEngineSpec | null>(row.queuedHarnessJson, null),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapMemory(row: MemoryRow): AssistantMemory {
  return {
    id: row.id,
    kind: row.kind,
    scope: row.scope,
    title: row.title,
    content: row.content,
    pinned: Boolean(row.pinned),
    sourceTopicId: row.sourceTopicId,
    sourceTurnId: row.sourceTurnId,
    confidence: row.confidence,
    expiresAt: row.expiresAt,
    revision: row.revision,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapWatch(row: WatchRow): AssistantWatch {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    prompt: row.prompt,
    workspaceId: row.workspaceId,
    originTopicId: row.originTopicId,
    rule: safeJson<ScheduleRule>(row.ruleJson, { scheduleType: 'daily', time: '09:00' }),
    timezone: row.timezone,
    stopPolicy: row.stopPolicy,
    watchCondition: safeJson<Record<string, unknown>>(row.watchConditionJson, {}),
    checkMode: row.checkMode,
    notifyPolicy: row.notifyPolicy,
    catchUpPolicy: row.catchUpPolicy,
    enabled: Boolean(row.enabled),
    nextDueAt: row.nextDueAt,
    cursorGeneration: row.cursorGeneration,
    lastResult: row.lastResultJson ? safeJson<Record<string, unknown>>(row.lastResultJson, {}) : null,
    idempotencyKey: row.idempotencyKey,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapDraft(row: DraftRow): AssistantActionDraft {
  return {
    id: row.id,
    topicId: row.topicId,
    originMessageId: row.originMessageId,
    workspaceId: row.workspaceId,
    draftKind: row.draftKind,
    title: row.title,
    summary: row.summary,
    payload: safeJson<Record<string, unknown>>(row.payloadJson, {}),
    status: row.status,
    revision: row.revision,
    idempotencyKey: row.idempotencyKey,
    resultEntityKind: row.resultEntityKind,
    resultEntityId: row.resultEntityId,
    executionRunId: row.executionRunId,
    outboxId: row.outboxId,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

const PROFILE_SELECT = `SELECT
  id, name, avatar, style_prompt AS stylePrompt,
  default_harness_id AS defaultHarnessId, default_provider_id AS defaultProviderId,
  default_model_id AS defaultModelId, default_model_source AS defaultModelSource,
  default_reasoning AS defaultReasoning, permission_cap AS permissionCap,
  authorized_workspace_ids_json AS authorizedWorkspaceIdsJson, timezone,
  daily_token_budget AS dailyTokenBudget, daily_call_budget AS dailyCallBudget,
  daily_duration_ms_budget AS dailyDurationMsBudget, daily_cost_budget_usd AS dailyCostBudgetUsd,
  budget_exceeded_action AS budgetExceededAction,
  proactive_daily_cap AS proactiveDailyCap, memory_upkeep_daily_cap AS memoryUpkeepDailyCap,
  ambient_memory_enabled AS ambientMemoryEnabled, proactive_enabled AS proactiveEnabled,
  memory_upkeep_enabled AS memoryUpkeepEnabled, revision,
  created_at AS createdAt, updated_at AS updatedAt
  FROM assistant_profile WHERE id='default'`;

const TOPIC_SELECT = `SELECT
  t.session_id AS sessionId, t.topic_kind AS topicKind, s.title AS title,
  t.workspace_id AS workspaceId,
  t.override_harness_id AS overrideHarnessId, t.override_provider_id AS overrideProviderId,
  t.override_model_id AS overrideModelId, t.override_model_source AS overrideModelSource,
  t.queued_harness_json AS queuedHarnessJson,
  t.created_at AS createdAt, t.updated_at AS updatedAt
  FROM assistant_topics t JOIN sessions s ON s.id = t.session_id`;

const MEMORY_SELECT = `SELECT
  id, kind, scope, title, content, pinned,
  source_topic_id AS sourceTopicId, source_turn_id AS sourceTurnId,
  confidence, expires_at AS expiresAt, revision, last_used_at AS lastUsedAt,
  created_at AS createdAt, updated_at AS updatedAt
  FROM assistant_memories`;

const WATCH_SELECT = `SELECT
  id, kind, title, prompt, workspace_id AS workspaceId, origin_topic_id AS originTopicId,
  rule_json AS ruleJson, timezone, stop_policy AS stopPolicy,
  watch_condition_json AS watchConditionJson, check_mode AS checkMode,
  notify_policy AS notifyPolicy, catch_up_policy AS catchUpPolicy,
  enabled, next_due_at AS nextDueAt, cursor_generation AS cursorGeneration,
  last_result_json AS lastResultJson, idempotency_key AS idempotencyKey,
  revision, created_at AS createdAt, updated_at AS updatedAt
  FROM assistant_watches`;

const DRAFT_SELECT = `SELECT
  id, topic_id AS topicId, origin_message_id AS originMessageId,
  workspace_id AS workspaceId, draft_kind AS draftKind, title, summary,
  payload_json AS payloadJson, status, revision, idempotency_key AS idempotencyKey,
  result_entity_kind AS resultEntityKind, result_entity_id AS resultEntityId,
  execution_run_id AS executionRunId, outbox_id AS outboxId,
  expires_at AS expiresAt, created_at AS createdAt, resolved_at AS resolvedAt
  FROM assistant_action_drafts`;

/** V2.1 全局唯一长期个人助手数据仓储。 */
export class PersonalAssistantRepository {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private ensureProfileRow(): ProfileRow {
    const existing = this.store.get<ProfileRow>(PROFILE_SELECT);
    if (existing) return existing;
    const now = nowIso();
    this.store.run(
      `INSERT OR IGNORE INTO assistant_profile(
        id, name, avatar, style_prompt, default_harness_id, default_provider_id,
        default_model_id, default_model_source, default_reasoning, permission_cap,
        authorized_workspace_ids_json, timezone,
        daily_token_budget, daily_call_budget, daily_duration_ms_budget, daily_cost_budget_usd,
        budget_exceeded_action, proactive_daily_cap, memory_upkeep_daily_cap,
        ambient_memory_enabled, proactive_enabled, memory_upkeep_enabled, revision, created_at, updated_at
      ) VALUES ('default','小一','','自然、简洁、主动跟进重要事项','creaone-native','','','default',
        'auto','standard','[]','Asia/Shanghai',
        200000,120,3600000,2.0,'pause_proactive',24,2,1,0,0,1,?,?)`,
      now, now,
    );
    return this.store.get<ProfileRow>(PROFILE_SELECT)!;
  }

  getProfile(): AssistantProfile {
    return mapProfile(this.ensureProfileRow());
  }

  /** 更新助手单例配置（CAS），并返回被撤销的项目列表和是否发生权限降级。 */
  updateProfile(raw: AssistantProfilePatch): {
    profile: AssistantProfile;
    revokedWorkspaceIds: string[];
    permissionDowngraded: boolean;
  } {
    const input = assistantProfilePatchSchema.parse(raw);
    return this.store.transaction(() => {
      const current = mapProfile(this.ensureProfileRow());
      if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) {
        throw new ApiError(40901, '助手配置已变更，请刷新后重试');
      }
      if (input.authorizedWorkspaceIds !== undefined) {
        const deduped = [...new Set(input.authorizedWorkspaceIds)];
        for (const wsId of deduped) {
          const ws = this.store.get<{ id: string; kind: string }>(
            'SELECT id, kind FROM workspaces WHERE id=?', wsId,
          );
          if (!ws || ws.kind === 'personal') {
            throw new ApiError(40001, `无效的授权项目工作空间：${wsId}`);
          }
        }
      }
      const nextAuthorized = input.authorizedWorkspaceIds !== undefined
        ? [...new Set(input.authorizedWorkspaceIds)]
        : current.authorizedWorkspaceIds;
      const revokedWorkspaceIds = current.authorizedWorkspaceIds.filter(id => !nextAuthorized.includes(id));
      const nextPermissionCap = input.permissionCap ?? current.permissionCap;
      const permissionDowngraded = current.permissionCap === 'standard' && nextPermissionCap === 'read_only';
      const now = nowIso();
      this.store.run(
        `UPDATE assistant_profile SET
          name=?, avatar=?, style_prompt=?,
          default_harness_id=?, default_provider_id=?, default_model_id=?, default_model_source=?, default_reasoning=?,
          permission_cap=?, authorized_workspace_ids_json=?, timezone=?,
          daily_token_budget=?, daily_call_budget=?, daily_duration_ms_budget=?, daily_cost_budget_usd=?,
          budget_exceeded_action=?, proactive_daily_cap=?, memory_upkeep_daily_cap=?,
          ambient_memory_enabled=?, proactive_enabled=?, memory_upkeep_enabled=?,
          revision=revision+1, updated_at=?
        WHERE id='default' AND revision=?`,
        input.name ?? current.name,
        input.avatar ?? current.avatar,
        input.stylePrompt ?? current.stylePrompt,
        input.defaultHarnessId ?? current.defaultHarnessId,
        input.defaultProviderId ?? current.defaultProviderId,
        input.defaultModelId ?? current.defaultModelId,
        input.defaultModelSource ?? current.defaultModelSource,
        input.defaultReasoning ?? current.defaultReasoning,
        nextPermissionCap,
        JSON.stringify(nextAuthorized),
        input.timezone ?? current.timezone,
        input.dailyTokenBudget !== undefined ? input.dailyTokenBudget : current.dailyTokenBudget,
        input.dailyCallBudget !== undefined ? input.dailyCallBudget : current.dailyCallBudget,
        input.dailyDurationMsBudget !== undefined ? input.dailyDurationMsBudget : current.dailyDurationMsBudget,
        input.dailyCostBudgetUsd !== undefined ? input.dailyCostBudgetUsd : current.dailyCostBudgetUsd,
        input.budgetExceededAction ?? current.budgetExceededAction,
        input.proactiveDailyCap ?? current.proactiveDailyCap,
        input.memoryUpkeepDailyCap ?? current.memoryUpkeepDailyCap,
        (input.ambientMemoryEnabled ?? current.ambientMemoryEnabled) ? 1 : 0,
        (input.proactiveEnabled ?? current.proactiveEnabled) ? 1 : 0,
        (input.memoryUpkeepEnabled ?? current.memoryUpkeepEnabled) ? 1 : 0,
        now,
        current.revision,
      );
      return {
        profile: this.getProfile(),
        revokedWorkspaceIds,
        permissionDowngraded,
      };
    });
  }

  /** 判断指定工作空间当前是否在白名单内。 */
  isWorkspaceAuthorized(workspaceId: string, profile?: AssistantProfile): boolean {
    if (!workspaceId || workspaceId === PERSONAL_WORKSPACE_ID) return false;
    const current = profile ?? this.getProfile();
    return current.authorizedWorkspaceIds.includes(workspaceId);
  }

  /** 撤销授权或降级权限后，清理受影响的守望、排队任务和话题原生会话绑定。 */
  invalidateRevokedWorkspaceAccess(revokedWorkspaceIds: string[], permissionDowngraded = false): {
    pausedWatchIds: string[];
    cancelledRunIds: string[];
    clearedBindingSessionIds: string[];
  } {
    if (!revokedWorkspaceIds.length && !permissionDowngraded) {
      return { pausedWatchIds: [], cancelledRunIds: [], clearedBindingSessionIds: [] };
    }
    return this.store.transaction(() => {
      const now = nowIso();
      const pausedWatchIds: string[] = [];
      const cancelledRunIds: string[] = [];
      const clearedBindingSessionIds: string[] = [];

      if (revokedWorkspaceIds.length > 0) {
        const placeholders = revokedWorkspaceIds.map(() => '?').join(',');
        // 1. 暂停绑定被撤销项目的守望/周期计划。
        const watchRows = this.store.all<{ id: string }>(
          `SELECT id FROM assistant_watches WHERE enabled=1 AND workspace_id IN (${placeholders})`,
          ...revokedWorkspaceIds,
        );
        for (const row of watchRows) {
          this.store.run(
            'UPDATE assistant_watches SET enabled=0, revision=revision+1, updated_at=? WHERE id=?',
            now, row.id,
          );
          pausedWatchIds.push(row.id);
        }
        // 2. 取消尚未真正运行的排队任务与对应 outbox。
        const runRows = this.store.all<{ id: string }>(
          `SELECT id FROM execution_runs
           WHERE workspace_id IN (${placeholders}) AND status IN ('pending','queued')`,
          ...revokedWorkspaceIds,
        );
        for (const row of runRows) {
          this.store.run(
            `UPDATE execution_runs SET status='cancelled', reason='workspace_authorization_revoked',
              ended_at=?, updated_at=? WHERE id=?`,
            now, now, row.id,
          );
          this.store.run(
            `UPDATE execution_outbox SET state='cancelled', last_error='workspace_authorization_revoked',
              updated_at=? WHERE run_id=? AND state IN ('pending','sending','retry_wait')`,
            now, row.id,
          );
          cancelledRunIds.push(row.id);
        }
        // 3. 清理绑定被撤销项目的助手话题外部原生会话恢复句柄，防止恢复越权上下文。
        const topicRows = this.store.all<{ sessionId: string }>(
          `SELECT session_id AS sessionId FROM assistant_topics WHERE workspace_id IN (${placeholders})`,
          ...revokedWorkspaceIds,
        );
        for (const row of topicRows) {
          this.store.run('DELETE FROM session_harness_bindings WHERE session_id=?', row.sessionId);
          clearedBindingSessionIds.push(row.sessionId);
        }
      }

      if (permissionDowngraded) {
        // 降级只读时同样清理待执行的标准写入类排队任务。
        const queuedRows = this.store.all<{ id: string }>(
          `SELECT id FROM execution_runs
           WHERE trigger='assistant' AND status IN ('pending','queued')`,
        );
        for (const row of queuedRows) {
          this.store.run(
            `UPDATE execution_runs SET status='cancelled', reason='permission_downgraded_read_only',
              ended_at=?, updated_at=? WHERE id=?`,
            now, now, row.id,
          );
          this.store.run(
            `UPDATE execution_outbox SET state='cancelled', last_error='permission_downgraded_read_only',
              updated_at=? WHERE run_id=? AND state IN ('pending','sending','retry_wait')`,
            now, row.id,
          );
          if (!cancelledRunIds.includes(row.id)) cancelledRunIds.push(row.id);
        }
      }

      return { pausedWatchIds, cancelledRunIds, clearedBindingSessionIds };
    });
  }

  /** 确保个人助手全局唯一主对话存在并返回。 */
  ensureHomeTopic(): AssistantTopic {
    const existing = this.store.get<TopicRow>(`${TOPIC_SELECT} WHERE t.topic_kind='home' LIMIT 1`);
    if (existing) return mapTopic(existing);
    return this.store.transaction(() => {
      const again = this.store.get<TopicRow>(`${TOPIC_SELECT} WHERE t.topic_kind='home' LIMIT 1`);
      if (again) return mapTopic(again);
      const profile = this.getProfile();
      const now = nowIso();
      const sessionId = `assistant-home-${randomUUID()}`;
      this.store.run(
        `INSERT INTO sessions(
          id, workspace_id, title, title_auto, scene, permission_mode, active_harness, active_model,
          active_provider, active_model_source, updated_at
        ) VALUES (?, ?, '主对话', 0, 'assistant', ?, ?, ?, ?, ?, ?)`,
        sessionId,
        PERSONAL_WORKSPACE_ID,
        profile.permissionCap,
        profile.defaultHarnessId,
        profile.defaultModelId,
        profile.defaultProviderId,
        profile.defaultModelSource,
        now,
      );
      this.store.run(
        `INSERT INTO assistant_topics(session_id, topic_kind, workspace_id, created_at, updated_at)
         VALUES (?, 'home', NULL, ?, ?)`,
        sessionId, now, now,
      );
      return this.getTopic(sessionId)!;
    });
  }

  listTopics(): AssistantTopic[] {
    this.ensureHomeTopic();
    const rows = this.store.all<TopicRow>(
      `${TOPIC_SELECT} ORDER BY (t.topic_kind='home') DESC, t.updated_at DESC`,
    );
    return rows.map(mapTopic);
  }

  getTopic(sessionId: string): AssistantTopic | null {
    const row = this.store.get<TopicRow>(`${TOPIC_SELECT} WHERE t.session_id=? LIMIT 1`, sessionId);
    return row ? mapTopic(row) : null;
  }

  createTopic(title = '新话题', workspaceId?: string | null): AssistantTopic {
    if (workspaceId && !this.isWorkspaceAuthorized(workspaceId)) {
      throw new ApiError(40301, '只能为已授权项目创建绑定话题');
    }
    const profile = this.getProfile();
    const now = nowIso();
    const sessionId = `assistant-topic-${randomUUID()}`;
    return this.store.transaction(() => {
      this.store.run(
        `INSERT INTO sessions(
          id, workspace_id, title, title_auto, scene, permission_mode, active_harness, active_model,
          active_provider, active_model_source, updated_at
        ) VALUES (?, ?, ?, 0, 'assistant', ?, ?, ?, ?, ?, ?)`,
        sessionId,
        PERSONAL_WORKSPACE_ID,
        title.trim() || '新话题',
        profile.permissionCap,
        profile.defaultHarnessId,
        profile.defaultModelId,
        profile.defaultProviderId,
        profile.defaultModelSource,
        now,
      );
      this.store.run(
        `INSERT INTO assistant_topics(session_id, topic_kind, workspace_id, created_at, updated_at)
         VALUES (?, 'extra', ?, ?, ?)`,
        sessionId, workspaceId ?? null, now, now,
      );
      return this.getTopic(sessionId)!;
    });
  }

  /** 为话题设置待生效的下一轮底座（不中断当前正在执行的轮次）。 */
  queueTopicEngine(sessionId: string, engine: AssistantEngineSpec): AssistantTopic {
    const topic = this.getTopic(sessionId);
    if (!topic) throw new ApiError(40401, '助手话题不存在');
    const now = nowIso();
    this.store.run(
      'UPDATE assistant_topics SET queued_harness_json=?, updated_at=? WHERE session_id=?',
      JSON.stringify(engine), now, sessionId,
    );
    return this.getTopic(sessionId)!;
  }

  /** 在安全轮次边界把待生效底座推进为本话题当前覆盖底座。 */
  promoteQueuedTopicEngine(sessionId: string): AssistantTopic | null {
    const topic = this.getTopic(sessionId);
    if (!topic || !topic.queuedEngine) return topic;
    const next = topic.queuedEngine;
    const now = nowIso();
    this.store.run(
      `UPDATE assistant_topics SET
        override_harness_id=?, override_provider_id=?, override_model_id=?, override_model_source=?,
        queued_harness_json=NULL, updated_at=?
       WHERE session_id=?`,
      next.harnessId, next.providerId, next.modelId, next.modelSource, now, sessionId,
    );
    return this.getTopic(sessionId);
  }

  /** 恢复助手默认底座：清除本话题覆盖与待生效队列。 */
  clearTopicEngine(sessionId: string): AssistantTopic {
    const topic = this.getTopic(sessionId);
    if (!topic) throw new ApiError(40401, '助手话题不存在');
    const now = nowIso();
    this.store.run(
      `UPDATE assistant_topics SET
        override_harness_id=NULL, override_provider_id=NULL, override_model_id=NULL,
        override_model_source=NULL, queued_harness_json=NULL, updated_at=?
       WHERE session_id=?`,
      now, sessionId,
    );
    return this.getTopic(sessionId)!;
  }

  listMemories(filters: { scope?: string; query?: string; includeExpired?: boolean } = {}): AssistantMemory[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filters.scope) {
      conditions.push('scope=?');
      params.push(filters.scope);
    }
    if (!filters.includeExpired) {
      conditions.push('(expires_at IS NULL OR expires_at > ?)');
      params.push(nowIso());
    }
    const fts = filters.query ? buildFtsQuery(filters.query) : '';
    if (fts) {
      conditions.push('id IN (SELECT memory_id FROM assistant_memories_fts WHERE assistant_memories_fts MATCH ?)');
      params.push(fts);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    return this.store.all<MemoryRow>(
      `${MEMORY_SELECT} ${where} ORDER BY pinned DESC, (kind='rule') DESC, updated_at DESC`,
      ...params,
    ).map(mapMemory);
  }

  /**
   * 严格的跨空间记忆检索（P1-2）：
   * 始终读取 scope='personal' 个人记忆；仅当显式传入已授权 workspaceId 时叠加该项目记忆，
   * 严禁根据自由文本猜测或泄露未授权项目记忆。
   */
  searchMemoriesForContext(input: {
    workspaceId?: string | null;
    query?: string;
    limit?: number;
  }): AssistantMemory[] {
    const profile = this.getProfile();
    const scopes = ['personal'];
    if (input.workspaceId && this.isWorkspaceAuthorized(input.workspaceId, profile)) {
      scopes.push(input.workspaceId);
    }
    const placeholders = scopes.map(() => '?').join(',');
    const limit = Math.max(1, Math.min(100, input.limit ?? 30));
    const now = nowIso();
    const fts = input.query ? buildFtsQuery(input.query) : '';
    if (fts) {
      const matched = this.store.all<MemoryRow>(
        `${MEMORY_SELECT}
         WHERE scope IN (${placeholders}) AND (expires_at IS NULL OR expires_at > ?)
           AND (pinned=1 OR kind='rule' OR id IN (SELECT memory_id FROM assistant_memories_fts WHERE assistant_memories_fts MATCH ?))
         ORDER BY (kind='rule') DESC, pinned DESC, confidence DESC, updated_at DESC
         LIMIT ?`,
        ...scopes, now, fts, limit,
      );
      return matched.map(mapMemory);
    }
    return this.store.all<MemoryRow>(
      `${MEMORY_SELECT}
       WHERE scope IN (${placeholders}) AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY (kind='rule') DESC, pinned DESC, confidence DESC, updated_at DESC
       LIMIT ?`,
      ...scopes, now, limit,
    ).map(mapMemory);
  }

  createMemory(raw: AssistantMemoryCreate): AssistantMemory {
    const input = assistantMemoryCreateSchema.parse(raw);
    if (containsSecret(`${input.title}\n${input.content}`)) {
      throw new ApiError(40001, '检测到疑似密钥、Token 或私钥内容，已拒绝写入长期记忆');
    }
    if (input.scope !== 'personal' && !this.isWorkspaceAuthorized(input.scope)) {
      throw new ApiError(40301, '不能为未授权项目写入记忆');
    }
    const id = `amem-${randomUUID()}`;
    const now = nowIso();
    this.store.run(
      `INSERT INTO assistant_memories(
        id, kind, scope, title, content, pinned, source_topic_id, source_turn_id,
        confidence, expires_at, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id, input.kind, input.scope, input.title, input.content, input.pinned ? 1 : 0,
      input.sourceTopicId ?? null, input.sourceTurnId ?? null,
      input.confidence, input.expiresAt ?? null, now, now,
    );
    return mapMemory(this.store.get<MemoryRow>(`${MEMORY_SELECT} WHERE id=?`, id)!);
  }

  updateMemory(id: string, raw: AssistantMemoryPatch): AssistantMemory {
    const input = assistantMemoryPatchSchema.parse(raw);
    return this.store.transaction(() => {
      const existing = this.store.get<MemoryRow>(`${MEMORY_SELECT} WHERE id=?`, id);
      if (!existing) throw new ApiError(40401, '记忆条目不存在');
      if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
        throw new ApiError(40901, '该记忆已被并发更新，请刷新后重试');
      }
      const nextTitle = input.title ?? existing.title;
      const nextContent = input.content ?? existing.content;
      if (containsSecret(`${nextTitle}\n${nextContent}`)) {
        throw new ApiError(40001, '检测到疑似密钥、Token 或私钥内容，已拒绝写入长期记忆');
      }
      const nextScope = input.scope ?? existing.scope;
      if (nextScope !== 'personal' && !this.isWorkspaceAuthorized(nextScope)) {
        throw new ApiError(40301, '不能将记忆转移至未授权项目');
      }
      const now = nowIso();
      this.store.run(
        `UPDATE assistant_memories SET
          kind=?, scope=?, title=?, content=?, pinned=?, expires_at=?,
          revision=revision+1, updated_at=?
         WHERE id=? AND revision=?`,
        input.kind ?? existing.kind,
        nextScope,
        nextTitle,
        nextContent,
        input.pinned !== undefined ? (input.pinned ? 1 : 0) : existing.pinned,
        input.expiresAt !== undefined ? input.expiresAt : existing.expiresAt,
        now, id, existing.revision,
      );
      return mapMemory(this.store.get<MemoryRow>(`${MEMORY_SELECT} WHERE id=?`, id)!);
    });
  }

  deleteMemory(id: string): { id: string } {
    const info = this.store.run('DELETE FROM assistant_memories WHERE id=?', id);
    if (Number(info.changes) === 0) throw new ApiError(40401, '记忆条目不存在');
    return { id };
  }

  touchMemoryUsage(ids: string[]): void {
    if (!ids.length) return;
    const usedAt = nowIso();
    const placeholders = ids.map(() => '?').join(',');
    this.store.run(
      `UPDATE assistant_memories SET last_used_at=? WHERE id IN (${placeholders})`,
      usedAt, ...ids,
    );
  }

  listWatches(): AssistantWatch[] {
    return this.store.all<WatchRow>(
      `${WATCH_SELECT} ORDER BY enabled DESC, updated_at DESC`,
    ).map(mapWatch);
  }

  getWatch(id: string): AssistantWatch | null {
    const row = this.store.get<WatchRow>(`${WATCH_SELECT} WHERE id=? LIMIT 1`, id);
    return row ? mapWatch(row) : null;
  }

  /** 幂等创建守望/周期计划（支持直接执行免审批路径同样防重复）。 */
  createWatchIdempotent(raw: AssistantWatchCreate): { watch: AssistantWatch; duplicate: boolean } {
    const input = assistantWatchCreateSchema.parse(raw);
    if (input.workspaceId && !this.isWorkspaceAuthorized(input.workspaceId)) {
      throw new ApiError(40301, '不能为未授权项目创建守望或计划');
    }
    return this.store.transaction(() => {
      if (input.idempotencyKey) {
        const existing = this.store.get<WatchRow>(
          `${WATCH_SELECT} WHERE idempotency_key=? LIMIT 1`, input.idempotencyKey,
        );
        if (existing) return { watch: mapWatch(existing), duplicate: true };
      }
      const id = `watch-${randomUUID()}`;
      const now = nowIso();
      const nextDueAt = input.enabled ? nextScheduleDue(input.rule, input.timezone, new Date()) : null;
      this.store.run(
        `INSERT INTO assistant_watches(
          id, kind, title, prompt, workspace_id, origin_topic_id, rule_json, timezone,
          stop_policy, watch_condition_json, check_mode, notify_policy, catch_up_policy,
          enabled, next_due_at, cursor_generation, idempotency_key, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 1, ?, ?)`,
        id, input.kind, input.title, input.prompt, input.workspaceId ?? null, input.originTopicId ?? null,
        JSON.stringify(input.rule), input.timezone, input.stopPolicy, JSON.stringify(input.watchCondition),
        input.checkMode, input.notifyPolicy, input.catchUpPolicy, input.enabled ? 1 : 0, nextDueAt,
        input.idempotencyKey ?? null, now, now,
      );
      return { watch: this.getWatch(id)!, duplicate: false };
    });
  }

  updateWatch(id: string, raw: AssistantWatchPatch): AssistantWatch {
    const input = assistantWatchPatchSchema.parse(raw);
    return this.store.transaction(() => {
      const existing = this.getWatch(id);
      if (!existing) throw new ApiError(40401, '守望或计划不存在');
      if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
        throw new ApiError(40901, '该守望或计划已变更，请刷新后重试');
      }
      const nextWorkspaceId = input.workspaceId !== undefined ? input.workspaceId : existing.workspaceId;
      if (nextWorkspaceId && !this.isWorkspaceAuthorized(nextWorkspaceId)) {
        throw new ApiError(40301, '目标项目未获授权');
      }
      const nextRule = input.rule ?? existing.rule;
      const nextTz = input.timezone ?? existing.timezone;
      const nextEnabled = input.enabled ?? existing.enabled;
      const nextDueAt = nextEnabled ? nextScheduleDue(nextRule, nextTz, new Date()) : null;
      const now = nowIso();
      this.store.run(
        `UPDATE assistant_watches SET
          title=?, prompt=?, workspace_id=?, rule_json=?, timezone=?,
          stop_policy=?, watch_condition_json=?, check_mode=?, notify_policy=?, catch_up_policy=?,
          enabled=?, next_due_at=?, revision=revision+1, updated_at=?
         WHERE id=? AND revision=?`,
        input.title ?? existing.title,
        input.prompt ?? existing.prompt,
        nextWorkspaceId,
        JSON.stringify(nextRule),
        nextTz,
        input.stopPolicy ?? existing.stopPolicy,
        JSON.stringify(input.watchCondition ?? existing.watchCondition),
        input.checkMode ?? existing.checkMode,
        input.notifyPolicy ?? existing.notifyPolicy,
        input.catchUpPolicy ?? existing.catchUpPolicy,
        nextEnabled ? 1 : 0,
        nextDueAt,
        now, id, existing.revision,
      );
      return this.getWatch(id)!;
    });
  }

  deleteWatch(id: string): { id: string } {
    const info = this.store.run('DELETE FROM assistant_watches WHERE id=?', id);
    if (Number(info.changes) === 0) throw new ApiError(40401, '守望或计划不存在');
    return { id };
  }

  /**
   * 条件守望命中原子事务（P1-1 + 硬约束 2）：
   * 同一事务内按唯一 occurrenceKey 幂等创建 execution_runs(watch_id)、
   * 写入通知 execution_outbox(run_id 外键约束满足)、推进基线游标与 cursor_generation，
   * 并在 stop_policy === 'once_on_trigger' 时原子置 enabled=0。
   */
  triggerWatchAtomic(watchId: string, input: {
    occurrenceKey: string;
    summary: string;
    evidence?: Record<string, unknown>;
    newCondition?: Record<string, unknown>;
    notifyPayload?: Record<string, unknown>;
  }): AssistantWatchTriggerResult {
    return this.store.transaction(() => {
      const watch = this.getWatch(watchId);
      if (!watch) throw new ApiError(40401, '守望或计划不存在');
      // 授权实时重检。
      if (watch.workspaceId && !this.isWorkspaceAuthorized(watch.workspaceId)) {
        const now = nowIso();
        this.store.run(
          'UPDATE assistant_watches SET enabled=0, revision=revision+1, updated_at=? WHERE id=?',
          now, watch.id,
        );
        throw new ApiError(40301, '守望关联项目授权已被撤销，已自动暂停');
      }
      // 幂等检查：相同 occurrenceKey 已生成过运行记录则直接跳过，不重复通知。
      const dupRun = this.store.get<{ id: string }>(
        'SELECT id FROM execution_runs WHERE idempotency_key=? LIMIT 1', input.occurrenceKey,
      );
      if (dupRun) {
        const dupOutbox = this.store.get<{ id: string }>(
          'SELECT id FROM execution_outbox WHERE run_id=? LIMIT 1', dupRun.id,
        );
        return {
          watch,
          triggered: false,
          duplicate: true,
          runId: dupRun.id,
          outboxId: dupOutbox?.id,
          stopped: !watch.enabled,
        };
      }
      const now = nowIso();
      const runId = `run-watch-${randomUUID()}`;
      const outboxId = `outbox-watch-${randomUUID()}`;
      const wsId = watch.workspaceId ?? PERSONAL_WORKSPACE_ID;
      // 1. 生成必填外键依赖的 execution_runs 记录。
      this.store.run(
        `INSERT INTO execution_runs(
          id, task_id, watch_id, scheduled_for, trigger, job_kind, idempotency_key,
          assignment_revision, config_snapshot_json, workspace_id, session_id,
          status, reason, evidence_refs_json, notify_state, started_at, ended_at, created_at, updated_at
        ) VALUES (?, NULL, ?, ?, 'watch', 'watch_trigger', ?, ?, ?, ?, ?, 'succeeded', ?, ?, 'pending', ?, ?, ?, ?)`,
        runId,
        watch.id,
        now,
        input.occurrenceKey,
        watch.revision,
        JSON.stringify({ checkMode: watch.checkMode, stopPolicy: watch.stopPolicy }),
        wsId,
        watch.originTopicId,
        input.summary,
        JSON.stringify(input.evidence ? [input.evidence] : []),
        now, now, now, now,
      );
      // 2. 同事务写入通知 execution_outbox（关联刚创建的 run_id）。
      this.store.run(
        `INSERT INTO execution_outbox(
          id, run_id, request_id, delivery_kind, payload_json, state, attempts, created_at, updated_at
        ) VALUES (?, ?, ?, 'notification', ?, 'pending', 0, ?, ?)`,
        outboxId,
        runId,
        `notify:${input.occurrenceKey}`,
        JSON.stringify({
          watchId: watch.id,
          topicId: watch.originTopicId,
          title: watch.title,
          summary: input.summary,
          evidence: input.evidence ?? null,
          ...(input.notifyPayload ?? {}),
        }),
        now, now,
      );
      // 3. 同事务推进游标并在 once_on_trigger 模式下原子停用守望。
      const shouldStop = watch.stopPolicy === 'once_on_trigger';
      const nextEnabled = shouldStop ? false : watch.enabled;
      const nextDueAt = nextEnabled ? nextScheduleDue(watch.rule, watch.timezone, new Date()) : null;
      const nextCondition = input.newCondition ?? watch.watchCondition;
      const lastResult = { at: now, summary: input.summary, runId, outboxId, evidence: input.evidence ?? null };
      this.store.run(
        `UPDATE assistant_watches SET
          enabled=?, next_due_at=?, watch_condition_json=?, cursor_generation=cursor_generation+1,
          last_result_json=?, revision=revision+1, updated_at=?
         WHERE id=?`,
        nextEnabled ? 1 : 0,
        nextDueAt,
        JSON.stringify(nextCondition),
        JSON.stringify(lastResult),
        now, watch.id,
      );
      return {
        watch: this.getWatch(watch.id)!,
        triggered: true,
        duplicate: false,
        runId,
        outboxId,
        stopped: shouldStop,
      };
    });
  }

  listDrafts(topicId?: string): AssistantActionDraft[] {
    if (topicId) {
      return this.store.all<DraftRow>(
        `${DRAFT_SELECT} WHERE topic_id=? ORDER BY created_at DESC`, topicId,
      ).map(mapDraft);
    }
    return this.store.all<DraftRow>(`${DRAFT_SELECT} ORDER BY created_at DESC`).map(mapDraft);
  }

  getDraft(id: string): AssistantActionDraft | null {
    const row = this.store.get<DraftRow>(`${DRAFT_SELECT} WHERE id=? LIMIT 1`, id);
    return row ? mapDraft(row) : null;
  }

  /** 按 idempotencyKey 幂等创建持久化待确认草案。 */
  createDraft(raw: AssistantDraftCreate): { draft: AssistantActionDraft; duplicate: boolean } {
    const input = assistantDraftCreateSchema.parse(raw);
    return this.store.transaction(() => {
      const existing = this.store.get<DraftRow>(
        `${DRAFT_SELECT} WHERE idempotency_key=? LIMIT 1`, input.idempotencyKey,
      );
      if (existing) return { draft: mapDraft(existing), duplicate: true };
      const id = `draft-${randomUUID()}`;
      const now = nowIso();
      const expiresAt = input.expiresAt ?? new Date(Date.now() + 24 * 60 * 60_000).toISOString();
      this.store.run(
        `INSERT INTO assistant_action_drafts(
          id, topic_id, origin_message_id, workspace_id, draft_kind, title, summary,
          payload_json, status, revision, idempotency_key, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?)`,
        id,
        input.topicId ?? null,
        input.originMessageId ?? null,
        input.workspaceId ?? null,
        input.draftKind,
        input.title,
        input.summary,
        JSON.stringify(input.payload),
        input.idempotencyKey,
        expiresAt,
        now,
      );
      return { draft: this.getDraft(id)!, duplicate: false };
    });
  }

  /**
   * 持久化确认卡单事务幂等闭环（P1-1）：
   * 在同一事务内核验 status/revision/expires_at 与最新授权，
   * 确认并创建唯一 watch 或 project_task + execution_run + execution_outbox。
   * 快速双击、重启恢复或重复提交统一幂等返回既有结果。
   */
  confirmDraftAtomic(draftId: string, input: AssistantDraftConfirm = {}): AssistantDraftConfirmResult {
    return this.store.transaction(() => {
      const draft = this.getDraft(draftId);
      if (!draft) throw new ApiError(40401, '待确认草案不存在');
      // 幂等分支：已确认过的草案直接返回既有结果，不重复创建实体。
      if (draft.status === 'confirmed') {
        return {
          draft,
          duplicate: true,
          watch: draft.resultEntityKind === 'watch' && draft.resultEntityId
            ? (this.getWatch(draft.resultEntityId) ?? undefined) : undefined,
          taskId: draft.resultEntityKind === 'project_task' ? (draft.resultEntityId ?? undefined) : undefined,
          runId: draft.executionRunId ?? undefined,
          outboxId: draft.outboxId ?? undefined,
        };
      }
      if (draft.status === 'cancelled') {
        throw new ApiError(40901, '该草案已被取消，无法确认');
      }
      if (draft.status === 'expired' || Date.parse(draft.expiresAt) <= Date.now()) {
        this.store.run(
          `UPDATE assistant_action_drafts SET status='expired', revision=revision+1, resolved_at=? WHERE id=? AND status='pending'`,
          nowIso(), draft.id,
        );
        throw new ApiError(40901, '该草案已过期，请重新发起');
      }
      if (input.expectedRevision !== undefined && draft.revision !== input.expectedRevision) {
        throw new ApiError(40901, '该草案状态已变更，请刷新后重试');
      }

      const profile = this.getProfile();
      const targetWorkspaceId = input.workspaceId !== undefined ? input.workspaceId : draft.workspaceId;
      const mergedPayload = { ...draft.payload, ...(input.payloadOverride ?? {}) };
      const now = nowIso();

      if (draft.draftKind === 'project_task') {
        // 多授权项目严禁默认盲猜首个项目。
        if (!targetWorkspaceId) {
          throw new ApiError(40001, '请先显式选定目标项目工作空间');
        }
        if (!this.isWorkspaceAuthorized(targetWorkspaceId, profile)) {
          throw new ApiError(40301, '目标项目授权已被撤销或未获授权');
        }
        if (profile.permissionCap === 'read_only') {
          throw new ApiError(40301, '当前助手权限上限为只读保护，无法启动项目写入任务');
        }
        const taskId = `task-${randomUUID()}`;
        const runId = `run-${randomUUID()}`;
        const outboxId = `outbox-${randomUUID()}`;
        const description = typeof mergedPayload.description === 'string' ? mergedPayload.description : draft.summary;
        // 幂等创建唯一项目任务与运行记录（idempotency_key 绑定草案幂等键）。
        this.store.run(
          `INSERT INTO project_tasks(
            id, workspace_id, title, description, priority, status, assignee_kind, assignee_id,
            active_run_id, linked_session_id, acceptance_criteria_json, source_kind, source_ref,
            dedupe_key, revision, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'normal', 'queued', 'agent', ?, ?, ?, '[]', 'assistant', ?, ?, 1, ?, ?)`,
          taskId, targetWorkspaceId, draft.title, description,
          profile.defaultHarnessId, runId, draft.topicId, draft.id, draft.idempotencyKey, now, now,
        );
        this.store.run(
          `INSERT INTO execution_runs(
            id, task_id, watch_id, trigger, job_kind, idempotency_key,
            assignment_revision, config_snapshot_json, workspace_id, session_id,
            status, notify_state, created_at, updated_at
          ) VALUES (?, ?, NULL, 'assistant', 'general', ?, 1, ?, ?, ?, 'queued', 'pending', ?, ?)`,
          runId, taskId, draft.idempotencyKey,
          JSON.stringify({
            approvedByDraftId: draft.id,
            skipDuplicatePermissionGate: true,
            workspaceId: targetWorkspaceId,
            permissionCap: profile.permissionCap,
            harnessId: profile.defaultHarnessId,
            modelId: profile.defaultModelId,
          }),
          targetWorkspaceId, draft.topicId, now, now,
        );
        this.store.run(
          `INSERT INTO execution_outbox(
            id, run_id, request_id, delivery_kind, payload_json, state, attempts, created_at, updated_at
          ) VALUES (?, ?, ?, 'execution', ?, 'pending', 0, ?, ?)`,
          outboxId, runId, `exec:${draft.idempotencyKey}`,
          JSON.stringify({
            taskId, runId, workspaceId: targetWorkspaceId,
            prompt: description || draft.title,
            skipDuplicatePermissionGate: true,
            originTopicId: draft.topicId,
          }),
          now, now,
        );
        this.store.run(
          `UPDATE assistant_action_drafts SET
            status='confirmed', workspace_id=?, payload_json=?,
            result_entity_kind='project_task', result_entity_id=?,
            execution_run_id=?, outbox_id=?,
            revision=revision+1, resolved_at=?
           WHERE id=? AND status='pending'`,
          targetWorkspaceId, JSON.stringify(mergedPayload), taskId, runId, outboxId, now, draft.id,
        );
        return {
          draft: this.getDraft(draft.id)!,
          duplicate: false,
          taskId,
          runId,
          outboxId,
        };
      }

      // 守望 / 周期计划草案确认分支。
      if (targetWorkspaceId && !this.isWorkspaceAuthorized(targetWorkspaceId, profile)) {
        throw new ApiError(40301, '目标项目授权已被撤销或未获授权');
      }
      const rule = (mergedPayload.rule as ScheduleRule | undefined) ?? { scheduleType: 'daily', time: '09:00' };
      const { watch } = this.createWatchIdempotent({
        kind: draft.draftKind === 'watch' ? 'watch' : 'periodic',
        title: draft.title,
        prompt: typeof mergedPayload.prompt === 'string' ? mergedPayload.prompt : draft.title,
        workspaceId: targetWorkspaceId ?? null,
        originTopicId: draft.topicId ?? null,
        rule,
        timezone: typeof mergedPayload.timezone === 'string' ? mergedPayload.timezone : profile.timezone,
        stopPolicy: mergedPayload.stopPolicy === 'once_on_trigger' || mergedPayload.stopPolicy === 'until_at'
          ? mergedPayload.stopPolicy : 'manual',
        watchCondition: typeof mergedPayload.watchCondition === 'object' && mergedPayload.watchCondition
          ? mergedPayload.watchCondition as Record<string, unknown> : {},
        checkMode: mergedPayload.checkMode === 'full_turn' ? 'full_turn' : 'lightweight_probe',
        notifyPolicy: mergedPayload.notifyPolicy === 'always' ? 'always' : 'on_anomaly',
        catchUpPolicy: mergedPayload.catchUpPolicy === 'skip' ? 'skip' : 'latest',
        enabled: true,
        idempotencyKey: draft.idempotencyKey,
      });
      this.store.run(
        `UPDATE assistant_action_drafts SET
          status='confirmed', workspace_id=?, payload_json=?,
          result_entity_kind='watch', result_entity_id=?,
          revision=revision+1, resolved_at=?
         WHERE id=? AND status='pending'`,
        targetWorkspaceId ?? null, JSON.stringify(mergedPayload), watch.id, now, draft.id,
      );
      return {
        draft: this.getDraft(draft.id)!,
        duplicate: false,
        watch,
      };
    });
  }

  cancelDraft(draftId: string, expectedRevision?: number): AssistantActionDraft {
    return this.store.transaction(() => {
      const draft = this.getDraft(draftId);
      if (!draft) throw new ApiError(40401, '待确认草案不存在');
      if (draft.status === 'cancelled') return draft;
      if (draft.status !== 'pending') throw new ApiError(40901, '仅待确认草案可以取消');
      if (expectedRevision !== undefined && draft.revision !== expectedRevision) {
        throw new ApiError(40901, '草案状态已变更，请刷新后重试');
      }
      this.store.run(
        `UPDATE assistant_action_drafts SET status='cancelled', revision=revision+1, resolved_at=? WHERE id=?`,
        nowIso(), draftId,
      );
      return this.getDraft(draftId)!;
    });
  }

  /** 记录单轮助手用量（用于日预算与主动频率上限统计）。 */
  recordUsageTurn(input: {
    sessionId: string;
    turnId: string;
    kind?: 'chat' | 'watch' | 'proactive' | 'memory_upkeep';
    usage: {
      inputTokens?: number;
      outputTokens?: number;
      calls?: number;
      durationMs?: number;
      costUsd?: number | null;
    };
    revision?: number;
  }): void {
    const profile = this.getProfile();
    const now = new Date();
    const day = localDay(now, profile.timezone);
    this.store.run(
      `INSERT INTO assistant_usage_turns(session_id, turn_id, kind, usage_day, usage_timezone, usage_json, revision, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, turn_id) DO UPDATE SET
         usage_json=excluded.usage_json, revision=excluded.revision, updated_at=excluded.updated_at
       WHERE excluded.revision >= assistant_usage_turns.revision`,
      input.sessionId, input.turnId, input.kind ?? 'chat', day, profile.timezone,
      JSON.stringify(input.usage), input.revision ?? 1, now.toISOString(),
    );
  }

  /** 计算指定日期的个人助手预算与主动频率汇总。 */
  getDailyUsageSummary(date = new Date()): AssistantUsageSummary {
    const profile = this.getProfile();
    const day = localDay(date, profile.timezone);
    const rows = this.store.all<{ kind: string; usageJson: string }>(
      'SELECT kind, usage_json AS usageJson FROM assistant_usage_turns WHERE usage_day=?',
      day,
    );
    let inputTokens = 0;
    let outputTokens = 0;
    let calls = 0;
    let durationMs = 0;
    let costKnown = true;
    let costTotal = 0;
    let proactiveRuns = 0;
    let memoryUpkeepRuns = 0;

    for (const row of rows) {
      if (row.kind === 'watch' || row.kind === 'proactive') proactiveRuns++;
      if (row.kind === 'memory_upkeep') memoryUpkeepRuns++;
      const u = safeJson<{ inputTokens?: number; outputTokens?: number; calls?: number; durationMs?: number; costUsd?: number | null }>(
        row.usageJson, {},
      );
      inputTokens += Number(u.inputTokens ?? 0);
      outputTokens += Number(u.outputTokens ?? 0);
      calls += Number(u.calls ?? 1);
      durationMs += Number(u.durationMs ?? 0);
      if (typeof u.costUsd === 'number') costTotal += u.costUsd;
      else if (profile.dailyCostBudgetUsd !== null) costKnown = false;
    }

    const totalTokens = inputTokens + outputTokens;
    const reasons: string[] = [];
    if (profile.dailyTokenBudget !== null && totalTokens >= profile.dailyTokenBudget) {
      reasons.push(`每日 Token 已达上限（${totalTokens}/${profile.dailyTokenBudget}）`);
    }
    if (profile.dailyCallBudget !== null && calls >= profile.dailyCallBudget) {
      reasons.push(`每日调用次数已达上限（${calls}/${profile.dailyCallBudget}）`);
    }
    if (profile.dailyDurationMsBudget !== null && durationMs >= profile.dailyDurationMsBudget) {
      reasons.push('每日执行时长已达上限');
    }
    if (profile.dailyCostBudgetUsd !== null && costKnown && costTotal >= profile.dailyCostBudgetUsd) {
      reasons.push(`每日成本已达上限（$${costTotal.toFixed(2)}/$${profile.dailyCostBudgetUsd.toFixed(2)}）`);
    }
    const proactiveCapExceeded = proactiveRuns >= profile.proactiveDailyCap;
    const memoryUpkeepCapExceeded = memoryUpkeepRuns >= profile.memoryUpkeepDailyCap;
    return {
      day,
      timezone: profile.timezone,
      inputTokens,
      outputTokens,
      totalTokens,
      calls,
      durationMs,
      costUsd: costKnown ? Number(costTotal.toFixed(4)) : null,
      proactiveRuns,
      memoryUpkeepRuns,
      exceeded: reasons.length > 0,
      proactiveCapExceeded,
      memoryUpkeepCapExceeded,
      reasons,
    };
  }
}
