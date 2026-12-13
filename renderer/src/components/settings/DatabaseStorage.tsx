import { useEffect, useState } from "react";
import { apiClient } from "../../api/client";
import type { DatabaseStats } from "../../../../src/shared/contract";

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  return bytes < 1048576 ? (bytes / 1024).toFixed(1) + " KiB" : (bytes / 1048576).toFixed(1) + " MiB";
}

export function DatabaseStorage() {
  const [stats, setStats] = useState<DatabaseStats>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let active = true;
    apiClient.databaseStats().then(
      value => { if (active) setStats(value); },
      () => { if (active) setMessage("暂时无法读取数据库用量"); }
    );
    return () => { active = false; };
  }, []);

  const compact = async () => {
    setBusy(true);
    setMessage("正在整理，请稍候。");
    try {
      const { before, after } = await apiClient.compactDatabase();
      setStats(after);
      const saved = before.diskBytes - after.diskBytes;
      setMessage(saved > 0 ? "整理完成，释放 " + size(saved) : "整理完成，暂无可释放空间");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "数据库整理失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ext-card" data-testid="database-storage">
      <div className="ext-top">
        <strong>本地数据库{stats && " · " + size(stats.databaseBytes)}</strong>
        <button type="button" className="btn btn-subtle" disabled={!stats || busy} onClick={() => void compact()}>
          {busy ? "整理中…" : "整理空间"}
        </button>
      </div>
      {stats && <div style={{ color: "var(--text-secondary)", fontSize: 12 }}>
        预览缓存 {size(stats.cacheBytes)}　空闲页 {size(stats.freeBytes)}　写入日志 {size(stats.walBytes)}
      </div>}
      <div style={{ color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 }}>
        空闲时可清除预览缓存并压缩数据库。保留会话、附件和回滚记录。整理期间暂停写入。
      </div>
      {message && <div role="status" style={{ fontSize: 12 }}>{message}</div>}
    </div>
  );
}
