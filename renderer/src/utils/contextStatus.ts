/**
 * 上下文衔接状态的纯逻辑：由运行时的真实事件得出文案、色调与提示
 * 无 DOM / React 依赖，供遥测栏与 Node 单元测试共用
 */

import type { ContextStatusPayload } from "../types/contract.ts";

export type ContextStatusTone = "running" | "ok" | "failed";

const kindLabels: Record<ContextStatusPayload["kind"], string> = {
  compaction: "压缩",
  resume: "续接",
  handoff: "交接"
};

/** 文案只描述已经发生的事；进行中只出现在 CreaOne 自己执行压缩时。 */
export function contextStatusLabel(status: ContextStatusPayload | undefined): string {
  if (!status) return "";
  const { kind, state } = status;
  if (state === "running") return `正在整理（${kindLabels[kind]}）…`;
  if (kind === "compaction") return state === "completed" ? "压缩完成" : "压缩失败";
  if (kind === "resume") return state === "completed" ? "已续接原会话" : "续接失败，已新建会话";
  return state === "completed" ? "已交接上下文" : "交接降级，已精简上下文";
}

export function contextStatusTone(
  status: ContextStatusPayload | undefined
): ContextStatusTone | undefined {
  if (!status) return undefined;
  if (status.state === "running") return "running";
  return status.state === "completed" ? "ok" : "failed";
}

/**
 * 提示里的状态说明。外部引擎自身的压缩没有可靠事件，如实说明不报告进度，
 * 只显示送达时确认的续接与交接结果。
 */
export function contextStatusLines(
  status: ContextStatusPayload | undefined,
  activeHarness: string
): string[] {
  const lines: string[] = [];
  if (status) {
    lines.push(`上下文${kindLabels[status.kind]}：${contextStatusLabel(status)}`);
    if (status.detail) lines.push(status.detail);
  }
  if (activeHarness !== "creaone-native") {
    lines.push("外部引擎自身的上下文整理不向 CreaOne 报告进度；这里的压缩由 CreaOne 整理本地会话记录");
  }
  return lines;
}

export function applyContextStatus(
  map: Readonly<Record<string, ContextStatusPayload>>,
  payload: ContextStatusPayload
): Record<string, ContextStatusPayload> {
  return { ...map, [payload.sessionId]: payload };
}

/** 清掉某个会话的状态；没有记录时沿用原对象，避免多余的渲染。 */
export function clearContextStatus(
  map: Readonly<Record<string, ContextStatusPayload>>,
  sessionId: string
): Record<string, ContextStatusPayload> {
  if (!(sessionId in map)) return { ...map };
  const next = { ...map };
  delete next[sessionId];
  return next;
}
