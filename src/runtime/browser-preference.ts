/** A user preference in the prompt, never a capability grant or an approval override. */
export function workBrowserPreference(preferred: boolean | undefined) {
  if (!preferred) return '';
  return '用户已为本会话选择「优先使用 CreaOne 工作浏览器」。仅在本轮任务需要操作网页时，' +
    '优先调用当前工具清单中由 CreaOne（creaone-orchestrator 或内置引擎）提供的 browser_* 工具，沿用本会话的工作浏览器。' +
    '不要自行改用其它浏览器、外部 MCP 或终端脚本；若当前没有这组工具、工具被禁用或需要人工接管，' +
    '明确告知用户并等待指示，不要假称已经在工作浏览器完成操作。用户本轮明确指定其他浏览器时，以用户指示为准。';
}
