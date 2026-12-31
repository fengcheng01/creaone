/**
 * 右侧 Diff 面板统一时间线合并排序纯逻辑工具
 * 负责将传统 file_snapshots 与编码区 git_checkpoints 按时间/轮次倒序归并展示
 */

import type {
  AgentTaskDraft,
  AgentTaskRecord,
  AgentTaskStatus,
  FileSnapshot,
  GitCheckpoint,
  HarnessId
} from "../types/contract.ts";

export type DiffSourceKind = "git_checkpoint" | "file_snapshot" | "worktree_task";

/** 统一单文件 Diff 条目 */
export interface UnifiedDiffFileItem {
  key: string;
  source: DiffSourceKind;
  turnId: string;
  harnessId: HarnessId;
  filePath: string;
  isNew: boolean;
  isDeleted: boolean;
  additions: number;
  deletions: number;
  diffText: string;
  reverted: boolean;
  createdAt: string;
  checkpointId?: string;
  snapshotId?: string;
  taskId?: string;
  taskStatus?: AgentTaskStatus;
}

/** 统一按轮次或 Worktree 任务归并的 Diff 分组 */
export interface UnifiedDiffTurnGroup {
  key: string;
  source: DiffSourceKind;
  turnId: string;
  checkpointId?: string;
  harnessId: HarnessId;
  createdAt: string;
  items: UnifiedDiffFileItem[];
  hasActive: boolean;
  totalAdd: number;
  totalDel: number;
  beforeTree?: string;
  afterTree?: string;
  taskId?: string;
  taskStatus?: AgentTaskStatus;
  taskRole?: string;
  worktreeBranch?: string;
  workerHarness?: HarnessId;
  /** 试改送审后冻结的候选；采纳时只合入这份内容。 */
  taskDraft?: AgentTaskDraft;
  /** 真实 Diff 中超出声明范围的文件；非空时服务端拒绝采纳合并。 */
  taskOutOfScopeFiles?: string[];
  /** 是否仍挂有未清理的隔离工作树。 */
  hasWorktree?: boolean;
}

export interface MergedDiffTimeline {
  groups: UnifiedDiffTurnGroup[];
  items: UnifiedDiffFileItem[];
  totalFiles: number;
  activeFiles: number;
}

/** 安全解析 ISO 时间戳用于倒序比较 */
function parseTimestampMs(iso: string): number {
  const ts = Date.parse(iso);
  return Number.isNaN(ts) ? 0 : ts;
}

/** 分组来源排序权重（同时间戳时优先级：worktree_task > git_checkpoint > file_snapshot） */
function sourceOrderWeight(source: DiffSourceKind): number {
  if (source === "worktree_task") return 0;
  if (source === "git_checkpoint") return 1;
  return 2;
}

/**
 * 将 file_snapshots、git_checkpoints 与多 Agent Worktree 任务合并为统一的按时间倒序结构
 */
