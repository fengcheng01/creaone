import { randomUUID } from 'node:crypto';
import {
  COMPUTER_USE_LIMITS, classifyDesktopActionForGrant, classifyDesktopTaskActionCategory, desktopActGuidance,
  desktopCapabilityLabels, desktopModeLabels, explainDesktopConfirmationReason, formatDesktopTaskActions,
  isDesktopBrowserApp, isDesktopSensitiveApp, isDesktopSensitiveElement, normalizeDesktopTaskScope,
  sameVisionModelTarget, sortDesktopTaskActions,
  type ComputerUseConfig, type ComputerUseStage, type ComputerUseToolName, type ComputerUseVisionStatus,
  type DesktopActionGrantLevel, type DesktopAuthorizationDiagnostic,
  type DesktopActionReceipt, type DesktopActionRisk, type DesktopBox, type DesktopCapability, type DesktopElementInfo,
  type DesktopElementSelector,
  type DesktopErrorCode, type DesktopFailureReason, type DesktopMode, type DesktopObservation,
  type DesktopPermissionKey, type DesktopReadResult, type DesktopRedaction, type DesktopTargetListing,
  type DesktopTaskActionCategory, type DesktopTaskScope, type DesktopVisionCandidate,
  type DesktopWaitResult, type DesktopWindowIdentity, type DesktopActResult,
  type DesktopFindResult, type DesktopScreenshotResult, type DesktopLocateResult,
} from '../../../common/computer-use.ts';
import type {
  ActDesktopInput, ComputerUseConfigPatchInput, ComputerUseDiagnostics, ComputerUseView, DesktopActionStepInput, DesktopDriverEvent,
  DesktopDriverInfo, DesktopHostBridge, DesktopHostStatus, DesktopPermissionRefreshResult, DesktopPublicState, DesktopScopeInput, DesktopWaitConditionInput,
  FindDesktopInput, LocateDesktopInput, ObserveDesktopInput, Publish, ReadDesktopInput, ScreenshotDesktopInput,
  WaitDesktopInput,
} from '../../shared/contract.ts';
import { buildComputerUseGuidance } from '../../tools/desktop-tools.ts';
import { ApiError } from '../../shared/errors.ts';
import type { OperationDenials } from '../../runtime/worker-approval.ts';
import { checkDesktopBrowserTargetAllowed, type TaskBrowserRoute } from '../../runtime/browser-route.ts';
import { operationFingerprint } from '../../runtime/autonomous-collaboration.ts';
import type { ToolTiming } from '../../runtime/telemetry.ts';
import type { PermissionGate } from '../../runtime/permission-gate.ts';
import type { DatabaseWriter } from '../../storage/database-writer.ts';
import type { Store } from '../../storage/db.ts';
import { DesktopError, desktopError, desktopRecoveryHint, failureReasonOf, rpcErrorCode, rpcRefused, translateRpcError } from './errors.ts';
import { inspectDesktopProfile } from './app-profiles.ts';
import { DesktopFrameStore } from './frame-handles.ts';
import type { StoredFrame } from './frame-handles.ts';
import { annotatePngWithSom, buildSomMarks } from './som.ts';
import { ComputerUseTelemetry } from './telemetry.ts';
import type { Clocks, TelemetryCategory } from './telemetry.ts';
import {
  ElementIdAllocator, buildObservation, computeDelta, findElements, pathKey, toInfo,
} from './observations.ts';
import type { BuiltElement, BuiltObservation, PathKey } from './observations.ts';
import {
  DESKTOP_RPC_METHODS, wireActResultSchema, wireCaptureResultSchema, wireObserveResultSchema, wirePermissionsResultSchema,
  wirePingResultSchema, wireReadResultSchema, wireScrollResultSchema, wireStopResultSchema, wireTargetListResultSchema,
  wireVerifyWindowResultSchema, wireWaitResultSchema,
} from './protocol.ts';
import type { WireElement, WireReadResult } from './protocol.ts';
import { mergeReadPage, newReadState, readCompleteness } from './reader.ts';
import type { ReadMergeState } from './reader.ts';
import { DesktopSessionLock } from './session-lock.ts';
import {
  DesktopTargetRegistry, bindingCovers, bindingExpired, grantExpired, grantExpiry, newBindingId, newTaskId, sameWindow,
  sessionGrantExpiry, taskScopeCoversActions,
} from './window-binding.ts';
import type { DesktopBinding, DesktopSessionGrant } from './window-binding.ts';
import { VisionLocator, invokeVisionResolver } from './vision-locator.ts';
import type { VisionModelResolution, VisionModelResolver } from './vision-locator.ts';

export * from './errors.ts';

/** 调用方范围：身份由可信宿主上下文派生，不接受模型声明。 */
export interface DesktopScope {
  sessionId: string;
  turnId: string;
  signal: AbortSignal;
  /** 只有主动用户轮次可以操作桌面；Worker、后台与定时任务的工具入口不传这个值。 */
  applicant: 'user_turn';
  /** 当前轮次是否仍是活跃的用户主轮次；每次派发前重新核对。 */
  active: () => boolean;
  /** 调用通道：内置会话模型或外部 Agent 编排 MCP，用于准确报告截图投影去向。 */
  channel?: 'session' | 'external';
  /** 本轮冻结的任务级浏览器路由；绑定真实桌面浏览器时强制校验目标一致性。 */
  browserRoute?: TaskBrowserRoute;
  timing?: Pick<ToolTiming, 'onPending' | 'onValidation' | 'onHandoff' | 'onAction' | 'onScreenshot'>;
}

type Phase = DesktopPublicState['actionPhase'];
type Blocking = DesktopPublicState['blockingReason'];
type GateToolName = 'desktop_observe' | 'desktop_read' | 'desktop_act' | 'desktop_screenshot';

interface ReadSnapshot {
  id: string;
  createdAt: number;
  mode: DesktopReadResult['mode'];
  elementKey: PathKey | null;
  state?: ReadMergeState;
  text?: string;
  /** null 表示 helper 无法确认正文是否全部暴露。 */
  textTotalChars?: number | null;
  textTruncation?: DesktopReadResult['truncatedReason'];
  redactions: DesktopRedaction[];
  dataVersion: string | null;
  capturedAt: string;
  grantEpoch: number;
  driverGeneration: number;
}

interface Handoff {
  reason: string;
  turnId: string;
  done: Promise<'resume' | 'cancel'>;
  finish: (action: 'resume' | 'cancel') => void;
}

interface SessionContext {
  sessionId: string;
  queue: Promise<unknown>;
  binding?: DesktopBinding;
  /** 用户显式允许的当前会话单目标常规操作授权（仅 background 模式）。 */
  sessionGrant?: DesktopSessionGrant;
  /** 本轮已由用户停止或急停的轮次 ID，阻止同一轮次继续重启桌面操作。 */
  stoppedTurnIds: Set<string>;
  allocator: ElementIdAllocator;
  baseFilter?: string;
  base?: { built: BuiltObservation; observation: DesktopObservation };
  latest?: { built: BuiltObservation; observation: DesktopObservation };
  revision: number;
  phase: Phase;
  blocking: Blocking;
  missingPermission: DesktopPermissionKey | null;
  error: string | null;
  handoff?: Handoff;
  approvalAbort: AbortController;
  operationAbort: AbortController;
  /** 正在等待审批卡的轮次，确保 stop/settleTurn 能同步中断而不误杀其他轮次。 */
  pendingApprovalTurnId?: string;
  /** 已经交给应用或结果未知的动作指纹；同一动作在显式重试前不再发出。 */
  unreplayed: Map<string, { at: number; state: 'dispatched' | 'unknown' }>;
  reads: Map<string, ReadSnapshot>;
  actions: number;
  /** 最近一次观察是否显式请求了 includeValues，供动作后自动观察沿用并减少多余往返。 */
  lastIncludeValues: boolean;
  /** 最近一次窗口捕获返回的逻辑尺寸，用于宿主核对 click_point 坐标是否越界。 */
  windowLogicalSize?: { width: number; height: number };
  /** 按轮次记录已提醒过的缺失系统权限，防止同一轮次重复弹窗或提醒。 */
  notifiedMissingPermissions: Map<string, Set<DesktopPermissionKey>>;
  /** 按轮次记录连续失败计数（键为 tool:code），用于限制无进展重试。 */
  turnFailureCounts: Map<string, Map<string, number>>;
  /** 最近一次语义操作失败记录，用于禁止语义失败后直接盲点坐标。 */
  lastSemanticFailure?: { at: number; observationId?: string; reason: DesktopFailureReason; tool: string };
  /** 当前绑定窗口是否已实际观测到语义能力不足（如自绘控件或接口不支持）。 */
  semanticInsufficientObserved: boolean;
  /** 最近一次视觉定位结果，用于核验坐标点击是否确有定位依据。 */
  lastLocate?: { screenshotId: string; frameRevision: number; observationId?: string; candidates: DesktopVisionCandidate[]; at: number };
  /** 微批连续可逆动作内短窗口复用的窗口核验时间戳（避免每步重复 EnumWindows）。 */
  lastVerified?: { key: string; at: number };
}

interface PlannedStep {
  step: DesktopActionStepInput;
  element?: BuiltElement;
  category: DesktopTaskActionCategory | 'high_impact';
  risk: DesktopActionRisk;
  fingerprint: string;
}

const snapshotTtlMs = 10 * 60_000;
const snapshotsPerBinding = 4;
const maxActionsPerBinding = 200;
const defaultPageRows = 500;
const defaultTextChars = 8000;
/** text 模式关键词查找每批返回的匹配数，后续匹配用 matchOffset 续读。 */
const matchPageLimit = 20;
const stageOrder: readonly ComputerUseStage[] = ['m1', 'm2', 'm3'];

function atLeast(stage: ComputerUseStage, minimum: ComputerUseStage): boolean {
  return stageOrder.indexOf(stage) >= stageOrder.indexOf(minimum);
}

/** 动作指纹：同一个窗口里的同一种动作、同一个目标与同一份参数。 */
function actionFingerprint(element: BuiltElement | undefined, step: DesktopActionStepInput): string {
  return JSON.stringify([
    element ? element.key : null, element?.wire.role ?? null, step.kind,
    step.kind === 'set_value' ? step.value : step.kind === 'select' ? step.option : step.kind === 'press' ? step.key
      : step.kind === 'click_point' ? step.point : step.kind === 'scroll' ? step.scroll : null,
  ]);
}

function observationFilter(input: Pick<ObserveDesktopInput, 'interactiveOnly' | 'query' | 'roles' | 'includeValues'>): string {
  return JSON.stringify([input.interactiveOnly === true, input.query?.trim().toLowerCase() ?? '',
    [...(input.roles ?? [])].sort(), input.includeValues === true]);
}

function encodeCursor(snapshotId: string, offset: number): string {
  return Buffer.from(JSON.stringify([snapshotId, offset])).toString('base64url');
}

function decodeCursor(cursor: string, snapshotId: string): number {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(parsed) && parsed[0] === snapshotId && Number.isInteger(parsed[1]) && (parsed[1] as number) >= 0) {
      return parsed[1] as number;
    }
  } catch { /* 游标无效时按从头读取处理 */ }
  return 0;
}

function encodePath(key: PathKey | null): { path: number[] } | null {
  return key === null ? null : { path: key.split('/').map(Number) };
}

/** 请求已经写给 helper 但没有拿到明确结果时，原生驱动会在错误上标记 written。 */
function requestWritten(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { written?: unknown }).written === true);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : desktopError('driver_unavailable').message;
}

/** 按完整 Unicode 字符边界按 UTF-8 字节预算截断文本。 */
function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let used = 0;
  let result = '';
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) return { text: result, truncated: true };
    used += size;
    result += ch;
  }
  return { text: result, truncated: false };
}

export interface DesktopControlOptions {
  store: Store;
  gate: PermissionGate;
  publish: Publish;
  bridge?: DesktopHostBridge;
  writer?: DatabaseWriter;
  denials?: OperationDenials;
  /** 视觉定位模型解析器；未提供时 desktop_locate 返回不可用。 */
  vision?: VisionModelResolver;
  /** 视觉能力自动探测状态提供器（只读，不启动 helper 或发出网络请求）。 */
  visionStatus?: (sessionId?: string) => ComputerUseVisionStatus;
  platform?: NodeJS.Platform;
}

/**
 * Desktop Control Manager：内置 Agent 与外部 Agent 共用的唯一桌面控制入口。
 * 负责授权与目标边界、全局单一租约、语义观察与增量、结构化直读、条件断言、
 * 受控微批、动作回执、停机屏障与脱敏审计。驱动不连接模型、不持有密钥；
 * Renderer 不直接调用任何原生能力。
 */
export class DesktopControlManager {
  private readonly store: Store;
  private readonly gate: PermissionGate;
  private readonly publish: Publish;
  private readonly bridge?: DesktopHostBridge;
  private readonly writer?: DatabaseWriter;
  private readonly denials?: OperationDenials;
  private readonly vision?: VisionLocator;
  private readonly visionResolver?: VisionModelResolver;
  private readonly visionStatusProvider?: (sessionId?: string) => ComputerUseVisionStatus;
  private readonly platform: string;
  private readonly contexts = new Map<string, SessionContext>();
  private readonly lock = new DesktopSessionLock();
  private readonly targets = new DesktopTargetRegistry();
  private readonly frames = new DesktopFrameStore();
  private readonly telemetry = new ComputerUseTelemetry();
  private readonly authDiagnostics: DesktopAuthorizationDiagnostic[] = [];
  private readonly unsubscribe?: () => void;
  private driver?: DesktopDriverInfo;
  private lastPermissions: DesktopHostStatus['permissions'] | null = null;
  private helperRunning = false;
  private closing = false;

  constructor(options: DesktopControlOptions) {
    this.store = options.store;
    this.gate = options.gate;
    this.publish = options.publish;
    this.bridge = options.bridge;
    this.writer = options.writer;
    this.denials = options.denials;
    this.visionResolver = options.vision;
    this.vision = options.vision ? new VisionLocator(options.vision) : undefined;
    this.visionStatusProvider = options.visionStatus;
    this.platform = options.platform ?? process.platform;
    this.unsubscribe = this.bridge?.onEvent?.(event => this.handleDriverEvent(event));
  }

  config(): ComputerUseConfig {
    return this.store.computerUseConfig();
  }

  /** 是否处于默认统一自适应策略；legacy 仅用于内部兼容回退。 */
  isAdaptive(): boolean {
    return this.config().stagePolicy !== 'legacy';
  }

  /** 内部实际生效的阶段门禁：自适应模式下统一开放完整能力（仍受权限与独立授权约束）。 */
  effectiveStage(): ComputerUseStage {
    return this.isAdaptive() ? 'm3' : this.config().stage;
  }

  private stage(): ComputerUseStage {
    return this.effectiveStage();
  }

  /** 解析视觉能力状态（不触发模型调用、不启动 helper）。 */
  resolveVisionStatus(sessionId?: string): ComputerUseVisionStatus {
    if (this.visionStatusProvider) return this.visionStatusProvider(sessionId);
    const config = this.config();
    if (config.visionModel && this.vision) {
      return {
        available: true,
        source: 'override',
        support: 'unknown',
        locateModel: {
          providerId: config.visionModel.providerId,
          providerName: config.visionModel.providerId,
          modelId: config.visionModel.modelId,
          ...(config.visionModel.connectionId ? { connectionId: config.visionModel.connectionId } : {}),
        },
        sessionModel: null,
        utilityModel: null,
        requiresDestinationConfirm: !config.visionServiceAllowed,
        summary: `已配置视觉覆盖模型：${config.visionModel.modelId} · ${config.visionModel.providerId}`,
      };
    }
    return {
      available: false,
      source: 'none',
      support: 'unknown',
      locateModel: null,
      sessionModel: null,
      utilityModel: null,
      requiresDestinationConfirm: true,
      summary: '尚未检测到支持图片的视觉模型；视觉定位暂不可用，但普通语义操作可直接使用。',
    };
  }

  /** 当前配置下是否可以为这一轮注册桌面工具：默认关闭，关闭时不启动 helper。 */
  toolsAvailable(): boolean {
    return this.config().enabled && Boolean(this.bridge) && !this.closing;
  }

  /** 某个工具在当前策略与配置下是否注册；未启用视觉能力时保持工具集精简。 */
  toolRegistered(name: ComputerUseToolName, sessionId?: string): boolean {
    const config = this.config();
    if (!config.enabled || !this.bridge || this.closing) return false;
    const effective = this.effectiveStage();
    if (name === 'desktop_screenshot') {
      if (!atLeast(effective, 'm3')) return false;
      if (config.sessionImageProjection || config.externalImageProjection || this.locateAvailable(sessionId)) return true;
      return this.isAdaptive() && this.resolveVisionStatus(sessionId).available;
    }
    if (name === 'desktop_locate') {
      return atLeast(effective, 'm3') && this.locateAvailable(sessionId);
    }
    return true;
  }

  /** 当前配置下注册的桌面工具名。 */
  registeredTools(sessionId?: string): ComputerUseToolName[] {
    const config = this.config();
    if (!config.enabled || !this.bridge || this.closing) return [];
    const effective = this.effectiveStage();
    const ceiling: ComputerUseToolName[] = atLeast(effective, 'm3')
      ? ['desktop_list_targets', 'desktop_observe', 'desktop_find', 'desktop_read', 'desktop_act', 'desktop_wait',
        'desktop_status', 'desktop_stop', 'desktop_request_handoff', 'desktop_screenshot', 'desktop_locate']
      : ['desktop_list_targets', 'desktop_observe', 'desktop_find', 'desktop_read', 'desktop_act', 'desktop_wait',
        'desktop_status', 'desktop_stop', 'desktop_request_handoff'];
    return ceiling.filter(name => this.toolRegistered(name, sessionId));
  }

  private locateAvailable(sessionId?: string): boolean {
    if (!this.bridge || !this.vision) return false;
    if (!this.isAdaptive()) {
      const config = this.config();
      return Boolean(config.visionModel && config.visionServiceAllowed);
    }
    return this.resolveVisionStatus(sessionId).available;
  }

  /** 计算视觉模型服务的精确目的地键（包含服务 ID、模型名与可选共享连接 ID）。 */
  private visionDestinationKey(target: {
    providerId?: string;
    providerName?: string;
    modelId: string;
    connectionId?: string;
  }): string {
    return `vision:${target.providerId ?? target.providerName ?? ''}:${target.modelId}${target.connectionId ? `:${target.connectionId}` : ''}`;
  }

  /** 计算当前会话模型的精确目的地键，避免切换模型后复用旧模型的本轮临时授权。 */
  private sessionDestinationKey(sessionId?: string): string {
    const model = this.resolveVisionStatus(sessionId).sessionModel;
    return model ? `session:${model.providerId}:${model.modelId}` : 'session';
  }

  /**
   * 仅当用户显式开启 visionServiceAllowed、配置了明确的覆盖模型，
   * 且实际接收截图的目标与该覆盖模型完全一致时，才视为已预授权。
   * 自动匹配的辅助模型（source='utility'）与其他模型服务绝不继承该授权。
   */
  private isPreauthorizedOverrideVision(
    config: ComputerUseConfig,
    target: { providerId?: string; modelId: string; connectionId?: string; source?: 'override' | 'session' | 'utility' },
  ): boolean {
    if (!config.visionServiceAllowed || !config.visionModel) return false;
    if (target.source !== 'override' || !target.providerId) return false;
    return sameVisionModelTarget(config.visionModel, {
      providerId: target.providerId,
      modelId: target.modelId,
      ...(target.connectionId ? { connectionId: target.connectionId } : {}),
    });
  }

  private hasPreauthorizedOverrideVision(sessionId?: string): boolean {
    const config = this.config();
    if (!config.visionServiceAllowed || !config.visionModel) return false;
    const status = this.resolveVisionStatus(sessionId);
    return Boolean(
      status.available
      && status.source === 'override'
      && status.locateModel
      && this.isPreauthorizedOverrideVision(config, { ...status.locateModel, source: 'override' }),
    );
  }

  /** 判断当前轮次是否已获准将指定截图投影给目标受众（严格核对实际接收目的地）。 */
  canProjectFrame(scope: Pick<DesktopScope, 'sessionId' | 'turnId'>, screenshotId: string, audience: 'session' | 'external' | 'vision'): boolean {
    const context = this.contexts.get(scope.sessionId);
    const binding = context?.binding;
    if (!binding || binding.turnId !== scope.turnId) return false;
    try {
      this.frames.get(screenshotId, {
        sessionId: scope.sessionId, turnId: scope.turnId, windowBindingId: binding.windowBindingId,
        grantEpoch: binding.grantEpoch, driverGeneration: binding.driverGeneration,
      });
    } catch {
      return false;
    }
    const config = this.config();
    if (audience === 'session') {
      return config.sessionImageProjection
        || binding.authorizedVisionDestinations.has(this.sessionDestinationKey(scope.sessionId));
    }
    if (audience === 'external') {
      return config.externalImageProjection || binding.authorizedVisionDestinations.has('external');
    }
    const status = this.resolveVisionStatus(scope.sessionId);
    if (!status.available || !status.locateModel) return false;
    if (status.source === 'session') {
      return config.sessionImageProjection
        || binding.authorizedVisionDestinations.has(`session:${status.locateModel.providerId}:${status.locateModel.modelId}`);
    }
    if (status.source === 'override') {
      return this.isPreauthorizedOverrideVision(config, { ...status.locateModel, source: 'override' })
        || binding.authorizedVisionDestinations.has(this.visionDestinationKey(status.locateModel));
    }
    // source === 'utility'：仅允许本轮明确批准过该精确辅助模型，不继承全局覆盖授权。
    return binding.authorizedVisionDestinations.has(this.visionDestinationKey(status.locateModel));
  }

  /** 缺权限本轮单次提醒：首次设置状态并提醒用户，同轮再次遇到只返回等待提示不再刷屏。 */
  private reportMissingPermission(context: SessionContext, turnId: string, key: DesktopPermissionKey, message: string): never {
    let seen = context.notifiedMissingPermissions.get(turnId);
    if (!seen) {
      seen = new Set();
      context.notifiedMissingPermissions.set(turnId, seen);
    }
    const hint = desktopRecoveryHint('permission_missing');
    if (seen.has(key)) {
      throw desktopError('permission_missing', `${message}（已在本轮提醒过一次，请等待用户完成授权决定，不要重复重试）`);
    }
    seen.add(key);
    context.missingPermission = key;
    this.setPhase(context, 'idle', 'permission_missing', `${message}。${hint}`);
    throw desktopError('permission_missing', `${message}。${hint}`);
  }

