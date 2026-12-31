import { hostHomeDirectory } from '../platform/paths.ts';
import type { McpManager } from '../tools/mcp-manager.ts';
import { assessRemoteMcp } from './mcp-risk.ts';
import { FastshRuntime } from './fastsh.ts';
import { fastshBatchOutcome, fastshReportedDurationMs } from '../tools/fastsh-protocol.ts';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { classifyHostTarget } from '../platform/loopback.ts';
import type { ArtifactPreviewPayload, Publish, Snapshot, ToolMcpMeta } from '../shared/contract.ts';
import { ApiError } from '../shared/errors.ts';
import type { DatabaseWriter } from '../storage/database-writer.ts';
import type { Store } from '../storage/db.ts';
import type { Snapshots } from '../storage/snapshots.ts';
import { browserToolSpecs } from '../tools/browser-tools.ts';
import { operationFingerprint } from './autonomous-collaboration.ts';
import { resolveToolGroups } from './tool-groups.ts';
import { createLoadSkillToolSpec, LOAD_SKILL_TOOL_NAME, type SkillOutputBudget } from './skill-tools.ts';
import type { LoadedSkillNotice, Skill } from '../shared/contract.ts';
import type { BrowserToolSpec } from '../tools/browser-tools.ts';
import {
  editPptx, exportPptx, exportSpreadsheet, exportWord, formatDocx, inspectDocx, inspectPptx, inspectSpreadsheet,
  officeInputs, readDocument, readSpreadsheet, updateSpreadsheet, verifyDocx,
} from '../tools/office-tools.ts';
import type { BrowserManager } from './browser-manager.ts';
import type { DesktopControlManager, DesktopScope } from '../integrations/computer-use/manager.ts';
import { isDesktopError } from '../integrations/computer-use/errors.ts';
import { buildDesktopExecutionTrace, compactDesktopResult, desktopToolSpecs } from '../tools/desktop-tools.ts';
import type { DesktopToolSpec } from '../tools/desktop-tools.ts';
import type { ComputerUseToolName } from '../../common/computer-use.ts';
import { checkWorkBrowserToolAllowed } from './browser-route.ts';
import type { OrchestratorContext } from './orchestrator.ts';
import {
  assistantToolSpecs,
  type AssistantToolController,
  type AssistantToolContext,
} from './assistant-tools.ts';

import type { OperationDenials } from './worker-approval.ts';
import type { PermissionGate } from './permission-gate.ts';
export interface HostSkillContext {
  skillBudget?: SkillOutputBudget;
  preparedSkills?: readonly LoadedSkillNotice[];
  skillScene?: string;
}

type HostToolContext = HostSkillContext & Pick<OrchestratorContext, 'sessionId' | 'turnId' | 'masterHarness' | 'depth' | 'toolGroups' | 'permissionCap' | 'botId' | 'browserRoute'> & {
  signal: AbortSignal;
};

export type SessionHostToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export type SessionHostTool = {
  name: string;
  description: string;
  schema: z.ZodType;
  run(input: unknown): Promise<unknown>;
  /** 结果进入 MCP 通道前的内容投影；缺省为一段 JSON 文本（如按授权把截图句柄投影为标准图片内容）。 */
  content?(result: unknown): Promise<SessionHostToolContent[]>;
};

type Risk = 'L1' | 'L2' | 'L3';

function hostTool<I extends object>(
  name: string,
  description: string,
  schema: z.ZodType<I>,
  run: (input: I) => Promise<unknown>,
): SessionHostTool {
  return { name, description, schema, run: input => run(schema.parse(input)) };
}

const projectionDeniedNotice = '截图未投影：未获得向外部 Agent 发送图像的授权，或句柄已失效、目标已变化';

/** 审计记录里对动作回执的一句话概括；不含窗口内容、输入正文、选项内容或坐标。 */
function desktopReceiptStatus(name: string, result: unknown): { ok: boolean; status: string } {
  if (name !== 'desktop_act') return { ok: true, status: '执行成功' };
  const receipts = (result as { receipts?: Array<{ state?: string }> } | null)?.receipts ?? [];
  if (!receipts.length) return { ok: true, status: '执行成功' };
  if (receipts.some(receipt => receipt.state === 'unknown')) return { ok: false, status: '结果待确认' };
  const sent = receipts.filter(receipt => receipt.state === 'dispatched' || receipt.state === 'verified').length;
  const allVerified = receipts.length > 0 && receipts.every(receipt => receipt.state === 'verified');
  return {
    ok: sent > 0,
    status: sent === 0 ? '未发出'
      : sent < receipts.length ? `本批 ${receipts.length} 步中 ${sent} 步已发出`
        : allVerified ? '执行成功' : '已发出，界面效果待核对',
  };
}

