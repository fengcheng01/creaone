import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { canonicalDirectory } from '../platform/paths.ts';
import type { Input, Publish, Session, StreamEvents } from '../shared/contract.ts';
import { ApiError, apiError, retryableBlockerOf } from '../shared/errors.ts';
import type {
  AcceptProjectTaskInput,
  AssignProjectTaskInput,
  CreateProjectTaskInput,
  ExecutionOutboxItem,
  ExecutionRun,
  ExecutionRunStatus,
  ProjectControlUpdatedPayload,
  ProjectTask,
} from '../shared/project-control.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { DatabaseWriteOp } from '../storage/database-write-worker.ts';
import type { Store } from '../storage/db.ts';
import { detectGitRepo, detectGitRepoStrictAsync, git } from '../storage/git-checkpoints.ts';
import {
  GitWorktrees,
  normalizeComparableWorktreePath,
  readRepoIdentity,
  resolveGitCommonDir,
  resolveWorktreeAdminLink,
} from '../storage/git-worktrees.ts';
import { PersonalAssistantRepository } from '../storage/personal-assistant-repository.ts';
import { ProjectControlRepository, type ProjectControlWriteOp } from '../storage/project-control-repository.ts';
import { TaskResultTracker, type TaskResultSignal } from './activity-results.ts';
import type { HarnessRegistry } from './harnesses/registry.ts';
import type { SessionRouter } from './harnesses/session-router.ts';
import type { MessageQueues } from './message-queue.ts';
import type { Models } from './models.ts';
import type { PersonalAssistantService } from './personal-assistant-service.ts';

interface ProjectControlOptions {
  home: string;
  store: Store;
  writer?: DatabaseWriter;
  agent: SessionRouter;
  queues: MessageQueues;
  registry: HarnessRegistry;
  models?: Models;
  publish: Publish;
  isBusy: (sessionId: string) => boolean;
  signal: AbortSignal;
  /** 可选注入个人助手服务（用于时钟对齐与唤醒协同）。 */
  assistant?: PersonalAssistantService;
  /** 可选注入严格 Git 探测函数（默认 detectGitRepoStrictAsync，便于测试精确模拟超时）。 */
  detectGitRepoStrict?: typeof detectGitRepoStrictAsync;
  /** 可选注入恢复退避基础延迟（毫秒，默认 120ms，便于测试验证有界退避与让出周期）。 */
  recoveryBackoffBaseMs?: number;
  /** 全局 SSE 轻量变更广播（project_control_updated）。 */
  broadcast?: (payload: ProjectControlUpdatedPayload) => void;
}

type DeliveryPayload = {
  prompt: string;
  taskId?: string;
  runId?: string;
  workspaceId?: string;
  originTopicId?: string | null;
  skipDuplicatePermissionGate?: boolean;
  harnessId?: string;
  modelId?: string;
  providerId?: string;
  modelSource?: 'default' | 'native' | 'creaone';
  reasoning?: 'auto' | 'low' | 'medium' | 'high';
};

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const now = () => new Date().toISOString();
const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const TERMINAL_RUN_STATUSES: ReadonlySet<ExecutionRunStatus> = new Set([
  'succeeded', 'failed', 'cancelled', 'skipped', 'interrupted', 'needs_review',
]);

/**
 * 纯项目任务、隔离工作树、持久队列投递与个人助手结果/通知回流服务。
 * V2.1 已彻底移除旧多 Bot CRUD/咨询/委派/定时调度与圆桌；
 * 普通项目任务（trigger='task'|'review'）独立于个人助手授权，助手交办任务（trigger='assistant'）
 * 每次投递前均实时复核最新授权与预算并在目标授权项目下创建独立执行会话。
 */
export class ProjectControlService {
  readonly store: Store;
  readonly repository: ProjectControlRepository;
  private readonly writer?: DatabaseWriter;
  private readonly agent: SessionRouter;
  private readonly queues: MessageQueues;
  private readonly registry: HarnessRegistry;
  private readonly publish: Publish;
  private readonly isBusy: ProjectControlOptions['isBusy'];
  private readonly signal: AbortSignal;
  private readonly assistant?: PersonalAssistantService;
  private readonly assistantRepo: PersonalAssistantRepository;
  private readonly broadcast?: ProjectControlOptions['broadcast'];
  private readonly detectGitRepoStrict: typeof detectGitRepoStrictAsync;
  private readonly worktrees: GitWorktrees;
  private readonly taskResults = new TaskResultTracker();
  /** 记录已产出权威终态、但因主轮或后台 Worker 尚未完全退出而暂缓收尾的轮次。 */
  private readonly pendingTurnOutcomes = new Map<string, {
    sessionId: string;
    outcome: 'succeeded' | 'failed' | 'cancelled';
    reason?: string;
  }>();
  /** 记录主轮挂起等待后台 Worker 期间的原始失败原因，确保收尾时不丢失具体报错。 */
  private readonly pendingFailureReasons = new Map<string, string>();
  /** 记录已发出终态事件的主轮，避开 active.delete 微任务窗口。 */
  private readonly finishedMainTurns = new Set<string>();
  /** F05/G09：仅记录需要话题回流的助手运行启动前会话最大事件序号（带 FIFO 上限），终态与异常时统一释放。 */
  private readonly runBaselineSeqs = new Map<string, number>();
  /** G01/H01：同时按 taskId、runId、turnId 精细追踪已调用 start 但尚未确认收尾的活跃/预检中轮次。 */
  private readonly activeStartedRunByTask = new Map<string, { runId: string; sessionId: string; turnId: string }>();
  private readonly activeStartedRunByRunId = new Map<string, { taskId: string | null; sessionId: string; turnId: string }>();
  private readonly activeStartedRunByTurnId = new Map<string, { runId: string; taskId: string | null; sessionId: string }>();
  /** H03：暂存早于写线程完成 turnId 绑定的终态事件，待绑定后严格结算一次。 */
  private readonly earlyTurnOutcomes = new Map<string, {
    sessionId?: string;
    outcome: 'succeeded' | 'failed' | 'cancelled';
    reason?: string;
  }>();
  /** H01：标记正在执行取消/转派停机的 runId，避免预检中止触发的 ready reject 抢先将运行误写为 failed。 */
  private readonly cancellingRunIds = new Set<string>();
  /** I03：记录已开始启动（含出队预检中）的 ready Promise，确保取消/转派返回时队列启动锁已释放。 */
  private readonly inFlightReadyByRunId = new Map<string, Promise<void>>();
  private readonly queueLifecycleHook: {
    onExecutionRunStarting: (info: {
      runId: string; sessionId: string; turnId: string; queueItemId: string; ready: Promise<void>;
    }) => void;
    isExecutionRunCancelled: (runId: string) => boolean;
  };
  /** G05/H04/H05：记录派发前读取状态/配置失败（unknown）而暂时滞留 dispatching 的投递，带退避自动恢复。 */
  private readonly stuckDispatchingOutboxIds = new Map<string, {
    runId: string;
    reason: string;
    pendingSessionId?: string;
    pendingWorktree?: {
      worktreePath: string;
      worktreeBranch?: string | null;
      baseSha?: string | null;
      initialHeadSha?: string | null;
      initialStatusSnapshot?: string | null;
    };
  }>();
  private readonly recoveryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly recoveryBackoffBaseMs: number;
  private delivering = false;
  private deliverAgain = false;
  private readonly deliveringIds = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(options: ProjectControlOptions) {
    this.store = options.store;
    this.writer = options.writer;
    this.agent = options.agent;
    this.queues = options.queues;
    this.registry = options.registry;
    this.publish = options.publish;
    this.isBusy = options.isBusy;
    this.signal = options.signal;
    this.assistant = options.assistant;
    this.assistantRepo = options.assistant?.repository ?? new PersonalAssistantRepository(options.store);
    this.broadcast = options.broadcast;
    this.detectGitRepoStrict = options.detectGitRepoStrict ?? detectGitRepoStrictAsync;
    this.recoveryBackoffBaseMs = Math.max(10, options.recoveryBackoffBaseMs ?? 120);
    this.repository = new ProjectControlRepository(options.store);
    this.worktrees = new GitWorktrees(canonicalDirectory(options.home));
    // I03：挂接队列出队生命周期，覆盖出队异步预检期的精确中止与取消不暂停队列。
    this.queueLifecycleHook = {
      onExecutionRunStarting: ({ runId, sessionId, turnId, ready }) => {
        let taskId: string | null = null;
        try {
          const run = this.repository.run(runId);
          taskId = run.taskId ?? null;
          this.registerStartedRun(run, sessionId, turnId);
        } catch {
          this.activeStartedRunByRunId.set(runId, { taskId: null, sessionId, turnId });
          this.activeStartedRunByTurnId.set(turnId, { runId, taskId: null, sessionId });
        }
        this.inFlightReadyByRunId.set(runId, ready);
        // J06：队列预检失败且未绑定到持久化运行时，立即按精确 turnId 清理内存登记与早到终态缓存。
        void ready.catch(() => {
          try {
            if (!this.repository.runByTurnId(turnId)) {
              this.clearActiveStartedRunForTask(taskId, runId, turnId);
            }
          } catch {
            this.clearActiveStartedRunForTask(taskId, runId, turnId);
          }
        }).finally(() => {
          if (this.inFlightReadyByRunId.get(runId) === ready) {
            this.inFlightReadyByRunId.delete(runId);
          }
        });
      },
      isExecutionRunCancelled: (runId) => {
        if (this.cancellingRunIds.has(runId)) return true;
        try {
          return this.repository.run(runId).status === 'cancelled';
        } catch {
          return false;
        }
      },
    };
    this.queues.registerExecutionLifecycle?.(this.queueLifecycleHook);
  }

  private notify(
    entity: ProjectControlUpdatedPayload['entity'],
    action: ProjectControlUpdatedPayload['action'],
    id: string,
    extra: Partial<Pick<ProjectControlUpdatedPayload, 'workspaceId' | 'taskId' | 'revision'>> = {},
  ) {
    try {
      this.broadcast?.({ entity, action, id, ...extra, at: now() });
    } catch {
      // 通知失败不能影响已提交的业务状态。
    }
  }

  private notifyRun(
    run: Pick<ExecutionRun, 'id' | 'taskId' | 'workspaceId'>,
    action: 'created' | 'status_changed' = 'status_changed',
  ) {
    this.notify('run', action, run.id, { taskId: run.taskId ?? undefined, workspaceId: run.workspaceId });
  }

  private async write<T = unknown>(operation: DatabaseWriteOp): Promise<T> {
    if (this.writer) return this.writer.run<T>(operation);
    if (operation.type === 'createSession') return this.store.createSession(operation.input) as T;
    if (operation.type === 'appendEvent') {
      return this.store.append(
        operation.sessionId, operation.role, operation.eventType, operation.payload,
        operation.eventId, operation.createdAt,
      ) as T;
    }
    return new ProjectControlRepository(this.store).execute(operation as ProjectControlWriteOp) as T;
  }

  async start() {
    const recovered = await this.write<{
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
    }>({ type: 'reconcileAfterRestart' });
    for (const item of recovered?.cleanupWorktrees ?? []) {
      const cleaned = await this.cleanupWorktree(
        item.workspaceId,
        item.worktreePath,
        item.worktreeBranch,
        {
          baseSha: item.baseSha,
          targetSha: item.targetSha,
          worktreeRepoId: item.worktreeRepoId ?? null,
          worktreeInstanceId: item.worktreeInstanceId ?? null,
        },
      );
      // L08/M06：仅在目录与原仓库 Git worktree 登记均正面核验清理成功后才清空数据库路径。
      if (cleaned.ok) {
        await this.write({ type: 'clearWorktree', runId: item.runId }).catch(() => {});
      }
    }
    await this.deliverPending();
    this.timer = setInterval(() => {
      if (this.signal.aborted) return;
      void this.deliverPending().catch(() => {});
    }, 5_000);
    this.timer.unref?.();
  }

