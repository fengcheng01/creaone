import { randomUUID } from 'node:crypto';
import { ApiError } from '../shared/errors.ts';
import type {
  BotRoundtable,
  BotRoundtableArtifact,
  BotRoundtableDetail,
  BotRoundtableMember,
  BotRoundtableRound,
  BotRoundtableSummary,
  BotRoundtableTurn,
  BotRoundtableUsageSummary,
  RoundtableExecutionMode,
  RoundtableMode,
  RoundtablePausedFromStage,
  RoundtableRoundStage,
  RoundtableStatus,
  RoundtableTurnStage,
  RoundtableTurnStatus,
} from '../shared/bot-roundtable.ts';
import type { PermissionCap } from '../shared/project-control.ts';
import type { Store } from './db.ts';

const now = () => new Date().toISOString();

const parseList = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
};

export type BotRoundtableWriteOp =
  | {
    type: 'rtCreate';
    id: string;
    workspaceId: string;
    title: string;
    mode: RoundtableMode;
    plannedRounds: number;
    hostBotId: string;
    fallbackProviderId: string;
    fallbackModelId: string;
    maxConcurrency: number;
    memberTimeoutMs: number;
    tokenBudget: number | null;
    synthesisTokenReserve: number;
    callBudget: number;
    synthesisCallReserve: number;
    members: Array<{
      botId: string;
      role: 'host' | 'member';
      isolatedStateDir?: string | null;
      sortOrder: number;
    }>;
  }
  | {
    type: 'rtUpdate';
    id: string;
    patch: {
      title?: string;
      archived?: boolean;
      hostBotId?: string;
      mode?: RoundtableMode;
      plannedRounds?: number;
      maxConcurrency?: number;
      memberTimeoutMs?: number;
      tokenBudget?: number | null;
      synthesisTokenReserve?: number;
      callBudget?: number;
      synthesisCallReserve?: number;
      fallbackProviderId?: string;
      fallbackModelId?: string;
      status?: RoundtableStatus;
      goalTaskId?: string | null;
      latestArtifactId?: string | null;
    };
    expectedRevision?: number;
  }
  | {
    type: 'rtAddMember';
    roundtableId: string;
    botId: string;
    replaceBotId?: string;
    makeHost?: boolean;
    isolatedStateDir?: string | null;
    expectedRevision?: number;
  }
  | {
    type: 'rtRemoveMember';
    roundtableId: string;
    botId: string;
    newHostBotId?: string;
    expectedRevision?: number;
  }
  | {
    type: 'rtCreateRound';
    id: string;
    roundtableId: string;
    kind: 'full' | 'mention';
    stage: RoundtableRoundStage;
    plannedReviewPasses: number;
    hostBotId: string;
    userPrompt: string;
    targetBotId?: string | null;
    confirmedDecisions: string[];
    expectedRevision?: number;
  }
  | {
    type: 'rtCreateTurns';
    roundtableId: string;
    roundId: string;
    expectedRoundRevision?: number;
    turns: Array<{
      id: string;
      botId: string;
      memberSessionId: string;
      stage: RoundtableTurnStage;
      reviewPass: number;
      attempt: number;
      idempotencyKey: string;
      status: RoundtableTurnStatus;
      executionMode: RoundtableExecutionMode;
      harnessId: string;
      providerId: string;
      modelId: string;
    }>;
  }
  | {
    type: 'rtUpdateTurn';
    turnId: string;
    expectedStatuses?: RoundtableTurnStatus[];
    patch: {
      status?: RoundtableTurnStatus;
      harnessId?: string;
      providerId?: string;
      modelId?: string;
      externalSessionId?: string | null;
      sessionTurnId?: string | null;
      contentMarkdown?: string;
      summaryText?: string;
      errorMessage?: string | null;
      inputTokens?: number | null;
      outputTokens?: number | null;
      durationMs?: number;
      startedAt?: string | null;
      finishedAt?: string | null;
    };
  }
  | {
    type: 'rtTransitionRound';
    roundtableId: string;
    roundId: string;
    expectedRoundRevision: number;
    roundStage: RoundtableRoundStage;
    roundtableStatus: RoundtableStatus;
    pausedFromStage?: RoundtablePausedFromStage | null;
    reviewPass?: number;
    hostBotId?: string;
    disputeDigest?: string[];
    finishRound?: boolean;
    /** 为 false 时仅更新目标轮次自身，不改写圆桌当前状态；此外仓库层强制限制旧轮次不得改写最新轮的圆桌状态。 */
    updateRoundtableStatus?: boolean;
    cancelStatuses?: RoundtableTurnStatus[];
    cancelReason?: string;
  }
  | {
    type: 'rtSaveArtifact';
    id: string;
    roundtableId: string;
    roundId: string;
    expectedRoundRevision: number;
    sourceTurnId: string;
    title: string;
    markdown: string;
    consensus: string[];
    dissents: string[];
    acceptanceCriteria: string[];
  }
  | {
    type: 'rtConfirmArtifact';
    roundtableId: string;
    artifactId: string;
    confirmed: boolean;
  }
  | {
    type: 'rtLinkArtifactTask';
    roundtableId: string;
    artifactId: string;
    taskId: string;
  }
  | {
    type: 'rtReconcileAfterRestart';
  };

type RoundtableRow = Omit<BotRoundtable, 'archivedAt' | 'tokenBudget' | 'goalTaskId' | 'latestArtifactId'> & {
  archivedAt: string | null;
  tokenBudget: number | null;
  goalTaskId: string | null;
  latestArtifactId: string | null;
};

type MemberRow = {
  roundtableId: string;
  botId: string;
  role: 'host' | 'member';
  memberSessionId: string;
  isolatedStateDir: string | null;
  active: number;
  sortOrder: number;
  addedAt: string;
  removedAt: string | null;
  botName: string;
  botAvatar: string;
  botPurpose: string;
  botEnabled: number;
  botArchivedAt: string | null;
  botPermissionCap: PermissionCap;
  preferredHarnessId: string;
  modelId: string;
  providerId: string;
};