/** 将宿主工具执行异常映射为清晰的状态文案，区分用户停止、拒绝与执行失败。 */
function hostToolErrorStatus(error: unknown, signal?: AbortSignal): string {
  if (signal?.aborted) return '用户已停止';
  const desktopCode = error && typeof error === 'object' ? (error as { desktopCode?: unknown }).desktopCode : undefined;
  if (desktopCode === 'cancelled') return '用户已停止';
  if (desktopCode === 'approval_denied') return '已拒绝';
  const message = error instanceof Error ? error.message : '';
  if (/已停止|已中止|已取消/u.test(message)) return '用户已停止';
  if (/拒绝/u.test(message)) return '已拒绝';
  return '执行失败';
}

/**
 * 把 CreaOne 会话拥有的办公导出与工作浏览器能力挂到当前外部 Master 的 MCP 通道。
 * 工具仍使用原会话的 turn、插件开关、文件快照和审批入口，外部引擎不能绕过现有边界。
 */
export class SessionHostTools {
  private readonly store: Store;
  private readonly writer?: DatabaseWriter;
  private readonly snapshots: Snapshots;
  private readonly browser: BrowserManager;
  private readonly mcp?: McpManager;
  private readonly fastsh?: FastshRuntime;
  private readonly desktop?: DesktopControlManager;
  private readonly gate: PermissionGate;
  private readonly publish: Publish;
  private readonly assistantTools?: AssistantToolController;
  /** 外部 Agent 轮次的桌面遥测事件回传钩子（由 SessionRouter/ExternalMeter 订阅，保持与内置一致的统计口径）。 */
  private readonly onDesktopTelemetry?: (event: {
    sessionId: string;
    turnId: string;
    actions?: number;
    screenshots?: number;
    approvals?: number;
    handoffMs?: number;
  }) => void;
  /** 外部 Agent 轮次按需加载技能成功时的回传钩子。 */
  private readonly onSkillLoaded?: (sessionId: string, turnId: string, notice: LoadedSkillNotice) => void;
  /** 按 sessionId:turnId 记录外部 Agent 同一执行上下文已加载的技能指纹与对象（用于去重）。 */
  private readonly loadedSkillContext = new Map<string, { fingerprints: Map<string, string>; skills: Skill[] }>();
  /** 同轮次被拒操作登记处；与主 Agent、Worker 的审批共用同一份拒绝事实。 */
  private readonly denials?: OperationDenials;
  /** 记录 Host Bridge 转发的共享 MCP 真实元数据（精确名、扁平化名、12 位哈希三索引）。 */
  private readonly bridgeMcpMeta = new Map<string, ToolMcpMeta>();
  private readonly bridgeMcpFlatMeta = new Map<string, ToolMcpMeta>();
  private readonly bridgeMcpHashMeta = new Map<string, ToolMcpMeta | null>();
  /** 记录经 Host Bridge 暴露的 CreaOne 内置宿主工具来源（desktop_* / browser_*），不污染外部同名工具。 */
  private readonly hostToolMeta = new Map<string, ToolMcpMeta>();

  constructor(options: {
    store: Store;
    writer?: DatabaseWriter;
    snapshots: Snapshots;
    browser: BrowserManager;
    mcp?: McpManager;
    gate: PermissionGate;
    publish: Publish;
    denials?: OperationDenials;
    platform?: NodeJS.Platform;
    desktop?: DesktopControlManager;
    assistantTools?: AssistantToolController;
    onDesktopTelemetry?: SessionHostTools['onDesktopTelemetry'];
    onSkillLoaded?: SessionHostTools['onSkillLoaded'];
  }) {
    this.store = options.store;
    this.writer = options.writer;
    this.snapshots = options.snapshots;
    this.browser = options.browser;
    this.mcp = options.mcp;
    this.fastsh = options.mcp
      ? new FastshRuntime({ mcp: options.mcp, store: options.store, ...(options.platform ? { platform: options.platform } : {}) })
      : undefined;
    this.gate = options.gate;
    this.publish = options.publish;
    this.denials = options.denials;
    this.desktop = options.desktop;
    this.assistantTools = options.assistantTools;
    this.onDesktopTelemetry = options.onDesktopTelemetry;
    this.onSkillLoaded = options.onSkillLoaded;
  }

