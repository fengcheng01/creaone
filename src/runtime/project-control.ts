import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { canonicalDirectory } from '../platform/paths.ts';
import type { Input, Publish, Session, StreamEvents } from '../shared/contract.ts';
import { ApiError, apiError } from '../shared/errors.ts';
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
import { detectGitRepo, git } from '../storage/git-checkpoints.ts';
import { GitWorktrees } from '../storage/git-worktrees.ts';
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
    this.repository = new ProjectControlRepository(options.store);
    this.worktrees = new GitWorktrees(canonicalDirectory(options.home));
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
      cleanupWorktrees: Array<{ runId: string; workspaceId: string; worktreePath: string }>;
    }>({ type: 'reconcileAfterRestart' });
    for (const item of recovered?.cleanupWorktrees ?? []) {
      await this.cleanupWorktree(item.workspaceId, item.worktreePath);
      await this.write({ type: 'clearWorktree', runId: item.runId }).catch(() => {});
    }
    await this.deliverPending();
    this.timer = setInterval(() => {
      if (this.signal.aborted) return;
      void this.deliverPending().catch(() => {});
    }, 5_000);
    this.timer.unref?.();
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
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
    session: Session;
    harnessId: string;
    trigger: ExecutionRun['trigger'];
    jobKind: ExecutionRun['jobKind'];
    requestId: string;
    config?: Partial<Pick<AssignProjectTaskInput, 'modelId' | 'providerId' | 'modelSource' | 'reasoning'>>;
    targetSha?: string | null;
    baseSha?: string | null;
    worktreeId?: string | null;
    worktreePath?: string | null;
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
      updatesScheduleCursor: false,
      status: 'pending',
      reason: null,
      evidenceRefs: [],
      notifyState: 'silent',
      startedAt: null,
      endedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  private deliveryPayload(input: AssignProjectTaskInput, harnessId: string, prompt: string): DeliveryPayload {
    return {
      prompt,
      harnessId,
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelSource ? { modelSource: input.modelSource } : {}),
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
    };
  }

  async assignTask(taskId: string, input: AssignProjectTaskInput): Promise<ProjectTask> {
    const existingOutbox = this.repository.outboxByRequest(input.requestId);
    if (existingOutbox) return this.repository.taskDetail(taskId);
    const task = this.repository.task(taskId);
    if (task.revision !== input.expectedRevision) throw new ApiError(40901, '任务卡已变化，请刷新后重试');
    if (task.activeRunId) return this.reassignTask(taskId, { ...input, stopTimeoutMs: 15_000 });
    const harnessId = this.validateAssignee(input);
    const session = await this.executionSession(task, harnessId, `${task.title} · 执行`, input.linkedSessionId);
    const run = this.buildRun({
      task, session, harnessId, trigger: 'task', jobKind: 'general', requestId: input.requestId, config: input,
    });
    const payload = this.deliveryPayload(input, harnessId, this.promptForTask(task));
    await this.write({
      type: 'createExecution',
      run,
      outboxRequestId: input.requestId,
      payload,
      expectedTaskRevision: task.revision,
      taskStatus: 'queued',
      taskActiveRunId: run.id,
      assigneeKind: 'agent',
      assigneeId: harnessId,
      linkedSessionId: session.id,
      eventMessage: `已指派 Agent「${harnessId}」`,
    });
    await this.deliverOutbox(run.id);
    this.notify('task', 'updated', task.id, { workspaceId: task.workspaceId, taskId: task.id });
    this.notifyRun(run, 'created');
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
    const harnessId = this.validateAssignee(input);
    this.validateLinkedSession(task, input.linkedSessionId);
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
      const session = await this.executionSession(stopping, harnessId, `${stopping.title} · 重新执行`, input.linkedSessionId);
      const run = this.buildRun({
        task: stopping, session, harnessId, trigger: 'task', jobKind: 'general',
        requestId: input.requestId, assignmentRevision: stopping.revision + 1, config: input,
      });
      newRunId = run.id;
      const payload = this.deliveryPayload(input, harnessId, this.promptForTask(stopping));
      updated = await this.write<ProjectTask>({
        type: 'finishReassign', taskId, revision: stopping.revision, previousRunId: freshOldRun.id, run,
        assigneeKind: 'agent', assigneeId: harnessId, linkedSessionId: session.id,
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

  private async cleanupWorktree(workspaceId: string, worktreePath: string | null | undefined, worktreeBranch?: string | null) {
    if (!worktreePath) return;
    try {
      const rootPath = this.store.workspace(workspaceId).rootPath;
      const repo = rootPath ? detectGitRepo(rootPath) : null;
      await this.worktrees.removeWorktree(repo, worktreePath, worktreeBranch || 'creaone/wt/0').catch(() => {});
    } catch {
      // 工作树已删除或仓库不可用时忽略清理异常。
    }
  }

  private async releaseEphemeralWorktree(run: ExecutionRun) {
    if (!run.worktreeEphemeral || !run.worktreePath) return;
    await this.cleanupWorktree(run.workspaceId, run.worktreePath, run.worktreeBranch);
    await this.write({ type: 'clearWorktree', runId: run.id }).catch(() => {});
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
    if (rootPath) {
      const repo = detectGitRepo(rootPath);
      if (repo) {
        baseSha = await this.resolveCommit(repo, 'HEAD');
        if (input.targetSha) targetSha = await this.resolveCommit(repo, input.targetSha);
        else if (input.targetRef) targetSha = await this.resolveCommit(repo, input.targetRef);
        else targetSha = baseSha;
        worktreeId = randomUUID();
        worktreePath = (await this.worktrees.createDetachedWorktree(repo, session.id, worktreeId, targetSha)).worktreePath;
        try {
          await this.assertWorktreeCommit(worktreePath, targetSha);
        } catch (error) {
          await this.cleanupWorktree(task.workspaceId, worktreePath);
          throw error;
        }
      }
    }
    const run = this.buildRun({
      task, session, harnessId, trigger: 'review', jobKind: 'regression',
      requestId: input.requestId, config: assignInput,
      targetSha, baseSha, worktreeId, worktreePath, worktreeEphemeral: Boolean(worktreePath),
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
      await this.cleanupWorktree(task.workspaceId, worktreePath);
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
    if (!run.turnId && (run.status === 'pending' || run.status === 'queued')) {
      // 排队任务先原子取消自身 Run，绝不调用 abort(sessionId) 误停其他正在执行的会话轮次。
      const cancelledQueued = await this.write<boolean>({ type: 'cancelQueuedRun', runId: run.id, reason });
      if (cancelledQueued) {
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
        return this.repository.taskDetail(taskId);
      }
    }
    if (!await this.waitForStop(run, 15_000)) {
      throw new ApiError(40901, '原执行尚未确认退出，任务未标记为已取消');
    }
    await this.write({
      type: 'finishRun', runId: run.id, status: 'cancelled', reason, eventMessage: '任务已取消',
    });
    if (run.sessionId) {
      this.queues.removeExecutionRun?.(run.sessionId, run.id, run.queueItemId);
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
      try {
        const claimed = await this.write<ExecutionOutboxItem>({ type: 'claimNotification', id: item.id });
        const topicId = typeof claimed.payload.topicId === 'string' ? claimed.payload.topicId : '';
        const title = typeof claimed.payload.title === 'string' ? claimed.payload.title : '通知';
        const summary = typeof claimed.payload.summary === 'string' ? claimed.payload.summary : '';
        if (!topicId) {
          await this.write({
            type: 'failNotification', id: item.id, runId: claimed.runId, error: '通知缺少目标话题会话 ID',
          });
          continue;
        }
        // P1-01：投递前核验目标仍为助手话题，且关联项目仍在授权范围内，撤权后停止回流。
        if (!this.store.get('SELECT 1 AS present FROM assistant_topics WHERE session_id=? LIMIT 1', topicId)) {
          await this.write({
            type: 'failNotification', id: item.id, runId: claimed.runId, error: `目标会话已不是有效的个人助手话题（${topicId}）`,
          });
          continue;
        }
        const runRow = this.store.get<{ workspaceId: string | null; watchId: string | null }>(
          'SELECT workspace_id AS workspaceId, watch_id AS watchId FROM execution_runs WHERE id=? LIMIT 1',
          claimed.runId,
        );
        const watchWorkspaceId = runRow?.watchId
          ? this.store.get<{ workspaceId: string | null }>(
              'SELECT workspace_id AS workspaceId FROM assistant_watches WHERE id=? LIMIT 1',
              runRow.watchId,
            )?.workspaceId ?? null
          : null;
        const payloadWorkspaceId = typeof claimed.payload.workspaceId === 'string' ? claimed.payload.workspaceId : null;
        const targetWorkspaceId = payloadWorkspaceId ?? watchWorkspaceId ?? runRow?.workspaceId ?? null;
        if (targetWorkspaceId && targetWorkspaceId !== 'personal' && !this.assistantRepo.isWorkspaceAuthorized(targetWorkspaceId)) {
          await this.write({
            type: 'failNotification', id: item.id, runId: claimed.runId, error: '目标项目授权已撤销，已停止通知回流',
          });
          continue;
        }
        const content = `**${title}**\n\n${summary}`;
        const eventId = `notify-${item.id}`;
        const createdAt = now();
        await this.write({
          type: 'appendEvent',
          sessionId: topicId,
          role: 'assistant',
          eventType: 'assistant_message',
          payload: {
            content,
            watchId: claimed.payload.watchId ?? null,
            taskId: claimed.payload.taskId ?? null,
            runId: claimed.runId,
            evidence: claimed.payload.evidence ?? null,
          },
          eventId,
          createdAt,
        });
        // P1-04：精准投递到目标话题会话 SSE 重放桶；全局轻量元数据更新经 assistant.emitGlobalEvent 广播。
        this.publish('assistant_message', {
          sessionId: topicId,
          id: eventId,
          content,
          watchId: typeof claimed.payload.watchId === 'string' ? claimed.payload.watchId : null,
          taskId: typeof claimed.payload.taskId === 'string' ? claimed.payload.taskId : null,
          runId: claimed.runId,
          evidence: claimed.payload.evidence ?? null,
          createdAt,
        }, undefined, eventId, createdAt);
        const globalMeta = {
          entity: (claimed.payload.watchId ? 'watch' : 'draft') as 'watch' | 'draft',
          action: (claimed.payload.watchId ? 'triggered' : 'updated') as 'triggered' | 'updated',
          id: String(claimed.payload.watchId ?? claimed.payload.taskId ?? claimed.runId),
          topicId,
          ...(targetWorkspaceId && targetWorkspaceId !== 'personal' ? { workspaceId: targetWorkspaceId } : {}),
        };
        if (this.assistant) {
          this.assistant.emitGlobalEvent(globalMeta);
        } else {
          this.publish('assistant_updated', { ...globalMeta, at: createdAt });
        }
        await this.write({ type: 'completeNotification', id: item.id, runId: claimed.runId });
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

  private async failOutbox(outboxId: string, runId: string, reason: string) {
    await this.write({
      type: 'finishOutbox',
      id: outboxId,
      state: 'failed',
      error: reason,
      eventMessage: reason,
    });
    const run = this.repository.run(runId);
    this.notifyRun(run);
    await this.releaseEphemeralWorktree(run);
    this.wakePending();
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

    // P1-4 运行时授权与预算复核：仅对助手交办任务生效，绝不影响无关普通项目任务。
    if (run.trigger === 'assistant') {
      const profile = this.assistantRepo.getProfile();
      if (!this.assistantRepo.isWorkspaceAuthorized(run.workspaceId, profile)) {
        await this.failOutbox(claimed.id, runId, '目标项目授权已被撤销，已阻断助手任务派发');
        return;
      }
      if (profile.permissionCap === 'read_only') {
        await this.failOutbox(claimed.id, runId, '助手权限已降级为只读保护，已阻断写入任务派发');
        return;
      }
      const usageDate = this.assistant ? this.assistant.getUsage() : this.assistantRepo.getDailyUsageSummary();
      if (usageDate.exceeded && profile.budgetExceededAction === 'block_new') {
        await this.failOutbox(claimed.id, runId, `已达今日助手预算上限：${usageDate.reasons.join('；')}`);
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
    if (!sessionId) {
      const taskTitle = run.taskId
        ? (() => { try { return this.repository.task(run.taskId).title; } catch { return '助手交办任务'; } })()
        : '助手交办任务';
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
      let worktreeMeta: {
        worktreeId: string;
        worktreePath: string;
        worktreeBranch: string;
        worktreeBaseTree: string;
        baseSha: string | null;
      } | undefined;
      if (run.trigger === 'assistant' && !currentWorktreePath) {
        const wsRoot = this.store.workspace(run.workspaceId).rootPath;
        if (wsRoot) {
          let repo: string | null = null;
          try {
            repo = detectGitRepo(wsRoot);
          } catch (error) {
            await this.failOutbox(claimed.id, runId, `探测项目 Git 仓库失败，已阻断派发以保护工作区：${error instanceof Error ? error.message : String(error)}`);
            return;
          }
          if (repo) {
            let createdWorktree: { worktreePath: string; worktreeBranch: string; baseTree: string } | undefined;
            try {
              const baseSha = await this.resolveCommit(repo, 'HEAD').catch(() => null);
              const worktreeId = randomUUID();
              createdWorktree = await this.worktrees.createWorktree(repo, sessionId, worktreeId);
              worktreeMeta = {
                worktreeId,
                worktreePath: createdWorktree.worktreePath,
                worktreeBranch: createdWorktree.worktreeBranch,
                worktreeBaseTree: createdWorktree.baseTree,
                baseSha,
              };
              currentWorktreePath = createdWorktree.worktreePath;
            } catch (error) {
              if (createdWorktree) {
                await this.worktrees.removeWorktree(repo, createdWorktree.worktreePath, createdWorktree.worktreeBranch).catch(() => {});
              }
              await this.failOutbox(claimed.id, runId, `创建任务隔离工作树失败，已阻断派发以保护原工作区：${error instanceof Error ? error.message : String(error)}`);
              return;
            }
          } else {
            promptToSend = `【执行边界提示：目标项目为非 Git 目录，直接在目标工作空间「${wsRoot}」内按标准审批边界执行。】\n\n${payload.prompt}`;
          }
        }
      }
      try {
        await this.write({ type: 'bindRunSession', runId: run.id, sessionId, taskId: run.taskId, worktree: worktreeMeta });
      } catch (error) {
        if (worktreeMeta) {
          await this.cleanupWorktree(run.workspaceId, worktreeMeta.worktreePath, worktreeMeta.worktreeBranch);
        }
        await this.failOutbox(claimed.id, runId, `绑定项目执行会话失败：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
    } else if (run.trigger === 'assistant' && !currentWorktreePath) {
      const wsRoot = this.store.workspace(run.workspaceId).rootPath;
      if (wsRoot) {
        let repo: string | null = null;
        try {
          repo = detectGitRepo(wsRoot);
        } catch (error) {
          await this.failOutbox(claimed.id, runId, `探测项目 Git 仓库失败，已阻断派发以保护工作区：${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        if (repo) {
          let createdWorktree: { worktreePath: string; worktreeBranch: string; baseTree: string } | undefined;
          try {
            const baseSha = await this.resolveCommit(repo, 'HEAD').catch(() => null);
            const worktreeId = randomUUID();
            createdWorktree = await this.worktrees.createWorktree(repo, sessionId, worktreeId);
            const worktreeMeta = {
              worktreeId,
              worktreePath: createdWorktree.worktreePath,
              worktreeBranch: createdWorktree.worktreeBranch,
              worktreeBaseTree: createdWorktree.baseTree,
              baseSha,
            };
            await this.write({ type: 'bindRunSession', runId: run.id, sessionId, taskId: run.taskId, worktree: worktreeMeta });
            currentWorktreePath = createdWorktree.worktreePath;
          } catch (error) {
            if (createdWorktree) {
              await this.worktrees.removeWorktree(repo, createdWorktree.worktreePath, createdWorktree.worktreeBranch).catch(() => {});
            }
            await this.failOutbox(claimed.id, runId, `创建任务隔离工作树失败，已阻断派发以保护原工作区：${error instanceof Error ? error.message : String(error)}`);
            return;
          }
        } else {
          promptToSend = `【执行边界提示：目标项目为非 Git 目录，直接在目标工作空间「${wsRoot}」内按标准审批边界执行。】\n\n${payload.prompt}`;
        }
      }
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

    try {
      if (this.isBusy(sessionId) || this.queues.get(sessionId).items.length > 0 || this.agent.isActive(sessionId)) {
        const queue = this.queues.add(sessionId, message, { executionRunId: run.id });
        const queueItem = queue.items?.find(item => item.kind === 'message' && item.executionRunId === run.id);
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
        return;
      }
      const started = this.agent.start(sessionId, message, undefined, undefined, undefined, { executionRunId: run.id });
      await started.ready;
      await this.write({
        type: 'finishOutbox',
        id: claimed.id,
        state: 'dispatched',
        receipt: { mode: 'started', sessionId, turnId: started.turnId },
        run: { sessionId, turnId: started.turnId, status: 'running' },
      });
      this.notifyRun(run);
    } catch (error) {
      const failure = apiError(error);
      await this.write({
        type: 'finishOutbox',
        id: claimed.id,
        state: 'failed',
        error: failure.message,
        run: { sessionId },
        eventMessage: `执行启动失败：${failure.message}`,
      });
      this.notifyRun(run);
      await this.releaseEphemeralWorktree(run);
      this.wakePending();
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

  private latestAssistantMessage(sessionId: string | null): string {
    if (!sessionId) return '';
    const row = this.store.get<{ payloadJson: string }>(
      `SELECT payload_json AS payloadJson FROM events
       WHERE session_id=? AND type='assistant_message' ORDER BY seq DESC LIMIT 1`,
      sessionId,
    );
    if (!row?.payloadJson) return '';
    try {
      const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;
      return typeof payload.content === 'string' ? payload.content.trim().slice(0, 600) : '';
    } catch {
      return '';
    }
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
      const answer = this.latestAssistantMessage(run.sessionId);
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
