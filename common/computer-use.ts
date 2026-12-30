/**
 * Computer Use（电脑操作）跨端契约：类型、协议常量、错误码与纯判定。
 *
 * 只放跨端共享的纯数据与纯函数：不依赖 Node 内置模块，对后端只做类型引用。
 * 工具入参的 zod schema 在 src/shared/contract.ts，helper 线协议在
 * src/integrations/computer-use/protocol.ts。
 */

/** helper 与宿主之间的线协议主版本；不一致时拒绝启动，不做隐式降级。 */
export const COMPUTER_USE_PROTOCOL_VERSION = 1 as const;
/** 与本宿主配套的 helper 版本范围（manifest.version 必须命中）。 */
export const COMPUTER_USE_HELPER_VERSION = '0.1.0' as const;
/** 工具开放的阶段：M1 语义与断言，M2 增量、微批与分页，M3 视觉（保留用于内部兼容、诊断与回退）。 */
export type ComputerUseStage = 'm1' | 'm2' | 'm3';

/** 调度策略：adaptive 为默认统一自适应体验；legacy 仅用于内部回退或历史回归。 */
export type ComputerUseStagePolicy = 'adaptive' | 'legacy';

/** 电脑操作能力大类：供对话展开明细、状态统计与执行追踪共用。 */
export type DesktopCapabilityKind = 'semantic' | 'visual' | 'drive';

/** 模型图片输入能力判断结果。 */
export type VisionCapabilitySupport = 'supported' | 'unsupported' | 'unknown';

/** 视觉定位模型解析来源：高级覆盖 > 当前会话模型 > 全局辅助模型 > 无。 */
export type VisionModelSource = 'override' | 'session' | 'utility' | 'none';

/** 视觉能力自动探测状态（只读，供设置页与对话区如实展示）。 */
export interface ComputerUseVisionStatus {
  available: boolean;
  source: VisionModelSource;
  support: VisionCapabilitySupport;
  locateModel: { providerId: string; providerName: string; modelId: string; connectionId?: string } | null;
  sessionModel: {
    providerId: string;
    providerName: string;
    modelId: string;
    support: VisionCapabilitySupport;
    source?: string;
    connectionId?: string;
  } | null;
  utilityModel: {
    providerId: string;
    providerName: string;
    modelId: string;
    support: VisionCapabilitySupport;
    source?: string;
    connectionId?: string;
  } | null;
  requiresDestinationConfirm: boolean;
  summary: string;
  /** 视觉能力判断依据来源。 */
  capabilitySource?: 'user' | 'verified' | 'discovered' | 'official' | 'models_dev' | 'heuristic' | 'unknown';
  /** 最近一次真实验证时间（ISO 字符串）。 */
  verifiedAt?: string;
  /** 当能力未知时，可直接触发合成图测试的目标模型。 */
  testTarget?: { providerId: string; providerName: string; modelId: string; connectionId?: string } | null;
  /** 能力未知或不支持时的简洁修复说明。 */
  remediation?: string | null;
}

/** 电脑操作单步工具执行追踪元数据（不含窗口原文、输入正文或截图）。 */
export interface DesktopExecutionTrace {
  capability: DesktopCapabilityKind;
  actions?: number;
  screenshots?: number;
  failureReason?: string;
  recoveryHint?: string;
}

export const COMPUTER_USE_LIMITS = Object.freeze({
  /** 单次观察的深度、节点数、单条字符串与总字节上限。 */
  observation: Object.freeze({ maxDepth: 24, maxNodes: 600, maxStringChars: 256, maxBytes: 96 * 1024 }),
  /** 结构化直读的行数、页数、字符与总字节预算。 */
  read: Object.freeze({ maxRows: 2000, maxPages: 50, maxChars: 20_000, maxBytes: 256 * 1024, timeoutMs: 60_000 }),
  /** 低风险微批的默认步数上限；数量上限不是授权依据。 */
  batchSteps: 8,
  /** 单次 wait 的默认与最长等待。 */
  waitMs: Object.freeze({ default: 5000, max: 15_000, pollMs: 80 }),
  /** 同一绑定保留的未确认动作指纹数量。 */
  unreplayedLimit: 64,
  /** 视觉帧句柄的存活时间与帧环大小。 */
  frame: Object.freeze({ ttlMs: 60_000, ringSize: 3, maxBytes: 6 * 1024 * 1024, maxLongEdge: 1280 }),
  /** 单次授权有效期（同一轮次内）。 */
  grantTtlMs: 30 * 60_000,
  /** 会话级目标窗口授权有效期（同一会话、同一窗口、同一范围内常规操作）。 */
  sessionGrantTtlMs: 30 * 60_000,
  /** helper 进程通信的消息大小、请求超时、握手超时、心跳间隔与 helper 空闲退出时间。 */
  helper: Object.freeze({
    maxMessageBytes: 8 * 1024 * 1024, requestTimeoutMs: 15_000, handshakeTimeoutMs: 5_000,
    pingIntervalMs: 5_000, idleExitMs: 20_000, stderrLineChars: 240,
  }),
});

export const desktopCapabilities = ['read', 'act', 'paginate', 'vision', 'coordinate'] as const;
export type DesktopCapability = (typeof desktopCapabilities)[number];

/** 系统级权限固定枚举：与原生 helper 返回及 macOS 系统设置页跳转一一对应。 */
export const DESKTOP_PERMISSION_KEYS = ['accessibility', 'screenRecording', 'inputObservation'] as const;
export type DesktopPermissionKey = (typeof DESKTOP_PERMISSION_KEYS)[number];

export const desktopModes = ['dry-run', 'background', 'drive'] as const;
/** 桌面操作模式：执行引擎内部状态，不是让用户切换的独立界面。 */
export type DesktopMode = (typeof desktopModes)[number];

export const desktopCapabilityLabels: Readonly<Record<DesktopCapability, string>> = Object.freeze({
  read: '语义观察与结构化读取',
  act: '可逆的界面操作（有后果的操作每次单独确认）',
  paginate: '读取时受控滚动翻页',
  vision: '按需截取该窗口画面用于视觉辅助',
  coordinate: '按坐标执行真实键鼠操作',
});

export const desktopModeLabels: Readonly<Record<DesktopMode, string>> = Object.freeze({
  'dry-run': '仅评估',
  background: '后台语义操作（不抢占前台）',
  drive: '真实键鼠',
});

/**
 * 不允许绑定的高敏感应用（密码管理器、系统认证与安全桌面）。
 * 按应用标识前缀匹配；宿主与 helper 都会拒绝，不能通过模型指令放宽。
 */
export const desktopSensitiveAppPrefixes: readonly string[] = Object.freeze([
  'com.apple.securityagent', 'com.apple.loginwindow', 'com.apple.screensaver', 'com.apple.keychainscreenlockout',
  'com.apple.keychainaccess', 'com.apple.systempreferences', 'com.apple.systemsettings',
  'com.1password', 'com.agilebits', 'com.bitwarden', 'com.keepass', 'org.keepassx', 'com.lastpass', 'com.dashlane',
  'ch.protonpass',
]);

