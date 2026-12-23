import { memo, useLayoutEffect, useRef, useState } from "react";
import {
  REASONING_CHUNK_CHARS, REASONING_TAIL_CHARS, reasoningWindow,
} from "../../utils/reasoningWindow";

interface Props {
  text: string;
}

const ReasoningChunkView = memo(function ReasoningChunkView({ text }: { text: string }) {
  return <span className="reasoning-chunk">{text}</span>;
});

function scrollContainer(node: HTMLDivElement) {
  return node.closest<HTMLElement>(".trace-body") ?? node;
}

export const ReasoningText = memo(function ReasoningText({ text }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const followLatest = useRef(false);
  const pendingEarlier = useRef<{ height: number; top: number } | null>(null);
  const scrollSnapshot = useRef<{ top: number; bottom: boolean } | null>(null);
  const [pinnedWindow, setPinnedWindow] = useState<{ start: number; end: number } | null>(null);
  const window = reasoningWindow(
    text,
    pinnedWindow?.start ?? null,
    REASONING_TAIL_CHARS,
    REASONING_CHUNK_CHARS,
    pinnedWindow?.end ?? null,
  );
  const hidden = window.hiddenBefore > 0;
  const unread = window.unreadChars;

  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    const scroller = scrollContainer(node);
    const bottom = () =>
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 12;
    const remember = () => {
      const position = bottom();
      scrollSnapshot.current = { top: scroller.scrollTop, bottom: position };
      atBottom.current = position;
    };
    if (pendingEarlier.current) {
      scroller.scrollTop = pendingEarlier.current.top + scroller.scrollHeight - pendingEarlier.current.height;
      pendingEarlier.current = null;
      remember();
      return;
    }
    const previous = scrollSnapshot.current;
    const movedUp = previous !== null && scroller.scrollTop < previous.top - 1;
    const wasAtBottom = previous?.bottom ?? bottom();
    if (pinnedWindow === null && (followLatest.current || (!movedUp && wasAtBottom))) {
      scroller.scrollTop = scroller.scrollHeight;
    }
    followLatest.current = false;
    remember();
  }, [pinnedWindow, window.start, window.end, text]);

  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    const scroller = scrollContainer(node);
    const handleScroll = () => {
      const bottom =
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 12;
      if (!bottom && atBottom.current && pinnedWindow === null) {
        setPinnedWindow({ start: window.start, end: window.end });
      }
      scrollSnapshot.current = { top: scroller.scrollTop, bottom };
      atBottom.current = bottom;
    };
    scroller.addEventListener("scroll", handleScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", handleScroll);
  }, [pinnedWindow, window.start, window.end]);

  const loadEarlier = () => {
    const node = panel.current;
    if (!node || window.previousStart === null) return;
    const scroller = scrollContainer(node);
    pendingEarlier.current = { height: scroller.scrollHeight, top: scroller.scrollTop };
    setPinnedWindow({ start: window.previousStart, end: window.end });
  };

  const backToLatest = () => {
    atBottom.current = true;
    followLatest.current = true;
    setPinnedWindow(null);
  };

  return (
    <div ref={panel} className={`reasoning-text${hidden || unread > 0 ? " is-windowed" : ""}`}>
      <div className="reasoning-heading">
        <strong>思考摘要</strong>
        {(hidden || unread > 0) && <span className="reasoning-window-meta">
          显示第 {window.start + 1}–{window.end} 字 · 共 {window.totalChars} 字
        </span>}
        {unread > 0 && <span className="reasoning-window-meta reasoning-unread" role="status">
          有 {unread} 字新思考未显示
        </span>}
        {hidden && window.previousStart !== null && <button type="button" className="trace-args-toggle" onClick={loadEarlier}>
          显示更早的 {window.start - window.previousStart} 字
        </button>}
        {pinnedWindow !== null && <button type="button" className="trace-args-toggle" onClick={backToLatest}>
          回到最新
        </button>}
      </div>
      <div className="reasoning-content">
        {window.chunks.map(chunk => <ReasoningChunkView key={chunk.key} text={chunk.text} />)}
      </div>
    </div>
  );
});
