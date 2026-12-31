import type {
  AgentTaskMode, ExternalSessionCapturedMessage, ExternalSessionHarness, ExternalSessionMessage, ExternalSessionSummary,
  HarnessCapabilities, HarnessId,
  HarnessInfo, Input, MessageReplyReference, PermissionMode, ProjectActionId, ReasoningLevel, StreamEvents,
  UpdateHarnessConfigInput,
} from '../../shared/contract.ts';
import type { PermissionGate } from '../permission-gate.ts';
import type { OperationDenials, WorkerApprovalAuditEvent, WorkerValidationGrant } from '../worker-approval.ts';
import type { ModelMetricEvent } from '../telemetry.ts';
import type { RequestUsageRecord } from '../usage-normalize.ts';
import type { HarnessTurnOutcomeEvidence } from './turn-outcome.ts';

export type HarnessToolApproval = Omit<Parameters<PermissionGate['wait']>[0],
  'sessionId' | 'workspaceId' | 'turnId' | 'taskId' | 'permissionMode' | 'applicant'> & {
  writePaths?: string[];
  cwd?: string;
  blockedPath?: string;
};
export type TurnSignal = 'text_delta' | 'reasoning_delta' | 'tool_call' | 'tool_result';
/** 引导的最终结果：进入本轮上下文为 delivered；本轮结束仍未送达为 missed；无法确认为 uncertain。 */
export type HarnessSteerOutcome = 'delivered' | 'missed' | 'uncertain';
/**
 * 引擎受理引导后的回执。accepted 只表示引擎已排队（如 Pi 的 steer），不等于送达；
 * delivered 表示已进入本轮上下文。settled 在送达、本轮结束仍未送达或无法确认时给出最终结果。
 * unknown 表示引导已写入引擎输入通道、却没有等到回执：引擎可能已经处理，不能按拒绝处理。
 */
export interface HarnessSteerReceipt {
  receipt: 'accepted' | 'delivered' | 'unknown';
  settled: Promise<HarnessSteerOutcome>;
}
/**
 * 处理器正常返回即视为已送达；返回回执的引擎由 settled 报告真实结果。
 * 抛错表示引擎明确拒绝了这条引导（或尚未写入输入通道）。
 */
export type HarnessSteer = (content: string) => Promise<HarnessSteerReceipt | void>;

export interface ExternalSessionReadResult {
  summary: ExternalSessionSummary;
  profileLabel: string;
  messages: ExternalSessionMessage[];
  nextCursor?: string;
  sourceRevision: string;
  /**
   * 仅当本次 sourceRevision 能发现完整有序历史的大小、内容或顺序变化时才为 true。
   * 调用方只在这类来源上跨批复用已核对前缀。
   */
  sourceRevisionCoversHistory?: boolean;
}

export interface HarnessTurnSourceEvidence {
  externalSessionId: string;
  nativeTurnId?: string;
  messages?: Array<{
    id: string;
    role: 'user' | 'assistant';
    createdAt?: string;
  }>;
}

export interface HarnessExternalSessionSource {
  harnessId: ExternalSessionHarness;
  /**
   * 仅当任意历史正文或顺序变化都会改变 sourceRevision 时才设为 true。
   * 默认 false，同步和续接会核对完整历史，不能只相信元数据版本号。
   */
  sourceRevisionCoversHistory?: boolean;
  list(
    config: UpdateHarnessConfigInput,
    options: { query?: string; cursor?: string; limit: number },
    signal: AbortSignal,
  ): Promise<{ sessions: ExternalSessionSummary[]; nextCursor?: string }>;
  read(
    config: UpdateHarnessConfigInput,
    input: {
      profileKey: string;
      externalId: string;
      cursor?: string;
      limit: number;
      /** 同一顺序扫描的后续页可复用首屏元数据，但仍须返回当前版本供调用方核对。 */
      baselineRevision?: string;
    },
    signal: AbortSignal,
  ): Promise<ExternalSessionReadResult>;
  /**
   * 按本次发送持有的原生轮次或消息 ID 取回精确归属，供同步跳过 CreaOne 自己写回的消息。
   * 无法确认归属或发现未纳入本轮的并发消息时，不推进来源版本。
   */
  captureTurn?(
    config: UpdateHarnessConfigInput,
    input: {
      profileKey: string;
      externalId: string;
      knownMessageIds: string[];
      evidence: HarnessTurnSourceEvidence;
    },
    signal: AbortSignal,
  ): Promise<{
    summary: ExternalSessionSummary;
    messages: ExternalSessionCapturedMessage[];
    /** 本次原生轮次最初的用户输入所对应的来源消息 ID。 */
    userMessageId?: string;
    sourceRevision?: string;
  }>;
}

