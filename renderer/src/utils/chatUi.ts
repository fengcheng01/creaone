/**
 * 对话消息区纯逻辑与剪贴板辅助工具
 * 负责审批记录拆分统计、已处理审批汇总文案格式化及文本安全复制
 */

import type { ApprovalCardItem, ChatEntry } from "../types/contract.ts";

/** 已处理审批的分项计数 */
export interface ApprovalResolvedCounts {
  allowOnce: number;
  allowSession: number;
  rejected: number;
  timedOut: number;
  cancelled: number;
}

/** 审批队列按处理状态拆分结果 */
export interface PartitionedApprovals {
  pending: ApprovalCardItem[];
  resolved: ApprovalCardItem[];
  counts: ApprovalResolvedCounts;
}

/**
 * 将同轮审批列表拆分为待确认队列与已处理队列，并统计各决议数量
 */
export function partitionApprovals(approvals: readonly ApprovalCardItem[]): PartitionedApprovals {
  const pending: ApprovalCardItem[] = [];
  const resolved: ApprovalCardItem[] = [];
  const counts: ApprovalResolvedCounts = {
    allowOnce: 0,
    allowSession: 0,
    rejected: 0,
    timedOut: 0,
    cancelled: 0
  };

  for (const item of approvals) {
    if (item.status === "pending") {
      pending.push(item);
      continue;
    }
    resolved.push(item);
    if (item.status === "allow_once") {
      counts.allowOnce += 1;
    } else if (item.status === "allow_session") {
      counts.allowSession += 1;
    } else if (item.status === "reject") {
      if (item.resolutionReason === "timeout") counts.timedOut += 1;
      else if (item.resolutionReason === "cancelled") counts.cancelled += 1;
      else counts.rejected += 1;
    }
  }

  return { pending, resolved, counts };
}

/**
 * 解析单条审批状态对应的简明中文标签
 */
export function resolveApprovalStatusLabel(
  status: ApprovalCardItem["status"],
  expired = false,
  resolutionReason?: ApprovalCardItem["resolutionReason"]
): string {
  if (status === "reject" && resolutionReason === "timeout") return "⏱ 审批等待超时";
  if (status === "reject" && resolutionReason === "cancelled") return "审批已取消";
  if (expired && status !== "pending" && !resolutionReason) {
    return "⏱ 已失效/已结束";
  }
  switch (status) {
    case "allow_once":
      return "✓ 已允许本次";
    case "allow_session":
      return "✓ 已在本会话放行";
    case "reject":
      return "✕ 已拒绝执行";
    case "pending":
    default:
      return "等待确认";
  }
}

/**
 * 生成已处理审批折叠汇总栏的中文摘要文案
 */
export function formatResolvedApprovalsSummary(
  resolved: readonly ApprovalCardItem[],
  counts?: ApprovalResolvedCounts
): string {
  if (resolved.length === 0) return "";
  const effectiveCounts = counts ?? partitionApprovals(resolved).counts;
  const parts: string[] = [];
  if (effectiveCounts.allowOnce > 0) {
    parts.push(`允许本次 ${effectiveCounts.allowOnce}`);
  }
  if (effectiveCounts.allowSession > 0) {
    parts.push(`本会话放行 ${effectiveCounts.allowSession}`);
  }
  if (effectiveCounts.rejected > 0) {
    parts.push(`已拒绝 ${effectiveCounts.rejected}`);
  }
  if (effectiveCounts.timedOut > 0) parts.push(`超时 ${effectiveCounts.timedOut}`);
  if (effectiveCounts.cancelled > 0) parts.push(`取消 ${effectiveCounts.cancelled}`);
  const detail = parts.length > 0 ? `（${parts.join(" · ")}）` : "";
  return `✓ 已处理 ${resolved.length} 项审批${detail}`;
}

/**
 * 压缩空白字符并截断用户消息文本，用作编辑态提示条预览
 */
export function summarizeEditTargetPreview(content: string, maxChars = 48): string {
  const compact = content.replace(/\s+/g, " ").trim();
  if (!compact || compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars)}…`;
}

/**
 * 将较长的 MCP 工具别名格式化为紧凑可读名称
 */
export function formatToolDisplayName(toolName: string): string {
  const match = /^mcp__[A-Za-z0-9-]+__(.+)$/u.exec(toolName);
  if (match?.[1]) {
    return `MCP · ${match[1]}`;
  }
  return toolName;
}

/**
 * 将字符数格式化为直观紧凑的中文长度提示
 */
export function formatCharCount(length: number): string {
  const safe = Math.max(0, Math.floor(length));
  if (safe >= 10000) {
    return `${(safe / 10000).toFixed(1)} 万字`;
  }
  return `${safe.toLocaleString()} 字`;
}

const PRIORITY_ARG_KEYS = [
  "path",
  "filePath",
  "file_path",
  "command",
  "query",
  "pattern",
  "url",
  "name",
  "actionId",
  "role"
] as const;

/**
 * 提取工具入参的单行精简摘要，避免超长 JSON 直接平铺撑高对话区
 */
export function summarizeToolArgs(args: Record<string, unknown>, maxChars = 72): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return "";
  let raw = "";
  for (const key of PRIORITY_ARG_KEYS) {
    if (!(key in args)) continue;
    const val = args[key];
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      raw = `${key}: ${String(val)}`;
      break;
    }
  }
  if (!raw) {
    try {
      raw = JSON.stringify(args);
    } catch {
      raw = keys.join(", ");
    }
  }
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars)}…`;
}

/**
 * 将纯文本复制到系统剪贴板，优先使用 Clipboard API，失败时回退 textarea 选区复制
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 某些受限上下文下 Clipboard API 可能拒签，继续走 DOM 降级方案
    }
  }

  if (typeof document === "undefined" || !document.body) {
    return false;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);

  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

/** SSE 临时消息未必有时间戳。保持会话事件顺序，只用时间决定编排卡片插入的位置。 */
export function timelineTimestamps(entries: readonly Pick<ChatEntry, "createdAt">[]): number[] {
  let previous = 0;
  return entries.map(({ createdAt }) => {
    const timestamp = createdAt ? Date.parse(createdAt) : NaN;
    if (Number.isFinite(timestamp)) previous = Math.max(previous, timestamp);
    return previous;
  });
}
