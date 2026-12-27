import type {
  ComputerUseConfig, ComputerUseDiagnostics, ComputerUseView, DesktopActionPhase, DesktopPermissionKey,
  DesktopPublicState, UtilityModelCandidate,
} from "../types/contract";

/** 能力分阶段开放；常规设置页显示普通用户可理解的能力名称，M1/M2/M3 仅在高级诊断展示。 */
export const COMPUTER_USE_STAGE_OPTIONS = [
  {
    id: "m1",
    technicalCode: "M1",
    label: "基础窗口操作",
    description: "查看已授权窗口中的界面元素并执行单步常规操作（默认推荐）",
  },
  {
    id: "m2",
    technicalCode: "M2",
    label: "连续操作与翻页",
    description: "支持增量感知界面变化、受控翻页读取与低风险连续操作",
  },
  {
    id: "m3",
    technicalCode: "M3",
    label: "视觉辅助与坐标操作（实验）",
    description: "实验功能：按需截图辅助定位界面控件与坐标键鼠操作，图像去向需单独授权",
  },
] as const;

export type ComputerUseVisionToggleKey =
  | "sessionImageProjection"
  | "externalImageProjection"
  | "visionServiceAllowed";

/** 高级视觉权限三项独立开关元数据：明确用途、图像去向与外部历史留存风险。 */
export const COMPUTER_USE_VISION_TOGGLES: ReadonlyArray<{
  key: ComputerUseVisionToggleKey;
  title: string;
  description: string;
}> = [
  {
    key: "sessionImageProjection",
    title: "会话模型读取截图",
    description: "用途：在必要时向当前对话的内置模型临时提供目标窗口画面。图像去向：仅发送给当前会话模型服务，不写入本地磁盘。",
  },
  {
    key: "externalImageProjection",
    title: "外部 Agent 接收截图",
    description: "用途：向外部 Agent 返回目标窗口画面。图像去向与风险：截图会交给外部 Agent 处理，可能被写入其自身对话历史或外部日志。",
  },
  {
    key: "visionServiceAllowed",
    title: "视觉定位模型服务接收截图",
    description: "用途：将目标窗口画面交给所选视觉定位模型用于识别控件位置。图像去向：仅发送给上方选定的模型服务（本地或云端），不附带对话历史。",
  },
];

export const COMPUTER_USE_PERMISSIONS: ReadonlyArray<{
  key: DesktopPermissionKey;
  label: string;
  purpose: string;
}> = [
  { key: "accessibility", label: "辅助功能", purpose: "读取已授权窗口的控件结构，并执行语义点击、输入与状态校验" },
  { key: "screenRecording", label: "屏幕与系统音频录制", purpose: "仅在视觉辅助模式下按需截取目标窗口局部画面（语义模式不需要）" },
  { key: "inputObservation", label: "输入监控", purpose: "仅在真实键鼠模式下识别用户手动接管并立即让出控制权（语义模式不需要）" },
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

/** 构造独立权限行模型：区分检测中、已授权、未授权、需重启、检测失败与未检测，语义模式不强制要求屏幕录制和输入监控。 */
export function buildDesktopPermissionRows(
  view: ComputerUseView,
  probe?: DesktopPermissionProbeContext,
): DesktopPermissionRow[] {
  const isMac = view.platform === "darwin";
  const m3 = view.config.stage === "m3";
  const needsVisionCapture = m3 && (
    view.config.sessionImageProjection
    || view.config.externalImageProjection
    || Boolean(view.config.visionModel && view.config.visionServiceAllowed)
  );
  return COMPUTER_USE_PERMISSIONS.map(item => {
    let requirement: DesktopPermissionRequirement = "on_demand";
    let requirementLabel = "按需 · 语义模式不需要";
    if (item.key === "accessibility") {
      requirement = "required";
      requirementLabel = "必需";
    } else if (item.key === "screenRecording") {
      if (needsVisionCapture) {
        requirement = "required";
        requirementLabel = "必需 · 视觉辅助";
      } else if (m3) {
        requirement = "optional";
        requirementLabel = "可选 · 按需";
      } else {
        requirement = "on_demand";
        requirementLabel = "按需 · 语义模式不需要";
      }
    } else if (item.key === "inputObservation") {
      requirement = "on_demand";
      requirementLabel = m3 ? "按需 · 真实键鼠模式" : "按需 · 语义模式不需要";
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

/** 返回当前配置下必需且尚未确认授权的权限行；未知/检测失败/需重启均视作尚未通过。 */
export function computerUseMissingRequiredPermissions(
  view: ComputerUseView,
  probe?: DesktopPermissionProbeContext,
): DesktopPermissionRow[] {
  return buildDesktopPermissionRows(view, probe).filter(row => row.requirement === "required" && row.status !== "granted");
}

/** 设置卡片的一句话状态：隔离与不可用优先于「使用中」，避免把暂停的能力显示为正常。 */
export function computerUseAppearance(view: ComputerUseView): { label: string; tone: "ok" | "warn" | "error" | "muted"; detail: string } {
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
  return {
    label: "已开启", tone: "ok",
    detail: view.tools.length
      ? "首次操作具体应用窗口前，都会在对话中请你确认应用、窗口与操作范围。"
      : "当前能力阶段没有可用的操作能力。",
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

/** 视觉模型只用于定位建议；统一为「模型名 · 厂商名」，未选择时明确说明视觉定位不可用。 */
export function visionModelLabel(target: ComputerUseConfig["visionModel"], candidates: readonly unknown[] = []) {
  if (!target) return "未选择（视觉定位不可用）";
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

/** 对话输入区上方的简洁授权状态摘要：清晰展示应用、窗口、任务范围与有效期。 */
export function formatDesktopGrantSummary(binding: NonNullable<DesktopPublicState["binding"]>): {
  target: string;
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
  return {
    target,
    scope,
    expiry,
    ...(binding.taskScope?.summary ? { taskSummary: binding.taskScope.summary } : {}),
  };
}
