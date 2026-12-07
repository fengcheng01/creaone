import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { relative } from 'node:path';
import { z } from 'zod';
import { hostHomeDirectory, resolveHostPath, within, workspacePath } from '../platform/paths.ts';
import { agentTaskModeSchema, NATIVE_HARNESS } from '../shared/contract.ts';
import type { AgentTaskRecord, CancelTaskResult, DiscardTaskResult, HarnessId, MergeTaskResult, Publish, Session } from '../shared/contract.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import { publicAgentTask } from '../storage/db.ts';
import type { Store, StoredAgentTask } from '../storage/db.ts';
import { detectGitRepo } from '../storage/git-checkpoints.ts';
import type { GitCheckpoints } from '../storage/git-checkpoints.ts';
import { GitWorktrees } from '../storage/git-worktrees.ts';
import { assessShellCommand } from '../tools/shell-tool.ts';
import { resolveHarnessExecutable } from './harnesses/registry.ts';
import type { HarnessRegistry } from './harnesses/registry.ts';
import type { HarnessAdapter, HarnessToolApproval, HarnessTurnCallbacks } from './harnesses/types.ts';
import type { PermissionGate } from './permission-gate.ts';

export interface OrchestratorContext {
  sessionId: string;
  turnId: string;
  masterHarness: HarnessId;
  depth: number;
  signal?: AbortSignal;
}

const idSchema = z.string().min(1).max(128);
export const dispatchTaskSchema = z.strictObject({
  workerHarness: idSchema, role: z.string().trim().min(1).max(200),
  taskPrompt: z.string().trim().min(1).max(64_000), mode: agentTaskModeSchema.default('read_only'),
  modelId: z.string().max(256).optional(), useWorktree: z.boolean().optional(),
});
export const waitTasksSchema = z.strictObject({
  taskIds: z.array(idSchema).min(1).max(100).optional(),
  timeoutMs: z.number().int().min(0).max(120_000).default(25_000),
});
export const taskIdSchema = z.strictObject({ taskId: idSchema });
type DispatchInput = z.input<typeof dispatchTaskSchema>;
type WaitInput = z.input<typeof waitTasksSchema>;

const workerLimit = 4;
const pending = (task: AgentTaskRecord) => task.status === 'queued' || task.status === 'running';
const now = () => new Date().toISOString();
const notFound = () => new ApiError(40401, '派单任务不存在');
const unavailable = () => new ApiError(40301, '仅当前活跃的 Master 轮次可调用编排工具');
const clearedWorktree = { worktreePath: null, worktreeBranch: null, baseTree: null };
type Work = {
  task: StoredAgentTask;
  adapter: HarnessAdapter;
  releaseAdapter?: () => void;
  session: Session;
  cwd: string;
  repo: string | null;
  executablePath?: string;
  controller: AbortController;
  done: PromiseWithResolvers<void>;
};

interface Options {
  store: Store;
  registry: HarnessRegistry;
  checkpoints: GitCheckpoints;
  gate: PermissionGate;
  publish: Publish;
  home: string;
  isMasterActive(context: OrchestratorContext): boolean;
  onTaskRunning?(task: AgentTaskRecord): void;
  withRepoLock<T>(sessionId: string, repo: string, callback: () => Promise<T>): Promise<T>;
}

export class OrchestratorEngine {
  private readonly options: Options;
  private readonly worktrees: GitWorktrees;
  private readonly active = new Map<string, Work>();
  private readonly stopping = new Set<string>();
  private readonly merging = new Set<string>();
  private readonly discarding = new Map<string, Promise<DiscardTaskResult>>();
  private closed = false;

  constructor(options: Options) {
    this.options = options;
    this.worktrees = new GitWorktrees(options.home);
  }

  private get store() { return this.options.store; }

  private assertMaster(ctx: OrchestratorContext) {
    if (this.closed || ctx.depth !== 0 || ctx.signal?.aborted || this.stopping.has(ctx.sessionId) || !this.options.isMasterActive(ctx)) {
      throw unavailable();
    }
  }

  async listAgents(ctx?: OrchestratorContext) {
    if (ctx) this.assertMaster(ctx);
    const agents = await this.options.registry.list();
    return agents.map(({ id, name, available, authenticated, defaultModel, capabilities }) =>
      ({ id, name, available, authenticated, defaultModel, capabilities }));
  }

  private ownedTask(sessionId: string, taskId: string) {
    this.store.session(sessionId);
    const task = this.store.agentTask(taskId);
    if (task?.sessionId !== sessionId) throw notFound();
    return task;
  }

