import type { TaskHistoryRecord } from "../types/contract";
import type { apiClient } from "../api/client";

type HistoryReader = Pick<typeof apiClient, "sourceTurn" | "listSessionWorkflows" | "listDagRuns">;

// 与 taskHistoryRecord 的标识一致。历史列表中的 promptExcerpt 只用于展示。
export async function readHistoryPrompt(client: HistoryReader, row: TaskHistoryRecord, signal: AbortSignal) {
  const { sessionId, turnId, id } = row;
  let text: unknown;
  if (!row.workflowId && id === sessionId + ":" + turnId) {
    const events = await client.sourceTurn(sessionId, turnId, signal);
    text = events.slice().reverse().find(event => event.sessionId === sessionId && event.type === "user_message" &&
      event.payload.turnId === turnId)?.payload.content;
  } else {
    const runs = row.workflowId ? await client.listSessionWorkflows(sessionId, signal)
      : await client.listDagRuns(sessionId, signal);
    text = runs.find(run => run.id === id && run.sessionId === sessionId && run.turnId === turnId)?.prompt;
  }
  signal.throwIfAborted();
  if (typeof text !== "string" || !text.trim()) throw new Error("没有可复用的需求原文，请打开原任务核对");
  return text;
}
