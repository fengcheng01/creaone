import { randomUUID } from 'node:crypto';
import { detectGitRepo, git, gitStatus } from '../storage/git-checkpoints.ts';
import { GitWorktrees } from '../storage/git-worktrees.ts';
import type { Store } from '../storage/db.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { DatabaseWriteOp } from '../storage/database-write-worker.ts';
import { ProjectControlRepository, type ProjectControlWriteOp } from '../storage/project-control-repository.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import { nextScheduleDue } from '../shared/project-control.ts';
import type {
  AcceptProjectTaskInput,
  AssignProjectTaskInput,
  BotProfile,
  BotSchedule,
  BotSessionKind,
  CreateBotInput,
  CreateBotMemoryInput,
  CreateProjectTaskInput,
  ExecutionRun,
  JobKind,
  ProjectTask,
  UpdateBotInput,
} from '../shared/project-control.ts';
import type { Input, Publish, Session, StreamEvents } from '../shared/contract.ts';
import { TaskResultTracker, type TaskResultSignal } from './activity-results.ts';
import type { HarnessRegistry } from './harnesses/registry.ts';
import type { SessionRouter } from './harnesses/session-router.ts';
import type { MessageQueues } from './message-queue.ts';

interface ProjectControlOptions {
  home: string;
  store: Store;
  writer?: DatabaseWriter;
  agent: SessionRouter;
  queues: MessageQueues;
  registry: HarnessRegistry;
  publish: Publish;
  isBusy: (sessionId: string) => boolean;
  signal: AbortSignal;
}

type DeliveryPayload = {
  prompt: string;
  permissionCap?: 'read_only';
  harnessId?: string;
  modelId?: string;
  providerId?: string;
  modelSource?: 'default' | 'native' | 'creaone';
  reasoning?: 'auto' | 'low' | 'medium' | 'high';
};

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const now = () => new Date().toISOString();
const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

export class ProjectControlService {
  readonly repository: ProjectControlRepository;
  private readonly store: Store;
  private readonly writer?: DatabaseWriter;
  private readonly agent: SessionRouter;
  private readonly queues: MessageQueues;
  private readonly registry: HarnessRegistry;
  private readonly isBusy: (sessionId: string) => boolean;
  private readonly signal: AbortSignal;
  private readonly worktrees: GitWorktrees;
  private readonly sessionLocks = new Map<string, Promise<Session>>();
  private readonly taskResults = new TaskResultTracker();
  /** 记录已产出权威终态、但因主轮或后台 Worker 尚未完全退出而暂缓收尾的轮次。 */
  private readonly pendingTurnOutcomes = new Map<string, {
    sessionId: string;
    outcome: 'succeeded' | 'failed' | 'cancelled';
    reason?: string;
  }>();
  /** 记录主轮挂起等待后台 Worker 期间的原始失败原因，确保收尾时不丢失具体报错。 */
  private readonly pendingFailureReasons = new Map<string, string>();
  /** 记录已发出终态事件（turn_completed / 不可恢复 turn_error）的主轮，避开 active.delete 微任务窗口。 */
  private readonly finishedMainTurns = new Set<string>();
  private scheduleTimer: NodeJS.Timeout | undefined;
  private scheduleRunning = false;

  constructor(options: ProjectControlOptions) {
    this.store = options.store;
    this.writer = options.writer;
    this.agent = options.agent;
    this.queues = options.queues;
    this.registry = options.registry;
    this.isBusy = options.isBusy;
    this.signal = options.signal;
    this.repository = new ProjectControlRepository(options.store);
    this.worktrees = new GitWorktrees(options.home);
  }

  async start() {
    const recovered = await this.write<{
      ambiguousOutbox: number;
      reconciledRuns: number;
      cleanupWorktrees: Array<{ runId: string; workspaceId: string; worktreePath: string }>;
    }>({ type: 'reconcileAfterRestart' });
    for (const item of recovered?.cleanupWorktrees ?? []) {
      await this.cleanupWorktree(item.workspaceId, item.worktreePath);
      await this.write({ type: 'clearWorktree', runId: item.runId }).catch(() => {});
    }
    await this.deliverPending();
    this.scheduleNext();
  }

  dispose() {
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = undefined;
  }

  private async write<T = unknown>(operation: DatabaseWriteOp): Promise<T> {
    if (this.writer) return this.writer.run<T>(operation);
    if (operation.type === 'createSession') return this.store.createSession(operation.input) as T;
    return new ProjectControlRepository(this.store).execute(operation as ProjectControlWriteOp) as T;
  }

  private harnessCapability(harnessId: string): { enforcedReadOnly: boolean; available: boolean } {
    const cached = this.registry.cachedInfo?.(harnessId);
    const adapter = this.registry.has(harnessId) ? this.registry.get(harnessId) : undefined;
    const capabilities = cached?.capabilities ?? adapter?.capabilities;
    return {
      enforcedReadOnly: capabilities?.enforcedReadOnly === true && capabilities?.writesBypassApproval !== true,
      available: cached ? cached.available : Boolean(adapter),
    };
  }

  private validateBotCapabilities(profile: Pick<BotProfile, 'permissionCap' | 'preferredHarnessId' | 'allowedHarnesses'>) {
    if (profile.permissionCap !== 'read_only') return;
    this.validateUnattendedCapabilities(profile);
  }

  /** 无人值守计划独立核验正向只读能力，不受普通聊天 standard 模式影响。 */
  private validateUnattendedCapabilities(profile: Pick<BotProfile, 'preferredHarnessId' | 'allowedHarnesses'>) {
    const harnesses = new Set([profile.preferredHarnessId, ...profile.allowedHarnesses]);
    for (const harnessId of harnesses) {
      if (!this.harnessCapability(harnessId).enforcedReadOnly) {
        throw new ApiError(40301, `引擎「${harnessId}」尚未通过五维只读保护验证，不能用于只读 Bot 或无人值守计划`);
      }
    }
  }

  bots(workspaceId?: string) {
    return this.repository.bots(workspaceId);
  }

  bot(id: string) {
    return this.repository.bot(id);
  }

  botBySession(sessionId: string): BotProfile | null {
    const context = this.repository.botSessionContext(sessionId);
    if (!context) return null;
    return this.repository.bots().find(bot => bot.id === context.botId) ?? null;
  }

  runForTurn(turnId: string) {
    return this.repository.runByTurnId(turnId);
  }

  async createBot(input: CreateBotInput): Promise<BotProfile> {
    const preferredHarnessId = input.preferredHarnessId ?? 'creaone-native';
    const allowedHarnesses = input.allowedHarnesses?.length ? [...new Set(input.allowedHarnesses)] : [preferredHarnessId];
    const normalized = { ...input, preferredHarnessId, allowedHarnesses };
    this.validateBotCapabilities({
      permissionCap: input.permissionCap ?? 'read_only',
      preferredHarnessId,
      allowedHarnesses,
    });
    return this.write<BotProfile>({ type: 'createBot', id: randomUUID(), input: normalized });
  }

  async updateBot(id: string, input: UpdateBotInput): Promise<BotProfile> {
    const current = this.bot(id);
    const next = {
      permissionCap: input.permissionCap ?? current.permissionCap,
      preferredHarnessId: input.preferredHarnessId ?? current.preferredHarnessId,
      allowedHarnesses: input.allowedHarnesses ?? current.allowedHarnesses,
    };
    this.validateBotCapabilities(next);
    return this.write<BotProfile>({ type: 'updateBot', id, input });
  }

