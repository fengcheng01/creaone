import { useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, ListOrdered, Pause, Pencil, Play, X } from "lucide-react";
import type { Input, MessageQueue } from "../../../src/shared/contract.ts";
import "../styles/queue.css";

type Props = {
  queue: MessageQueue;
  turnId: string | null;
  pending: boolean;
  edit: (sid: string, change: Input<"queueEdit">) => Promise<boolean>;
};

export function MessageQueueBar({ queue, pending, turnId, edit }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState<{ id: string; content: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const { sessionId, items, paused, revision } = queue;
  const draft = editing && items.some(item => item.id === editing.id) ? editing : null;
  const change = async (input: Input<"queueEdit">) => {
    setBusy(true);
    try {
      return await edit(sessionId, input);
    } finally {
      setBusy(false);
    }
  };
  const instruction = items.find(item => item.targetTurnId);
  const summary = instruction
    ? (paused ? "本轮引导未送达，请转为排队或撤回" : "将在本轮下个安全步骤注入")
    : paused && paused !== "已手动暂停" ? paused : items[0].input.content || "附件";
  return (
    <section className="message-queue" aria-label="指令队列">
      <div className="queue-head">
        <button type="button" className="queue-toggle" aria-expanded={expanded}
          disabled={!!draft} onClick={() => setExpanded(!expanded)}>
          <ListOrdered size={15} />
          <strong>{items.length} 条{paused ? " · 已暂停" : instruction ? " · 待引导" : "待发送"}</strong>
          <span title={summary}>{summary}</span>
          {expanded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
        <button type="button" className="queue-switch" disabled={busy || !!draft || (!!paused && (pending || !!instruction))}
          title={pending ? "请先处理审批" : paused ? "按当前会话权限继续队列" : "暂停队列，当前轮继续运行"}
          onClick={() => void change({ op: paused ? "resume" : "pause", revision })}>
          {paused ? <><Play size={13} />继续队列</> : <><Pause size={13} />暂停队列</>}
        </button>
      </div>
      {expanded && <ol>
        {items.map(({ id, input, targetTurnId }, index) => {
          const count = input.attachments?.length || input.attachedFiles?.length || 0;
          return (
            <li key={id}>
              <span>{index + 1}</span>
              {draft?.id === id ? (
                <div className="queue-form">
                  <textarea autoFocus rows={2} aria-label="编辑待发指令" value={draft.content}
                    disabled={busy} onChange={e => setEditing({ id, content: e.target.value })}
                    onKeyDown={e => { if (e.key === "Escape" && !e.nativeEvent.isComposing) setEditing(null); }} />
                  <div>
                    <button type="button" disabled={busy} onClick={() => setEditing(null)}>取消</button>
                    <button type="button" disabled={busy || !draft.content.trim()} onClick={async () => {
                      if (await change({ op: "edit", revision, id, content: draft.content })) setEditing(null);
                    }}>保存</button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="queue-content">
                    <p title={input.content}>{input.content || "附件"}</p>
                    <small>{[targetTurnId && (paused ? "未送达" : "待引导本轮"), input.modelId, count ? count + " 个附件" : ""].filter(Boolean).join(" · ")}</small>
                  </div>
                  {targetTurnId ? (
                    <button type="button" className="queue-switch" disabled={busy || !!draft}
                      onClick={() => void change({ op: "requeue", id, revision })}>转为排队</button>
                  ) : turnId && !instruction && !paused && !pending && !count && !input.skillIds?.length &&
                    (!input.harnessId || input.harnessId === "creaone-native") && (
                    <button type="button" className="queue-switch" disabled={busy || !!draft}
                      title="在下次工具返回后补充给当前模型。若本轮结束，将暂停队列等待确认"
                      onClick={() => void change({ op: "supplement", id, revision, turnId })}>用于本轮</button>
                  )}
                  <button type="button" title="上移" aria-label="上移" disabled={busy || !!draft || !index}
                    onClick={() => void change({ op: "move", id, revision, direction: "up" })}><ArrowUp size={14} /></button>
                  <button type="button" title="下移" aria-label="下移" disabled={busy || !!draft || index === items.length - 1}
                    onClick={() => void change({ op: "move", id, revision, direction: "down" })}><ArrowDown size={14} /></button>
                  <button type="button" title="编辑并暂停队列" aria-label="编辑" disabled={busy || !!draft}
                    onClick={async () => {
                      if (paused || await change({ op: "pause", revision })) setEditing({ id, content: input.content });
                    }}><Pencil size={14} /></button>
                  <button type="button" title="撤回" aria-label="撤回" disabled={busy || !!draft}
                    onClick={() => void change({ op: "remove", revision, id })}><X size={15} /></button>
                </>
              )}
            </li>
          );
        })}
      </ol>}
    </section>
  );
}
