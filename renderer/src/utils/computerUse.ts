import type {
  ComputerUseConfig, ComputerUseDiagnostics, ComputerUseView, DesktopActionPhase, DesktopCapabilityKind,
  DesktopPermissionKey, DesktopPublicState, SubagentTraceItem, ToolTraceItem, UtilityModelCandidate,
} from "../types/contract";

export type ComputerUseVisionToggleKey =
  | "sessionImageProjection"
  | "externalImageProjection"
  | "visionServiceAllowed";

/** 高级视觉权限三项独立开关元数据：明确名称、用途、图像去向与外部历史留存风险。 */
export const COMPUTER_USE_VISION_TOGGLES: ReadonlyArray<{
  key: ComputerUseVisionToggleKey;
  title: string;
  description: string;
}> = [
  {
    key: "sessionImageProjection",
    title: "会话模型读取截图",
    description: "用途：在必要时向当前对话的内置模型临时提供目标窗口画面。图像去向：仅发送给当前会话模型服务，不写入本地磁盘（关闭时每次发送前会单独确认）。",
  },
  {
    key: "externalImageProjection",
    title: "外部 Agent 接收截图",
    description: "用途：向外部 Agent 返回目标窗口画面。图像去向与风险：截图会交给外部 Agent 处理，可能被写入其自身对话历史或外部日志（关闭时每次发送前会单独确认）。",
  },
  {
    key: "visionServiceAllowed",
    title: "视觉定位模型服务接收截图",
    description: "用途：将目标窗口画面交给上方手动指定的视觉定位覆盖模型用于识别控件位置。图像去向：仅对上方选定的覆盖模型生效，更换模型或自动匹配辅助模型时首次发送前仍会单独确认。",
  },
];

export const COMPUTER_USE_PERMISSIONS: ReadonlyArray<{
  key: DesktopPermissionKey;
  label: string;
  purpose: string;
}> = [
  { key: "accessibility", label: "辅助功能", purpose: "读取已授权窗口的控件结构，并执行语义点击、输入与状态校验" },
  { key: "screenRecording", label: "屏幕与系统音频录制", purpose: "仅在需要视觉辅助截取目标窗口画面时使用（纯语义操作不需要）" },
  { key: "inputObservation", label: "输入监控", purpose: "仅在真实键鼠模式下识别用户手动接管并立即让出控制权（语义操作不需要）" },
];

export type DesktopPermissionStatus =
  | "checking"
  | "granted"
  | "denied"
  | "needs_restart"
  | "failed"
  | "unknown";
export type DesktopPermissionRequirement = "required" | "optional" | "on_demand";

export interface DesktopPermissionProbeContext {
  checking?: boolean;
  failed?: boolean;
  error?: string | null;
  restartTarget?: "helper" | "app" | null;
  returnedPane?: DesktopPermissionKey | null;
}

export interface DesktopPermissionRow {
  key: DesktopPermissionKey;
  label: string;
  purpose: string;
  requirement: DesktopPermissionRequirement;
  requirementLabel: string;
  status: DesktopPermissionStatus;
  statusLabel: string;
  /** 仅 macOS 提供直达系统设置对应隐私页的操作按钮，Windows 不显示 macOS 专属权限向导。 */
  canOpenSystemSettings: boolean;
  /** macOS 未授权时明确提示需要勾选的应用与辅助进程；Windows 为 null。 */
  grantTargetHint: string | null;
}

/** 按权限键获取统一名称与用途说明，供设置页与对话区权限缺失引导共用。 */
export function desktopPermissionMeta(key: DesktopPermissionKey): {
  key: DesktopPermissionKey;
  label: string;
  purpose: string;
} {
  return COMPUTER_USE_PERMISSIONS.find(item => item.key === key) ?? COMPUTER_USE_PERMISSIONS[0];
}

export function permissionText(value: boolean | null | undefined) {
  return value === true ? "已授权" : value === false ? "未授权" : "未检测";
}

export function permissionStatusOf(value: boolean | null | undefined): DesktopPermissionStatus {
  return value === true ? "granted" : value === false ? "denied" : "unknown";
}

/**
 * 构造独立权限行模型：
 * 区分检测中、已授权、未授权、需重启、检测失败与未检测；
 * 按实际用途引导（未启用视觉时不强制要求屏幕录制，仅真实键鼠需要时提示输入监控）。
 */