/** Windows 高敏感可执行文件（密码管理器、系统凭据与提权安全界面）。 */
export const desktopSensitiveWindowsExecutables: readonly string[] = Object.freeze([
  '1password.exe', 'bitwarden.exe', 'keepass.exe', 'keepassxc.exe', 'lastpass.exe', 'dashlane.exe', 'protonpass.exe',
  'credentialuibroker.exe', 'consent.exe', 'logonui.exe', 'lockapp.exe', 'secpol.msc',
]);

export function isDesktopSensitiveApp(appId: string): boolean {
  const id = appId.trim().toLowerCase();
  if (!id) return false;
  if (desktopSensitiveAppPrefixes.some(prefix => id === prefix || id.startsWith(prefix + '.') || id.startsWith(prefix + '-'))) {
    return true;
  }
  const base = id.split(/[\\/]/u).pop() ?? id;
  return desktopSensitiveWindowsExecutables.some(name => base === name);
}

/** 常见本机浏览器应用标识：用于防止同轮网页操作被拒后改用真实桌面浏览器绕过。 */
const desktopBrowserAppPatterns: readonly string[] = [
  'com.apple.safari', 'com.google.chrome', 'com.microsoft.edgemac', 'org.mozilla.firefox',
  'company.thebrowser.browser', 'com.brave.browser', 'org.chromium.chromium', 'com.operasoftware.opera',
  'com.vivaldi.vivaldi', 'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'arc.exe', 'opera.exe', 'vivaldi.exe',
];

export function isDesktopBrowserApp(appId: string): boolean {
  const id = appId.trim().toLowerCase();
  if (!id) return false;
  const base = id.split(/[\\/]/u).pop() ?? id;
  return desktopBrowserAppPatterns.some(pattern => id === pattern || id.startsWith(pattern + '.') || base === pattern);
}

/** 首次绑定时按工具用途申请的默认能力包。 */
export const DESKTOP_CAPABILITY_PACKS = Object.freeze({
  read: Object.freeze(['read'] as DesktopCapability[]),
  act: Object.freeze(['read', 'act'] as DesktopCapability[]),
  paginate: Object.freeze(['read', 'paginate'] as DesktopCapability[]),
  vision: Object.freeze(['read', 'vision'] as DesktopCapability[]),
  coordinate: Object.freeze(['read', 'act', 'coordinate'] as DesktopCapability[]),
});

export const desktopActionKinds = [
  'click', 'set_value', 'select', 'toggle', 'scroll', 'focus', 'press', 'click_point',
] as const;
export type DesktopActionKind = (typeof desktopActionKinds)[number];

/** 动作风险：可逆（界面内可恢复的状态变化）或有后果（需独立审批，不进微批）。 */
export type DesktopActionRisk = 'reversible' | 'impactful';

/** 可进入低风险微批或免逐项审批的可信点击控件语义角色（绝不按普通按钮名称放开免审）。 */
export const DESKTOP_REVERSIBLE_CLICK_ROLES: ReadonlySet<string> = new Set([
  'checkbox', 'radio', 'switch', 'tab', 'disclosure', 'popup_button', 'tab_group', 'toolbar_item_toggle', 'tree_item',
]);

/** 不允许读取值或操作的敏感控件；helper 在源头不回传其值。 */
export const DESKTOP_SENSITIVE_ROLES: ReadonlySet<string> = new Set(['secure_text_field', 'password', 'credential']);

/** 跨平台归一后的控件角色：macOS AX 与 Windows UIA 在 helper 内映射到同一组。 */
export const desktopRoles = [
  'button', 'checkbox', 'radio', 'switch', 'tab', 'tab_group', 'disclosure', 'popup_button', 'combobox',
  'menu_item', 'menu_bar', 'link', 'text', 'static_text', 'text_field', 'secure_text_field', 'textarea',
  'search_field', 'table', 'row', 'cell', 'column_header', 'list', 'tree', 'tree_item', 'outline',
  'image', 'group', 'window', 'toolbar', 'toolbar_item_toggle', 'slider', 'spinner', 'progress_bar',
  'scroll_area', 'scroll_bar', 'splitter', 'date_field', 'stepper', 'dialog', 'sheet', 'popover',
  'outline_row', 'layout_area', 'web_area', 'generic', 'unknown',
] as const;
export type DesktopRole = (typeof desktopRoles)[number];

/** 敏感值被排除时如实标记的类别。 */
export type DesktopRedaction = 'secure_value' | 'sensitive_value' | 'field_value' | 'long_text' | 'image_region';

/** 观察不完整的原因。 */
export type DesktopTruncatedReason = 'node_limit' | 'byte_limit' | 'depth_limit' | 'window_changed' | 'capability';

/** 稳定的失败原因码；回执与错误都用它，不回显应用原文。 */
export type DesktopFailureReason =
  | 'stale_observation' | 'target_changed' | 'ambiguous_target' | 'sensitive_target' | 'not_enabled' | 'not_operable'
  | 'window_changed' | 'blocked_by_dialog' | 'budget_exceeded' | 'cancelled' | 'user_took_over' | 'replay_blocked'
  | 'approval_denied' | 'scope_mismatch' | 'mode_not_granted' | 'action_blocked' | 'precondition_failed'
  | 'verification_failed' | 'driver_unavailable' | 'unsupported_action' | 'lease_lost'
  | 'capability_insufficient' | 'pattern_unsupported' | 'not_dispatched';

export interface DesktopBox { x: number; y: number; width: number; height: number }

/** 观察中的一个控件；短 ID 只在当前租约与观察内有效。 */
export interface DesktopElementInfo {
  elementId: string;
  role: DesktopRole;
  /** 标题或标签，已按长度上限截断。 */
  name?: string;
  /** 非敏感显示值；敏感控件与被策略排除的字段缺省。 */
  value?: string;
  parentId?: string;
  depth: number;
  actions: DesktopActionKind[];
  enabled: boolean;
  checked?: 'checked' | 'unchecked' | 'mixed';
  offscreen?: boolean;
  /** 相对目标窗口左上角的点坐标，仅供展示与视觉核对。 */
  box?: DesktopBox;
  /** 该控件被排除的值类别。 */
  redacted?: DesktopRedaction;
  /** 名称或值因长度上限被截断。 */
  truncated?: boolean;
}

/** 目标窗口身份：标题只用于展示，PID 与句柄不得脱离进程身份使用。 */
export interface DesktopWindowIdentity {
  pid: number;
  /** 进程启动时间（Unix 毫秒），防止 PID 复用冒充同一应用。 */
  processStartTime?: number;
  appId: string;
  /** 平台原生窗口标识：macOS 为 CGWindowID，Windows 为 HWND。 */
  nativeWindowId: string;
  /** 窗口代次：窗口重建或重新打开后变化。 */
  windowEpoch: number;
  title: string;
  appName: string;
}