export interface HarnessTurnRequest {
  sessionId: string;
  turnId: string;
  /** 消息在持久队列中的等待；直接发送或旧队列项缺省时不伪造。 */
  queueWaitMs?: number;
  cwd: string;
  input: Input<'message'>;
  signal: AbortSignal;
  executablePath?: string;
  modelId?: string;
  providerId?: string;
  reasoning?: ReasoningLevel;
  /** 当前会话生效的权限模式，供需要显式下发沙箱与审批策略的引擎使用。 */
  permissionMode?: PermissionMode;
  /** Bot 会话的权限上限；与普通权限、工作空间和引擎能力取更严交集。 */
  permissionCap?: 'read_only';
  /** 圆桌成员等需要隔离外部 CLI 状态的持久目录（由调用方管理生命周期，Adapter 不在轮次结束时删除）。 */
  isolatedStateDir?: string;
  /** 仅服务端内部传入：显式禁止挂载编排 MCP 与派生后台 Worker（用于圆桌讨论等宿主统一编排场景）。 */
  disableOrchestration?: boolean;
  /** 仅服务端内部传入：当前执行 Run 关联的 Bot ID，用于精准注入记忆而不依赖会话静态绑定。 */
  botId?: string;
  /** 冻结的审查工作树根目录（仅当需要覆盖工作空间默认根时传入；个人空间不得误传主目录）。 */
  frozenRoot?: string;
  /** 本轮用户显式引用的历史消息；纯净正文落库，引用正文仅随本轮模型输入发送。 */
  replyTo?: MessageReplyReference;
  /** 已组装好的引用上下文模板，只用于模型输入，绝不写入用户消息事件正文。 */
  replyContext?: string;
  /** 本轮所属逻辑任务 ID，供预算账本、诊断与续发关联（不改变会话历史正文）。 */
  logicalTaskId?: string;
  /** 本轮所属逻辑任务预算上下文，供内置 Worker、子代理和外部适配器统一记账。 */
  budgetContext?: import('../task-budget.ts').TaskBudgetContext;
  /** 仅当编排器明确授权可写实现 Worker 跨返工复用原生会话时置 true；只读角色禁止开启。 */
  persistNativeSession?: boolean;
  /** 当前任务的逻辑预算控制模式：走本机 Relay 为 enforced_pre_request，原生直连为 advisory_stream。 */
  budgetControlMode?: 'enforced_pre_request' | 'advisory_stream';
  /** 宿主生成的短期回环路由；真实上游密钥不会传给 Adapter 或子进程。 */
  modelRoute?: {
    baseUrl: string; token: string; protocol: 'anthropic-messages' | 'openai-responses' | 'openai-chat-completions';
    modelId: string; identity: string; expiresAt: number;
    /** 共享连接解析后的真实模型边界，供需要写入原生模型配置的引擎使用。 */
    contextWindow?: number;
    maxOutputTokens?: number;
  };
  /** 第六轮 P1-3：冻结的模型绑定，供原生 Worker 复用真实连接选择与连接级覆盖。 */
  modelBinding?: import('../../shared/contract.ts').WorkflowModelBinding;
  /** 第六轮 P1-3：原生 Worker 在确定真实系统提示与工具定义开销后，按精确余量重算上游背景。 */
  recomposePrompt?: (maxPromptTokens: number) => { prompt: string; overflowed: boolean; reason?: string };
  externalSessionId?: string;
  handoffPrefix?: string;
  resumeFallbackPrefix?: string;
  prepareResumeFallback?: () => Promise<void>;
  /** 原会话续接失败时必须能携带交接上下文；若预算不足则拒绝静默新建空会话。 */
  fallbackRequiresHandoff?: boolean;
  systemAppend?: string;
  /** 工具实际挂载后才参与本轮提示，不写入可跨轮复用的目录指纹。 */
  hostSkillGuidance?: string;
  depth?: number;
  mcpServers?: Record<string, { type: 'http'; url: string; headers?: Record<string, string> }>;
  enableMcp?: () => HarnessTurnRequest['mcpServers'];
  worker?: {
    taskId?: string;
    /** 编排计划中的职责名称，用于人工审批时标识申请者。 */
    role?: string;
    mode: AgentTaskMode;
    worktreeRoot?: string;
    repoRoot?: string;
    hasWorkspace: boolean;
    /** 后台 Worker 的审批等待上限，0 表示一直等到用户处理。 */
    approvalTimeoutMs?: number;
    /** 仅在当前运行、当前角色和当前实际工作目录有效的验证预设。 */
    validationGrants?: WorkerValidationGrant[];
    /** 父轮次的被拒操作登记处；内置 Worker 的审批据此与主 Agent、外部 Worker 共用同一份拒绝事实。 */
    denials?: OperationDenials;
  };
}

