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

export function UsageBadge({ turnId }: { turnId: string }) {
  const row = useContext(UsageContext).get(turnId);
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);
  const [now, setNow] = useState(Date.now);
  const live = row?.running && !row.waiting;
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  if (!row) return null;
  const total = row.inputTokens + row.outputTokens;
  const elapsed = row.elapsedMs + (live ? Math.max(0, now - row.receivedAt) : 0);
  const tokens = total ? total.toLocaleString() + " tok" : row.running ? "统计中" : row.partialCalls ? "用量未上报" : "0 tok";
  const over = (row.tokenLimit > 0 && total >= row.tokenLimit) || (row.timeLimitMs > 0 && elapsed >= row.timeLimitMs);
  return (
    <>
      <button type="button" className={over ? "usage-badge over" : "usage-badge"} title="查看本任务的用量与预算"
        aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Gauge size={13} /> {row.waiting ? "等待追加" : tokens} · {duration(elapsed)}
      </button>
      {open && <dialog onClose={() => setOpen(false)} className="usage-dialog" ref={dialog} aria-label="任务用量与预算"
        onClick={e => { if (e.target === dialog.current) dialog.current.close(); }}>
        <div>
          <header>
            <h2>任务用量与预算</h2>
            <button className="icon-btn" type="button" aria-label="关闭用量" onClick={() => dialog.current?.close()}><X size={16} /></button>
          </header>
          <div className="usage-metrics">
            <div>已记录 Token<strong>{total.toLocaleString()}</strong>
              {row.tokenLimit ? "额度 " + row.tokenLimit.toLocaleString() : "未设上限"}</div>
            <div>执行耗时<strong>{duration(elapsed)}</strong>
              {row.timeLimitMs ? "额度 " + duration(row.timeLimitMs) : "未设上限"}</div>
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
          <p>同一任务的返工计入总量，并行耗时只计一次。达到额度后，在下一次调用前确认是否追加。</p>
        </div>
      </dialog>}
    </>
  );
}
