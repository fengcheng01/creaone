/**
 * 全局应用内弹窗宿主：消费 appDialog 队列并复用 ConfirmDialog 的视觉样式。
 */

import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import {
  settleAppDialog,
  subscribeAppDialogs,
  type AppDialogRequest,
} from "../utils/appDialog";

export const AppDialogHost: React.FC = () => {
  const [current, setCurrent] = useState<AppDialogRequest | null>(null);
  const [text, setText] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => subscribeAppDialogs(setCurrent), []);

  useEffect(() => {
    if (current?.kind === "prompt") {
      setText(current.options.defaultValue ?? "");
    }
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (current) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [current]);

  if (!current) return null;

  const cancel = () => {
    settleAppDialog(current.id, current.kind === "confirm" ? false : null);
  };

  if (current.kind === "confirm") {
    const { title, description, detail, confirmLabel = "确认", cancelLabel = "取消", tone = "primary" } = current.options;
    return (
      <dialog
        ref={dialogRef}
        className="confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        onCancel={(event) => {
          event.preventDefault();
          cancel();
        }}
        onClick={(event) => {
          if (event.target === dialogRef.current) cancel();
        }}
      >
        <div className="confirm-dialog-body">
          <div className="confirm-dialog-head">
            <span className={`confirm-dialog-icon ${tone === "danger" ? "danger" : ""}`} aria-hidden="true">
              <AlertTriangle size={16} />
            </span>
            <strong>{title}</strong>
            <button type="button" className="icon-btn" aria-label="关闭" onClick={cancel}>
              <X size={15} />
            </button>
          </div>
          {description && <p className="confirm-dialog-desc" style={{ whiteSpace: "pre-line" }}>{description}</p>}
          {detail && <div className="confirm-dialog-detail">{detail}</div>}
          <div className="confirm-dialog-actions">
            <button type="button" className="btn btn-subtle" autoFocus onClick={cancel}>
              {cancelLabel}
            </button>
            <button
              type="button"
              className={`btn ${tone === "danger" ? "btn-danger" : "btn-accent"}`}
              onClick={() => settleAppDialog(current.id, true)}
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      </dialog>
    );
  }

  if (current.kind === "prompt") {
    const { title, description, placeholder = "", confirmLabel = "确定", cancelLabel = "取消", tone = "primary" } = current.options;
    const submit = () => settleAppDialog(current.id, text);
    return (
      <dialog
        ref={dialogRef}
        className="confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onCancel={(event) => {
          event.preventDefault();
          cancel();
        }}
        onClick={(event) => {
          if (event.target === dialogRef.current) cancel();
        }}
      >
        <form
          className="confirm-dialog-body"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <div className="confirm-dialog-head">
            <strong>{title}</strong>
            <button type="button" className="icon-btn" aria-label="关闭" onClick={cancel}>
              <X size={15} />
            </button>
          </div>
          {description && <p className="confirm-dialog-desc" style={{ whiteSpace: "pre-line" }}>{description}</p>}
          <input
            type="text"
            className="input"
            autoFocus
            value={text}
            placeholder={placeholder}
            onChange={(event) => setText(event.target.value)}
            style={{ width: "100%", marginTop: 8, marginBottom: 12 }}
          />
          <div className="confirm-dialog-actions">
            <button type="button" className="btn btn-subtle" onClick={cancel}>
              {cancelLabel}
            </button>
            <button
              type="submit"
              className={`btn ${tone === "danger" ? "btn-danger" : "btn-accent"}`}
            >
              {confirmLabel}
            </button>
          </div>
        </form>
      </dialog>
    );
  }

  const { title, description, options, cancelLabel = "取消" } = current.options;
  return (
    <dialog
      ref={dialogRef}
      className="confirm-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) cancel();
      }}
    >
      <div className="confirm-dialog-body">
        <div className="confirm-dialog-head">
          <strong>{title}</strong>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={cancel}>
            <X size={15} />
          </button>
        </div>
        {description && <p className="confirm-dialog-desc" style={{ whiteSpace: "pre-line" }}>{description}</p>}
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8, marginBottom: 12 }}>
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              className="btn btn-subtle"
              style={{ textAlign: "left", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 2, padding: "8px 12px" }}
              onClick={() => settleAppDialog(current.id, option.id)}
            >
              <span>{option.label}</span>
              {option.description && <small style={{ opacity: 0.78 }}>{option.description}</small>}
            </button>
          ))}
        </div>
        <div className="confirm-dialog-actions">
          <button type="button" className="btn btn-subtle" autoFocus onClick={cancel}>
            {cancelLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
};