export function buildDesktopPermissionRows(
  view: ComputerUseView,
  probe?: DesktopPermissionProbeContext,
): DesktopPermissionRow[] {
  const isMac = view.platform === "darwin";
  const isAdaptive = view.config.stagePolicy !== "legacy";
  const effectiveM3 = isAdaptive || view.config.stage === "m3";
  const needsVisionCapture = effectiveM3 && (
    view.config.sessionImageProjection
    || view.config.externalImageProjection
    || Boolean(view.config.visionModel && view.config.visionServiceAllowed)
  );
  return COMPUTER_USE_PERMISSIONS.map(item => {
    let requirement: DesktopPermissionRequirement = "on_demand";
    let requirementLabel = "按需";
    if (item.key === "accessibility") {
      requirement = "required";
      requirementLabel = "必需";
    } else if (item.key === "screenRecording") {
      if (needsVisionCapture) {
        requirement = "required";
        requirementLabel = "必需 · 视觉辅助";
      } else {
        requirement = "on_demand";
        requirementLabel = "按需 · 未启用视觉时不需要";
      }
    } else if (item.key === "inputObservation") {
      requirement = "on_demand";
      requirementLabel = "按需 · 仅真实键鼠操作时需要";
    }
    const raw = view.host?.permissions[item.key];
    let status: DesktopPermissionStatus;
    let statusLabel: string;
    if (probe?.checking) {
      status = "checking";
      statusLabel = "检测中…";
    } else if (probe?.failed) {
      status = "failed";
      statusLabel = "检测失败";
    } else if (raw === true) {
      status = "granted";
      statusLabel = "已授权";
    } else if (
      raw === false
      && isMac
      && probe?.restartTarget
      && (requirement === "required" || probe.returnedPane === item.key)
    ) {
      status = "needs_restart";
      statusLabel = probe.restartTarget === "app" ? "需重启应用" : "需重启 helper";
    } else if (raw === false) {
      status = "denied";
      statusLabel = "未授权";
    } else {
      status = "unknown";
      statusLabel = "未检测";
    }
    const grantTargetHint = isMac && status !== "granted"
      ? "请在系统设置中勾选 CreaOne（如列表中出现 creaone-desktop-helper 也请一并勾选）"
      : null;
    return {
      key: item.key,
      label: item.label,
      purpose: item.purpose,
      requirement,
      requirementLabel,
      status,
      statusLabel,
      canOpenSystemSettings: isMac,
      grantTargetHint,
    };
  });
}

/** macOS 覆盖升级导致系统授权失效时的引导提示（不伪报已授权）。 */
export function macOsUpgradePermissionHint(
  platform: string | undefined,
  permissions: DesktopPublicState["permissions"],
): string | null {
  if (platform !== "darwin") return null;
  if (permissions?.accessibility !== false && permissions?.screenRecording !== false && permissions?.inputObservation !== false) {
    return null;
  }
  return "如果近期进行过覆盖升级，macOS 可能使旧的系统授权失效。请前往「系统设置 → 隐私与安全性」关闭并重新开启 CreaOne（或移除后重新添加），再点击「重新检测权限」。";
}

/** 格式化视觉能力自动探测文案（模型名在前、厂商名在后），明确说明普通语义操作无需先选视觉模型。 */
export function formatVisionStatusText(view: ComputerUseView): string {
  if (view.visionStatus?.summary) return view.visionStatus.summary;
  if (view.config.visionModel) {
    return `已在高级设置指定视觉覆盖模型：${view.config.visionModel.modelId} · ${view.config.visionModel.providerId}`;
  }
  return "未检测到已配置的视觉模型；普通语义操作可直接正常使用，需要视觉辅助时可在高级设置中指定。";
}

/** 返回当前配置下必需且尚未确认授权的权限行；未知/检测失败/需重启均视作尚未通过。 */
export function computerUseMissingRequiredPermissions(
  view: ComputerUseView,
  probe?: DesktopPermissionProbeContext,
): DesktopPermissionRow[] {
  return buildDesktopPermissionRows(view, probe).filter(row => row.requirement === "required" && row.status !== "granted");
}

/**
 * 设置卡片的一句话状态与语义色：
 * - 隔离与组件不可用优先；
 * - 开启后严格区分「检测失败」「待授权」「已启用（检测中或未确认）」「已就绪」「使用中」；
 * - 必需权限未授权或未检测时绝不显示绿色「已就绪」。
 */
