const BOT_FOCUS_KEY = "creaone:open-bot-target";
const BOT_FOCUS_TAB_KEY = "creaone:open-bot-tab";
export type BotFocusTab = "overview" | "chats" | "runs" | "memories" | "config";

/** 记住待定位的 Bot（及可选详情分区），供尚未挂载的“我的 Bot”页面在首次加载后选中。 */
export function rememberBotFocus(botId: string, tab?: BotFocusTab) {
  try {
    sessionStorage.setItem(BOT_FOCUS_KEY, botId);
    if (tab) sessionStorage.setItem(BOT_FOCUS_TAB_KEY, tab);
    else sessionStorage.removeItem(BOT_FOCUS_TAB_KEY);
  } catch {
    /* 会话存储不可用时仅保留当前页面内的事件跳转。 */
  }
}

export function peekBotFocus(): string | null {
  try {
    return sessionStorage.getItem(BOT_FOCUS_KEY);
  } catch {
    return null;
  }
}

export function peekBotFocusTab(): BotFocusTab | null {
  try {
    const value = sessionStorage.getItem(BOT_FOCUS_TAB_KEY);
    if (value === "overview" || value === "chats" || value === "runs" || value === "memories" || value === "config") {
      return value;
    }
    return null;
  } catch {
    return null;
  }
}

export function clearBotFocus() {
  try {
    sessionStorage.removeItem(BOT_FOCUS_KEY);
    sessionStorage.removeItem(BOT_FOCUS_TAB_KEY);
  } catch {
    /* 忽略存储不可用。 */
  }
}

// 冷启动只恢复明确选中的 Bot 会话。普通项目仍按原有最近使用顺序打开。
const LAST_BOT_SESSION = "creaone.lastBotSession.v1";

export function rememberBotSession(session: { id: string; botId?: string } | null) {
  try {
    if (session?.botId) localStorage.setItem(LAST_BOT_SESSION, JSON.stringify([session.id, session.botId]));
    else localStorage.removeItem(LAST_BOT_SESSION);
  } catch { /* 存储不可用时不影响会话切换。 */ }
}

export function readBotSessionTarget(): { sessionId: string; botId: string } | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_BOT_SESSION) ?? "null");
    if (Array.isArray(saved) && saved.length === 2 && saved.every(id => typeof id === "string" && id)) {
      return { sessionId: saved[0], botId: saved[1] };
    }
  } catch { /* 忽略无效的本地定位信息。 */ }
}
