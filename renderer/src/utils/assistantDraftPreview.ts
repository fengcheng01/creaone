export interface AssistantTaskDraftPreview {
  description: string;
  criteria: string[];
}

/** 从持久化任务草案提取确认前必须核对的正文与验收条件，忽略损坏或非文本项。 */
export function assistantTaskDraftPreview(payload: Record<string, unknown>): AssistantTaskDraftPreview {
  const description = typeof payload.description === "string" ? payload.description.trim() : "";
  const rawCriteria = Array.isArray(payload.acceptanceCriteria) ? payload.acceptanceCriteria : [];
  const criteria = rawCriteria.flatMap(item => {
    const text = typeof item === "string"
      ? item.trim()
      : item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
        ? (item as { text: string }).text.trim()
        : "";
    return text ? [text] : [];
  });
  return { description, criteria };
}
