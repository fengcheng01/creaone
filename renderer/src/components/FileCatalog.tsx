import { Select } from "./ui/Select";
import { useEffect, useMemo, useState } from "react";
import { Binary, HardDrive, History, File, FileArchive, FileCode2, FileImage, Files, FileSpreadsheet, FileText, FileVideo, FolderOpen, RefreshCw, Search } from "lucide-react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import { useSessionScopedState, isBoolean, isFiniteInteger, isString } from "../hooks/useSessionScopedState";
import type { FileCatalog } from "../types/contract";
import {
  categories, directoryFilterKey, directoryOptions, fileCategory, fileSize, parentDirectory,
} from "../utils/fileCatalog";
import { BatchMoves } from "./BatchMoves";
import { VersionStoragePanel } from "./VersionTools";
import { FileLink, useExternalAction } from "./Deliverable";

const labels = { created: "新建", modified: "修改", export: "导出", mentioned: "提及" };
const icons = { 文档: FileText, 代码: FileCode2, 表格: FileSpreadsheet, 图片: FileImage, 视频: FileVideo, 固件与二进制: Binary, 安装包与压缩包: FileArchive, 其他: File };
const date = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const pageSize = 40;

export function useSessionCatalog(sessionId: string) {
  const { isStreaming, rightCollapsed, snapshots } = useWorkbench();
  const [catalog, setCatalog] = useState<FileCatalog>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (rightCollapsed) return;
    const controller = new AbortController();
    const { signal } = controller;
    setBusy(true);
    setError("");
    const start = () => apiClient.listSessionFiles(sessionId, signal).then(result => {
      if (!signal.aborted) setCatalog(result);
    }).catch(err => {
      if (!signal.aborted) setError(err.message || "读取文件列表失败");
    }).finally(() => { if (!signal.aborted) setBusy(false); });
    // 合并流式任务内连续产生的快照，避免每次写入都重新扫描历史。
    const timer = setTimeout(start, isStreaming ? 350 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [sessionId, refresh, isStreaming, rightCollapsed, snapshots]);

  return { catalog, busy, error, refresh, setRefresh };
}

