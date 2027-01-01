import { useEffect } from "react";
import type { UpdateCheckResult } from "../types/contract";
import type { AppUpdateDownloadState } from "../stores/workbenchTypes";
import { formatVersionTag, updateTaskView } from "../utils/browserUpdate";
import { ConfirmDialog } from "./ConfirmDialog";

interface UpdateInstallConfirmDialogProps {
  open: boolean;
  action: "install" | "open";
  download: AppUpdateDownloadState | null;
  result: UpdateCheckResult | null;
  platformText: string;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 更新安装与手动打开安装包共用确认框，避免设置页和侧栏形成不同门槛。 */
export function UpdateInstallConfirmDialog({
  open,
  action,
  download,
  result,
  platformText,
  onCancel,
  onConfirm
}: UpdateInstallConfirmDialogProps) {
  const task = updateTaskView(download, result);
  const ready = open && task.ready && Boolean(download);

  useEffect(() => {
    if (open && !ready) onCancel();
  }, [open, ready, onCancel]);

  if (!ready || !download) return null;

  const installing = action === "install";
  const packageName = result?.download?.fileName
    ?? download.filePath?.replace(/^.*[\\/]/u, "")
    ?? "已校验的更新安装包";
  const digest = result?.download?.sha256;

  return (
    <ConfirmDialog
      title={installing ? "退出并安装新版本？" : "打开已下载的安装包？"}
      description={installing
        ? "确认后 CreaOne 将退出当前会话并安装新版本，完成后自动重新打开。正在运行的任务会随应用退出。"
        : "确认后将打开已下载并校验过的安装包，由你继续完成手动安装。CreaOne 不会自动退出。"}
      detail={(
        <div className="update-install-confirm">
          <div><span>版本</span><strong>{formatVersionTag(result?.currentVersion)} → {formatVersionTag(download.version)}</strong></div>
          <div><span>平台</span><strong>{platformText}</strong></div>
          <div><span>安装包</span><strong>{packageName}</strong></div>
          <div><span>校验</span><strong>当前版本清单匹配 · SHA-256 摘要已通过</strong></div>
          {digest && <div><span>摘要</span><code title={digest}>{digest.slice(0, 16)}…</code></div>}
        </div>
      )}
      confirmLabel={installing ? "退出并安装" : "打开安装包"}
      cancelLabel={installing ? "暂不安装" : "暂不打开"}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
