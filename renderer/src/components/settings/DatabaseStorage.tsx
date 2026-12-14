import { useEffect, useState } from "react";
import { ChevronRight, FolderOpen, RefreshCw } from "lucide-react";
import { apiClient } from "../../api/client";
import { useWorkbench } from "../../stores/workbench";
import type { StorageOverview } from "../../../../src/shared/contract";

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  return bytes < 1048576 ? (bytes / 1024).toFixed(1) + " KiB" : (bytes / 1048576).toFixed(1) + " MiB";
}

export function DatabaseStorage() {
  const { openStoragePanel } = useWorkbench();
  const [stats, setStats] = useState<StorageOverview>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [openArea, setOpenArea] = useState<"attachments" | "exports" | null>(null);

  const refresh = async (signal?: AbortSignal, quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const value = await apiClient.storageOverview(signal);
      if (!signal?.aborted) {
        setStats(value);
        setMessage("");
      }
    } catch {
      if (!signal?.aborted) setMessage("暂时无法读取本地存储用量");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal, true);
    return () => controller.abort();
  }, []);

  const compact = async () => {
    setBusy(true);
    setMessage("正在整理，请稍候。");
    try {
      const { before, after } = await apiClient.compactDatabase();
      const saved = before.diskBytes - after.diskBytes;
      await refresh(undefined, true);
      setMessage(saved > 0 ? "整理完成，释放 " + size(saved) : "整理完成，暂无可释放空间");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "数据库整理失败");
    } finally {
      setBusy(false);
    }
  };

  const reveal = async (area: "attachments" | "exports", path: string) => {
    if (!window.creaoneHost?.revealStorageEntry) {
      setMessage("当前环境无法打开文件所在位置。");
      return;
    }
    const result = await window.creaoneHost.revealStorageEntry(area, path).catch(() => ({
      ok: false, message: "无法打开文件所在位置",
    }));
    if (!result.ok) setMessage(result.message ?? "无法打开文件所在位置");
  };

  const rows = stats ? [
    { key: "database", label: "本地数据库", bytes: stats.database.diskBytes,
      detail: "主库与写入日志 · 预览缓存 " + size(stats.database.cacheBytes) + " · 空闲页 " + size(stats.database.freeBytes) },
    { key: "history", label: "历史副本", bytes: stats.history.bytes,
      detail: "写入前备份 " + size(stats.history.backups) + " · 版本内容 " + size(stats.history.contents) +
        " · 可清理 " + size(stats.history.reclaimable) },
    { key: "attachments", label: "会话附件", bytes: stats.attachments.bytes,
      detail: stats.attachments.files + " 个文件，包含元数据" },
    { key: "exports", label: "个人空间导出", bytes: stats.exports.bytes,
      detail: stats.exports.files + " 个文件" },
  ] : [];

  return (
    <div className="ext-card storage-overview" data-testid="database-storage">
      <div className="ext-top">
        <strong>本地存储{stats && " · " + size(stats.totalBytes)}</strong>
        <div className="storage-overview-actions">
          <button type="button" className="btn btn-subtle" disabled={loading || busy} aria-label="刷新存储统计"
            onClick={() => void refresh()}><RefreshCw size={13} /></button>
          <button type="button" className="btn btn-subtle" disabled={!stats || busy} onClick={() => void compact()}>
            {busy ? "整理中…" : "整理数据库"}
          </button>
        </div>
      </div>
      {stats && <>
        <div className="storage-overview-meter" aria-hidden>
          {rows.map(row => <i key={row.key} data-area={row.key}
            style={{ width: (stats.totalBytes ? row.bytes / stats.totalBytes * 100 : 0) + "%" }} />)}
        </div>
        <div className="storage-overview-grid">
          {rows.map(row => {
            const area = row.key === "attachments" || row.key === "exports" ? row.key : null;
            const items = area === "attachments" ? stats.attachments.items : area === "exports" ? stats.exports.items : [];
            const limited = area === "attachments" ? stats.attachments.itemsLimited : area === "exports" ? stats.exports.itemsLimited : false;
            const expanded = area === openArea;
            const content = <>
              <span><i data-area={row.key} />{row.label}</span>
              <strong>{size(row.bytes)}</strong>
              <small>{row.detail}{area && row.bytes > 0 ? " · 点击查看文件" : ""}</small>
            </>;
            return <div key={row.key} className="storage-overview-row-wrap">
              {area ? <button type="button" className="storage-overview-row storage-overview-row-button"
                aria-expanded={expanded} aria-controls={"storage-area-" + area} disabled={busy}
                onClick={() => setOpenArea(expanded ? null : area)}>
                {content}
              </button> : <div className="storage-overview-row">{content}</div>}
              {area && expanded && <div id={"storage-area-" + area} className="storage-overview-files"
                role="region" aria-label={area === "attachments" ? "会话附件文件" : "个人空间导出文件"}>
                {items.length ? <ul>{items.map(item => <li key={item.path}>
                  <span className="storage-overview-file-copy">
                    <strong>{item.path.split("/").pop()}</strong>
                    <small>{item.sessionTitle} · {item.path}</small>
                  </span>
                  <span className="storage-overview-file-size">{size(item.bytes)}
                    <button type="button" aria-label={"定位 " + item.path} title="打开文件所在位置"
                      onClick={() => void reveal(area, item.path)}><FolderOpen size={13} /></button>
                  </span>
                </li>)}</ul> : <p>目录中暂无文件。</p>}
                {limited && <small>仅显示占用最大的 {items.length} 个文件。</small>}
              </div>}
            </div>;
          })}
        </div>
        {!!stats.history.sessions.length && <div className="storage-overview-sessions">
          <div className="storage-overview-sessions-head">
            <strong>历史副本占用排行</strong>
            <small>点击打开对应会话的全部会话清理范围</small>
          </div>
          <div className="storage-overview-session-list">
            {stats.history.sessions.map((session, index) => <button key={session.id} type="button"
              className="storage-overview-session" disabled={busy}
              aria-label={"打开会话「" + (session.title || "未命名会话") + "」的全部会话清理范围"}
              onClick={() => void openStoragePanel(session.id, "all")}>
              <span className="storage-overview-session-rank">{index + 1}</span>
              <span className="storage-overview-session-copy">
                <strong>{session.title || "未命名会话"}</strong>
                <small>{session.copies} 份副本{session.reclaimable
                  ? " · 可清理 " + size(session.reclaimable) : " · 当前均受保护"}</small>
              </span>
              <span className="storage-overview-session-size">{size(session.bytes)}
                <ChevronRight size={13} /></span>
            </button>)}
          </div>
          {stats.history.sessionsLimited && <small className="storage-overview-sessions-note">
            仅显示占用最高的 {stats.history.sessions.length} 个会话。
          </small>}
        </div>}
        {!!stats.history.files.length && <div className="storage-overview-cleanup">
          <div className="storage-overview-sessions-head">
            <strong>可清理历史文件</strong>
            <small>点击带入「全部会话」清理范围并选中该文件</small>
          </div>
          <div className="storage-overview-session-list">
            {stats.history.files.map(file => <button key={file.sessionId + "\u0000" + file.path} type="button"
              className="storage-overview-session storage-overview-cleanup-file" disabled={busy}
              aria-label={"清理文件「" + file.sessionTitle + " / " + file.path + "」"}
              onClick={() => void openStoragePanel(file.sessionId, "all", {
                selection: [file.path], expandFiles: true,
              })}>
              <span className="storage-overview-session-copy">
                <strong>{file.path}</strong>
                <small>{file.sessionTitle} · {file.copies} 份副本 · 共 {size(file.bytes)}</small>
              </span>
              <span className="storage-overview-session-size">可释放 {size(file.reclaimable)}
                <ChevronRight size={13} /></span>
            </button>)}
          </div>
          {stats.history.filesLimited && <small className="storage-overview-sessions-note">
            仅显示占用最高的 {stats.history.files.length} 个可清理文件。
          </small>}
        </div>}
        {(stats.limited || stats.attachments.incomplete || stats.exports.incomplete || stats.history.incomplete) &&
          <p role="alert">部分目录超过扫描上限或无法安全核对，以上统计仅包含已扫描的内容。</p>}
      </>}
      {!stats && loading && <div role="status" style={{ fontSize: 12 }}>正在统计本地存储…</div>}
      <div style={{ color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 }}>
        本页统计数据库、历史副本、附件和导出目录，不包含项目工作空间与 Git 对象。整理数据库会清除可重建缓存并压缩空闲页，保留会话、附件和回滚记录，整理期间暂停写入。
      </div>
      {message && <div role="status" style={{ fontSize: 12 }}>{message}</div>}
    </div>
  );
}