export function FileCatalogPanel({ sessionId }: { sessionId: string }) {
  const { storageRequest, consumeStorageRequest } = useWorkbench();
  const run = useExternalAction();
  const { catalog, busy, error, refresh, setRefresh } = useSessionCatalog(sessionId);
  const [query, setQuery] = useSessionScopedState(sessionId, "file-query", "", isString);
  const [category, setCategory] = useSessionScopedState(sessionId, "file-category", "", isString);
  const [directory, setDirectory] = useSessionScopedState(sessionId, "file-directory", "", isString);
  const [showDeleted, setShowDeleted] = useSessionScopedState(sessionId, "file-show-deleted", false, isBoolean);
  const [storage, setStorage] = useState(false);
  const [storageScope, setStorageScope] = useState<"session" | "all">("session");
  const [storageSelection, setStorageSelection] = useState<string[]>();
  const [storageExpandFiles, setStorageExpandFiles] = useState(false);
  const [storageNonce, setStorageNonce] = useState(0);
  const [limit, setLimit] = useSessionScopedState(sessionId, "file-limit", pageSize, isFiniteInteger);

  useEffect(() => {
    if (!storageRequest || storageRequest.sessionId !== sessionId) return;
    setStorage(true);
    setStorageScope(storageRequest.scope);
    setStorageSelection(storageRequest.selection);
    setStorageExpandFiles(Boolean(storageRequest.expandFiles));
    setStorageNonce(value => value + 1);
    consumeStorageRequest(sessionId);
  }, [storageRequest, sessionId, consumeStorageRequest]);

  const deleted = !!catalog?.deleted.length && showDeleted;
  const files = deleted ? catalog?.deleted : catalog?.files;
  const directories = useMemo(
    () => directoryOptions(catalog?.deleted.map(file => file.path) ?? []),
    [catalog?.deleted]
  );
  useEffect(() => {
    if (catalog && directory && !directories.some(option => option.key === directory)) setDirectory("");
  }, [catalog, directory, directories]);
  const matches = useMemo(() => {
    const needle = query.trim().replaceAll("\\", "/").toLowerCase();
    return files?.filter(({ path }) =>
      (!category || fileCategory(path) === category) &&
      (!directory || !deleted || directoryFilterKey(parentDirectory(path)) === directory) &&
      path.replaceAll("\\", "/").toLowerCase().includes(needle)) ?? [];
  }, [deleted, directory, files, category, query]);
  const filtered = !!(category || query || (deleted && directory));
  return <section className="catalog" aria-label="会话产物">
    <div className="panel-title">会话产物 {catalog && <span>{filtered ? matches.length + " / " : ""}{files?.length}</span>}
      <button type="button" aria-label="管理历史版本空间" title="管理历史版本空间" aria-expanded={storage}
        onClick={() => {
          if (storage) {
            setStorage(false);
            return;
          }
          setStorageSelection(undefined);
          setStorageExpandFiles(false);
          setStorageNonce(value => value + 1);
          setStorage(true);
        }}><HardDrive size={15} /></button>
      <button type="button" disabled={busy} aria-label="刷新产物" title="刷新产物" onClick={() => setRefresh(n => n + 1)}><RefreshCw size={14} /></button>
    </div>
    {storage && <VersionStoragePanel key={refresh + "-" + storageScope + "-" + storageNonce}
      sessionId={sessionId} initialScope={storageScope} initialSelection={storageSelection}
      initialOpenFiles={storageExpandFiles} />}
    {!!catalog?.deleted.length && <div className="catalog-switch" role="group" aria-label="文件状态">
      <button type="button" aria-pressed={!deleted} onClick={() => { setShowDeleted(false); setLimit(pageSize); }}>现有文件 {catalog.files.length}</button>
      <button type="button" aria-pressed={deleted} onClick={() => { setShowDeleted(true); setLimit(pageSize); }}>已删除 {catalog.deleted.length}</button>
    </div>}
    <div className="catalog-filter">
      <label><Search size={14} /><input type="search" aria-label="搜索文件名或路径" placeholder="搜索文件名或路径" value={query}
        onChange={e => { setQuery(e.target.value); setLimit(pageSize); }} /></label>
      <Select aria-label="文件类型" value={category} onChange={e => { setCategory(e.target.value); setLimit(pageSize); }}>
        <Select.Option value="">全部类型</Select.Option>{categories.map(name => <Select.Option key={name}>{name}</Select.Option>)}
      </Select>
    </div>
    {deleted && <div className="catalog-directory-filter">
      <span>原目录</span>
      <Select aria-label="原目录" value={directory}
        onChange={event => { setDirectory(event.target.value); setLimit(pageSize); }}>
        <Select.Option value="">全部原目录（{catalog?.deleted.length}）</Select.Option>
        {directories.map(option => <Select.Option key={option.key} value={option.key}>
          {option.path || "根目录"}（{option.count}）
        </Select.Option>)}
      </Select>
    </div>}
    {deleted && <p>打开文件可找回历史版本，移动或改名后可查找新位置。</p>}
    {deleted && !!matches.length && !busy && !error && <BatchMoves key={JSON.stringify([query, category, directory])}
      sessionId={sessionId} files={matches} />}
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">正在整理会话文件…</p>}
    {catalog?.limited && <p>文件或历史内容较多，当前仅展示部分产物。</p>}
    {catalog && !matches.length && !busy && <div className="catalog-empty">
      <Files size={26} />
      {filtered ? <>未找到匹配文件<button type="button" onClick={() => {
        setQuery(""); setCategory(""); setDirectory("");
      }}>清除筛选</button></>
        : <>本会话暂无可用文件<p>生成、修改或在回复中提到的本地文件会显示在这里。</p></>}
    </div>}
    {matches.slice(0, limit).map(({ path, source, bytes, modified }) => {
      const Icon = icons[fileCategory(path)];
      const parts = path.split(/[\\/]/u);
      const name = parts.pop();
      return <div key={path} className="catalog-row">
        <FileLink path={path} context={{ source: "catalog" }} row>
          <Icon size={19} aria-hidden />
          <span className="catalog-detail">
            <strong>{name}</strong>
            {!!parts.length && <span>{parts.join("/")}</span>}
            <span><em data-source={source}>{labels[source]}</em>{deleted ? "最后记录" : fileSize(bytes)} · {date.format(modified)}</span>
          </span>
        </FileLink>
        {deleted ? <History size={15} aria-hidden /> : <button type="button" className="catalog-reveal" title="打开文件所在位置" aria-label={"定位 " + path}
          onClick={() => run({ sessionId, path }, "reveal")}><FolderOpen size={15} /></button>}
      </div>;
    })}
    {matches.length > limit && <button type="button" className="btn btn-subtle" onClick={() => setLimit(n => n + pageSize)}>显示更多（剩余 {matches.length - limit}）</button>}
  </section>;
}
