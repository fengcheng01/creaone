import { useEffect, useState } from "react";
import { ChevronRight, FolderOpen, RefreshCw, Trash2, X } from "lucide-react";
import { apiClient } from "../../api/client";
import { useWorkbench } from "../../stores/workbench";
import type { StorageFileEntry, StorageOverview } from "../../../../src/shared/contract";

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  return bytes < 1048576 ? (bytes / 1024).toFixed(1) + " KiB" : (bytes / 1048576).toFixed(1) + " MiB";
}

const storageEntryKey = (item: Pick<StorageFileEntry, "area" | "path">) => item.area + "\u0000" + item.path;

export function DatabaseStorage() {
  const { openStoragePanel } = useWorkbench();
  const [stats, setStats] = useState<StorageOverview>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [openArea, setOpenArea] = useState<"attachments" | "exports" | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [pendingDelete, setPendingDelete] = useState<StorageFileEntry[] | null>(null);
  const [deleting, setDeleting] = useState(false);

  const refresh = async (signal?: AbortSignal, quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const value = await apiClient.storageOverview(signal);
      if (!signal?.aborted) {
        setStats(value);
        const available = new Set([
          ...value.attachments.items.map(storageEntryKey),
          ...value.exports.items.map(storageEntryKey),
        ]);
        setSelected(current => new Set([...current].filter(key => available.has(key))));
        setPendingDelete(null);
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

  const deleteFiles = async () => {
    if (!pendingDelete?.length || busy || deleting) return;
    setDeleting(true);
    setMessage("正在删除 " + pendingDelete.length + " 个文件…");
    try {
      const result = await apiClient.deleteStorageFiles({
        items: pendingDelete.map(item => ({
          area: item.area,
          path: item.path,
          expectedBytes: item.bytes,
          expectedModifiedAt: item.modifiedAt,
        })),
      });
      setStats(result.overview);
      const removed = new Set(pendingDelete.map(storageEntryKey));
      setSelected(current => new Set([...current].filter(key => !removed.has(key))));
      const metadataCount = result.removedFiles - result.removedEntries;
      setPendingDelete(null);
      setMessage(pendingDelete.length === 1
        ? "已删除「" + pendingDelete[0].name + "」，释放 " + size(result.removedBytes) +
          (metadataCount > 0 ? "（含 " + metadataCount + " 个关联元数据）" : "")
        : "已删除 " + result.removedEntries + " 项，释放 " + size(result.removedBytes) +
          (metadataCount > 0 ? "（含 " + metadataCount + " 个关联元数据）" : ""));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "无法删除所选存储文件");
    } finally {
      setDeleting(false);
    }
  };

  const toggleSelected = (item: StorageFileEntry) => {
    const key = storageEntryKey(item);
    setSelected(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const pendingBytes = pendingDelete?.reduce((sum, item) => sum + item.bytes, 0) ?? 0;
  const pendingReferenced = pendingDelete?.filter(item => item.referenced).length ?? 0;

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
  const trend = stats?.trend.slice(-24) ?? [];
  const trendMax = Math.max(1, ...trend.map(point => point.totalBytes));
  const trendDelta = trend.length > 1 ? trend[trend.length - 1].totalBytes - trend[0].totalBytes : 0;
  const trendLabel = trend.length < 2
    ? "首次采样，后续变化会显示在这里"
    : trendDelta === 0
      ? "较首次采样持平"
      : (trendDelta > 0 ? "较首次采样增加 " : "较首次采样减少 ") + size(Math.abs(trendDelta));
  const pointTime = new Intl.DateTimeFormat("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });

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
            const areaSelected = items.filter(item => selected.has(storageEntryKey(item)));
            const allAreaSelected = !!items.length && areaSelected.length === items.length;
            const content = <>
              <span><i data-area={row.key} />{row.label}</span>
              <strong>{size(row.bytes)}</strong>
              <small>{row.detail}{area && row.bytes > 0 ? " · 点击查看文件" : ""}</small>
            </>;
            return <div key={row.key} className="storage-overview-row-wrap">
              {area ? <button type="button" className="storage-overview-row storage-overview-row-button"
                aria-expanded={expanded} aria-controls={"storage-area-" + area} disabled={busy}
                onClick={() => {
                  setPendingDelete(null);
                  setSelected(new Set());
                  setOpenArea(expanded ? null : area);
                }}>
                {content}
              </button> : <div className="storage-overview-row">{content}</div>}
              {area && expanded && <div id={"storage-area-" + area} className="storage-overview-files"
                role="region" aria-label={area === "attachments" ? "会话附件文件" : "个人空间导出文件"}>
                {items.length ? <>
                  <div className="storage-overview-batchbar">
                    <label>
                      <input type="checkbox" checked={allAreaSelected} disabled={busy || deleting}
                        onChange={() => setSelected(current => {
                          const next = new Set(current);
                          for (const item of items) {
                            const key = storageEntryKey(item);
                            if (allAreaSelected) next.delete(key);
                            else next.add(key);
                          }
                          return next;
                        })} />
                      全选当前 {items.length} 项
                    </label>
                    <span>已选 {areaSelected.length} 项{areaSelected.length ? " · " + size(areaSelected.reduce(
                      (sum, item) => sum + item.bytes, 0)) : ""}</span>
                    <button type="button" className="danger" disabled={!areaSelected.length || busy || deleting}
                      onClick={() => setPendingDelete(areaSelected)}><Trash2 size={12} />删除所选</button>
                  </div>
                  <ul>{items.map(item => <li key={item.path}>
                  <div className="storage-overview-file-row">
                    <input type="checkbox" aria-label={"选择 " + item.name}
                      checked={selected.has(storageEntryKey(item))} disabled={busy || deleting}
                      onChange={() => toggleSelected(item)} />
                    <span className="storage-overview-file-copy">
                      <strong title={item.name}>{item.name}</strong>
                      <small>{item.sessionTitle} · {item.path}</small>
                      {item.referenced && <em>
                        {area === "attachments" ? "已被历史消息引用" : "存在历史版本记录"}
                      </em>}
                    </span>
                    <span className="storage-overview-file-size">{size(item.bytes)}
                      <button type="button" aria-label={"定位 " + item.path} title="打开文件所在位置"
                        onClick={() => void reveal(area, item.path)}><FolderOpen size={13} /></button>
                      <button type="button" className="storage-delete-trigger" aria-label={"删除 " + item.path}
                        title="删除文件" disabled={busy || deleting || loading}
                        onClick={() => setPendingDelete([item])}><Trash2 size={13} /></button>
                    </span>
                  </div>
                </li>)}</ul>
                </> : <p>目录中暂无文件。</p>}
                {!!pendingDelete?.length && <>
                  {pendingDelete.length === 1
                    ? <div className="storage-overview-delete-confirm" role="alertdialog"
                      aria-label={"确认删除 " + pendingDelete[0].name}>
                      <p>永久删除「{pendingDelete[0].name}」并释放 {size(pendingBytes)}？</p>
                      <small>{pendingDelete[0].area === "attachments"
                        ? (pendingDelete[0].referenced
                          ? "该附件仍被历史消息引用。删除后，原消息可能无法再预览或再次发送给模型；关联的元数据会一并移除。"
                          : "这是未被历史消息引用的附件。删除后无法恢复，关联的元数据会一并移除。")
                        : (pendingDelete[0].referenced
                          ? "该导出文件存在历史版本记录。删除后当前文件及历史版本入口可能提示文件不存在，已有回滚快照仍会保留。"
                          : "删除后无法从磁盘恢复；已有回滚快照不会随之删除。")}</small>
                      <div>
                        <button type="button" disabled={deleting}
                          onClick={() => setPendingDelete(null)}><X size={12} />取消</button>
                        <button type="button" className="danger" disabled={deleting}
                          onClick={() => void deleteFiles()}><Trash2 size={12} />{deleting ? "正在删除…" : "确认删除"}</button>
                      </div>
                    </div>
                    : <div className="storage-overview-delete-confirm" role="alertdialog"
                      aria-label="确认批量删除存储文件">
                      <p>永久删除选中的 {pendingDelete.length} 个文件并预计释放 {size(pendingBytes)}？</p>
                      <small>
                        {pendingReferenced > 0
                          ? "其中 " + pendingReferenced + " 个仍被历史消息或版本记录引用，删除后相关预览或历史入口可能无法使用。"
                          : "所选文件未被历史消息或版本记录引用。"}
                        附件元数据会一并移除，已有回滚快照会保留；删除后无法恢复。
                      </small>
                      <div>
                        <button type="button" disabled={deleting}
                          onClick={() => setPendingDelete(null)}><X size={12} />取消</button>
                        <button type="button" className="danger" disabled={deleting}
                          onClick={() => void deleteFiles()}><Trash2 size={12} />{deleting ? "正在删除…" : "确认删除所选"}</button>
                      </div>
                    </div>}
                </>}
                {limited && <small>仅显示占用最大的 {items.length} 个文件。</small>}
              </div>}
            </div>;
          })}
        </div>
        {!!trend.length && <div className="storage-overview-trend">
          <div className="storage-overview-sessions-head">
            <strong>空间趋势</strong>
            <small>{trendLabel}</small>
          </div>
          <div className="storage-trend-chart" role="img"
            aria-label={"最近 " + trend.length + " 次空间采样，" + trendLabel}>
            {trend.map((point, index) => {
              const label = pointTime.format(new Date(point.at)) + " · " + size(point.totalBytes);
              const height = Math.max(2, point.totalBytes / trendMax * 100);
              const part = (bytes: number) => point.totalBytes ? bytes / point.totalBytes * 100 + "%" : "0%";
              return <span key={point.at + "-" + index} className="storage-trend-column" title={label}>
                <span className="storage-trend-stack" style={{ height: height + "%" }}>
                  <i data-area="database" style={{ height: part(point.databaseBytes) }} />
                  <i data-area="history" style={{ height: part(point.historyBytes) }} />
                  <i data-area="attachments" style={{ height: part(point.attachmentBytes) }} />
                  <i data-area="exports" style={{ height: part(point.exportBytes) }} />
                </span>
              </span>;
            })}
          </div>
          <div className="storage-trend-legend" aria-hidden>
            <span><i data-area="database" />数据库</span><span><i data-area="history" />历史副本</span>
            <span><i data-area="attachments" />附件</span><span><i data-area="exports" />导出</span>
          </div>
        </div>}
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
        本页统计数据库、历史副本、附件和导出目录，不包含项目工作空间与 Git 对象。删除附件会同步移除关联元数据；删除导出文件不会清除已有回滚快照。整理数据库会清除可重建缓存并压缩空闲页，保留会话、附件和回滚记录，整理期间暂停写入。
      </div>
      {message && <div role="status" style={{ fontSize: 12 }}>{message}</div>}
    </div>
  );
}
