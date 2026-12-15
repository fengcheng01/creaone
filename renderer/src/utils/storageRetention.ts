import type {
  StorageDeletionItemResult,
  StorageRetentionRun,
  StorageRetentionStatus,
} from "../../../src/shared/contract.ts";

const retentionStatusLabels: Record<StorageRetentionStatus, string> = {
  cleaned: "已清理",
  partial: "部分完成",
  empty: "无需清理",
  blocked: "已阻止",
  failed: "失败",
};

export function retentionRunStatus(status: StorageRetentionStatus) {
  return retentionStatusLabels[status];
}

export function retentionAttentionTitle(status: StorageRetentionStatus) {
  if (status === "blocked") return "自动清理已安全暂停";
  if (status === "partial") return "清理部分完成";
  return "自动清理执行失败";
}

export function retentionCompletionMessage(
  run: Pick<StorageRetentionRun, "status" | "removedEntries" | "removedBytes" | "message">,
  formatBytes: (bytes: number) => string,
  overviewAvailable: boolean,
) {
  const summary = run.status === "cleaned"
    ? "已清理 " + run.removedEntries + " 项，释放 " + formatBytes(run.removedBytes) + "。"
    : run.message;
  if (overviewAvailable) return summary;
  if (run.status === "cleaned") return "清理已完成，统计暂不可用。" + summary;
  return summary + (/[。！？]$/u.test(summary) ? " " : "。") + "存储统计暂不可用，请稍后刷新。";
}

export interface RetentionItemPreview {
  failed: StorageDeletionItemResult[];
  removed: StorageDeletionItemResult[];
  failedTotal: number;
  removedTotal: number;
  hiddenFailed: number;
  hiddenRemoved: number;
}

export function retentionItemPreview(
  items: readonly StorageDeletionItemResult[],
  maxFailed = 40,
  maxRemoved = 8
): RetentionItemPreview {
  const failed = items.filter(item => item.status === "failed");
  const removed = items.filter(item => item.status === "removed");
  return {
    failed: failed.slice(0, maxFailed),
    removed: removed.slice(0, maxRemoved),
    failedTotal: failed.length,
    removedTotal: removed.length,
    hiddenFailed: Math.max(0, failed.length - maxFailed),
    hiddenRemoved: Math.max(0, removed.length - maxRemoved),
  };
}