export interface DesktopTarget {
  targetRef: string;
  appName: string;
  appId: string;
  pid: number;
  /** 主窗口标题（最多 120 字符），便于模型一次选中目标窗口而不盲查。 */
  windowTitle?: string;
  /** 该应用当前可授权的窗口数量。 */
  windowCount?: number;
  /** 仅在请求该应用窗口或按 query 命中时返回。 */
  windows?: DesktopWindow[];
}

export interface DesktopWindow {
  targetRef: string;
  title: string;
  windowEpoch: number;
  /** 当前是否最小化、是否在当前桌面空间等展示状态。 */
  minimized?: boolean;
  onScreen?: boolean;
}

export interface DesktopTargetListing {
  targets: DesktopTarget[];
  truncated: boolean;
}

export type DesktopCompleteness = 'complete' | 'partial' | 'unknown';

/** 增量中的 null 清除旧字段；布尔默认值恢复时明确传 false。 */
export type DesktopElementChange = Pick<DesktopElementInfo, 'elementId'> & {
  [K in Exclude<keyof DesktopElementInfo, 'elementId'>]?: DesktopElementInfo[K] | null;
};

export interface DesktopObservationDelta {
  baseObservationId: string;
  baseRevision: number;
  added: DesktopElementInfo[];
  removed: string[];
  changed: DesktopElementChange[];
  /** 差量不可靠时为 true，并附带一份完整观察代替。 */
  unreliable: boolean;
}

export interface DesktopObservation {
  observationId: string;
  capturedAt: string;
  revision: number;
  windowBindingId: string;
  driverGeneration: number;
  grantEpoch: number;
  target: Pick<DesktopWindowIdentity, 'appName' | 'title' | 'appId' | 'pid' | 'nativeWindowId' | 'windowEpoch'>;
  elements: DesktopElementInfo[];
  completeness: DesktopCompleteness;
  truncatedReason?: DesktopTruncatedReason;
  redactions: DesktopRedaction[];
  mode: 'full' | 'delta';
  delta?: DesktopObservationDelta;
  /** 本次要求 delta 但基准不匹配/过期/截断，返回的是完整观察。 */
  fullRequired?: boolean;
  /** 语义覆盖评估：normal 表示控件树信息充足；limited 表示疑似自绘/画布或稀疏控件界面。 */
  semanticCoverage?: 'normal' | 'limited';
  /** 经审查的应用 Profile 提示（仅作工具选择与观察建议，不放宽任何授权或隐私限制）。 */
  profileHint?: string;
}

/** 结构化直读的返回。 */
export interface DesktopReadResult {
  sourceType: 'semantic';
  snapshotId: string;
  capturedAt: string;
  /** 应用未提供数据版本时为 null，不冒充实时状态。 */
  dataVersion: string | null;
  mode: 'table' | 'list' | 'tree' | 'text';
  headers: string[] | null;
  /** 原始显示值；保留前导 0、小数精度、空值与本地化格式，不做数值转换。 */
  rows: string[][];
  /** list/tree 模式的扁平化条目。 */
  items?: string[];
  /** text 模式分段返回的正文。 */
  text?: string;
  /** 正文的字符总数；由子文本收集而成、无法确认是否全部暴露时为 null。 */
  textTotalChars?: number | null;
  rowsRead: number;
  visibleRange: { start: number; end: number } | null;
  /** 应用明确声明的总行数；只拿到当前可访问条目、无法确认总量时为 null。 */
  expectedTotal: number | null;
  completeness: DesktopCompleteness;
  truncatedReason?: DesktopTruncatedReason | 'page_budget' | 'row_budget' | 'byte_budget' | 'order_changed' | 'repeated_page'
    | 'page_mismatch' | 'header_changed' | 'unsupported_virtualized' | 'ambiguous_identity' | 'pagination_unavailable';
  pagesRead: number;
  offset: number;
  /** 本页返回的行数与快照内已合并的总行数。 */
  rowsReturned: number;
  rowsTotal: number;
  /** 目标应用是否已到达数据末尾；虚拟化列表无法确认时为 null。 */
  endReached: boolean | null;
  /** 继续读取时的游标；没有更多数据或无法确认时为 null。 */
  nextCursor: string | null;
  /** 去重后的行数与因缺少可靠身份而未合并的行数。 */
  deduped: boolean;
  ambiguousIdentity: boolean;
  redactions: DesktopRedaction[];
  /** text 模式按 query 查找到的匹配（字符偏移），每次最多 20 个。 */
  matches?: Array<{ offset: number; length: number; snippet: string }>;
  /** 完整命中数。 */
  matchCount?: number;
  /** 还有后续匹配时非空，作为 matchOffset 继续取下一批。 */
  nextMatchOffset?: number | null;
}

/** 动作回执：这次动作是否真的发给了应用，以及后置条件是否成立。 */
export type DesktopActionReceiptState = 'not_dispatched' | 'dispatched' | 'verified' | 'unknown';

/** 回执带给模型的下一步说明。 */
export const desktopActGuidance: Readonly<Record<DesktopActionReceiptState, string>> = Object.freeze({
  not_dispatched: '目标应用没有收到任何输入。按 failureReason 修正后重新 desktop_observe 定位目标即可再次执行。',
  dispatched: '输入已经交给应用，但后置条件尚未确认；请重新 desktop_observe 核对实际效果，不要因为界面没有立刻变化就重复操作。',
  verified: '后置条件已核对成立。目标已满足时结束，无需重复观察。原观察已失效，只有继续操作且无附带观察时才重新 desktop_observe。',
  unknown: '动作可能已经发出但结果无法确认（超时、断线或被中断）：不要重复该动作，禁止直接盲点坐标，也不能当作失败直接重试。'
    + '先重新 desktop_observe 确认是否已经生效；确认未生效后传 retry: true 显式重试，无法确认时请 desktop_request_handoff 交给用户检查。',
});

export interface DesktopActionReceipt {
  state: DesktopActionReceiptState;
  actionId: string;
  index?: number;
  kind: DesktopActionKind;
  risk: DesktopActionRisk;
  targetName?: string;
  /** 后置条件是否明确成立。 */
  verified: boolean;
  failureReason?: DesktopFailureReason;
  /** 固定文案原因，不含任何应用内容。 */
  error?: string;
  newRevision?: number;
  newObservationId?: string;
  at: string;
  elapsedMs?: number;
}

/** wait 的有界条件。 */
export interface DesktopWaitCondition {
  exists?: DesktopElementSelector;
  gone?: DesktopElementSelector;
  textContains?: string;
  valueEquals?: string;
  /** 条件绑定的元素；text/value/enabled/checked 需要显式 elementId。 */
  elementId?: string;
  enabled?: boolean;
  checked?: boolean;
}

