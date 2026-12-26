import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../api/client";
import type { AgentTaskDraft, DraftPreview } from "../types/contract";
import { useWorkbench } from "../stores/workbench";
import {
  draftOriginLabels,
  draftSelection,
  draftSubmitInput,
  initialDraftExclusions
} from "../utils/taskDraft";

interface TaskDraftDialogProps {
  taskId: string;
  taskRole?: string;
  worktreeBranch?: string;
  /** 这个任务上一次送审的候选，用来沿用排除项。 */
  previousDraft?: AgentTaskDraft;
  onClose: () => void;
}

/**
 * 把受管工作树里的试改送审：先只读预览目标分支、候选范围与不带入的文件，
 * 用户确认后才冻结候选。送审本身不移动工作树、不切分支、不提交或推送。
 */
export const TaskDraftDialog: React.FC<TaskDraftDialogProps> = ({
  taskId,
  taskRole,
  worktreeBranch,
  previousDraft,
  onClose
}) => {
  const { previewTaskDraft, submitTaskDraft } = useWorkbench();
  // 只在打开时读取一次上次的排除项，避免任务列表刷新时重置当前勾选。
  const initialPrevious = useRef(previousDraft).current;
  const [preview, setPreview] = useState<DraftPreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [reloadToken, setReloadToken] = useState(0);

  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  const reload = useCallback(() => setReloadToken((token) => token + 1), []);

  useEffect(() => {
    let cancelled = false;
    setPreview(null);
    setLoadError(null);
    setSubmitError(null);
    setStale(false);
    previewTaskDraft(taskId).then(
      (next) => {
        if (cancelled) return;
        setPreview(next);
        setExcluded(initialDraftExclusions(next, initialPrevious));
      },
      (error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : "无法预览试改");
      }
    );
    return () => {
      cancelled = true;
    };
  }, [taskId, initialPrevious, reloadToken, previewTaskDraft]);

  const toggle = useCallback((path: string) => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const selection = useMemo(
    () => (preview ? draftSelection(preview, excluded) : null),
    [preview, excluded]
  );
  const allTrialExcluded = Boolean(
    preview && preview.trial.files > 0 && selection && selection.trialFiles === 0
  );

  const confirm = useCallback(async () => {
    if (!preview?.canSubmit || busy || stale) return;
    setBusy(true);
    setSubmitError(null);
    setStale(false);
    try {
      await submitTaskDraft(taskId, draftSubmitInput(preview, excluded));
      onClose();
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "试改送审失败");
      setStale(error instanceof ApiError && error.code === 40901);
    } finally {
      setBusy(false);
    }
  }, [preview, busy, stale, submitTaskDraft, taskId, excluded, onClose]);

  const locked = busy || stale || !preview?.canSubmit;

  return (
    <dialog
      ref={dialogRef}
      aria-label="预览送审范围"
      className="confirm-dialog task-draft-dialog"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="confirm-dialog-body" data-testid="task-draft-dialog">
        <div className="task-draft-head">
          <strong>预览送审范围</strong>
          <button type="button" className="icon-btn" aria-label="关闭" title="关闭" disabled={busy} onClick={onClose}>
            ✕
          </button>
        </div>
        <p className="task-draft-muted">
          {taskRole ? `「${taskRole}」` : "该任务"}的受管工作树
          {worktreeBranch ? `（${worktreeBranch}）` : ""}里，相对 Agent 原始改动的试改内容。
        </p>
        {!preview && !loadError ? <p className="task-draft-muted">正在读取工作树…</p> : null}
        {loadError ? (
          <div className="task-draft-blockers" role="alert">
            <p>{loadError}</p>
            <button type="button" className="btn btn-subtle" onClick={reload}>重新预览</button>
          </div>
        ) : null}
        {preview && selection ? (
          <>
            <dl className="task-draft-target">
              <div>
                <dt>合入位置</dt>
                <dd>{preview.target.repoRoot}</dd>
              </div>
              <div>
                <dt>目标分支</dt>
                <dd>
                  <code>{preview.target.branch ?? "（未命名）"}</code>
                  {preview.target.head ? ` · ${preview.target.head.slice(0, 8)}` : " · 尚无提交"}
                </dd>
              </div>
            </dl>
            {preview.blockers.length ? (
              <div className="task-draft-blockers" role="alert" data-testid="task-draft-blockers">
                <strong>当前不能送审</strong>
                <ul>
                  {preview.blockers.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <section>
              <h4>候选范围</h4>
              <p className="task-draft-muted">
                共 {selection.files} 个文件 · +{selection.additions} / −{selection.deletions}，其中试改{" "}
                {selection.trialFiles} 个。取消勾选的试改文件不进入候选，仍留在工作树里。
              </p>
              <ul className="task-draft-files">
                {preview.files.map((file) => {
                  const isExcluded = excluded.has(file.filePath);
                  return (
                    <li key={file.filePath} className={isExcluded ? "is-excluded" : undefined}>
                      <label>
                        <input
                          type="checkbox"
                          checked={!isExcluded}
                          disabled={locked || !file.excludable}
                          onChange={() => toggle(file.filePath)}
                          aria-label={`包含 ${file.filePath}`}
                        />
                        <span className="task-draft-path" title={file.filePath}>
                          {file.filePath}
                        </span>
                        <span className={`task-draft-origin origin-${file.origin}`}>
                          {draftOriginLabels[file.origin]}
                        </span>
                        <span className="task-draft-stat">
                          +{file.additions} / −{file.deletions}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </section>
            <section>
              <h4>不带入候选</h4>
              {preview.excluded.length ? (
                <ul className="task-draft-excluded">
                  {preview.excluded.map((item) => (
                    <li key={item.filePath}>
                      <span className="task-draft-path" title={item.filePath}>
                        {item.filePath}
                      </span>
                      <span>{item.reason}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="task-draft-muted">被 Git 忽略的文件不会进入候选。</p>
            </section>
            {preview.note ? <p className="task-draft-note">{preview.note}</p> : null}
            {allTrialExcluded && !preview.note ? (
              <p className="task-draft-note">所有试改文件都已排除：送审会把候选换回 Agent 原始内容。</p>
            ) : null}
            <p className="task-draft-muted">
              送审只冻结候选，不代表验收通过。不会改动工作树、合并、提交或推送。合并到主工作区需要单独确认。
            </p>
            {submitError ? (
              <div className="task-draft-blockers" role="alert">
                <p>{submitError}</p>
                {stale ? (
                  <button type="button" className="btn btn-subtle" disabled={busy} onClick={reload}>
                    重新预览
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="task-draft-actions">
              <button type="button" className="btn btn-subtle" disabled={busy} onClick={onClose}>
                取消
              </button>
              {stale ? null : (
                <button type="button" className="btn btn-subtle" disabled={busy} onClick={reload}>
                  重新预览
                </button>
              )}
              <button
                type="button"
                className="btn btn-accent"
                disabled={locked}
                data-testid="task-draft-confirm"
                onClick={() => void confirm()}
              >
                {busy ? "送审中…" : "确认送审并冻结候选"}
              </button>
            </div>
          </>
        ) : null}
      </div>
    </dialog>
  );
};
