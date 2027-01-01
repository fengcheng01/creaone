import { assessRemoteMcp } from './mcp-risk.ts';
import { abortableStream, awaitWithAbort } from './abortable.ts';
import { FastshRuntime, type FastshExecutionMetadata } from './fastsh.ts';
import type { PromptCacheDiagnosticsStore } from './prompt-cache-diagnostics.ts';
import type { ContextDeliveryTracker } from './context-delivery.ts';
import type { TaskBudgetContext, TaskBudgetLedger, TaskBudgetReservation } from './task-budget.ts';
import {
  countFastshCommands, fastshBatchOutcome, fastshReportedDurationMs, parseFastshToolCall,
} from '../tools/fastsh-protocol.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { generateText, jsonSchema, streamText, tool } from 'ai';
import type { FlexibleSchema, ModelMessage, ToolSet } from 'ai';
import { extname, join, relative, resolve } from 'node:path';
import { classifyHostTarget } from '../platform/loopback.ts';
import { fileInfo, hostHomeDirectory, resolveHostPath, within, workspacePath } from '../platform/paths.ts';
import { emptyBodySchema, mcpUpsertSchema, NATIVE_HARNESS, projectActionInputSchema } from '../shared/contract.ts';
import { botScheduleResultReportSchema } from '../shared/bot-schedule-result.ts';
import type {
  ArtifactPreviewPayload, AttachmentMeta, BrowserActionReceipt, StreamEvents, CompactSessionResult, HistoryEvent, Input,
  MessageReplyReference, ProjectActionId, ProjectActionResult, Publish, Risk, Role, Session, SessionStats, Snapshot, ToolMcpMeta,
  WorkspaceProjectActionsConfig,
} from '../shared/contract.ts';
import { ApiError, apiError, classifyProviderError, classifyTurnError, toolFailureSummary } from '../shared/errors.ts';
import { evaluateTurnSettlement } from './harnesses/turn-outcome.ts';
import type { Store } from '../storage/db.ts';
import type { CommitTurnEventItem } from '../storage/database-write-worker.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { Snapshots } from '../storage/snapshots.ts';
import { browserTools } from '../tools/browser-tools.ts';
import { buildDesktopExecutionTrace, desktopTools } from '../tools/desktop-tools.ts';
import { isComputerUseTool } from '../../common/computer-use.ts';
import type { DesktopControlManager } from '../integrations/computer-use/manager.ts';
import { FileTools, fsInputs, isSensitiveWorkspaceFile } from '../tools/fs-tools.ts';
import { redactMcpInput } from '../tools/mcp-manager.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import type { McpManager } from '../tools/mcp-manager.ts';
import {
  editPptx, exportPptx, exportSpreadsheet, exportWord, formatDocx, inspectDocx, inspectPptx, inspectSpreadsheet,
  isOfficeFile, officeInputs, readDocument, readDocumentBytes, readSpreadsheet, updateSpreadsheet, verifyDocx,
} from '../tools/office-tools.ts';
import {
  executeProjectAction,
  isNpmProjectAction,
  npmProjectActionContext,
  projectActionResult
} from '../tools/project-actions.ts';
import type { ProjectActionExecutor } from '../tools/project-actions.ts';
import { assessShellCommand, runShell, shellInput } from '../tools/shell-tool.ts';
import type { BrowserManager } from './browser-manager.ts';
import { defaultWorkBrowserGuidance, workBrowserPreference } from './browser-preference.ts';
import {
  checkWorkBrowserToolAllowed, formatTaskBrowserRouteGuidance, hasTaskBrowserRouteConstraint,
  resolveTaskBrowserRoute, SessionBrowserRouteStore, type TaskBrowserRoute,
} from './browser-route.ts';
import type { AttachmentStore } from './attachments.ts';
import {
  buildImageParts, buildPromptText, defaultAttachmentPrompt, normalizeAttachments, pathAttachment, unsupportedImagePrompt,
} from './attachment-prompt.ts';
import type { ImageAttachment, TextAttachment } from './attachment-prompt.ts';
import type { HarnessTurnCallbacks, HarnessTurnRequest, HarnessUsage } from './harnesses/types.ts';
import { buildAssistantIdentityContext, buildAssistantMemoryContext, buildMemoryContext } from './memory-context.ts';
import { reasoningProviderOptions, resolveDefaultMaxOutputTokens } from './models.ts';
import { resolveSkillPrompt } from './skill-prompt.ts';
import { createLoadSkillToolSpec, LOAD_SKILL_TOOL_NAME, SkillOutputBudget } from './skill-tools.ts';
import type { LoadedSkillNotice, Skill } from '../shared/contract.ts';
import { resolveToolGroups } from './tool-groups.ts';
import type { Models, ModelRequestSlotKind, ModelSelection } from './models.ts';
import { orchestratorTools } from './orchestrator-mcp.ts';
import { operationFingerprint, pathKey, treePathKey } from './autonomous-collaboration.ts';
import type { OrchestratorContext, OrchestratorEngine } from './orchestrator.ts';
import { ApprovalTimeoutError, persistentPermissionGate } from './permission-gate.ts';
import type { PermissionGate } from './permission-gate.ts';
import type { TaskUsageTracker } from './task-usage.ts';
import { runSubagent, subagentInput } from './subagent-runner.ts';
import { readSessionHistory, sessionHistoryDescription, sessionHistorySchema } from './session-history.ts';
import {
  collectStepStats, throughputStats, turnAverageStats, TurnDiagnosticsMeter, TurnPerformanceMeter, validTokens, type ToolTiming,
} from './telemetry.ts';
import { normalizeAiSdkStepUsage } from './usage-normalize.ts';
import { classifyTaskProfile, type TaskProfile } from './execution-policy.ts';
import { cacheableStaticFileReadTools, TurnProgressGuard, TurnReadCache } from './progress-guard.ts';
import { removePathWhenReleased } from '../platform/process.ts';
import { formatOrchestrationPrompt } from './workflow-pipeline.ts';
import { sliceWorkflowAttachmentText, WorkflowAttachmentTextCache } from './workflow-attachment-cache.ts';
import { filterCurrentWorkflowReports } from './workflow-report-history.ts';
import {
  COMPACTION_SYSTEM_PROMPT, estimateCompactionInputTokens, shouldCompactHistory, summaryInputFits, summaryPrefix,
  supplementSummaryText, uncompressedMessages,
} from './history-messages.ts';
import { TurnCommandLogs } from './command-log.ts';
import { projectToolResultForBudget } from './tool-result-projection.ts';
import { taskBoundary } from './task-state-recovery.ts';
import { BackgroundSummarizer } from './background-summary.ts';
import {
  type CommandSource, type FootprintInput, type SingleRequestWindowSpec,
  estimateRequestFootprint, footprintExperiment, inputWindow, requestFootprints, resolveSingleRequestBudget, toolDefinitionCost,
} from './request-footprint.ts';
import { selectNativeModel } from './prompt-budget.ts';
import { estimateTokens } from '../../common/token-estimate.ts';
import { decideWorkerApproval, dynamicProbeGuidance } from './worker-approval.ts';
import type { DynamicProbeGuidance, WorkerValidationGrant } from './worker-approval.ts';
import { matchValidationGrant, validationGrantConfigDigest } from './validation-grant.ts';
import {
  assistantToolSpecs,
  type AssistantToolController,
  type AssistantToolContext,
} from './assistant-tools.ts';

const metricsIntervalMs = 300;
type ProviderOptionsMap = Record<string, Record<string, unknown>>;

const executionTrace = Symbol('creaone.execution');

function attachExecution<T extends object>(output: T, execution: FastshExecutionMetadata): T {
  Object.defineProperty(output, executionTrace, { value: execution, enumerable: false, configurable: true });
  return output;
}

function outputExecution(output: unknown): FastshExecutionMetadata | undefined {
  return output && typeof output === 'object'
    ? (output as Record<PropertyKey, unknown>)[executionTrace] as FastshExecutionMetadata | undefined
    : undefined;
}

/** 合并各协议选项；保留所有非空 provider，并对同一 provider 的字段做浅合并。 */
function mergeProviderOptions(...sources: Array<ProviderOptionsMap | undefined>): ProviderOptionsMap | undefined {
  const merged: ProviderOptionsMap = {};
  for (const source of sources) {
    for (const [provider, options] of Object.entries(source ?? {})) {
      if (!options || typeof options !== 'object' || Array.isArray(options)) continue;
      merged[provider] = { ...(merged[provider] ?? {}), ...options };
    }
  }
  return Object.keys(merged).length ? merged : undefined;
}

/** 终态收口兜底：主 Agent 准备结束但本轮仍有后台 Worker 时注入的提醒，每轮最多一次。 */
const unfinishedTasksReminder = '本轮仍有后台 Worker 在排队或运行，派单成功不等于任务完成。请先调用 orchestrator_wait_tasks 等待终态，'
  + '并用 orchestrator_get_task_output 核对每个任务的真实状态、摘要、文件差异与失败原因后再汇总；不再需要的任务请显式 orchestrator_cancel_task。';
const readableTextExtensions = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl', '.xml', '.yaml', '.yml', '.log',
  '.java', '.kt', '.kts', '.groovy', '.gradle', '.properties', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.sql', '.html', '.htm', '.css', '.scss',
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
]);

function isReadableTextAttachment(name: string, mime: string) {
  return mime.toLowerCase().startsWith('text/') ||
    /^(?:application\/(?:json|xml|javascript|x-yaml|yaml|toml))$/iu.test(mime) ||
    readableTextExtensions.has(extname(name).toLowerCase());
}

/** 按文件实际格式提取可读正文；压缩文档和 PDF 不再被当作 UTF-8 文本直接解码。 */
export async function extractReadableAttachmentText(
  { bytes, name, mime }: { bytes: Buffer; name: string; mime: string },
  signal?: AbortSignal,
) {
  const extension = extname(name).toLowerCase();
  if (extension === '.docx' || extension === '.pdf') {
    const document = await readDocumentBytes(bytes, extension, 1_000_000, signal);
    return { text: document.text, extractedTruncated: document.truncated };
  }
  if (isReadableTextAttachment(name, mime)) return { text: bytes.toString('utf8'), extractedTruncated: false };
  throw new ApiError(40001,
    '该附件格式不能按文本读取。read_workflow_attachment 仅支持纯文本、.docx 和 .pdf；其他格式请使用对应专用工具或工作区程序');
}

interface Turn {
  closed?: boolean;
  abortedAt?: number;
  commandSources?: Map<string, CommandSource>;
  commandLogs?: TurnCommandLogs;
  resultEvents?: Map<string, string>;
  resultWrites?: Map<string, Promise<string>>;
  answerStart?: number;
  outputPosition?: () => { textOffset: number; reasoningOffset: number } | undefined;
  session: Session;
  turnId: string;
  controller: AbortController;
  executionController: AbortController;
  executionSignal: AbortSignal;
  inFlightTools: Set<Promise<unknown>>;
  inFlightWritableTools?: Set<Promise<unknown>>;
  subagents: Set<Promise<unknown>>;
  subagentController: AbortController;
  projectActions: Set<Promise<unknown>>;
  orchestration?: NativeTurnOptions['orchestration'];
  /** 路由层本轮 claim 的交接项；确认送达前结束时须随终态原子释放。 */
  handoffSelectionIds?: string[];
  /** 模型输入已确认送达：后续终态不得把已送达交接项释放回待核对。 */
  deliveredConfirmed?: boolean;
  permissionCap?: 'read_only';
  botId?: string;
  worker?: NonNullable<HarnessTurnRequest['worker']> & { callbacks: HarnessTurnCallbacks };
  /** 当前主模型请求占用供应商名额；工具等待后台结果时主动归还，下一步再重新获取。 */
  releaseModelSlot?: () => void;
  /** 本步电脑操作截图的句柄；画面只在紧随其后的那次模型请求中临时提供。 */
  desktopScreenshots?: string[];
  /** 本轮任务分级与办公子意图（纯确定性判定，零额外模型请求）。 */
  taskProfile?: TaskProfile;
  /** 本轮冻结的任务级浏览器路由。 */
  browserRoute?: TaskBrowserRoute;
  /** 本轮/会话上下文已加载技能指纹映射与对象（用于去重与多技能协同）。 */
  loadedSkillFingerprints?: Map<string, string>;
  loadedSkills?: Skill[];
  skillBudget?: SkillOutputBudget;
  extraEnabledPluginIds?: Set<string>;
  onSkillLoaded?: (notice: LoadedSkillNotice) => void;
  /** 本轮无进展循环/失败收敛守卫与只读缓存。 */
  progressGuard?: TurnProgressGuard;
  readCache?: TurnReadCache;
  diagnostics?: TurnDiagnosticsMeter;
  /** 本轮所属逻辑任务预算上下文，供主循环与子代理统一记账。 */
  budgetContext?: TaskBudgetContext;
  /** 本轮待注入模型的结构化进度提醒或收敛停止原因。 */
  pendingProgressNotices?: string[];
  progressStopReason?: string;
  /** 本轮隔离临时目录（惰性创建，轮次结束后统一清理）。 */
  tempDir?: string;
  /** 本轮解析出的有效模型窗口规格（原始连接能力），供子代理与 Worker 复用。 */
  modelSpec?: SingleRequestWindowSpec;
}

type ValidationGrantExecution = {
  grant: WorkerValidationGrant;
  config: WorkspaceProjectActionsConfig;
  projectRoot: string;
};

const DEFAULT_CLEANUP_GRACE_MS = 8_000;

/** 有界等待收尾任务；超过宽限期立即返回未退出项，避免挂死的回调拖垮主循环退出。 */
export async function awaitBoundedCleanup(
  items: Iterable<Promise<unknown>>,
  graceMs = DEFAULT_CLEANUP_GRACE_MS,
): Promise<{ timedOut: boolean; pending: Promise<unknown>[] }> {
  const list = [...items];
  if (!list.length) return { timedOut: false, pending: [] };
  const active = new Set<Promise<unknown>>(list);
  const tracked = list.map(promise => promise.then(
    () => { active.delete(promise); },
    () => { active.delete(promise); },
  ));
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    Promise.allSettled(tracked).then(() => false),
    new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(true), Math.max(0, graceMs));
      timer.unref();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return { timedOut, pending: timedOut ? [...active] : [] };
}

interface ActiveTurn {
  turnId: string;
  acceptsInstruction: (input: Input<'message'>) => boolean;
  controller: AbortController;
  task: Promise<void>;
}

export interface NativeTurnOptions {
  turnId?: string;
  controller?: AbortController;
  /** 路由层受理本轮的单调时钟起点；含预检但不含此前持久排队。 */
  startedAt?: number;
  /** 消息在队列中的实际等待；仅用于诊断，直接发送时为 0。 */
  queueWaitMs?: number;
  /** 路由层已投影的轻量历史，避免内置轮次再次读取完整工具日志。 */
  history?: HistoryEvent[];
  /** 路由层已通过写入 Worker 原子提交的会话与用户消息，跳过重复同步事务。 */
  precommitted?: { session: Session; userEventId: string };
  onAccept?: (message: Omit<StreamEvents['user_message'], 'sessionId'>) => void;
  handoffPrefix?: string;
  beforeTurn?: () => Promise<string | undefined>;
  afterTurn?: (controls?: { deferCheckpoint?: boolean }) => Promise<void>;
  /** 上游真正返回首个有效响应或工具事件后确认送达。 */
  onDelivered?: () => void;
  /** 普通聊天的编排上下文；guidance 是按本轮冻结快照组装的协同指引（单 Agent 模式为边界说明）。 */
  orchestration?: { engine: OrchestratorEngine; context: OrchestratorContext; guidance?: string };
  permissionCap?: 'read_only';
  /** 仅服务端内部传入：当前执行 Run 关联的 Bot ID，优先于会话静态绑定。 */
  botId?: string;
  /** 冻结的隔离工作树目录（复验/定时审查）；省略时沿用工作空间根路径。 */
  cwd?: string;
  /** 仅服务端内部传入：附加系统指引（例如圆桌讨论阶段规则），绝不写入用户消息正文。 */
  systemAppend?: string;
  /** 本轮用户引用的历史消息，随 user_message 持久化用于 UI 引用条与后续回放。 */
  replyTo?: MessageReplyReference;
  /** 引用上下文模板，仅在本轮模型输入前前置，不写入事件正文。 */
  replyContext?: string;
  /** 本轮所属逻辑任务预算上下文，由 SessionRouter 统一解析并注入。 */
  budgetContext?: TaskBudgetContext;
  /** 路由层本轮 claim 的交接项 ID；未确认送达时由终态事务负责三态结算。 */
  handoffSelectionIds?: string[];
}

type ToolAssessment = {
  riskLevel: Risk;
  commandOrPath: string;
  outsideWorkspace?: boolean;
  guardrail?: 'none' | 'hard_deny' | 'force_confirm';
  guardrailReason?: string;
  allowSession?: boolean;
  grantDirectory?: string;
  sessionGrantLabel?: string;
  compoundOnly?: boolean;
  workerSafeCompound?: 'read_only' | 'workspace';
  executesProjectCode?: boolean;
  blockedReason?: string;
  commandCount?: number;
  normalizedInput?: Record<string, unknown>;
};

class WorkerGuidanceError extends ApiError {
  readonly guidance: DynamicProbeGuidance & { lockedAfterRejection?: boolean };

  constructor(guidance: DynamicProbeGuidance & { lockedAfterRejection?: boolean }) {
    super(40301, guidance.reason);
    this.guidance = guidance;
  }
}

function truncateForTokens(text: string, budget: number) {
  if (budget <= 0) return '';
  if (estimateTokens(text) <= budget) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(text.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return low ? text.slice(0, low) + '…' : '';
}

const essentialToolNames = new Set([
  'list_dir', 'search_files', 'search_text', 'read_file', 'patch_file', 'write_file', 'run_shell',
  'read_session_history', 'run_project_action', LOAD_SKILL_TOOL_NAME,
  'orchestrator_list_agents', 'orchestrator_dispatch_task', 'orchestrator_wait_tasks',
  'orchestrator_get_task_output', 'orchestrator_cancel_task',
]);

/** 小窗口先移除预览、MCP、浏览器等可选工具，再拿剩余预算裁剪历史。 */
function fitToolsToBudget(tools: ToolSet, budget: number): ToolSet {
  if (toolDefinitionCost(tools) <= budget) return tools;
  const fitted = { ...tools };
  for (const name of Object.keys(fitted)) {
    if (!essentialToolNames.has(name)) delete fitted[name];
  }
  return fitted;
}

function fitHistoryToBudget(history: ReturnType<typeof uncompressedMessages>, budget: number,
  active: ReadonlySet<number>) {
  const selected = new Map<number, typeof history[number]>();
  const goals = history.filter(item => item.role === 'user' && active.has(item.seq));
  const marker = '[系统说明] 部分历史未包含在本次请求中，按需用 read_session_history 回查。';
  let remaining = budget - estimateTokens(marker);
  if (remaining < 0) return [];
  const framingAllowance = 8;
  const keep = (item: typeof history[number], allowance: number) => {
    const roomLimit = allowance - framingAllowance;
    if (selected.has(item.seq) || roomLimit < 8) return;
    let content = item.content;
    if (estimateTokens(content) > roomLimit) {
      const tag = '…[节选 #' + item.seq + ']…';
      const room = roomLimit - estimateTokens(tag) - 2;
      if (room < 8) return;
      const front = truncateForTokens(content, Math.floor(room / 2));
      const tail = Array.from(content).slice(-Math.floor(room / 2)).join('');
      content = front + tag + tail;
    }
    const cost = estimateTokens(content) + framingAllowance;
    if (cost > remaining) return;
    selected.set(item.seq, { ...item, content });
    remaining -= cost;
  };
  if (goals.length) {
    const latest = goals.at(-1)!;
    if (goals.length > 1) keep(latest, Math.max(Math.floor(remaining / 3),
      remaining - estimateTokens(goals[0].content) - 24));
    keep(goals[0], Math.max(Math.floor(remaining / 4), Math.min(estimateTokens(goals[0].content), remaining - 24)));
    for (const goal of goals.slice(1, -1).reverse()) keep(goal, remaining - 24);
  }
  const recentProgress = history.filter(item => item.role === 'assistant' && active.has(item.seq)).slice(-2).reverse();
  for (const item of recentProgress) keep(item, remaining);
  for (let index = history.length - 1; index >= 0 && remaining > 0; index--) {
    const item = history[index];
    if (item.role === 'user' && !active.has(item.seq)) continue;
    keep(item, remaining);
  }
  return Array.from(selected.values()).sort((left, right) => left.seq - right.seq);
}

function historyOmissionMarker(history: readonly { seq: number }[], visible: ReadonlySet<number>, lookup: boolean) {
  const omitted = history.map(item => item.seq).filter(seq => !visible.has(seq));
  if (!omitted.length) return '';
  const ranges: string[] = [];
  let start = omitted[0];
  let end = start;
  const pushRange = () => ranges.push(start === end ? '#' + start : '#' + start + '–#' + end);
  for (const seq of omitted.slice(1)) {
    if (seq === end + 1) {
      end = seq;
      continue;
    }
    pushRange();
    start = end = seq;
  }
  pushRange();
  const refs = ranges.length > 12 ? ranges.slice(0, 11).join('、') + ' 等 ' + ranges.length + ' 段' : ranges.join('、');
  return lookup
    ? `[系统说明] 部分历史未完整包含在本次请求中，按需用 read_session_history 回查序号 ${refs}。`
    : `[系统说明] 部分历史未完整包含在本次请求中（序号 ${refs}），当前环境没有历史回查工具。`;
}


/** 仅将已过期的桌面控件树观察结果折叠为紧凑摘要，完整保留 desktop_read 的多页结构化业务数据。 */
export function collapseStaleDesktopObservations(messages: ModelMessage[]): void {
  const obsRefs: Array<{ msgIndex: number; partIndex: number }> = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== 'tool' || !Array.isArray(msg.content)) continue;
    for (let j = 0; j < msg.content.length; j++) {
      const part = msg.content[j];
      if (part.type !== 'tool-result') continue;
      if (!['desktop_observe', 'desktop_act', 'desktop_wait'].includes(part.toolName)) continue;
      const out = part.output as { value?: unknown } | undefined;
      const payload = (out && typeof out === 'object' && 'value' in out ? out.value : out) as Record<string, unknown> | undefined;
      const inner = payload && typeof payload === 'object' && 'output' in payload ? payload.output as Record<string, unknown> | undefined : payload;
      if (!inner || typeof inner !== 'object') continue;
      const hasElements = Array.isArray(inner.elements) && inner.elements.length > 0;
      const obs = inner.observation as Record<string, unknown> | undefined;
      const hasNestedElements = Boolean(obs && Array.isArray(obs.elements) && obs.elements.length > 0);
      if (hasElements || hasNestedElements) {
        obsRefs.push({ msgIndex: i, partIndex: j });
      }
    }
  }
  for (let k = 0; k < obsRefs.length - 1; k++) {
    const { msgIndex, partIndex } = obsRefs[k];
    const msg = messages[msgIndex];
    if (!Array.isArray(msg.content)) continue;
    const part = msg.content[partIndex];
    if (part.type !== 'tool-result') continue;
    const out = part.output as { type?: string; value?: unknown } | undefined;
    const isWrapped = Boolean(out && typeof out === 'object' && 'value' in out);
    const rootVal = (isWrapped ? out!.value : out) as Record<string, unknown>;
    const hasOuterOutput = Boolean(rootVal && typeof rootVal === 'object' && 'output' in rootVal && typeof rootVal.output === 'object' && rootVal.output !== null);
    const inner = (hasOuterOutput ? rootVal.output : rootVal) as Record<string, unknown>;
    const nextInner: Record<string, unknown> = { ...inner };
    if (Array.isArray(inner.elements)) {
      nextInner.elements = [];
      nextInner.collapsedElementCount = inner.elements.length;
      nextInner.collapsedNote = '较早观察的控件数组已折叠，请使用最新观察的 observationId 与 elements';
    }
    if (inner.observation && typeof inner.observation === 'object') {
      const obs = inner.observation as Record<string, unknown>;
      if (Array.isArray(obs.elements)) {
        nextInner.observation = {
          ...obs,
          elements: [],
          collapsedElementCount: obs.elements.length,
          collapsedNote: '较早观察的控件数组已折叠，请使用最新观察的 observationId 与 elements',
        };
      }
    }
    const nextRoot = hasOuterOutput ? { ...rootVal, output: nextInner } : nextInner;
    const nextContent = [...msg.content];
    nextContent[partIndex] = {
      ...part,
      output: (isWrapped ? { type: (out?.type ?? 'json') as 'json', value: nextRoot } : nextRoot) as typeof part.output,
    };
    messages[msgIndex] = { ...msg, content: nextContent } as ModelMessage;
  }
}

export class AgentLoop {
  private readonly store: Store;
  private readonly writer?: DatabaseWriter;
  private readonly snapshots: Snapshots;
  private readonly models: Models;
  private readonly publish: Publish;
  private readonly mcp?: McpManager;
  private readonly fastsh?: FastshRuntime;
  private readonly browser?: BrowserManager;
  private readonly projectActionExecutor?: ProjectActionExecutor;
  private readonly attachments?: AttachmentStore;
  private readonly active = new Map<string, ActiveTurn>();
  /** 已结束轮次中尚未退出的写工具：同一会话在其真正退出前拒绝开启新的写入轮次。 */
  private readonly orphanedWrites = new Map<string, Set<Promise<unknown>>>();

  private trackAbort(turn: Turn) {
    const mark = () => { turn.abortedAt ??= Date.now(); };
    if (turn.executionSignal.aborted) mark();
    else turn.executionSignal.addEventListener('abort', mark, { once: true });
  }