  dispatchTask(ctx: OrchestratorContext, raw: DispatchInput) {
    this.assertMaster(ctx);
    const { workerHarness, role, taskPrompt, mode, modelId, useWorktree } = dispatchTaskSchema.parse(raw);
    const adapter = this.options.registry.get(workerHarness);
    const session = this.store.session(ctx.sessionId);
    const { rootPath } = this.store.workspace(session.workspaceId);
    const cwd = rootPath ?? hostHomeDirectory();
    const repo = mode === 'workspace_write' && useWorktree !== false && session.workspaceKind === 'coding'
      ? detectGitRepo(rootPath) : null;
    const config = this.store.harnessConfig(workerHarness);
    const executablePath = workerHarness !== NATIVE_HARNESS
      ? resolveHarnessExecutable(workerHarness, config) : undefined;
    if (workerHarness !== NATIVE_HARNESS && !executablePath) throw new ApiError(40001, '未找到 Worker 引擎程序，请检查引擎设置');
    const task = this.store.transaction(() => {
      const record = this.store.createAgentTask({
        id: randomUUID(), sessionId: session.id, parentTurnId: ctx.turnId, masterHarness: ctx.masterHarness,
        workerHarness, role, taskPrompt, mode, modelId: modelId ?? config?.defaultModel ?? '',
      });
      this.store.append(session.id, 'tool', 'task_dispatched', this.turnEvent(record));
      return record;
    });
    this.active.set(task.id, { task, session, cwd, repo, adapter, executablePath: executablePath ?? undefined,
      releaseAdapter: adapter.kind === 'acp' ? this.options.registry.retain(adapter) : undefined,
      controller: new AbortController(), done: Promise.withResolvers<void>() });
    this.options.publish('task_dispatched', this.turnEvent(task));
    queueMicrotask(() => this.schedule(session.id));
    return publicAgentTask(task);
  }

  private turnEvent(task: StoredAgentTask) {
    return { sessionId: task.sessionId, turnId: task.parentTurnId, task: publicAgentTask(task) };
  }

  private schedule(sessionId: string) {
    if (this.closed || this.stopping.has(sessionId)) return;
    const work = [...this.active.values()].filter(item => item.task.sessionId === sessionId);
    const slots = workerLimit - work.filter(item => item.task.status === 'running').length;
    for (const item of work.filter(item => item.task.status === 'queued').slice(0, slots)) {
      item.task = this.store.updateAgentTask(item.task.id, { status: 'running', startedAt: now() });
      void this.run(item).finally(() => this.finishWork(item)).catch(() => {});
    }
  }

  private finishWork(work: Work) {
    this.active.delete(work.task.id);
    work.releaseAdapter?.();
    work.done.resolve();
    this.schedule(work.task.sessionId);
  }

  private complete(work: Work, patch: Pick<StoredAgentTask, 'status' | 'summary' | 'errorMessage' | 'files'> &
    Partial<typeof clearedWorktree>) {
    work.task = this.store.transaction(() => {
      const record = this.store.updateAgentTask(work.task.id, { ...patch, finishedAt: now() });
      this.store.append(record.sessionId, 'tool', 'task_completed', this.turnEvent(record));
      return record;
    });
    const { sessionId, parentTurnId: turnId, id: taskId, workerHarness, role, worktreeBranch, files } = work.task;
    if (worktreeBranch && files.length && work.task.status === 'completed') {
      this.options.publish('worktree_ready', { sessionId, turnId, taskId, workerHarness, role, worktreeBranch, filesCount: files.length,
        additions: files.reduce((sum, file) => sum + file.additions, 0),
        deletions: files.reduce((sum, file) => sum + file.deletions, 0) });
    }
    this.options.publish('task_completed', this.turnEvent(work.task));
  }