  /**
   * 宿主工具的审批等待，指纹口径与主 Agent、内置 Worker、外部 Worker 的审批一致：
   * 同一轮次内用户已明确拒绝的等价操作直接拒绝，不再弹审批；人工拒绝登记指纹，供同轮次其他入口核对。
   */
  private async waitForApproval(context: HostToolContext, fingerprint: string,
    request: Parameters<PermissionGate['wait']>[0]) {
    if (this.denials?.wasDeniedInTurn(context.sessionId, context.turnId, fingerprint)) {
      throw new ApiError(40301, '用户已在同轮拒绝过该操作，本轮不再重复申请');
    }
    const approval = this.gate.wait(request, context.signal, { rejectOnTimeout: true });
    const queued = this.gate.hasPendingTurn(context.sessionId, context.turnId);
    const approved = await approval;
    if (queued && !approved) {
      this.denials?.noteDeniedOperation(context.sessionId, context.turnId, fingerprint);
      if (request.toolName.startsWith('browser_')) {
        this.denials?.noteDeniedOperation(context.sessionId, context.turnId, operationFingerprint('browser_denied', 'web'));
      }
    }
    if (!approved) throw new ApiError(40301, '用户拒绝了该操作');
    context.signal.throwIfAborted();
  }

  private appendToolEvent(sessionId: string, type: string, payload: object, turnId?: string): string {
    if (this.writer) return this.writer.enqueueAppend(sessionId, 'tool', type, payload, undefined, undefined, turnId).eventId;
    return this.store.append(sessionId, 'tool', type, payload);
  }

  private readyPlugins() {
    return new Set(this.store.extensions().plugins
      .filter(plugin => plugin.enabled && plugin.status === 'ready')
      .map(plugin => plugin.id));
  }

  private async authorize(
    context: HostToolContext,
    toolName: string,
    riskLevel: Risk,
    commandOrPath: string,
    extra?: {
      allowSession?: boolean;
      guardrail?: 'force_confirm';
      requireApproval?: boolean;
      approvalTitle?: string;
      approvalDetail?: string;
    },
  ) {
    const session = this.store.session(context.sessionId);
    const permissionMode = toolName.startsWith('browser_') && session.permissionMode !== 'full'
      ? 'standard' : session.permissionMode;
    await this.waitForApproval(context, operationFingerprint(toolName, commandOrPath), {
      sessionId: session.id, turnId: context.turnId, workspaceId: session.workspaceId,
      callId: randomUUID(), toolName, riskLevel, commandOrPath, permissionMode,
      ...(extra?.allowSession !== undefined ? { allowSession: extra.allowSession } : {}),
      ...(extra?.guardrail ? { guardrail: extra.guardrail } : {}),
      ...(extra?.requireApproval !== undefined ? { requireApproval: extra.requireApproval } : {}),
      ...(extra?.approvalTitle ? { approvalTitle: extra.approvalTitle } : {}),
      ...(extra?.approvalDetail ? { approvalDetail: extra.approvalDetail } : {}),
    });
  }

  private recordSnapshot(context: HostToolContext, snapshot: Snapshot) {
    const event = {
      sessionId: context.sessionId, turnId: context.turnId, source: 'export' as const,
      snapshot: {
        id: snapshot.id, filePath: snapshot.filePath, isNew: snapshot.isNew,
        additions: snapshot.additions, deletions: snapshot.deletions, diffText: snapshot.diffText,
      },
    };
    const eventId = this.appendToolEvent(context.sessionId, 'snapshot_created', event, context.turnId);
    this.publish('snapshot_created', event, undefined, eventId);
  }

  private preview(event: ArtifactPreviewPayload) {
    const eventId = this.appendToolEvent(event.sessionId, 'artifact_preview', event, event.turnId);
    this.publish('artifact_preview', { ...event, eventId }, undefined, eventId);
    return { title: event.payload.title, kind: event.kind };
  }

  private recordFastsh(context: HostToolContext, toolName: string, commandCount: number,
    started: number, ok: boolean, output: unknown) {
    const durationMs = fastshReportedDurationMs(output) ?? Date.now() - started;
    const outcome = toolName === 'run_batch' ? fastshBatchOutcome(output) : undefined;
    const partial = outcome && (outcome.failedCount || outcome.skippedCount)
      ? ` · ${[
        outcome.failedCount ? `${outcome.failedCount} 项失败` : '',
        outcome.skippedCount ? `${outcome.skippedCount} 项跳过` : '',
      ].filter(Boolean).join('，')}`
      : '';
    const event = {
      sessionId: context.sessionId, turnId: context.turnId,
      callId: 'creaone-fastsh:' + randomUUID(), toolName: 'creaone_fastsh_trace',
      ok, summary: `fastsh ${toolName} · ${commandCount || 0} 条命令${partial}`,
      output: null, durationMs: Date.now() - started,
      execution: {
        backend: 'fastsh' as const, durationMs,
        ...(commandCount ? { commandCount } : {}),
        ...(outcome ? { failedCount: outcome.failedCount, skippedCount: outcome.skippedCount } : {}),
      },
    };
    try {
      const eventId = this.appendToolEvent(context.sessionId, 'tool_result', event, context.turnId);
      this.publish('tool_result', event, undefined, eventId);
    } catch { /* 审计记录失败不得改变宿主工具已经得到的执行结果。 */ }
  }

