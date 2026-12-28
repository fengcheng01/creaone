import { randomUUID } from 'node:crypto';
import type { TaskResultSignal } from './activity-results.ts';
import { ApiError } from '../shared/errors.ts';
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
import { ProjectControlRepository, type ProjectControlWriteOp } from '../storage/project-control-repository.ts';
import type { Models } from './models.ts';
import type { MessageQueues } from './message-queue.ts';
import type { HarnessRegistry } from './harnesses/registry.ts';
import type { SessionRouter } from './harnesses/session-router.ts';

interface ProjectControlOptions {
  home: string;
  store: Store;
  writer?: DatabaseWriter;
  agent: SessionRouter;
  queues: MessageQueues;
  registry: HarnessRegistry;
  models?: Models;
  publish: (sessionId: string, type: string, data: unknown) => void;
  isBusy: (sessionId: string) => boolean;
  signal: AbortSignal;
  /** 全局 SSE 轻量变更广播（project_control_updated）。 */
  broadcast?: (payload: ProjectControlUpdatedPayload) => void;
}

/**
 * 纯项目任务与执行投递服务（V2.1 已彻底移除旧多 Bot CRUD/咨询/委派/定时调度）。
 * 负责 project_tasks、execution_runs 与 execution_outbox（含个人助手守望通知）的恢复与投递。
 */
export class ProjectControlService {
  readonly store: Store;
  readonly repository: ProjectControlRepository;
  private readonly writer?: DatabaseWriter;
  private readonly agent: SessionRouter;
  private readonly queues: MessageQueues;
  private readonly publish: ProjectControlOptions['publish'];
  private readonly isBusy: ProjectControlOptions['isBusy'];
  private readonly signal: AbortSignal;
  private readonly broadcast?: ProjectControlOptions['broadcast'];
  private delivering = false;
  private timer?: ReturnType<typeof setInterval>;

  constructor(options: ProjectControlOptions) {
    this.store = options.store;
    this.writer = options.writer;
    this.agent = options.agent;
    this.queues = options.queues;
    this.publish = options.publish;
    this.isBusy = options.isBusy;
    this.signal = options.signal;
    this.broadcast = options.broadcast;
    this.repository = new ProjectControlRepository(options.store);
  }

  private notify(
    entity: ProjectControlUpdatedPayload['entity'],
    action: ProjectControlUpdatedPayload['action'],
    id: string,
    extra: Partial<Pick<ProjectControlUpdatedPayload, 'workspaceId' | 'taskId' | 'revision'>> = {},
  ) {
    this.broadcast?.({ entity, action, id, ...extra, at: new Date().toISOString() });
  }

  private async write<T = unknown>(operation: DatabaseWriteOp): Promise<T> {
    if (this.writer) return this.writer.run<T>(operation);
    if (operation.type === 'appendEvent') {
      return this.store.append(
        operation.sessionId, operation.role, operation.eventType, operation.payload,
        operation.eventId, operation.createdAt,
      ) as T;
    }
    return new ProjectControlRepository(this.store).execute(operation as ProjectControlWriteOp) as T;
  }