  private async createBotSession(bot: BotProfile, kind: BotSessionKind, title: string): Promise<Session> {
    const session = await this.write<Session>({
      type: 'createSession',
      input: {
        workspaceId: bot.workspaceId,
        title,
        harnessId: bot.preferredHarnessId,
        permissionMode: 'standard',
      },
    });
    await this.write({
      type: 'bindBotSession',
      binding: {
        botId: bot.id,
        sessionId: session.id,
        kind,
        workspaceId: bot.workspaceId,
        profileRevision: bot.revision,
        createdAt: now(),
      },
    });
    return this.store.session(session.id);
  }

  private lockedSession(key: string, create: () => Promise<Session>): Promise<Session> {
    const existing = this.sessionLocks.get(key);
    if (existing) return existing;
    const pending = create().finally(() => this.sessionLocks.delete(key));
    this.sessionLocks.set(key, pending);
    return pending;
  }

  async openBotChat(botId: string): Promise<Session> {
    const bot = this.bot(botId);
    const existing = this.repository.botSession(botId, 'home');
    if (existing) return this.store.session(existing.sessionId);
    return this.lockedSession(`home:${botId}`, () => this.createBotSession(bot, 'home', `${bot.name} · 主对话`));
  }

  async newBotChat(botId: string, title?: string): Promise<Session> {
    const bot = this.bot(botId);
    return this.createBotSession(bot, 'extra', title?.trim() || `${bot.name} · 新对话`);
  }

  botMemories(botId: string, workspaceId?: string, includeDisabled = false) {
    return this.repository.botMemories(botId, workspaceId, includeDisabled);
  }

  async createBotMemory(botId: string, input: CreateBotMemoryInput) {
    return this.write({ type: 'createBotMemory', id: randomUUID(), botId, input });
  }

  async updateBotMemory(id: string, input: Record<string, unknown>, expectedBotId?: string) {
    return this.write({ type: 'updateBotMemory', id, input, expectedBotId });
  }

  schedules(botId: string) {
    return this.repository.schedules(botId);
  }

  async createSchedule(botId: string, input: Parameters<ProjectControlRepository['createSchedule']>[2]) {
    const bot = this.bot(botId);
    if (input.enabled) this.validateUnattendedCapabilities(bot);
    else this.validateBotCapabilities(bot);
    const schedule = await this.write<BotSchedule>({ type: 'createSchedule', id: randomUUID(), botId, input });
    this.scheduleNext();
    return schedule;
  }

  async updateSchedule(id: string, input: Record<string, unknown>, expectedBotId?: string) {
    const current = this.repository.schedule(id);
    if (expectedBotId && current.botId !== expectedBotId) throw new ApiError(40401, '定时计划不存在');
    const bot = this.bot(current.botId);
    const nextEnabled = typeof input.enabled === 'boolean' ? input.enabled : current.enabled;
    if (nextEnabled) this.validateUnattendedCapabilities(bot);
    else this.validateBotCapabilities(bot);
    const schedule = await this.write<BotSchedule>({ type: 'updateSchedule', id, input, expectedBotId });
    this.scheduleNext();
    return schedule;
  }

  async runScheduleNow(scheduleId: string, expectedBotId?: string): Promise<ExecutionRun> {
    const schedule = this.repository.schedule(scheduleId);
    if (expectedBotId && schedule.botId !== expectedBotId) throw new ApiError(40401, '定时计划不存在');
    const bot = this.bot(schedule.botId);
    this.validateUnattendedCapabilities(bot);
    if (this.repository.activeRunForSchedule(scheduleId)) {
      throw new ApiError(40901, '该定时计划已有活跃执行，请等待完成后再触发');
    }
    const session = await this.createBotSession(bot, 'run', `${bot.name} · 手动执行 ${schedule.jobKind}`);
    const requestId = `schedule-now:${scheduleId}:${randomUUID()}`;
    const timestamp = now();
    const run: ExecutionRun = {
      id: randomUUID(), taskId: null, botId: bot.id, scheduleId: schedule.id, scheduledFor: null,
      trigger: 'scheduled', jobKind: schedule.jobKind, idempotencyKey: requestId,
      assignmentRevision: schedule.revision, configSnapshot: { botRevision: bot.revision, permissionCap: 'read_only' },
      workspaceId: bot.workspaceId, sessionId: session.id, turnId: null, workflowRunId: null, dagRunId: null,
      worktreeId: null, worktreePath: null, worktreeEphemeral: false, baseSha: null, targetSha: null,
      updatesScheduleCursor: false, status: 'pending', reason: null, evidenceRefs: [], notifyState: 'pending',
      startedAt: null, endedAt: null, createdAt: timestamp, updatedAt: timestamp,
    };
    const payload: DeliveryPayload = {
      prompt: schedule.prompt,
      permissionCap: 'read_only',
      harnessId: bot.preferredHarnessId, modelId: bot.modelId || undefined, providerId: bot.providerId || undefined,
      modelSource: bot.modelSource, reasoning: bot.reasoning,
    };
    await this.write({ type: 'createExecution', run, outboxRequestId: requestId, payload });
    await this.deliverOutbox(run.id);
    return this.repository.run(run.id);
  }

  tasks(filters: Parameters<ProjectControlRepository['tasks']>[0]) {
    return this.repository.tasks(filters);
  }

  task(id: string) {
    return this.repository.taskDetail(id);
  }

  runs(filters: Parameters<ProjectControlRepository['runs']>[0]) {
    return this.repository.runs(filters);
  }

  async createTask(input: CreateProjectTaskInput): Promise<ProjectTask> {
    const task = await this.write<ProjectTask>({ type: 'createProjectTask', id: randomUUID(), input });
    if (!input.assigneeKind || input.assigneeKind === 'none') return task;
    return this.assignTask(task.id, {
      requestId: `create:${task.id}`,
      expectedRevision: task.revision,
      assigneeKind: input.assigneeKind,
      assigneeId: input.assigneeId ?? null,
      linkedSessionId: input.linkedSessionId ?? undefined,
      harnessId: input.harnessId,
      modelId: input.modelId,
      providerId: input.providerId,
      modelSource: input.modelSource,
      reasoning: input.reasoning,
    });
  }

  async updateTask(id: string, input: Record<string, unknown>, expectedRevision: number) {
    return this.write<ProjectTask>({ type: 'updateProjectTask', id, input, expectedRevision });
  }

  private validateAssignee(task: ProjectTask, input: AssignProjectTaskInput) {
    if (input.assigneeKind === 'bot') {
      if (!input.assigneeId) throw new ApiError(40001, '指派 Bot 时必须选择 Bot');
      const bot = this.bot(input.assigneeId);
      if (bot.workspaceId !== task.workspaceId) throw new ApiError(40301, 'Bot 与任务卡不在同一工作空间，禁止静默跨空间访问');
      this.validateBotCapabilities(bot);
      return { bot, harnessId: input.harnessId ?? bot.preferredHarnessId };
    }
    const harnessId = input.harnessId ?? input.assigneeId ?? 'creaone-native';
    if (!this.registry.has(harnessId)) throw new ApiError(40001, '所选 Agent 引擎不存在');
    return { bot: undefined, harnessId };
  }

