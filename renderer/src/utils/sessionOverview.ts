import type { AgentTaskStatus } from "../types/contract";

export interface SessionOverviewTaskCounts {
  queued: number;
  running: number;
  completed: number;
}

export function summarizeAgentTasks(
  tasks: ReadonlyArray<{ status: AgentTaskStatus }>,
): SessionOverviewTaskCounts {
  const counts: SessionOverviewTaskCounts = { queued: 0, running: 0, completed: 0 };
  for (const task of tasks) {
    if (task.status === "queued") counts.queued += 1;
    else if (task.status === "running") counts.running += 1;
    else if (task.status === "completed" || task.status === "merged") counts.completed += 1;
  }
  return counts;
}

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