export function computerUseAppearance(
  view: ComputerUseView,
  probe?: DesktopPermissionProbeContext,
): { label: string; tone: "ok" | "warn" | "error" | "muted"; detail: string } {
  if (view.quarantined) {
    return {
      label: "已隔离", tone: "error",
      detail: "上一次停止没有得到底层辅助进程的确认，所有会话的电脑操作都已暂停。确认桌面状态后可解除隔离。",
    };
  }
  if (!view.config.enabled) {
    return {
      label: "已关闭", tone: "muted",
      detail: "关闭时不会启动底层辅助进程、不读取窗口内容，也不采集任何画面。",
    };
  }
  if (!view.host) {
    return { label: "宿主未接入", tone: "warn", detail: "当前运行时没有桌面宿主，电脑操作不可用。" };
  }
  if (!view.host.available) {
    return { label: "不可用", tone: "error", detail: view.host.detail ?? "安装包内没有可用的电脑操作组件。" };
  }
  if (view.lease) {
    return {
      label: "使用中", tone: "ok",
      detail: `${view.lease.appName} · ${view.lease.title}（${phaseText(view.lease.phase)}，会话「${view.lease.sessionTitle}」）`,
    };
  }
  if (probe?.failed) {
    return {
      label: "检测失败", tone: "error",
      detail: `无法探测系统权限（${probe.error || "请点击重新检测"}）；未确认必需权限前暂不可操作应用窗口。`,
    };
  }
  if (probe?.checking) {
    return {
      label: "已启用", tone: "muted",
      detail: "功能已启用，正在检测系统权限状态，请稍候…",
    };
  }
  const requiredRows = buildDesktopPermissionRows(view, probe).filter(row => row.requirement === "required");
  const needsRestartRows = requiredRows.filter(row => row.status === "needs_restart");
  const deniedRows = requiredRows.filter(row => row.status === "denied");
  if (needsRestartRows.length > 0 || deniedRows.length > 0) {
    const missingNames = [...deniedRows, ...needsRestartRows].map(row => `「${row.label}」`).join("、");
    const restartSuffix = needsRestartRows.length > 0
      ? (probe?.restartTarget === "app"
        ? "；授权已修改但尚未生效，请退出并重新打开 CreaOne 后重试。"
        : "；如刚在系统设置中勾选，请重启 helper 并重新检测。")
      : "，当前无法操作应用窗口，请先完成系统授权。";
    return {
      label: "待授权", tone: "warn",
      detail: `缺少必需系统权限：${missingNames}${restartSuffix}`,
    };
  }
  const unknownRows = requiredRows.filter(row => row.status === "unknown");
  if (unknownRows.length > 0) {
    const names = unknownRows.map(row => `「${row.label}」`).join("、");
    return {
      label: "已启用", tone: "warn",
      detail: `功能已启用，但尚未确认必需系统权限（${names}），请点击「重新检测权限」确认就绪状态。`,
    };
  }
  if (!view.tools.length) {
    return {
      label: "已启用", tone: "warn",
      detail: "当前配置没有可注册的操作工具。",
    };
  }
  return {
    label: "已就绪", tone: "ok",
    detail: `必需系统权限已就绪，当前可注册 ${view.tools.length} 个工具；首次操作具体应用窗口前，都会在对话中请你确认应用、窗口与操作范围。`,
  };
}

function phaseText(phase: DesktopActionPhase) {
  const labels: Record<string, string> = {
    idle: "空闲", observing: "观察中", reading: "读取中", dispatching: "执行中", stopping: "停止中",
    handoff: "等待人工接管", quarantined: "已隔离",
  };
  return labels[phase] ?? phase;
}

/** 视觉模型选项统一为「模型名在前、厂商名在后」。 */
export function formatVisionModelOption(candidate: UtilityModelCandidate): string {
  return candidate.connectionName
    ? `${candidate.target.modelId} · ${candidate.providerName}（${candidate.connectionName}）`
    : `${candidate.target.modelId} · ${candidate.providerName}`;
}

/** 视觉模型覆盖选项展示：统一为「模型名 · 厂商名」，自动模式不强制用户先选模型即可使用语义操作。 */
export function visionModelLabel(target: ComputerUseConfig["visionModel"], candidates: readonly unknown[] = []) {
  if (!target) return "自动（优先当前会话模型或辅助模型）";
  const list = candidates as Array<{
    target?: { providerId: string; modelId: string; connectionId?: string };
    providerName?: string;
    connectionName?: string;
  }>;
  const match = list.find(item =>
    item.target?.providerId === target.providerId
    && item.target?.modelId === target.modelId
    && (target.connectionId ? item.target?.connectionId === target.connectionId : true));
  const provider = match?.providerName ?? target.providerId;
  return match?.connectionName
    ? `${target.modelId} · ${provider}（${match.connectionName}）`
    : `${target.modelId} · ${provider}`;
}

