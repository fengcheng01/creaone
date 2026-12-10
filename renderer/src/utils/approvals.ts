/**
 * 全局风险审批队列、40401 状态收敛与僵尸卡片清理纯逻辑工具
 * 供 Workbench 状态管理、历史事件投影、ChatStage / Studio 组件与 Node 单元测试共用
 */

import type {
  ApprovalCardItem,
  ApprovalDecision,
  ApprovalResolutionReason,
  ChatEntry,
  PendingApprovalRecord,
  WorkflowRun
} from "../types/contract.ts";

/** 审批状态更新选项 */
export interface ReconcileApprovalStatusOptions {
  status: ApprovalDecision;
  submitting?: boolean;
  expired?: boolean;
  resolutionReason?: ApprovalResolutionReason;
}

/** 去重写入或更新会话级活跃待审批记录 */
export function upsertPendingApproval(
  list: readonly PendingApprovalRecord[],
  item: PendingApprovalRecord
): PendingApprovalRecord[] {
  const idx = list.findIndex((existing) => existing.approvalId === item.approvalId);
  if (idx >= 0) {
    return list.map((existing, i) => (i === idx ? { ...existing, ...item } : existing));
  }
  return [...list, item];
}

/** 从会话级活跃待审批列表中移除指定审批 ID */
export function removePendingApproval(
  list: readonly PendingApprovalRecord[],
  approvalId: string
): PendingApprovalRecord[] {
  if (!approvalId) return [...list];
  const next = list.filter((item) => item.approvalId !== approvalId);
  return next.length === list.length ? [...list] : next;
}

/**
 * 判断错误是否为「审批不存在或已结束」(40401 或 HTTP 404 且包含审批失效语义)
 * 命中后前端应立即收敛本地卡片状态而非继续允许重复点击报错
 */
export function isApprovalExpiredOrNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { code?: unknown; status?: unknown; message?: unknown };
  if (record.code === 40401) return true;
  if (record.status === 404 && typeof record.message === "string") {
    return /审批|不存在|已结束|已超时|not found/i.test(record.message);
  }
  return false;
}

/** 将单个已结束轮次条目内仍停留在 pending 的审批收敛为已失效拒绝态 */
export function settleEndedTurnApprovals(entry: ChatEntry): ChatEntry {
  if (entry.role !== "assistant" || entry.approvals.length === 0) {
    return entry;
  }
  const hasPending = entry.approvals.some((a) => a.status === "pending");
  if (!hasPending) return entry;
  return {
    ...entry,
    approvals: entry.approvals.map((a) =>
      a.status === "pending"
        ? { ...a, status: "reject" as const, submitting: false, expired: true }
        : a
    )
  };
}

/** 更新对话条目内指定 approvalId 的提交中状态 */
export function settleChatEntryApprovalSubmitting(
  entries: readonly ChatEntry[],
  approvalId: string,
  submitting: boolean
): ChatEntry[] {
  return entries.map((entry) => {
    if (entry.role !== "assistant" || entry.approvals.length === 0) return entry;
    if (!entry.approvals.some((a) => a.approvalId === approvalId)) return entry;
    return {
      ...entry,
      approvals: entry.approvals.map((a) =>
        a.approvalId === approvalId ? { ...a, submitting } : a
      )
    };
  });
}

/** 收敛对话条目内指定 approvalId 的审批结果与失效标记 */
export function reconcileChatEntryApprovalStatus(
  entries: readonly ChatEntry[],
  approvalId: string,
  options: ReconcileApprovalStatusOptions
): ChatEntry[] {
  const { status, submitting = false, expired, resolutionReason } = options;
  return entries.map((entry) => {
    if (entry.role !== "assistant" || entry.approvals.length === 0) return entry;
    if (!entry.approvals.some((a) => a.approvalId === approvalId)) return entry;
    return {
      ...entry,
      approvals: entry.approvals.map((a) =>
        a.approvalId === approvalId
          ? {
              ...a,
              status,
              submitting,
              ...(resolutionReason && { resolutionReason }),
              ...(expired !== undefined ? { expired } : {})
            }
          : a
      )
    };
  });
}

/** 将某轮次下仍处于 pending 的审批卡片及队列项统一收敛（用于轮次结束/报错兜底） */
export function reconcileTurnEndedApprovals(
  pendingApprovals: readonly PendingApprovalRecord[],
  entries: readonly ChatEntry[],
  turnId: string | undefined
): {
  pendingApprovals: PendingApprovalRecord[];
  chatEntries: ChatEntry[];
} {
  if (!turnId) {
    return {
      pendingApprovals: [...pendingApprovals],
      chatEntries: [...entries]
    };
  }
  const nextPending = pendingApprovals.filter((item) => item.turnId !== turnId);
  const nextEntries = entries.map((entry) =>
    entry.turnId === turnId && entry.role === "assistant"
      ? settleEndedTurnApprovals(entry)
      : entry
  );
  return {
    pendingApprovals: nextPending,
    chatEntries: nextEntries
  };
}

/**
 * 结合服务端权威活跃待审批集合（GET /sessions/:id/approvals）收敛历史对话中的残留 pending 卡片
 * 凡是内存 PermissionGate 已不再挂起的遗留 pending 卡片，均收敛为已失效态
 */
export function reconcileChatEntriesWithActiveApprovals(
  entries: readonly ChatEntry[],
  activeApprovals: readonly PendingApprovalRecord[]
): ChatEntry[] {
  const activeIds = new Set(activeApprovals.map((item) => item.approvalId));
  return entries.map((entry) => {
    if (entry.role !== "assistant" || entry.approvals.length === 0) return entry;
    const hasStalePending = entry.approvals.some(
      (a) => a.status === "pending" && !activeIds.has(a.approvalId)
    );
    if (!hasStalePending) return entry;
    return {
      ...entry,
      approvals: entry.approvals.map((a): ApprovalCardItem =>
        a.status === "pending" && !activeIds.has(a.approvalId)
          ? { ...a, status: "reject", submitting: false, expired: true }
          : a
      )
    };
  });
}

/**
 * 为编排指挥台筛选待处理审批：
 * 若当前存在观测流水线，将关联该流水线 turnId 的审批排在最前，同时保留同会话其余待审批避免遗漏子任务审批
 */
export function selectStudioPendingApprovals(
  pendingApprovals: readonly PendingApprovalRecord[],
  observedRun?: Pick<WorkflowRun, "turnId"> | null
): PendingApprovalRecord[] {
  if (pendingApprovals.length === 0) return [];
  if (!observedRun?.turnId) return [...pendingApprovals];
  const matched: PendingApprovalRecord[] = [];
  const others: PendingApprovalRecord[] = [];
  for (const item of pendingApprovals) {
    if (item.turnId === observedRun.turnId) {
      matched.push(item);
    } else {
      others.push(item);
    }
  }
  return [...matched, ...others];
}

/** 提取尚未挂载到任何 chatEntries 助手卡片上的孤立待审批记录（如流水线 Worker 触发的审批） */
export function collectOrphanPendingApprovals(
  pendingApprovals: readonly PendingApprovalRecord[],
  entries: readonly ChatEntry[]
): PendingApprovalRecord[] {
  if (pendingApprovals.length === 0) return [];
  const renderedIds = new Set<string>();
  for (const entry of entries) {
    if (entry.role !== "assistant") continue;
    for (const appr of entry.approvals) {
      renderedIds.add(appr.approvalId);
    }
  }
  return pendingApprovals.filter((item) => !renderedIds.has(item.approvalId));
}
