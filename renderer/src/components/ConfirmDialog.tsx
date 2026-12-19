/**
 * 应用内统一确认弹窗：替代原生 window.confirm，保持与暗色/浅色主题一致的视觉与键盘交互。
 */

import React, { useEffect, useRef } from "react";
import { AlertTriangle, X } from "lucide-react";

export interface ConfirmDialogProps {
  title: string;
  description?: React.ReactNode;
  detail?: React.ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
  busy?: boolean;
  confirmDisabled?: boolean;
  discard?: { label: string; onClick: () => void };
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  title,
  description,
  detail,
  confirmLabel,
  cancelLabel = "取消",
  tone = "primary",
  busy = false,
  confirmDisabled = false,
  discard,
  onConfirm,
  onCancel
}) => {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="confirm-dialog"
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onCancel();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current && !busy) onCancel();
      }}
    >
      <div className="confirm-dialog-body">
        <div className="confirm-dialog-head">
          <span className={`confirm-dialog-icon ${tone === "danger" ? "danger" : ""}`} aria-hidden="true">
            <AlertTriangle size={16} />
          </span>
          <strong>{title}</strong>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onCancel}>
            <X size={15} />
          </button>
        </div>
        {description && <p className="confirm-dialog-desc">{description}</p>}
        {detail && <div className="confirm-dialog-detail">{detail}</div>}
        <div className="confirm-dialog-actions">
          {discard && (
            <button type="button" className="btn btn-danger" disabled={busy} onClick={discard.onClick}>
              {discard.label}
            </button>
          )}
          <button type="button" className="btn btn-subtle" autoFocus disabled={busy} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`btn ${tone === "danger" ? "btn-danger" : "btn-accent"}`}
            disabled={busy || confirmDisabled}
            onClick={onConfirm}
          >
            {busy ? "处理中…" : confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
};
