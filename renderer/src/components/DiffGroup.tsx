import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Ellipsis, Undo2 } from "lucide-react";
import type { UnifiedDiffFileItem, UnifiedDiffTurnGroup } from "../utils/diffTimeline";
import { draftSubmittedLabel } from "../utils/taskDraft";
import { DiffDetail } from "./ArtifactDetail";
import { ConfirmDialog } from "./ConfirmDialog";

interface Props {
  sessionId?: string;
  group: UnifiedDiffTurnGroup;
  engine: string;
  expanded: boolean;
  focused: boolean;
  selectedKey: string | null;
  busy: boolean;
  worktreeActions?: ReactNode;
  onToggle: () => void;
  onSelect: (key: string | null) => void;
  onRevert: (item?: UnifiedDiffFileItem) => void;
}

function Changes({ added, removed }: { added: number; removed: number }) {
  return <span className="diff-counts"><span>+{added}</span><span>−{removed}</span></span>;
}

export function DiffGroup({
  sessionId, group, engine, expanded, focused, selectedKey, busy, worktreeActions,
  onToggle, onSelect, onRevert
}: Props) {
  const [pending, setPending] = useState<{ key?: string; records: UnifiedDiffFileItem[] } | null>(null);
  const worktree = group.source === "worktree_task";
  const source = worktree ? `Worktree · ${group.taskRole || "子任务"}`
    : group.source === "git_checkpoint" ? "Git 检查点" : "内置快照";
  const label = group.source === "file_snapshot" && engine === "CreaOne 内置"
    ? "CreaOne 内置快照" : `${engine} · ${source}`;
  const outside = group.taskOutOfScopeFiles?.length ?? 0;
  const target = pending?.key ? group.items.find(item => item.key === pending.key) : undefined;
  // 确认期间若记录刷新，不允许把旧确认应用到新增或已撤销的条目。
  const current = pending ? group.items.filter(item => !item.reverted && (!pending.key || item.key === pending.key)) : [];
  const changed = pending && (current.length !== pending.records.length ||
    current.some((item, i) => item.key !== pending.records[i].key || item.filePath !== pending.records[i].filePath));

  return (
    <section className={`diff-group${worktree ? " worktree-diff-group" : ""}${focused ? " is-turn-focused" : ""}`}
      data-diff-turn-id={group.turnId} data-diff-group-key={group.key}>
      <div className="diff-group-heading">
        <button className="diff-group-toggle" type="button" aria-expanded={expanded} onClick={onToggle}>
          <ChevronDown size={15} />
          <span>
            <strong>{label}</strong> · {group.items.length} 条
            <span className="diff-group-meta" title={group.turnId}>
              轮次 {group.turnId.slice(0, 8)} <Changes added={group.totalAdd} removed={group.totalDel} />
            </span>
          </span>
        </button>
        {!worktree && (group.hasActive ? (
          <details className="diff-group-tools" onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
          }} onKeyDown={event => {
            if (event.key === "Escape") {
              event.currentTarget.open = false;
              event.currentTarget.querySelector("summary")?.focus();
            }
          }}>
            <summary aria-label={label + " 更多操作"} title="更多操作"><Ellipsis size={17} /></summary>
            <button type="button" disabled={busy || !sessionId} onClick={event => {
              event.currentTarget.closest("details")?.removeAttribute("open");
              setPending({ records: group.items.filter(item => !item.reverted) });
            }}><Undo2 size={14} />整轮撤销…</button>
          </details>
        ) : <span className="source-tag">已整轮回滚</span>)}
      </div>
      {worktree && <div className="diff-worktree-info">
        {group.worktreeBranch && <span className="worktree-branch-pill" title={group.worktreeBranch}>{group.worktreeBranch}</span>}
        {group.taskDraft && <span className="worktree-draft-pill" title="试改已冻结为候选，采纳时只合入这份内容">
          {draftSubmittedLabel(group.taskDraft)}
        </span>}
        {outside > 0 && <span className="worktree-out-of-scope-pill" title={`越界文件：${group.taskOutOfScopeFiles?.join("、")}`}>
          越界 {outside} 个文件 · 已阻断采纳
        </span>}
        {group.taskStatus === "completed"
          ? worktreeActions ?? <span>无可用工作树</span>
          : group.taskStatus === "failed" || group.taskStatus === "cancelled"
            ? <>
              <span className={`worktree-status-pill ${group.taskStatus}`}>
                {group.taskStatus === "failed" ? "已失败" : "已取消"}
              </span>
              {worktreeActions}
            </>
            : <span className={`worktree-status-pill ${group.taskStatus}`}>
              {group.taskStatus === "merged" ? "已合并" : "已丢弃"}
            </span>}
      </div>}
      {expanded && group.items.map(item => {
        const selected = selectedKey === item.key;
        const cut = Math.max(item.filePath.lastIndexOf("/"), item.filePath.lastIndexOf("\\")) + 1;
        const state = item.reverted ? "已撤销" : item.isDeleted ? "删除" : item.isNew ? "新增" : "修改";
        return <div key={item.key}>
          <button type="button" className={`diff-file-row${selected ? " active" : ""}`} title={item.filePath}
            aria-expanded={selected} onClick={() => onSelect(selected ? null : item.key)}>
            <span className="diff-kind" data-state={state}>{state}</span>
            <span className="diff-file-name">
              {cut > 0 && <span>{item.filePath.slice(0, cut)}</span>}
              <strong>{item.filePath.slice(cut)}</strong>
            </span>
            <Changes added={item.additions} removed={item.deletions} />
            <ChevronRight size={15} />
          </button>
          {selected && <div className="diff-file-details">
            <div className="diff-file-location">
              <code>{item.filePath}</code>
              {!worktree && !item.reverted && <button type="button" className="btn btn-subtle"
                disabled={busy || !sessionId} onClick={() => setPending({ key: item.key, records: [item] })}>
                <Undo2 size={14} />撤销此文件…
              </button>}
            </div>
            <DiffDetail sessionId={sessionId} item={item} />
          </div>}
        </div>;
      })}
      {pending && <ConfirmDialog tone="danger" title={pending.key ? "撤销此文件的变更？" : "撤销此来源的整轮变更？"}
        description={`${label} · 轮次 ${group.turnId.slice(0, 8)} · ${pending.records.length} 条记录`}
        detail={<>
          {pending.records.map(item => <div key={item.key}>{item.filePath}</div>)}
          <p>{changed ? "记录已更新，请取消并重新核对。" : "请确认撤销范围。若存在外部修改，将另行提示冲突。"}</p>
        </>}
        confirmLabel="确认撤销" confirmDisabled={busy || !sessionId || !!changed}
        onCancel={() => setPending(null)} onConfirm={() => {
          if (busy || !sessionId || changed || (pending.key && !target)) return;
          setPending(null);
          onRevert(target);
        }} />}
    </section>
  );
}