  private browserTool<I extends object>(
    name: string,
    spec: BrowserToolSpec<I>,
    context: HostToolContext,
    root: string | null,
    plugins: Set<string>,
  ): SessionHostTool {
    return hostTool(name, spec.description, spec.schema, async input => {
      const routeBlock = checkWorkBrowserToolAllowed(context.browserRoute);
      if (routeBlock) throw new ApiError(40301, routeBlock);
      const assessment = spec.assess(input);
      if (name === 'browser_open') {
        const value = (input as { url: string }).url;
        const targetClass = classifyHostTarget(new URL(value).hostname);
        if (targetClass === 'metadata') {
          throw new ApiError(40301, '禁止通过工作浏览器访问云元数据地址');
        }
        if (!root && !plugins.has('coding-essentials') && targetClass !== 'public') {
          throw new ApiError(40301, '个人空间未启用「编码基础」插件，禁止通过浏览器探测本机或内网地址');
        }
      }
      const started = Date.now();
      const record = (ok: boolean, status = '') => {
        const event = {
          sessionId: context.sessionId, turnId: context.turnId,
          callId: 'creaone-work-browser:' + randomUUID(), toolName: 'creaone_work_browser_trace',
          mcp: {
            source: 'work_browser' as const, serverId: 'creaone-work-browser',
            serverName: 'CreaOne 工作浏览器', toolName: name,
          },
          ok, summary: status ? name + ' · ' + status : name, output: null, durationMs: Date.now() - started,
        };
        // 来源由实际收到调用的宿主记录，不按外部引擎上报的同名工具猜测。
        // 不复制页面正文、输入、截图或错误原文；记录失败不得改变已经派发的浏览器动作。
        try {
          const eventId = this.appendToolEvent(context.sessionId, 'tool_result', event, context.turnId);
          this.publish('tool_result', event, undefined, eventId);
        } catch { /* 工具回执以宿主动作的原结果为准。 */ }
      };
      try {
        await this.authorize(context, name, assessment.riskLevel, assessment.commandOrPath, assessment);
        const result = await spec.run(input);
        const receipt = name === 'browser_act'
          ? (result as { receipt?: { state?: string } } | null)?.receipt?.state : undefined;
        const status = receipt === 'unknown' ? '结果待确认' : receipt === 'not_dispatched' ? '未发出'
          : receipt === 'dispatched' ? '已发出，页面效果待核对' : '执行成功';
        record(receipt !== 'not_dispatched' && receipt !== 'unknown', status);
        return result;
      } catch (error) {
        record(false, hostToolErrorStatus(error, context.signal));
        throw error;
      }
    });
  }

