/**
 * 对话区滚动位置更新纯决策工具，确保上滚阅读时不跳底、贴底时才跟随新输出。
 */

export const CHAT_FOLLOW_BOTTOM_THRESHOLD_PX = 120;

export function shouldFollowChatBottom(gapFromBottomPx: number): boolean {
  return gapFromBottomPx < CHAT_FOLLOW_BOTTOM_THRESHOLD_PX;
}

export function shouldCaptureChatScroll(loadingSessionMessages: boolean): boolean {
  return !loadingSessionMessages;
}

export function resolveFollowOnNewContent(input: {
  sessionChanged: boolean;
  loadingSessionMessages: boolean;
  stickToBottom: boolean;
}): "skip" | "reset-bottom" | "follow-bottom" | "preserve-position" {
  if (input.loadingSessionMessages) return "skip";
  if (input.sessionChanged) return "reset-bottom";
  return input.stickToBottom ? "follow-bottom" : "preserve-position";
}
