import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import "../styles/history.css";
import { HistoryState } from "./chat/HistoryState";

// 只回收远离视口的整页。以实际高度占位，避免 Markdown、代码块和工具详情高度不同造成滚动跳动。
export function HistoryBlock({ pinned, children }: { pinned: boolean; children: () => ReactNode }) {
  const [state] = useState(() => new Map<string, unknown>());
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (pinned) {
      setHeight(null);
      return;
    }
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting || node.contains(document.activeElement)) {
        setHeight(null);
      } else if (entry.boundingClientRect.height > 0) {
        setHeight(entry.boundingClientRect.height);
      }
    }, { root: node.parentElement, rootMargin: "1200px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [pinned]);
  const hidden = !pinned && height !== null;
  return (
    <div ref={ref} className="history-block" style={hidden ? { height } : undefined}>
      <HistoryState.Provider value={state}>{!hidden && children()}</HistoryState.Provider>
    </div>
  );
}
