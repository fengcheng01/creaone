import type {
  AgentTaskMode, ExternalSessionHarness, ExternalSessionMessage, ExternalSessionSummary, HarnessCapabilities, HarnessId,
  HarnessInfo, Input, ReasoningLevel, StreamEvents, UpdateHarnessConfigInput,
} from '../../shared/contract.ts';
import type { PermissionGate } from '../permission-gate.ts';
import type { WorkerApprovalAuditEvent, WorkerValidationGrant } from '../worker-approval.ts';

export type HarnessToolApproval = Omit<Parameters<PermissionGate['wait']>[0],
  'sessionId' | 'workspaceId' | 'turnId' | 'taskId' | 'permissionMode' | 'applicant'> & {
  writePaths?: string[];
  cwd?: string;
  blockedPath?: string;
};
export type TurnSignal = 'text_delta' | 'reasoning_delta' | 'tool_call' | 'tool_result';
export type HarnessSteer = (content: string) => Promise<void>;

export interface ExternalSessionReadResult {
  summary: ExternalSessionSummary;
  profileLabel: string;
  messages: ExternalSessionMessage[];
  nextCursor?: string;
  sourceRevision: string;
}

export interface HarnessExternalSessionSource {
  harnessId: ExternalSessionHarness;
  list(
    config: UpdateHarnessConfigInput,
    options: { query?: string; cursor?: string; limit: number },
    signal: AbortSignal,
  ): Promise<{ sessions: ExternalSessionSummary[]; nextCursor?: string }>;
  read(
    config: UpdateHarnessConfigInput,
    input: { profileKey: string; externalId: string; cursor?: string; limit: number },
    signal: AbortSignal,
  ): Promise<ExternalSessionReadResult>;
  /**
   * 读取原线程最近一轮写入的消息 ID，供续聊完成后登记本会话已处理的消息。
   * 可选：旧适配器没有该能力时只更新来源版本，不能退回按正文猜测去重。
   */
  readLatestTurn?(
    config: UpdateHarnessConfigInput,
    input: { profileKey: string; externalId: string },
    signal: AbortSignal,
  ): Promise<{
    summary: ExternalSessionSummary;
    messages: ExternalSessionMessage[];
    sourceRevision: string;
  }>;
}

export interface HarnessTurnRequest {
  sessionId: string;
  turnId: string;
  cwd: string;
  input: Input<'message'>;
  signal: AbortSignal;
  executablePath?: string;
  modelId?: string;
  providerId?: string;
  reasoning?: ReasoningLevel;
  /** 宿主生成的短期回环路由；真实上游密钥不会传给 Adapter 或子进程。 */
  modelRoute?: {
    baseUrl: string; token: string; protocol: 'anthropic-messages' | 'openai-responses' | 'openai-chat-completions';
    modelId: string; identity: string; expiresAt: number;
  };
  externalSessionId?: string;
  handoffPrefix?: string;
  resumeFallbackPrefix?: string;
  /** 原会话续接失败时必须能携带交接上下文；若预算不足则拒绝静默新建空会话。 */
  fallbackRequiresHandoff?: boolean;
  systemAppend?: string;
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
  };
}

// 用量为当轮累计值，contextTokens 只表示最近一次上下文。未上报的字段保持缺省。
export interface HarnessUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  contextTokens?: number;
  contextWindow?: number;
}

export interface HarnessTurnCallbacks {
  usage?(usage: HarnessUsage): void;
  startAnswer?(): void;
  emit<K extends TurnSignal>(type: K, data: Omit<StreamEvents[K], 'sessionId' | 'turnId'>): void;
  bind(externalSessionId: string): void;
  /** 目标引擎已真正接收本轮用户输入；仅完成会话绑定不代表已经送达。 */
  delivered?(): void;
  /** 支持安全插入时注册实时引导处理器；不支持则保持缺省，界面必须明确降级为排队。 */
  setSteer?(steer: HarnessSteer | undefined): void;
  resumeFallback?(): void;
  /** Worker 的审批开始进入等待时通知编排器暂停执行时限。 */
  approvalPending?(): void;
  /** Worker 的审批等待结束时通知编排器恢复此前剩余的计时额度。 */
  approvalSettled?(): void;
  /** 记录自动处理、结构化引导和人工确认的结果，不包含命令正文。 */
  approvalAudit?(event: WorkerApprovalAuditEvent): void;
  approve(input: HarnessToolApproval, signal?: AbortSignal): Promise<boolean> | boolean;
}

export interface HarnessAdapter {
  id: HarnessId;
  name: string;
  kind?: HarnessInfo['kind'];
  capabilities: HarnessCapabilities;
  /** 只返回原生配置元数据的摘要，用于判断是否需要重新探测，不包含配置正文或密钥。 */
  nativeConfigRevision?(config: UpdateHarnessConfigInput): string;
  /** 本地可直接解析目标模型窗口时提供，无法判断则返回 undefined。 */
  contextWindow?(modelId?: string, providerId?: string): number | undefined;
  probe(config: UpdateHarnessConfigInput, signal: AbortSignal): Promise<HarnessInfo>;
  /** 只读发现和预览外部 Agent 原生会话，不启动模型轮次。 */
  externalSessions?: HarnessExternalSessionSource;
  run(request: HarnessTurnRequest, callbacks: HarnessTurnCallbacks): Promise<void>;
  close?(): Promise<void>;
}

export const externalCapabilities: HarnessCapabilities = {
  canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
  supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false,
};

export function turnPrompt(request: HarnessTurnRequest) {
  return [request.systemAppend, request.handoffPrefix, request.input.content].filter(Boolean).join('\n\n');
}

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
