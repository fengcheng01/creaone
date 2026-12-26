const BOT_FOCUS_KEY = "creaone:open-bot-target";

/** 记住待定位的 Bot，供尚未挂载的“我的 Bot”页面在首次加载后选中。 */
export function rememberBotFocus(botId: string) {
  try {
    sessionStorage.setItem(BOT_FOCUS_KEY, botId);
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

export function clearBotFocus() {
  try {
    sessionStorage.removeItem(BOT_FOCUS_KEY);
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

export function restoreBotSession<T extends { id: string; botId?: string }>(sessions: T[]) {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_BOT_SESSION) ?? "null");
    if (Array.isArray(saved) && typeof saved[1] === "string" && saved[1]) {
      return sessions.find(session => session.id === saved[0] && session.botId === saved[1]);
    }
  } catch { /* 忽略无效的本地定位信息。 */ }
}
