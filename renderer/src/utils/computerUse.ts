import type {
  ComputerUseDiagnostics, ComputerUseView, DesktopActionPhase, DesktopPermissionKey, DesktopPublicState,
} from "../types/contract";

/** 能力分阶段开放；阶段只决定哪些工具可注册，授权仍逐项由用户确认。 */
export const COMPUTER_USE_STAGE_OPTIONS = [
  { id: "m1", label: "M1 · 语义观察与操作", description: "观察、直读、状态断言、单步动作与人工接管" },
  { id: "m2", label: "M2 · 差量与微批", description: "在 M1 之上开放差量观察与低风险微批" },
  { id: "m3", label: "M3 · 按需视觉辅助（实验）", description: "实验功能：在 M2 之上开放按需截图、视觉定位与坐标键鼠，需单独授权图像去向" },
] as const;

export const COMPUTER_USE_PERMISSIONS: ReadonlyArray<{
  key: DesktopPermissionKey;
  label: string;
  purpose: string;
}> = [
  { key: "accessibility", label: "辅助功能", purpose: "读取已授权窗口的控件结构，并执行语义点击、输入与状态校验" },
  { key: "screenRecording", label: "屏幕与系统音频录制", purpose: "仅在视觉辅助模式下按需截取目标窗口局部画面（语义模式不需要）" },
  { key: "inputObservation", label: "输入监控", purpose: "仅在真实键鼠模式下识别用户手动接管并立即让出控制权（语义模式不需要）" },
];

export type DesktopPermissionStatus = "granted" | "denied" | "unknown";
export type DesktopPermissionRequirement = "required" | "optional" | "on_demand";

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
  return value === true ? "已授权" : value === false ? "未授权" : "未知";
}

export function permissionStatusOf(value: boolean | null | undefined): DesktopPermissionStatus {
  return value === true ? "granted" : value === false ? "denied" : "unknown";
}

/** 构造独立权限行模型：未知态绝不显示为已授权，语义模式不强制要求屏幕录制和输入监控。 */
export function buildDesktopPermissionRows(view: ComputerUseView): DesktopPermissionRow[] {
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
    const status = permissionStatusOf(raw);
    return {
      key: item.key,
      label: item.label,
      purpose: item.purpose,
      requirement,
      requirementLabel,
      status,
      statusLabel: permissionText(raw),
      canOpenSystemSettings: isMac,
    };
  });
}

/** 返回当前配置下必需且尚未确认授权的权限行；未知态同样视作尚未通过。 */
export function computerUseMissingRequiredPermissions(view: ComputerUseView): DesktopPermissionRow[] {
  return buildDesktopPermissionRows(view).filter(row => row.requirement === "required" && row.status !== "granted");
}

/** 设置卡片的一句话状态：隔离与不可用优先于「使用中」，避免把暂停的能力显示为正常。 */
export function computerUseAppearance(view: ComputerUseView): { label: string; tone: "ok" | "warn" | "error" | "muted"; detail: string } {
  if (view.quarantined) {
    return {
      label: "已隔离", tone: "error",
      detail: "上一次停止没有得到 helper 的确认，所有会话的电脑操作都已暂停。确认桌面状态后可解除隔离。",
    };
  }
  if (!view.config.enabled) {
    return {
      label: "已关闭", tone: "muted",
      detail: "关闭时不会启动 helper、不注册 desktop_* 工具，也不采集任何画面。",
    };
  }
  if (!view.host) {
    return { label: "宿主未接入", tone: "warn", detail: "当前运行时没有桌面宿主，电脑操作工具不可用。" };
  }
  if (!view.host.available) {
    return { label: "不可用", tone: "error", detail: view.host.detail ?? "安装包内没有可用的电脑操作 helper。" };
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
      ? `当前可注册 ${view.tools.length} 个工具；首次操作前会在对话中请你确认应用与窗口。`
      : "当前阶段没有可注册的工具。",
  };
}

function phaseText(phase: DesktopActionPhase) {
  const labels: Record<string, string> = {
    idle: "空闲", observing: "观察中", reading: "读取中", dispatching: "执行中", stopping: "停止中",
    handoff: "等待人工接管", quarantined: "已隔离",
  };
  return labels[phase] ?? phase;
}

/** 视觉模型只用于定位建议；未选择或不可用时视觉工具不注册，不会换成别的模型。 */
export function visionModelLabel(target: ComputerUseView["config"]["visionModel"], candidates: readonly unknown[] = []) {
  if (!target) return "未选择（desktop_locate 不可用）";
  const match = (candidates as Array<{ target?: { providerId: string; modelId: string }; providerName?: string }>).find(
    item => item.target?.providerId === target.providerId && item.target?.modelId === target.modelId);
  return `${match?.providerName ?? target.providerId} · ${target.modelId}`;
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
