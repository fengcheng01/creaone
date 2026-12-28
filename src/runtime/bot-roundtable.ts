import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { generateText, streamText } from 'ai';
import { ApiError, apiError } from '../shared/errors.ts';
import {
  extractArtifactSections,
  extractDisputeDigest,
  extractStructuredSummary,
  type BotRoundtableArtifact,
  type BotRoundtableDetail,
  type BotRoundtableMember,
  type BotRoundtableRound,
  type BotRoundtableSummary,
  type BotRoundtableTurn,
  type CreateRoundtableInput,
  type RoundtableControlInput,
  type RoundtableCreateTaskInput,
  type RoundtableMemberAddInput,
  type RoundtableMemberRemoveInput,
  type RoundtableMessageInput,
  type RoundtableMode,
  type RoundtablePausedFromStage,
  type RoundtableTurnDeltaPayload,
  type RoundtableTurnStage,
  type UpdateRoundtableInput,
} from '../shared/bot-roundtable.ts';
import type { StreamEvents } from '../shared/contract.ts';
import type { ProjectControlUpdatedPayload, ProjectTask } from '../shared/project-control.ts';
import type { Store } from '../storage/db.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { DatabaseWriteOp } from '../storage/database-write-worker.ts';
import {
  BotRoundtableRepository,
  newRoundtableId,
  type BotRoundtableWriteOp,
} from '../storage/bot-roundtable-repository.ts';
import { buildBotIdentityContext, buildMemoryContext } from './memory-context.ts';
import type { BotBudgetController, BotBudgetReservation } from './bot-budget.ts';
import type { HarnessRegistry } from './harnesses/registry.ts';
import type { SessionRouter } from './harnesses/session-router.ts';
import type { Models } from './models.ts';
import type { ProjectControlService } from './project-control.ts';

const now = () => new Date().toISOString();
const ACTIVE_ROUNDTABLE_STATUSES = new Set(['proposing', 'reviewing', 'synthesizing']);
/** 在途成员调用的保守 Token 估算，用于在并发派发时保护定稿预留额度。 */
const ESTIMATED_IN_FLIGHT_TOKENS_PER_CALL = 2_500;
const LIGHT_CONSULT_MAX_OUTPUT_TOKENS = 1_536;
const STREAM_DELTA_FLUSH_MS = 60;

class RoundtableCancelledError extends Error {
  constructor(message = '调用已取消') {
    super(message);
    this.name = 'RoundtableCancelledError';
  }
}

export interface BotRoundtableServiceOptions {
  home: string;
  store: Store;
  writer?: DatabaseWriter;
  agent: SessionRouter;
  registry: HarnessRegistry;
  models?: Models;
  projectControl: ProjectControlService;
  budget: BotBudgetController;
  signal: AbortSignal;
  broadcast?: (payload: ProjectControlUpdatedPayload) => void;
  emitDelta?: (payload: RoundtableTurnDeltaPayload) => void;
}

type ActiveTurnExecution = {
  turnId: string;
  roundtableId: string;
  roundId: string;
  botId: string;
  stage: RoundtableTurnStage;
  memberSessionId: string;
  controller: AbortController;
  sessionTurnId?: string;
  promise: Promise<void>;
};