  private async run(work: Work) {
    const { signal } = work.controller;
    const { id, sessionId, parentTurnId: turnId, workerHarness, role, mode, modelId } = work.task;
    let text = '', progress = '', lastProgress = 0;
    const report = (message: string, toolName?: string, immediate = false) => {
      if (signal.aborted || (!immediate && Date.now() - lastProgress < 300)) return;
      lastProgress = Date.now();
      this.options.publish('task_progress', { sessionId, turnId, taskId: id, workerHarness, role,
        status: 'running', message: message.slice(-500), ...(toolName && { toolName }) });
    };
    report('Worker 开始执行', undefined, true);
    try {
      const isolated = work.repo && await this.worktrees.createWorktree(work.repo, sessionId, id);
      if (isolated) work.task = this.store.updateAgentTask(id, isolated);
      signal.throwIfAborted();
      const cwd = isolated && work.repo
        ? workspacePath(isolated.worktreePath, relative(work.repo, work.cwd) || '.', true) : work.cwd;
      if (isolated) mkdirSync(cwd, { recursive: true });
      this.options.onTaskRunning?.(publicAgentTask(work.task));
      const callbacks: HarnessTurnCallbacks = {
        bind: () => {},
        approve: (tool, toolSignal) => this.approve(work, cwd, tool,
          toolSignal ? AbortSignal.any([signal, toolSignal]) : signal),
        emit: (type, data) => {
          if (type === 'text_delta' && 'delta' in data) {
            text = (text + data.delta).slice(-24_000);
            progress = (progress + data.delta).slice(-500);
            report(progress);
          } else if (type === 'tool_call' && 'toolName' in data && typeof data.toolName === 'string') {
            report('正在调用工具：' + data.toolName, data.toolName);
          }
        },
      };
      await work.adapter.run({
        sessionId, turnId, cwd, input: { content: work.task.taskPrompt }, signal, depth: 1,
        worker: { mode, worktreeRoot: isolated ? isolated.worktreePath : undefined, repoRoot: work.repo ?? undefined,
          hasWorkspace: Boolean(this.store.workspace(work.session.workspaceId).rootPath) },
        modelId: modelId || undefined, executablePath: work.executablePath,
        systemAppend: '你是独立 Worker，角色为「' + role + '」。仅执行本任务，完成后汇报结果。' +
          (mode === 'read_only' ? '全程只读。' : '在分配的工作目录内工作。'),
      }, callbacks);
      signal.throwIfAborted();
      const files = isolated ? await this.worktrees.diffWorktree(isolated.worktreePath, isolated.baseTree) : [];
      signal.throwIfAborted();
      if (isolated && !files.length) await this.remove(work.task, work.repo);
      signal.throwIfAborted();
      this.complete(work, { status: 'completed', summary: text.trim() || null, errorMessage: null, files,
        ...(!files.length && clearedWorktree) });
    } catch (error) {
      let cleanupError: unknown;
      try { await this.remove(work.task, work.repo); } catch (failure) { cleanupError = failure; }
      this.complete(work, { status: signal.aborted ? 'cancelled' : 'failed', summary: text.trim() || null,
        errorMessage: cleanupError ? apiError(cleanupError).message : signal.aborted ? null : apiError(error).message, files: [],
        ...(!cleanupError && clearedWorktree) });
    }
  }

  private approve(work: Work, cwd: string, tool: HarnessToolApproval, signal: AbortSignal) {
    signal.throwIfAborted();
    const { worktreePath, mode, sessionId, parentTurnId: turnId } = work.task;
    const worktreeRoot = worktreePath ?? undefined;
    const shell = tool.toolName === 'run_shell';
    if (shell && !tool.commandOrPath.trim()) return false;
    const pathOptions = { allowOutside: true, protectedHome: this.options.home, worktreeRoot, rejectLinks: true };
    const unsafeSegment = (path: string) => path.split(/[\\/]/u).includes('..');
    const paths = tool.writePaths ?? (shell ? [] : tool.commandOrPath.split('\n'));
    if (paths.some(unsafeSegment) || (tool.cwd && unsafeSegment(tool.cwd))) return false;
    let toolCwd: string;
    let resolved: string[];
    try {
      toolCwd = resolveHostPath(cwd, tool.cwd || '.', pathOptions).target;
      resolved = [...paths, tool.blockedPath].filter((path): path is string => Boolean(path))
        .map(path => resolveHostPath(toolCwd, path, { ...pathOptions, allowMissing: true }).target);
    } catch {
      return false;
    }
    const assessment = shell ? assessShellCommand(tool.commandOrPath, toolCwd, this.options.home, worktreeRoot) : undefined;
    if (assessment?.guardrail === 'hard_deny') return false;
    const outside = Boolean(tool.outsideWorkspace || assessment?.outsideWorkspace || !within(cwd, toolCwd) ||
      resolved.some(path => !within(cwd, path)));
    const riskLevel = assessment?.riskLevel ?? tool.riskLevel;
    const confirm = tool.guardrail === 'force_confirm' || assessment?.guardrail === 'force_confirm';
    if (mode === 'read_only' && (riskLevel !== 'L1' || tool.writePaths?.length || confirm)) return false;
    if (worktreeRoot && !outside && !confirm && riskLevel !== 'L3') return true;
    return this.options.gate.wait({ ...tool, sessionId, turnId, workspaceId: work.session.workspaceId,
      permissionMode: this.store.session(sessionId).permissionMode, riskLevel, outsideWorkspace: outside,
      ...(confirm || (worktreeRoot && (outside || riskLevel === 'L3')) ? {
        guardrail: 'force_confirm', guardrailReason: assessment?.guardrailReason ?? tool.guardrailReason, allowSession: false,
      } : {}) }, signal);
  }

