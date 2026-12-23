import { Select } from "./ui/Select";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Copy, GitCompareArrows, History, MessagesSquare, RotateCcw } from "lucide-react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type { FileVersion, FileVersions, VersionDiff } from "../types/contract";
import { MovePanel, WorkbookChanges } from "./VersionTools";
import { fileSize } from "../utils/fileCatalog";

const labels = { write: "文件写入", export: "导出文件", restore: "恢复版本", copy: "另存副本", before: "修改前", git: "Git 检查点", mention: "回复提及" };
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });

type Props = { sessionId: string; path: string; onRestored(): void };

export function FileVersionPanel(props: Props) {
  const { sessionId, path } = props;
  const { setSourceTask, snapshots, isStreaming } = useWorkbench();
  const [list, setList] = useState<FileVersions>();
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<{ id: string; mode: Mode }>();
  const [baseId, setBaseId] = useState("");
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
  if (!list.items.length && !list.movedTo && !list.origins?.length) return <small>未找到此文件的历史记录。只有能还原完整内容的版本可以比较和恢复。</small>;
  const mentionOnlyMissing = Boolean(list.missing && !list.movedTo && list.items.length > 0 && list.items.every(item => item.source === "mention"));
  const choices = list.items.filter(item => item.version);
  const number = (item: FileVersion) => "V" + (choices.length - choices.indexOf(item));
  const base = choices.find(item => item.id === baseId);
  const toggle = (id: string, mode: Mode) => setSelected(old => old?.id === id && old.mode === mode ? undefined : { id, mode });
  return <div className="file-versions">
    <MovePanel sessionId={sessionId} path={path} list={list} refresh={() => { setSelected(undefined); setBaseId(""); setRetry(n => n + 1); }} />
    {list.missing && !list.movedTo && <p>{choices.length ? "可找回到原路径，也可另存副本。" : mentionOnlyMissing ? "仅在回复中提及，未保存可恢复的历史版本。" : "没有可找回的完整版本。"}</p>}
    {choices.length >= 2 && <label className="version-base">比较基准
      <Select aria-label="比较基准" value={base?.id ?? ""} onChange={event => { setBaseId(event.target.value); setSelected(undefined); }}>
        <Select.Option value="">{list.missing ? "选择一个历史版本" : "当前文件"}</Select.Option>
        {choices.map(item => <Select.Option key={item.id} value={item.id}>{number(item)} · {labels[item.source]} · {date.format(new Date(item.createdAt))}</Select.Option>)}
      </Select>
    </label>}
    {list.items.slice(0, limit).map(item => <article key={item.id}>
      {item.version && <div className="version-tag">{number(item)}{base === item && " · 基准"}</div>}
      <div className="version-heading">
        <History size={14} /><strong>{labels[item.source]}</strong>
        {item.reverted && <span>已撤销</span>}
        <time>{date.format(new Date(item.createdAt))}</time>
      </div>
      {item.origin && <small>来自 {item.origin}</small>}
      {item.task && <p>{item.task}</p>}
      <div className="version-actions">
        {item.turnId && <button type="button" onClick={() => setSourceTask({ sessionId, path, turnId: item.turnId!, callId: item.callId })}>
          <MessagesSquare size={14} />查看任务</button>}
        {item.version && item !== base && (!list.missing || base) &&
          <button type="button" aria-expanded={selected?.id === item.id && selected.mode === "compare"}
            onClick={() => toggle(item.id, "compare")}>
            <GitCompareArrows size={14} />{selected?.id === item.id && selected.mode === "compare" ? "收起比较" : base ? "与 " + number(base) + " 比较" : "与当前比较"}</button>}
        {item.version && list.missing && <button type="button" onClick={() => toggle(item.id, "recover")}><RotateCcw size={14} />找回</button>}
        {item.version && <button type="button" onClick={() => toggle(item.id, "copy")}><Copy size={14} />另存为</button>}
      </div>
      {selected?.id === item.id && item.version && <Comparison key={selected.mode + item.version} {...props} item={item}
        mode={selected.mode} base={selected.mode === "compare" ? base : undefined} name={list.path}
        from={base ? number(base) : "当前"} to={number(item)} close={() => setSelected(undefined)} />}
    </article>)}
    {list.items.length > limit && <button type="button" onClick={() => setLimit(n => n + 15)}>更多记录</button>}
    <small>{list.limited && "最多展示最近 200 条记录。"}只有能还原完整内容的版本可以比较和恢复。</small>
  </div>;
}

type Mode = "compare" | "recover" | "copy";

