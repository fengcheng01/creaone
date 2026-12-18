import type { MessageQueueItem, MessageQueueMessageItem } from "../../../src/shared/contract.ts";
import { resolveWorkflowModeLabel } from "./orchestration.ts";

export type OutgoingMessageMode = "direct" | "direct-preserve-queue" | "queued";

export function resolveOutgoingMessageMode(input: {
  isStreaming: boolean;
  hasActiveWorkflow: boolean;
  queueItems: number;
  queuePaused: boolean;
}): OutgoingMessageMode {
  if (input.isStreaming || input.hasActiveWorkflow || (input.queueItems > 0 && !input.queuePaused)) {
    return "queued";
  }
  return input.queueItems > 0 ? "direct-preserve-queue" : "direct";
}

export function queueItemTitle(item: MessageQueueItem): string {
  return item.kind === "workflow" ? item.workflow.prompt : item.input.content || "附件";
}

export function queueItemKindLabel(item: MessageQueueItem): string {
  if (item.kind === "workflow") return "编排";
  return item.targetTurnId ? "本轮补充" : "消息";
}

export function queueItemEditText(item: MessageQueueItem): string {
  return item.kind === "workflow" ? item.workflow.prompt : item.input.content;
}

export function queueItemAttachmentCount(item: MessageQueueItem): number {
  if (item.kind === "workflow") return item.workflow.attachments?.length ?? 0;
  return item.input.attachments?.length || item.input.attachedFiles?.length || 0;
}

export function queueItemMeta(item: MessageQueueItem, paused: string | null): string {
  if (item.kind === "workflow") {
    const count = queueItemAttachmentCount(item);
    return [
      "编排队列",
      resolveWorkflowModeLabel(item.workflow.mode ?? "full"),
      count ? count + " 个附件" : "",
      paused ? "等待手动继续" : "等待空闲自动启动",
    ].filter(Boolean).join(" · ");
  }
  const count = queueItemAttachmentCount(item);
  return [
    item.targetTurnId && (paused ? "未送达" : "待引导本轮"),
    item.input.modelId,
    count ? count + " 个附件" : "",
  ].filter(Boolean).join(" · ");
}

export function queueMessageInstruction(items: MessageQueueItem[]): MessageQueueMessageItem | undefined {
  return items.find((item): item is MessageQueueMessageItem =>
    item.kind === "message" && Boolean(item.targetTurnId));
}
