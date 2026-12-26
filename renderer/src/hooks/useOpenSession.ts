import { useEffect, useRef, useState } from "react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type { RunFocus } from "../stores/workbenchTypes";
import type { BotProfile } from "../types/contract";

type BotTarget = Pick<BotProfile, "id" | "workspaceId">;
type SessionTarget =
  | { kind: "home" | "extra"; bot: BotTarget }
  | { kind: "existing"; id: string; bot?: BotTarget; focus?: RunFocus };

/** 仅允许发起请求的页面及选中项激活目标。离开时已创建的会话仍保留在历史中。 */
export function useOpenSession(scope: string | null) {
  const { receiveSession, pushToast } = useWorkbench();
  const request = useRef(0);
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    setOpening(false);
    return () => { request.current++; };
  }, [scope]);

  async function openSession(target: SessionTarget) {
    if (opening) return;
    const ticket = ++request.current;
    setOpening(true);
    try {
      const session = target.kind === "existing" ? await apiClient.getSession(target.id)
        : target.kind === "home" ? await apiClient.openBotChat(target.bot.id)
        : await apiClient.newBotChat(target.bot.id);
      const activate = ticket === request.current;
      if (!activate && target.kind === "existing") return;
      if (!session?.id || (target.kind === "existing" && session.id !== target.id)) {
        throw new Error("未找到指定会话");
      }
      if (target.bot && (session.botId !== target.bot.id || session.workspaceId !== target.bot.workspaceId
        || !session.botPermissionCap || (target.kind !== "existing" && session.botSessionKind !== target.kind))) {
        throw new Error("会话与 Bot 绑定不一致，已取消打开");
      }
      await receiveSession(session, { activate, focus: target.kind === "existing" ? target.focus : undefined });
    } catch (error) {
      if (ticket === request.current) pushToast(error instanceof Error ? error.message : "打开会话失败", "error");
    } finally {
      if (ticket === request.current) setOpening(false);
    }
  }

  return { openSession, opening };
}
