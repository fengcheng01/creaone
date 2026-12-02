/**
 * 全局轻量 Toast 提示容器组件
 */

import React from "react";
import { useWorkbench } from "../stores/workbench";

export const ToastContainer: React.FC = () => {
  const { toasts } = useWorkbench();

  if (toasts.length === 0) return null;

  return (
    <div className="toast-box" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind === "error" ? "error" : ""}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
};