type TurnStreamState = {
  roundtableId: string;
  roundId: string;
  turnId: string;
  botId: string;
  stage: RoundtableTurnStage;
  sessionTurnId?: string;
  pendingDelta: string;
  fullText: string;
  sentFirst: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

export class BotRoundtableService {
  readonly repository: BotRoundtableRepository;
  private readonly home: string;
  private readonly store: Store;
  private readonly writer?: DatabaseWriter;
  private readonly agent: SessionRouter;
  private readonly registry: HarnessRegistry;
  private readonly models?: Models;
  private readonly projectControl: ProjectControlService;
  private readonly budget: BotBudgetController;
  private readonly signal: AbortSignal;
  private readonly broadcast?: (payload: ProjectControlUpdatedPayload) => void;
  private readonly emitDelta?: (payload: RoundtableTurnDeltaPayload) => void;
  private readonly activeTurns = new Map<string, ActiveTurnExecution>();
  private readonly streamByTurn = new Map<string, TurnStreamState>();
  private readonly streamBySession = new Map<string, TurnStreamState>();
  private readonly pumping = new Map<string, Promise<void>>();
  private readonly pumpAgain = new Set<string>();
  private disposed = false;

  constructor(options: BotRoundtableServiceOptions) {
    this.home = options.home;
    this.store = options.store;
    this.writer = options.writer;
    this.agent = options.agent;
    this.registry = options.registry;
    this.models = options.models;
    this.projectControl = options.projectControl;
    this.budget = options.budget;
    this.signal = options.signal;
    this.broadcast = options.broadcast;
    this.emitDelta = options.emitDelta;
    this.repository = new BotRoundtableRepository(options.store);
  }

  private async write<T = unknown>(op: BotRoundtableWriteOp): Promise<T> {
    if (this.writer) return this.writer.run<T>(op as DatabaseWriteOp);
    return this.repository.execute(op) as T;
  }

  private notify(
    action: ProjectControlUpdatedPayload['action'],
    roundtableId: string,
    extra?: { workspaceId?: string; roundId?: string; revision?: number },
  ) {
    try {
      this.broadcast?.({
        entity: 'roundtable',
        action,
        id: roundtableId,
        roundtableId,
        ...extra,
        at: now(),
      });
    } catch {
      // 通知异常不得影响已提交状态。
    }
  }

  async start() {
    const recovered = await this.write<{
      interruptedTurns: number;
      interruptedRounds: number;
      interruptedRoundtables: number;
    }>({ type: 'rtReconcileAfterRestart' });
    if ((recovered?.interruptedRoundtables ?? 0) > 0) {
      this.notify('status_changed', 'reconciled');
    }
  }

  dispose() {
    this.disposed = true;
    for (const active of this.activeTurns.values()) {
      active.controller.abort();
      if (active.sessionTurnId) {
        void this.agent.abort(active.memberSessionId, active.sessionTurnId).catch(() => {});
      }
    }
    for (const state of this.streamByTurn.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.streamByTurn.clear();
    this.streamBySession.clear();
  }

  /** 接收底层会话事件流中的 text_delta，节流转发为圆桌成员逐字流式增量。 */
  onSessionStreamEvent<K extends keyof StreamEvents>(type: K, data: StreamEvents[K]) {
    if (this.disposed || type !== 'text_delta') return;
    const payload = data as StreamEvents['text_delta'];
    if (!payload?.sessionId || typeof payload.delta !== 'string' || !payload.delta) return;
    const state = this.streamBySession.get(payload.sessionId);
    if (!state) return;
    if (state.sessionTurnId && payload.turnId && state.sessionTurnId !== payload.turnId) return;
    this.pushTurnDelta(state.turnId, payload.delta);
  }

  private registerTurnStream(exec: ActiveTurnExecution) {
    const state: TurnStreamState = {
      roundtableId: exec.roundtableId,
      roundId: exec.roundId,
      turnId: exec.turnId,
      botId: exec.botId,
      stage: exec.stage,
      pendingDelta: '',
      fullText: '',
      sentFirst: false,
    };
    this.streamByTurn.set(exec.turnId, state);
    this.streamBySession.set(exec.memberSessionId, state);
    return state;
  }

  private pushTurnDelta(turnId: string, delta: string) {
    if (!delta || !this.emitDelta || this.disposed) return;
    const state = this.streamByTurn.get(turnId);
    if (!state) return;
    state.pendingDelta += delta;
    state.fullText += delta;
    if (!state.sentFirst) {
      state.sentFirst = true;
      this.flushTurnDelta(turnId, false);
      return;
    }
    if (!state.timer) {
      state.timer = setTimeout(() => {
        state.timer = undefined;
        this.flushTurnDelta(turnId, false);
      }, STREAM_DELTA_FLUSH_MS);
      state.timer.unref?.();
    }
  }

  private flushTurnDelta(turnId: string, done: boolean) {
    const state = this.streamByTurn.get(turnId);
    if (!state) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (this.emitDelta && (state.pendingDelta || done)) {
      const delta = state.pendingDelta;
      state.pendingDelta = '';
      try {
        this.emitDelta({
          roundtableId: state.roundtableId,
          roundId: state.roundId,
          turnId: state.turnId,
          botId: state.botId,
          stage: state.stage,
          delta,
          content: state.fullText,
          done,
          at: now(),
        });
      } catch {
        // 流式广播异常不得影响核心状态落盘。
      }
    }
    if (done) {
      this.streamByTurn.delete(turnId);
      for (const [sessionId, mapped] of this.streamBySession) {
        if (mapped.turnId === turnId) this.streamBySession.delete(sessionId);
      }
    }
  }

  private isHarnessReadOnlyVerified(harnessId: string): boolean {
    const cached = this.registry.cachedInfo?.(harnessId);
    const adapter = this.registry.has(harnessId) ? this.registry.get(harnessId) : undefined;
    const capabilities = cached?.capabilities ?? adapter?.capabilities;
    return capabilities?.enforcedReadOnly === true && capabilities?.writesBypassApproval !== true;
  }

  private validateMemberEligibility(botId: string, workspaceId: string, mode: RoundtableMode) {
    const bot = this.projectControl.bot(botId);
    if (!bot.enabled || bot.archivedAt) {
      throw new ApiError(40301, `Bot「${bot.name}」已停用或归档，不能加入圆桌`);
    }
    if (!this.projectControl.repository.botCanAccessWorkspace(bot, workspaceId)) {
      throw new ApiError(40301, `Bot「${bot.name}」未获准访问所选工作空间，禁止因入群扩大权限`);
    }
    if (mode === 'deep') {
      const targetHarness = bot.preferredHarnessId || 'creaone-native';
      if (!bot.allowedHarnesses.includes(targetHarness)) {
        throw new ApiError(40301, `Bot「${bot.name}」的首选引擎「${targetHarness}」不在其授权引擎池内`);
      }
      if (!this.isHarnessReadOnlyVerified(targetHarness)) {
        throw new ApiError(
          40301,
          `Bot「${bot.name}」所用引擎「${targetHarness}」尚未通过真实只读保护验收，深度只读圆桌暂不支持（可改用轻量咨询模式）`,
        );
      }
    }
    return bot;
  }

  private resolveLightModelSelection(
    bot: ReturnType<ProjectControlService['bot']>,
    fallbackProviderId?: string,
    fallbackModelId?: string,
  ) {
    if (!this.models) {
      throw new ApiError(40901, '当前环境未配置 CreaOne 内置模型，无法执行轻量咨询模式');
    }
    // 优先尝试 Bot 自身配置的内置模型；外部引擎 Bot 的原生模型名不在内置池时，回退到圆桌指定模型或全局默认内置模型。
    if (bot.preferredHarnessId === 'creaone-native' && (bot.providerId || bot.modelId)) {
      try {
        return this.models.select(bot.providerId || undefined, bot.modelId || undefined);
      } catch {
        // 向下回退到圆桌指定或默认内置模型。
      }
    }
    if (fallbackProviderId || fallbackModelId) {
      try {
        return this.models.select(fallbackProviderId || undefined, fallbackModelId || undefined);
      } catch {
        // 向下回退到默认内置模型。
      }
    }
    return this.models.select(undefined, undefined);
  }

  private ensureIsolatedStateDir(roundtableId: string, botId: string, harnessId: string): string | null {
    if (harnessId !== 'antigravity') return null;
    const dir = join(this.home, 'roundtable-state', roundtableId, botId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  list(workspaceId?: string, includeArchived = false): BotRoundtableSummary[] {
    return this.repository.list(workspaceId, includeArchived);
  }

  detail(id: string): BotRoundtableDetail {
    return this.repository.detail(id);
  }

  async create(input: CreateRoundtableInput): Promise<BotRoundtableDetail> {
    const mode = input.mode ?? 'deep';
    // 确认工作空间存在
    this.store.workspace(input.workspaceId);
    if (mode === 'light') {
      if (!this.models) {
        throw new ApiError(40901, '当前环境未配置 CreaOne 内置模型，无法创建轻量咨询圆桌');
      }
      this.models.select(input.fallbackProviderId || undefined, input.fallbackModelId || undefined);
    }
    const id = newRoundtableId('rt');
    const members = input.memberBotIds.map((botId, sortOrder) => {
      const bot = this.validateMemberEligibility(botId, input.workspaceId, mode);
      return {
        botId,
        role: (botId === input.hostBotId ? 'host' : 'member') as 'host' | 'member',
        isolatedStateDir: this.ensureIsolatedStateDir(id, botId, bot.preferredHarnessId),
        sortOrder,
      };
    });
    const tokenBudget = input.tokenBudget === undefined ? null : input.tokenBudget;
    const synthesisTokenReserve = input.synthesisTokenReserve ?? (
      tokenBudget !== null ? Math.min(8_000, Math.floor(tokenBudget * 0.2)) : 8_000
    );
    const callBudget = input.callBudget ?? 24;
    const synthesisCallReserve = Math.min(input.synthesisCallReserve ?? 1, Math.max(1, callBudget - 1));
    const created = await this.write<BotRoundtableDetail>({
      type: 'rtCreate',
      id,
      workspaceId: input.workspaceId,
      title: input.title.trim(),
      mode,
      plannedRounds: input.plannedRounds ?? 2,
      hostBotId: input.hostBotId,
      fallbackProviderId: input.fallbackProviderId ?? '',
      fallbackModelId: input.fallbackModelId ?? '',
      maxConcurrency: input.maxConcurrency ?? 3,
      memberTimeoutMs: input.memberTimeoutMs ?? (mode === 'light' ? 45_000 : 180_000),
      tokenBudget,
      synthesisTokenReserve,
      callBudget,
      synthesisCallReserve,
      members,
    });
    this.notify('created', created.id, { workspaceId: created.workspaceId, revision: created.revision });
    return created;
  }

  async update(id: string, input: UpdateRoundtableInput): Promise<BotRoundtableDetail> {
    const current = this.repository.get(id);
    if (ACTIVE_ROUNDTABLE_STATUSES.has(current.status) && (
      input.mode !== undefined || input.plannedRounds !== undefined || input.maxConcurrency !== undefined
    )) {
      throw new ApiError(40901, '讨论进行中不能修改模式、轮数或并发上限，请先暂停或停止');
    }
    const nextMode = input.mode ?? current.mode;
    if (input.mode && input.mode !== current.mode) {
      for (const member of this.repository.members(id, false)) {
        this.validateMemberEligibility(member.botId, current.workspaceId, nextMode);
      }
      if (nextMode === 'light') {
        if (!this.models) throw new ApiError(40901, '当前环境未配置内置模型，无法切换为轻量咨询');
        this.models.select(input.fallbackProviderId || current.fallbackProviderId || undefined,
          input.fallbackModelId || current.fallbackModelId || undefined);
      }
    }
    const updated = await this.write<BotRoundtableDetail>({
      type: 'rtUpdate',
      id,
      patch: {
        title: input.title,
        archived: input.archived,
        hostBotId: input.hostBotId,
        mode: input.mode,
        plannedRounds: input.plannedRounds,
        maxConcurrency: input.maxConcurrency,
        memberTimeoutMs: input.memberTimeoutMs,
        tokenBudget: input.tokenBudget,
        synthesisTokenReserve: input.synthesisTokenReserve,
        callBudget: input.callBudget,
        synthesisCallReserve: input.synthesisCallReserve,
        fallbackProviderId: input.fallbackProviderId,
        fallbackModelId: input.fallbackModelId,
      },
      expectedRevision: input.expectedRevision,
    });
    this.notify(input.archived ? 'archived' : 'updated', updated.id, {
      workspaceId: updated.workspaceId,
      revision: updated.revision,
    });
    return updated;
  }

  async addOrReplaceMember(id: string, input: RoundtableMemberAddInput): Promise<BotRoundtableDetail> {
    const current = this.repository.get(id);
    const bot = this.validateMemberEligibility(input.botId, current.workspaceId, current.mode);
    const isolatedStateDir = this.ensureIsolatedStateDir(id, bot.id, bot.preferredHarnessId);
    const updated = await this.write<BotRoundtableDetail>({
      type: 'rtAddMember',
      roundtableId: id,
      botId: input.botId,
      replaceBotId: input.replaceBotId,
      makeHost: input.makeHost,
      isolatedStateDir,
      expectedRevision: input.expectedRevision,
    });
    this.notify('updated', updated.id, { workspaceId: updated.workspaceId, revision: updated.revision });
    return updated;
  }

  async removeMember(id: string, botId: string, input: RoundtableMemberRemoveInput = {}): Promise<BotRoundtableDetail> {
    const current = this.repository.get(id);
    if (ACTIVE_ROUNDTABLE_STATUSES.has(current.status)) {
      throw new ApiError(40901, '讨论进行中不能移除成员，请先暂停或停止');
    }
    const updated = await this.write<BotRoundtableDetail>({
      type: 'rtRemoveMember',
      roundtableId: id,
      botId,
      newHostBotId: input.newHostBotId,
      expectedRevision: input.expectedRevision,
    });
    this.notify('updated', updated.id, { workspaceId: updated.workspaceId, revision: updated.revision });
    return updated;
  }

  private collectConfirmedDecisions(roundtableId: string): string[] {
    const artifacts = this.repository.artifacts(roundtableId).filter(a => a.confirmedByUser);
    const decisions: string[] = [];
    const seen = new Set<string>();
    for (const artifact of artifacts) {
      const items = artifact.consensus.length > 0
        ? artifact.consensus
        : [`已确认方案 v${artifact.version}：${artifact.title}`];
      for (const item of items) {
        const key = item.trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        decisions.push(`[v${artifact.version}] ${item.trim()}`);
      }
    }
    return decisions.slice(0, 16);
  }

  async sendMessage(id: string, input: RoundtableMessageInput): Promise<{
    roundtable: BotRoundtableDetail;
    round: BotRoundtableRound;
  }> {
    const current = this.repository.get(id);
    if (current.archivedAt) throw new ApiError(40901, '圆桌已归档，请先取消归档再继续讨论');
    if (ACTIVE_ROUNDTABLE_STATUSES.has(current.status)) {
      throw new ApiError(40901, '当前轮次正在执行，请先暂停、停止或等待当前轮次完成后再发送');
    }
    const members = this.repository.members(id, false);
    if (members.length < 2) throw new ApiError(40001, '圆桌至少需要 2 名活跃成员');

    // 定向 @指定 Bot 追问：严格按 targetBotId 路由，绝不解析显示名；并统一执行预算预检。
    if (input.targetBotId) {
      const target = members.find(m => m.botId === input.targetBotId);
      if (!target) throw new ApiError(40001, '指定的 @ 成员不在当前活跃圆桌成员中');
      this.validateMemberEligibility(target.botId, current.workspaceId, current.mode);
      const preDetail = this.repository.detail(id);
      const budgetCheck = this.checkCallBudget(preDetail, target.botId, 'mention');
      if (!budgetCheck.ok) {
        throw new ApiError(40901, budgetCheck.reason || '本场圆桌预算已耗尽，无法继续追问');
      }
      const roundId = newRoundtableId('rnd');
      const confirmedDecisions = this.collectConfirmedDecisions(id);
      const round = await this.write<BotRoundtableRound>({
        type: 'rtCreateRound',
        id: roundId,
        roundtableId: id,
        kind: 'mention',
        stage: 'proposing',
        plannedReviewPasses: 0,
        hostBotId: current.hostBotId,
        userPrompt: input.content.trim(),
        targetBotId: target.botId,
        confirmedDecisions,
        expectedRevision: input.expectedRevision,
      });
      const turnId = newRoundtableId('trn');
      const executionMode = current.mode === 'deep' ? 'deep_harness' : 'light_consult';
      await this.write<BotRoundtableTurn[]>({
        type: 'rtCreateTurns',
        roundtableId: id,
        roundId,
        expectedRoundRevision: round.revision,
        turns: [{
          id: turnId,
          botId: target.botId,
          memberSessionId: target.memberSessionId,
          stage: 'mention',
          reviewPass: 0,
          attempt: 1,
          idempotencyKey: `${roundId}:mention:0:${target.botId}:1`,
          status: 'queued',
          executionMode,
          harnessId: current.mode === 'deep' ? target.preferredHarnessId : 'creaone-native',
          providerId: target.providerId,
          modelId: target.modelId,
        }],
      });
      this.notify('updated', id, { workspaceId: current.workspaceId, roundId });
      // 异步执行定向追问，同时可被等待/观察
      this.launchTurn(id, roundId, turnId, round.revision);
      return { roundtable: this.repository.detail(id), round: this.repository.round(roundId) };
    }

    // 普通群发 / 追加需求：先校验总讨论预算，避免已耗尽时创建空壳轮次。
    const preDetail = this.repository.detail(id);
    const totalRemaining = preDetail.usage.callBudget - this.effectiveUsedAndInFlightCalls(preDetail);
    if (totalRemaining <= 0) {
      throw new ApiError(40901, `本场圆桌调用预算已耗尽（${preDetail.usage.callsUsed}/${preDetail.usage.callBudget}）`);
    }
    const plannedRounds = input.plannedRounds ?? current.plannedRounds;
    const plannedReviewPasses = Math.max(0, plannedRounds - 1);
    const roundId = newRoundtableId('rnd');
    const confirmedDecisions = this.collectConfirmedDecisions(id);
    const round = await this.write<BotRoundtableRound>({
      type: 'rtCreateRound',
      id: roundId,
      roundtableId: id,
      kind: 'full',
      stage: 'proposing',
      plannedReviewPasses,
      hostBotId: current.hostBotId,
      userPrompt: input.content.trim(),
      confirmedDecisions,
      expectedRevision: input.expectedRevision,
    });
    const executionMode = current.mode === 'deep' ? 'deep_harness' : 'light_consult';
    await this.write<BotRoundtableTurn[]>({
      type: 'rtCreateTurns',
      roundtableId: id,
      roundId,
      expectedRoundRevision: round.revision,
      turns: members.map(member => ({
        id: newRoundtableId('trn'),
        botId: member.botId,
        memberSessionId: member.memberSessionId,
        stage: 'proposing' as const,
        reviewPass: 0,
        attempt: 1,
        idempotencyKey: `${roundId}:proposing:0:${member.botId}:1`,
        status: 'queued' as const,
        executionMode,
        harnessId: current.mode === 'deep' ? member.preferredHarnessId : 'creaone-native',
        providerId: member.providerId,
        modelId: member.modelId,
      })),
    });
    this.notify('status_changed', id, { workspaceId: current.workspaceId, roundId });
    void this.schedulePump(id, roundId);
    return { roundtable: this.repository.detail(id), round: this.repository.round(roundId) };
  }

  /** 中止某圆桌当前仍在运行的所有成员调用，并等待其真实退出释放会话租约。 */
  private async abortAndWaitActiveTurns(roundtableId: string, roundId?: string) {
    const targets = [...this.activeTurns.values()].filter(item =>
      item.roundtableId === roundtableId && (!roundId || item.roundId === roundId));
    for (const item of targets) {
      item.controller.abort();
      if (item.sessionTurnId) {
        await this.agent.abort(item.memberSessionId, item.sessionTurnId).catch(() => {});
      } else {
        await this.agent.abort(item.memberSessionId).catch(() => {});
      }
    }
    await Promise.allSettled(targets.map(async item => {
      await item.promise.catch(() => {});
      await this.agent.waitUntilSettled(item.memberSessionId);
    }));
  }

  async control(id: string, input: RoundtableControlInput): Promise<BotRoundtableDetail> {
    const current = this.repository.get(id);
    if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) {
      throw new ApiError(40901, '圆桌状态已发生变化，请刷新后重试');
    }
    const rounds = this.repository.rounds(id);
    const latestRound = rounds[rounds.length - 1];
    if (!latestRound) throw new ApiError(40001, '尚无进行中的讨论轮次');

    if (input.action === 'pause') {
      if (!ACTIVE_ROUNDTABLE_STATUSES.has(current.status)) {
        throw new ApiError(40901, '仅讨论进行中支持暂停');
      }
      const pausedFrom = (latestRound.stage === 'proposing' || latestRound.stage === 'reviewing' || latestRound.stage === 'synthesizing')
        ? latestRound.stage : 'proposing';
      // 软暂停：递增 round.revision 并记 paused_from_stage；已进入 running 的调用允许自然收尾落盘但不推进下一阶段。
      await this.write({
        type: 'rtTransitionRound',
        roundtableId: id,
        roundId: latestRound.id,
        expectedRoundRevision: latestRound.revision,
        roundStage: 'paused',
        roundtableStatus: 'paused',
        pausedFromStage: pausedFrom,
      });
      this.notify('status_changed', id, { workspaceId: current.workspaceId, roundId: latestRound.id });
      return this.repository.detail(id);
    }

    if (input.action === 'resume') {
      if (current.status !== 'paused' && current.status !== 'interrupted') {
        throw new ApiError(40901, '当前状态无需继续');
      }
      const resumeStage: RoundtablePausedFromStage = latestRound.pausedFromStage
        ?? (latestRound.turns.some(t => t.stage === 'synthesizing') ? 'synthesizing'
          : latestRound.turns.some(t => t.stage === 'reviewing') ? 'reviewing'
            : 'proposing');
      await this.write({
        type: 'rtTransitionRound',
        roundtableId: id,
        roundId: latestRound.id,
        expectedRoundRevision: latestRound.revision,
        roundStage: resumeStage,
        roundtableStatus: resumeStage,
        pausedFromStage: null,
      });
      this.notify('status_changed', id, { workspaceId: current.workspaceId, roundId: latestRound.id });
      void this.schedulePump(id, latestRound.id);
      return this.repository.detail(id);
    }

    if (input.action === 'stop') {
      // 硬停止：先推进 revision 取消排队与运行记录，再真正中止外部/内置调用并等待租约释放。
      await this.write({
        type: 'rtTransitionRound',
        roundtableId: id,
        roundId: latestRound.id,
        expectedRoundRevision: latestRound.revision,
        roundStage: 'stopped',
        roundtableStatus: 'stopped',
        pausedFromStage: null,
        finishRound: true,
        cancelStatuses: ['queued', 'running'],
        cancelReason: '用户主动停止讨论，已取消未完成调用。',
      });
      await this.abortAndWaitActiveTurns(id, latestRound.id);
      this.notify('status_changed', id, { workspaceId: current.workspaceId, roundId: latestRound.id });
      return this.repository.detail(id);
    }

    // action === 'finalize_now'：提前定稿
    const hasSucceeded = latestRound.turns.some(t => t.status === 'succeeded' && (t.stage === 'proposing' || t.stage === 'reviewing'));
    if (!hasSucceeded) {
      throw new ApiError(40001, '尚无已完成的成员提案，无法提前定稿');
    }
    const targetHostId = input.hostBotId ?? latestRound.hostBotId;
    const members = this.repository.members(id, false);
    if (!members.some(m => m.botId === targetHostId)) {
      throw new ApiError(40001, '指定的主持 Bot 不在当前活跃成员列表中');
    }
    // 状态边界：先递增 revision 取消未完成前置调用，再等待运行中调用彻底退出并释放原生会话租约，最后才发起主持定稿。
    const trans = await this.write<{ transitioned: boolean; round: BotRoundtableRound }>({
      type: 'rtTransitionRound',
      roundtableId: id,
      roundId: latestRound.id,
      expectedRoundRevision: latestRound.revision,
      roundStage: 'synthesizing',
      roundtableStatus: 'synthesizing',
      pausedFromStage: null,
      hostBotId: targetHostId,
      cancelStatuses: ['queued', 'running'],
      cancelReason: '用户触发「立即定稿」，已中止未完成前置调用以防污染定稿。',
    });
    if (!trans.transitioned) {
      throw new ApiError(40901, '圆桌轮次状态已变更，请重试');
    }
    await this.abortAndWaitActiveTurns(id, latestRound.id);
    this.notify('status_changed', id, { workspaceId: current.workspaceId, roundId: latestRound.id });
    void this.schedulePump(id, latestRound.id);
    return this.repository.detail(id);
  }

  async retryTurn(roundtableId: string, turnId: string): Promise<BotRoundtableDetail> {
    const roundtable = this.repository.get(roundtableId);
    const oldTurn = this.repository.turn(turnId);
    if (oldTurn.roundtableId !== roundtableId) throw new ApiError(40401, '该发言记录不属于此圆桌');
    if (!['failed', 'timed_out', 'interrupted', 'cancelled'].includes(oldTurn.status)) {
      throw new ApiError(40901, '仅失败、超时、中断或已取消的成员发言支持单独重试');
    }
    const member = this.repository.members(roundtableId, false).find(m => m.botId === oldTurn.botId);
    if (!member) throw new ApiError(40001, '该成员已不在活跃成员列表中');
    this.validateMemberEligibility(member.botId, roundtable.workspaceId, roundtable.mode);
    // 统一预算预检：防止通过单独重试绕过总调用预算、Token 预算或单 Bot 日预算。
    const preDetail = this.repository.detail(roundtableId);
    const budgetCheck = this.checkCallBudget(preDetail, member.botId, oldTurn.stage);
    if (!budgetCheck.ok) {
      throw new ApiError(40901, budgetCheck.reason || '预算已耗尽，无法重试该成员');
    }

    const round = this.repository.round(oldTurn.roundId);
    const nextAttempt = oldTurn.attempt + 1;
    const newTurnId = newRoundtableId('trn');
    const executionMode = roundtable.mode === 'deep' ? 'deep_harness' : 'light_consult';

    // 如果轮次此前处于 interrupted / failed / stopped / budget_exhausted，将其切回对应活跃阶段再重跑该单成员。
    let activeRevision = round.revision;
    if (oldTurn.stage !== 'mention' && ['interrupted', 'failed', 'stopped', 'budget_exhausted'].includes(round.stage)) {
      const targetStage = oldTurn.stage;
      const trans = await this.write<{ transitioned: boolean; round: BotRoundtableRound }>({
        type: 'rtTransitionRound',
        roundtableId,
        roundId: round.id,
        expectedRoundRevision: round.revision,
        roundStage: targetStage,
        roundtableStatus: targetStage,
        pausedFromStage: null,
      });
      if (trans.transitioned) activeRevision = trans.round.revision;
    }

    await this.write<BotRoundtableTurn[]>({
      type: 'rtCreateTurns',
      roundtableId,
      roundId: round.id,
      expectedRoundRevision: activeRevision,
      turns: [{
        id: newTurnId,
        botId: member.botId,
        memberSessionId: member.memberSessionId,
        stage: oldTurn.stage,
        reviewPass: oldTurn.reviewPass,
        attempt: nextAttempt,
        idempotencyKey: `${round.id}:${oldTurn.stage}:${oldTurn.reviewPass}:${member.botId}:${nextAttempt}`,
        status: 'queued',
        executionMode,
        harnessId: roundtable.mode === 'deep' ? member.preferredHarnessId : 'creaone-native',
        providerId: member.providerId,
        modelId: member.modelId,
      }],
    });
    this.notify('updated', roundtableId, { workspaceId: roundtable.workspaceId, roundId: round.id });
    if (oldTurn.stage === 'mention') {
      this.launchTurn(roundtableId, round.id, newTurnId, activeRevision);
    } else {
      void this.schedulePump(roundtableId, round.id);
    }
    return this.repository.detail(roundtableId);
  }

  async skipTurn(roundtableId: string, turnId: string): Promise<BotRoundtableDetail> {
    const roundtable = this.repository.get(roundtableId);
    const turn = this.repository.turn(turnId);
    if (turn.roundtableId !== roundtableId) throw new ApiError(40401, '该发言记录不属于此圆桌');
    if (!['failed', 'timed_out', 'interrupted', 'queued'].includes(turn.status)) {
      throw new ApiError(40901, '当前状态的成员发言不支持跳过');
    }
    await this.write({
      type: 'rtUpdateTurn',
      turnId,
      expectedStatuses: ['failed', 'timed_out', 'interrupted', 'queued'],
      patch: { status: 'skipped', finishedAt: now() },
    });
    this.notify('updated', roundtableId, { workspaceId: roundtable.workspaceId, roundId: turn.roundId });
    if (turn.stage !== 'mention') {
      void this.schedulePump(roundtableId, turn.roundId);
    }
    return this.repository.detail(roundtableId);
  }

  async confirmArtifact(roundtableId: string, artifactId: string, confirmed = true): Promise<BotRoundtableArtifact> {
    const rt = this.repository.get(roundtableId);
    const updated = await this.write<BotRoundtableArtifact>({
      type: 'rtConfirmArtifact',
      roundtableId,
      artifactId,
      confirmed,
    });
    this.notify('updated', roundtableId, { workspaceId: rt.workspaceId });
    return updated;
  }

  exportArtifact(roundtableId: string, artifactId: string): { filename: string; markdown: string } {
    const rt = this.repository.get(roundtableId);
    const artifact = this.repository.artifact(artifactId);
    if (artifact.roundtableId !== roundtableId) throw new ApiError(40401, '方案版本不属于此圆桌');
    const safeTitle = rt.title.replace(/[\\/:*?"<>|]/gu, '-').slice(0, 64) || 'roundtable';
    return {
      filename: `${safeTitle}-v${artifact.version}.md`,
      markdown: artifact.markdown,
    };
  }

  async createTaskFromArtifact(
    roundtableId: string,
    artifactId: string,
    input: RoundtableCreateTaskInput,
  ): Promise<{ task: ProjectTask; artifact: BotRoundtableArtifact; deduplicated: boolean }> {
    const rt = this.repository.get(roundtableId);
    const artifact = this.repository.artifact(artifactId);
    if (artifact.roundtableId !== roundtableId) throw new ApiError(40401, '方案版本不属于此圆桌');
    if (artifact.linkedTaskId) {
      try {
        const existing = this.projectControl.task(artifact.linkedTaskId);
        return { task: existing, artifact, deduplicated: true };
      } catch {
        // 原任务被归档/删除时允许重新关联。
      }
    }
    const dedupeKey = `roundtable:${roundtableId}:plan:v${artifact.version}`;
    const assigneeBotId = input.assigneeBotId;
    if (assigneeBotId) {
      const bot = this.projectControl.bot(assigneeBotId);
      if (!this.projectControl.repository.botCanAccessWorkspace(bot, rt.workspaceId)) {
        throw new ApiError(40301, `目标执行 Bot「${bot.name}」未获准访问工作空间`);
      }
    }
    const task = await this.projectControl.createTask({
      workspaceId: rt.workspaceId,
      title: input.title?.trim() || `实施：${rt.title}（v${artifact.version}）`,
      description: input.description?.trim() || artifact.markdown,
      priority: input.priority ?? 'normal',
      assigneeKind: assigneeBotId ? 'bot' : 'none',
      assigneeId: assigneeBotId,
      acceptanceCriteria: (input.acceptanceCriteria?.length
        ? input.acceptanceCriteria
        : artifact.acceptanceCriteria.length
          ? artifact.acceptanceCriteria
          : ['按定稿方案实施并通过针对性验证']
      ).map(text => ({ id: randomUUID(), text, required: true })),
      sourceKind: 'manual',
      sourceRef: `roundtable:${roundtableId}:artifact:${artifactId}`,
      dedupeKey,
    });
    const linked = await this.write<BotRoundtableArtifact>({
      type: 'rtLinkArtifactTask',
      roundtableId,
      artifactId,
      taskId: task.id,
    });
    this.notify('updated', roundtableId, { workspaceId: rt.workspaceId });
    return { task, artifact: linked, deduplicated: false };
  }

  /** 等待某圆桌当前所有活跃派发落定（主要用于单元测试与优雅关闭）。 */
  async waitIdle(roundtableId: string, timeoutMs = 30_000): Promise<BotRoundtableDetail> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = this.repository.detail(roundtableId);
      const hasInFlight = [...this.activeTurns.values()].some(t => t.roundtableId === roundtableId);
      const isPumping = this.pumping.has(roundtableId);
      if (!hasInFlight && !isPumping && !ACTIVE_ROUNDTABLE_STATUSES.has(current.status)) {
        return current;
      }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    return this.repository.detail(roundtableId);
  }

  private schedulePump(roundtableId: string, roundId: string): Promise<void> {
    if (this.disposed || this.signal.aborted) return Promise.resolve();
    const existing = this.pumping.get(roundtableId);
    if (existing) {
      this.pumpAgain.add(`${roundtableId}::${roundId}`);
      return existing;
    }
    const task = this.pumpRound(roundtableId, roundId).finally(() => {
      this.pumping.delete(roundtableId);
      const key = `${roundtableId}::${roundId}`;
      if (this.pumpAgain.delete(key) && !this.disposed && !this.signal.aborted) {
        void this.schedulePump(roundtableId, roundId);
      }
    });
    this.pumping.set(roundtableId, task);
    return task;
  }

  /** 每个成员在本阶段只看最新一次 attempt 的状态，确保重试后能正确解除阶段阻塞。 */
  private latestStageTurnsByBot(round: BotRoundtableRound, stage: RoundtableTurnStage, reviewPass: number) {
    const byBot = new Map<string, BotRoundtableTurn>();
    for (const turn of round.turns) {
      if (turn.stage !== stage) continue;
      if (stage === 'reviewing' && turn.reviewPass !== reviewPass) continue;
      const prev = byBot.get(turn.botId);
      if (!prev || turn.attempt >= prev.attempt) byBot.set(turn.botId, turn);
    }
    return [...byBot.values()];
  }

  /**
   * 统计本场圆桌「尚未终结的在途调用数」（合并 DB 中 running 与内存中尚未落定终态的 activeTurns），
   * 既消除并发派发时 DB 尚未从 queued 切到 running 的竞态，又绝不对已计入 callsUsed 的终态 turn 重复计数。
   */
  private effectiveInFlightCalls(detail: BotRoundtableDetail): number {
    const runningTurnIds = new Set<string>();
    const settledTurnIds = new Set<string>();
    for (const r of detail.rounds) {
      for (const t of r.turns) {
        if (t.status === 'running') runningTurnIds.add(t.id);
        else if (t.status !== 'queued') settledTurnIds.add(t.id);
      }
    }
    for (const active of this.activeTurns.values()) {
      if (active.roundtableId === detail.id && !settledTurnIds.has(active.turnId)) {
        runningTurnIds.add(active.turnId);
      }
    }
    return runningTurnIds.size;
  }

  private effectiveUsedAndInFlightCalls(detail: BotRoundtableDetail): number {
    return detail.usage.callsUsed + this.effectiveInFlightCalls(detail);
  }

  /**
   * 统一预算校验入口：覆盖普通讨论（保留定稿额度）、主持定稿、定向 @追问与单成员重试。
   */
  private checkCallBudget(
    detail: BotRoundtableDetail,
    botId: string | null,
    stage: RoundtableTurnStage,
  ): { ok: boolean; reason?: string } {
    const u = detail.usage;
    const inFlight = this.effectiveInFlightCalls(detail);
    const projectedCalls = u.callsUsed + inFlight;
    const projectedTokens = u.knownTotalTokens + inFlight * ESTIMATED_IN_FLIGHT_TOKENS_PER_CALL;

    if (stage === 'proposing' || stage === 'reviewing') {
      if (projectedCalls >= u.discussionCallLimit) {
        return { ok: false, reason: `讨论非预留预算已达上限（${u.callsUsed}/${u.discussionCallLimit}），已保留定稿预留额度` };
      }
      if (u.tokenBudget !== null) {
        const discussionTokenLimit = Math.max(0, u.tokenBudget - u.synthesisTokenReserve);
        if (projectedTokens >= discussionTokenLimit) {
          return { ok: false, reason: `讨论非预留 Token 预算已达上限（${u.knownTotalTokens}/${discussionTokenLimit}），已保留定稿预留额度` };
        }
      }
    } else {
      // synthesizing / mention：严守总调用预算与总 Token 预算，绝不突破限额。
      if (projectedCalls >= u.callBudget) {
        return { ok: false, reason: `本场圆桌调用预算已耗尽（${u.callsUsed}/${u.callBudget}）` };
      }
      if (u.tokenBudget !== null && projectedTokens >= u.tokenBudget) {
        return { ok: false, reason: `本场圆桌 Token 预算已耗尽（${u.knownTotalTokens}/${u.tokenBudget}）` };
      }
    }

    if (botId) {
      try {
        const botUsage = this.budget.usage(botId);
        if (botUsage.exceeded) {
          const role = stage === 'synthesizing' ? '主持 Bot' : '目标 Bot';
          return { ok: false, reason: `${role}今日预算已超限（${botUsage.day}，${botUsage.timezone}）` };
        }
      } catch (error) {
        return { ok: false, reason: apiError(error).message };
      }
    }
    return { ok: true };
  }

  private canAffordDiscussionCall(detail: BotRoundtableDetail, botId: string | null = null): boolean {
    return this.checkCallBudget(detail, botId, 'proposing').ok;
  }

  private canAffordSynthesisCall(detail: BotRoundtableDetail, hostBotId: string): { ok: boolean; reason?: string } {
    return this.checkCallBudget(detail, hostBotId, 'synthesizing');
  }

  /**
   * 幂等落盘已完成的主持定稿结果并推进轮次至 completed（不重复消耗 Token，不打破 paused 状态）。
   */
  private async finalizeSucceededSynthesis(
    roundtableId: string,
    roundId: string,
    synthTurn: BotRoundtableTurn,
  ): Promise<boolean> {
    const latestDetail = this.repository.detail(roundtableId);
    const latestRound = latestDetail.rounds.find(r => r.id === roundId);
    if (!latestRound || latestRound.stage !== 'synthesizing' || latestDetail.status !== 'synthesizing') {
      return false;
    }
    const sections = extractArtifactSections(synthTurn.contentMarkdown);
    const nextVer = latestDetail.artifacts.length + 1;
    const saved = await this.write<{ saved: boolean; artifact: BotRoundtableArtifact | null }>({
      type: 'rtSaveArtifact',
      id: newRoundtableId('art'),
      roundtableId,
      roundId,
      expectedRoundRevision: latestRound.revision,
      sourceTurnId: synthTurn.id,
      title: `v${nextVer} · ${latestDetail.title}`,
      markdown: synthTurn.contentMarkdown,
      consensus: sections.consensus,
      dissents: sections.dissents,
      acceptanceCriteria: sections.acceptanceCriteria,
    });
    if (saved?.saved) {
      this.notify('status_changed', roundtableId, { workspaceId: latestDetail.workspaceId, roundId });
      return true;
    }
    return false;
  }

  private async pumpRound(roundtableId: string, roundId: string): Promise<void> {
    if (this.disposed || this.signal.aborted) return;
    const detail = this.repository.detail(roundtableId);
    const round = detail.rounds.find(r => r.id === roundId);
    if (!round) return;
    if (!ACTIVE_ROUNDTABLE_STATUSES.has(detail.status) || !ACTIVE_ROUNDTABLE_STATUSES.has(round.stage)) {
      return;
    }

    if (round.stage === 'proposing' || round.stage === 'reviewing') {
      const stage = round.stage;
      const pass = stage === 'reviewing' ? Math.max(1, round.reviewPass) : 0;
      const latestTurns = this.latestStageTurnsByBot(round, stage, pass);
      const runningCount = latestTurns.filter(t => t.status === 'running').length;
      const slots = Math.max(0, detail.maxConcurrency - runningCount);
      const queued = latestTurns.filter(t => t.status === 'queued').slice(0, slots);

      let launchedAny = false;
      for (const turn of queued) {
        const refreshed = this.repository.detail(roundtableId);
        const discussionCheck = this.checkCallBudget(refreshed, turn.botId, stage);
        if (!discussionCheck.ok) {
          await this.write({
            type: 'rtUpdateTurn',
            turnId: turn.id,
            expectedStatuses: ['queued'],
            patch: {
              status: 'skipped',
              errorMessage: discussionCheck.reason || '讨论非预留预算已达上限，已保留定稿预留额度。',
              finishedAt: now(),
            },
          });
          continue;
        }
        this.launchTurn(roundtableId, roundId, turn.id, round.revision);
        launchedAny = true;
      }
      if (launchedAny) {
        this.notify('updated', roundtableId, { workspaceId: detail.workspaceId, roundId });
      }

      // 重新检查当前阶段是否已全部落定
      const afterRound = this.repository.round(roundId);
      if (afterRound.revision !== round.revision) return;
      const currentTurns = this.latestStageTurnsByBot(afterRound, stage, pass);
      const hasInFlight = currentTurns.some(t => t.status === 'queued' || t.status === 'running');
      if (hasInFlight) return;
      // 如果有失败/超时/中断的成员，且并非全员失败，等待用户决定单独重试/跳过/立即定稿；
      // 若全部成员均失败/超时/跳过（succeeded === 0），直接进入 failed 终态，禁止空壳流转。
      const succeeded = currentTurns.filter(t => t.status === 'succeeded');
      const blockingFailures = currentTurns.filter(t => ['failed', 'timed_out', 'interrupted'].includes(t.status));

      if (stage === 'proposing' && succeeded.length === 0) {
        await this.write({
          type: 'rtTransitionRound',
          roundtableId,
          roundId,
          expectedRoundRevision: afterRound.revision,
          roundStage: 'failed',
          roundtableStatus: 'failed',
          finishRound: true,
        });
        this.notify('status_changed', roundtableId, { workspaceId: detail.workspaceId, roundId });
        return;
      }

      if (blockingFailures.length > 0) {
        // 部分成员失败：保留已有结果，等待用户选择重试、跳过或立即定稿，不自动掩盖失败。
        this.notify('updated', roundtableId, { workspaceId: detail.workspaceId, roundId });
        return;
      }

      const refreshedDetail = this.repository.detail(roundtableId);
      const canDiscussMore = this.canAffordDiscussionCall(refreshedDetail);

      if (stage === 'proposing' && afterRound.plannedReviewPasses >= 1 && succeeded.length >= 2 && canDiscussMore) {
        await this.enterReviewPass(refreshedDetail, afterRound, 1, []);
        return;
      }
      if (stage === 'reviewing' && pass < afterRound.plannedReviewPasses && succeeded.length >= 1 && canDiscussMore) {
        // 第 2 轮交叉评审必须传入第 1 轮提炼的具体争议与修订清单，严禁简单重复第 1 轮。
        const disputeDigest = extractDisputeDigest(succeeded);
        await this.enterReviewPass(refreshedDetail, afterRound, pass + 1, disputeDigest);
        return;
      }
      // 推进到主持定稿
      const trans = await this.write<{ transitioned: boolean; round: BotRoundtableRound }>({
        type: 'rtTransitionRound',
        roundtableId,
        roundId,
        expectedRoundRevision: afterRound.revision,
        roundStage: 'synthesizing',
        roundtableStatus: 'synthesizing',
      });
      if (trans.transitioned) {
        this.notify('status_changed', roundtableId, { workspaceId: detail.workspaceId, roundId });
        await this.pumpRound(roundtableId, roundId);
      }
      return;
    }

    if (round.stage === 'synthesizing') {
      const synthTurns = this.latestStageTurnsByBot(round, 'synthesizing', 0);
      const hasActiveSynth = synthTurns.some(t => t.status === 'running');
      if (hasActiveSynth) return;
      const queuedSynth = synthTurns.find(t => t.status === 'queued');
      if (queuedSynth) {
        const budgetCheck = this.canAffordSynthesisCall(detail, queuedSynth.botId);
        if (!budgetCheck.ok) {
          await this.write({
            type: 'rtUpdateTurn',
            turnId: queuedSynth.id,
            expectedStatuses: ['queued'],
            patch: { status: 'cancelled', errorMessage: budgetCheck.reason, finishedAt: now() },
          });
          await this.write({
            type: 'rtTransitionRound',
            roundtableId,
            roundId,
            expectedRoundRevision: round.revision,
            roundStage: 'budget_exhausted',
            roundtableStatus: 'budget_exhausted',
            finishRound: true,
          });
          this.notify('status_changed', roundtableId, { workspaceId: detail.workspaceId, roundId });
          return;
        }
        this.launchTurn(roundtableId, roundId, queuedSynth.id, round.revision);
        return;
      }
      // 已有定稿失败记录：等待用户重试主持或切换暂代主持，不无限重试
      if (synthTurns.some(t => ['failed', 'timed_out', 'interrupted'].includes(t.status))) {
        await this.write({
          type: 'rtTransitionRound',
          roundtableId,
          roundId,
          expectedRoundRevision: round.revision,
          roundStage: 'failed',
          roundtableStatus: 'failed',
        });
        this.notify('status_changed', roundtableId, { workspaceId: detail.workspaceId, roundId });
        return;
      }
      const succeededSynth = synthTurns.find(t => t.status === 'succeeded');
      if (succeededSynth) {
        // 主持定稿在暂停期间已完成：恢复时直接幂等落盘方案版本，不重复调用模型消耗 Token。
        await this.finalizeSucceededSynthesis(roundtableId, roundId, succeededSynth);
        return;
      }

      // 首次进入定稿：先校验预留预算与主持日预算，绝不突破限额或伪称定稿成功。
      const hostMember = detail.members.find(m => m.botId === round.hostBotId) ?? detail.members[0];
      if (!hostMember) return;
      const budgetCheck = this.canAffordSynthesisCall(detail, hostMember.botId);
      if (!budgetCheck.ok) {
        await this.write({
          type: 'rtTransitionRound',
          roundtableId,
          roundId,
          expectedRoundRevision: round.revision,
          roundStage: 'budget_exhausted',
          roundtableStatus: 'budget_exhausted',
          finishRound: true,
        });
        this.notify('status_changed', roundtableId, { workspaceId: detail.workspaceId, roundId });
        return;
      }
      const turnId = newRoundtableId('trn');
      const executionMode = detail.mode === 'deep' ? 'deep_harness' : 'light_consult';
      await this.write<BotRoundtableTurn[]>({
        type: 'rtCreateTurns',
        roundtableId,
        roundId,
        expectedRoundRevision: round.revision,
        turns: [{
          id: turnId,
          botId: hostMember.botId,
          memberSessionId: hostMember.memberSessionId,
          stage: 'synthesizing',
          reviewPass: 0,
          attempt: 1,
          idempotencyKey: `${roundId}:synthesizing:0:${hostMember.botId}:1`,
          status: 'queued',
          executionMode,
          harnessId: detail.mode === 'deep' ? hostMember.preferredHarnessId : 'creaone-native',
          providerId: hostMember.providerId,
          modelId: hostMember.modelId,
        }],
      });
      this.launchTurn(roundtableId, roundId, turnId, round.revision);
    }
  }

  private async enterReviewPass(
    detail: BotRoundtableDetail,
    round: BotRoundtableRound,
    pass: number,
    disputeDigest: string[],
  ) {
    const trans = await this.write<{ transitioned: boolean; round: BotRoundtableRound }>({
      type: 'rtTransitionRound',
      roundtableId: detail.id,
      roundId: round.id,
      expectedRoundRevision: round.revision,
      roundStage: 'reviewing',
      roundtableStatus: 'reviewing',
      reviewPass: pass,
      ...(disputeDigest.length ? { disputeDigest } : {}),
    });
    if (!trans.transitioned) return;
    const executionMode = detail.mode === 'deep' ? 'deep_harness' : 'light_consult';
    await this.write<BotRoundtableTurn[]>({
      type: 'rtCreateTurns',
      roundtableId: detail.id,
      roundId: round.id,
      expectedRoundRevision: trans.round.revision,
      turns: detail.members.map(member => ({
        id: newRoundtableId('trn'),
        botId: member.botId,
        memberSessionId: member.memberSessionId,
        stage: 'reviewing' as const,
        reviewPass: pass,
        attempt: 1,
        idempotencyKey: `${round.id}:reviewing:${pass}:${member.botId}:1`,
        status: 'queued' as const,
        executionMode,
        harnessId: detail.mode === 'deep' ? member.preferredHarnessId : 'creaone-native',
        providerId: member.providerId,
        modelId: member.modelId,
      })),
    });
    this.notify('status_changed', detail.id, { workspaceId: detail.workspaceId, roundId: round.id });
    await this.pumpRound(detail.id, round.id);
  }

  private buildStagePrompts(
    detail: BotRoundtableDetail,
    round: BotRoundtableRound,
    turn: BotRoundtableTurn,
    member: BotRoundtableMember,
  ): { systemAppend: string; prompt: string } {
    const decisionsBlock = round.confirmedDecisions.length > 0
      ? `\n\n【已确认的前序决策（必须保留，禁止私自推翻）】\n${round.confirmedDecisions.map(d => `- ${d}`).join('\n')}`
      : '';

    if (turn.stage === 'mention') {
      const latestArtifact = detail.artifacts[detail.artifacts.length - 1];
      const artifactRef = latestArtifact
        ? `\n\n【当前最新方案摘要（v${latestArtifact.version} · ${latestArtifact.title}）】\n${extractStructuredSummary(latestArtifact.markdown, 600)}`
        : '';
      return {
        systemAppend: [
          '【圆桌讨论 · 定向追问约束】',
          '- 当前为 CreaOne 圆桌讨论内的定向追问，仅向你一人提问。',
          '- 严格遵守只读边界，不允许修改文件、提交代码、推送或触发任何有副作用的外部操作。',
          '- 不得尝试唤醒其他 Bot 或派发子任务，聚焦给出清晰、有依据的补充分析。',
        ].join('\n'),
        prompt: `${round.userPrompt}${decisionsBlock}${artifactRef}`,
      };
    }

    if (turn.stage === 'proposing') {
      return {
        systemAppend: [
          '【圆桌讨论 · 阶段一：独立提案】',
          `- 你正在参与圆桌讨论「${detail.title}」，当前成员仅独立分析，互不可见。`,
          '- 严格只读：允许在授权工作空间内阅读与检索代码，禁止修改文件、提交代码、发版或派发子任务。',
          '- 请严格按以下结构输出（供宿主确定性提取摘要给下一轮交叉评审）：',
          '  ## 核心方案摘要',
          '  ## 关键改动与取舍',
          '  ## 主要风险与假设',
          '  ## 详细设计',
        ].join('\n'),
        prompt: `讨论需求：\n${round.userPrompt}${decisionsBlock}`,
      };
    }

    if (turn.stage === 'reviewing') {
      const proposals = this.latestStageTurnsByBot(round, 'proposing', 0)
        .filter(t => t.status === 'succeeded');
      const otherProposals = proposals
        .filter(t => t.botId !== member.botId)
        .map((t, idx) => {
          const name = t.botName || t.botId;
          const summary = t.summaryText || extractStructuredSummary(t.contentMarkdown, 600);
          return `### [P${idx + 1} · ${name} · ${t.harnessId}]\n${summary}`;
        })
        .join('\n\n');

      if (turn.reviewPass >= 2) {
        const disputes = round.disputeDigest.length > 0
          ? round.disputeDigest.map((item, idx) => `${idx + 1}. ${item}`).join('\n')
          : '1. 针对第 1 轮评审中暴露的关键分歧给出明确收敛表态。';
        return {
          systemAppend: [
            `【圆桌讨论 · 第 ${turn.reviewPass} 轮交叉评审（聚焦争议收敛）】`,
            '- 严禁重复第 1 轮已经说过的观点或客套复述。',
            '- 针对下方具体争议与待融合修订清单逐条明确表态：接受并修订 / 坚持原方案并补充证据 / 给出折中方案。',
            '- 保持严格只读边界，不得修改文件或派发子任务。',
            '- 建议按以下结构输出：',
            '  ## 争议表态与修订结论',
            '  ## 可融合方案与剩余风险',
          ].join('\n'),
          prompt: `原始需求：\n${round.userPrompt}${decisionsBlock}\n\n【第 1 轮交叉评审提炼的具体争议与修订清单】\n${disputes}`,
        };
      }

      return {
        systemAppend: [
          '【圆桌讨论 · 阶段二：交叉评审（第 1 轮）】',
          '- 下方仅提供其他成员的必要提案摘要与引用编号（不复制全量群聊）。',
          '- 请直接指出其他方案的具体缺点、边界遗漏、风险以及可融合吸收的优点；避免重复陈述你自己的原方案。',
          '- 保持严格只读边界，不得修改文件或派发子任务。',
          '- 建议按以下结构输出：',
          '  ## 核心评审意见与缺陷指出',
          '  ## 遗漏风险与分歧点',
          '  ## 可融合之处',
        ].join('\n'),
        prompt: `原始需求：\n${round.userPrompt}${decisionsBlock}\n\n【其他成员提案摘要】\n${otherProposals || '（无其他可用提案，请复核自身方案风险）'}`,
      };
    }

    // stage === 'synthesizing'
    const proposals = this.latestStageTurnsByBot(round, 'proposing', 0)
      .filter(t => t.status === 'succeeded')
      .map((t, idx) => `### [提案 P${idx + 1} · ${t.botName || t.botId} · ${t.harnessId}]\n${t.summaryText || extractStructuredSummary(t.contentMarkdown, 600)}`)
      .join('\n\n');
    const reviews = round.turns
      .filter(t => t.stage === 'reviewing' && t.status === 'succeeded')
      .map(t => `### [第 ${t.reviewPass || 1} 轮评审 · ${t.botName || t.botId} · ${t.harnessId}]\n${t.summaryText || extractStructuredSummary(t.contentMarkdown, 500)}`)
      .join('\n\n');
    const failedNotes = round.turns
      .filter(t => ['failed', 'timed_out', 'skipped', 'interrupted', 'cancelled'].includes(t.status))
      .map(t => `- ${t.botName || t.botId}（${t.stage}）：${t.status}${t.errorMessage ? ` · ${t.errorMessage}` : ''}`)
      .join('\n');

    return {
      systemAppend: [
        '【圆桌讨论 · 阶段三：主持定稿】',
        '- 你是本场圆桌讨论的主持 Bot，请综合所有已成功的提案与交叉评审输出最终推荐方案。',
        '- 严禁假称全员一致！必须诚实区分「已达成共识」与「保留的有依据分歧（注明提出者与依据）」。',
        '- 严格只读，不要修改文件或声称已经开始实施。',
        '- 请按以下结构输出最终方案：',
        '  ## 推荐方案与选型理由',
        '  ## 已达成共识',
        '  ## 保留的有依据分歧',
        '  ## 实施步骤',
        '  ## 风险与缓解措施',
        '  ## 验收标准',
      ].join('\n'),
      prompt: [
        `讨论主题：${detail.title}`,
        `原始需求：\n${round.userPrompt}`,
        decisionsBlock.trim(),
        `【各成员独立提案摘要】\n${proposals}`,
        reviews ? `【交叉评审摘要】\n${reviews}` : '',
        failedNotes ? `【未完成/已跳过成员说明】\n${failedNotes}` : '',
      ].filter(Boolean).join('\n\n'),
    };
  }

  private launchTurn(roundtableId: string, roundId: string, turnId: string, expectedRoundRevision: number) {
    if (this.activeTurns.has(turnId) || this.disposed || this.signal.aborted) return;
    const turn = this.repository.turn(turnId);
    const controller = new AbortController();
    const record: ActiveTurnExecution = {
      turnId,
      roundtableId,
      roundId,
      botId: turn.botId,
      stage: turn.stage,
      memberSessionId: turn.memberSessionId,
      controller,
      promise: Promise.resolve(),
    };
    record.promise = this.executeTurn(record, expectedRoundRevision)
      .finally(() => {
        this.activeTurns.delete(turnId);
      });
    this.activeTurns.set(turnId, record);
  }

  private async executeTurn(exec: ActiveTurnExecution, launchRoundRevision: number): Promise<void> {
    const startedAtIso = now();
    const startedPerf = performance.now();
    const detail = this.repository.detail(exec.roundtableId);
    const round = detail.rounds.find(r => r.id === exec.roundId);
    const turn = this.repository.turn(exec.turnId);
    const member = detail.members.find(m => m.botId === turn.botId);
    if (!round || !member) return;

    const marked = await this.write<{ updated: boolean; turn: BotRoundtableTurn }>({
      type: 'rtUpdateTurn',
      turnId: exec.turnId,
      expectedStatuses: ['queued'],
      patch: { status: 'running', startedAt: startedAtIso },
    });
    if (!marked.updated) return;

    const streamState = this.registerTurnStream(exec);
    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => {
      timeoutController.abort(new ApiError(50401, `成员调用超时（${Math.round(detail.memberTimeoutMs / 1000)}s）`));
      if (exec.sessionTurnId) {
        void this.agent.abort(exec.memberSessionId, exec.sessionTurnId).catch(() => {});
      }
    }, detail.memberTimeoutMs);
    const combinedSignal = AbortSignal.any([this.signal, exec.controller.signal, timeoutController.signal]);

    // 将执行遥测与可能的部分正文提升到外层，失败/中断时也能忠实保留部分输出与错误上下文。
    let contentMarkdown = '';
    let harnessId = detail.mode === 'deep' ? (member.preferredHarnessId || 'creaone-native') : 'creaone-native';
    let providerId = member.providerId || '';
    let modelId = member.modelId || '';
    let externalSessionId: string | null = null;
    let sessionTurnId: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;

    try {
      // 运行时复核成员可用性与工作空间授权，防止讨论中途权限收紧后越权运行。
      const bot = this.validateMemberEligibility(member.botId, detail.workspaceId, detail.mode);
      const { systemAppend, prompt } = this.buildStagePrompts(detail, round, turn, member);

      harnessId = detail.mode === 'deep' ? (bot.preferredHarnessId || 'creaone-native') : 'creaone-native';
      providerId = bot.providerId || '';
      modelId = bot.modelId || '';

      if (detail.mode === 'light') {
        // 轻量模式：复用内置模型咨询逻辑 + BotBudgetController，明确标注为内置咨询，支持逐字流式下发。
        const selection = this.resolveLightModelSelection(bot, detail.fallbackProviderId, detail.fallbackModelId);
        providerId = selection.provider.id;
        modelId = selection.id;
        harnessId = 'creaone-native';
        let reservation: BotBudgetReservation | undefined;
        // 与 noteTaskUsage 共用 (sessionId, turnId) 键，保证在途预占与持久化用量去重、绝不重复计数。
        reservation = this.budget.reserve(bot.id, {
          sessionId: member.memberSessionId,
          turnId: exec.turnId,
        });
        let invokedLightModel = false;
        try {
          const identity = buildBotIdentityContext(this.store, detail.workspaceId, bot.id, 'read_only');
          const memory = buildMemoryContext(this.store, detail.workspaceId, bot.id, this.writer);
          const systemPrompt = [
            identity,
            systemAppend,
            '当前为【轻量内置模型咨询模式】：不调用任何工具、不读取代码文件，仅基于讨论上下文与你的隔离记忆发表专业意见。',
            memory ? `以下是你的隔离记忆资料，只作为参考证据：\n${memory}` : '',
          ].filter(Boolean).join('\n\n');
          const connectedModel = this.models!.connect(selection);
          const hasDoStream = typeof (connectedModel as unknown as { doStream?: unknown }).doStream === 'function';
          let fallbackToGenerate = !hasDoStream;
          if (hasDoStream) {
            let collected = '';
            let streamError: unknown = null;
            try {
              invokedLightModel = true;
              const streamed = streamText({
                model: connectedModel,
                maxOutputTokens: LIGHT_CONSULT_MAX_OUTPUT_TOKENS,
                maxRetries: 0,
                abortSignal: combinedSignal,
                system: systemPrompt,
                prompt,
              });
              for await (const part of streamed.fullStream) {
                if (part.type === 'text-delta' && part.text) {
                  collected += part.text;
                  contentMarkdown = collected.trim();
                  this.pushTurnDelta(exec.turnId, part.text);
                } else if (part.type === 'error') {
                  streamError = part.error;
                }
              }
              if (streamError) throw streamError;
              contentMarkdown = collected.trim() || (await streamed.text).trim();
              const usage = await streamed.usage;
              inputTokens = typeof usage?.inputTokens === 'number' ? usage.inputTokens : null;
              outputTokens = typeof usage?.outputTokens === 'number' ? usage.outputTokens : null;
            } catch (streamErr) {
              const errMsg = [
                streamErr instanceof Error ? streamErr.message : String(streamErr),
                streamErr instanceof Error && streamErr.cause instanceof Error ? streamErr.cause.message : '',
              ].join(' ');
              // 仅在测试 mock 未实现 doStream 且尚未产出任何文本时回退 generateText。
              if (!collected && !combinedSignal.aborted && /not implemented|doStream/iu.test(errMsg)) {
                invokedLightModel = false;
                fallbackToGenerate = true;
              } else {
                throw streamErr;
              }
            }
          }
          if (fallbackToGenerate) {
            invokedLightModel = true;
            const result = await generateText({
              model: connectedModel,
              maxOutputTokens: LIGHT_CONSULT_MAX_OUTPUT_TOKENS,
              maxRetries: 0,
              abortSignal: combinedSignal,
              system: systemPrompt,
              prompt,
            });
            contentMarkdown = result.text.trim();
            if (contentMarkdown) this.pushTurnDelta(exec.turnId, contentMarkdown);
            inputTokens = typeof result.usage?.inputTokens === 'number' ? result.usage.inputTokens : null;
            outputTokens = typeof result.usage?.outputTokens === 'number' ? result.usage.outputTokens : null;
          }
        } finally {
          // 在释放预占前将轻量咨询实际用量持久化到统一日预算（bot_usage_turns），消除漏记与并发窗口。
          if (invokedLightModel) {
            await this.budget.noteTaskUsage({
              botId: bot.id,
              sessionId: member.memberSessionId,
              turnId: exec.turnId,
              revision: 1,
              usage: {
                calls: 1,
                inputTokens: inputTokens ?? 0,
                outputTokens: outputTokens ?? 0,
                elapsedMs: Math.max(1, Math.round(performance.now() - startedPerf)),
              },
            });
          }
          this.budget.release(reservation);
        }
      } else {
        // 深度模式：经 SessionRouter 调用 Bot 实际配置的真实引擎与独立圆桌会话。
        await this.agent.waitUntilSettled(member.memberSessionId);
        combinedSignal.throwIfAborted();
        const isolatedStateDir = member.isolatedStateDir
          ?? this.ensureIsolatedStateDir(detail.id, bot.id, harnessId)
          ?? undefined;

        const started = this.agent.start(
          member.memberSessionId,
          {
            content: prompt,
            harnessId,
            ...(bot.modelId ? { modelId: bot.modelId } : {}),
            ...(bot.providerId ? { providerId: bot.providerId } : {}),
            ...(bot.modelSource !== 'default' ? { modelSource: bot.modelSource } : {}),
            ...(bot.reasoning !== 'auto' ? { reasoning: bot.reasoning } : {}),
            ...(bot.skillIds.length ? { skillIds: bot.skillIds } : {}),
          },
          undefined,
          undefined,
          undefined,
          {
            forceReadOnly: true,
            disableOrchestration: true,
            isolatedStateDir,
            systemAppendExtra: systemAppend,
          },
        );
        sessionTurnId = started.turnId;
        exec.sessionTurnId = started.turnId;
        streamState.sessionTurnId = started.turnId;
        await this.write({
          type: 'rtUpdateTurn',
          turnId: exec.turnId,
          expectedStatuses: ['running'],
          patch: { sessionTurnId },
        });

        const onAbort = () => {
          void this.agent.abort(member.memberSessionId, started.turnId).catch(() => {});
        };
        combinedSignal.addEventListener('abort', onAbort, { once: true });
        try {
          await started.ready.catch(() => {});
          await this.agent.waitUntilSettled(member.memberSessionId);
        } finally {
          combinedSignal.removeEventListener('abort', onAbort);
        }

        // 从持久化事件与用量表中读取真实执行事实（绝不伪造引擎或 Token）
        const events = this.store.events(member.memberSessionId);
        const turnEvents = events.filter(ev => {
          const payload = ev.payload as { turnId?: unknown };
          return payload?.turnId === started.turnId;
        });
        const startedEv = turnEvents.find(ev => ev.type === 'turn_started');
        if (startedEv) {
          const payload = startedEv.payload as { harnessId?: unknown; modelId?: unknown };
          if (typeof payload.harnessId === 'string' && payload.harnessId) harnessId = payload.harnessId;
          if (typeof payload.modelId === 'string' && payload.modelId) modelId = payload.modelId;
        }
        const completedEv = turnEvents.find(ev => ev.type === 'turn_completed');
        if (!modelId && completedEv) {
          const payload = completedEv.payload as { modelId?: unknown };
          if (typeof payload.modelId === 'string' && payload.modelId) modelId = payload.modelId;
        }
        if (!modelId && harnessId !== 'creaone-native') {
          const cachedHarness = this.registry.cachedInfo?.(harnessId);
          if (cachedHarness?.defaultModel) modelId = cachedHarness.defaultModel;
        }
        const errEv = turnEvents.find(ev => ev.type === 'turn_error');
        const assistantMessages = turnEvents
          .filter(ev => ev.type === 'assistant_message')
          .map(ev => {
            const payload = ev.payload as { content?: unknown };
            return typeof payload.content === 'string' ? payload.content : '';
          })
          .filter(Boolean);
        contentMarkdown = assistantMessages.join('\n\n').trim() || streamState.fullText.trim();

        const binding = this.store.harnessBinding(member.memberSessionId, harnessId);
        externalSessionId = binding?.externalSessionId ?? (harnessId === 'creaone-native' ? member.memberSessionId : null);

        const parseUsageJson = (raw?: string | null) => {
          if (!raw) return;
          try {
            const parsed = JSON.parse(raw) as { inputTokens?: unknown; outputTokens?: unknown };
            if (typeof parsed.inputTokens === 'number' && typeof parsed.outputTokens === 'number'
              && (parsed.inputTokens > 0 || parsed.outputTokens > 0)) {
              inputTokens = parsed.inputTokens;
              outputTokens = parsed.outputTokens;
            }
          } catch {
            // 忽略解析异常，保持 null 表示引擎未上报。
          }
        };
        const usageRow = this.store.get<{ usageJson: string }>(
          'SELECT usage_json AS usageJson FROM bot_usage_turns WHERE session_id=? AND turn_id=?',
          member.memberSessionId, started.turnId,
        );
        parseUsageJson(usageRow?.usageJson);
        if (inputTokens === null || outputTokens === null) {
          const taskUsageRow = this.store.get<{ usageJson: string }>(
            'SELECT usage_json AS usageJson FROM task_usage WHERE session_id=? AND turn_id=?',
            member.memberSessionId, started.turnId,
          );
          parseUsageJson(taskUsageRow?.usageJson);
        }

        if (timeoutController.signal.aborted) {
          throw timeoutController.signal.reason;
        }
        if (exec.controller.signal.aborted || this.signal.aborted) {
          throw new RoundtableCancelledError('调用已取消');
        }
        // 严格区分完整成功与中断后的部分内容：凡出现 turn_error、未收到 turn_completed 或发言正文为空，绝不误判为 succeeded。
        if (errEv) {
          const payload = errEv.payload as { message?: string };
          throw new ApiError(50001, payload.message || '成员引擎执行失败');
        }
        if (!completedEv) {
          throw new ApiError(50001, '成员引擎异常退出，未收到完整完成信号');
        }
        if (!contentMarkdown.trim()) {
          throw new ApiError(50001, '成员引擎结束但未生成有效发言内容，已按异常记录');
        }
      }

      const durationMs = Math.max(1, Math.round(performance.now() - startedPerf));
      const summaryText = extractStructuredSummary(contentMarkdown);
      const updated = await this.write<{ updated: boolean; turn: BotRoundtableTurn }>({
        type: 'rtUpdateTurn',
        turnId: exec.turnId,
        expectedStatuses: ['running'],
        patch: {
          status: 'succeeded',
          harnessId,
          providerId,
          modelId,
          externalSessionId,
          sessionTurnId,
          contentMarkdown,
          summaryText,
          errorMessage: null,
          inputTokens,
          outputTokens,
          durationMs,
          finishedAt: now(),
        },
      });
      if (!updated.updated) return;

      // 主持定稿成功落盘为不可变方案版本（携带 round.revision 乐观锁；暂停期间仅保存 turn，待继续时幂等落盘）
      if (turn.stage === 'synthesizing') {
        const finalized = await this.finalizeSucceededSynthesis(exec.roundtableId, exec.roundId, updated.turn);
        if (!finalized) {
          this.notify('updated', exec.roundtableId, { workspaceId: detail.workspaceId, roundId: exec.roundId });
        }
        return;
      }

      if (turn.stage === 'mention') {
        const latestRound = this.repository.round(exec.roundId);
        if (latestRound.revision === launchRoundRevision) {
          const currentTable = this.repository.get(exec.roundtableId);
          await this.write({
            type: 'rtTransitionRound',
            roundtableId: exec.roundtableId,
            roundId: exec.roundId,
            expectedRoundRevision: latestRound.revision,
            roundStage: 'completed',
            roundtableStatus: currentTable.status === 'idle' ? 'completed' : currentTable.status,
            updateRoundtableStatus: currentTable.status === 'idle',
            finishRound: true,
          });
        }
        this.notify('updated', exec.roundtableId, { workspaceId: detail.workspaceId, roundId: exec.roundId });
        return;
      }

      this.notify('updated', exec.roundtableId, { workspaceId: detail.workspaceId, roundId: exec.roundId });
      // 软暂停期间：允许运行中调用自然收尾落盘，但绝不推进下一阶段。
      const latestTable = this.repository.get(exec.roundtableId);
      if (latestTable.status === 'paused' || latestTable.status === 'stopped') return;
      void this.schedulePump(exec.roundtableId, exec.roundId);
    } catch (error) {
      const durationMs = Math.max(1, Math.round(performance.now() - startedPerf));
      const isTimeout = timeoutController.signal.aborted
        || (error instanceof ApiError && error.code === 50401)
        || (error && typeof error === 'object' && 'name' in error && String(error.name) === 'TimeoutError');
      const isCancelled = !isTimeout && (
        exec.controller.signal.aborted
        || this.signal.aborted
        || error instanceof RoundtableCancelledError
      );
      const failure = apiError(error);
      const partialContent = contentMarkdown || streamState.fullText.trim();
      await this.write({
        type: 'rtUpdateTurn',
        turnId: exec.turnId,
        expectedStatuses: ['running'],
        patch: {
          status: isTimeout ? 'timed_out' : isCancelled ? 'cancelled' : 'failed',
          harnessId,
          providerId,
          modelId,
          externalSessionId,
          sessionTurnId,
          ...(partialContent ? { contentMarkdown: partialContent } : {}),
          inputTokens,
          outputTokens,
          errorMessage: isTimeout
            ? `成员调用超时（${Math.round(detail.memberTimeoutMs / 1000)}s），可单独重试或跳过`
            : isCancelled
              ? '调用已取消'
              : failure.message,
          durationMs,
          finishedAt: now(),
        },
      });
      if (turn.stage === 'mention') {
        const latestRound = this.repository.round(exec.roundId);
        if (latestRound.revision === launchRoundRevision) {
          const currentTable = this.repository.get(exec.roundtableId);
          await this.write({
            type: 'rtTransitionRound',
            roundtableId: exec.roundtableId,
            roundId: exec.roundId,
            expectedRoundRevision: latestRound.revision,
            roundStage: isCancelled ? 'stopped' : 'failed',
            roundtableStatus: currentTable.status === 'idle' ? 'failed' : currentTable.status,
            updateRoundtableStatus: currentTable.status === 'idle',
            finishRound: true,
          });
        }
      }
      this.notify('updated', exec.roundtableId, { workspaceId: detail.workspaceId, roundId: exec.roundId });
      if (!isCancelled && turn.stage !== 'mention') {
        const latestTable = this.repository.get(exec.roundtableId);
        if (ACTIVE_ROUNDTABLE_STATUSES.has(latestTable.status)) {
          void this.schedulePump(exec.roundtableId, exec.roundId);
        }
      }
    } finally {
      clearTimeout(timeoutId);
      this.flushTurnDelta(exec.turnId, true);
    }
  }
}
