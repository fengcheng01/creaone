import type { DesktopActionPhase, DesktopPermissionKey, DesktopPublicState } from "../types/contract";
import { desktopPermissionMeta, formatDesktopGrantSummary } from "./computerUse.ts";

/** 比较两次桌面授权快照在展示语义上是否完全一致，避免无变化 SSE 事件触发多余重渲染。 */
export function isSameDesktopPublicState(
  prev: DesktopPublicState | null | undefined,
  next: DesktopPublicState | null | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  if (
    prev.sessionId !== next.sessionId
    || prev.supported !== next.supported
    || prev.enabled !== next.enabled
    || prev.stage !== next.stage
    || prev.leaseBusy !== next.leaseBusy
    || prev.handoffRequired !== next.handoffRequired
    || prev.handoffReason !== next.handoffReason
    || prev.actionPhase !== next.actionPhase
    || prev.blockingReason !== next.blockingReason
    || prev.missingPermission !== next.missingPermission
    || prev.driverGeneration !== next.driverGeneration
    || prev.error !== next.error
    || prev.platform !== next.platform
  ) {
    return false;
  }
  const pp = prev.permissions;
  const np = next.permissions;
  if (
    pp?.accessibility !== np?.accessibility
    || pp?.screenRecording !== np?.screenRecording
    || pp?.inputObservation !== np?.inputObservation
  ) {
    return false;
  }
  const pb = prev.binding;
  const nb = next.binding;
  if (pb === nb) return true;
  if (!pb || !nb) return false;
  if (
    pb.windowBindingId !== nb.windowBindingId
    || pb.appName !== nb.appName
    || pb.title !== nb.title
    || pb.appId !== nb.appId
    || pb.mode !== nb.mode
    || pb.expiresAt !== nb.expiresAt
    || pb.grantScope !== nb.grantScope
    || pb.actionGrant !== nb.actionGrant
    || pb.targetKind !== nb.targetKind
  ) {
    return false;
  }
  const pc = pb.capabilities ?? [];
  const nc = nb.capabilities ?? [];
  if (pc.length !== nc.length || pc.some((item, idx) => item !== nc[idx])) {
    return false;
  }
  const pts = pb.taskScope;
  const nts = nb.taskScope;
  if (pts === nts) return true;
  if (!pts || !nts) return false;
  if (pts.summary !== nts.summary) return false;
  const pa = pts.allowedActions ?? [];
  const na = nts.allowedActions ?? [];
  if (pa.length !== na.length || pa.some((item, idx) => item !== na[idx])) {
    return false;
  }
  return true;
}

const ACTION_PHASE_BADGES: Readonly<Partial<Record<DesktopActionPhase, string>>> = {
  observing: "观察中",
  reading: "读取中",
  dispatching: "执行中",
  stopping: "停止中",
  handoff: "需接管",
  quarantined: "已隔离",
};

export interface DesktopStatusPillModel {
  visible: boolean;
  tone: "warn" | "ready" | "running" | "active";
  label: string;
  badge: string;
  targetText?: string;
  targetKindLabel?: string;
  running: boolean;
  hasBinding: boolean;
  hasPermissionNotice: boolean;
  hasHandoff: boolean;
  waitingApproval?: boolean;
}

/**
 * 收敛对话输入框工具栏内的 Computer Use 紧凑状态胶囊展示模型：
 * 优先级：人工接管 > 审批待处理 > 权限异常 > 权限已就绪 > 授权窗口（运行中 / 已授权）。
 */
export function buildDesktopStatusPillModel(input: {
  desktopState: DesktopPublicState | null | undefined;
  missingDesktopPermission: DesktopPermissionKey | null;
  readyPermissionKey: DesktopPermissionKey | null;
  loadingSessionData: boolean;
  waitingApproval?: boolean;
}): DesktopStatusPillModel {
  const { desktopState, missingDesktopPermission, readyPermissionKey, loadingSessionData, waitingApproval = false } = input;
  const hasHandoff = Boolean(desktopState?.handoffRequired);
  const hasBinding = Boolean(desktopState?.binding);
  const hasPermissionNotice = Boolean((missingDesktopPermission || readyPermissionKey) && !hasHandoff);
  const phase = desktopState?.actionPhase;
  const running = Boolean(
    hasBinding && !hasHandoff && !waitingApproval && (phase === "observing" || phase === "reading" || phase === "dispatching"),
  );
  const summary = desktopState?.binding ? formatDesktopGrantSummary(desktopState.binding) : null;

  if (loadingSessionData || (!hasHandoff && !waitingApproval && !hasPermissionNotice && !hasBinding)) {
    return {
      visible: false,
      tone: "active",
      label: "",
      badge: "",
      running: false,
      hasBinding,
      hasPermissionNotice,
      hasHandoff,
      waitingApproval: false,
    };
  }

  if (hasHandoff) {
    return {
      visible: true,
      tone: "warn",
      label: summary?.target || "需要人工接管",
      badge: "需接管",
      ...(summary?.target ? { targetText: summary.target, targetKindLabel: summary.targetKindLabel } : {}),
      running: false,
      hasBinding,
      hasPermissionNotice,
      hasHandoff,
      waitingApproval,
    };
  }

  if (waitingApproval) {
    return {
      visible: true,
      tone: "warn",
      label: summary?.target || "电脑操作",
      badge: "待审批",
      ...(summary?.target ? { targetText: summary.target, targetKindLabel: summary.targetKindLabel } : {}),
      running: false,
      hasBinding,
      hasPermissionNotice,
      hasHandoff,
      waitingApproval: true,
    };
  }

  if (missingDesktopPermission) {
    const meta = desktopPermissionMeta(missingDesktopPermission);
    return {
      visible: true,
      tone: "warn",
      label: `权限异常 · ${meta.label}`,
      badge: "待授权",
      running: false,
      hasBinding,
      hasPermissionNotice,
      hasHandoff,
      waitingApproval: false,
    };
  }

  if (readyPermissionKey) {
    const meta = desktopPermissionMeta(readyPermissionKey);
    return {
      visible: true,
      tone: "ready",
      label: `权限已就绪 · ${meta.label}`,
      badge: "可继续",
      running: false,
      hasBinding,
      hasPermissionNotice,
      hasHandoff,
      waitingApproval: false,
    };
  }

  const targetText = summary?.target || "已授权窗口";
  const phaseBadge = phase ? ACTION_PHASE_BADGES[phase] : undefined;
  return {
    visible: true,
    tone: running ? "running" : "active",
    label: targetText,
    badge: running ? (phaseBadge || "执行中") : "已授权",
    targetText,
    ...(summary?.targetKindLabel ? { targetKindLabel: summary.targetKindLabel } : {}),
    running,
    hasBinding,
    hasPermissionNotice,
    hasHandoff,
    waitingApproval: false,
  };
}