/** 在当前观察内定位元素的语义选择器。 */
export interface DesktopElementSelector {
  elementId?: string;
  role?: DesktopRole;
  name?: string;
  value?: string;
  nameContains?: string;
}

export interface DesktopWaitResult {
  matched: boolean;
  timedOut: boolean;
  elapsedMs: number;
  reason: DesktopFailureReason | 'condition_met' | 'timeout';
  observationId: string | null;
  revision: number | null;
  evidence?: DesktopElementInfo;
  /** 独立调用 desktop_wait 命中时直接附带最新观察，避免再补一次 desktop_observe。 */
  observation?: DesktopObservation;
}

export interface DesktopFindResult {
  matched: boolean;
  ambiguous: boolean;
  /** 唯一匹配的元素。 */
  element?: DesktopElementInfo;
  /** 歧义时最多返回的候选。 */
  candidates: DesktopElementInfo[];
  observationId: string;
  revision: number;
}

export interface DesktopActResult {
  windowBindingId: string;
  appName: string;
  title: string;
  /** 单步一个；微批按步骤顺序逐项给出，未派发的剩余步骤如实标记。 */
  receipts: DesktopActionReceipt[];
  /** 传 observeAfter: true 或动作已核实后附带的最新观察。 */
  observation?: DesktopObservation;
  /** 传 waitFor 时的等待结果。 */
  wait?: DesktopWaitResult;
  /** 动作派发后的核验结论；核验异常或超时不会改写动作回执，也不会触发自动重放。 */
  postcondition?: {
    status: 'verified' | 'unverified';
    reason?: 'timeout' | 'window_changed' | 'interrupted' | 'verification_error' | 'observation_error';
  };
  /** 下一步说明。 */
  next: string;
}

export interface DesktopScreenshotResult {
  screenshotId: string;
  width: number;
  height: number;
  mimeType: string;
  frameRevision: number;
  capturedAt: string;
  expiresAt: string;
  /** 核验后的目标窗口标识，确保截图来自预期授权窗口而非无关窗口。 */
  targetAppName?: string;
  targetTitle?: string;
  targetVerified?: boolean;
  /** 目标窗口的逻辑尺寸与缩放。 */
  window: { width: number; height: number; scale: number };
  roi: DesktopBox | null;
  /** 图像是否会投影给模型：none 只返回元数据，session 发给内置 Agent 的会话模型，external 返回给外部 Agent。 */
  projection: 'none' | 'session' | 'external';
  /** 截图时已遮罩的敏感区域类别。 */
  redactions?: DesktopRedaction[];
}

export interface DesktopLocateResult {
  screenshotId: string;
  candidates: DesktopVisionCandidate[];
  /** 定位结果歧义评估：none 唯一高置信候选；possible 存在多候选或中置信；high 无可靠候选。 */
  ambiguity?: 'none' | 'possible' | 'high';
  /** 本次定位所绑定的帧代次。 */
  frameRevision?: number;
  /** 本次定位参考的观察标识。 */
  observationId?: string;
  /** 注入到定位图的 SoM 编号数量。 */
  somMarks?: number;
  /** 应用 Profile 提示。 */
  profileHint?: string;
  /** 定位建议不拥有执行权限的固定说明。 */
  note: string;
}

export interface DesktopStatus {
  enabled: boolean;
  stage: ComputerUseStage;
  /** 当前会话持有的绑定；没有时为 null。 */
  binding: {
    windowBindingId: string;
    appName: string;
    title: string;
    mode: DesktopMode;
    capabilities: DesktopCapability[];
    grantedAt: string;
    expiresAt: string;
    grantScope?: 'turn' | 'session';
    taskScope?: DesktopTaskScope;
  } | null;
  /** 全局租约持有者；被其他会话占用时展示占用方。 */
  lease: { sessionId: string; appName: string; since: string } | null;
  actionPhase: 'idle' | 'observing' | 'reading' | 'dispatching' | 'stopping' | 'handoff' | 'quarantined';
  /** 当前阻塞原因；可以继续操作时为 null。 */
  blockingReason: DesktopFailureReason | 'busy' | 'handoff_pending' | 'not_bound' | null;
  driverGeneration: number;
  driverAvailable: boolean;
  unresolvedCount: number;
}

/** 视觉帧句柄对外只暴露标识与元数据，不暴露路径或字节。 */
export interface DesktopFrameHandle {
  screenshotId: string;
  width: number;
  height: number;
  mimeType: string;
  /** 帧代次；窗口变化、驱动重启或新捕获后递增。 */
  frameRevision: number;
  /** 截图时间。 */
  capturedAt: string;
  expiresAt: string;
  bytes: number;
}

export interface DesktopVisionCandidate {
  /** 相对目标窗口左上角的点坐标（已换算为窗口逻辑坐标）。 */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 能与语义元素对上时给出对应 elementId。 */
  matchedElementId?: string;
  /** 命中 SoM 标注图编号时返回对应编号。 */
  markId?: number;
  confidence: 'high' | 'medium' | 'low';
  label: string;
}

export type DesktopErrorCode =
  | 'disabled' | 'unsupported_platform' | 'helper_unavailable' | 'helper_mismatch' | 'permission_missing'
  | 'not_authorized' | 'grant_expired' | 'grant_denied' | 'target_not_found' | 'target_changed' | 'not_bound'
  | 'stale_observation' | 'lease_busy' | 'lease_quarantined' | 'ambiguous_target' | 'capability_insufficient'
  | 'pattern_unsupported' | 'pagination_not_allowed' | 'budget_exceeded' | 'action_blocked' | 'replay_blocked'
  | 'user_took_over' | 'cancelled' | 'driver_unavailable' | 'timeout' | 'vision_unavailable' | 'frame_expired'
  | 'worker_forbidden' | 'sensitive_target' | 'handoff_pending' | 'mode_not_granted' | 'invalid_request'
  | 'approval_denied' | 'lease_lost';

/** 与 ApiError 的状态码表保持一致，不新增 HTTP 状态。 */
export type DesktopApiCode =
  40001 | 40301 | 40302 | 40401 | 40902 | 42201 | 50001 | 50201 | 50401;

export const DESKTOP_ERROR_STATUS: Readonly<Record<DesktopErrorCode, DesktopApiCode>> = Object.freeze({
  disabled: 40301,
  unsupported_platform: 40301,
  helper_unavailable: 50201,
  helper_mismatch: 50201,
  permission_missing: 40301,
  not_authorized: 40301,
  grant_expired: 40301,
  grant_denied: 40301,
  approval_denied: 40301,
  target_not_found: 40401,
  target_changed: 40902,
  not_bound: 40001,
  stale_observation: 40902,
  lease_busy: 40902,
  lease_lost: 40902,
  lease_quarantined: 40902,
  ambiguous_target: 40001,
  capability_insufficient: 42201,
  pattern_unsupported: 42201,
  pagination_not_allowed: 40301,
  budget_exceeded: 40001,
  action_blocked: 40301,
  replay_blocked: 40902,
  user_took_over: 40302,
  cancelled: 40301,
  driver_unavailable: 50201,
  timeout: 50401,
  vision_unavailable: 42201,
  frame_expired: 40902,
  worker_forbidden: 40301,
  sensitive_target: 40301,
  handoff_pending: 40302,
  mode_not_granted: 40301,
  invalid_request: 40001,
});