  /**
   * 电脑操作工具与内置 Agent 共用同一份定义和 DesktopControlManager：授权、租约、审批与回执都由 Manager 完成，
   * 这里只补外部 Master 通道的同轮拒绝核对、轮次有效性核对与不含窗口内容的审计记录。
   */
  private desktopTool<I extends object>(
    name: ComputerUseToolName,
    spec: DesktopToolSpec<I>,
    context: HostToolContext & { stillActive?: () => boolean },
  ): SessionHostTool {
    const desktop = this.desktop!;
    const notify = (patch: { actions?: number; screenshots?: number; approvals?: number; handoffMs?: number }) => {
      this.onDesktopTelemetry?.({ sessionId: context.sessionId, turnId: context.turnId, ...patch });
    };
    const timing: DesktopScope['timing'] = {
      onPending: () => {
        notify({ approvals: 1 });
        return () => {};
      },
      onValidation: () => () => {},
      onHandoff: () => {
        const startedAt = performance.now();
        return () => notify({ handoffMs: Math.round(performance.now() - startedAt) });
      },
      onAction: () => notify({ actions: 1 }),
      onScreenshot: () => notify({ screenshots: 1 }),
    };
    const scope: DesktopScope = {
      sessionId: context.sessionId, turnId: context.turnId, signal: context.signal,
      applicant: 'user_turn', channel: 'external',
      browserRoute: context.browserRoute,
      active: () => context.stillActive?.() ?? !context.signal.aborted,
      timing,
    };
    const tool = hostTool(name, spec.description, spec.schema, async input => {
      const started = Date.now();
      const record = (ok: boolean, status: string, result?: unknown, error?: unknown) => {
        const computerUse = buildDesktopExecutionTrace(
          name, input, result, error, desktop.publicState(context.sessionId).binding?.mode,
        );
        const event = {
          sessionId: context.sessionId, turnId: context.turnId,
          callId: 'creaone-computer-use:' + randomUUID(), toolName: 'creaone_computer_use_trace',
          mcp: {
            source: 'computer_use' as const, serverId: 'creaone-computer-use',
            serverName: 'CreaOne 电脑操作', toolName: name,
          },
          execution: { backend: 'desktop' as const, computerUse },
          ok, summary: status ? name + ' · ' + status : name, output: null, durationMs: Date.now() - started,
        };
        // 来源由实际收到调用的宿主记录；不复制窗口内容、输入正文、选项内容、坐标或截图。
        try {
          const eventId = this.appendToolEvent(context.sessionId, 'tool_result', event, context.turnId);
          this.publish('tool_result', event, undefined, eventId);
        } catch { /* 审计记录失败不得改变宿主工具已经得到的执行结果。 */ }
      };
      try {
        if (!scope.active()) throw new ApiError(40301, '当前轮次授权已失效');
        if (context.depth !== 0 || context.permissionCap === 'read_only'
            || Boolean(context.botId)
            || Boolean(this.store.session(context.sessionId).assistantTopicKind)) {
          throw new ApiError(40301, '只读受限轮次或个人助手/受限角色轮次不能调用电脑操作');
        }
        const result = await spec.run(input, scope);
        const { ok, status } = desktopReceiptStatus(name, result);
        record(ok, status, result);
        return compactDesktopResult(name, result);
      } catch (error) {
        record(false, hostToolErrorStatus(error, context.signal), undefined, error);
        throw error;
      }
    });
    if (name !== 'desktop_screenshot') return tool;
    return {
      ...tool,
      // 只有用户单独授权「向外部 Agent 返回图像」时才把截图作为标准 MCP 图片内容发送；
      // 未授权、句柄失效或目标已变化时只返回结构化说明，不重新抓屏。
      content: async (result: unknown) => {
        const screenshotId = (result as { screenshotId?: string } | null)?.screenshotId;
        if (!screenshotId) return [{ type: 'text', text: JSON.stringify(result) }];
        try {
          const frame = desktop.projectFrame(scope, screenshotId, 'external');
          return [
            { type: 'text' as const, text: JSON.stringify(result) },
            { type: 'image' as const, data: frame.bytes.toString('base64'), mimeType: frame.mimeType },
          ];
        } catch (error) {
          if (!isDesktopError(error)) throw error;
          return [{ type: 'text', text: JSON.stringify({ ...(result as object | null), projection: 'none', notice: projectionDeniedNotice }) }];
        }
      },
    };
  }

  /** 令牌撤销即本轮桌面授权结束：冻结旧租约并取消待执行动作；helper 确认前保持停机屏障。 */
  releaseDesktopTurn(context: Pick<HostToolContext, 'sessionId' | 'turnId'>) {
    void this.desktop?.settleTurn(context.sessionId, context.turnId);
  }

  /** 按 Host Bridge 工具名（支持共享 MCP、电脑操作与工作浏览器宿主工具）反查真实元数据。 */
  resolveBridgeMcp(bridgeName: string): ToolMcpMeta | undefined {
    const exactHost = this.hostToolMeta.get(bridgeName);
    if (exactHost) return exactHost;
    const exact = this.bridgeMcpMeta.get(bridgeName);
    if (exact) return exact;
    const flatKey = bridgeName.toLowerCase().replace(/__+/gu, '_');
    const flat = this.bridgeMcpFlatMeta.get(flatKey);
    if (flat) return flat;
    const hash = /^mcp__?([a-f0-9]{12})__?/iu.exec(bridgeName)?.[1]?.toLowerCase();
    if (!hash) return undefined;
    return this.bridgeMcpHashMeta.get(hash) ?? undefined;
  }

