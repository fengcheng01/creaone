import type { ChatFeed } from "../stores/chatFeed";
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Search, X } from "lucide-react";
import type { ChatEntry } from "../types/contract";
import { findChatMessages } from "../utils/chatUi";

interface MessageFinderProps {
  feed: ChatFeed;
  entries: readonly ChatEntry[];
  loading: boolean;
  hasEarlier: boolean;
  onEarlier: () => void;
  onSelect: (id: string) => void;
  shortcutLabel?: string;
}

const timestamp = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});

export function MessageFinder({ feed, entries, loading, hasEarlier, onEarlier, onSelect, shortcutLabel }: MessageFinderProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(40);
  const dialog = useRef<HTMLDialogElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const live = useSyncExternalStore(feed.subscribe, () => open ? feed.current : null);
  const matches = useMemo(() => live ? findChatMessages(entries.map(entry =>
    entry.isStreaming ? live.find(item => item.id === entry.id) ?? entry : entry
  ), query, limit + 1) : [], [entries, query, limit, live]);
  useLayoutEffect(() => {
    if (!open) return;
    const node = dialog.current!;
    node.showModal();
    node.querySelector("input")?.focus();
    return () => node.close();
  }, [open]);
  const select = (id: string) => {
    dialog.current?.close();
    setOpen(false);
    onSelect(id);
  };
  return (
    <>
      <button type="button" className="message-find" aria-label="查找对话消息" aria-haspopup="dialog"
        title={`查找对话消息${shortcutLabel ? `（${shortcutLabel}）` : ""}`} onClick={() => setOpen(true)}>
        <Search size={14} />
      </button>
      {open && (
        <dialog className="confirm-dialog message-finder" ref={dialog} aria-label="查找对话消息"
          onCancel={() => setOpen(false)}
          onClick={event => { if (event.target === dialog.current) setOpen(false); }}>
          <div className="confirm-dialog-body">
            <div className="confirm-dialog-head">
              <strong>查找对话消息</strong>
              <button type="button" className="icon-btn" aria-label="关闭" onClick={() => setOpen(false)}><X size={16} /></button>
            </div>
            <input className="form-input" aria-label="搜索已加载消息" placeholder="搜索已加载的提问和回复" value={query}
              onChange={event => {
                setQuery(event.target.value);
                setLimit(40);
                results.current?.scrollTo(0, 0);
              }}
              onKeyDown={event => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && matches.length) {
                  event.preventDefault();
                  select(matches[0].id);
                }
              }} />
            <div className="message-results" ref={results}>
              {!matches.length && <p role="status">已加载的消息中没有匹配项</p>}
              {matches.slice(0, limit).map(match => (
                <button type="button" key={match.id} onClick={() => select(match.id)}>
                  <small>{match.role === "user" ? "我" : "助手"}
                    {match.createdAt && Number.isFinite(Date.parse(match.createdAt)) &&
                      <time dateTime={match.createdAt}>{timestamp.format(new Date(match.createdAt))}</time>}
                  </small>
                  <span>{match.hit < 0 ? match.excerpt : <>
                    {match.excerpt.slice(0, match.hit)}
                    <mark>{match.excerpt.slice(match.hit, match.hit + match.length)}</mark>
                    {match.excerpt.slice(match.hit + match.length)}
                  </>}</span>
                </button>
              ))}
              {matches.length > limit && <button type="button" onClick={() => setLimit(limit + 40)}>显示更多结果</button>}
            </div>
            {hasEarlier && <button type="button" className="btn btn-subtle" disabled={loading} onClick={onEarlier}>
              {loading ? "正在加载…" : "加载更早的消息并继续查找"}
            </button>}
          </div>
        </dialog>
      )}
    </>
  );
}
