import type { ApprovalCardItem, ChatEntry, ToolTraceItem, SubagentTraceItem } from "../types/contract.ts";

export function activityPoint(
  entry: ChatEntry, callId: string, result: boolean, payload: Record<string, unknown>, source: "live" | "history"
) {
  const valid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  return {
    callId, result,
    text: valid(payload.textOffset) ? payload.textOffset : entry.content.length,
    reasoning: valid(payload.reasoningOffset) ? payload.reasoningOffset : entry.reasoning?.length ?? 0,
    // 实时事件到达前已冲刷增量，回放时文本却可能在所有工具之后才合并落库。
    ...(source === "history" && !valid(payload.textOffset) && !valid(payload.reasoningOffset) && { inferred: true as const })
  };
}

type Step = ToolTraceItem | SubagentTraceItem;

/** 收起时只读末段，避免为一行预览构造全部活动记录。 */
export function latestActivity(steps: Step[], points: ChatEntry["activity"], reasoning = "", progress = "") {
  const last = points?.at(-1);
  const tail = (text: string, from: number) =>
    text.slice(Math.max(from, text.length - 96)).trim().split(/\r?\n/u).at(-1)?.trim();
  const note = tail(reasoning, last?.reasoning ?? 0) || tail(progress, last?.text ?? 0);
  if (note) return note;
  const step = last ? steps.find(s => "callId" in s && s.callId === last.callId) : steps.at(-1);
  return step?.summary?.trim().slice(0, 96);
}

type ActivityRow =
  | { kind: "reasoning" | "progress"; key: string; text: string }
  | { kind: "approval"; key: string; approval: ApprovalCardItem }
  | { kind: "step"; key: string; step: Step; index: number; part: "both" | "call" | "result" };

/** 相邻的调用和结果合为一行。交错返回的结果保留实际到达顺序及原步骤编号。 */
export function activityRows(
  steps: Step[], points: ChatEntry["activity"], reasoning: string, progress: string,
  approvals: ApprovalCardItem[], issuesOnly: boolean
) {
  const rows: ActivityRow[] = [];
  const byId = new Map<string, number>();
  const unplaced = new Set(approvals);
  const calls = new Map<string, ApprovalCardItem[]>();
  for (const item of approvals) {
    const list = calls.get(item.callId) ?? [];
    list.push(item);
    calls.set(item.callId, list);
  }
  steps.forEach((step, index) => {
    if ("callId" in step) byId.set(step.callId, index);
  });
  let thought = 0, note = 0, next = 0;
  const addText = (endThought: number, endNote: number) => {
    if (issuesOnly) return;
    const text = reasoning.slice(thought, endThought);
    const update = progress.slice(note, endNote);
    if (text.trim()) rows.push({ kind: "reasoning", key: "thought-" + thought, text });
    if (update.trim()) rows.push({ kind: "progress", key: "note-" + note, text: update });
    thought = Math.max(thought, endThought);
    note = Math.max(note, endNote);
  };
  const addApproval = (approval: ApprovalCardItem) => {
    if (!issuesOnly || approval.status === "reject") rows.push({ kind: "approval", key: "approval-" + approval.approvalId, approval });
    unplaced.delete(approval);
  };
  const results = new Set(points?.filter(p => p.result).map(p => p.callId));
  const addSteps = (end: number) => {
    while (next <= end) {
      const index = next++;
      const step = steps[index];
      if (issuesOnly && step.status !== "error" && step.status !== "interrupted" && step.status !== "partial") continue;
      const id = "callId" in step ? step.callId : step.subagentId;
      rows.push({ kind: "step", key: "step-" + index, step, index,
        part: "callId" in step && results.has(id) ? "call" : "both" });
      if ("callId" in step) calls.get(id)?.forEach(addApproval);
    }
  };
  for (const p of points ?? []) {
    const index = byId.get(p.callId);
    if (index === undefined) continue;
    addText(p.reasoning, p.text);
    addSteps(index);
    if (!p.result) continue;
    const step = steps[index];
    if (issuesOnly && step.status !== "error" && step.status !== "interrupted" && step.status !== "partial") continue;
    const last = rows.at(-1);
    if (last?.kind === "step" && last.index === index) last.part = "both";
    else rows.push({ kind: "step", key: "result-" + index, step, index, part: "result" });
  }
  addSteps(steps.length - 1);
  addText(reasoning.length, progress.length);
  unplaced.forEach(addApproval);
  return rows;
}

// 在当前可见页内分组，保留原始行与步骤编号，交错调用和审批都是分界点。
const readTools = new Set(["read_file", "list_dir", "search_files", "search_text"]);
export function groupReadActivity(rows: ActivityRow[]) {
  const groups: { tool: string | null; rows: ActivityRow[] }[] = [];
  for (const row of rows) {
    const step = row.kind === "step" && row.part === "both" ? row.step : null;
    const tool = step && "toolName" in step && step.status === "done" && step.ok !== false &&
      !step.mcp && readTools.has(step.toolName) ? step.toolName : null;
    const previous = groups.at(-1);
    if (tool && previous?.tool === tool) previous.rows.push(row);
    else groups.push({ tool, rows: [row] });
  }
  return groups;
}
