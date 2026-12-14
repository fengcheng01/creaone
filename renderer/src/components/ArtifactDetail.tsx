import { useEffect, useMemo, useState } from "react";
import type { ArtifactPreview } from "../../../src/shared/contract";
import { apiClient } from "../api/client";
import { formatToolText, toolPageOffsets } from "../../../common/tool-text";
import { copyTextToClipboard } from "../utils/chatUi";
import type { UnifiedDiffFileItem } from "../utils/diffTimeline";

function scrollToEnd(node: HTMLDivElement | null) {
  if (node) node.scrollTop = node.scrollHeight;
}

function PageNumber({ page, last, go }: { page: number; last: number; go(page: number): void }) {
  const [editing, setEditing] = useState(false);
  if (!editing) return <button className="page-number" type="button" title="点击跳转到指定页" onClick={() => setEditing(true)}>
    {page + 1} / {last + 1}
  </button>;
  return <input aria-label="跳转到页码" className="page-number-input" autoFocus inputMode="numeric" defaultValue={page + 1}
    onFocus={event => event.target.select()} onBlur={() => setEditing(false)} maxLength={9}
    onChange={event => event.target.setCustomValidity("")}
    onKeyDown={event => {
      if (event.key === "Escape") setEditing(false);
      if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
      event.preventDefault();
      const input = event.currentTarget;
      const n = Number(input.value);
      if (!/^\d+$/u.test(input.value) || n < 1 || n > last + 1) {
        input.setCustomValidity(`请输入 1 至 ${last + 1} 的页码`);
        input.reportValidity();
        return;
      }
      setEditing(false);
      go(n - 1);
    }} />;
}