  async sharedTools(context: HostToolContext & { stillActive: () => boolean }) {
    if (context.depth !== 0 || context.permissionCap === 'read_only' || !this.mcp) return [];
    const session = this.store.session(context.sessionId);
    const sessionRoot = this.store.workspace(session.workspaceId).rootPath;
    const root = sessionRoot ?? hostHomeDirectory();
    const remote = await this.mcp.tools(context.signal, {
      sessionId: session.id,
      turnId: context.turnId,
      ...(sessionRoot ? { workspaceRoot: sessionRoot } : {}),
    });
    return remote.map(tool => {
      const mcp: ToolMcpMeta = {
        source: 'bridge',
        serverId: tool.serverId,
        serverName: tool.serverName,
        toolName: tool.rawName,
      };
      this.bridgeMcpMeta.set(tool.bridgeName, mcp);
      this.bridgeMcpFlatMeta.set(tool.bridgeName.toLowerCase().replace(/__+/gu, '_'), mcp);
      const hash = /^mcp__?([a-f0-9]{12})__?/iu.exec(tool.bridgeName)?.[1]?.toLowerCase();
      if (hash) {
        const prev = this.bridgeMcpHashMeta.get(hash);
        if (prev === undefined) {
          this.bridgeMcpHashMeta.set(hash, mcp);
        } else if (prev !== null && (prev.serverId !== mcp.serverId || prev.toolName !== mcp.toolName)) {
          this.bridgeMcpHashMeta.set(hash, null);
        }
      }
      return {
      name: tool.bridgeName, description: tool.target + ' — ' + tool.description, inputSchema: tool.inputSchema,
      mcp,
      run: async (input: Record<string, unknown>) => {
        const assess = () => assessRemoteMcp(tool.rawName, tool.riskLevel, tool.target, input, root, this.snapshots.home,
          tool.fastsh && this.fastsh ? {
            fastsh: this.fastsh,
            fastshScope: {
              cwd: root, workspaceRoot: sessionRoot, protectedHome: this.snapshots.home,
              sessionId: session.id, turnId: context.turnId,
            },
          } : undefined);
        const assessment = assess();
        const { guardrail, blockedReason, normalizedInput, ...request } = assessment;
        if (blockedReason) throw new ApiError(40301, blockedReason);
        if (guardrail === 'hard_deny') throw new ApiError(40301, '操作触及绝对红线');
        const commandOrPath = tool.redact(request.commandOrPath);
        await this.waitForApproval(context, operationFingerprint(tool.name, commandOrPath), {
          ...request, commandOrPath, guardrail, sessionId: session.id, turnId: context.turnId, workspaceId: session.workspaceId,
          callId: randomUUID(), toolName: tool.name, kind: 'mcp', mcpServerId: tool.serverId,
          permissionMode: session.permissionMode === 'full' ? 'full' : 'standard',
        });
        if (!context.stillActive()) throw new ApiError(40301, '当前轮次授权已失效');
        const latest = this.store.session(session.id);
        if (latest.workspaceId !== session.workspaceId || latest.permissionMode !== session.permissionMode ||
            (this.store.workspace(latest.workspaceId).rootPath ?? hostHomeDirectory()) !== root ||
            JSON.stringify(assess()) !== JSON.stringify(assessment)) {
          throw new ApiError(40301, '会话权限或风险评估已变化，请重新发起操作');
        }
        const started = Date.now();
        try {
          const output = await tool.execute(normalizedInput ?? input);
          if (tool.fastsh) {
            this.recordFastsh(context, tool.rawName, assessment.commandCount ?? 0, started,
              !(output && typeof output === 'object' && (output as { isError?: unknown }).isError === true), output);
          }
          return output;
        } catch (error) {
          if (tool.fastsh) this.recordFastsh(context, tool.rawName, assessment.commandCount ?? 0, started, false, undefined);
          throw error;
        }
      },
    };
    });
  }

  fastshGuidance(context: Pick<HostToolContext, 'sessionId' | 'turnId'>) {
    const session = this.store.session(context.sessionId);
    const root = this.store.workspace(session.workspaceId).rootPath;
    if (!this.fastsh || !root) return '';
    return this.fastsh.guidance({
      cwd: root, workspaceRoot: root, protectedHome: this.snapshots.home,
      sessionId: session.id, turnId: context.turnId,
    });
  }

  releaseFastshTurn(context: Pick<HostToolContext, 'sessionId' | 'turnId'>) {
    this.mcp?.releaseFastshTurn(context.sessionId, context.turnId);
    this.loadedSkillContext.delete(`${context.sessionId}:${context.turnId}`);
  }