  /** 收尾宽限从取消发生时刻起计时，避免取消后先执行其他步骤再重复等待完整宽限期。 */
  private remainingCleanupGrace(turn: Turn) {
    if (turn.abortedAt === undefined) return this.cleanupGraceMs;
    return Math.max(0, this.cleanupGraceMs - (Date.now() - turn.abortedAt));
  }
  private readonly pendingTurnTempCleanups = new Set<Promise<void>>();
  private readonly compactions = new Map<string, Promise<CompactSessionResult>>();
  private readonly backgroundSummaries: BackgroundSummarizer;
  private readonly shutdown = new AbortController();
  private readonly dynamicProbeAttempts = new Map<string, { seen: Set<string>; locked: boolean }>();
  private readonly browserRoutes = new SessionBrowserRouteStore();
  readonly gate: PermissionGate;
  readonly usage?: TaskUsageTracker;
  private readonly takeInstruction?: (sessionId: string, turnId: string) => string | undefined;
  private readonly desktop?: DesktopControlManager;
  private readonly removeTurnTempDir: (path: string) => Promise<void>;
  private readonly assistantTools?: AssistantToolController;
  readonly budgetLedger?: TaskBudgetLedger;
  readonly prefixDiagnostics?: PromptCacheDiagnosticsStore;
  readonly contextDelivery?: ContextDeliveryTracker;
  private resolveSharedSelection?: (connectionId: string, modelId?: string) => ModelSelection;

  setSharedSelectionResolver(resolver: (connectionId: string, modelId?: string) => ModelSelection) {
    this.resolveSharedSelection = resolver;
  }

  constructor(store: Store, snapshots: Snapshots, models: Models, publish: Publish, mcp?: McpManager, browser?: BrowserManager,
    projectActionExecutor?: ProjectActionExecutor, gate?: PermissionGate, attachments?: AttachmentStore, usage?: TaskUsageTracker,
    takeInstruction?: (sessionId: string, turnId: string) => string | undefined, writer?: DatabaseWriter,
    desktop?: DesktopControlManager, removeTurnTempDir?: (path: string) => Promise<void>,
    assistantTools?: AssistantToolController, budgetLedger?: TaskBudgetLedger, prefixDiagnostics?: PromptCacheDiagnosticsStore,
    contextDelivery?: ContextDeliveryTracker) {
    this.takeInstruction = takeInstruction;
    this.usage = usage;
    this.store = store;
    this.writer = writer;
    this.snapshots = snapshots;
    this.models = models;
    this.publish = publish;
    this.mcp = mcp;
    this.fastsh = mcp ? new FastshRuntime({ mcp, store }) : undefined;
    this.browser = browser;
    this.desktop = desktop;
    this.removeTurnTempDir = removeTurnTempDir ?? removePathWhenReleased;
    this.assistantTools = assistantTools;
    this.budgetLedger = budgetLedger;
    this.prefixDiagnostics = prefixDiagnostics;
    this.contextDelivery = contextDelivery;
    this.projectActionExecutor = projectActionExecutor;
    this.attachments = attachments;
    this.gate = gate ?? persistentPermissionGate(store, publish, undefined, writer);
    this.backgroundSummaries = new BackgroundSummarizer({ store, models, signal: this.shutdown.signal, budgetLedger });
  }

  private appendEvent(sessionId: string, role: Role, type: string, payload: object): string {
    if (this.writer) return this.writer.enqueueAppend(sessionId, role, type, payload).eventId;
    return this.store.append(sessionId, role, type, payload);
  }

  private appendToolResult(turn: Turn, result: { callId: string }) {
    const sessionId = turn.session.id;
    const write = this.writer?.enqueueAppend(sessionId, 'tool', 'tool_result', result);
    const eventId = write?.eventId ?? this.store.append(sessionId, 'tool', 'tool_result', result);
    if (write) (turn.resultWrites ??= new Map()).set(eventId, write.persisted);
    (turn.resultEvents ??= new Map()).set(result.callId, eventId);
    return eventId;
  }

  private acquireModelRequestSlot(providerId: string, kind: ModelRequestSlotKind, signal: AbortSignal) {
    const acquire = (this.models as Partial<Pick<Models, 'acquireRequestSlot'>>).acquireRequestSlot;
    return acquire
      ? acquire.call(this.models, providerId, kind, signal)
      : Promise.resolve(() => {});
  }

  isActive(sessionId: string) {
    return this.active.has(sessionId) || this.compactions.has(sessionId);
  }

  /** 已终止轮次的写工具是否仍未退出；外层据此延迟释放工作区互斥。 */
  hasOrphanedWrites(sessionId: string) {
    return Boolean(this.orphanedWrites.get(sessionId)?.size);
  }

  /** 只观察已登记的迟到写工具结算，不阻塞用户可见终态，也不改变轮次结果。 */
  waitForOrphanedWrites(sessionId: string) {
    const pending = this.orphanedWrites.get(sessionId);
    if (!pending?.size) return Promise.resolve();
    return Promise.allSettled([...pending]).then(() => undefined);
  }

  private inspectDynamicProbe(taskId: string, command: string) {
    const guidance = dynamicProbeGuidance(command);
    if (!guidance) return undefined;
    const state = this.dynamicProbeAttempts.get(taskId) ??
      { seen: new Set<string>(), locked: false };
    this.dynamicProbeAttempts.set(taskId, state);
    if (state.locked) {
      throw new WorkerGuidanceError({
        ...guidance,
        lockedAfterRejection: true,
        reason: '用户已拒绝本次任务中的动态探查命令。请改用结构化只读工具，不能通过改变变量名或拼接方式重复申请同一类探查。',
      });
    }
    const digest = createHash('sha256').update(command).digest('hex');
    if (!state.seen.has(digest)) {
      state.seen.add(digest);
      throw new WorkerGuidanceError(guidance);
    }
    return true;
  }

  private lockDynamicProbes(taskId: string | undefined) {
    if (!taskId) return;
    const state = this.dynamicProbeAttempts.get(taskId);
    if (state) state.locked = true;
  }

  activeTurnId(sessionId: string) {
    return this.active.get(sessionId)?.turnId;
  }

  acceptsInstruction(sessionId: string, turnId: string, input: Input<'message'>) {
    const active = this.active.get(sessionId);
    return active?.turnId === turnId && active.acceptsInstruction(input);
  }

  start(sessionId: string, input: Input<'message'>, options: NativeTurnOptions = {}) {
    this.shutdown.signal.throwIfAborted();
    if (this.compactions.has(sessionId)) throw new ApiError(40301, '请等待当前会话压缩完成');
    if (this.active.has(sessionId)) throw new ApiError(40301, '请先结束当前轮次');
    if (this.orphanedWrites.get(sessionId)?.size) {
      throw new ApiError(40901, '上一轮的写入工具尚未退出，已保留工作区隔离；请等待确认退出后再开始新的轮次');
    }
    let session = this.store.session(sessionId);
    const model = this.models.select(input.providerId, input.modelId);
    const projectedHistory = options.history ?? this.store.conversationEvents(sessionId, 0, { includeFailureDiagnostics: false });
    const past = filterCurrentWorkflowReports(projectedHistory, this.store.workflowReportOrigins(sessionId));
    const turnId = options.turnId ?? randomUUID();
    const controller = options.controller ?? new AbortController();
    const root = options.cwd ?? this.store.workspace(session.workspaceId).rootPath;
    const workspaceFiles = new FileTools(root, this.snapshots, sessionId, turnId,
      snapshot => this.recordSnapshot(sessionId, turnId, snapshot), true);
    const attachmentFiles = workspaceFiles.forWorkspace();
    const refs = normalizeAttachments(input);
    const content = input.content.trim() ? input.content : (refs.length ? defaultAttachmentPrompt : input.content);
    const textBlocks: TextAttachment[] = [];
    const imageAttachments: ImageAttachment[] = [];
    const attachmentMetas: AttachmentMeta[] = [];
    const attachedFiles: string[] = [];
    for (const ref of refs) {
      if ('path' in ref) {
        if (!attachmentFiles || !root) throw new ApiError(40301, '附加文件需要已授权的工作空间');
        if (isOfficeFile(ref.path) && !ref.path.toLowerCase().endsWith('.csv')) {
          const { target: file } = resolveHostPath(root, ref.path, { protectedHome: this.snapshots.home });
          const info = fileInfo(file);
          if (!info?.isFile()) throw new ApiError(40001, '附件必须是普通文件');
          const rel = relative(root, file);
          textBlocks.push({ path: rel, content: '办公文档，请使用对应的办公读取工具。' });
          attachedFiles.push(rel);
          attachmentMetas.push(pathAttachment(rel, info.size));
        } else {
          const read = attachmentFiles.read({ path: ref.path });
          const { target: file } = resolveHostPath(root, read.path, { protectedHome: this.snapshots.home });
          textBlocks.push({ path: read.path, content: read.content });
          attachedFiles.push(read.path);
          attachmentMetas.push(pathAttachment(read.path, fileInfo(file)?.size ?? Buffer.byteLength(read.content, 'utf8')));
        }
        continue;
      }
      if (!this.attachments) throw new ApiError(50001, '附件存储未初始化');
      const meta = this.attachments.readMeta(sessionId, ref.id);
      if (meta.kind !== ref.kind) throw new ApiError(40001, '附件类型不匹配');
      attachmentMetas.push(meta);
      if (meta.kind === 'image') {
        const bytes = this.attachments.readBytes(sessionId, ref.id, meta);
        imageAttachments.push({ meta, bytes: new Uint8Array(bytes) });
      } else if (meta.mime.startsWith('text/')) {
        const text = this.attachments.text(sessionId, ref.id, meta);
        textBlocks.push({ path: meta.name, content: text.content });
      } else {
        const tempPath = this.attachments.materializeTemp(sessionId, ref.id);
        textBlocks.push({
          path: meta.name,
          content: '已上传的文档附件（' + meta.mime + '），临时文件路径：' + tempPath + '。',
        });
      }
    }
    const message = {
      turnId, content, attachedFiles, attachments: attachmentMetas,
      ...(input.skillIds?.length ? { skillIds: input.skillIds } : {}),
      ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    };
    if (options.precommitted) {
      session = options.precommitted.session;
    } else {
      this.store.transaction(() => {
        options.onAccept?.(message);
        if (session.activeHarness !== NATIVE_HARNESS) session = this.store.session(sessionId);
        if ((input.scene && input.scene !== session.scene) || (input.permissionMode && input.permissionMode !== session.permissionMode)) {
          session = this.store.updateSession(sessionId, { scene: input.scene, permissionMode: input.permissionMode });
        }
        this.store.append(sessionId, 'user', 'user_message', message);
      });
    }
    const executionController = new AbortController();
    const turn: Turn = {
      session, turnId, controller, executionController,
      executionSignal: AbortSignal.any([controller.signal, executionController.signal]),
      inFlightTools: new Set(), subagents: new Set(), subagentController: new AbortController(), projectActions: new Set(),
      orchestration: options.orchestration,
      handoffSelectionIds: options.handoffSelectionIds,
      permissionCap: options.permissionCap,
      botId: options.botId,
      budgetContext: options.budgetContext,
    };
    this.trackAbort(turn);
    const run = () => this.run(turn, input, model, past, root, workspaceFiles, { content, textBlocks, imageAttachments }, options);
    const task = Promise.resolve().then(() =>
      this.usage ? this.usage.track({ sessionId, turnId }, false, run) : run())
      .catch(async () => {
        // 初始化阶段在轮次事务前失败时，同样先结算未送达交接项，再广播错误终态。
        const release = this.undeliveredHandoffRelease(turn);
        if (release) {
          try {
            if (this.writer) {
              await this.writer.run({
                type: 'releaseHandoffSelections',
                sessionId, selectedIds: release.selectedIds, turnId,
              });
            } else {
              this.store.releaseSendingHandoffSelections(sessionId, release.selectedIds, turnId);
            }
          } catch {
            // 保留原始失败；后续恢复对账会按持久化证据收敛交接状态。
          }
        }
        this.publish('turn_error', { sessionId, turnId, code: 50001, message: '无法保存轮次事件' },
          undefined, undefined, new Date().toISOString());
      })
      .finally(() => {
        this.mcp?.releaseFastshTurn(sessionId, turnId);
        this.active.delete(sessionId);
      });
    this.active.set(sessionId, { turnId, controller, task,
      acceptsInstruction: next => !turn.executionSignal.aborted &&
        !next.attachments?.length && !next.attachedFiles?.length && !next.skillIds?.length &&
        (!next.harnessId || next.harnessId === NATIVE_HARNESS) &&
        (!next.modelId || next.modelId === model.id) && (!next.providerId || next.providerId === model.provider.id) &&
        (!next.scene || next.scene === session.scene) &&
        (!next.reasoning || next.reasoning === (input.reasoning ?? 'auto')) &&
        next.permissionMode === session.permissionMode,
    });
    return { turnId, accepted: true as const };
  }

  waitForTurn(sessionId: string) {
    return this.active.get(sessionId)?.task ?? Promise.resolve();
  }

  async waitForTurnTempDirectoryCleanups() {
    while (this.pendingTurnTempCleanups.size) {
      await Promise.allSettled([...this.pendingTurnTempCleanups]);
    }
  }

  private queueTurnTempDirectoryCleanup(path: string, pending?: Promise<unknown>[]) {
    const wait = pending?.length ? Promise.allSettled(pending) : Promise.resolve();
    const cleanup = wait
      .then(() => this.removeTurnTempDir(path))
      .catch(() => {})
      .then(() => {
        this.pendingTurnTempCleanups.delete(cleanup);
      });
    this.pendingTurnTempCleanups.add(cleanup);
  }

  /** 收尾宽限期（毫秒），默认为 8 秒；测试可覆写该字段验证超时拦截行为。 */
  cleanupGraceMs = DEFAULT_CLEANUP_GRACE_MS;
  /** S2：同步压缩跳过与裁剪观测计数器（纯观测，不改变默认控制流）。 */
  private readonly compactionObservation = {
    syncSkippedPendingBackground: 0,
    duplicateSummaryRequests: 0,
    historyTrimmedMessages: 0,
    historyTrimmedTokens: 0,
    mandatoryBudgetExceeded: 0,
  };

  /** 返回只读的压缩观测统计快照。 */
  getCompactionObservationStats() {
    return { ...this.compactionObservation };
  }