  async start() {
    await this.write({ type: 'reconcileAfterRestart' });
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

  async assignTask(taskId: string, input: AssignProjectTaskInput): Promise<ProjectTask> {
    const task = this.repository.task(taskId);
    if (task.revision !== input.expectedRevision) {
      throw new ApiError(40901, '任务状态已变更，请刷新后重试');
    }
    const now = new Date().toISOString();
    const runId = `run-${randomUUID()}`;
    const run: ExecutionRun = {
      id: runId,
      taskId: task.id,
      watchId: null,
      scheduledFor: null,
      trigger: 'task',
      jobKind: 'general',
      idempotencyKey: input.requestId,
      assignmentRevision: task.revision + 1,
      configSnapshot: {
        harnessId: input.harnessId ?? 'creaone-native',
        modelId: input.modelId ?? '',
        providerId: input.providerId ?? '',
        modelSource: input.modelSource ?? 'default',
        reasoning: input.reasoning ?? 'auto',
      },
      workspaceId: task.workspaceId,
      sessionId: input.linkedSessionId ?? task.linkedSessionId ?? null,
      turnId: null,
      workflowRunId: null,
      dagRunId: null,
      worktreeId: null,
      worktreePath: null,
      worktreeEphemeral: false,
      baseSha: null,
      targetSha: null,
      updatesScheduleCursor: false,
      status: 'queued',
      reason: null,
      evidenceRefs: [],
      notifyState: 'pending',
      startedAt: null,
      endedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.write({
      type: 'createExecution',
      run,
      outboxRequestId: input.requestId,
      payload: {
        taskId: task.id,
        runId,
        workspaceId: task.workspaceId,
        prompt: task.description || task.title,
        harnessId: input.harnessId,
        modelId: input.modelId,
        providerId: input.providerId,
        modelSource: input.modelSource,
        reasoning: input.reasoning,
      },
      expectedTaskRevision: input.expectedRevision,
      taskStatus: 'queued',
      taskActiveRunId: runId,
      assigneeKind: 'agent',
      assigneeId: input.assigneeId ?? input.harnessId ?? 'creaone-native',
      linkedSessionId: input.linkedSessionId ?? task.linkedSessionId ?? null,
      eventMessage: `已指派给 Agent（${input.assigneeId ?? input.harnessId ?? 'creaone-native'}）`,
    });
    void this.deliverPending().catch(() => {});
    const updated = this.repository.taskDetail(task.id);
    this.notify('task', 'status_changed', updated.id, { workspaceId: updated.workspaceId, taskId: updated.id, revision: updated.revision });
    return updated;
  }

  async reassignTask(taskId: string, input: AssignProjectTaskInput & { stopTimeoutMs?: number }): Promise<ProjectTask> {
    const task = this.repository.task(taskId);
    if (!task.activeRunId) return this.assignTask(taskId, input);
    const previousRunId = task.activeRunId;
    await this.write({
      type: 'beginReassign',
      taskId,
      expectedRevision: input.expectedRevision,
      expectedRunId: previousRunId,
    });
    const run = this.repository.run(previousRunId);
    if (run.sessionId) {
      await this.agent.abort(run.sessionId).catch(() => {});
    }
    const now = new Date().toISOString();
    const nextRunId = `run-${randomUUID()}`;
    const nextRun: ExecutionRun = {
      id: nextRunId,
      taskId: task.id,
      watchId: null,
      scheduledFor: null,
      trigger: 'task',
      jobKind: 'general',
      idempotencyKey: input.requestId,
      assignmentRevision: task.revision + 1,
      configSnapshot: {
        harnessId: input.harnessId ?? 'creaone-native',
        modelId: input.modelId ?? '',
        providerId: input.providerId ?? '',
      },
      workspaceId: task.workspaceId,
      sessionId: input.linkedSessionId ?? task.linkedSessionId ?? null,
      turnId: null,
      workflowRunId: null,
      dagRunId: null,
      worktreeId: null,
      worktreePath: null,
      worktreeEphemeral: false,
      baseSha: null,
      targetSha: null,
      updatesScheduleCursor: false,
      status: 'queued',
      reason: null,
      evidenceRefs: [],
      notifyState: 'pending',
      startedAt: null,
      endedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const updated = await this.write<ProjectTask>({
      type: 'finishReassign',
      taskId,
      revision: task.revision + 1,
      previousRunId,
      run: nextRun,
      assigneeKind: 'agent',
      assigneeId: input.assigneeId ?? input.harnessId ?? 'creaone-native',
      linkedSessionId: input.linkedSessionId ?? task.linkedSessionId ?? null,
      outboxRequestId: input.requestId,
      payload: { taskId: task.id, runId: nextRunId, workspaceId: task.workspaceId, prompt: task.description || task.title },
    });
    void this.deliverPending().catch(() => {});
    this.notify('task', 'status_changed', updated.id, { workspaceId: updated.workspaceId, taskId: updated.id, revision: updated.revision });
    return updated;
  }

  async verifyTask(taskId: string, input: {
    requestId: string; expectedRevision: number; targetSha?: string; targetRef?: string;
    assigneeKind?: 'agent'; assigneeId?: string | null; linkedSessionId?: string | null;
  }): Promise<ProjectTask> {
    const task = this.repository.task(taskId);
    return this.assignTask(taskId, {
      requestId: input.requestId,
      expectedRevision: input.expectedRevision,
      assigneeKind: 'agent',
      assigneeId: input.assigneeId ?? task.assigneeId ?? 'creaone-native',
      linkedSessionId: input.linkedSessionId ?? task.linkedSessionId ?? undefined,
    });
  }

  async acceptTask(taskId: string, input: AcceptProjectTaskInput): Promise<ProjectTask> {
    const updated = await this.write<ProjectTask>({ type: 'acceptTask', taskId, input });
    this.notify('task', 'status_changed', updated.id, { workspaceId: updated.workspaceId, taskId: updated.id, revision: updated.revision });
    return updated;
  }

  async reworkTask(taskId: string, expectedRevision: number, reason: string): Promise<ProjectTask> {
    const updated = await this.write<ProjectTask>({ type: 'reworkTask', taskId, expectedRevision, reason });
    this.notify('task', 'status_changed', updated.id, { workspaceId: updated.workspaceId, taskId: updated.id, revision: updated.revision });
    return updated;
  }

  async cancelTask(taskId: string, expectedRevision: number, reason: string): Promise<ProjectTask> {
    const task = this.repository.task(taskId);
    if (task.activeRunId) {
      const run = this.repository.run(task.activeRunId);
      if (run.sessionId) {
        await this.agent.abort(run.sessionId).catch(() => {});
      }
      await this.write({ type: 'cancelQueuedRun', runId: task.activeRunId, reason });
      const updated = this.repository.taskDetail(taskId);
      this.notify('task', 'status_changed', updated.id, { workspaceId: updated.workspaceId, taskId: updated.id, revision: updated.revision });
      return updated;
    }
    const updated = await this.write<ProjectTask>({ type: 'cancelIdleTask', taskId, expectedRevision, reason });
    this.notify('task', 'status_changed', updated.id, { workspaceId: updated.workspaceId, taskId: updated.id, revision: updated.revision });
    return updated;
  }

  cancelQueuedExecutionRun(runId: string, reason = '已在会话队列中手动撤回') {
    void this.write({ type: 'cancelQueuedRun', runId, reason }).catch(() => {});
  }

  requestBackgroundStop(sessionId: string, _masterRunning: boolean, turnId?: string) {
    void this.write({ type: 'markSessionStopRequested', sessionId, reason: '用户请求停止', turnId }).catch(() => {});
  }

  async settleStoppedRuns(sessionId: string) {
    const active = this.repository.activeRunsForSession(sessionId);
    for (const run of active) {
      if (run.stopRequestedAt) {
        await this.write({ type: 'finishRun', runId: run.id, status: 'cancelled', reason: '已按请求停止' });
      }
    }
  }

  /** 消费会话事件终态信号，回写对应 ExecutionRun 与 ProjectTask 状态。 */
  observeEvent(type: string, _data: unknown, options?: { authoritative?: boolean; taskResult?: TaskResultSignal }) {
    if (!options?.authoritative || !options.taskResult) return;
    const result = options.taskResult;
    const turnId = result.key.startsWith('turn:') ? result.key.slice(5) : undefined;
    if (!turnId) return;
    const run = this.repository.runByTurnId(turnId);
    if (!run) return;
    const status: ExecutionRunStatus = result.outcome === 'completed' ? 'succeeded' : 'failed';
    void this.write({
      type: 'finishRun',
      runId: run.id,
      status,
      reason: status === 'succeeded' ? undefined : `${type}: ${result.outcome}`,
      eventMessage: status === 'succeeded' ? '执行完成，等待验收' : '执行未成功结束',
    }).then(() => {
      if (run.taskId) {
        this.notify('task', 'status_changed', run.taskId, { workspaceId: run.workspaceId, taskId: run.taskId });
      }
    }).catch(() => {});
  }

  /** 投递 pending outbox（包括守望命中通知与项目任务执行）。 */
  async deliverPending(): Promise<void> {
    if (this.delivering || this.signal.aborted) return;
    this.delivering = true;
    try {
      const items = this.repository.pendingOutbox(20);
      for (const item of items) {
        const claimed = await this.write<ExecutionOutboxItem | null>({ type: 'claimOutbox', id: item.id });
        if (!claimed) continue;
        if (claimed.kind === 'notification') {
          await this.deliverNotification(claimed);
        } else {
          await this.deliverExecution(claimed);
        }
      }
    } finally {
      this.delivering = false;
    }
  }

  private async deliverNotification(item: ExecutionOutboxItem): Promise<void> {
    const topicId = typeof item.payload.topicId === 'string' ? item.payload.topicId : '';
    const title = typeof item.payload.title === 'string' ? item.payload.title : '守望通知';
    const summary = typeof item.payload.summary === 'string' ? item.payload.summary : '';
    try {
      if (topicId) {
        const content = `**${title}**\n\n${summary}`;
        const eventId = `watch-notify-${item.id}`;
        await this.write({
          type: 'appendEvent',
          sessionId: topicId,
          role: 'assistant',
          eventType: 'assistant_message',
          payload: {
            content,
            watchId: item.payload.watchId ?? null,
            evidence: item.payload.evidence ?? null,
          },
          eventId,
        });
        this.publish(topicId, 'assistant_message', { content, eventId });
      }
      await this.write({
        type: 'finishOutbox',
        id: item.id,
        state: 'dispatched',
        receipt: { deliveredAt: new Date().toISOString(), topicId: topicId || null },
        run: { notifyState: 'notified' },
      });
    } catch (error) {
      await this.write({
        type: 'finishOutbox',
        id: item.id,
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
        run: { notifyState: 'failed' },
      });
    }
  }

  private async deliverExecution(item: ExecutionOutboxItem): Promise<void> {
    const sessionId = typeof item.payload.originTopicId === 'string' ? item.payload.originTopicId : '';
    if (!sessionId || this.isBusy(sessionId)) {
      await this.write({
        type: 'finishOutbox',
        id: item.id,
        state: 'ambiguous',
        error: sessionId ? '目标会话正忙，待下轮重试' : '缺少执行会话标识',
      });
      return;
    }
    const prompt = typeof item.payload.prompt === 'string' ? item.payload.prompt : '';
    if (!prompt) {
      await this.write({ type: 'finishOutbox', id: item.id, state: 'failed', error: '执行内容为空' });
      return;
    }
    try {
      const queue = this.queues.add(
        sessionId,
        { content: prompt },
        { executionRunId: item.runId },
      );
      const queueItemId = queue.items.find(q => q.kind === 'message' && q.executionRunId === item.runId)?.id ?? null;
      await this.write({
        type: 'finishOutbox',
        id: item.id,
        state: 'dispatched',
        receipt: { queueItemId },
        run: { status: 'queued', sessionId, queueItemId },
      });
    } catch (error) {
      await this.write({
        type: 'finishOutbox',
        id: item.id,
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