function Comparison({ sessionId, path, item, onRestored, mode, base, name, from, to, close }: Props & {
  item: FileVersion; mode: Mode; base?: FileVersion; name: string; from: string; to: string; close(): void;
}) {
  const [destination, setDestination] = useState(() => {
    const dot = name.lastIndexOf(".");
    const cut = dot > Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1 ? dot : name.length;
    return name.slice(0, cut) + "-副本" + name.slice(cut);
  });
  const { pushToast, refreshSnapshots, isStreaming, activeWorkspace, openDeliverable } = useWorkbench();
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
    if ((!confirm && mode === "compare") || !container) return;
    const resize = new ResizeObserver(reveal);
    resize.observe(container);
    return () => resize.disconnect();
  }, [result, confirm, error, mode]);
  const version = item.version!;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    setResult(undefined);
    setConfirm(false);
    void apiClient.versionDiff(sessionId, path, version, signal, mode === "compare" ? base?.version : version).then(value => {
      if (!signal.aborted) setResult(value);
    }).catch(err => { if (!signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [sessionId, path, version, retry, base?.version, mode]);

  const saveElsewhere = async () => {
    if (busy || !result || !window.creaoneHost?.saveVersionAs) return;
    setBusy(true);
    setError("");
    try {
      const saved = await window.creaoneHost.saveVersionAs(sessionId, path, version, result.versionHash);
      if (saved.saved) { pushToast("已保存历史副本"); close(); }
      else if (saved.message) setError(saved.message);
    } catch { setError("无法保存副本"); }
    finally { setBusy(false); }
  };

  const restore = async () => {
    if (busy || !result || base) return;
    setBusy(true);
    try {
      const { currentHash, versionHash } = result;
      if (mode !== "compare") {
        const saved = await apiClient.createVersion(sessionId, {
          path, version, versionHash, destination: mode === "copy" ? destination : undefined
        });
        if (mode === "copy") openDeliverable(sessionId, saved.path);
        else onRestored();
        pushToast(mode === "copy" ? "已另存副本" : "已找回文件");
      } else {
        await apiClient.restoreVersion(sessionId, { path, version, currentHash, versionHash });
        onRestored();
        pushToast("已恢复文件，恢复前的内容已保存为快照");
      }
      await refreshSnapshots();
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复失败");
    } finally { setBusy(false); }
  };

  if (result && mode !== "compare") return <form className="version-comparison version-save" onSubmit={event => {
    event.preventDefault();
    void restore();
  }}>
    <div ref={region}>
      <strong>{to} · {fileSize(result.versionBytes)}</strong>
      {mode === "copy" ? <>
        <p>{activeWorkspace?.rootPath ? "填写工作空间内的相对路径，保留扩展名。" : "副本将保存到当前会话的导出目录。"}</p>
        <input aria-label="副本文件名" required value={destination} onChange={event => { setDestination(event.target.value); setError(""); }} />
      </> : <p>将文件找回到原路径「{name}」。如果已有同名文件，操作会停止。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="version-actions">
        {mode === "copy" && window.creaoneHost?.saveVersionAs &&
          <button type="button" disabled={busy} onClick={() => void saveElsewhere()}>其他位置…</button>}
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" disabled={busy || isStreaming || (mode === "copy" && !destination.trim())}>
          {busy ? "正在保存…" : mode === "copy" ? "保存副本" : "确认找回"}
        </button>
      </div>
      {isStreaming && <small>任务结束后可以保存文件。</small>}
    </div>
  </form>;
  if (error) return <div ref={region} role="alert">{error}<button type="button" onClick={() => setRetry(n => n + 1)}>重新比较</button></div>;
  if (!result) return <small role="status">正在比较…</small>;
  if (result.missing) return <small>当前文件已移走，请重新打开版本页找回。</small>;
  if (result.currentHash === result.versionHash) return <small>{from} 与 {to} 内容相同</small>;
  return <div className="version-comparison" ref={region}>
    <div>{from} {fileSize(result.currentBytes)} → {to} {fileSize(result.versionBytes)}</div>
    {result.sheets ? <WorkbookChanges sessionId={sessionId} path={path} version={version} base={base?.version}
      initial={result} /> : result.excelNotice ? <p>{result.excelNotice}</p> : result.diff ? <pre>{result.diff.split("\n").map((line, i) =>
      <span key={i} data-sign={line[0]}>{line + "\n"}</span>)}</pre>
      : <p>文件内容不同。二进制、较大或复杂的文件不显示逐行差异。</p>}
    {result.truncated && <p>仅显示部分差异。</p>}
    {base ? <p>仅比较两个历史版本，磁盘文件保持不变。</p> : confirm ? <div className="version-confirm">
      <p>将用 {date.format(new Date(item.createdAt))} 的「{labels[item.source]}」覆盖 {path}，并保存当前文件副本。</p>
      <div className="version-actions">
        <button type="button" autoFocus disabled={busy} onClick={() => setConfirm(false)}>取消</button>
        <button type="button" disabled={busy || isStreaming} onClick={() => void restore()}>{busy ? "正在恢复…" : "确认恢复"}</button>
      </div>
    </div> : <button type="button" disabled={isStreaming} onClick={() => setConfirm(true)}><RotateCcw size={14} />恢复此版本</button>}
    {isStreaming && <small>任务结束后可恢复文件。</small>}
  </div>;
}