  /** 记录本轮某类连续失败并限制无进展重试；成功推进时重置。 */
  private noteTurnFailure(context: SessionContext, turnId: string, tool: string, error: unknown): void {
    const code = error instanceof DesktopError
      ? error.desktopCode
      : (typeof error === 'string' ? error as DesktopErrorCode : undefined);
    const key = `${tool}:${code ?? 'unknown'}`;
    const recoverable = code === 'stale_observation' || code === 'timeout' || code === 'driver_unavailable';
    let counts = context.turnFailureCounts.get(turnId);
    if (!counts) {
      counts = new Map();
      context.turnFailureCounts.set(turnId, counts);
    }
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    const limit = recoverable ? 3 : 2;
    if (next >= limit && code) {
      const hint = desktopRecoveryHint(code, failureReasonOf(error));
      const msg = error instanceof DesktopError ? error.message : '';
      if (!msg.includes('不要无进展')) {
        throw desktopError(
          code,
          `同类错误已连续出现 ${next} 次，请停止无效重试并向用户说明原因。可执行恢复方案：${hint}`,
        );
      }
    }
  }

  private clearTurnFailures(context: SessionContext, turnId: string): void {
    context.turnFailureCounts.delete(turnId);
  }

  telemetryFailureSummary(): Record<string, Record<string, number>> {
    return this.telemetry.failureSummary();
  }

  telemetrySummary(): ComputerUseView['telemetry'] {
    return this.telemetry.summary();
  }

  // ---------- 上下文、事件与审计 ----------

  /** 生成给内置 Agent 与外部引擎共用的实时能力提示；绝不触发 helper 启动。 */
  promptGuidance(sessionId?: string, options?: { userText?: string }): string {
    const context = sessionId ? this.contexts.get(sessionId) : undefined;
    const activeBinding = this.lock.phaseState === 'active' ? context?.binding : undefined;
    const sessionGrant = activeBinding ? undefined : this.validSessionGrant(context);
    const binding = activeBinding
      ? {
          appName: activeBinding.identity.appName,
          title: activeBinding.identity.title,
          windowBindingId: activeBinding.windowBindingId,
          capabilities: activeBinding.capabilities,
          targetKind: isDesktopBrowserApp(activeBinding.identity.appId) ? 'desktop_browser' as const : 'desktop_app' as const,
        }
      : sessionGrant
        ? {
            appName: sessionGrant.identity.appName,
            title: sessionGrant.identity.title,
            windowBindingId: sessionGrant.windowBindingId,
            capabilities: sessionGrant.capabilities,
            targetKind: isDesktopBrowserApp(sessionGrant.identity.appId) ? 'desktop_browser' as const : 'desktop_app' as const,
          }
        : null;
    return buildComputerUseGuidance({
      supported: Boolean(this.bridge),
      enabled: this.config().enabled,
      quarantined: this.lock.quarantined,
      stage: this.effectiveStage(),
      adaptive: this.isAdaptive(),
      visionAvailable: this.resolveVisionStatus(sessionId).available,
      ...(options?.userText !== undefined ? { userText: options.userText } : {}),
      tools: this.registeredTools(sessionId),
      binding,
      permissions: this.lastPermissions,
    });
  }

  private context(id: string): SessionContext {
    this.store.session(id);
    let context = this.contexts.get(id);
    if (!context) {
      context = {
        sessionId: id, queue: Promise.resolve(), stoppedTurnIds: new Set(), allocator: new ElementIdAllocator(), revision: 0, phase: 'idle',
        blocking: 'not_bound', missingPermission: null, error: null, approvalAbort: new AbortController(), operationAbort: new AbortController(), unreplayed: new Map(), reads: new Map(),
        actions: 0, lastIncludeValues: false, notifiedMissingPermissions: new Map(), turnFailureCounts: new Map(),
        semanticInsufficientObserved: false,
      };
      this.contexts.set(id, context);
    }
    return context;
  }

  private run<T>(id: string, operation: (context: SessionContext) => Promise<T>): Promise<T> {
    if (this.closing) throw desktopError('driver_unavailable', '电脑操作正在关闭');
    const context = this.context(id);
    const work = context.queue.then(() => {
      if (this.contexts.get(id) !== context) throw new ApiError(40401, '会话不存在');
      return operation(context);
    });
    context.queue = work.catch(() => {});
    return work;
  }

  /** 带 Six Clocks 记录的工具调用包装：成功与失败各记一次，不含任何窗口内容。 */
  private async measured<R>(category: TelemetryCategory, clocks: Partial<Clocks>, work: () => Promise<R>): Promise<R> {
    const started = performance.now();
    try {
      const result = await work();
      this.telemetry.record(category, { wallMs: performance.now() - started, ...clocks, ok: true });
      return result;
    } catch (error) {
      this.telemetry.record(category, {
        wallMs: performance.now() - started, ...clocks, ok: false, failureReason: failureReasonOf(error),
      });
      throw error;
    }
  }

  /** 仅记录最近 16 个已停止的轮次 ID，防止同轮停止后 Agent 再次调用桌面工具绕过。 */
  private markTurnStopped(context: SessionContext, turnId?: string): void {
    if (!turnId) return;
    context.stoppedTurnIds.add(turnId);
    while (context.stoppedTurnIds.size > 16) {
      context.stoppedTurnIds.delete(context.stoppedTurnIds.values().next().value!);
    }
  }

  /** 判断当前会话的跨轮授权是否仍然有效（未过期、驱动代次未变、未隔离、且权限模式未收紧）。 */
  private validSessionGrant(context: SessionContext | undefined): DesktopSessionGrant | undefined {
    const grant = context?.sessionGrant;
    if (!grant || this.lock.quarantined) return undefined;
    if (grantExpired(grant.expiresAt)) {
      context!.sessionGrant = undefined;
      this.recordAuth('grant_invalidated', 'session_grant_expired', grant.taskId, grant.identity, null, null, undefined, '授权已过期');
      return undefined;
    }
    if (this.driver && grant.driverGeneration !== this.driver.driverGeneration) {
      context!.sessionGrant = undefined;
      this.recordAuth('grant_invalidated', 'driver_generation_changed', grant.taskId, grant.identity, null, null, undefined, '原生驱动已重启');
      return undefined;
    }
    // 用户将完整访问收紧回标准/工作区后，原 window_once 会话授权立即失效，防止残留宽松权限。
    if (grant.actionGrant === 'window_once' && this.sessionPermissionMode(context!.sessionId) !== 'full') {
      context!.sessionGrant = undefined;
      this.recordAuth('grant_invalidated', 'permission_mode_tightened', grant.taskId, grant.identity, null, null, undefined, '会话权限模式已收紧');
      return undefined;
    }
    return grant;
  }

  private targetDiagnostic(identity: DesktopWindowIdentity | undefined): DesktopAuthorizationDiagnostic['target'] {
    if (!identity) return null;
    return { appId: identity.appId, pid: identity.pid, nativeWindowId: identity.nativeWindowId, windowEpoch: identity.windowEpoch };
  }

  private grantDiagnostic(binding: DesktopBinding | DesktopSessionGrant | null | undefined): DesktopAuthorizationDiagnostic['effectiveGrant'] {
    if (!binding) return null;
    const actionGrant = 'grantScope' in binding ? this.effectiveActionGrant(binding) : (
      binding.mode !== 'drive' && binding.actionGrant === 'window_once'
        && this.sessionPermissionMode(binding.sessionId) === 'full' ? 'window_once' : 'strict'
    );
    return {
      capabilities: [...binding.capabilities], mode: binding.mode,
      grantScope: 'grantScope' in binding ? binding.grantScope : 'session', actionGrant,
      allowedActions: [...binding.taskScope.allowedActions],
      grantEpoch: 'grantEpoch' in binding ? binding.grantEpoch : 0,
    };
  }

  /** 追加一条脱敏授权诊断记录（环形保留最近 200 条，不含窗口标题、页面内容、输入值或截图）。 */
  private recordAuth(
    event: DesktopAuthorizationDiagnostic['event'],
    reason: string,
    taskId: string,
    target: DesktopWindowIdentity | undefined,
    effective: DesktopBinding | DesktopSessionGrant | null | undefined,
    requested: DesktopAuthorizationDiagnostic['requested'],
    decision?: DesktopAuthorizationDiagnostic['decision'],
    changeReason?: string,
  ): void {
    this.authDiagnostics.push({
      at: new Date().toISOString(), event, reason, taskId,
      target: this.targetDiagnostic(target),
      effectiveGrant: this.grantDiagnostic(effective),
      requested,
      ...(decision ? { decision } : {}),
      ...(changeReason ? { changeReason } : {}),
    });
    while (this.authDiagnostics.length > 200) this.authDiagnostics.shift();
  }

  /** 供设置/测试读取的脱敏授权诊断副本。 */
  authorizationDiagnostics(): DesktopAuthorizationDiagnostic[] {
    return this.authDiagnostics.map(item => ({
      ...item,
      target: item.target ? { ...item.target } : null,
      effectiveGrant: item.effectiveGrant ? {
        ...item.effectiveGrant,
        capabilities: [...item.effectiveGrant.capabilities],
        allowedActions: [...item.effectiveGrant.allowedActions],
      } : null,
      requested: item.requested ? { ...item.requested, capabilities: [...item.requested.capabilities] } : null,
    }));
  }

  publicState(sessionId: string): DesktopPublicState {
    const context = this.contexts.get(sessionId);
    // 停机或隔离期间绑定不可用，对外不展示为有效授权；无本轮租约但仍有有效会话授权时展示简洁已授权状态。
    const activeBinding = this.lock.phaseState === 'active' ? context?.binding : undefined;
    const sessionGrant = activeBinding ? undefined : this.validSessionGrant(context);
    const occupied = this.lock.occupiedBy(sessionId, activeBinding?.turnId ?? context?.binding?.turnId ?? '');
    const stage = this.config().stage;
    const visibleBinding = activeBinding
      ? {
          windowBindingId: activeBinding.windowBindingId, taskId: activeBinding.taskId, appName: activeBinding.identity.appName,
          title: activeBinding.identity.title, appId: activeBinding.identity.appId, mode: activeBinding.mode,
          capabilities: [...activeBinding.capabilities], grantedAt: activeBinding.grantedAt,
          expiresAt: activeBinding.expiresAt, grantScope: activeBinding.grantScope,
          actionGrant: this.effectiveActionGrant(activeBinding),
          targetKind: isDesktopBrowserApp(activeBinding.identity.appId) ? 'desktop_browser' as const : 'desktop_app' as const,
          taskScope: {
            summary: activeBinding.taskScope.summary,
            allowedActions: [...activeBinding.taskScope.allowedActions],
          },
        }
      : sessionGrant
        ? {
            windowBindingId: sessionGrant.windowBindingId, taskId: sessionGrant.taskId, appName: sessionGrant.identity.appName,
            title: sessionGrant.identity.title, appId: sessionGrant.identity.appId, mode: sessionGrant.mode,
            capabilities: [...sessionGrant.capabilities], grantedAt: sessionGrant.grantedAt,
            expiresAt: sessionGrant.expiresAt, grantScope: 'session' as const,
            actionGrant: sessionGrant.mode !== 'drive'
              && sessionGrant.actionGrant === 'window_once'
              && this.sessionPermissionMode(sessionGrant.sessionId) === 'full'
              ? 'window_once' as const
              : 'strict' as const,
            targetKind: isDesktopBrowserApp(sessionGrant.identity.appId) ? 'desktop_browser' as const : 'desktop_app' as const,
            taskScope: {
              summary: sessionGrant.taskScope.summary,
              allowedActions: [...sessionGrant.taskScope.allowedActions],
            },
          }
        : null;
    const visionStatus = this.resolveVisionStatus(sessionId);
    return {
      sessionId,
      supported: Boolean(this.bridge),
      enabled: this.config().enabled,
      stage,
      binding: visibleBinding,
      leaseBusy: Boolean(occupied),
      handoffRequired: Boolean(context?.handoff),
      handoffReason: context?.handoff?.reason ?? null,
      actionPhase: context?.phase ?? (this.lock.quarantined ? 'quarantined' : 'idle'),
      blockingReason: this.lock.quarantined ? 'lease_quarantined'
        : occupied ? 'busy' : context?.handoff ? 'handoff_pending'
          : activeBinding ? context?.blocking ?? null
            : sessionGrant ? null : context?.blocking ?? 'not_bound',
      driverGeneration: this.driver?.driverGeneration ?? 0,
      platform: this.platform,
      missingPermission: context?.missingPermission ?? null,
      permissions: this.lastPermissions,
      visionStatus: {
        available: visionStatus.available,
        source: visionStatus.source,
        support: visionStatus.support,
        summary: visionStatus.summary,
      },
      error: context?.error ?? null,
      updatedAt: new Date().toISOString(),
    };
  }

  private setPhase(context: SessionContext, phase: Phase, blocking: Blocking, error: string | null = null): void {
    context.phase = phase;
    context.blocking = blocking;
    context.error = error;
    this.emit(context);
  }

  /** 工具调用结束时回到空闲；停机或隔离状态优先，不能被后续阶段覆盖。 */
  private settleIdle(context: SessionContext, error: string | null = null): void {
    if (this.lock.quarantined) {
      this.setPhase(context, 'quarantined', 'lease_quarantined', context.error);
      return;
    }
    if (this.lock.phaseState !== 'active' || !context.binding) return;
    this.setPhase(context, 'idle', null, error);
  }

  private emit(context: SessionContext): void {
    if (this.contexts.get(context.sessionId) !== context) return;
    const turnId = context.binding?.turnId ?? context.handoff?.turnId;
    const payload = { ...this.publicState(context.sessionId), ...(turnId ? { turnId } : {}) };
    let eventId: string | undefined;
    try {
      eventId = this.writer
        ? this.writer.enqueueAppend(context.sessionId, 'system', 'desktop_state_updated', payload, undefined, undefined, turnId).eventId
        : this.store.append(context.sessionId, 'system', 'desktop_state_updated', payload);
    } catch { /* 审计落库失败不改变已经得到的执行结果 */ }
    this.publish('desktop_state_updated', payload, undefined, eventId);
  }

  // ---------- 驱动 ----------

  private async ensureDriver(signal?: AbortSignal): Promise<DesktopDriverInfo> {
    if (!this.bridge) throw desktopError('unsupported_platform', '当前运行时未接入电脑操作宿主');
    const status = await this.bridge.status();
    if (!status.available) throw desktopError(status.reason ?? 'helper_unavailable', status.detail);
    if (this.helperRunning && this.driver && status.running) return this.driver;
    const info = await this.bridge.start(signal);
    this.helperRunning = true;
    if (!this.driver || info.driverGeneration !== this.driver.driverGeneration) this.onGeneration(info);
    return info;
  }

  private onGeneration(info: DesktopDriverInfo): void {
    this.driver = info;
    // 旧观察、读取快照、截图帧与跨轮会话授权全部失效；重新握手后必须重新确认。
    for (const context of this.contexts.values()) {
      const stale = context.binding ?? context.sessionGrant;
      if (stale) {
        this.recordAuth('grant_invalidated', 'driver_generation_changed', stale.taskId, stale.identity, stale,
          null, undefined, '原生驱动重启，原授权立即失效');
      }
      context.sessionGrant = undefined;
      context.latest = undefined;
      context.base = undefined;
      context.reads.clear();
      this.frames.releaseSession(context.sessionId);
    }
  }

  private handleDriverEvent(event: DesktopDriverEvent & { driverGeneration: number; at: string }): void {
    if (event.type === 'permission_changed') {
      this.lastPermissions = event.permissions;
      return;
    }
    if (event.type === 'driver_stopped') {
      this.helperRunning = false;
      this.lastPermissions = null;
      for (const context of this.contexts.values()) {
        const stale = context.binding ?? context.sessionGrant;
        if (stale) {
          this.recordAuth('grant_invalidated', 'driver_stopped', stale.taskId, stale.identity, stale,
            null, undefined, '原生驱动已停止，原授权立即失效');
        }
        context.sessionGrant = undefined;
      }
      if (this.lock.phaseState === 'active') this.lock.beginStop();
      // 有在途动作时崩溃，无法确认输入是否已经生效：保持隔离，不伪造释放。
      this.settleBarrier(event.reason !== 'crashed' || this.lock.inFlightCount === 0);
      return;
    }
    const holder = this.lock.current;
    const context = holder ? this.contexts.get(holder.sessionId) : undefined;
    if (event.type === 'window_closed') {
      for (const item of this.contexts.values()) {
        const g = item.sessionGrant;
        if (g && g.identity.pid === event.window?.pid && g.identity.nativeWindowId === event.window.nativeWindowId) {
          this.recordAuth('grant_invalidated', 'window_closed', g.taskId, g.identity, g, null,
            undefined, '目标窗口已关闭，会话授权立即失效');
          item.sessionGrant = undefined;
        }
      }
    }
    if (!context?.binding) return;
    if (event.type === 'window_closed' && context.binding.identity.pid === event.window?.pid &&
        context.binding.identity.nativeWindowId === event.window.nativeWindowId) {
      this.recordAuth('grant_invalidated', 'window_closed', context.binding.taskId, context.binding.identity,
        context.binding, null, undefined, '目标窗口已关闭，后续动作已停止');
      context.sessionGrant = undefined;
      void this.releaseLease(context, 'target_changed', '目标窗口已关闭，后续动作没有发出');
    } else if (event.type === 'emergency_stop' || (event.type === 'user_input' && context.binding.mode === 'drive')) {
      this.recordAuth('grant_revoked', 'user_took_over', context.binding.taskId, context.binding.identity,
        context.binding, null, undefined, '检测到用户接管或急停，当前授权随即停止');
      context.sessionGrant = undefined;
      this.markTurnStopped(context, context.binding.turnId);
      void this.releaseLease(context, 'user_took_over', '检测到用户接管，已停止后续动作');
    } else if (event.type === 'blocked_by_dialog') {
      context.latest = undefined;
      context.base = undefined;
      context.reads.clear();
    }
  }

  /** 根据 helper 的确认结果结束停机屏障：确认则释放租约，否则进入隔离。 */
  private settleBarrier(confirmed: boolean): void {
    if (this.lock.phaseState !== 'stopping') return;
    const holder = this.lock.owner();
    const sessionId = holder?.sessionId;
    if (confirmed) {
      this.lock.confirmStop();
      const context = sessionId ? this.contexts.get(sessionId) : undefined;
      if (context) {
        context.binding = undefined;
        context.latest = undefined;
        context.base = undefined;
        context.reads.clear();
        this.frames.releaseSession(context.sessionId);
        // 保留用户接管原因，避免停机屏障释放租约时把 user_took_over 覆盖为 not_bound。
        const nextBlocking = context.blocking === 'user_took_over' ? 'user_took_over' : 'not_bound';
        this.setPhase(context, 'idle', nextBlocking);
      }
      return;
    }
    this.lock.quarantine();
    const context = sessionId ? this.contexts.get(sessionId) : undefined;
    if (context) this.setPhase(context, 'quarantined', 'lease_quarantined', '停机状态未确认，桌面操作已隔离');
  }

  private async barrier(): Promise<void> {
    if (this.lock.phaseState !== 'stopping') return;
    if (!this.helperRunning || !this.bridge) {
      this.settleBarrier(this.lock.inFlightCount === 0);
      return;
    }
    try {
      const result = wireStopResultSchema.parse(
        await this.call(DESKTOP_RPC_METHODS.stop, { reason: 'host_stop' }, { timeoutMs: 3000 }));
      const confirmed = result.released === true && result.inFlight === 0;
      this.settleBarrier(confirmed);
      // 原生 helper 处理完 session/stop 后会主动 exit(0)，此处等待子进程彻底退出，
      // 防止紧接的下一轮连续调用向即将关闭的 stdin 写入并触发 driver_unavailable。
      if (confirmed) await this.shutdownHelper();
    } catch {
      this.settleBarrier(false);
    }
  }

