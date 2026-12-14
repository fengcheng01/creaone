import { useEffect, useState } from "react";
import { ArrowRight, HardDrive, Link2, Search, Trash2 } from "lucide-react";
import { apiClient } from "../api/client";
import type { FileVersions, MoveResult, SheetChanges, VersionStorage } from "../types/contract";
import { useWorkbench } from "../stores/workbench";
import { fileSize } from "../utils/fileCatalog";

const message = (error: unknown) => error instanceof Error ? error.message : "操作未完成，请重试";

export function VersionStoragePanel({ sessionId }: { sessionId: string }) {
  const { isStreaming } = useWorkbench();
  const [stats, setStats] = useState<VersionStorage>();
  const [busy, setBusy] = useState(true);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void apiClient.versionStorage(sessionId, { action: "preview" }, signal).then(value => {
      if (!signal.aborted) setStats(value);
    }).catch(err => { if (!signal.aborted) setError(message(err)); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [sessionId]);
  const update = async (action: "preview" | "save" | "clean", keep = stats?.keep, days = stats?.days) => {
    setBusy(true);
    setConfirm(false);
    setError("");
    setNotice("");
    try {
      const value = await apiClient.versionStorage(sessionId, { action, keep, days, plan: action === "clean" ? stats?.plan : undefined });
      setStats(value);
      if (action === "clean") setNotice("已清理 " + value.removed + " 份副本，释放 " + fileSize(value.released));
      if (action === "save") setNotice("已保存策略，清理时仍需确认。");
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  };
  const total = (stats?.backups ?? 0) + (stats?.contents ?? 0);
  return <section className="version-tools storage-tools" aria-label="历史版本空间">
    <div className="version-tool-title"><HardDrive size={15} />本会话历史副本<strong>{stats && fileSize(total)}</strong></div>
    {stats && <>
      <div className="version-meter" aria-hidden><i style={{ width: (total ? stats.protectedBytes / total * 100 : 0) + "%" }} /></div>
      <div className="storage-summary"><span>保留 {fileSize(stats.protectedBytes)}</span><span>可清理 {fileSize(stats.reclaimable)}</span></div>
      <p>写入前备份 {fileSize(stats.backups)} · 版本内容 {fileSize(stats.contents)} · 共 {stats.count} 份</p>
      <fieldset disabled={busy}>
        <label>每个文件<select value={stats.keep} onChange={e => void update("preview", Number(e.target.value))}>
          <option value={0}>全部保留</option>
          {[1, 3, 5, 10, 20, 50].map(n => <option key={n} value={n}>至少保留最近 {n} 次写入</option>)}
        </select></label>
        {stats.keep > 0 && <label>同时保留<select value={stats.days} onChange={e => void update("preview", stats.keep, Number(e.target.value))}>
          <option value={0}>不额外保留</option>
          {[7, 30, 90, 180, 365].map(n => <option key={n} value={n}>最近 {n} 天的版本</option>)}
        </select></label>}
      </fieldset>
      <p>仅手动清理。撤销和中断恢复所需的副本始终保留。统计不含项目文件、Git 对象和数据库。</p>
      {stats.incomplete && <p role="alert">部分路径无法安全核对，已暂停清理。</p>}
      {confirm ? <div className="version-confirm">
        <p>涉及 {stats.affectedCount} 个文件</p>
        <ul>{stats.affected.map(path => <li key={path}>{path}</li>)}
          {stats.affectedCount > stats.affected.length && <li>另有 {stats.affectedCount - stats.affected.length} 个文件</li>}
        </ul>
        <p>将永久删除 {stats.eligible} 份历史副本，预计释放 {fileSize(stats.reclaimable)}。部分旧版本将无法再找回。继续吗？</p>
        <div className="version-actions"><button onClick={() => setConfirm(false)}>取消</button>
          <button disabled={busy || isStreaming} onClick={() => void update("clean")}>确认清理</button></div>
      </div> : <div className="version-actions">
        <button disabled={busy} onClick={() => void update("save")}>保存策略</button>
        <button disabled={busy || isStreaming || stats.incomplete || !stats.eligible || !!error} onClick={() => { setNotice(""); setConfirm(true); }}>
          <Trash2 size={13} />清理 {stats.eligible} 份</button>
      </div>}
    </>}
    {error && <p role="alert">{error} <button onClick={() => void update("preview")}>刷新统计</button></p>}
    {(busy || notice) && <p role="status">{busy ? "正在核对副本…" : notice}</p>}
  </section>;
}

export function MovePanel({ sessionId, path, list, refresh }: {
  sessionId: string; path: string; list: FileVersions; refresh(): void;
}) {
  const { isStreaming, openDeliverable, refreshSnapshots, pushToast } = useWorkbench();
  const [destination, setDestination] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<MoveResult>();
  const [error, setError] = useState("");
  const [show, setShow] = useState(false);
  const request = async (action: "search" | "check" | "link" | "unlink", target?: string) => {
    setBusy(true);
    setError("");
    try {
      const value = await apiClient.versionMove(sessionId, {
        action, path: action === "unlink" ? target! : path,
        destination: action === "unlink" ? path : action === "search" ? undefined : target ?? destination,
        digest: action === "link" ? result?.digest : undefined
      });
      if (action === "link" || action === "unlink") {
        if (value.path) openDeliverable(sessionId, value.path);
        else refresh();
        pushToast(value.path ? "已关联历史版本" : "已解除历史关联");
        await refreshSnapshots();
      } else setResult(value);
    } catch (err) { setError(message(err)); setResult(undefined); }
    finally { setBusy(false); }
  };
  if (list.movedTo) return <button type="button" onClick={() => openDeliverable(sessionId, list.movedTo!)}>
    <Link2 size={14} />查看新位置 · {list.movedTo}</button>;
  const canLink = list.missing && list.items.some(item => item.version);
  if (!canLink && !list.origins?.length) return null;
  return <div className="version-tools">
    {list.origins?.map(origin => <div className="linked-file" key={origin}><span>原路径 · {origin}</span>
      <button disabled={busy || isStreaming} onClick={() => void request("unlink", origin)}>解除关联</button></div>)}
    {canLink && <button aria-expanded={show} onClick={() => setShow(!show)}><Link2 size={14} />已移动或重命名？关联新位置</button>}
    {canLink && show && <fieldset disabled={busy}>
      <button onClick={() => void request("search")}><Search size={13} />查找相同内容</button>
      {result && !result.digest && <>
        {!result.candidates.length && <p>未找到相同文件，可手动填写新路径。</p>}
        {result.candidates.map(candidate => <button key={candidate} onClick={() => {
          setDestination(candidate); void request("check", candidate);
        }}>{candidate}</button>)}
        {result.limited && <p>已达到搜索上限，可直接输入路径。</p>}
      </>}
      <input aria-label="文件新路径" placeholder="输入新位置的相对路径" value={destination}
        onChange={e => { setDestination(e.target.value); setResult(undefined); setError(""); }} />
      {result?.digest ? <>
        <p>{result.matched ? "内容与最近可用版本一致。" : "内容与最近可用版本不同，请确认这是同一文件。"}关联仅合并历史，不移动文件。</p>
        <button className="tool-primary" disabled={isStreaming} onClick={() => void request("link")}>确认关联</button>
      </> : <button disabled={!destination} onClick={() => void request("check")}>检查路径</button>}
    </fieldset>}
    {busy && <p role="status">正在核对文件…</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

const sheetLabel = { added: "新增", removed: "移除", changed: "有变更", same: "无变化" };
export function WorkbookChanges({ sheets }: { sheets: SheetChanges[] }) {
  const [selected, setSelected] = useState(() => Math.max(0, sheets.findIndex(s => s.status !== "same")));
  const sheet = sheets[selected] ?? sheets[0];
  const count = sheets.reduce((sum, row) => sum + row.count, 0);
  return <section className="workbook-diff" aria-label="工作簿差异">
    <p>{sheets.filter(row => row.status !== "same").length} 张表有变化 · {count} 处单元格差异</p>
    <select aria-label="比较工作表" value={selected} onChange={event => setSelected(Number(event.target.value))}>
      {sheets.map((item, i) => <option key={item.name} value={i}>{item.name} · {sheetLabel[item.status]} ({item.count})</option>)}
    </select>
    {!!sheet.cells.length && <ol>{sheet.cells.map(cell => <li key={cell.address}>
      <strong>{cell.address}</strong>
      <div><del>{cell.before ?? "空白"}</del><ArrowRight size={12} /><ins>{cell.after ?? "空白"}</ins></div>
    </li>)}</ol>}
    {sheet.count > sheet.cells.length && <p>当前展示 {sheet.cells.length} / {sheet.count} 处差异。</p>}
    <p>按表名和单元格地址比较，忽略样式。长值仅显示开头。</p>
  </section>;
}