export function mergeDiffTimeline(
  snapshots: readonly FileSnapshot[],
  checkpoints: readonly GitCheckpoint[],
  turnHarnessMap: Readonly<Record<string, HarnessId>> = {},
  tasks: readonly AgentTaskRecord[] = []
): MergedDiffTimeline {
  const groups: UnifiedDiffTurnGroup[] = [];

  // 1. 映射 Git Checkpoints（每个 checkpoint 对应一轮变更文件集合）
  for (const cp of checkpoints) {
    const harnessId = (cp.harnessId || turnHarnessMap[cp.turnId] || "creaone-native") as HarnessId;
    const items: UnifiedDiffFileItem[] = (cp.files ?? []).map((f) => ({
      key: `cp:${cp.id}:${f.filePath}`,
      source: "git_checkpoint",
      turnId: cp.turnId,
      harnessId,
      filePath: f.filePath,
      isNew: Boolean(f.isNew),
      isDeleted: Boolean(f.isDeleted),
      additions: Number(f.additions) || 0,
      deletions: Number(f.deletions) || 0,
      diffText: f.diffText ?? "",
      reverted: Boolean(cp.reverted || f.reverted),
      createdAt: cp.createdAt,
      checkpointId: cp.id
    }));

    if (items.length === 0) continue;

    groups.push({
      key: `cp:${cp.id}`,
      source: "git_checkpoint",
      turnId: cp.turnId,
      checkpointId: cp.id,
      harnessId,
      createdAt: cp.createdAt,
      items,
      hasActive: !cp.reverted && items.some((i) => !i.reverted),
      totalAdd: items.reduce((sum, i) => sum + i.additions, 0),
      totalDel: items.reduce((sum, i) => sum + i.deletions, 0),
      beforeTree: cp.beforeTree,
      afterTree: cp.afterTree
    });
  }

  // 2. 将 FileSnapshots 按 turnId 归并
  const snapMap = new Map<string, FileSnapshot[]>();
  for (const snap of snapshots) {
    const list = snapMap.get(snap.turnId) ?? [];
    list.push(snap);
    snapMap.set(snap.turnId, list);
  }

  for (const [turnId, snapList] of snapMap.entries()) {
    const harnessId = (turnHarnessMap[turnId] || "creaone-native") as HarnessId;
    const sortedSnaps = [...snapList].sort(
      (a, b) => parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt)
    );
    const latestCreatedAt = sortedSnaps[0]?.createdAt ?? "";
    const items: UnifiedDiffFileItem[] = sortedSnaps.map((snap) => ({
      key: `snap:${snap.id}`,
      source: "file_snapshot",
      turnId: snap.turnId,
      harnessId,
      filePath: snap.filePath,
      isNew: Boolean(snap.isNew),
      isDeleted: false,
      additions: Number(snap.additions) || 0,
      deletions: Number(snap.deletions) || 0,
      diffText: snap.diffText ?? "",
      reverted: Boolean(snap.reverted),
      createdAt: snap.createdAt,
      snapshotId: snap.id
    }));

    groups.push({
      key: `snap:${turnId}`,
      source: "file_snapshot",
      turnId,
      harnessId,
      createdAt: latestCreatedAt,
      items,
      hasActive: items.some((i) => !i.reverted),
      totalAdd: items.reduce((sum, i) => sum + i.additions, 0),
      totalDel: items.reduce((sum, i) => sum + i.deletions, 0)
    });
  }

  // 3. 映射多 Agent Worktree 隔离任务（含 completed / merged / discarded / failed / cancelled）
  for (const task of tasks) {
    if (
      task.status !== "completed" &&
      task.status !== "merged" &&
      task.status !== "discarded" &&
      task.status !== "failed" &&
      task.status !== "cancelled"
    ) {
      continue;
    }
    const rawFiles = task.files ?? [];
    const hasPendingWorktree = Boolean(task.worktreePath) && (task.status === "failed" || task.status === "cancelled");
    if (rawFiles.length === 0 && !hasPendingWorktree) continue;

    const workerHarness = (task.workerHarness || "creaone-native") as HarnessId;
    const isDiscarded = task.status === "discarded";
    const groupTime = task.mergedAt || task.finishedAt || task.createdAt;
    const items: UnifiedDiffFileItem[] = rawFiles.map((f) => ({
      key: `wt:${task.id}:${f.filePath}`,
      source: "worktree_task",
      turnId: task.parentTurnId,
      harnessId: workerHarness,
      filePath: f.filePath,
      isNew: Boolean(f.isNew),
      isDeleted: Boolean(f.isDeleted),
      additions: Number(f.additions) || 0,
      deletions: Number(f.deletions) || 0,
      diffText: f.diffText ?? "",
      reverted: isDiscarded || Boolean(f.reverted),
      createdAt: groupTime,
      taskId: task.id,
      taskStatus: task.status
    }));

    groups.push({
      key: `wt:${task.id}`,
      source: "worktree_task",
      turnId: task.parentTurnId,
      harnessId: workerHarness,
      workerHarness,
      taskId: task.id,
      taskStatus: task.status,
      taskRole: task.role,
      worktreeBranch: task.worktreeBranch ?? undefined,
      ...(task.draft && { taskDraft: task.draft }),
      ...(Array.isArray(task.outOfScopeFiles) && task.outOfScopeFiles.length > 0 && { taskOutOfScopeFiles: task.outOfScopeFiles }),
      hasWorktree: Boolean(task.worktreePath),
      createdAt: groupTime,
      items,
      hasActive: task.status === "completed",
      totalAdd: items.reduce((sum, i) => sum + i.additions, 0),
      totalDel: items.reduce((sum, i) => sum + i.deletions, 0)
    });
  }

  // 4. 按时间倒序排列（最新变更排最前；相同时间戳按 Worktree -> Git Checkpoint -> 快照排序）
  groups.sort((a, b) => {
    const diff = parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt);
    if (diff !== 0) return diff;
    return sourceOrderWeight(a.source) - sourceOrderWeight(b.source);
  });

  const flatItems = groups.flatMap((g) => g.items);
  return {
    groups,
    items: flatItems,
    totalFiles: flatItems.length,
    activeFiles: flatItems.filter((i) => !i.reverted).length
  };
}
