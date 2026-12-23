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
import type { Input, Publish, Session } from '../shared/contract.ts';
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
  private readonly mainTurnCompleted = new Set<string>();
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
    await this.write({ type: 'recoverAmbiguousOutbox' });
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
    const harnesses = new Set([profile.preferredHarnessId, ...profile.allowedHarnesses]);
    for (const harnessId of harnesses) {
      if (!this.harnessCapability(harnessId).enforcedReadOnly) {
        throw new ApiError(40301, `引擎「${harnessId}」尚未通过五维只读保护验证，不能绑定只读 Bot 或无人值守计划`);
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

  async updateBotMemory(id: string, input: Record<string, unknown>) {
    return this.write({ type: 'updateBotMemory', id, input });
  }

  schedules(botId: string) {
    return this.repository.schedules(botId);
  }

  async createSchedule(botId: string, input: Parameters<ProjectControlRepository['createSchedule']>[2]) {
    const bot = this.bot(botId);
    this.validateBotCapabilities(bot);
    const schedule = await this.write<BotSchedule>({ type: 'createSchedule', id: randomUUID(), botId, input });
    this.scheduleNext();
    return schedule;
  }

  async updateSchedule(id: string, input: Record<string, unknown>) {
    const current = this.repository.schedule(id);
    const bot = this.bot(current.botId);
    this.validateBotCapabilities(bot);
    const schedule = await this.write<BotSchedule>({ type: 'updateSchedule', id, input });
    this.scheduleNext();
    return schedule;
  }

  async runScheduleNow(scheduleId: string): Promise<ExecutionRun> {
    const schedule = this.repository.schedule(scheduleId);
    const bot = this.bot(schedule.botId);
    this.validateBotCapabilities(bot);
    const session = await this.createBotSession(bot, 'run', `${bot.name} · 手动执行 ${schedule.jobKind}`);
    const requestId = `schedule-now:${scheduleId}:${randomUUID()}`;
    const timestamp = now();
    const run: ExecutionRun = {
      id: randomUUID(), taskId: null, botId: bot.id, scheduleId: schedule.id, scheduledFor: null,
      trigger: 'manual', jobKind: schedule.jobKind, idempotencyKey: requestId,
      assignmentRevision: schedule.revision, configSnapshot: { botRevision: bot.revision, permissionCap: bot.permissionCap },
      workspaceId: bot.workspaceId, sessionId: session.id, turnId: null, workflowRunId: null, dagRunId: null,
      worktreeId: null, worktreePath: null, worktreeEphemeral: false, baseSha: null, targetSha: null,
      updatesScheduleCursor: false, status: 'pending', reason: null, evidenceRefs: [], notifyState: 'pending',
      startedAt: null, endedAt: null, createdAt: timestamp, updatedAt: timestamp,
    };
    const payload: DeliveryPayload = {
      prompt: schedule.prompt,
      ...(bot.permissionCap === 'read_only' ? { permissionCap: 'read_only' as const } : {}),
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

  private async executionSession(task: ProjectTask, input: AssignProjectTaskInput,
    bot: BotProfile | undefined, title: string): Promise<Session> {
    if (input.linkedSessionId) {
      const linked = this.store.session(input.linkedSessionId);
      if (linked.workspaceId !== task.workspaceId) throw new ApiError(40301, '关联会话不属于任务卡工作空间');
      return linked;
    }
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
    const updatedTask = await this.write<ProjectTask>({
      type: 'createExecution',
      run,
      outboxRequestId: input.requestId,
      payload,
      expectedTaskRevision: task.revision,
      taskStatus: 'queued',
      taskActiveRunId: run.id,
      eventMessage: `已指派${bot ? ' Bot「' + bot.name + '」' : ' Agent「' + harnessId + '」'}`,
    });
    await this.deliverOutbox(run.id);
    return this.repository.taskDetail(updatedTask.id);
  }

  private async waitForStop(run: ExecutionRun, timeoutMs: number): Promise<boolean> {
    if (!run.sessionId) return true;
    const sessionId = run.sessionId;
    const running = () => this.agent.isActive(sessionId) || this.agent.hasBackgroundTasks(sessionId);
    if (!running()) return true;
    try {
      await this.agent.abort(sessionId, run.turnId ?? undefined);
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
    const stopping = await this.write<ProjectTask>({
      type: 'beginReassign', taskId, expectedRevision: task.revision, expectedRunId: oldRun.id,
    });
    const stopped = await this.waitForStop(oldRun, input.stopTimeoutMs ?? 15_000);
    if (!stopped) {
      await this.write({
        type: 'abortReassign', taskId, revision: stopping.revision, previousStatus,
        reason: '原执行或协作者在超时前未确认退出，未启动新执行',
      });
      throw new ApiError(40901, '原执行尚未确认退出，转派已中止；未启动新执行');
    }
    const { bot, harnessId } = this.validateAssignee(stopping, input);
    const session = await this.executionSession(stopping, { ...input, linkedSessionId: input.linkedSessionId ?? undefined },
      bot, `${stopping.title} · 重新执行`);
    const run = this.buildRun({
      task: stopping, session, bot, harnessId, trigger: 'task', jobKind: 'general',
      requestId: input.requestId, assignmentRevision: stopping.revision + 1,
    });
    const payload = this.deliveryPayload(input, bot, this.promptForTask(stopping));
    const updated = await this.write<ProjectTask>({
      type: 'finishReassign', taskId, revision: stopping.revision, previousRunId: oldRun.id, run,
      outboxRequestId: input.requestId, payload,
    });
    await this.deliverOutbox(run.id);
    return this.repository.taskDetail(updated.id);
  }

  async acceptTask(taskId: string, input: AcceptProjectTaskInput): Promise<ProjectTask> {
    return this.write<ProjectTask>({ type: 'acceptTask', taskId, input });
  }

  async reworkTask(taskId: string, expectedRevision: number, reason: string): Promise<ProjectTask> {
    return this.write<ProjectTask>({ type: 'reworkTask', taskId, expectedRevision, reason });
  }

  async cancelTask(taskId: string, expectedRevision: number, reason: string): Promise<ProjectTask> {
    const task = this.repository.task(taskId);
    if (task.revision !== expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    if (!task.activeRunId) {
      return this.write<ProjectTask>({ type: 'cancelIdleTask', taskId, expectedRevision, reason });
    }
    const run = this.repository.run(task.activeRunId);
    if (!await this.waitForStop(run, 15_000)) throw new ApiError(40901, '原执行尚未确认退出，任务未标记为已取消');
    await this.write({
      type: 'finishRun', runId: run.id, status: 'cancelled', reason, eventMessage: '任务已取消',
    });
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

  private async reviewTarget(task: ProjectTask, input: {
    targetSha?: string; targetRef?: string; linkedSessionId?: string | null;
    harnessId?: string; providerId?: string; modelId?: string; modelSource?: 'default' | 'native' | 'creaone';
    reasoning?: 'auto' | 'low' | 'medium' | 'high';
  }, requestId: string): Promise<ProjectTask> {
    if (task.activeRunId) throw new ApiError(40901, '任务卡已有活跃执行，请等待完成或先转派');
    const assigneeKind = input.harnessId || !task.assigneeId ? 'agent' : task.assigneeKind;
    const assigneeId = input.harnessId ?? task.assigneeId;
    const bot = task.assigneeKind === 'bot' && task.assigneeId && !input.harnessId
      ? this.bot(task.assigneeId) : undefined;
    await this.validateAssignee(task, {
      requestId, expectedRevision: task.revision, assigneeKind: assigneeKind === 'bot' ? 'bot' : 'agent',
      assigneeId,
    });
    const session = await this.executionSession(task, {
      requestId, expectedRevision: task.revision, assigneeKind: assigneeKind === 'bot' ? 'bot' : 'agent',
      assigneeId, linkedSessionId: input.linkedSessionId ?? undefined, harnessId: input.harnessId,
    }, bot, `${task.title} · 复验`);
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
      task, session, bot, harnessId: input.harnessId ?? bot?.preferredHarnessId ?? assigneeId ?? 'creaone-native',
      trigger: 'review', jobKind: 'regression', requestId, updatesScheduleCursor: false,
      targetSha, baseSha, worktreeId, worktreePath, worktreeEphemeral: Boolean(worktreePath),
    });
    const payload = this.deliveryPayload({
      requestId, expectedRevision: task.revision, assigneeKind: assigneeKind === 'bot' ? 'bot' : 'agent',
      assigneeId, harnessId: input.harnessId, modelId: input.modelId, providerId: input.providerId,
      modelSource: input.modelSource, reasoning: input.reasoning,
    }, bot, this.promptForTask(task, targetSha
      ? `请针对提交 ${targetSha} 重新执行验收并给出可核验证据。不要修改代码，不推进定时计划游标。`
      : '请重新执行验收并给出可核验证据。不要修改代码，不推进定时计划游标。'));
    await this.write({
      type: 'createExecution', run, outboxRequestId: requestId, payload,
      expectedTaskRevision: task.revision, taskStatus: 'queued', taskActiveRunId: run.id,
      eventMessage: '已发起复验（不推进定时计划游标）',
    });
    await this.deliverOutbox(run.id);
    return this.repository.taskDetail(task.id);
  }

  verifyTask(taskId: string, input: {
    requestId: string; expectedRevision: number; targetSha?: string; targetRef?: string;
    assigneeKind?: 'agent' | 'bot'; assigneeId?: string | null; linkedSessionId?: string | null;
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
    if (!run.sessionId) {
      await this.failOutbox(claimed.id, runId, '执行缺少关联会话');
      return;
    }
    const snapshot = run.configSnapshot as Record<string, unknown>;
    const payload = claimed.payload as unknown as DeliveryPayload;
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
      if ((frozenReadOnly || currentReadOnly) && !this.harnessCapability(harnessId).enforcedReadOnly) {
        await this.failOutbox(claimed.id, runId, '引擎只读能力已失效或未通过验证，出队被阻止');
        return;
      }
      payload.permissionCap = frozenReadOnly || currentReadOnly ? 'read_only' : undefined;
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
        const queue = this.queues.add(run.sessionId, message);
        await this.write({
          type: 'finishOutbox', id: claimed.id, state: 'dispatched',
          receipt: { mode: 'queued', sessionId: run.sessionId, queueRevision: queue.revision },
          run: { sessionId: run.sessionId, status: queue.paused ? 'queued' : 'queued',
            reason: queue.paused ?? undefined },
        });
        return;
      }
      const started = this.agent.start(run.sessionId, message);
      await started.ready;
      await this.write({
        type: 'finishOutbox', id: claimed.id, state: 'dispatched',
        receipt: { mode: 'started', sessionId: run.sessionId, turnId: started.turnId },
        run: { sessionId: run.sessionId, turnId: started.turnId, status: 'running' },
      });
    } catch (error) {
      const failure = apiError(error);
      await this.write({
        type: 'finishOutbox', id: claimed.id, state: 'failed', error: failure.message,
        run: { sessionId: run.sessionId, status: 'failed', reason: failure.message },
      });
      await this.write({
        type: 'finishRun', runId, status: 'failed', reason: failure.message, eventMessage: `执行启动失败：${failure.message}`,
      });
    }
  }

  private async failOutbox(outboxId: string, runId: string, reason: string) {
    await this.write({ type: 'finishOutbox', id: outboxId, state: 'failed', error: reason });
    await this.write({ type: 'finishRun', runId, status: 'failed', reason, eventMessage: reason });
  }

  /** 由现有 publishTurn 入口转发；只投影真实权威事件，不额外触发模型。 */
  observeEvent(type: string, value: unknown) {
    if (!value || typeof value !== 'object') return;
    const data = value as Record<string, unknown>;
    const turnId = typeof data.turnId === 'string' ? data.turnId : undefined;
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
    if (type === 'turn_started' && turnId) {
      const run = this.repository.runByTurnId(turnId)
        ?? this.repository.runs({ limit: 200 }).items.find(item => item.sessionId === sessionId &&
          ['pending', 'queued', 'running'].includes(item.status));
      if (run) void this.write({ type: 'finishRun', runId: run.id, status: 'running', turnId, sessionId });
    } else if (type === 'turn_completed' && turnId) {
      this.mainTurnCompleted.add(turnId);
      void this.reconcileTurn(turnId, data.finishReason === 'aborted' ? 'cancelled' : 'succeeded');
    } else if (type === 'turn_error' && turnId && !data.recoverable) {
      void this.reconcileTurn(turnId, 'failed', typeof data.message === 'string' ? data.message : '执行失败');
    } else if ((type === 'task_completed' || type === 'task_discarded' || type === 'task_merged') && sessionId) {
      const run = this.repository.runs({ limit: 20 }).items.find(item => item.sessionId === sessionId &&
        item.status === 'running' && item.turnId && this.mainTurnCompleted.has(item.turnId));
      if (run?.turnId) void this.reconcileTurn(run.turnId, 'succeeded');
    }
  }

  private async reconcileTurn(turnId: string, outcome: 'succeeded' | 'failed' | 'cancelled', reason?: string) {
    const run = this.repository.runByTurnId(turnId);
    if (!run || !run.sessionId) return;
    if (outcome === 'succeeded' && this.agent.hasBackgroundTasks(run.sessionId, turnId)) return;
    await this.write({
      type: 'finishRun', runId: run.id, status: outcome, reason,
      eventMessage: outcome === 'succeeded' ? '执行已完成，等待用户验收'
        : outcome === 'failed' ? `执行失败：${reason ?? '未知错误'}` : '执行已取消',
    });
    if (run.worktreeEphemeral && run.worktreePath) {
      const rootPath = this.store.workspace(run.workspaceId).rootPath;
      const repo = rootPath ? detectGitRepo(rootPath) : null;
      await this.worktrees.removeWorktree(repo, run.worktreePath, 'creaone/wt/0').catch(() => {});
      await this.write({ type: 'clearWorktree', runId: run.id }).catch(() => {});
    }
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
    const scheduledFor = schedule.nextDueAt ?? now();
    const nextDueAt = nextScheduleDue(schedule.normalizedRule, schedule.timezone, new Date(scheduledFor));
    const requestId = `schedule:${schedule.id}:${scheduledFor}`;
    if (this.repository.outboxByRequest(requestId)) {
      await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
        cursor: schedule.lastSuccessfulCursor ?? '', nextDueAt });
      return;
    }
    const bot = this.bot(schedule.botId);
    const rootPath = this.store.workspace(bot.workspaceId).rootPath;
    const repo = rootPath ? detectGitRepo(rootPath) : null;
    let targetSha: string | null = null;
    if (schedule.jobKind === 'incremental_review') {
      if (!repo) {
        await this.recordScheduleSkip(schedule, requestId, scheduledFor, '增量审查需要 Git 编码工作空间');
        await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
          cursor: schedule.lastSuccessfulCursor ?? '', nextDueAt });
        return;
      }
      if (schedule.fetchBeforeRun) {
        await git(repo, ['fetch', '--quiet', '--prune'], {
          timeoutMs: 15_000, env: this.noInteractiveGitEnv(), allowFailure: true,
        });
      }
      targetSha = await this.resolveCommit(repo, schedule.targetRef || 'HEAD');
      if (!schedule.lastSuccessfulCursor) {
        await this.recordScheduleSkip(schedule, requestId, scheduledFor,
          `首次运行仅记录审查基准 ${targetSha}；全量审查需手动发起`, targetSha);
        await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
          cursor: targetSha, nextDueAt });
        return;
      }
      if (schedule.lastSuccessfulCursor === targetSha) {
        await this.recordScheduleSkip(schedule, requestId, scheduledFor, '无新提交，未唤醒模型', targetSha);
        await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
          cursor: schedule.lastSuccessfulCursor, nextDueAt });
        return;
      }
      const ancestor = await git(repo, ['merge-base', '--is-ancestor', schedule.lastSuccessfulCursor, targetSha])
        .then(() => true).catch(() => false);
      if (!ancestor) {
        await this.recordScheduleSkip(schedule, requestId, scheduledFor,
          '目标分支历史已被重写或不是快进，已停止增量并等待用户重置基准', targetSha);
        await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
          cursor: schedule.lastSuccessfulCursor, nextDueAt });
        return;
      }
    } else if (repo && schedule.targetRef) {
      targetSha = await this.resolveCommit(repo, schedule.targetRef);
    }
    const session = await this.createBotSession(bot, 'run', `${bot.name} · ${schedule.jobKind}`);
    let worktreePath: string | null = null;
    let worktreeId: string | null = null;
    let baseSha: string | null = null;
    if (repo && targetSha) {
      baseSha = await this.resolveCommit(repo, 'HEAD');
      if (targetSha !== baseSha || Boolean(await gitStatus(repo))) {
        worktreeId = randomUUID();
        worktreePath = (await this.worktrees.createDetachedWorktree(repo, session.id, worktreeId, targetSha)).worktreePath;
      }
    }
    const timestamp = now();
    const run: ExecutionRun = {
      id: randomUUID(), taskId: null, botId: bot.id, scheduleId: schedule.id, scheduledFor,
      trigger: 'scheduled', jobKind: schedule.jobKind, idempotencyKey: requestId, assignmentRevision: schedule.revision,
      configSnapshot: {
        botRevision: bot.revision, permissionCap: bot.permissionCap, workspaceId: bot.workspaceId,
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
      ...(bot.permissionCap === 'read_only' ? { permissionCap: 'read_only' as const } : {}),
      harnessId: bot.preferredHarnessId, modelId: bot.modelId || undefined, providerId: bot.providerId || undefined,
      modelSource: bot.modelSource, reasoning: bot.reasoning,
    };
    await this.write({ type: 'createExecution', run, outboxRequestId: requestId, payload });
    await this.write({ type: 'advanceSchedule', scheduleId: schedule.id, expectedRevision: schedule.revision,
      cursor: schedule.lastSuccessfulCursor ?? '', nextDueAt });
    await this.deliverOutbox(run.id);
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