  async waitTasks(ctx: OrchestratorContext, raw: WaitInput) {
    this.assertMaster(ctx);
    const { taskIds, timeoutMs } = waitTasksSchema.parse(raw);
    const tasks = taskIds?.map(id => this.ownedTask(ctx.sessionId, id))
      ?? this.store.agentTasks(ctx.sessionId).filter(task => task.parentTurnId === ctx.turnId);
    const unfinished = tasks.flatMap(task => {
      const work = this.active.get(task.id);
      return work ? [work.done.promise] : [];
    });
    if (unfinished.length && timeoutMs > 0) {
      const ready = Promise.withResolvers<void>();
      const abort = () => ready.reject(ctx.signal?.reason);
      const timer = setTimeout(ready.resolve, timeoutMs);
      ctx.signal?.addEventListener('abort', abort, { once: true });
      if (ctx.signal?.aborted) abort();
      try { await Promise.race([Promise.all(unfinished), ready.promise]); }
      finally {
        clearTimeout(timer);
        ctx.signal?.removeEventListener('abort', abort);
      }
    }
    return tasks.map(task => publicAgentTask(this.ownedTask(task.sessionId, task.id)));
  }

  getTaskOutput(ctx: OrchestratorContext, taskId: string) {
    this.assertMaster(ctx);
    return publicAgentTask(this.ownedTask(ctx.sessionId, taskId));
  }

  async cancelTask(ctx: OrchestratorContext, taskId: string) {
    this.assertMaster(ctx);
    return this.cancelSessionTask(ctx.sessionId, taskId);
  }

  async cancelSessionTask(sessionId: string, taskId: string): Promise<CancelTaskResult> {
    const task = this.ownedTask(sessionId, taskId);
    const work = this.active.get(taskId);
    if (work && pending(task)) await this.cancel(work);
    const current = this.ownedTask(sessionId, taskId);
    return { cancelled: current.status === 'cancelled', task: publicAgentTask(current) };
  }

  private cancel(work: Work) {
    work.controller.abort();
    if (work.task.status === 'queued') {
      this.complete(work, { status: 'cancelled', summary: null, errorMessage: null, files: [] });
      this.finishWork(work);
    }
    return work.done.promise;
  }

  async abortSessionTasks(sessionId: string, turnId?: string) {
    if (turnId) {
      await Promise.all([...this.active.values()].filter(({ task }) =>
        task.sessionId === sessionId && task.parentTurnId === turnId).map(work => this.cancel(work)));
      return;
    }
    this.stopping.add(sessionId);
    try {
      await Promise.all([...this.active.values()].filter(work => work.task.sessionId === sessionId).map(work => this.cancel(work)));
    } finally {
      this.stopping.delete(sessionId);
    }
  }

  hasActiveTasks(sessionId: string) {
    return [...this.active.values()].some(work => work.task.sessionId === sessionId);
  }

  usesHarness(id: HarnessId) {
    return [...this.active.values()].some(({ task }) => task.workerHarness === id || task.masterHarness === id);
  }

  private async remove(task: StoredAgentTask, repo: string | null) {
    if (task.worktreePath && task.worktreeBranch) {
      await this.worktrees.removeWorktree(repo, task.worktreePath, task.worktreeBranch);
    }
  }

  private scope(sessionId: string) {
    return this.store.workspace(this.store.session(sessionId).workspaceId).rootPath;
  }

