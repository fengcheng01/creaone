import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, relative } from 'node:path';
import { z } from 'zod';
import { hostHomeDirectory, resolveHostPath, within, workspacePath } from '../platform/paths.ts';
import { agentTaskModeSchema, NATIVE_HARNESS, projectActionResultSchema, reasoningLevelSchema } from '../shared/contract.ts';
import type {
  AgentTaskDraft, AgentTaskRecord, AgentTaskUsageSummary, AutonomousTurnSnapshot, CancelTaskResult, CollaborationMode,
  DiscardTaskResult, DraftPreview, DraftSubmitInput, DraftSubmitResult, FileConflictConfirmation, HarnessId, MergeFileState, MergeTaskResult,
  OrchestratorAgentOption, ProjectActionId, Publish, ReasoningLevel, Session, ToolGroupId, WorkflowModelBinding,
  WorkflowTraceEntry, WorkflowValidationResult,
} from '../shared/contract.ts';
import {
  AutonomousSlots, canWriteWorker, findOutOfScopeFiles, normalizeFileScope, operationFingerprint, poolAllows, scopeOverlaps, treePathKey,
  SESSION_WORKER_LIMIT,
} from './autonomous-collaboration.ts';
import { classifyDraftFiles, detectSecret, draftPreviewDigest, maxSecretScanBytes } from './task-draft.ts';
import type { TreeEntry } from './task-draft.ts';
import { ApiError, apiError } from '../shared/errors.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import { classifyWorkflowToolOperation } from '../../common/workflow-review.ts';
import { publicAgentTask } from '../storage/db.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { Store, StoredAgentTask } from '../storage/db.ts';
import {
  captureTree, changedFiles, detectGitRepo, detectGitRepoStrictAsync, entries, git,
} from '../storage/git-checkpoints.ts';
import type { GitCheckpoints } from '../storage/git-checkpoints.ts';
import { WriteJournal } from '../storage/write-journal.ts';
import { GitWorktrees } from '../storage/git-worktrees.ts';
import {
  createTaskOutputWriter,
  readTaskOutput as readStoredTaskOutput,
  readTaskOutputMeta,
  readTaskOutputSlice as readStoredTaskOutputSlice,
  removeSessionTaskOutputs,
  type TaskOutputRef,
} from '../storage/task-output-store.ts';
import { assessShellCommand } from '../tools/shell-tool.ts';
import {
  hasPiExecutableCandidate, resolveHarnessExecutable, resolveHarnessExecutableAsync, resolveVerifiedPiExecutable,
} from './harnesses/registry.ts';
import type { HarnessRegistry } from './harnesses/registry.ts';
import { object, string } from './harnesses/types.ts';
import type { HarnessAdapter, HarnessToolApproval, HarnessTurnCallbacks, HarnessTurnRequest, HarnessUsage } from './harnesses/types.ts';
import type { IslandBridge } from './island-bridge.ts';
import { buildMemoryContext } from './memory-context.ts';
import { PausableTimeout } from './pausable-timeout.ts';
import { workerToolCallId } from './permission-gate.ts';
import type { PermissionGate } from './permission-gate.ts';
import { readSessionHistory } from './session-history.ts';
import { decideWorkerApproval, dynamicProbeGuidance } from './worker-approval.ts';
import type { TaskBrowserRoute } from './browser-route.ts';
import type { WorkerApprovalAuditEvent, WorkerValidationGrant } from './worker-approval.ts';
import { bindValidationGrantsToRoot, matchValidationGrant, validationGrantConfigDigest } from './validation-grant.ts';
import { isNpmProjectAction, npmProjectActionContext } from '../tools/project-actions.ts';
import { ModelRouteChangedError } from './shared-model-router.ts';
import type { SharedModelRouter, SharedModelLease } from './shared-model-router.ts';
import type { TaskBudgetContext, TaskBudgetLedger } from './task-budget.ts';
import { captureWorkspaceFingerprint } from './workflow-workspace-fingerprint.ts';

export interface OrchestratorContext {
  sessionId: string;
  turnId: string;
  masterHarness: HarnessId;
  depth: number;
  /** 仅启用当前会话的只读历史回查；编排工具与宿主工具均不得出现。 */
  sessionHistoryOnly?: boolean;
  signal?: AbortSignal;
  /** Master 轮次生命周期。MCP 单次请求的 signal 在响应结束后会中止，不能用来取消其派生的后台 Worker。 */
  parentSignal?: AbortSignal;
  captureWorkspaceDiff?: boolean;
  /** 本轮按需加载的工具组：只增加 CreaOne 提供的工具，每个工具仍走原有审批。 */
  toolGroups?: readonly ToolGroupId[];
  /** 普通聊天自主协同的轮次级冻结快照；固定编排与自由 DAG 的派单不带此字段。 */
  autonomousSnapshot?: AutonomousTurnSnapshot;
  /** 由快照派生并经引擎池解析后的实际模式；派生字段，便于入口守卫直接判断。 */
  collaborationMode?: CollaborationMode;
  /** 只读 Bot 的单调权限上限：任何子任务只能继承或进一步收紧。 */
  permissionCap?: 'read_only';
  /** 本轮的冻结工作目录（如隔离审查 worktree）。主 Agent 与全部 Worker 都以它为工作空间根，禁止回落到原工作区。 */
  workspaceRoot?: string | null;
  /** Bot 授权引擎池；空数组表示一个引擎都不允许，绝不能当作“无限制”。 */
  allowedHarnesses?: string[];
  /** 本轮关联的 Bot：Worker 继承其只读上限、身份职责与记忆归属。 */
  botId?: string;
  /** 本轮冻结的任务级浏览器路由，用于保持内置/外部 Agent 目标一致性。 */
  browserRoute?: TaskBrowserRoute;
  /** 主对话自身冻结的共享模型路由；自主协同派发同引擎 Worker 时自动沿用，避免误走原生渠道。 */
  masterModelBinding?: WorkflowModelBinding;
  /** 逻辑任务预算上下文，供 Worker 走共享模型 Relay 时累计到同一账本。 */
  budgetContext?: TaskBudgetContext;
}

const idSchema = z.string().min(1).max(128);
export const dispatchTaskSchema = z.strictObject({
  workerHarness: idSchema, role: z.string().trim().min(1).max(200),
  taskPrompt: z.string().trim().min(1), mode: agentTaskModeSchema.default('read_only'),
  modelId: z.string().max(256).optional(), useWorktree: z.boolean().optional(),
  reasoning: reasoningLevelSchema.optional(),
  /** 声明允许涉及的文件或目录范围；仅为意图约束而非沙箱，服务端会结合规范化真实 Diff 核查越界。 */
  fileScope: z.array(z.string().trim().min(1).max(260)).max(50).optional(),
  /** 声明前置依赖的 taskId；必须归属同一父轮次与工作区，且满足产物可见性要求。 */
  dependsOnTaskIds: z.array(idSchema).max(10).optional(),
});
export const waitTasksSchema = z.strictObject({
  taskIds: z.array(idSchema).min(1).max(100).optional(),
  timeoutMs: z.number().int().min(0).max(120_000).default(25_000),
});
export const taskIdSchema = z.strictObject({ taskId: idSchema });
type DispatchInput = z.input<typeof dispatchTaskSchema>;
type WaitInput = z.input<typeof waitTasksSchema>;

// 第五轮 P1-3：正式任务结果不再按 1,000,000 字符截断或判失败，超内联阈值自动分块落盘并支持校验回读。
const pending = (task: AgentTaskRecord) => task.status === 'queued' || task.status === 'running';
const now = () => new Date().toISOString();
const notFound = () => new ApiError(40401, '派单任务不存在');
const unavailable = () => new ApiError(40301, '仅当前活跃的 Master 轮次可调用编排工具');
const singleModeDenied = () => new ApiError(40301, '当前轮次为单 Agent 模式，禁止自动派单');
const clearedWorktree = {
  worktreePath: null,
  worktreeBranch: null,
  baseTree: null,
  worktreeRepoId: null,
  worktreeInstanceId: null,
};
type Work = {
  task: StoredAgentTask;
  adapter: HarnessAdapter;
  releaseAdapter?: () => void;
  session: Session;
  cwd: string;
  workspaceRoot: string | null;
  repo: string | null;
  /** 本轮所属 Bot（来自冻结的编排上下文），Worker 继承其身份与只读边界。 */
  botId?: string;
  captureWorkspaceDiff?: boolean;
  executablePath?: string;
  resolveExecutable?: (signal: AbortSignal) => Promise<string | null>;
  providerId?: string;
  modelBinding?: WorkflowModelBinding;
  /** 原生 Worker 冻结的共享模型绑定（不触发 Relay 租约，仅用于连接级覆盖与预算解析）。 */
  nativeModelBinding?: WorkflowModelBinding;
  controller: AbortController;
  detachParentAbort?: () => void;
  reasoning?: ReasoningLevel;
  validationGrants?: readonly WorkerValidationGrant[];
  validationCwd?: string;
  pendingValidationCalls: Map<string, {
    actionId: ProjectActionId; testedContentDigest?: string; contentScope?: WorkflowValidationResult['contentScope'];
  }>;
  validationResults: WorkflowValidationResult[];
  dynamicProbes: { seen: Set<string>; locked: boolean };
  done: PromiseWithResolvers<void>;
  persistenceError?: TaskPersistenceError;
  /** 普通聊天自主协同 Worker：占用本轮共享并发名额，并受冻结引擎策略与范围约束。 */
  autonomous?: { snapshot: AutonomousTurnSnapshot; slotHeld: boolean };
  /** 本次运行内累计的审批等待次数；终态落库时与 usage 一起持久化。 */
  approvalCount: number;
  budgetContext?: TaskBudgetContext;
  /** 可选：允许授权复用原可写实现 Worker 原生会话（仅同角色/同路由/同目录/同权限）。 */
  externalSessionId?: string;
  persistNativeSession?: boolean;
  onExternalSessionBound?: (externalSessionId: string) => void;
  /** 当外部原生会话续接失败新建 Worker 线程时补齐的完整任务背景（需求、角色要求、附件）。 */
  resumeFallbackPrefix?: string;
  /** 原生会话续接失败回退新线程时通知上游清理旧绑定与重建全量投递计划。 */
  onResumeFallback?: () => void;
  /** 第六轮 P1-3：按真实系统提示与工具开销重算上游背景的回调。 */
  recomposePrompt?: (maxPromptTokens: number) => { prompt: string; overflowed: boolean; reason?: string };
};

class TaskPersistenceError extends Error {
  constructor(cause: unknown) {
    super('Worker 终态写入存储失败：' + apiError(cause).message);
    this.name = 'TaskPersistenceError';
  }
}

interface Options {
  usage?: import('./task-usage.ts').TaskUsageTracker;
  store: Store;
  /** 可选专用 SQLite 写入 Worker：任务终态与事件落库异步串行执行。 */
  writer?: DatabaseWriter;
  registry: HarnessRegistry;
  checkpoints: GitCheckpoints;
  gate: PermissionGate;
  island?: IslandBridge;
  publish: Publish;
  home: string;
  workerTimeoutMs?: number;
  workerIdleTimeoutMs?: number;
  workerAbortGraceMs?: number;
  /** 后台 Worker 的审批等待上限，0 表示挂起到用户处理或运行被中止。 */
  workerApprovalTimeoutMs?: number;
  sharedModels?: SharedModelRouter;
  budgetLedger?: TaskBudgetLedger;
  isMasterActive(context: OrchestratorContext): boolean;
  onTaskRunning?(task: AgentTaskRecord): void;
  onTaskTrace?(task: AgentTaskRecord, trace: WorkflowTraceEntry, output?: string): void;
  /** 仅记录真实执行返回的项目验证结果，供编排交付门禁使用。 */
  onTaskValidationResult?(task: AgentTaskRecord, result: WorkflowValidationResult): void;
  /** 试改送审后把新候选登记到所属编排阶段；旧候选上的验证与审测随之失效。 */
  onDraftSubmitted?(task: AgentTaskRecord, draft: AgentTaskDraft): void;
  /** 所属编排运行仍在执行等不允许送审的情况；没有返回值时没有额外限制。 */
  draftBlockers?(task: AgentTaskRecord): string[];
  /** 用户在改动区采纳了任务工作树后，把合并事实登记到所属编排阶段；失败不改变已完成的合并。 */
  onTaskMerged?(task: AgentTaskRecord, mergedFiles: string[]): void | Promise<void>;
  /** 最后一个后台 Worker 退出后通知会话空闲；只应在没有 queued/running Worker 时调用。 */
  onSettled?(sessionId: string): void;
  withRepoLock<T>(sessionId: string, repo: string, callback: () => Promise<T>): Promise<T>;
  /** 获取直接写入工作区的互斥权；隔离工作树无需调用。 */
  acquireWorkspaceLock?(sessionId: string, rootPath: string, taskId: string, signal: AbortSignal): Promise<() => void>;
  /** 写入阶段定位 Git 根目录；默认使用严格异步探测，测试可注入以验证失败不会被降级为无改动。 */
  detectWorkingTreeRepo?(root: string | null, signal?: AbortSignal): Promise<string | null>;
}

type RunningTrace = { entry: WorkflowTraceEntry; tick: number };
type TraceStatus = Exclude<WorkflowTraceEntry['status'], 'running'>;
type EmitTaskTrace = (trace: WorkflowTraceEntry, output?: string) => void;

export function summarizeToolAction(toolName: string, args: unknown, includeArguments = true): string {
  const name = toolName.replace(/([a-z])([A-Z])/gu, '$1_$2').toLowerCase();
  const input = object(args);
  const raw = object(input.rawInput ?? input.input ?? input.arguments);
  const field = (...keys: string[]) => keys.map(key => string(input[key]) || string(raw[key])).find(Boolean) ?? '';
  const summarize = (label: string, value = '') =>
    (label + (value ? ' ' + redactSensitiveText(value).replace(/[\s\p{Cc}]+/gu, ' ').trim() : '')).slice(0, 100);
  const file = () => {
    const path = field('file_path', 'filePath', 'filepath', 'path', 'notebook_path', 'relativePath', 'Path', 'TargetFile', 'AbsolutePath') ||
      (Array.isArray(input.changes) ? string(object(input.changes[0]).path) : '') ||
      /^\*\*\* (?:Add|Update|Delete) File: ([^\r\n]+)/mu.exec(field('patch', 'patchText', 'input'))?.[1] || '';
    if (/[\r\n\0]/u.test(path)) return '';
    if (/(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.creaone|\.ssh|\.aws|\.kube|\.gnupg)(?:[\\/]|$)/iu.test(path)) return '[已隐藏]';
    return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? '';
  };
  if (/^(?:read|read_file|view_file)$/u.test(name)) return summarize('读取', file() || '文件');
  if (/^(?:write|write_file|edit|edit_file|multi_edit|notebook_edit|patch_file|apply_patch|delete_file|move_file)$/u.test(name)) {
    return summarize('修改', file() || '文件');
  }
  if (/^(?:bash|power_shell|powershell|shell|run_shell|run_command|command_execution)$/u.test(name)) {
    const command = field('command', 'cmd', 'CommandLine', 'commandLine');
    const executable = /^(?:node|npm|pnpm|yarn|git|python3?|pytest|rg|tsc|ruff|mypy|pwsh|powershell|cmd|tsx|ts-node)(?=\s|$)/iu.exec(command.trim())?.[0];
    const hasInlineContent = /[\r\n]|\s(?:-[eprc]\b|--(?:eval|print|require|import|password|token)\b)|^(?:echo|printf|write-output)\b/iu.test(command);
    return summarize('运行', (includeArguments && !hasInlineContent ? command : executable) || '终端命令');
  }
  if (/^(?:search_files|search_text|grep|glob|ripgrep|web_search)$/u.test(name)) {
    return summarize('搜索', (includeArguments ? field('query', 'pattern', 'searchTerm', 'searchQuery', 'Query', 'Pattern') : '') || '内容');
  }
  if (/^(?:list_dir|list_directory|ls)$/u.test(name)) return summarize('列出', file() || '目录');
  return '调用工具';
}

function toolResultSummary(detail: string | undefined, ok: boolean, summary?: string) {
  const text = summary?.trim();
  if (text && !/^(?:(?:工具(?:执行|调用)|操作)?(?:完成|成功|失败|未完成|执行失败|已中止)|命令执行失败或超时)[。！!]?$/u.test(text)) {
    return redactSensitiveText(text).slice(0, 300);
  }
  return detail ? detail + (ok ? ' · 完成' : ' · 失败') : (ok ? '工具执行完成' : '工具执行失败');
}