  private async call<T>(method: string, params: unknown, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    if (!this.bridge) throw desktopError('unsupported_platform');
    try {
      return await this.bridge.request<T>(method, params, {
        timeoutMs: options.timeoutMs ?? COMPUTER_USE_LIMITS.helper.requestTimeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      throw translateRpcError(error);
    }
  }

  /** 同步中断指定会话的待审批与正在执行的 helper 操作（发送无阻塞协作取消通知）。 */
  abortSession(sessionId: string): void {
    const context = this.contexts.get(sessionId);
    if (!context) return;
    context.approvalAbort.abort();
    context.approvalAbort = new AbortController();
    context.pendingApprovalTurnId = undefined;
    context.operationAbort.abort(desktopError('cancelled'));
    context.operationAbort = new AbortController();
    context.handoff?.finish('cancel');
  }

  /** 在入队时捕获会话信号。驱动根据每个在途 RPC 的 ID 取消，禁止跨会话广播。 */
  private runScoped<T>(scope: DesktopScope, operation: (scope: DesktopScope, context: SessionContext) => Promise<T>) {
    const context = this.guard(scope);
    const signal = AbortSignal.any([scope.signal, context.operationAbort.signal]);
    return this.run(scope.sessionId, async current => {
      signal.throwIfAborted();
      return operation({ ...scope, signal }, current);
    });
  }

  /** 同步中断当前会话的待审批、待交接、截图帧与派发：不等待 context.queue，避免停止死锁。 */
  private interruptSession(context: SessionContext): void {
    this.abortSession(context.sessionId);
    this.frames.releaseSession(context.sessionId);
    if (this.lock.ownedBy(context.sessionId, context.binding?.turnId ?? '')) {
      this.lock.beginStop();
    }
  }

  /** 释放某个会话的租约：冻结派发、取消待审批，等待 helper 确认后才能释放。 */
  private async releaseLease(context: SessionContext, reason: Blocking, message: string, clearSessionGrant = true): Promise<void> {
    if (clearSessionGrant) context.sessionGrant = undefined;
    this.interruptSession(context);
    const alreadyStopping = this.lock.phaseState === 'stopping' &&
      this.lock.ownedBy(context.sessionId, context.binding?.turnId ?? '');
    if (!alreadyStopping && !this.lock.beginStop()) {
      if (this.lock.quarantined) this.setPhase(context, 'quarantined', 'lease_quarantined', message);
      return;
    }
    this.setPhase(context, 'stopping', reason, message || null);
    await this.barrier();
  }

  /**
   * 轮次结束时仅释放本轮租约而保留常规会话授权：
   * 先通过 ping 确认 helper 在途动作归零，再释放全局租约且不关闭 helper，避免驱动代次递增导致下一轮重复审批。
   * 任一步确认失败时降级为完整停机屏障并撤销会话授权。
   */
  private async releaseTurnKeepingSessionGrant(context: SessionContext, turnId: string): Promise<void> {
    const canKeep = Boolean(
      context.binding?.turnId === turnId &&
      context.binding.mode === 'background' &&
      !context.stoppedTurnIds.has(turnId) &&
      this.validSessionGrant(context) &&
      this.helperRunning &&
      this.bridge &&
      this.lock.inFlightCount === 0,
    );
    if (!canKeep) {
      await this.releaseLease(context, 'not_bound', '', true);
      return;
    }
    this.interruptSession(context);
    try {
      const ping = wirePingResultSchema.parse(
        await this.call(DESKTOP_RPC_METHODS.ping, {}, { timeoutMs: 3000 }));
      if (ping.inFlight === 0 && this.lock.inFlightCount === 0 && this.lock.phaseState === 'stopping') {
        this.lock.confirmStop();
        context.binding = undefined;
        context.latest = undefined;
        context.base = undefined;
        context.reads.clear();
        this.frames.releaseSession(context.sessionId);
        this.setPhase(context, 'idle', null);
        return;
      }
    } catch {
      // ping 失败无法确认状态：降级完整停机屏障并撤销会话授权。
    }
    context.sessionGrant = undefined;
    await this.barrier();
  }

  /** 轮次结束、取消、Agent 切换或令牌撤销时调用：立即冻结旧租约并取消待审批/待执行动作。 */
  settleTurn(sessionId: string, turnId: string): Promise<void> {
    const context = this.contexts.get(sessionId);
    if (!context) return Promise.resolve();
    context.notifiedMissingPermissions.delete(turnId);
    context.turnFailureCounts.delete(turnId);
    const hasBinding = context.binding?.turnId === turnId;
    const hasPending = context.pendingApprovalTurnId === turnId;
    const hasHandoff = context.handoff?.turnId === turnId;
    if (!hasBinding) {
      if (hasPending || hasHandoff) this.interruptSession(context);
      return Promise.resolve();
    }
    const keepGrant = Boolean(
      context.binding?.mode === 'background' &&
      !context.stoppedTurnIds.has(turnId) &&
      this.validSessionGrant(context),
    );
    // 先同步中止待审批并冻结派发，再排入队列等待确认收尾。
    this.interruptSession(context);
    return this.run(sessionId, async current => {
      if (current.binding?.turnId !== turnId) return;
      if (keepGrant) await this.releaseTurnKeepingSessionGrant(current, turnId);
      else await this.releaseLease(current, 'not_bound', '', false);
    }).catch(() => {});
  }

  /** 会话删除：立即中断待审批，再撤销授权、释放帧并停止交互。 */
  releaseSession(sessionId: string): Promise<void> {
    const context = this.contexts.get(sessionId);
    if (!context) return Promise.resolve();
    context.sessionGrant = undefined;
    this.interruptSession(context);
    return this.run(sessionId, async current => {
      await this.releaseLease(current, 'not_bound', '', true);
    }).then(() => {
      this.contexts.delete(sessionId);
      this.frames.releaseSession(sessionId);
    }).catch(() => { this.contexts.delete(sessionId); });
  }

  /** 用户主动撤销单会话的电脑操作授权：清空会话授权并停止当前交互。 */
  revokeSession(sessionId: string): Promise<DesktopPublicState> {
    const context = this.contexts.get(sessionId);
    if (!context) return Promise.resolve(this.publicState(sessionId));
    const revoked = context.binding ?? context.sessionGrant;
    if (revoked) {
      this.recordAuth('grant_revoked', 'user_revoked', revoked.taskId, revoked.identity, revoked, null,
        undefined, '用户主动撤销本会话电脑操作授权');
    }
    context.sessionGrant = undefined;
    this.markTurnStopped(context, context.binding?.turnId);
    this.markTurnStopped(context, context.pendingApprovalTurnId);
    this.markTurnStopped(context, context.handoff?.turnId);
    this.interruptSession(context);
    return this.run(sessionId, async current => {
      current.sessionGrant = undefined;
      if (this.lock.ownedBy(current.sessionId, current.binding?.turnId ?? '')) {
        await this.releaseLease(current, 'not_authorized', '已撤销本会话的电脑操作授权', true);
      } else {
        current.binding = undefined;
        current.latest = undefined;
        current.base = undefined;
        current.reads.clear();
        this.frames.releaseSession(current.sessionId);
        this.setPhase(current, 'idle', 'not_bound');
      }
      return this.publicState(sessionId);
    });
  }

  /** 用户主动停止当前电脑操作：立即中断待审批并冻结派发，撤销会话授权，不关闭用户的应用。 */
  stop(scope: DesktopScope, reason?: string): Promise<DesktopPublicState> {
    this.guard(scope);
    const context = this.contexts.get(scope.sessionId);
    if (context) {
      const revoked = context.binding ?? context.sessionGrant;
      if (revoked) {
        this.recordAuth('grant_revoked', 'user_stopped', revoked.taskId, revoked.identity, revoked, null,
          undefined, '用户主动停止电脑操作');
      }
      context.sessionGrant = undefined;
      this.markTurnStopped(context, scope.turnId);
      this.interruptSession(context);
    }
    return this.run(scope.sessionId, async current => {
      await this.releaseLease(current, 'not_bound', reason ? '用户已停止电脑操作' : '', true);
      return this.publicState(scope.sessionId);
    });
  }

  /** 设置页或状态条按会话停止：立即中断待审批并停掉该会话操作；这是用户的直接操作，不需要轮次身份。 */
  stopSession(sessionId: string, reason: string): Promise<DesktopPublicState> {
    const context = this.contexts.get(sessionId);
    if (!context) return Promise.resolve(this.publicState(sessionId));
    const revoked = context.binding ?? context.sessionGrant;
    if (revoked) {
      this.recordAuth('grant_revoked', 'user_stopped', revoked.taskId, revoked.identity, revoked, null,
        undefined, reason || '用户主动停止电脑操作');
    }
    context.sessionGrant = undefined;
    this.markTurnStopped(context, context.binding?.turnId);
    this.markTurnStopped(context, context.pendingApprovalTurnId);
    this.markTurnStopped(context, context.handoff?.turnId);
    this.interruptSession(context);
    return this.run(sessionId, async current => {
      await this.releaseLease(current, 'not_bound', reason, true);
      return this.publicState(sessionId);
    });
  }

  /** 设置页的停止入口：先同步中断所有待审批，再逐个完成停机屏障。 */
  async stopAll(reason: string): Promise<{ stopped: number }> {
    let stopped = 0;
    const targets: SessionContext[] = [];
    for (const context of [...this.contexts.values()]) {
      const hasGrant = Boolean(context.sessionGrant);
      const hasPending = Boolean(context.pendingApprovalTurnId || context.handoff);
      const hasLease = this.lock.ownedBy(context.sessionId, context.binding?.turnId ?? '');
      if (hasGrant || hasPending || hasLease) {
        context.sessionGrant = undefined;
        this.markTurnStopped(context, context.binding?.turnId);
        this.markTurnStopped(context, context.pendingApprovalTurnId);
        this.markTurnStopped(context, context.handoff?.turnId);
        this.interruptSession(context);
        targets.push(context);
      }
    }
    for (const context of targets) {
      if (this.lock.ownedBy(context.sessionId, context.binding?.turnId ?? '')) {
        await this.releaseLease(context, 'not_bound', reason, true).catch(() => {});
      }
      stopped += 1;
    }
    if (stopped === 0 && this.lock.phaseState === 'active') {
      this.lock.beginStop();
      await this.barrier();
    }
    return { stopped };
  }

  /** 用户确认桌面状态后解除隔离；之后仍需重新授权才能操作。 */
  acknowledgeQuarantine(): boolean {
    const origin = this.lock.acknowledge();
    if (!origin) return false;
    const context = this.contexts.get(origin.sessionId);
    if (context) {
      context.binding = undefined;
      context.latest = undefined;
      context.base = undefined;
      this.setPhase(context, 'idle', 'not_bound');
    }
    return true;
  }

  /** 清除全部授权：所有会话的绑定、租约、帧与待审批一起失效。 */
  async revokeAll(): Promise<void> {
    for (const context of [...this.contexts.values()]) {
      const revoked = context.binding ?? context.sessionGrant;
      if (revoked) {
        this.recordAuth('grant_revoked', 'revoke_all', revoked.taskId, revoked.identity, revoked, null,
          undefined, '清除全部电脑操作授权');
      }
      context.approvalAbort.abort();
      context.approvalAbort = new AbortController();
      context.handoff?.finish('cancel');
      if (this.lock.ownedBy(context.sessionId, context.binding?.turnId ?? '')) {
        await this.releaseLease(context, 'not_authorized', '授权已被清除').catch(() => {});
      }
      context.sessionGrant = undefined;
      context.binding = undefined;
      context.latest = undefined;
      context.base = undefined;
      context.reads.clear();
      this.frames.releaseSession(context.sessionId);
      this.setPhase(context, 'idle', 'not_bound');
    }
    this.targets.clear();
    await this.shutdownHelper();
  }

  private async shutdownHelper(): Promise<void> {
    if (!this.bridge || !this.helperRunning) return;
    this.helperRunning = false;
    this.lastPermissions = null;
    try { await this.bridge.stop(); } catch { /* 崩溃的 helper 由驱动层负责清理 */ }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.unsubscribe?.();
    for (const context of [...this.contexts.values()]) {
      context.approvalAbort.abort();
      context.handoff?.finish('cancel');
    }
    // 先等在途操作退出队列，再逐个释放租约；无法确认的停机保持隔离，不伪造释放。
    await Promise.allSettled([...this.contexts.values()].map(context => context.queue));
    for (const context of [...this.contexts.values()]) {
      await this.releaseLease(context, 'not_bound', '').catch(() => {});
    }
    this.frames.clear();
    this.contexts.clear();
    await this.shutdownHelper();
    this.lock.acknowledge();
  }

  // ---------- 授权 ----------

  private guard(scope: DesktopScope): SessionContext {
    if (scope.applicant !== 'user_turn') throw desktopError('worker_forbidden');
    scope.signal.throwIfAborted();
    if (!scope.active()) throw desktopError('not_authorized', '当前轮次已结束或不再是活跃的用户会话');
    if (!this.config().enabled) throw desktopError('disabled');
    const context = this.context(scope.sessionId);
    if (context.stoppedTurnIds.has(scope.turnId)) {
      throw desktopError('cancelled', '本轮电脑操作已停止，不再继续执行；如需继续请在新一轮对话中重新指示');
    }
    return context;
  }

  private assertReady(scope: DesktopScope, context: SessionContext): DesktopBinding {
    const { binding } = context;
    if (!binding) throw desktopError('not_bound');
    if (binding.sessionId !== scope.sessionId || binding.turnId !== scope.turnId) throw desktopError('grant_expired');
    if (bindingExpired(binding)) throw desktopError('grant_expired');
    if (context.handoff) throw desktopError('handoff_pending', context.handoff.reason);
    if (this.lock.quarantined) throw desktopError('lease_quarantined');
    if (!this.lock.ownedBy(scope.sessionId, scope.turnId) || this.lock.frozen) throw desktopError('lease_lost');
    if (this.driver && binding.driverGeneration !== this.driver.driverGeneration) {
      throw desktopError('lease_lost', '电脑操作原生驱动已重启，请重新绑定窗口并确认');
    }
    const targetFingerprint = operationFingerprint('desktop_target', `${binding.identity.appId}:${binding.identity.nativeWindowId}`);
    if (this.denials?.wasDeniedInTurn(scope.sessionId, scope.turnId, targetFingerprint)) {
      this.recordAuth('request_blocked', 'target_denied', binding.taskId, binding.identity, binding, null,
        undefined, '用户已在本轮拒绝该窗口授权，不能继续操作');
      throw desktopError('approval_denied', '该窗口授权已被用户拒绝，不能继续操作或改用其他工具');
    }
    return binding;
  }

  /** 计算当前绑定此刻实际生效的确认级别：必须同时满足签发为 window_once、非 drive 且会话仍处于 full；任一收紧立即回落 strict。 */
  private effectiveActionGrant(binding: DesktopBinding): DesktopActionGrantLevel {
    return binding.mode !== 'drive'
      && binding.actionGrant === 'window_once'
      && this.sessionPermissionMode(binding.sessionId) === 'full'
      ? 'window_once'
      : 'strict';
  }

  private sessionPermissionMode(sessionId: string): 'standard' | 'workspace' | 'full' {
    try {
      const mode = this.store.session(sessionId).permissionMode;
      return mode === 'full' || mode === 'workspace' ? mode : 'standard';
    } catch {
      return 'standard';
    }
  }

  private async approve(scope: DesktopScope, context: SessionContext, request: {
    toolName: GateToolName; commandOrPath: string; title: string; detail: string;
    guardrailReason?: string; riskLevel?: 'L2' | 'L3'; allowSession?: boolean; sessionGrantLabel?: string;
    targetIdentity?: DesktopWindowIdentity;
    /** 稳定触发原因码，用于脱敏授权诊断。 */
    triggerReason: string;
    taskId?: string;
    effectiveGrant?: DesktopBinding | DesktopSessionGrant | null;
    requested?: DesktopAuthorizationDiagnostic['requested'];
    /** 用户拒绝窗口级授权或追加范围时，同轮禁止继续绑定/使用该目标，防止改用其他工具重试规避。 */
    denyTargetOnReject?: boolean;
  }): Promise<'allow_once' | 'allow_session'> {
    const session = this.store.session(scope.sessionId);
    const taskId = request.taskId ?? context.binding?.taskId ?? context.sessionGrant?.taskId ?? '-';
    const effectiveGrant = request.effectiveGrant === null ? undefined : request.effectiveGrant ?? context.binding;
    const fingerprint = operationFingerprint(request.toolName, request.commandOrPath);
    const targetFingerprint = request.targetIdentity
      ? operationFingerprint('desktop_target', `${request.targetIdentity.appId}:${request.targetIdentity.nativeWindowId}`)
      : undefined;
    if (this.denials?.wasDeniedInTurn(scope.sessionId, scope.turnId, fingerprint) ||
        (request.denyTargetOnReject && targetFingerprint && this.denials?.wasDeniedInTurn(scope.sessionId, scope.turnId, targetFingerprint))) {
      this.recordAuth('request_blocked', request.triggerReason, taskId, request.targetIdentity, effectiveGrant, request.requested ?? null, undefined, '用户已在本轮拒绝该授权');
      throw desktopError('approval_denied');
    }
    const approvalSignal = context.approvalAbort.signal;
    const signal = AbortSignal.any([scope.signal, approvalSignal]);
    context.pendingApprovalTurnId = scope.turnId;
    this.recordAuth('approval_requested', request.triggerReason, taskId, request.targetIdentity, effectiveGrant, request.requested ?? null);
    const riskLevel = request.riskLevel ?? 'L3';
    const allowSession = riskLevel === 'L2' && request.allowSession === true;
    const waiting = this.gate.waitDecision({
      sessionId: session.id, turnId: scope.turnId, workspaceId: session.workspaceId,
      callId: randomUUID(), toolName: request.toolName, riskLevel, commandOrPath: request.commandOrPath,
      // 桌面授权始终不受完整访问模式自动放行；仅常规 background 绑定可由用户选择「当前会话允许常规操作」。
      permissionMode: 'standard', requireApproval: true,
      guardrail: allowSession ? 'none' : 'force_confirm', allowSession,
      ...(allowSession && request.sessionGrantLabel ? { sessionGrantLabel: request.sessionGrantLabel } : {}),
      ...(request.guardrailReason ? { guardrailReason: request.guardrailReason } : {}),
      approvalTitle: request.title, approvalDetail: request.detail,
    }, signal, { rejectOnTimeout: true }, scope.timing?.onPending);
    // 审批卡确实弹出过（而不是被自动放行）且用户拒绝时，登记到同轮拒绝事实。
    const shown = this.gate.hasPendingTurn(scope.sessionId, scope.turnId);
    let decision: 'allow_once' | 'allow_session' | 'reject';
    try {
      decision = await waiting;
    } catch (error) {
      if (approvalSignal.aborted || scope.signal.aborted) throw desktopError('cancelled');
      throw error;
    } finally {
      if (context.pendingApprovalTurnId === scope.turnId) context.pendingApprovalTurnId = undefined;
    }
    this.recordAuth('approval_decided', request.triggerReason, taskId, request.targetIdentity, effectiveGrant, request.requested ?? null,
      shown ? decision : 'not_shown');
    if (shown && decision === 'reject') {
      this.denials?.noteDeniedOperation(scope.sessionId, scope.turnId, fingerprint);
      if (request.denyTargetOnReject && targetFingerprint) {
        this.denials?.noteDeniedOperation(scope.sessionId, scope.turnId, targetFingerprint);
      }
    }
    if (decision === 'reject') throw desktopError('approval_denied');
    scope.signal.throwIfAborted();
    return decision;
  }

  /** 翻页是单独的界面状态变更：每次翻页都走 PermissionGate 强确认，不进入会话级放行。 */
  private async pageTurnApproval(scope: DesktopScope, context: SessionContext): Promise<void> {
    const session = this.store.session(scope.sessionId);
    const commandOrPath = '电脑操作 · 翻页读取';
    const binding = context.binding;
    const taskId = binding?.taskId ?? context.sessionGrant?.taskId ?? '-';
    const taskGrant = binding ?? context.sessionGrant;
    const requested = {
      capabilities: ['read', 'paginate'] as DesktopCapability[],
      ...(binding ? { mode: binding.mode } : {}),
    };
    const fingerprint = operationFingerprint('desktop_read', commandOrPath);
    if (this.denials?.wasDeniedInTurn(scope.sessionId, scope.turnId, fingerprint)) {
      this.recordAuth('request_blocked', 'paginate_turn', taskId, binding?.identity, taskGrant, requested,
        undefined, '用户已在本轮拒绝翻页读取');
      throw desktopError('approval_denied');
    }
    const approvalSignal = context.approvalAbort.signal;
    context.pendingApprovalTurnId = scope.turnId;
    this.recordAuth('approval_requested', 'paginate_turn', taskId, binding?.identity, taskGrant, requested);
    const waiting = this.gate.wait({
      sessionId: session.id, turnId: scope.turnId, workspaceId: session.workspaceId,
      callId: randomUUID(), toolName: 'desktop_read', riskLevel: 'L3', commandOrPath,
      permissionMode: 'standard', requireApproval: true, guardrail: 'force_confirm', allowSession: false,
      guardrailReason: '翻页会改变界面滚动状态，需要确认',
      approvalTitle: '允许电脑操作翻页读取？', approvalDetail: '将在已授权的窗口内滚动或翻页以继续读取；不点击、不提交任何内容。',
    }, AbortSignal.any([scope.signal, approvalSignal]), { rejectOnTimeout: true }, scope.timing?.onPending);
    const shown = this.gate.hasPendingTurn(scope.sessionId, scope.turnId);
    let approved: boolean;
    try {
      approved = await waiting;
    } catch (error) {
      if (approvalSignal.aborted || scope.signal.aborted) throw desktopError('cancelled');
      throw error;
    } finally {
      if (context.pendingApprovalTurnId === scope.turnId) context.pendingApprovalTurnId = undefined;
    }
    this.recordAuth('approval_decided', 'paginate_turn', taskId, binding?.identity, taskGrant, requested,
      shown ? (approved ? 'allow_once' : 'reject') : 'not_shown');
    if (shown && !approved) {
      this.denials?.noteDeniedOperation(scope.sessionId, scope.turnId, fingerprint);
    }
    if (!approved) throw desktopError('approval_denied');
    scope.signal.throwIfAborted();
  }

  /** 当 window_once 下操作超出当前任务已批准的常规动作范围时，集中确认一次并并入任务范围。 */
  private async approveTaskScopeExpansion(
    scope: DesktopScope,
    context: SessionContext,
    binding: DesktopBinding,
    missingCategories: readonly DesktopTaskActionCategory[],
    purposes: string,
    toolName: GateToolName,
  ): Promise<void> {
    const missing = sortDesktopTaskActions(missingCategories);
    if (!missing.length) return;
    const missingLabels = formatDesktopTaskActions(missing);
    const currentLabels = formatDesktopTaskActions(binding.taskScope.allowedActions);
    const mergedActions = sortDesktopTaskActions([...binding.taskScope.allowedActions, ...missing]);
    const target = `应用：${binding.identity.appName} ｜ 窗口：${binding.identity.title.slice(0, 120)} ｜ 追加：${missingLabels}`;
    try {
      await this.approve(scope, context, {
        toolName,
        commandOrPath: target,
        title: '允许追加本任务窗口的动作范围？',
        detail: `当前已批准范围：${currentLabels}。\n`
          + `本次新增范围：${missingLabels}${purposes ? `（触发操作：${purposes}）` : ''}。\n`
          + `原因：任务「${binding.taskScope.summary}」请求超出当前已批准类别的常规动作，需集中确认一次。\n`
          + '批准后将一次性并入当前任务/本轮授权范围，本任务后续同类常规操作不再重复弹窗，不自动延续到后续新任务；支付、对外发送、删除等高后果操作仍会单独确认。',
        riskLevel: 'L2',
        allowSession: false,
        guardrailReason: '操作超出当前已批准的任务动作范围，需要集中确认追加',
        targetIdentity: binding.identity,
        triggerReason: 'action_scope_expansion',
        taskId: binding.taskId,
        effectiveGrant: binding,
        requested: { capabilities: [...binding.capabilities], mode: binding.mode, allowedActions: mergedActions },
        denyTargetOnReject: true,
      });
    } catch (error) {
      if (error instanceof DesktopError && error.desktopCode === 'approval_denied') {
        // 用户拒绝追加授权范围：立即停止当前绑定，不能改换工具或重新绑定绕过。
        this.recordAuth('grant_revoked', 'action_scope_expansion', binding.taskId, binding.identity, binding,
          { capabilities: [...binding.capabilities], mode: binding.mode, allowedActions: mergedActions },
          undefined, '用户拒绝了追加动作范围，当前窗口交互随即停止');
        await this.releaseLease(context, 'not_authorized', '用户拒绝了追加授权范围', true).catch(() => {});
      }
      throw error;
    }
    await this.verifyWindow(binding.identity, scope.signal);
    // 仅本次批准的追加范围只写入当前轮次 binding，绝不污染 sessionGrant 基线。
    binding.taskScope = { summary: binding.taskScope.summary, allowedActions: mergedActions };
    this.recordAuth('grant_expanded', 'action_scope_expansion', binding.taskId, binding.identity, binding, null, undefined, '追加任务动作范围');
    this.emit(context);
  }

  /** 请求 helper 确认目标窗口此刻仍然是同一个窗口，并在身份一致时同步最新窗口标题（适应页面正常跳转）。 */
  private async verifyWindow(
    identity: DesktopWindowIdentity,
    signal?: AbortSignal,
    context?: SessionContext,
    reuseWithinMs = 0,
  ): Promise<DesktopWindowIdentity> {
    const identityKey = `${identity.pid}:${identity.nativeWindowId}:${identity.windowEpoch}`;
    if (reuseWithinMs > 0 && context?.lastVerified?.key === identityKey && Date.now() - context.lastVerified.at <= reuseWithinMs) {
      return identity;
    }
    const result = wireVerifyWindowResultSchema.parse(
      await this.call(DESKTOP_RPC_METHODS.verifyWindow, { window: identity }, { signal }));
    if (!result.ok || !result.window) {
      throw desktopError(result.reason === 'not_found' ? 'target_not_found' : 'target_changed');
    }
    if (!sameWindow(result.window, identity)) throw desktopError('target_changed');
    if (context) context.lastVerified = { key: identityKey, at: Date.now() };
    // 同步页面导航后的最新窗口标题，避免旧标题残留。
    if (result.window.title && result.window.title !== identity.title) {
      identity.title = result.window.title;
      if (context?.sessionGrant && sameWindow(context.sessionGrant.identity, identity)) {
        context.sessionGrant.identity.title = result.window.title;
      }
    }
    return result.window;
  }

  /**
   * 绑定或扩大绑定。首次绑定与扩大范围都走 PermissionGate：
   * - 常规 background 绑定可由用户选择「仅本次」或「当前会话允许常规操作」；
   * - 同一会话、同一窗口、同一范围内且驱动代次未变、未过期的会话授权可跨轮免重复弹卡；
   * - drive 真实键鼠、扩大范围、切换目标、窗口变化、驱动重启或撤销后必须重新验证授权。
   */
  private async bind(scope: DesktopScope, context: SessionContext, input: {
    windowBindingId?: string; targetRef?: string; requested?: DesktopScopeInput; needs: readonly DesktopCapability[];
    toolName: GateToolName; signal: AbortSignal;
  }): Promise<DesktopBinding> {
    const existing = context.binding;
    const savedGrant = this.validSessionGrant(context);
    if (input.windowBindingId !== undefined &&
        existing?.windowBindingId !== input.windowBindingId &&
        savedGrant?.windowBindingId !== input.windowBindingId) {
      throw desktopError('not_bound');
    }
    const targetRecord = input.targetRef ? this.targets.resolve(input.targetRef) : undefined;
    if (input.targetRef && !targetRecord) throw desktopError('target_not_found');
    const requestedActions = input.requested?.allowedActions;
    const rawSummary = input.requested?.taskSummary?.trim().replace(/\s+/gu, ' ').slice(0, 200);
    const requestedSummary = rawSummary || undefined;
    const impliedCapabilities: DesktopCapability[] = [];
    if (requestedActions?.includes('paginate')) impliedCapabilities.push('paginate');
    if (requestedActions?.some(action => action === 'form_edit' || action === 'navigate' || action === 'save')) {
      impliedCapabilities.push('act');
    }
    const requestedCore = [...new Set([...(input.requested?.capabilities ?? []), ...impliedCapabilities, ...input.needs, 'read' as const])];
    const capabilityOrder: readonly DesktopCapability[] = ['read', 'act', 'paginate', 'vision', 'coordinate'];
    const sortCapabilities = (caps: Iterable<DesktopCapability>) => {
      const set = new Set(caps);
      return capabilityOrder.filter(cap => set.has(cap));
    };
    const requested = sortCapabilities(requestedCore);
    const mode: DesktopMode = input.requested?.mode ?? existing?.mode ?? savedGrant?.mode ?? 'background';
    // 同轮同窗口的绑定只要未过期就继续沿用：模型每次生成的 taskSummary 文案不是宿主任务身份。
    const sameTurnBinding = existing && existing.sessionId === scope.sessionId && existing.turnId === scope.turnId && !bindingExpired(existing)
      ? existing : undefined;
    const targetDenied = (identity: DesktopWindowIdentity) => Boolean(
      this.denials?.wasDeniedInTurn(
        scope.sessionId, scope.turnId,
        operationFingerprint('desktop_target', `${identity.appId}:${identity.nativeWindowId}`),
      ),
    );
    const targetMatches = !targetRecord || !sameTurnBinding || sameWindow(targetRecord.identity, sameTurnBinding.identity);
    const covered = Boolean(sameTurnBinding && targetMatches &&
      requested.every(capability => sameTurnBinding!.capabilities.includes(capability)) &&
      mode === sameTurnBinding!.mode &&
      taskScopeCoversActions(sameTurnBinding!.taskScope, requestedActions));
    if (sameTurnBinding && covered) {
      const requestedScope = {
        capabilities: requested,
        mode,
        ...(requestedActions ? { allowedActions: [...requestedActions] } : {}),
      };
      if (targetDenied(sameTurnBinding.identity)) {
        this.recordAuth('request_blocked', 'target_denied', sameTurnBinding.taskId, sameTurnBinding.identity,
          sameTurnBinding, requestedScope, undefined, '用户已在本轮拒绝该窗口授权');
        throw desktopError('approval_denied');
      }
      const summaryChanged = Boolean(requestedSummary && requestedSummary !== sameTurnBinding.taskScope.summary);
      this.recordAuth('grant_reused', summaryChanged ? 'same_turn_task_description_changed' : 'same_turn_scope_covered',
        sameTurnBinding.taskId, sameTurnBinding.identity, sameTurnBinding, requestedScope, undefined,
        summaryChanged ? '任务描述变化未超出已批准范围，复用宿主任务授权且不覆盖原任务目的' : '请求范围已被当前任务授权覆盖');
      return sameTurnBinding;
    }
    // 先看租约是否可用，再决定要不要打扰用户。
    if (this.lock.quarantined) throw desktopError('lease_quarantined');
    if (this.lock.phaseState === 'stopping') throw desktopError('lease_busy');
    const occupied = this.lock.occupiedBy(scope.sessionId, scope.turnId);
    if (occupied) {
      if (occupied.sessionId !== scope.sessionId) throw desktopError('lease_busy');
      // 同一会话上一轮的租约还没释放（轮次结束的停机屏障尚未完成）：先释放，再申请新一轮授权。
      this.lock.beginStop();
      await this.barrier();
      if (this.lock.phaseState !== 'idle') throw desktopError('lease_quarantined');
    }
    let identity: DesktopWindowIdentity;
    let expansion = false;
    let reusingSessionGrant = false;
    let baseForExpansion: DesktopBinding | DesktopSessionGrant | undefined;
    const requestedCoveredBy = (base: DesktopBinding | DesktopSessionGrant) =>
      mode === base.mode &&
      requested.every(capability => base.capabilities.includes(capability)) &&
      taskScopeCoversActions(base.taskScope, requestedActions);
    if (targetRecord) {
      identity = targetRecord.identity;
      if (isDesktopSensitiveApp(identity.appId)) throw desktopError('sensitive_target');
      if (sameTurnBinding && sameWindow(sameTurnBinding.identity, identity)) {
        expansion = !requestedCoveredBy(sameTurnBinding);
        if (expansion) baseForExpansion = sameTurnBinding;
      } else if (savedGrant && sameWindow(savedGrant.identity, identity)) {
        if (requestedCoveredBy(savedGrant)) reusingSessionGrant = true;
        else {
          expansion = true;
          baseForExpansion = savedGrant;
        }
      }
    } else if (sameTurnBinding) {
      identity = sameTurnBinding.identity;
      expansion = !requestedCoveredBy(sameTurnBinding);
      if (expansion) baseForExpansion = sameTurnBinding;
    } else if (savedGrant && (input.windowBindingId === undefined || input.windowBindingId === savedGrant.windowBindingId)) {
      identity = savedGrant.identity;
      if (requestedCoveredBy(savedGrant)) reusingSessionGrant = true;
      else {
        expansion = true;
        baseForExpansion = savedGrant;
      }
    } else if (existing) {
      // 仅本轮授权已随上一轮结束：在新一轮必须重新确认。
      throw desktopError('grant_expired');
    } else {
      throw desktopError('not_bound');
    }
    // 扩大范围时必须保留已批准能力，只做并集；任何新增能力都需要用户明确批准。
    const effectiveCapabilities = expansion && baseForExpansion
      ? sortCapabilities([...baseForExpansion.capabilities, ...requested])
      : requested;
    // 任务级浏览器路由硬校验：锁定工作浏览器或特定本机浏览器品牌时，禁止擅自切换。
    const routeBlock = checkDesktopBrowserTargetAllowed(scope.browserRoute, identity);
    if (routeBlock) throw desktopError('action_blocked', routeBlock);
    // 同轮工作浏览器操作被拒后，禁止改用真实桌面浏览器继续执行。
    if (isDesktopBrowserApp(identity.appId) &&
        this.denials?.wasDeniedInTurn(scope.sessionId, scope.turnId, operationFingerprint('browser_denied', 'web'))) {
      throw desktopError('approval_denied', '本轮网页操作已被用户拒绝，禁止改用真实桌面浏览器继续执行');
    }
    // 同轮已明确拒绝该窗口目标时，不再重复弹出审批卡。
    const targetDeniedFp = operationFingerprint('desktop_target', `${identity.appId}:${identity.nativeWindowId}`);
    if (this.denials?.wasDeniedInTurn(scope.sessionId, scope.turnId, targetDeniedFp)) {
      throw desktopError('approval_denied');
    }
    if (!atLeast(this.stage(), 'm2') && effectiveCapabilities.includes('paginate')) {
      throw desktopError('capability_insufficient', '当前阶段未开放跨页读取');
    }
    if (!atLeast(this.stage(), 'm3') && (effectiveCapabilities.includes('vision') || effectiveCapabilities.includes('coordinate'))) {
      throw desktopError('capability_insufficient', '当前阶段未开放视觉辅助');
    }
    const info = await this.ensureDriver(input.signal);
    const permissions = wirePermissionsResultSchema.parse(
      await this.call(DESKTOP_RPC_METHODS.permissions, {}, { signal: input.signal }));
    this.lastPermissions = permissions;
    if (permissions.accessibility !== true) {
      this.reportMissingPermission(
        context, scope.turnId, 'accessibility',
        '缺少系统「辅助功能」权限，无法读取或操作桌面窗口；请在系统设置中授权后重试',
      );
    }
    if (effectiveCapabilities.includes('vision') && permissions.screenRecording !== true) {
      this.reportMissingPermission(
        context, scope.turnId, 'screenRecording',
        '缺少系统「屏幕录制」权限，无法截取目标窗口；请在系统设置中授权后重试',
      );
    }
    if ((mode === 'drive' || effectiveCapabilities.includes('coordinate')) && (!info.capabilities.inputGuard || permissions.inputObservation !== true)) {
      const message = '缺少系统「输入监听」权限或输入守卫不可用，无法可靠区分用户输入，禁止真实键鼠';
      if (permissions.inputObservation !== true) {
        let seen = context.notifiedMissingPermissions.get(scope.turnId);
        if (!seen) {
          seen = new Set();
          context.notifiedMissingPermissions.set(scope.turnId, seen);
        }
        if (!seen.has('inputObservation')) {
          seen.add('inputObservation');
          context.missingPermission = 'inputObservation';
          this.setPhase(context, 'idle', 'permission_missing', message);
        }
      }
      throw desktopError('mode_not_granted', message);
    }
    context.missingPermission = null;
    context.notifiedMissingPermissions.delete(scope.turnId);
    // 复用会话授权前仍要重新核验窗口真实身份与驱动代次；不一致立即失效并拒绝。
    try {
      await this.verifyWindow(identity, input.signal);
    } catch (error) {
      if (reusingSessionGrant || (savedGrant && baseForExpansion === savedGrant)) {
        context.sessionGrant = undefined;
        this.recordAuth('grant_invalidated', 'window_verification_failed',
          savedGrant?.taskId ?? existing?.taskId ?? '-', identity, savedGrant, null, undefined,
          '窗口身份核验失败，会话授权立即失效');
      }
      throw error;
    }
    if (reusingSessionGrant && savedGrant && savedGrant.driverGeneration === info.driverGeneration && !grantExpired(savedGrant.expiresAt)) {
      if (scope.signal.aborted || !scope.active()) throw desktopError('cancelled');
      const holder = this.lock.acquire({
        sessionId: scope.sessionId, turnId: scope.turnId,
        windowBindingId: savedGrant.windowBindingId, appName: identity.appName,
        title: identity.title.slice(0, 256), mode: savedGrant.mode,
      });
      if (!holder) throw desktopError(this.lock.quarantined ? 'lease_quarantined' : 'lease_busy');
      context.binding = {
        windowBindingId: holder.windowBindingId, taskId: savedGrant.taskId,
        sessionId: scope.sessionId, turnId: scope.turnId, identity,
        capabilities: [...savedGrant.capabilities], mode: savedGrant.mode, grantScope: 'session',
        // 复用用户明确授予的会话基线（不继承上一任务仅本次批准的追加范围），并记录当前新任务目标。
        actionGrant: savedGrant.actionGrant,
        taskScope: {
          summary: requestedSummary || savedGrant.taskScope.summary,
          allowedActions: [...savedGrant.taskScope.allowedActions],
        },
        grantEpoch: (existing?.grantEpoch ?? 0) + 1, driverGeneration: info.driverGeneration,
        grantedAt: savedGrant.grantedAt, expiresAt: savedGrant.expiresAt,
        authorizedVisionDestinations: new Set(),
      };
      context.latest = undefined;
      context.base = undefined;
      context.reads.clear();
      context.lastSemanticFailure = undefined;
      context.semanticInsufficientObserved = false;
      context.lastLocate = undefined;
      this.frames.releaseBinding(context.binding.windowBindingId);
      this.setPhase(context, 'idle', null);
      const summaryChanged = Boolean(requestedSummary && requestedSummary !== savedGrant.taskScope.summary);
      this.recordAuth('grant_reused', summaryChanged ? 'cross_turn_session_grant_reused' : 'cross_turn_session_grant_reused_unchanged',
        savedGrant.taskId, identity, context.binding,
        { capabilities: requested, mode, ...(requestedActions ? { allowedActions: [...requestedActions] } : {}) },
        undefined, summaryChanged ? '新轮任务描述在既有会话授权范围内，复用会话基线' : '复用用户明确授予的会话基线');
      return context.binding;
    }
    if (reusingSessionGrant) {
      context.sessionGrant = undefined;
      this.recordAuth('grant_invalidated',
        savedGrant && grantExpired(savedGrant.expiresAt) ? 'session_grant_expired' : 'driver_generation_changed',
        savedGrant?.taskId ?? existing?.taskId ?? '-', identity, savedGrant, null, undefined, '复用前会话授权已失效');
    }
    const isDrive = mode === 'drive' || effectiveCapabilities.includes('coordinate');
    const allowSession = !isDrive && mode === 'background';
    const hasAct = effectiveCapabilities.some(capability => capability === 'act' || capability === 'coordinate');
    const hasPaginate = effectiveCapabilities.includes('paginate');
    const hasVision = effectiveCapabilities.includes('vision');
    const permissionMode = this.sessionPermissionMode(scope.sessionId);
    const fullWindowOnce = permissionMode === 'full' && !isDrive && allowSession
      && (this.isAdaptive() || hasAct || hasPaginate);
    const preserveExistingSummary = Boolean(expansion && sameTurnBinding && baseForExpansion === sameTurnBinding);
    const nextTaskScope: DesktopTaskScope = normalizeDesktopTaskScope({
      capabilities: effectiveCapabilities,
      ...(baseForExpansion ? {
        previousCapabilities: baseForExpansion.capabilities,
        existing: baseForExpansion.taskScope,
      } : {}),
      taskSummary: preserveExistingSummary ? sameTurnBinding!.taskScope.summary : input.requested?.taskSummary,
      allowedActions: requestedActions,
    });
    const addedActions = baseForExpansion
      ? nextTaskScope.allowedActions.filter(action => !baseForExpansion.taskScope.allowedActions.includes(action))
      : [];
    const addedCapabilities = baseForExpansion
      ? effectiveCapabilities.filter(capability => !baseForExpansion!.capabilities.includes(capability))
      : [];
    const caps = effectiveCapabilities.map(capability => desktopCapabilityLabels[capability]).join('；');
    const dataDestination = !hasVision
      ? '仅读取当前窗口控件文本与结构用于本次对话，不截屏，不发送画面给视觉模型或第三方服务。'
      : (() => {
          const visionStatus = this.resolveVisionStatus(scope.sessionId);
          const cfg = this.config();
          const parts: string[] = [];
          if (scope.channel === 'external') {
            parts.push(cfg.externalImageProjection ? '允许向外部 Agent 返回窗口局部截图' : '向外部 Agent 发送截图前仍会单独确认');
          } else {
            parts.push(cfg.sessionImageProjection ? '允许临时向当前会话模型提供窗口局部截图' : '向当前会话模型发送截图前仍会单独确认');
          }
          if (visionStatus.locateModel) {
            const preauthorized = visionStatus.source === 'override'
              ? this.isPreauthorizedOverrideVision(cfg, { ...visionStatus.locateModel, source: 'override' })
              : visionStatus.source === 'session'
                ? cfg.sessionImageProjection
                : false;
            parts.push(`视觉定位目标服务：${visionStatus.locateModel.modelId} · ${visionStatus.locateModel.providerName}${preauthorized ? '' : '（发送前单独确认）'}`);
          }
          return `${parts.join('；')}。密码框等敏感区域会自动遮罩。`;
        })();
    const targetKindLabel = isDesktopBrowserApp(identity.appId) ? '本机浏览器' : '桌面应用';
    const previousAllowedText = baseForExpansion
      ? formatDesktopTaskActions(baseForExpansion.taskScope.allowedActions)
      : undefined;
    const previousCapsText = baseForExpansion
      ? baseForExpansion.capabilities.map(capability => desktopCapabilityLabels[capability]).join('；')
      : undefined;
    const taskScopeLines = [
      `目标类型：${targetKindLabel}`,
      `目标应用：${identity.appName}（窗口：${identity.title.slice(0, 120)}）`,
      ...(previousAllowedText && previousCapsText
        ? [`当前已批准范围：${previousAllowedText}；当前能力：${previousCapsText}。`] : []),
      `任务目的：任务目标：${nextTaskScope.summary}`,
      `预期操作范围：允许动作范围：${formatDesktopTaskActions(nextTaskScope.allowedActions)}。${expansion ? '扩大后的能力范围：' : '能力明细：'}${caps}。模式：${desktopModeLabels[mode]}。`,
      ...(addedActions.length > 0 ? [`本次新增范围：${formatDesktopTaskActions(addedActions)}。`] : []),
      ...(addedCapabilities.length > 0
        ? [`本次新增能力：${addedCapabilities.map(capability => desktopCapabilityLabels[capability]).join('；')}。`] : []),
      `数据去向：${dataDestination}`,
    ];
    const target = `应用：${identity.appName} ｜ 窗口：${identity.title.slice(0, 120)}`;
    const title = isDrive
      ? '允许真实电脑操作（真实键鼠控制）？'
      : expansion
        ? (fullWindowOnce ? '允许扩大该窗口授权范围（一次确认本任务授权）？' : '允许扩大该应用窗口的授权范围？')
        : fullWindowOnce
          ? '允许真实电脑操作（一次确认本任务授权范围）？'
          : hasAct
            ? `允许在「${identity.appName}」读取并操作该窗口？`
            : `允许在「${identity.appName}」读取该窗口？`;
    const why = isDrive
      ? '当前操作需要控制真实键鼠，仅对本次轮次有效。'
      : '与隔离的「工作浏览器」不同，此请求将访问你的真实桌面应用窗口。';
    const validity = allowSession
      ? (fullWindowOnce
          ? '当前为完整访问模式：一次确认后，在已批准的窗口与任务范围内可直接读取、填写、导航、受控翻页与执行可逆操作，不会因切换工具重复询问；超出范围会集中说明追加；真实键鼠、敏感数据、截图发往新服务及支付/发送/删除等高后果操作仍会单独确认。可选「允许本次」（仅本轮有效）或「当前会话允许该窗口常规操作」（30 分钟内有效，随时可撤销）。'
          : '可选「允许本次」（仅本轮有效）或「当前会话允许常规操作」（同一窗口 30 分钟内免重复确认）。有后果的操作每次仍需单独确认。')
      : '本次授权仅对当前这一轮对话有效；有后果的操作每次仍需单独确认。';
    const sessionGrantLabel = fullWindowOnce ? '当前会话允许该窗口常规操作' : '当前会话允许常规操作';
    const triggerReason = expansion ? 'scope_expansion' : isDrive ? 'drive_bind' : 'initial_bind';
    const taskId = baseForExpansion?.taskId ?? newTaskId();
    const requestedScope = {
      capabilities: requested,
      mode,
      ...(requestedActions ? { allowedActions: [...requestedActions] } : {}),
    };
    let decision: 'allow_once' | 'allow_session';
    try {
      decision = await this.approve(scope, context, {
        toolName: input.toolName,
        commandOrPath: target,
        title,
        detail: [why, ...taskScopeLines, validity].join('\n'),
        riskLevel: allowSession ? 'L2' : 'L3',
        allowSession,
        ...(allowSession ? { sessionGrantLabel } : {}),
        ...(expansion ? { guardrailReason: '当前操作超出已批准的窗口授权范围，需要确认新增部分' }
          : isDrive ? { guardrailReason: '真实键鼠控制仅允许单次授权' } : {}),
        targetIdentity: identity,
        triggerReason,
        taskId,
        effectiveGrant: baseForExpansion ?? null,
        requested: requestedScope,
        denyTargetOnReject: true,
      });
    } catch (error) {
      if (error instanceof DesktopError && error.desktopCode === 'approval_denied' && sameTurnBinding) {
        // 用户拒绝授权或扩大范围：立即停止当前窗口交互，不能改用其他工具或重试规避。
        this.recordAuth('grant_revoked', triggerReason, sameTurnBinding.taskId, sameTurnBinding.identity,
          sameTurnBinding, requestedScope, undefined, '用户拒绝了授权或扩大范围请求');
        await this.releaseLease(context, 'not_authorized', '用户拒绝了电脑操作授权', true).catch(() => {});
      }
      throw error;
    }
    // 批准后、签发租约前再次核验身份：等待确认期间窗口可能已经关闭或被重建。
    await this.verifyWindow(identity, input.signal);
    if (scope.signal.aborted || !scope.active()) throw desktopError('cancelled');
    const grantScope: 'turn' | 'session' = decision === 'allow_session' && allowSession ? 'session' : 'turn';
    const reusedBindingId = existing && existing.sessionId === scope.sessionId && existing.turnId === scope.turnId
      ? existing.windowBindingId
      : (savedGrant && sameWindow(savedGrant.identity, identity) ? savedGrant.windowBindingId : newBindingId());
    const holder = this.lock.acquire({
      sessionId: scope.sessionId, turnId: scope.turnId,
      windowBindingId: reusedBindingId, appName: identity.appName,
      title: identity.title.slice(0, 256), mode,
    });
    if (!holder) throw desktopError(this.lock.quarantined ? 'lease_quarantined' : 'lease_busy');
    const actionGrant: DesktopActionGrantLevel = fullWindowOnce ? 'window_once' : 'strict';
    const frozenTaskScope: DesktopTaskScope = {
      summary: nextTaskScope.summary,
      allowedActions: [...nextTaskScope.allowedActions],
    };
    const grantedAt = new Date().toISOString();
    const expiresAt = grantScope === 'session' ? sessionGrantExpiry() : grantExpiry();
    context.binding = {
      windowBindingId: holder.windowBindingId, taskId, sessionId: scope.sessionId, turnId: scope.turnId, identity,
      capabilities: [...effectiveCapabilities], mode, grantScope, actionGrant, taskScope: frozenTaskScope,
      grantEpoch: (existing?.grantEpoch ?? 0) + 1, driverGeneration: info.driverGeneration, grantedAt, expiresAt,
      authorizedVisionDestinations: new Set(
        existing && sameWindow(existing.identity, identity) ? existing.authorizedVisionDestinations : [],
      ),
    };
    if (grantScope === 'session') {
      context.sessionGrant = {
        windowBindingId: holder.windowBindingId, taskId, sessionId: scope.sessionId, identity,
        capabilities: [...effectiveCapabilities], mode, actionGrant,
        taskScope: { summary: frozenTaskScope.summary, allowedActions: [...frozenTaskScope.allowedActions] },
        driverGeneration: info.driverGeneration, grantedAt, expiresAt,
      };
    } else if (savedGrant && !sameWindow(savedGrant.identity, identity)) {
      // 用户对另一窗口选择「仅本次」时，清除旧窗口的会话授权，保持单目标边界清晰。
      this.recordAuth('grant_revoked', 'replaced_by_other_window', savedGrant.taskId, savedGrant.identity,
        savedGrant, null, undefined, '切换到其他窗口的仅本次授权，清除旧窗口会话授权');
      context.sessionGrant = undefined;
    }
    const expansionNote = [
      ...(addedCapabilities.length > 0 ? [`新增能力：${addedCapabilities.map(capability => desktopCapabilityLabels[capability]).join('；')}`] : []),
      ...(addedActions.length > 0 ? [`新增动作：${formatDesktopTaskActions(addedActions)}`] : []),
    ].join('；');
    this.recordAuth(expansion ? 'grant_expanded' : 'grant_issued', triggerReason, taskId, identity, context.binding,
      requestedScope, decision,
      expansion
        ? (expansionNote || '扩大已批准范围')
        : (decision === 'allow_session' ? '签发当前会话授权' : '签发本任务授权'));
    context.latest = undefined;
    context.base = undefined;
    context.reads.clear();
    context.lastSemanticFailure = undefined;
    context.semanticInsufficientObserved = false;
    context.lastLocate = undefined;
    this.frames.releaseBinding(context.binding.windowBindingId);
    this.setPhase(context, 'idle', null);
    return context.binding;
  }

  // ---------- 目标 ----------

  async listTargets(scope: DesktopScope, input: { appId?: string; query?: string } = {}): Promise<DesktopTargetListing> {
    const clocks: Partial<Clocks> = {};
    return this.measured('semantic', clocks, async () => {
      return this.runScoped(scope, async scope => {
        const info = await this.ensureDriver(scope.signal);
        const rpcInput = input.appId ? { appId: input.appId } : {};
        const result = wireTargetListResultSchema.parse(
          await this.call(DESKTOP_RPC_METHODS.listTargets, rpcInput, { signal: scope.signal }).catch(error => {
            // macOS 的窗口枚举只检查 AX 权限，换查询词或申请录屏都无法解决。
            if (info.platform === 'darwin' && error instanceof DesktopError && error.desktopCode === 'permission_missing') {
              const context = this.context(scope.sessionId);
              this.reportMissingPermission(
                context, scope.turnId, 'accessibility',
                '请在系统设置中允许 CreaOne 使用辅助功能后再定位窗口。无需录屏权限，不要换关键词重试',
              );
            }
            throw error;
          }));
        const appId = input.appId?.trim().toLowerCase();
        const query = input.query?.trim().toLowerCase();
        const targets = result.targets
          .filter(target => !isDesktopSensitiveApp(target.appId) &&
            (!appId || target.appId.toLowerCase() === appId || target.appName.toLowerCase() === appId))
          .map(target => {
            const matchedWindows = query
              ? target.windows.filter(window =>
                target.appName.toLowerCase().includes(query)
                || target.appId.toLowerCase().includes(query)
                || window.title.toLowerCase().includes(query))
              : target.windows;
            return {
              appName: target.appName, appId: target.appId, pid: target.pid,
              totalWindows: target.windows.length,
              windows: matchedWindows.map(window => ({
                targetRef: this.targets.issue({
                  pid: target.pid, processStartTime: target.processStartTime, appId: target.appId,
                  nativeWindowId: window.nativeWindowId, windowEpoch: window.windowEpoch,
                  title: window.title, appName: target.appName,
                }),
                title: window.title, windowEpoch: window.windowEpoch,
                ...(window.minimized !== undefined ? { minimized: window.minimized } : {}),
                ...(window.onScreen !== undefined ? { onScreen: window.onScreen } : {}),
              })),
            };
          })
          .map(target => {
            const main = target.windows.find(window => window.onScreen !== false && !window.minimized) ?? target.windows[0];
            if (!main) return undefined;
            const summary = {
              targetRef: main.targetRef, appName: target.appName, appId: target.appId, pid: target.pid,
              windowTitle: main.title.slice(0, 120),
              windowCount: target.totalWindows,
            };
            return (appId || query) ? { ...summary, windows: target.windows } : summary;
          })
          .filter((target): target is NonNullable<typeof target> => target !== undefined);
        return { targets, truncated: result.truncated };
      });
    });
  }

  // ---------- 观察 ----------

  private targetOf(binding: DesktopBinding): DesktopObservation['target'] {
    return {
      appName: binding.identity.appName, title: binding.identity.title.slice(0, 256), appId: binding.identity.appId,
      pid: binding.identity.pid, nativeWindowId: binding.identity.nativeWindowId, windowEpoch: binding.identity.windowEpoch,
    };
  }

  private async observeWindow(binding: DesktopBinding, info: DesktopDriverInfo, context: SessionContext, includeValues: boolean, signal?: AbortSignal): Promise<{ built: BuiltObservation; observation: DesktopObservation }> {
    const result = wireObserveResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.observe, {
      window: binding.identity,
      limits: {
        maxDepth: COMPUTER_USE_LIMITS.observation.maxDepth, maxNodes: COMPUTER_USE_LIMITS.observation.maxNodes,
        maxStringChars: COMPUTER_USE_LIMITS.observation.maxStringChars,
      },
      includeValues,
    }, { signal }));
    // helper 实际读到的必须是同一个窗口，否则观察不可用。
    if (!sameWindow(result.window, binding.identity)) throw desktopError('target_changed');
    const observationId = randomUUID();
    context.revision += 1;
    return buildObservation({
      wire: result, allocator: context.allocator, includeValues, observationId, revision: context.revision,
      mode: 'full', windowBindingId: binding.windowBindingId, driverGeneration: info.driverGeneration,
      grantEpoch: binding.grantEpoch, target: this.targetOf(binding),
    });
  }

