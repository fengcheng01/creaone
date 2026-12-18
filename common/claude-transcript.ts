const taskNotificationOpen = '<task-notification>';
const taskNotificationClose = '</task-notification>';

function isTaskNotificationBlock(block: string): boolean {
  const inner = block.slice(taskNotificationOpen.length, -taskNotificationClose.length);
  // Claude Code 自己生成的任务通知同时带有 task-id 和 status。要求这两个字段，
  // 避免把一句只引用了标签名的普通对话当成内部事件。
  return /<task-id>[\s\S]*?<\/task-id>/u.test(inner) &&
    /<status>[\s\S]*?<\/status>/u.test(inner);
}

/**
 * 判断一段来源文本是否完全由 Claude Code 内部的 task-notification 事件组成。
 * 只匹配完整事件包，不删除正文里顺带讨论或引用该标签的普通消息。
 */
export function isClaudeCodeInternalTranscriptMessage(content: string): boolean {
  let rest = content.trim();
  let found = false;
  while (rest) {
    if (!rest.startsWith(taskNotificationOpen)) return false;
    const close = rest.indexOf(taskNotificationClose, taskNotificationOpen.length);
    if (close < 0) return false;
    const end = close + taskNotificationClose.length;
    const block = rest.slice(0, end);
    if (!isTaskNotificationBlock(block)) return false;
    found = true;
    rest = rest.slice(end).trimStart();
  }
  return found;
}
