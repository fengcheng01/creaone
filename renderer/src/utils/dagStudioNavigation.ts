/**
 * 自由流程 Overlay 离开守卫桥接模块（零依赖）。
 * 让常驻顶栏在不静态导入 DagStudioOverlay 的前提下，复用其未保存确认弹窗与关闭逻辑，
 * 同时保持 App.tsx 中 OrchestratorStudio 的 React.lazy 懒加载分包。
 */

export type DagStudioLeaveHandler = (afterClose?: () => void, afterCancel?: () => void) => void;

let activeLeaveHandler: DagStudioLeaveHandler | null = null;

/** 注册当前已挂载的自由流程离开守卫；按函数引用注销以兼容 React StrictMode 双挂载。 */
export function registerDagStudioLeaveHandler(handler: DagStudioLeaveHandler): () => void {
  activeLeaveHandler = handler;
  return () => {
    if (activeLeaveHandler === handler) {
      activeLeaveHandler = null;
    }
  };
}

/** 请求离开当前自由流程：若守卫已注册则交由其处理（含未保存确认）并返回 true，否则返回 false。 */
export function requestLeaveDagStudio(afterClose?: () => void, afterCancel?: () => void): boolean {
  if (!activeLeaveHandler) return false;
  activeLeaveHandler(afterClose, afterCancel);
  return true;
}

/** 等待自由流程的保存/放弃/取消决定；没有打开自由流程时视为可以继续。 */
export function confirmLeaveDagStudio(): Promise<boolean> {
  return new Promise(resolve => {
    const handled = requestLeaveDagStudio(() => resolve(true), () => resolve(false));
    if (!handled) resolve(true);
  });
}