/** 固定文案：不含窗口标题、控件值或任何应用原文。 */
export const DESKTOP_ERROR_MESSAGE: Readonly<Record<DesktopErrorCode, string>> = Object.freeze({
  disabled: '电脑操作能力未启用，请在设置的「权限与偏好」中开启',
  unsupported_platform: '当前平台不支持电脑操作的原生驱动',
  helper_unavailable: '电脑操作原生驱动不可用：安装包未包含或无法启动',
  helper_mismatch: '电脑操作原生驱动与宿主版本或协议不匹配，已拒绝加载',
  permission_missing: '当前操作缺少系统权限，请在 CreaOne 的电脑操作设置中检查所需权限',
  not_authorized: '尚未获得该应用窗口的操作授权，请先在对话中完成确认',
  grant_expired: '该应用窗口的授权已过期，请重新发起观察以再次确认',
  grant_denied: '用户拒绝了该应用窗口的授权',
  approval_denied: '用户拒绝了该操作，动作没有发出',
  target_not_found: '目标应用或窗口已不存在，请重新 desktop_list_targets 获取目标',
  target_changed: '目标窗口在授权后发生变化，请重新绑定并再次确认',
  not_bound: '尚未绑定目标窗口：请在 desktop_observe 或 desktop_read 中传入 targetRef 完成授权',
  stale_observation: 'stale_observation: 观察已过期，动作没有发出，请重新 desktop_observe 定位目标',
  lease_busy: '其他会话正在操作桌面，当前无法并行操作；请等待其结束或停止后再试',
  lease_lost: '本轮的桌面操作租约已失效，请重新 desktop_observe 绑定目标',
  lease_quarantined: '上一次电脑操作的停机状态未确认，桌面已被隔离：请用户核对后到设置中确认恢复',
  ambiguous_target: '匹配到多个控件，无法确定唯一目标；请补充角色或名称后重新 desktop_find',
  capability_insufficient: '目标控件没有公开足够的语义信息，无法读取或执行该操作',
  pattern_unsupported: '目标应用不支持该读取模式所需的无障碍接口',
  pagination_not_allowed: '本次授权不包含跨页读取；需要翻页时请重新申请并说明范围',
  budget_exceeded: '已达到本次任务的观察或动作预算，请核对进展后重新发起',
  action_blocked: '该动作超出当前授权范围或有不可逆后果，需要单独确认后才能执行',
  replay_blocked: 'replay_blocked: 上一个相同动作结果未知，没有自动重放。请重新 desktop_observe 确认是否已生效；'
    + '确认未生效后传 retry: true 显式重试，仍无法确认时请 desktop_request_handoff 交给用户检查',
  user_took_over: '用户已接管桌面操作，后续动作没有发出',
  cancelled: '电脑操作已取消',
  driver_unavailable: '电脑操作原生驱动连接中断，请重新发起；结果未知的动作不会自动重试',
  timeout: '目标应用响应超时，动作结果无法确认',
  vision_unavailable: '视觉辅助不可用：未配置支持图片的视觉模型或未获得视觉授权',
  frame_expired: '截图已过期或目标已变化，请重新获取截图',
  worker_forbidden: '后台 Worker 与定时任务不能调用电脑操作',
  sensitive_target: '目标为敏感控件（如密码输入），不允许读取或操作，请用户亲自处理',
  handoff_pending: '电脑操作正在等待用户接管处理，请先完成交接',
  mode_not_granted: '该动作需要真实键鼠模式，未获得本轮确认',
  invalid_request: '电脑操作参数无效',
});

export interface ComputerUseVisionModelTarget {
  providerId: string;
  modelId: string;
  connectionId?: string;
}

export interface ComputerUseConfig {
  /** 默认关闭；关闭时不注册工具、不启动 helper、不采集屏幕。 */
  enabled: boolean;
  /** 配置版本：v2 为统一自适应调度，缺省或 1 视为旧版 M1/M2/M3 配置。 */
  configVersion?: 1 | 2;
  /** 调度策略：默认 adaptive（移除用户可见档位）；legacy 仅保留为内部兼容与回退。 */
  stagePolicy?: ComputerUseStagePolicy;
  /**
   * 内部兼容阶段：adaptive 下默认保持 m3（实际仍按权限与授权动态开放）；
   * legacy 回退模式下按 m1/m2/m3 阶段闸门收敛工具参数。
   */
  stage: ComputerUseStage;
  /** 从 v1 配置平滑迁移时保留的原阶段，仅供诊断查看。 */
  migratedFromStage?: ComputerUseStage;
  /** 视觉辅助覆盖模型；未配置为 null，优先自动判断当前会话模型或已配置辅助模型。 */
  visionModel: ComputerUseVisionModelTarget | null;
  /** 内置 Agent：把目标窗口截图发送给当前会话的模型（默认关闭，需用户明确选择）。 */
  sessionImageProjection: boolean;
  /** 向外部 Agent 的工具结果返回图像内容（默认关闭，需用户明确选择）。 */
  externalImageProjection: boolean;
  /** 允许把目标窗口截图发送到所选视觉模型服务做定位（本地或云端路由都会标明）。 */
  visionServiceAllowed: boolean;
}

export const DEFAULT_COMPUTER_USE_CONFIG: Readonly<ComputerUseConfig> = Object.freeze({
  enabled: false,
  configVersion: 2,
  stagePolicy: 'adaptive',
  stage: 'm3',
  visionModel: null,
  sessionImageProjection: false,
  externalImageProjection: false,
  visionServiceAllowed: false,
});

function isComputerUseStage(value: unknown): value is ComputerUseStage {
  return value === 'm1' || value === 'm2' || value === 'm3';
}

function normalizeVisionModelTarget(raw: unknown): ComputerUseVisionModelTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const providerId = typeof record.providerId === 'string' ? record.providerId.trim() : '';
  const modelId = typeof record.modelId === 'string' ? record.modelId.trim() : '';
  if (!providerId || !modelId) return null;
  const connectionId = typeof record.connectionId === 'string' && record.connectionId.trim()
    ? record.connectionId.trim()
    : undefined;
  return { providerId, modelId, ...(connectionId ? { connectionId } : {}) };
}

/** 比较两个视觉定位模型目标是否指向完全相同的服务与模型（含共享连接 ID）。 */
export function sameVisionModelTarget(
  a: ComputerUseVisionModelTarget | null | undefined,
  b: ComputerUseVisionModelTarget | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.providerId === b.providerId
    && a.modelId === b.modelId
    && (a.connectionId ?? '') === (b.connectionId ?? '');
}

