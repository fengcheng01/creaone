import { useEffect, useMemo, useState } from "react";
import { apiClient } from "../api/client";
import { formatToolText, toolPageOffsets } from "../utils/toolText";
import { copyTextToClipboard } from "../utils/chatUi";
import type { UnifiedDiffFileItem } from "../utils/diffTimeline";

export function useArtifactDetail<T>(
  sessionId: string | undefined, kind: "args" | "output" | "table" | "diff", id?: string, query = ""
) {
  const [attempt, setAttempt] = useState(0);
  const key = sessionId && id ? JSON.stringify([sessionId, kind, id, query, attempt]) : null;
  const [result, setResult] = useState<{ key: string; value?: T; error?: string } | null>(null);
  useEffect(() => {
    if (!key || !sessionId || !id) {
      setResult(null);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    apiClient.artifactDetail<T>(sessionId, kind, id, signal, query).then(
      value => { if (!signal.aborted) setResult({ key, value }); },
      error => { if (!signal.aborted) setResult({ key, error: error instanceof Error ? error.message : "加载失败" }); }
    );
    return () => controller.abort();
  }, [key, sessionId, kind, id, query]);
  const current = result?.key === key ? result : null;
  const status = key && (!current || current.error) ? (
    <div className="detail-status" role="status">
      {current?.error || "正在加载详情…"}
      {current?.error && <button type="button" className="btn btn-subtle" onClick={() => setAttempt(n => n + 1)}>重试</button>}
    </div>
  ) : null;
  return { value: current?.value, status };
}

export function usePages(count: number, size: number, resetKey = "") {
  const [position, setPosition] = useState({ resetKey, page: 0 });
  const last = Math.max(0, Math.ceil(count / size) - 1);
  const page = position.resetKey === resetKey ? Math.min(position.page, last) : 0;
  const go = (next: number) => setPosition({ resetKey, page: next });
  if (position.resetKey !== resetKey) go(0);
  const start = page * size;
  const end = Math.min(count, start + size);
  const controls = last > 0 && (
    <nav className="artifact-pages" aria-label="预览分页">
      <button type="button" disabled={!page} onClick={() => go(0)} aria-label="首页">«</button>
      <button type="button" disabled={!page} onClick={() => go(page - 1)} aria-label="上一页">‹</button>
      <span aria-live="polite">{page + 1} / {last + 1}</span>
      <button type="button" disabled={page === last} onClick={() => go(page + 1)} aria-label="下一页">›</button>
      <button type="button" disabled={page === last} onClick={() => go(last)} aria-label="末页">»</button>
    </nav>
  );
  return { start, end, controls };
}

export function ToolDetail({ sessionId, field, eventId, inline }: {
  sessionId?: string; field: "args" | "output"; eventId?: string; inline: unknown;
}) {
  const { value, status } = useArtifactDetail<unknown>(sessionId, field, eventId);
  const data = eventId ? value : inline;
  const text = useMemo(() => formatToolText(data), [data]);
  const offsets = useMemo(() => toolPageOffsets(text), [text]);
  const { start, controls } = usePages(offsets.length, 1);
  const [copyLabel, setCopyLabel] = useState("复制全部");
  return status ?? (
    <div className="tool-detail">
      <div className="tool-detail-actions">
        {controls}
        <button type="button" className="trace-args-toggle"
          onClick={async () => setCopyLabel(await copyTextToClipboard(text) ? "已复制" : "复制失败")}>
          {copyLabel}
        </button>
      </div>
      <div key={start} className="trace-args">{text.slice(offsets[start], offsets[start + 1]) || "（空）"}</div>
    </div>
  );
}

export function DiffDetail({ sessionId, item }: { sessionId?: string; item: UnifiedDiffFileItem }) {
  const id = item.snapshotId ?? item.checkpointId ?? item.taskId;
  const query = "?" + new URLSearchParams({ source: item.source, path: item.filePath });
  const { value, status } = useArtifactDetail<string>(sessionId, "diff", item.diffText ? undefined : id, query);
  const text = item.diffText || value;
  const lines = useMemo(() => text ? text.split(/\r?\n/) : [], [text]);
  const { start, end, controls } = usePages(lines.length, 160);
  return status ?? (
    <div className="diff-inline-panel">
      {controls}
      <div key={start} className="diff-code diff-code-inline">
        {!lines.length && <div className="detail-status">无文本 Diff 差异内容</div>}
        {lines.slice(start, end).map((line, index) => {
          const kind = /^(?:@@|--- |\+\+\+ |Index:|===)/.test(line) ? "diff-hunk"
            : line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-del" : "";
          return <div key={index} className={`diff-line ${kind}`}><span>{line || " "}</span></div>;
        })}
      </div>
    </div>
  );
}