function recordTaskTrace(emit: EmitTaskTrace) {
  const begin = (lane: WorkflowTraceEntry['lane'], title: string, elapsed = 0, id: string = randomUUID()): RunningTrace => ({
    entry: { id, lane, title, status: 'running', startedAt: new Date(Date.now() - elapsed).toISOString(), durationMs: 0 },
    tick: performance.now() - elapsed,
  });
  const publish = ({ entry, tick }: RunningTrace, status: WorkflowTraceEntry['status'], payload?: string, output?: string,
    durationMs = Math.round(performance.now() - tick)) => {
    const errorSummary = status === 'error' && payload ? payload.slice(0, 300) : entry.errorSummary;
    emit({ ...entry, status, payload, durationMs,
      ...(errorSummary ? { errorSummary } : {}),
      ...(status !== 'running' && { finishedAt: now() }) }, output);
  };
  const input = begin('input', '准备任务输入与工作目录');
  publish(input, 'running');
  let inputFinished = false;
  let model: RunningTrace | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastModelUpdate = -Infinity;
  let output = '';
  const tools = new Map<string, RunningTrace>();
  const toolTitle = (name: string) => /^[\p{L}\p{N}_.:-]{1,100}$/u.test(name) ? name : '工具调用';
  const finishInput = (status: TraceStatus, payload: string) => {
    if (inputFinished) return;
    inputFinished = true;
    publish(input, status, payload);
  };
  const flushModel = () => {
    timer = undefined;
    lastModelUpdate = performance.now();
    if (model) publish(model, 'running', output.slice(-1000), output);
  };
  return {
    finishInput,
    text(text: string) {
      if (!text) return;
      output = text.slice(-16_000);
      model ??= begin('model', '模型流式输出');
      if (timer) return;
      const wait = 500 - (performance.now() - lastModelUpdate);
      if (wait <= 0) flushModel();
      else timer = setTimeout(flushModel, wait);
    },
    toolCall(callId: string, toolName: string, detail?: string, operationKind?: WorkflowTraceEntry['operationKind']) {
      const title = toolTitle(toolName);
      const trace = tools.get(callId) ?? begin('tool', title, 0, callId);
      trace.entry.title = title;
      trace.entry.payload = detail;
      if (operationKind) trace.entry.operationKind = operationKind;
      tools.set(callId, trace);
      publish(trace, 'running', detail);
    },
    toolResult(callId: string, toolName: string, ok: boolean, durationMs: number, summary?: string) {
      const elapsed = Number.isFinite(durationMs) && durationMs > 0 ? Math.round(Math.min(durationMs, Date.now())) : undefined;
      const trace = tools.get(callId) ?? begin('tool', toolTitle(toolName), elapsed, callId);
      tools.delete(callId);
      publish(trace, ok ? 'ok' : 'error', toolResultSummary(trace.entry.payload, ok, summary), undefined, elapsed);
    },
    finish(status: TraceStatus) {
      clearTimeout(timer);
      finishInput('error', '工作目录准备中断');
      if (model) publish(model, status, output.slice(-1000), output);
      for (const trace of tools.values()) {
        publish(trace, 'error', trace.entry.payload ? trace.entry.payload + ' · 未返回结果' : '工具未返回结果');
      }
    },
  };
}

export class OrchestratorEngine {
  private readonly options: Options;
  private readonly worktrees: GitWorktrees;
  private readonly active = new Map<string, Work>();
  private readonly stopping = new Set<string>();
  private readonly merging = new Set<string>();
  private readonly discarding = new Map<string, Promise<DiscardTaskResult>>();
  /** 适配器超过停止宽限期仍未退出时，保留工作树直到适配器给出退出确认。 */
  private readonly awaitingWorkerExit = new Map<string, Promise<void>>();
  /**
   * 普通聊天自主协同在本轮共用的并发名额：Worker 与内置 spawn_subagent 共同受限。
   * 内置子代理归还名额后必须回到 schedule()，否则等待名额的 Worker 会一直停在排队中。
   */
  private readonly autonomousSlots = new AutonomousSlots(SESSION_WORKER_LIMIT,
    sessionId => this.schedule(sessionId));
  /** 同一轮次内用户明确拒绝过的操作指纹；等价的重试不再弹审批，直接拒绝。 */
  private readonly deniedOperations = new Map<string, Set<string>>();
  private checkpointCleaner?: (
    sessionId: string,
    repoRoot: string,
    options?: { expectedRepoId?: string | null; requireRepoIdentity?: boolean },
  ) => Promise<'cleaned' | 'unverifiable' | void>;
  private closed = false;

  constructor(options: Options) {
    this.options = options;
    this.worktrees = new GitWorktrees(options.home);
  }

  /** R01/S01/S02：注入单仓库检查点引用清理器，供持久化清理队列与重启续做调用。 */
  setCheckpointCleaner(
    cleaner: (
      sessionId: string,
      repoRoot: string,
      options?: { expectedRepoId?: string | null; requireRepoIdentity?: boolean },
    ) => Promise<'cleaned' | 'unverifiable' | void>,
  ): void {
    this.checkpointCleaner = cleaner;
  }

  private get store() { return this.options.store; }

  private assertMaster(ctx: OrchestratorContext) {
    if (this.closed || ctx.depth !== 0 || ctx.signal?.aborted || this.stopping.has(ctx.sessionId) || !this.options.isMasterActive(ctx)) {
      throw unavailable();
    }
  }

  async listAgents(ctx?: OrchestratorContext): Promise<OrchestratorAgentOption[]> {
    if (ctx) this.assertMaster(ctx);
    const agents = await this.options.registry.list();
    const base = agents.map(({ id, name, available, authenticated, defaultModel, capabilities }) =>
      ({ id, name, available, authenticated, defaultModel, capabilities }));
    // 固定编排与自由 DAG 的派单不带冻结快照，沿用完整列表。
    const snapshot = ctx?.autonomousSnapshot;
    if (!snapshot) return base;
    return base.map(agent => ({
      ...agent,
      // 单 Agent 模式（含引擎池为空时的降级）下任何引擎都不对自主协同开放。
      enabledForAutonomous: ctx!.collaborationMode !== 'single' && poolAllows(snapshot, agent.id) && agent.available && agent.authenticated,
      canWriteWorker: canWriteWorker(agent.capabilities),
    }));
  }

  private ownedTask(sessionId: string, taskId: string) {
    this.store.session(sessionId);
    const task = this.store.agentTask(taskId);
    if (task?.sessionId !== sessionId) throw notFound();
    return task;
  }

  /** 登记本轮被用户明确拒绝的操作；主 Agent 自身被拒的工具调用与 Worker 的审批都经这里记录。 */
  noteDeniedOperation(sessionId: string, turnId: string, fingerprint: string | undefined) {
    if (!fingerprint) return;
    let denied = this.deniedOperations.get(sessionId);
    if (!denied) this.deniedOperations.set(sessionId, denied = new Set());
    // 拒绝事实只在同一轮次内生效：新一轮首次登记时清掉上一轮的指纹。
    const prefix = turnId + ':';
    if (denied.size && ![...denied].some(key => key.startsWith(prefix))) denied.clear();
    denied.add(prefix + fingerprint);
  }

  wasDeniedInTurn(sessionId: string, turnId: string, fingerprint: string | undefined) {
    return Boolean(fingerprint && this.deniedOperations.get(sessionId)?.has(turnId + ':' + fingerprint));
  }

  private forgetDenials(sessionId: string) {
    this.deniedOperations.delete(sessionId);
    this.autonomousSlots.forget(sessionId);
  }

  /** R01：删除事务提交后清理会话级内存否定/名额记录。 */
  forgetSessionState(sessionId: string): void {
    this.forgetDenials(sessionId);
  }

  /** 本轮是否仍有排队或运行的 Worker；供主 Agent 终态收口与轮次终态载荷使用。 */
  unfinishedTaskCount(sessionId: string, turnId?: string) {
    return [...this.active.values()].filter(work => work.task.sessionId === sessionId && pending(work.task)
      && (!turnId || work.task.parentTurnId === turnId)).length;
  }

  /** 内置 spawn_subagent 与自主协同 Worker 共用本轮并发名额；固定编排轮次不占用，直接放行。 */
  acquireAutonomousSlot(ctx: OrchestratorContext, signal: AbortSignal): Promise<() => void> | undefined {
    const snapshot = ctx.autonomousSnapshot;
    if (!snapshot || ctx.collaborationMode === 'single') return undefined;
    return this.autonomousSlots.acquire(ctx.sessionId, ctx.turnId, this.autonomousSlots.limit(snapshot), signal);
  }

  dispatchTask(ctx: OrchestratorContext, raw: DispatchInput, authorization?: {
    validationGrants?: readonly WorkerValidationGrant[];
    /** 仅由服务器侧冻结的编排计划传入，不能从派单工具参数设置。 */
    modelConnectionId?: string;
    modelBinding?: WorkflowModelBinding;
    externalSessionId?: string;
    persistNativeSession?: boolean;
    onExternalSessionBound?: (externalSessionId: string) => void;
    resumeFallbackPrefix?: string;
    onResumeFallback?: () => void;
    recomposePrompt?: (maxPromptTokens: number) => { prompt: string; overflowed: boolean; reason?: string };
  }) {
    this.assertMaster(ctx);
    if (ctx.collaborationMode === 'single') throw singleModeDenied();
    const parsedDispatch = dispatchTaskSchema.parse(raw);
    let {
      workerHarness, role, taskPrompt, mode, modelId: requestedModelId, useWorktree, reasoning, fileScope, dependsOnTaskIds,
    } = parsedDispatch;
    if (ctx.permissionCap === 'read_only' && mode !== 'read_only') mode = 'read_only';
    // 普通聊天的自主协同派单：受冻结引擎策略、范围与依赖守卫约束；固定编排与自由 DAG 的派单沿用原语义。
    const snapshot = ctx.autonomousSnapshot;
    const autonomous = snapshot && !authorization ? snapshot : undefined;
    let modelId = requestedModelId;
    const adapter = this.options.registry.get(workerHarness);
    if (ctx.permissionCap === 'read_only') {
      if (adapter.capabilities?.enforcedReadOnly !== true || adapter.capabilities?.writesBypassApproval === true) {
        throw new ApiError(40301, `引擎「${workerHarness}」尚未通过五维只读保护验证，只读 Bot 禁止向其派单`);
      }
    }
    if (ctx.allowedHarnesses !== undefined && !ctx.allowedHarnesses.includes(workerHarness)) {
      throw new ApiError(40301, ctx.allowedHarnesses.length
        ? `引擎「${workerHarness}」不在当前 Bot 的授权协同池内`
        : '当前 Bot 未授权任何引擎，禁止派单');
    }
    if (mode === 'workspace_write' && adapter.capabilities?.writesBypassApproval === true) {
      throw new ApiError(40301, '该引擎的写入工具不经过 CreaOne 审批，不能承担写入型 Worker；请改用受限启动参数，或以只读模式派单');
    }
    // 受限预设不是沙箱的引擎（目前是 OMP）在任何启动参数下都不承担写入型 Worker，只读派单不受影响。
    if (mode === 'workspace_write' && adapter.capabilities?.supportsWriteWorker === false) {
      throw new ApiError(40301, '该引擎暂不承担写入型 Worker：受限预设只约束引擎自带的写入工具，不是沙箱。'
        + '请以只读模式派单，或改用其它引擎');
    }
    if (autonomous && !poolAllows(autonomous, workerHarness)) {
      throw new ApiError(40301, autonomous.enabledHarnesses.length
        ? `引擎「${workerHarness}」不在本轮可用的引擎池内，请改用：${autonomous.enabledHarnesses.join('、')}`
        : '本轮没有选择任何可用引擎，自主协同已降级为单 Agent 模式，禁止自动派单');
    }
    const session = this.store.session(ctx.sessionId);
    // 冻结版本必须贯穿主 Agent 与所有 Worker：优先使用本轮冻结的工作目录（隔离 worktree），
    // 只有未提供冻结目录时才回落到工作空间根；绝不因后续分支变化改读原工作区。
    const rootPath = ctx.workspaceRoot ?? this.store.workspace(session.workspaceId).rootPath;
    const cwd = rootPath ?? hostHomeDirectory();
    const preferWorktree = !autonomous || autonomous.preferWorktreeForWrites;
    const repo = mode === 'workspace_write' && useWorktree !== false && preferWorktree && session.workspaceKind === 'coding'
      ? detectGitRepo(rootPath) : null;
    const config = this.store.harnessConfig(workerHarness);
    const sharedConfig = config as { sharedConnectionId?: string; sharedModelId?: string } | undefined;
    let frozenBinding = workerHarness === NATIVE_HARNESS ? undefined : authorization?.modelBinding;
    const nativeModelBinding = workerHarness === NATIVE_HARNESS ? authorization?.modelBinding : undefined;
    let providerId: string | undefined;
    if (workerHarness !== NATIVE_HARNESS && frozenBinding) {
      if (frozenBinding.source === 'creaone') {
        if (!this.options.sharedModels) throw new ApiError(50001, '共享模型路由尚未初始化');
        const problem = this.options.sharedModels.validateBinding(workerHarness, frozenBinding);
        if (problem) throw new ModelRouteChangedError(problem);
        providerId = frozenBinding.connectionId;
      }
      modelId = frozenBinding.modelId || modelId;
    } else if (
      workerHarness !== NATIVE_HARNESS &&
      !authorization?.modelConnectionId &&
      workerHarness === ctx.masterHarness &&
      ctx.masterModelBinding?.source === 'creaone' &&
      ctx.masterModelBinding.connectionId &&
      (!requestedModelId ||
        requestedModelId === ctx.masterModelBinding.modelId ||
        Boolean(this.options.sharedModels?.canUse(workerHarness, ctx.masterModelBinding.connectionId, requestedModelId)))
    ) {
      // 自主协同派发同引擎 Worker 时，若主对话本身使用 CreaOne 共享连接，则继承并核验冻结绑定。
      if (!this.options.sharedModels) throw new ApiError(50001, '共享模型路由尚未初始化');
      const inheritedBinding: WorkflowModelBinding = {
        ...ctx.masterModelBinding,
        modelId: requestedModelId || ctx.masterModelBinding.modelId,
      };
      const problem = this.options.sharedModels.validateBinding(workerHarness, inheritedBinding);
      if (problem) throw new ModelRouteChangedError(problem);
      frozenBinding = inheritedBinding;
      providerId = inheritedBinding.connectionId;
      modelId = inheritedBinding.modelId;
    } else {
      providerId = workerHarness === NATIVE_HARNESS ? undefined
        : authorization?.modelConnectionId ?? sharedConfig?.sharedConnectionId;
      if (providerId && !modelId && sharedConfig?.sharedConnectionId === providerId) modelId = sharedConfig.sharedModelId;
      if (workerHarness !== NATIVE_HARNESS && providerId && this.options.sharedModels) {
        const resolved = this.options.sharedModels.resolveModelBinding(workerHarness, {
          modelSource: 'creaone',
          sharedConnectionId: providerId,
          modelId: modelId || '',
        });
        if (!resolved.binding) {
          throw new ApiError(40001, resolved.reason ?? '无法解析 Worker 的 CreaOne 模型连接');
        }
        frozenBinding = resolved.binding;
        modelId = resolved.binding.modelId;
      }
    }
    // 范围规范化、并发写重叠与依赖守卫只针对自主协同派单。
    const normalizedScope = autonomous
      ? this.guardAutonomousDispatch(ctx, { mode, role, fileScope, dependsOnTaskIds }, { rootPath, repo }) : undefined;
    const execOptions = { excludedRoots: rootPath ? [rootPath] : [] };
    let executablePath: string | null | undefined;
    let resolveExecutable: Work['resolveExecutable'];
    if (workerHarness !== NATIVE_HARNESS) {
      executablePath = typeof this.options.registry.resolveExecutable === 'function'
        ? this.options.registry.resolveExecutable(workerHarness, config, execOptions)
        : workerHarness === 'pi' ? null : resolveHarnessExecutable(workerHarness, config, execOptions);
      if (!executablePath) {
        if (workerHarness === 'pi') {
          if (!hasPiExecutableCandidate(config, execOptions)) {
            throw new ApiError(40001, '未找到 Worker 引擎程序，请检查引擎设置');
          }
        } else if (!resolveHarnessExecutable(workerHarness, config, execOptions)) {
          throw new ApiError(40001, '未找到 Worker 引擎程序，请检查引擎设置');
        }
        resolveExecutable = async signal => {
          signal.throwIfAborted();
          const verified = typeof this.options.registry.resolveExecutableAsync === 'function'
            ? await this.options.registry.resolveExecutableAsync(workerHarness, config, execOptions, signal)
            : workerHarness === 'pi'
              ? await resolveVerifiedPiExecutable(config, execOptions, signal)
              : await resolveHarnessExecutableAsync(workerHarness, config, execOptions);
          signal.throwIfAborted();
          return verified;
        };
      }
    }
    const effectiveModelSource: 'native' | 'creaone' =
      workerHarness === NATIVE_HARNESS ? 'native' : (frozenBinding?.source ?? (providerId ? 'creaone' : 'native'));
    const task = this.store.transaction(() => {
      const record = this.store.createAgentTask({
        id: randomUUID(), sessionId: session.id, parentTurnId: ctx.turnId, masterHarness: ctx.masterHarness,
        workerHarness, role, taskPrompt, mode, modelId: modelId ?? config?.defaultModel ?? '',
        modelSource: effectiveModelSource,
        ...(effectiveModelSource === 'creaone' && providerId ? { sharedConnectionId: providerId } : {}),
        ...(frozenBinding?.providerName ? { providerName: frozenBinding.providerName } : {}),
        ...(frozenBinding?.connectionName ? { connectionName: frozenBinding.connectionName } : {}),
        ...(normalizedScope && { fileScope: normalizedScope }),
      });
      this.store.append(session.id, 'tool', 'task_dispatched', this.turnEvent(record));
      return record;
    });
    const controller = new AbortController();
    const work: Work = { task, session, cwd, workspaceRoot: rootPath, repo, adapter, botId: ctx.botId,
      executablePath: executablePath ?? undefined,
      resolveExecutable,
      providerId, modelBinding: frozenBinding, nativeModelBinding,
      captureWorkspaceDiff: ctx.captureWorkspaceDiff, reasoning,
      validationGrants: authorization?.validationGrants ? [...authorization.validationGrants] : undefined,
      releaseAdapter: adapter.kind === 'acp' ? this.options.registry.retain(adapter) : undefined,
      controller, pendingValidationCalls: new Map(), validationResults: [],
      dynamicProbes: { seen: new Set(), locked: false },
      done: Promise.withResolvers<void>(), approvalCount: 0,
      ...(ctx.budgetContext ? { budgetContext: ctx.budgetContext } : {}),
      ...(authorization?.externalSessionId ? { externalSessionId: authorization.externalSessionId } : {}),
      ...(authorization?.persistNativeSession ? { persistNativeSession: true } : {}),
      ...(authorization?.onExternalSessionBound ? { onExternalSessionBound: authorization.onExternalSessionBound } : {}),
      ...(authorization?.resumeFallbackPrefix ? { resumeFallbackPrefix: authorization.resumeFallbackPrefix } : {}),
      ...(authorization?.onResumeFallback ? { onResumeFallback: authorization.onResumeFallback } : {}),
      ...(authorization?.recomposePrompt ? { recomposePrompt: authorization.recomposePrompt } : {}),
      ...(autonomous && { autonomous: { snapshot: autonomous, slotHeld: false } }),
    };
    // 父级执行尝试的取消信号就是全部 Worker 的停止信号。断开时等待 Worker 自己的
    // 宽限退出流程收尾，避免上层已经返回“已取消”，后台模型或可写工具还在继续。
    const stopWithParent = () => { void this.cancel(work); };
    const parentSignal = ctx.parentSignal ?? (ctx.depth === 0 ? ctx.signal : undefined);
    // 先插入 active 再处理中止，避免 parentSignal 已中止时 cancel 先删后插留下永久僵尸任务。
    this.active.set(task.id, work);
    if (parentSignal) {
      if (parentSignal.aborted) {
        stopWithParent();
        this.options.publish('task_dispatched', this.turnEvent(task));
        return publicAgentTask(task);
      }
      parentSignal.addEventListener('abort', stopWithParent, { once: true });
      work.detachParentAbort = () => parentSignal.removeEventListener('abort', stopWithParent);
    }
    this.options.publish('task_dispatched', this.turnEvent(task));
    queueMicrotask(() => this.schedule(session.id));
    return publicAgentTask(task);
  }

