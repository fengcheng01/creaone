import { useState } from "react";
import { GitPullRequest, MoreHorizontal } from "lucide-react";
import type { UnifiedDiffTurnGroup } from "../utils/diffTimeline";
import { ConfirmDialog } from "./ConfirmDialog";

interface Props {
  group: UnifiedDiffTurnGroup;
  busy: boolean;
  onPreview(): void;
  onMerge(): void;
  onDiscard(): void;
}

export function WorktreeActions({ group, busy, onPreview, onMerge, onDiscard }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [action, setAction] = useState<"merge" | "discard" | null>(null);
  const canAdopt = group.taskStatus === "completed";
  const blocked = Boolean(group.taskOutOfScopeFiles?.length);
  const frozen = group.taskDraft;
  const discard = action === "discard";
  const mergeButton = (
    <button type="button" className={frozen ? "btn btn-accent" : "btn btn-subtle"}
      data-testid="task-merge" disabled={busy || blocked} onClick={() => setAction("merge")}>
      {frozen ? "合并候选" : "直接合并原始改动"}
    </button>
  );
  return (
    <div className="worktree-group-actions">
      {canAdopt ? (
        <>
          <button type="button" className={frozen ? "btn btn-subtle" : "btn draft-primary"}
            disabled={busy || blocked} data-testid="task-draft-open"
            title={blocked ? "存在超出声明范围的改动，不能送审" : undefined} onClick={onPreview}>
            <GitPullRequest size={14} />{frozen ? "重新送审" : "预览送审范围"}
          </button>
          {frozen && mergeButton}
          <button type="button" className="btn btn-subtle" aria-label="其他工作树操作" title="其他工作树操作"
            aria-expanded={expanded} disabled={busy} onClick={() => setExpanded(!expanded)}>
            <MoreHorizontal size={16} />
          </button>
          {expanded && <div className="worktree-secondary">
            {!frozen && mergeButton}
            <button type="button" className="btn btn-subtle" disabled={busy} onClick={() => setAction("discard")}>丢弃改动</button>
          </div>}
        </>
      ) : (
        <button type="button" className="btn btn-subtle" data-testid="task-discard"
          disabled={busy} title="该任务未完成，仅支持查看或丢弃工作树" onClick={() => setAction("discard")}>
          丢弃改动
        </button>
      )}
      {action && <ConfirmDialog
        title={discard ? "丢弃工作树改动？" : "合并到主工作区？"}
        description={discard
          ? (canAdopt
            ? "将清理这个任务的工作树，未保留的试改将丢失。"
            : "该任务未完成，确认丢弃工作树及未合并改动？")
          : frozen ? "将冻结的候选写入主工作区，不会提交或推送。送审后的新试改不在候选内。"
          : "将直接采纳 Agent 原始改动。要包含工作树中的试改，请取消并先预览送审范围。"}
        detail={<>{group.taskRole} · {group.worktreeBranch || group.taskId}
          {frozen && <> · 候选 {frozen.candidateTree.slice(0, 8)} · 已排除 {frozen.excludeFiles.length} 个文件</>}
          <ul>{group.items.map(item => <li key={item.key}>{item.filePath}</li>)}</ul>
        </>}
        confirmLabel={discard ? "确认丢弃" : "确认合并"} tone={discard ? "danger" : "primary"}
        confirmDisabled={busy || (!discard && blocked)}
        onCancel={() => setAction(null)}
        onConfirm={() => {
          setAction(null);
          setExpanded(false);
          if (discard) onDiscard();
          else onMerge();
        }}
      />}
    </div>
  );
}
