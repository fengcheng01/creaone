import { useEffect, useMemo, useState } from "react";
import { File, FileArchive, FileCode2, FileImage, Files, FileSpreadsheet, FileText, FolderOpen, RefreshCw, Search } from "lucide-react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type { FileCatalog } from "../types/contract";
import { categories, fileCategory, fileSize } from "../utils/fileCatalog";
import { FileLink, useExternalAction } from "./Deliverable";

const labels = { created: "新建", modified: "修改", export: "导出", mentioned: "提及" };
const icons = { 文档: FileText, 代码: FileCode2, 表格: FileSpreadsheet, 图片: FileImage, 安装包与压缩包: FileArchive, 其他: File };
const date = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const pageSize = 40;

export function FileCatalogPanel({ sessionId }: { sessionId: string }) {
  const { isStreaming, rightCollapsed, snapshots } = useWorkbench();
  const run = useExternalAction();
  const [catalog, setCatalog] = useState<FileCatalog>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [limit, setLimit] = useState(pageSize);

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

  const matches = useMemo(() => {
    const needle = query.trim().replaceAll("\\", "/").toLowerCase();
    return catalog?.files.filter(({ path }) => (!category || fileCategory(path) === category) &&
      path.replaceAll("\\", "/").toLowerCase().includes(needle)) ?? [];
  }, [catalog, category, query]);
  const filtered = !!(category || query);
  return <section className="catalog" aria-label="会话产物">
    <div className="panel-title">会话产物 {catalog && <span>{filtered ? matches.length + " / " : ""}{catalog.files.length}</span>}
      <button type="button" disabled={busy} aria-label="刷新产物" title="刷新产物" onClick={() => setRefresh(n => n + 1)}><RefreshCw size={14} /></button>
    </div>
    <div className="catalog-filter">
      <label><Search size={14} /><input type="search" aria-label="搜索文件名或路径" placeholder="搜索文件名或路径" value={query}
        onChange={e => { setQuery(e.target.value); setLimit(pageSize); }} /></label>
      <select aria-label="文件类型" value={category} onChange={e => { setCategory(e.target.value); setLimit(pageSize); }}>
        <option value="">全部类型</option>{categories.map(name => <option key={name}>{name}</option>)}
      </select>
    </div>
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">正在整理会话文件…</p>}
    {catalog?.limited && <p>文件或历史内容较多，当前仅展示部分产物。</p>}
    {catalog && !matches.length && !busy && <div className="catalog-empty">
      <Files size={26} />
      {filtered ? <>未找到匹配文件<button type="button" onClick={() => { setQuery(""); setCategory(""); }}>清除筛选</button></>
        : <>本会话暂无可用文件<p>生成、修改或在回复中提到的本地文件会显示在这里。</p></>}
    </div>}
    {matches.slice(0, limit).map(({ path, source, bytes, modified }) => {
      const Icon = icons[fileCategory(path)];
      const parts = path.split(/[\\/]/u);
      const name = parts.pop();
      return <div key={path} className="catalog-row">
        <FileLink path={path} row>
          <Icon size={19} aria-hidden />
          <span className="catalog-detail">
            <strong>{name}</strong>
            {!!parts.length && <span>{parts.join("/")}</span>}
            <span><em data-source={source}>{labels[source]}</em>{fileSize(bytes)} · {date.format(modified)}</span>
          </span>
        </FileLink>
        <button type="button" className="catalog-reveal" title="打开文件所在位置" aria-label={"定位 " + path}
          onClick={() => run({ sessionId, path }, "reveal")}><FolderOpen size={15} /></button>
      </div>;
    })}
    {matches.length > limit && <button type="button" className="btn btn-subtle" onClick={() => setLimit(n => n + pageSize)}>显示更多（剩余 {matches.length - limit}）</button>}
  </section>;
}