/**
 * 平滑迁移电脑操作配置（v1 M1/M2/M3 -> v2 统一自适应）：
 * - 非法或损坏数据一律回到默认关闭；
 * - 严格保留原有 enabled 开关状态；
 * - 旧 stage 为 m1/m2 时，强制把三个图像外发开关置为 false，防止残留开关在升级后自动开启截图外发；
 * - 旧 stage 为 m3 时，原样保留已有的视觉授权限制，绝不扩大授权。
 */
export function migrateComputerUseConfig(raw: unknown): { config: ComputerUseConfig; migrated: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config: { ...DEFAULT_COMPUTER_USE_CONFIG }, migrated: false };
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.enabled !== 'boolean') {
    return { config: { ...DEFAULT_COMPUTER_USE_CONFIG }, migrated: false };
  }
  if (!isComputerUseStage(record.stage)) {
    return { config: { ...DEFAULT_COMPUTER_USE_CONFIG }, migrated: false };
  }
  if (typeof record.sessionImageProjection !== 'boolean'
      || typeof record.externalImageProjection !== 'boolean'
      || typeof record.visionServiceAllowed !== 'boolean') {
    return { config: { ...DEFAULT_COMPUTER_USE_CONFIG }, migrated: false };
  }
  const visionModel = record.visionModel === null ? null : normalizeVisionModelTarget(record.visionModel);
  if (record.visionModel !== null && visionModel === null) {
    return { config: { ...DEFAULT_COMPUTER_USE_CONFIG }, migrated: false };
  }
  const migratedFromStage = isComputerUseStage(record.migratedFromStage) ? record.migratedFromStage : undefined;

  if (record.configVersion === 2) {
    const stagePolicy: ComputerUseStagePolicy = record.stagePolicy === 'legacy' ? 'legacy' : 'adaptive';
    return {
      config: {
        enabled: record.enabled,
        configVersion: 2,
        stagePolicy,
        stage: record.stage,
        ...(migratedFromStage ? { migratedFromStage } : {}),
        visionModel,
        sessionImageProjection: record.sessionImageProjection,
        externalImageProjection: record.externalImageProjection,
        visionServiceAllowed: record.visionServiceAllowed,
      },
      migrated: false,
    };
  }

  // v1（缺 configVersion 或 configVersion === 1）：平滑迁入 v2 自适应，收紧旧 m1/m2 残留图像开关及无目标悬空服务授权。
  if (record.configVersion !== undefined && record.configVersion !== 1) {
    return { config: { ...DEFAULT_COMPUTER_USE_CONFIG }, migrated: false };
  }
  const oldStage = record.stage;
  const keepVisionFlags = oldStage === 'm3';
  return {
    config: {
      enabled: record.enabled,
      configVersion: 2,
      stagePolicy: 'adaptive',
      stage: 'm3',
      migratedFromStage: oldStage,
      visionModel,
      sessionImageProjection: keepVisionFlags ? record.sessionImageProjection : false,
      externalImageProjection: keepVisionFlags ? record.externalImageProjection : false,
      // 视觉服务预授权必须绑定明确的覆盖模型，避免无目标授权在升级后静默放行自动匹配的辅助模型。
      visionServiceAllowed: keepVisionFlags && visionModel !== null ? record.visionServiceAllowed : false,
    },
    migrated: true,
  };
}

export const computerUseToolNames = [
  'desktop_list_targets', 'desktop_observe', 'desktop_find', 'desktop_read', 'desktop_act', 'desktop_wait',
  'desktop_status', 'desktop_stop', 'desktop_request_handoff', 'desktop_screenshot', 'desktop_locate',
] as const;
export type ComputerUseToolName = (typeof computerUseToolNames)[number];

const toolStages: Record<ComputerUseToolName, ComputerUseStage> = {
  desktop_list_targets: 'm1',
  desktop_observe: 'm1',
  desktop_find: 'm1',
  desktop_read: 'm1',
  desktop_act: 'm1',
  desktop_wait: 'm1',
  desktop_status: 'm1',
  desktop_stop: 'm1',
  desktop_request_handoff: 'm1',
  desktop_screenshot: 'm3',
  desktop_locate: 'm3',
};

/** 某个阶段对外开放的桌面工具；视觉工具在 M3 之前不注册。 */
export function desktopToolsForStage(stage: ComputerUseStage): ComputerUseToolName[] {
  const order: ComputerUseStage[] = ['m1', 'm2', 'm3'];
  return computerUseToolNames.filter(name => order.indexOf(toolStages[name]) <= order.indexOf(stage));
}

export function isComputerUseTool(name: string): name is ComputerUseToolName {
  return (computerUseToolNames as readonly string[]).includes(name);
}

/** 窗口实际授予的操作确认级别：strict 仅可信语义控件免逐项确认；window_once 为用户明确批准的任务级目标窗口一次授权。 */
export type DesktopActionGrantLevel = 'strict' | 'window_once';

/** 任务级一次授权可绑定的常规动作类别（高后果动作永不进入该集合）。 */
export const desktopTaskActionCategories = ['read', 'paginate', 'form_edit', 'navigate', 'save'] as const;
export type DesktopTaskActionCategory = (typeof desktopTaskActionCategories)[number];

export const desktopTaskActionLabels: Readonly<Record<DesktopTaskActionCategory, string>> = Object.freeze({
  read: '读取界面与文本表格',
  paginate: '受控翻页读取',
  form_edit: '填写表单与切换选项',
  navigate: '常规点击与界面导航',
  save: '本地保存当前内容',
});

export interface DesktopTaskScope {
  /** 本次授权绑定的任务目标简述。 */
  summary: string;
  /** 用户已明确批准的常规动作类别集合。 */
  allowedActions: DesktopTaskActionCategory[];
}

/** 脱敏授权诊断记录：只含触发原因、宿主任务标识、目标身份哈希所需字段与授权范围，绝不记录页面内容、输入值或截图。 */
export interface DesktopAuthorizationDiagnostic {
  at: string;
  event: 'approval_requested' | 'approval_decided' | 'grant_issued' | 'grant_reused' | 'grant_expanded' | 'grant_revoked' | 'grant_invalidated' | 'request_blocked';
  /** 稳定触发原因码（如 initial_bind / scope_expansion / high_impact_action）。 */
  reason: string;
  taskId: string;
  target: { appId: string; pid: number; nativeWindowId: string; windowEpoch: number } | null;
  effectiveGrant: {
    capabilities: DesktopCapability[];
    mode: DesktopMode;
    grantScope: 'turn' | 'session';
    actionGrant: DesktopActionGrantLevel;
    allowedActions: DesktopTaskActionCategory[];
    grantEpoch: number;
  } | null;
  requested: {
    capabilities: DesktopCapability[];
    mode?: DesktopMode;
    allowedActions?: DesktopTaskActionCategory[];
  } | null;
  decision?: 'allow_once' | 'allow_session' | 'reject' | 'not_shown';
  changeReason?: string;
}