export function useArtifactPage<T extends { pages: number }>(
  sessionId: string | undefined, kind: "args" | "output" | "table" | "diff", id: string | undefined,
  localPages: number, params = ""
) {
  const resetKey = JSON.stringify([sessionId, kind, id, params]);
  const [position, setPosition] = useState<{ resetKey: string; page: number | "last" }>({ resetKey, page: 0 });
  const target = position.resetKey === resetKey ? position.page : 0;
  const go = (next: number | "last") => setPosition({ resetKey, page: next });
  if (position.resetKey !== resetKey) go(0);
  const query = "?page=" + target + (params ? "&" + params : "");
  const [attempt, setAttempt] = useState(0);
  const key = sessionId && id ? JSON.stringify([sessionId, kind, id, query, attempt]) : null;
  const [result, setResult] = useState<{ key: string; id: string; value?: T; preview?: ArtifactPreview; error?: string } | null>(null);
  useEffect(() => {
    if (!key || !sessionId || !id) {
      setResult(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const showPage = (preview: ArtifactPreview) => {
      if (!signal.aborted) setResult({ key, id, preview });
    };
    const load = () => apiClient.artifactDetail<T>(sessionId, kind, id, signal, query, kind !== "table" || target === 0 ? showPage : undefined).then(
      value => { if (!signal.aborted) setResult({ key, id, value }); },
      error => { if (!signal.aborted) setResult({ key, id, error: error instanceof Error ? error.message : "加载失败" }); }
    );
    // 连续输入时合并全表搜索，直接翻页不延迟。
    const search = kind === "table" && new URLSearchParams(query).get("q");
    const timer = search && query.startsWith("?page=0&") ? window.setTimeout(load, 160) : undefined;
    if (timer === undefined) void load();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [key, sessionId, kind, id, query, target]);
  const current = result?.key === key ? result : null;
  const status = key && (!current || current.error) ? (
    <div className="detail-status" role="status">
      {current?.error || "正在加载详情…"}
      {current?.error && <button type="button" className="btn btn-subtle" onClick={() => setAttempt(n => n + 1)}>重试</button>}
    </div>
  ) : null;
  const last = Math.max(0, (id ? current?.value?.pages ?? 1 : localPages) - 1);
  const page = target === "last" ? last : target;
  const jumpLast = () => go(id && kind !== "table" ? "last" : last);
  const controls = current?.preview ? (
    <nav className="artifact-pages" aria-label="预览分页">
      <span role="status">{target === "last" ? "末尾片段 · 正在定位末页…" : "正在计算页数…"}</span>
      {kind !== "table" && target !== "last" && (
        <button type="button" aria-label="末页" title="直接查看末尾" onClick={jumpLast}>»</button>
      )}
    </nav>
  ) : last > 0 && (
    <nav className="artifact-pages" aria-label="预览分页">
      <button type="button" disabled={!page} onClick={() => go(0)} aria-label="首页">«</button>
      <button type="button" disabled={!page} onClick={() => go(page - 1)} aria-label="上一页">‹</button>
      <span aria-live="polite"><PageNumber key={resetKey} page={page} last={last} go={go} /></span>
      <button type="button" disabled={page === last} onClick={() => go(page + 1)} aria-label="下一页">›</button>
      <button type="button" disabled={page === last} onClick={jumpLast} aria-label="末页">»</button>
    </nav>
  );
  return { page, controls, status, endRef: target === "last" ? scrollToEnd : undefined, preview: current?.preview, value: current?.value, previous: result?.id === id ? result?.value : undefined };
}

export function ToolDetail({ sessionId, field, eventId, inline }: {
  sessionId?: string; field: "args" | "output"; eventId?: string; inline: unknown;
}) {
  const text = useMemo(() => eventId ? "" : formatToolText(inline), [eventId, inline]);
  const offsets = useMemo(() => toolPageOffsets(text), [text]);
  const { value, preview, status, page, controls, endRef } = useArtifactPage<{ pages: number; text: string }>(
    sessionId, field, eventId, offsets.length
  );
  const [copyLabel, setCopyLabel] = useState("复制全部");
  const [copyRequest, setCopyRequest] = useState<AbortController | null>(null);
  useEffect(() => () => copyRequest?.abort(), [copyRequest]);
  const copyAll = async () => {
    const controller = new AbortController();
    setCopyRequest(controller);
    try {
      // 仅在主动复制时取回完整正文，分页查看不保留其他页。
      const content = eventId && sessionId
        ? formatToolText(await apiClient.artifactDetail(sessionId, field, eventId, controller.signal)) : text;
      if (!controller.signal.aborted) setCopyLabel(await copyTextToClipboard(content) ? "已复制" : "复制失败");
    } catch {
      setCopyLabel("复制失败");
    } finally {
      setCopyRequest(null);
    }
  };
  return status ?? (
    <div className="tool-detail">
      <div className="tool-detail-actions">
        {controls}
        <button type="button" className="trace-args-toggle"
          disabled={!!copyRequest} onClick={() => void copyAll()}>
          {copyRequest ? "复制中…" : copyLabel}
        </button>
      </div>
      <div ref={endRef} key={page} className="trace-args">{(value?.text ?? preview?.text ?? text.slice(offsets[page], offsets[page + 1])) || "（空）"}</div>
    </div>
  );
}

export function DiffDetail({ sessionId, item }: { sessionId?: string; item: UnifiedDiffFileItem }) {
  const id = item.snapshotId ?? item.checkpointId ?? item.taskId;
  const query = new URLSearchParams({ source: item.source, path: item.filePath }).toString();
  const inline = useMemo(() => item.diffText ? item.diffText.split(/\r?\n/) : [], [item.diffText]);
  const { value, preview, status, page, controls, endRef } = useArtifactPage<{ pages: number; text: string }>(
    sessionId, "diff", item.diffText ? undefined : id, Math.ceil(inline.length / 160), query
  );
  const text = value?.text ?? preview?.text;
  const lines = text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : inline.slice(page * 160, (page + 1) * 160);
  return status ?? (
    <div className="diff-inline-panel">
      {controls}
      <div ref={endRef} key={page} className="diff-code diff-code-inline">
        {!lines.length && <div className="detail-status">无文本 Diff 差异内容</div>}
        {lines.map((line, index) => {
          const kind = /^(?:@@|--- |\+\+\+ |Index:|===)/.test(line) ? "diff-hunk"
            : line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-del" : "";
          return <div key={index} className={`diff-line ${kind}`}><span>{line || " "}</span></div>;
        })}
      </div>
    </div>
  );
}
