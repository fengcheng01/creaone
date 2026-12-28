/**
 * 对话区滚动位置更新纯决策工具，确保上滚阅读时不跳底、贴底时才跟随新输出，
 * 并兼容 Windows 125%/150% DPI 缩放下的亚像素舍入误差，避免滚动位置往返修正。
 */

export const CHAT_FOLLOW_BOTTOM_THRESHOLD_PX = 2;

export function shouldFollowChatBottom(gapFromBottomPx: number): boolean {
  return gapFromBottomPx <= CHAT_FOLLOW_BOTTOM_THRESHOLD_PX;
}

export function shouldCaptureChatScroll(loadingSessionMessages: boolean): boolean {
  return !loadingSessionMessages;
}

/** 判定用户是否明显向上滚动（预留 1px 抖动容差，避免亚像素回弹误触发）。 */
export function isUserScrollUp(prevScrollTop: number, nextScrollTop: number): boolean {
  return nextScrollTop < prevScrollTop - 1;
}

/** 计算需要写入的贴底目标位置；若已在底部（误差 <= 1px）则返回 null，避免多余重排。 */
export function computeBottomScrollTarget(
  scrollHeight: number,
  clientHeight: number,
  currentScrollTop: number,
): number | null {
  const target = Math.max(0, scrollHeight - clientHeight);
  return Math.abs(target - currentScrollTop) <= 1 ? null : target;
}

export function resolveScrollEventState(input: {
  prevScrollTop: number;
  nextScrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  expectedProgrammaticTop: number | null;
  prevStickToBottom: boolean;
}): {
  stickToBottom: boolean;
  historyJumps: "hidden" | "latest" | "both";
  consumedProgrammatic: boolean;
} {
  const gap = Math.max(0, input.scrollHeight - input.nextScrollTop - input.clientHeight);
  // 识别编程式贴底滚动回执：容忍 Windows 高 DPI 缩放下的 <= 2px 亚像素偏差，不误判离底。
  if (
    input.expectedProgrammaticTop !== null
    && Math.abs(input.nextScrollTop - input.expectedProgrammaticTop) <= 2
    && gap <= CHAT_FOLLOW_BOTTOM_THRESHOLD_PX + 1
  ) {
    return {
      stickToBottom: true,
      historyJumps: "hidden",
      consumedProgrammatic: true,
    };
  }
  // 用户主动上滚阅读时，立即关闭贴底跟随，绝不拉回底部。
  // 内容变短或窗口变高时浏览器会夹紧 scrollTop，仍在底部时不显示跳转按钮。
  if (gap > 0 && isUserScrollUp(input.prevScrollTop, input.nextScrollTop)) {
    return {
      stickToBottom: false,
      historyJumps: input.nextScrollTop > input.clientHeight ? "both" : "latest",
      consumedProgrammatic: false,
    };
  }
  const atBottom = shouldFollowChatBottom(gap);
  return {
    stickToBottom: atBottom,
    historyJumps: atBottom ? "hidden" : input.nextScrollTop > input.clientHeight ? "both" : "latest",
    consumedProgrammatic: false,
  };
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
