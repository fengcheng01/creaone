import { z } from 'zod';
import { ApiError } from '../shared/errors.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import type { Store } from '../storage/db.ts';

export const sessionHistoryDescription = '只读回查当前会话历史：可按序号范围、事件 ID、关键词或工具调用 ID 定位；可选读取脱敏工具摘要，或按 toolCallId/eventId 分页读取原工具结果。使用 nextFromSeq 翻页，长文本直接传条目的 nextPage，或指定 fromSeq=toSeq=该条序号、textOffset=nextTextOffset 且不带 query。历史查询不会重新执行原工具。';

export const sessionHistorySchema = z.strictObject({
  sessionId: z.string().min(1).max(256).optional(),
  eventId: z.string().trim().min(1).max(256).optional(),
  toolCallId: z.string().trim().min(1).max(256).optional(),
  fromSeq: z.int().min(1).optional(),
  toSeq: z.int().min(1).optional(),
  query: z.string().trim().min(1).max(160).optional(),
  includeToolSummaries: z.boolean().optional(),
  includeToolOutput: z.boolean().optional(),
  limit: z.int().min(1).max(10).optional(),
  textOffset: z.int().nonnegative().optional(),
});

export function readSessionHistory(store: Store, sessionId: string, raw: unknown, signal?: AbortSignal) {
  const input = sessionHistorySchema.parse(raw);
  if (input.sessionId !== undefined && input.sessionId !== sessionId) throw new ApiError(40301, '只允许回查当前会话');
  const { fromSeq = 1, toSeq = Number.MAX_SAFE_INTEGER, includeToolSummaries = false, limit = 5, textOffset } = input;
  if (toSeq < fromSeq || (textOffset !== undefined && (fromSeq !== toSeq || input.query))) {
    throw new ApiError(40001, '回查范围无效，读取长消息后续内容时须指定同一序号');
  }
  if (input.includeToolOutput && !input.eventId && !input.toolCallId) {
    throw new ApiError(40001, '读取完整工具结果时须指定 eventId 或 toolCallId');
  }

  let scanned = 0;
  let nextFromSeq: number | null = null;
  const query = input.query?.toLowerCase();
  const entries: {
    eventId: string; seq: number; type: string; text: string; toolName?: string; toolCallId?: string;
    textOffset: number; nextTextOffset: number | null; includeToolOutput?: true;
    nextPage?: { eventId: string; fromSeq: number; toSeq: number; textOffset: number; includeToolOutput: boolean };
  }[] = [];
  for (const row of store.sessionHistoryRows(sessionId, fromSeq, toSeq, includeToolSummaries, {
    ...(input.eventId ? { eventId: input.eventId } : {}),
    ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    includeToolOutput: input.includeToolOutput === true,
  })) {
    signal?.throwIfAborted();
    if (++scanned > 100 || entries.length >= limit) {
      nextFromSeq = (entries.length >= limit ? entries.at(-1)!.seq + 1 : row.seq);
      break;
    }
    const text = redactSensitiveText(row.text);
    if (!text.trim()) continue;
    const match = query ? text.toLowerCase().indexOf(query) : 0;
    if (match < 0) continue;
    const characters = Array.from(text);
    const start = textOffset ?? (match > 1_800 ? Array.from(text.slice(0, match)).length : 0);
    const end = start + 2_000;
    entries.push({ eventId: row.eventId, seq: row.seq, type: row.type, text: characters.slice(start, end).join(''),
      ...(row.type === 'tool_result' && input.includeToolOutput ? { includeToolOutput: true as const } : {}),
      toolName: row.toolName && redactSensitiveText(row.toolName),
      ...(row.toolCallId ? { toolCallId: row.toolCallId } : {}), textOffset: start,
      nextTextOffset: end < characters.length ? end : null,
      ...(end < characters.length ? { nextPage: { eventId: row.eventId, fromSeq: row.seq, toSeq: row.seq,
        textOffset: end, includeToolOutput: input.includeToolOutput === true } } : {}) });
  }
  return { sessionId, entries, nextFromSeq };
}
