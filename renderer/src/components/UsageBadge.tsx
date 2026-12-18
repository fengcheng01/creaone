import { useContext, useEffect, useRef, useState } from "react";
import { Gauge, X } from "lucide-react";
import type { UsageSource } from "../../../src/shared/contract.ts";
import { UsageContext } from "../stores/usage";
import "../styles/usage.css";

const labels: Record<UsageSource, string> = {
  main: "主对话", subagent: "只读子代理", worker: "协同与编排", compaction: "自动压缩", external: "外部引擎"
};

function duration(ms: number) {
  const sec = Math.floor(ms / 1000);
  if (ms < 1000) return "<1 秒";
  return sec < 60 ? sec + " 秒" : Math.floor(sec / 60) + " 分 " + sec % 60 + " 秒";
}

export function UsageBadge({ turnId, stopping: stopRequested = false }: { turnId: string; stopping?: boolean }) {
  const row = useContext(UsageContext).get(turnId);
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);
  const [now, setNow] = useState(Date.now);
  const [stopElapsed, setStopElapsed] = useState<number | null>(null);
  const stopping = Boolean(row?.stopping || stopRequested);
  const live = row?.running && !row.waiting && !stopping;
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  useEffect(() => {
    if (!row) return;
    if (!stopping) {
      setStopElapsed(null);
    } else if (row.stopping) {
      setStopElapsed(row.elapsedMs);
    } else {
      setStopElapsed(current => current ?? row.elapsedMs + Math.max(0, Date.now() - row.receivedAt));
    }
  }, [row, row?.elapsedMs, row?.receivedAt, row?.stopping, stopping]);
  if (!row) return null;
  const total = row.inputTokens + row.outputTokens;
  const elapsed = row.stopping
    ? row.elapsedMs
    : stopping || stopElapsed !== null
      ? stopElapsed ?? row.elapsedMs
      : row.elapsedMs + (live ? Math.max(0, now - row.receivedAt) : 0);
  const tokens = stopping ? "正在停止" : total ? total.toLocaleString() + " tok" : row.running ? "统计中" : row.partialCalls ? "用量未上报" : "0 tok";
  return (
    <>
      <button type="button" className="usage-badge" title="查看本任务的用量"
        aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Gauge size={13} /> {tokens} · {duration(elapsed)}
      </button>
      {open && <dialog onClose={() => setOpen(false)} className="usage-dialog" ref={dialog} aria-label="任务用量"
        onClick={e => { if (e.target === dialog.current) dialog.current.close(); }}>
        <div>
          <header>
            <h2>任务用量</h2>
            <button className="icon-btn" type="button" aria-label="关闭用量" onClick={() => dialog.current?.close()}><X size={16} /></button>
          </header>
          <div className="usage-metrics">
            <div>已记录 Token<strong>{total.toLocaleString()}</strong></div>
            <div>{stopping ? "已冻结执行耗时" : "执行耗时"}<strong>{duration(elapsed)}</strong></div>
          </div>
          <table>
            <thead><tr><th>来源</th><th>调用</th><th>输入</th><th>输出</th></tr></thead>
            <tbody>{(Object.keys(labels) as UsageSource[]).map(key => {
              const part = row.sources[key];
              if (!part) return null;
              return <tr key={key}>
                <td>{labels[key]}</td><td>{part.calls}</td>
                <td>{part.partialCalls === part.calls && !part.inputTokens ? "—" : part.inputTokens.toLocaleString()}</td>
                <td>{part.partialCalls === part.calls && !part.outputTokens ? "—" : part.outputTokens.toLocaleString()}</td>
              </tr>;
            })}</tbody>
          </table>
          {row.partialCalls > 0 && <p className="usage-note">{row.partialCalls} 次调用正在执行或缺少完整用量，合计仅含已报告的 Token。</p>}
          <p>同一任务的返工计入总量，并行耗时只计一次。</p>
        </div>
      </dialog>}
    </>
  );
}
