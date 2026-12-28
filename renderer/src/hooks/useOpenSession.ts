/**
 * 打开已有会话的轻量 Hook（旧多 Bot 会话跳转已随 V2.1 下线）。
 */

import { useCallback, useState } from "react";
import { useWorkbench } from "../stores/workbench";

export type OpenSessionTarget = { kind: "existing"; id: string };

export function useOpenSession() {
  const { selectSession, setMainView, pushToast } = useWorkbench();
  const [opening, setOpening] = useState(false);

  const openSession = useCallback(async (target: OpenSessionTarget) => {
    setOpening(true);
    try {
      await selectSession(target.id);
      setMainView("chat");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "打开会话失败", "error");
    } finally {
      setOpening(false);
    }
  }, [selectSession, setMainView, pushToast]);

  return { openSession, opening };
}