  private validateLinkedSession(task: ProjectTask, input: AssignProjectTaskInput,
    bot: BotProfile | undefined): Session | undefined {
    if (!input.linkedSessionId) return undefined;
    const linked = this.store.session(input.linkedSessionId);
    if (linked.workspaceId !== task.workspaceId) throw new ApiError(40301, '关联会话不属于任务卡工作空间');
    const existingBinding = this.repository.botSessionContext(input.linkedSessionId);
    if (bot && existingBinding && existingBinding.botId !== bot.id) {
      throw new ApiError(40301, '关联会话已属于其他 Bot，禁止跨 Bot 关联');
    }
    if (!bot && existingBinding) {
      throw new ApiError(40301, '普通 Agent 任务不能关联 Bot 专属会话');
    }
    return linked;
  }

  private async executionSession(task: ProjectTask, input: AssignProjectTaskInput,
    bot: BotProfile | undefined, title: string): Promise<Session> {
    const linked = this.validateLinkedSession(task, input, bot);
    if (linked) return linked;
    if (bot) return this.createBotSession(bot, 'run', title);
    return this.write<Session>({
      type: 'createSession',
      input: {
        workspaceId: task.workspaceId,
        title,
        harnessId: input.harnessId ?? input.assigneeId ?? 'creaone-native',
        permissionMode: 'standard',
      },
    });
  }

