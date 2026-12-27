import { useLayoutEffect, useRef, useState } from "react";
import { apiClient } from "../api/client";
import { useWorkbench } from "../stores/workbench";
import type { RunFocus } from "../stores/workbenchTypes";
import type { BotProfile } from "../types/contract";

type BotTarget = Pick<BotProfile, "id" | "workspaceId" | "homeSessionId">
  & Partial<Pick<BotProfile, "kind" | "authorizedWorkspaceIds">>;
type SessionTarget =
  | { kind: "home"; bot: BotTarget }
  | { kind: "extra"; bot: BotTarget; workspaceId?: string }
  | { kind: "existing"; id: string; bot?: BotTarget; focus?: RunFocus };

/** 仅允许发起请求的页面及选中项激活目标。离开时已创建的会话仍保留在历史中。 */
export function useOpenSession(scope: string | null) {
  const { receiveSession, pushToast, sessions, activeSession, runtimeStatus } = useWorkbench();
  const inFlight = useRef(false);
  const request = useRef(0);
  const [opening, setOpening] = useState(false);
  useLayoutEffect(() => {
    inFlight.current = false;
    setOpening(false);
    return () => { request.current++; };
  }, [scope, activeSession?.id, runtimeStatus]);

  async function openSession(target: SessionTarget) {
    if (inFlight.current || runtimeStatus !== "online") return;
    inFlight.current = true;
    const ticket = ++request.current;
    setOpening(true);
    try {
      const session = target.kind === "existing" ? await apiClient.getSession(target.id)
        : target.kind === "home" ? await apiClient.openBotChat(target.bot.id)
        : await apiClient.newBotChat(target.bot.id, target.workspaceId);
      const activate = ticket === request.current;
      if (!activate && target.kind === "existing") return;
      if (!session?.id || (target.kind === "existing" && session.id !== target.id)) {
        throw new Error("未找到指定会话");
      }
      const known = sessions.find(item => item.id === session.id);
      const workspaceAllowed = Boolean(target.bot && (target.bot.kind === "personal"
        ? session.workspaceId === "personal" || target.bot.authorizedWorkspaceIds?.includes(session.workspaceId)
        : session.workspaceId === target.bot.workspaceId));
      const expectedExtraWorkspace = target.kind === "extra" ? target.workspaceId ?? target.bot.workspaceId : undefined;
      if (target.bot && (session.botId !== target.bot.id || !workspaceAllowed
        || !["read_only", "standard"].includes(session.botPermissionCap ?? "")
        || (target.kind !== "existing" && session.botSessionKind !== target.kind)
        || (target.kind === "extra" && session.workspaceId !== expectedExtraWorkspace)
        || (target.kind === "home" && target.bot.homeSessionId && session.id !== target.bot.homeSessionId)
        || (target.kind === "extra" && known)
        || (known && (known.botId !== session.botId || known.botSessionKind !== session.botSessionKind)))) {
        throw new Error("会话与 Bot 绑定不一致，已取消打开");
      }
      await receiveSession(session, { activate, focus: target.kind === "existing" ? target.focus : undefined });
    } catch (error) {
      if (ticket === request.current) pushToast(error instanceof Error ? error.message : "打开会话失败", "error");
    } finally {
      if (ticket === request.current) {
        inFlight.current = false;
        setOpening(false);
      }
    }
  }

  return { openSession, opening: opening || runtimeStatus !== "online" };
}