// 用量为当轮累计值或单次请求快照，contextTokens 只表示最近一次上下文。未上报的字段保持缺省。
export interface HarnessUsage {
  inputTokens?: number;
  uncachedInputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReported?: boolean;
  cacheCreationReported?: boolean;
  contextTokens?: number;
  contextWindow?: number;
  /** 单次模型请求快照，供外层按 requestId 去重实时累计。 */
  requestUsage?: RequestUsageRecord;
  /** true 表示本轮终态权威汇总（如 Claude Code result / ACP promptResult），用于校准替换而非重复加总。 */
  authoritative?: boolean;
}

export interface HarnessTurnCallbacks {
  usage?(usage: HarnessUsage): void;
  /** 适配器原生流中的请求边界、有效输出与上游用量；不带会话身份，由外层轮次独立归因。 */
  metric?(event: ModelMetricEvent): void;
  startAnswer?(): void;
  emit<K extends TurnSignal>(type: K, data: Omit<StreamEvents[K], 'sessionId' | 'turnId'>): void;
  bind(externalSessionId: string): void;
  /** 目标引擎已真正接收本轮用户输入；仅完成会话绑定不代表已经送达。 */
  delivered?(): void;
  /** 送达后持续上报本次发送对应的原生轮次或消息 ID，失败和主动停止时仍可用于核对已落盘内容。 */
  sourceEvidence?(evidence: HarnessTurnSourceEvidence): void;
  /** 上报本轮终态裁决与脱敏诊断所需的结构化证据（不含正文或敏感参数）。 */
  reportOutcome?(evidence: Partial<HarnessTurnOutcomeEvidence>): void;
  /** 被动感知外部引擎发生了原生上下文压缩（绝不干预引擎自身压缩策略）。 */
  nativeCompacted?(info: { trigger?: string; preTokens?: number }): void;
  /** 支持安全插入时注册实时引导处理器；不支持则保持缺省，界面必须明确降级为排队。 */
  setSteer?(steer: HarnessSteer | undefined): void;
  resumeFallback?(): void;
  /** Worker 的审批开始进入等待时通知编排器暂停执行时限。 */
  approvalPending?(): void;
  /** Worker 的审批等待结束时通知编排器恢复此前剩余的计时额度。 */
  approvalSettled?(): void;
  /** 记录自动处理、结构化引导和人工确认的结果，不包含命令正文。 */
  approvalAudit?(event: WorkerApprovalAuditEvent): void;
  /** 在获批的项目验证命令真正启动前冻结被测内容。 */
  prepareValidation?(input: { actionId: ProjectActionId; callId: string }): Promise<void> | void;
  approve(input: HarnessToolApproval, signal?: AbortSignal): Promise<boolean> | boolean;
}

export interface HarnessAdapter {
  id: HarnessId;
  name: string;
  kind?: HarnessInfo['kind'];
  /** 原线程失效后会立即新开线程，因此路由层必须预先准备完整交接上下文。 */
  resumeFallbackHandoff?: boolean;
  deferredResumeFallback?: boolean;
  capabilities: HarnessCapabilities;
  /** 只返回原生配置元数据的摘要，用于判断是否需要重新探测，不包含配置正文或密钥。 */
  nativeConfigRevision?(config: UpdateHarnessConfigInput): string;
  /** 异步限时版原生配置元数据摘要，避免慢磁盘阻塞主进程。 */
  nativeConfigRevisionAsync?(config: UpdateHarnessConfigInput, timeoutMs?: number): Promise<string>;
  /** 本地可直接解析目标模型窗口时提供，无法判断则返回 undefined。 */
  contextWindow?(modelId?: string, providerId?: string): number | undefined;
  probe(config: UpdateHarnessConfigInput, signal: AbortSignal): Promise<HarnessInfo>;
  /** 只读发现和预览外部 Agent 原生会话，不启动模型轮次。 */
  externalSessions?: HarnessExternalSessionSource;
  /** 会话显式常驻设置变化时通知可回收连接的适配器；不授予任何工具或权限。 */
  setAgentKeepAlive?(sessionId: string, keepAlive: boolean): void;
  run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks): Promise<HarnessTurnSourceEvidence | void>;
  close?(): Promise<void>;
}

export const externalCapabilities: HarnessCapabilities = {
  canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
  supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false,
};

export function turnPrompt(request: HarnessTurnRequest) {
  return [request.systemAppend, request.hostSkillGuidance, request.handoffPrefix, request.input.content].filter(Boolean).join('\n\n');
}

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