  /** 清理已删除会话在磁盘上落盘的任务正式输出文件；失败时记录中文告警以便下次启动孤儿清扫补清。 */
  cleanupSessionTaskOutputs(sessionId: string): void {
    const result = removeSessionTaskOutputs(this.options.home, sessionId);
    if (!result.removed) {
      console.warn(`[creaone] 清理会话 ${sessionId} 的 task-outputs 失败（将在下次启动补清）：${result.error ?? '未知错误'}`);
    }
  }

  /** 附加持久化的或磁盘已落盘的正式输出元信息（兼容第五轮未落库的历史记录）。 */
  private withOutputRef(task: StoredAgentTask): AgentTaskRecord {
    const record = publicAgentTask(task);
    if (record.outputRef) return record;
    const ref = readTaskOutputMeta(this.options.home, task.sessionId, task.id);
    return ref ? { ...record, outputRef: ref } : record;
  }

  /** 读取任务完整正式输出（持久引用存在时严格校验 SHA-256，损坏/缺失绝不回退预览）。 */
  readTaskOutput(sessionId: string, taskId: string): string {
    const task = this.ownedTask(sessionId, taskId);
    return readStoredTaskOutput(this.options.home, sessionId, taskId, task.summary, task.outputRef);
  }

  /** 按 UTF-16 码元偏移读取任务正式输出分片（内联与落盘统一语义，落盘按块索引按需读取）。 */
  readTaskOutputSlice(sessionId: string, taskId: string, offset: number, length: number): string {
    const task = this.ownedTask(sessionId, taskId);
    return readStoredTaskOutputSlice(this.options.home, sessionId, taskId, offset, length, task.summary, task.outputRef);
  }

  /** 获取任务已落盘正式输出引用（若未落盘则返回 undefined）。 */
  getTaskOutputRef(sessionId: string, taskId: string): TaskOutputRef | undefined {
    const task = this.ownedTask(sessionId, taskId);
    return task.outputRef ?? readTaskOutputMeta(this.options.home, sessionId, taskId);
  }

  private turnEvent(task: StoredAgentTask) {
    return { sessionId: task.sessionId, turnId: task.parentTurnId, task: this.withOutputRef(task) };
  }

  /**
   * 自主协同派单的守卫：拒绝防绕过、范围规范化、并发写重叠、非 Git 单写、依赖归属与产物可见性。
   * 返回规范化后的 fileScope（未声明时为 undefined）。
   */
  private guardAutonomousDispatch(
    ctx: OrchestratorContext, input: { mode: AgentTaskRecord['mode']; role: string; fileScope?: string[]; dependsOnTaskIds?: string[] },
    roots: { rootPath: string | null; repo: string | null },
  ): string[] | undefined {
    const { sessionId, turnId } = ctx;
    const label = (task: AgentTaskRecord) => `「${task.role}」`;
    // 用户明确拒绝过的角色不得在同轮次改派重试。
    if (this.store.agentTasks(sessionId).some(task => task.parentTurnId === turnId && task.denialReason === 'user_denied'
      && task.role === input.role)) {
      throw new ApiError(40301, `用户已拒绝「${input.role}」的操作，本轮不得改派子 Agent 或自行执行等价操作`);
    }
    let scope: string[] | undefined;
    if (input.fileScope?.length) {
      if (!roots.rootPath) throw new ApiError(40001, '个人空间没有工作区根目录，无法声明 fileScope');
      scope = normalizeFileScope(input.fileScope, {
        workspaceRoot: roots.rootPath, repoRoot: roots.repo ?? detectGitRepo(roots.rootPath) ?? roots.rootPath,
      });
    } else if (input.mode === 'workspace_write') {
      throw new ApiError(40001, '自主协同的写入任务必须声明 fileScope（允许修改的文件或目录）');
    }
    const writes = [...this.active.values()].filter(work => work.task.sessionId === sessionId
      && work.task.mode === 'workspace_write' && pending(work.task));
    if (input.mode === 'workspace_write') {
      for (const work of writes) {
        const conflict = scope && work.task.fileScope
          ? scopeOverlaps(scope, work.task.fileScope)
          : { left: scope?.[0] ?? '*', right: work.task.fileScope?.[0] ?? '*' };
        if (conflict) {
          throw new ApiError(40901, `与正在执行的写入任务${label(work.task)}的范围重叠（${conflict.left} / ${conflict.right}），请改为串行或收窄范围`);
        }
      }
      // 直接写入主工作区的任务没有隔离：非 Git 目录或显式关闭工作树时同时只允许一个写 Worker。
      if (!roots.repo && writes.some(work => !work.repo)) {
        throw new ApiError(40901, '非 Git 工作区同时只能有一个写入型 Worker，请等待当前写入任务结束');
      }
    }
    if (input.dependsOnTaskIds?.length) {
      for (const id of [...new Set(input.dependsOnTaskIds)]) {
        const task = this.ownedTask(sessionId, id);
        if (task.parentTurnId !== turnId) throw new ApiError(40301, `依赖任务${label(task)}不属于本轮，已拒绝跨轮次引用`);
        if (task.denialReason === 'user_denied') throw new ApiError(40301, `依赖任务${label(task)}的操作已被用户拒绝，不能继续派单`);
        if (pending(task)) throw new ApiError(40901, `依赖任务${label(task)}尚未结束，请先 wait_tasks`);
        if (task.status === 'failed' || task.status === 'cancelled') {
          throw new ApiError(40901, `依赖任务${label(task)}已${task.status === 'failed' ? '失败' : '中止'}，请先决定处理策略`);
        }
        // 依赖完成不等于文件可见：独立 Worktree 的改动在采纳合入前不在主工作区里。
        if (task.mode === 'workspace_write' && task.worktreePath && task.status !== 'merged') {
          throw new ApiError(40901, `依赖任务${label(task)}的改动仍在独立 Worktree 中，尚未采纳合入主工作区；`
            + '请等用户采纳后再派单，或在 taskPrompt 中直接传入已冻结的差异文本供只读分析');
        }
      }
    }
    return scope;
  }

  private schedule(sessionId: string) {
    if (this.closed || this.stopping.has(sessionId)) return;
    const work = [...this.active.values()].filter(item => item.task.sessionId === sessionId);
    const slots = SESSION_WORKER_LIMIT - work.filter(item => item.task.status === 'running').length;
    let started = 0;
    for (const item of work.filter(item => item.task.status === 'queued')) {
      if (started >= slots) break;
      // 自主协同 Worker 额外受本轮冻结的并发上限约束（与内置子代理共用名额）；
      // 固定编排与自由 DAG 的 Worker 只受会话级上限约束。
      if (item.autonomous && !this.autonomousSlots.tryAcquire(sessionId, item.task.parentTurnId,
        this.autonomousSlots.limit(item.autonomous.snapshot))) continue;
      if (item.autonomous) item.autonomous.slotHeld = true;
      started++;
      item.task = this.store.updateAgentTask(item.task.id, { status: 'running', startedAt: now() });
      void this.run(item).finally(() => this.finishWork(item)).catch(() => {});
    }
  }

  private finishWork(work: Work) {
    work.detachParentAbort?.();
    work.detachParentAbort = undefined;
    this.active.delete(work.task.id);
    work.releaseAdapter?.();
    work.done.resolve();
    // 先归还名额再调度：等待名额的内置子代理按先来后到接手，剩余名额交给排队中的 Worker。
    // 这里不触发名额池的回调：终态落盘前不能启动下一条任务，调度统一放到下面的检查之后。
    if (work.autonomous?.slotHeld) {
      work.autonomous.slotHeld = false;
      this.autonomousSlots.release(work.task.sessionId, work.task.parentTurnId, false);
    }
    // 终态没有落盘时不再启动下一条任务，也不能通知队列继续推进；
    // 等待者会因库中仍为 running 且内存已无活动任务而收到明确恢复错误。
    if (work.persistenceError) return;
    this.schedule(work.task.sessionId);
    if (!this.hasActiveTasks(work.task.sessionId)) this.options.onSettled?.(work.task.sessionId);
  }

  private async complete(work: Work, patch: Pick<StoredAgentTask, 'status' | 'summary' | 'errorMessage' | 'files'> &
    Partial<Pick<StoredAgentTask, 'outputRef' | 'usage' | 'outOfScopeFiles'>> &
    Partial<typeof clearedWorktree>) {
    const finishedAt = now();
    const eventId = randomUUID();
    if (this.options.writer) {
      work.task = await this.options.writer.run<StoredAgentTask>({
        type: 'completeAgentTask',
        taskId: work.task.id,
        sessionId: work.task.sessionId,
        patch: patch as Record<string, unknown>,
        finishedAt,
        eventId,
        createdAt: finishedAt,
      });
    } else {
      work.task = this.store.transaction(() => {
        const record = this.store.updateAgentTask(work.task.id, { ...patch, finishedAt });
        this.store.append(record.sessionId, 'tool', 'task_completed', this.turnEvent(record), eventId, finishedAt);
        return record;
      });
    }
    const { sessionId, parentTurnId: turnId, id: taskId, workerHarness, role, worktreeBranch, files } = work.task;
    this.options.island?.finishTask(taskId, work.task.status === 'completed' ? 'completed'
      : work.task.status === 'cancelled' ? 'cancelled' : 'failed');
    if (worktreeBranch && files.length && work.task.status === 'completed') {
      this.options.publish('worktree_ready', { sessionId, turnId, taskId, workerHarness, role, worktreeBranch, filesCount: files.length,
        additions: files.reduce((sum, file) => sum + file.additions, 0),
        deletions: files.reduce((sum, file) => sum + file.deletions, 0) });
    }
    this.options.publish('task_completed', this.turnEvent(work.task), undefined, eventId);
  }