  async mergeTask(sessionId: string, taskId: string, force = false): Promise<MergeTaskResult> {
    const task = this.ownedTask(sessionId, taskId);
    const { worktreePath, baseTree } = task;
    if (task.status !== 'completed' || !worktreePath || !baseTree || !task.files.length) throw new ApiError(40001, '该任务没有可采纳的工作树改动');
    const scope = this.scope(sessionId), repo = detectGitRepo(scope);
    if (!scope || !repo) throw new ApiError(40301, '主工作区仓库不可用，无法采纳');
    if (this.discarding.has(taskId) || this.merging.has(taskId)) throw new ApiError(40301, '该工作树正在处理');
    this.merging.add(taskId);
    return this.options.withRepoLock(sessionId, repo, async (): Promise<MergeTaskResult> => {
      if (this.ownedTask(sessionId, taskId).status !== 'completed') throw new ApiError(40001, '该任务已处理');
      const expectedFiles = task.files.map(file => file.filePath);
      const checkpoint = await this.options.checkpoints.captureBefore(sessionId, task.id, task.workerHarness, repo, scope, expectedFiles);
      let checkpointId: string | undefined;
      let updated: AgentTaskRecord | undefined;
      try {
        const mergedFiles = await this.worktrees.mergeWorktree(repo, worktreePath, baseTree, force, {
          scope, expectedFiles,
          finalize: async files => {
            const result = await this.options.checkpoints.captureAfter(checkpoint, scope, files);
            checkpointId = result?.id;
            updated = this.store.transaction(() => {
              const row = publicAgentTask(this.store.updateAgentTask(taskId, { status: 'merged', mergedAt: now() }));
              if (result) this.store.append(sessionId, 'tool', 'checkpoint_created', { sessionId, turnId: task.id, checkpoint: result });
              this.store.append(sessionId, 'system', 'task_merged', { sessionId, taskId, mergedFiles: files, checkpointId, task: row });
              return row;
            });
            if (result) this.options.publish('checkpoint_created', { sessionId, turnId: task.id, checkpoint: result });
          },
        });
        const payload = { sessionId, taskId, mergedFiles, ...(checkpointId && { checkpointId }), task: updated! };
        this.options.publish('task_merged', payload);
        return { merged: true, task: payload.task, mergedFiles, ...(checkpointId && { checkpointId }) };
      } catch (error) {
        await this.options.checkpoints.drop(checkpoint);
        throw error;
      }
    }).finally(() => this.merging.delete(taskId));
  }

  discardTask(sessionId: string, taskId: string): Promise<DiscardTaskResult> {
    const task = this.ownedTask(sessionId, taskId);
    const active = this.discarding.get(taskId);
    if (active) return active;
    if (task.status === 'discarded' && !task.worktreePath) return Promise.resolve({ discarded: true, task: publicAgentTask(task) });
    if (pending(task) || task.status === 'merged' || !task.worktreePath || this.merging.has(taskId)) {
      throw new ApiError(40001, '该任务当前不能丢弃');
    }
    const repo = detectGitRepo(this.scope(sessionId));
    const discard = async (): Promise<DiscardTaskResult> => {
      if (this.ownedTask(sessionId, taskId).status === 'merged') throw new ApiError(40001, '该任务已采纳');
      await this.remove(task, repo);
      const data = this.store.transaction(() => {
        const row = publicAgentTask(this.store.updateAgentTask(taskId, { status: 'discarded', ...clearedWorktree }));
        const payload = { sessionId, taskId, task: row };
        this.store.append(sessionId, 'system', 'task_discarded', payload);
        return payload;
      });
      this.options.publish('task_discarded', data);
      return { discarded: true, task: data.task };
    };
    const result = discard().finally(() => this.discarding.delete(taskId));
    this.discarding.set(taskId, result);
    return result;
  }

  async cleanupSession(sessionId: string) {
    await this.abortSessionTasks(sessionId);
    const repo = detectGitRepo(this.scope(sessionId));
    const tasks = this.store.agentTasks(sessionId);
    await Promise.allSettled(tasks.map(task => this.discarding.get(task.id)));
    const trees = tasks.flatMap(({ worktreePath, worktreeBranch }) => worktreePath && worktreeBranch
      ? [{ repoRoot: repo, worktreePath, worktreeBranch }] : []);
    await this.worktrees.cleanupSession(sessionId, trees, repo);
  }

  async recoverInterruptedTasks() {
    for (const task of this.store.interruptedAgentTasks()) {
      const repo = detectGitRepo(this.scope(task.sessionId));
      let cleanupError: string | undefined;
      try {
        if (task.worktreePath && task.worktreeBranch) await this.remove(task, repo);
        else await this.worktrees.removeTaskRemainder(repo, task.sessionId, task.id);
      } catch (error) { cleanupError = apiError(error).message; }
      this.store.transaction(() => {
        const record = this.store.updateAgentTask(task.id, { status: 'cancelled',
          errorMessage: cleanupError ?? '运行时退出，派单任务已中止', finishedAt: now(), files: [],
          ...(!cleanupError && clearedWorktree) });
        this.store.append(task.sessionId, 'tool', 'task_completed', this.turnEvent(record));
      });
    }
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.active.values()].map(work => this.cancel(work)));
    await Promise.allSettled(this.discarding.values());
  }
}
