type StudioLeaveHandler = () => Promise<boolean>;

let registeredHandler: StudioLeaveHandler | null = null;

/** 编排指挥台注册离开确认；确认弹窗由当前组件持有，保存动作可复用真实草稿。 */
export function registerStudioLeaveHandler(handler: StudioLeaveHandler): () => void {
  registeredHandler = handler;
  return () => {
    if (registeredHandler === handler) registeredHandler = null;
  };
}

export function hasStudioLeaveHandler(): boolean {
  return registeredHandler !== null;
}

export function confirmLeaveStudio(): Promise<boolean> {
  return registeredHandler ? registeredHandler() : Promise.resolve(true);
}