  async runWorker(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks) {
    if (request.depth !== 1 || !request.worker) throw new ApiError(40301, '独立 Worker 的执行边界无效');
    const { sessionId, turnId, worker, modelId } = request;
    const session = this.store.session(sessionId);
    const root = worker.hasWorkspace ? request.cwd : null;
    const controller = new AbortController();
    const executionController = new AbortController();
    // Worker 的超时统一由编排器的硬超时与空闲看门狗（经 request.signal）控制，这里不再另设固定上限。
    const executionSignal = AbortSignal.any([this.shutdown.signal, request.signal, executionController.signal]);
    const turn: Turn = {
      session, turnId, controller, executionController, executionSignal, worker: { ...worker, callbacks },
      // 后台回执扣除自身审批，不能借用或覆盖用户轮次的计数和耗时。
      diagnostics: new TurnDiagnosticsMeter('standard'),
      inFlightTools: new Set(), subagents: new Set(), subagentController: new AbortController(), projectActions: new Set(),
      permissionCap: worker.mode === 'read_only' || request.permissionCap === 'read_only' ? 'read_only' : undefined,
      botId: request.botId,
      loadedSkillFingerprints: new Map<string, string>(),
      loadedSkills: [],
      skillBudget: new SkillOutputBudget(),
      extraEnabledPluginIds: new Set<string>(),
    };
    this.trackAbort(turn);
    executionSignal.throwIfAborted();
    try {
      // 第六轮 P1-3：复用真实请求连接选择逻辑（支持手动共享连接级覆盖与默认会话供应商，同名模型不串供应商）。
      const selection = request.modelBinding?.source === 'creaone' && request.modelBinding.connectionId && this.resolveSharedSelection
        ? this.resolveSharedSelection(request.modelBinding.connectionId, request.modelBinding.modelId || modelId || undefined)
        : request.providerId
          ? this.models.select(request.providerId, modelId || undefined)
          : selectNativeModel(this.store, this.models, sessionId, modelId);
      const model = this.models.connect(selection);
      const { plugins, skills } = this.store.extensions();
      const enabled = new Set(plugins.filter(plugin => plugin.enabled && plugin.status === 'ready').map(plugin => plugin.id));
      const files = enabled.has('coding-essentials') && (root || worker.mode === 'workspace_write')
        ? new FileTools(root, this.snapshots, sessionId, turnId, snapshot => this.recordSnapshot(sessionId, turnId, snapshot),
          worker.mode === 'workspace_write', worker.worktreeRoot, worker.repoRoot) : undefined;
      const tools = await this.tools(turn, root, model, selection.provider.id, enabled, new Set(), files);
      const workerOffice = selection.provider.apiType === 'openai' && tools.office_export_spreadsheet
        ? { openai: { strictJsonSchema: false } } : undefined;
      const workerReasoning = reasoningProviderOptions(selection, request.reasoning);
      const workerProviderOptions = mergeProviderOptions(workerOffice, workerReasoning);
      let releaseModelSlot = () => {};
      const workerUsage: Required<Pick<HarnessUsage, 'inputTokens' | 'outputTokens'>> & {
        cachedInputTokens?: number;
        cacheReported: boolean;
      } = {
        inputTokens: 0, outputTokens: 0, cacheReported: false,
      };
      const workerBudgetContext: TaskBudgetContext = request.budgetContext
        ? {
            ...request.budgetContext,
            sessionId,
            turnId,
            taskId: worker.taskId,
            harnessId: 'creaone-native',
            modelSource: 'creaone',
            providerId: selection.provider.id,
            ...(selection.transport?.connectionId ? { connectionId: selection.transport.connectionId } : {}),
            providerName: selection.provider.name,
            modelId: selection.id,
            controlMode: 'enforced_pre_request',
          }
        : {
            logicalTaskId: request.logicalTaskId ?? this.usage?.logicalTaskIdOf({ sessionId, turnId }) ?? `turn:${sessionId}:${turnId}`,
            kind: 'workflow',
            sessionId,
            turnId,
            taskId: worker.taskId,
            phase: 'implementing',
            harnessId: 'creaone-native',
            modelSource: 'creaone',
            providerId: selection.provider.id,
            ...(selection.transport?.connectionId ? { connectionId: selection.transport.connectionId } : {}),
            providerName: selection.provider.name,
            modelId: selection.id,
            controlMode: 'enforced_pre_request',
          };
      turn.budgetContext = workerBudgetContext;
      const workerSkills = resolveSkillPrompt({
        skills, enabledPluginIds: enabled, scene: session.scene, projectRoot: root, userText: request.input.content,
      });
      for (const item of workerSkills.included) {
        if (item.fingerprint) turn.loadedSkillFingerprints!.set(item.id, item.fingerprint);
        const skill = skills.find(s => s.id === item.id);
        if (skill) turn.loadedSkills!.push(skill);
      }
      const workerSystem = [this.systemPrompt(session, root, skills, enabled, [], request.depth,
        worker.mode !== 'workspace_write', request.input.content, workerSkills.prompt, undefined,
        request.permissionCap, request.botId, undefined, undefined, undefined, 'tool'), request.systemAppend]
        .filter(Boolean).join('\n\n');
      const workerWindow = this.models.contextWindow?.(selection) ?? session.stats.contextWindow;
      const experiment = footprintExperiment();
      const workerSystemTokens = estimateTokens(workerSystem);
      const workerToolTokens = toolDefinitionCost(tools);
      const workerFixedTokens = workerSystemTokens + workerToolTokens;
      const workerCache: FootprintInput['cache'] = experiment.enabled ? new WeakMap() : undefined;
      const workerResolution = this.models.resolveContextWindow?.(selection);
      const workerDeclaredOutput = workerResolution?.maxOutputTokens
        ?? (this.models as { maxOutputTokens?: Models['maxOutputTokens'] }).maxOutputTokens?.(selection);
      const workerModelSpec: SingleRequestWindowSpec = {
        contextWindow: workerWindow,
        ...(workerResolution?.budgetMode ? { budgetMode: workerResolution.budgetMode } : {}),
        ...(workerResolution?.maxInputTokens !== undefined ? { maxInputTokens: workerResolution.maxInputTokens } : {}),
        ...(workerDeclaredOutput !== undefined ? { maxOutputTokens: workerDeclaredOutput } : {}),
        requiresMaxOutputTokens: (selection.transport?.protocol ?? selection.provider.apiType) === 'anthropic-messages'
          || selection.provider.apiType === 'anthropic',
        defaultRequiredOutputTokens: resolveDefaultMaxOutputTokens({
          ...selection,
          protocol: selection.transport?.protocol,
        }),
      };
      // 第六轮 P1-3：在真实系统提示与工具定义开销确定后复算单次预算；
      // 若初始正文超窗且调用方提供了 recomposePrompt，则按真实余量重新分配上游背景并终检。
      let effectiveWorkerPrompt = request.input.content;
      const initialPromptCheck = resolveSingleRequestBudget(
        workerModelSpec,
        workerFixedTokens + estimateTokens(effectiveWorkerPrompt),
      );
      if (!initialPromptCheck.ok && request.recomposePrompt) {
        const baseBudget = resolveSingleRequestBudget(workerModelSpec, 0);
        const availablePromptTokens = Number.isFinite(baseBudget.inputLimit)
          ? baseBudget.inputLimit - workerFixedTokens
          : 0;
        if (availablePromptTokens <= 0) {
          throw new ApiError(
            40901,
            `Worker 系统提示与工具定义已占用 ${workerFixedTokens} tokens，超过模型单次输入上限 ${baseBudget.inputLimit} tokens`,
          );
        }
        const recomposed = request.recomposePrompt(availablePromptTokens);
        if (recomposed.overflowed) {
          throw new ApiError(
            40901,
            recomposed.reason ?? `Worker 在扣除系统提示与工具定义开销（${workerFixedTokens} tokens）后无法容纳必要输入与上游读取方式`,
          );
        }
        const finalPromptCheck = resolveSingleRequestBudget(
          workerModelSpec,
          workerFixedTokens + estimateTokens(recomposed.prompt),
        );
        if (!finalPromptCheck.ok) {
          throw new ApiError(
            40901,
            `Worker 重新分配背景后仍超出模型输入上限（缺口 ${finalPromptCheck.overflowTokens} tokens，上限 ${finalPromptCheck.inputLimit} tokens）`,
          );
        }
        effectiveWorkerPrompt = recomposed.prompt;
      }
      let workerStepSeq = 0;
      let activeWorkerReservation: TaskBudgetReservation | undefined;
      try {
        executionSignal.throwIfAborted();
        if (this.budgetLedger) {
          this.budgetLedger.recordAgentExecution(workerBudgetContext);
        }
        const result = streamText({
          prepareStep: async ({ messages: stepMessages }) => {
            const measureWorker = (candidate: readonly ModelMessage[]) => estimateRequestFootprint({
              systemTokens: workerSystemTokens, toolTokens: workerToolTokens, messages: candidate, sources: turn.commandSources, cache: workerCache,
              contextWindow: workerWindow, budgetMode: workerResolution?.budgetMode,
              maxInputTokens: workerResolution?.maxInputTokens, maxOutputTokens: workerDeclaredOutput,
            });
            let footprint = measureWorker(stepMessages);
            let budget = resolveSingleRequestBudget(workerModelSpec, footprint.inputTokens);
            let adjustedMessages: ModelMessage[] | undefined;
            if (!budget.ok) {
              // 单次超窗前先裁剪较早的 tool-result 输出，仅接受严格缩小占用的候选。
              const copy = [...stepMessages];
              for (let i = 0; i < Math.max(0, copy.length - 2) && !budget.ok; i++) {
                const msg = copy[i];
                if (msg.role !== 'tool') continue;
                const nextContent = msg.content.map(part => {
                  if (part.type !== 'tool-result') return part;
                  const projected = projectToolResultForBudget({ ...part, historyLookup: false, maxEvidenceChars: 240 });
                  return projected && projected.length < JSON.stringify(part.output ?? '').length
                    ? { ...part, output: { type: 'text' as const, value: projected } } : part;
                });
                const candidate = copy.slice();
                candidate[i] = { ...msg, content: nextContent };
                const retryEst = measureWorker(candidate);
                if (retryEst.inputTokens < footprint.inputTokens) {
                  copy[i] = candidate[i];
                  footprint = retryEst;
                  budget = resolveSingleRequestBudget(workerModelSpec, footprint.inputTokens);
                  adjustedMessages = copy;
                }
              }
            }
            if (!budget.ok) {
              throw new ApiError(
                40901,
                `Worker 单次请求输入超出模型上限（缺口 ${budget.overflowTokens} tokens，上限 ${budget.inputLimit} tokens）`,
              );
            }
            const useWindow = experiment.window && footprint?.remaining !== undefined;
            const useBudget = experiment.budget && footprint && !footprint.missing;
            const legacy = (workerWindow > 0 && !useWindow) || (this.budgetLedger && !useBudget) || requestFootprints.hasSubscribers
              ? estimateTokens(JSON.stringify(adjustedMessages ?? stepMessages)) : 0;
            if (workerWindow > 0) turn.skillBudget?.reset(useWindow
              ? Math.floor(footprint.capacity! * 0.8) - footprint.inputTokens
              : workerWindow * 0.8 - workerFixedTokens - legacy);
            if (footprint && requestFootprints.hasSubscribers) {
              requestFootprints.publish({ ...footprint, scope: 'worker', legacyInput: workerSystemTokens + legacy });
            }
            // 每个模型步骤单独排队；工具执行、审批等待和下一步之间不占用供应商并发名额。
            if (activeWorkerReservation) {
              activeWorkerReservation.settle({
                requestId: activeWorkerReservation.requestId,
                source: 'provider',
                cacheReported: false,
                outcome: 'error',
              });
              activeWorkerReservation = undefined;
            }
            releaseModelSlot();
            releaseModelSlot = await this.acquireModelRequestSlot(selection.provider.id, 'background', executionSignal);
            turn.releaseModelSlot = releaseModelSlot;
            if (this.budgetLedger) {
              const stepReqId = `${worker.taskId ?? turnId}:step:${workerStepSeq++}`;
              const estInput = useBudget ? footprint.inputTokens : workerSystemTokens + legacy;
              activeWorkerReservation = this.budgetLedger.reserveRequest(
                { ...workerBudgetContext, connectionIdentity: `${selection.provider.id}:${selection.id}` },
                {
                  requestId: stepReqId,
                  estimatedInputTokens: estInput,
                  ...(budget.maxOutputTokens !== undefined ? { maxOutputTokens: budget.maxOutputTokens } : {}),
                },
              );
            }
            this.usage?.before(request, 'worker');
            // P1-1：按本步实际出站内容计算出的 maxOutputTokens 必须随 prepareStep 真实传给模型调用。
            return {
              ...(adjustedMessages ? { messages: adjustedMessages } : {}),
              ...(budget.maxOutputTokens !== undefined ? { maxOutputTokens: budget.maxOutputTokens } : {}),
            };
          },
          onStepFinish: ({ usage, providerMetadata }) => {
            this.usage?.record(request, 'worker', usage);
            // 每一步的用量累计后经 Worker 回调上报，与外部 Worker 同口径：仅在真实上报缓存字段时写入 cachedInputTokens。
            for (const key of ['inputTokens', 'outputTokens'] as const) {
              const value = usage[key];
              if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) workerUsage[key] += value;
            }
            const normalized = normalizeAiSdkStepUsage(
              usage as Parameters<typeof normalizeAiSdkStepUsage>[0],
              undefined,
              providerMetadata as Record<string, Record<string, unknown> | undefined> | undefined,
            );
            if (normalized.cacheReported) {
              workerUsage.cacheReported = true;
              workerUsage.cachedInputTokens = (workerUsage.cachedInputTokens ?? 0) + (normalized.cacheReadInputTokens ?? 0);
            }
            if (activeWorkerReservation) {
              const res = activeWorkerReservation;
              activeWorkerReservation = undefined;
              res.settle({
                requestId: res.requestId,
                source: 'provider',
                inputTokens: normalized.inputTokens,
                uncachedInputTokens: normalized.uncachedInputTokens,
                cacheReadInputTokens: normalized.cacheReadInputTokens,
                cacheCreationInputTokens: normalized.cacheCreationInputTokens,
                outputTokens: normalized.outputTokens,
                cacheReported: normalized.cacheReported,
                cacheCreationReported: normalized.cacheCreationReported,
                outcome: 'complete',
              });
            }
            callbacks.usage?.({
              inputTokens: workerUsage.inputTokens,
              outputTokens: workerUsage.outputTokens,
              ...(workerUsage.cacheReported ? { cachedInputTokens: workerUsage.cachedInputTokens ?? 0, cacheReported: true } : {}),
            });
            if (turn.releaseModelSlot === releaseModelSlot) turn.releaseModelSlot = undefined;
            releaseModelSlot();
          },
          model, tools, abortSignal: executionSignal, stopWhen: () => false,
          maxRetries: 0,
          providerOptions: workerProviderOptions as Parameters<typeof streamText>[0]['providerOptions'],
          system: workerSystem,
          prompt: effectiveWorkerPrompt,
          onError: () => { /* 原始供应商错误可能包含请求头，统一由运行时处理。 */ },
        });
        for await (const part of abortableStream(result.fullStream, executionSignal)) {
          if (part.type === 'error') throw part.error;
          if (part.type === 'abort') throw executionSignal.reason ?? new DOMException('已取消', 'AbortError');
          if (part.type === 'text-delta') callbacks.emit('text_delta', { delta: part.text });
        }
        const finish = await awaitWithAbort(result.finishReason, executionSignal);
        if (finish === 'error' || finish === 'content-filter') {
          throw new ApiError(50001, 'Worker 模型未能返回可用响应');
        }
      } finally {
        if (activeWorkerReservation) {
          activeWorkerReservation.settle({
            requestId: activeWorkerReservation.requestId,
            source: 'provider',
            cacheReported: false,
            outcome: executionSignal.aborted ? 'cancelled' : 'error',
          });
          activeWorkerReservation = undefined;
        }
        turn.releaseModelSlot = undefined;
        releaseModelSlot();
      }
      executionSignal.throwIfAborted();
    } finally {
      executionController.abort();
      const cleanup = await awaitBoundedCleanup(turn.inFlightTools, this.remainingCleanupGrace(turn));
      if (cleanup.timedOut) {
        turn.closed = true;
        const pendingWrites = [...(turn.inFlightWritableTools ?? [])];
        // 写工具尚未退出时持续占用工作区互斥（由编排器在适配器未确认退出期间保留写锁），
        // 直到其真正结算后才允许释放隔离并开启冲突写入。
        if (pendingWrites.length) await Promise.allSettled(pendingWrites);
      }
      this.mcp?.releaseFastshTurn(sessionId, turnId);
      if (worker.taskId) this.dynamicProbeAttempts.delete(worker.taskId);
    }
  }

  async compactSession(sessionId: string, input: Input<'compact'> = {}): Promise<CompactSessionResult> {
    this.shutdown.signal.throwIfAborted();
    if (this.active.has(sessionId)) throw new ApiError(40301, '请先停止当前回复再压缩会话');
    if (this.compactions.has(sessionId)) throw new ApiError(40301, '请等待当前会话压缩完成');
    const session = this.store.session(sessionId);
    const events = filterCurrentWorkflowReports(this.store.events(sessionId), this.store.workflowReportOrigins(sessionId));
    const history = uncompressedMessages(events, session.compactedBeforeSeq ?? 0);
    if (history.length < 2) throw new ApiError(40001, '当前暂无足够的可压缩历史对话');
    const selection = this.models.select(input.providerId, input.modelId);
    // 手动压缩启动前先取消同会话在途后台摘要并作废旧缓存，防止迟到结果回写。
    this.backgroundSummaries.cancelInFlight(sessionId);
    this.backgroundSummaries.invalidate(sessionId);
    const task = this.compact(session, history, this.store.latestEventSeq(sessionId), selection, this.shutdown.signal)
      .finally(() => this.compactions.delete(sessionId));
    this.compactions.set(sessionId, task);
    return task;
  }

  private async compact(session: Session, history: ReturnType<typeof uncompressedMessages>, compactedBeforeSeq: number,
    selection: ReturnType<Models['select']>, signal: AbortSignal, autoTurnId?: string, summaryBudget?: number): Promise<CompactSessionResult> {
    // 上下文状态只随真实进度报告：开始、完成、失败各一次，不估算进度。
    const status = (state: 'running' | 'completed' | 'failed', extra: { detail?: string; stats?: SessionStats } = {}) =>
      this.publishCompactionStatus(session.id, autoTurnId, state, extra);
    status('running');
    const utility = this.models.utility();
    if (!utility) {
      const message = this.models.resolveUtility?.().detail ?? '尚未选择全局辅助模型';
      status('failed', { detail: message });
      throw new ApiError(40910, `无法压缩会话：${message}`);
    }
    let text: string;
    const startedAt = performance.now();
    const compactLogicalTaskId = this.budgetLedger?.getSessionAnchor(session.id)?.logicalTaskId ?? `turn:${session.id}:compact`;
    const promptPayload = JSON.stringify({
      已有摘要: (session.compactedBeforeSeq ?? 0) > 0 && session.summaryText
        ? redactSensitiveText(session.summaryText) : null,
      新增对话: history.map(({ role, content }) => ({ role, content })),
    });
    const estInput = estimateCompactionInputTokens(promptPayload);
    if (!summaryInputFits(estInput, this.models.resolveContextWindow?.(utility))) {
      const detail = '摘要输入超过辅助模型的可用窗口，已保留原历史';
      status('failed', { detail });
      throw new ApiError(40901, detail);
    }
    let compactReservation: TaskBudgetReservation | undefined;
    try {
      if (this.budgetLedger) {
        // 中文按字符数除以 4 会低估约四倍；前后台摘要统一按 estimateTokens 计量预留，预检口径一致。
        compactReservation = this.budgetLedger.reserveRequest(
          {
            logicalTaskId: compactLogicalTaskId,
            sessionId: session.id,
            phase: 'compaction',
            harnessId: NATIVE_HARNESS,
            modelSource: 'creaone',
            providerName: utility.provider.name,
            modelId: utility.id,
            controlMode: 'enforced_pre_request',
          },
          { requestId: `compact:${session.id}:${compactedBeforeSeq}`, estimatedInputTokens: estInput },
        );
      }
      const compactOutputLimit = this.models.maxOutputTokens?.(utility);
      const result = await generateText({
        model: this.models.connect(utility),
        ...(compactOutputLimit !== undefined ? { maxOutputTokens: compactOutputLimit } : {}),
        maxRetries: 0,
        abortSignal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
        system: COMPACTION_SYSTEM_PROMPT,
        prompt: promptPayload,
      });
      text = result.text;
      signal.throwIfAborted();
      compactReservation?.settle({
        requestId: compactReservation.requestId,
        source: 'provider',
        inputTokens: result.usage?.inputTokens ?? undefined,
        outputTokens: result.usage?.outputTokens ?? undefined,
        cacheReadInputTokens: result.usage?.cachedInputTokens ?? undefined,
        cacheReported: result.usage?.cachedInputTokens !== undefined,
        outcome: 'complete',
      });
      compactReservation = undefined;
      this.store.recordUtilityUsage({
        kind: 'agent_compaction', sessionId: session.id, workspaceId: session.workspaceId,
        providerId: utility.provider.id, modelId: utility.id, route: 'utility', status: 'ok',
        inputTokens: result.usage?.inputTokens ?? null,
        outputTokens: result.usage?.outputTokens ?? null,
        cachedInputTokens: result.usage?.cachedInputTokens ?? null,
        firstTokenMs: null, latencyMs: performance.now() - startedAt,
      });
    } catch (error) {
      if (compactReservation) {
        compactReservation.settle({
          requestId: compactReservation.requestId,
          source: 'provider',
          cacheReported: false,
          outcome: signal.aborted ? 'cancelled' : 'error',
        });
        compactReservation = undefined;
      }
      this.store.recordUtilityUsage({
        kind: 'agent_compaction', sessionId: session.id, workspaceId: session.workspaceId,
        providerId: utility.provider.id, modelId: utility.id, route: 'utility',
        status: signal.aborted ? 'aborted' : 'error',
        inputTokens: null, outputTokens: null, cachedInputTokens: null,
        firstTokenMs: null, latencyMs: performance.now() - startedAt,
      });
      status('failed', { detail: apiError(error).message });
      throw error;
    }
    const summaryText = text.trim();
    if (!summaryText) {
      status('failed', { detail: '模型未能生成会话摘要' });
      throw new ApiError(50001, '模型未能生成会话摘要，请重试');
    }
    // 自动路径已按本轮实际装配给出剩余空间。手动压缩没有下一轮输入，只能校验已知模型上限。
    if (!autoTurnId && (this.store.agentConfig().taskStateRecoveryEnabled || process.env.CREAONE_COMPACTION_PRESSURE === '1')) {
      const target = this.models.resolveContextWindow?.(selection);
      if (target && target.source !== 'fallback') summaryBudget = target.effectiveInputLimit ?? target.tokens;
    }
    return await this.applyCompaction(session, summaryText, compactedBeforeSeq, history, autoTurnId, summaryBudget);
  }

  /** 把一份已经得到的摘要落库并广播；同步压缩与后台预生成都走这里，保证产物一致。 */
  private async applyCompaction(session: Session, summaryText: string, compactedBeforeSeq: number,
    history: ReturnType<typeof uncompressedMessages>, autoTurnId?: string, summaryBudget?: number): Promise<CompactSessionResult> {
    const sessionId = session.id;
    const recover = this.store.agentConfig().taskStateRecoveryEnabled === true;
    const supplementedText = recover ? supplementSummaryText(summaryText, history) : summaryText;
    if (recover || summaryBudget !== undefined) {
      const previous = session.compactedBeforeSeq && session.summaryText ? estimateTokens(summaryPrefix + session.summaryText) : 0;
      const archived = history.reduce((sum, message) => sum + estimateTokens(message.content), previous);
      const cost = estimateTokens(summaryPrefix + supplementedText);
      if (cost >= archived || (summaryBudget !== undefined && cost > summaryBudget)) {
        const detail = '摘要无法缩短历史或无法完整装入目标窗口，已保留原对话';
        this.publishCompactionStatus(sessionId, autoTurnId, 'failed', { detail });
        throw new ApiError(40901, detail);
      }
    }
    const stats = { ...session.stats, lastContextTokens: estimateTokens(supplementedText) };
    const event = { sessionId, summaryText: supplementedText, compactedBeforeSeq, stats, ...(autoTurnId ? { auto: true } : {}) };
    let eventId: string;
    if (this.writer) {
      eventId = randomUUID();
      await this.writer.run({
        type: 'saveSessionCompaction',
        sessionId,
        summaryText: supplementedText,
        compactedBeforeSeq,
        stats,
        eventPayload: event,
        eventId,
        createdAt: new Date().toISOString(),
      });
    } else {
      eventId = this.store.transaction(() => {
        this.store.saveSessionCompaction(sessionId, supplementedText, compactedBeforeSeq, stats);
        return this.store.append(sessionId, 'system', 'session_compacted', event);
      });
    }
    this.publish('session_compacted', event, autoTurnId, eventId);
    this.publish('turn_metrics', { sessionId, turnId: autoTurnId ?? history.at(-1)!.turnId,
      stats: autoTurnId ? { ...stats, lastTurnTelemetry: undefined } : stats });
    // 游标已经前移：取消仍在途的旧后台摘要、清空上下文投递指纹并标记下次前缀归因为 context_compacted。
    this.backgroundSummaries.cancelInFlight(sessionId);
    this.backgroundSummaries.invalidate(sessionId);
    this.contextDelivery?.invalidateSession(sessionId);
    const compactLogicalId = this.budgetLedger?.getSessionAnchor(sessionId)?.logicalTaskId;
    if (compactLogicalId) {
      this.prefixDiagnostics?.markCompacted(compactLogicalId);
      this.prefixDiagnostics?.recordContinuity({
        at: new Date().toISOString(),
        logicalTaskId: compactLogicalId,
        sessionId,
        harnessId: NATIVE_HARNESS,
        action: 'compacted',
        reason: `压缩归档 ${history.length} 条历史消息，游标推进至 ${compactedBeforeSeq}`,
      });
    }
    this.publishCompactionStatus(sessionId, autoTurnId, 'completed',
      { stats, detail: `归档 ${history.length} 条历史消息，上下文约 ${stats.lastContextTokens.toLocaleString()} tok` });
    return { ...event, compactedCount: history.length };
  }

  private publishCompactionStatus(sessionId: string, autoTurnId: string | undefined,
    state: 'running' | 'completed' | 'failed', extra: { detail?: string; stats?: SessionStats } = {}) {
    this.publish('context_status', {
      sessionId, ...(autoTurnId && { turnId: autoTurnId }), kind: 'compaction', state,
      harnessId: NATIVE_HARNESS, at: new Date().toISOString(), ...extra,
    });
  }

  recordSnapshot(sessionId: string, turnId: string, snapshot: Snapshot, source?: 'export' | 'restore' | 'copy') {
    const { id, filePath, isNew, additions, deletions, diffText } = snapshot;
    const event = { sessionId, turnId, source, snapshot: { id, filePath, isNew, additions, deletions, diffText } };
    const eventId = this.appendEvent(sessionId, 'tool', 'snapshot_created', event);
    this.publish('snapshot_created', event, undefined, eventId);
  }

  abort(sessionId: string) {
    const active = this.active.get(sessionId);
    if (!active || active.controller.signal.aborted) return false;
    active.controller.abort();
    return true;
  }

  forget(sessionId: string) {
    this.backgroundSummaries.cancelInFlight(sessionId);
    this.backgroundSummaries.invalidate(sessionId);
    this.gate.forget(sessionId);
  }

  disableBackgroundSummaries() {
    this.backgroundSummaries.disableAll();
  }

  async close() {
    this.shutdown.abort();
    for (const { controller } of this.active.values()) controller.abort();
    await Promise.allSettled([...this.active.values()].map(({ task }) => task));
    await Promise.allSettled(this.compactions.values());
    await this.waitForTurnTempDirectoryCleanups();
    await this.backgroundSummaries.close();
  }

  private async run(
    turn: Turn, input: Input<'message'>, selection: ReturnType<Models['select']>,
    past: ReturnType<Store['events']>, root: string | null, files: FileTools,
    resolvedAttachments: { content: string; textBlocks: TextAttachment[]; imageAttachments: ImageAttachment[] },
    options: NativeTurnOptions,
  ) {
    const { content, textBlocks, imageAttachments } = resolvedAttachments;
    // 展示正文保持纯净；引用模板仅在发送给模型的本轮输入前前置。
    const modelContent = (options.replyContext ?? '') + content;
    const { session, turnId, controller, executionSignal: signal } = turn;
    const sessionId = session.id;
    const scope = { sessionId, turnId };
    const turnStartedAt = options.startedAt ?? performance.now();
    const turnPerformance = new TurnPerformanceMeter();
    const taskProfile = classifyTaskProfile({
      scene: session.scene,
      userText: content,
      attachmentNames: resolvedAttachments.textBlocks.map(block => block.path)
        .concat(resolvedAttachments.imageAttachments.map(item => item.meta.name)),
      hasWorkspace: Boolean(root),
    });
    const browserRoute = this.browserRoutes.resolveAndUpdate(sessionId, {
      userText: content,
      preferWorkBrowser: session.preferWorkBrowser,
    });
    const progressGuard = new TurnProgressGuard();
    progressGuard.setBrowserRoute(browserRoute);
    const readCache = new TurnReadCache();
    const diagnostics = new TurnDiagnosticsMeter(taskProfile.tier, taskProfile.officeIntent, turnStartedAt);
    diagnostics.recordQueueWait(options.queueWaitMs ?? 0);
    turn.taskProfile = taskProfile;
    turn.browserRoute = browserRoute;
    turn.progressGuard = progressGuard;
    turn.readCache = readCache;
    turn.diagnostics = diagnostics;
    turn.pendingProgressNotices = [];
    turn.progressStopReason = undefined;
    let modelRequestSequence = 0;
    let firstOutputAt: number | undefined;
    let finishSetup: (() => void) | undefined;
    const endSetup = () => {
      finishSetup?.();
      finishSetup = undefined;
    };
    let text = '';
    let reasoning = '';
    // 文本在轮次结束时合并落库，工具位置只保存两个 UTF-16 偏移，供历史视图还原顺序。
    turn.outputPosition = () => text || reasoning ? { textOffset: text.length, reasoningOffset: reasoning.length } : undefined;
    const windowResolution = this.models.resolveContextWindow?.(selection);
    let stats: SessionStats = {
      ...session.stats,
      lastTurnTelemetry: undefined,
      contextWindow: windowResolution?.tokens ?? this.models.contextWindow(selection),
      ...(windowResolution ? {
        contextInputLimit: windowResolution.effectiveInputLimit
          ?? (windowResolution.budgetMode === 'input'
            ? windowResolution.tokens
            : windowResolution.maxInputTokens ?? windowResolution.tokens),
      } : {}),
      ...(windowResolution ? { contextWindowSource: windowResolution.source } : {}),
    };
    const initialSteps = session.stats.steps ?? 0;
    let roundCounted = false;
    const countRoundOnce = () => {
      if (roundCounted) return;
      roundCounted = true;
      stats = { ...stats, rounds: stats.rounds + 1 };
    };
    let finalized = false;
    const afterTurn = async (controls?: { deferCheckpoint?: boolean }) => {
      if (finalized) return;
      finalized = true;
      await options.afterTurn?.(controls);
    };
    const applyTurnThroughput = (phase?: 'waiting' | 'decoding' | 'tool' | 'stopped' | 'complete') => {
      if (phase) turnPerformance.setPhase(phase);
      const model = turnPerformance.snapshot();
      const average = turnAverageStats(model?.outputTokens ?? 0, performance.now() - turnStartedAt,
        model?.estimated !== false);
      const throughput = throughputStats(model, average);
      stats = { ...stats, tokensPerSec: average?.tokensPerSec ?? 0,
        ...(throughput ? { throughput } : { throughput: undefined }) };
      return stats;
    };
    const turnCompactionObs = {
      syncSkippedPendingBackground: 0,
      duplicateSummaryRequests: 0,
      historyTrimmedMessages: 0,
      historyTrimmedTokens: 0,
      mandatoryBudgetExceeded: 0,
    };
    const attachCompactionObservation = (snapshot: ReturnType<TurnDiagnosticsMeter['snapshot']>) => {
      const hasAny = turnCompactionObs.syncSkippedPendingBackground > 0
        || turnCompactionObs.duplicateSummaryRequests > 0
        || turnCompactionObs.historyTrimmedMessages > 0
        || turnCompactionObs.historyTrimmedTokens > 0
        || turnCompactionObs.mandatoryBudgetExceeded > 0;
      return hasAny ? { ...snapshot, compactionObservation: { ...turnCompactionObs } } : snapshot;
    };
    try {
      finishSetup = diagnostics.begin('setupMs', turnStartedAt);
      const started = {
        ...scope,
        scene: session.scene,
        modelId: selection.id,
        harnessId: NATIVE_HARNESS,
        providerId: selection.provider.id,
        modelSource: 'native' as const,
      };
      // 恢复以缺少开始事件判定未派发，携带交接项时必须先确认落库。
      const startedEventId = turn.handoffSelectionIds?.length && this.writer
        ? await this.writer.enqueueAppend(sessionId, 'system', 'turn_started', started).persisted
        : this.appendEvent(sessionId, 'system', 'turn_started', started);
      this.publish('turn_started', started, undefined, startedEventId);
      const handoffPrefix = options.beforeTurn ? await options.beforeTurn() : options.handoffPrefix;
      signal.throwIfAborted();
      let cursor = session.compactedBeforeSeq ?? 0;
      let summary = cursor > 0 && session.summaryText ? redactSensitiveText(session.summaryText) : null;
      const retainedHistory = uncompressedMessages(past, cursor);
      const inputLimit = stats.contextInputLimit ?? stats.contextWindow;
      // 规格未知时的临时窗口不应提前触发付费摘要，仍沿用原策略。
      const knownWindow = Boolean(windowResolution && windowResolution.source !== 'fallback' && stats.contextWindow > 0);
      const pressure = process.env.CREAONE_COMPACTION_PRESSURE === '1' && knownWindow;
      const deferSummary = pressure || this.store.agentConfig().taskStateRecoveryEnabled;
      const legacyPressure = inputLimit > 0 && session.stats.lastContextTokens / inputLimit >= 0.75;
      const compactHistory = async (budget?: number) => {
        const compactedBeforeSeq = past.at(-1)!.seq;
        const cached = this.backgroundSummaries.isEnabled()
          ? this.backgroundSummaries.take(session.id, compactedBeforeSeq, this.backgroundSummaries.versionFor(selection))
          : undefined;
        // 试验中不让前后台为同一批历史同时发付费请求，也不等待后台任务拖慢本轮。
        if (!cached && pressure && this.backgroundSummaries.hasPending(session.id)) {
          this.compactionObservation.syncSkippedPendingBackground++;
          turnCompactionObs.syncSkippedPendingBackground++;
          return;
        }
        if (!cached) {
          if (this.backgroundSummaries.hasPending(session.id)) {
            this.compactionObservation.duplicateSummaryRequests++;
            turnCompactionObs.duplicateSummaryRequests++;
          }
          this.backgroundSummaries.cancelInFlight(session.id);
        }
        try {
          const result = cached
            ? await this.applyCompaction(session, cached.summaryText, compactedBeforeSeq, retainedHistory, turnId, budget)
            : await this.compact(session, retainedHistory, compactedBeforeSeq, selection, signal, turnId, budget);
          if (cached) this.backgroundSummaries.recordApplication(true);
          cursor = result.compactedBeforeSeq;
          summary = result.summaryText ? redactSensitiveText(result.summaryText) : null;
          stats = {
            ...result.stats, lastTurnTelemetry: undefined, contextWindow: stats.contextWindow,
            ...(stats.contextInputLimit !== undefined ? { contextInputLimit: stats.contextInputLimit } : {}),
          };
        } catch (error) {
          if (cached) this.backgroundSummaries.recordApplication(false);
          signal.throwIfAborted();
          // 缓存候选无法容纳时保留历史，不重复付费。存储故障沿用原错误路径。
          if (cached && !(error instanceof ApiError && error.code === 40901)) throw error;
        }
      };
      if (!deferSummary && legacyPressure && retainedHistory.length >= 4) await compactHistory();
      const extensions = this.store.extensions();
      const enabledPlugins = new Set(extensions.plugins.filter(plugin => plugin.enabled && plugin.status === 'ready').map(plugin => plugin.id));
      // 仅记录本轮显式通过 toolGroups 按需挂载的插件 ID；常规插件在运行中关闭后 load_skill 实时拒绝。
      const extraToolGroupPluginIds = new Set(resolveToolGroups(extensions.plugins, input.toolGroups));
      for (const group of extraToolGroupPluginIds) enabledPlugins.add(group);
      const skillMatchStartedAt = performance.now();
      const loadedSkillFingerprints = new Map<string, string>();
      const loadedSkills: Skill[] = [];
      const skillPrompt = resolveSkillPrompt({
        skills: extensions.skills,
        enabledPluginIds: enabledPlugins,
        scene: session.scene,
        projectRoot: root,
        explicitSkillIds: input.skillIds ?? [],
        userText: content,
        loadingMode: 'tool',
        alreadyLoadedFingerprints: loadedSkillFingerprints,
      });
      for (const item of skillPrompt.included) {
        if (item.fingerprint) loadedSkillFingerprints.set(item.id, item.fingerprint);
        const found = extensions.skills.find(s => s.id === item.id);
        if (found) loadedSkills.push(found);
      }
      turn.loadedSkillFingerprints = loadedSkillFingerprints;
      turn.loadedSkills = loadedSkills;
      turn.skillBudget = new SkillOutputBudget();
      turn.extraEnabledPluginIds = extraToolGroupPluginIds;
      turn.onSkillLoaded = notice => {
        if (turn.closed) return;
        const loaded = { ...scope, skills: [notice] };
        const loadedEventId = this.appendEvent(sessionId, 'system', 'skills_loaded', loaded);
        this.publish('skills_loaded', loaded, undefined, loadedEventId);
      };
      diagnostics.recordSkillMatch(performance.now() - skillMatchStartedAt);
      if (skillPrompt.unavailable.length) {
        const unavailable = { ...scope, skills: skillPrompt.unavailable };
        const unavailableEventId = this.appendEvent(sessionId, 'system', 'skill_unavailable', unavailable);
        this.publish('skill_unavailable', unavailable, undefined, unavailableEventId);
      }
      // 技能正文此时仅为“已准备”，待模型请求实际送达（confirmDelivered）后再落库并发布 skills_loaded。
      const model = this.models.connect(selection);
      const mainDeclaredOutput = (this.models as { maxOutputTokens?: Models['maxOutputTokens'] }).maxOutputTokens?.(selection)
        ?? resolveDefaultMaxOutputTokens(selection);
      const maxOutputTokens = mainDeclaredOutput;
      const executedCallIds = new Set<string>();
      const toolBuildStartedAt = performance.now();
      let tools = await (async () => {
        try {
          const built = await this.tools(turn, root, model, selection.provider.id, enabledPlugins, executedCallIds,
            enabledPlugins.has('coding-essentials') ? files : undefined);
          // 按工具名稳定排序，消除插件/MCP 注册顺序抖动导致的前缀缓存失效。
          const sorted: ToolSet = {};
          for (const key of Object.keys(built).sort()) sorted[key] = built[key];
          return sorted;
        } finally {
          diagnostics.recordToolBuild(performance.now() - toolBuildStartedAt);
        }
      })();
      const needsLooseSchema = selection.provider.apiType === 'openai' && Object.keys(tools).some(name =>
        name.startsWith('mcp__') || name.startsWith('orchestrator_') || name === 'mcp_upsert' ||
        name === 'emit_table_preview' || name === 'office_export_spreadsheet' ||
        name === 'office_format_docx' || name === 'office_edit_pptx' ||
        name === 'office_export_pptx' || name === 'office_update_spreadsheet');
      const fastshGuidance = turn.permissionCap !== 'read_only' ? this.fastsh?.guidance({
        cwd: root ?? hostHomeDirectory(), workspaceRoot: root,
        ...(turn.worker?.worktreeRoot ? { worktreeRoot: turn.worker.worktreeRoot } : {}),
        protectedHome: this.snapshots.home, sessionId: turn.session.id, turnId: turn.turnId,
      }) ?? '' : '';
      const baseSystem = this.systemPrompt(session, root, extensions.skills, enabledPlugins, input.skillIds ?? [], 0,
        turn.orchestration?.context.collaborationMode !== 'single', content, skillPrompt.prompt, fastshGuidance,
        turn.permissionCap, turn.botId, taskProfile.guidance, durationMs => diagnostics.recordMemoryQuery(durationMs),
        browserRoute) +
        (options.systemAppend ? '\n\n' + options.systemAppend : '') +
        (turn.orchestration?.guidance ? '\n\n' + turn.orchestration.guidance : '');
      const summaryNote = '\n\n历史对话压缩摘要用于参考，以本轮用户要求为准。';
      const messages: ModelMessage[] = [];
      // 电脑操作截图只进入紧随其后的那次模型请求：以一条临时的图片消息随请求发送，模型回应后立即移除。
      // 它不进入工具结果（部分供应商会把工具结果里的图像序列化成 Base64 文本），也不写入会话历史或工具事件。
      const projectedFrames: ModelMessage[] = [];
      const releaseProjectedFrames = () => { projectedFrames.length = 0; };
      const injectProjectedFrames = () => {
        const images: Array<{ type: 'image'; image: Buffer; mimeType: string }> = [];
        for (const screenshotId of (turn.desktopScreenshots ?? []).splice(0)) {
          try {
            const frame = this.desktop!.projectFrame({ sessionId: session.id, turnId }, screenshotId, 'session');
            images.push({ type: 'image', image: frame.bytes, mimeType: frame.mimeType });
          } catch { /* 句柄过期、目标变化或未授权：模型只拿到工具结果里的文本句柄与说明。 */ }
        }
        if (images.length) {
          projectedFrames.push({ role: 'user', content: [
            { type: 'text', text: '以下是刚截取的目标窗口画面，仅随本次请求提供：' }, ...images,
          ] });
        }
      };
      const contextAssemblyStartedAt = performance.now();
      const promptText = buildPromptText(modelContent, textBlocks, imageAttachments);
      const contextWindow = stats.contextWindow;
      const experiment = footprintExperiment();
      const windowSpec = { contextWindow, budgetMode: windowResolution?.budgetMode,
        maxInputTokens: windowResolution?.maxInputTokens, maxOutputTokens };
      const messageCache: FootprintInput['cache'] = experiment.enabled ? new WeakMap() : undefined;
      let measuredTools: number | undefined;
      if (deferSummary && retainedHistory.length >= 4 && (pressure || legacyPressure)) {
        measuredTools = toolDefinitionCost(tools);
        const { capacity } = inputWindow(windowSpec);
        const fixed = estimateTokens(baseSystem + summaryNote) + measuredTools + estimateTokens(promptText)
          + imageAttachments.length * 1024 + estimateTokens(handoffPrefix ?? '');
        const available = !knownWindow || capacity === undefined ? undefined : capacity - fixed;
        const recoverable = retainedHistory.reduce((sum, msg) => sum + estimateTokens(msg.content),
          summary ? estimateTokens(summaryPrefix + summary) : 0);
        if (pressure ? shouldCompactHistory(capacity, fixed, recoverable) : available === undefined || available > 0) {
          await compactHistory(available);
        }
      }
      const fullHistory = cursor === (session.compactedBeforeSeq ?? 0) ? retainedHistory : uncompressedMessages(past, cursor);
      let history = fullHistory;
      let activeSeqs: Set<number> | undefined;
      const activeHistory = () => {
        if (activeSeqs) return activeSeqs;
        const boundary = input.newTask ? undefined : taskBoundary({
          sessionId, currentContent: content, currentTurnId: turnId, replyToEventId: input.replyToMessageId,
          events: past,
        }, past);
        activeSeqs = new Set(boundary?.eventSeqs);
        for (const seq of boundary?.withdrawnEventSeqs ?? []) activeSeqs.delete(seq);
        return activeSeqs;
      };
      const system = baseSystem + (summary ? summaryNote : '');
      const systemCost = estimateTokens(system);
      let toolCost = 0;
      let skillInputCapacity = contextWindow;
      if (contextWindow > 0) {
        const budgetMode = windowResolution?.budgetMode ?? 'total';
        const currentCost = estimateTokens(promptText) + imageAttachments.length * 1024;
        const handoffCost = handoffPrefix ? estimateTokens(handoffPrefix) : 0;
        const { capacity } = inputWindow(windowSpec);
        const inputCapacity = !experiment.window && budgetMode === 'input'
          ? (windowResolution?.maxInputTokens ?? contextWindow)
          : capacity ?? contextWindow;
        const summaryCost = summary ? estimateTokens(summaryPrefix + summary) : 0;
        const toolBudget = inputCapacity - systemCost - currentCost - handoffCost - summaryCost;
        const originalTools = tools;
        tools = fitToolsToBudget(tools, toolBudget);
        toolCost = tools === originalTools && measuredTools !== undefined ? measuredTools : toolDefinitionCost(tools);
        skillInputCapacity = inputCapacity - toolCost;
        const mandatoryCost = systemCost + currentCost + handoffCost + toolCost + summaryCost;
        if (mandatoryCost > inputCapacity) {
          this.compactionObservation.mandatoryBudgetExceeded++;
          turnCompactionObs.mandatoryBudgetExceeded++;
          throw new ApiError(40901, `目标模型输入预算不足：系统提示、核心工具定义、摘要与本轮输入预计占用 ${mandatoryCost} tokens，输入上限为 ${inputCapacity}。请缩短本轮消息、附件、减少同时启用的插件或切换更大窗口模型`);
        }
        // P1-1：预留比例仅用于上下文规划，实际 maxOutputTokens 在每次出站请求前按真实输入重新计算。
        const historyBudget = inputCapacity - mandatoryCost;
        if (fullHistory.reduce((sum, item) => sum + estimateTokens(item.content), 0) > historyBudget) {
          history = fitHistoryToBudget(fullHistory, historyBudget, activeHistory());
        }
      }
      turn.modelSpec = {
        contextWindow,
        ...(windowResolution?.budgetMode ? { budgetMode: windowResolution.budgetMode } : {}),
        ...(windowResolution?.maxInputTokens !== undefined ? { maxInputTokens: windowResolution.maxInputTokens } : {}),
        ...(mainDeclaredOutput !== undefined ? { maxOutputTokens: mainDeclaredOutput } : {}),
        requiresMaxOutputTokens: selection.provider.apiType === 'anthropic',
        defaultRequiredOutputTokens: resolveDefaultMaxOutputTokens(selection),
      };
      if (process.env.CREAONE_COMMAND_LOG_FOLDING === '1' && tools.run_shell && tools.read_session_history &&
          root && !options.cwd && turn.permissionCap !== 'read_only') turn.commandLogs = new TurnCommandLogs();
      if (experiment.enabled && !contextWindow) toolCost = toolDefinitionCost(tools);
      if (summary) messages.push({ role: 'user', content: summaryPrefix + summary });
      const historySources = new Map<ModelMessage, number>();
      const protectedSeqs = new Set<number>();
      const historyBySeq = new Map(fullHistory.map(item => [item.seq, item.content]));
      const historyActive = activeHistory();
      const recentProgressSeqs = new Set(history.filter(item => item.role === 'assistant' &&
        historyActive.has(item.seq))
        .slice(-2).map(item => item.seq));
      for (const item of history) {
        const message = { role: item.role, content: item.content };
        historySources.set(message, item.seq);
        if (item.seq !== 0 && item.role === 'user') {
          protectedSeqs.add(item.seq);
        } else if (item.seq !== 0 && historyActive.has(item.seq) &&
          (recentProgressSeqs.has(item.seq) || item.content.includes('下一步') || item.content.includes('待办'))) {
          protectedSeqs.add(item.seq);
        }
        messages.push(message);
      }
      let historyChanged = history !== fullHistory;
      let omissionNotice: ModelMessage | undefined;
      const syncOmissionNotice = (lookup: boolean) => {
        const visible = new Set<number>();
        for (const message of messages) {
          if (message === omissionNotice) continue;
          const seq = historySources.get(message);
          if (seq && message.content === historyBySeq.get(seq)) visible.add(seq);
        }
        const marker = historyOmissionMarker(fullHistory, visible, lookup);
        if (!marker) {
          if (omissionNotice) {
            const index = messages.indexOf(omissionNotice);
            if (index >= 0) {
              messages.splice(index, 1);
              protectedMessages.delete(omissionNotice);
              historyChanged = true;
            }
            omissionNotice = undefined;
          }
          return;
        }
        if (omissionNotice?.content === marker && messages.includes(omissionNotice)) return;
        if (omissionNotice) {
          const index = messages.indexOf(omissionNotice);
          if (index >= 0) messages.splice(index, 1);
          protectedMessages.delete(omissionNotice);
        }
        omissionNotice = { role: 'user', content: marker };
        protectedMessages.add(omissionNotice);
        const currentIndex = messages.indexOf(currentUserMessage);
        messages.splice(currentIndex < 0 ? messages.length : currentIndex, 0, omissionNotice);
        historyChanged = true;
      };
      const recordHistory = () => {
        historyChanged = false;
        const retained = new Map<number, string>();
        for (const message of messages) {
          const seq = historySources.get(message);
          if (seq && typeof message.content === 'string') retained.set(seq, message.content);
        }
        let count = 0;
        let tokens = 0;
        for (const item of fullHistory) {
          const visible = retained.get(item.seq) ?? '';
          if (visible === item.content) continue;
          count++;
          tokens += Math.max(0, estimateTokens(item.content) - estimateTokens(visible));
        }
        this.compactionObservation.historyTrimmedMessages += count - turnCompactionObs.historyTrimmedMessages;
        this.compactionObservation.historyTrimmedTokens += tokens - turnCompactionObs.historyTrimmedTokens;
        turnCompactionObs.historyTrimmedMessages = count;
        turnCompactionObs.historyTrimmedTokens = tokens;
      };
      if (handoffPrefix) messages.push({ role: 'user', content: handoffPrefix });
      let imageFallbackApplied = false;
      let desktopImageFallbackUsed = false;
      const imageParts = buildImageParts(imageAttachments);
      const protectedMessages = new Set<ModelMessage>();
      let currentUserMessage: ModelMessage = imageParts.length > 0
        ? { role: 'user', content: [{ type: 'text', text: promptText }, ...imageParts] }
        : { role: 'user', content: promptText };
      protectedMessages.add(currentUserMessage);
      messages.push(currentUserMessage);
      diagnostics.recordContextAssembly(performance.now() - contextAssemblyStartedAt);
      endSetup();
      let retries = 0;
      let lengthContinuations = 0;
      let lengthIdleResponses = 0;
      const seenLengthTexts = new Set<string>();
      let nextSeparate = false;
      let lastMetricsMs = -Infinity;
      let deliveredConfirmed = false;
      const confirmDelivered = () => {
        if (deliveredConfirmed) return;
        deliveredConfirmed = true;
        turn.deliveredConfirmed = true;
        if (skillPrompt.included.length) {
          const loaded = {
            ...scope,
            skills: skillPrompt.included.map(skill => ({ ...skill, status: 'delivered' as const })),
          };
          const loadedEventId = this.appendEvent(sessionId, 'system', 'skills_loaded', loaded);
          this.publish('skills_loaded', loaded, undefined, loadedEventId);
        }
        options.onDelivered?.();
      };
      const emitText = (delta: string, separate: boolean) => {
        if (separate && text) turn.answerStart = text.length;
        if (separate && text && !text.endsWith('\n\n')) {
          const separator = text.endsWith('\n') ? '\n' : '\n\n';
          text += separator;
          this.publish('text_delta', { ...scope, delta: separator });
        }
        text += delta;
        this.publish('text_delta', { ...scope, delta });
      };
      const projectionOrigins = new WeakMap<object, unknown>();
      const projectPart = (part: { toolName: string; toolCallId: string; output: object },
        historyLookup: boolean, maxEvidenceChars?: number) => {
        const output = projectionOrigins.get(part.output) ?? part.output;
        const eventId = turn.resultEvents?.get(part.toolCallId);
        const projected = projectToolResultForBudget({
          output, toolName: part.toolName, toolCallId: part.toolCallId, eventId,
          historyLookup: historyLookup && (Boolean(eventId) || part.toolName === 'read_session_history' ||
            part.toolName === LOAD_SKILL_TOOL_NAME),
          maxEvidenceChars,
        });
        if (!projected || projected.length + 48 >= JSON.stringify(part.output).length) return undefined;
        const result = { type: 'text' as const, value: projected };
        projectionOrigins.set(result, output);
        return result;
      };
      let afterTools = false;
      const streamStep = async (step: number, stepTools: ToolSet | undefined, separateOnStart: boolean) => {
        stats = { ...stats, steps: stats.steps + 1 };
        let retryRequest = retries > 0;
        for (let streamRetries = 0; ;) {
          signal.throwIfAborted();
          this.usage?.before(scope, 'main');
          signal.throwIfAborted();
          // 仅在工具返回后的正常模型步骤接收。网络重试沿用同一份消息。
          if (afterTools) {
            afterTools = false;
            for (let pulled = 0; pulled < 32; pulled++) {
              const instruction = this.takeInstruction?.(sessionId, turnId);
              if (!instruction) break;
              turn.progressGuard?.noteProgress();
              const supplementMsg: ModelMessage = { role: 'user', content: instruction };
              protectedMessages.add(supplementMsg);
              messages.push(supplementMsg);
            }
            if (turn.pendingProgressNotices?.length) {
              for (const notice of turn.pendingProgressNotices.splice(0)) {
                messages.push({ role: 'user', content: notice });
              }
            }
          }
          // 多步桌面操作循环即时折叠过期观察的控件数组（始终保留最新 1 次），不等到上下文 92% 满才裁剪。
          if (step > 0) {
            collapseStaleDesktopObservations(messages);
          }
          // 工具集合与历史以真正出站的本步为准。替换过的消息是新对象，旧的成本不会复用。
          const measure = () => estimateRequestFootprint({
            ...windowSpec, systemTokens: systemCost, toolTokens: stepTools ? toolCost : 0,
            messages, frames: projectedFrames, cache: messageCache, sources: turn.commandSources,
          });
          const initialFootprint = experiment.window ? measure() : undefined;
          const legacyInput = () => messages.reduce((sum, msg) => {
            const raw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
            return sum + estimateTokens(raw ?? '');
          }, systemCost);
          if (contextWindow > 0) {
            const measured = initialFootprint?.remaining !== undefined ? initialFootprint : undefined;
            const estimateMessageTokens = () => measured
              ? measure().inputTokens : legacyInput() + projectedFrames.length * 1024;
            const threshold = Math.floor((measured?.capacity ?? (
              windowResolution?.budgetMode === 'input' ? contextWindow :
                Math.min(contextWindow, windowResolution?.maxInputTokens ?? contextWindow))) * 0.92);
            let usedTokens = measured?.inputTokens ?? estimateMessageTokens();
            if (step > 0 && usedTokens > threshold) {
              const historyLookup = Boolean(stepTools?.read_session_history);
              for (let i = 1; i < messages.length - 4; i++) {
                const msg = messages[i];
                if (msg.role !== 'tool' || !Array.isArray(msg.content)) continue;
                let shrunk = false;
                const nextContent = msg.content.map(part => {
                  if (part.type === 'tool-result' && typeof part.output === 'object' && part.output !== null) {
                    if (part.toolName === 'run_shell' && turn.commandLogs?.lookup(part.toolCallId, part.output)) return part;
                    if (JSON.stringify(part.output).length <= 600) return part;
                    const output = projectPart(part, historyLookup);
                    if (!output) return part;
                    shrunk = true;
                    return { ...part, output };
                  }
                  return part;
                });
                if (shrunk) {
                  messages[i] = { ...msg, content: nextContent };
                  usedTokens = estimateMessageTokens();
                  if (usedTokens <= threshold) break;
                }
              }
            }
            if (turn.commandLogs && step > 0 && usedTokens > threshold) {
              const capacity = inputWindow(windowSpec).capacity ?? contextWindow;
              const fits = () => {
                const current = measure();
                return current.missing || current.inputTokens <= capacity;
              };
              if (!fits()) {
                turn.commandLogs.relieve(messages, fits);
                usedTokens = estimateMessageTokens();
              }
            }
          }
          executedCallIds.clear();
          const stepStartMs = performance.now();
          const modelIdleTimeoutMs = 180_000;
          const stepController = new AbortController();
          const stepSignal = AbortSignal.any([signal, stepController.signal]);
          let idleTimer: ReturnType<typeof setTimeout> | undefined;
          let stepTimedOut = false;
          let pendingToolCalls = 0;
          let stepText = '';
          let stepReasoning = '';
          let toolCount = 0;
          let modelRequestId = '';
          let modelRequestFinished = false;
          let streamSucceeded = false;
          const toolArgumentDeltas = new Set<string>();
          let releaseModelSlot = () => {};
          let releaseTurnSlot: (() => void) | undefined;
          let endRequest: (() => void) | undefined;
          let budgetReservation: TaskBudgetReservation | undefined;
          let requestDispatched = false;
          const logicalTaskId = turn.budgetContext?.logicalTaskId ?? this.usage?.logicalTaskIdOf(scope) ?? `turn:${sessionId}:${turnId}`;
          const budgetContext: TaskBudgetContext = turn.budgetContext
            ? {
                ...turn.budgetContext,
                logicalTaskId,
                sessionId,
                turnId,
                phase: turn.worker ? 'implementing' : (step === 0 ? turn.budgetContext.phase ?? 'main' : 'followup'),
                attempt: streamRetries + 1,
                harnessId: 'creaone-native',
                modelSource: 'creaone',
                providerId: selection.provider.id,
                ...(selection.transport?.connectionId ? { connectionId: selection.transport.connectionId } : {}),
                providerName: selection.provider.name,
                modelId: selection.id,
                controlMode: 'enforced_pre_request',
              }
            : {
                logicalTaskId,
                kind: turn.worker ? 'workflow' : (taskProfile.tier === 'light' ? 'chat_simple' : 'chat_standard'),
                sessionId,
                turnId,
                phase: turn.worker ? 'implementing' : (step === 0 ? 'main' : 'followup'),
                attempt: streamRetries + 1,
                harnessId: 'creaone-native',
                modelSource: 'creaone',
                providerId: selection.provider.id,
                ...(selection.transport?.connectionId ? { connectionId: selection.transport.connectionId } : {}),
                providerName: selection.provider.name,
                modelId: selection.id,
                controlMode: 'enforced_pre_request',
              };
          let stepInputTokens: number | undefined;
          let stepOutputTokens: number | undefined;
          let stepInputReported = false;
          let stepOutputReported = false;
          let stepUsageEstimated = false;
          let stepCacheReadTokens: number | undefined;
          let stepCacheCreationTokens: number | undefined;
          let stepUncachedTokens: number | undefined;
          let stepCacheReported = false;
          let stepCacheCreationReported = false;
          const beginModelRequest = () => {
            endRequest?.();
            endRequest = diagnostics.beginModelRequest(retryRequest);
            retryRequest = false;
            if (modelRequestId && !modelRequestFinished) {
              turnPerformance.accept({ type: 'finish', requestId: modelRequestId, outcome: 'error' });
            }
            modelRequestId = `${turnId}:request:${++modelRequestSequence}`;
            modelRequestFinished = false;
            const startedAt = performance.now();
            turnPerformance.accept({ type: 'start', requestId: modelRequestId, source: 'provider', at: startedAt });
            this.publish('turn_metrics', { ...scope, stats: applyTurnThroughput('waiting') });
            lastMetricsMs = startedAt;
          };
          const clearIdleTimeout = () => {
            if (idleTimer !== undefined) {
              clearTimeout(idleTimer);
              idleTimer = undefined;
            }
          };
          const armIdleTimeout = () => {
            clearIdleTimeout();
            if (pendingToolCalls > 0 || signal.aborted) return;
            idleTimer = setTimeout(() => {
              stepTimedOut = true;
              stepController.abort();
            }, modelIdleTimeoutMs);
          };
          try {
            const endProviderWait = diagnostics.begin('providerWaitMs');
            try {
              releaseModelSlot = await this.acquireModelRequestSlot(selection.provider.id, 'foreground', stepSignal);
            } finally {
              endProviderWait();
            }
            signal.throwIfAborted();
            releaseTurnSlot = () => releaseModelSlot();
            turn.releaseModelSlot = releaseTurnSlot;
            armIdleTimeout();
            const looseSchemaOptions: ProviderOptionsMap | undefined =
              stepTools && needsLooseSchema ? { openai: { strictJsonSchema: false } } : undefined;
            const reasoningOptions = reasoningProviderOptions(selection, input.reasoning) ?? {};
            // 仅在 Anthropic 协议直连时启用 ephemeral cacheControl；其他厂商绝不透传专有字段。
            const anthropicCacheOptions: ProviderOptionsMap | undefined =
              selection.provider.apiType === 'anthropic'
                ? { anthropic: { cacheControl: { type: 'ephemeral' } } }
                : undefined;
            const providerOptions = mergeProviderOptions(looseSchemaOptions, reasoningOptions, anthropicCacheOptions) as
              Parameters<typeof streamText>[0]['providerOptions'];
            // P1-1（第四轮）：严格分优先级压缩，绝不删除 currentUserMessage 或任何补充指令。
            const stepToolTokens = stepTools ? (stepTools === tools ? toolCost : toolDefinitionCost(stepTools)) : 0;
            const measureActual = () => estimateRequestFootprint({
              ...windowSpec, systemTokens: systemCost, toolTokens: stepToolTokens,
              messages, frames: projectedFrames, cache: messageCache, sources: turn.commandSources,
            });
            let stepFootprint = measureActual();
            let stepBudget = resolveSingleRequestBudget(turn.modelSpec, stepFootprint.inputTokens);
            syncOmissionNotice(Boolean(stepTools?.read_session_history));
            stepFootprint = measureActual();
            stepBudget = resolveSingleRequestBudget(turn.modelSpec, stepFootprint.inputTokens);
            // 阶段 1：先折叠较早的大 tool-result，避免仅因工具输出膨胀而删除任务目标或进展。
            if (!stepBudget.ok) {
              for (let i = 0; i < messages.length && !stepBudget.ok; i++) {
                const msg = messages[i];
                if (msg.role !== 'tool' || !Array.isArray(msg.content)) continue;
                let shrunk = false;
                const nextContent = msg.content.map(part => {
                  if (part.type !== 'tool-result') return part;
                  const output = projectPart(part, Boolean(stepTools?.read_session_history));
                  if (!output) return part;
                  shrunk = true;
                  return { ...part, output };
                });
                if (!shrunk) continue;
                const prev = messages[i];
                messages[i] = { ...msg, content: nextContent };
                const retryFootprint = measureActual();
                if (retryFootprint.inputTokens < stepFootprint.inputTokens) {
                  stepFootprint = retryFootprint;
                  stepBudget = resolveSingleRequestBudget(turn.modelSpec, stepFootprint.inputTokens);
                } else {
                  messages[i] = prev;
                }
              }
            }
            // 阶段 2：仅移除未受保护的旧轮次历史，保留任务保留集中的目标、纠正、未决项与进展。
            if (!stepBudget.ok) {
              while (!stepBudget.ok) {
                const taskIdx = messages.indexOf(currentUserMessage);
                if (taskIdx <= 0) break;
                const index = messages.findIndex((message, position) => {
                  if (position >= taskIdx || protectedMessages.has(message)) return false;
                  const seq = historySources.get(message);
                  return seq !== undefined && seq !== 0 && message.role !== 'user' && !protectedSeqs.has(seq) && !activeHistory().has(seq);
                });
                if (index < 0) break;
                const removed = messages.splice(index, 1);
                historyChanged = true;
                const retryFootprint = measureActual();
                if (retryFootprint.inputTokens < stepFootprint.inputTokens) {
                  stepFootprint = retryFootprint;
                  stepBudget = resolveSingleRequestBudget(turn.modelSpec, stepFootprint.inputTokens);
                } else {
                  messages.splice(index, 0, ...removed);
                  break;
                }
              }
            }
            if (!stepBudget.ok) {
              syncOmissionNotice(Boolean(stepTools?.read_session_history));
              stepFootprint = measureActual();
              stepBudget = resolveSingleRequestBudget(turn.modelSpec, stepFootprint.inputTokens);
            }
            // 阶段 3a：在 currentUserMessage 之后，折叠较早的纯文本续写轮次（保留所有受保护消息、tool 配对及尾部最近两条）。
            if (!stepBudget.ok) {
              const taskIdx = messages.indexOf(currentUserMessage);
              const startIdx = taskIdx >= 0 ? taskIdx + 1 : 0;
              let tailStart = Math.max(startIdx, messages.length - 2);
              if (messages[tailStart]?.role === 'tool' && tailStart > startIdx && messages[tailStart - 1]?.role === 'assistant') {
                tailStart -= 1;
              }
              if (tailStart - startIdx > 1) {
                const middle = messages.slice(startIdx, tailStart);
                const canFold = middle.every(msg =>
                  !protectedMessages.has(msg) &&
                  !protectedSeqs.has(historySources.get(msg) ?? -1) &&
                  msg.role !== 'tool' &&
                  !(msg.role === 'assistant' && Array.isArray(msg.content) && msg.content.some(part => part.type === 'tool-call')),
                );
                if (canFold) {
                  const retained = text.trim();
                  for (const maxExcerpt of [1600, 600, 200]) {
                    const half = Math.floor(maxExcerpt / 2);
                    const excerpt = retained.length > maxExcerpt
                      ? `${retained.slice(0, half)}\n…（中间已生成内容已省略以控制单次输入窗口）…\n${retained.slice(-half)}`
                      : retained;
                    if (!excerpt) continue;
                    const summaryMsg: ModelMessage = { role: 'assistant', content: excerpt };
                    messages.splice(startIdx, tailStart - startIdx, summaryMsg);
                    const retryFootprint = measureActual();
                    if (retryFootprint.inputTokens < stepFootprint.inputTokens) {
                      stepFootprint = retryFootprint;
                      stepBudget = resolveSingleRequestBudget(turn.modelSpec, stepFootprint.inputTokens);
                      break;
                    }
                    messages.splice(startIdx, 1, ...middle);
                  }
                }
              }
            }
            // 阶段 3b（第五轮 P1-1）：字符串与数组正文使用同一收敛缩减规则（仅缩短请求副本，内存 text 完整保留）。
            const shrinkAssistantTextOnce = (raw: string): string | null => {
              if (raw.length <= 320) return null;
              const keep = Math.max(160, Math.floor(raw.length / 2));
              const prefix = '…（前段已省略）…\n';
              if (prefix.length + keep >= raw.length) return null;
              return prefix + raw.slice(-keep);
            };
            if (!stepBudget.ok) {
              for (let i = 0; i < messages.length && !stepBudget.ok; i++) {
                const msg = messages[i];
                if (msg.role !== 'assistant' || protectedMessages.has(msg)) continue;
                const msgSeq = historySources.get(msg);
                if (msgSeq !== undefined && protectedSeqs.has(msgSeq)) continue;
                while (!stepBudget.ok) {
                  signal.throwIfAborted();
                  const current = messages[i];
                  if (current.role !== 'assistant') break;
                  let candidate: ModelMessage | null = null;
                  if (typeof current.content === 'string') {
                    const shortened = shrinkAssistantTextOnce(current.content);
                    if (shortened !== null) candidate = { ...current, content: shortened };
                  } else if (Array.isArray(current.content) && !current.content.some(part => part.type === 'tool-call')) {
                    let shrunk = false;
                    const nextContent = current.content.map(part => {
                      if (part.type !== 'text') return part;
                      const shortened = shrinkAssistantTextOnce(part.text);
                      if (shortened === null) return part;
                      shrunk = true;
                      return { ...part, text: shortened };
                    });
                    if (shrunk) candidate = { ...current, content: nextContent };
                  }
                  if (!candidate) break;
                  messages[i] = candidate;
                  const retryFootprint = measureActual();
                  if (retryFootprint.inputTokens < stepFootprint.inputTokens) {
                    stepFootprint = retryFootprint;
                    stepBudget = resolveSingleRequestBudget(turn.modelSpec, stepFootprint.inputTokens);
                  } else {
                    messages[i] = current;
                    break;
                  }
                }
              }
            }
            // 阶段 4：尾部单条 tool-result 自身超窗时（如长输出子代理汇总），保留 toolCallId 配对并收敛缩减正文。
            if (!stepBudget.ok) {
              const historyLookup = Boolean(stepTools?.read_session_history);
              const evidenceLengths = historyLookup ? [1_200, 600, 240, 0] : [1_200, 600, 240];
              for (let i = messages.length - 1; i >= 0 && !stepBudget.ok; i--) {
                const msg = messages[i];
                if (msg.role !== 'tool' || !Array.isArray(msg.content)) continue;
                signal.throwIfAborted();
                let smallest: {
                  content: typeof msg.content;
                  footprint: ReturnType<typeof measureActual>;
                  budget: ReturnType<typeof resolveSingleRequestBudget>;
                } | undefined;
                // 优先保留尽量完整的证据；仅投影自身仍超窗时逐级缩短证据，定位与回查引用始终保留。
                for (const maxEvidenceChars of evidenceLengths) {
                  let shrunk = false;
                  const nextContent = msg.content.map(part => {
                    if (part.type !== 'tool-result') return part;
                    const output = projectPart(part, historyLookup, maxEvidenceChars);
                    if (!output) return part;
                    shrunk = true;
                    return { ...part, output };
                  });
                  if (!shrunk) continue;
                  const current = messages[i];
                  messages[i] = { ...msg, content: nextContent };
                  const retryFootprint = measureActual();
                  if (retryFootprint.inputTokens < stepFootprint.inputTokens) {
                    const retryBudget = resolveSingleRequestBudget(turn.modelSpec, retryFootprint.inputTokens);
                    if (retryBudget.ok) {
                      stepFootprint = retryFootprint;
                      stepBudget = retryBudget;
                      break;
                    }
                    if (!smallest || retryFootprint.inputTokens < smallest.footprint.inputTokens) {
                      smallest = { content: nextContent, footprint: retryFootprint, budget: retryBudget };
                    }
                  }
                  messages[i] = current;
                }
                if (!stepBudget.ok && smallest) {
                  messages[i] = { ...msg, content: smallest.content };
                  stepFootprint = smallest.footprint;
                  stepBudget = smallest.budget;
                }
              }
            }
            // 最后兜底：仅对非当前输入的历史助手正文做首尾节选，保留末尾进展并给出原事件序号，不删除任何用户要求。
            if (!stepBudget.ok) {
              for (let i = 0; i < messages.length && !stepBudget.ok; i++) {
                const msg = messages[i];
                if (msg.role !== 'assistant' || protectedMessages.has(msg)) continue;
                const seq = historySources.get(msg);
                if (seq === undefined || typeof msg.content !== 'string') continue;
                const original = msg;
                while (!stepBudget.ok) {
                  const current = messages[i];
                  if (current.role !== 'assistant' || typeof current.content !== 'string' || current.content.length < 240) break;
                  const tag = `…[节选 #${seq}，完整原文用 read_session_history 回查]…`;
                  const keepChars = Math.max(80, Math.floor(current.content.length * 0.6));
                  const nextText = current.content.slice(0, Math.floor(keepChars / 2)) + tag +
                    current.content.slice(-Math.ceil(keepChars / 2));
                  if (nextText.length >= current.content.length) break;
                  messages[i] = { ...current, content: nextText };
                  const retryFootprint = measureActual();
                  if (retryFootprint.inputTokens < stepFootprint.inputTokens) {
                    stepFootprint = retryFootprint;
                    stepBudget = resolveSingleRequestBudget(turn.modelSpec, stepFootprint.inputTokens);
                  } else {
                    messages[i] = current;
                    break;
                  }
                }
                if (messages[i] !== original) historyChanged = true;
              }
              syncOmissionNotice(Boolean(stepTools?.read_session_history));
              stepFootprint = measureActual();
              stepBudget = resolveSingleRequestBudget(turn.modelSpec, stepFootprint.inputTokens);
            }
            if (!stepBudget.ok) {
              const budgetReason = `目标模型单次输入预算不足（预计 ${stepFootprint.inputTokens} tokens，上限 ${stepBudget.inputLimit} tokens，缺口 ${stepBudget.overflowTokens} tokens）`;
              if (text.trim().length > 0) {
                return { budgetExhausted: true as const, budgetReason, toolCount: 0, stepText: '', finish: 'stop' as const, result: undefined };
              }
              throw new ApiError(40901, budgetReason);
            }
            if (contextWindow > 0) {
              const measuredFinal = initialFootprint?.remaining !== undefined ? stepFootprint : undefined;
              const finalThreshold = Math.floor((measuredFinal?.capacity ?? (
                windowResolution?.budgetMode === 'input' ? contextWindow :
                  Math.min(contextWindow, windowResolution?.maxInputTokens ?? contextWindow))) * 0.92);
              const finalUsed = measuredFinal
                ? measuredFinal.inputTokens
                : legacyInput() + projectedFrames.length * 1024;
              turn.skillBudget?.reset((measuredFinal ? finalThreshold : Math.min(finalThreshold, skillInputCapacity)) - finalUsed);
            }
            // start-step 要等上游响应头到达后才出现；请求起点必须落在取得模型名额、
            // 即将调用 streamText 发起 HTTP 请求的位置，否则长首字等待会被漏掉。
            beginModelRequest();
            const stepMaxOutputTokens = stepBudget.maxOutputTokens;
            if (historyChanged) recordHistory();
            if (turn.loadedSkillFingerprints?.size) {
              for (const message of messages) {
                if (message.role !== 'tool') continue;
                for (const part of message.content) {
                  if (part.type !== 'tool-result' || part.toolName !== LOAD_SKILL_TOOL_NAME) continue;
                  const original = projectionOrigins.get(part.output) as { value?: { id?: string; fingerprint?: string } } | undefined;
                  const skill = original?.value;
                  if (!skill?.id || !skill.fingerprint || turn.loadedSkillFingerprints.get(skill.id) !== skill.fingerprint) continue;
                  turn.skillBudget?.forget(skill.id);
                  turn.loadedSkillFingerprints.delete(skill.id);
                  const index = turn.loadedSkills?.findIndex(item => item.id === skill.id) ?? -1;
                  if (index >= 0) turn.loadedSkills?.splice(index, 1);
                  projectionOrigins.delete(part.output);
                }
              }
            }
            const footprint = experiment.enabled ? stepFootprint : undefined;
            const useBudget = experiment.budget && footprint && !footprint.missing;
            const legacy = requestFootprints.hasSubscribers || (this.budgetLedger && !useBudget) ? legacyInput() : undefined;
            if (footprint && requestFootprints.hasSubscribers) {
              requestFootprints.publish({ ...footprint, scope: 'main', step, legacyInput: legacy });
            }
            if (this.budgetLedger) {
              const estInput = useBudget ? footprint.inputTokens : legacy!;
              budgetReservation = this.budgetLedger.reserveRequest(
                { ...budgetContext, connectionIdentity: `${selection.provider.id}:${selection.id}` },
                {
                  requestId: modelRequestId,
                  estimatedInputTokens: estInput,
                  ...(stepMaxOutputTokens !== undefined ? { maxOutputTokens: stepMaxOutputTokens } : {}),
                },
              );
            }
            if (this.prefixDiagnostics) {
              this.prefixDiagnostics.record({
                logicalTaskId,
                requestId: modelRequestId,
                protocol: 'internal',
                phase: budgetContext.phase,
                modelId: selection.id,
                body: {
                  staticSystem: system,
                  tools: stepTools ? Object.keys(stepTools) : [],
                  messages: [...messages, ...projectedFrames],
                },
              });
            }
            stepSignal.throwIfAborted();
            requestDispatched = true;
            const result = streamText({
              onStepFinish: ({ usage }) => this.usage?.record(scope, 'main', usage),
              model, tools: stepTools, system, messages: [...messages, ...projectedFrames], abortSignal: stepSignal,
              maxRetries: 0,
              ...(stepMaxOutputTokens !== undefined ? { maxOutputTokens: stepMaxOutputTokens } : {}),
              providerOptions,
              onError: () => { /* 原始供应商错误可能包含请求头，统一由运行时处理。 */ },
            });
            let generatedCharacters = 0;
            let firstDeltaMs: number | undefined;
            let lastDeltaMs: number | undefined;
            let awaitingFirstStartStep = true;
            for await (const part of abortableStream(result.fullStream, signal)) {
              if (part.type === 'error') throw part.error;
              if (part.type === 'abort') {
                if (modelRequestId && !modelRequestFinished) {
                  turnPerformance.accept({ type: 'finish', requestId: modelRequestId, outcome: 'cancelled' });
                  modelRequestFinished = true;
                  applyTurnThroughput('stopped');
                }
                signal.throwIfAborted();
                if (stepTimedOut) throw new ApiError(50001, '模型响应超时，请稍后重试');
                continue;
              }
              if (part.type === 'start-step') {
                if (awaitingFirstStartStep) {
                  awaitingFirstStartStep = false;
                } else {
                  // 默认每轮 streamText 只有一步；若供应商/未来配置让单次流包含多步，
                  // 后续 start-step 仍各自建立请求，不与前一步串用计时。
                  beginModelRequest();
                }
              } else if (part.type === 'finish-step') {
                endRequest?.();
                if (modelRequestId && !modelRequestFinished) {
                  if (part.usage.outputTokens !== undefined) {
                    turnPerformance.accept({ type: 'usage', requestId: modelRequestId,
                      outputTokens: part.usage.outputTokens });
                  }
                  turnPerformance.accept({ type: 'finish', requestId: modelRequestId, outcome: 'complete' });
                  modelRequestFinished = true;
                  applyTurnThroughput(pendingToolCalls > 0 ? 'tool' : 'waiting');
                }
              } else if (modelRequestId &&
                  ((part.type === 'text-delta' && part.text) ||
                   (part.type === 'reasoning-delta' && part.text) ||
                   (part.type === 'tool-input-delta' && part.delta))) {
                const delta = part.type === 'tool-input-delta' ? part.delta : part.text;
                if (part.type === 'tool-input-delta') toolArgumentDeltas.add(part.id);
                firstOutputAt ??= performance.now();
                turnPerformance.accept({ type: 'output', requestId: modelRequestId, delta });
              } else if (part.type === 'tool-call' && modelRequestId &&
                  !toolArgumentDeltas.has(part.toolCallId)) {
                // 某些非流式工具协议只在终态给出完整参数；把它视为唯一一个有效参数增量。
                firstOutputAt ??= performance.now();
                turnPerformance.accept({ type: 'output', requestId: modelRequestId,
                  delta: JSON.stringify(part.input ?? {}) });
              }
              if ((part.type === 'text-delta' && part.text) ||
                  (part.type === 'reasoning-delta' && part.text) ||
                  part.type === 'tool-call' || part.type === 'tool-result' || part.type === 'tool-error') {
                confirmDelivered();
              }
              if (part.type === 'tool-call') {
                toolCount++;
                pendingToolCalls++;
                clearIdleTimeout();
              } else if (part.type === 'tool-result' || part.type === 'tool-error') {
                pendingToolCalls = Math.max(0, pendingToolCalls - 1);
                if (pendingToolCalls === 0) armIdleTimeout();
              } else if (pendingToolCalls === 0) {
                armIdleTimeout();
              }
              if (part.type === 'tool-error' && !executedCallIds.has(part.toolCallId)) {
                diagnostics.beginTool(part.toolName).finish(false);
                const toolName = stepTools && Object.hasOwn(stepTools, part.toolName) ? part.toolName : 'unknown_tool';
                const common = { ...scope, callId: part.toolCallId, toolName, ...turn.outputPosition?.() };
                const call = { ...common, args: {}, riskLevel: 'L1' as const };
                const failure = {
                  ...common, ok: false, code: 40001, summary: toolFailureSummary(part.error), output: null, durationMs: 0,
                };
                const callEventId = this.appendEvent(sessionId, 'tool', 'tool_call', call);
                const resultEventId = this.appendEvent(sessionId, 'tool', 'tool_result', failure);
                this.publish('tool_call', call, undefined, callEventId);
                this.publish('tool_result', failure, undefined, resultEventId);
              }
              if (part.type === 'text-delta' && part.text) {
                emitText(part.text, separateOnStart && !stepText);
                stepText += part.text;
              }
              if (part.type === 'reasoning-delta') {
                stepReasoning += part.text;
                reasoning += part.text;
                this.publish('reasoning_delta', { ...scope, delta: part.text });
              }
              if ((part.type === 'text-delta' && part.text) ||
                  (part.type === 'reasoning-delta' && part.text) ||
                  (part.type === 'tool-input-delta' && part.delta) ||
                  part.type === 'finish-step') {
                const now = performance.now();
                if (part.type === 'text-delta' || part.type === 'reasoning-delta') {
                  firstDeltaMs ??= now;
                  lastDeltaMs = now;
                  generatedCharacters += part.text.length;
                }
                if (now - lastMetricsMs >= metricsIntervalMs) {
                  this.publish('turn_metrics', { ...scope, stats: applyTurnThroughput() });
                  lastMetricsMs = now;
                }
              }
            }
            signal.throwIfAborted();
            if (stepTimedOut) throw new ApiError(50001, '模型响应超时，请稍后重试');
            const generationEndMs = lastDeltaMs ?? performance.now();
            const generationStartMs = firstDeltaMs !== lastDeltaMs ? firstDeltaMs ?? stepStartMs : stepStartMs;
            const generationMs = generationEndMs - generationStartMs;
            const resolvedUsage = await awaitWithAbort(result.usage, signal);
            if (modelRequestId && validTokens(resolvedUsage.outputTokens)) {
              turnPerformance.accept({ type: 'usage', requestId: modelRequestId,
                outputTokens: resolvedUsage.outputTokens });
            }
            const finishedStats = applyTurnThroughput(pendingToolCalls > 0 ? 'tool' : 'waiting');
            stats = await awaitWithAbort(collectStepStats(stats, result, generatedCharacters, generationMs, finishedStats.throughput,
              stepTokens => {
                diagnostics.recordStepTokens(stepTokens);
                stepInputTokens = stepTokens.inputTokens;
                stepOutputTokens = stepTokens.outputTokens;
                stepInputReported = Boolean(stepTokens.inputReported);
                stepOutputReported = Boolean(stepTokens.outputReported);
                stepUsageEstimated = Boolean(stepTokens.estimated);
                stepCacheReadTokens = stepTokens.cachedInputTokens;
                stepCacheCreationTokens = stepTokens.cacheCreationInputTokens;
                stepUncachedTokens = stepTokens.uncachedInputTokens;
                stepCacheReported = Boolean(stepTokens.cacheReported);
                stepCacheCreationReported = Boolean(stepTokens.cacheCreationReported);
              },
              { ...(modelRequestId ? { requestId: modelRequestId } : {}), source: 'provider' }), signal);
            if (stepInputTokens !== undefined) {
              // 输入暴涨只记录为观察（计入 contextGrowthObservations）：边读边解释或无工具正文都会命中，
              // 不能据此写入提示或强制收尾；异常空转仍由工具级无进展、重复失败和不确定写入判定处理。
              progressGuard.recordContextGrowth(stepInputTokens, toolCount > 0 && !stepText);
            }
            // 当前轮首个模型用量取得后才提供本轮明细，避免流式快照沿用上一轮。
            stats = { ...stats, lastTurnTelemetry: attachCompactionObservation(diagnostics.snapshot({
              progressInterventions: progressGuard.interventionCount,
              contextGrowthObservations: progressGuard.contextGrowthObservationCount,
              lastContextTokens: stats.lastContextTokens,
              model: stats.throughput?.model,
              ...(firstOutputAt !== undefined ? { firstOutputAt } : {}),
            })) };
            const finish = await awaitWithAbort(result.finishReason, signal);
            if (this.gate.hasPendingTurn(sessionId, turnId)) throw new ApiError(50001, '仍有未处理的工具审批');
            if (finish === 'error' || finish === 'content-filter') throw new ApiError(50001, '模型未能返回可用响应');
            streamSucceeded = true;
            return { result, toolCount, stepText, finish };
          } catch (error) {
            if (stepTimedOut && !signal.aborted) {
              throw new ApiError(50001, '模型响应超时，请稍后重试');
            }
            const failureKind = classifyProviderError(error);
            if (!imageFallbackApplied && imageParts.length > 0 && step === 0 && !signal.aborted &&
              !toolCount && !stepText && !stepReasoning && failureKind === 'unsupported_vision') {
              this.models.markVisionSupport?.(selection.provider.id, selection.id, false, selection);
              retryRequest = true;
              imageFallbackApplied = true;
              const fallbackMessage: ModelMessage = {
                role: 'user',
                content: buildPromptText(modelContent, textBlocks, imageAttachments.map(({ meta }) => ({ meta }))) +
                  '\n\n（注：' + unsupportedImagePrompt + '）',
              };
              const idx = messages.indexOf(currentUserMessage);
              protectedMessages.delete(currentUserMessage);
              currentUserMessage = fallbackMessage;
              protectedMessages.add(currentUserMessage);
              if (idx >= 0) messages[idx] = fallbackMessage;
              else messages.push(fallbackMessage);
              emitText('> ' + unsupportedImagePrompt + '\n\n', false);
              separateOnStart = true;
              nextSeparate = true;
              continue;
            }
            if (!desktopImageFallbackUsed && projectedFrames.length > 0 && !signal.aborted &&
              !toolCount && !stepText && !stepReasoning && failureKind === 'unsupported_vision') {
              this.models.markVisionSupport?.(selection.provider.id, selection.id, false, selection);
              retryRequest = true;
              desktopImageFallbackUsed = true;
              releaseProjectedFrames();
              messages.push({
                role: 'user',
                content: '（注：当前会话模型不支持图片输入，已省略刚才截取的临时窗口画面。请改用语义观察、结构化直读或视觉定位建议继续处理。）',
              });
              separateOnStart = true;
              nextSeparate = true;
              continue;
            }
            const canRetry = streamRetries < 1 && !signal.aborted && !toolCount && !stepText && !stepReasoning && failureKind === 'retryable_stream';
            if (canRetry) {
              streamRetries++;
              retryRequest = true;
              continue;
            }
            throw error;
          } finally {
            const anyReportedUsage = stepInputReported || stepOutputReported;
            const isEstimatedOnly = !anyReportedUsage && (stepOutputTokens ?? 0) > 0;
            const usageEstimated = isEstimatedOnly || (anyReportedUsage && (!stepInputReported || !stepOutputReported || stepUsageEstimated));
            // 仅当请求尚未真正派发给上游供应商时才释放预留；一旦已派发，即使在收到 usage 或正文前被停止，
            // 也必须保留请求次数与未知结算状态，避免账本少计已发生的上游请求。
            if (!requestDispatched) {
              budgetReservation?.cancel();
            } else {
              budgetReservation?.settle({
                requestId: modelRequestId,
                source: isEstimatedOnly ? 'estimated' : 'provider',
                ...(usageEstimated ? { usageEstimated: true } : {}),
                inputTokens: stepInputReported ? stepInputTokens : undefined,
                uncachedInputTokens: stepInputReported ? stepUncachedTokens : undefined,
                cacheReadInputTokens: stepCacheReadTokens,
                cacheCreationInputTokens: stepCacheCreationTokens,
                outputTokens: (stepOutputReported || isEstimatedOnly) ? stepOutputTokens : undefined,
                cacheReported: stepCacheReported,
                cacheCreationReported: stepCacheCreationReported,
                outcome: signal.aborted ? 'cancelled' : streamSucceeded ? 'complete' : 'error',
              });
            }
            if (modelRequestId && !modelRequestFinished) {
              turnPerformance.accept({ type: 'finish', requestId: modelRequestId,
                outcome: signal.aborted ? 'cancelled' : streamSucceeded ? 'complete' : 'error' });
              if (signal.aborted) applyTurnThroughput('stopped');
            }
            endRequest?.();
            if (turn.releaseModelSlot === releaseTurnSlot) turn.releaseModelSlot = undefined;
            releaseModelSlot();
            clearIdleTimeout();
          }
        }
      };
      let step = 0;
      let remindedUnfinished = false;
      let completedToolCalls = 0;
      for (; ; step++) {
        const outcome = await streamStep(step, tools, nextSeparate);
        if ('budgetExhausted' in outcome && outcome.budgetExhausted) {
          emitText(`\n\n（输出未完成：${outcome.budgetReason}，已保留以上已有内容。）`, false);
          break;
        }
        const { result, toolCount, stepText, finish } = outcome;
        if (!result) break;
        this.publish('turn_metrics', { ...scope, stats });
        lastMetricsMs = performance.now();
        if (toolCount) {
          completedToolCalls += toolCount;
          releaseProjectedFrames();
          messages.push(...(await awaitWithAbort(result.response, signal)).messages);
          injectProjectedFrames();
          afterTools = true;
          retries = 0;
          lengthContinuations = 0;
          lengthIdleResponses = 0;
          nextSeparate = true;
          if (turn.progressStopReason) break;
          continue;
        }
        if (finish === 'length') {
          retries = 0;
          nextSeparate = false;
          try {
            const responseMessages = (await awaitWithAbort(result.response, signal)).messages;
            releaseProjectedFrames();
            if (responseMessages.length > 0) messages.push(...responseMessages);
          } catch {
            // 若响应消息暂不可读，仍通过续写提示衔接上文。
          }
          // 进展判断只看“本次新增的有效内容”：排除纯空白与整段重复正文，避免首段正文永久掩盖后续空转。
          const normalized = stepText.replace(/\s+/gu, '');
          const effectiveText = normalized.length > 0 && !seenLengthTexts.has(normalized);
          if (normalized.length > 0) seenLengthTexts.add(normalized);
          lengthIdleResponses = effectiveText ? 0 : lengthIdleResponses + 1;
          if (lengthIdleResponses > 2) {
            // 保留已有内容并明确报告未完成，不伪造正常收尾，也不无限续写。
            emitText('（输出未完成：模型连续返回长度截断但未新增有效内容，已保留以上已有内容。）', false);
            break;
          }
          lengthContinuations++;
          messages.push({ role: 'user', content: '上一条回复因单次输出长度上限被截断，请紧接上文直接继续输出剩余内容，不要重复已输出部分或重复执行已完成工具。' });
          continue;
        }
        if (stepText.trim()) {
          // 终态收口兜底：本轮仍有排队或运行的 Worker 时最多提醒一次，要求主 Agent 核对真实终态再汇总。
          if (!remindedUnfinished && this.hasUnfinishedTasks(turn)) {
            remindedUnfinished = true;
            try {
              releaseProjectedFrames();
              messages.push(...(await awaitWithAbort(result.response, signal)).messages);
            } catch {
              // 响应消息暂不可读时仍通过提醒衔接，模型会基于已有上下文继续。
            }
            messages.push({ role: 'user', content: unfinishedTasksReminder });
            retries = 0;
            lengthContinuations = 0;
            nextSeparate = true;
            continue;
          }
          break;
        }
        if (retries++ >= 2) throw new ApiError(50001, '模型重试后仍未输出可用内容');
        nextSeparate = true;
        messages.push({ role: 'user', content: '上一轮模型未返回可见内容。请继续完成请求，并给出可见答复。' });
      }
      if (turn.progressStopReason) {
        releaseProjectedFrames();
        messages.push({ role: 'user', content: `[执行收敛保护] ${turn.progressStopReason} 请立即停止调用工具，直接汇总已完成进展、验证结果与明确阻塞原因。` });
        const convergenceOutcome = await streamStep(step, undefined, Boolean(text));
        if ('budgetExhausted' in convergenceOutcome && convergenceOutcome.budgetExhausted) {
          emitText(`\n\n（输出未完成：${convergenceOutcome.budgetReason}，已保留以上已有内容。）`, false);
        } else if (!convergenceOutcome.stepText.trim()) {
          emitText(turn.progressStopReason, !convergenceOutcome.stepText);
        }
      }
      stats = applyTurnThroughput('complete');
      countRoundOnce();
      await afterTurn();
      signal.throwIfAborted();
      stats = {
        ...stats,
        lastTurnTelemetry: attachCompactionObservation(diagnostics.snapshot({
          progressInterventions: progressGuard.interventionCount,
          contextGrowthObservations: progressGuard.contextGrowthObservationCount,
          lastContextTokens: stats.lastContextTokens,
          model: stats.throughput?.model,
          ...(firstOutputAt !== undefined ? { firstOutputAt } : {}),
        })),
      };
      if (!await this.finish(turn, text, reasoning, 'stop', stats, false, completedToolCalls)) return;
      // 仅当上下文已接近自动压缩阈值（同一 75%）才预生成摘要：低占用时下一轮不会压缩，
      // 提前生成只会白花额度。预生成仍异步，不阻塞本轮返回。
      const scheduledInputLimit = stats.contextInputLimit ?? stats.contextWindow;
      // 轮末临时工具结果不会进入下轮历史。试验组只为可复用的实际对话预生成。
      if (scheduledInputLimit > 0 && stats.lastContextTokens / scheduledInputLimit >= 0.75 &&
          (!pressure || shouldCompactHistory(inputWindow(windowSpec).capacity, systemCost + toolCost,
            fullHistory.reduce((sum, msg) => sum + estimateTokens(msg.content), estimateTokens(content) + estimateTokens(text))))) {
        this.backgroundSummaries.maybeSchedule(sessionId, selection);
      }
    } catch (error) {
      endSetup();
      turn.executionController.abort();
      turn.subagentController.abort();
      const cleanup = await awaitBoundedCleanup(
        [...turn.inFlightTools, ...turn.subagents, ...turn.projectActions],
        this.remainingCleanupGrace(turn),
      );
      const timedOutWrites = cleanup.timedOut ? [...(turn.inFlightWritableTools ?? [])] : [];
      if (cleanup.timedOut) {
        turn.closed = true;
        if (turn.tempDir && timedOutWrites.length) {
          const tempDir = turn.tempDir;
          turn.tempDir = undefined;
          this.queueTurnTempDirectoryCleanup(tempDir, timedOutWrites);
        }
      }
      // 未退出的写工具继续占用工作区隔离：同会话新轮次必须等待其真正结算。
      if (timedOutWrites.length) {
        const pending = this.orphanedWrites.get(sessionId) ?? new Set<Promise<unknown>>();
        for (const item of timedOutWrites) pending.add(item);
        this.orphanedWrites.set(sessionId, pending);
        for (const item of timedOutWrites) {
          void item.finally(() => {
            pending.delete(item);
            if (!pending.size && this.orphanedWrites.get(sessionId) === pending) {
              this.orphanedWrites.delete(sessionId);
            }
          }).catch(() => {});
        }
      }
      let checkpointFailed = false;
      try {
        // 写工具尚未退出时不得把当前磁盘状态当作已完成检查点，保留 before 检查点与恢复依据。
        await afterTurn(timedOutWrites.length ? { deferCheckpoint: true } : undefined);
      } catch (checkpointError) {
        error = checkpointError;
        checkpointFailed = true;
      }
      if (controller.signal.aborted && !checkpointFailed) {
        stats = applyTurnThroughput('stopped');
        // 本轮已实际执行步数后中止时仍幂等计入已执行轮次，避免「0 轮 25 步」或异常路径重复计轮。
        if (stats.steps > initialSteps) countRoundOnce();
        stats = {
          ...stats,
          lastTurnTelemetry: attachCompactionObservation(diagnostics.snapshot({
            progressInterventions: progressGuard.interventionCount,
            contextGrowthObservations: progressGuard.contextGrowthObservationCount,
            lastContextTokens: stats.lastContextTokens,
            model: stats.throughput?.model,
            ...(firstOutputAt !== undefined ? { firstOutputAt } : {}),
          })),
        };
        await this.finish(turn, text, reasoning, 'aborted', stats);
      } else {
        if (stats.steps > initialSteps) countRoundOnce();
        stats = {
          ...stats,
          lastTurnTelemetry: attachCompactionObservation(diagnostics.snapshot({
            progressInterventions: progressGuard.interventionCount,
            contextGrowthObservations: progressGuard.contextGrowthObservationCount,
            lastContextTokens: stats.lastContextTokens,
            model: stats.throughput?.model,
            ...(firstOutputAt !== undefined ? { firstOutputAt } : {}),
          })),
        };
        const { code, message } = apiError(error);
        // 无任何模型输出时的明确拒绝（鉴权/额度/限流/余额/上下文超限/模型/预算）
        // 可证明本轮输入未被接收，终态带分类证据供交接三态判定回 pending；
        // 普通断线等不分类，交接项保留 paused 待核对，不自动重发。
        const classified = firstOutputAt === undefined && !text.trim() && !reasoning.trim()
          ? classifyTurnError(error) : undefined;
        const explicitRejection = classified && ['auth', 'quota', 'rate_limited', 'insufficient_balance',
          'context_overflow', 'model', 'budget_exhausted'].includes(classified.category);
        const event: StreamEvents['turn_error'] = explicitRejection
          ? { ...scope, code, message, errorCategory: classified.category, outcomeStatus: 'failed',
              recoveryMode: classified.recoveryMode, sideEffectsObserved: false, confirmedZeroExecution: false }
          : { ...scope, code, message };
        let terminalEventId: string | undefined;
        let terminalCreatedAt: string | undefined;
        const handoffRelease = this.undeliveredHandoffRelease(turn);
        if (this.writer) {
          // 尽力补写可恢复的中间事件后再提交 turn_error。
          await this.writer.verifyTurnWrites(sessionId, turnId).catch(() => {});
          try {
            const result = await this.writer.commitTurn(this.store, event, {
              events: this.outputEvents(turn, text, reasoning), stats,
              ...(handoffRelease ? { releaseHandoffSelections: handoffRelease } : {}),
            });
            terminalEventId = result.eventId;
            terminalCreatedAt = result.createdAt;
          } finally {
            this.writer.clearTurnWrites(sessionId, turnId);
          }
        } else {
          terminalEventId = this.store.transaction(() => {
            this.persistOutput(turn, text, reasoning);
            this.store.updateSessionStats(sessionId, stats);
            terminalCreatedAt = new Date().toISOString();
            const eventId = this.store.append(sessionId, 'system', 'turn_error',
              { ...event, createdAt: terminalCreatedAt }, undefined, terminalCreatedAt);
            if (handoffRelease) {
              this.store.releaseSendingHandoffSelections(sessionId, handoffRelease.selectedIds, turnId);
            }
            return eventId;
          });
        }
        this.publish('turn_metrics', { ...scope, stats });
        this.publish('turn_error', event, undefined, terminalEventId, terminalCreatedAt);
      }
    } finally {
      turn.commandLogs?.clear();
      if (turn.tempDir) {
        const tempDir = turn.tempDir;
        turn.tempDir = undefined;
        const deferredWrites = [...(turn.inFlightWritableTools ?? [])];
        this.queueTurnTempDirectoryCleanup(tempDir, deferredWrites);
      }
    }
  }

  /** 本轮是否仍有排队或运行的后台 Worker；只有带编排器的主轮次才需要收口。 */
  private hasUnfinishedTasks(turn: Turn) {
    const orchestration = turn.orchestration;
    return Boolean(orchestration && orchestration.context.depth === 0
      && orchestration.engine.unfinishedTaskCount(turn.session.id, turn.turnId));
  }

  /** 未确认送达的轮次结束时，返回须与终态同事务结算的交接项；送达后不再释放。 */
  private undeliveredHandoffRelease(turn: Turn) {
    if (turn.deliveredConfirmed || !turn.handoffSelectionIds?.length) return undefined;
    return { selectedIds: turn.handoffSelectionIds, turnId: turn.turnId };
  }

  private outputEvents({ turnId }: Turn, text: string, reasoning: string, stepLimitReached = false): CommitTurnEventItem[] {
    const events: CommitTurnEventItem[] = [];
    if (reasoning) {
      events.push({ role: 'assistant', eventType: 'reasoning_delta', payload: { turnId, delta: reasoning } });
    }
    if (text.trim()) {
      events.push({
        role: 'assistant',
        eventType: 'assistant_message',
        payload: { turnId, content: text, ...(stepLimitReached ? { stepLimitReached } : {}) },
      });
    }
    return events;
  }

  private persistOutput({ session, turnId }: Turn, text: string, reasoning: string, stepLimitReached = false) {
    if (reasoning) this.store.append(session.id, 'assistant', 'reasoning_delta', { turnId, delta: reasoning });
    if (text.trim()) this.store.append(session.id, 'assistant', 'assistant_message', {
      turnId, content: text, ...(stepLimitReached ? { stepLimitReached } : {}),
    });
  }

  private async finish(
    turn: Turn, text: string, reasoning: string, finishReason: 'stop' | 'aborted', stats: SessionStats,
    stepLimitReached = false, completedToolCalls = 0,
  ) {
    const metrics = { sessionId: turn.session.id, turnId: turn.turnId, stats };
    const handoffRelease = this.undeliveredHandoffRelease(turn);
    // 主 Agent 结束时仍有后台 Worker：终态载荷如实透出未完成数，之后的终态与队列推进以服务端任务记录为准。
    const unfinishedTaskCount = finishReason === 'stop' ? turn.orchestration?.engine.unfinishedTaskCount(turn.session.id, turn.turnId) ?? 0 : 0;
    // 内置 Agent 终态防御：普通非空任务若出现零正文、零工具且无后台任务，不得静默写 turn_completed。
    if (finishReason === 'stop' && !stepLimitReached) {
      const settlement = evaluateTurnSettlement({
        hasUserTask: true,
        cancelled: false,
        delivered: true,
        effectiveTextLength: text.trim().length,
        effectiveReasoningLength: reasoning.trim().length,
        toolCallCount: completedToolCalls,
        toolResultCount: completedToolCalls,
        sideEffectToolCount: 0,
        activeBackgroundTaskCount: unfinishedTaskCount,
      });
      if (settlement.lifecycle === 'failed' || settlement.lifecycle === 'outcome_unknown') {
        const classified = classifyTurnError(new ApiError(50001, settlement.errorMessage ?? '模型未返回有效回复即结束'));
        const failure: StreamEvents['turn_error'] = {
          sessionId: turn.session.id,
          turnId: turn.turnId,
          code: 50001,
          message: settlement.errorMessage ?? classified.message,
          errorCategory: settlement.errorCategory ?? classified.category,
          outcomeStatus: settlement.lifecycle,
          recoveryMode: settlement.recoveryMode ?? 'resume_or_inspect',
          sideEffectsObserved: settlement.sideEffectsObserved,
          confirmedZeroExecution: settlement.confirmedZeroExecution,
        };
        let terminalEventId: string | undefined;
        let terminalCreatedAt: string | undefined;
        if (this.writer) {
          try {
            await this.writer.verifyTurnWrites(turn.session.id, turn.turnId).catch(() => {});
            const result = await this.writer.commitTurn(this.store, failure, {
              events: this.outputEvents(turn, text, reasoning, stepLimitReached), stats,
              ...(handoffRelease ? { releaseHandoffSelections: handoffRelease } : {}),
            });
            terminalEventId = result.eventId;
            terminalCreatedAt = result.createdAt;
          } finally {
            this.writer.clearTurnWrites(turn.session.id, turn.turnId);
          }
        } else {
          terminalEventId = this.store.transaction(() => {
            this.persistOutput(turn, text, reasoning, stepLimitReached);
            this.store.updateSessionStats(turn.session.id, stats);
            terminalCreatedAt = new Date().toISOString();
            const eventId = this.store.append(turn.session.id, 'system', 'turn_error',
              { ...failure, createdAt: terminalCreatedAt }, undefined, terminalCreatedAt);
            if (handoffRelease) {
              this.store.releaseSendingHandoffSelections(
                turn.session.id, handoffRelease.selectedIds, turn.turnId);
            }
            return eventId;
          });
        }
        this.publish('turn_metrics', metrics);
        this.publish('turn_error', failure, undefined, terminalEventId, terminalCreatedAt);
        return false;
      }
    }
    const event = { ...metrics, finishReason, ...(turn.answerStart && { answerStart: turn.answerStart }), ...(stepLimitReached ? { stepLimitReached } : {}),
      ...(unfinishedTaskCount > 0 && { unfinishedTaskCount, awaitingWorkers: true as const }) };
    let terminalEventId: string | undefined;
    let terminalCreatedAt: string | undefined;
    if (this.writer) {
      try {
        let failure: StreamEvents['turn_error'] | undefined;
        try {
          await this.writer.verifyTurnWrites(turn.session.id, turn.turnId);
        } catch (error) {
          const { code, message } = apiError(error);
          failure = { sessionId: turn.session.id, turnId: turn.turnId, code, message };
        }
        const result = await this.writer.commitTurn(this.store, failure ?? event, {
          events: this.outputEvents(turn, text, reasoning, stepLimitReached), stats,
          ...(handoffRelease ? { releaseHandoffSelections: handoffRelease } : {}),
        });
        terminalEventId = result.eventId;
        terminalCreatedAt = result.createdAt;
        if (result.failure) {
          this.publish('turn_metrics', metrics);
          this.publish('turn_error', result.failure, undefined, terminalEventId, terminalCreatedAt);
          return false;
        }
      } finally {
        this.writer.clearTurnWrites(turn.session.id, turn.turnId);
      }
    } else {
      terminalEventId = this.store.transaction(() => {
        this.persistOutput(turn, text, reasoning, stepLimitReached);
        this.store.updateSessionStats(turn.session.id, stats);
        terminalCreatedAt = new Date().toISOString();
        const eventId = this.store.append(turn.session.id, 'system', 'turn_completed',
          { ...event, createdAt: terminalCreatedAt }, undefined, terminalCreatedAt);
        if (handoffRelease) {
          this.store.releaseSendingHandoffSelections(
            turn.session.id, handoffRelease.selectedIds, turn.turnId);
        }
        return eventId;
      });
    }
    this.publish('turn_metrics', metrics);
    this.publish('turn_completed', event, undefined, terminalEventId, terminalCreatedAt);
    return true;
  }

  private systemPrompt(session: Session, root: string | null, skills: ReturnType<Store['extensions']>['skills'],
    enabledPlugins: Set<string>, skillIds: string[], depth = 0, dispatchAllowed = true, userText = '',
    resolvedSkillText?: string, fastshGuidance = '', permissionCap?: 'read_only', _unusedBotId?: string,
    executionGuidance = '', onMemoryQuery?: (durationMs: number) => void, frozenBrowserRoute?: TaskBrowserRoute,
    skillLoadingMode: 'tool' | 'native_only' | 'manual_only' = 'tool') {
    const skillText = resolvedSkillText ?? resolveSkillPrompt({
      skills, enabledPluginIds: enabledPlugins, scene: session.scene, projectRoot: root,
      explicitSkillIds: skillIds, userText, loadingMode: skillLoadingMode,
    }).prompt;
    const codingNote = !enabledPlugins.has('coding-essentials')
      ? '当前工作空间未启用「编码基础」插件，本地文件读写和终端工具不可用。若任务需要操作代码或命令，请提示用户在设置中启用该插件。'
      : !root
        ? '当前为个人助手空间（未绑定固定项目目录），已挂载本机文件和终端工具（默认基准为用户主目录）。访问桌面等本机目录时，请直接调用对应工具并遵循当前会话的审批规则。'
        : '';
    const isAssistantTopic = Boolean(session.assistantTopicKind);
    const memoryStartedAt = performance.now();
    const memoryContext = isAssistantTopic
      ? buildAssistantMemoryContext(this.store, {
          workspaceId: session.assistantWorkspaceId ?? null,
          query: userText,
        })
      : buildMemoryContext(this.store, session.workspaceId, undefined, this.writer);
    onMemoryQuery?.(performance.now() - memoryStartedAt);
    return [
      isAssistantTopic ? '' : '你是 CreaOne 工作台助手。遵守工作空间权限和用户的审批决定。',
      depth === 0 && (() => {
        const route = frozenBrowserRoute ?? resolveTaskBrowserRoute({
          userText,
          preferWorkBrowser: session.preferWorkBrowser,
          previousRoute: this.browserRoutes.get(session.id),
        });
        const workAvailable = enabledPlugins.has('work-browser') && Boolean(this.browser?.get(session.id).supported);
        if (hasTaskBrowserRouteConstraint(route)) return formatTaskBrowserRouteGuidance(route, workAvailable);
        return session.preferWorkBrowser
          ? workBrowserPreference(true)
          : defaultWorkBrowserGuidance(workAvailable);
      })(),
      codingNote,
      !root ? '严禁调用 browser_open 探测 localhost 或本机端口来尝试读取本地文件。' : '',
      this.mcp && depth === 0 && permissionCap !== 'read_only' ? '已挂载 MCP 管理工具 mcp_list 和 mcp_upsert。' : '',
      // 仅对主动用户轮次注入实时电脑操作指引：只读受限轮次与个人助手默认不开放桌面控制。
      depth === 0 && permissionCap !== 'read_only' && !isAssistantTopic ? (this.desktop?.promptGuidance(session.id) ?? '') : '',
      fastshGuidance,
      '执行原则：思考简明聚焦，优先合并并行只读查询，避免重复读取已获取的信息；工具调用间隙无需输出冗长过程播报，直接收敛并给出清晰结构化的最终结果。',
      executionGuidance,
      this.store.scenes().find(scene => scene.id === session.scene)?.instruction,
      isAssistantTopic ? buildAssistantIdentityContext(this.store, session.assistantWorkspaceId ?? null) : '',
      memoryContext,
      skillText,
      // 单 Agent 模式不注入派单分工规则，避免提示模型调用已撤除的派单工具。
      depth === 0 && dispatchAllowed && formatOrchestrationPrompt(this.store.orchestrationProfile()),
    ].filter(Boolean).join('\n\n');
  }

  private async tools(turn: Turn, root: string | null, model: ReturnType<Models['connect']>, providerId: string,
    enabledPlugins: Set<string>,
    executedCallIds: Set<string>, files?: FileTools) {
    const { session, turnId, executionSignal: signal, worker } = turn;
    const shellRoot = root ?? hostHomeDirectory();
    const worktreeRoot = worker?.worktreeRoot;
    const assessmentWorktreeRoot = worktreeRoot ?? (root && worker?.mode === 'read_only' ? root : undefined);
    const trackTool = <T>(callId: string, name: string, execute: (timing?: ToolTiming) => Promise<T>, retry = false) => {
      const projectAction = name === 'run_project_action';
      signal.throwIfAborted();
      // 模型已经产出工具调用，后续执行与审批不属于上游推理，先归还请求名额。
      turn.releaseModelSlot?.();
      executedCallIds.add(callId);
      const pending = Promise.resolve().then(async () => {
        const timing = turn.diagnostics?.beginTool(name, retry);
        let ok = false;
        try {
          signal.throwIfAborted();
          const result = await execute(timing);
          ok = (result as { ok?: boolean } | null)?.ok !== false;
          return result;
        } finally {
          timing?.finish(ok);
        }
      });
      turn.inFlightTools.add(pending);
      const mayWrite = !['read_file', 'list_files', 'search_text', 'search_dependency', 'browser_read', 'project_status'].includes(name);
      if (mayWrite) {
        turn.inFlightWritableTools ??= new Set();
        turn.inFlightWritableTools.add(pending);
      }
      if (projectAction) turn.projectActions.add(pending);
      return pending.finally(() => {
        turn.inFlightTools.delete(pending);
        if (mayWrite) turn.inFlightWritableTools?.delete(pending);
        if (projectAction) turn.projectActions.delete(pending);
      });
    };
    const define = <I extends object, O>(
      name: string, description: string, inputSchema: FlexibleSchema<I>,
      run: (input: I, timing?: ToolTiming) => O | Promise<O>,
      assess: (input: I) => ToolAssessment,
      redact?: (input: I) => object,
      mcpServerId?: string,
      mcpMeta?: ToolMcpMeta,
    ) => tool({
      description, inputSchema,
      execute: (input, { toolCallId: callId }) => trackTool(callId, name, async timing => {
        const common = { sessionId: session.id, turnId, callId, toolName: name };
        const started = Date.now();
        const remoteMcp = name.startsWith('mcp__');
        // MCP 与工作浏览器不继承工作区放行；是否审批由 PermissionGate 按权限模式与风险评估统一处理。
        const currentMode = () => {
          const mode = this.store.session(session.id).permissionMode;
          return remoteMcp || name.startsWith('browser_') ? (mode === 'full' ? 'full' : 'standard') : mode;
        };
        let output: unknown = null;
        let summary: string;
        let ok = false;
        let code: number | undefined;
        let executionInput = input;
        let validationExecution: ValidationGrantExecution | undefined;
        let caughtError: unknown;
        try {
          const permissionMode = currentMode();
          let assessment: ToolAssessment | undefined;
          try {
            assessment = assess(input);
          } finally {
            if (!turn.closed) {
              const call = { ...common, ...turn.outputPosition?.(), args: redact ? redact(input) : input,
                riskLevel: assessment?.riskLevel ?? 'L3' as const, ...(mcpMeta ? { mcp: mcpMeta } : {}) };
              if (worker) worker.callbacks.emit('tool_call', call);
              else {
                const callEventId = this.appendEvent(session.id, 'tool', 'tool_call', call);
                this.publish('tool_call', call, undefined, callEventId);
              }
            }
          }
          const { guardrail, workerSafeCompound, blockedReason, normalizedInput, ...request } = assessment;
          if (blockedReason) throw new ApiError(40301, blockedReason);
          if (normalizedInput) executionInput = normalizedInput as I;
          if (guardrail === 'hard_deny') throw new ApiError(40301, request.guardrailReason ?? '操作触及绝对红线');
          if (name.startsWith('browser_')) {
            const routeBlock = checkWorkBrowserToolAllowed(turn.browserRoute);
            if (routeBlock) throw new ApiError(40301, routeBlock);
          }
          const uncertainBlock = !worker ? turn.progressGuard?.checkBeforeExecute(name, input) : undefined;
          if (uncertainBlock) throw new ApiError(40901, uncertainBlock);
          if (name === 'browser_open') {
            const targetClass = classifyHostTarget(new URL(request.commandOrPath).hostname);
            if (targetClass === 'metadata') {
              throw new ApiError(40301, '禁止通过工作浏览器访问云元数据地址');
            }
            if (!root && !enabledPlugins.has('coding-essentials') && targetClass !== 'public') {
              throw new ApiError(40301, '个人空间未启用「编码基础」插件，禁止通过浏览器探测本机或内网地址');
            }
          }
          const persistentGuardrail = guardrail === 'force_confirm' ? 'force_confirm' as const : undefined;
          let gateRequest: typeof request & { guardrail?: 'force_confirm' } = {
            ...request,
            ...(persistentGuardrail ? { guardrail: persistentGuardrail } : {}),
          };
          // 同一轮次内用户已明确拒绝的等价操作：先于内置 Worker 的自动放行与主 Agent 的审批判定，直接拒绝，
          // 不会通过改派或自行执行绕过。指纹与外部 Worker 共用同一口径（见 operationFingerprint）：
          // 文件工具按 FileTools 的基准解析为真实路径、工作树内按相对路径，其余工具按目标文本。
          // 主 Agent 经协同上下文拿到登记处；内置 Worker 由编排器随请求下发同一份登记处（父轮次口径）。
          const denials = worker ? worker.denials : turn.orchestration?.engine;
          const fingerprintTreeRoot = worktreeRoot ?? root ?? undefined;
          const fingerprint = operationFingerprint(name, request.commandOrPath, undefined, target => {
            if (!Object.hasOwn(fsInputs, name)) return pathKey(target);
            try { return treePathKey(files!.inspectAccess(target, true, true).target, fingerprintTreeRoot); }
            catch {
              // 个人空间没有工作区根，FileTools 不解析路径：按用户主目录求绝对路径，与外部引擎同口径。
              try {
                return treePathKey(resolveHostPath(shellRoot, target, {
                  allowMissing: true, allowOutside: true, protectedHome: this.snapshots.home,
                }).target, fingerprintTreeRoot);
              } catch {
                return pathKey(target);
              }
            }
          });
          // 电脑操作工具的授权、强确认与同轮拒绝登记全部在 DesktopControlManager 内统一完成；
          // 主 Agent 这里跳过外层冗余 gate.wait，避免把每次只读观察/状态查询都误拦成强确认。
          const desktopManaged = !worker && name.startsWith('desktop_');
          if (!desktopManaged && denials?.wasDeniedInTurn(session.id, turnId, fingerprint)) {
            worker?.callbacks.approvalAudit?.({
              toolName: name, outcome: 'auto_deny',
              reason: '用户已在同轮拒绝过同类操作，不再重复申请；不会通过改派或自行执行绕过',
            });
            throw new ApiError(40301, '用户已在同轮拒绝过该操作，本轮不再重复申请');
          }
          let autoApprove = desktopManaged;
          let dynamicRetry = false;
          let gatedReason = '该操作需要用户授权';
          if (worker) {
            if (name === 'run_shell' && worker.taskId) {
              dynamicRetry = Boolean(this.inspectDynamicProbe(worker.taskId, request.commandOrPath));
            }
            const matchedValidation = name === 'run_shell'
              ? matchValidationGrant(request.commandOrPath, worker.validationGrants ?? []) : undefined;
            validationExecution = matchedValidation
              ? this.validationGrantExecution(turn, shellRoot, matchedValidation) : undefined;
            const authorizedValidation = validationExecution?.grant;
            const outsideWorkspace = Boolean(request.outsideWorkspace) && !validationExecution;
            const decision = decideWorkerApproval({
              mode: worker.mode,
              permissionMode,
              worktreeRoot,
              cwd: shellRoot,
              toolName: name,
              riskLevel: request.riskLevel,
              outsideWorkspace,
              command: name === 'run_shell' ? request.commandOrPath : undefined,
              shell: name === 'run_shell' ? {
                riskLevel: request.riskLevel,
                guardrail: guardrail ?? 'none',
                guardrailReason: request.guardrailReason,
                outsideWorkspace,
                compoundOnly: assessment.compoundOnly,
                workerSafeCompound,
                executesProjectCode: assessment.executesProjectCode,
              } : undefined,
              // Shell 的护栏由 assessShellCommand 产生，已经在 shell 字段中参与统一判定；
              // 非 Shell 工具的强制确认才视为工具/引擎自身要求，不能被静态只读规则覆盖。
              engineGuardrail: name !== 'run_shell' && guardrail === 'force_confirm' ? 'force_confirm' : undefined,
              engineGuardrailReason: request.guardrailReason,
              allowSession: request.allowSession,
              grantDirectory: request.grantDirectory,
              sessionGrantLabel: request.sessionGrantLabel,
              authorizedValidation,
            });
            if (decision.action === 'deny' && dynamicRetry && worker.mode === 'read_only' && !request.outsideWorkspace) {
              // 首次已给出结构化改写建议；用户仍要求原命令时只允许人工确认这一次，
              // 不自动放行，也不把它加入只读命令白名单。
              gateRequest = {
                ...request,
                riskLevel: 'L2',
                outsideWorkspace: false,
                allowSession: false,
              };
              autoApprove = false;
            } else {
              if (decision.action === 'deny') {
                worker.callbacks.approvalAudit?.({
                  toolName: name, outcome: 'auto_deny', reason: decision.reason,
                  ...(request.riskLevel !== 'L1' ? { riskLevel: request.riskLevel } : {}),
                });
                throw new ApiError(40301, decision.reason);
              }
              if (decision.action === 'allow') {
                autoApprove = true;
                worker.callbacks.approvalAudit?.({
                  toolName: name, outcome: 'auto_allow', reason: decision.reason,
                  ...(request.riskLevel !== 'L1' ? { riskLevel: request.riskLevel } : {}),
                });
              } else {
                gatedReason = decision.reason;
                gateRequest = {
                  ...request,
                  riskLevel: decision.riskLevel,
                  outsideWorkspace: decision.outsideWorkspace,
                  guardrail: decision.guardrail,
                  guardrailReason: decision.guardrailReason,
                  allowSession: decision.allowSession,
                  grantDirectory: decision.grantDirectory,
                  sessionGrantLabel: decision.sessionGrantLabel,
                };
              }
            }
          }
          if (!worker && turn.permissionCap === 'read_only') {
            if (remoteMcp || name === 'mcp_upsert') {
              throw new ApiError(40301, '只读保护不允许管理或调用 MCP 工具');
            }
            const decision = decideWorkerApproval({
              mode: 'read_only',
              permissionMode: 'standard',
              cwd: shellRoot,
              toolName: name,
              riskLevel: request.riskLevel,
              outsideWorkspace: Boolean(request.outsideWorkspace),
              command: name === 'run_shell' ? request.commandOrPath : undefined,
              shell: name === 'run_shell' ? {
                riskLevel: request.riskLevel,
                guardrail: guardrail ?? 'none',
                guardrailReason: request.guardrailReason,
                outsideWorkspace: Boolean(request.outsideWorkspace),
                compoundOnly: assessment.compoundOnly,
                workerSafeCompound,
                executesProjectCode: assessment.executesProjectCode,
              } : undefined,
              engineGuardrail: name !== 'run_shell' && guardrail === 'force_confirm' ? 'force_confirm' : undefined,
              engineGuardrailReason: request.guardrailReason,
            });
            if (decision.action !== 'allow') {
              throw new ApiError(40301, decision.reason || '该操作被只读保护拦截');
            }
            autoApprove = true;
          }
          if (!autoApprove) {
            const approval = this.gate.wait({ ...common, ...gateRequest, taskId: worker?.taskId,
              ...(worker?.taskId && worker.role ? {
                applicant: { taskId: worker.taskId, role: worker.role, cwd: shellRoot },
              } : {}),
              workspaceId: session.workspaceId, permissionMode, kind: remoteMcp ? 'mcp' : undefined,
              mcpServerId: remoteMcp ? mcpServerId : undefined }, signal,
            { rejectOnTimeout: true, ...(worker ? { timeoutMs: worker.approvalTimeoutMs ?? 0 } : {}) }, timing?.onPending);
            // 审批真正挂起时才通知编排器重新计时，自动放行不重置 Worker 的总时限；
            // 主 Agent 没有任务号，按本轮自身是否挂起判断，人工拒绝同样要登记为拒绝事实。
            const queued = Boolean(worker?.taskId ? this.gate.hasPendingTask(worker.taskId)
              : this.gate.hasPendingTurn(session.id, turnId));
            if (queued) worker?.callbacks.approvalPending?.();
            let approved: boolean;
            try {
              approved = await approval;
            } finally {
              if (queued) worker?.callbacks.approvalSettled?.();
            }
            if (worker) {
              worker.callbacks.approvalAudit?.({
                toolName: name,
                outcome: queued ? (approved ? 'manual_allow' : 'manual_reject') : (approved ? 'auto_allow' : 'auto_deny'),
                reason: queued
                  ? approved ? '用户在审批卡中允许了本次操作' : '用户拒绝了本次操作'
                  : approved ? gatedReason : '该操作未满足自动放行条件',
                ...(gateRequest.riskLevel !== 'L1' ? { riskLevel: gateRequest.riskLevel } : {}),
                ...(queued && !approved && { fingerprint }),
              });
            }
            if (!approved) {
              if (dynamicRetry) this.lockDynamicProbes(worker?.taskId);
              // 人工拒绝登记为拒绝事实：同轮次内等价的审批请求（含 Worker 的）直接拒绝。
              if (queued) {
                denials?.noteDeniedOperation(session.id, turnId, fingerprint);
                if (name.startsWith('browser_')) denials?.noteDeniedOperation(session.id, turnId, operationFingerprint('browser_denied', 'web'));
              }
              throw new ApiError(40301, '用户拒绝了该操作');
            }
          }
          signal.throwIfAborted();
          const latestMode = currentMode();
          if (latestMode !== permissionMode && latestMode !== 'full') {
            throw new ApiError(40301, '会话权限已切换，请重新发起操作');
          }
          if (name === 'run_shell' || Object.hasOwn(fsInputs, name) || remoteMcp) {
            const current = assess(input);
            if (current.guardrail === 'hard_deny' || current.guardrail !== guardrail || current.blockedReason !== blockedReason ||
                current.outsideWorkspace !== request.outsideWorkspace || current.riskLevel !== request.riskLevel ||
                current.guardrailReason !== request.guardrailReason || current.commandOrPath !== request.commandOrPath ||
                current.grantDirectory !== request.grantDirectory || current.allowSession !== request.allowSession) {
              throw new ApiError(40301, current.guardrailReason ?? '安全评估结果已变化，请重新发起操作');
            }
          }
          if (name === 'run_shell' && validationExecution) {
            const { grant, config, projectRoot } = validationExecution;
            const approvedConfig = JSON.stringify(config);
            const configStillCurrent = () => isNpmProjectAction(grant.actionId)
              ? npmProjectActionContext(grant.actionId, projectRoot)?.configurationDigest === grant.configurationDigest
              : approvedConfig === JSON.stringify(this.store.getWorkspaceProjectActions(session.workspaceId));
            if (configStillCurrent()) {
              await worker?.callbacks.prepareValidation?.({ actionId: grant.actionId, callId });
            }
            output = configStillCurrent()
              ? await executeProjectAction(grant.actionId, config, projectRoot, signal, this.projectActionExecutor,
                () => configStillCurrent())
              : projectActionResult(grant.actionId, config, projectRoot, 'env_error',
                '项目验证配置已变化，请重新批准验证动作', started);
            signal.throwIfAborted();
            const actionOutput = output as ProjectActionResult;
            ok = actionOutput.status === 'passed';
            summary = actionOutput.summary;
          } else {
            const isCacheableStaticRead = !worker && cacheableStaticFileReadTools.has(name);
            const cacheTarget = isCacheableStaticRead ? (() => {
              const rec = executionInput as Record<string, unknown>;
              const rawPath = typeof rec?.path === 'string' ? rec.path : undefined;
              if (!rawPath) return undefined;
              try {
                return resolveHostPath(shellRoot, rawPath, {
                  allowMissing: false,
                  allowOutside: !root,
                  protectedHome: this.snapshots.home,
                  worktreeRoot,
                }).target;
              } catch {
                return undefined;
              }
            })() : undefined;
            const cacheHit = isCacheableStaticRead ? turn.readCache?.lookup(name, executionInput, cacheTarget) : undefined;
            if (cacheHit?.hit) {
              output = cacheHit.message;
              ok = true;
              summary = '已复用本轮未变化的只读结果';
            } else {
            const completed = await run(executionInput, timing);
            signal.throwIfAborted();
            output = completed;
            if (name === 'run_shell') {
              const status = output as { exitCode: number; timedOut: boolean };
              ok = status.exitCode === 0 && !status.timedOut;
              summary = ok ? '操作完成' : '命令执行失败或超时';
            } else if (name === 'desktop_act') {
              // 动作回执与后置条件分别判断。后置验证失败保留真实派发状态，但不能报成已核实成功。
              const actOutput = output as {
                receipts?: Array<{ state?: string; failureReason?: string }>;
                observation?: unknown;
                wait?: { matched: boolean };
                postcondition?: { status?: string; reason?: string };
              };
              const receipts = actOutput.receipts ?? [];
              const unknown = receipts.some(receipt => receipt.state === 'unknown');
              const postconditionFailed = actOutput.postcondition?.status === 'unverified';
              const sent = receipts.filter(receipt => receipt.state === 'dispatched' || receipt.state === 'verified').length;
              const allVerified = receipts.length > 0 && receipts.every(receipt => receipt.state === 'verified');
              ok = receipts.length > 0 && !unknown && !postconditionFailed
                && sent === receipts.length && actOutput.wait?.matched !== false;
              summary = unknown ? '动作可能已发出，结果未知；先重新观察，不要重复'
                : sent === 0 ? `动作未发出：${receipts[0]?.failureReason ?? '原因未知'}`
                  : postconditionFailed ? '动作已派发，但后置条件未核实；请先重新观察，不要重复动作'
                  : sent < receipts.length ? `本批 ${receipts.length} 步中 ${sent} 步已发出，其余未派发`
                    : actOutput.wait?.matched === false ? '动作已发出，但等待条件超时，需核实'
                      : allVerified ? '动作已核实完成'
                        : actOutput.observation ? '动作已发出，请用附带观察核对结果' : '动作已发出，待重新观察确认结果';
            } else if (name === 'desktop_wait') {
              ok = (output as { matched: boolean }).matched;
              summary = ok ? '已核实目标状态' : '等待超时，目标状态未核实';
            } else if (name === 'browser_act') {
              // 动作回执：已发出才算完成；结果未知不算成功，也不能让模型当成失败去重试。
              const actOutput = output as { receipt: BrowserActionReceipt; observation?: unknown };
              const receipt = actOutput.receipt;
              ok = receipt.state === 'dispatched';
              summary = receipt.state === 'dispatched'
                ? actOutput.observation ? '动作已发出并已刷新页面观察' : '动作已发出，待重新观察确认结果'
                : receipt.state === 'unknown' ? '动作可能已发出，结果未知；先重新观察，不要重复'
                  : `动作未发出：${receipt.error ?? '原因未知'}`;
            } else {
              ok = !remoteMcp || !(output as { isError?: boolean }).isError;
              const execution = outputExecution(output);
              const failedCount = execution?.failedCount ?? 0;
              const skippedCount = execution?.skippedCount ?? 0;
              const partial = failedCount || skippedCount
                ? `（${[
                  failedCount ? `${failedCount} 项失败` : '',
                  skippedCount ? `${skippedCount} 项跳过` : '',
                ].filter(Boolean).join('，')}）`
                : '';
              summary = ok ? partial ? `部分完成${partial}` : '操作完成'
                : remoteMcp ? `MCP 工具报告执行失败${partial}` : '命令执行失败或超时';
            }
            if (!worker && ok) {
              if (['write_file', 'patch_file', 'office_export_word', 'office_export_spreadsheet', 'office_export_pptx',
                'office_format_docx', 'office_edit_pptx', 'office_update_spreadsheet', 'run_shell'].includes(name)) {
                turn.readCache?.invalidate();
              } else if (isCacheableStaticRead) {
                turn.readCache?.store(name, executionInput, output, summary, cacheTarget);
              }
            }
            }
          }
        } catch (error) {
          caughtError = error;
          if (!signal.aborted && error instanceof WorkerGuidanceError) {
            worker?.callbacks.approvalAudit?.({
              toolName: name,
              outcome: error.guidance.lockedAfterRejection ? 'auto_deny' : 'guided',
              reason: error.guidance.reason,
            });
            output = error.guidance;
            summary = error.guidance.reason;
            code = error.code;
          } else {
            summary = signal.aborted ? '用户已停止' : apiError(error).message;
            if (!signal.aborted && error instanceof ApiError) code = error.code;
          }
        }
        const failure = code === undefined ? {} : { code };
        const baseExecution = outputExecution(output);
        const desktopTrace = isComputerUseTool(name)
          ? buildDesktopExecutionTrace(
              name, executionInput, output, caughtError,
              this.desktop?.publicState(session.id).binding?.mode,
            )
          : undefined;
        const execution = desktopTrace
          ? { ...(baseExecution ?? { backend: 'desktop' as const }), computerUse: desktopTrace }
          : baseExecution;
        if (name === 'run_shell' && requestFootprints.hasSubscribers) {
          const source = validationExecution ? 'project' : baseExecution?.backend === 'fastsh' ? 'fastsh'
            : baseExecution?.backend !== 'native' ? 'unknown'
              : (output as { truncated?: boolean })?.truncated === false ? 'native' : 'truncated';
          (turn.commandSources ??= new Map()).set(callId, source);
        }
        if (!worker) {
          const uncertainWrite = (name === 'desktop_act'
            && (summary.includes('结果未知') || summary.includes('后置条件未核实')))
            || (name === 'browser_act' && summary.includes('结果未知'));
          const timedOut = name === 'run_shell' && Boolean((output as { timedOut?: boolean } | null)?.timedOut);
          const failureReason = desktopTrace?.failureReason;
          const progressAction = turn.progressGuard?.record({
            toolName: name,
            input: executionInput,
            ok,
            code,
            summary,
            output,
            aborted: signal.aborted,
            timedOut,
            uncertainWrite,
            ...(failureReason ? { failureReason } : {}),
            scene: session.scene,
          });
          if (progressAction?.action === 'nudge') {
            turn.pendingProgressNotices?.push(`[执行效率提示] ${progressAction.reason}`);
          } else if (progressAction?.action === 'stop' && !turn.progressStopReason) {
            turn.progressStopReason = progressAction.reason;
          }
        }
        if (!turn.closed) {
          const result = { ...common, ...turn.outputPosition?.(), ok, summary, output, ...failure,
            ...(execution ? { execution } : {}), ...(mcpMeta ? { mcp: mcpMeta } : {}), durationMs: timing?.elapsedMs() ?? Date.now() - started };
          if (worker) worker.callbacks.emit('tool_result', result);
          else {
            const resultEventId = this.appendToolResult(turn, result);
            this.publish('tool_result', result, undefined, resultEventId);
          }
        }
        // 事件、守卫、UI 和执行回执始终使用原值。输出投影失败不重试已执行的命令。
        if (turn.commandLogs && name === 'run_shell' && baseExecution?.backend === 'native') {
          try {
            output = turn.commandLogs.fold(callId, (executionInput as { command?: unknown }).command, output);
          } catch { /* 无法建立完整回查时原样返回。 */ }
        }
        return { ok, summary, output, ...failure };
      }, name === 'desktop_act' && 'retry' in input && input.retry === true),
    });
    const ensureTurnTempDir = () => {
      if (!turn.tempDir) turn.tempDir = mkdtempSync(join(tmpdir(), 'creaone-turn-'));
      return turn.tempDir;
    };
    const pathRisk = (riskLevel: Risk) => (input: { path?: string }) => ({ riskLevel, commandOrPath: input.path ?? '.' });
    const fileRisk = (riskLevel: Risk, allowMissing = false) => (input: { path?: string }): ToolAssessment => {
      const path = input.path ?? '.';
      const { target, outsideWorkspace, grantDirectory, allowDirectorySessionGrant } = files!.inspectAccess(path, allowMissing, true);
      const commandOrPath = outsideWorkspace ? target : path;
      if (outsideWorkspace && riskLevel === 'L1') return {
        riskLevel, commandOrPath, outsideWorkspace, grantDirectory, allowSession: allowDirectorySessionGrant,
        sessionGrantLabel: allowDirectorySessionGrant ? '本会话放行该目录' : undefined,
      };
      if (outsideWorkspace && riskLevel === 'L2') return {
        riskLevel, commandOrPath, outsideWorkspace, allowSession: false,
      };
      return { riskLevel, commandOrPath, outsideWorkspace };
    };
    const readOnlyRisk = () => ({ riskLevel: 'L1' as const, commandOrPath: '.' });
    const dependencyRisk = (input: { packageName?: string; path?: string }) => files!.inspectDependency(input);
    const tools: ToolSet = files ? {
      list_dir: define('list_dir', '列出目录中的文件与子目录', fsInputs.list_dir, input => files.list(input), fileRisk('L1')),
      search_files: define('search_files', '按文件名子串或带星号的模式搜索', fsInputs.search_files, input => files.search(input), fileRisk('L1')),
      search_text: define('search_text', '按字面量在代码正文中搜索文本（自动跳过二进制与 target/node_modules 等生成目录）',
        fsInputs.search_text, input => files.searchText(input, signal), fileRisk('L1')),
      search_dependency: define('search_dependency', '在指定 npm 依赖包或工作区内明确列出的目录中搜索源码；适合只读查看 node_modules 中的依赖实现',
        fsInputs.search_dependency, input => files.searchDependency(input, signal), dependencyRisk),
      read_file: define('read_file', '读取 UTF-8 文本，可指定起止行（从 1 开始）', fsInputs.read_file, input => files.read(input), input => {
        const base = fileRisk('L1')(input);
        const fileName = base.commandOrPath.split(/[\\/]/u).at(-1) ?? '';
        // E-1：读取工作区敏感凭据文件升档为 L2 且禁止会话级放行。
        if (isSensitiveWorkspaceFile(fileName)) {
          return { ...base, riskLevel: 'L2', allowSession: false };
        }
        return base;
      }),
      patch_file: define('patch_file', '将单文件 Unified Diff 应用到目标文件并保存快照', fsInputs.patch_file,
        input => files.patch(input), fileRisk('L2'), ({ path }) => ({ path })),
      write_file: define('write_file', '写入完整 UTF-8 文件并保存快照，上级目录须存在', fsInputs.write_file,
        input => files.write(input), fileRisk('L2', true), ({ path }) => ({ path })),
      run_shell: define('run_shell', '在项目目录或个人空间的用户主目录执行 PowerShell 或 Unix Shell 命令，按 L1／L2／L3 分级', shellInput,
        async input => {
          const routed = this.fastsh?.executeReadOnlyShell(input.command, input.timeoutMs ?? 15_000, {
            cwd: shellRoot, workspaceRoot: root, ...(worktreeRoot ? { worktreeRoot } : {}),
            ...(worker?.repoRoot ? { repoRoot: worker.repoRoot } : {}),
            protectedHome: this.snapshots.home, sessionId: session.id, turnId,
          }, signal);
          const result = routed ? await routed : { attempted: false as const, fallbackReason: '' };
          if (result.attempted && !result.fallback) {
            return attachExecution(result.output, result.execution);
          }
          const nativeStarted = Date.now();
          const native = await runShell(input, shellRoot, this.snapshots.home, files, signal, worktreeRoot, worker?.repoRoot,
            !worker ? ensureTurnTempDir() : undefined);
          return attachExecution(native, {
            backend: 'native',
            durationMs: Date.now() - nativeStarted,
            ...(result.attempted && result.fallback ? { fallbackReason: result.fallbackReason } : {}),
          });
        },
        input => {
          const assessment = assessShellCommand(input.command, shellRoot, this.snapshots.home, assessmentWorktreeRoot);
          const outsideWorkspace = assessment.outsideWorkspace || (!root && assessment.guardrail !== 'hard_deny');
          return { ...assessment, outsideWorkspace, commandOrPath: input.command };
        }),
    } : {};
    if (!worker) tools.read_session_history = tool({
      description: sessionHistoryDescription,
      inputSchema: sessionHistorySchema,
      execute: (input, { toolCallId }) => trackTool(toolCallId, 'read_session_history',
        async () => {
          if (turn.commandLogs && input.query?.startsWith('creaone-log:')) {
            signal.throwIfAborted();
            if (input.sessionId && input.sessionId !== session.id) throw new ApiError(40301, '只允许回查当前会话');
            const current = this.store.session(session.id);
            if (current.workspaceId !== session.workspaceId || current.permissionMode !== session.permissionMode ||
                this.store.workspace(session.workspaceId).rootPath !== root) throw new ApiError(40301, '工作区或授权已发生变化');
            return turn.commandLogs.read(input.query);
          }
          const eventId = input.eventId ?? (input.toolCallId && turn.resultEvents?.get(input.toolCallId));
          const write = eventId && turn.resultWrites?.get(eventId);
          if (write) {
            await awaitWithAbort(write, signal);
            signal.throwIfAborted();
          }
          return readSessionHistory(this.store, session.id, input, signal);
        }),
    });
    // 统一按需技能加载工具：主 Agent 与内置编排 Worker 共享同一套只读核心工具（不受单个插件开关影响），确保工具清单与 Prompt Cache 稳定。
    {
      const loadSkillSpec = createLoadSkillToolSpec({
        store: this.store,
        projectRoot: root,
        scene: session.scene,
        budget: turn.skillBudget,
        extraEnabledPluginIds: turn.extraEnabledPluginIds,
        loadedFingerprints: turn.loadedSkillFingerprints ?? new Map<string, string>(),
        loadedSkills: turn.loadedSkills ?? [],
        onSkillLoaded: turn.onSkillLoaded,
        signal,
      });
      tools[loadSkillSpec.name] = tool({
        description: loadSkillSpec.description,
        inputSchema: loadSkillSpec.schema as FlexibleSchema<unknown>,
        execute: (input, { toolCallId }) => trackTool(toolCallId, loadSkillSpec.name,
          () => loadSkillSpec.run(input as Parameters<typeof loadSkillSpec.run>[0])),
      });
    }
    if (!worker && session.assistantTopicKind && this.assistantTools) {
      const assistantContext: AssistantToolContext = {
        sessionId: session.id,
        turnId,
        workspaceId: session.assistantWorkspaceId ?? null,
        signal,
      };
      for (const [name, rawSpec] of Object.entries(assistantToolSpecs(this.assistantTools, assistantContext))) {
        const spec = rawSpec as {
          description: string;
          schema: z.ZodType;
          run: (input: unknown) => unknown | Promise<unknown>;
        };
        tools[name] = tool({
          description: spec.description,
          inputSchema: spec.schema as FlexibleSchema<unknown>,
          execute: (input, { toolCallId }) => trackTool(toolCallId, name, () => Promise.resolve(spec.run(input))),
        });
      }
    }
    const projectActionEnabled = root && files && session.workspaceKind === 'coding' &&
      enabledPlugins.has('coding-essentials') &&
      (!worker
        ? turn.permissionCap !== 'read_only' && this.store.getWorkspaceProjectActions(session.workspaceId).updatedAt
        : worker.mode === 'workspace_write' && Boolean(worker.validationGrants?.length));
    if (projectActionEnabled) {
      tools.run_project_action = tool({
        description: worker
          ? '按预设 ID 运行本次编排计划已经批准的 Maven 编译、指定测试类或 npm ci/build/test 准备与验证动作，使用当前 Worktree 和冻结预设。未获批动作仍需用户确认。'
          : '运行本机配置中的 Maven 编译或指定测试类验证预设。标准/工作区模式下每次执行须获得用户批准，完整访问下直接执行。',
        inputSchema: projectActionInputSchema,
        execute: ({ actionId }, { toolCallId }) => trackTool(toolCallId, 'run_project_action',
          timing => this.runProjectAction(turn, root, actionId, toolCallId, timing)),
      });
    }
    const scope = { sessionId: session.id, turnId };
    const workBrowserBlockedByRoute = turn.browserRoute?.mode === 'desktop_browser'
      || turn.browserRoute?.excludedWorkBrowser === true;
    if (this.browser && enabledPlugins.has('work-browser') && !workBrowserBlockedByRoute) {
      Object.assign(tools, browserTools(define, this.browser, { ...scope, signal }));
    }
    // 电脑操作只对主动用户轮次开放：Worker、只读受限轮次及后台/定时守护 Bot 均不注册，宿主在执行时还会再核对一次身份。
    const desktop = !worker && turn.permissionCap !== 'read_only' && !session.assistantTopicKind && this.desktop?.toolsAvailable()
      ? this.desktop
      : undefined;
    if (desktop) {
      turn.desktopScreenshots ??= [];
      Object.assign(tools, desktopTools(define, desktop, {
        sessionId: session.id, turnId, signal, applicant: 'user_turn', channel: 'session',
        browserRoute: turn.browserRoute, active: () => !signal.aborted,
      }, { onScreenshot: screenshotId => turn.desktopScreenshots!.push(screenshotId) }));
    }
    const exportContext = { ...scope, signal, worktreeRoot, snapshots: this.snapshots,
      onSnapshot: (snapshot: Snapshot) => this.recordSnapshot(session.id, turnId, snapshot, 'export') };
    const officeEnabled = enabledPlugins.has('office-suite');
    const emit = (event: ArtifactPreviewPayload) => {
      if (turn.closed) return { title: event.payload.title, kind: event.kind };
      const eventId = this.appendEvent(session.id, 'tool', 'artifact_preview', event);
      this.publish('artifact_preview', { ...event, eventId }, undefined, eventId);
      return { title: event.payload.title, kind: event.kind };
    };
    const officePathRisk = (riskLevel: Risk, allowMissing = false) => (input: { path?: string; sourcePath?: string; outputPath?: string; originalPath?: string }): ToolAssessment => {
      const targetInput = input.outputPath ?? input.path ?? input.sourcePath ?? input.originalPath ?? '.';
      if (!root) {
        try {
          const target = resolveHostPath(hostHomeDirectory(), targetInput, {
            allowMissing, allowOutside: true, protectedHome: this.snapshots.home,
          }).target;
          return { riskLevel, commandOrPath: target, outsideWorkspace: true, allowSession: false };
        } catch {
          return { riskLevel, commandOrPath: targetInput, outsideWorkspace: true, allowSession: false };
        }
      }
      return { riskLevel, commandOrPath: targetInput };
    };
    if (officeEnabled) {
      tools.emit_table_preview = define('emit_table_preview', '将结构化表格及可选图表发送到右侧预览', officeInputs.emit_table_preview,
        input => emit({ ...scope, kind: 'table', payload: { ...input, kind: 'table' } }), readOnlyRisk);
      if (root) {
        tools.office_read_spreadsheet = define('office_read_spreadsheet', '读取 Excel 或 CSV，返回工作表、行样本和数值汇总',
          officeInputs.office_read_spreadsheet,
          input => readSpreadsheet(root, this.snapshots.home, input, worktreeRoot, signal), pathRisk('L1'));
        tools.office_read_document = define('office_read_document', '读取 Word 或 PDF 文本，PDF 按页返回',
          officeInputs.office_read_document, input => readDocument(root, this.snapshots.home, input, signal, worktreeRoot), pathRisk('L1'));
      }
      tools.office_inspect_docx = define('office_inspect_docx',
        '读取 Word（.docx）结构摘要、页边距/可用内容宽、标题大纲、图片尺寸、表格属性与排版隐患（不倾倒全文）',
        officeInputs.office_inspect_docx,
        input => inspectDocx(root, this.snapshots.home, input, worktreeRoot, signal), officePathRisk('L1'));
      tools.office_format_docx = define('office_format_docx',
        '对已有 Word（.docx）原地批量修改样式与布局（严禁改字/改数据/改媒体），默认另存副本不覆盖原件并先完成保真校验再落盘',
        officeInputs.office_format_docx,
        input => formatDocx(root, input, {
          ...exportContext,
          ...(input.renderPreview && !worker ? { scratchDir: ensureTurnTempDir() } : {}),
        }), officePathRisk('L2', true));
      tools.office_verify_docx = define('office_verify_docx',
        '对比原件与排版后的 Word（.docx）：校验可打开性、XML 良构、文本/表格/媒体 SHA-256/真实引用映射/结构顺序/超链接绑定与可选渲染验收',
        officeInputs.office_verify_docx,
        input => verifyDocx(root, this.snapshots.home, input, worktreeRoot, signal,
          input.renderPreview && !worker ? ensureTurnTempDir() : undefined), officePathRisk('L1'));
      tools.office_inspect_pptx = define('office_inspect_pptx',
        '读取 PowerPoint（.pptx）结构摘要：尺寸比例、母版/版式、每页文字量与字体、复杂对象与布局隐患',
        officeInputs.office_inspect_pptx,
        input => inspectPptx(root, this.snapshots.home, input, worktreeRoot, signal), officePathRisk('L1'));
      tools.office_edit_pptx = define('office_edit_pptx',
        '对已有 PowerPoint（.pptx）进行原地增量修订（文本替换/统一主题字体/最小字号保护），默认另存副本不覆盖原件并如实报告安全边界',
        officeInputs.office_edit_pptx,
        input => editPptx(root, input, exportContext), officePathRisk('L2', true));
      tools.office_export_pptx = define('office_export_pptx',
        root ? '导出原生可编辑的 16:9 PowerPoint（.pptx）演示文稿，并对文件创建快照' : '在个人空间导出原生可编辑的 16:9 PowerPoint（.pptx）演示文稿，并对文件创建快照',
        officeInputs.office_export_pptx,
        input => exportPptx(root, input, exportContext), officePathRisk('L2', true));
      tools.office_inspect_spreadsheet = define('office_inspect_spreadsheet',
        '深度检查 Excel（.xlsx）工作簿结构：合并单元格、公式数量与样例、公式错误、数据校验、条件格式与数字格式',
        officeInputs.office_inspect_spreadsheet,
        input => inspectSpreadsheet(root, this.snapshots.home, input, worktreeRoot, signal), officePathRisk('L1'));
      tools.office_update_spreadsheet = define('office_update_spreadsheet',
        '保真增量更新已有 Excel（.xlsx）：修改单元格/公式、追加汇总表或统一格式，保留原有公式/合并单元格/校验与条件格式，默认另存副本',
        officeInputs.office_update_spreadsheet,
        input => updateSpreadsheet(root, input, exportContext), officePathRisk('L2', true));
      tools.office_export_spreadsheet = define('office_export_spreadsheet',
        root ? '导出带格式的 Excel 工作簿，并对文件创建快照' : '在个人空间导出带格式的 Excel 工作簿，并对文件创建快照',
        officeInputs.office_export_spreadsheet, input => exportSpreadsheet(root, input, exportContext), pathRisk('L2'));
      tools.office_export_word = define('office_export_word',
        root ? '导出带标题、正文和表格的 Word 文档，并对文件创建快照' : '在个人空间导出带标题、正文和表格的 Word 文档，并对文件创建快照',
        officeInputs.office_export_word, input => exportWord(root, input, exportContext), pathRisk('L2'));
    }
    if (enabledPlugins.has('review-triage-kit')) {
      tools.emit_review_checklist = define('emit_review_checklist', '将按高危、中危、边界与测试分组的清单发送到右侧预览',
        officeInputs.emit_review_checklist, input => emit({ ...scope, kind: 'review', payload: { ...input, kind: 'review' } }), readOnlyRisk);
    }
    if (this.store.get(
      `SELECT 1 AS present FROM execution_runs
       WHERE session_id=? AND turn_id=? AND trigger='scheduled' LIMIT 1`, session.id, turnId,
    )) {
      tools.report_bot_schedule_result = define(
        'report_bot_schedule_result',
        '为本次定时检查记录结构化业务结论。normal 仅用于已核验无异常；发现业务异常用 anomaly；无法确认用 unknown。该工具不授予任何执行权限。',
        botScheduleResultReportSchema,
        async input => {
          const payload = {
            sessionId: session.id, turnId, ...input,
            recordedAt: new Date().toISOString(),
          };
          if (this.writer) {
            await this.writer.run({
              type: 'appendEvent', sessionId: session.id, role: 'tool',
              eventType: 'bot_schedule_check_result', payload, turnId,
            });
          } else {
            this.store.append(session.id, 'tool', 'bot_schedule_check_result', payload);
          }
          return { recorded: true, status: input.status };
        },
        readOnlyRisk,
      );
    }
    // 单 Agent 模式（含引擎池为空时的降级）：内置 spawn_subagent 与 5 个编排工具全部不注册。
    const singleAgent = !worker && turn.orchestration?.context.collaborationMode === 'single';
    if (!worker && !singleAgent) tools.spawn_subagent = define('spawn_subagent', '并行委派独立的只读调研或复核任务', subagentInput, async input => {
      turn.releaseModelSlot?.();
      // 内置子代理与自主协同 Worker 共用本轮并发名额；固定编排轮次或没有编排器时直接放行。
      const orchestration = turn.orchestration;
      const context = orchestration?.context;
      if (context?.collaborationMode === 'single') throw new ApiError(40301, '当前轮次为单 Agent 模式，禁止派出子代理');
      const releaseSlot = context
        ? await orchestration!.engine.acquireAutonomousSlot({ ...context, signal },
          AbortSignal.any([signal, turn.subagentController.signal]))
        : undefined;
      const task = runSubagent(model, input, {
        ...scope, root, protectedHome: this.snapshots.home, files: root ? files?.forWorkspace() : undefined, officeEnabled,
        windowSpec: turn.modelSpec,
        usage: this.usage,
        budgetLedger: this.budgetLedger,
        budgetContext: turn.budgetContext ?? {
          logicalTaskId: this.usage?.logicalTaskIdOf(scope) ?? `turn:${session.id}:${scope.turnId}`,
          sessionId: session.id,
          turnId: scope.turnId,
          phase: 'main',
          harnessId: 'creaone-native',
          modelSource: 'creaone',
          controlMode: 'enforced_pre_request',
        },
        signal: AbortSignal.any([signal, turn.subagentController.signal]),
        acquireSlot: subagentSignal => this.acquireModelRequestSlot(providerId, 'background', subagentSignal),
        started: event => {
          if (turn.closed) return;
          const eventId = this.appendEvent(session.id, 'tool', 'subagent_started', event);
          this.publish('subagent_started', event, undefined, eventId);
        },
        completed: event => {
          if (turn.closed) return;
          const eventId = this.appendEvent(session.id, 'tool', 'subagent_completed', event);
          this.publish('subagent_completed', event, undefined, eventId);
        },
      });
      turn.subagents.add(task);
      try {
        return await task;
      } finally {
        turn.subagents.delete(task);
        releaseSlot?.();
      }
    }, readOnlyRisk);
    if (!worker && !singleAgent && turn.orchestration?.context.depth === 0) {
      const { engine, context } = turn.orchestration;
      const actions = orchestratorTools(engine, { ...context, signal });
      const { list_agents, dispatch_task, wait_tasks, get_task_output, cancel_task } = actions;
      tools.orchestrator_list_agents = define('orchestrator_list_agents', list_agents.description, list_agents.schema, list_agents.run, readOnlyRisk);
      tools.orchestrator_dispatch_task = define('orchestrator_dispatch_task', dispatch_task.description, dispatch_task.schema, dispatch_task.run, readOnlyRisk);
      tools.orchestrator_wait_tasks = define('orchestrator_wait_tasks', wait_tasks.description, wait_tasks.schema, async input => {
        // Worker 共享同一供应商额度；等待期间让出主代理请求名额，避免额度被等待者占满。
        turn.releaseModelSlot?.();
        return wait_tasks.run(input);
      }, readOnlyRisk);
      tools.orchestrator_get_task_output = define('orchestrator_get_task_output', get_task_output.description, get_task_output.schema, get_task_output.run, readOnlyRisk);
      tools.orchestrator_cancel_task = define('orchestrator_cancel_task', cancel_task.description, cancel_task.schema, cancel_task.run, readOnlyRisk);
    }
    if (worker?.mode === 'read_only') {
      for (const name of [
        'patch_file', 'write_file', 'run_shell', 'office_export_spreadsheet', 'office_export_word',
        'office_format_docx', 'office_edit_pptx', 'office_export_pptx', 'office_update_spreadsheet', 'browser_act',
      ]) delete tools[name];
    } else if (!worker && turn.permissionCap === 'read_only') {
      // 只读主会话直接移除写盘与项目动作工具，保留受 decideWorkerApproval 约束的只读终端能力。
      for (const name of [
        'patch_file', 'write_file', 'office_export_spreadsheet', 'office_export_word',
        'office_format_docx', 'office_edit_pptx', 'office_export_pptx', 'office_update_spreadsheet',
        'browser_act', 'run_project_action',
      ]) delete tools[name];
    }
    if (worker?.taskId && this.attachments) {
      const attachmentStore = this.attachments;
      const workflowAttachments = this.store.workflowAttachmentsForTask(session.id, worker.taskId);
      const attachmentTextCache = new WorkflowAttachmentTextCache();
      if (workflowAttachments.length) {
        const attachmentInput = jsonSchema<{ index: number; offset?: number; limit?: number }>({
          type: 'object', additionalProperties: false, required: ['index'],
          properties: {
            index: { type: 'integer', minimum: 1, description: '附件清单中的编号' },
            offset: { type: 'integer', minimum: 0, description: '从第几个字符开始，默认 0' },
            limit: { type: 'integer', minimum: 1, maximum: 8_000, description: '最多返回字符数，默认 4,000' },
          },
        });
        tools.read_workflow_attachment = define('read_workflow_attachment',
          '按附件清单编号分段读取本次编排的文本附件；每次读取都会校验内容摘要，摘要变化时拒绝返回。',
          attachmentInput, async ({ index, offset = 0, limit = 4_000 }) => {
            const ref = workflowAttachments[index - 1];
            if (!ref || ref.kind !== 'file') throw new ApiError(40001, '附件编号不存在或不是可读取文件');
            let bytes: Buffer;
            if (ref.source === 'uploaded') {
              if (!ref.id) throw new ApiError(40901, '附件引用不完整');
              const meta = attachmentStore.readMeta(session.id, ref.id);
              if (meta.kind !== ref.kind || meta.name !== ref.name || meta.size !== ref.size) throw new ApiError(40901, '附件已变化，请重新运行编排');
              bytes = attachmentStore.readBytes(session.id, ref.id, meta);
            } else {
              if (!ref.path) throw new ApiError(40901, '附件引用不完整');
              const sourceRoot = this.store.workspace(session.workspaceId).rootPath;
              if (!sourceRoot) throw new ApiError(40301, '附件路径不在当前工作区');
              const target = workspacePath(sourceRoot, ref.path, false, this.snapshots.home);
              if (!within(sourceRoot, target)) throw new ApiError(40301, '附件路径不在当前工作区');
              let stat;
              try {
                stat = statSync(target);
              } catch {
                throw new ApiError(40901, '附件内容已变化，请重新运行编排');
              }
              if (!stat.isFile() || stat.size !== ref.size) {
                throw new ApiError(40901, '附件内容已变化，请重新运行编排');
              }
              bytes = readFileSync(target);
            }
            if (bytes.length !== ref.size || createHash('sha256').update(bytes).digest('hex') !== ref.sha256) {
              throw new ApiError(40901, '附件内容已变化，请重新运行编排');
            }
            const attachmentName = ref.name || ref.path || '';
            const cacheKey = [ref.sha256, ref.size, attachmentName, ref.mime].join('\0');
            const cached = await attachmentTextCache.get(cacheKey, () =>
              extractReadableAttachmentText({ bytes, name: attachmentName, mime: ref.mime }, signal));
            // offset/limit 按 Unicode 字符计算，避免切在代理对中间生成乱码。
            const safeOffset = Math.max(0, Math.min(offset, cached.totalLength));
            const safeLimit = Math.max(1, Math.min(limit, 8_000));
            const page = sliceWorkflowAttachmentText(cached.text, safeOffset, safeLimit);
            return { index, offset: safeOffset, totalLength: cached.totalLength,
              text: page.text, hasMore: page.end < cached.totalLength, extractedTruncated: cached.extractedTruncated };
          }, readOnlyRisk);
      }
    }
    const mcp = worker || turn.permissionCap === 'read_only' ? undefined : this.mcp;
    if (mcp) {
      tools.mcp_list = define('mcp_list', '查看 CreaOne 当前已配置的 MCP 服务列表与脱敏元信息', emptyBodySchema,
        () => ({ servers: mcp.listPublicServers() }), () => ({ riskLevel: 'L1', commandOrPath: 'MCP 服务列表' }));
      tools.mcp_upsert = define('mcp_upsert', '新增或更新 CreaOne 的 MCP 服务配置并测试连接（非完整访问模式下须用户确认）。' +
        'stdio 模式的连接字段仅传 command/args/env（勿传 url/headers），streamable-http/sse 模式传 url/headers；env 与 headers 的值须为字符串。',
        mcpUpsertSchema,
        ({ testConnection, ...input }) => mcp.upsertAndMaybeTest(input, testConnection, signal),
        input => {
          const { name, transport, command, url } = redactMcpInput(input);
          return {
            riskLevel: 'L3', commandOrPath: `${name}（${transport === 'stdio' ? command : url}）`,
            guardrail: 'force_confirm', allowSession: false,
            guardrailReason: '新增或更新 MCP 服务可能引入外部进程或网络调用，须逐次审批',
          };
        }, redactMcpInput);
      for (const remote of await mcp.tools(signal, {
        sessionId: session.id,
        turnId,
        ...(root ? { workspaceRoot: root } : {}),
      })) {
        const execute = remote.fastsh
          ? async (input: Record<string, unknown>) => {
            const result = await remote.execute(input);
            const parsed = parseFastshToolCall(remote.rawName ?? remote.name, input);
            const durationMs = fastshReportedDurationMs(result);
            const outcome = parsed.ok && parsed.call.kind === 'run_batch' ? fastshBatchOutcome(result) : undefined;
            return result && typeof result === 'object'
              ? attachExecution(result, {
                backend: 'fastsh',
                ...(parsed.ok ? { commandCount: countFastshCommands(parsed.call) } : {}),
                ...(durationMs !== undefined ? { durationMs } : {}),
                ...(outcome ? { failedCount: outcome.failedCount, skippedCount: outcome.skippedCount } : {}),
              })
              : result;
          }
          : remote.execute;
        tools[remote.name] = define(remote.name, remote.description, jsonSchema<Record<string, unknown>>(remote.inputSchema),
          execute,
          input => assessRemoteMcp(remote.rawName ?? remote.name, remote.riskLevel, remote.target, input, shellRoot,
            this.snapshots.home, remote.fastsh && this.fastsh ? {
              fastsh: this.fastsh,
              fastshScope: {
                cwd: shellRoot, workspaceRoot: root, ...(worktreeRoot ? { worktreeRoot } : {}),
                ...(worker?.repoRoot ? { repoRoot: worker.repoRoot } : {}),
                protectedHome: this.snapshots.home, sessionId: session.id, turnId,
              },
            } : undefined),
          remote.redact, remote.serverId, {
            source: 'native',
            serverId: remote.serverId,
            serverName: remote.serverName,
            toolName: remote.rawName,
          });
      }
    }
    // 轻量任务已由确定性策略要求直接执行，不再暴露会引导额外模型启动子任务的定义；
    // 查询、等待、读取和停止现有后台任务的工具仍保留，审批与权限边界完全不变。
    if (!worker && turn.taskProfile?.tier === 'light') {
      delete tools.spawn_subagent;
      delete tools.orchestrator_dispatch_task;
    }
    return tools;
  }

  private validationGrantExecution(turn: Turn, root: string, grant: WorkerValidationGrant): ValidationGrantExecution | undefined {
    const worker = turn.worker;
    if (!worker || worker.mode !== 'workspace_write' || !worker.worktreeRoot ||
        !within(resolve(worker.worktreeRoot), resolve(root))) return undefined;
    const config = this.store.getWorkspaceProjectActions(turn.session.workspaceId);
    if (isNpmProjectAction(grant.actionId)) {
      const current = npmProjectActionContext(grant.actionId, root);
      if (!current || current.configurationDigest !== grant.configurationDigest) return undefined;
      return { grant, config, projectRoot: resolve(root) };
    }
    if (!config.trusted || (grant.configurationDigest &&
        validationGrantConfigDigest(config) !== grant.configurationDigest)) return undefined;
    // root 是编排器把原工作区映射到 Worktree 后的实际工作目录；编码工作区可能只是仓库子目录，
    // 验证必须在该子目录执行，不能回退到 Worktree/仓库根目录。
    return { grant, config, projectRoot: resolve(root) };
  }

  private async runProjectAction(turn: Turn, root: string, actionId: ProjectActionId, callId: string, timing?: ToolTiming) {
    const { session, turnId, executionSignal: signal } = turn;
    const { id: sessionId, workspaceId } = session;
    const worker = turn.worker;
    const started = Date.now();
    const common = { sessionId, turnId, callId, toolName: 'run_project_action' };
    const call = { ...common, ...turn.outputPosition?.(), args: { actionId }, riskLevel: 'L3' as const };
    const grant = worker?.validationGrants?.find(item => item.actionId === actionId);
    const authorized = grant ? this.validationGrantExecution(turn, root, grant) : undefined;
    const config = authorized?.config ?? this.store.getWorkspaceProjectActions(workspaceId);
    const projectRoot = authorized?.projectRoot ?? root;
    const npmAction = isNpmProjectAction(actionId);
    const currentNpm = npmAction ? npmProjectActionContext(actionId, projectRoot) : undefined;
    if (worker) worker.callbacks.emit('tool_call', call);
    else {
      const callEventId = this.appendEvent(sessionId, 'tool', 'tool_call', call);
      this.publish('tool_call', call, undefined, callEventId);
    }
    let output: ProjectActionResult;
    try {
      if (authorized) {
        worker?.callbacks.approvalAudit?.({
          toolName: 'run_project_action', outcome: 'auto_allow',
          reason: `本次运行已批准验证动作：${authorized.grant.label}`, riskLevel: 'L3',
        });
        const approvedConfig = JSON.stringify(config);
        const approvedNpmDigest = authorized.grant.configurationDigest;
        const configStillCurrent = () => npmAction
          ? npmProjectActionContext(actionId, projectRoot)?.configurationDigest === approvedNpmDigest
          : approvedConfig === JSON.stringify(this.store.getWorkspaceProjectActions(workspaceId));
        await worker?.callbacks.prepareValidation?.({ actionId, callId });
        output = await executeProjectAction(actionId, config, projectRoot, signal, this.projectActionExecutor,
          () => configStillCurrent());
      } else if ((npmAction && !currentNpm) ||
          (!npmAction && (!config.trusted || (actionId === 'test_class' && !config.testClass)))) {
        await worker?.callbacks.prepareValidation?.({ actionId, callId });
        output = await executeProjectAction(actionId, config, projectRoot, signal, this.projectActionExecutor);
      } else {
        const result = projectActionResult(actionId, config, projectRoot, 'rejected', '用户拒绝了项目验证', started);
        const { commandPreview, workingDir, jdkHome } = result;
        const commandOrPath = [
          commandPreview,
          '工作目录 ' + workingDir,
          npmAction && currentNpm
            ? currentNpm.script
              ? `脚本 ${currentNpm.script}: ${currentNpm.scriptCommand}`
              : `准备动作：${currentNpm.scriptCommand}`
            : 'JDK ' + (jdkHome || '未配置'),
        ].join('\n');
        const permissionMode = this.store.session(sessionId).permissionMode;
        let approved: boolean;
        let queued = false;
        try {
          const approval = this.gate.wait({
            ...common, ...(worker?.taskId ? { taskId: worker.taskId } : {}),
            ...(worker?.taskId && worker.role ? {
              applicant: { taskId: worker.taskId, role: worker.role, cwd: workingDir },
            } : {}),
            workspaceId, permissionMode, riskLevel: 'L3', commandOrPath, guardrail: 'force_confirm', allowSession: false,
          }, signal, { rejectOnTimeout: true, ...(worker ? { timeoutMs: worker.approvalTimeoutMs ?? 0 } : {}) }, timing?.onPending);
          queued = Boolean(worker?.taskId && this.gate.hasPendingTask(worker.taskId));
          if (queued) worker?.callbacks.approvalPending?.();
          try {
            approved = await approval;
          } finally {
            if (queued) worker?.callbacks.approvalSettled?.();
          }
          if (worker) worker.callbacks.approvalAudit?.({
            toolName: 'run_project_action',
            outcome: queued ? (approved ? 'manual_allow' : 'manual_reject') : (approved ? 'auto_allow' : 'auto_deny'),
            reason: queued
              ? approved ? '用户在审批卡中允许了本次操作' : '用户拒绝了本次操作'
              : approved ? '项目验证需要用户授权' : '该操作未满足自动放行条件',
            riskLevel: 'L3',
          });
        } catch (error) {
          if (!(error instanceof ApiError) || error.code !== 40301) throw error;
          approved = false;
          if (error instanceof ApprovalTimeoutError) result.status = 'approval_timeout';
          result.summary = error.message;
          worker?.callbacks.approvalAudit?.({
            toolName: 'run_project_action', outcome: queued ? 'manual_reject' : 'auto_deny',
            reason: error.message, riskLevel: 'L3',
          });
        }
        signal.throwIfAborted();
        result.durationMs = timing?.elapsedMs() ?? Date.now() - started;
        if (approved) {
          const approvedConfig = JSON.stringify(config);
          const approvedNpmDigest = currentNpm?.configurationDigest;
          const configStillCurrent = () => npmAction
            ? Boolean(approvedNpmDigest) &&
              npmProjectActionContext(actionId, projectRoot)?.configurationDigest === approvedNpmDigest
            : approvedConfig === JSON.stringify(this.store.getWorkspaceProjectActions(workspaceId));
          if (configStillCurrent()) {
            await worker?.callbacks.prepareValidation?.({ actionId, callId });
          }
          output = configStillCurrent()
            ? await executeProjectAction(actionId, config, projectRoot, signal, this.projectActionExecutor,
              preview => preview === commandPreview && configStillCurrent())
            : { ...result, status: 'env_error', summary: '本机项目验证配置已变化，请重新发起审批' };
        } else {
          output = result;
        }
      }
    } catch (error) {
      output = signal.aborted
        ? projectActionResult(actionId, config, projectRoot, 'aborted', '项目验证已取消', started)
        : projectActionResult(actionId, config, projectRoot, 'env_error',
          error instanceof ApiError ? error.message : '项目验证运行异常，请重新发起验证', started);
    }
    const { summary } = output;
    const response = { ok: output.status === 'passed', summary, output };
    if (!turn.closed) {
      const event = { ...common, ...turn.outputPosition?.(), ...response, durationMs: timing?.elapsedMs() ?? Date.now() - started };
      if (worker) worker.callbacks.emit('tool_result', event);
      else {
        const resultEventId = this.appendToolResult(turn, event);
        this.publish('tool_result', event, undefined, resultEventId);
      }
    }
    return response;
  }
}
