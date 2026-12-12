import { randomUUID } from 'node:crypto';
import { within } from '../platform/paths.ts';
import type { ApprovalResolutionReason, Decision, PendingApprovalRecord, PermissionMode, Publish, ResolveApprovalResult, Risk } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import type { IslandPendingApproval } from './island-bridge.ts';

type PendingObserver = (approvals: IslandPendingApproval[]) => void;
type ApprovalCompletion = { reason?: ApprovalResolutionReason; error?: unknown; recordGrant?: boolean };
export const workerToolCallId = (taskId: string, callId: string) => taskId + ':' + callId;

export class ApprovalTimeoutError extends ApiError {
  constructor() { super(40301, '审批等待超时'); }
}

/** 普通对话的审批等待上限，可用 CREAONE_APPROVAL_TIMEOUT_MS 覆盖，0 表示一直等到用户处理。 */
export function interactiveApprovalTimeoutMs() {
  const configured = process.env.CREAONE_APPROVAL_TIMEOUT_MS;
  return configured && /^\d+$/u.test(configured) ? Number(configured) : 120_000;
}

export function persistentPermissionGate(store: Store, publish: Publish, onPendingChanged?: PendingObserver) {
  return new PermissionGate((type, data) => {
    if ((type === 'approval_required' || type === 'approval_resolved') && 'sessionId' in data) {
      store.append(data.sessionId, 'system', type, data);
    }
    publish(type, data);
  }, interactiveApprovalTimeoutMs(), onPendingChanged);
}

interface Request {
  sessionId: string;
  turnId: string;
  taskId?: string;
  workspaceId: string;
  callId: string;
  toolName: string;
  riskLevel: Risk;
  commandOrPath: string;
  kind?: 'mcp' | 'budget';
  mcpServerId?: string;
  permissionMode?: PermissionMode;
  outsideWorkspace?: boolean;
  guardrail?: 'none' | 'force_confirm';
  guardrailReason?: string;
  allowSession?: boolean;
  grantDirectory?: string;
  sessionGrantLabel?: string;
}

function grantScopeOf(request: Request) {
  if (request.kind === 'mcp') return request.mcpServerId ? `mcp:${request.mcpServerId}` : 'mcp';
  if (request.toolName.startsWith('browser_')) return 'browser';
  if (request.toolName === 'run_shell' && request.outsideWorkspace) return 'shell_outside';
  return 'workspace';
}

function approvalCopy(request: Request, allowSession: boolean) {
  if (request.kind === 'budget') {
    return { title: '任务已达到预算，是否继续？', detail: '追加额度仅对本任务生效，其他任务的预算保持不变。' };
  }
  if (request.grantDirectory) {
    return {
      title: '允许读取工作区外路径？',
      detail: allowSession
        ? '批准后仅读取该路径，选择“本会话放行该目录”可免除同目录树下后续只读弹窗。'
        : '目标为系统根或用户主目录，仅允许本次放行读取。',
    };
  }
  if (request.toolName === 'mcp_upsert') {
    return { title: '允许新增或更新 MCP 服务？', detail: '保存后将按配置启用服务，并可测试连接。' };
  }
  if (request.kind === 'mcp') {
    return { title: '允许调用外部 MCP 工具？', detail: '该调用由外部 MCP 服务执行。' };
  }
  if (request.toolName === 'run_project_action') {
    return {
      title: '允许运行项目验证动作？',
      detail: '将在受信任的本机项目目录执行预设 Maven 动作（每次均需审批，不传递模型密钥）。',
    };
  }
  if (request.toolName === 'run_shell') {
    return {
      title: '允许执行终端命令？',
      detail: allowSession ? '该命令需要用户授权。' : '该命令每次执行均需审批。',
    };
  }
  if (request.toolName === 'browser_open') {
    return {
      title: '允许打开工作浏览器网页？',
      detail: '将在内置工作浏览器中访问该地址，不会修改本地文件。',
    };
  }
  if (request.toolName === 'browser_act') {
    return {
      title: '允许操作工作浏览器页面？',
      detail: '将在当前工作浏览器页面执行交互动作，不会修改本地文件。',
    };
  }
  return { title: '允许修改文件？', detail: '修改前会保留可撤销的文件快照。' };
}

export class PermissionGate {
  private readonly publish: Publish;
  private readonly timeoutMs: number;
  private readonly onPendingChanged?: PendingObserver;
  private readonly pending = new Map<string, {
    request: Request;
    record: PendingApprovalRecord;
    complete: (decision: Decision, completion?: ApprovalCompletion) => void;
  }>();
  private readonly grants = new Map<string, Map<string, string>>();
  private readonly fsReadGrants = new Map<string, Set<string>>();

  constructor(publish: Publish, timeoutMs = interactiveApprovalTimeoutMs(), onPendingChanged?: PendingObserver) {
    this.publish = publish;
    this.timeoutMs = timeoutMs;
    this.onPendingChanged = onPendingChanged;
  }

