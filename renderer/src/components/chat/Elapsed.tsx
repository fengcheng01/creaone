import { memo, useEffect, useState } from "react";

export const Elapsed = memo(function Elapsed({ start, end, live }: {
  start?: string | null; end?: string | null; live: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live || !start) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live, start]);
  const seconds = Math.floor(((live ? now : Date.parse(end ?? "")) - Date.parse(start ?? "")) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return <span className="activity-meta">{seconds >= 60 && Math.floor(seconds / 60) + " 分 "}{seconds % 60} 秒</span>;
});
