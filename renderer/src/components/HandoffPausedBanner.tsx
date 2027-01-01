import { useCallback, useEffect, useRef, useState } from "react";
import { apiClient } from "../api/client";
import type { HarnessId, SessionHandoffSelection } from "../types/contract";

type Props = {
  sessionId: string;
  harnessId: HarnessId;
  /** 轮次结束（流式停止）后重新核对，刚转入待核对的交接项能立即出现。 */
  isStreaming: boolean;
};

/**
 * 交接送达未知待核对提示：已开始轮次无送达回执的交接项保留 paused，
 * 不自动重发也不静默丢失，由用户明确重选（随下一条消息注入一次）或放弃。
 */
export function HandoffPausedBanner({ sessionId, harnessId, isStreaming }: Props) {
  const [paused, setPaused] = useState<SessionHandoffSelection[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const revision = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++revision.current;
    try {
      const items = await apiClient.getPausedHandoffs(sessionId, harnessId);
      if (current === revision.current) setPaused(items);
    } catch {
      // 卡片读取失败不打断对话；下次会话/引擎/轮次变化时再核对。
      if (current === revision.current) setPaused([]);
    }
  }, [sessionId, harnessId]);

  useEffect(() => {
    if (!isStreaming && busyId === null) void refresh();
    return () => { revision.current++; };
  }, [refresh, isStreaming, busyId]);

  if (!paused.length) return null;

  const act = async (item: SessionHandoffSelection, action: "reselect" | "discard") => {
    revision.current++;
    setBusyId(item.id);
    setError(null);
    try {
      const card = action === "reselect"
        ? await apiClient.confirmHandoffSelection(sessionId, { harnessId, kind: "reselect", id: item.id })
        : await apiClient.cancelHandoffSelection(sessionId, { harnessId, id: item.id });
      setPaused(card.pending.filter((entry) => entry.status === "paused"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "交接项处置失败，请重试");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="handoff-paused-banner" role="alert" aria-live="polite">
      {paused.map((item) => (
        <div className="handoff-paused-row" key={item.id}>
          <span>
            交接内容送达未知，已暂停待核对，不会自动重发：{item.label}
            {item.preview ? `（${item.preview}）` : ""}
          </span>
          <span className="handoff-paused-actions">
            <button
              type="button"
              className="btn btn-subtle"
              disabled={busyId !== null}
              onClick={() => void act(item, "reselect")}
            >
              重新发送
            </button>
            <button
              type="button"
              className="btn btn-subtle"
              disabled={busyId !== null}
              onClick={() => void act(item, "discard")}
            >
              放弃
            </button>
          </span>
        </div>
      ))}
      {error && <div className="handoff-paused-error">{error}</div>}
    </div>
  );
}
