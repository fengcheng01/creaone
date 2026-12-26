import { z } from 'zod';
import {
  COMPUTER_USE_LIMITS, COMPUTER_USE_PROTOCOL_VERSION, desktopActionKinds, desktopModes, desktopRoles,
} from '../../../common/computer-use.ts';

/**
 * helper ↔ 宿主的线协议：JSON-RPC 2.0，按行分隔，经 stdio 传输。
 * 标准输出只传协议消息；诊断走 stderr 且由宿主脱敏截断。
 * 这里只定义方法白名单与响应形状：宿主不接受任何白名单之外的方法，helper 不提供通用命令执行。
 */
export const DESKTOP_RPC_METHODS = Object.freeze({
  initialize: 'initialize',
  permissions: 'permissions/get',
  listTargets: 'targets/list',
  verifyWindow: 'window/verify',
  observe: 'window/observe',
  read: 'window/read',
  act: 'window/act',
  wait: 'window/wait',
  scroll: 'window/scroll',
  capture: 'window/capture',
  stop: 'session/stop',
  ping: 'ping',
} as const);

export type DesktopRpcMethod = (typeof DESKTOP_RPC_METHODS)[keyof typeof DESKTOP_RPC_METHODS];

const desktopRpcMethods = new Set<string>(Object.values(DESKTOP_RPC_METHODS));

export function isDesktopRpcMethod(method: unknown): method is DesktopRpcMethod {
  return typeof method === 'string' && desktopRpcMethods.has(method);
}

const boxSchema = z.object({
  x: z.number(), y: z.number(), width: z.number(), height: z.number(),
}).strict();
const redactionSchema = z.enum(['secure_value', 'sensitive_value', 'field_value', 'long_text', 'image_region']);
const completenessSchema = z.enum(['complete', 'partial', 'unknown']);
const truncatedSchema = z.enum(['node_limit', 'byte_limit', 'depth_limit', 'window_changed', 'capability']);
const permissionsSchema = z.object({
  accessibility: z.boolean().nullable(),
  screenRecording: z.boolean().nullable(),
  inputObservation: z.boolean().nullable(),
}).strict();

/** 窗口身份在线上的形状；标题仅供展示，身份以 pid + 进程启动时间 + 原生窗口标识 + 代次为准。 */
export const wireWindowSchema = z.object({
  pid: z.number().int().positive(),
  processStartTime: z.number().int().nonnegative().optional(),
  appId: z.string().min(1).max(1024),
  nativeWindowId: z.string().min(1).max(64),
  windowEpoch: z.number().int().nonnegative(),
  title: z.string().max(1024),
  appName: z.string().max(256),
}).strict();
export type WireWindow = z.infer<typeof wireWindowSchema>;

export const wireInitializeResultSchema = z.object({
  protocolVersion: z.number().int(),
  helperVersion: z.string().min(1).max(64),
  platform: z.string().min(1).max(32),
  arch: z.string().min(1).max(32),
  pid: z.number().int().positive(),
  permissions: permissionsSchema,
  capabilities: z.object({
    modes: z.array(z.enum(desktopModes)),
    reads: z.array(z.enum(['table', 'list', 'tree', 'text'])),
    vision: z.boolean(),
    inputGuard: z.boolean(),
  }).strict(),
}).strict();
export type WireInitializeResult = z.infer<typeof wireInitializeResultSchema>;

export const wireInitializeParamsSchema = z.object({
  protocolVersion: z.number().int(),
  hostVersion: z.string().max(64),
  /** 宿主心跳间隔；helper 在 idleExitMs 内没有收到任何消息时释放持有的输入并退出。 */
  heartbeatMs: z.number().int().positive(),
  idleExitMs: z.number().int().positive(),
}).strict();

export const wirePermissionsResultSchema = permissionsSchema;

export const wireTargetListResultSchema = z.object({
  targets: z.array(z.object({
    pid: z.number().int().positive(),
    processStartTime: z.number().int().nonnegative().optional(),
    appId: z.string().min(1).max(1024),
    appName: z.string().max(256),
    windows: z.array(z.object({
      nativeWindowId: z.string().min(1).max(64),
      windowEpoch: z.number().int().nonnegative(),
      title: z.string().max(1024),
      minimized: z.boolean().optional(),
      onScreen: z.boolean().optional(),
    }).strict()),
  }).strict()),
  truncated: z.boolean(),
}).strict();
export type WireTargetListResult = z.infer<typeof wireTargetListResultSchema>;