const DESKTOP_FORM_CLICK_ROLES: ReadonlySet<string> = new Set([
  'checkbox', 'radio', 'switch', 'toolbar_item_toggle',
]);

/** 按固定顺序去重常规动作类别。 */
export function sortDesktopTaskActions(actions: readonly DesktopTaskActionCategory[]): DesktopTaskActionCategory[] {
  const unique = new Set(actions);
  return desktopTaskActionCategories.filter(action => unique.has(action));
}

/** 格式化任务动作范围文案，供审批卡与状态摘要展示。 */
export function formatDesktopTaskActions(actions: readonly DesktopTaskActionCategory[]): string {
  return sortDesktopTaskActions(actions).map(action => desktopTaskActionLabels[action]).join('；');
}

function defaultTaskSummary(capabilities: readonly DesktopCapability[]): string {
  const hasAct = capabilities.includes('act') || capabilities.includes('coordinate');
  const hasPaginate = capabilities.includes('paginate');
  if (hasAct && hasPaginate) return '在当前窗口读取、翻页并执行常规操作';
  if (hasAct) return '在当前窗口读取并执行表单与界面操作';
  if (hasPaginate) return '在当前窗口执行受控翻页读取';
  return '读取当前窗口内容';
}

function defaultActionsForCapabilities(capabilities: readonly DesktopCapability[]): DesktopTaskActionCategory[] {
  const actions: DesktopTaskActionCategory[] = ['read'];
  if (capabilities.includes('paginate')) actions.push('paginate');
  if (capabilities.includes('act') || capabilities.includes('coordinate')) {
    actions.push('form_edit', 'navigate', 'save');
  }
  return actions;
}

/**
 * 归一化本次授权绑定的任务范围：
 * - 显式传入 allowedActions 时严格按「已有范围 ∪ read ∪ 显式申请」冻结；
 * - 未显式传入且存在 existing 时仅针对本次新增能力补对应默认动作，绝不覆盖已有窄范围；
 * - 首次绑定且未显式传入时按所申请能力推导默认范围。
 */
export function normalizeDesktopTaskScope(input: {
  capabilities: readonly DesktopCapability[];
  previousCapabilities?: readonly DesktopCapability[];
  taskSummary?: string;
  allowedActions?: readonly DesktopTaskActionCategory[];
  existing?: DesktopTaskScope;
}): DesktopTaskScope {
  let allowedActions: DesktopTaskActionCategory[];
  if (input.allowedActions && input.allowedActions.length > 0) {
    allowedActions = sortDesktopTaskActions([
      ...(input.existing?.allowedActions ?? []),
      'read',
      ...input.allowedActions,
    ]);
  } else if (input.existing) {
    const prev = new Set(input.previousCapabilities ?? []);
    const addedCaps = input.capabilities.filter(cap => !prev.has(cap));
    allowedActions = sortDesktopTaskActions([
      ...input.existing.allowedActions,
      'read',
      ...defaultActionsForCapabilities(addedCaps),
    ]);
  } else {
    allowedActions = sortDesktopTaskActions(defaultActionsForCapabilities(input.capabilities));
  }
  const trimmed = input.taskSummary?.trim().slice(0, 200);
  const summary = trimmed || input.existing?.summary || defaultTaskSummary(input.capabilities);
  return { summary, allowedActions };
}

/** 明确高后果动作关键词：命中后即便在任务级目标窗口一次授权下也必须独立审批。 */
const DESKTOP_HIGH_IMPACT_ACTION_PATTERN = /删除|移除|彻底删除|清空|清除|重置|格式化|销毁|卸载|覆盖|丢弃|撤销全部|支付|付款|结账|购买|下单|转账|汇款|充值|提现|扣款|打款|发送|群发|发布|公开发布|公开分享|公开可见|设为公开|转为公开|对外公开|提交订单|提交支付|推送|分享给|导出|上传|授权|允许访问|信任此|修改密码|重置密码|安全设置|安全配置|关闭应用|退出应用|注销|退出登录|关机|重启|\b(?:delete|remove|erase|purge|clear\s+all|reset|format|destroy|uninstall|wipe|overwrite|discard|drop|pay|payment|checkout|purchase|buy|place\s+order|submit\s+order|confirm\s+order|transfer|withdraw|charge|billing|send|publish|broadcast|post\s+(?:message|comment|reply|update|form)|push|export|upload|submit\s+payment|grant|authorize|trust|change\s+password|reset\s+password|security|sign\s+out|log\s+out|logout|shutdown|reboot|quit|exit)\b/iu;

/** 浏览器窗口内链接仍需拦截的高后果或下载类关键词。 */
const DESKTOP_BROWSER_HIGH_IMPACT_LINK_PATTERN = /下载|导出|支付|付款|结账|购买|下单|删除|移除|清空|发送|发布|授权|注销|退出登录|mailto:|tel:|javascript:|\b(?:download|export|pay|payment|checkout|purchase|buy|delete|remove|send|publish|authorize|grant|logout|sign\s*out)\b/iu;

/** 本地保存动作关键词：用于区分 save 与常规界面导航 navigate。 */
const DESKTOP_SAVE_ACTION_PATTERN = /保存|暂存|存草稿|\bsave\b/iu;

/**
 * 将桌面动作归类为任务范围类别或 high_impact（多层判定：硬结构边界 > 控件语义角色 > 关键词细分）：
 * - 显式 impactful、press/click_point 恒为 high_impact；
 * - 外部桌面应用中的 link 恒为 high_impact；已授权浏览器窗口内的常规非高后果链接归为 navigate；
 * - set_value 若带 submit: true，仅在已授权浏览器窗口地址栏/搜索框或通用 search_field 且无高后果词时归为 navigate，否则为 high_impact；
 * - set_value/select/toggle 与勾选类点击归为 form_edit；
 * - scroll/focus 与导航语义点击归为 navigate；
 * - 按钮/菜单项先拦高后果关键词，再识别保存归为 save，其余常规点击归为 navigate。
 */
