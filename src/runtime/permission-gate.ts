import { randomUUID } from 'node:crypto';
import type { Decision, Publish, Risk } from '../shared/contract.ts';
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
}

export class PermissionGate {
  private readonly publish: Publish;
  private readonly timeoutMs: number;
  private readonly pending = new Map<string, { request: Request; complete: (decision: Decision, error?: unknown) => void }>();
  private readonly grants = new Map<string, string>();

  constructor(publish: Publish, timeoutMs = 120_000) {
    this.publish = publish;
    this.timeoutMs = timeoutMs;
  }

  wait(request: Request, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const { sessionId, turnId, workspaceId, callId, toolName, riskLevel, commandOrPath, kind } = request;
    if (riskLevel === 'L1' || (riskLevel === 'L2' && this.grants.get(sessionId) === workspaceId)) return Promise.resolve(true);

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
        if (decision === 'allow_session' && riskLevel === 'L2') this.grants.set(sessionId, workspaceId);
        if (error !== undefined) reject(error);
        else resolve(decision !== 'reject');
      };
      const abort = () => complete('reject', signal.reason);
      const timer = setTimeout(() => complete('reject'), this.timeoutMs);
      signal.addEventListener('abort', abort, { once: true });
      this.pending.set(approvalId, { request, complete });
      try {
        this.publish('approval_required', {
          sessionId, turnId, approvalId, callId, toolName, riskLevel, commandOrPath,
          title: kind === 'mcp' ? '允许调用外部 MCP 工具？' : riskLevel === 'L2' ? '允许修改工作空间文件？' : '允许执行终端命令？',
          detail: kind === 'mcp' ? '该调用由外部 MCP 服务执行。'
            : riskLevel === 'L2' ? '修改前会保留可撤销的文件快照。' : '高风险命令每次执行均需审批。',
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
    if (entry.request.riskLevel === 'L3' && decision === 'allow_session') {
      throw new ApiError(40001, 'L3 操作只允许本次放行或拒绝');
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
