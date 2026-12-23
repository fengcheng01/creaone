const TASK_FOCUS_KEY = "creaone:focus-task-target";

/** 记住待定位的任务卡，供尚未挂载的任务清单在首次加载后选中。 */
export function rememberTaskFocus(taskId: string) {
  try {
    sessionStorage.setItem(TASK_FOCUS_KEY, taskId);
  } catch {
    /* 会话存储不可用时仅保留当前页面内的事件跳转。 */
  }
}

export function peekTaskFocus(): string | null {
  try {
    return sessionStorage.getItem(TASK_FOCUS_KEY);
  } catch {
    return null;
  }
}

export function clearTaskFocus() {
  try {
    sessionStorage.removeItem(TASK_FOCUS_KEY);
  } catch {
    /* 忽略存储不可用。 */
  }
}