  tools(context: HostToolContext & { stillActive?: () => boolean }): SessionHostTool[] {
    const session = this.store.session(context.sessionId);
    const root = this.store.workspace(session.workspaceId).rootPath;
    const readOnly = context.permissionCap === 'read_only';
    const isAssistantTopic = Boolean(session.assistantTopicKind);
    const plugins = this.readyPlugins();
    // 按需加载的工具组并入本轮的 MCP 工具清单；这里只认已安装且可用的插件，审批入口不变。
    for (const group of resolveToolGroups(this.store.extensions().plugins, context.toolGroups)) plugins.add(group);
    const tools: SessionHostTool[] = [];
    const exportContext = {
      sessionId: context.sessionId,
      turnId: context.turnId,
      snapshots: this.snapshots,
      signal: context.signal,
      onSnapshot: (snapshot: Snapshot) => this.recordSnapshot(context, snapshot),
    };

    if (plugins.has('office-suite')) {
      tools.push(hostTool('emit_table_preview', '将结构化表格及可选图表发送到右侧预览',
        officeInputs.emit_table_preview, async input => {
          await this.authorize(context, 'emit_table_preview', 'L1', '发送表格预览');
          return this.preview({
            sessionId: context.sessionId, turnId: context.turnId,
            kind: 'table', payload: { ...input, kind: 'table' },
          });
        }));
      tools.push(hostTool('office_inspect_docx', '读取 Word（.docx）结构摘要、页边距、标题大纲、图片尺寸、表格属性与排版隐患',
        officeInputs.office_inspect_docx, async input => {
          await this.authorize(context, 'office_inspect_docx', 'L1', input.path);
          return inspectDocx(root, this.snapshots.home, input, undefined, context.signal);
        }));
      tools.push(hostTool('office_verify_docx', '校验两个 Word（.docx）的文本/表格/媒体/页眉页脚保真度与可选渲染验收',
        officeInputs.office_verify_docx, async input => {
          await this.authorize(context, 'office_verify_docx', 'L1', input.modifiedPath);
          return verifyDocx(root, this.snapshots.home, input, undefined, context.signal);
        }));
      tools.push(hostTool('office_inspect_pptx', '读取 PowerPoint（.pptx）结构摘要、母版/版式、字体与布局隐患',
        officeInputs.office_inspect_pptx, async input => {
          await this.authorize(context, 'office_inspect_pptx', 'L1', input.path);
          return inspectPptx(root, this.snapshots.home, input, undefined, context.signal);
        }));
      tools.push(hostTool('office_inspect_spreadsheet', '深度检查 Excel（.xlsx）工作簿：合并单元格、公式、错误值、校验与条件格式',
        officeInputs.office_inspect_spreadsheet, async input => {
          await this.authorize(context, 'office_inspect_spreadsheet', 'L1', input.path);
          return inspectSpreadsheet(root, this.snapshots.home, input, undefined, context.signal);
        }));
      if (!readOnly) {
        tools.push(hostTool('office_format_docx', '原地保真批量排版 Word（.docx），默认另存副本并附带保真校验报告',
          officeInputs.office_format_docx, async input => {
            await this.authorize(context, 'office_format_docx', 'L2', input.outputPath);
            return formatDocx(root, input, exportContext);
          }));
        tools.push(hostTool('office_edit_pptx', '原地增量修订 PowerPoint（.pptx），默认另存副本并报告安全边界',
          officeInputs.office_edit_pptx, async input => {
            await this.authorize(context, 'office_edit_pptx', 'L2', input.outputPath);
            return editPptx(root, input, exportContext);
          }));
        tools.push(hostTool('office_export_pptx', '导出原生可编辑的 16:9 PowerPoint（.pptx）演示文稿并对文件创建快照',
          officeInputs.office_export_pptx, async input => {
            await this.authorize(context, 'office_export_pptx', 'L2', input.path);
            return exportPptx(root, input, exportContext);
          }));
        tools.push(hostTool('office_update_spreadsheet', '保真增量更新已有 Excel（.xlsx），保留原有公式/合并单元格/校验与条件格式',
          officeInputs.office_update_spreadsheet, async input => {
            await this.authorize(context, 'office_update_spreadsheet', 'L2', input.outputPath);
            return updateSpreadsheet(root, input, exportContext);
          }));
        tools.push(hostTool('office_export_spreadsheet', '导出带格式的 Excel 工作簿并对文件创建快照',
          officeInputs.office_export_spreadsheet, async input => {
            await this.authorize(context, 'office_export_spreadsheet', 'L2', input.path);
            return exportSpreadsheet(root, input, exportContext);
          }));
        tools.push(hostTool('office_export_word', '导出带标题、正文和表格的 Word 文档并对文件创建快照',
          officeInputs.office_export_word, async input => {
            await this.authorize(context, 'office_export_word', 'L2', input.path);
            return exportWord(root, input, exportContext);
          }));
      }
      if (root) {
        tools.push(hostTool('office_read_spreadsheet', '读取工作区中的 Excel 或 CSV，返回工作表、行样本和数值汇总',
          officeInputs.office_read_spreadsheet, async input => {
            await this.authorize(context, 'office_read_spreadsheet', 'L1', input.path);
            return readSpreadsheet(root, this.snapshots.home, input, undefined, context.signal);
          }));
        tools.push(hostTool('office_read_document', '读取工作区中的 Word 或 PDF 文本，PDF 按页返回',
          officeInputs.office_read_document, async input => {
            await this.authorize(context, 'office_read_document', 'L1', input.path);
            return readDocument(root, this.snapshots.home, input, context.signal);
          }));
      }
    }

    if (plugins.has('work-browser') && this.browser.get(context.sessionId).supported) {
      const specs = browserToolSpecs(this.browser, {
        sessionId: context.sessionId, turnId: context.turnId, signal: context.signal,
      });
      const browserNames = [
        'browser_open', 'browser_observe', 'browser_read', 'browser_scroll_to', 'browser_screenshot',
        ...(!readOnly ? ['browser_act'] : []), 'browser_request_human_handoff',
      ] as const;
      for (const name of browserNames) {
        this.hostToolMeta.set(name, {
          source: 'work_browser', serverId: 'creaone-work-browser',
          serverName: 'CreaOne 工作浏览器', toolName: name,
        });
      }
      tools.push(this.browserTool('browser_open', specs.browser_open, context, root, plugins));
      tools.push(this.browserTool('browser_observe', specs.browser_observe, context, root, plugins));
      tools.push(this.browserTool('browser_read', specs.browser_read, context, root, plugins));
      tools.push(this.browserTool('browser_scroll_to', specs.browser_scroll_to, context, root, plugins));
      tools.push(this.browserTool('browser_screenshot', specs.browser_screenshot, context, root, plugins));
      if (!readOnly) tools.push(this.browserTool('browser_act', specs.browser_act, context, root, plugins));
      tools.push(this.browserTool('browser_request_human_handoff',
        specs.browser_request_human_handoff, context, root, plugins));
    }
    // 电脑操作默认关闭；未启用、只读受限轮次、个人助手话题或受限角色（botId）均不向外部 Agent 注册 desktop_* 工具。
    if (context.depth === 0 && !readOnly && !isAssistantTopic && !context.botId && this.desktop?.toolsAvailable()) {
      const specs = desktopToolSpecs(this.desktop);
      for (const name of this.desktop.registeredTools(context.sessionId)) {
        this.hostToolMeta.set(name, {
          source: 'computer_use', serverId: 'creaone-computer-use',
          serverName: 'CreaOne 电脑操作', toolName: name,
        });
        tools.push(this.desktopTool(name, specs[name], context));
      }
    }
    if (context.depth === 0 && !readOnly) {
      const skillCtxKey = `${context.sessionId}:${context.turnId}`;
      let skillCtx = this.loadedSkillContext.get(skillCtxKey);
      if (!skillCtx) {
        skillCtx = { fingerprints: new Map(), skills: [] };
        const skills = this.store.extensions().skills;
        for (const item of context.preparedSkills ?? []) {
          if (item.fingerprint) skillCtx.fingerprints.set(item.id, item.fingerprint);
          const active = skills.find(skill => skill.id === item.id);
          if (active) skillCtx.skills.push(active);
        }
        this.loadedSkillContext.set(skillCtxKey, skillCtx);
      }
      const loadSkillSpec = createLoadSkillToolSpec({
        store: this.store,
        projectRoot: root,
        extraEnabledPluginIds: new Set(context.toolGroups),
        scene: context.skillScene ?? session.scene,
        budget: context.skillBudget,
        loadedFingerprints: skillCtx.fingerprints,
        loadedSkills: skillCtx.skills,
        onSkillLoaded: notice => this.onSkillLoaded?.(context.sessionId, context.turnId, notice),
        signal: context.signal,
      });
      tools.push(hostTool(LOAD_SKILL_TOOL_NAME, loadSkillSpec.description, loadSkillSpec.schema,
        input => loadSkillSpec.run(input)));
    }
    if (context.depth === 0 && isAssistantTopic && this.assistantTools) {
      const assistantContext: AssistantToolContext = {
        sessionId: context.sessionId,
        turnId: context.turnId,
        workspaceId: session.assistantWorkspaceId ?? null,
        signal: context.signal,
      };
      for (const [name, rawSpec] of Object.entries(assistantToolSpecs(this.assistantTools, assistantContext))) {
        const spec = rawSpec as {
          description: string;
          schema: z.ZodType;
          run: (input: unknown) => unknown | Promise<unknown>;
        };
        tools.push(hostTool(name, spec.description, spec.schema as z.ZodType<object>,
          input => Promise.resolve(spec.run(input))));
      }
    }
    return tools;
  }
}
