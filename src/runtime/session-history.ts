import { z } from 'zod';
import { ApiError } from '../shared/errors.ts';
import { redactSensitiveText } from '../shared/redaction.ts';
import type { Store } from '../storage/db.ts';

export const sessionHistoryDescription = '按序号回查当前会话的用户与助手消息，可选读取脱敏工具摘要。使用 nextFromSeq 翻页。长消息可用同一序号和 nextTextOffset 读取后续内容。';

export const sessionHistorySchema = z.strictObject({
  sessionId: z.string().min(1).max(256).optional(),
  fromSeq: z.int().min(1).optional(),
  toSeq: z.int().min(1).optional(),
  query: z.string().trim().min(1).max(160).optional(),
  includeToolSummaries: z.boolean().optional(),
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

  let scanned = 0;
  let nextFromSeq: number | null = null;
  const query = input.query?.toLowerCase();
  const entries: { seq: number; type: string; text: string; toolName?: string; textOffset: number; nextTextOffset: number | null }[] = [];
  for (const row of store.sessionHistoryRows(sessionId, fromSeq, toSeq, includeToolSummaries)) {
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
    entries.push({ seq: row.seq, type: row.type, text: characters.slice(start, end).join(''),
      toolName: row.toolName && redactSensitiveText(row.toolName), textOffset: start,
      nextTextOffset: end < characters.length ? end : null });
  }
  return { sessionId, entries, nextFromSeq };
}