  async observe(scope: DesktopScope, input: ObserveDesktopInput): Promise<DesktopObservation> {
    const clocks: Partial<Clocks> = {};
    return this.measured(input.mode === 'delta' ? 'delta' : 'semantic', clocks, async () => {
      return this.runScoped(scope, async (scope, context) => {
        const binding = await this.bind(scope, context, {
          windowBindingId: input.windowBindingId, targetRef: input.targetRef, requested: input.scope, needs: [],
          toolName: 'desktop_observe', signal: scope.signal,
        });
        this.assertReady(scope, context);
        if (input.mode === 'delta' && !atLeast(this.stage(), 'm2')) {
          throw desktopError('capability_insufficient', '当前阶段未开放增量观察');
        }
        const info = await this.ensureDriver(scope.signal);
        this.assertReady(scope, context);
        this.setPhase(context, 'observing', null);
        const base = context.base;
        const filter = observationFilter(input);
        const baseOk = Boolean(base && context.baseFilter === filter && (input.baseObservationId === undefined || input.baseObservationId === base.observation.observationId) &&
          base.observation.driverGeneration === info.driverGeneration && base.observation.grantEpoch === binding.grantEpoch);
        const captured = performance.now();
        let next: { built: BuiltObservation; observation: DesktopObservation };
        try {
          const includeValues = input.includeValues === true;
          context.lastIncludeValues = includeValues;
          next = await this.observeWindow(binding, info, context, includeValues, scope.signal);
        } finally {
          this.settleIdle(context);
        }
        clocks.observeMs = clocks.transportMs = performance.now() - captured;
        const profile = inspectDesktopProfile(binding.identity, next.observation.elements);
        if (profile.semanticCoverage === 'limited') {
          context.semanticInsufficientObserved = true;
        }
        this.clearTurnFailures(context, scope.turnId);
        const enriched: DesktopObservation = {
          ...next.observation,
          semanticCoverage: profile.semanticCoverage,
          ...(profile.hint ? { profileHint: profile.hint } : {}),
        };
        context.latest = { built: next.built, observation: enriched };
        context.base = context.latest;
        context.baseFilter = filter;
        const interactiveOnly = input.interactiveOnly === true;
        const queryLower = input.query?.trim().toLowerCase();
        const roleSet = input.roles?.length ? new Set(input.roles) : undefined;
        const matches = (el: DesktopElementInfo) => {
          if (interactiveOnly && el.actions.length === 0) return false;
          if (roleSet && !roleSet.has(el.role)) return false;
          if (queryLower && !(el.name ?? '').toLowerCase().includes(queryLower) && !el.role.toLowerCase().includes(queryLower)) {
            return false;
          }
          return true;
        };
        if (input.mode !== 'delta') {
          return (interactiveOnly || queryLower || roleSet)
            ? { ...enriched, elements: enriched.elements.filter(matches) }
            : enriched;
        }
        // 基准不匹配、过期、截断或变化无法可靠追踪：返回完整观察并明确告知 fullRequired。
        if (!baseOk) {
          return (interactiveOnly || queryLower || roleSet)
            ? { ...enriched, elements: enriched.elements.filter(matches), fullRequired: true }
            : { ...enriched, fullRequired: true };
        }
        // 比较调用方实际看过的投影。控件进出筛选范围应产生 added/removed。
        const project = (built: BuiltObservation) => {
          if (!interactiveOnly && !queryLower && !roleSet) return built;
          const order = built.order.filter(key => matches(built.elements.get(key)!.info));
          return { ...built, order, elements: new Map(order.map(key => [key, built.elements.get(key)!])) };
        };
        const { delta, unreliable } = computeDelta(project(base!.built), project(next.built));
        if (unreliable || delta.unreliable) {
          return (interactiveOnly || queryLower || roleSet)
            ? { ...enriched, elements: enriched.elements.filter(matches), fullRequired: true }
            : { ...enriched, fullRequired: true };
        }
        return {
          ...enriched, elements: [], mode: 'delta',
          delta: {
            baseObservationId: base!.observation.observationId, baseRevision: base!.observation.revision,
            added: delta.added,
            removed: delta.removed,
            changed: delta.changed,
            unreliable: false,
          },
        };
      });
    });
  }