type RoundRow = {
  id: string;
  roundtableId: string;
  roundIndex: number;
  kind: 'full' | 'mention';
  stage: RoundtableRoundStage;
  pausedFromStage: RoundtablePausedFromStage | null;
  reviewPass: number;
  plannedReviewPasses: number;
  hostBotId: string;
  userPrompt: string;
  targetBotId: string | null;
  confirmedDecisionsJson: string;
  disputeDigestJson: string;
  revision: number;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number;
};

type TurnRow = {
  id: string;
  roundtableId: string;
  roundId: string;
  botId: string;
  botName: string | null;
  botAvatar: string | null;
  memberSessionId: string;
  stage: RoundtableTurnStage;
  reviewPass: number;
  attempt: number;
  idempotencyKey: string;
  status: RoundtableTurnStatus;
  executionMode: RoundtableExecutionMode;
  harnessId: string;
  providerId: string;
  modelId: string;
  externalSessionId: string | null;
  sessionTurnId: string | null;
  contentMarkdown: string;
  summaryText: string;
  errorMessage: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  durationMs: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
};

type ArtifactRow = {
  id: string;
  roundtableId: string;
  roundId: string;
  sourceTurnId: string;
  version: number;
  title: string;
  markdown: string;
  consensusJson: string;
  dissentsJson: string;
  acceptanceCriteriaJson: string;
  confirmedByUser: number;
  linkedTaskId: string | null;
  supersedesId: string | null;
  createdAt: string;
};

const roundtableSelect = `
  SELECT r.id, r.workspace_id AS workspaceId, w.name AS workspaceName, r.title, r.mode,
    r.planned_rounds AS plannedRounds, r.host_bot_id AS hostBotId,
    r.fallback_provider_id AS fallbackProviderId, r.fallback_model_id AS fallbackModelId,
    r.status, r.archived_at AS archivedAt, r.max_concurrency AS maxConcurrency,
    r.member_timeout_ms AS memberTimeoutMs, r.token_budget AS tokenBudget,
    r.synthesis_token_reserve AS synthesisTokenReserve, r.call_budget AS callBudget,
    r.synthesis_call_reserve AS synthesisCallReserve, r.goal_task_id AS goalTaskId,
    r.latest_artifact_id AS latestArtifactId, r.revision, r.created_at AS createdAt,
    r.updated_at AS updatedAt
  FROM bot_roundtables r
  JOIN workspaces w ON w.id = r.workspace_id
`;