  dispose() {
    this.queues.unregisterExecutionLifecycle?.(this.queueLifecycleHook);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const t of this.recoveryTimers) clearTimeout(t);
    this.recoveryTimers.clear();
    this.inFlightReadyByRunId.clear();
  }

  runForTurn(turnId: string): ExecutionRun | undefined {
    return this.repository.runByTurnId(turnId);
  }

  tasks(filters: Parameters<ProjectControlRepository['tasks']>[0]) {
    return this.repository.tasks(filters);
  }

  task(id: string): ProjectTask {
    return this.repository.taskDetail(id);
  }

  runs(filters: Parameters<ProjectControlRepository['runs']>[0]) {
    return this.repository.runs(filters);
  }

  async createTask(input: CreateProjectTaskInput): Promise<ProjectTask> {
    const task = await this.write<ProjectTask>({
      type: 'createProjectTask',
      id: randomUUID(),
      input,
    });
    this.notify('task', 'created', task.id, { workspaceId: task.workspaceId, taskId: task.id, revision: task.revision });
    return task;
  }

  async updateTask(id: string, input: Record<string, unknown>, expectedRevision: number): Promise<ProjectTask> {
    const task = await this.write<ProjectTask>({ type: 'updateProjectTask', id, input, expectedRevision });
    this.notify('task', 'updated', task.id, { workspaceId: task.workspaceId, taskId: task.id, revision: task.revision });
    return task;
  }

  async archiveTask(id: string, expectedRevision: number): Promise<ProjectTask> {
    const task = await this.write<ProjectTask>({ type: 'archiveProjectTask', id, expectedRevision });
    this.notify('task', 'archived', task.id, { workspaceId: task.workspaceId, taskId: task.id, revision: task.revision });
    return task;
  }

  private validateAssignee(input: AssignProjectTaskInput): string {
    const harnessId = input.harnessId ?? input.assigneeId ?? 'creaone-native';
    if (!this.registry.has(harnessId)) throw new ApiError(40001, '所选 Agent 引擎不存在');
    return harnessId;
  }

  private validateLinkedSession(task: ProjectTask, linkedSessionId: string | null | undefined): Session | undefined {
    if (!linkedSessionId) return undefined;
    const linked = this.store.session(linkedSessionId);
    if (linked.workspaceId !== task.workspaceId) throw new ApiError(40301, '关联会话不属于任务卡工作空间');
    if (this.repository.isAssistantTopicSession(linkedSessionId)) {
      throw new ApiError(40301, '普通项目任务不能关联个人助手专属话题会话');
    }
    return linked;
  }

  private async executionSession(task: ProjectTask, harnessId: string, title: string, linkedSessionId?: string | null): Promise<Session> {
    const linked = this.validateLinkedSession(task, linkedSessionId);
    if (linked) return linked;
    return this.write<Session>({
      type: 'createSession',
      input: {
        workspaceId: task.workspaceId,
        title,
        harnessId,
        permissionMode: 'standard',
      },
    });
  }

  private promptForTask(task: ProjectTask, extra?: string): string {
    return [
      task.title,
      task.description,
      task.acceptanceCriteria.length
        ? '验收清单：\n' + task.acceptanceCriteria.map(item => `- [${item.required ? '必需' : '可选'}] ${item.text}`).join('\n')
        : '',
      extra ?? '',
    ].filter(Boolean).join('\n\n');
  }

  private buildRun(input: {
    task: ProjectTask;
    session: Session | null;
    harnessId: string;
    trigger: ExecutionRun['trigger'];
    jobKind: ExecutionRun['jobKind'];
    requestId: string;
    config?: Partial<Pick<AssignProjectTaskInput, 'modelId' | 'providerId' | 'modelSource' | 'reasoning'>>;
    configExtra?: Record<string, unknown>;
    notifyState?: ExecutionRun['notifyState'];
    targetSha?: string | null;
    baseSha?: string | null;
    worktreeId?: string | null;
    worktreePath?: string | null;
    worktreeRepoId?: string | null;
    worktreeInstanceId?: string | null;
    worktreeEphemeral?: boolean;
    assignmentRevision?: number;
  }): ExecutionRun {
    const timestamp = now();
    return {
      id: randomUUID(),
      taskId: input.task.id,
      watchId: null,
      scheduledFor: null,
      trigger: input.trigger,
      jobKind: input.jobKind,
      idempotencyKey: `request:${input.requestId}`,
      assignmentRevision: input.assignmentRevision ?? input.task.revision,
      configSnapshot: {
        taskRevision: input.task.revision,
        harnessId: input.harnessId,
        modelId: input.config?.modelId,
        providerId: input.config?.providerId,
        modelSource: input.config?.modelSource,
        reasoning: input.config?.reasoning,
        workspaceId: input.task.workspaceId,
        ...(input.configExtra ?? {}),
      },
      workspaceId: input.task.workspaceId,
      sessionId: input.session?.id ?? null,
      turnId: null,
      workflowRunId: null,
      dagRunId: null,
      worktreeId: input.worktreeId ?? null,
      worktreePath: input.worktreePath ?? null,
      worktreeRepoId: input.worktreeRepoId ?? null,
      worktreeInstanceId: input.worktreeInstanceId ?? null,
      worktreeEphemeral: input.worktreeEphemeral ?? false,
      baseSha: input.baseSha ?? null,
      targetSha: input.targetSha ?? null,
      updatesScheduleCursor: false,
      status: 'pending',
      reason: null,
      evidenceRefs: [],
      notifyState: input.notifyState ?? 'silent',
      startedAt: null,
      endedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  /** T01：从助手来源任务及其关联的已确认草案恢复发起话题、审批标记与默认执行底座配置。 */
  private resolveAssistantTaskMeta(task: ProjectTask): {
    originTopicId: string | null;
    approvedByDraftId: string | null;
    payload: Record<string, unknown>;
  } {
    const draft = task.sourceRef ? this.assistantRepo.getDraft(task.sourceRef) : null;
    const payload = draft?.payload ?? {};
    return {
      originTopicId: draft?.topicId ?? null,
      approvedByDraftId: draft?.id ?? null,
      payload,
    };
  }

  private deliveryPayload(
    input: Partial<Pick<AssignProjectTaskInput, 'modelId' | 'providerId' | 'modelSource' | 'reasoning'>>,
    harnessId: string,
    prompt: string,
    extra: Record<string, unknown> = {},
  ): DeliveryPayload {
    return {
      prompt,
      harnessId,
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelSource ? { modelSource: input.modelSource } : {}),
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
      ...extra,
    };
  }

  /**
   * F01：首次指派、手动启动与转派共用按任务来源构造运行及投递参数的方法。
   * 助手任务（sourceKind === 'assistant'）始终实时复核授权/权限/预算，保留原话题与隔离工作树路径。
   */
  private async prepareTaskExecutionSpec(
    task: ProjectTask,
    input: AssignProjectTaskInput,
    harnessId: string,
    options: { sessionTitle: string; assignmentRevision?: number; preflightOnly?: boolean },
  ): Promise<{
    run: ExecutionRun;
    payload: DeliveryPayload;
    linkedSessionId: string | null;
    eventMessage: string;
  }> {
    if (task.sourceKind === 'assistant') {
      const profile = this.assistantRepo.getProfile();
      if (!this.assistantRepo.isWorkspaceAuthorized(task.workspaceId, profile)) {
        throw new ApiError(40301, '目标项目授权已被撤销，无法启动助手任务');
      }
      if (profile.permissionCap === 'read_only') {
        throw new ApiError(40301, '当前助手权限上限为只读保护，无法启动项目写入任务');
      }
      const meta = this.resolveAssistantTaskMeta(task);
      const draftModelId = typeof meta.payload.modelId === 'string' ? meta.payload.modelId : undefined;
      const draftProviderId = typeof meta.payload.providerId === 'string' ? meta.payload.providerId : undefined;
      const draftModelSource = meta.payload.modelSource === 'default' || meta.payload.modelSource === 'native' || meta.payload.modelSource === 'creaone'
        ? meta.payload.modelSource : undefined;
      const draftReasoning = meta.payload.reasoning === 'auto' || meta.payload.reasoning === 'low'
        || meta.payload.reasoning === 'medium' || meta.payload.reasoning === 'high'
        ? meta.payload.reasoning : undefined;
      const effectiveSource = input.modelSource ?? draftModelSource ?? profile.defaultModelSource;
      const explicitNonCreaOne = input.modelSource === 'native' || input.modelSource === 'default';
      const draftHarness = typeof meta.payload.harnessId === 'string' ? meta.payload.harnessId : undefined;
      const sameDraftHarness = !draftHarness || draftHarness === harnessId;
      const sameProfileHarness = !profile.defaultHarnessId || profile.defaultHarnessId === harnessId;
      const effectiveConfig: Partial<Pick<AssignProjectTaskInput, 'modelId' | 'providerId' | 'modelSource' | 'reasoning'>> = {
        modelId: input.modelId
          ?? (sameDraftHarness ? draftModelId : undefined)
          ?? (sameProfileHarness ? (profile.defaultModelId || undefined) : undefined),
        providerId: explicitNonCreaOne
          ? undefined
          : (input.providerId
            ?? (sameDraftHarness ? draftProviderId : undefined)
            ?? (sameProfileHarness ? (profile.defaultProviderId || undefined) : undefined)),
        modelSource: explicitNonCreaOne
          ? input.modelSource
          : (!sameDraftHarness && !input.modelSource && !input.providerId
            ? (sameProfileHarness ? profile.defaultModelSource : 'default')
            : effectiveSource),
        reasoning: input.reasoning ?? draftReasoning ?? profile.defaultReasoning,
      };
      if (effectiveConfig.modelSource !== 'creaone' && !input.providerId) {
        delete effectiveConfig.providerId;
      }
      const linked = this.validateLinkedSession(task, input.linkedSessionId) ?? null;
      const run = this.buildRun({
        task,
        session: linked,
        harnessId,
        trigger: 'assistant',
        jobKind: 'general',
        requestId: input.requestId,
        assignmentRevision: options.assignmentRevision,
        config: effectiveConfig,
        notifyState: meta.originTopicId ? 'pending' : 'silent',
        configExtra: {
          approvedByDraftId: meta.approvedByDraftId,
          skipDuplicatePermissionGate: true,
          originTopicId: meta.originTopicId,
          permissionCap: profile.permissionCap,
        },
      });
      const payload = this.deliveryPayload(effectiveConfig, harnessId, this.promptForTask(task), {
        taskId: task.id,
        runId: run.id,
        workspaceId: task.workspaceId,
        originTopicId: meta.originTopicId,
        skipDuplicatePermissionGate: true,
      });
      return {
        run,
        payload,
        linkedSessionId: linked?.id ?? null,
        eventMessage: `个人助手任务已指派（Agent：${harnessId}）`,
      };
    }

    const linked = this.validateLinkedSession(task, input.linkedSessionId) ?? null;
    const session = options.preflightOnly
      ? linked
      : (linked ?? await this.executionSession(task, harnessId, options.sessionTitle, input.linkedSessionId));
    const run = this.buildRun({
      task,
      session,
      harnessId,
      trigger: 'task',
      jobKind: 'general',
      requestId: input.requestId,
      assignmentRevision: options.assignmentRevision,
      config: input,
    });
    const payload = this.deliveryPayload(input, harnessId, this.promptForTask(task));
    return {
      run,
      payload,
      linkedSessionId: session?.id ?? null,
      eventMessage: `已指派 Agent「${harnessId}」`,
    };
  }

  /** G01：硬拦截已有活跃轮次尚未退出（含回执写入失败后残留）的任务，避免同一任务出现双活执行。 */
  private assertNoActiveStartedRunForTask(taskId: string) {
    const tracked = this.activeStartedRunByTask.get(taskId);
    if (tracked) {
      const { masterActive, workersActive } = this.hasPendingExecution(tracked.sessionId, tracked.turnId);
      if (masterActive || workersActive || this.pendingTurnOutcomes.has(tracked.turnId)) {
        throw new ApiError(40901, '该任务仍有活跃执行轮次尚未退出，已阻止重复启动');
      }
      this.activeStartedRunByTask.delete(taskId);
    }
    const candidate = this.store.get<{ id: string; sessionId: string | null; turnId: string | null }>(
      `SELECT id, session_id AS sessionId, turn_id AS turnId FROM execution_runs
       WHERE task_id=? AND session_id IS NOT NULL AND turn_id IS NOT NULL
         AND status NOT IN ('succeeded','failed','cancelled','skipped','interrupted')
       ORDER BY updated_at DESC LIMIT 1`,
      taskId,
    );
    if (candidate?.sessionId && candidate.turnId) {
      const { masterActive, workersActive } = this.hasPendingExecution(candidate.sessionId, candidate.turnId);
      if (masterActive || workersActive || this.pendingTurnOutcomes.has(candidate.turnId)) {
        throw new ApiError(40901, '该任务仍有活跃执行轮次尚未退出，已阻止重复启动');
      }
    }
  }

  private registerStartedRun(run: Pick<ExecutionRun, 'id' | 'taskId'>, sessionId: string, turnId: string) {
    if (run.taskId) {
      this.activeStartedRunByTask.set(run.taskId, { runId: run.id, sessionId, turnId });
    }
    this.activeStartedRunByRunId.set(run.id, { taskId: run.taskId ?? null, sessionId, turnId });
    this.activeStartedRunByTurnId.set(turnId, { runId: run.id, taskId: run.taskId ?? null, sessionId });
  }

  private rememberEarlyTurnOutcome(
    turnId: string,
    entry: { sessionId?: string; outcome: 'succeeded' | 'failed' | 'cancelled'; reason?: string },
  ) {
    this.earlyTurnOutcomes.set(turnId, entry);
    if (this.earlyTurnOutcomes.size <= 512) return;
    const oldest = this.earlyTurnOutcomes.keys().next().value;
    if (oldest !== undefined) this.earlyTurnOutcomes.delete(oldest);
  }

  private resolveTrackedTurnForRun(
    taskId: string | null | undefined,
    run: Pick<ExecutionRun, 'id' | 'sessionId' | 'turnId'>,
  ): { sessionId: string; turnId: string } | null {
    if (run.sessionId && run.turnId) {
      return { sessionId: run.sessionId, turnId: run.turnId };
    }
    const byRun = this.activeStartedRunByRunId.get(run.id);
    if (byRun) return { sessionId: byRun.sessionId, turnId: byRun.turnId };
    if (taskId) {
      const byTask = this.activeStartedRunByTask.get(taskId);
      if (byTask && byTask.runId === run.id) {
        return { sessionId: byTask.sessionId, turnId: byTask.turnId };
      }
    }
    return null;
  }

  private clearActiveStartedRunForTask(taskId: string | null | undefined, runId?: string, turnId?: string) {
    const byRun = runId ? this.activeStartedRunByRunId.get(runId) : undefined;
    const resolvedTurnId = turnId ?? byRun?.turnId;
    if (runId && (!resolvedTurnId || !byRun || byRun.turnId === resolvedTurnId)) {
      this.activeStartedRunByRunId.delete(runId);
    }
    if (resolvedTurnId) {
      const byTurn = this.activeStartedRunByTurnId.get(resolvedTurnId);
      if (!runId || byTurn?.runId === runId) {
        this.activeStartedRunByTurnId.delete(resolvedTurnId);
      }
      this.earlyTurnOutcomes.delete(resolvedTurnId);
    }
    if (taskId) {
      const tracked = this.activeStartedRunByTask.get(taskId);
      if (tracked && (!runId || tracked.runId === runId) && (!resolvedTurnId || tracked.turnId === resolvedTurnId)) {
        this.activeStartedRunByTask.delete(taskId);
      }
    }
  }

  async assignTask(taskId: string, input: AssignProjectTaskInput): Promise<ProjectTask> {
    const existingOutbox = this.repository.outboxByRequest(input.requestId);
    if (existingOutbox) return this.repository.taskDetail(taskId);
    const task = this.repository.task(taskId);
    if (task.revision !== input.expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    if (task.activeRunId) return this.reassignTask(taskId, { ...input, stopTimeoutMs: 15_000 });
    this.assertNoActiveStartedRunForTask(taskId);
    const harnessId = this.validateAssignee(input);
    const spec = await this.prepareTaskExecutionSpec(task, input, harnessId, {
      sessionTitle: `${task.title} · 执行`,
    });
    await this.write({
      type: 'createExecution',
      run: spec.run,
      outboxRequestId: input.requestId,
      payload: spec.payload,
      expectedTaskRevision: task.revision,
      taskStatus: 'queued',
      taskActiveRunId: spec.run.id,
      assigneeKind: 'agent',
      assigneeId: harnessId,
      linkedSessionId: spec.linkedSessionId,
      eventMessage: spec.eventMessage,
    });
    await this.deliverOutbox(spec.run.id);
    this.notify('task', 'updated', task.id, { workspaceId: task.workspaceId, taskId: task.id });
    this.notifyRun(spec.run, 'created');
    return this.repository.taskDetail(task.id);
  }

  private async waitForStop(run: ExecutionRun, timeoutMs: number): Promise<boolean> {
    const tracked = this.resolveTrackedTurnForRun(run.taskId, run);
    const sessionId = tracked?.sessionId ?? run.sessionId;
    if (!sessionId) return true;
    const turnId = tracked?.turnId ?? run.turnId;
    if (!turnId) {
      // 未绑定 turnId 且无内存中预检轮次的排队任务从未启动，严禁调用 abort(sessionId) 误停其他会话轮次。
      if (run.status === 'pending' || run.status === 'queued') return true;
      return !this.agent.isActive(sessionId) && !this.agent.hasBackgroundTasks(sessionId);
    }
    const isTurnActive = () => (typeof this.agent.activeTurnId === 'function'
      ? this.agent.activeTurnId(sessionId) === turnId
      : this.agent.isActive(sessionId));
    const inFlightReady = this.inFlightReadyByRunId.get(run.id);
    const running = () => isTurnActive()
      || this.agent.hasBackgroundTasks(sessionId, turnId)
      || Boolean(inFlightReady && this.inFlightReadyByRunId.get(run.id) === inFlightReady);
    if (!running()) return true;
    try {
      await this.agent.abort(sessionId, turnId);
    } catch {
      return false;
    }
    if (inFlightReady) {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        inFlightReady.catch(() => {}),
        new Promise<void>(resolve => {
          timeoutHandle = setTimeout(resolve, Math.max(50, timeoutMs));
          timeoutHandle.unref?.();
        }),
      ]).finally(() => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      });
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!running() && !this.queues.isStarting?.(sessionId, turnId)) return true;
      await delay(25);
    }
    return !running() && !this.queues.isStarting?.(sessionId, turnId);
  }

  async reassignTask(taskId: string, input: AssignProjectTaskInput & { stopTimeoutMs?: number }): Promise<ProjectTask> {
    const existingOutbox = this.repository.outboxByRequest(input.requestId);
    if (existingOutbox) return this.repository.taskDetail(taskId);
    const task = this.repository.task(taskId);
    if (task.revision !== input.expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    const currentRunId = task.activeRunId;
    const previousStatus = task.status;
    if (!currentRunId) {
      if (!['todo', 'failed'].includes(task.status)) throw new ApiError(40901, '当前状态不能直接指派');
      this.assertNoActiveStartedRunForTask(taskId);
      return this.assignTask(taskId, input);
    }
    const oldRun = this.repository.run(currentRunId);
    const harnessId = this.validateAssignee(input);
    // F01：转派前先复核新执行配置（授权、权限上限、预算、关联会话），避免停止旧运行后才因约束失败。
    await this.prepareTaskExecutionSpec(task, input, harnessId, {
      sessionTitle: `${task.title} · 重新执行`,
      preflightOnly: true,
    });
    const stopping = await this.write<ProjectTask>({
      type: 'beginReassign', taskId, expectedRevision: task.revision, expectedRunId: oldRun.id,
    });
    const freshOldRun = this.repository.run(oldRun.id);
    this.cancellingRunIds.add(freshOldRun.id);
    let updated: ProjectTask;
    let newRunId: string;
    try {
      if (this.resolveTrackedTurnForRun(taskId, freshOldRun)) {
        // H01：覆盖 DB 尚未写入 turnId 但已进入路由异步预检的旧轮次，必须精确中止并等待退出。
        const stopped = await this.waitForStop(freshOldRun, input.stopTimeoutMs ?? 15_000);
        if (!stopped) {
          await this.write({
            type: 'abortReassign', taskId, revision: stopping.revision, previousStatus, previousRunId: freshOldRun.id,
            previousRunStopped: false,
            reason: '原执行或协作者在超时前未确认退出，未启动新执行',
          });
          throw new ApiError(40901, '原执行尚未确认退出，转派已中止；未启动新执行');
        }
      }
      try {
        const spec = await this.prepareTaskExecutionSpec(stopping, input, harnessId, {
          sessionTitle: `${stopping.title} · 重新执行`,
          assignmentRevision: stopping.revision + 1,
        });
        newRunId = spec.run.id;
        updated = await this.write<ProjectTask>({
          type: 'finishReassign', taskId, revision: stopping.revision, previousRunId: freshOldRun.id, run: spec.run,
          assigneeKind: 'agent', assigneeId: harnessId, linkedSessionId: spec.linkedSessionId,
          outboxRequestId: input.requestId, payload: spec.payload,
        });
      } catch (error) {
        const failure = apiError(error);
        // I05：旧轮次已确认退出后若新执行创建/提交失败，显式传 previousRunStopped=true 防止恢复为虚假排队态。
        await this.write({
          type: 'abortReassign', taskId, revision: stopping.revision, previousStatus, previousRunId: freshOldRun.id,
          previousRunStopped: true,
          reason: `转派启动新执行前失败：${failure.message}`,
        }).catch(() => {});
        this.runBaselineSeqs.delete(freshOldRun.id);
        this.clearActiveStartedRunForTask(taskId, freshOldRun.id);
        if (freshOldRun.sessionId) {
          this.queues.removeExecutionRun?.(freshOldRun.sessionId, freshOldRun.id, freshOldRun.queueItemId);
        }
        throw error;
      }
    } finally {
      this.cancellingRunIds.delete(freshOldRun.id);
    }
    // 仅在 finishReassign 成功提交后移除旧队列项，防止转派失败丢失原排队项。
    this.runBaselineSeqs.delete(freshOldRun.id);
    this.clearActiveStartedRunForTask(updated.id, freshOldRun.id);
    if (freshOldRun.sessionId) {
      this.queues.removeExecutionRun?.(freshOldRun.sessionId, freshOldRun.id, freshOldRun.queueItemId);
    }
    await this.releaseEphemeralWorktree(freshOldRun);
    await this.deliverOutbox(newRunId);
    this.notify('task', 'updated', updated.id, { workspaceId: updated.workspaceId, taskId: updated.id });
    this.notify('run', 'created', newRunId, { taskId: updated.id, workspaceId: updated.workspaceId });
    return this.repository.taskDetail(updated.id);
  }

  private async resolveCommit(repoRoot: string, ref: string): Promise<string> {
    const value = (await git(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`])).toString('utf8').trim();
    if (!fullSha.test(value)) throw new ApiError(40001, '目标版本不是有效的完整提交');
    return value;
  }

  private async assertWorktreeCommit(worktreePath: string, expectedSha: string): Promise<void> {
    const actual = (await git(worktreePath, ['rev-parse', '--verify', 'HEAD'])).toString('utf8').trim();
    if (actual !== expectedSha) {
      throw new ApiError(40901, `隔离工作树提交不匹配（期望 ${expectedSha.slice(0, 8)}，实际 ${actual.slice(0, 8)}）`);
    }
  }

  /** M06：严格三态核验指定路径是否仍登记在原仓库 Git worktree 列表中（禁止把命令失败当作空列表）。 */
  private async inspectWorktreeRegistration(
    verifyCwd: string,
    gitDirArgs: string[],
    worktreePath: string,
  ): Promise<'removed' | 'still_registered' | 'unverifiable'> {
    try {
      const target = normalizeComparableWorktreePath(worktreePath);
      const out = (await git(verifyCwd, [...gitDirArgs, 'worktree', 'list', '--porcelain'])).toString('utf8');
      for (const line of out.split(/\r?\n/u)) {
        if (!line.startsWith('worktree ')) continue;
        const entryPath = line.slice('worktree '.length).trim();
        if (entryPath && normalizeComparableWorktreePath(entryPath) === target) {
          return 'still_registered';
        }
      }
      return 'removed';
    } catch {
      return 'unverifiable';
    }
  }

  /**
   * L08/M02/M06/M07：定向清理目标工作树并正面核验原仓库登记。
   * - 无归属分支时显式传 null，禁止使用占位分支误删用户分支；
   * - 只清理目标路径自己的登记目录，严禁执行全仓 git worktree prune；
   * - 原仓库离线、工作区改指他仓或列表命令失败时返回 ok=false，保留路径供下次恢复重试。
   */
  private async cleanupWorktree(
    workspaceId: string,
    worktreePath: string | null | undefined,
    worktreeBranch?: string | null,
    expectedMeta?: {
      baseSha?: string | null;
      targetSha?: string | null;
      worktreeRepoId?: string | null;
      worktreeInstanceId?: string | null;
    },
  ): Promise<{ ok: boolean; error?: string }> {
    if (!worktreePath) return { ok: true };
    try {
      // O02/P01：区分「目录仍在」与「目录已消失」，任何删除动作前先严格核实单棵工作树真实归属。
      const pathExists = existsSync(worktreePath);
      const link = pathExists ? resolveWorktreeAdminLink(worktreePath) : null;
      const preCommon = link?.commonDir ?? null;
      let workspaceExists = false;
      let rootPath: string | null = null;
      try {
        const ws = this.store.workspace(workspaceId);
        workspaceExists = true;
        rootPath = ws.rootPath ?? null;
      } catch {
        workspaceExists = false;
        rootPath = null;
      }
      const repo = rootPath ? detectGitRepo(rootPath) : null;
      const repoCommon = repo ? await resolveGitCommonDir(repo) : null;
      const expectedRepoId = expectedMeta?.worktreeRepoId ?? null;
      const expectedWorktreeId = expectedMeta?.worktreeInstanceId ?? null;
      const safeBranch = worktreeBranch && worktreeBranch.trim() ? worktreeBranch.trim() : null;

      let verifyCwd: string | null = null;
      let gitDirArgs: string[] = [];
      let isGitDir = false;
      if (pathExists) {
        if (!link || !preCommon || !existsSync(preCommon)) {
          const error = '临时工作树目录指针失效或已被普通目录替换，已保留目录与恢复记录';
          console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, expectedRepoId, error });
          return { ok: false, error };
        }
        const marker = link.marker;
        if (!marker) {
          const error = '临时工作树目录缺少 CreaOne 工作树归属标记，已保留目录与恢复记录';
          console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, expectedRepoId, error });
          return { ok: false, error };
        }
        if (normalizeComparableWorktreePath(marker.worktreePath) !== normalizeComparableWorktreePath(worktreePath)) {
          const error = '临时工作树归属标记路径与目标目录不一致，已保留目录与恢复记录';
          console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, expectedRepoId, error });
          return { ok: false, error };
        }
        const actualRepoId = readRepoIdentity(preCommon);
        if (expectedRepoId) {
          if (actualRepoId !== expectedRepoId || marker.repoId !== expectedRepoId) {
            const error = '临时工作树目录所属仓库与建树时的原仓库身份不一致，已保留目录与恢复记录';
            console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, expectedRepoId, error });
            return { ok: false, error };
          }
        } else if (!repoCommon || normalizeComparableWorktreePath(preCommon) !== normalizeComparableWorktreePath(repoCommon)) {
          const error = '临时工作树目录所属仓库与当前仓库不一致，已保留目录与恢复记录';
          console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, error });
          return { ok: false, error };
        }
        if (expectedWorktreeId && marker.instanceId !== expectedWorktreeId) {
          const error = '临时工作树实例身份与运行记录不一致，已保留目录与恢复记录';
          console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, expectedWorktreeId, error });
          return { ok: false, error };
        }
        verifyCwd = preCommon;
        gitDirArgs = ['--git-dir', preCommon];
        isGitDir = true;
      } else if (repo) {
        if (expectedRepoId) {
          if (!repoCommon || readRepoIdentity(repoCommon) !== expectedRepoId) {
            const error = '当前仓库与建树时的原仓库身份不一致，保留路径待原仓库恢复';
            console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, expectedRepoId, error });
            return { ok: false, error };
          }
        } else {
          // O07：无 worktreeRepoId 的旧记录，禁止凭 commit 存在误信克隆；仅当前仓库正面命中该路径精确登记时才允许继续。
          const probeReg = await this.inspectWorktreeRegistration(repo, [], worktreePath);
          if (probeReg !== 'still_registered') {
            const error = probeReg === 'unverifiable'
              ? '读取 Git 工作树列表失败且缺少原仓库身份标记，保留路径待核验'
              : '旧版运行缺少原仓库身份标记且当前仓库未登记该工作树，保留路径待原仓库恢复';
            console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, error });
            return { ok: false, error };
          }
        }
        verifyCwd = repo;
      } else if (workspaceExists) {
        const error = '原 Git 仓库不可用，无法核验工作树登记是否已清理';
        console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, error });
        return { ok: false, error };
      } else {
        // 工作区记录已彻底删除且目录已不存在。
        return { ok: true };
      }

      // M07/O02/P01：空分支名显式传 null，并传入单树实例身份与 detached 状态双重保护。
      await this.worktrees.removeWorktree(repo, worktreePath, safeBranch, {
        expectedRepoId,
        expectedWorktreeId,
        strictDirectoryOwnership: true,
        expectedDetached: !safeBranch,
      });
      if (existsSync(worktreePath)) {
        const error = '临时工作树目录仍然存在';
        console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, error });
        return { ok: false, error };
      }

      let regState = await this.inspectWorktreeRegistration(verifyCwd, gitDirArgs, worktreePath);
      if (regState === 'still_registered') {
        // M02：只定向删除目标路径自己的单一登记目录，绝不执行全仓 git worktree prune。
        await this.worktrees.removeWorktreeRegistration(verifyCwd, worktreePath, isGitDir);
        regState = await this.inspectWorktreeRegistration(verifyCwd, gitDirArgs, worktreePath);
      }
      if (regState !== 'removed') {
        const error = regState === 'unverifiable'
          ? '读取 Git 工作树列表失败，无法核验清理结果'
          : 'Git 工作树登记仍未清理';
        console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, error });
        return { ok: false, error };
      }
      return { ok: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error('[ProjectControl] 清理临时工作树失败', { workspaceId, worktreePath, error });
      return { ok: false, error };
    }
  }

  private async releaseEphemeralWorktree(run: ExecutionRun) {
    if (!run.worktreeEphemeral || !run.worktreePath) return;
    const cleaned = await this.cleanupWorktree(
      run.workspaceId,
      run.worktreePath,
      run.worktreeBranch,
      {
        baseSha: run.baseSha,
        targetSha: run.targetSha,
        worktreeRepoId: run.worktreeRepoId ?? null,
        worktreeInstanceId: run.worktreeInstanceId ?? null,
      },
    );
    if (cleaned.ok) {
      await this.write({ type: 'clearWorktree', runId: run.id }).catch(() => {});
    }
  }

  async verifyTask(taskId: string, input: {
    requestId: string; expectedRevision: number; targetSha?: string; targetRef?: string;
    assigneeKind?: 'agent'; assigneeId?: string | null; linkedSessionId?: string | null;
    harnessId?: string; providerId?: string; modelId?: string; modelSource?: 'default' | 'native' | 'creaone';
    reasoning?: 'auto' | 'low' | 'medium' | 'high';
  }): Promise<ProjectTask> {
    const task = this.repository.task(taskId);
    if (task.revision !== input.expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    if (!['pending_acceptance', 'failed'].includes(task.status)) throw new ApiError(40901, '当前状态不能发起复验');
    if (task.activeRunId) throw new ApiError(40901, '任务卡已有活跃执行，请等待完成或先转派');

    const assignInput: AssignProjectTaskInput = {
      requestId: input.requestId,
      expectedRevision: task.revision,
      assigneeKind: 'agent',
      assigneeId: input.assigneeId ?? task.assigneeId ?? input.harnessId ?? 'creaone-native',
      linkedSessionId: input.linkedSessionId ?? undefined,
      harnessId: input.harnessId,
      modelId: input.modelId,
      providerId: input.providerId,
      modelSource: input.modelSource,
      reasoning: input.reasoning,
    };
    const harnessId = this.validateAssignee(assignInput);
    const session = await this.executionSession(task, harnessId, `${task.title} · 复验`, input.linkedSessionId);
    const rootPath = this.store.workspace(task.workspaceId).rootPath;
    let targetSha: string | null = input.targetSha ?? null;
    let baseSha: string | null = null;
    let worktreePath: string | null = null;
    let worktreeId: string | null = null;
    let worktreeRepoId: string | null = null;
    let worktreeInstanceId: string | null = null;
    if (rootPath) {
      const repo = detectGitRepo(rootPath);
      if (repo) {
        baseSha = await this.resolveCommit(repo, 'HEAD');
        if (input.targetSha) targetSha = await this.resolveCommit(repo, input.targetSha);
        else if (input.targetRef) targetSha = await this.resolveCommit(repo, input.targetRef);
        else targetSha = baseSha;
        worktreeId = randomUUID();
        const createdDetached = await this.worktrees.createDetachedWorktree(repo, session.id, worktreeId, targetSha);
        worktreePath = createdDetached.worktreePath;
        worktreeRepoId = createdDetached.worktreeRepoId;
        worktreeInstanceId = createdDetached.worktreeInstanceId;
        try {
          await this.assertWorktreeCommit(worktreePath, targetSha);
        } catch (error) {
          await this.cleanupWorktree(task.workspaceId, worktreePath, null, { worktreeRepoId, worktreeInstanceId });
          throw error;
        }
      }
    }
    const run = this.buildRun({
      task, session, harnessId, trigger: 'review', jobKind: 'regression',
      requestId: input.requestId, config: assignInput,
      targetSha, baseSha, worktreeId, worktreePath, worktreeRepoId, worktreeInstanceId, worktreeEphemeral: Boolean(worktreePath),
    });
    const payload = this.deliveryPayload(
      assignInput,
      harnessId,
      this.promptForTask(
        task,
        targetSha
          ? `请针对提交 ${targetSha} 重新执行验收并给出可核验证据。不要修改代码。`
          : '请重新执行验收并给出可核验证据。不要修改代码。',
      ),
    );
    try {
      await this.write({
        type: 'createExecution',
        run,
        outboxRequestId: input.requestId,
        payload,
        expectedTaskRevision: task.revision,
        taskStatus: 'queued',
        taskActiveRunId: run.id,
        linkedSessionId: session.id,
        eventMessage: `已发起复验（Agent「${harnessId}」）`,
      });
    } catch (error) {
      await this.cleanupWorktree(task.workspaceId, worktreePath, null, { worktreeRepoId, worktreeInstanceId });
      throw error;
    }
    await this.deliverOutbox(run.id);
    this.notify('task', 'updated', task.id, { workspaceId: task.workspaceId, taskId: task.id });
    this.notifyRun(run, 'created');
    return this.repository.taskDetail(task.id);
  }

  async acceptTask(taskId: string, input: AcceptProjectTaskInput): Promise<ProjectTask> {
    const accepted = await this.write<ProjectTask>({ type: 'acceptTask', taskId, input });
    this.notify('task', 'updated', taskId, { workspaceId: accepted.workspaceId, taskId, revision: accepted.revision });
    return accepted;
  }

  async reworkTask(taskId: string, expectedRevision: number, reason: string): Promise<ProjectTask> {
    const reworked = await this.write<ProjectTask>({ type: 'reworkTask', taskId, expectedRevision, reason });
    this.notify('task', 'updated', taskId, { workspaceId: reworked.workspaceId, taskId, revision: reworked.revision });
    return reworked;
  }

  /** 队列项被用户手动撤回时同步取消对应执行记录并释放任务卡。 */
  cancelQueuedExecutionRun(runId: string, reason = '已在会话队列中手动撤回') {
    this.runBaselineSeqs.delete(runId);
    const cancelled = this.repository.finishRun({
      type: 'finishRun',
      runId,
      status: 'cancelled',
      reason,
      eventMessage: '已在会话队列中手动撤回，任务已取消',
    });
    this.clearActiveStartedRunForTask(cancelled?.taskId, runId);
    if (cancelled?.worktreeEphemeral && cancelled.worktreePath) {
      void this.releaseEphemeralWorktree(cancelled).catch(() => {});
    }
    if (cancelled) {
      this.notifyRun(cancelled);
      this.wakePending();
    }
  }

  async cancelTask(taskId: string, expectedRevision: number, reason: string): Promise<ProjectTask> {
    const task = this.repository.task(taskId);
    if (task.revision !== expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    if (!task.activeRunId) {
      const cancelledIdle = await this.write<ProjectTask>({ type: 'cancelIdleTask', taskId, expectedRevision, reason });
      this.notify('task', 'updated', taskId, { workspaceId: cancelledIdle.workspaceId, taskId, revision: cancelledIdle.revision });
      return cancelledIdle;
    }
    let run = this.repository.run(task.activeRunId);
    const trackedInFlight = this.resolveTrackedTurnForRun(taskId, run);
    if (!trackedInFlight && !run.turnId && (run.status === 'pending' || run.status === 'queued')) {
      // 排队任务先原子取消自身 Run，绝不调用 abort(sessionId) 误停其他正在执行的会话轮次。
      const cancelledQueued = await this.write<boolean>({ type: 'cancelQueuedRun', runId: run.id, reason });
      if (cancelledQueued) {
        this.runBaselineSeqs.delete(run.id);
        this.clearActiveStartedRunForTask(taskId, run.id);
        if (run.sessionId) {
          this.queues.removeExecutionRun?.(run.sessionId, run.id, run.queueItemId);
        }
        await this.releaseEphemeralWorktree(run);
        this.notifyRun(run);
        this.wakePending();
        return this.repository.taskDetail(taskId);
      }
      run = this.repository.run(run.id);
      if (TERMINAL_RUN_STATUSES.has(run.status)) {
        this.runBaselineSeqs.delete(run.id);
        this.clearActiveStartedRunForTask(taskId, run.id);
        return this.repository.taskDetail(taskId);
      }
    }
    // H01：标记当前运行正在执行取消停机，防止预检 abort 抢先将 run/outbox 误标为 failed。
    this.cancellingRunIds.add(run.id);
    try {
      if (!await this.waitForStop(run, 15_000)) {
        throw new ApiError(40901, '原执行尚未确认退出，任务未标记为已取消');
      }
      await this.write({
        type: 'finishRun', runId: run.id, status: 'cancelled', reason, eventMessage: '任务已取消',
      });
    } finally {
      this.cancellingRunIds.delete(run.id);
    }
    this.runBaselineSeqs.delete(run.id);
    this.clearActiveStartedRunForTask(taskId, run.id, trackedInFlight?.turnId);
    if (run.sessionId) {
      this.queues.removeExecutionRun?.(run.sessionId, run.id, run.queueItemId);
      // I03：取消完成释放会话后立即尝试推进未暂停的后续排队消息（避免微任务窗口漏推进）。
      if (!this.agent.isActive(run.sessionId) && !this.queues.isStarting?.(run.sessionId)) {
        queueMicrotask(() => {
          if (!this.signal.aborted && !this.agent.isActive(run.sessionId!) && !this.queues.isStarting?.(run.sessionId!)) {
            this.queues.advance(run.sessionId!);
          }
        });
      }
    }
    await this.releaseEphemeralWorktree(run);
    this.notify('task', 'updated', taskId, { workspaceId: task.workspaceId, taskId });
    this.notifyRun(run);
    this.wakePending();
    return this.repository.taskDetail(taskId);
  }

  /** 调度器或外部写完 outbox 后的异步唤醒入口。 */
  wakePending() {
    if (this.signal.aborted) return;
    queueMicrotask(() => {
      if (!this.signal.aborted) void this.deliverPending().catch(() => {});
    });
  }

  /** 投递全部 pending 通知与执行 Outbox（支持 >200 条分页排空与扫描期间重入唤醒）。 */
  async deliverPending(): Promise<void> {
    if (this.signal.aborted) return;
    if (this.delivering) {
      this.deliverAgain = true;
      return;
    }
    this.delivering = true;
    try {
      do {
        this.deliverAgain = false;
        await this.recoverStuckDispatchingOutboxes();
        await this.deliverDueNotifications();
        let after: { createdAt: string; id: string } | undefined;
        while (!this.signal.aborted) {
          const page = this.repository.pendingOutbox(200, after);
          for (const item of page) {
            if (this.signal.aborted) return;
            if (item.state !== 'pending' || this.deliveringIds.has(item.runId)) continue;
            await this.deliverOutbox(item.runId).catch(() => {});
          }
          const last = page.at(-1);
          if (!last || page.length < 200) break;
          after = { createdAt: last.createdAt, id: last.id };
        }
      } while (this.deliverAgain && !this.signal.aborted);
    } finally {
      this.delivering = false;
    }
  }

  private async deliverDueNotifications(): Promise<void> {
    const pending = this.repository.pendingNotifications(200);
    for (const item of pending) {
      if (this.signal.aborted) return;
      if (this.deliveringIds.has(item.id)) continue;
      this.deliveringIds.add(item.id);
      let outcome:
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
          };
      try {
        const eventId = `notify-${item.id}`;
        const createdAt = now();
        outcome = await this.write<typeof outcome>({ type: 'deliverNotificationAtomic', id: item.id, eventId, createdAt });
      } catch (error) {
        let attempts = item.attempts + 1;
        try { attempts = this.repository.outbox(item.id).attempts; } catch { /* 忽略 */ }
        const delayMs = Math.min(60 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));
        await this.write({
          type: 'retryNotification',
          id: item.id,
          error: error instanceof Error ? error.message : String(error),
          nextAttemptAt: new Date(Date.now() + delayMs).toISOString(),
        }).catch(() => {});
        this.deliveringIds.delete(item.id);
        continue;
      }
      // T08：事务已提交后单独捕获广播异常，绝不回退已 dispatched 的 outbox 或重复投递。
      try {
        // R02：仅在单事务已提交（复核来源项目授权 + 写 events + 更新 outbox/run）后才对外广播。
        if (outcome.status === 'delivered') {
          this.publish('assistant_message', {
            sessionId: outcome.topicId,
            id: outcome.eventId,
            content: outcome.content,
            watchId: outcome.watchId,
            taskId: outcome.taskId,
            runId: outcome.runId,
            workspaceId: outcome.workspaceId,
            evidence: outcome.evidence,
            createdAt: outcome.createdAt,
          }, undefined, outcome.eventId, outcome.createdAt);
          const globalMeta = {
            entity: (outcome.watchId ? 'watch' : 'draft') as 'watch' | 'draft',
            action: (outcome.watchId ? 'triggered' : 'updated') as 'triggered' | 'updated',
            id: String(outcome.watchId ?? outcome.taskId ?? outcome.runId),
            topicId: outcome.topicId,
            ...(outcome.workspaceId && outcome.workspaceId !== 'personal' ? { workspaceId: outcome.workspaceId } : {}),
          };
          if (this.assistant) {
            this.assistant.emitGlobalEvent(globalMeta);
          } else {
            this.publish('assistant_updated', { ...globalMeta, at: outcome.createdAt });
          }
        }
      } catch {
        // 已提交事件的广播失败仅记录忽略，前端重连或刷新后会从落库事件补齐。
      } finally {
        this.deliveringIds.delete(item.id);
      }
    }
  }

  private async deliverOutbox(runId: string) {
    if (this.deliveringIds.has(runId)) return;
    this.deliveringIds.add(runId);
    try {
      await this.deliverOutboxOnce(runId);
    } finally {
      this.deliveringIds.delete(runId);
    }
  }

  /**
   * F02：精确识别 outbox 与 run 的当前持久状态，严禁将已 dispatched 或读取失败误判为 cancelled。
   */
  private inspectOutboxState(outboxId: string, runId: string):
    | { kind: 'active'; run: ExecutionRun; outbox: ExecutionOutboxItem }
    | { kind: 'dispatched'; run: ExecutionRun; outbox: ExecutionOutboxItem }
    | { kind: 'cancelled'; run: ExecutionRun; outbox: ExecutionOutboxItem; reason: string }
    | { kind: 'failed_or_terminal'; run: ExecutionRun; outbox: ExecutionOutboxItem; reason: string }
    | { kind: 'revoked'; run: ExecutionRun; outbox: ExecutionOutboxItem; reason: string }
    | { kind: 'unknown'; reason: string } {
    let latestOutbox: ExecutionOutboxItem;
    let latestRun: ExecutionOutboxItem extends never ? never : ExecutionRun;
    try {
      latestOutbox = this.repository.outbox(outboxId);
      latestRun = this.repository.run(runId);
    } catch (error) {
      return { kind: 'unknown', reason: `读取执行状态失败：${error instanceof Error ? error.message : String(error)}` };
    }
    if (latestOutbox.state === 'dispatched') {
      return { kind: 'dispatched', run: latestRun, outbox: latestOutbox };
    }
    if (
      latestOutbox.state === 'cancelled'
      || latestRun.status === 'cancelled'
      || latestRun.status === 'stopping_for_reassign'
    ) {
      return { kind: 'cancelled', run: latestRun, outbox: latestOutbox, reason: '执行已取消或正在转派' };
    }
    if (latestOutbox.state !== 'dispatching' || TERMINAL_RUN_STATUSES.has(latestRun.status)) {
      return { kind: 'failed_or_terminal', run: latestRun, outbox: latestOutbox, reason: '执行或投递已进入终态' };
    }
    if (latestRun.trigger === 'assistant') {
      // H04：配置与授权读取同样纳入异常保护，短暂失败归类为 unknown 进入可恢复流程而非卡死 dispatching。
      let profile: ReturnType<PersonalAssistantRepository['getProfile']>;
      let authorized: boolean;
      try {
        profile = this.assistantRepo.getProfile();
        authorized = this.assistantRepo.isWorkspaceAuthorized(latestRun.workspaceId, profile);
      } catch (error) {
        return { kind: 'unknown', reason: `读取助手配置或授权失败：${error instanceof Error ? error.message : String(error)}` };
      }
      if (!authorized) {
        return { kind: 'revoked', run: latestRun, outbox: latestOutbox, reason: '目标项目授权已被撤销，已阻断助手任务派发' };
      }
      if (profile.permissionCap === 'read_only') {
        return { kind: 'revoked', run: latestRun, outbox: latestOutbox, reason: '助手权限已降级为只读保护，已阻断写入任务派发' };
      }
    }
    return { kind: 'active', run: latestRun, outbox: latestOutbox };
  }

  /**
   * F02/F08/G06：仅在正面证明工作树未被接管、未启动轮次且零改动（含被 Git 忽略文件）/零新提交时安全清理，任何无法确认的场景一律保留现场。
   */
  private async safeCleanupUnusedWorktree(
    runId: string,
    workspaceId: string,
    meta?: {
      worktreePath: string;
      worktreeBranch?: string | null;
      worktreeRepoId?: string | null;
      worktreeInstanceId?: string | null;
      baseSha?: string | null;
      initialHeadSha?: string | null;
      initialStatusSnapshot?: string | null;
    },
  ): Promise<boolean> {
    if (!meta?.worktreePath) return false;
    try {
      const refRow = this.store.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM execution_runs WHERE worktree_path=? AND id<>?',
        meta.worktreePath, runId,
      );
      if ((refRow?.n ?? 0) > 0) return false;
      const latestRun = this.repository.run(runId);
      if (latestRun.turnId) return false;
      const latestOutbox = this.store.get<{ state: string }>(
        `SELECT state FROM execution_outbox WHERE run_id=? AND delivery_kind='execution' ORDER BY created_at DESC LIMIT 1`,
        runId,
      );
      if (latestOutbox?.state === 'dispatched') return false;
      if (existsSync(meta.worktreePath)) {
        // G06：缺少建树初始快照时无法证明未新增忽略文件，一律保留现场。
        if (meta.initialStatusSnapshot === null || meta.initialStatusSnapshot === undefined) return false;
        const statusOut = (await git(meta.worktreePath, ['status', '--porcelain', '--ignored', '-uall'])).toString('utf8');
        if (statusOut !== meta.initialStatusSnapshot) return false;
        // 隔离工作树创建时会生成初始快照提交，必须与建树瞬间的 initialHeadSha（而非原仓库 baseSha）对比。
        const expectedHead = meta.initialHeadSha ?? meta.baseSha;
        if (expectedHead) {
          const headSha = (await git(meta.worktreePath, ['rev-parse', '--verify', 'HEAD'])).toString('utf8').trim();
          if (headSha !== expectedHead) return false;
        }
      }
    } catch {
      return false;
    }
    const cleaned = await this.cleanupWorktree(
      workspaceId,
      meta.worktreePath,
      meta.worktreeBranch,
      {
        baseSha: meta.baseSha,
        targetSha: meta.initialHeadSha,
        worktreeRepoId: meta.worktreeRepoId ?? null,
        worktreeInstanceId: meta.worktreeInstanceId ?? null,
      },
    );
    if (!cleaned.ok) return false;
    await this.write({ type: 'clearWorktree', runId }).catch(() => {});
    return true;
  }

  /** G05/H04/H05：登记并按退避尝试恢复派发前读状态/配置失败而滞留 dispatching 的投递记录。 */
  private async recoverPreDispatchUnknown(
    outboxId: string,
    runId: string,
    reason: string,
    pendingWorktree?: {
      worktreePath: string;
      worktreeBranch?: string | null;
      worktreeRepoId?: string | null;
      worktreeInstanceId?: string | null;
      baseSha?: string | null;
      initialHeadSha?: string | null;
      initialStatusSnapshot?: string | null;
    },
    pendingSessionId?: string,
  ): Promise<void> {
    this.stuckDispatchingOutboxIds.set(outboxId, {
      runId,
      reason,
      ...(pendingWorktree ? { pendingWorktree } : {}),
      ...(pendingSessionId ? { pendingSessionId } : {}),
    });
    this.runBaselineSeqs.delete(runId);
    await this.attemptRecoverStuckOutbox(outboxId, false);
  }

  /** H05：仅在新建会话确认未被任何运行或事件引用时回收，防止持续故障泄漏空会话。 */
  private async safeCleanupUnusedSession(runId: string, sessionId?: string): Promise<void> {
    if (!sessionId) return;
    try {
      const runRef = this.store.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM execution_runs WHERE session_id=? OR (id=? AND session_id IS NOT NULL)',
        sessionId, runId,
      );
      if ((runRef?.n ?? 0) > 0) return;
      const eventRef = this.store.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM events WHERE session_id=?',
        sessionId,
      );
      if ((eventRef?.n ?? 0) > 0) return;
      await this.write({ type: 'deleteSession', id: sessionId });
    } catch {
      // 无法确认无引用时保留会话，绝不误删。
    }
  }

  private scheduleDelayedWake(delayMs: number): void {
    if (this.signal.aborted) return;
    const timer = setTimeout(() => {
      this.recoveryTimers.delete(timer);
      if (!this.signal.aborted) this.wakePending();
    }, delayMs);
    timer.unref?.();
    this.recoveryTimers.add(timer);
  }

  /** I04：反查会话队列中是否已存在该 runId 的排队项，存在则直接补齐 dispatched 回执绝不重复入队。 */
  private async reconcileAlreadyQueuedOutbox(
    outboxId: string,
    run: ExecutionRun,
    sessionId: string | null | undefined,
  ): Promise<boolean> {
    if (!sessionId) return false;
    let found: ReturnType<MessageQueues['findExecutionRun']>;
    try {
      found = this.queues.findExecutionRun?.(sessionId, run.id) ?? null;
    } catch {
      return false;
    }
    if (!found) return false;
    try {
      await this.write({
        type: 'finishOutbox',
        id: outboxId,
        state: 'dispatched',
        receipt: {
          mode: 'queued',
          sessionId,
          queueRevision: found.queueRevision,
          queueItemId: found.item.id,
        },
        run: {
          sessionId,
          status: 'queued',
          queueItemId: found.item.id,
        },
      });
      this.notifyRun(run);
      return true;
    } catch {
      return false;
    }
  }

  private async attemptRecoverStuckOutbox(outboxId: string, insideDeliverPending: boolean): Promise<void> {
    const entry = this.stuckDispatchingOutboxIds.get(outboxId);
    if (!entry) return;
    if (insideDeliverPending && this.deliveringIds.has(entry.runId)) return;
    const state = this.inspectOutboxState(outboxId, entry.runId);
    if (state.kind === 'unknown') {
      if (!insideDeliverPending) this.scheduleDelayedWake(this.recoveryBackoffBaseMs);
      return;
    }
    if (state.kind === 'dispatched' || state.kind === 'failed_or_terminal') {
      this.stuckDispatchingOutboxIds.delete(outboxId);
      return;
    }
    if (state.kind === 'cancelled') {
      this.stuckDispatchingOutboxIds.delete(outboxId);
      if (state.run.sessionId) {
        this.queues.removeExecutionRun?.(state.run.sessionId, entry.runId, state.run.queueItemId);
      }
      if (entry.pendingWorktree) {
        await this.safeCleanupUnusedWorktree(entry.runId, state.run.workspaceId, entry.pendingWorktree);
      }
      await this.safeCleanupUnusedSession(entry.runId, entry.pendingSessionId);
      return;
    }
    if (state.kind === 'revoked') {
      this.stuckDispatchingOutboxIds.delete(outboxId);
      if (entry.pendingWorktree) {
        await this.safeCleanupUnusedWorktree(entry.runId, state.run.workspaceId, entry.pendingWorktree);
      }
      await this.safeCleanupUnusedSession(entry.runId, entry.pendingSessionId);
      await this.failOutbox(outboxId, entry.runId, state.reason).catch(() => {});
      return;
    }
    // state.kind === 'active'
    // I04：退回 pending 之前先反查会话队列；若已经成功入队，直接补齐回执，严禁重复入队阻塞后续消息。
    if (await this.reconcileAlreadyQueuedOutbox(outboxId, state.run, state.run.sessionId ?? entry.pendingSessionId)) {
      this.stuckDispatchingOutboxIds.delete(outboxId);
      return;
    }
    if (state.run.turnId || state.run.queueItemId || state.run.status !== 'pending') {
      this.stuckDispatchingOutboxIds.delete(outboxId);
      return;
    }
    if (entry.pendingWorktree && !state.run.worktreePath) {
      await this.safeCleanupUnusedWorktree(entry.runId, state.run.workspaceId, entry.pendingWorktree);
    }
    await this.safeCleanupUnusedSession(entry.runId, entry.pendingSessionId);
    // H05：连续派发前读状态故障达上限后转为可见 failed，防止无限自旋；未达上限按指数退避让出当前扫描周期。
    const attempts = Math.max(1, state.outbox.attempts ?? 1);
    if (attempts >= 8) {
      this.stuckDispatchingOutboxIds.delete(outboxId);
      await this.failOutbox(outboxId, entry.runId, `派发前反复读取状态失败（已尝试 ${attempts} 次）：${entry.reason}`).catch(() => {});
      return;
    }
    const backoffMs = Math.min(10_000, this.recoveryBackoffBaseMs * 2 ** Math.min(7, attempts - 1));
    const nextAttemptAt = new Date(Date.now() + backoffMs).toISOString();
    try {
      const requeued = await this.write<boolean>({
        type: 'requeueDispatchingOutbox',
        id: outboxId,
        reason: entry.reason,
        nextAttemptAt,
      });
      this.stuckDispatchingOutboxIds.delete(outboxId);
      if (requeued) this.scheduleDelayedWake(backoffMs);
    } catch {
      // 若写线程仍暂时不可用，保留在恢复清单中待下一次退避周期继续处理。
      if (!insideDeliverPending) this.scheduleDelayedWake(backoffMs);
    }
  }

  private async recoverStuckDispatchingOutboxes(): Promise<void> {
    if (this.stuckDispatchingOutboxIds.size === 0) return;
    for (const outboxId of [...this.stuckDispatchingOutboxIds.keys()]) {
      if (this.signal.aborted) return;
      await this.attemptRecoverStuckOutbox(outboxId, true);
    }
  }

  /**
   * 入队并写 dispatched/queued 回执（忙时排队与直启撞临时阻塞共用）。
   * onInserted 在回执写入前报告已落盘的队列项，回执失败时调用方据此补回执而不是删除或重放。
   */
  private async enqueueExecutionRun(
    claimed: ExecutionOutboxItem,
    run: ExecutionRun,
    sessionId: string,
    message: Input<'message'>,
    options?: { blockedReason?: string; onInserted?: (queueItemId: string | null) => void },
  ) {
    const queue = this.queues.add(sessionId, message, {
      executionRunId: run.id,
      ...(options?.blockedReason ? { blockedReason: options.blockedReason } : {}),
    });
    const queueItem = queue.items?.find(item => item.kind === 'message' && item.executionRunId === run.id);
    options?.onInserted?.(queueItem?.id ?? null);
    await this.write({
      type: 'finishOutbox',
      id: claimed.id,
      state: 'dispatched',
      receipt: {
        mode: 'queued',
        sessionId,
        queueRevision: queue.revision,
        ...(queueItem ? { queueItemId: queueItem.id } : {}),
      },
      run: {
        sessionId,
        status: 'queued',
        ...(queueItem ? { queueItemId: queueItem.id } : {}),
        reason: queue.paused ?? undefined,
      },
    });
    this.notifyRun(run);
    // 锁释放通知可能先于阻塞项入队到达（当时队列尚无 retryable_blocker 项，唤醒无事可做）：
    // 回执落盘后复核一次本队阻塞状态，阻塞已消失则立即唤醒继续，仍被占用则重新落
    // retryable_blocker 等下一次释放通知；手动/审批等暂停不被触碰，也不会重复启动。
    if (options?.blockedReason) this.queues.wakeRetryableBlocked(sessionId);
  }

  /**
   * 直启撞上临时阻塞（写锁被占/可写后台任务）时改入队等待自动继续，而不是失败收尾清理工作树。
   * 仅当 outbox 仍 active、无已入队项、未 ready 时成立；入队本身失败（如队列容量满）返回 false，
   * 由调用方回落原 failOutbox；已入队但回执失败则补回执/登记恢复，绝不删队列项。
   */
  private async enqueueBlockedExecutionRun(
    claimed: ExecutionOutboxItem,
    run: ExecutionRun,
    sessionId: string,
    message: Input<'message'>,
    error: unknown,
    insertedQueueItemId: string | null,
    setInsertedQueueItemId: (queueItemId: string | null) => void,
    createdWorktreeMeta: {
      worktreePath: string;
      worktreeBranch?: string | null;
      worktreeRepoId?: string | null;
      worktreeInstanceId?: string | null;
      baseSha?: string | null;
      initialHeadSha?: string | null;
      initialStatusSnapshot?: string | null;
    } | undefined,
  ): Promise<boolean> {
    if (!retryableBlockerOf(error) || insertedQueueItemId
      || this.queues.findExecutionRun(sessionId, run.id)) return false;
    let inserted: string | null = null;
    try {
      await this.enqueueExecutionRun(claimed, run, sessionId, message, {
        blockedReason: apiError(error).message,
        onInserted: queueItemId => { inserted = queueItemId; setInsertedQueueItemId(queueItemId); },
      });
      return true;
    } catch (enqueueError) {
      if (!inserted) return false;
      if (await this.reconcileAlreadyQueuedOutbox(claimed.id, run, sessionId)) {
        // 补齐回执后同样复核阻塞，避免释放通知先于入队时丢唤醒。
        this.queues.wakeRetryableBlocked(sessionId);
        return true;
      }
      await this.recoverPreDispatchUnknown(
        claimed.id, run.id, `入队后回执写入失败：${apiError(enqueueError).message}`,
        createdWorktreeMeta, sessionId,
      );
      return true;
    }
  }

  private async failOutbox(outboxId: string, runId: string, reason: string) {
    this.runBaselineSeqs.delete(runId);
    try {
      await this.write({
        type: 'finishOutbox',
        id: outboxId,
        state: 'failed',
        error: reason,
        eventMessage: reason,
      });
    } catch (error) {
      // T04/F02：若已不再处于 dispatching（如 cancelled / dispatched），不强行覆盖既有状态。
      if (error instanceof ApiError && error.code === 40901) return;
      throw error;
    }
    const run = this.repository.run(runId);
    this.clearActiveStartedRunForTask(run.taskId, runId);
    this.notifyRun(run);
    await this.releaseEphemeralWorktree(run);
    this.wakePending();
  }

  /**
   * R01/T04/F02：新建执行会话与补绑已有会话共用严格异步 Git 探测与工作树准备逻辑。
   * 仅在明确判定为非 Git 目录（返回 null）时允许原目录直写；任何探测异常、建树失败或期间撤权/取消均立即阻断并安全清理。
   */
  private async prepareAssistantWorkspaceExecution(
    claimedId: string,
    runId: string,
    wsRoot: string,
    sessionId: string,
    prompt: string,
  ): Promise<
    | {
        ok: true;
        worktreeMeta?: {
          worktreeId: string;
          worktreePath: string;
          worktreeBranch: string;
          worktreeBaseTree: string;
          worktreeRepoId?: string | null;
          worktreeInstanceId?: string | null;
          baseSha: string | null;
          initialHeadSha?: string | null;
          initialStatusSnapshot?: string | null;
        };
        repo?: string;
        promptToSend: string;
      }
    | { ok: false }
  > {
    let repo: string | null = null;
    try {
      repo = await this.detectGitRepoStrict(wsRoot, this.signal);
    } catch (error) {
      const state = this.inspectOutboxState(claimedId, runId);
      if (state.kind === 'unknown') {
        await this.recoverPreDispatchUnknown(claimedId, runId, state.reason);
        return { ok: false };
      }
      if (state.kind === 'cancelled' || state.kind === 'dispatched' || state.kind === 'failed_or_terminal') {
        return { ok: false };
      }
      await this.failOutbox(claimedId, runId, `探测项目 Git 仓库失败，已阻断派发以保护工作区：${error instanceof Error ? error.message : String(error)}`);
      return { ok: false };
    }
    const afterProbe = this.inspectOutboxState(claimedId, runId);
    if (afterProbe.kind !== 'active') {
      if (afterProbe.kind === 'unknown') await this.recoverPreDispatchUnknown(claimedId, runId, afterProbe.reason);
      if (afterProbe.kind === 'revoked') await this.failOutbox(claimedId, runId, afterProbe.reason);
      return { ok: false };
    }
    if (!repo) {
      return {
        ok: true,
        promptToSend: `【执行边界提示：目标项目为非 Git 目录，直接在目标工作空间「${wsRoot}」内按标准审批边界执行。】\n\n${prompt}`,
      };
    }
    let createdWorktree: {
      worktreePath: string;
      worktreeBranch: string;
      baseTree: string;
      worktreeRepoId?: string | null;
      worktreeInstanceId?: string | null;
    } | undefined;
    let baseSha: string | null = null;
    let initialHeadSha: string | null = null;
    let initialStatusSnapshot: string | null = null;
    try {
      baseSha = await this.resolveCommit(repo, 'HEAD').catch(() => null);
      const beforeCreate = this.inspectOutboxState(claimedId, runId);
      if (beforeCreate.kind !== 'active') {
        if (beforeCreate.kind === 'unknown') await this.recoverPreDispatchUnknown(claimedId, runId, beforeCreate.reason);
        if (beforeCreate.kind === 'revoked') await this.failOutbox(claimedId, runId, beforeCreate.reason);
        return { ok: false };
      }
      const worktreeId = randomUUID();
      createdWorktree = await this.worktrees.createWorktree(repo, sessionId, worktreeId);
      initialHeadSha = await this.resolveCommit(createdWorktree.worktreePath, 'HEAD').catch(() => null);
      // G06：建树完成瞬间采样含忽略文件（--ignored -uall）的工作树状态快照；采样失败记为 null，后续拒绝自动删目录。
      initialStatusSnapshot = await git(createdWorktree.worktreePath, ['status', '--porcelain', '--ignored', '-uall'])
        .then(buf => buf.toString('utf8'))
        .catch(() => null);
      const wtMeta = {
        worktreePath: createdWorktree.worktreePath,
        worktreeBranch: createdWorktree.worktreeBranch,
        worktreeRepoId: createdWorktree.worktreeRepoId ?? null,
        worktreeInstanceId: createdWorktree.worktreeInstanceId ?? null,
        baseSha,
        initialHeadSha,
        initialStatusSnapshot,
      };
      const afterCreate = this.inspectOutboxState(claimedId, runId);
      if (afterCreate.kind !== 'active') {
        if (afterCreate.kind === 'unknown') {
          await this.recoverPreDispatchUnknown(claimedId, runId, afterCreate.reason, wtMeta);
          return { ok: false };
        }
        if (afterCreate.kind === 'cancelled' || afterCreate.kind === 'revoked') {
          await this.safeCleanupUnusedWorktree(runId, afterCreate.run.workspaceId, wtMeta);
        }
        if (afterCreate.kind === 'revoked') await this.failOutbox(claimedId, runId, afterCreate.reason);
        return { ok: false };
      }
      return {
        ok: true,
        repo,
        worktreeMeta: {
          worktreeId,
          worktreePath: createdWorktree.worktreePath,
          worktreeBranch: createdWorktree.worktreeBranch,
          worktreeBaseTree: createdWorktree.baseTree,
          worktreeRepoId: createdWorktree.worktreeRepoId ?? null,
          worktreeInstanceId: createdWorktree.worktreeInstanceId ?? null,
          baseSha,
          initialHeadSha,
          initialStatusSnapshot,
        },
        promptToSend: prompt,
      };
    } catch (error) {
      const state = this.inspectOutboxState(claimedId, runId);
      if (createdWorktree) {
        const wtMeta = {
          worktreePath: createdWorktree.worktreePath,
          worktreeBranch: createdWorktree.worktreeBranch,
          worktreeRepoId: createdWorktree.worktreeRepoId ?? null,
          worktreeInstanceId: createdWorktree.worktreeInstanceId ?? null,
          baseSha,
          initialHeadSha,
          initialStatusSnapshot,
        };
        if (state.kind === 'unknown') {
          await this.recoverPreDispatchUnknown(claimedId, runId, state.reason, wtMeta);
          return { ok: false };
        }
        if (state.kind === 'active' || state.kind === 'revoked' || state.kind === 'cancelled') {
          await this.safeCleanupUnusedWorktree(runId, state.run.workspaceId, wtMeta);
        }
      } else if (state.kind === 'unknown') {
        await this.recoverPreDispatchUnknown(claimedId, runId, state.reason);
        return { ok: false };
      }
      if (state.kind !== 'active' && state.kind !== 'revoked') return { ok: false };
      await this.failOutbox(claimedId, runId, `创建任务隔离工作树失败，已阻断派发以保护原工作区：${error instanceof Error ? error.message : String(error)}`);
      return { ok: false };
    }
  }

  private async deliverOutboxOnce(runId: string) {
    const outbox = this.repository.pendingOutboxByRun(runId);
    if (!outbox || outbox.state !== 'pending') return;
    const run = this.repository.run(runId);
    let claimed: ExecutionOutboxItem;
    try {
      claimed = await this.write<ExecutionOutboxItem>({ type: 'claimOutbox', id: outbox.id });
    } catch {
      return;
    }
    if (TERMINAL_RUN_STATUSES.has(run.status) || run.status === 'stopping_for_reassign') {
      await this.write({
        type: 'finishOutbox',
        id: claimed.id,
        state: 'failed',
        error: `执行已处于「${run.status}」状态，跳过派发`,
      });
      this.wakePending();
      return;
    }
    const payload = claimed.payload as unknown as DeliveryPayload;
    const snapshot = run.configSnapshot as Record<string, unknown>;
    const harnessId = payload.harnessId
      || (typeof snapshot.harnessId === 'string' ? snapshot.harnessId : '')
      || 'creaone-native';

    // 运行时授权与权限复核：读库瞬时失败进入可恢复流程，绝不影响无关普通项目任务。
    if (run.trigger === 'assistant') {
      let profile: ReturnType<PersonalAssistantRepository['getProfile']>;
      let authorized: boolean;
      try {
        profile = this.assistantRepo.getProfile();
        authorized = this.assistantRepo.isWorkspaceAuthorized(run.workspaceId, profile);
      } catch (error) {
        await this.recoverPreDispatchUnknown(
          claimed.id,
          runId,
          `读取助手配置失败：${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      if (!authorized) {
        await this.failOutbox(claimed.id, runId, '目标项目授权已被撤销，已阻断助手任务派发');
        return;
      }
      if (profile.permissionCap === 'read_only') {
        await this.failOutbox(claimed.id, runId, '助手权限已降级为只读保护，已阻断写入任务派发');
        return;
      }
    }

    if (!this.registry.has(harnessId)) {
      await this.failOutbox(claimed.id, runId, `所选 Agent 引擎不存在：${harnessId}`);
      return;
    }

    // P1-2 & P0-02：若助手交办任务尚未绑定独立项目执行会话，则在目标授权项目下创建独立会话（绝不借用发起话题），
    // 并对 Git 项目创建独立可写分支工作树隔离执行（失败时阻断派发，绝不回退直接改原工作区）。
    let sessionId = run.sessionId;
    let promptToSend = payload.prompt;
    let currentWorktreePath = run.worktreePath;
    let createdWorktreeMeta: {
      worktreeId: string;
      worktreePath: string;
      worktreeBranch: string;
      worktreeBaseTree: string;
      worktreeRepoId?: string | null;
      worktreeInstanceId?: string | null;
      baseSha: string | null;
      initialHeadSha?: string | null;
      initialStatusSnapshot?: string | null;
    } | undefined;
    const cleanupCreatedWorktree = async () => {
      if (!createdWorktreeMeta) return;
      const meta = createdWorktreeMeta;
      const cleaned = await this.safeCleanupUnusedWorktree(run.id, run.workspaceId, meta);
      if (cleaned) createdWorktreeMeta = undefined;
    };
    if (!sessionId) {
      let taskTitle = '助手交办任务';
      if (run.taskId) {
        try {
          taskTitle = this.repository.task(run.taskId).title;
        } catch (error) {
          await this.recoverPreDispatchUnknown(
            claimed.id,
            runId,
            `读取任务信息失败：${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
      }
      try {
        const session = await this.write<Session>({
          type: 'createSession',
          input: {
            workspaceId: run.workspaceId,
            title: `${taskTitle} · 执行`,
            harnessId,
            permissionMode: 'standard',
          },
        });
        sessionId = session.id;
      } catch (error) {
        await this.failOutbox(claimed.id, runId, `创建项目执行会话失败：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      // H05：会话创建后立即持久化绑定到 run，后续探测/建树/读取故障重试时直接复用，绝不反复新建多余会话。
      try {
        await this.write({ type: 'bindRunSession', runId: run.id, sessionId, taskId: run.taskId });
      } catch (error) {
        const state = this.inspectOutboxState(claimed.id, runId);
        if (state.kind === 'unknown') {
          await this.recoverPreDispatchUnknown(claimed.id, runId, state.reason, undefined, sessionId);
          return;
        }
        await this.safeCleanupUnusedSession(run.id, sessionId);
        if (state.kind !== 'active' && state.kind !== 'revoked') return;
        await this.failOutbox(claimed.id, runId, `绑定项目执行会话失败：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (run.trigger === 'assistant' && !currentWorktreePath) {
        let wsRoot: string | null = null;
        try {
          wsRoot = this.store.workspace(run.workspaceId).rootPath;
        } catch (error) {
          await this.recoverPreDispatchUnknown(
            claimed.id,
            runId,
            `读取工作空间目录失败：${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
        if (wsRoot) {
          const prepared = await this.prepareAssistantWorkspaceExecution(claimed.id, runId, wsRoot, sessionId, payload.prompt);
          if (!prepared.ok) return;
          if (prepared.worktreeMeta) {
            createdWorktreeMeta = prepared.worktreeMeta;
            try {
              await this.write({ type: 'bindRunSession', runId: run.id, sessionId, taskId: run.taskId, worktree: createdWorktreeMeta });
              currentWorktreePath = createdWorktreeMeta.worktreePath;
            } catch (error) {
              const state = this.inspectOutboxState(claimed.id, runId);
              if (state.kind === 'unknown') {
                await this.recoverPreDispatchUnknown(claimed.id, runId, state.reason, createdWorktreeMeta);
                return;
              }
              if (state.kind === 'cancelled' || state.kind === 'revoked') await cleanupCreatedWorktree();
              if (state.kind !== 'active' && state.kind !== 'revoked') return;
              await this.failOutbox(claimed.id, runId, `绑定任务隔离工作树失败，已阻断派发以保护原工作区：${error instanceof Error ? error.message : String(error)}`);
              await cleanupCreatedWorktree();
              return;
            }
          } else {
            promptToSend = prepared.promptToSend;
          }
        }
      }
    } else if (run.trigger === 'assistant' && !currentWorktreePath) {
      let wsRoot: string | null = null;
      try {
        wsRoot = this.store.workspace(run.workspaceId).rootPath;
      } catch (error) {
        await this.recoverPreDispatchUnknown(
          claimed.id,
          runId,
          `读取工作空间目录失败：${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      if (wsRoot) {
        const prepared = await this.prepareAssistantWorkspaceExecution(claimed.id, runId, wsRoot, sessionId, payload.prompt);
        if (!prepared.ok) return;
        if (prepared.worktreeMeta) {
          createdWorktreeMeta = prepared.worktreeMeta;
          try {
            await this.write({ type: 'bindRunSession', runId: run.id, sessionId, taskId: run.taskId, worktree: createdWorktreeMeta });
            currentWorktreePath = createdWorktreeMeta.worktreePath;
          } catch (error) {
            const state = this.inspectOutboxState(claimed.id, runId);
            if (state.kind === 'unknown') {
              await this.recoverPreDispatchUnknown(claimed.id, runId, state.reason, createdWorktreeMeta);
              return;
            }
            if (state.kind === 'cancelled' || state.kind === 'revoked') await cleanupCreatedWorktree();
            if (state.kind !== 'active' && state.kind !== 'revoked') return;
            await this.failOutbox(claimed.id, runId, `绑定任务隔离工作树失败，已阻断派发以保护原工作区：${error instanceof Error ? error.message : String(error)}`);
            // G06：绑定失败且确认从未启动、无任何新增内容时，清理本次创建的隔离目录和分支。
            await cleanupCreatedWorktree();
            return;
          }
        } else {
          promptToSend = prepared.promptToSend;
        }
      }
    }

    // T04/F02/G05：在入队或启动引擎前最后一次复核运行未取消且授权仍有效；遇 unknown 登记可恢复。
    const beforeDispatch = this.inspectOutboxState(claimed.id, runId);
    if (beforeDispatch.kind !== 'active') {
      if (beforeDispatch.kind === 'unknown') {
        await this.recoverPreDispatchUnknown(claimed.id, runId, beforeDispatch.reason, createdWorktreeMeta);
        return;
      }
      if (beforeDispatch.kind === 'cancelled' || beforeDispatch.kind === 'revoked') {
        await cleanupCreatedWorktree();
      }
      if (beforeDispatch.kind === 'revoked') await this.failOutbox(claimed.id, runId, beforeDispatch.reason);
      return;
    }

    // 重启或重试派发前核对已记录的隔离工作树目录仍存在，绝不静默回退原工作区。
    if (currentWorktreePath && !existsSync(currentWorktreePath)) {
      await this.failOutbox(claimed.id, runId, '任务隔离工作树目录已不存在，已阻断派发以保护原工作区');
      return;
    }

    const message: Input<'message'> = {
      content: promptToSend,
      harnessId,
      ...(payload.modelId ? { modelId: payload.modelId } : {}),
      ...(payload.providerId ? { providerId: payload.providerId } : {}),
      ...(payload.modelSource ? { modelSource: payload.modelSource } : {}),
      ...(payload.reasoning && payload.reasoning !== 'auto' ? { reasoning: payload.reasoning } : {}),
    };

    let insertedQueueItemId: string | null = null;
    let startedTurnId: string | null = null;
    let readySettled = false;
    try {
      // I04：入队或启动前再反查一次会话队列，若已入队直接补齐回执。
      if (await this.reconcileAlreadyQueuedOutbox(claimed.id, run, sessionId)) {
        return;
      }
      if (this.isBusy(sessionId) || this.queues.get(sessionId).items.length > 0 || this.agent.isActive(sessionId)) {
        await this.enqueueExecutionRun(claimed, run, sessionId, message, {
          onInserted: queueItemId => { insertedQueueItemId = queueItemId; },
        });
        return;
      }
      // F05/G09：仅为存在发起话题、需要结果回流的助手运行记录启动前事件序号（带 FIFO 上限），避免无话题任务泄漏缓存。
      const originTopicId = typeof snapshot.originTopicId === 'string' && snapshot.originTopicId.trim()
        ? snapshot.originTopicId.trim()
        : null;
      if (run.trigger === 'assistant' && originTopicId) {
        try {
          const seqRow = this.store.get<{ seq: number }>(
            'SELECT coalesce(max(seq), 0) AS seq FROM events WHERE session_id=?',
            sessionId,
          );
          this.runBaselineSeqs.set(run.id, seqRow?.seq ?? 0);
          if (this.runBaselineSeqs.size > 1024) {
            const oldest = this.runBaselineSeqs.keys().next().value;
            if (oldest !== undefined) this.runBaselineSeqs.delete(oldest);
          }
        } catch {
          // 读取基线失败时保持缺省，结算逻辑会严格拒收旧回答。
        }
      }
      const started = this.agent.start(sessionId, message, undefined, undefined, undefined, { executionRunId: run.id });
      startedTurnId = started.turnId;
      // G01/H01：在 await ready 与写回执之前先登记内存活跃/预检轮次，供停止/转派精确中止与防双活。
      this.registerStartedRun(run, sessionId, started.turnId);
      await started.ready;
      readySettled = true;
      await this.write({
        type: 'finishOutbox',
        id: claimed.id,
        state: 'dispatched',
        receipt: { mode: 'started', sessionId, turnId: started.turnId },
        run: { sessionId, turnId: started.turnId, status: 'running' },
      });
      this.notifyRun(run);
      const early = this.earlyTurnOutcomes.get(started.turnId);
      if (early) {
        this.earlyTurnOutcomes.delete(started.turnId);
        await this.reconcileTurn(started.turnId, early.outcome, early.reason);
      }
    } catch (error) {
      // F02/G01/H03：先读取持久状态再决定如何收尾！已成功提交（dispatched）或读状态失败（unknown）时绝不删工作树、队列项或产物。
      const latest = this.inspectOutboxState(claimed.id, runId);
      if (latest.kind === 'dispatched') {
        if (startedTurnId) {
          const early = this.earlyTurnOutcomes.get(startedTurnId);
          if (early) {
            this.earlyTurnOutcomes.delete(startedTurnId);
            await this.reconcileTurn(startedTurnId, early.outcome, early.reason);
          }
        }
        this.notifyRun(latest.run);
        return;
      }
      if (latest.kind === 'unknown') {
        if (insertedQueueItemId) {
          // I04：已入队但回执失败且状态暂不可读，绝不当成未启动删除或重放；尝试补回执失败则登记待恢复。
          if (!await this.reconcileAlreadyQueuedOutbox(claimed.id, run, sessionId)) {
            await this.recoverPreDispatchUnknown(claimed.id, runId, latest.reason, createdWorktreeMeta, sessionId);
          }
          return;
        }
        if (!startedTurnId) {
          await this.recoverPreDispatchUnknown(claimed.id, runId, latest.reason, createdWorktreeMeta);
          return;
        }
        if (!readySettled) {
          await this.agent.abort(sessionId, startedTurnId).catch(() => {});
          this.clearActiveStartedRunForTask(run.taskId, run.id, startedTurnId);
          this.runBaselineSeqs.delete(run.id);
          await this.failOutbox(claimed.id, runId, `执行预检失败：${apiError(error).message}`).catch(() => {});
          await cleanupCreatedWorktree();
          return;
        }
        const exec = this.hasPendingExecution(sessionId, startedTurnId);
        const stillActive = exec.masterActive || exec.workersActive || this.pendingTurnOutcomes.has(startedTurnId);
        const wroteAmbiguous = await this.write({
          type: 'finishOutbox',
          id: claimed.id,
          state: 'ambiguous',
          keepActive: stillActive,
          error: `派发后状态无法确认，已保留现场：${latest.reason}`,
          run: { sessionId, turnId: startedTurnId },
        }).then(() => true).catch(() => false);
        if (!wroteAmbiguous) {
          await this.write({ type: 'bindRunTurn', runId, turnId: startedTurnId, sessionId }).catch(() => {});
        }
        const early = this.earlyTurnOutcomes.get(startedTurnId);
        if (early) {
          this.earlyTurnOutcomes.delete(startedTurnId);
          await this.reconcileTurn(startedTurnId, early.outcome, early.reason);
        }
        return;
      }
      if (latest.kind === 'cancelled') {
        this.runBaselineSeqs.delete(run.id);
        this.clearActiveStartedRunForTask(run.taskId, run.id, startedTurnId ?? undefined);
        if (insertedQueueItemId) {
          this.queues.removeExecutionRun(sessionId, run.id, insertedQueueItemId);
        }
        if (startedTurnId) {
          await this.agent.abort(sessionId, startedTurnId).catch(() => {});
        }
        await cleanupCreatedWorktree();
        return;
      }
      if (latest.kind === 'failed_or_terminal') {
        this.runBaselineSeqs.delete(run.id);
        this.clearActiveStartedRunForTask(run.taskId, run.id, startedTurnId ?? undefined);
        return;
      }
      // latest.kind === 'active' || 'revoked'
      if (this.cancellingRunIds.has(runId)) {
        // H01：取消/转派停机正在进行中，预检中止导致的 reject 交给取消/转派事务收口，绝不抢写 failed。
        this.runBaselineSeqs.delete(run.id);
        this.clearActiveStartedRunForTask(run.taskId, run.id, startedTurnId ?? undefined);
        if (insertedQueueItemId) {
          this.queues.removeExecutionRun(sessionId, run.id, insertedQueueItemId);
        }
        if (startedTurnId) {
          await this.agent.abort(sessionId, startedTurnId).catch(() => {});
        }
        await cleanupCreatedWorktree();
        return;
      }
      if (insertedQueueItemId) {
        // I04：队列项已成功落盘且运行仍 active/revoked 时，优先补齐回执，严禁删除已入队项或退回重入队。
        if (latest.kind === 'active' && await this.reconcileAlreadyQueuedOutbox(claimed.id, run, sessionId)) {
          return;
        }
        if (latest.kind === 'active') {
          await this.recoverPreDispatchUnknown(
            claimed.id,
            runId,
            `入队后回执写入失败：${apiError(error).message}`,
            createdWorktreeMeta,
            sessionId,
          );
          return;
        }
        this.queues.removeExecutionRun(sessionId, run.id, insertedQueueItemId);
      }
      if (startedTurnId && !readySettled) {
        // H03：异步预检失败（ready reject），消息未提交且适配器未启动，释放占用并落库真实失败原因。
        const failure = apiError(error);
        await this.agent.abort(sessionId, startedTurnId).catch(() => {});
        this.runBaselineSeqs.delete(run.id);
        this.clearActiveStartedRunForTask(run.taskId, run.id, startedTurnId);
        // 临时阻塞改入队等待自动继续，保留工作树；入队失败（如容量满）回落失败收尾。
        if (latest.kind === 'active' && await this.enqueueBlockedExecutionRun(
          claimed, run, sessionId, message, error, insertedQueueItemId,
          queueItemId => { insertedQueueItemId = queueItemId; }, createdWorktreeMeta,
        )) return;
        await this.failOutbox(claimed.id, runId, `执行启动失败：${failure.message}`);
        await cleanupCreatedWorktree();
        return;
      }
      if (startedTurnId && readySettled) {
        // G01：消息已提交但 finishOutbox 未成功落库：若主轮或后台执行者仍活跃，保留任务占用与绑定，禁止重复启动。
        const failure = apiError(error);
        const exec = this.hasPendingExecution(sessionId, startedTurnId);
        const stillActive = exec.masterActive || exec.workersActive || this.pendingTurnOutcomes.has(startedTurnId);
        const wroteAmbiguous = await this.write({
          type: 'finishOutbox',
          id: claimed.id,
          state: 'ambiguous',
          keepActive: stillActive,
          error: stillActive
            ? `引擎已启动但派发回执写入失败，轮次仍在运行，已保留占用并禁止重复启动：${failure.message}`
            : `引擎已启动但派发回执写入失败，已保留现场待核对：${failure.message}`,
          run: { sessionId, turnId: startedTurnId },
        }).then(() => true).catch(() => false);
        if (!wroteAmbiguous) {
          await this.write({ type: 'bindRunTurn', runId, turnId: startedTurnId, sessionId }).catch(() => {});
        }
        const early = this.earlyTurnOutcomes.get(startedTurnId);
        if (early) {
          this.earlyTurnOutcomes.delete(startedTurnId);
          await this.reconcileTurn(startedTurnId, early.outcome, early.reason);
        } else if (!stillActive) {
          this.runBaselineSeqs.delete(run.id);
          this.clearActiveStartedRunForTask(run.taskId, run.id, startedTurnId);
        }
        try { this.notifyRun(this.repository.run(runId)); } catch { /* 忽略通知读取异常 */ }
        return;
      }
      // 临时阻塞（写锁被占/可写后台任务）在启动引擎前被拒：改入队等待自动继续，
      // run 置 queued 且不清理工作树；入队失败（如容量满）回落下方失败收尾。
      if (latest.kind === 'active' && !readySettled && await this.enqueueBlockedExecutionRun(
        claimed, run, sessionId, message, error, insertedQueueItemId,
        queueItemId => { insertedQueueItemId = queueItemId; }, createdWorktreeMeta,
      )) return;
      // F08：明确在启动引擎前失败（无 turnId 且 outbox 未 dispatched），先失败收尾释放占用，再安全清理空工作树及分支。
      const failure = apiError(error);
      await this.failOutbox(claimed.id, runId, `执行启动失败：${failure.message}`);
      await cleanupCreatedWorktree();
    }
  }

  /** 会话界面停止后台 Worker 时同步持久化停止意图；主轮已结束时立即检查并收尾。 */
  requestBackgroundStop(sessionId: string, masterRunning: boolean, turnId?: string) {
    void this.write<ExecutionRun[]>({
      type: 'markSessionStopRequested',
      sessionId,
      reason: '用户从会话界面停止了后台执行',
      turnId,
    }).then(affected => {
      if (!masterRunning && affected?.length) void this.settleStoppedRuns(sessionId, turnId);
    }).catch(() => {});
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
        this.runBaselineSeqs.delete(run.id);
        this.clearActiveStartedRunForTask(run.taskId, run.id);
        await this.write({
          type: 'finishRun',
          runId: run.id,
          status: 'cancelled',
          reason: run.reason ?? '用户已停止后台执行',
          eventMessage: '执行已取消',
        });
        await this.releaseEphemeralWorktree(run);
        this.notifyRun(run);
        this.wakePending();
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

  /** 由 publishAll 入口转发；中间态精确投影，终态统一复用 TaskResultTracker 权威汇总。 */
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
        void this.write({ type: 'finishRun', runId: run.id, status: 'running', turnId, sessionId })
          .then(() => this.notifyRun(run));
      }
      return;
    }
    if (type === 'approval_required' && turnId) {
      const run = this.repository.runByTurnId(turnId);
      if (run && (!sessionId || run.sessionId === sessionId)) {
        void this.write({
          type: 'finishRun',
          runId: run.id,
          status: 'waiting_approval',
          turnId,
          ...(sessionId ? { sessionId } : {}),
          eventMessage: typeof data.title === 'string' ? `等待审批：${data.title}` : '等待人工审批',
        }).then(() => this.notifyRun(run));
      }
      return;
    }
    if (type === 'approval_resolved' && turnId) {
      const run = this.repository.runByTurnId(turnId);
      if (run && run.status === 'waiting_approval' && (!sessionId || run.sessionId === sessionId)) {
        void this.write({
          type: 'finishRun',
          runId: run.id,
          status: 'running',
          turnId,
          ...(sessionId ? { sessionId } : {}),
          eventMessage: data.decision === 'reject' ? '审批已拒绝，继续收尾' : '审批已处理，恢复执行',
        }).then(() => this.notifyRun(run));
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
    } else if (type === 'task_completed' && data.task && typeof data.task === 'object') {
      const taskError = (data.task as Record<string, unknown>).errorMessage;
      if (typeof taskError === 'string' && taskError.trim() && !this.pendingFailureReasons.has(settledTurnId)) {
        failureReason = `后台协作者执行失败：${taskError}`;
      }
    }
    this.pendingFailureReasons.delete(settledTurnId);
    void this.reconcileTurn(settledTurnId, 'failed', failureReason);
  }

  /**
   * F05：严格按当前运行 turnId 提取本轮回答，绝不夹带同会话上一轮或其他任务的结论。
   * - 优先精确匹配 `payload.turnId === turnId`；
   * - 其次仅在存在本轮 `turn_started` 时匹配其后（且早于下一轮 `turn_started`）的无 turnId 助手消息；
   * - 仅在成功终态且有明确启动前基线序号证明为本轮新产出时才兜底读取无 turnId 消息；
   *   失败或取消终态无精确匹配一律返回空串。
   */
  private latestAssistantMessage(
    run: ExecutionRun,
    turnId: string,
    outcome: 'succeeded' | 'failed' | 'cancelled',
  ): string {
    const sessionId = run.sessionId;
    if (!sessionId) return '';
    const extract = (row?: { payloadJson: string }) => {
      if (!row?.payloadJson) return '';
      try {
        const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
        return typeof payload.content === 'string' ? payload.content.trim().slice(0, 600) : '';
      } catch {
        return '';
      }
    };
    const exact = this.store.get<{ payloadJson: string }>(
      `SELECT payload_json AS payloadJson FROM events
       WHERE session_id=? AND type='assistant_message'
         AND json_valid(payload_json)
         AND json_extract(payload_json, '$.turnId')=?
         AND coalesce(json_extract(payload_json, '$.imported'), 0) <> 1
       ORDER BY seq DESC LIMIT 1`,
      sessionId, turnId,
    );
    if (exact) return extract(exact);

    // G08：失败和取消终态仅接收精确 turnId 匹配，严禁夹带无轮次 ID 的历史或导入回答。
    if (outcome !== 'succeeded') return '';

    const started = this.store.get<{ seq: number }>(
      `SELECT seq FROM events
       WHERE session_id=? AND type='turn_started'
         AND json_valid(payload_json)
         AND json_extract(payload_json, '$.turnId')=?
       ORDER BY seq DESC LIMIT 1`,
      sessionId, turnId,
    );
    if (started) {
      const boundary = this.store.get<{ seq: number }>(
        `SELECT min(seq) AS seq FROM events
         WHERE session_id=? AND seq>? AND type IN ('turn_started', 'turn_completed')`,
        sessionId, started.seq,
      );
      const upperSeq = boundary?.seq ?? null;
      const between = upperSeq !== null
        ? this.store.get<{ payloadJson: string }>(
            `SELECT payload_json AS payloadJson FROM events
             WHERE session_id=? AND type='assistant_message' AND seq>? AND seq<?
               AND (NOT json_valid(payload_json) OR (
                 json_extract(payload_json, '$.turnId') IS NULL
                 AND coalesce(json_extract(payload_json, '$.imported'), 0) <> 1
               ))
             ORDER BY seq DESC LIMIT 1`,
            sessionId, started.seq, upperSeq,
          )
        : this.store.get<{ payloadJson: string }>(
            `SELECT payload_json AS payloadJson FROM events
             WHERE session_id=? AND type='assistant_message' AND seq>?
               AND (NOT json_valid(payload_json) OR (
                 json_extract(payload_json, '$.turnId') IS NULL
                 AND coalesce(json_extract(payload_json, '$.imported'), 0) <> 1
               ))
             ORDER BY seq DESC LIMIT 1`,
            sessionId, started.seq,
          );
      return extract(between);
    }

    const baselineSeq = this.runBaselineSeqs.get(run.id);
    if (baselineSeq !== undefined) {
      const boundary = this.store.get<{ seq: number }>(
        `SELECT min(seq) AS seq FROM events
         WHERE session_id=? AND seq>? AND type='turn_completed'`,
        sessionId, baselineSeq,
      );
      const upperSeq = boundary?.seq ?? null;
      const afterBaseline = upperSeq !== null
        ? this.store.get<{ payloadJson: string }>(
            `SELECT payload_json AS payloadJson FROM events
             WHERE session_id=? AND type='assistant_message' AND seq>? AND seq<?
               AND (NOT json_valid(payload_json) OR (
                 json_extract(payload_json, '$.turnId') IS NULL
                 AND coalesce(json_extract(payload_json, '$.imported'), 0) <> 1
               ))
             ORDER BY seq DESC LIMIT 1`,
            sessionId, baselineSeq, upperSeq,
          )
        : this.store.get<{ payloadJson: string }>(
            `SELECT payload_json AS payloadJson FROM events
             WHERE session_id=? AND type='assistant_message' AND seq>?
               AND (NOT json_valid(payload_json) OR (
                 json_extract(payload_json, '$.turnId') IS NULL
                 AND coalesce(json_extract(payload_json, '$.imported'), 0) <> 1
               ))
             ORDER BY seq DESC LIMIT 1`,
            sessionId, baselineSeq,
          );
      return extract(afterBaseline);
    }
    return '';
  }

  private async reconcileTurn(turnId: string, outcome: 'succeeded' | 'failed' | 'cancelled', reason?: string) {
    const run = this.repository.runByTurnId(turnId);
    if (!run || !run.sessionId) {
      // H03：终态事件若早于写线程完成 turnId 绑定，暂存待绑定完成后结算一次。
      const tracked = this.activeStartedRunByTurnId.get(turnId);
      if (tracked) {
        this.rememberEarlyTurnOutcome(turnId, { sessionId: tracked.sessionId, outcome, reason });
      }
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
        await this.write({
          type: 'markSessionStopRequested', sessionId: run.sessionId, reason: reason ?? '执行已中止', turnId,
        });
      }
      this.pendingTurnOutcomes.set(turnId, { sessionId: run.sessionId, outcome, reason });
      const sessionId = run.sessionId;
      queueMicrotask(() => { void this.settleStoppedRuns(sessionId, turnId); });
      return;
    }
    this.pendingTurnOutcomes.delete(turnId);
    this.pendingFailureReasons.delete(turnId);

    // P1-2：若为个人助手交办的项目任务且存在发起话题，同事务写入结果回流通知 outbox。
    const originTopicId = typeof run.configSnapshot.originTopicId === 'string' && run.configSnapshot.originTopicId.trim()
      ? run.configSnapshot.originTopicId.trim()
      : null;
    let notification: { requestId: string; payload: Record<string, unknown> } | undefined;
    if (run.trigger === 'assistant' && originTopicId) {
      const taskTitle = run.taskId
        ? (() => { try { return this.repository.task(run.taskId).title; } catch { return '助手交办任务'; } })()
        : '助手交办任务';
      const outcomeLabel = outcome === 'succeeded' ? '已完成，等待验收'
        : outcome === 'cancelled' ? '已取消' : '执行失败';
      const answer = this.latestAssistantMessage(run, turnId, outcome);
      const summary = [
        `状态：${outcomeLabel}${reason ? `（${reason}）` : ''}`,
        answer ? `结果摘要：\n${answer}` : '',
      ].filter(Boolean).join('\n\n');
      notification = {
        requestId: `task-result:${run.id}`,
        payload: {
          topicId: originTopicId,
          taskId: run.taskId,
          runId: run.id,
          title: `项目任务「${taskTitle}」${outcomeLabel}`,
          summary,
          outcome,
          runSessionId: run.sessionId,
        },
      };
    }

    // G09/G01：无论是否存在发起话题，终态收尾前统一释放基线序号与内存活跃轮次登记。
    this.runBaselineSeqs.delete(run.id);
    this.clearActiveStartedRunForTask(run.taskId, run.id);

    await this.write({
      type: 'finishRun',
      runId: run.id,
      status: outcome,
      reason,
      notifyState: notification ? 'pending' : 'silent',
      ...(notification ? { notification } : {}),
      eventMessage: outcome === 'succeeded'
        ? '执行已完成，等待用户验收'
        : outcome === 'cancelled'
          ? '执行已取消'
          : `执行失败：${reason ?? '未成功完成'}`,
    });
    await this.releaseEphemeralWorktree(run);
    this.notifyRun(run);
    if (run.taskId) {
      this.notify('task', 'status_changed', run.taskId, { workspaceId: run.workspaceId, taskId: run.taskId });
    }
    this.wakePending();
  }
}