  status(scope: DesktopScope): Promise<DesktopPublicState> {
    this.guard(scope);
    return Promise.resolve(this.publicState(scope.sessionId));
  }

  // ---------- 查找 ----------

  find(scope: DesktopScope, input: FindDesktopInput): Promise<DesktopFindResult> {
    return this.measured('semantic', {}, async () => {
      return this.runScoped(scope, async (scope, context) => {
        const binding = this.assertReady(scope, context);
        if (input.windowBindingId !== undefined && binding.windowBindingId !== input.windowBindingId) {
          throw desktopError('not_bound');
        }
        const latest = context.latest;
        if (!latest) throw desktopError('stale_observation', '请先执行 desktop_observe');
        if (input.observationId !== undefined && input.observationId !== latest.observation.observationId) {
          throw desktopError('stale_observation');
        }
        const selector: DesktopElementSelector = {
          ...(input.elementId !== undefined ? { elementId: input.elementId } : {}),
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.nameContains !== undefined ? { nameContains: input.nameContains } : {}),
          ...(input.value !== undefined ? { value: input.value } : {}),
        };
        const matches = findElements(latest.observation.elements, selector);
        const unique = matches.length === 1 ? matches[0] : undefined;
        if (matches.length === 0) {
          this.noteTurnFailure(context, scope.turnId, 'desktop_find', desktopError('target_not_found'));
        } else if (matches.length > 1) {
          this.noteTurnFailure(context, scope.turnId, 'desktop_find', desktopError('ambiguous_target'));
        } else {
          this.clearTurnFailures(context, scope.turnId);
        }
        return {
          matched: matches.length > 0, ambiguous: matches.length > 1,
          ...(unique ? { element: unique } : {}), candidates: matches.slice(0, 8),
          observationId: latest.observation.observationId, revision: latest.observation.revision,
        };
      });
    });
  }

  private requireElement(context: SessionContext, elementId: string): BuiltElement {
    const latest = context.latest;
    const element = latest && [...latest.built.elements.values()].find(item => item.info.elementId === elementId);
    if (!element) throw desktopError('stale_observation', '控件不在当前观察内，请重新 desktop_observe');
    return element;
  }

  // ---------- 结构化直读 ----------

  private snapshotFor(context: SessionContext, binding: DesktopBinding, snapshotId: string): ReadSnapshot {
    const snapshot = context.reads.get(snapshotId);
    if (!snapshot || Date.now() - snapshot.createdAt > snapshotTtlMs || snapshot.grantEpoch !== binding.grantEpoch ||
        snapshot.driverGeneration !== binding.driverGeneration) {
      if (snapshot) context.reads.delete(snapshotId);
      throw desktopError('stale_observation', '读取快照已失效，请从 offset 0 重新读取');
    }
    return snapshot;
  }

  private rememberSnapshot(context: SessionContext, snapshot: ReadSnapshot): void {
    context.reads.set(snapshot.id, snapshot);
    while (context.reads.size > snapshotsPerBinding) context.reads.delete(context.reads.keys().next().value!);
  }

  private async readPage(binding: DesktopBinding, mode: DesktopReadResult['mode'], elementKey: PathKey | null, signal?: AbortSignal): Promise<WireReadResult> {
    return wireReadResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.read, {
      window: binding.identity, mode, container: encodePath(elementKey), limits: { maxRows: COMPUTER_USE_LIMITS.read.maxRows },
    }, { signal, timeoutMs: COMPUTER_USE_LIMITS.helper.requestTimeoutMs }));
  }

  /**
   * 受控分页：每页都经过租约、停机屏障、窗口核验与回执检查；任何一项不满足就停止并注明范围。
   * strict 模式下每次翻页都走 pageTurnApproval 强确认；仅当 effectiveActionGrant 为 window_once 且
   * binding 已获用户首次任务授权包含 paginate 时跳过逐页弹窗。
   * 末尾未知（endReached 为 null）时同样要翻：虚拟化列表拿不到总量，只能靠实际翻页确认后面还有没有内容，
   * 翻不动或翻不出新行时由合并逻辑停止。
   */
  private async paginate(scope: DesktopScope, context: SessionContext, binding: DesktopBinding, snapshot: ReadSnapshot, limits: { maxRows: number; maxPages: number }, deadline: number): Promise<void> {
    while (snapshot.state && !snapshot.state.stopped && snapshot.state.endReached !== true &&
        snapshot.state.pagesRead < limits.maxPages && Date.now() < deadline) {
      const current: ReadMergeState = snapshot.state;
      this.assertReady(scope, context);
      if (this.effectiveActionGrant(binding) !== 'window_once') {
        await this.pageTurnApproval(scope, context);
        this.assertReady(scope, context);
      } else {
        if (!binding.taskScope.allowedActions.includes('paginate')) {
          await this.approveTaskScopeExpansion(scope, context, binding, ['paginate'], '受控翻页读取更多条目', 'desktop_read');
        } else {
          await this.verifyWindow(binding.identity, scope.signal);
        }
        this.assertReady(scope, context);
      }
      let scroll;
      try {
        scroll = wireScrollResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.scroll, {
          window: binding.identity, container: encodePath(snapshot.elementKey), direction: 'down', amount: 'page',
        }, { signal: scope.signal }));
      } catch (error) {
        // 目标控件缺少可滚动模式（如部分 WinForms DataGridView Custom 行返回 RPC 4004）时，
        // 保留已读取的页并如实标注 pagination_unavailable，不丢弃首屏数据。
        if ((error instanceof DesktopError && error.desktopCode === 'capability_insufficient') || rpcErrorCode(error) === 4004) {
          snapshot.state = { ...current, stopped: 'pagination_unavailable' };
          return;
        }
        throw error;
      }
      if (scroll.state !== 'dispatched' && scroll.state !== 'verified') {
        snapshot.state = { ...current, stopped: 'pagination_unavailable' };
        return;
      }
      scope.timing?.onAction();
      const page = await this.readPage(binding, snapshot.mode, snapshot.elementKey, scope.signal);
      // 滚动步骤确认已经翻不动时，这一次读到的就是最后一页。
      if (scroll.endReached === true) page.endReached = true;
      snapshot.state = mergeReadPage(current, page, limits);
    }
    if (snapshot.state && !snapshot.state.stopped && Date.now() >= deadline) {
      snapshot.state = { ...snapshot.state, stopped: 'page_budget' };
    }
  }

  private rowsResult(snapshot: ReadSnapshot, offset: number, limit: number): DesktopReadResult {
    const state = snapshot.state!;
    const rows = state.rows.slice(offset, offset + limit);
    const { completeness, truncatedReason } = readCompleteness(state);
    const more = offset + limit < state.rows.length;
    const canPageMore = state.endReached === false && !state.stopped;
    const nextOffset = more ? offset + limit : state.rows.length;
    return {
      sourceType: 'semantic', snapshotId: snapshot.id, capturedAt: state.capturedAt, dataVersion: state.dataVersion,
      mode: snapshot.mode, headers: state.headers, rows, rowsRead: rows.length, rowsTotal: state.rows.length,
      visibleRange: state.visibleRange, expectedTotal: state.expectedTotal, endReached: state.endReached,
      completeness, ...(truncatedReason ? { truncatedReason } : {}), pagesRead: state.pagesRead, offset,
      rowsReturned: rows.length, nextCursor: more || canPageMore ? encodeCursor(snapshot.id, nextOffset) : null,
      deduped: state.deduped, ambiguousIdentity: state.ambiguousIdentity, redactions: [...state.redactions],
    };
  }

  private textResult(snapshot: ReadSnapshot, input: ReadDesktopInput, offset: number): DesktopReadResult {
    const text = snapshot.text ?? '';
    const characters = Array.from(text);
    const maxChars = input.maxChars ?? defaultTextChars;
    const page = characters.slice(offset, offset + maxChars).join('');
    // 正文总量由 helper 给出；收集子文本而无法确认时为 null，这时只能声明未知。
    // 若触发 UTF-8 字节预算截断，明确标记 partial 与 byte_budget。
    const total = snapshot.textTotalChars === undefined ? characters.length : snapshot.textTotalChars;
    const truncated = snapshot.textTruncation;
    const complete = !truncated && total !== null && total <= characters.length;
    const unknown = !truncated && total === null;
    const base: DesktopReadResult = {
      sourceType: 'semantic', snapshotId: snapshot.id, capturedAt: snapshot.capturedAt, dataVersion: snapshot.dataVersion,
      mode: 'text', headers: null, rows: [], rowsRead: 0, rowsTotal: 0, visibleRange: null, expectedTotal: null,
      endReached: null, completeness: complete ? 'complete' : unknown ? 'unknown' : 'partial',
      ...(complete || unknown ? {} : { truncatedReason: truncated ?? 'byte_budget' }), pagesRead: 1, offset, rowsReturned: 0,
      text: page, textTotalChars: total,
      nextCursor: offset + maxChars < characters.length ? encodeCursor(snapshot.id, offset + maxChars) : null,
      deduped: false, ambiguousIdentity: false, redactions: [...snapshot.redactions],
    };
    const query = input.query?.trim();
    if (!query) return base;
    // 用不改变字符串长度的忽略大小写匹配：转小写会改变部分字符的长度，匹配偏移会对不上正文。
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu');
    const matchOffset = input.matchOffset ?? 0;
    const matches: Array<{ offset: number; length: number; snippet: string }> = [];
    let count = 0;
    for (const match of text.matchAll(pattern)) {
      // 这一页收集够了也要数完，matchCount 必须是完整命中数。
      if (count++ < matchOffset || matches.length >= matchPageLimit) continue;
      matches.push({
        offset: Array.from(text.slice(0, match.index)).length,
        length: Array.from(match[0]).length,
        snippet: text.slice(Math.max(0, match.index - 40), match.index + match[0].length + 40),
      });
    }
    const next = matchOffset + matches.length;
    return {
      ...base, matches, matchCount: count,
      nextMatchOffset: next < count ? next : null,
    };
  }

  async read(scope: DesktopScope, input: ReadDesktopInput): Promise<DesktopReadResult> {
    const clocks: Partial<Clocks> = {};
    return this.measured('read', clocks, async () => {
      return this.runScoped(scope, async (scope, context) => {
        const binding = await this.bind(scope, context, {
          windowBindingId: input.windowBindingId, targetRef: input.targetRef, requested: input.scope, needs: [],
          toolName: 'desktop_read', signal: scope.signal,
        });
        this.assertReady(scope, context);
        const info = await this.ensureDriver(scope.signal);
        this.assertReady(scope, context);
        if (input.allowPaginate === true && !bindingCovers(binding, 'paginate')) {
          throw desktopError('pagination_not_allowed',
            '需要跨页时请传 scope: { capabilities: ["read", "paginate"] } 申请，由用户确认后才能翻页');
        }
        this.setPhase(context, 'reading', null);
        const deadline = Date.now() + COMPUTER_USE_LIMITS.read.timeoutMs;
        const limit = Math.min(input.maxRows ?? defaultPageRows, COMPUTER_USE_LIMITS.read.maxRows);
        const readLimits = { maxRows: COMPUTER_USE_LIMITS.read.maxRows, maxPages: input.maxPages ?? COMPUTER_USE_LIMITS.read.maxPages };
        try {
          if (input.snapshotId) {
            const snapshot = this.snapshotFor(context, binding, input.snapshotId);
            if (snapshot.mode !== input.mode) throw desktopError('invalid_request', '续读模式与快照不一致');
            const offset = input.cursor ? decodeCursor(input.cursor, snapshot.id) : input.offset ?? 0;
            if (snapshot.mode === 'text') return this.textResult(snapshot, input, offset);
            if (input.allowPaginate === true && offset >= snapshot.state!.rows.length && snapshot.state!.endReached !== true &&
                !snapshot.state!.stopped) {
              await this.paginate(scope, context, binding, snapshot, readLimits, deadline);
            }
            return this.rowsResult(snapshot, offset, limit);
          }
          if ((input.offset ?? 0) > 0 || input.cursor) {
            throw desktopError('invalid_request', '继续读取需要提供第一次读取返回的 snapshotId');
          }
          const targetElement = input.elementId === undefined ? undefined : this.requireElement(context, input.elementId);
          const elementKey = targetElement?.key ?? null;
          const captured = performance.now();
          let page: WireReadResult;
          try {
            page = await this.readPage(binding, input.mode, elementKey, scope.signal);
          } catch (error) {
            // 兼容旧版或无 TextPattern 的静态非敏感标签：仅当观察中已有完整非敏感文本且 helper 返回 unsupported(4004) 时回退返回，减少无效重试。
            const desktopErr = error as { desktopCode?: string; rpcCode?: number } | null;
            const isStaticText = targetElement && !isDesktopSensitiveElement(targetElement.info)
              && ['static_text', 'text'].includes(targetElement.info.role)
              && !targetElement.info.truncated
              && (desktopErr?.desktopCode === 'capability_insufficient' || desktopErr?.rpcCode === 4004);
            if (input.mode === 'text' && isStaticText) {
              const fallbackText = targetElement.info.value ?? targetElement.info.name ?? '';
              page = {
                capturedAt: new Date().toISOString(), dataVersion: null, headers: null, rows: [],
                text: fallbackText, textTotalChars: fallbackText.length, visibleRange: null, expectedTotal: null,
                endReached: null, pageKey: null, completeness: 'complete', truncatedReason: null, redactions: [],
              };
            } else {
              const errCode = desktopErr?.desktopCode;
              if (errCode === 'capability_insufficient' || errCode === 'pattern_unsupported') {
                context.semanticInsufficientObserved = true;
              }
              this.noteTurnFailure(context, scope.turnId, 'desktop_read', error);
              throw error;
            }
          }
          clocks.observeMs = clocks.transportMs = performance.now() - captured;
          const snapshot: ReadSnapshot = {
            id: randomUUID(), createdAt: Date.now(), mode: input.mode, elementKey, redactions: [...page.redactions],
            dataVersion: page.dataVersion, capturedAt: page.capturedAt, grantEpoch: binding.grantEpoch,
            driverGeneration: info.driverGeneration,
          };
          if (input.mode === 'text') {
            const clipped = truncateUtf8(page.text ?? '', COMPUTER_USE_LIMITS.read.maxBytes);
            snapshot.text = clipped.text;
            snapshot.textTruncation = clipped.truncated || page.truncatedReason === 'byte_limit'
              ? 'byte_budget' : page.truncatedReason ?? (page.completeness === 'partial' ? 'capability' : undefined);
            snapshot.textTotalChars = page.completeness === 'unknown' ? null : page.textTotalChars ?? null;
            this.rememberSnapshot(context, snapshot);
            return this.textResult(snapshot, input, 0);
          }
          snapshot.state = mergeReadPage(newReadState(input.mode), page, readLimits);
          snapshot.redactions = [...snapshot.state.redactions];
          if (input.allowPaginate === true) await this.paginate(scope, context, binding, snapshot, readLimits, deadline);
          this.rememberSnapshot(context, snapshot);
          return this.rowsResult(snapshot, 0, limit);
        } finally {
          this.settleIdle(context);
        }
      });
    });
  }

  // ---------- 动作 ----------

  private planStep(context: SessionContext, binding: DesktopBinding, step: DesktopActionStepInput): PlannedStep {
    const element = step.elementId === undefined ? undefined : this.requireElement(context, step.elementId);
    if (step.kind !== 'press' && step.kind !== 'click_point' && !element) {
      throw desktopError('stale_observation', '语义动作需要 elementId');
    }
    if (element && (element.wire.secure || element.wire.role === 'secure_text_field' ||
        element.info.redacted === 'secure_value')) {
      throw desktopError('sensitive_target');
    }
    if (element && step.kind !== 'focus' && step.kind !== 'scroll' && !element.wire.actions.includes(step.kind)) {
      throw desktopError('capability_insufficient', '目标控件不支持该动作');
    }
    if (step.kind === 'press' || step.kind === 'click_point') {
      if (binding.mode !== 'drive') throw desktopError('mode_not_granted');
      if (step.kind === 'click_point' && !bindingCovers(binding, 'coordinate')) throw desktopError('mode_not_granted');
    }
    if (step.kind === 'click_point' && step.point) {
      const { x, y } = step.point;
      if (x < 0 || y < 0) {
        throw desktopError('action_blocked', '点击坐标超出目标窗口范围');
      }
      if (context.windowLogicalSize && (x >= context.windowLogicalSize.width || y >= context.windowLogicalSize.height)) {
        throw desktopError('action_blocked', '点击坐标超出目标窗口范围');
      }
      const elements = context.latest?.observation.elements ?? [];
      if (elements.some(item => isDesktopSensitiveElement(item) && item.box &&
          x >= item.box.x && x <= item.box.x + item.box.width &&
          y >= item.box.y && y <= item.box.y + item.box.height)) {
        throw desktopError('sensitive_target', '目标坐标位于敏感控件区域，禁止自动点击');
      }
      // 防盲点坐标硬门禁：必须在敏感框与越界校验之后执行。
      const latestObs = context.latest?.observation;
      if (context.unreplayed.size > 0
          || (context.lastSemanticFailure && context.lastSemanticFailure.observationId === latestObs?.observationId)) {
        throw desktopError('replay_blocked', '不允许因语义操作失败或结果不确定就直接盲点坐标；请先重新 desktop_observe 核实界面状态');
      }
      const coverage = latestObs?.semanticCoverage ?? 'normal';
      const clickableSemanticHit = coverage !== 'limited' && elements.find(item =>
        !isDesktopSensitiveElement(item)
        && item.enabled
        && item.actions.includes('click')
        && item.box
        && x >= item.box.x && x <= item.box.x + item.box.width
        && y >= item.box.y && y <= item.box.y + item.box.height,
      );
      if (clickableSemanticHit) {
        throw desktopError('action_blocked', '目标位置存在可用的语义控件，请优先使用语义操作，不要直接盲点坐标');
      }
      const matchedLocate = context.lastLocate && context.lastLocate.candidates.some(candidate =>
        x >= candidate.x && x <= candidate.x + candidate.width
        && y >= candidate.y && y <= candidate.y + candidate.height,
      );
      if (coverage === 'normal' && !context.semanticInsufficientObserved && !matchedLocate) {
        throw desktopError('action_blocked', '当前窗口语义能力充足，禁止直接盲点坐标；仅在语义不足并核实后才可使用坐标点击');
      }
    }
    const category = classifyDesktopTaskActionCategory({
      kind: step.kind, role: element?.info.role, declared: step.risk,
      name: element?.info.name, purpose: step.purpose,
      appId: binding.identity.appId, submit: step.submit,
    });
    return {
      step, element, category, risk: classifyDesktopActionForGrant(this.effectiveActionGrant(binding), {
        kind: step.kind, role: element?.info.role, declared: step.risk,
        name: element?.info.name, purpose: step.purpose,
        appId: binding.identity.appId, submit: step.submit,
      }),
      fingerprint: actionFingerprint(element, step),
    };
  }

  /** 在当前已验证的同一窗口内安全重定位控件：仅当非空名称 + 同角色严格唯一且非敏感、启用时返回。 */
  private async relocateUniqueInWindow(
    binding: DesktopBinding,
    element: BuiltElement,
    signal?: AbortSignal,
  ): Promise<WireElement | undefined> {
    const targetName = element.wire.name?.trim();
    if (!targetName) return undefined;
    try {
      const result = wireObserveResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.observe, {
        window: binding.identity,
        limits: {
          maxDepth: COMPUTER_USE_LIMITS.observation.maxDepth,
          maxNodes: COMPUTER_USE_LIMITS.observation.maxNodes,
          maxStringChars: COMPUTER_USE_LIMITS.observation.maxStringChars,
        },
        includeValues: false,
      }, { signal, timeoutMs: 4000 }));
      if (!sameWindow(result.window, binding.identity)) return undefined;
      const matches = result.elements.filter(item =>
        item.role === element.wire.role &&
        item.name?.trim() === targetName &&
        !item.secure &&
        item.role !== 'secure_text_field' &&
        item.enabled,
      );
      return matches.length === 1 ? matches[0] : undefined;
    } catch {
      return undefined;
    }
  }

  /** 派发前重新解析目标：按最新路径读回该控件此刻的状态，核对唯一性与可操作性。 */
  private async freshElementByPath(binding: DesktopBinding, path: number[], signal?: AbortSignal): Promise<WireElement | undefined> {
    const key = pathKey(path);
    const result = wireObserveResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.observe, {
      window: binding.identity, focus: { path },
      limits: { maxDepth: path.length, maxNodes: 4, maxStringChars: 4096 }, includeValues: true,
    }, { signal, timeoutMs: 3000 }));
    if (!sameWindow(result.window, binding.identity)) throw desktopError('target_changed');
    return result.elements.find(item => pathKey(item.path) === key);
  }

  private async freshElement(binding: DesktopBinding, element: BuiltElement, signal?: AbortSignal): Promise<WireElement | undefined> {
    return this.freshElementByPath(binding, element.wire.path, signal);
  }

  /**
   * 校验派发前必须已成立的前置条件（绝不泄漏控件原文或用户输入内容）：
   * - 目标与当前 step 相同且已取得 fresh/relocated 时直接复用最新控件，不再查询已偏移的旧 path；
   * - 空值字段在 helper 序列化时可能省略 value，比较 valueEquals 时将 undefined 归一化为空串 ""；
   * - 识别模型将 expect 误作动作后期望结果（如 set_value 同时把 expect 设为目标值）的常见错误并给出可行动提示。
   */
  private async expectationHolds(
    binding: DesktopBinding,
    context: SessionContext,
    step: DesktopActionStepInput,
    element: BuiltElement | undefined,
    currentFresh: { wire?: WireElement; path?: number[]; hasValues: boolean },
    signal?: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; detail: string; hint?: string }> {
    const expect = step.expect!;
    const needsValueCheck = expect.textContains !== undefined || expect.valueEquals !== undefined;
    const isSameTarget = expect.elementId === undefined || expect.elementId === step.elementId;
    let fresh: WireElement | undefined;
    if (isSameTarget) {
      if (currentFresh.wire && (!needsValueCheck || currentFresh.hasValues)) {
        fresh = currentFresh.wire;
      } else if (currentFresh.path) {
        fresh = await this.freshElementByPath(binding, currentFresh.path, signal);
      } else if (element) {
        fresh = await this.freshElement(binding, element, signal);
      }
    } else {
      const target = this.requireElement(context, expect.elementId!);
      fresh = await this.freshElement(binding, target, signal);
      if (!fresh || fresh.role !== target.wire.role || (target.wire.name !== undefined && fresh.name !== target.wire.name)) {
        const relocated = await this.relocateUniqueInWindow(binding, target, signal);
        if (relocated) {
          fresh = needsValueCheck
            ? await this.freshElementByPath(binding, relocated.path, signal)
            : relocated;
        }
      }
    }
    if (!fresh) {
      return { ok: false, detail: '前置条件目标控件当前不存在或已失效（target_missing），本步没有发出' };
    }
    if (fresh.secure || fresh.role === 'secure_text_field') {
      return { ok: false, detail: '前置条件目标属于敏感控件（sensitive_target），本步没有发出' };
    }
    const failedFields: string[] = [];
    if (expect.enabled !== undefined && fresh.enabled !== expect.enabled) failedFields.push('enabled');
    if (expect.checked !== undefined && (fresh.checked === 'checked') !== expect.checked) failedFields.push('checked');
    if (expect.textContains !== undefined && !(fresh.value ?? fresh.name ?? '').includes(expect.textContains)) {
      failedFields.push('textContains');
    }
    if (expect.valueEquals !== undefined && (fresh.value ?? '') !== expect.valueEquals) {
      failedFields.push('valueEquals');
    }
    if (failedFields.length === 0) return { ok: true };
    const valueFieldFailed = failedFields.includes('valueEquals') || failedFields.includes('textContains');
    const looksLikePostExpect = step.kind === 'set_value' && isSameTarget && valueFieldFailed && (
      (expect.valueEquals !== undefined && expect.valueEquals === step.value)
      || (expect.textContains !== undefined && typeof step.value === 'string' && step.value.includes(expect.textContains))
    );
    const detail = looksLikePostExpect
      ? `前置条件 [${failedFields.join(', ')}] 不成立，本步没有发出。action.expect 只校验派发前已成立的状态；如需校验 set_value 执行后的结果，请移除 action.expect 并改用顶层 waitFor`
      : `前置条件 [${failedFields.join(', ')}] 不成立，本步没有发出`;
    return { ok: false, detail, ...(looksLikePostExpect ? { hint: detail } : {}) };
  }

  private receiptFor(item: PlannedStep, index: number, patch: Partial<DesktopActionReceipt>): DesktopActionReceipt {
    return {
      state: 'not_dispatched', actionId: item.step.actionId, index, kind: item.step.kind, risk: item.risk,
      ...(item.element?.info.name ? { targetName: item.element.info.name.slice(0, 120) } : {}),
      verified: false, at: new Date().toISOString(), ...patch,
    };
  }

  private refused(item: PlannedStep, index: number, code: DesktopErrorCode, reason: DesktopFailureReason, detail?: string): DesktopActionReceipt {
    return this.receiptFor(item, index, { failureReason: reason, error: desktopError(code, detail).message });
  }

  private async dispatchStep(scope: DesktopScope, context: SessionContext, binding: DesktopBinding, item: PlannedStep, index: number, batchReuseVerifyMs = 0): Promise<DesktopActionReceipt> {
    const { step, element } = item;
    if (scope.signal.aborted) return this.refused(item, index, 'cancelled', 'cancelled');
    try {
      this.assertReady(scope, context);
    } catch (error) {
      return this.receiptFor(item, index, { failureReason: failureReasonOf(error), error: errorText(error) });
    }
    if (context.actions >= maxActionsPerBinding) return this.refused(item, index, 'budget_exceeded', 'budget_exceeded');
    // 派发前获取新鲜状态：核对窗口身份与唯一目标。
    let fresh: WireElement | undefined;
    let freshHasValues = true;
    let targetPath: number[] | undefined = element?.wire.path;
    let targetRole: string | undefined = element?.wire.role;
    let targetName: string | undefined = element?.wire.name;
    try {
      await this.verifyWindow(binding.identity, scope.signal, context, index > 0 ? batchReuseVerifyMs : 0);
      if (element) fresh = await this.freshElement(binding, element, scope.signal);
    } catch (error) {
      return this.receiptFor(item, index, { failureReason: failureReasonOf(error), error: errorText(error) });
    }
    if (element) {
      const pathStale = !fresh
        || fresh.role !== element.wire.role
        || (element.wire.name !== undefined && fresh.name !== element.wire.name);
      if (pathStale) {
        // 窗口本身已通过 verifyWindow 校验：仅因页面重绘导致的路径偏移优先在同一窗口唯一重定位，
        // 无法唯一重定位时返回 stale_observation（复用 windowBindingId 重观察），不再误报 target_changed！
        const relocated = await this.relocateUniqueInWindow(binding, element, scope.signal);
        if (!relocated) {
          return this.refused(
            item, index, 'stale_observation', 'stale_observation',
            '页面重绘或控件位置已变，当前窗口绑定仍然有效；请直接复用 windowBindingId 重新 desktop_observe，无需重新绑定窗口',
          );
        }
        fresh = relocated;
        freshHasValues = false;
        targetPath = relocated.path;
        targetRole = relocated.role;
        targetName = relocated.name;
      }
      if (fresh!.secure || fresh!.role === 'secure_text_field') return this.refused(item, index, 'sensitive_target', 'sensitive_target');
      if (!fresh!.enabled) return this.refused(item, index, 'action_blocked', 'not_enabled', '目标控件当前不可操作');
      if (step.kind !== 'focus' && step.kind !== 'scroll' && !fresh!.actions.includes(step.kind)) {
        return this.refused(item, index, 'capability_insufficient', 'unsupported_action');
      }
    }
    if (step.expect) {
      const check = await this.expectationHolds(
        binding, context, step, element,
        { wire: fresh, path: targetPath, hasValues: freshHasValues },
        scope.signal,
      );
      if (!check.ok) {
        return this.refused(item, index, 'action_blocked', 'precondition_failed', check.detail);
      }
    }
    this.lock.enterFlight();
    context.actions += 1;
    const started = performance.now();
    try {
      const result = wireActResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.act, {
        window: binding.identity,
        element: element && targetPath && targetRole
          ? { path: targetPath, role: targetRole, ...(targetName !== undefined ? { name: targetName.slice(0, 256) } : {}) }
          : null,
        action: {
          kind: step.kind,
          ...(step.value !== undefined ? { value: step.value } : {}),
          ...(step.submit === true ? { submit: true } : {}),
          ...(step.option !== undefined ? { option: step.option } : {}),
          ...(step.key !== undefined ? { key: step.key } : {}),
          ...(step.point ? { point: step.point } : {}),
          ...(step.scroll ? { scroll: step.scroll } : {}),
        },
        mode: binding.mode,
      }, { signal: scope.signal, timeoutMs: 8000 }));
      let normalizedReason = result.reason;
      let normalizedError: string | undefined;
      if (result.state === 'not_dispatched' && result.reason === 'target_changed') {
        // helper 报控件层 target_changed 时再核验窗口本身：若窗口完好则归一化为 stale_observation，防止误解绑。
        const stillSame = await this.verifyWindow(binding.identity, scope.signal, context).then(() => true).catch(() => false);
        if (stillSame) {
          normalizedReason = 'stale_observation';
          normalizedError = '页面重绘或控件位置已变，当前窗口绑定仍然有效；请直接复用 windowBindingId 重新 desktop_observe，无需重新绑定窗口';
        }
      }
      if (step.kind === 'set_value' && step.submit === true && (result.state === 'dispatched' || result.state === 'verified')) {
        await this.verifyWindow(binding.identity, scope.signal, context).catch(() => undefined);
      }
      return this.receiptFor(item, index, {
        state: result.state, verified: result.state === 'verified',
        ...(normalizedReason ? { failureReason: normalizedReason } : {}),
        ...(normalizedError ? { error: normalizedError } : {}),
        elapsedMs: Math.round(performance.now() - started), at: new Date().toISOString(),
      });
    } catch (error) {
      // 请求已经写给 helper 才失败：结果无法确认，按 unknown 处理，不自动重放；
      // helper 明确答复「没有发出」（目标变化、权限不足、不支持）时才算未派发。
      const written = requestWritten(error);
      const unknown = written && !rpcRefused(error);
      return this.receiptFor(item, index, {
        state: unknown ? 'unknown' : 'not_dispatched',
        failureReason: unknown ? 'driver_unavailable' : failureReasonOf(error),
        error: unknown ? desktopError('driver_unavailable').message : errorText(error),
        elapsedMs: Math.round(performance.now() - started), at: new Date().toISOString(),
      });
    } finally {
      this.lock.leaveFlight();
    }
  }

  /** 回执落地后登记动作指纹：结果未知的动作不再发出，已核实的动作解除保护。 */
  private trackReplay(context: SessionContext, item: PlannedStep, receipt: DesktopActionReceipt): void {
    if (receipt.state === 'verified') {
      context.unreplayed.delete(item.fingerprint);
      return;
    }
    if (receipt.state === 'unknown' || (receipt.state === 'dispatched' &&
        ['click', 'press', 'click_point'].includes(item.step.kind))) {
      context.unreplayed.delete(item.fingerprint);
      context.unreplayed.set(item.fingerprint, { at: Date.now(), state: receipt.state });
      while (context.unreplayed.size > COMPUTER_USE_LIMITS.unreplayedLimit) {
        context.unreplayed.delete(context.unreplayed.keys().next().value!);
      }
    }
  }

  private async waitOnce(scope: DesktopScope, context: SessionContext, binding: DesktopBinding, condition: DesktopWaitConditionInput, includeValues = false): Promise<DesktopWaitResult> {
    const timeoutMs = Math.min(condition.timeoutMs ?? COMPUTER_USE_LIMITS.waitMs.default, COMPUTER_USE_LIMITS.waitMs.max);
    const element = condition.elementId === undefined ? undefined : this.requireElement(context, condition.elementId);
    if ([condition.textContains, condition.valueEquals, condition.enabled, condition.checked].some(value => value !== undefined) && !element) {
      throw desktopError('invalid_request');
    }
    if (element && (element.wire.secure || element.info.redacted === 'secure_value')) throw desktopError('sensitive_target');
    const selector = condition.exists ?? condition.gone;
    const selectorElement = selector?.elementId !== undefined ? this.requireElement(context, selector.elementId) : undefined;
    const path = (selectorElement ?? element)?.wire.path;
    const started = performance.now();
    const result = wireWaitResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.wait, {
      window: binding.identity, timeoutMs,
      condition: {
        ...(path ? { path } : {}),
        ...(selector && !path ? {
          selector: {
            ...(selector.role !== undefined ? { role: selector.role } : {}),
            ...(selector.name !== undefined ? { name: selector.name } : {}),
            ...(selector.nameContains !== undefined ? { nameContains: selector.nameContains } : {}),
            ...(selector.value !== undefined ? { value: selector.value } : {}),
          },
        } : {}),
        ...(condition.gone ? { gone: true } : {}),
        ...(condition.textContains !== undefined ? { textContains: condition.textContains } : {}),
        ...(condition.valueEquals !== undefined ? { valueEquals: condition.valueEquals } : {}),
        ...(condition.enabled !== undefined ? { enabled: condition.enabled } : {}),
        ...(condition.checked !== undefined ? { checked: condition.checked } : {}),
      },
    }, { signal: scope.signal, timeoutMs: timeoutMs + 2000 }));
    const elapsedMs = Math.round(performance.now() - started);
    if (!result.matched) {
      // 超时不是断言通过；等待期间界面可能已经变化，旧观察不再可信。
      context.latest = undefined;
      context.base = undefined;
      context.reads.clear();
      return { matched: false, timedOut: true, elapsedMs, reason: 'timeout', observationId: null, revision: null };
    }
    context.reads.clear();
    const info = await this.ensureDriver(scope.signal);
    const next = await this.observeWindow(binding, info, context, includeValues, scope.signal);
    context.latest = next;
    context.base = next;
    context.baseFilter = observationFilter({ includeValues });
    const evidence = result.element && !result.element.secure
      ? toInfo(result.element, context.allocator.assign(pathKey(result.element.path)), undefined, false)
      : undefined;
    return {
      matched: true, timedOut: false, elapsedMs, reason: 'condition_met',
      observationId: next.observation.observationId, revision: next.observation.revision,
      observation: next.observation,
      ...(evidence ? { evidence } : {}),
    };
  }

  async act(scope: DesktopScope, input: ActDesktopInput): Promise<DesktopActResult> {
    const clocks: Partial<Clocks> = {};
    const steps = input.steps ?? (input.action ? [input.action] : []);
    const category: TelemetryCategory = this.contexts.get(scope.sessionId)?.binding?.mode === 'drive' ? 'drive' : 'semantic';
    return this.measured(category, clocks, async () => {
      return this.runScoped(scope, async (scope, context) => {
        const binding = this.assertReady(scope, context);
        if (input.windowBindingId !== binding.windowBindingId) throw desktopError('not_bound');
        if (!bindingCovers(binding, 'act')) {
          throw Object.assign(
            desktopError('action_blocked', '当前授权范围仅包含只读，不包含操作控件；请在观察时申请 scope: { capabilities: ["read", "act"], allowedActions: [...] } 集中追加授权，无需升级到真实键鼠'),
            { explicitFailureReason: 'scope_mismatch' as DesktopFailureReason },
          );
        }
        const latest = context.latest;
        if (!latest || latest.observation.observationId !== input.observationId) throw desktopError('stale_observation');
        if (steps.length > 1 && !atLeast(this.stage(), 'm2')) {
          throw desktopError('capability_insufficient', '当前阶段未开放微批');
        }
        await this.ensureDriver(scope.signal);
        this.assertReady(scope, context);
        // 整体预检：schema、租约、范围、目标关联与每项前置条件；任何一步不合法则整批不派发。
        const effectiveGrant = this.effectiveActionGrant(binding);
        const plan = steps.map(step => this.planStep(context, binding, step));
        const impactful = plan.filter(item => item.risk === 'impactful');
        if (plan.length > 1 && impactful.length) {
          throw desktopError('action_blocked', '有后果的动作不能混入低风险批次，请单独执行并说明目的');
        }
        for (const item of plan) {
          const previous = context.unreplayed.get(item.fingerprint);
          if (previous && input.retry !== true) throw desktopError('replay_blocked');
          if (previous && Date.parse(latest.observation.capturedAt) < previous.at) {
            throw desktopError('replay_blocked', '重新观察后仍无法确认结果，请 desktop_request_handoff 交给用户检查');
          }
        }
        if (impactful.length === 1 && plan.length === 1) {
          const item = impactful[0];
          const extra = item.step.kind === 'click_point' && item.step.point
            ? `（坐标 ${Math.round(item.step.point.x)}, ${Math.round(item.step.point.y)}）`
            : item.step.kind === 'press' && item.step.key ? `（按键 ${item.step.key}）` : '';
          const reasonText = explainDesktopConfirmationReason({
            grantLevel: effectiveGrant,
            kind: item.step.kind,
            role: item.element?.info.role,
            declared: item.step.risk,
            name: item.element?.info.name,
            purpose: item.step.purpose,
            appId: binding.identity.appId,
            submit: item.step.submit,
          });
          const target = `${binding.identity.appName} · ${item.step.purpose}${extra}`;
          await this.approve(scope, context, {
            toolName: 'desktop_act', commandOrPath: target, title: '允许执行该电脑操作？',
            detail: `将在「${binding.identity.appName} · ${binding.identity.title.slice(0, 120)}」上执行需要额外确认的操作：`
              + `${item.step.purpose}${extra}。\n需要确认的原因：${reasonText}。该动作每次都需要单独确认，不会记住。`,
            guardrailReason: reasonText,
            targetIdentity: binding.identity,
            triggerReason: 'high_impact_action',
            taskId: binding.taskId,
            effectiveGrant: binding,
            requested: { capabilities: [...binding.capabilities], mode: binding.mode },
          });
          // 审批后重新核验：窗口还是同一个，观察仍然是最新。
          await this.verifyWindow(binding.identity, scope.signal, context);
          if (context.latest?.observation.observationId !== input.observationId) throw desktopError('stale_observation');
        } else if (effectiveGrant === 'window_once') {
          const missingCategories = [...new Set(
            plan.map(item => item.category)
              .filter((cat): cat is DesktopTaskActionCategory => cat !== 'high_impact' && !binding.taskScope.allowedActions.includes(cat)),
          )];
          if (missingCategories.length > 0) {
            await this.approveTaskScopeExpansion(
              scope, context, binding, missingCategories,
              plan.map(item => item.step.purpose).join('、').slice(0, 160),
              'desktop_act',
            );
            if (context.latest?.observation.observationId !== input.observationId) throw desktopError('stale_observation');
          }
        }
        this.setPhase(context, 'dispatching', null);
        const receipts: DesktopActionReceipt[] = [];
        let wait: DesktopWaitResult | undefined;
        let observation: DesktopObservation | undefined;
        let postcondition: DesktopActResult['postcondition'];
        let postActionNote: string | undefined;
        let settleError: string | null = null;
        try {
          for (const [index, item] of plan.entries()) {
            const dispatchStarted = performance.now();
            const receipt = await this.dispatchStep(scope, context, binding, item, index, plan.length > 1 ? 300 : 0);
            clocks.dispatchMs = performance.now() - dispatchStarted;
            if (receipt.state === 'dispatched' || receipt.state === 'verified') {
              scope.timing?.onAction();
              this.clearTurnFailures(context, scope.turnId);
              if (context.lastSemanticFailure?.observationId === input.observationId) {
                context.lastSemanticFailure = undefined;
              }
            } else if (receipt.failureReason) {
              if (receipt.failureReason === 'unsupported_action' || receipt.failureReason === 'pattern_unsupported'
                  || receipt.failureReason === 'capability_insufficient') {
                context.semanticInsufficientObserved = true;
              }
              if (item.step.kind !== 'click_point' && item.step.kind !== 'press') {
                context.lastSemanticFailure = {
                  at: Date.now(), observationId: input.observationId,
                  reason: receipt.failureReason, tool: 'desktop_act',
                };
              }
              const failCode: DesktopErrorCode = receipt.failureReason === 'stale_observation'
                ? 'stale_observation'
                : receipt.failureReason === 'target_changed'
                  ? 'target_changed'
                  : receipt.failureReason === 'unsupported_action'
                    ? 'capability_insufficient'
                    : receipt.failureReason === 'driver_unavailable'
                      ? 'driver_unavailable'
                      : 'action_blocked';
              const key = `desktop_act:${failCode}`;
              const counts = context.turnFailureCounts.get(scope.turnId) ?? new Map<string, number>();
              context.turnFailureCounts.set(scope.turnId, counts);
              const consecutive = (counts.get(key) ?? 0) + 1;
              counts.set(key, consecutive);
              const limit = failCode === 'stale_observation' || failCode === 'driver_unavailable' ? 3 : 2;
              if (consecutive >= limit) {
                const hint = desktopRecoveryHint(failCode, receipt.failureReason);
                postActionNote = `同类失败已连续出现 ${consecutive} 次，已停止无效重试。${hint}`;
              }
            }
            this.trackReplay(context, item, receipt);
            receipts.push(receipt);
            // 只有已发出或已核实的步骤才允许继续；未派发或结果未知立刻停止剩余步骤。
            if (receipt.state !== 'verified' && receipt.state !== 'dispatched') break;
          }
          while (receipts.length < plan.length) {
            receipts.push(this.refused(plan[receipts.length], receipts.length, 'action_blocked', 'precondition_failed',
              '前一步未核实，本步没有发出'));
          }
          // 动作发出后原观察与读取快照失效；waitFor 要用原观察定位控件，所以先等待再清空。
          const last = receipts[receipts.length - 1];
          const includeValues = context.lastIncludeValues || plan.some(item => item.step.kind === 'set_value');
          if (input.waitFor && last.state !== 'not_dispatched') {
            const waitStarted = performance.now();
            const endValidation = scope.timing?.onValidation();
            try {
              const rawWait = await this.waitOnce(scope, context, binding, input.waitFor, includeValues);
              // act 已通过顶层 observation 返回最新观察，wait 子字段不重复塞同一份大对象。
              if (rawWait.observation) {
                observation = rawWait.observation;
                const { observation: _omitted, ...waitMeta } = rawWait;
                void _omitted;
                wait = waitMeta;
              } else {
                wait = rawWait;
              }
              // waitOnce 命中时已核验窗口并刷新观察，回执与后续动作必须沿用同一个 ID。
              if (wait.matched && !observation && context.latest?.observation.observationId === wait.observationId) {
                observation = context.latest.observation;
              }
              postcondition = wait.matched
                ? { status: 'verified' }
                : { status: 'unverified', reason: 'timeout' };
            } catch (error) {
              // 动作已经发出：不能让后置等待的异常冒泡到外层工具包装，避免已生效动作被误报为 not_dispatched。
              const reason = scope.signal.aborted || failureReasonOf(error) === 'cancelled'
                ? 'interrupted'
                : ['window_changed', 'target_changed'].includes(failureReasonOf(error))
                  ? 'window_changed'
                  : 'verification_error';
              postcondition = { status: 'unverified', reason };
              postActionNote = '动作已发出，但后置条件未核实；请重新 desktop_observe 核对实际效果，不要重复动作。';
              context.latest = undefined;
              context.base = undefined;
              context.reads.clear();
            } finally {
              endValidation?.();
              clocks.appResponseMs = performance.now() - waitStarted;
            }
          }
          // 有动作发出（或派发前发现目标、窗口已变化）时原观察与读取快照失效；
          // 整批都未发出且目标未变时观察仍然有效，模型修正参数后可以直接重试。
          const dispatched = receipts.some(receipt => receipt.state !== 'not_dispatched');
          const invalidated = receipts.some(receipt => ['target_changed', 'window_changed', 'lease_lost', 'user_took_over', 'driver_unavailable']
            .includes(receipt.failureReason ?? ''));
          if ((dispatched || invalidated) && !observation) {
            context.latest = undefined;
            context.base = undefined;
            context.reads.clear();
          }
          const shouldObserveAfter = this.isAdaptive()
            ? input.observeAfter !== false
            : Boolean(input.observeAfter || input.waitFor);
          if (!observation && shouldObserveAfter && last.state !== 'not_dispatched' && last.state !== 'unknown' && (!wait || wait.matched) && !postActionNote) {
            const observedAt = performance.now();
            const endValidation = scope.timing?.onValidation();
            try {
              const info = await this.ensureDriver(scope.signal);
              const next = await this.observeWindow(binding, info, context, includeValues, scope.signal);
              context.latest = next;
              context.base = next;
              context.baseFilter = observationFilter({ includeValues });
              observation = next.observation;
            } catch {
              // 动作已经发出（例如点击关闭按钮）：刷新观察失败时保留真实回执，绝不伪装成未派发。
              postcondition ??= { status: 'unverified', reason: 'observation_error' };
              postActionNote = '动作已发出，但动作后观察失败（目标窗口可能已关闭或变化）；请核对后再操作，不要重复动作。';
              context.latest = undefined;
              context.base = undefined;
              context.reads.clear();
            } finally {
              endValidation?.();
              clocks.feedbackMs = performance.now() - observedAt;
            }
          }
          settleError = last.state === 'unknown' ? desktopError('driver_unavailable').message : null;
        } finally {
          this.settleIdle(context, settleError);
        }
        const last = receipts[receipts.length - 1];
        const failedAt = receipts.findIndex(receipt => receipt.state === 'not_dispatched');
        const sent = receipts.filter(receipt => receipt.state !== 'not_dispatched').length;
        let next = desktopActGuidance[last.state];
        const submittedStep = plan.find(item => item.step.kind === 'set_value' && item.step.submit === true);
        if (postActionNote) next = postActionNote;
        else if (last.state !== 'unknown') {
          if (last.failureReason === 'precondition_failed' && last.error) {
            next = last.error;
          } else if (last.failureReason === 'unsupported_action' || receipts[failedAt]?.failureReason === 'unsupported_action') {
            next = '目标控件不支持此动作，不要重复尝试同一动作或变换无效参数。请说明能力限制。';
          } else if (wait?.timedOut) {
            next = '动作已发出，但等待条件超时；请重新 desktop_observe 确认目标应用的当前状态，不要重复动作。';
          } else if (submittedStep && (last.state === 'verified' || last.state === 'dispatched')) {
            next = `已语义输入并提交（当前窗口标题：${binding.identity.title.slice(0, 120)}）。${observation ? '已附带最新观察，可直接使用其 observationId 继续。' : '如需继续操作请重新 desktop_observe。'}`;
          } else if (observation) {
            next = '已附带最新观察，继续操作时直接使用其 observationId，无需重复观察。';
          }
        }
        return {
          windowBindingId: binding.windowBindingId, appName: binding.identity.appName, title: binding.identity.title.slice(0, 256),
          receipts, ...(observation ? { observation } : {}), ...(wait ? { wait } : {}),
          ...(postcondition ? { postcondition } : {}),
          next: plan.length > 1 && failedAt >= 0
            ? next + ` 本批 ${plan.length} 步中 ${sent} 步已发出，${plan.length - sent} 步没有派发；只继续尚未完成的步骤，不要重跑整批。`
            : next,
        };
      });
    });
  }

  async wait(scope: DesktopScope, input: WaitDesktopInput): Promise<DesktopWaitResult> {
    const clocks: Partial<Clocks> = {};
    return this.measured('semantic', clocks, async () => {
      return this.runScoped(scope, async (scope, context) => {
        const binding = this.assertReady(scope, context);
        if (input.windowBindingId !== undefined && binding.windowBindingId !== input.windowBindingId) {
          throw desktopError('not_bound');
        }
        if (input.observationId !== undefined && context.latest?.observation.observationId !== input.observationId) {
          throw desktopError('stale_observation');
        }
        await this.ensureDriver(scope.signal);
        this.assertReady(scope, context);
        const started = performance.now();
        const result = await this.waitOnce(scope, context, binding, input.condition);
        clocks.appResponseMs = performance.now() - started;
        if (result.timedOut) {
          this.noteTurnFailure(context, scope.turnId, 'desktop_wait', desktopError('timeout'));
        } else {
          this.clearTurnFailures(context, scope.turnId);
        }
        return result;
      });
    });
  }

  // ---------- 人工交接 ----------

  async requestHandoff(scope: DesktopScope, input: { windowBindingId: string; reason: string }): Promise<DesktopPublicState> {
    // 登记交接在会话队列里完成，等待交还不占队列：取消、停止与用户操作仍能及时进入。
    const pending = await this.runScoped(scope, async (scope, context) => {
      const binding = this.assertReady(scope, context);
      if (binding.windowBindingId !== input.windowBindingId) throw desktopError('not_bound');
      if (context.handoff) return context.handoff;
      // 停止派发：冻结当前动作状态，等待用户处理。
      context.latest = undefined;
      context.base = undefined;
      context.reads.clear();
      let settle!: (action: 'resume' | 'cancel') => void;
      const done = new Promise<'resume' | 'cancel'>(resolve => { settle = resolve; });
      context.handoff = {
        reason: input.reason, turnId: scope.turnId, done,
        finish: action => {
          scope.signal.removeEventListener('abort', abort);
          context.handoff = undefined;
          settle(action);
        },
      };
      const abort = () => context.handoff?.finish('cancel');
      scope.signal.addEventListener('abort', abort, { once: true });
      this.setPhase(context, 'handoff', 'handoff_pending');
      const event = {
        sessionId: scope.sessionId, turnId: scope.turnId, windowBindingId: binding.windowBindingId,
        appName: binding.identity.appName, title: binding.identity.title.slice(0, 256), reason: input.reason,
      };
      this.publish('desktop_handoff_required', event, scope.turnId,
        this.appendEvent(context, 'desktop_handoff_required', event, scope.turnId));
      return context.handoff;
    });
    let onAbort: (() => void) | undefined;
    const endHandoff = scope.timing?.onHandoff();
    const action = await Promise.race([
      pending.done,
      new Promise<'cancel'>((_resolve, reject) => {
        onAbort = () => reject(scope.signal.reason);
        scope.signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]).finally(() => {
      endHandoff?.();
      if (onAbort) scope.signal.removeEventListener('abort', onAbort);
    });
    scope.signal.throwIfAborted();
    // 用户交还后旧观察全部失效，必须重新观察才能继续。
    // 不可硬写 idle/null：期间若已进入 quarantined、stopping 或 user_took_over，必须保留原有安全状态。
    const context = this.context(scope.sessionId);
    context.latest = undefined;
    context.base = undefined;
    context.reads.clear();
    if (action === 'cancel') {
      if (context.phase === 'handoff' && context.blocking !== 'user_took_over') {
        this.settleIdle(context);
      }
      throw desktopError('cancelled', '人工接管已取消');
    }
    this.settleIdle(context);
    return this.publicState(scope.sessionId);
  }

  private appendEvent(context: SessionContext, type: string, payload: object, turnId?: string): string | undefined {
    try {
      return this.writer
        ? this.writer.enqueueAppend(context.sessionId, 'system', type, payload, undefined, undefined, turnId).eventId
        : this.store.append(context.sessionId, 'system', type, payload);
    } catch {
      return undefined;
    }
  }

  /** 用户在界面上交还或取消人工接管。 */
  resolveHandoff(sessionId: string, action: 'resume' | 'cancel'): DesktopPublicState {
    const context = this.contexts.get(sessionId);
    if (!context?.handoff) return this.publicState(sessionId);
    const windowBindingId = context.binding?.windowBindingId ?? '';
    context.handoff.finish(action);
    {
      const event = { sessionId, action, windowBindingId };
      this.publish('desktop_handoff_resolved', event, undefined,
        this.appendEvent(context, 'desktop_handoff_resolved', event));
    }
    return this.publicState(sessionId);
  }

  // ---------- 视觉辅助（按需） ----------

  /**
   * 校验截图发送目的地是否已获授权：
   * - 已开启对应全局开关且实际接收目的地与已批准目标完全一致时直接放行；
   * - 本轮已独立确认过同一精确目的地时直接复用；
   * - 自适应模式下未经授权时请求一次 L3 强确认（绝不静默发送，也不修改全局设置）；
   * - legacy 模式下保持原有行为（直接返回不可用）。
   */
  private async ensureVisionDestinationAuthorized(
    scope: DesktopScope,
    context: SessionContext,
    binding: DesktopBinding,
    destination: {
      kind: 'session' | 'external' | 'vision_service';
      key: string;
      label: string;
      preauthorized?: boolean;
      externalHistoryWarning?: boolean;
    },
  ): Promise<boolean> {
    const config = this.config();
    if (destination.kind === 'session' && config.sessionImageProjection) return true;
    if (destination.kind === 'external' && config.externalImageProjection) return true;
    if (destination.kind === 'vision_service' && destination.preauthorized === true) return true;
    if (binding.authorizedVisionDestinations.has(destination.key)) return true;
    if (!this.isAdaptive()) return false;
    const target = `窗口截图 -> ${destination.label}`;
    const fingerprint = operationFingerprint('desktop_screenshot', target);
    if (this.denials?.wasDeniedInTurn(scope.sessionId, scope.turnId, fingerprint)) {
      throw desktopError('vision_unavailable', `已拒绝将截图发送到「${destination.label}」；你可以继续不依赖视觉的语义工作，或请求人工接管`);
    }
    const warning = destination.externalHistoryWarning
      ? '注意：外部 Agent 收到图片后可能会写入其自身会话历史。'
      : '仅发送本次任务所需的局部/窗口截图（密码框等敏感区域已自动遮罩），不会修改全局设置，也不会发往其他未授权服务。';
    try {
      await this.approve(scope, context, {
        toolName: 'desktop_screenshot',
        commandOrPath: target,
        title: '允许将窗口截图发送到以下服务？',
        detail: `目标应用：${binding.identity.appName}（窗口：${binding.identity.title.slice(0, 120)}）\n`
          + `数据去向：${destination.label}\n`
          + `说明：${warning}\n`
          + '仅对本轮当前目的地有效；更换服务或拒绝后可继续不依赖视觉的语义操作。',
        riskLevel: 'L3',
        allowSession: false,
        guardrailReason: '截图将发送给新的模型或外部 Agent，需要明确确认数据去向',
        targetIdentity: binding.identity,
        triggerReason: 'vision_destination',
        taskId: binding.taskId,
        effectiveGrant: binding,
        requested: { capabilities: [...binding.capabilities], mode: binding.mode },
      });
    } catch (error) {
      if (error instanceof DesktopError && error.desktopCode === 'approval_denied') {
        throw desktopError('vision_unavailable', `已拒绝将截图发送到「${destination.label}」；可继续不依赖视觉的语义操作`);
      }
      throw error;
    }
    binding.authorizedVisionDestinations.add(destination.key);
    return true;
  }

  async screenshot(scope: DesktopScope, input: ScreenshotDesktopInput): Promise<DesktopScreenshotResult> {
    const clocks: Partial<Clocks> = {};
    return this.measured('visual', clocks, async () => {
      return this.runScoped(scope, async (scope, context) => {
        const binding = await this.bind(scope, context, {
          windowBindingId: input.windowBindingId, needs: ['vision'], toolName: 'desktop_screenshot', signal: scope.signal,
        });
        this.assertReady(scope, context);
        if (!atLeast(this.stage(), 'm3')) throw desktopError('vision_unavailable', '当前阶段未开放视觉辅助');
        const info = await this.ensureDriver(scope.signal);
        this.assertReady(scope, context);
        if (!info.capabilities.vision) throw desktopError('vision_unavailable', '当前平台驱动不支持窗口捕获');
        const config = this.config();
        const isExternal = scope.channel === 'external';
        let projection: DesktopScreenshotResult['projection'] = 'none';
        if (this.isAdaptive()) {
          if (isExternal) {
            if (config.externalImageProjection || binding.authorizedVisionDestinations.has('external')) {
              projection = 'external';
            } else if (config.sessionImageProjection || this.hasPreauthorizedOverrideVision(scope.sessionId) || this.locateAvailable(scope.sessionId)) {
              // 已有其他视觉定位或会话用途时仅返回句柄，绝不静默将图片发往外部 Agent；后续 locate 仍精确核对目的地。
              projection = 'none';
            } else {
              const allowed = await this.ensureVisionDestinationAuthorized(scope, context, binding, {
                kind: 'external', key: 'external', label: '当前外部 Agent（MCP 通道）', externalHistoryWarning: true,
              });
              if (allowed) projection = 'external';
            }
          } else {
            const sessionDestKey = this.sessionDestinationKey(scope.sessionId);
            if (config.sessionImageProjection || binding.authorizedVisionDestinations.has(sessionDestKey)) {
              projection = 'session';
            } else if (this.hasPreauthorizedOverrideVision(scope.sessionId)) {
              // 已预授权指定覆盖模型但关闭了会话投影：保留句柄给该覆盖服务使用，不静默发给会话模型。
              projection = 'none';
            } else {
              const status = this.resolveVisionStatus(scope.sessionId);
              const label = status.sessionModel
                ? `当前会话模型（${status.sessionModel.modelId} · ${status.sessionModel.providerName}）`
                : '当前会话模型';
              const allowed = await this.ensureVisionDestinationAuthorized(scope, context, binding, {
                kind: 'session', key: sessionDestKey, label,
              });
              if (allowed) projection = 'session';
            }
          }
        } else {
          if (!config.sessionImageProjection && !config.externalImageProjection && !this.locateAvailable(scope.sessionId)) {
            throw desktopError('vision_unavailable', '未选择任何图像去向，截图不会发送给任何模型');
          }
          projection = isExternal
            ? (config.externalImageProjection ? 'external' : 'none')
            : (config.sessionImageProjection ? 'session' : 'none');
        }
        const permissions = wirePermissionsResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.permissions, {}, { signal: scope.signal }));
        this.lastPermissions = permissions;
        if (permissions.screenRecording !== true) {
          this.reportMissingPermission(
            context, scope.turnId, 'screenRecording',
            '缺少系统「屏幕录制」权限，无法截取目标窗口；请在系统设置中授权后重试',
          );
        }
        // 视觉观察期：截图前再次核验目标窗口身份，确保只采集用户授权的正确窗口。
        await this.verifyWindow(binding.identity, scope.signal, context);
        const captured = performance.now();
        const result = wireCaptureResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.capture, {
          window: binding.identity, roi: input.roi ?? null, maxLongEdge: COMPUTER_USE_LIMITS.frame.maxLongEdge,
        }, { signal: scope.signal, timeoutMs: 8000 }));
        clocks.observeMs = clocks.transportMs = performance.now() - captured;
        scope.timing?.onScreenshot();
        context.windowLogicalSize = { width: result.windowWidth, height: result.windowHeight };
        const frame = this.frames.put({
          bytes: Buffer.from(result.bytes, 'base64'), mimeType: result.mimeType, width: result.width, height: result.height,
          scale: result.scale, roi: result.roi, frameRevision: result.frameRevision,
          owner: {
            sessionId: scope.sessionId, turnId: scope.turnId, windowBindingId: binding.windowBindingId,
            grantEpoch: binding.grantEpoch, driverGeneration: info.driverGeneration,
          },
        });
        return {
          screenshotId: frame.handle.screenshotId, width: frame.handle.width, height: frame.handle.height,
          mimeType: frame.handle.mimeType, frameRevision: frame.handle.frameRevision, capturedAt: frame.handle.capturedAt,
          expiresAt: frame.handle.expiresAt, window: { width: result.windowWidth, height: result.windowHeight, scale: result.scale },
          roi: result.roi, projection,
          targetAppName: binding.identity.appName,
          targetTitle: binding.identity.title.slice(0, 120),
          targetVerified: true,
          ...(result.redactions?.length ? { redactions: result.redactions } : {}),
        };
      });
    });
  }

  /**
   * 在模型请求边界投影截图：校验句柄、轮次、窗口、授权与驱动代次后才临时取回字节。
   * 调用方只把图像放进本次模型请求，不写入持久化工具事件、会话历史或日志。
   */
  projectFrame(scope: Pick<DesktopScope, 'sessionId' | 'turnId'>, screenshotId: string, audience: 'session' | 'external' | 'vision'): { bytes: Buffer; mimeType: string } {
    const context = this.contexts.get(scope.sessionId);
    const binding = context?.binding;
    if (!binding || binding.turnId !== scope.turnId) throw desktopError('frame_expired');
    const frame = this.frames.get(screenshotId, {
      sessionId: scope.sessionId, turnId: scope.turnId, windowBindingId: binding.windowBindingId,
      grantEpoch: binding.grantEpoch, driverGeneration: binding.driverGeneration,
    });
    const allowed = this.canProjectFrame(scope, screenshotId, audience);
    if (!allowed) throw desktopError('vision_unavailable', '未授权把截图发送到该去向');
    return { bytes: frame.bytes, mimeType: frame.handle.mimeType };
  }

  async locate(scope: DesktopScope, input: LocateDesktopInput): Promise<DesktopLocateResult> {
    const clocks: Partial<Clocks> = {};
    return this.measured('visual', clocks, async () => {
      return this.runScoped(scope, async (scope, context) => {
        const binding = this.assertReady(scope, context);
        if (binding.windowBindingId !== input.windowBindingId) throw desktopError('not_bound');
        if (!this.vision || !this.visionResolver) throw desktopError('vision_unavailable');
        if (!this.locateAvailable(scope.sessionId)) throw desktopError('vision_unavailable', this.resolveVisionStatus(scope.sessionId).summary);
        if (!bindingCovers(binding, 'vision')) throw desktopError('vision_unavailable', '当前授权不包含视觉辅助');
        const resolved = invokeVisionResolver(this.visionResolver, { sessionId: scope.sessionId, signal: scope.signal });
        if ('error' in resolved) throw desktopError('vision_unavailable', resolved.error);
        const config = this.config();
        const destLabel = `${resolved.modelId} · ${resolved.providerName}`;
        if (resolved.source === 'session') {
          const sessionDestKey = `session:${resolved.providerId ?? resolved.providerName}:${resolved.modelId}`;
          const allowed = await this.ensureVisionDestinationAuthorized(scope, context, binding, {
            kind: 'session',
            key: sessionDestKey,
            label: `当前会话模型（${destLabel}）`,
          });
          if (!allowed) throw desktopError('vision_unavailable', '未授权将截图发送给当前会话模型');
        } else {
          const destKey = this.visionDestinationKey(resolved);
          const preauthorized = this.isPreauthorizedOverrideVision(config, resolved);
          const label = resolved.source === 'utility'
            ? `辅助视觉模型（${destLabel}）`
            : `视觉定位覆盖模型（${destLabel}）`;
          const allowed = await this.ensureVisionDestinationAuthorized(scope, context, binding, {
            kind: 'vision_service',
            key: destKey,
            label,
            preauthorized,
          });
          if (!allowed) throw desktopError('vision_unavailable', `未授权将截图发送给「${destLabel}」`);
        }
        const frame = this.frames.get(input.screenshotId, {
          sessionId: scope.sessionId, turnId: scope.turnId, windowBindingId: binding.windowBindingId,
          grantEpoch: binding.grantEpoch, driverGeneration: binding.driverGeneration,
        });
        const observationElements = context.latest?.observation.elements ?? [];
        const profile = inspectDesktopProfile(binding.identity, observationElements);
        const hints = observationElements.map(element => ({
          ...element, box: element.box ? windowToFrameBox(element.box, frame) : undefined,
        })) as DesktopElementInfo[];
        const sensitiveBoxes = observationElements
          .filter(element => isDesktopSensitiveElement(element) && element.box)
          .map(element => windowToFrameBox(element.box as DesktopBox, frame));
        const somMarks = buildSomMarks(observationElements, {
          width: frame.handle.width, height: frame.handle.height, roi: frame.roi, scale: frame.scale,
        });
        const annotated = annotatePngWithSom(frame.bytes, frame.handle.mimeType, somMarks);
        const started = performance.now();
        const result = await this.vision!.locate({
          image: annotated.buffer, mimeType: annotated.mimeType, width: frame.handle.width, height: frame.handle.height,
          description: input.description, elements: hints,
          ...(annotated.annotated ? { somMarks } : {}),
          sensitiveBoxes,
          ...(profile.hint ? { profileHint: profile.hint } : {}),
          signal: scope.signal,
          resolved: resolved as VisionModelResolution,
          sessionId: scope.sessionId,
        });
        clocks.inferenceMs = performance.now() - started;
        // 截图像素换算为窗口逻辑坐标，保留帧代次与授权信息供后续核对。
        const candidates: DesktopVisionCandidate[] = result.candidates.map(candidate => ({
          ...candidate,
          x: Math.round(candidate.x / frame.scale) + frame.roi.x,
          y: Math.round(candidate.y / frame.scale) + frame.roi.y,
          width: Math.max(1, Math.round(candidate.width / frame.scale)),
          height: Math.max(1, Math.round(candidate.height / frame.scale)),
        }));
        if (candidates.some(candidate => !candidate.matchedElementId)) {
          context.semanticInsufficientObserved = true;
        }
        context.lastLocate = {
          screenshotId: frame.handle.screenshotId,
          frameRevision: frame.handle.frameRevision,
          ...(context.latest?.observation.observationId ? { observationId: context.latest.observation.observationId } : {}),
          candidates,
          at: Date.now(),
        };
        return {
          screenshotId: frame.handle.screenshotId,
          candidates,
          ambiguity: result.ambiguity,
          frameRevision: frame.handle.frameRevision,
          ...(context.latest?.observation.observationId ? { observationId: context.latest.observation.observationId } : {}),
          somMarks: annotated.annotated ? somMarks.length : 0,
          ...(profile.hint ? { profileHint: profile.hint } : {}),
          note: '定位结果只是建议：不会自行点击、切前台或启动键鼠；执行仍需 desktop_act 并满足同一授权与审批。',
        };
      });
    });
  }

  // ---------- 设置 ----------

  async view(): Promise<ComputerUseView> {
    const holder = this.lock.current ?? this.lock.quarantineOrigin;
    const context = holder ? this.contexts.get(holder.sessionId) : undefined;
    let host: ComputerUseView['host'] = null;
    if (this.bridge) {
      try { host = await this.bridge.status(); } catch { host = null; }
    }
    let leaseSessionTitle = '';
    if (holder && context?.binding) {
      try { leaseSessionTitle = this.store.session(holder.sessionId).title; } catch { leaseSessionTitle = ''; }
    }
    return {
      config: this.config(), platform: this.platform, host,
      lease: holder && context?.binding ? {
        sessionId: holder.sessionId, sessionTitle: leaseSessionTitle,
        appName: holder.appName, title: holder.title.slice(0, 256), since: holder.acquiredAt, phase: context.phase,
      } : null,
      quarantined: this.lock.quarantined,
      activeBindingCount: [...this.contexts.values()].filter(
        item => Boolean(item.binding || this.validSessionGrant(item)),
      ).length,
      telemetry: this.telemetry.summary(),
      tools: this.registeredTools(),
      visionStatus: this.resolveVisionStatus(),
      helperLog: this.bridge?.recentLog?.() ?? [],
      authorizationDiagnostics: this.authorizationDiagnostics(),
    };
  }

  /**
   * 设置页自检：核验安装包内的 helper 后按需启动，读出系统权限与可授权应用数量。
   * 只走握手、权限查询和应用枚举：不读取任何窗口内容，不截图，不申请租约。
   */
  async diagnose(): Promise<ComputerUseDiagnostics> {
    const result: ComputerUseDiagnostics = {
      ok: false, at: new Date().toISOString(), stage: 'assets', error: null, reason: null,
      helperVersion: null, protocolVersion: null, platform: null, arch: null, driverGeneration: 0,
      capabilities: null, permissions: null, targetCount: null,
      durationMs: { start: 0, permissions: 0, targets: 0 }, observations: 0, captures: 0, helperLog: [],
    };
    const finish = () => ({ ...result, helperLog: this.bridge?.recentLog?.() ?? [] });
    try {
      if (!this.bridge) {
        result.reason = 'driver_unavailable';
        result.error = '当前运行时未接入电脑操作宿主';
        return finish();
      }
      const status = await this.bridge.status();
      if (!status.available) {
        result.reason = 'driver_unavailable';
        result.error = status.detail ?? '安装包内没有可用的电脑操作 helper';
        return finish();
      }
      result.stage = 'start';
      const started = performance.now();
      const info = await this.ensureDriver();
      result.durationMs.start = Math.round(performance.now() - started);
      result.helperVersion = info.helperVersion;
      result.protocolVersion = info.protocolVersion;
      result.platform = info.platform;
      result.arch = info.arch;
      result.driverGeneration = info.driverGeneration;
      result.capabilities = info.capabilities;
      result.stage = 'permissions';
      const permissionStarted = performance.now();
      const permissions = wirePermissionsResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.permissions, {}));
      result.durationMs.permissions = Math.round(performance.now() - permissionStarted);
      this.lastPermissions = permissions;
      result.permissions = permissions;
      result.stage = 'targets';
      const targetStarted = performance.now();
      const targets = wireTargetListResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.listTargets, {}));
      result.durationMs.targets = Math.round(performance.now() - targetStarted);
      result.targetCount = targets.targets.length;
      result.stage = 'done';
      result.ok = true;
    } catch (error) {
      result.error = error instanceof ApiError ? error.message : '电脑操作自检失败';
      result.reason = failureReasonOf(error);
    }
    return finish();
  }

  /**
   * 计算当前配置与会话实际需要的系统权限集合。
   * 语义模式仅要求辅助功能，不强制要求屏幕录制和输入监控。
   */
  private requiredPermissionKeys(sessionId?: string): DesktopPermissionKey[] {
    const keys = new Set<DesktopPermissionKey>(['accessibility']);
    const config = this.config();
    const needsVisionCapture = atLeast(this.effectiveStage(), 'm3') && (
      config.sessionImageProjection
      || config.externalImageProjection
      || Boolean(config.visionModel && config.visionServiceAllowed)
    );
    if (needsVisionCapture) keys.add('screenRecording');
    const targets = sessionId
      ? (this.contexts.has(sessionId) ? [this.contexts.get(sessionId)!] : [])
      : [...this.contexts.values()];
    for (const context of targets) {
      if (context.missingPermission) keys.add(context.missingPermission);
    }
    return [...keys];
  }

  /**
   * 刷新系统权限并按需安全重启原生 helper：
   * - 不重启整个 CreaOne 应用；
   * - 未启用时不启动 helper；隔离或活跃租约期间禁止重启 helper；
   * - 探测失败时清空旧权限快照并明确返回 probeStatus=failed，不伪装成已授权；
   * - macOS 下仅对当前实际需要的权限判定是否提示重启（helper 或 CreaOne 主应用）。
   */
  async refreshPermissions(options: { restartHelper?: boolean; sessionId?: string } = {}): Promise<DesktopPermissionRefreshResult> {
    const unknown: DesktopHostStatus['permissions'] = { accessibility: null, screenRecording: null, inputObservation: null };
    if (!this.config().enabled) {
      return {
        view: await this.view(),
        permissions: this.lastPermissions ?? unknown,
        restarted: false,
        restartNeeded: false,
        restartBlockedReason: 'disabled',
        restartTarget: null,
        probeStatus: 'ok',
        probeError: null,
      };
    }
    if (!this.bridge) {
      return {
        view: await this.view(),
        permissions: this.lastPermissions ?? unknown,
        restarted: false,
        restartNeeded: false,
        restartBlockedReason: 'host_unavailable',
        restartTarget: null,
        probeStatus: 'ok',
        probeError: null,
      };
    }
    if (this.lock.quarantined) {
      return {
        view: await this.view(),
        permissions: this.lastPermissions ?? unknown,
        restarted: false,
        restartNeeded: true,
        restartBlockedReason: 'quarantined',
        restartTarget: 'helper',
        probeStatus: 'ok',
        probeError: null,
      };
    }
    const statusBefore = await this.bridge.status();
    if (!statusBefore.available) {
      return {
        view: await this.view(),
        permissions: statusBefore.permissions ?? unknown,
        restarted: false,
        restartNeeded: false,
        restartBlockedReason: 'host_unavailable',
        restartTarget: null,
        probeStatus: 'ok',
        probeError: null,
      };
    }
    const wasRunning = this.helperRunning || statusBefore.running;
    let restarted = false;
    let restartBlockedReason: DesktopPermissionRefreshResult['restartBlockedReason'] = null;
    if (options.restartHelper) {
      if (this.lock.phaseState === 'active' || this.lock.phaseState === 'stopping') {
        restartBlockedReason = 'lease_active';
      } else {
        await this.shutdownHelper();
        restarted = true;
      }
    }
    let permissions: DesktopHostStatus['permissions'] = unknown;
    let probeStatus: 'ok' | 'failed' = 'ok';
    let probeError: string | null = null;
    try {
      await this.ensureDriver();
      permissions = wirePermissionsResultSchema.parse(await this.call(DESKTOP_RPC_METHODS.permissions, {}));
      this.lastPermissions = permissions;
    } catch (error) {
      // 探测失败时清空旧权限快照，绝不把失败或过期缓存误报为已授权。
      this.lastPermissions = null;
      permissions = unknown;
      probeStatus = 'failed';
      probeError = error instanceof Error && error.message ? error.message : '无法探测系统权限';
      return {
        view: await this.view(),
        permissions,
        restarted,
        restartNeeded: false,
        restartBlockedReason,
        restartTarget: null,
        probeStatus,
        probeError,
      };
    }
    const targets = options.sessionId
      ? (this.contexts.has(options.sessionId) ? [this.contexts.get(options.sessionId)!] : [])
      : [...this.contexts.values()];
    for (const context of targets) {
      const missing = context.missingPermission;
      if (missing && permissions[missing] === true) {
        context.missingPermission = null;
        for (const seen of context.notifiedMissingPermissions.values()) seen.delete(missing);
        context.turnFailureCounts.clear();
        if (context.blocking === 'permission_missing' || context.phase === 'idle') {
          this.setPhase(context, 'idle', context.binding ? null : 'not_bound', null);
        }
      }
    }
    const requiredKeys = this.requiredPermissionKeys(options.sessionId);
    const missingRequired = requiredKeys.filter(key => permissions[key] === false);
    let restartNeeded = false;
    let restartTarget: 'helper' | 'app' | null = null;
    if (this.platform === 'darwin') {
      if (restartBlockedReason === 'lease_active') {
        restartNeeded = true;
        restartTarget = 'helper';
      } else if (missingRequired.length > 0) {
        if (wasRunning && !restarted) {
          restartNeeded = true;
          restartTarget = 'helper';
        } else if (restarted && missingRequired.includes('screenRecording')) {
          restartNeeded = true;
          restartTarget = 'app';
        }
      }
    }
    return {
      view: await this.view(),
      permissions,
      restarted,
      restartNeeded,
      restartBlockedReason,
      restartTarget,
      probeStatus,
      probeError,
    };
  }

  /** 配置变化立即生效：关闭能力、收紧策略或收紧图像去向时撤销全部授权并停掉 helper。 */
  async patchConfig(patch: ComputerUseConfigPatchInput): Promise<ComputerUseConfig> {
    const before = this.config();
    const next = this.store.patchComputerUseConfig(patch);
    const tightened = next.enabled === false
      || (before.stagePolicy !== 'legacy' && next.stagePolicy === 'legacy')
      || (before.stage !== next.stage && next.stagePolicy === 'legacy')
      || !sameVisionModelTarget(before.visionModel, next.visionModel)
      || (before.visionServiceAllowed && !next.visionServiceAllowed)
      || (before.sessionImageProjection && !next.sessionImageProjection)
      || (before.externalImageProjection && !next.externalImageProjection);
    if (tightened) await this.revokeAll();
    return next;
  }
}

/** 语义元素的窗口坐标换算成截图像素坐标，用于把视觉建议对回控件。 */
function windowToFrameBox(box: DesktopBox, frame: StoredFrame): DesktopBox {
  return {
    x: (box.x - frame.roi.x) * frame.scale, y: (box.y - frame.roi.y) * frame.scale,
    width: box.width * frame.scale, height: box.height * frame.scale,
  };
}
