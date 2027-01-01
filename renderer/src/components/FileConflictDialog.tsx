import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";

export interface FileConflictDialogProps {
  titleId: string;
  title: string;
  /** 写入进行中：锁定取消/Esc/遮罩，避免写入途中关闭造成状态未知。 */
  busy: boolean;
  confirmDisabled?: boolean;
  cancelLabel: string;
  confirmLabel: string;
  busyLabel?: string;
  onCancel: () => void;
  onConfirm: () => void;
  children: React.ReactNode;
}

/**
 * 文件冲突强制覆盖确认：原生 <dialog> 模态（焦点陷阱由浏览器保证），
 * 初始焦点在安全的取消按钮，Esc 等同取消（写入中除外），关闭回焦触发按钮。
 */
export const FileConflictDialog: React.FC<FileConflictDialogProps> = ({
  titleId, title, busy, confirmDisabled = false, cancelLabel, confirmLabel,
  busyLabel = "正在写入…", onCancel, onConfirm, children,
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const returnFocus = document.activeElement instanceof HTMLElement
      && document.activeElement !== document.body
      ? document.activeElement
      : null;
    if (!dialog.open) dialog.showModal();
    cancelRef.current?.focus();
    return () => {
      if (dialog.open) dialog.close();
      if (returnFocus?.isConnected) returnFocus.focus();
    };
  }, []);

  const requestCancel = () => {
    if (!busyRef.current) onCancel();
  };

  return (
    <dialog
      ref={dialogRef}
      className="dialog-card conflict-dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      onCancel={event => {
        event.preventDefault();
        requestCancel();
      }}
      onClick={event => {
        if (event.target === dialogRef.current) requestCancel();
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong id={titleId} style={{ color: "var(--amber)" }}>{title}</strong>
        <button
          type="button"
          className="icon-btn"
          aria-label="关闭"
          title="关闭"
          disabled={busy}
          onClick={requestCancel}
        >
          <X size={16} />
        </button>
      </div>
      {children}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button
          ref={cancelRef}
          type="button"
          className="btn btn-subtle"
          disabled={busy}
          onClick={requestCancel}
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy || confirmDisabled}
          onClick={onConfirm}
        >
          {busy ? busyLabel : confirmLabel}
        </button>
      </div>
    </dialog>
  );
};
