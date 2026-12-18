import type { ExternalSessionPreview, ExternalSessionSummary } from "../types/contract";

type ExternalSourceIdentity = Pick<ExternalSessionSummary, "harnessId" | "profileKey" | "externalId">;

export function externalSessionSourceKey(source: ExternalSourceIdentity) {
  return `${source.harnessId}:${source.profileKey}:${source.externalId}`;
}

export function externalImportPreviewCurrent(
  selectedSourceKey: string,
  preview: ExternalSessionPreview | null,
  loading: boolean
) {
  return Boolean(preview && !loading &&
    selectedSourceKey === externalSessionSourceKey(preview));
}

/**
 * 续接模式只提交与来源 cwd 精确匹配的工作区；切回历史导入后继续使用用户之前的手动选择。
 */
export function effectiveExternalImportWorkspace(
  mode: "history" | "resume",
  preview: Pick<ExternalSessionPreview, "matchedWorkspaceId"> | null,
  history: { workspaceId: string; createWorkspace: boolean }
) {
  const matched = mode === "resume" ? preview?.matchedWorkspaceId : undefined;
  return matched
    ? { workspaceId: matched, createWorkspace: false, matched: true }
    : { workspaceId: history.workspaceId, createWorkspace: history.createWorkspace, matched: false };
}
