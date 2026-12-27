import type {
  ApprovalCardItem,
  PendingApprovalRecord,
} from "../types/contract";

export interface DockApprovalItem extends ApprovalCardItem {
  approvalId: string;
}

/**
 * 汇总当前会话所有可处置的待确认审批（含孤立 Worker 审批），按 approvalId 去重。
 * 只读取服务端同步或 SSE 实时写入的权威挂起列表 pendingApprovals，绝不从已结束的历史条目复活 pending 卡。
 */
export function collectDockApprovals(
  pendingApprovals: readonly PendingApprovalRecord[],
  resolvingIds: Readonly<Record<string, boolean>>
): DockApprovalItem[] {
  const map = new Map<string, DockApprovalItem>();
  for (const item of pendingApprovals) {
    map.set(item.approvalId, {
      approvalId: item.approvalId,
      callId: item.callId,
      toolName: item.toolName,
      riskLevel: item.riskLevel,
      title: item.title,
      detail: item.detail,
      commandOrPath: item.commandOrPath,
      budget: item.budget,
      guardrailReason: item.guardrailReason,
      allowSession: item.allowSession,
      sessionGrantLabel: item.sessionGrantLabel,
      applicants: item.applicants,
      status: "pending",
      submitting: Boolean(resolvingIds[item.approvalId]),
    });
  }
  return [...map.values()];
}

/**
 * 判断提交审批的错误是否「结果未知」（网络断开、超时、5xx、非结构化异常），
 * 这类错误不能直接解锁原按钮让用户重复提交，必须先核对服务端挂起状态。
 */
export function isUncertainApprovalSubmitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return true;
  const record = err as { status?: unknown; code?: unknown };
  const status = typeof record.status === "number" ? record.status : undefined;
  // 服务端已返回明确结构化业务错误码（如 40001 状态冲突、403 无权限），说明本次请求未生效。
  // 40401 失效由 isApprovalExpiredOrNotFoundError 单独处理。
  if (typeof record.code === "number" && record.code !== 0 && record.code !== 50401
      && status !== undefined && status >= 400 && status < 500 && status !== 408) {
    return false;
  }
  if (status === 0) return true;
  if (status !== undefined && status >= 500) return true;
  if (status === 408 || record.code === 50401) return true;
  if (status !== undefined && status >= 400 && status < 500) return false;
  return true;
}

/** 保持当前选中索引有效；当前项处理完后留在下一项，不越界。 */
export function clampApprovalIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(index, length - 1));
}

export const LOCATE_DOCK_APPROVAL_EVENT = "creaone:locate-dock-approval";
export const CANCEL_DOCK_APPROVAL_FOCUS_EVENT = "creaone:cancel-dock-approval-focus";

/** 取消尚未完成的底部审批定位重试（如导航被新请求取代、切走或返回原会话时）。 */
export function cancelDockApprovalFocus(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(CANCEL_DOCK_APPROVAL_FOCUS_EVENT));
}

/** 请求底部审批停靠区切换到指定 approvalId 并滚动聚焦（若它仍在待决列表中）。 */
export function requestDockApprovalFocus(approvalId: string): void {
  if (typeof window === "undefined" || !approvalId) return;
  window.dispatchEvent(new CustomEvent(LOCATE_DOCK_APPROVAL_EVENT, { detail: { approvalId } }));
}