  wait(request: Request, signal: AbortSignal, { timeoutMs = this.timeoutMs, rejectOnTimeout = false } = {}): Promise<boolean> {
    signal.throwIfAborted();
    const { sessionId, turnId, workspaceId, callId, toolName, commandOrPath, guardrailReason, grantDirectory,
      permissionMode = 'standard', outsideWorkspace = false } = request;
    const scope = grantScopeOf(request);
    const isGuardrailForced = request.guardrail === 'force_confirm';
    if (!isGuardrailForced && permissionMode === 'full') return Promise.resolve(true);
    const forced = isGuardrailForced || request.allowSession === false;
    const hasGrant = this.grants.get(sessionId)?.get(scope) === workspaceId;
    let riskLevel = request.riskLevel === 'L1' ? 'L3' as const : request.riskLevel;
    let allowSession = !forced && riskLevel === 'L2';
    let sessionGrantLabel = request.sessionGrantLabel;
    if (!isGuardrailForced && grantDirectory) {
      if (!forced && [...this.fsReadGrants.get(sessionId) ?? []].some(dir => within(dir, grantDirectory))) {
        return Promise.resolve(true);
      }
      riskLevel = 'L2';
      allowSession = !forced;
      sessionGrantLabel = '本会话放行该目录';
    } else if (!isGuardrailForced && outsideWorkspace) {
      if (scope === 'shell_outside' && request.riskLevel !== 'L3') {
        if (!forced && hasGrant) return Promise.resolve(true);
        riskLevel = 'L2';
        allowSession = !forced;
        sessionGrantLabel = '本会话放行终端';
      } else {
        allowSession = false;
      }
    } else if (!forced) {
      if (permissionMode === 'workspace' && !outsideWorkspace && request.riskLevel !== 'L3') return Promise.resolve(true);
      if (permissionMode === 'standard' && (request.riskLevel === 'L1' ||
          (request.riskLevel === 'L2' && hasGrant))) return Promise.resolve(true);
    }
    if (request.kind === 'mcp' && allowSession && !sessionGrantLabel) {
      sessionGrantLabel = '本会话放行该 MCP';
    }
    const { title, detail } = approvalCopy(request, allowSession);

    return new Promise((resolve, reject) => {
      const approvalId = randomUUID();
      const record: PendingApprovalRecord = {
        sessionId, turnId, approvalId, callId: request.taskId ? workerToolCallId(request.taskId, callId) : callId,
        toolName, riskLevel, commandOrPath, guardrailReason, allowSession,
        ...(request.kind === 'budget' ? { budget: true as const } : {}),
        title, detail, sessionGrantLabel: allowSession ? sessionGrantLabel : undefined,
      };
      const complete = (decision: Decision, { reason, error, recordGrant = true }: ApprovalCompletion = {}) => {
        if (!this.pending.delete(approvalId)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.notifyPendingChanged();
        try {
          this.publish('approval_resolved', { sessionId, turnId, approvalId, decision, ...(reason && { reason }) });
        } catch (publishError) {
          reject(publishError);
          return;
        }
        if (decision === 'allow_session' && allowSession && recordGrant) this.grant(request);
        if (error !== undefined) reject(error);
        else resolve(decision !== 'reject');
      };
      const abort = () => complete('reject', { reason: 'cancelled', error: signal.reason });
      const timer = timeoutMs > 0 ? setTimeout(() => complete('reject', { reason: 'timeout',
        error: rejectOnTimeout ? new ApprovalTimeoutError() : undefined }), timeoutMs) : undefined;
      signal.addEventListener('abort', abort, { once: true });
      this.pending.set(approvalId, { request: { ...request }, record, complete });
      try {
        this.publish('approval_required', record);
        this.notifyPendingChanged();
      } catch (error) {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.pending.delete(approvalId);
        reject(error);
      }
    });
  }

  private notifyPendingChanged() {
    this.onPendingChanged?.([...this.pending.values()].map(({ request: { turnId, taskId } }) => ({ turnId, taskId })));
  }

  private grant(request: Request) {
    const { sessionId, workspaceId, grantDirectory } = request;
    const scope = grantScopeOf(request);
    if (grantDirectory) {
      const directories = this.fsReadGrants.get(sessionId) ?? new Set<string>();
      directories.add(grantDirectory);
      this.fsReadGrants.set(sessionId, directories);
    } else {
      const scopes = this.grants.get(sessionId) ?? new Map<string, string>();
      scopes.set(scope, workspaceId);
      this.grants.set(sessionId, scopes);
    }
    // 同目录树或同作用域内的并行审批共享此次授权。
    for (const { request: other, record, complete } of [...this.pending.values()]) {
      if (other.sessionId !== sessionId || other.workspaceId !== workspaceId || !record.allowSession) continue;
      const matches = grantDirectory
        ? other.grantDirectory && within(grantDirectory, other.grantDirectory)
        : !other.grantDirectory && grantScopeOf(other) === scope;
      if (matches) complete('allow_session', { recordGrant: false });
    }
  }

  resolve(id: string, decision: Decision, reason?: string): ResolveApprovalResult {
    const entry = this.pending.get(id);
    if (!entry) throw new ApiError(40401, '审批不存在或已结束');
    if ((entry.record.riskLevel === 'L3' || !entry.record.allowSession) && decision === 'allow_session') {
      throw new ApiError(40001, '该高风险或越界操作只允许本次放行或拒绝');
    }
    if (decision === 'reject') {
      const note = reason?.trim();
      entry.complete(decision, { reason: 'user_rejected', error: note ? new ApiError(40301, '用户拒绝了该操作：' + note) : undefined });
      return { approvalId: id, decision, reason: 'user_rejected' };
    }
    entry.complete(decision);
    return { approvalId: id, decision };
  }

  hasPending(sessionId: string) {
    return [...this.pending.values()].some(({ record }) => record.sessionId === sessionId);
  }

  /** 供编排器判断后台任务是否正在等待人工审批。 */
  hasPendingTask(taskId: string) {
    return [...this.pending.values()].some(({ request }) => request.taskId === taskId);
  }

  listPending(sessionId?: string): PendingApprovalRecord[] {
    return [...this.pending.values()].flatMap(({ record }) => !sessionId || record.sessionId === sessionId ? [{ ...record }] : []);
  }

  forget(sessionId: string) {
    this.grants.delete(sessionId);
    this.fsReadGrants.delete(sessionId);
  }
}