export const wireVerifyWindowResultSchema = z.object({
  ok: z.boolean(),
  window: wireWindowSchema.optional(),
  reason: z.enum(['not_found', 'process_changed', 'window_changed', 'minimized', 'off_screen']).nullable().optional(),
}).strict();
export type WireVerifyWindowResult = z.infer<typeof wireVerifyWindowResultSchema>;

/** 控件的线表示：path 是从窗口根开始的子索引路径，也是观察内唯一的目标定位依据。 */
export const wireElementSchema = z.object({
  path: z.array(z.number().int().min(0).max(4096)).min(1).max(COMPUTER_USE_LIMITS.observation.maxDepth + 1),
  role: z.enum(desktopRoles),
  name: z.string().max(4096).optional(),
  value: z.string().max(8192).optional(),
  enabled: z.boolean(),
  actions: z.array(z.enum(desktopActionKinds)),
  checked: z.enum(['checked', 'unchecked', 'mixed']).optional(),
  offscreen: z.boolean().optional(),
  box: boxSchema.optional(),
  /** 敏感控件：helper 不得回传其值。 */
  secure: z.boolean().optional(),
  redacted: redactionSchema.optional(),
  /** 开发者标识（AX identifier / AutomationId），不是用户内容。 */
  identifier: z.string().max(256).optional(),
  children: z.number().int().nonnegative().optional(),
}).strict();
export type WireElement = z.infer<typeof wireElementSchema>;

export const wireObserveResultSchema = z.object({
  capturedAt: z.string().max(64),
  dataVersion: z.string().max(256).nullable(),
  /** 本次实际读取到的窗口身份；宿主据此核对不是另一个窗口。 */
  window: wireWindowSchema,
  completeness: completenessSchema,
  truncatedReason: truncatedSchema.nullable(),
  redactions: z.array(redactionSchema),
  elements: z.array(wireElementSchema),
}).strict();
export type WireObserveResult = z.infer<typeof wireObserveResultSchema>;

export const wireReadRowSchema = z.object({
  /** 应用提供可靠行标识时给出，否则 null。 */
  id: z.string().max(256).nullable(),
  /** 绝对行索引已知时给出，否则 null。 */
  index: z.number().int().nonnegative().nullable(),
  values: z.array(z.string().max(8192)),
}).strict();
export type WireReadRow = z.infer<typeof wireReadRowSchema>;

export const wireReadResultSchema = z.object({
  capturedAt: z.string().max(64),
  dataVersion: z.string().max(256).nullable(),
  headers: z.array(z.string().max(4096)).nullable(),
  /** table 为多列单元格；list/tree 为单列条目（树形条目带层级路径），每行尽量带可靠身份。 */
  rows: z.array(wireReadRowSchema),
  text: z.string().max(4 * 1024 * 1024).optional(),
  /** 正文字符总数；由子文本收集而成、无法确认是否全部暴露时为 null。 */
  textTotalChars: z.number().int().nonnegative().nullable().optional(),
  visibleRange: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).strict().nullable(),
  expectedTotal: z.number().int().nonnegative().nullable(),
  endReached: z.boolean().nullable(),
  pageKey: z.string().max(128).nullable(),
  completeness: completenessSchema,
  truncatedReason: truncatedSchema.nullable(),
  redactions: z.array(redactionSchema),
}).strict();
export type WireReadResult = z.infer<typeof wireReadResultSchema>;

export const wireActionReceiptStates = ['not_dispatched', 'dispatched', 'verified', 'unknown'] as const;

export const wireActResultSchema = z.object({
  state: z.enum(wireActionReceiptStates),
  reason: z.enum([
    'stale_observation', 'target_changed', 'ambiguous_target', 'sensitive_target', 'not_enabled', 'not_operable',
    'window_changed', 'blocked_by_dialog', 'cancelled', 'user_took_over', 'precondition_failed', 'unsupported_action',
  ]).nullable().optional(),
  after: wireElementSchema.optional(),
}).strict();
export type WireActResult = z.infer<typeof wireActResultSchema>;

export const wireWaitResultSchema = z.object({
  matched: z.boolean(),
  elapsedMs: z.number().int().nonnegative(),
  element: wireElementSchema.optional(),
}).strict();
export type WireWaitResult = z.infer<typeof wireWaitResultSchema>;

