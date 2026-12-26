/** A user preference in the prompt, never a capability grant or an approval override. */
export function workBrowserPreference(preferred: boolean | undefined) {
  if (!preferred) return '';
  return '用户已为本会话选择「优先使用 CreaOne 工作浏览器」。仅在本轮任务需要操作网页时，' +
    '优先调用当前工具清单中由 CreaOne（creaone-orchestrator 或内置引擎）提供的 browser_* 工具，沿用本会话的工作浏览器。' +
    '不要自行改用其它浏览器、外部 MCP 或终端脚本；若当前没有这组工具、工具被禁用或需要人工接管，' +
    '明确告知用户并等待指示，不要假称已经在工作浏览器完成操作。用户本轮明确指定其他浏览器时，以用户指示为准。';
}

/** 默认网页工具路由指引：普通公开网页任务优先使用内置工作浏览器，避免误触发真实电脑操作审批。 */
export function defaultWorkBrowserGuidance(available: boolean | undefined) {
  if (!available) return '';
  return '网页任务路由原则：搜索、浏览公开网页、读取正文、滚动、常规导航和页面内查询，' +
    '优先使用已启用且具备权限的 CreaOne 工作浏览器工具 browser_*。' +
    '不要为了普通网页搜索启动真实电脑操作，也不要自动降级去操作未经授权的本机真实浏览器；' +
    '若用户明确指定操作已打开的真实浏览器窗口，则尊重该指定并按桌面窗口授权流程处理。' +
    '若工作浏览器不可用或被用户拒绝，应如实说明原因，不得擅自改用真实电脑操作替代。';
}
