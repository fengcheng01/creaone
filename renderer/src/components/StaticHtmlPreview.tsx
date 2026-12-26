import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Copy, Maximize2, X } from "lucide-react";
import type { DeliverableInfo } from "../types/contract";
import { useWorkbench } from "../stores/workbench";
import { copyTextToClipboard } from "../utils/chatUi";
import { readDocument } from "../utils/staticHtml";

// 仅保留当前窗口最近的滚动位置，不缓存正文或写入本地存储。
const positions = new Map<string, number>();

export function StaticHtmlPreview({ info, located, children }: {
  info: DeliverableInfo; located: boolean; children: React.ReactNode;
}) {
  const { activeSession, pushToast } = useWorkbench();
  const { text = "", truncated, name } = info;
  const [source, setSource] = useState(located);
  const [expanded, setExpanded] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const parsed = useMemo(() => truncated ? null : readDocument(text), [text, truncated]);
  const available = parsed?.readable && !parsed.limited;
  const raw = source || !available;
  useEffect(() => {
    if (located) setSource(true);
  }, [located]);
  const positionKey = JSON.stringify([activeSession?.id, info.path, info.revision, raw]);
  useLayoutEffect(() => {
    const container = toolbar.current?.closest<HTMLElement>(".right-content");
    if (!container || (located && raw) || !info.revision) return;
    container.scrollTop = positions.get(positionKey) ?? 0;
    return () => {
      positions.delete(positionKey);
      positions.set(positionKey, container.scrollTop);
      if (positions.size > 40) positions.delete(positions.keys().next().value!);
    };
  }, [positionKey, located, raw, info.revision]);

  const copy = async () => {
    const ok = await copyTextToClipboard(text);
    pushToast(ok ? "已复制 HTML 源码" : "复制失败，请在源码中选取文本", ok ? "info" : "error");
  };
  return <>
    <div className="file-toolbar html-toolbar" ref={toolbar}>
      <div className="workbench-switch" role="group" aria-label="HTML 查看方式">
        <button type="button" disabled={!available} aria-pressed={!raw} onClick={() => setSource(false)}>静态预览</button>
        <button type="button" aria-pressed={raw} onClick={() => setSource(true)}>源码</button>
      </div>
      <div>
        {!truncated && <button type="button" aria-label="复制 HTML 源码" title="复制 HTML 源码" onClick={() => void copy()}><Copy size={15} /></button>}
        <button type="button" aria-label="放大预览" title="放大预览" onClick={() => { if (!dialog.current?.open) { setExpanded(true); dialog.current?.showModal(); } }}><Maximize2 size={15} /></button>
      </div>
    </div>
    {!available && <small>{truncated ? "文件已截断，仅显示前 64 KiB 源码" : parsed?.limited
      ? "页面结构过于复杂，已切换到源码" : "没有可静态展示的正文，已切换到源码"}</small>}
    {!raw && <small>只读预览 · 忽略脚本、外部资源和页面样式</small>}
    {raw ? children : <div className="html-reader">{parsed?.content}</div>}
    <dialog className="html-expanded" ref={dialog} aria-label={name} onClose={() => setExpanded(false)}>
      <header><strong>{name} · {raw ? "源码" : "静态预览"}</strong>
        <button type="button" aria-label="关闭放大预览" onClick={() => dialog.current?.close()}><X size={18} /></button>
      </header>
      {expanded && (raw ? <pre>{text}</pre> : <div className="html-reader">{parsed?.content}</div>)}
    </dialog>
  </>;
}