/** wait 的线上条件：path 是已知控件的路径，selector 用于尚未出现或需要按语义查找的控件。 */
export const wireWaitConditionSchema = z.object({
  path: z.array(z.number().int().min(0).max(4096)).min(1).max(COMPUTER_USE_LIMITS.observation.maxDepth + 1).optional(),
  selector: z.object({
    role: z.enum(desktopRoles).optional(),
    name: z.string().max(256).optional(),
    nameContains: z.string().max(256).optional(),
    value: z.string().max(256).optional(),
  }).strict().optional(),
  gone: z.boolean().optional(),
  textContains: z.string().max(256).optional(),
  valueEquals: z.string().max(256).optional(),
  enabled: z.boolean().optional(),
  checked: z.boolean().optional(),
}).strict();

export const wireScrollResultSchema = z.object({
  state: z.enum(wireActionReceiptStates),
  reason: z.enum(['precondition_failed', 'unsupported_action', 'window_changed', 'user_took_over']).nullable().optional(),
  pageKey: z.string().max(128).nullable(),
  endReached: z.boolean().nullable(),
}).strict();
export type WireScrollResult = z.infer<typeof wireScrollResultSchema>;

export const wireCaptureResultSchema = z.object({
  mimeType: z.enum(['image/jpeg', 'image/png']),
  /** 截图像素尺寸。 */
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  bytes: z.string().min(1).max(2 * COMPUTER_USE_LIMITS.frame.maxBytes),
  frameRevision: z.number().int().nonnegative(),
  /** 目标窗口的逻辑尺寸与每逻辑点的像素数（Retina / 高 DPI）。 */
  windowWidth: z.number().positive(),
  windowHeight: z.number().positive(),
  scale: z.number().positive(),
  /** 实际截取的区域（窗口逻辑坐标）。 */
  roi: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).strict(),
  /** 截图时已涂黑遮罩的敏感区域类别。 */
  redactions: z.array(z.enum(['secure_value', 'sensitive_value', 'field_value', 'long_text', 'image_region'])).optional(),
}).strict();
export type WireCaptureResult = z.infer<typeof wireCaptureResultSchema>;

export const wireStopResultSchema = z.object({
  released: z.boolean(),
  inFlight: z.number().int().nonnegative(),
}).strict();
export type WireStopResult = z.infer<typeof wireStopResultSchema>;

export const wirePingResultSchema = z.object({
  pong: z.literal(true),
  inFlight: z.number().int().nonnegative(),
}).strict();

/** helper 主动上报的事件。 */
export const wireNotificationSchema = z.object({
  type: z.enum(['window_closed', 'user_input', 'emergency_stop', 'blocked_by_dialog', 'permission_changed']),
  window: wireWindowSchema.partial({ title: true, appName: true, processStartTime: true }).optional(),
  permissions: permissionsSchema.optional(),
}).strict();
export type WireNotification = z.infer<typeof wireNotificationSchema>;

export type JsonRpcId = number | string;
export interface JsonRpcRequest { jsonrpc: '2.0'; id: JsonRpcId; method: string; params?: unknown }
export interface JsonRpcNotification { jsonrpc: '2.0'; method: string; params?: unknown }
export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** helper 对请求的统一错误码：宿主据此区分「未发出」与「结果未知」。 */
export const DESKTOP_RPC_ERROR = Object.freeze({
  invalidRequest: -32602,
  methodNotFound: -32601,
  notDispatched: 4001,
  unknownOutcome: 4002,
  permissionMissing: 4003,
  unsupported: 4004,
  internal: 5001,
} as const);

/** 把一行 stdio 输出解析成协议消息；空行或非法 JSON 返回 null。 */
export function parseRpcLine(line: string): JsonRpcMessage | null {
  const text = line.trim();
  if (!text) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || (parsed as { jsonrpc?: unknown }).jsonrpc !== '2.0') return null;
  return parsed as JsonRpcMessage;
}

export function encodeRpcMessage(message: JsonRpcMessage): string {
  return JSON.stringify(message) + '\n';
}

/** 校验握手结果：协议主版本必须一致，否则拒绝加载而不是隐式降级。 */
export function handshakeMatches(result: WireInitializeResult): { ok: true } | { ok: false; reason: 'helper_mismatch' } {
  if (result.protocolVersion !== COMPUTER_USE_PROTOCOL_VERSION) return { ok: false, reason: 'helper_mismatch' };
  return { ok: true };
}