  private async run(work: Work) {
    const { signal } = work.controller;
    const { id, sessionId, parentTurnId: turnId, workerHarness, role, mode, modelId } = work.task;
    const island = this.options.island;
    const tools = new Map<string, {
      toolName: string;
      detail: string;
      islandSummary: string;
      operationKind: WorkflowTraceEntry['operationKind'];
    }>();
    // 验证结果先暂存在 work.validationResults，等 Worker 真正收尾时再补上最终内容摘要并统一上报，
    // 避免“测试通过后又改文件”时拿旧结论放行。
    const recordValidationResult = (result: WorkflowValidationResult) => {
      const existingIndex = work.validationResults.findIndex(item =>
        Boolean(result.callId) && item.callId === result.callId && item.actionId === result.actionId);
      if (existingIndex >= 0) work.validationResults[existingIndex] = result;
      else work.validationResults.push(result);
    };
    const outputWriter = createTaskOutputWriter(this.options.home, sessionId, id);
    let progress = '', lastProgress = 0, liveOutput = '';
    const reportedUsage: HarnessUsage = {};
    // 走共享模型 Relay 时，以按 requestId 去重后的 Relay 汇总为权威值，绝不与 Adapter callbacks.usage 重复相加。
    const relayUsageByRequestId = new Map<string, { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number }>();
    const authoritativeUsage = (): HarnessUsage => {
      if (relayUsageByRequestId.size === 0) return reportedUsage;
      let inputSum = 0;
      let hasInput = false;
      let outputSum = 0;
      let hasOutput = false;
      let cacheSum = 0;
      let hasCache = false;
      for (const entry of relayUsageByRequestId.values()) {
        if (entry.inputTokens !== undefined) { inputSum += entry.inputTokens; hasInput = true; }
        if (entry.outputTokens !== undefined) { outputSum += entry.outputTokens; hasOutput = true; }
        if (entry.cachedInputTokens !== undefined) { cacheSum += entry.cachedInputTokens; hasCache = true; }
      }
      return {
        ...(hasInput ? { inputTokens: inputSum } : {}),
        ...(hasOutput ? { outputTokens: outputSum } : {}),
        ...(hasCache ? { cachedInputTokens: cacheSum } : {}),
      };
    };
    const usageSummary = (): AgentTaskUsageSummary | undefined => {
      const source = authoritativeUsage();
      const summary: AgentTaskUsageSummary = {};
      for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens'] as const) {
        const value = source[key];
        if (typeof value === 'number') summary[key] = value;
      }
      return Object.keys(summary).length ? summary : undefined;
    };
    const report = (message: string, islandSummary: string, toolName?: string) => {
      if (signal.aborted) return;
      island?.updateTaskSummary(id, islandSummary);
      if (!toolName && Date.now() - lastProgress < 300) return;
      lastProgress = Date.now();
      const usage = usageSummary();
      this.options.publish('task_progress', { sessionId, turnId, taskId: id, workerHarness, role,
        status: 'running', startedAt: work.task.startedAt ?? undefined, message: message.slice(-500), ...(toolName && { toolName }),
        ...(usage && { usage }) });
    };
    const onTrace = this.options.onTaskTrace;
    let trace: ReturnType<typeof recordTaskTrace> | undefined;
    const recordToolAction = (callId: string, toolName: string, args: unknown) => {
      const detail = summarizeToolAction(toolName, args);
      const islandSummary = summarizeToolAction(toolName, args, false);
      const operationKind = classifyWorkflowToolOperation(toolName, args);
      const previous = tools.get(callId);
      if (previous?.toolName === toolName && previous.detail === detail
        && previous.islandSummary === islandSummary && previous.operationKind === operationKind) return;
      tools.set(callId, { toolName, detail, islandSummary, operationKind });
      report(detail, islandSummary, toolName);
      trace?.toolCall(workerToolCallId(id, callId), toolName, detail, operationKind);
    };
    let traceFinished = false;
    const finishTrace = (status: TraceStatus) => {
      if (traceFinished) return;
      traceFinished = true;
      trace?.finish(status);
    };
    // 已取消累计总执行时长上限；仅保留空闲无进展超时检测（审批等待期间暂停计时）。
    const workerIdleTimeoutMs = this.options.workerIdleTimeoutMs ?? 10 * 60_000;
    const workerAbortGraceMs = this.options.workerAbortGraceMs ?? 8_000;
    const workerApprovalTimeoutMs = this.options.workerApprovalTimeoutMs ?? 0;
    let timeoutReason: string | undefined;
    const triggerTimeout = (reason: string) => {
      if (timeoutReason || signal.aborted) return;
      timeoutReason = reason;
      work.controller.abort(new ApiError(50001, reason));
    };
    const idleTimeout = new PausableTimeout(workerIdleTimeoutMs,
      () => triggerTimeout('Worker 长时间无输出或工具进展，已自动中止以防卡死'));
    const disposeWatchdogs = () => {
      idleTimeout.dispose();
    };
    const touchActivity = () => {
      if (!timeoutReason && !signal.aborted) idleTimeout.reset();
    };
    const startWatchdogs = () => {
      if (timeoutReason || signal.aborted) return;
      idleTimeout.start();
    };
    const pauseWatchdogs = () => {
      idleTimeout.pause();
    };
    const resumeWatchdogs = () => {
      idleTimeout.resume();
    };
    let releaseWorkspaceLock: (() => void) | undefined;
    let adapterRun: Promise<void> | undefined;
    let unconfirmedAdapter = false;
    let isolated: Awaited<ReturnType<GitWorktrees['createWorktree']>> | null = null;
    let cwd = work.cwd;
    let repo: string | null = null;
    let before: Awaited<ReturnType<typeof captureTree>> | null = null;
    try {
      if (!work.executablePath && work.resolveExecutable) {
        const verified = await work.resolveExecutable(signal);
        if (!verified) throw new ApiError(40001, '未找到 Worker 引擎程序，请检查引擎设置');
        work.executablePath = verified;
        signal.throwIfAborted();
      }
      const preset = workerHarness.startsWith('acp-') ? this.store.customAcpHarnesses()[workerHarness]?.presetId : undefined;
      island?.upsertTask(id, workerHarness, role, work.cwd, preset);
      report('Worker 开始执行', '正在准备任务');
      if (onTrace) trace = recordTaskTrace((entry, output) => onTrace(publicAgentTask(work.task), entry, output));
      isolated = work.repo ? await this.worktrees.createWorktree(work.repo, sessionId, id) : null;
      if (isolated) {
        work.task = this.store.updateAgentTask(id, isolated);
        island?.upsertTask(id, workerHarness, role, isolated.worktreePath, preset);
      }
      signal.throwIfAborted();
      cwd = isolated && work.repo
        ? workspacePath(isolated.worktreePath, relative(work.repo, work.cwd) || '.', true) : work.cwd;
      if (isolated) mkdirSync(cwd, { recursive: true });
      if (!isolated && mode === 'workspace_write' && work.workspaceRoot && this.options.acquireWorkspaceLock) {
        releaseWorkspaceLock = await this.options.acquireWorkspaceLock(sessionId, work.workspaceRoot, id, signal);
        signal.throwIfAborted();
      }
      work.validationCwd = cwd;
      work.validationGrants = isolated && mode === 'workspace_write' &&
        (role === 'frontend' || role === 'backend' || role === 'unified')
        ? [...(work.validationGrants ?? [])]
        : [];
      if (isolated && work.validationGrants?.length) {
        work.validationGrants = bindValidationGrantsToRoot(work.validationGrants, cwd);
      }
      repo = !isolated && work.captureWorkspaceDiff && mode === 'workspace_write' && work.session.workspaceKind === 'coding'
        ? await (this.options.detectWorkingTreeRepo ?? detectGitRepoStrictAsync)(cwd, signal) : null;
      before = repo ? await captureTree(repo, cwd, { fromCurrentIndex: true }) : null;
      signal.throwIfAborted();
      this.options.onTaskRunning?.(publicAgentTask(work.task));
      trace?.finishInput('ok', isolated ? '已挂载隔离工作树' : '已准备工作目录');
      /** 审批真正挂起等待人工确认时计数并落库（自动放行不计数）。 */
      const countManualApproval = () => {
        work.approvalCount++;
        work.task = this.store.updateAgentTask(id, { approvalCount: work.approvalCount });
      };
      /** 用户明确拒绝：标记拒绝终态并登记操作指纹，等价的重试在本轮直接拒绝。 */
      const noteDenial = (fingerprint?: string) => {
        if (work.task.denialReason !== 'user_denied') work.task = this.store.updateAgentTask(id, { denialReason: 'user_denied' });
        this.noteDeniedOperation(sessionId, turnId, fingerprint);
      };
      const auditApproval = (event: WorkerApprovalAuditEvent) => {
        // 内置 Worker 的人工拒绝经审计回调上报（挂起计数已在 approvalPending 完成）。
        if (event.outcome === 'manual_reject') noteDenial(event.fingerprint);
        // 普通只读工具每次都成功放行，记进阶段轨迹会挤掉真正的工具过程。
        // 只保留需要解释的自动拒绝、引导，以及本次计划明确授权的验证动作和人工结果。
        if (event.outcome === 'auto_allow' && !event.reason.startsWith('本次运行已批准验证动作')) return;
        const labels = {
          auto_allow: '自动放行', auto_deny: '自动拒绝', guided: '工具改写引导',
          manual_allow: '人工允许', manual_reject: '人工拒绝',
        } as const;
        const timestamp = now();
        this.options.onTaskTrace?.(publicAgentTask(work.task), {
          id: 'approval-' + randomUUID(),
          lane: 'tool',
          title: '审批 · ' + labels[event.outcome],
          status: event.outcome === 'auto_deny' || event.outcome === 'manual_reject' ? 'error' : 'ok',
          startedAt: timestamp,
          finishedAt: timestamp,
          durationMs: 0,
          payload: event.reason,
          approvalAudit: {
            applicant: role,
            workerTaskId: id,
            toolName: event.toolName,
            outcome: event.outcome,
            reason: event.reason,
            ...(event.riskLevel && event.riskLevel !== 'L1' ? { riskLevel: event.riskLevel } : {}),
          },
        });
      };
      const callbacks: HarnessTurnCallbacks = {
        bind: externalSessionId => {
          if (externalSessionId) work.onExternalSessionBound?.(externalSessionId);
        },
        usage: snapshot => {
          for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'contextTokens', 'contextWindow'] as const) {
            const value = snapshot[key];
            if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) reportedUsage[key] = value;
          }
        },
        approve: async (tool, toolSignal) => {
          if (!signal.aborted && !toolSignal?.aborted && !tools.has(tool.callId)) {
            recordToolAction(tool.callId, tool.toolName, tool.toolName === 'run_shell' ? { command: tool.commandOrPath }
              : { path: tool.blockedPath || tool.writePaths?.[0] || tool.commandOrPath });
          }
          let queued = false;
          pauseWatchdogs();
          try {
            const decision = this.approve(work, cwd, tool, toolSignal ? AbortSignal.any([signal, toolSignal]) : signal, auditApproval);
            queued = Boolean(this.options.gate?.hasPendingTask?.(id));
            if (queued) {
              countManualApproval();
              report('等待人工审批，处理后继续', '等待人工审批');
            }
            return await decision;
          } finally {
            resumeWatchdogs();
            if (!queued) touchActivity();
          }
        },
        approvalPending: () => {
          // 内置 Worker 经此通知审批已挂起；人工结果随后由 approvalAudit 上报。
          countManualApproval();
          pauseWatchdogs();
        },
        approvalSettled: resumeWatchdogs,
        prepareValidation: async ({ actionId, callId: validationCallId }) => {
          await this.captureValidationContent(work, actionId, validationCallId, cwd);
        },
        approvalAudit: auditApproval,
        emit: (type, data) => {
          if (signal.aborted) return;
          touchActivity();
          if (type === 'text_delta' && 'delta' in data && typeof data.delta === 'string') {
            outputWriter.append(data.delta);
            liveOutput = (liveOutput + data.delta).slice(-24_000);
            progress = (progress + data.delta).slice(-500);
            report(progress, '正在生成任务回复');
            trace?.text(liveOutput);
          } else if (type === 'reasoning_delta' && 'delta' in data) {
            // 思考增量也累积进“实时输出”，否则审测/实现只显示开头一句、看不到在干嘛。
            liveOutput = (liveOutput + data.delta).slice(-24_000);
            report(liveOutput.slice(-500), '正在思考');
            trace?.text(liveOutput);
          } else if ('toolName' in data && typeof data.toolName === 'string' && 'callId' in data && typeof data.callId === 'string') {
            if (type === 'tool_call') {
              recordToolAction(data.callId, data.toolName, 'args' in data ? data.args : undefined);
            } else if (type === 'tool_result' && 'ok' in data && typeof data.ok === 'boolean') {
              const elapsed = 'durationMs' in data && typeof data.durationMs === 'number' ? data.durationMs : 0;
              const summary = 'summary' in data && typeof data.summary === 'string' ? data.summary : undefined;
              const callId = 'callId' in data && typeof data.callId === 'string' ? data.callId : undefined;
              const parsedAction = data.toolName === 'run_project_action' && 'output' in data
                ? projectActionResultSchema.safeParse(data.output) : undefined;
              const pendingValidation = callId ? work.pendingValidationCalls.get(callId) : undefined;
              if (callId && pendingValidation) {
                work.pendingValidationCalls.delete(callId);
                const testedContent = {
                  ...(pendingValidation.testedContentDigest
                    ? { testedContentDigest: pendingValidation.testedContentDigest } : {}),
                  ...(pendingValidation.contentScope ? { contentScope: pendingValidation.contentScope } : {}),
                };
                // 实际执行的命令来自计划批准时冻结的授权，不取模型自述。
                const grantedCommand = work.validationGrants?.find(item => item.actionId === pendingValidation.actionId)?.command;
                const command = grantedCommand ? { commandPreview: grantedCommand } : {};
                const structured = parsedAction?.success && parsedAction.data.actionId === pendingValidation.actionId
                  ? parsedAction.data : undefined;
                const timestamp = now();
                const rawOutput = object('output' in data ? data.output : undefined);
                const exitCode = Number.isInteger(rawOutput.exitCode) ? rawOutput.exitCode as number : undefined;
                const result: WorkflowValidationResult = structured
                  ? {
                      actionId: pendingValidation.actionId,
                      status: structured.status === 'passed' &&
                        (data.ok !== true || rawOutput.timedOut === true ||
                          (structured.exitCode !== null && structured.exitCode !== 0))
                        ? 'failed' : structured.status,
                      summary: structured.summary,
                      exitCode: structured.exitCode,
                      ...command,
                      ...(structured.testStats ? { testStats: structured.testStats } : {}),
                      executedAt: structured.executedAt,
                      recordedAt: timestamp,
                      callId,
                      ...testedContent,
                    }
                  : {
                      actionId: pendingValidation.actionId,
                      status: data.ok && rawOutput.timedOut !== true &&
                        (exitCode === undefined || exitCode === 0) ? 'passed' : 'failed',
                      summary: data.ok && rawOutput.timedOut !== true &&
                        (exitCode === undefined || exitCode === 0)
                        ? '项目验证命令执行通过'
                        : exitCode !== undefined
                          ? `项目验证命令执行失败（退出码 ${exitCode}）`
                          : '项目验证命令执行失败',
                      ...command,
                      ...(exitCode !== undefined ? { exitCode } : {}),
                      executedAt: timestamp,
                      recordedAt: timestamp,
                      callId,
                      ...testedContent,
                    };
                recordValidationResult(result);
              } else if (work.task.workerHarness === NATIVE_HARNESS && callId &&
                  parsedAction?.success) {
                const structured = parsedAction.data;
                const timestamp = now();
                recordValidationResult({
                  actionId: structured.actionId,
                  status: structured.status === 'passed' &&
                    (data.ok !== true || (structured.exitCode !== null && structured.exitCode !== 0))
                    ? 'failed' : structured.status,
                  summary: structured.summary,
                  exitCode: structured.exitCode,
                  ...(structured.commandPreview ? { commandPreview: structured.commandPreview } : {}),
                  ...(structured.testStats ? { testStats: structured.testStats } : {}),
                  executedAt: structured.executedAt,
                  recordedAt: timestamp,
                  callId,
                });
              }
              const action = tools.get(data.callId);
              tools.delete(data.callId);
              report(toolResultSummary(action?.detail, data.ok, summary),
                toolResultSummary(action?.islandSummary, data.ok), data.toolName);
              trace?.toolResult(workerToolCallId(id, data.callId), data.toolName, data.ok, elapsed, summary);
            }
          }
        },
      };
      startWatchdogs();
      const validationGuidance = (() => {
        const grants = work.validationGrants ?? [];
        if (!grants.length) return '';
        const available = grants.filter(grant => grant.command);
        const unavailable = grants.filter(grant => !grant.command);
        const fallbackCommand = (grant: WorkerValidationGrant) => isNpmProjectAction(grant.actionId) ? 'npm' : 'mvn';
        if (work.task.workerHarness === NATIVE_HARNESS) {
          return [
            '本次编排计划已获得下列验证动作授权。需要验证时请调用 run_project_action 并传入对应 actionId，' +
              '由 CreaOne 按冻结预设执行；不要绕过预设直接运行命令。' +
              '传入未获批的 actionId 仍会重新进入审批：',
            ...available.map(grant => '- ' + grant.label + '：' + grant.actionId + '（预设命令：' + grant.command + '）'),
            ...unavailable.map(grant => '- ' + grant.label + '：' + grant.actionId +
              '（当前不可执行：' + (grant.unavailableReason ?? '配置的验证运行时不可用') +
              '；调用会返回环境错误，不要改用系统 PATH 中的 ' + fallbackCommand(grant) + ' 或其他命令）'),
          ].join('\n');
        }
        return [
          ...(available.length ? [
            '本次编排计划已获得下列验证动作授权。只能在当前分配目录原样运行对应的单条命令；' +
              '改动参数、目录或拼接其他命令会重新进入审批：',
            ...available.map(grant => '- ' + grant.label + '：' + grant.command),
          ] : []),
          ...(unavailable.length ? [
            '以下已获批的验证动作当前不可执行，请向用户报告环境错误，不要改用其他命令：',
            ...unavailable.map(grant => '- ' + grant.label + '：' +
              (grant.unavailableReason ?? '配置的验证运行时不可用') +
              '；不要改用系统 PATH 中的 ' + fallbackCommand(grant) + ' 或其他命令'),
          ] : []),
        ].join('\n');
      })();
      const workerBudgetContext: TaskBudgetContext = work.budgetContext
        ? {
            ...work.budgetContext,
            sessionId,
            turnId,
            taskId: id,
            harnessId: work.adapter.id,
            modelSource: work.providerId ? (work.modelBinding?.source ?? 'creaone') : 'native',
            providerName: work.modelBinding?.providerName,
            modelId: modelId || work.budgetContext.modelId || undefined,
            controlMode: work.providerId || workerHarness === NATIVE_HARNESS ? 'enforced_pre_request' : 'advisory_stream',
          }
        : {
            logicalTaskId: `turn:${sessionId}:${turnId}`,
            sessionId,
            turnId,
            taskId: id,
            phase: 'main',
            harnessId: work.adapter.id,
            modelSource: work.providerId ? (work.modelBinding?.source ?? 'creaone') : 'native',
            providerName: work.modelBinding?.providerName,
            modelId: modelId || undefined,
            controlMode: work.providerId || workerHarness === NATIVE_HARNESS ? 'enforced_pre_request' : 'advisory_stream',
          };
      const workerTurnKey = `${turnId}:worker:${id}`;
      let observedNativeWorkerUsage = false;
      const origUsageCallback = callbacks.usage;
      if (!work.providerId && workerHarness !== NATIVE_HARNESS && this.options.budgetLedger) {
        callbacks.usage = snapshot => {
          const ledger = this.options.budgetLedger!;
          const obsCtx: TaskBudgetContext = { ...workerBudgetContext, controlMode: 'advisory_stream' };
          if (snapshot.requestUsage) {
            observedNativeWorkerUsage = true;
            const reqUsage = snapshot.requestUsage;
            ledger.recordObservedUsage(obsCtx, {
              requestId: reqUsage.requestId ?? `${workerTurnKey}:req`,
              turnKey: workerTurnKey,
              source: 'cli',
              inputTokens: reqUsage.inputTokens,
              uncachedInputTokens: reqUsage.uncachedInputTokens,
              cacheReadInputTokens: reqUsage.cacheReadInputTokens,
              cacheCreationInputTokens: reqUsage.cacheCreationInputTokens,
              outputTokens: reqUsage.outputTokens,
              cacheReported: reqUsage.cacheReported,
              cacheCreationReported: reqUsage.cacheCreationReported,
              outcome: 'complete',
            });
          }
          if (snapshot.authoritative) {
            observedNativeWorkerUsage = true;
            ledger.reconcileTurnUsage(obsCtx, workerTurnKey, {
              source: 'cli',
              inputTokens: snapshot.inputTokens,
              uncachedInputTokens: snapshot.uncachedInputTokens,
              cacheReadInputTokens: snapshot.cachedInputTokens,
              cacheCreationInputTokens: snapshot.cacheCreationInputTokens,
              outputTokens: snapshot.outputTokens,
              cacheReported: snapshot.cacheReported,
              cacheCreationReported: snapshot.cacheCreationReported,
              outcome: 'complete',
            });
          }
          origUsageCallback?.(snapshot);
        };
      }
      const request: HarnessTurnRequest = {
        sessionId, turnId, cwd, input: { content: work.task.taskPrompt }, signal, depth: 1,
        ...(work.botId ? { botId: work.botId } : {}),
        logicalTaskId: workerBudgetContext.logicalTaskId,
        budgetContext: workerBudgetContext,
        budgetControlMode: workerBudgetContext.controlMode,
        ...(work.externalSessionId ? { externalSessionId: work.externalSessionId } : {}),
        ...(work.resumeFallbackPrefix ? { resumeFallbackPrefix: work.resumeFallbackPrefix } : {}),
        ...(work.persistNativeSession ? { persistNativeSession: true } : {}),
        worker: { taskId: id, role, mode, worktreeRoot: isolated ? isolated.worktreePath : undefined, repoRoot: work.repo ?? undefined,
          hasWorkspace: Boolean(this.store.workspace(work.session.workspaceId).rootPath), approvalTimeoutMs: workerApprovalTimeoutMs,
          validationGrants: [...(work.validationGrants ?? [])], denials: this },
        modelId: modelId || undefined, providerId: work.providerId, executablePath: work.executablePath,
        ...((work.modelBinding ?? work.nativeModelBinding) ? { modelBinding: work.modelBinding ?? work.nativeModelBinding } : {}),
        ...(work.recomposePrompt ? { recomposePrompt: work.recomposePrompt } : {}),
        reasoning: work.reasoning,
        permissionMode: this.store.session(sessionId).permissionMode,
        ...(mode === 'read_only' ? { permissionCap: 'read_only' as const } : {}),
        systemAppend: ['你是独立 Worker，角色为「' + role + '」。仅执行本任务，完成后汇报结果。' +
          (mode === 'read_only'
            ? '全程只读。优先直接使用 read_file 阅读文件；如运行终端检索，可使用工作区内静态只读命令。只读管道、&&/|| 和丢弃输出重定向会按安全策略自动放行；禁止使用变量或命令替换、动态求值、写文件重定向和越界路径。个别工具被拒时，请改用允许的只读工具继续完成分析并务必输出完整回复。'
            : '严格使用相对路径操作分配工作目录内的文件，禁止直接按主仓库绝对路径读取或修改。' +
              '隔离工作树中的静态只读命令与普通文件写入可按安全策略自动放行。构建和测试会执行项目代码，只有本次计划勾选并原样匹配的验证预设可免重复确认；避免变量拼接、命令替换、解释器注入和高危开关。'),
          '动态探查命令首次被拒不是执行结果：请改用 list_dir、read_file、search_text 或 search_dependency 等结构化工具；原命令再次请求才会进入人工确认。用户已拒绝后，不要通过更换变量名或拼接方式重复申请同一类探查。',
          validationGuidance,
          work.task.workerHarness !== NATIVE_HARNESS && buildMemoryContext(
            this.store, work.session.workspaceId, undefined, this.options.writer,
          ),
        ].filter(Boolean).join('\n\n'),
      };
      // 原生 Worker 会话续接失败回退新建线程时，立即作废旧 externalSessionId 并补齐完整任务背景，
      // 确保无论是读取 resumeFallbackPrefix 的 ACP/Codex/Pi 还是直接调用 turnPrompt(request) 的引擎都能拿到完整上下文。
      callbacks.resumeFallback = () => {
        request.externalSessionId = undefined;
        if (work.resumeFallbackPrefix) {
          request.handoffPrefix = work.resumeFallbackPrefix;
        }
        work.onResumeFallback?.();
      };
      const run = async () => {
        let modelLease: SharedModelLease | undefined;
        try {
          if (work.providerId) {
            if (!this.options.sharedModels) throw new ApiError(50001, '共享模型路由尚未初始化');
            this.options.budgetLedger?.recordAgentExecution(workerBudgetContext);
            modelLease = await this.options.sharedModels.issue(
              work.adapter.id, work.providerId, request.modelId, work.modelBinding,
              event => {
                // 按 requestId 去重记录 Relay 权威用量，防止流式多帧或与 Adapter 重复累计。
                if (event.type === 'usage') {
                  const prev = relayUsageByRequestId.get(event.requestId) ?? {};
                  relayUsageByRequestId.set(event.requestId, {
                    inputTokens: event.inputTokens ?? prev.inputTokens,
                    outputTokens: event.outputTokens ?? prev.outputTokens,
                    cachedInputTokens: event.cacheReadInputTokens ?? prev.cachedInputTokens,
                  });
                }
              },
              { budgetContext: workerBudgetContext, budgetLedger: this.options.budgetLedger },
            );
            request.modelRoute = modelLease;
          } else {
            this.options.budgetLedger?.recordAgentExecution(workerBudgetContext);
          }
          await work.adapter.run(request, callbacks);
        } finally {
          if (modelLease) this.options.sharedModels?.revoke(modelLease);
          delete request.modelRoute;
          // 不可观测原生外部 Worker：执行结束仍无任何 usage 上报时，诚实记录一条 usage 未知记录。
          if (!work.providerId && workerHarness !== NATIVE_HARNESS && this.options.budgetLedger && !observedNativeWorkerUsage) {
            const finalUsage = authoritativeUsage();
            if (finalUsage.inputTokens !== undefined || finalUsage.outputTokens !== undefined) {
              this.options.budgetLedger.reconcileTurnUsage(
                { ...workerBudgetContext, controlMode: 'advisory_stream' },
                workerTurnKey,
                {
                  source: 'cli',
                  inputTokens: finalUsage.inputTokens,
                  outputTokens: finalUsage.outputTokens,
                  cacheReadInputTokens: finalUsage.cachedInputTokens,
                  cacheReported: finalUsage.cacheReported,
                  outcome: signal.aborted ? 'cancelled' : 'complete',
                },
              );
            } else {
              this.options.budgetLedger.recordObservedUsage(
                { ...workerBudgetContext, controlMode: 'advisory_stream' },
                {
                  requestId: `${workerTurnKey}:unobserved`,
                  turnKey: workerTurnKey,
                  source: 'cli',
                  cacheReported: false,
                  outcome: signal.aborted ? 'cancelled' : 'complete',
                },
              );
            }
          }
        }
      };
      const external = workerHarness !== NATIVE_HARNESS;
      const runWithUsage = async () => {
        if (external) this.options.usage?.before({ sessionId, turnId }, 'worker');
        try {
          await run();
        } finally {
          const finalUsage = authoritativeUsage();
          if (external && (finalUsage.inputTokens !== undefined || finalUsage.outputTokens !== undefined)) {
            this.options.usage?.record({ sessionId, turnId }, 'worker', finalUsage);
          }
        }
      };
      adapterRun = Promise.resolve().then(() => this.options.usage
        ? this.options.usage.track({ sessionId, turnId }, false, runWithUsage)
        : runWithUsage());
      adapterRun.catch(() => {});
      try {
        await new Promise<void>((resolve, reject) => {
          let graceTimer: NodeJS.Timeout | undefined;
          let adapterSettled = false;
          const finish = (error?: unknown) => {
            clearTimeout(graceTimer);
            signal.removeEventListener('abort', onAbort);
            if (error !== undefined) reject(error);
            else resolve();
          };
          const onAbort = () => {
            const abortError = timeoutReason ? new ApiError(50001, timeoutReason) : signal.reason;
            if (workerAbortGraceMs <= 0) {
              finish(abortError);
              return;
            }
            graceTimer = setTimeout(() => {
              // 适配器在宽限期内没有确认退出时，任务状态可以立即结束供用户操作，
              // 但它可能仍持有进程或文件句柄，写锁必须等到真实退出后才能释放。
              if (!adapterSettled) unconfirmedAdapter = true;
              finish(abortError);
            }, workerAbortGraceMs);
            graceTimer.unref();
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
          adapterRun!.then(() => { adapterSettled = true; finish(); }, error => { adapterSettled = true; finish(error); });
        });
      } finally {
        disposeWatchdogs();
      }
      signal.throwIfAborted();
      finishTrace('ok');
      const finalizedOutput = outputWriter.finalize();
      const finalSummary = finalizedOutput.persisted
        ? finalizedOutput.previewSummary
        : finalizedOutput.inlineText.trim() || null;
      const files = isolated ? await this.worktrees.diffWorktree(isolated.worktreePath, isolated.baseTree) : repo && before
        ? await captureTree(repo, cwd, { fromCurrentIndex: true }).then(after =>
          changedFiles(repo!, before!, after, '二进制文件内容未预览')) : [];
      signal.throwIfAborted();
      // Worker 收尾时冻结最终内容摘要并补进每条验证结果；与测试启动前的摘要不一致即视为验证已过期。
      if (work.validationResults.length) {
        const finalCapture = await captureWorkspaceFingerprint(this.validationContentRoot(work, cwd))
          .catch(() => ({ fingerprint: undefined, reason: '无法读取工作区内容' }));
        const finalContentDigest = finalCapture.fingerprint?.digest;
        for (const result of work.validationResults) {
          if (finalContentDigest) result.finalContentDigest = finalContentDigest;
          this.options.onTaskValidationResult?.(publicAgentTask(work.task), result);
        }
        work.validationResults = [];
      }
      if (isolated && !files.length) await this.remove(work.task, work.repo);
      signal.throwIfAborted();
      // 完成时用真实 Diff 核查声明范围：fileScope 只是意图声明，越界改动写入记录并默认阻断采纳。
      const outOfScopeFiles = findOutOfScopeFiles(files.map(file => file.filePath), work.task.fileScope);
      const usage = usageSummary();
      if (outOfScopeFiles.length) {
        this.options.publish('task_out_of_scope', { sessionId, turnId, taskId: id, workerHarness, role, files: outOfScopeFiles });
      }
      try {
        await this.complete(work, { status: 'completed', summary: finalSummary, errorMessage: null, files,
          ...(finalizedOutput.persisted ? { outputRef: finalizedOutput.outputRef } : {}),
          ...(usage && { usage }), ...(outOfScopeFiles.length && { outOfScopeFiles }),
          ...(!files.length && clearedWorktree) });
      } catch (error) {
        throw new TaskPersistenceError(error);
      }
    } catch (error) {
      if (error instanceof TaskPersistenceError) {
        work.persistenceError = error;
        throw error;
      }
      disposeWatchdogs();
      finishTrace('error');
      let cleanupError: unknown;
      let deferredWorktreeCleanup = false;
      let keepWorktree = unconfirmedAdapter;
      let keepWorktreeReason: string | undefined;
      let preservedFiles: AgentTaskRecord['files'] = [];
      if (isolated && !unconfirmedAdapter) {
        const verdict = await this.classifyWorktreeForCleanup(work.task, work.repo);
        if (verdict.action === 'keep_dirty') {
          preservedFiles = verdict.files;
          keepWorktree = true;
          keepWorktreeReason = verdict.reason;
        } else if (verdict.action === 'keep_unknown') {
          preservedFiles = work.task.files ?? [];
          keepWorktree = true;
          keepWorktreeReason = verdict.reason;
        }
      } else {
        // 未确认退出或非隔离仓库：只读采集当前差异证据，绝不写入 readyRef。
        try {
          if (isolated && work.repo) {
            const preview = await this.worktrees.previewWorktree(work.repo, isolated.worktreePath, isolated.baseTree);
            preservedFiles = preview.files;
          } else if (repo && before) {
            const after = await captureTree(repo, cwd, { fromCurrentIndex: true });
            preservedFiles = await changedFiles(repo, before, after, '二进制文件内容未预览');
          }
        } catch {
          // 捕获改动失败不影响错误处理主路径，但绝不覆盖已成功捕获的文件列表。
          preservedFiles = work.task.files ?? [];
        }
      }
      // 未确认退出的适配器、存在真实未合并改动或无法核验的工作树一律保留，避免失败/暂停时丢失改动证据。
      if (!keepWorktree) {
        try { await this.remove(work.task, work.repo); } catch (failure) { cleanupError = failure; }
      } else if (unconfirmedAdapter && work.task.worktreePath && adapterRun) {
        deferredWorktreeCleanup = true;
        const task = work.task;
        // 适配器真正退出后必须重新做三态只读判定，确认空且归属合法才清理；有改动或不可核验时保留。
        const cleanup = async () => {
          const latest = this.store.agentTask(task.id) ?? task;
          if (!latest.worktreePath || latest.status === 'merged') return;
          const verdict = await this.classifyWorktreeForCleanup(latest, work.repo);
          if (verdict.action === 'remove') {
            await this.remove(latest, work.repo);
            this.store.updateAgentTask(task.id, clearedWorktree);
            return;
          }
          if (verdict.action === 'keep_dirty') {
            this.store.updateAgentTask(task.id, { files: verdict.files });
          }
        };
        const deferred = adapterRun.then(cleanup, cleanup).catch(() => { /* 工作树与引用保留供恢复或人工清理 */ });
        this.awaitingWorkerExit.set(task.id, deferred);
        void deferred.then(() => {
          if (this.awaitingWorkerExit.get(task.id) === deferred) this.awaitingWorkerExit.delete(task.id);
        });
      }
      const timedOut = Boolean(timeoutReason);
      const failureMessage = cleanupError
        ? apiError(cleanupError).message
        : timedOut
          ? timeoutReason!
          : signal.aborted
            ? keepWorktreeReason ?? null
            : apiError(error).message;
      try {
        const failedSummary = outputWriter.partialSummary();
        // 取消或写盘失败时不得留下已完成的元信息文件，防止后续误判为完整输出。
        outputWriter.cleanup();
        await this.complete(work, { status: !timedOut && signal.aborted ? 'cancelled' : 'failed',
          summary: failedSummary,
          errorMessage: failureMessage,
          files: preservedFiles, ...(usageSummary() && { usage: usageSummary() }),
          ...(!deferredWorktreeCleanup && !cleanupError && !keepWorktree && clearedWorktree) });
      } catch (failure) {
        work.persistenceError = new TaskPersistenceError(failure);
        throw work.persistenceError;
      }
    } finally {
      if (unconfirmedAdapter && releaseWorkspaceLock) {
        const release = releaseWorkspaceLock;
        releaseWorkspaceLock = undefined;
        // 不把未确认退出当成已释放。适配器真正结束后自动解锁；若一直不结束，
        // 后续写任务会收到工作区仍被占用的提示，而不会与其并行写入。
        void adapterRun?.then(release, release);
      }
      releaseWorkspaceLock?.();
    }
  }

  /** 验证命令启动前冻结被测内容；隔离工作树用完整 Worktree 根，普通工作区回退到工作区根。 */
  private validationContentRoot(work: Work, cwd?: string) {
    return work.task.worktreePath ?? work.workspaceRoot ?? work.validationCwd ?? cwd ?? null;
  }

  private async captureValidationContent(work: Work, actionId: ProjectActionId, callId: string, cwd?: string) {
    const existing = work.pendingValidationCalls.get(callId);
    if (existing?.actionId === actionId && existing.testedContentDigest) return;
    const root = this.validationContentRoot(work, cwd);
    const capture = await captureWorkspaceFingerprint(root)
      .catch(() => ({ fingerprint: undefined, reason: '无法读取工作区内容' }));
    // 只有绑定到主工作区根的结果才能和审测记录的工作区摘要对应；隔离工作树的摘要属于另一棵树。
    const contentScope = work.task.worktreePath ? 'worktree' as const
      : root && root === work.workspaceRoot ? 'workspace' as const : undefined;
    work.pendingValidationCalls.set(callId, {
      actionId,
      ...(capture.fingerprint ? { testedContentDigest: capture.fingerprint.digest } : {}),
      ...(contentScope ? { contentScope } : {}),
    });
  }

  private async approve(
    work: Work, cwd: string, tool: HarnessToolApproval, signal: AbortSignal,
    audit?: (event: WorkerApprovalAuditEvent) => void,
  ) {
    signal.throwIfAborted();
    const { worktreePath, mode, sessionId, parentTurnId: turnId } = work.task;
    const worktreeRoot = worktreePath ?? undefined;
    const shell = tool.toolName === 'run_shell';
    if (shell && !tool.commandOrPath.trim()) {
      audit?.({ toolName: tool.toolName, outcome: 'auto_deny', reason: '终端命令为空，未进入审批' });
      return false;
    }
    const pathOptions = { allowOutside: true, protectedHome: this.options.home, worktreeRoot, rejectLinks: true };
    const unsafeSegment = (path: string) => path.split(/[\\/]/u).includes('..');
    const paths = tool.writePaths ?? (shell ? [] : tool.commandOrPath.split('\n'));
    if (paths.some(unsafeSegment) || (tool.cwd && unsafeSegment(tool.cwd))) {
      audit?.({ toolName: tool.toolName, outcome: 'auto_deny', reason: '路径包含上级跳转，已直接拒绝' });
      return false;
    }
    let toolCwd: string;
    let resolved: string[];
    try {
      toolCwd = resolveHostPath(cwd, tool.cwd || '.', pathOptions).target;
      resolved = [...paths, tool.blockedPath].filter((path): path is string => Boolean(path))
        .map(path => resolveHostPath(toolCwd, path, { ...pathOptions, allowMissing: true }).target);
    } catch {
      audit?.({ toolName: tool.toolName, outcome: 'auto_deny', reason: '真实路径或链接校验失败，已直接拒绝' });
      return false;
    }
    const assessmentRoot = worktreeRoot ?? (mode === 'read_only' ? cwd : undefined);
    const assessment = shell ? assessShellCommand(tool.commandOrPath, toolCwd, this.options.home, assessmentRoot) : undefined;
    if (assessment?.guardrail === 'hard_deny') {
      audit?.({
        toolName: tool.toolName, outcome: 'auto_deny',
        reason: assessment.guardrailReason ?? '命令触及禁止项，已直接拒绝',
      });
      return false;
    }
    // 同一轮次内用户已明确拒绝的等价操作：先于一切放行分支判定并直接拒绝。引擎强制确认、只读放行、
    // 验证授权与完整访问都不能让同一个命令或同一个文件第二次通过，也堵住改派其他引擎或主 Agent 自行执行。
    // 指纹口径与主 Agent、内置 Worker 共用（见 operationFingerprint）：文件目标按真实路径、工作树内按相对路径。
    const fingerprint = shell ? operationFingerprint(tool.toolName, tool.commandOrPath)
      : operationFingerprint(tool.toolName, undefined, resolved, path => treePathKey(path, worktreeRoot ?? work.workspaceRoot ?? undefined));
    if (this.wasDeniedInTurn(sessionId, turnId, fingerprint)) {
      audit?.({ toolName: tool.toolName, outcome: 'auto_deny', reason: '用户已在同轮拒绝过同类操作，不再重复申请；不会通过改派或自行执行绕过' });
      return false;
    }
    const outside = Boolean(tool.outsideWorkspace || assessment?.outsideWorkspace || !within(cwd, toolCwd) ||
      resolved.some(path => !within(cwd, path)));
    const permissionMode = this.store.session(sessionId).permissionMode;
    let dynamicRetry = false;
    const probe = shell && tool.guardrail !== 'force_confirm'
      ? dynamicProbeGuidance(tool.commandOrPath)
      : undefined;
    if (probe) {
      if (work.dynamicProbes.locked) {
        audit?.({
          toolName: tool.toolName, outcome: 'auto_deny',
          reason: '用户已拒绝动态探查，同类改写不再重复申请',
        });
        return false;
      }
      const digest = createHash('sha256').update(tool.commandOrPath).digest('hex');
      if (!work.dynamicProbes.seen.has(digest)) {
        work.dynamicProbes.seen.add(digest);
        // 适配器回调只能返回布尔值；首次拒绝不弹窗，系统提示词要求外部 Worker
        // 改用等价的结构化读取工具。原命令第二次请求才进入正常人工审批。
        audit?.({
          toolName: tool.toolName, outcome: 'guided',
          reason: '动态只读探查首次未执行，请改用结构化只读工具；原命令重试才进入审批',
        });
        return false;
      }
      dynamicRetry = true;
    }
    const matchedValidation = shell && work.validationCwd === toolCwd
      ? matchValidationGrant(tool.commandOrPath, work.validationGrants ?? [])
      : undefined;
    const currentValidationConfig = matchedValidation && !isNpmProjectAction(matchedValidation.actionId) && matchedValidation.configurationDigest
      ? this.store.getWorkspaceProjectActions(work.session.workspaceId) : undefined;
    const currentNpmDigest = matchedValidation && isNpmProjectAction(matchedValidation.actionId) && matchedValidation.configurationDigest
      ? npmProjectActionContext(matchedValidation.actionId, toolCwd)?.configurationDigest : undefined;
    const authorizedValidation = matchedValidation && (isNpmProjectAction(matchedValidation.actionId)
      ? Boolean(currentNpmDigest && currentNpmDigest === matchedValidation.configurationDigest)
      : (!currentValidationConfig || validationGrantConfigDigest(currentValidationConfig) === matchedValidation.configurationDigest))
      ? matchedValidation : undefined;
    // 已批准的 Maven/npm 预设会显式引用工作区外安装目录或运行时。
    // 只有携带冻结配置摘要且逐参数命中本次授权的命令才按“已校验路径”处理；硬拒绝和引擎强制确认仍保留。
    const configuredValidation = Boolean(authorizedValidation && (authorizedValidation.configuration || authorizedValidation.npmConfiguration));
    const decisionOutside = outside && !configuredValidation;
    const decision = decideWorkerApproval({
      mode,
      permissionMode,
      worktreeRoot,
      cwd,
      toolName: tool.toolName,
      riskLevel: tool.riskLevel,
      outsideWorkspace: decisionOutside,
      command: shell ? tool.commandOrPath : undefined,
      shell: assessment && configuredValidation ? { ...assessment, outsideWorkspace: false } : assessment,
      writePaths: tool.writePaths,
      engineGuardrail: tool.guardrail === 'force_confirm' ? 'force_confirm' : undefined,
      engineGuardrailReason: tool.guardrailReason,
      allowSession: tool.allowSession,
      grantDirectory: tool.grantDirectory,
      sessionGrantLabel: tool.sessionGrantLabel,
      authorizedValidation,
    });
    if (decision.action === 'allow') {
      if (authorizedValidation) await this.captureValidationContent(work, authorizedValidation.actionId, tool.callId, cwd);
      audit?.({
        toolName: tool.toolName, outcome: 'auto_allow', reason: decision.reason,
        ...(tool.riskLevel !== 'L1' ? { riskLevel: tool.riskLevel } : {}),
      });
      return true;
    }
    if (decision.action === 'deny') {
      audit?.({
        toolName: tool.toolName, outcome: 'auto_deny', reason: decision.reason,
        ...(tool.riskLevel !== 'L1' ? { riskLevel: tool.riskLevel } : {}),
      });
      return false;
    }
    const approval = this.options.gate.wait({
      ...tool,
      sessionId,
      turnId,
      taskId: work.task.id,
      applicant: { taskId: work.task.id, role: work.task.role, cwd: toolCwd },
      workspaceId: work.session.workspaceId,
      permissionMode,
      riskLevel: decision.riskLevel,
      outsideWorkspace: decision.outsideWorkspace,
      ...(decision.guardrail ? { guardrail: decision.guardrail } : {}),
      ...(decision.guardrailReason ? { guardrailReason: decision.guardrailReason } : {}),
      ...(decision.allowSession !== undefined ? { allowSession: decision.allowSession } : {}),
      ...(decision.grantDirectory ? { grantDirectory: decision.grantDirectory } : {}),
      ...(decision.sessionGrantLabel ? { sessionGrantLabel: decision.sessionGrantLabel } : {}),
    }, signal, { rejectOnTimeout: true, timeoutMs: this.options.workerApprovalTimeoutMs ?? 0 });
    const queued = Boolean(this.options.gate?.hasPendingTask?.(work.task.id));
    const approved = await approval;
    audit?.({
      toolName: tool.toolName,
      outcome: queued ? (approved ? 'manual_allow' : 'manual_reject') : (approved ? 'auto_allow' : 'auto_deny'),
      reason: queued
        ? approved ? '用户在审批卡中允许了本次操作' : '用户拒绝了本次操作'
        : approved ? decision.reason : '该操作未满足自动放行条件',
      ...(decision.riskLevel !== 'L1' ? { riskLevel: decision.riskLevel } : {}),
      ...(queued && !approved && { fingerprint }),
    });
    if (!approved && dynamicRetry) work.dynamicProbes.locked = true;
    if (approved && authorizedValidation) await this.captureValidationContent(work, authorizedValidation.actionId, tool.callId, cwd);
    return approved;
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
    const current = tasks.map(task => this.ownedTask(task.sessionId, task.id));
    const stranded = current.filter(task => pending(task) && !this.active.has(task.id));
    if (stranded.length) {
      throw new ApiError(50001, 'Worker 终态未能写入存储，已停止继续等待并暂停自动推进：' +
        stranded.map(task => task.id).join('、') + '。请检查存储可用性后重试。');
    }
    return current.map(task => this.withOutputRef(task));
  }

  getTaskOutput(ctx: OrchestratorContext, taskId: string) {
    this.assertMaster(ctx);
    return this.withOutputRef(this.ownedTask(ctx.sessionId, taskId));
  }

  readSessionHistory(ctx: OrchestratorContext, input: unknown) {
    this.assertMaster(ctx);
    return readSessionHistory(this.store, ctx.sessionId, input, ctx.signal);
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

  private async cancel(work: Work) {
    work.controller.abort();
    if (work.task.status === 'queued') {
      await this.complete(work, { status: 'cancelled', summary: null, errorMessage: null, files: [] });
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

  /** 指定轮次时只看该轮派出的 Worker；不带轮次时看整个会话。 */
  hasActiveTasks(sessionId: string, turnId?: string) {
    return [...this.active.values()].some(work => work.task.sessionId === sessionId &&
      (!turnId || work.task.parentTurnId === turnId));
  }

  usesHarness(id: HarnessId) {
    return [...this.active.values()].some(({ task }) => task.workerHarness === id || task.masterHarness === id);
  }

  /**
   * A-2 共用只读三态清理判定：严禁调用有副作用写 readyRef 的 diffWorktree()。
   * 只有目录已不存在，或归属合法且只读差异确认零改动时才允许自动删除。
   */
  private async classifyWorktreeForCleanup(
    task: StoredAgentTask,
    repo: string | null,
  ): Promise<
    | { action: 'remove' }
    | { action: 'keep_dirty'; files: AgentTaskRecord['files']; reason: string }
    | { action: 'keep_unknown'; reason: string }
  > {
    if (!task.worktreePath) return { action: 'remove' };
    if (!existsSync(task.worktreePath)) return { action: 'remove' };
    const ownership = await this.worktrees.inspectWorktreeOwnership(repo, task.worktreePath, task.worktreeBranch, {
      expectedRepoId: task.worktreeRepoId ?? null,
      expectedWorktreeId: task.worktreeInstanceId ?? null,
      expectedDetached: false,
    });
    if (!ownership.ok) return { action: 'keep_unknown', reason: ownership.reason };
    if (!task.baseTree) {
      return { action: 'keep_unknown', reason: '无法核验工作树基线，已保留工作树待人工核对' };
    }
    // 主工作区可能已移动或删除，归属核验通过时允许直接以工作树自身读取只读差异。
    const probeRepo = repo ?? ownership.repo ?? task.worktreePath;
    try {
      const preview = await this.worktrees.previewWorktree(probeRepo, task.worktreePath, task.baseTree);
      if (preview.files.length > 0) {
        return { action: 'keep_dirty', files: preview.files, reason: '工作树存在未合并改动，已保留供查看或手动丢弃' };
      }
      return { action: 'remove' };
    } catch {
      return { action: 'keep_unknown', reason: '读取工作树差异失败，已保留工作树待人工核对' };
    }
  }

  /**
   * 仅在只读判定确认工作树为空且归属合法时自动清理；
   * 含真实未合并改动或无法核验时保留目录、分支与 files 证据，不误删也不改成 discarded。
   */
  async cleanupTaskWorktreeIfEmpty(sessionId: string, taskId: string): Promise<'removed' | 'kept'> {
    const task = this.ownedTask(sessionId, taskId);
    if (!task.worktreePath || task.status === 'merged' || this.awaitingWorkerExit.has(taskId) || this.merging.has(taskId)) {
      return 'kept';
    }
    const repo = detectGitRepo(this.scope(sessionId));
    const verdict = await this.classifyWorktreeForCleanup(task, repo);
    if (verdict.action === 'remove') {
      await this.remove(task, repo);
      this.store.updateAgentTask(taskId, clearedWorktree);
      return 'removed';
    }
    if (verdict.action === 'keep_dirty' && (!task.files || task.files.length === 0)) {
      this.store.updateAgentTask(taskId, { files: verdict.files });
    }
    return 'kept';
  }

  private async remove(task: StoredAgentTask, repo: string | null) {
    if (task.worktreePath && task.worktreeBranch) {
      await this.worktrees.removeWorktree(repo, task.worktreePath, task.worktreeBranch, {
        expectedRepoId: task.worktreeRepoId ?? null,
        expectedWorktreeId: task.worktreeInstanceId ?? null,
        expectedDetached: false,
      });
    }
  }

  private scope(sessionId: string) {
    return this.store.workspace(this.store.session(sessionId).workspaceId).rootPath;
  }

  /**
   * 试改送审的只读预览：只对 CreaOne 创建的工作树有效，列出目标分支、候选范围与不带入的文件。
   * 不改动工作树、分支、登记引用或主工作区。
   */
  async draftPreview(sessionId: string, taskId: string): Promise<DraftPreview> {
    return (await this.draftState(sessionId, taskId)).preview;
  }

  /** 预览与送审共用的一次完整计算；送审在仓库锁内会用它再核对一遍。 */
  private async draftState(sessionId: string, taskId: string) {
    const task = this.ownedTask(sessionId, taskId);
    const blockers: string[] = [];
    if (task.status !== 'completed') blockers.push('只有已完成、尚未采纳的任务才能把试改送审');
    if (!task.worktreePath || !task.baseTree) blockers.push('该任务没有 CreaOne 创建的工作树，试改送审只支持受管工作树');
    const scope = this.scope(sessionId);
    const repo = scope ? detectGitRepo(scope) : null;
    if (!scope || !repo) blockers.push('主工作区仓库不可用，无法确定候选要合入的位置');
    blockers.push(...(this.options.draftBlockers?.(publicAgentTask(task)) ?? []));
    const preview: DraftPreview = {
      taskId, role: task.role, worktreeBranch: task.worktreeBranch,
      target: { repoRoot: repo ?? '', branch: null, head: null },
      files: [], additions: 0, deletions: 0, trial: { files: 0, additions: 0, deletions: 0 },
      excluded: [], blockers, canSubmit: false, previewDigest: '', previewedAt: now(),
    };
    const state = {
      preview, tree: '', agentEntries: null as Map<string, TreeEntry> | null,
      overrides: [] as AgentTaskDraft['overrides'],
    };
    if (blockers.length) return state;
    let current: Awaited<ReturnType<GitWorktrees['previewWorktree']>>;
    try {
      const [branch, head] = await Promise.all([
        git(repo!, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true }),
        git(repo!, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }),
      ]);
      preview.target = { repoRoot: repo!, branch: branch.toString('utf8').trim() || null, head: head.toString('utf8').trim() || null };
      current = await this.worktrees.previewWorktree(repo!, task.worktreePath!, task.baseTree!);
    } catch (error) {
      if (!(error instanceof ApiError) || ![40301, 40401, 50001].includes(error.code)) throw error;
      blockers.push('受管工作树已不存在或无法读取，原试改无法送审');
      return state;
    }
    const [agentEntries, currentEntries, baseEntries] = await Promise.all([
      current.agentTree ? entries(repo!, current.agentTree) : Promise.resolve(null),
      entries(repo!, current.tree),
      entries(repo!, task.baseTree!),
    ]);
    const stats = new Map(current.files.map(file => [file.filePath, { additions: file.additions, deletions: file.deletions }]));
    for (const file of classifyDraftFiles({ current: currentEntries, base: baseEntries, agent: agentEntries, stats })) {
      // 只扫描试改触碰的文本文件；Agent 原有内容在派单时已经过工具审批，不重复判定。
      if (file.origin === 'agent') continue;
      const entry = currentEntries.get(file.filePath);
      if (!entry) continue;
      let secret: string | null = null;
      try {
        const size = Number((await git(repo!, ['cat-file', '-s', entry.hash])).toString('utf8').trim());
        secret = size <= maxSecretScanBytes ? detectSecret(await git(repo!, ['cat-file', 'blob', entry.hash])) : null;
      } catch {
        secret = '无法读取文件内容以确认是否含密钥';
      }
      if (!secret) continue;
      // 试改新增的文件直接排除；试改修改的文件换回 Agent 原候选的版本，都不把疑似密钥带进候选。
      state.overrides.push({ path: file.filePath, entry: agentEntries?.get(file.filePath) ?? null });
      preview.excluded.push({ filePath: file.filePath, reason: `含疑似密钥（${secret}），未带入候选` });
    }
    // 预览清单与摘要都出自同一次读取到的树，之后的磁盘变化不进入预览。
    state.tree = current.tree;
    const candidateTree = await this.worktrees.candidateTree(repo!, current.tree, state.overrides);
    const changes = await changedFiles(repo!, task.baseTree!, candidateTree, '二进制文件，可采纳工作树版本');
    const changeStats = new Map(changes.map(file => [file.filePath, { additions: file.additions, deletions: file.deletions }]));
    state.agentEntries = agentEntries;
    preview.files = classifyDraftFiles({ current: await entries(repo!, candidateTree), base: baseEntries, agent: agentEntries, stats: changeStats });
    preview.additions = changes.reduce((sum, item) => sum + item.additions, 0);
    preview.deletions = changes.reduce((sum, item) => sum + item.deletions, 0);
    const trial = preview.files.filter(file => file.origin !== 'agent');
    preview.trial = {
      files: trial.length, additions: trial.reduce((sum, item) => sum + item.additions, 0),
      deletions: trial.reduce((sum, item) => sum + item.deletions, 0),
    };
    if (!trial.length) {
      if (preview.excluded.length) blockers.push('试改内容全部被排除，没有可送审的改动');
      else if (task.draft) {
        // 工作树被改回 Agent 原始内容：允许再送审一次，把候选换回原始内容。
        preview.note = '工作树已回到 Agent 原始改动，送审会把候选换回原始内容，之前送审的试改不再采纳。';
      } else blockers.push('工作树里没有新的试改：当前内容与 Agent 候选一致');
    }
    // 送审前按冻结的候选树重新核对声明范围：完成检查之后手工试改新写入的越界文件同样阻断送审。
    const outOfScopeFiles = findOutOfScopeFiles(changes.map(file => file.filePath), task.fileScope);
    if (outOfScopeFiles.length) {
      // 越界是最重要的阻断原因，放在首位作为送审接口返回的提示。
      blockers.unshift('候选包含超出声明文件范围的改动，不能送审：' + outOfScopeFiles.join('、'));
      if (JSON.stringify(outOfScopeFiles) !== JSON.stringify(task.outOfScopeFiles ?? [])) {
        this.store.updateAgentTask(taskId, { outOfScopeFiles });
      }
    }
    preview.blockers = blockers;
    preview.canSubmit = blockers.length === 0;
    preview.previewDigest = draftPreviewDigest({
      taskId, agentTree: current.agentTree, currentTree: current.tree, target: preview.target,
      automaticExclusions: preview.excluded.map(item => item.filePath),
    });
    return state;
  }

  /**
   * 用户确认预览后，把预览时核对过的那份内容冻结为候选并登记到任务：不移动工作树、不切分支、不提交、不推送。
   * 候选只从核对过的树对象生成，确认之后写到工作树里的内容不会进入候选，采纳时会提示重新预览。
   * 同一份预览重复提交不会生成新的候选；预览后试改或目标分支有变化时要求重新预览。
   */
  async draftSubmit(sessionId: string, taskId: string, input: DraftSubmitInput): Promise<DraftSubmitResult> {
    if (input.confirmed !== true) throw new ApiError(40001, '请先核对预览再确认送审');
    if (!/^[a-f0-9]{64}$/u.test(input.previewDigest)) throw new ApiError(40001, '预览摘要无效，请重新预览');
    const exclude = [...new Set(input.excludeFiles ?? [])];
    const same = (left: readonly string[]) => left.length === exclude.length && left.every(item => exclude.includes(item));
    /** 返回已登记的同一份候选；预览过期、无法送审或排除项无效时直接报错。 */
    const check = (
      { preview }: Awaited<ReturnType<OrchestratorEngine['draftState']>>, task: StoredAgentTask,
    ): DraftSubmitResult | undefined => {
      if (!preview.canSubmit) throw new ApiError(40001, preview.blockers[0] ?? '当前没有可送审的试改');
      if (preview.previewDigest !== input.previewDigest) {
        throw new ApiError(40901, '试改或目标分支在预览后发生了变化，请重新预览再送审');
      }
      for (const path of exclude) {
        if (!preview.files.some(file => file.filePath === path && file.excludable)) {
          throw new ApiError(40001, `「${path}」不是可以排除的试改文件，请重新预览`);
        }
      }
      const draft = task.draft;
      if (draft?.previewDigest === preview.previewDigest && same(draft.excludeFiles)) {
        return { task: publicAgentTask(task), candidateTree: draft.candidateTree, previewDigest: preview.previewDigest, reused: true };
      }
      return undefined;
    };
    const reused = check(await this.draftState(sessionId, taskId), this.ownedTask(sessionId, taskId));
    if (reused) {
      // 上次送审若在登记阶段中断，这里补登记；已登记过则不重复作废验证结果。
      const draft = this.ownedTask(sessionId, taskId).draft;
      if (draft) this.options.onDraftSubmitted?.(reused.task, draft);
      return reused;
    }
    const scope = this.scope(sessionId), repo = detectGitRepo(scope);
    if (!scope || !repo) throw new ApiError(40301, '主工作区仓库不可用，无法送审');
    if (this.merging.has(taskId) || this.discarding.has(taskId)) throw new ApiError(40301, '该工作树正在处理');
    return this.options.withRepoLock(sessionId, repo, async (): Promise<DraftSubmitResult> => {
      // 等待仓库锁期间试改、目标分支或任务状态可能又变了，锁内重新核对。
      const latest = this.ownedTask(sessionId, taskId);
      const checked = await this.draftState(sessionId, taskId);
      const again = check(checked, latest);
      if (again) return again;
      const { preview } = checked;
      const overrides: AgentTaskDraft['overrides'] = [
        ...checked.overrides,
        ...exclude.map(path => ({ path, entry: checked.agentEntries?.get(path) ?? null })),
      ];
      // 候选直接出自刚才核对过的树对象：复核之后才写到磁盘上的内容没有经过确认，不能进入候选。
      const candidateTree = await this.worktrees.candidateTree(repo, checked.tree, overrides);
      const files = await changedFiles(repo, latest.baseTree!, candidateTree, '二进制文件，可采纳工作树版本');
      if (!files.length) throw new ApiError(40001, '候选没有可送审的改动');
      await this.worktrees.markCandidate(repo, latest.worktreePath!, candidateTree);
      const draft: AgentTaskDraft = {
        candidateTree, previewDigest: preview.previewDigest, submittedAt: now(), excludeFiles: exclude, overrides,
        trialFiles: Math.max(0, preview.trial.files - exclude.length),
      };
      const result: DraftSubmitResult = {
        task: publicAgentTask(this.store.updateAgentTask(taskId, { files, draft })), candidateTree,
        previewDigest: preview.previewDigest, reused: false,
      };
      this.options.onDraftSubmitted?.(result.task, draft);
      this.store.append(sessionId, 'system', 'task_draft_submitted', { ...result, sessionId, taskId });
      this.options.publish('task_draft_submitted', { ...result, sessionId, taskId });
      return result;
    });
  }

  /**
   * 采纳前的越界复核：按冻结的真实 Diff（送审候选树，或完成时登记的 Agent 候选树）重新比对声明范围。
   * 完成时的检查之后工作树仍可能被改写；这里只认将要合入主工作区的那份内容。
   */
  private async frozenOutOfScope(task: StoredAgentTask, repo: string): Promise<string[]> {
    if (!task.fileScope?.length || !task.baseTree) return [];
    const tree = task.draft ? task.draft.candidateTree : await this.worktrees.readyTree(repo, task.worktreePath!);
    const paths = tree ? await this.worktrees.changedPaths(repo, task.baseTree, tree) : task.files.map(file => file.filePath);
    return findOutOfScopeFiles(paths, task.fileScope);
  }

  private assertWithinScope(task: StoredAgentTask, outOfScopeFiles: string[]) {
    if (!outOfScopeFiles.length) return;
    if (JSON.stringify(outOfScopeFiles) !== JSON.stringify(task.outOfScopeFiles ?? [])) {
      this.store.updateAgentTask(task.id, { outOfScopeFiles });
    }
    throw new ApiError(40301, '该任务包含超出声明文件范围的改动，已阻断采纳：' + outOfScopeFiles.join('、')
      + '。请丢弃该工作树或让主 Agent 按声明范围重新执行');
  }

  async mergeTask(sessionId: string, taskId: string, force = false,
    confirmation?: FileConflictConfirmation): Promise<MergeTaskResult> {
    const task = this.ownedTask(sessionId, taskId);
    const { worktreePath, baseTree } = task;
    if (task.status !== 'completed' || !worktreePath || !baseTree || !task.files.length) throw new ApiError(40001, '该任务没有可采纳的工作树改动');
    const scope = this.scope(sessionId), repo = detectGitRepo(scope);
    if (!scope || !repo) throw new ApiError(40301, '主工作区仓库不可用，无法采纳');
    if (this.discarding.has(taskId) || this.merging.has(taskId)) throw new ApiError(40301, '该工作树正在处理');
    this.assertWithinScope(task, task.outOfScopeFiles?.length ? task.outOfScopeFiles : []);
    this.merging.add(taskId);
    return this.options.withRepoLock(sessionId, repo, async (): Promise<MergeTaskResult> => {
      const latest = this.ownedTask(sessionId, taskId);
      if (latest.status !== 'completed') throw new ApiError(40001, '该任务已处理');
      // 锁内按冻结的真实 Diff 再核对一次，期间登记的候选或范围变化不能绕过检查。
      this.assertWithinScope(latest, await this.frozenOutOfScope(latest, repo));
      const expectedFiles = task.files.map(file => file.filePath);
      const journal = new WriteJournal(this.store, this.options.home);
      const taskCheckpoints = this.store.taskCheckpoints(sessionId, task.id);
      const latestCheckpoint = taskCheckpoints.at(-1);
      const taskJournalEntries = journal.mergeEntriesForTask(sessionId, task.parentTurnId, task.id);
      const latestAttemptEntries = latestCheckpoint
        ? taskJournalEntries.filter(entry => entry.metadata.checkpointId === latestCheckpoint.id)
        : [];
      const unverifiedRollbackFiles = latestAttemptEntries
        .filter(entry => entry.metadata.rolledBack !== true || entry.status !== 'failed' || entry.needsReview !== 0)
        .map(entry => entry.filePath);
      const rollbackVerified = Boolean(
        latestCheckpoint?.afterTree &&
        latestAttemptEntries.length > 0 &&
        unverifiedRollbackFiles.length === 0,
      );
      const previewPlan = await this.worktrees.inspectMergePlan(repo, worktreePath, baseTree, {
        scope, expectedFiles,
        ...(task.draft ? { candidate: { tree: task.draft.candidateTree, overrides: task.draft.overrides } } : {}),
      });
      const inspection = await this.options.checkpoints.inspectMergeCheckpoint({
        sessionId, taskId: task.id, repoRoot: repo, scope, expectedFiles,
        allFilesMatchTarget: previewPlan.allMatchTarget,
        rollbackVerified,
        unverifiedRollbackFiles,
      });
      // P1-1 / P1-2：若核对确认目标文件已完整落盘且仅缺少数据库凭证，只补证不再次写入磁盘（严格按 taskId 隔离日志）。
      if (inspection.action === 'reconcile_only') {
        const mergedFiles = previewPlan.files;
        const mergedFileStates = previewPlan.items.map(item => ({ ...item.expectedState }));
        const targetPaths = new Set(mergedFiles);
        const matchingWriteIds = taskJournalEntries
          .filter(entry => entry.status === 'prepared' && targetPaths.has(entry.filePath))
          .map(entry => entry.id);
        const ownership = journal.ownership(matchingWriteIds);
        const result = inspection.checkpoint.afterTree
          ? this.store.gitCheckpoints(sessionId).find(cp => cp.id === inspection.checkpoint.id)
          : await this.options.checkpoints.captureAfter(inspection.checkpoint, scope, mergedFiles, ownership);
        const checkpointId = result?.id ?? inspection.checkpoint.id;
        const existingMergedEvent = this.store.get<{ id: string }>(
          `SELECT id FROM events WHERE session_id=? AND type='task_merged' AND json_extract(payload_json,'$.taskId')=? LIMIT 1`,
          sessionId, taskId,
        );
        const updated = this.store.transaction(() => {
          for (const writeId of matchingWriteIds) journal.finish(writeId, 'applied');
          const row = publicAgentTask(this.store.updateAgentTask(taskId, { status: 'merged', mergedAt: now() }));
          if (result && !existingMergedEvent) {
            this.store.append(sessionId, 'tool', 'checkpoint_created', { sessionId, turnId: task.id, checkpoint: result });
          }
          if (!existingMergedEvent) {
            this.store.append(sessionId, 'system', 'task_merged', {
              sessionId, taskId, mergedFiles, mergedFileStates, checkpointId, task: row,
            });
          }
          return row;
        });
        if (!existingMergedEvent) {
          if (result) this.options.publish('checkpoint_created', { sessionId, turnId: task.id, checkpoint: result });
          const payload = { sessionId, taskId, mergedFiles, mergedFileStates, checkpointId, task: updated };
          this.options.publish('task_merged', payload);
        }
        try { await this.options.onTaskMerged?.(updated, mergedFiles); }
        catch { /* 采纳已经落盘；登记失败只影响验收卡，不改变合并结果。 */ }
        const branch = 'creaone/wt/' + basename(worktreePath).slice(0, 8);
        try { await this.worktrees.removeWorktree(repo, worktreePath, branch); } catch { /* 清理失败待后续重试。 */ }
        return { merged: true, task: updated, mergedFiles, mergedFileStates, checkpointId };
      }

      const stalePriorWriteIds = inspection.action === 'reuse'
        ? taskJournalEntries
          .filter(entry => entry.status === 'prepared' && expectedFiles.includes(entry.filePath))
          .map(entry => entry.id)
        : [];
      const previousCheckpointId = inspection.action === 'new_attempt' ? inspection.previousCheckpoint.id : undefined;
      const attemptKey = inspection.action === 'new_attempt' ? inspection.attemptKey : undefined;
      const checkpoint = inspection.action === 'reuse'
        ? inspection.checkpoint
        : inspection.action === 'new_attempt'
          ? await this.options.checkpoints.captureBeforeAttempt(
            sessionId, task.id, inspection.attemptKey, task.workerHarness, repo, scope, expectedFiles,
          )
          : await this.options.checkpoints.captureBefore(sessionId, task.id, task.workerHarness, repo, scope, expectedFiles);
      let checkpointId: string | undefined;
      let updated: AgentTaskRecord | undefined;
      let writeIds: string[] = [];
      let mergedFileStates: MergeFileState[] = [];
      let finalized = false;
      let writesBegun = false;
      let rollbackHandled = false;
      try {
        const mergedFiles = await this.worktrees.mergeWorktree(repo, worktreePath, baseTree, force, {
          scope, expectedFiles, confirmation,
          ...(task.draft ? { candidate: { tree: task.draft.candidateTree, overrides: task.draft.overrides } } : {}),
          prepare: plan => {
            writesBegun = true;
            writeIds = this.store.transaction(() => plan.map(item =>
              journal.prepareMerge(sessionId, task.parentTurnId, relative(scope, item.path), item.old, item.next, {
                taskId: task.id,
                checkpointId: checkpoint.id,
                ...(attemptKey ? { attemptKey } : {}),
                ...(previousCheckpointId ? { previousCheckpointId } : {}),
                ...(task.draft?.candidateTree ? { candidateTree: task.draft.candidateTree } : {}),
              })));
          },
          onRollback: report => {
            rollbackHandled = true;
            const restoredByPath = new Map(report.items.map(item => [relative(scope, item.path), item.restored]));
            journal.markMergeRolledBack(writeIds, restoredByPath);
          },
          finalize: async (files, expectedStates) => {
            mergedFileStates = expectedStates.map(state => ({ ...state }));
            const ownership = journal.ownership(writeIds);
            const result = await this.options.checkpoints.captureAfter(checkpoint, scope, files,
              ownership);
            checkpointId = result?.id;
            updated = this.store.transaction(() => {
              for (const staleId of stalePriorWriteIds) journal.finish(staleId, 'failed');
              for (const writeId of writeIds) journal.finish(writeId, 'applied');
              const row = publicAgentTask(this.store.updateAgentTask(taskId, { status: 'merged', mergedAt: now() }));
              if (result) {
                this.store.append(sessionId, 'tool', 'checkpoint_created', {
                  sessionId, turnId: task.id, checkpoint: result,
                  ...(previousCheckpointId ? { previousCheckpointId, attemptKey } : {}),
                });
              }
              this.store.append(sessionId, 'system', 'task_merged', {
                sessionId, taskId, mergedFiles: files, mergedFileStates, checkpointId, task: row,
                ...(previousCheckpointId ? { previousCheckpointId, attemptKey } : {}),
              });
              return row;
            });
            finalized = true;
            if (result) {
              this.options.publish('checkpoint_created', {
                sessionId, turnId: task.id, checkpoint: result,
                ...(previousCheckpointId ? { previousCheckpointId, attemptKey } : {}),
              });
            }
          },
        });
        const payload = {
          sessionId, taskId, mergedFiles, mergedFileStates,
          ...(checkpointId && { checkpointId }),
          ...(previousCheckpointId ? { previousCheckpointId, attemptKey } : {}),
          task: updated!,
        };
        this.options.publish('task_merged', payload);
        try { await this.options.onTaskMerged?.(updated!, mergedFiles); }
        catch { /* 采纳已经落盘；登记失败只影响验收卡，不改变合并结果。 */ }
        return { merged: true, task: payload.task, mergedFiles, mergedFileStates, ...(checkpointId && { checkpointId }) };
      } catch (error) {
        if (!finalized) {
          // 合并异常若未完成逐文件回滚核实，标记需人工核对并保留现场，禁止盲目重放合并步骤。
          if (!rollbackHandled) {
            this.store.transaction(() => {
              for (const writeId of writeIds) this.store.run("UPDATE file_writes SET needs_review=1 WHERE id=? AND status='prepared'", writeId);
            });
          }
          try {
            // 只有尚未开始任何写入（prepare 未触发）且当前工作树与 beforeTree 完全一致
            // 才允许清理；写库失败、回滚或归属不明时保留 beforeRef、库记录与写入日志。
            if (!writesBegun) {
              await this.options.checkpoints.releaseUnchanged(checkpoint, scope, expectedFiles);
            }
          } catch {
            // 清理失败不得覆盖原始合并异常。
          }
        }
        throw error;
      }
    }).finally(() => this.merging.delete(taskId));
  }

  discardTask(sessionId: string, taskId: string): Promise<DiscardTaskResult> {
    const task = this.ownedTask(sessionId, taskId);
    const active = this.discarding.get(taskId);
    if (active) return active;
    if (this.awaitingWorkerExit.has(taskId)) {
      throw new ApiError(40901, 'Worker 仍在退出，请收到退出确认后再丢弃');
    }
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

  isTaskAwaitingWorkerExit(taskId: string) {
    return this.awaitingWorkerExit.has(taskId);
  }

  /** 等待未确认退出 Worker 的延迟清理链真正完成；无待处理任务时立即返回。 */
  waitForTaskWorkerExit(taskId: string) {
    return this.awaitingWorkerExit.get(taskId) ?? Promise.resolve();
  }

  /** 只检查删除前置条件，供批量删除在开始清理前先确认所有会话。 */
  assertSessionCleanupReady(sessionId: string) {
    const tasks = this.store.agentTasks(sessionId);
    if (tasks.some(task => this.awaitingWorkerExit.has(task.id))) {
      throw new ApiError(40901, 'Worker 仍在退出，请确认退出后再删除会话或工作区');
    }
  }

  /**
   * Q01：两阶段删除预检——在开始任何不可逆清理前，先对本次全部待删会话完成
   * Worker 退出态、排队/运行中执行记录与全部工作树归属核验，杜绝部分删除。
   */
  async assertSessionsCleanupAllowed(sessionIds: string[]): Promise<void> {
    const terminalRunStatuses = new Set(['succeeded', 'failed', 'cancelled', 'skipped', 'interrupted', 'needs_review']);
    for (const sessionId of sessionIds) {
      this.assertSessionCleanupReady(sessionId);
      const rootPath = this.scope(sessionId);
      const repo = detectGitRepo(rootPath);

      const activeRun = this.store.get<{ id: string; status: string }>(
        `SELECT id, status FROM execution_runs
         WHERE session_id=? AND status IN ('pending','queued','running','waiting_approval','stopping_for_reassign')
         LIMIT 1`,
        sessionId,
      );
      if (activeRun) {
        throw new ApiError(40901, '会话仍有排队或运行中的项目任务/复验，请等待完成或取消后再删除');
      }

      const runRows = this.store.all<{
        id: string;
        status: string;
        worktreePath: string;
        worktreeBranch: string | null;
        worktreeRepoId: string | null;
        worktreeInstanceId: string | null;
      }>(
        `SELECT id, status, worktree_path AS worktreePath, worktree_branch AS worktreeBranch,
                worktree_repo_id AS worktreeRepoId, worktree_instance_id AS worktreeInstanceId
         FROM execution_runs
         WHERE session_id=? AND worktree_path IS NOT NULL`,
        sessionId,
      );
      for (const runRow of runRows) {
        if (!terminalRunStatuses.has(runRow.status)) {
          throw new ApiError(40901, '会话仍有未结束的隔离复验工作树，请等待完成后再删除');
        }
        const safeBranch = runRow.worktreeBranch && runRow.worktreeBranch.trim() ? runRow.worktreeBranch.trim() : null;
        const check = await this.worktrees.inspectWorktreeOwnership(repo, runRow.worktreePath, safeBranch, {
          expectedRepoId: runRow.worktreeRepoId ?? null,
          expectedWorktreeId: runRow.worktreeInstanceId ?? null,
          strictDirectoryOwnership: true,
          expectedDetached: !safeBranch,
          requireRepoWhenAbsent: Boolean(rootPath),
        });
        if (!check.ok) {
          throw new ApiError(40901, `会话存在归属异常或受保护的复验工作树，已保留目录与恢复记录，请人工核对后再删除：${check.reason}`);
        }
      }

      const tasks = this.store.agentTasks(sessionId);
      for (const task of tasks) {
        if (!task.worktreePath || !task.worktreeBranch) continue;
        const check = await this.worktrees.inspectWorktreeOwnership(repo, task.worktreePath, task.worktreeBranch, {
          expectedRepoId: task.worktreeRepoId ?? null,
          expectedWorktreeId: task.worktreeInstanceId ?? null,
          expectedDetached: false,
          requireRepoWhenAbsent: false,
        });
        if (!check.ok && (check.status === 'blocked' || Boolean(task.worktreeRepoId))) {
          throw new ApiError(40901, `会话存在归属异常或受保护的 Worker 工作树，已保留目录与记录，请人工核对后再删除：${check.reason}`);
        }
      }
    }
  }

  async cleanupSession(sessionId: string) {
    // Q01：单独调用 cleanupSession 时同样先完成全量只读预检，杜绝先删 Worker 后拒绝复验树。
    await this.assertSessionsCleanupAllowed([sessionId]);
    await this.abortSessionTasks(sessionId);
    await this.assertSessionsCleanupAllowed([sessionId]);
    const tasks = this.store.agentTasks(sessionId);
    const rootPath = this.scope(sessionId);
    const repo = detectGitRepo(rootPath);
    await Promise.allSettled(tasks.map(task => this.discarding.get(task.id)));
    const trees = tasks.flatMap(({ worktreePath, worktreeBranch, worktreeRepoId, worktreeInstanceId }) =>
      worktreePath && worktreeBranch
        ? [{
            repoRoot: repo,
            worktreePath,
            worktreeBranch,
            expectedRepoId: worktreeRepoId ?? null,
            expectedWorktreeId: worktreeInstanceId ?? null,
            expectedDetached: false,
          }]
        : []);
    await this.worktrees.cleanupSession(sessionId, trees, repo);
    removeSessionTaskOutputs(this.options.home, sessionId);

    // P02/Q01：仅当底层明确返回 'cleaned' 或 'already_absent' 时才清空复验记录路径，绝不将 'unverifiable' 误判为已清理。
    const runRows = this.store.all<{
      id: string;
      status: string;
      worktreePath: string;
      worktreeBranch: string | null;
      worktreeRepoId: string | null;
      worktreeInstanceId: string | null;
    }>(
      `SELECT id, status, worktree_path AS worktreePath, worktree_branch AS worktreeBranch,
              worktree_repo_id AS worktreeRepoId, worktree_instance_id AS worktreeInstanceId
       FROM execution_runs
       WHERE session_id=? AND worktree_path IS NOT NULL`,
      sessionId,
    );
    const terminalRunStatuses = new Set(['succeeded', 'failed', 'cancelled', 'skipped', 'interrupted', 'needs_review']);
    for (const runRow of runRows) {
      if (!terminalRunStatuses.has(runRow.status)) {
        throw new ApiError(40901, '会话仍有未结束的隔离复验工作树，请等待完成后再删除');
      }
      const safeBranch = runRow.worktreeBranch && runRow.worktreeBranch.trim() ? runRow.worktreeBranch.trim() : null;
      let status: 'cleaned' | 'already_absent' | 'unverifiable' | 'blocked';
      try {
        status = await this.worktrees.removeWorktree(repo, runRow.worktreePath, safeBranch, {
          expectedRepoId: runRow.worktreeRepoId ?? null,
          expectedWorktreeId: runRow.worktreeInstanceId ?? null,
          strictDirectoryOwnership: true,
          expectedDetached: !safeBranch,
          requireRepoWhenAbsent: Boolean(rootPath),
          throwOnUnverifiable: true,
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new ApiError(40901, `会话存在归属异常或受保护的复验工作树，已保留目录与恢复记录，请人工核对后再删除：${reason}`);
      }
      if (status !== 'cleaned' && status !== 'already_absent') {
        throw new ApiError(40901, '无法确认复验工作树原仓库登记已清理，已保留目录与恢复记录');
      }
      this.store.run(
        'UPDATE execution_runs SET worktree_id=NULL, worktree_path=NULL, worktree_repo_id=NULL, worktree_instance_id=NULL, updated_at=? WHERE id=?',
        now(), runRow.id,
      );
    }
    this.forgetDenials(sessionId);
  }

  /** R01：等待指定会话所有在途 discardTask 完成。 */
  async waitForSessionDiscards(sessionId: string): Promise<void> {
    const tasks = this.store.agentTasks(sessionId);
    await Promise.allSettled(tasks.map(task => this.discarding.get(task.id)));
  }

  /**
   * R01：必须在 DB 删除事务内调用——只读扫描并向 pending_worktree_cleanups 写入待清理记录，
   * 严禁触碰磁盘、引用或提前清空 execution_runs.worktree_path；事务回滚时本登记一并回滚。
   */
  enqueueSessionCleanupRecords(sessionId: string): string[] {
    const ids: string[] = [];
    const rootPath = this.scope(sessionId);
    const repo = detectGitRepo(rootPath);
    const tasks = this.store.agentTasks(sessionId);
    for (const task of tasks) {
      if (!task.worktreePath || !task.worktreeBranch) continue;
      ids.push(this.store.enqueuePendingWorktreeCleanup({
        sessionId,
        kind: 'worker_worktree',
        repoRoot: repo,
        worktreePath: task.worktreePath,
        worktreeBranch: task.worktreeBranch,
        expectedRepoId: task.worktreeRepoId ?? null,
        expectedWorktreeId: task.worktreeInstanceId ?? null,
        expectedDetached: false,
        strictDirectoryOwnership: false,
        requireRepoWhenAbsent: false,
      }));
    }
    const runRows = this.store.all<{
      id: string;
      worktreePath: string;
      worktreeBranch: string | null;
      worktreeRepoId: string | null;
      worktreeInstanceId: string | null;
    }>(
      `SELECT id, worktree_path AS worktreePath, worktree_branch AS worktreeBranch,
              worktree_repo_id AS worktreeRepoId, worktree_instance_id AS worktreeInstanceId
       FROM execution_runs
       WHERE session_id=? AND worktree_path IS NOT NULL`,
      sessionId,
    );
    for (const runRow of runRows) {
      const safeBranch = runRow.worktreeBranch && runRow.worktreeBranch.trim() ? runRow.worktreeBranch.trim() : null;
      ids.push(this.store.enqueuePendingWorktreeCleanup({
        sessionId,
        kind: 'run_worktree',
        repoRoot: repo,
        worktreePath: runRow.worktreePath,
        worktreeBranch: safeBranch,
        expectedRepoId: runRow.worktreeRepoId ?? null,
        expectedWorktreeId: runRow.worktreeInstanceId ?? null,
        expectedDetached: !safeBranch,
        strictDirectoryOwnership: true,
        requireRepoWhenAbsent: Boolean(rootPath),
        runId: runRow.id,
      }));
    }
    ids.push(this.store.enqueuePendingWorktreeCleanup({
      sessionId,
      kind: 'session_dir',
    }));
    return ids;
  }

  /**
   * R01：消费持久化清理队列；工作树项须通过完整归属核验且仅在 'cleaned' / 'already_absent' 时
   * 清空对应 execution_runs 路径并删除队列项；任何失败记录原因并保留，供解锁或重启后自动续做。
   */
  async drainPendingWorktreeCleanups(options?: {
    ids?: string[];
    cleanupCheckpointRepo?: (
      sessionId: string,
      repoRoot: string,
      options?: { expectedRepoId?: string | null; requireRepoIdentity?: boolean },
    ) => Promise<'cleaned' | 'unverifiable' | void>;
  }): Promise<{ completed: number; failed: number }> {
    const items = this.store.listPendingWorktreeCleanups(options?.ids);
    const kindOrder: Record<string, number> = {
      worker_worktree: 0,
      run_worktree: 1,
      checkpoints: 2,
      session_dir: 3,
    };
    items.sort((a, b) => (kindOrder[a.kind] ?? 9) - (kindOrder[b.kind] ?? 9));

    const checkpointCleaner = options?.cleanupCheckpointRepo ?? this.checkpointCleaner;
    let completed = 0;
    let failed = 0;
    for (const item of items) {
      try {
        if (item.kind === 'worker_worktree') {
          if (!item.worktreePath) {
            this.store.deletePendingWorktreeCleanup(item.id);
            completed += 1;
            continue;
          }
          const status = await this.worktrees.removeWorktree(item.repoRoot, item.worktreePath, item.worktreeBranch, {
            expectedRepoId: item.expectedRepoId,
            expectedWorktreeId: item.expectedWorktreeId,
            expectedDetached: item.expectedDetached,
            strictDirectoryOwnership: item.strictDirectoryOwnership,
            requireRepoWhenAbsent: item.requireRepoWhenAbsent,
            throwOnUnverifiable: true,
          });
          if (status !== 'cleaned' && status !== 'already_absent') {
            throw new ApiError(40901, `无法确认 Worker 工作树归属已清理（${status}），保留记录待续做`);
          }
          this.store.deletePendingWorktreeCleanup(item.id);
          completed += 1;
          continue;
        }
        if (item.kind === 'run_worktree') {
          if (!item.worktreePath) {
            this.store.deletePendingWorktreeCleanup(item.id);
            completed += 1;
            continue;
          }
          const status = await this.worktrees.removeWorktree(item.repoRoot, item.worktreePath, item.worktreeBranch, {
            expectedRepoId: item.expectedRepoId,
            expectedWorktreeId: item.expectedWorktreeId,
            expectedDetached: item.expectedDetached,
            strictDirectoryOwnership: item.strictDirectoryOwnership,
            requireRepoWhenAbsent: item.requireRepoWhenAbsent,
            throwOnUnverifiable: true,
          });
          if (status !== 'cleaned' && status !== 'already_absent') {
            throw new ApiError(40901, `无法确认复验工作树归属已清理（${status}），保留记录待续做`);
          }
          if (item.runId) {
            this.store.run(
              'UPDATE execution_runs SET worktree_id=NULL, worktree_path=NULL, worktree_repo_id=NULL, worktree_instance_id=NULL, updated_at=? WHERE id=?',
              now(), item.runId,
            );
          }
          this.store.deletePendingWorktreeCleanup(item.id);
          completed += 1;
          continue;
        }
        if (item.kind === 'checkpoints') {
          if (!item.repoRoot) {
            this.store.deletePendingWorktreeCleanup(item.id);
            completed += 1;
            continue;
          }
          if (!checkpointCleaner) {
            // 未装配检查点清理器时保留记录，待完整运行时启动后续做。
            continue;
          }
          const result = await checkpointCleaner(item.sessionId, item.repoRoot, {
            expectedRepoId: item.expectedRepoId,
            requireRepoIdentity: true,
          });
          if (result === 'unverifiable') {
            throw new ApiError(40901, '检查点原仓库暂离线、身份未知或与当前仓库不匹配，已保留清理记录待原仓库恢复后续做');
          }
          this.store.deletePendingWorktreeCleanup(item.id);
          completed += 1;
          continue;
        }
        if (item.kind === 'session_dir') {
          if (this.store.hasPendingWorktreeCleanupItems(item.sessionId, ['worker_worktree', 'run_worktree'])) {
            continue;
          }
          this.worktrees.cleanupEmptySessionDir(item.sessionId);
          this.store.deletePendingWorktreeCleanup(item.id);
          completed += 1;
        }
      } catch (error) {
        const message = apiError(error).message;
        this.store.recordPendingWorktreeCleanupError(item.id, message);
        console.warn('[Orchestrator] 持久化工作树清理暂未完成，已保留记录待重试或重启续做', {
          cleanupId: item.id,
          sessionId: item.sessionId,
          kind: item.kind,
          worktreePath: item.worktreePath,
          error: message,
        });
        failed += 1;
      }
    }
    return { completed, failed };
  }

  async recoverInterruptedTasks() {
    for (const task of this.store.interruptedAgentTasks()) {
      const repo = detectGitRepo(this.scope(task.sessionId));
      const wasActive = task.status === 'queued' || task.status === 'running';
      let cleanupError: string | undefined;
      let removedWorktree = false;
      let keepReason: string | undefined;
      let recoveredFiles: AgentTaskRecord['files'] = task.files ?? [];
      if (task.worktreePath) {
        const verdict = await this.classifyWorktreeForCleanup(task, repo);
        if (verdict.action === 'remove') {
          try {
            await this.remove(task, repo);
            removedWorktree = true;
          } catch (error) {
            cleanupError = apiError(error).message;
          }
        } else if (verdict.action === 'keep_dirty') {
          recoveredFiles = verdict.files;
          keepReason = verdict.reason;
        } else {
          keepReason = verdict.reason;
        }
      } else {
        try {
          await this.worktrees.removeTaskRemainder(repo, task.sessionId, task.id);
          removedWorktree = true;
        } catch (error) {
          cleanupError = apiError(error).message;
        }
      }
      this.store.transaction(() => {
        if (wasActive) {
          const message = cleanupError ?? (keepReason ? `运行时退出，派单任务已中止；${keepReason}` : '运行时退出，派单任务已中止');
          const record = this.store.updateAgentTask(task.id, {
            status: 'cancelled',
            errorMessage: message,
            finishedAt: now(),
            files: recoveredFiles,
            ...(removedWorktree && !cleanupError && clearedWorktree),
          });
          this.store.append(task.sessionId, 'tool', 'task_completed', this.turnEvent(record));
          return;
        }
        // 已终态（completed/failed/cancelled）任务严禁覆写状态与已有改动证据，保证恢复幂等。
        if (removedWorktree && !cleanupError) {
          this.store.updateAgentTask(task.id, clearedWorktree);
        } else if (keepReason && (!task.files || task.files.length === 0) && recoveredFiles.length > 0) {
          this.store.updateAgentTask(task.id, { files: recoveredFiles });
        }
      });
    }
    // R01：启动恢复时自动续做已提交删除事务但因锁冲突或崩溃遗留的工作树/检查点清理记录。
    await this.drainPendingWorktreeCleanups();
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.active.values()].map(work => this.cancel(work)));
    await Promise.allSettled(this.discarding.values());
  }
}
