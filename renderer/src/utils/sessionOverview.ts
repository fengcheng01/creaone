export function sessionOverviewStatus(state: {
  handoff: boolean;
  recoveryCount: number;
  synced: boolean;
  approvals: number;
  paused: boolean;
  running: boolean;
}) {
  if (state.handoff) return "待接管";
  if (!state.synced) return "待核对 · 状态未同步";
  if (state.recoveryCount) return "待核对";
  if (state.approvals) return "待审批";
  if (state.paused) return "队列已暂停";
  return state.running ? "运行中" : "空闲";
}

export function needsPanelDrawer(width: number) {
  return width <= 960;
}