/** 自检结果的说明文字：只陈述走到了哪一步，不把未执行说成通过。 */
export function diagnosticsSummary(result: ComputerUseDiagnostics) {
  if (result.ok) {
    return `自检通过：helper ${result.helperVersion ?? ""}（协议 ${result.protocolVersion ?? ""}，${result.platform ?? ""}-${result.arch ?? ""}）握手 ${result.durationMs.start} ms，可授权应用 ${result.targetCount ?? 0} 个。`;
  }
  const stage: Record<ComputerUseDiagnostics["stage"], string> = {
    assets: "安装包内的 helper 资源", start: "helper 启动", permissions: "读取系统权限", targets: "列出可授权应用", done: "自检",
  };
  return `自检未通过（${stage[result.stage]}）：${result.error ?? "未知原因"}`;
}

/** 对话输入区上方的简洁授权状态摘要：清晰展示目标类型、应用、窗口、确认策略、任务范围与有效期。 */
export function formatDesktopGrantSummary(binding: NonNullable<DesktopPublicState["binding"]>): {
  target: string;
  targetKindLabel: string;
  grantPolicyLabel: string;
  scope: string;
  expiry: string;
  taskSummary?: string;
} {
  const capLabels: Record<string, string> = {
    read: "读取",
    act: "常规操作",
    paginate: "翻页",
    vision: "视觉",
    coordinate: "真实键鼠",
  };
  const actionLabels: Record<string, string> = {
    read: "读取",
    paginate: "翻页",
    form_edit: "表单编辑",
    navigate: "常规导航",
    save: "本地保存",
  };
  const scope = binding.taskScope?.allowedActions?.length
    ? binding.taskScope.allowedActions.map(action => actionLabels[action] ?? action).join(" / ")
    : binding.capabilities.map(cap => capLabels[cap] ?? cap).join(" / ");
  const date = new Date(binding.expiresAt);
  const hhmm = Number.isFinite(date.getTime())
    ? `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
    : "";
  const expiry = binding.grantScope === "session"
    ? (hhmm ? `当前会话有效（至 ${hhmm}）` : "当前会话有效")
    : "仅本轮有效";
  const target = binding.title ? `${binding.appName} · ${binding.title}` : binding.appName;
  const targetKindLabel = binding.targetKind === "desktop_browser" ? "本机浏览器" : "桌面应用";
  const grantPolicyLabel = binding.actionGrant === "window_once"
    ? "任务范围一次确认"
    : binding.actionGrant === "strict"
      ? "逐项确认"
      : "默认确认";
  return {
    target,
    targetKindLabel,
    grantPolicyLabel,
    scope,
    expiry,
    ...(binding.taskScope?.summary ? { taskSummary: binding.taskScope.summary } : {}),
  };
}

export const DESKTOP_CAPABILITY_KIND_LABELS: Readonly<Record<DesktopCapabilityKind, string>> = {
  semantic: "语义",
  visual: "视觉",
  drive: "键鼠",
};

export interface ComputerUseTurnSummary {
  hasComputerUse: boolean;
  compactLabel: string;
  usedCapabilities: DesktopCapabilityKind[];
  capabilityLabels: string[];
  toolCount: number;
  durationMs: number;
  failureCount: number;
  screenshotCount: number;
  actionCount: number;
}

function isComputerUseTraceStep(step: ToolTraceItem | SubagentTraceItem): step is ToolTraceItem {
  if (!("toolName" in step)) return false;
  return step.toolName.startsWith("desktop_")
    || step.mcp?.source === "computer_use"
    || (step.toolName === "creaone_computer_use_trace" && step.callId.startsWith("creaone-computer-use:"));
}

function inferCapabilityFromStep(step: ToolTraceItem): DesktopCapabilityKind {
  const explicit = step.execution?.computerUse?.capability;
  if (explicit === "semantic" || explicit === "visual" || explicit === "drive") return explicit;
  const name = step.mcp?.toolName || (step.toolName === "creaone_computer_use_trace"
    ? step.summary?.split(" · ")[0]?.trim() || ""
    : step.toolName);
  if (name === "desktop_screenshot" || name === "desktop_locate") return "visual";
  if (name === "desktop_act") {
    const args = step.args as { action?: { kind?: string }; steps?: Array<{ kind?: string }> } | undefined;
    const steps = args?.steps ?? (args?.action ? [args.action] : []);
    if (steps.some(item => item?.kind === "click_point" || item?.kind === "press")) return "drive";
  }
  return "semantic";
}

function resolvedDesktopToolName(step: ToolTraceItem): string {
  if (step.toolName === "creaone_computer_use_trace") {
    return step.mcp?.toolName || step.summary?.split(" · ")[0]?.trim() || step.toolName;
  }
  return step.toolName;
}

/**
 * 汇总普通对话中的电脑操作状态与展开明细（兼容内置 Agent 与外部 Agent，自动去重避免双计）：
 * - 收起态仅输出「正在读取窗口」「正在操作应用」「等待权限」「已完成」等精简文案；
 * - 展开态准确统计实际使用的能力类型、工具次数、耗时、失败次数与截图次数。
 */
export function summarizeComputerUseTurn(
  steps: readonly (ToolTraceItem | SubagentTraceItem)[],
  options: {
    live?: boolean;
    waitingApproval?: boolean;
    stopping?: boolean;
    failed?: boolean;
    missingPermission?: boolean;
    handoffRequired?: boolean;
    desktopPhase?: DesktopActionPhase;
  } = {},
): ComputerUseTurnSummary {
  const rawSteps = steps.filter(isComputerUseTraceStep);
  const hasNative = rawSteps.some(step => step.toolName !== "creaone_computer_use_trace");
  const cuSteps = hasNative
    ? rawSteps.filter(step => step.toolName !== "creaone_computer_use_trace")
    : rawSteps;

  if (cuSteps.length === 0 && !options.missingPermission && !options.handoffRequired) {
    return {
      hasComputerUse: false, compactLabel: "", usedCapabilities: [], capabilityLabels: [],
      toolCount: 0, durationMs: 0, failureCount: 0, screenshotCount: 0, actionCount: 0,
    };
  }

  const capSet = new Set<DesktopCapabilityKind>();
  let durationMs = 0;
  let failureCount = 0;
  let screenshotCount = 0;
  let actionCount = 0;

  for (const step of cuSteps) {
    capSet.add(inferCapabilityFromStep(step));
    if (typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs > 0) {
      durationMs += Math.round(step.durationMs);
    }
    if (step.status === "error" || step.ok === false) {
      failureCount += 1;
    }
    const cu = step.execution?.computerUse;
    if (typeof cu?.screenshots === "number") {
      screenshotCount += cu.screenshots;
    } else if (resolvedDesktopToolName(step) === "desktop_screenshot" && step.status === "done" && step.ok !== false) {
      screenshotCount += 1;
    }
    if (typeof cu?.actions === "number") {
      actionCount += cu.actions;
    } else if (resolvedDesktopToolName(step) === "desktop_act" && step.status === "done" && step.ok !== false) {
      actionCount += 1;
    }
  }

  const order: DesktopCapabilityKind[] = ["semantic", "visual", "drive"];
  const usedCapabilities = order.filter(cap => capSet.has(cap));
  const capabilityLabels = usedCapabilities.map(cap => DESKTOP_CAPABILITY_KIND_LABELS[cap]);

  let compactLabel = "已完成";
  if (options.waitingApproval || options.missingPermission) {
    compactLabel = "等待权限";
  } else if (options.handoffRequired) {
    compactLabel = "等待人工接管";
  } else if (options.stopping) {
    compactLabel = "正在停止";
  } else if (options.live) {
    const runningStep = [...cuSteps].reverse().find(step => step.status === "running");
    const activeTool = runningStep ? resolvedDesktopToolName(runningStep) : "";
    if (activeTool === "desktop_act" || options.desktopPhase === "dispatching") {
      compactLabel = "正在操作应用";
    } else if (activeTool === "desktop_request_handoff" || options.desktopPhase === "handoff") {
      compactLabel = "等待人工接管";
    } else {
      compactLabel = "正在读取窗口";
    }
  } else if (options.failed) {
    compactLabel = "执行异常";
  } else if (failureCount > 0 || cuSteps.some(step => step.status === "interrupted")) {
    compactLabel = "执行有异常";
  }

  return {
    hasComputerUse: true,
    compactLabel,
    usedCapabilities,
    capabilityLabels,
    toolCount: cuSteps.length,
    durationMs,
    failureCount,
    screenshotCount,
    actionCount,
  };
}
