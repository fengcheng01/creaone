import type {
  FileConflictConfirmation, FileConflictPreview, FileConflictPreviewData, FileConflictSide, RevertSkippedFile,
} from "../types/contract";

export type ConflictOperationResult = {
  conflict?: boolean;
  message?: string;
  preview?: FileConflictPreviewData;
};

/** 把用户正在看的这一版冲突预览转换为后端可核验的确认凭据。 */
export function fileConflictConfirmation(
  preview: FileConflictPreviewData | undefined,
): FileConflictConfirmation | undefined {
  if (!preview?.files.length) return undefined;
  return {
    files: preview.files.map(file => ({
      filePath: file.filePath,
      currentSha256: file.current.sha256,
      currentMode: file.current.mode,
      incomingSha256: file.incoming.sha256,
      incomingMode: file.incoming.mode,
    })),
  };
}

function side(value: unknown): value is FileConflictSide {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (item.state === "file" || item.state === "missing") &&
    typeof item.size === "number" && typeof item.binary === "boolean" && typeof item.sha256 === "string" &&
    (item.mode === null || typeof item.mode === "number");
}

function filePreview(value: unknown): value is FileConflictPreview {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.filePath === "string" && side(item.current) && side(item.incoming) &&
    typeof item.diffText === "string" && typeof item.diffTruncated === "boolean";
}

export function fileConflictPreviewData(value: unknown): FileConflictPreviewData | undefined {
  if (!value || typeof value !== "object") return undefined;
  const item = value as Record<string, unknown>;
  if ((item.kind !== "rollback" && item.kind !== "worktree_merge") ||
      typeof item.currentLabel !== "string" || typeof item.incomingLabel !== "string" ||
      !Array.isArray(item.files) || !item.files.every(filePreview)) return undefined;
  return item as unknown as FileConflictPreviewData;
}

export function rollbackPreviewFromSkipped(
  files: RevertSkippedFile[] | undefined,
): FileConflictPreviewData | undefined {
  const conflicts = (files ?? []).flatMap(file => file.reason === "conflict" && file.conflict ? [file.conflict] : []);
  if (!conflicts.length) return undefined;
  return {
    kind: "rollback",
    currentLabel: "当前磁盘内容",
    incomingLabel: "确认回滚后将写入",
    files: conflicts,
  };
}
