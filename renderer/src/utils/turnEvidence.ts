import type { UnifiedDiffTurnGroup } from "./diffTimeline.ts";

export interface DiffFocusTarget {
  turnId: string;
  source?: "main" | "worktree";
  groupKey?: string;
}

/**
 * 按本轮定位请求选择变更分组：普通变更只匹配非 Worktree 组；隔离 Worktree 只匹配对应 worktree_task 组（可用 groupKey 精确指定）。
 * 找不到时返回 null，绝不回退到最新一组。
 */
export function selectDiffFocusGroups<T extends { turnId: string; key: string; source: string }>(
  groups: readonly T[],
  request: DiffFocusTarget
): T[] {
  const wantWorktree = request.source === "worktree";
  return groups.filter(
    grp => grp.turnId === request.turnId
      && (wantWorktree
        ? grp.source === "worktree_task" && (!request.groupKey || grp.key === request.groupKey)
        : grp.source !== "worktree_task")
  );
}

export interface TurnEvidenceSummary {
  turnId: string;
  /** 主工作区（非 Worktree）未撤销的文件数。 */
  diffFileCount: number;
  /** 多个来源可能记录同一份修改，此时只展示记录数，不将行数当作净改动。 */
  mainRecordCount: number;
  mainGroupCount: number;
  additions: number;
  deletions: number;
  /** 未撤销的 Worktree 变更文件数（单独标注，不混入主目录统计）。 */
  worktreeFileCount: number;
  /** 未合并 Worktree 组的 key（如 wt:<taskId>），用于点击精确打开对应的隔离变更组。 */
  worktreeGroupKeys: string[];
  worktreeGroups: { key: string; fileCount: number; label?: string }[];
  tableCount: number;
  hasMainDiff: boolean;
}

/**
 * 只汇总与当前轮次 turnId 精确匹配的非 Worktree 变更组。
 * 已撤销文件与已回滚组不计入主目录文件数；缺失对应轮次记录时不回退到最新一组。
 */
export function summarizeTurnEvidence(
  turnId: string | undefined,
  groups: readonly Pick<UnifiedDiffTurnGroup, "key" | "turnId" | "source" | "items" | "hasActive" | "taskStatus" | "taskRole" | "worktreeBranch">[],
  tableTurnIds: readonly (string | undefined)[] = []
): TurnEvidenceSummary {
  const summary: TurnEvidenceSummary = {
    turnId: turnId ?? "",
    diffFileCount: 0,
    mainRecordCount: 0,
    mainGroupCount: 0,
    additions: 0,
    deletions: 0,
    worktreeFileCount: 0,
    worktreeGroupKeys: [],
    worktreeGroups: [],
    tableCount: 0,
    hasMainDiff: false,
  };
  if (!turnId) return summary;

  const seenFiles = new Set<string>();
  for (const group of groups) {
    if (group.turnId !== turnId) continue;
    if (group.source === "worktree_task") {
      // 只有仍在隔离区、尚未合入（completed）的 Worktree 单独标注；
      // 已合并的已体现在主工作区，已丢弃的不作为待核对证据展示。
      if (group.taskStatus !== "completed") continue;
      let groupFiles = 0;
      for (const item of group.items) {
        if (!item.reverted) groupFiles += 1;
      }
      if (groupFiles > 0) {
        summary.worktreeGroupKeys.push(group.key);
        summary.worktreeGroups.push({
          key: group.key,
          fileCount: groupFiles,
          label: group.taskRole || group.worktreeBranch,
        });
      }
      summary.worktreeFileCount += groupFiles;
      continue;
    }
    let countedGroup = false;
    for (const item of group.items) {
      if (item.reverted) continue;
      if (!countedGroup) summary.mainGroupCount++;
      countedGroup = true;
      summary.mainRecordCount++;
      if (seenFiles.has(item.filePath)) continue;
      seenFiles.add(item.filePath);
      summary.diffFileCount += 1;
      summary.additions += item.additions;
      summary.deletions += item.deletions;
    }
  }
  summary.hasMainDiff = summary.diffFileCount > 0;
  summary.tableCount = tableTurnIds.reduce<number>(
    (count, id) => count + (id === turnId ? 1 : 0),
    0
  );
  return summary;
}

/**
 * 找到本轮第一张表格预览在 tablePreviews 中的索引。
 * 优先按 eventId 精确匹配，缺失 eventId 时回退到同轮第 occurrence 张表；找不到返回 -1（绝不选最新一份）。
 */
export function findTurnTablePreviewIndex(
  tableEventIds: readonly (string | undefined)[],
  tableTurnIds: readonly (string | undefined)[],
  turnId: string,
  tablePreviews?: readonly { eventId?: string }[]
): number {
  for (let i = 0; i < tableTurnIds.length; i += 1) {
    if (tableTurnIds[i] !== turnId) continue;
    const eventId = tableEventIds[i];
    if (eventId && tablePreviews) {
      const exact = tablePreviews.findIndex(item => item.eventId === eventId);
      if (exact >= 0) return exact;
    }
    return i;
  }
  return -1;
}
