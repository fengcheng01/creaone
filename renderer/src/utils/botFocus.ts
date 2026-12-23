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
