import type { AgentTaskStatus, SessionActivity } from "../types/contract";

export interface SessionOverviewTaskCounts {
  queued: number;
  running: number;
  completed: number;
  failed: number;
}

export function summarizeAgentTasks(
  tasks: ReadonlyArray<{ status: AgentTaskStatus }>,
): SessionOverviewTaskCounts {
  const counts: SessionOverviewTaskCounts = { queued: 0, running: 0, completed: 0, failed: 0 };
  for (const task of tasks) {
    if (task.status === "queued") counts.queued += 1;
    else if (task.status === "running") counts.running += 1;
    else if (task.status === "completed" || task.status === "merged") counts.completed += 1;
    else if (task.status === "failed") counts.failed += 1;
  }
  return counts;
}

export interface SessionOverviewState {
  handoff: boolean;
  recoveryCount: number;
  synced: boolean;
  approvals: number;
  paused: boolean;
  running: boolean;
  /** 任务中心/侧栏同源的会话活动状态；未知（undefined）时不得当作确定结论。 */
  activityStatus?: SessionActivity["status"];
  /** 已请求停止、等待当前操作收尾。 */
  stopping?: boolean;
  /** 已完成但结果尚未核验（交付卡 unverified）。 */
  unverified?: boolean;
  /** 活动数据已过期（活动接口请求失败/离线）：旧快照状态按未知处理，不误导为确定结论。 */
  activityStale?: boolean;
}

/**
 * 概览状态优先级：待接管 > 未同步（未知）> 待核对 > 待审批 > 失败/中断/已取消
 * > 已完成待核验 > 正在停止 > 队列已暂停 > 已暂停 > 运行中 > 空闲。
 * 未同步排在失败之前：状态未知时不把旧快照当成确定结论。
 */
export function sessionOverviewStatus(state: SessionOverviewState) {
  if (state.handoff) return "待接管";
  if (!state.synced || state.activityStale) return "待核对 · 状态未同步";
  if (state.recoveryCount) return "待核对";
  if (state.approvals) return "待审批";
  if (state.activityStatus === "failed") return "失败";
  if (state.activityStatus === "interrupted") return "已中断";
  if (state.activityStatus === "cancelled") return "已取消";
  if (state.unverified) return "已完成 · 待核验";
  if (state.stopping) return "正在停止";
  if (state.paused) return "队列已暂停";
  if (state.activityStatus === "paused") return "已暂停";
  return state.running || state.activityStatus === "running" ? "运行中" : "空闲";
}

export type OverviewStatusTone = "danger" | "attention" | "ready" | "stale";

export function overviewStatusTone(status: string): OverviewStatusTone {
  if (status === "失败" || status === "已中断") return "danger";
  if (status.includes("未同步")) return "stale";
  if (status === "运行中" || status === "空闲") return "ready";
  return "attention";
}

export function needsPanelDrawer(width: number) {
  return width <= 960;
}
