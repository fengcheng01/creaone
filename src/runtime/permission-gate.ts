import { randomUUID } from 'node:crypto';
import { within } from '../platform/paths.ts';
import type {
  ApprovalApplicant, ApprovalResolutionReason, Decision, PendingApprovalRecord, PermissionMode, Publish,
  ResolveApprovalResult, Risk,
} from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { Store } from '../storage/db.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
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

export function persistentPermissionGate(
  store: Store,
  publish: Publish,
  onPendingChanged?: PendingObserver,
  writer?: DatabaseWriter,
) {
  return new PermissionGate((type, data) => {
    let eventId: string | undefined;
    if ((type === 'approval_required' || type === 'approval_resolved') && 'sessionId' in data) {
      if (writer) eventId = writer.enqueueAppend(data.sessionId, 'system', type, data).eventId;
      else eventId = store.append(data.sessionId, 'system', type, data);
    }
    publish(type, data, undefined, eventId);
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
  kind?: 'mcp';
  mcpServerId?: string;
  permissionMode?: PermissionMode;
  outsideWorkspace?: boolean;
  guardrail?: 'none' | 'force_confirm';
  guardrailReason?: string;
  allowSession?: boolean;
  grantDirectory?: string;
  sessionGrantLabel?: string;
  /** 仅由可信的 Worker 执行入口填写，不接受外部适配器直接声明。 */
  applicant?: ApprovalApplicant;
  writePaths?: string[];
  cwd?: string;
  blockedPath?: string;
  attachmentName?: string;
  /** 明确要求人工审批（如只读 Worker 越界读取、预算确认），不受完整访问模式自动放行影响。 */
  requireApproval?: boolean;
  /** 调用方提供的审批文案（如电脑操作的窗口授权）；只放固定说明，不含窗口内容。 */
  approvalTitle?: string;
  approvalDetail?: string;
}

type WaitOptions = {
  timeoutMs?: number;
  rejectOnTimeout?: boolean;
};

/** 计时独立于审批策略，只在实际挂起时开始，由该等待者的唯一结算入口停止。 */
type PendingTimer = () => () => void;

type PendingWaiter = {
  requestedAt: string;
  request: Request;
  complete: (decision: Decision, completion?: ApprovalCompletion) => void;
};

type PendingEntry = {
  id: string;
  groupKey?: string;
  request: Request;
  record: PendingApprovalRecord;
  waiters: Map<symbol, PendingWaiter>;
};

function grantScopeOf(request: Request) {
  if (request.kind === 'mcp') return request.mcpServerId ? `mcp:${request.mcpServerId}` : 'mcp';
  if (request.toolName === 'browser_open') return 'browser_open';
  if (request.toolName.startsWith('browser_')) return 'browser_act';
  // 桌面授权始终只允许本次放行，不进入任何会话级放行范围。
  if (request.toolName.startsWith('desktop_')) return 'desktop';
  if (request.toolName === 'run_shell' && request.outsideWorkspace) return 'shell_outside';
  if (request.toolName === 'run_shell') return 'shell_dev';
  if (request.toolName === 'delete_file') return 'workspace_delete';
  if (request.toolName.startsWith('office_')) return 'office_export';
  if (request.toolName === 'write_file' || request.toolName === 'edit_file' ||
      request.toolName === 'apply_patch' || request.toolName === 'create_file') return 'workspace_write';
  return `tool:${request.toolName}`;
}

function trustedApplicant(request: Request) {
  const applicant = request.applicant;
  if (!request.taskId || !applicant || applicant.taskId !== request.taskId ||
      !applicant.role.trim() || !applicant.cwd.trim()) return undefined;
  return { taskId: applicant.taskId, role: applicant.role.trim(), cwd: applicant.cwd };
}

/**
 * 并行 Worker 只能合并完全相同的操作。目录、命令、写入范围、风险、护栏或授权作用域
 * 有任何差异就保留独立卡片，避免一个“允许本次”意外跨动作、跨目录或提高权限。
 */
function approvalGroupKey(request: Request) {
  if (!trustedApplicant(request)) return undefined;
  return JSON.stringify([
    request.sessionId, request.workspaceId, request.toolName, request.riskLevel, request.commandOrPath,
    request.kind ?? '', request.mcpServerId ?? '', request.permissionMode ?? '',
    request.outsideWorkspace ?? false, request.guardrail ?? '', request.guardrailReason ?? '',
    request.allowSession ?? false, request.grantDirectory ?? '', request.sessionGrantLabel ?? '',
    request.writePaths ?? [], request.cwd ?? '', request.blockedPath ?? '', request.applicant?.cwd ?? '',
  ]);
}

function approvalCopy(request: Request, allowSession: boolean) {
  if (request.approvalTitle && request.approvalDetail) {
    return { title: request.approvalTitle, detail: request.approvalDetail };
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
      title: 'CreaOne 工作浏览器：允许打开网页？',
      detail: '将在隔离的内置工作浏览器中访问该地址，不会操作真实桌面或修改本地文件。',
    };
  }
  if (request.toolName === 'browser_scroll_to') {
    return {
      title: 'CreaOne 工作浏览器：允许滚动页面？',
      detail: '将在内置工作浏览器内滚动到指定正文位置，不会操作真实桌面或修改本地文件。',
    };
  }
  if (request.toolName === 'browser_screenshot') {
    return {
      title: 'CreaOne 工作浏览器：允许截取当前页面完整画面？',
      detail: '仅截取当前隔离的工作浏览器页面内容，不会采集你的真实桌面或其他无关窗口。',
    };
  }
  if (request.toolName === 'browser_act') {
    return {
      title: 'CreaOne 工作浏览器：允许操作页面？',
      detail: '将在隔离的内置工作浏览器页面执行交互动作，不会操作真实桌面或修改本地文件。',
    };
  }
  const operation = request.toolName.toLowerCase();
  if (!request.writePaths?.length && ['read', 'read_file', 'read_text_file', 'notebookread'].includes(operation)) {
    const target = request.attachmentName ? `附件「${request.attachmentName}」的临时副本` : '下方文件';
    return {
      title: '允许读取文件？',
      detail: `${request.outsideWorkspace ? '目标位于工作区外，需单独确认。' : ''}` +
        `${allowSession ? '选择“允许本次”仅授权' : '本次仅授权'}读取${target}，不授权修改文件。`,
    };
  }
  if (!request.writePaths?.length && ['ls', 'glob', 'grep', 'find', 'list_dir', 'search_text'].includes(operation)) {
    return { title: '允许查找文件或内容？', detail: '本次允许在下方路径查找文件或内容，不授权修改文件。' };
  }
  if (request.writePaths?.length || ['write', 'write_file', 'edit', 'edit_file', 'multiedit', 'notebookedit',
    'apply_patch', 'delete_file', 'move_file', 'create_file', 'replace_in_file'].includes(operation)) {
    return { title: '允许修改文件？', detail: '修改前会保留可撤销的文件快照。' };
  }
  return { title: '允许调用工具？', detail: '请核对工具名称和下方操作目标后再决定是否授权。' };
}

export class PermissionGate {
  private readonly publish: Publish;
  private readonly timeoutMs: number;
  private readonly onPendingChanged?: PendingObserver;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly grants = new Map<string, Map<string, string>>();
  private readonly fsReadGrants = new Map<string, Set<string>>();

  constructor(publish: Publish, timeoutMs = interactiveApprovalTimeoutMs(), onPendingChanged?: PendingObserver) {
    this.publish = publish;
    this.timeoutMs = timeoutMs;
    this.onPendingChanged = onPendingChanged;
  }

  async wait(request: Request, signal: AbortSignal, options: WaitOptions = {}, onPending?: PendingTimer): Promise<boolean> {
    return (await this.waitDecision(request, signal, options, onPending)) !== 'reject';
  }

  waitDecision(request: Request, signal: AbortSignal,
    { timeoutMs = this.timeoutMs, rejectOnTimeout = false }: WaitOptions = {}, onPending?: PendingTimer): Promise<Decision> {
    signal.throwIfAborted();
    const { sessionId, workspaceId, grantDirectory, permissionMode = 'standard', outsideWorkspace = false } = request;
    const scope = grantScopeOf(request);
    const isDesktop = scope === 'desktop';
    const isGuardrailForced = request.guardrail === 'force_confirm';
    // MCP 与其它工具一致：完整访问下直接执行非红线操作；标准与工作区模式仍按风险等级审批。
    // 桌面作用域始终不受完整访问模式自动放行；是否允许「当前会话」由调用方显式指定（仅 L2 常规绑定）。
    const mustApprove = request.requireApproval === true || isDesktop;
    // 调用方已先执行不可绕过的硬拒绝与角色限制；完整访问下不再把普通非红线操作变成审批。
    if (permissionMode === 'full' && !mustApprove) return Promise.resolve('allow_once');
    const forced = isGuardrailForced || request.allowSession === false;
    const hasGrant = !isDesktop && this.grants.get(sessionId)?.get(scope) === workspaceId;
    let riskLevel = request.riskLevel === 'L1' ? 'L3' as const : request.riskLevel;
    let allowSession = !forced && riskLevel === 'L2' && (!isDesktop || request.allowSession === true);
    let sessionGrantLabel = request.sessionGrantLabel;
    if (!isGuardrailForced && grantDirectory) {
      if (!forced && [...this.fsReadGrants.get(sessionId) ?? []].some(dir => within(dir, grantDirectory))) {
        return Promise.resolve('allow_once');
      }
      riskLevel = 'L2';
      allowSession = !forced;
      sessionGrantLabel = '本会话放行该目录';
    } else if (!isGuardrailForced && outsideWorkspace) {
      if (scope === 'shell_outside' && request.riskLevel !== 'L3') {
        if (!forced && hasGrant) return Promise.resolve('allow_once');
        riskLevel = 'L2';
        allowSession = !forced;
        sessionGrantLabel = '本会话放行终端';
      } else {
        allowSession = false;
      }
    } else if (!forced && !isDesktop) {
      if (permissionMode === 'workspace' && !outsideWorkspace && request.riskLevel !== 'L3') return Promise.resolve('allow_once');
      if (permissionMode === 'standard' && (request.riskLevel === 'L1' ||
          (request.riskLevel === 'L2' && hasGrant))) return Promise.resolve('allow_once');
    }
    if (!sessionGrantLabel && allowSession) {
      if (scope === 'browser_open') sessionGrantLabel = '本会话放行打开网页';
      else if (scope === 'browser_act') sessionGrantLabel = '本会话放行浏览器操作';
      else if (scope === 'shell_dev') sessionGrantLabel = '本会话放行开发命令';
      else if (scope === 'workspace_write') sessionGrantLabel = '本会话放行文件修改';
      else if (scope === 'workspace_delete') sessionGrantLabel = '本会话放行删除文件';
      else if (scope === 'office_export') sessionGrantLabel = '本会话放行文档导出';
      else if (request.kind === 'mcp') sessionGrantLabel = '本会话放行该 MCP';
    }
    const pendingRequest: Request = {
      ...request, riskLevel, allowSession, grantDirectory: request.grantDirectory,
      ...(sessionGrantLabel ? { sessionGrantLabel } : {}),
      ...(trustedApplicant(request) ? { applicant: trustedApplicant(request) } : { applicant: undefined }),
    };
    const groupKey = approvalGroupKey(pendingRequest);
    const joinable = groupKey
      ? [...this.pending.values()].find(entry => entry.groupKey === groupKey &&
        ![...entry.waiters.values()].some(waiter => waiter.request.taskId === pendingRequest.taskId))
      : undefined;
    const approvalId = joinable?.id ?? randomUUID();

    return new Promise((resolve, reject) => {
      const endWait = onPending?.();
      const waiterId = Symbol('approval-waiter');
      let settled = false;
      const complete = (decision: Decision, { error }: ApprovalCompletion = {}) => {
        if (settled) return;
        settled = true;
        endWait?.();
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (error !== undefined) reject(error);
        else resolve(decision);
      };
      const abort = () => this.leaveWaiter(approvalId, waiterId, 'reject', { reason: 'cancelled', error: signal.reason });
      const timer = timeoutMs > 0 ? setTimeout(() => this.leaveWaiter(approvalId, waiterId, 'reject', {
        reason: 'timeout', error: rejectOnTimeout ? new ApprovalTimeoutError() : undefined,
      }), timeoutMs) : undefined;
      signal.addEventListener('abort', abort, { once: true });
      const waiter: PendingWaiter = { requestedAt: new Date().toISOString(), request: { ...pendingRequest }, complete };
      if (joinable) {
        const previousRecord = joinable.record;
        joinable.waiters.set(waiterId, waiter);
        joinable.record = this.approvalRecord(joinable);
        try {
          this.publish('approval_required', joinable.record);
          this.notifyPendingChanged();
        } catch (error) {
          joinable.waiters.delete(waiterId);
          joinable.record = previousRecord;
          complete('reject', { error });
        }
        return;
      }
      const entryBase = {
        id: approvalId, groupKey, request: { ...pendingRequest }, waiters: new Map([[waiterId, waiter]]),
      };
      const entry: PendingEntry = { ...entryBase, record: this.approvalRecord(entryBase) };
      this.pending.set(approvalId, entry);
      try {
        this.publish('approval_required', entry.record);
        this.notifyPendingChanged();
      } catch (error) {
        this.pending.delete(approvalId);
        complete('reject', { error });
      }
    });
  }

  private approvalRecord(entry: Pick<PendingEntry, 'id' | 'request' | 'waiters'>): PendingApprovalRecord {
    const { request } = entry;
    const { title, detail } = approvalCopy(request, Boolean(request.allowSession));
    const applicants = [...entry.waiters.values()].flatMap(({ request: waiterRequest, requestedAt }) => {
      const applicant = trustedApplicant(waiterRequest);
      return applicant ? [{ ...applicant, requestedAt }] : [];
    });
    return {
      sessionId: request.sessionId, turnId: request.turnId, approvalId: entry.id,
      callId: request.taskId ? workerToolCallId(request.taskId, request.callId) : request.callId,
      toolName: request.toolName, riskLevel: request.riskLevel === 'L1' ? 'L3' : request.riskLevel,
      commandOrPath: request.commandOrPath, guardrailReason: request.guardrailReason,
      allowSession: Boolean(request.allowSession),
      title, detail, sessionGrantLabel: request.allowSession ? request.sessionGrantLabel : undefined,
      ...(applicants.length ? { applicants } : {}),
    };
  }

  private completeEntry(approvalId: string, decision: Decision, { reason, error, recordGrant = true }: ApprovalCompletion = {}) {
    const entry = this.pending.get(approvalId);
    if (!entry) return;
    this.pending.delete(approvalId);
    this.notifyPendingChanged();
    const waiters = [...entry.waiters.values()];
    try {
      this.publish('approval_resolved', {
        sessionId: entry.request.sessionId, turnId: entry.request.turnId, approvalId, decision,
        ...(reason && { reason }),
      });
    } catch (publishError) {
      for (const waiter of waiters) waiter.complete(decision, { error: publishError });
      return;
    }
    if (decision === 'allow_session' && entry.request.allowSession && recordGrant) this.grant(entry.request);
    for (const waiter of waiters) waiter.complete(decision, { error });
  }

  /** 单个等待者超时或取消只退出自己；同组最后一个退出后才闭合整张审批卡。 */
  private leaveWaiter(approvalId: string, waiterId: symbol, decision: Decision, completion: ApprovalCompletion) {
    const entry = this.pending.get(approvalId);
    const waiter = entry?.waiters.get(waiterId);
    if (!entry || !waiter) return;
    if (entry.waiters.size === 1) {
      this.completeEntry(approvalId, decision, completion);
      return;
    }
    entry.waiters.delete(waiterId);
    entry.request = { ...([...entry.waiters.values()][0].request) };
    entry.record = this.approvalRecord(entry);
    try {
      // 复用同一审批标识表示申请者发生变化，界面与历史投影会更新原卡而不是新增一张。
      this.publish('approval_required', entry.record);
      this.notifyPendingChanged();
    } catch {
      // 超时/取消必须结束当前等待者，不能因为一次更新通知失败让它继续悬挂。
    }
    waiter.complete(decision, { error: completion.error });
  }

  private notifyPendingChanged() {
    const seen = new Set<string>();
    const pending: IslandPendingApproval[] = [];
    for (const entry of this.pending.values()) {
      for (const { request } of entry.waiters.values()) {
        const taskId = trustedApplicant(request)?.taskId ?? request.taskId;
        const key = taskId ?? 'turn:' + request.turnId;
        if (seen.has(key)) continue;
        seen.add(key);
        pending.push({ turnId: request.turnId, ...(taskId ? { taskId } : {}) });
      }
    }
    this.onPendingChanged?.(pending);
  }

  private grant(request: Request) {
    const { sessionId, workspaceId, grantDirectory } = request;
    const scope = grantScopeOf(request);
    // 桌面目标授权由 DesktopControlManager 按窗口/范围/驱动代次隔离维护，绝不进入全局放行桶。
    if (scope === 'desktop') return;
    if (grantDirectory) {
      const directories = this.fsReadGrants.get(sessionId) ?? new Set<string>();
      directories.add(grantDirectory);
      this.fsReadGrants.set(sessionId, directories);
    } else {
      const scopes = this.grants.get(sessionId) ?? new Map<string, string>();
      scopes.set(scope, workspaceId);
      this.grants.set(sessionId, scopes);
    }
    // 同目录树或同作用域内的并行审批共享此次授权；严禁自动放行强制二次确认项。
    for (const entry of [...this.pending.values()]) {
      const { request: other, record } = entry;
      if (other.sessionId !== sessionId || other.workspaceId !== workspaceId || !record.allowSession) continue;
      if (other.requireApproval || other.guardrail === 'force_confirm') continue;
      const matches = grantDirectory
        ? other.grantDirectory && within(grantDirectory, other.grantDirectory)
        : !other.grantDirectory && grantScopeOf(other) === scope;
      if (matches) this.completeEntry(entry.id, 'allow_session', { recordGrant: false });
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
      this.completeEntry(id, decision, {
        reason: 'user_rejected', error: note ? new ApiError(40301, '用户拒绝了该操作：' + note) : undefined,
      });
      return { approvalId: id, decision, reason: 'user_rejected' };
    }
    this.completeEntry(id, decision);
    return { approvalId: id, decision };
  }

  /** 会话切到完整访问后，等待中的非红线操作立即按新权限放行（保留必审、桌面授权与预算确认）。 */
  allowPendingForFullAccess(sessionId: string) {
    for (const entry of [...this.pending.values()]) {
      const mustApprove = entry.request.requireApproval === true || grantScopeOf(entry.request) === 'desktop';
      if (entry.request.sessionId === sessionId && !mustApprove) this.completeEntry(entry.id, 'allow_once');
    }
  }

  hasPending(sessionId: string) {
    return [...this.pending.values()].some(({ record }) => record.sessionId === sessionId);
  }

  /** 仅检查指定主轮自身是否有未处理审批，避免后台 Worker 的挂起审批打断主对话。 */
  hasPendingTurn(sessionId: string, turnId: string) {
    return [...this.pending.values()].some(entry =>
      entry.record.sessionId === sessionId &&
      [...entry.waiters.values()].some(({ request }) =>
        request.turnId === turnId && !request.taskId && !trustedApplicant(request)));
  }

  /** 供编排器判断后台任务是否正在等待人工审批。 */
  hasPendingTask(taskId: string) {
    return [...this.pending.values()].some(entry =>
      [...entry.waiters.values()].some(({ request }) =>
        (trustedApplicant(request)?.taskId ?? request.taskId) === taskId));
  }

  listPending(sessionId?: string): PendingApprovalRecord[] {
    return [...this.pending.values()].flatMap(({ record }) => !sessionId || record.sessionId === sessionId ? [{ ...record }] : []);
  }

  forget(sessionId: string) {
    for (const [approvalId, entry] of [...this.pending]) {
      if (entry.record.sessionId === sessionId) {
        this.completeEntry(approvalId, 'reject', { reason: 'cancelled', recordGrant: false });
      }
    }
    this.grants.delete(sessionId);
    this.fsReadGrants.delete(sessionId);
  }
}
