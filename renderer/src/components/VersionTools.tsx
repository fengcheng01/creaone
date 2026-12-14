import { useEffect, useState } from "react";
import {
  ArrowRight, ChevronLeft, ChevronRight, Download, HardDrive, Link2, Search, Trash2,
} from "lucide-react";
import { apiClient } from "../api/client";
import type {
  FileVersions, MoveResult, VersionDiff, VersionStorage, VersionStorageFile,
} from "../types/contract";
import { useWorkbench } from "../stores/workbench";
import { fileSize } from "../utils/fileCatalog";

const message = (error: unknown) => error instanceof Error ? error.message : "操作未完成，请重试";
const mib = 1024 * 1024;
const quotaValue = (bytes: number) => bytes ? String(Math.round(bytes / mib * 10000) / 10000) : "";
const storageKey = (file: Pick<VersionStorageFile, "sessionId" | "path">) => file.sessionId + "\u0000" + file.path;
const cleanupDate = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function VersionStoragePanel({ sessionId }: { sessionId: string }) {
  const { isStreaming } = useWorkbench();
  const [scope, setScope] = useState<"session" | "all">("session");
  const [stats, setStats] = useState<VersionStorage>();
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [quota, setQuota] = useState("");
  const [busy, setBusy] = useState(true);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setStats(undefined);
    setSelected(null);
    setConfirm(false);
    setError("");
    setNotice("");
    setBusy(true);
    void apiClient.versionStorage(sessionId, { action: "preview", scope }, signal).then(value => {
      if (signal.aborted) return;
      setStats(value);
      setQuota(quotaValue(value.quotaBytes));
    }).catch(err => { if (!signal.aborted) setError(message(err)); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [sessionId, scope]);

  const selectionInput = (keys: Set<string> | null = selected) => keys === null ? undefined
    : [...keys].map(key => {
      const cut = key.indexOf("\u0000");
      return { sessionId: key.slice(0, cut), path: key.slice(cut + 1) };
    });

  const apply = async (action: "preview" | "save" | "clean", options: {
    keep?: number; days?: number; selection?: Set<string> | null; quotaBytes?: number;
  } = {}) => {
    if (!stats) return;
    setBusy(true);
    setConfirm(false);
    setError("");
    setNotice("");
    try {
      const nextKeep = options.keep ?? stats.keep;
      const nextDays = options.days ?? stats.days;
      const chosen = options.selection === undefined ? selected : options.selection;
      const selection = selectionInput(chosen);
      const quotaBytes = options.quotaBytes ?? stats.quotaBytes;
      const value = await apiClient.versionStorage(sessionId, {
        action, scope,
        ...(scope === "session" ? { keep: nextKeep, days: nextDays } : {}),
        ...(scope === "all" && action === "save" ? { quotaBytes } : {}),
        ...(selection ? { selection } : {}),
        ...(action === "clean" ? { plan: stats.plan } : {}),
      });
      setStats(value);
      setQuota(quotaValue(value.quotaBytes));
      if (action === "clean") setSelected(null);
      if (action === "clean") setNotice("已清理 " + value.removed + " 份副本，释放 " + fileSize(value.released));
      if (action === "save") setNotice(scope === "all" ? "已保存空间配额。" : "已保存策略，清理时仍需确认。");
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  };

  const choose = (next: Set<string>) => {
    setSelected(next);
    void apply("preview", { selection: next });
  };

  const toggle = (file: VersionStorageFile) => {
    if (!stats || !file.eligible) return;
    const next = selected === null
      ? new Set(stats.files.filter(item => item.eligible).map(storageKey))
      : new Set(selected);
    const key = storageKey(file);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    choose(next);
  };

  const total = stats?.sessions.reduce((sum, session) => sum + session.bytes, 0) ?? 0;
  const overallReclaimable = stats?.sessions.reduce((sum, session) => sum + session.reclaimable, 0) ?? 0;
  const savedQuota = stats?.quotaBytes ?? 0;
  const excess = scope === "all" && savedQuota && total > savedQuota ? total - savedQuota : 0;
  const eligibleKeys = stats?.files.filter(file => file.eligible).map(storageKey) ?? [];
  const checked = (file: VersionStorageFile) => file.eligible > 0 && (selected === null || selected.has(storageKey(file)));

  const selectForQuota = () => {
    if (!stats || !excess) return;
    const next = new Set<string>();
    let released = 0;
    for (const file of [...stats.files].sort((a, b) => b.reclaimable - a.reclaimable)) {
      if (!file.reclaimable) continue;
      next.add(storageKey(file));
      released += file.reclaimable;
      if (released >= excess) break;
    }
    choose(next);
  };

  const save = () => {
    if (!stats) return;
    if (scope === "all") {
      const megabytes = Number(quota);
      if (!Number.isFinite(megabytes) || megabytes < 0) {
        setError("请输入不小于 0 的配额；0 表示不限制。");
        return;
      }
      void apply("save", { quotaBytes: Math.round(megabytes * mib) });
    } else void apply("save");
  };

  return <section className="version-tools storage-tools" aria-label="历史版本空间">
    <div className="version-tool-title">
      <HardDrive size={15} />
      <span>{scope === "all" ? "全部会话历史副本" : "本会话历史副本"}</span>
      {stats && <strong>{fileSize(total)}</strong>}
    </div>
    <div className="storage-scope" role="group" aria-label="统计范围">
      <button type="button" aria-pressed={scope === "session"} disabled={busy}
        onClick={() => setScope("session")}>本会话</button>
      <button type="button" aria-pressed={scope === "all"} disabled={busy}
        onClick={() => setScope("all")}>全部会话</button>
    </div>
    {stats && <>
      <div className={"version-meter" + (excess ? " over-quota" : "")} aria-hidden>
        <i style={{ width: (total ? (total - overallReclaimable) / total * 100 : 0) + "%" }} />
      </div>
      <div className="storage-summary">
        <span>受保护 {fileSize(total - overallReclaimable)}</span>
        <span>可清理 {fileSize(overallReclaimable)}</span>
      </div>
      {scope === "all" && <>
        <p>{stats.sessions.length} 个会话 · {stats.filesLimited ? "仅列出主要文件" : stats.files.length + " 个相关文件"}</p>
        {!!stats.sessions.filter(session => session.bytes).length && <ul className="storage-sessions">
          {[...stats.sessions].filter(session => session.bytes).sort((a, b) => b.bytes - a.bytes).slice(0, 5).map(session =>
            <li key={session.id}><span title={session.title}>{session.title}</span>
              <strong>{fileSize(session.bytes)}</strong></li>)}
        </ul>}
      </>}
      <p>写入前备份 {fileSize(stats.backups)} · 版本内容 {fileSize(stats.contents)} · 共 {stats.count} 份</p>
      {scope === "session" ? <fieldset disabled={busy}>
        <label>每个文件<select value={stats.keep} onChange={event => void apply("preview", { keep: Number(event.target.value) })}>
          <option value={0}>全部保留</option>
          {[1, 3, 5, 10, 20, 50].map(n => <option key={n} value={n}>至少保留最近 {n} 次写入</option>)}
        </select></label>
        {stats.keep > 0 && <label>同时保留<select value={stats.days}
          onChange={event => void apply("preview", { keep: stats.keep, days: Number(event.target.value) })}>
          <option value={0}>不额外保留</option>
          {[7, 30, 90, 180, 365].map(n => <option key={n} value={n}>最近 {n} 天的版本</option>)}
        </select></label>}
      </fieldset> : <fieldset disabled={busy}>
        <label>空间配额（MiB）<input type="number" min="0" step="0.001" inputMode="decimal"
          aria-label="历史副本配额，单位 MiB" placeholder="0 表示不限制" value={quota}
          onChange={event => { setQuota(event.target.value); setError(""); }} /></label>
        <p>{savedQuota ? excess ? "当前超出配额 " + fileSize(excess) : "当前在配额内" : "未设置配额。"} 配额只提示和辅助选择，不会自动删除。</p>
      </fieldset>}
      {!!eligibleKeys.length && <details className="storage-file-picker">
        <summary>按文件选择 · 已选 {stats.affectedCount} 个</summary>
        <div className="storage-file-actions">
          <button type="button" disabled={busy} onClick={() => choose(new Set(eligibleKeys))}>全选可清理文件</button>
          <button type="button" disabled={busy} onClick={() => choose(new Set())}>全部取消</button>
          {!!excess && <button type="button" disabled={busy} onClick={selectForQuota}>选择足够释放超额的文件</button>}
        </div>
        <ul className="storage-files">
          {stats.files.map(file => <li key={storageKey(file)}>
            <label>
              <input type="checkbox" checked={checked(file)} disabled={busy || !file.eligible}
                onChange={() => toggle(file)} />
              <span>{scope === "all" && file.sessionTitle + " / "}{file.path}</span>
              <small>{file.reclaimable ? "可释放 " + fileSize(file.reclaimable)
                : file.eligible ? "需同时选择关联文件" : "受保护"}</small>
            </label>
          </li>)}
        </ul>
        {stats.filesLimited && <p>仅列出前 200 个文件；按文件选择时未列出的文件不会纳入清理。</p>}
      </details>}
      <p>仅手动清理。撤销和中断恢复所需的副本始终保留。统计不含项目文件、Git 对象和数据库。</p>
      {stats.incomplete && <p role="alert">部分路径无法安全核对，已暂停清理。</p>}
      {confirm ? <div className="version-confirm">
        <p>将处理 {stats.affectedCount} 个文件中的 {stats.eligible} 份副本</p>
        <ul>{stats.affected.map(path => <li key={path}>{path}</li>)}
          {stats.affectedCount > stats.affected.length && <li>另有 {stats.affectedCount - stats.affected.length} 个文件</li>}
        </ul>
        <p>永久删除后预计释放 {fileSize(stats.reclaimable)}，部分旧版本将无法再找回。继续吗？</p>
        <div className="version-actions"><button type="button" onClick={() => setConfirm(false)}>取消</button>
          <button type="button" disabled={busy || isStreaming} onClick={() => void apply("clean")}>确认清理</button></div>
      </div> : <div className="version-actions">
        <button type="button" disabled={busy} onClick={save}>{scope === "all" ? "保存配额" : "保存策略"}</button>
        <button type="button" disabled={busy || isStreaming || stats.incomplete || !stats.eligible || !!error}
          onClick={() => { setNotice(""); setConfirm(true); }}>
          <Trash2 size={13} />清理 {stats.eligible} 份</button>
      </div>}
      {!!stats.cleanup.length && <details className="storage-history">
        <summary>最近清理记录 · {stats.cleanup.length}</summary>
        <ul>{stats.cleanup.slice(0, 8).map(item => <li key={item.id}>
          <time>{cleanupDate.format(new Date(item.createdAt))}</time>
          <span>{item.scope === "all" ? "全部会话" : item.sessionTitle} · {item.copies} 份 · {fileSize(item.released)}</span>
        </li>)}</ul>
      </details>}
    </>}
    {error && <p role="alert">{error} <button type="button" onClick={() => void apply("preview")}>刷新统计</button></p>}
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
      <button type="button" disabled={busy || isStreaming} onClick={() => void request("unlink", origin)}>解除关联</button></div>)}
    {canLink && <button type="button" aria-expanded={show} onClick={() => setShow(!show)}><Link2 size={14} />已移动或重命名？关联新位置</button>}
    {canLink && show && <fieldset disabled={busy}>
      <button type="button" onClick={() => void request("search")}><Search size={13} />查找相同内容</button>
      {result && !result.digest && <>
        {!result.candidates.length && <p>未找到相同文件，可手动填写新路径。</p>}
        {result.candidates.map(candidate => <button type="button" key={candidate} onClick={() => {
          setDestination(candidate); void request("check", candidate);
        }}>{candidate}</button>)}
        {result.limited && <p>已达到搜索上限，可直接输入路径。</p>}
      </>}
      <input aria-label="文件新路径" placeholder="输入新位置的相对路径" value={destination}
        onChange={e => { setDestination(e.target.value); setResult(undefined); setError(""); }} />
      {result?.digest ? <>
        <p>{result.matched ? "内容与最近可用版本一致。" : "内容与最近可用版本不同，请确认这是同一文件。"}关联仅合并历史，不移动文件。</p>
        <button type="button" className="tool-primary" disabled={isStreaming} onClick={() => void request("link")}>确认关联</button>
      </> : <button type="button" disabled={!destination} onClick={() => void request("check")}>检查路径</button>}
    </fieldset>}
    {busy && <p role="status">正在核对文件…</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

const sheetLabel = { added: "新增", removed: "移除", changed: "有变更", same: "无变化" };
const clipped = (value: string) => value.length > 160 ? value.slice(0, 159) + "…" : value;

export function WorkbookChanges({ sessionId, path, version, base, initial }: {
  sessionId: string; path: string; version: string; base?: string; initial: VersionDiff;
}) {
  const { pushToast } = useWorkbench();
  const [result, setResult] = useState(initial);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const sheets = result.sheets ?? [];
  const workbook = result.workbook;
  const selected = workbook?.sheet ?? sheets.find(sheet => sheet.count)?.name ?? sheets[0]?.name ?? "";
  const sheet = sheets.find(item => item.name === selected) ?? sheets[0];
  const count = sheets.reduce((sum, row) => sum + row.count, 0);

  const load = async (name: string, page: number, signal?: AbortSignal) => {
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const next = await apiClient.versionDiff(sessionId, path, version, signal ?? new AbortController().signal,
        base, { sheet: name, page });
      if (!signal?.aborted) setResult(next);
    } catch (err) { if (!signal?.aborted) setError(message(err)); }
    finally { if (!signal?.aborted) setLoading(false); }
  };

  const exportCsv = async () => {
    if (exporting || !window.creaoneHost?.saveDiffAs) return;
    setExporting(true);
    setError("");
    setNotice("");
    try {
      const saved = await window.creaoneHost.saveDiffAs(sessionId, path, version, result.versionHash,
        result.currentHash, base);
      if (saved.saved) {
        const text = saved.message ?? "已导出工作表差异 CSV";
        setNotice(text);
        pushToast(text);
      } else if (saved.message) setError(saved.message);
    } catch { setError("无法导出差异文件"); }
    finally { setExporting(false); }
  };

  return <section className="workbook-diff" aria-label="工作簿差异">
    <div className="workbook-summary">
      <p>{sheets.filter(row => row.status !== "same").length} 张表有变化 · {count} 处单元格差异</p>
      <button type="button" disabled={exporting || !result.workbook || !window.creaoneHost?.saveDiffAs}
        title={window.creaoneHost?.saveDiffAs ? "导出所有工作表差异" : "桌面应用中可导出"} onClick={() => void exportCsv()}>
        <Download size={13} />{exporting ? "正在导出…" : "导出 CSV"}</button>
    </div>
    <select aria-label="比较工作表" value={selected} onChange={event => void load(event.target.value, 0)}>
      {sheets.map(item => <option key={item.name} value={item.name}>{item.name} · {sheetLabel[item.status]} ({item.count})</option>)}
    </select>
    {!!workbook?.cells.length && <ol>{workbook.cells.map(cell => <li key={cell.address}>
      <strong>{cell.address}</strong>
      <div><del>{cell.before === null ? "空白" : clipped(cell.before)}</del>
        <ArrowRight size={12} /><ins>{cell.after === null ? "空白" : clipped(cell.after)}</ins></div>
    </li>)}</ol>}
    {!!workbook && sheet?.count > 0 && <div className="workbook-pages">
      <button type="button" aria-label="上一页差异" disabled={loading || workbook.page <= 0}
        onClick={() => void load(selected, workbook.page - 1)}><ChevronLeft size={14} /></button>
      <span>{loading ? "正在读取…" : "第 " + (workbook.page + 1) + " / " + workbook.pages + " 页 · " +
        (workbook.page * workbook.pageSize + 1) + "–" + Math.min(sheet.count, (workbook.page + 1) * workbook.pageSize) +
        " / " + sheet.count}</span>
      <button type="button" aria-label="下一页差异" disabled={loading || workbook.page + 1 >= workbook.pages}
        onClick={() => void load(selected, workbook.page + 1)}><ChevronRight size={14} /></button>
    </div>}
    {workbook && sheet?.count === 0 && <p>此工作表没有单元格差异。</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    <p>按表名和单元格地址比较，忽略样式。长值显示开头，CSV 保留每个值的前 4,096 个字符。</p>
  </section>;
}