export class BotRoundtableRepository {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  private assertRoundtableRevision(id: string, expectedRevision?: number): BotRoundtable {
    const current = this.get(id);
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new ApiError(40901, '圆桌状态已发生变化，请刷新后重试');
    }
    return current;
  }

  private createRoundtableMemberSession(
    botId: string,
    workspaceId: string,
    roundtableTitle: string,
    botName: string,
    botRevision: number,
    preferredHarnessId: string,
    modelId: string,
    providerId: string,
    modelSource: string,
  ): string {
    const session = this.store.createSession({
      workspaceId,
      scene: 'general',
      permissionMode: 'standard',
      title: `[圆桌] ${roundtableTitle} · ${botName}`,
      harnessId: preferredHarnessId || 'creaone-native',
    });
    const normalizedSource = (modelSource === 'native' || modelSource === 'creaone' || modelSource === 'default')
      ? modelSource
      : 'default';
    if (modelId || providerId || normalizedSource !== 'default') {
      this.store.setSessionHarness(
        session.id,
        preferredHarnessId || 'creaone-native',
        modelId || '',
        providerId || undefined,
        normalizedSource,
      );
    }
    this.store.run(
      `INSERT INTO bot_sessions(bot_id, session_id, kind, workspace_id, profile_revision, created_at)
       VALUES(?, ?, 'roundtable', ?, ?, ?)`,
      botId, session.id, workspaceId, botRevision, now(),
    );
    return session.id;
  }

  get(id: string): BotRoundtable {
    const row = this.store.get<RoundtableRow>(`${roundtableSelect} WHERE r.id=?`, id);
    if (!row) throw new ApiError(40401, '圆桌讨论不存在');
    return row;
  }

  members(roundtableId: string, includeInactive = false): BotRoundtableMember[] {
    const rows = this.store.all<MemberRow>(
      `SELECT m.roundtable_id AS roundtableId, m.bot_id AS botId, m.role,
         m.member_session_id AS memberSessionId, m.isolated_state_dir AS isolatedStateDir,
         m.active, m.sort_order AS sortOrder, m.added_at AS addedAt, m.removed_at AS removedAt,
         bp.name AS botName, bp.avatar AS botAvatar, bp.purpose AS botPurpose,
         bp.enabled AS botEnabled, bp.archived_at AS botArchivedAt,
         bp.permission_cap AS botPermissionCap, bp.preferred_harness_id AS preferredHarnessId,
         bp.model_id AS modelId, bp.provider_id AS providerId
       FROM bot_roundtable_members m
       JOIN bot_profiles bp ON bp.id = m.bot_id
       WHERE m.roundtable_id=? ${includeInactive ? '' : 'AND m.active=1'}
       ORDER BY m.sort_order ASC, m.added_at ASC`,
      roundtableId,
    );
    const turns = this.turnsByRoundtable(roundtableId);
    const byBot = new Map<string, BotRoundtableTurn[]>();
    for (const turn of turns) {
      const list = byBot.get(turn.botId) ?? [];
      list.push(turn);
      byBot.set(turn.botId, list);
    }
    return rows.map(row => {
      const botTurns = byBot.get(row.botId) ?? [];
      const latest = botTurns[botTurns.length - 1];
      let totalDurationMs = 0;
      let totalInputTokens = 0;
      let totalOutputTokens = 0;
      let hasKnown = false;
      let usageUnknown = false;
      let externalSessionId: string | null = null;
      for (const turn of botTurns) {
        totalDurationMs += turn.durationMs;
        if (turn.externalSessionId) externalSessionId = turn.externalSessionId;
        if (turn.status === 'succeeded') {
          if (turn.inputTokens !== null && turn.outputTokens !== null) {
            totalInputTokens += turn.inputTokens;
            totalOutputTokens += turn.outputTokens;
            hasKnown = true;
          } else {
            usageUnknown = true;
          }
        }
      }
      return {
        roundtableId: row.roundtableId,
        botId: row.botId,
        role: row.role,
        memberSessionId: row.memberSessionId,
        isolatedStateDir: row.isolatedStateDir,
        active: row.active === 1,
        sortOrder: row.sortOrder,
        addedAt: row.addedAt,
        removedAt: row.removedAt,
        botName: row.botName,
        botAvatar: row.botAvatar,
        botPurpose: row.botPurpose,
        botEnabled: row.botEnabled === 1 && !row.botArchivedAt,
        botPermissionCap: row.botPermissionCap,
        preferredHarnessId: row.preferredHarnessId,
        modelId: row.modelId,
        providerId: row.providerId,
        ...(latest ? { latestStatus: latest.status } : {}),
        externalSessionId,
        totalDurationMs,
        totalInputTokens: hasKnown ? totalInputTokens : null,
        totalOutputTokens: hasKnown ? totalOutputTokens : null,
        usageUnknown,
      };
    });
  }

  turnsByRoundtable(roundtableId: string): BotRoundtableTurn[] {
    return this.store.all<TurnRow>(
      `SELECT t.id, t.roundtable_id AS roundtableId, t.round_id AS roundId, t.bot_id AS botId,
         bp.name AS botName, bp.avatar AS botAvatar,
         t.member_session_id AS memberSessionId, t.stage, t.review_pass AS reviewPass,
         t.attempt, t.idempotency_key AS idempotencyKey, t.status, t.execution_mode AS executionMode,
         t.harness_id AS harnessId, t.provider_id AS providerId, t.model_id AS modelId,
         t.external_session_id AS externalSessionId, t.session_turn_id AS sessionTurnId,
         t.content_markdown AS contentMarkdown, t.summary_text AS summaryText,
         t.error_message AS errorMessage, t.input_tokens AS inputTokens, t.output_tokens AS outputTokens,
         t.duration_ms AS durationMs, t.started_at AS startedAt, t.finished_at AS finishedAt,
         t.created_at AS createdAt
       FROM bot_roundtable_turns t
       LEFT JOIN bot_profiles bp ON bp.id = t.bot_id
       WHERE t.roundtable_id=?
       ORDER BY t.created_at ASC, t.rowid ASC`,
      roundtableId,
    ).map(row => ({
      ...row,
      botName: row.botName ?? undefined,
      botAvatar: row.botAvatar ?? undefined,
    }));
  }

  turn(turnId: string): BotRoundtableTurn {
    const row = this.store.get<TurnRow>(
      `SELECT t.id, t.roundtable_id AS roundtableId, t.round_id AS roundId, t.bot_id AS botId,
         bp.name AS botName, bp.avatar AS botAvatar,
         t.member_session_id AS memberSessionId, t.stage, t.review_pass AS reviewPass,
         t.attempt, t.idempotency_key AS idempotencyKey, t.status, t.execution_mode AS executionMode,
         t.harness_id AS harnessId, t.provider_id AS providerId, t.model_id AS modelId,
         t.external_session_id AS externalSessionId, t.session_turn_id AS sessionTurnId,
         t.content_markdown AS contentMarkdown, t.summary_text AS summaryText,
         t.error_message AS errorMessage, t.input_tokens AS inputTokens, t.output_tokens AS outputTokens,
         t.duration_ms AS durationMs, t.started_at AS startedAt, t.finished_at AS finishedAt,
         t.created_at AS createdAt
       FROM bot_roundtable_turns t
       LEFT JOIN bot_profiles bp ON bp.id = t.bot_id
       WHERE t.id=?`,
      turnId,
    );
    if (!row) throw new ApiError(40401, '圆桌发言记录不存在');
    return { ...row, botName: row.botName ?? undefined, botAvatar: row.botAvatar ?? undefined };
  }

  round(roundId: string): BotRoundtableRound {
    const row = this.store.get<RoundRow>(
      `SELECT id, roundtable_id AS roundtableId, round_index AS roundIndex, kind, stage,
         paused_from_stage AS pausedFromStage, review_pass AS reviewPass,
         planned_review_passes AS plannedReviewPasses, host_bot_id AS hostBotId,
         user_prompt AS userPrompt, target_bot_id AS targetBotId,
         confirmed_decisions_json AS confirmedDecisionsJson,
         dispute_digest_json AS disputeDigestJson, revision,
         started_at AS startedAt, finished_at AS finishedAt, duration_ms AS durationMs
       FROM bot_roundtable_rounds WHERE id=?`,
      roundId,
    );
    if (!row) throw new ApiError(40401, '圆桌轮次不存在');
    const turns = this.turnsByRoundtable(row.roundtableId).filter(t => t.roundId === row.id);
    return {
      id: row.id,
      roundtableId: row.roundtableId,
      roundIndex: row.roundIndex,
      kind: row.kind,
      stage: row.stage,
      pausedFromStage: row.pausedFromStage,
      reviewPass: row.reviewPass,
      plannedReviewPasses: row.plannedReviewPasses,
      hostBotId: row.hostBotId,
      userPrompt: row.userPrompt,
      targetBotId: row.targetBotId,
      confirmedDecisions: parseList(row.confirmedDecisionsJson),
      disputeDigest: parseList(row.disputeDigestJson),
      revision: row.revision,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      durationMs: row.durationMs,
      turns,
    };
  }

  rounds(roundtableId: string): BotRoundtableRound[] {
    const rows = this.store.all<RoundRow>(
      `SELECT id, roundtable_id AS roundtableId, round_index AS roundIndex, kind, stage,
         paused_from_stage AS pausedFromStage, review_pass AS reviewPass,
         planned_review_passes AS plannedReviewPasses, host_bot_id AS hostBotId,
         user_prompt AS userPrompt, target_bot_id AS targetBotId,
         confirmed_decisions_json AS confirmedDecisionsJson,
         dispute_digest_json AS disputeDigestJson, revision,
         started_at AS startedAt, finished_at AS finishedAt, duration_ms AS durationMs
       FROM bot_roundtable_rounds
       WHERE roundtable_id=?
       ORDER BY round_index ASC`,
      roundtableId,
    );
    const allTurns = this.turnsByRoundtable(roundtableId);
    const byRound = new Map<string, BotRoundtableTurn[]>();
    for (const turn of allTurns) {
      const list = byRound.get(turn.roundId) ?? [];
      list.push(turn);
      byRound.set(turn.roundId, list);
    }
    return rows.map(row => ({
      id: row.id,
      roundtableId: row.roundtableId,
      roundIndex: row.roundIndex,
      kind: row.kind,
      stage: row.stage,
      pausedFromStage: row.pausedFromStage,
      reviewPass: row.reviewPass,
      plannedReviewPasses: row.plannedReviewPasses,
      hostBotId: row.hostBotId,
      userPrompt: row.userPrompt,
      targetBotId: row.targetBotId,
      confirmedDecisions: parseList(row.confirmedDecisionsJson),
      disputeDigest: parseList(row.disputeDigestJson),
      revision: row.revision,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      durationMs: row.durationMs,
      turns: byRound.get(row.id) ?? [],
    }));
  }

  artifacts(roundtableId: string): BotRoundtableArtifact[] {
    return this.store.all<ArtifactRow>(
      `SELECT id, roundtable_id AS roundtableId, round_id AS roundId, source_turn_id AS sourceTurnId,
         version, title, markdown, consensus_json AS consensusJson, dissents_json AS dissentsJson,
         acceptance_criteria_json AS acceptanceCriteriaJson, confirmed_by_user AS confirmedByUser,
         linked_task_id AS linkedTaskId, supersedes_id AS supersedesId, created_at AS createdAt
       FROM bot_roundtable_artifacts
       WHERE roundtable_id=?
       ORDER BY version ASC`,
      roundtableId,
    ).map(row => ({
      id: row.id,
      roundtableId: row.roundtableId,
      roundId: row.roundId,
      sourceTurnId: row.sourceTurnId,
      version: row.version,
      title: row.title,
      markdown: row.markdown,
      consensus: parseList(row.consensusJson),
      dissents: parseList(row.dissentsJson),
      acceptanceCriteria: parseList(row.acceptanceCriteriaJson),
      confirmedByUser: row.confirmedByUser === 1,
      linkedTaskId: row.linkedTaskId,
      supersedesId: row.supersedesId,
      createdAt: row.createdAt,
    }));
  }

  artifact(artifactId: string): BotRoundtableArtifact {
    const row = this.store.get<ArtifactRow>(
      `SELECT id, roundtable_id AS roundtableId, round_id AS roundId, source_turn_id AS sourceTurnId,
         version, title, markdown, consensus_json AS consensusJson, dissents_json AS dissentsJson,
         acceptance_criteria_json AS acceptanceCriteriaJson, confirmed_by_user AS confirmedByUser,
         linked_task_id AS linkedTaskId, supersedes_id AS supersedesId, created_at AS createdAt
       FROM bot_roundtable_artifacts WHERE id=?`,
      artifactId,
    );
    if (!row) throw new ApiError(40401, '方案版本不存在');
    return {
      id: row.id,
      roundtableId: row.roundtableId,
      roundId: row.roundId,
      sourceTurnId: row.sourceTurnId,
      version: row.version,
      title: row.title,
      markdown: row.markdown,
      consensus: parseList(row.consensusJson),
      dissents: parseList(row.dissentsJson),
      acceptanceCriteria: parseList(row.acceptanceCriteriaJson),
      confirmedByUser: row.confirmedByUser === 1,
      linkedTaskId: row.linkedTaskId,
      supersedesId: row.supersedesId,
      createdAt: row.createdAt,
    };
  }

  usageSummary(roundtable: BotRoundtable, turns?: BotRoundtableTurn[]): BotRoundtableUsageSummary {
    const allTurns = turns ?? this.turnsByRoundtable(roundtable.id);
    let callsUsed = 0;
    let inFlightCalls = 0;
    let knownInputTokens = 0;
    let knownOutputTokens = 0;
    let hasUnknownUsage = false;
    let totalDurationMs = 0;
    for (const turn of allTurns) {
      if (turn.status === 'running') {
        inFlightCalls += 1;
      } else if (['succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted'].includes(turn.status)) {
        if (turn.startedAt || turn.status === 'succeeded') callsUsed += 1;
      }
      totalDurationMs += turn.durationMs;
      if (turn.inputTokens !== null && turn.outputTokens !== null) {
        knownInputTokens += turn.inputTokens;
        knownOutputTokens += turn.outputTokens;
      } else if (turn.status === 'succeeded') {
        hasUnknownUsage = true;
      }
    }
    return {
      callsUsed,
      inFlightCalls,
      callBudget: roundtable.callBudget,
      discussionCallLimit: Math.max(0, roundtable.callBudget - roundtable.synthesisCallReserve),
      synthesisCallReserve: roundtable.synthesisCallReserve,
      knownInputTokens,
      knownOutputTokens,
      knownTotalTokens: knownInputTokens + knownOutputTokens,
      hasUnknownUsage,
      tokenBudget: roundtable.tokenBudget ?? null,
      synthesisTokenReserve: roundtable.synthesisTokenReserve,
      totalDurationMs,
    };
  }

  list(workspaceId?: string, includeArchived = false): BotRoundtableSummary[] {
    const filters: string[] = [];
    const params: string[] = [];
    if (workspaceId) {
      filters.push('r.workspace_id=?');
      params.push(workspaceId);
    }
    if (!includeArchived) {
      filters.push('r.archived_at IS NULL');
    }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const rows = this.store.all<RoundtableRow>(`${roundtableSelect} ${where} ORDER BY r.updated_at DESC`, ...params);
    return rows.map(row => {
      const members = this.members(row.id, false);
      const turns = this.turnsByRoundtable(row.id);
      const roundCountRow = this.store.get<{ count: number }>(
        'SELECT count(*) AS count FROM bot_roundtable_rounds WHERE roundtable_id=?', row.id,
      );
      const latestVerRow = this.store.get<{ ver: number | null }>(
        'SELECT max(version) AS ver FROM bot_roundtable_artifacts WHERE roundtable_id=?', row.id,
      );
      return {
        ...row,
        members,
        roundCount: roundCountRow?.count ?? 0,
        latestArtifactVersion: latestVerRow?.ver ?? null,
        usage: this.usageSummary(row, turns),
      };
    });
  }

  detail(id: string): BotRoundtableDetail {
    const base = this.get(id);
    const members = this.members(id, false);
    const rounds = this.rounds(id);
    const artifacts = this.artifacts(id);
    const turns = rounds.flatMap(r => r.turns);
    return {
      ...base,
      members,
      roundCount: rounds.length,
      latestArtifactVersion: artifacts.length ? artifacts[artifacts.length - 1].version : null,
      usage: this.usageSummary(base, turns),
      rounds,
      artifacts,
    };
  }

  execute(op: BotRoundtableWriteOp): unknown {
    switch (op.type) {
      case 'rtCreate':
        return this.store.transaction(() => {
          const timestamp = now();
          this.store.run(
            `INSERT INTO bot_roundtables(
               id, workspace_id, title, mode, planned_rounds, host_bot_id,
               fallback_provider_id, fallback_model_id, status, archived_at,
               max_concurrency, member_timeout_ms, token_budget, synthesis_token_reserve,
               call_budget, synthesis_call_reserve, goal_task_id, latest_artifact_id,
               revision, created_at, updated_at
             ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'idle', NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, 1, ?, ?)`,
            op.id, op.workspaceId, op.title, op.mode, op.plannedRounds, op.hostBotId,
            op.fallbackProviderId, op.fallbackModelId, op.maxConcurrency, op.memberTimeoutMs,
            op.tokenBudget, op.synthesisTokenReserve, op.callBudget, op.synthesisCallReserve,
            timestamp, timestamp,
          );
          for (const member of op.members) {
            const bot = this.store.get<{
              name: string; revision: number; preferredHarnessId: string;
              modelId: string; providerId: string; modelSource: string;
            }>(
              `SELECT name, revision, preferred_harness_id AS preferredHarnessId,
                 model_id AS modelId, provider_id AS providerId, model_source AS modelSource
               FROM bot_profiles WHERE id=? AND archived_at IS NULL`,
              member.botId,
            );
            if (!bot) throw new ApiError(40401, `Bot 不存在或已归档：${member.botId}`);
            const memberSessionId = this.createRoundtableMemberSession(
              member.botId, op.workspaceId, op.title, bot.name, bot.revision,
              bot.preferredHarnessId, bot.modelId, bot.providerId, bot.modelSource,
            );
            this.store.run(
              `INSERT INTO bot_roundtable_members(
                 roundtable_id, bot_id, role, member_session_id, isolated_state_dir,
                 active, sort_order, added_at, removed_at
               ) VALUES(?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
              op.id, member.botId, member.role, memberSessionId,
              member.isolatedStateDir ?? null, member.sortOrder, timestamp,
            );
          }
          return this.detail(op.id);
        });

      case 'rtUpdate':
        return this.store.transaction(() => {
          const current = this.assertRoundtableRevision(op.id, op.expectedRevision);
          const timestamp = now();
          const p = op.patch;
          const nextArchived = p.archived === undefined
            ? current.archivedAt ?? null
            : (p.archived ? (current.archivedAt ?? timestamp) : null);
          const nextHost = p.hostBotId ?? current.hostBotId;
          if (p.hostBotId && p.hostBotId !== current.hostBotId) {
            const exists = this.store.get<{ botId: string }>(
              'SELECT bot_id AS botId FROM bot_roundtable_members WHERE roundtable_id=? AND bot_id=? AND active=1',
              op.id, p.hostBotId,
            );
            if (!exists) throw new ApiError(40001, '指定的主持 Bot 不在当前活跃成员列表中');
            this.store.run(
              "UPDATE bot_roundtable_members SET role=CASE WHEN bot_id=? THEN 'host' ELSE 'member' END WHERE roundtable_id=? AND active=1",
              p.hostBotId, op.id,
            );
          }
          this.store.run(
            `UPDATE bot_roundtables SET
               title=?, archived_at=?, host_bot_id=?, mode=?, planned_rounds=?,
               max_concurrency=?, member_timeout_ms=?, token_budget=?,
               synthesis_token_reserve=?, call_budget=?, synthesis_call_reserve=?,
               fallback_provider_id=?, fallback_model_id=?, status=?,
               goal_task_id=?, latest_artifact_id=?, revision=revision+1, updated_at=?
             WHERE id=? AND revision=?`,
            p.title ?? current.title,
            nextArchived,
            nextHost,
            p.mode ?? current.mode,
            p.plannedRounds ?? current.plannedRounds,
            p.maxConcurrency ?? current.maxConcurrency,
            p.memberTimeoutMs ?? current.memberTimeoutMs,
            p.tokenBudget === undefined ? (current.tokenBudget ?? null) : p.tokenBudget,
            p.synthesisTokenReserve ?? current.synthesisTokenReserve,
            p.callBudget ?? current.callBudget,
            p.synthesisCallReserve ?? current.synthesisCallReserve,
            p.fallbackProviderId ?? current.fallbackProviderId,
            p.fallbackModelId ?? current.fallbackModelId,
            p.status ?? current.status,
            p.goalTaskId === undefined ? (current.goalTaskId ?? null) : p.goalTaskId,
            p.latestArtifactId === undefined ? (current.latestArtifactId ?? null) : p.latestArtifactId,
            timestamp,
            op.id, current.revision,
          );
          return this.detail(op.id);
        });

      case 'rtAddMember':
        return this.store.transaction(() => {
          const current = this.assertRoundtableRevision(op.roundtableId, op.expectedRevision);
          const timestamp = now();
          const activeMembers = this.members(op.roundtableId, false);
          if (op.replaceBotId) {
            this.store.run(
              'UPDATE bot_roundtable_members SET active=0, removed_at=? WHERE roundtable_id=? AND bot_id=? AND active=1',
              timestamp, op.roundtableId, op.replaceBotId,
            );
          } else if (activeMembers.length >= 5) {
            throw new ApiError(40001, '圆桌讨论最多支持 5 个活跃成员');
          }
          const existing = this.store.get<{ botId: string; active: number }>(
            'SELECT bot_id AS botId, active FROM bot_roundtable_members WHERE roundtable_id=? AND bot_id=?',
            op.roundtableId, op.botId,
          );
          const role: 'host' | 'member' = (op.makeHost || (op.replaceBotId && current.hostBotId === op.replaceBotId))
            ? 'host' : 'member';
          if (existing) {
            if (existing.active === 1) throw new ApiError(40901, '该 Bot 已在当前圆桌中');
            this.store.run(
              'UPDATE bot_roundtable_members SET active=1, removed_at=NULL, role=? WHERE roundtable_id=? AND bot_id=?',
              role, op.roundtableId, op.botId,
            );
          } else {
            const bot = this.store.get<{
              name: string; revision: number; preferredHarnessId: string;
              modelId: string; providerId: string; modelSource: string;
            }>(
              `SELECT name, revision, preferred_harness_id AS preferredHarnessId,
                 model_id AS modelId, provider_id AS providerId, model_source AS modelSource
               FROM bot_profiles WHERE id=? AND archived_at IS NULL`,
              op.botId,
            );
            if (!bot) throw new ApiError(40401, 'Bot 不存在或已归档');
            const memberSessionId = this.createRoundtableMemberSession(
              op.botId, current.workspaceId, current.title, bot.name, bot.revision,
              bot.preferredHarnessId, bot.modelId, bot.providerId, bot.modelSource,
            );
            const maxOrder = this.store.get<{ maxOrder: number | null }>(
              'SELECT max(sort_order) AS maxOrder FROM bot_roundtable_members WHERE roundtable_id=?',
              op.roundtableId,
            )?.maxOrder ?? -1;
            this.store.run(
              `INSERT INTO bot_roundtable_members(
                 roundtable_id, bot_id, role, member_session_id, isolated_state_dir,
                 active, sort_order, added_at, removed_at
               ) VALUES(?, ?, ?, ?, ?, 1, ?, ?, NULL)`,
              op.roundtableId, op.botId, role, memberSessionId, op.isolatedStateDir ?? null,
              maxOrder + 1, timestamp,
            );
          }
          let nextHost = current.hostBotId;
          if (role === 'host') {
            nextHost = op.botId;
            this.store.run(
              "UPDATE bot_roundtable_members SET role=CASE WHEN bot_id=? THEN 'host' ELSE 'member' END WHERE roundtable_id=? AND active=1",
              op.botId, op.roundtableId,
            );
          }
          this.store.run(
            'UPDATE bot_roundtables SET host_bot_id=?, revision=revision+1, updated_at=? WHERE id=? AND revision=?',
            nextHost, timestamp, op.roundtableId, current.revision,
          );
          return this.detail(op.roundtableId);
        });

      case 'rtRemoveMember':
        return this.store.transaction(() => {
          const current = this.assertRoundtableRevision(op.roundtableId, op.expectedRevision);
          const activeMembers = this.members(op.roundtableId, false);
          if (!activeMembers.some(m => m.botId === op.botId)) {
            throw new ApiError(40401, '该成员不在活跃圆桌列表中');
          }
          if (activeMembers.length <= 2) {
            throw new ApiError(40001, '圆桌讨论至少保留 2 个活跃成员');
          }
          let nextHost = current.hostBotId;
          if (current.hostBotId === op.botId) {
            const candidate = op.newHostBotId && op.newHostBotId !== op.botId
              ? activeMembers.find(m => m.botId === op.newHostBotId)
              : activeMembers.find(m => m.botId !== op.botId);
            if (!candidate) throw new ApiError(40001, '移除主持 Bot 时必须指定新的主持成员');
            nextHost = candidate.botId;
          }
          const timestamp = now();
          this.store.run(
            'UPDATE bot_roundtable_members SET active=0, removed_at=? WHERE roundtable_id=? AND bot_id=?',
            timestamp, op.roundtableId, op.botId,
          );
          this.store.run(
            "UPDATE bot_roundtable_members SET role=CASE WHEN bot_id=? THEN 'host' ELSE 'member' END WHERE roundtable_id=? AND active=1",
            nextHost, op.roundtableId,
          );
          this.store.run(
            'UPDATE bot_roundtables SET host_bot_id=?, revision=revision+1, updated_at=? WHERE id=? AND revision=?',
            nextHost, timestamp, op.roundtableId, current.revision,
          );
          return this.detail(op.roundtableId);
        });

      case 'rtCreateRound':
        return this.store.transaction(() => {
          const current = this.assertRoundtableRevision(op.roundtableId, op.expectedRevision);
          const timestamp = now();
          const maxIndex = this.store.get<{ maxIdx: number | null }>(
            'SELECT max(round_index) AS maxIdx FROM bot_roundtable_rounds WHERE roundtable_id=?',
            op.roundtableId,
          )?.maxIdx ?? 0;
          const nextIndex = maxIndex + 1;
          this.store.run(
            `INSERT INTO bot_roundtable_rounds(
               id, roundtable_id, round_index, kind, stage, paused_from_stage,
               review_pass, planned_review_passes, host_bot_id, user_prompt,
               target_bot_id, confirmed_decisions_json, dispute_digest_json,
               revision, started_at, finished_at, duration_ms
             ) VALUES(?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?, '[]', 1, ?, NULL, 0)`,
            op.id, op.roundtableId, nextIndex, op.kind, op.stage,
            op.plannedReviewPasses, op.hostBotId, op.userPrompt, op.targetBotId ?? null,
            JSON.stringify(op.confirmedDecisions), timestamp,
          );
          const nextStatus: RoundtableStatus = op.kind === 'mention'
            ? (current.status === 'idle' ? 'completed' : current.status)
            : (op.stage === 'proposing' ? 'proposing' : current.status);
          this.store.run(
            'UPDATE bot_roundtables SET status=?, revision=revision+1, updated_at=? WHERE id=? AND revision=?',
            nextStatus, timestamp, op.roundtableId, current.revision,
          );
          return this.round(op.id);
        });

      case 'rtCreateTurns':
        return this.store.transaction(() => {
          if (op.expectedRoundRevision !== undefined) {
            const round = this.round(op.roundId);
            if (round.revision !== op.expectedRoundRevision) {
              throw new ApiError(40901, '圆桌轮次状态已变更，跳过过期派发');
            }
          }
          const timestamp = now();
          const created: BotRoundtableTurn[] = [];
          for (const turn of op.turns) {
            const existing = this.store.get<{ id: string }>(
              'SELECT id FROM bot_roundtable_turns WHERE idempotency_key=?',
              turn.idempotencyKey,
            );
            if (existing) {
              created.push(this.turn(existing.id));
              continue;
            }
            this.store.run(
              `INSERT INTO bot_roundtable_turns(
                 id, roundtable_id, round_id, bot_id, member_session_id,
                 stage, review_pass, attempt, idempotency_key, status,
                 execution_mode, harness_id, provider_id, model_id,
                 external_session_id, session_turn_id, content_markdown, summary_text,
                 error_message, input_tokens, output_tokens, duration_ms,
                 started_at, finished_at, created_at
               ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '', '', NULL, NULL, NULL, 0, NULL, NULL, ?)`,
              turn.id, op.roundtableId, op.roundId, turn.botId, turn.memberSessionId,
              turn.stage, turn.reviewPass, turn.attempt, turn.idempotencyKey, turn.status,
              turn.executionMode, turn.harnessId, turn.providerId, turn.modelId, timestamp,
            );
            created.push(this.turn(turn.id));
          }
          this.store.run('UPDATE bot_roundtables SET updated_at=? WHERE id=?', timestamp, op.roundtableId);
          return created;
        });

      case 'rtUpdateTurn':
        return this.store.transaction(() => {
          const current = this.turn(op.turnId);
          if (op.expectedStatuses && !op.expectedStatuses.includes(current.status)) {
            return { updated: false, turn: current };
          }
          const p = op.patch;
          this.store.run(
            `UPDATE bot_roundtable_turns SET
               status=?, harness_id=?, provider_id=?, model_id=?,
               external_session_id=?, session_turn_id=?, content_markdown=?,
               summary_text=?, error_message=?, input_tokens=?, output_tokens=?,
               duration_ms=?, started_at=?, finished_at=?
             WHERE id=?`,
            p.status ?? current.status,
            p.harnessId ?? current.harnessId,
            p.providerId ?? current.providerId,
            p.modelId ?? current.modelId,
            p.externalSessionId === undefined ? (current.externalSessionId ?? null) : p.externalSessionId,
            p.sessionTurnId === undefined ? (current.sessionTurnId ?? null) : p.sessionTurnId,
            p.contentMarkdown ?? current.contentMarkdown,
            p.summaryText ?? current.summaryText,
            p.errorMessage === undefined ? (current.errorMessage ?? null) : p.errorMessage,
            p.inputTokens === undefined ? current.inputTokens : p.inputTokens,
            p.outputTokens === undefined ? current.outputTokens : p.outputTokens,
            p.durationMs ?? current.durationMs,
            p.startedAt === undefined ? (current.startedAt ?? null) : p.startedAt,
            p.finishedAt === undefined ? (current.finishedAt ?? null) : p.finishedAt,
            op.turnId,
          );
          this.store.run('UPDATE bot_roundtables SET updated_at=? WHERE id=?', now(), current.roundtableId);
          return { updated: true, turn: this.turn(op.turnId) };
        });

      case 'rtTransitionRound':
        return this.store.transaction(() => {
          const round = this.round(op.roundId);
          if (round.revision !== op.expectedRoundRevision) {
            return { transitioned: false, round };
          }
          const timestamp = now();
          if (op.cancelStatuses?.length) {
            const placeholders = op.cancelStatuses.map(() => '?').join(',');
            this.store.run(
              `UPDATE bot_roundtable_turns
               SET status='cancelled', error_message=coalesce(?, error_message), finished_at=coalesce(finished_at, ?)
               WHERE round_id=? AND status IN (${placeholders})`,
              op.cancelReason ?? '轮次状态切换，已取消未完成调用', timestamp, op.roundId, ...op.cancelStatuses,
            );
          }
          const finishedAt = op.finishRound ? timestamp : round.finishedAt ?? null;
          const durationMs = op.finishRound
            ? Math.max(0, Date.now() - Date.parse(round.startedAt))
            : round.durationMs;
          const res = this.store.run(
            `UPDATE bot_roundtable_rounds SET
               stage=?, paused_from_stage=?, review_pass=?, host_bot_id=?,
               dispute_digest_json=?, finished_at=?, duration_ms=?, revision=revision+1
             WHERE id=? AND revision=?`,
            op.roundStage,
            op.pausedFromStage === undefined ? (round.pausedFromStage ?? null) : op.pausedFromStage,
            op.reviewPass ?? round.reviewPass,
            op.hostBotId ?? round.hostBotId,
            op.disputeDigest ? JSON.stringify(op.disputeDigest) : JSON.stringify(round.disputeDigest),
            finishedAt,
            durationMs,
            op.roundId, op.expectedRoundRevision,
          );
          if (Number(res.changes) === 0) return { transitioned: false, round: this.round(op.roundId) };
          // 硬不变量：只有最新一轮才允许改写圆桌当前状态；旧轮（如滞后完成的旧追问）只能更新自身记录。
          const latestRound = this.store.get<{ id: string }>(
            'SELECT id FROM bot_roundtable_rounds WHERE roundtable_id=? ORDER BY round_index DESC LIMIT 1',
            op.roundtableId,
          );
          const isLatestRound = !latestRound || latestRound.id === op.roundId;
          if (op.updateRoundtableStatus !== false && isLatestRound) {
            this.store.run(
              'UPDATE bot_roundtables SET status=?, host_bot_id=?, revision=revision+1, updated_at=? WHERE id=?',
              op.roundtableStatus, op.hostBotId ?? round.hostBotId, timestamp, op.roundtableId,
            );
          } else {
            this.store.run('UPDATE bot_roundtables SET updated_at=? WHERE id=?', timestamp, op.roundtableId);
          }
          return { transitioned: true, round: this.round(op.roundId) };
        });

      case 'rtSaveArtifact':
        return this.store.transaction(() => {
          const round = this.round(op.roundId);
          if (round.revision !== op.expectedRoundRevision) {
            return { saved: false, artifact: null };
          }
          const latestRound = this.store.get<{ id: string }>(
            'SELECT id FROM bot_roundtable_rounds WHERE roundtable_id=? ORDER BY round_index DESC LIMIT 1',
            op.roundtableId,
          );
          if (latestRound && latestRound.id !== op.roundId) {
            return { saved: false, artifact: null };
          }
          const timestamp = now();
          // 幂等保护：同一个主持定稿 turn 绝不重复创建方案版本（例如暂停后恢复或并发收尾）。
          const existing = this.store.get<{ id: string }>(
            'SELECT id FROM bot_roundtable_artifacts WHERE roundtable_id=? AND source_turn_id=? LIMIT 1',
            op.roundtableId, op.sourceTurnId,
          );
          let artifactId = existing?.id;
          if (!artifactId) {
            const prev = this.store.get<{ id: string; version: number }>(
              'SELECT id, version FROM bot_roundtable_artifacts WHERE roundtable_id=? ORDER BY version DESC LIMIT 1',
              op.roundtableId,
            );
            const nextVersion = (prev?.version ?? 0) + 1;
            artifactId = op.id;
            this.store.run(
              `INSERT INTO bot_roundtable_artifacts(
                 id, roundtable_id, round_id, source_turn_id, version, title, markdown,
                 consensus_json, dissents_json, acceptance_criteria_json,
                 confirmed_by_user, linked_task_id, supersedes_id, created_at
               ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
              artifactId, op.roundtableId, op.roundId, op.sourceTurnId, nextVersion, op.title, op.markdown,
              JSON.stringify(op.consensus), JSON.stringify(op.dissents), JSON.stringify(op.acceptanceCriteria),
              prev?.id ?? null, timestamp,
            );
          }
          const durationMs = Math.max(0, Date.now() - Date.parse(round.startedAt));
          this.store.run(
            `UPDATE bot_roundtable_rounds SET stage='completed', paused_from_stage=NULL, finished_at=?, duration_ms=?, revision=revision+1
             WHERE id=? AND revision=?`,
            timestamp, durationMs, op.roundId, op.expectedRoundRevision,
          );
          this.store.run(
            `UPDATE bot_roundtables SET status='completed', latest_artifact_id=?, revision=revision+1, updated_at=?
             WHERE id=?`,
            artifactId, timestamp, op.roundtableId,
          );
          return { saved: true, artifact: this.artifact(artifactId) };
        });

      case 'rtConfirmArtifact':
        return this.store.transaction(() => {
          const artifact = this.artifact(op.artifactId);
          if (artifact.roundtableId !== op.roundtableId) {
            throw new ApiError(40401, '方案版本不属于该圆桌讨论');
          }
          this.store.run(
            'UPDATE bot_roundtable_artifacts SET confirmed_by_user=? WHERE id=?',
            op.confirmed ? 1 : 0, op.artifactId,
          );
          this.store.run(
            'UPDATE bot_roundtables SET revision=revision+1, updated_at=? WHERE id=?',
            now(), op.roundtableId,
          );
          return this.artifact(op.artifactId);
        });

      case 'rtLinkArtifactTask':
        return this.store.transaction(() => {
          const artifact = this.artifact(op.artifactId);
          if (artifact.roundtableId !== op.roundtableId) {
            throw new ApiError(40401, '方案版本不属于该圆桌讨论');
          }
          this.store.run(
            'UPDATE bot_roundtable_artifacts SET linked_task_id=? WHERE id=?',
            op.taskId, op.artifactId,
          );
          this.store.run(
            'UPDATE bot_roundtables SET goal_task_id=coalesce(goal_task_id, ?), revision=revision+1, updated_at=? WHERE id=?',
            op.taskId, now(), op.roundtableId,
          );
          return this.artifact(op.artifactId);
        });

      case 'rtReconcileAfterRestart':
        return this.store.transaction(() => {
          const timestamp = now();
          const interruptedTurns = this.store.run(
            `UPDATE bot_roundtable_turns
             SET status='interrupted',
                 error_message='应用重启，原运行中调用已中断；已完成结果已保留，请手动重试或跳过。',
                 finished_at=coalesce(finished_at, ?)
             WHERE status IN ('running', 'queued')`,
            timestamp,
          );
          const interruptedRounds = this.store.run(
            `UPDATE bot_roundtable_rounds
             SET stage='interrupted', paused_from_stage=NULL, revision=revision+1
             WHERE stage IN ('proposing', 'reviewing', 'synthesizing')`,
          );
          const interruptedRoundtables = this.store.run(
            `UPDATE bot_roundtables
             SET status='interrupted', revision=revision+1, updated_at=?
             WHERE status IN ('proposing', 'reviewing', 'synthesizing')`,
            timestamp,
          );
          return {
            interruptedTurns: Number(interruptedTurns.changes),
            interruptedRounds: Number(interruptedRounds.changes),
            interruptedRoundtables: Number(interruptedRoundtables.changes),
          };
        });
    }
    const exhaustive: never = op;
    throw new Error(`未处理的圆桌写操作：${(exhaustive as { type?: string }).type ?? 'unknown'}`);
  }
}

export function newRoundtableId(prefix = 'rt') {
  return `${prefix}-${randomUUID()}`;
}
