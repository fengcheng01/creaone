import { memo, useLayoutEffect, useRef, useState } from "react";
import { reasoningWindow } from "../../utils/reasoningWindow";

interface Props {
  text: string;
}

const ReasoningChunkView = memo(function ReasoningChunkView({ text }: { text: string }) {
  return <span className="reasoning-chunk">{text}</span>;
});

export const ReasoningText = memo(function ReasoningText({ text }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const pendingEarlier = useRef<{ height: number; top: number } | null>(null);
  const [expandedStart, setExpandedStart] = useState<number | null>(null);
  const window = reasoningWindow(text, expandedStart);
  const hidden = window.hiddenBefore > 0;

  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    if (pendingEarlier.current) {
      node.scrollTop = pendingEarlier.current.top + node.scrollHeight - pendingEarlier.current.height;
      pendingEarlier.current = null;
      return;
    }
    if (!window.manual && atBottom.current) node.scrollTop = node.scrollHeight;
  }, [window.manual, window.start, window.end, text]);

  const loadEarlier = () => {
    const node = panel.current;
    if (!node || window.previousStart === null) return;
    pendingEarlier.current = { height: node.scrollHeight, top: node.scrollTop };
    setExpandedStart(window.previousStart);
  };

  const backToLatest = () => {
    atBottom.current = true;
    setExpandedStart(null);
  };

  return (
    <div ref={panel} className={`reasoning-text${hidden ? " is-windowed" : ""}`}
      onScroll={event => {
        const node = event.currentTarget;
        const bottom = node.scrollHeight - node.scrollTop - node.clientHeight <= 12;
        if (!bottom && atBottom.current && expandedStart === null) {
          setExpandedStart(window.start);
        }
        if (bottom && expandedStart !== null && !window.manual) {
          setExpandedStart(null);
        }
        atBottom.current = bottom;
      }}>
      <div className="reasoning-heading">
        <strong>思考摘要</strong>
        {hidden && <span className="reasoning-window-meta">
          显示最近 {window.end - window.start} 字 · 共 {window.totalChars} 字
        </span>}
        {hidden && window.previousStart !== null && <button type="button" className="trace-args-toggle" onClick={loadEarlier}>
          显示更早的 {window.start - window.previousStart} 字
        </button>}
        {window.manual && <button type="button" className="trace-args-toggle" onClick={backToLatest}>
          回到最新
        </button>}
      </div>
      <div className="reasoning-content">
        {window.chunks.map(chunk => <ReasoningChunkView key={chunk.key} text={chunk.text} />)}
      </div>
    </div>
  );
});
