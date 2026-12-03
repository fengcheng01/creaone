import { randomUUID } from 'node:crypto';
import type { Decision, PermissionMode, Publish, Risk } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';

interface Request {
  sessionId: string;
  turnId: string;
  workspaceId: string;
  callId: string;
  toolName: string;
  riskLevel: Risk;
  commandOrPath: string;
  kind?: 'mcp';
  permissionMode?: PermissionMode;
  outsideWorkspace?: boolean;
  guardrail?: 'none' | 'force_confirm';
  guardrailReason?: string;
  allowSession?: boolean;
}

function grantScopeOf(request: Pick<Request, 'kind' | 'toolName'>) {
  if (request.kind === 'mcp') return 'mcp';
  if (request.toolName.startsWith('browser_')) return 'browser';
  return 'workspace';
}

function approvalCopy(request: Request, allowSession: boolean) {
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
  private readonly pending = new Map<string, { request: Request; complete: (decision: Decision, error?: unknown) => void }>();
  private readonly grants = new Map<string, Map<string, string>>();

  constructor(publish: Publish, timeoutMs = 120_000) {
    this.publish = publish;
    this.timeoutMs = timeoutMs;
  }

  wait(request: Request, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const { sessionId, turnId, workspaceId, callId, toolName, commandOrPath, guardrailReason,
      permissionMode = 'standard', outsideWorkspace = false } = request;
    const scope = grantScopeOf(request);
    const forced = request.guardrail === 'force_confirm' || request.allowSession === false;
    if (!forced) {
      if (permissionMode === 'full') return Promise.resolve(true);
      if (permissionMode === 'workspace' && !outsideWorkspace && request.riskLevel !== 'L3') return Promise.resolve(true);
      if (permissionMode === 'standard' && (request.riskLevel === 'L1' ||
          (request.riskLevel === 'L2' && this.grants.get(sessionId)?.get(scope) === workspaceId))) return Promise.resolve(true);
    }
    const riskLevel = request.riskLevel === 'L1' ? 'L3' : request.riskLevel;
    const allowSession = !forced && riskLevel === 'L2';
    const { title, detail } = approvalCopy(request, allowSession);

    return new Promise((resolve, reject) => {
      const approvalId = randomUUID();
      const complete = (decision: Decision, error?: unknown) => {
        if (!this.pending.delete(approvalId)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        try {
          this.publish('approval_resolved', { sessionId, turnId, approvalId, decision });
        } catch (publishError) {
          reject(publishError);
          return;
        }
        if (decision === 'allow_session' && riskLevel === 'L2') {
          const sessionGrants = this.grants.get(sessionId) ?? new Map<string, string>();
          sessionGrants.set(scope, workspaceId);
          this.grants.set(sessionId, sessionGrants);
          // 同一轮并行挂起的同域 L2 审批在一次「本会话放行」后同步放行，避免重复弹窗。
          for (const [otherId, other] of [...this.pending.entries()]) {
            if (otherId !== approvalId &&
                other.request.sessionId === sessionId &&
                other.request.workspaceId === workspaceId &&
                other.request.riskLevel === 'L2' &&
                other.request.allowSession === true &&
                grantScopeOf(other.request) === scope) {
              other.complete('allow_session');
            }
          }
        }
        if (error !== undefined) reject(error);
        else resolve(decision !== 'reject');
      };
      const abort = () => complete('reject', signal.reason);
      const timer = setTimeout(() => complete('reject'), this.timeoutMs);
      signal.addEventListener('abort', abort, { once: true });
      this.pending.set(approvalId, { request: { ...request, riskLevel, allowSession }, complete });
      try {
        this.publish('approval_required', {
          sessionId, turnId, approvalId, callId, toolName, riskLevel, commandOrPath, guardrailReason, allowSession,
          title, detail,
        });
      } catch (error) {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.pending.delete(approvalId);
        reject(error);
      }
    });
  }

  resolve(id: string, decision: Decision, reason?: string) {
    const entry = this.pending.get(id);
    if (!entry) throw new ApiError(40401, '审批不存在或已结束');
    if ((entry.request.riskLevel === 'L3' || entry.request.allowSession === false) && decision === 'allow_session') {
      throw new ApiError(40001, '该高风险或越界操作只允许本次放行或拒绝');
    }
    entry.complete(decision, decision === 'reject' && reason?.trim()
      ? new ApiError(40301, '用户拒绝了该操作：' + reason.trim()) : undefined);
    return { approvalId: id, decision };
  }

  hasPending(sessionId: string) {
    return [...this.pending.values()].some(({ request }) => request.sessionId === sessionId);
  }

  forget(sessionId: string) {
    this.grants.delete(sessionId);
  }
}
