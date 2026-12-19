/**
 * 试改送审预览的纯逻辑：默认排除项、范围统计、提交载荷与提示文案
 * 无 DOM / React 依赖，供预览对话框与 Node 单元测试共用
 */

import type {
  AgentTaskDraft,
  DraftPreview,
  DraftPreviewFile,
  DraftSubmitInput,
  DraftSubmitResult
} from "../types/contract.ts";
import { resolveAgentTaskRoleLabel } from "./agentTasks.ts";

export const draftOriginLabels: Record<DraftPreviewFile["origin"], string> = {
  agent: "Agent 原有",
  trial: "试改新增",
  "trial-modified": "试改修改"
};

/** 默认沿用上一次送审的排除项；这次预览里已不可排除的文件不再排除。 */
export function initialDraftExclusions(
  preview: DraftPreview,
  previous?: AgentTaskDraft
): ReadonlySet<string> {
  const excludable = new Set(
    preview.files.filter((file) => file.excludable).map((file) => file.filePath)
  );
  return new Set((previous?.excludeFiles ?? []).filter((path) => excludable.has(path)));
}

/** 勾选后的候选范围：排除的试改文件不计入。 */
export function draftSelection(
  preview: DraftPreview,
  excluded: ReadonlySet<string>
) {
  const included = preview.files.filter((file) => !excluded.has(file.filePath));
  const sum = (key: "additions" | "deletions") =>
    included.reduce((total, file) => total + file[key], 0);
  return {
    files: included.length,
    additions: sum("additions"),
    deletions: sum("deletions"),
    trialFiles: included.filter((file) => file.origin !== "agent").length,
    excludedCount: preview.files.length - included.length
  };
}

/** 只有确实排除了文件时才带上排除清单，避免把空数组当成另一份候选。 */
export function draftSubmitInput(
  preview: DraftPreview,
  excluded: ReadonlySet<string>
): DraftSubmitInput {
  const excludeFiles = [...excluded].sort();
  return {
    confirmed: true,
    previewDigest: preview.previewDigest,
    ...(excludeFiles.length ? { excludeFiles } : {})
  };
}

/** 采纳候选前，在改动区标出这份候选包含多少试改。 */
export function draftSubmittedLabel(draft: AgentTaskDraft): string {
  if (!draft.trialFiles) return "已送审 · 候选与 Agent 原始改动一致";
  const excluded = draft.excludeFiles.length ? `，排除 ${draft.excludeFiles.length} 个` : "";
  return `已送审 · 含 ${draft.trialFiles} 个试改文件${excluded}`;
}

export function draftSubmitFeedback(result: DraftSubmitResult): string {
  const draft = result.task.draft;
  const role = resolveAgentTaskRoleLabel(result.task.role);
  if (!draft) return `「${role}」的试改已送审`;
  if (result.reused) return `这份试改已经送审过，「${role}」的候选没有变化`;
  if (!draft.trialFiles) return `「${role}」的候选已换回 Agent 原始内容`;
  const excluded = draft.excludeFiles.length ? `，已排除 ${draft.excludeFiles.length} 个` : "";
  return `已送审：「${role}」的候选含 ${draft.trialFiles} 个试改文件${excluded}`;
}