  private buildRun(input: {
    task: ProjectTask;
    session: Session;
    bot?: BotProfile;
    harnessId: string;
    trigger: ExecutionRun['trigger'];
    jobKind: JobKind;
    requestId: string;
    updatesScheduleCursor?: boolean;
    targetSha?: string | null;
    baseSha?: string | null;
    worktreeId?: string | null;
    worktreePath?: string | null;
    worktreeEphemeral?: boolean;
    scheduleId?: string | null;
    scheduledFor?: string | null;
    assignmentRevision?: number;
  }): ExecutionRun {
    const timestamp = now();
    const permissionCap = input.bot?.permissionCap === 'read_only' ? 'read_only' : undefined;
    return {
      id: randomUUID(),
      taskId: input.task.id,
      botId: input.bot?.id ?? null,
      scheduleId: input.scheduleId ?? null,
      scheduledFor: input.scheduledFor ?? null,
      trigger: input.trigger,
      jobKind: input.jobKind,
      idempotencyKey: `request:${input.requestId}`,
      assignmentRevision: input.assignmentRevision ?? input.task.revision,
      configSnapshot: {
        taskRevision: input.task.revision,
        botRevision: input.bot?.revision,
        permissionCap,
        harnessId: input.harnessId,
        modelSource: input.bot?.modelSource,
        modelId: input.bot?.modelId,
        providerId: input.bot?.providerId,
        reasoning: input.bot?.reasoning,
        allowedHarnesses: input.bot?.allowedHarnesses,
        workspaceId: input.task.workspaceId,
      },
      workspaceId: input.task.workspaceId,
      sessionId: input.session.id,
      turnId: null,
      workflowRunId: null,
      dagRunId: null,
      worktreeId: input.worktreeId ?? null,
      worktreePath: input.worktreePath ?? null,
      worktreeEphemeral: input.worktreeEphemeral ?? false,
      baseSha: input.baseSha ?? null,
      targetSha: input.targetSha ?? null,
      updatesScheduleCursor: input.updatesScheduleCursor ?? false,
      status: 'pending',
      reason: null,
      evidenceRefs: [],
      notifyState: 'pending',
      startedAt: null,
      endedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  private promptForTask(task: ProjectTask, extra?: string) {
    return [
      task.title,
      task.description,
      task.acceptanceCriteria.length ? '验收清单：\n' + task.acceptanceCriteria.map(item =>
        `- [${item.required ? '必需' : '可选'}] ${item.text}`).join('\n') : '',
      extra ?? '',
    ].filter(Boolean).join('\n\n');
  }

  private deliveryPayload(input: AssignProjectTaskInput, bot: BotProfile | undefined, prompt: string): DeliveryPayload {
    return {
      prompt,
      ...(bot?.permissionCap === 'read_only' ? { permissionCap: 'read_only' as const } : {}),
      harnessId: input.harnessId ?? bot?.preferredHarnessId ?? input.assigneeId ?? 'creaone-native',
      modelId: input.modelId ?? bot?.modelId ?? undefined,
      providerId: input.providerId ?? bot?.providerId ?? undefined,
      modelSource: input.modelSource ?? bot?.modelSource,
      reasoning: input.reasoning ?? bot?.reasoning,
    };
  }

  async assignTask(taskId: string, input: AssignProjectTaskInput): Promise<ProjectTask> {
    const existingOutbox = this.repository.outboxByRequest(input.requestId);
    if (existingOutbox) return this.task(taskId);
    const task = this.repository.task(taskId);
    if (task.revision !== input.expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    if (task.activeRunId) return this.reassignTask(taskId, { ...input, stopTimeoutMs: 15_000 });
    const { bot, harnessId } = this.validateAssignee(task, input);
    const session = await this.executionSession(task, input, bot, `${task.title} · 执行`);
    const run = this.buildRun({ task, session, bot, harnessId, trigger: 'task', jobKind: 'general', requestId: input.requestId });
    const payload = this.deliveryPayload(input, bot, this.promptForTask(task));
    await this.write({
      type: 'createExecution',
      run,
      outboxRequestId: input.requestId,
      payload,
      expectedTaskRevision: task.revision,
      taskStatus: 'queued',
      taskActiveRunId: run.id,
      assigneeKind: input.assigneeKind,
      assigneeId: bot ? bot.id : harnessId,
      linkedSessionId: session.id,
      eventMessage: `已指派${bot ? ' Bot「' + bot.name + '」' : ' Agent「' + harnessId + '」'}`,
    });
    await this.deliverOutbox(run.id);
    return this.repository.taskDetail(task.id);
  }

  private async waitForStop(run: ExecutionRun, timeoutMs: number): Promise<boolean> {
    if (!run.sessionId) return true;
    const sessionId = run.sessionId;
    if (!run.turnId) {
      // 未绑定 turnId 的排队任务从未启动，严禁调用 abort(sessionId) 误停其他会话轮次。
      if (run.status === 'pending' || run.status === 'queued') return true;
      return !this.agent.isActive(sessionId) && !this.agent.hasBackgroundTasks(sessionId);
    }
    const turnId = run.turnId;
    const isTurnActive = () => (typeof this.agent.activeTurnId === 'function'
      ? this.agent.activeTurnId(sessionId) === turnId
      : this.agent.isActive(sessionId));
    const running = () => isTurnActive() || this.agent.hasBackgroundTasks(sessionId, turnId);
    if (!running()) return true;
    try {
      await this.agent.abort(sessionId, turnId);
    } catch {
      return false;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!running()) return true;
      await delay(50);
    }
    return !running();
  }

  async reassignTask(taskId: string, input: AssignProjectTaskInput & { stopTimeoutMs?: number }): Promise<ProjectTask> {
    const task = this.repository.task(taskId);
    if (task.revision !== input.expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    const currentRunId = task.activeRunId;
    const previousStatus = task.status;
    if (!currentRunId) {
      if (!['todo', 'failed'].includes(task.status)) throw new ApiError(40901, '当前状态不能直接指派');
      return this.assignTask(taskId, input);
    }
    const oldRun = this.repository.run(currentRunId);
    const { bot, harnessId } = this.validateAssignee(task, input);
    this.validateLinkedSession(task, input, bot);
    const stopping = await this.write<ProjectTask>({
      type: 'beginReassign', taskId, expectedRevision: task.revision, expectedRunId: oldRun.id,
    });
    const freshOldRun = this.repository.run(oldRun.id);
    if (freshOldRun.turnId) {
      // 仅对已绑定的运行中轮次按精确 turnId 停止，停止失败时不删除旧队列项也不启动新 Run。
      const stopped = await this.waitForStop(freshOldRun, input.stopTimeoutMs ?? 15_000);
      if (!stopped) {
        await this.write({
          type: 'abortReassign', taskId, revision: stopping.revision, previousStatus, previousRunId: freshOldRun.id,
          reason: '原执行或协作者在超时前未确认退出，未启动新执行',
        });
        throw new ApiError(40901, '原执行尚未确认退出，转派已中止；未启动新执行');
      }
    }
    let updated: ProjectTask;
    let newRunId: string;
    try {
      const session = await this.executionSession(stopping, { ...input, linkedSessionId: input.linkedSessionId ?? undefined },
        bot, `${stopping.title} · 重新执行`);
      const run = this.buildRun({
        task: stopping, session, bot, harnessId, trigger: 'task', jobKind: 'general',
        requestId: input.requestId, assignmentRevision: stopping.revision + 1,
      });
      newRunId = run.id;
      const payload = this.deliveryPayload(input, bot, this.promptForTask(stopping));
      updated = await this.write<ProjectTask>({
        type: 'finishReassign', taskId, revision: stopping.revision, previousRunId: freshOldRun.id, run,
        assigneeKind: input.assigneeKind, assigneeId: bot ? bot.id : harnessId, linkedSessionId: session.id,
        outboxRequestId: input.requestId, payload,
      });
    } catch (error) {
      const failure = apiError(error);
      await this.write({
        type: 'abortReassign', taskId, revision: stopping.revision, previousStatus, previousRunId: freshOldRun.id,
        reason: `转派启动新执行前失败：${failure.message}`,
      }).catch(() => {});
      throw error;
    }
    // 仅在 finishReassign 成功提交后移除旧队列项，防止转派失败丢失原排队项。
    if (freshOldRun.sessionId) {
      this.queues.removeExecutionRun?.(freshOldRun.sessionId, freshOldRun.id, freshOldRun.queueItemId);
    }
    await this.releaseEphemeralWorktree(freshOldRun);
    await this.deliverOutbox(newRunId);
    return this.repository.taskDetail(updated.id);
  }

  async acceptTask(taskId: string, input: AcceptProjectTaskInput): Promise<ProjectTask> {
    return this.write<ProjectTask>({ type: 'acceptTask', taskId, input });
  }

  async reworkTask(taskId: string, expectedRevision: number, reason: string): Promise<ProjectTask> {
    return this.write<ProjectTask>({ type: 'reworkTask', taskId, expectedRevision, reason });
  }

  /** 队列项被用户手动撤回时同步取消对应执行记录并释放任务卡（可在外层事务内以 SAVEPOINT 原子运行）。 */
  cancelQueuedExecutionRun(runId: string, reason = '已在会话队列中手动撤回') {
    const cancelled = this.repository.finishRun({
      type: 'finishRun',
      runId,
      status: 'cancelled',
      reason,
      eventMessage: '已在会话队列中手动撤回，任务已取消',
    });
    if (cancelled?.worktreeEphemeral && cancelled.worktreePath) {
      void this.releaseEphemeralWorktree(cancelled).catch(() => {});
    }
  }

  async cancelTask(taskId: string, expectedRevision: number, reason: string): Promise<ProjectTask> {
    const task = this.repository.task(taskId);
    if (task.revision !== expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    if (!task.activeRunId) {
      return this.write<ProjectTask>({ type: 'cancelIdleTask', taskId, expectedRevision, reason });
    }
    let run = this.repository.run(task.activeRunId);
    if (!run.turnId && (run.status === 'pending' || run.status === 'queued')) {
      // 排队任务先原子取消自身 Run，绝不调用 abort(sessionId) 误停其他正在执行的会话轮次。
      const cancelledQueued = await this.write<boolean>({ type: 'cancelQueuedRun', runId: run.id, reason });
      if (cancelledQueued) {
        if (run.sessionId) {
          this.queues.removeExecutionRun?.(run.sessionId, run.id, run.queueItemId);
        }
        await this.releaseEphemeralWorktree(run);
        return this.repository.taskDetail(taskId);
      }
      run = this.repository.run(run.id);
      if (['succeeded', 'failed', 'cancelled', 'skipped', 'interrupted', 'needs_review'].includes(run.status)) {
        return this.repository.taskDetail(taskId);
      }
    }
    if (!await this.waitForStop(run, 15_000)) throw new ApiError(40901, '原执行尚未确认退出，任务未标记为已取消');
    await this.write({
      type: 'finishRun', runId: run.id, status: 'cancelled', reason, eventMessage: '任务已取消',
    });
    if (run.sessionId) {
      this.queues.removeExecutionRun?.(run.sessionId, run.id, run.queueItemId);
    }
    await this.releaseEphemeralWorktree(run);
    return this.repository.taskDetail(taskId);
  }

  private async resolveCommit(repoRoot: string, ref: string) {
    const value = (await git(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`])).toString('utf8').trim();
    if (!fullSha.test(value)) throw new ApiError(40001, '目标版本不是有效的完整提交');
    return value;
  }

  private noInteractiveGitEnv() {
    return {
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -oBatchMode=yes -oConnectTimeout=10',
    };
  }

  private async cleanupWorktree(workspaceId: string, worktreePath: string | null | undefined) {
    if (!worktreePath) return;
    const rootPath = this.store.workspace(workspaceId).rootPath;
    const repo = rootPath ? detectGitRepo(rootPath) : null;
    await this.worktrees.removeWorktree(repo, worktreePath, 'creaone/wt/0').catch(() => {});
  }

  private async reviewTarget(task: ProjectTask, input: {
    targetSha?: string; targetRef?: string; linkedSessionId?: string | null;
    assigneeKind?: 'agent' | 'bot'; assigneeId?: string | null;
    harnessId?: string; providerId?: string; modelId?: string; modelSource?: 'default' | 'native' | 'creaone';
    reasoning?: 'auto' | 'low' | 'medium' | 'high';
  }, requestId: string): Promise<ProjectTask> {
    if (task.activeRunId) throw new ApiError(40901, '任务卡已有活跃执行，请等待完成或先转派');
    const explicitKind = input.assigneeKind;
    const assigneeKind: 'agent' | 'bot' = explicitKind
      ? explicitKind
      : input.harnessId || !task.assigneeId ? 'agent'
        : task.assigneeKind === 'bot' ? 'bot' : 'agent';
    const assigneeId = explicitKind
      ? (input.assigneeId ?? (explicitKind === 'agent' ? input.harnessId ?? 'creaone-native' : null))
      : (input.harnessId ?? task.assigneeId ?? 'creaone-native');
    const assignInput: AssignProjectTaskInput = {
      requestId, expectedRevision: task.revision, assigneeKind, assigneeId,
      linkedSessionId: input.linkedSessionId ?? undefined, harnessId: input.harnessId,
      modelId: input.modelId, providerId: input.providerId, modelSource: input.modelSource, reasoning: input.reasoning,
    };
    const { bot, harnessId } = this.validateAssignee(task, assignInput);
    const session = await this.executionSession(task, assignInput, bot, `${task.title} · 复验`);
    const rootPath = this.store.workspace(task.workspaceId).rootPath;
    let targetSha: string | null = input.targetSha ?? null;
    let baseSha: string | null = null;
    let worktreePath: string | null = null;
    let worktreeId: string | null = null;
    if (rootPath) {
      const repo = detectGitRepo(rootPath);
      if (repo) {
        baseSha = await this.resolveCommit(repo, 'HEAD');
        if (input.targetSha) targetSha = await this.resolveCommit(repo, input.targetSha);
        else if (input.targetRef) targetSha = await this.resolveCommit(repo, input.targetRef);
        else targetSha = baseSha;
        const dirty = Boolean(await gitStatus(repo));
        if (targetSha !== baseSha || dirty) {
          worktreeId = randomUUID();
          worktreePath = (await this.worktrees.createDetachedWorktree(repo, session.id, worktreeId, targetSha)).worktreePath;
        }
      }
    }
    const run = this.buildRun({
      task, session, bot, harnessId,
      trigger: 'review', jobKind: 'regression', requestId, updatesScheduleCursor: false,
      targetSha, baseSha, worktreeId, worktreePath, worktreeEphemeral: Boolean(worktreePath),
    });
    const payload = this.deliveryPayload(assignInput, bot, this.promptForTask(task, targetSha
      ? `请针对提交 ${targetSha} 重新执行验收并给出可核验证据。不要修改代码，不推进定时计划游标。`
      : '请重新执行验收并给出可核验证据。不要修改代码，不推进定时计划游标。'));
    try {
      await this.write({
        type: 'createExecution', run, outboxRequestId: requestId, payload,
        expectedTaskRevision: task.revision, taskStatus: 'queued', taskActiveRunId: run.id,
        linkedSessionId: session.id,
        eventMessage: `已发起复验（${bot ? 'Bot「' + bot.name + '」' : 'Agent「' + harnessId + '」'}，不推进定时计划游标）`,
      });
    } catch (error) {
      await this.cleanupWorktree(task.workspaceId, worktreePath);
      throw error;
    }
    await this.deliverOutbox(run.id);
    return this.repository.taskDetail(task.id);
  }

  verifyTask(taskId: string, input: {
    requestId: string; expectedRevision: number; targetSha?: string; targetRef?: string;
    assigneeKind?: 'agent' | 'bot'; assigneeId?: string | null; linkedSessionId?: string | null;
    harnessId?: string; providerId?: string; modelId?: string; modelSource?: 'default' | 'native' | 'creaone';
    reasoning?: 'auto' | 'low' | 'medium' | 'high';
  }) {
    const task = this.repository.task(taskId);
    if (task.revision !== input.expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    if (!['pending_acceptance', 'failed'].includes(task.status)) throw new ApiError(40901, '当前状态不能发起复验');
    return this.reviewTarget(task, input, input.requestId);
  }

  private async deliverPending() {
    for (const item of this.repository.pendingOutbox()) {
      if (item.state === 'pending') await this.deliverOutbox(item.runId);
    }
  }

  private async deliverOutbox(runId: string) {
    const outbox = this.repository.pendingOutbox(200).find(item => item.runId === runId && item.state === 'pending');
    if (!outbox) return;
    let claimed;
    try {
      claimed = await this.write<ReturnType<ProjectControlRepository['outbox']>>({ type: 'claimOutbox', id: outbox.id });
    } catch {
      return;
    }
    const run = this.repository.run(runId);
    if (['succeeded', 'failed', 'cancelled', 'skipped', 'interrupted', 'needs_review', 'stopping_for_reassign'].includes(run.status)) {
      await this.write({
        type: 'finishOutbox',
        id: claimed.id,
        state: 'failed',
        error: `执行已处于「${run.status}」状态，跳过派发`,
      });
      return;
    }
    if (!run.sessionId) {
      await this.failOutbox(claimed.id, runId, '执行缺少关联会话');
      return;
    }
    const snapshot = run.configSnapshot as Record<string, unknown>;
    const payload = claimed.payload as unknown as DeliveryPayload;
    const isScheduledRun = run.trigger === 'scheduled';
    if (run.botId) {
      let bot: BotProfile;
      try { bot = this.bot(run.botId); } catch { await this.failOutbox(claimed.id, runId, 'Bot 已归档或不存在'); return; }
      if (!bot.enabled) { await this.failOutbox(claimed.id, runId, 'Bot 已停用，出队被阻止'); return; }
      const harnessId = payload.harnessId ?? bot.preferredHarnessId;
      const allowed = bot.allowedHarnesses.length ? bot.allowedHarnesses : [bot.preferredHarnessId];
      if (!allowed.includes(harnessId)) {
        await this.failOutbox(claimed.id, runId, '目标引擎已不在 Bot 当前授权池内，出队被阻止');
        return;
      }
      const frozenReadOnly = snapshot.permissionCap === 'read_only';
      const currentReadOnly = bot.permissionCap === 'read_only';
      if ((isScheduledRun || frozenReadOnly || currentReadOnly) && !this.harnessCapability(harnessId).enforcedReadOnly) {
        await this.failOutbox(claimed.id, runId, '引擎只读能力已失效或未通过验证，出队被阻止');
        return;
      }
      payload.permissionCap = isScheduledRun || frozenReadOnly || currentReadOnly ? 'read_only' : undefined;
    } else if (isScheduledRun) {
      const harnessId = payload.harnessId ?? 'creaone-native';
      if (!this.harnessCapability(harnessId).enforcedReadOnly) {
        await this.failOutbox(claimed.id, runId, '无人值守计划只能使用已通过五维只读保护验证的引擎');
        return;
      }
      payload.permissionCap = 'read_only';
    }
    const message: Input<'message'> = {
      content: payload.prompt,
      ...(payload.harnessId ? { harnessId: payload.harnessId } : {}),
      ...(payload.modelId ? { modelId: payload.modelId } : {}),
      ...(payload.providerId ? { providerId: payload.providerId } : {}),
      ...(payload.modelSource ? { modelSource: payload.modelSource } : {}),
      ...(payload.reasoning && payload.reasoning !== 'auto' ? { reasoning: payload.reasoning } : {}),
    };
    try {
      if (this.isBusy(run.sessionId) || this.queues.get(run.sessionId).items.length || this.agent.isActive(run.sessionId)) {
        const queue = this.queues.add(run.sessionId, message, { executionRunId: run.id });
        const queueItem = queue.items?.find(item => item.kind === 'message' && item.executionRunId === run.id);
        await this.write({
          type: 'finishOutbox', id: claimed.id, state: 'dispatched',
          receipt: {
            mode: 'queued', sessionId: run.sessionId, queueRevision: queue.revision,
            ...(queueItem ? { queueItemId: queueItem.id } : {}),
          },
          run: {
            sessionId: run.sessionId, status: 'queued',
            ...(queueItem ? { queueItemId: queueItem.id } : {}),
            reason: queue.paused ?? undefined,
          },
        });
        return;
      }
      const started = this.agent.start(run.sessionId, message, undefined, undefined, undefined, { executionRunId: run.id });
      await started.ready;
      await this.write({
        type: 'finishOutbox', id: claimed.id, state: 'dispatched',
        receipt: { mode: 'started', sessionId: run.sessionId, turnId: started.turnId },
        run: { sessionId: run.sessionId, turnId: started.turnId, status: 'running' },
      });
    } catch (error) {
      const failure = apiError(error);
      // 单次事务同时落库 outbox failed、run failed 与任务卡活跃指针清理，杜绝中间态不一致。
      await this.write({
        type: 'finishOutbox',
        id: claimed.id,
        state: 'failed',
        error: failure.message,
        run: { sessionId: run.sessionId },
        eventMessage: `执行启动失败：${failure.message}`,
      });
      await this.releaseEphemeralWorktree(run);
    }
  }

  private async releaseEphemeralWorktree(run: ExecutionRun) {
    if (!run.worktreeEphemeral || !run.worktreePath) return;
    await this.cleanupWorktree(run.workspaceId, run.worktreePath);
    await this.write({ type: 'clearWorktree', runId: run.id }).catch(() => {});
  }

  private async failOutbox(outboxId: string, runId: string, reason: string) {
    await this.write({
      type: 'finishOutbox',
      id: outboxId,
      state: 'failed',
      error: reason,
      eventMessage: reason,
    });
    const run = this.repository.run(runId);
    await this.releaseEphemeralWorktree(run);
  }

  /** 会话界面停止后台 Worker 时同步持久化停止意图；主轮已结束时立即检查并收尾。 */
  requestBackgroundStop(sessionId: string, masterRunning: boolean, turnId?: string) {
    const affected = this.repository.markSessionStopRequested(
      sessionId,
      '用户从会话界面停止了后台执行',
      turnId,
    );
    if (!masterRunning && affected.length > 0) {
      void this.settleStoppedRuns(sessionId, turnId);
    }
  }

  private rememberFinishedMainTurn(turnId: string) {
    this.finishedMainTurns.add(turnId);
    if (this.finishedMainTurns.size <= 512) return;
    const oldest = this.finishedMainTurns.values().next().value;
    if (oldest !== undefined) this.finishedMainTurns.delete(oldest);
  }

  /** 统一判定主轮与所属后台 Worker（内存与库表）是否已全部退出。 */
  private hasPendingExecution(sessionId: string, turnId: string): { masterActive: boolean; workersActive: boolean } {
    const masterActive = !this.finishedMainTurns.has(turnId) && (
      typeof this.agent.activeTurnId === 'function'
        ? this.agent.activeTurnId(sessionId) === turnId
        : this.agent.isActive(sessionId)
    );
    const dbPendingWorkers = this.store.get<{ count: number }>(
      `SELECT count(*) AS count FROM agent_tasks
       WHERE session_id=? AND parent_turn_id=? AND status IN ('queued','running')`,
      sessionId, turnId,
    )?.count ?? 0;
    const workersActive = this.agent.hasBackgroundTasks(sessionId, turnId) || dbPendingWorkers > 0;
    return { masterActive, workersActive };
  }

  /** 当主轮与全部所属后台 Worker 均已退出时，统一收尾待决终态与带停止意图的 Run 并释放任务卡/Worktree。 */
  async settleStoppedRuns(sessionId: string, turnId?: string): Promise<number> {
    const stopping = this.repository.stoppingRunsForSession(sessionId, turnId);
    let settled = 0;
    for (const run of stopping) {
      if (run.turnId) {
        const { masterActive, workersActive } = this.hasPendingExecution(sessionId, run.turnId);
        if (masterActive || workersActive) continue;
        await this.reconcileTurn(run.turnId, 'cancelled', run.reason ?? '用户已停止后台执行');
      } else {
        if (this.agent.isActive(sessionId) || this.agent.hasBackgroundTasks(sessionId)) continue;
        await this.write({
          type: 'finishRun',
          runId: run.id,
          status: 'cancelled',
          reason: run.reason ?? '用户已停止后台执行',
          eventMessage: '执行已取消',
        });
        await this.releaseEphemeralWorktree(run);
      }
      settled += 1;
    }
    const pendingEntries = [...this.pendingTurnOutcomes.entries()].filter(
      ([entryTurnId, entry]) => entry.sessionId === sessionId && (!turnId || entryTurnId === turnId),
    );
    for (const [entryTurnId, entry] of pendingEntries) {
      if (!this.pendingTurnOutcomes.has(entryTurnId)) continue;
      const { masterActive, workersActive } = this.hasPendingExecution(sessionId, entryTurnId);
      if (masterActive || workersActive) continue;
      await this.reconcileTurn(entryTurnId, entry.outcome, entry.reason);
      settled += 1;
    }
    return settled;
  }

  /** 由现有 publishTurn 入口转发；中间态精确投影，终态统一复用 TaskResultTracker 权威汇总。 */
  observeEvent(
    type: string,
    value: unknown,
    options?: { authoritative?: boolean; taskResult?: TaskResultSignal },
  ) {
    if (!value || typeof value !== 'object') return;
    const data = value as Record<string, unknown>;
    const turnId = typeof data.turnId === 'string' ? data.turnId : undefined;
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
    const executionRunId = typeof data.executionRunId === 'string' ? data.executionRunId : undefined;
    if (type === 'turn_started' && turnId) {
      let run = this.repository.runByTurnId(turnId);
      if (!run && executionRunId) {
        try { run = this.repository.run(executionRunId); } catch { return; }
      }
      if (run && (!sessionId || run.sessionId === sessionId)) {
        void this.write({ type: 'finishRun', runId: run.id, status: 'running', turnId, sessionId });
      }
      return;
    }
    if (type === 'approval_required' && turnId) {
      const run = this.repository.runByTurnId(turnId);
      if (run && (!sessionId || run.sessionId === sessionId)) {
        void this.write({
          type: 'finishRun', runId: run.id, status: 'waiting_approval',
          turnId, ...(sessionId ? { sessionId } : {}),
          eventMessage: typeof data.title === 'string' ? `等待审批：${data.title}` : '等待人工审批',
        });
      }
      return;
    }
    if (type === 'approval_resolved' && turnId) {
      const run = this.repository.runByTurnId(turnId);
      if (run && run.status === 'waiting_approval' && (!sessionId || run.sessionId === sessionId)) {
        void this.write({
          type: 'finishRun', runId: run.id, status: 'running',
          turnId, ...(sessionId ? { sessionId } : {}),
          eventMessage: data.decision === 'reject' ? '审批已拒绝，继续收尾' : '审批已处理，恢复执行',
        });
      }
      return;
    }
    if (type === 'turn_completed' && turnId) {
      this.rememberFinishedMainTurn(turnId);
      if (data.stepLimitReached === true) {
        this.pendingFailureReasons.set(turnId, '模型达到最大步数上限，任务未完成');
      }
    } else if (type === 'turn_error' && turnId && !data.recoverable) {
      this.rememberFinishedMainTurn(turnId);
      if (typeof data.message === 'string' && data.message.trim()) {
        this.pendingFailureReasons.set(turnId, data.message);
      }
    }
    if (type === 'turn_completed' && turnId && data.finishReason === 'aborted') {
      if (!options?.authoritative) {
        this.taskResults.accept(type as keyof StreamEvents, data as StreamEvents[keyof StreamEvents]);
      }
      void this.reconcileTurn(turnId, 'cancelled', '执行已中止');
      return;
    }
    const signal = options?.authoritative
      ? options.taskResult
      : this.taskResults.accept(type as keyof StreamEvents, data as StreamEvents[keyof StreamEvents]);
    if (!signal || !signal.key.startsWith('turn:')) {
      const hasPendingOutcome = Boolean(sessionId && [...this.pendingTurnOutcomes.entries()].some(
        ([entryTurnId, entry]) => entry.sessionId === sessionId && (!turnId || entryTurnId === turnId),
      ));
      if (type === 'task_completed' && sessionId && (
        this.repository.stoppingRunsForSession(sessionId, turnId).length > 0 || hasPendingOutcome
      )) {
        // task_completed 发布早于 OrchestratorEngine.finishWork() 从内存 active 集合移除，微任务内再补查一次。
        void this.settleStoppedRuns(sessionId, turnId);
        queueMicrotask(() => { void this.settleStoppedRuns(sessionId, turnId); });
      }
      return;
    }
    const settledTurnId = signal.key.slice(5);
    if (signal.outcome === 'completed') {
      void this.reconcileTurn(settledTurnId, 'succeeded');
      return;
    }
    let failureReason = this.pendingFailureReasons.get(settledTurnId) ?? '执行失败（主轮次或后台协作者未成功完成）';
    if (type === 'turn_error' && typeof data.message === 'string' && data.message.trim()) {
      failureReason = data.message;
    } else if (type === 'turn_completed' && data.stepLimitReached === true) {
      failureReason = '模型达到最大步数上限，任务未完成';
    } else if (type === 'task_completed' && data.task && typeof data.task === 'object') {
      const taskError = (data.task as Record<string, unknown>).errorMessage;
      if (typeof taskError === 'string' && taskError.trim() && !this.pendingFailureReasons.has(settledTurnId)) {
        failureReason = `后台协作者执行失败：${taskError}`;
      }
    }
    this.pendingFailureReasons.delete(settledTurnId);
    void this.reconcileTurn(settledTurnId, 'failed', failureReason);
  }

  private async reconcileTurn(turnId: string, outcome: 'succeeded' | 'failed' | 'cancelled', reason?: string) {
    const run = this.repository.runByTurnId(turnId);
    if (!run || !run.sessionId) {
      this.pendingTurnOutcomes.delete(turnId);
      return;
    }
    if (run.stopRequestedAt && outcome !== 'cancelled') {
      outcome = 'cancelled';
      reason = run.reason ?? '用户已停止后台执行';
    }
    // 统一终态门槛：取消、失败和成功均须确认主轮与所属后台 Worker 全部退出，再释放 Run、任务卡与 Worktree。
    const { masterActive, workersActive } = this.hasPendingExecution(run.sessionId, turnId);
    if (masterActive || workersActive) {
      if (outcome === 'cancelled' && !run.stopRequestedAt) {
        this.repository.markSessionStopRequested(run.sessionId, reason ?? '执行已中止', turnId);
      }
      this.pendingTurnOutcomes.set(turnId, { sessionId: run.sessionId, outcome, reason });
      const sessionId = run.sessionId;
      queueMicrotask(() => { void this.settleStoppedRuns(sessionId, turnId); });
      return;
    }
    this.pendingTurnOutcomes.delete(turnId);
    this.pendingFailureReasons.delete(turnId);
    let allowCursorAdvance = false;
    let expectedCursor: string | null = null;
    if (outcome === 'succeeded' && run.updatesScheduleCursor && run.scheduleId && run.targetSha
        && run.jobKind === 'incremental_review') {
      try {
        const schedule = this.repository.schedule(run.scheduleId);
        expectedCursor = schedule.lastSuccessfulCursor ?? null;
        if (!expectedCursor) {
          allowCursorAdvance = true;
        } else if (expectedCursor !== run.targetSha) {
          const rootPath = this.store.workspace(run.workspaceId).rootPath;
          const repo = rootPath ? detectGitRepo(rootPath) : null;
          if (repo) {
            // 仅当目标提交是当前游标的后代时才允许推进，防止乱序完成导致游标回退。
            allowCursorAdvance = await git(repo, ['merge-base', '--is-ancestor', expectedCursor, run.targetSha])
              .then(() => true).catch(() => false);
          }
        }
      } catch {
        allowCursorAdvance = false;
      }
    }
    await this.write({
      type: 'finishRun', runId: run.id, status: outcome, reason,
      allowCursorAdvance, expectedCursor,
      eventMessage: outcome === 'succeeded' ? '执行已完成，等待用户验收'
        : outcome === 'failed' ? `执行失败：${reason ?? '未知错误'}` : '执行已取消',
    });
    await this.releaseEphemeralWorktree(run);
  }

  private scheduleNext() {
    if (this.signal.aborted) return;
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = undefined;
    const next = this.repository.nextScheduleDueAt();
    if (!next) return;
    const wait = Math.max(1000, Math.min(2_147_000_000, Date.parse(next) - Date.now()));
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = undefined;
      void this.runDueSchedules().finally(() => this.scheduleNext());
    }, wait);
    this.scheduleTimer.unref?.();
  }

  private async runDueSchedules() {
    if (this.scheduleRunning || this.signal.aborted) return;
    this.scheduleRunning = true;
    try {
      for (const schedule of this.repository.dueSchedules(now())) {
        if (this.signal.aborted) return;
        await this.triggerSchedule(schedule);
      }
    } finally {
      this.scheduleRunning = false;
    }
  }

  private async triggerSchedule(schedule: BotSchedule & { permissionCap: 'read_only' | 'standard' }) {
    const nowDate = new Date();
    const scheduledFor = schedule.nextDueAt ?? nowDate.toISOString();
    const futureNextDueAt = nextScheduleDue(schedule.normalizedRule, schedule.timezone, nowDate);
    // 计算停机期间错过的计划槽位：latest 最多补跑最近一次，skip 直接跳过并推进至未来。
    const graceMs = 5 * 60_000;
    let cursorSlot = scheduledFor;
    let latestMissedSlot = scheduledFor;
    let missedCount = 1;
    let safety = 0;
    while (safety < 1000) {
      safety += 1;
      const candidate = nextScheduleDue(schedule.normalizedRule, schedule.timezone, new Date(cursorSlot));
      if (Date.parse(candidate) > nowDate.getTime()) break;
      latestMissedSlot = candidate;
      cursorSlot = candidate;
      missedCount += 1;
    }
    const lateMs = Math.max(0, nowDate.getTime() - Date.parse(scheduledFor));
    const isCatchUp = missedCount > 1 || lateMs > graceMs;
    const effectiveScheduledFor = isCatchUp ? latestMissedSlot : scheduledFor;
    const requestId = `schedule:${schedule.id}:${effectiveScheduledFor}`;
    if (this.repository.outboxByRequest(requestId)) {
      await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
        cursor: schedule.lastSuccessfulCursor ?? '', nextDueAt: futureNextDueAt });
      return;
    }
    if (isCatchUp && schedule.catchUpPolicy === 'skip') {
      await this.recordScheduleSkip(schedule, requestId, effectiveScheduledFor,
        `错过计划时间（累计 ${missedCount} 次），策略为 skip 不补跑，已推进至下次计划`);
      await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
        cursor: schedule.lastSuccessfulCursor ?? '', nextDueAt: futureNextDueAt });
      return;
    }
    const bot = this.bot(schedule.botId);
    try {
      this.validateUnattendedCapabilities(bot);
    } catch (error) {
      await this.recordScheduleSkip(schedule, requestId, effectiveScheduledFor,
        `无人值守只读校验未通过：${apiError(error).message}`);
      await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
        cursor: schedule.lastSuccessfulCursor ?? '', nextDueAt: futureNextDueAt });
      return;
    }
    if (this.repository.activeRunForSchedule(schedule.id)) {
      await this.recordScheduleSkip(schedule, requestId, effectiveScheduledFor,
        '同一计划仍有活跃执行，本次跳过以避免并发冲突');
      await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
        cursor: schedule.lastSuccessfulCursor ?? '', nextDueAt: futureNextDueAt });
      return;
    }
    const rootPath = this.store.workspace(bot.workspaceId).rootPath;
    const repo = rootPath ? detectGitRepo(rootPath) : null;
    let targetSha: string | null = null;
    let worktreePath: string | null = null;
    let worktreeId: string | null = null;
    let baseSha: string | null = schedule.jobKind === 'incremental_review' ? schedule.lastSuccessfulCursor : null;
    try {
      if (schedule.jobKind === 'incremental_review') {
        if (!repo) {
          await this.recordScheduleSkip(schedule, requestId, effectiveScheduledFor, '增量审查需要 Git 编码工作空间');
          await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
            cursor: schedule.lastSuccessfulCursor ?? '', nextDueAt: futureNextDueAt });
          return;
        }
        if (schedule.fetchBeforeRun) {
          await git(repo, ['fetch', '--quiet', '--prune'], {
            timeoutMs: 15_000, env: this.noInteractiveGitEnv(), allowFailure: true,
          });
        }
        targetSha = await this.resolveCommit(repo, schedule.targetRef || 'HEAD');
        if (!schedule.lastSuccessfulCursor) {
          await this.recordScheduleSkip(schedule, requestId, effectiveScheduledFor,
            `首次运行仅记录审查基准 ${targetSha}；全量审查需手动发起`, targetSha);
          await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
            cursor: targetSha, nextDueAt: futureNextDueAt });
          return;
        }
        if (schedule.lastSuccessfulCursor === targetSha) {
          await this.recordScheduleSkip(schedule, requestId, effectiveScheduledFor, '无新提交，未唤醒模型', targetSha);
          await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
            cursor: schedule.lastSuccessfulCursor, nextDueAt: futureNextDueAt });
          return;
        }
        const ancestor = await git(repo, ['merge-base', '--is-ancestor', schedule.lastSuccessfulCursor, targetSha])
          .then(() => true).catch(() => false);
        if (!ancestor) {
          await this.recordScheduleSkip(schedule, requestId, effectiveScheduledFor,
            '目标分支历史已被重写或不是快进，已停止增量并等待用户重置基准', targetSha);
          await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
            cursor: schedule.lastSuccessfulCursor, nextDueAt: futureNextDueAt });
          return;
        }
      } else if (repo && schedule.targetRef) {
        targetSha = await this.resolveCommit(repo, schedule.targetRef);
      }
      const session = await this.createBotSession(bot, 'run', `${bot.name} · ${schedule.jobKind}`);
      if (repo && targetSha) {
        const headSha = await this.resolveCommit(repo, 'HEAD');
        if (schedule.jobKind !== 'incremental_review') baseSha = headSha;
        if (targetSha !== headSha || Boolean(await gitStatus(repo))) {
          worktreeId = randomUUID();
          worktreePath = (await this.worktrees.createDetachedWorktree(repo, session.id, worktreeId, targetSha)).worktreePath;
        }
      }
      const timestamp = now();
      const run: ExecutionRun = {
        id: randomUUID(), taskId: null, botId: bot.id, scheduleId: schedule.id, scheduledFor: effectiveScheduledFor,
        trigger: 'scheduled', jobKind: schedule.jobKind, idempotencyKey: requestId, assignmentRevision: schedule.revision,
        configSnapshot: {
          botRevision: bot.revision, permissionCap: 'read_only', workspaceId: bot.workspaceId,
          harnessId: bot.preferredHarnessId, modelSource: bot.modelSource, modelId: bot.modelId,
          providerId: bot.providerId, reasoning: bot.reasoning, targetRef: schedule.targetRef,
        },
        workspaceId: bot.workspaceId, sessionId: session.id, turnId: null, workflowRunId: null, dagRunId: null,
        worktreeId, worktreePath, worktreeEphemeral: Boolean(worktreePath), baseSha, targetSha,
        updatesScheduleCursor: schedule.jobKind === 'incremental_review', status: 'pending', reason: null,
        evidenceRefs: [], notifyState: 'pending', startedAt: null, endedAt: null, createdAt: timestamp, updatedAt: timestamp,
      };
      const payload: DeliveryPayload = {
        prompt: schedule.prompt,
        permissionCap: 'read_only',
        harnessId: bot.preferredHarnessId, modelId: bot.modelId || undefined, providerId: bot.providerId || undefined,
        modelSource: bot.modelSource, reasoning: bot.reasoning,
      };
      await this.write({ type: 'createExecution', run, outboxRequestId: requestId, payload });
      await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
        cursor: schedule.lastSuccessfulCursor ?? '', nextDueAt: futureNextDueAt });
      await this.deliverOutbox(run.id);
    } catch (error) {
      await this.cleanupWorktree(bot.workspaceId, worktreePath);
      const failure = apiError(error);
      await this.recordScheduleSkip(schedule, requestId, effectiveScheduledFor,
        `定时触发失败，已推进至下次计划避免重复重试：${failure.message}`, targetSha ?? undefined).catch(() => {});
      await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
        cursor: schedule.lastSuccessfulCursor ?? '', nextDueAt: futureNextDueAt }).catch(() => {});
    }
  }

  private async recordScheduleSkip(schedule: BotSchedule, requestId: string, scheduledFor: string,
    reason: string, targetSha?: string) {
    const timestamp = now();
    await this.write({
      type: 'recordSkippedRun',
      run: {
        id: randomUUID(), taskId: null, botId: schedule.botId, scheduleId: schedule.id, scheduledFor,
        trigger: 'scheduled', jobKind: schedule.jobKind, idempotencyKey: requestId,
        assignmentRevision: schedule.revision, configSnapshot: { targetRef: schedule.targetRef },
        workspaceId: this.bot(schedule.botId).workspaceId, sessionId: null, turnId: null,
        workflowRunId: null, dagRunId: null, worktreeId: null, worktreePath: null, worktreeEphemeral: false,
        baseSha: schedule.lastSuccessfulCursor, targetSha: targetSha ?? null,
        updatesScheduleCursor: schedule.jobKind === 'incremental_review', status: 'skipped', reason,
        evidenceRefs: [], notifyState: 'silent', startedAt: timestamp, endedAt: timestamp,
        createdAt: timestamp, updatedAt: timestamp,
      },
    });
  }
}