export function classifyDesktopTaskActionCategory(input: {
  kind: DesktopActionKind;
  role: string | undefined;
  declared?: DesktopActionRisk;
  name?: string;
  purpose?: string;
  appId?: string;
  submit?: boolean;
}): DesktopTaskActionCategory | 'high_impact' {
  if (input.declared === 'impactful') return 'high_impact';
  if (input.kind === 'press' || input.kind === 'click_point') return 'high_impact';
  const combined = `${input.name ?? ''} ${input.purpose ?? ''}`.trim();
  const isBrowser = Boolean(input.appId && isDesktopBrowserApp(input.appId));
  if (input.kind === 'set_value') {
    if (input.submit === true) {
      const isNavigableInput = input.role === 'search_field'
        || (isBrowser && (input.role === 'text_field' || input.role === 'combobox'));
      if (isNavigableInput && (!combined || !DESKTOP_HIGH_IMPACT_ACTION_PATTERN.test(combined))) {
        return 'navigate';
      }
      return 'high_impact';
    }
    return 'form_edit';
  }
  if (input.kind === 'select' || input.kind === 'toggle') return 'form_edit';
  if (input.kind === 'scroll' || input.kind === 'focus') return 'navigate';
  if (input.kind === 'click') {
    if (input.role === 'link') {
      if (isBrowser && (!combined || (!DESKTOP_HIGH_IMPACT_ACTION_PATTERN.test(combined) && !DESKTOP_BROWSER_HIGH_IMPACT_LINK_PATTERN.test(combined)))) {
        return 'navigate';
      }
      return 'high_impact';
    }
    if (input.role !== undefined && DESKTOP_FORM_CLICK_ROLES.has(input.role)) return 'form_edit';
    if (input.role !== undefined && DESKTOP_REVERSIBLE_CLICK_ROLES.has(input.role)) return 'navigate';
    if (combined && DESKTOP_HIGH_IMPACT_ACTION_PATTERN.test(combined)) return 'high_impact';
    if (combined && DESKTOP_SAVE_ACTION_PATTERN.test(combined)) return 'save';
    return 'navigate';
  }
  return 'navigate';
}

/** 判断动作是否需要强制独立确认（复用 classifyDesktopTaskActionCategory 单一事实源）。 */
export function isDesktopHighImpactAction(input: {
  kind: DesktopActionKind;
  role: string | undefined;
  declared?: DesktopActionRisk;
  name?: string;
  purpose?: string;
  appId?: string;
  submit?: boolean;
}): boolean {
  return classifyDesktopTaskActionCategory(input) === 'high_impact';
}

/**
 * 为每一次额外确认生成清晰、脱敏的具体原因说明（不含应用原文隐私值）。
 */
export function explainDesktopConfirmationReason(input: {
  grantLevel: DesktopActionGrantLevel;
  kind: DesktopActionKind;
  role: string | undefined;
  declared?: DesktopActionRisk;
  name?: string;
  purpose?: string;
  appId?: string;
  submit?: boolean;
}): string {
  if (input.declared === 'impactful') {
    return '调用方将该操作标记为高后果操作，必须单独确认';
  }
  if (input.kind === 'press' || input.kind === 'click_point') {
    return '涉及真实键鼠控制（按键或坐标点击），每次必须单独确认';
  }
  if (input.grantLevel !== 'window_once') {
    return '当前绑定为逐项确认级别（标准/工作区模式，或切换完整访问前已授予的旧绑定），普通按钮、链接或菜单项需要单独确认；如需一次确认任务范围，请在完整访问模式下撤销后重新授权';
  }
  const combined = `${input.name ?? ''} ${input.purpose ?? ''}`.trim();
  const isBrowser = Boolean(input.appId && isDesktopBrowserApp(input.appId));
  if (input.kind === 'set_value' && input.submit === true) {
    if (combined && DESKTOP_HIGH_IMPACT_ACTION_PATTERN.test(combined)) {
      return '输入并提交的操作涉及高后果动作（如删除、支付、发送、导出或安全设置）';
    }
    return '该输入框不属于已授权浏览器的地址栏或搜索框，直接提交需要单独确认';
  }
  if (input.kind === 'click' && input.role === 'link') {
    if (isBrowser) {
      return '该浏览器链接涉及下载、外部协议或高后果动作，需要单独确认';
    }
    return '非浏览器桌面应用中的链接可能跳转到外部网站或应用，需要单独确认';
  }
  if (combined && DESKTOP_HIGH_IMPACT_ACTION_PATTERN.test(combined)) {
    return '该操作命中高后果动作规则（删除、支付、发送、发布、导出或安全设置），必须单独确认';
  }
  return '该操作超出已批准的常规可逆范围，需要单独确认';
}

/**
 * 宿主判定的动作风险（标准/工作区默认规则）：仅信任控件语义角色（DESKTOP_REVERSIBLE_CLICK_ROLES），
 * 所有普通未知按钮一律判为 impactful 并强制独立审批。模型只能声明 impactful 提高风险，绝不能降级。
 */
export function classifyDesktopAction(
  kind: DesktopActionKind, role: string | undefined, declared?: DesktopActionRisk,
): DesktopActionRisk {
  const host = kind === 'click'
    ? (role !== undefined && DESKTOP_REVERSIBLE_CLICK_ROLES.has(role) ? 'reversible' : 'impactful')
    : kind === 'press' || kind === 'click_point' ? 'impactful' : 'reversible';
  return host === 'impactful' || declared === 'impactful' ? 'impactful' : 'reversible';
}

/**
 * 按窗口实际授予的确认级别判定动作风险：
 * - strict：严格沿用默认语义角色判定，所有按钮、链接、菜单项逐项强确认；
 * - window_once：用户明确一次确认目标窗口的任务授权范围后，已批准类别内的常规点击、填写、切页、浏览器常规导航与本地保存免重复弹窗；
 *   若传入 allowedActions 且动作类别不在集合内，也判定为 impactful 需确认追加；
 *   明确高后果动作（删除/发送/支付/导出/安全配置/退出等）、非浏览器外部链接、真实键鼠与显式 impactful 声明仍必须单独确认。
 */
export function classifyDesktopActionForGrant(
  grantLevel: DesktopActionGrantLevel,
  input: {
    kind: DesktopActionKind;
    role: string | undefined;
    declared?: DesktopActionRisk;
    name?: string;
    purpose?: string;
    appId?: string;
    submit?: boolean;
  },
  allowedActions?: readonly DesktopTaskActionCategory[],
): DesktopActionRisk {
  if (grantLevel !== 'window_once') {
    return classifyDesktopAction(input.kind, input.role, input.declared);
  }
  const category = classifyDesktopTaskActionCategory(input);
  if (category === 'high_impact') return 'impactful';
  if (allowedActions && !allowedActions.includes(category)) return 'impactful';
  return 'reversible';
}

export function isDesktopSensitiveElement(element: { role: string; redacted?: DesktopRedaction }): boolean {
  return DESKTOP_SENSITIVE_ROLES.has(element.role) || element.redacted === 'secure_value';
}

/** helper 资源清单：随安装包分发，宿主启动前核验版本、平台、架构与 SHA256。 */
export interface DesktopHelperManifest {
  version: string;
  protocolVersion: number;
  platform: 'darwin' | 'win32';
  arch: 'arm64' | 'x64';
  /** helper 可执行文件的 SHA256（小写十六进制）。 */
  sha256: string;
  file: string;
  /** 上游引用与许可，供合规核对。 */
  license: string;
  upstream?: { name: string; commit: string; license: string };
}

