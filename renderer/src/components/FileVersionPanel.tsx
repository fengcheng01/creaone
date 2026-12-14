import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { GitCompareArrows, History, MessagesSquare, RotateCcw } from "lucide-react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type { FileVersion, FileVersions, VersionDiff } from "../types/contract";
import { fileSize } from "../utils/fileCatalog";

const labels = { write: "文件写入", export: "导出文件", restore: "恢复版本", before: "修改前", git: "Git 检查点", mention: "回复提及" };
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });

type Props = { sessionId: string; path: string; onRestored(): void };

export function FileVersionPanel(props: Props) {
  const { sessionId, path } = props;
  const { setSourceTask, snapshots, isStreaming } = useWorkbench();
  const [list, setList] = useState<FileVersions>();
  const [error, setError] = useState("");
  const [selected, setSelected] = useState("");
  const [limit, setLimit] = useState(15);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    void apiClient.fileVersions(sessionId, path, signal).then(value => {
      if (!signal.aborted) setList(value);
    }).catch(err => { if (!signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [sessionId, path, snapshots, isStreaming, retry]);

  if (error) return <div role="alert">{error}<button type="button" onClick={() => setRetry(n => n + 1)}>重试</button></div>;
  if (!list) return <small role="status">正在查找版本…</small>;
  if (!list.items.length) return <small>未找到此文件的历史记录。只有能还原完整内容的版本可以比较和恢复。</small>;
  return <div className="file-versions">
    {list.items.slice(0, limit).map(item => <article key={item.id}>
      <div className="version-heading">
        <History size={14} /><strong>{labels[item.source]}</strong>
        {item.reverted && <span>已撤销</span>}
        <time>{date.format(new Date(item.createdAt))}</time>
      </div>
      {item.task && <p>{item.task}</p>}
      <div className="version-actions">
        {item.turnId && <button type="button" onClick={() => setSourceTask({ sessionId, path, turnId: item.turnId!, callId: item.callId })}>
          <MessagesSquare size={14} />查看任务</button>}
        {item.version && <button type="button" aria-expanded={selected === item.id}
          onClick={() => setSelected(selected === item.id ? "" : item.id)}>
          <GitCompareArrows size={14} />{selected === item.id ? "收起比较" : "与当前比较"}</button>}
      </div>
      {selected === item.id && item.version && <Comparison {...props} item={item} />}
    </article>)}
    {list.items.length > limit && <button type="button" onClick={() => setLimit(n => n + 15)}>更多记录</button>}
    <small>{list.limited && "最多展示最近 200 条记录。"}只有能还原完整内容的版本可以比较和恢复。</small>
  </div>;
}

function Comparison({ sessionId, path, item, onRestored }: Props & { item: FileVersion }) {
  const { pushToast, refreshSnapshots, isStreaming } = useWorkbench();
  const [result, setResult] = useState<VersionDiff>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const region = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = region.current;
    if (!node || (!result && !error)) return;
    const reveal = () => (node.querySelector(".version-confirm") ?? node).scrollIntoView({ block: "nearest" });
    reveal();
    const container = node.closest(".right-content");
    if (!confirm || !container) return;
    const resize = new ResizeObserver(reveal);
    resize.observe(container);
    return () => resize.disconnect();
  }, [result, confirm, error]);
  const version = item.version!;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    setResult(undefined);
    setConfirm(false);
    void apiClient.versionDiff(sessionId, path, version, signal).then(value => {
      if (!signal.aborted) setResult(value);
    }).catch(err => { if (!signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [sessionId, path, version, retry]);

  const restore = async () => {
    if (busy || !result) return;
    setBusy(true);
    try {
      const { currentHash, versionHash } = result;
      await apiClient.restoreVersion(sessionId, { path, version, currentHash, versionHash });
      onRestored();
      pushToast("已恢复文件，恢复前的内容已保存为快照");
      await refreshSnapshots();
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复失败");
    } finally { setBusy(false); }
  };

  if (error) return <div ref={region} role="alert">{error}<button type="button" onClick={() => setRetry(n => n + 1)}>重新比较</button></div>;
  if (!result) return <small role="status">正在比较…</small>;
  if (result.currentHash === result.versionHash) return <small>与当前文件内容相同</small>;
  return <div className="version-comparison" ref={region}>
    <div>当前 {fileSize(result.currentBytes)} → 所选版本 {fileSize(result.versionBytes)}</div>
    {result.diff ? <pre>{result.diff.split("\n").map((line, i) =>
      <span key={i} data-sign={line[0]}>{line + "\n"}</span>)}</pre>
      : <p>文件内容不同。二进制、较大或复杂的文件不显示逐行差异。</p>}
    {result.truncated && <p>仅显示部分差异，恢复时会写入完整文件。</p>}
    {confirm ? <div className="version-confirm">
      <p>将用 {date.format(new Date(item.createdAt))} 的「{labels[item.source]}」覆盖 {path}，并保存当前文件副本。</p>
      <div className="version-actions">
        <button type="button" autoFocus disabled={busy} onClick={() => setConfirm(false)}>取消</button>
        <button type="button" disabled={busy || isStreaming} onClick={() => void restore()}>{busy ? "正在恢复…" : "确认恢复"}</button>
      </div>
    </div> : <button type="button" disabled={isStreaming} onClick={() => setConfirm(true)}><RotateCcw size={14} />恢复此版本</button>}
    {isStreaming && <small>任务结束后可恢复文件。</small>}
  </div>;
}
