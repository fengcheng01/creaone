import { mentionedFiles } from './file-sources.ts';
import { isDirectoryReference } from '../../common/deliverable.ts';
import type { DeliverableContext } from '../shared/contract.ts';
import type { Store } from './db.ts';

const MAX_MESSAGE_CANDIDATES = 20;

export type MessageFileLookup =
  | { status: 'not_bare' }
  | { status: 'none' }
  | { status: 'found'; path: string }
  | { status: 'ambiguous'; candidates: string[] };

/** 判断是否为不含目录分隔符与盘符的裸文件名。 */
export function isBareFileName(input: string): boolean {
  if (!input || input.length > 4096 || input.includes('\0')) return false;
  if (input === '.' || input === '..') return false;
  if (input.includes('/') || input.includes('\\')) return false;
  if (/^[A-Za-z]:/u.test(input)) return false;
  return true;
}

function normalizeForMatch(value: string, caseInsensitive: boolean): string {
  const normalized = value.replaceAll('\\', '/').replace(/^(?:\.\/)+/u, '');
  return caseInsensitive ? normalized.normalize('NFC').toLowerCase() : normalized;
}

function baseNameOf(value: string): string {
  const parts = value.replaceAll('\\', '/').split('/');
  return parts.at(-1) ?? '';
}

function hasDirectoryPrefix(value: string): boolean {
  const normalized = value.replaceAll('\\', '/');
  return normalized.includes('/');
}

/**
 * 从单条助手回复正文中查找与裸文件名完全匹配的带目录路径线索。
 * 仅用于确认用户点击的到底是哪一个文件，本身不构成访问授权。
 */
export function extractMessageFileTargets(
  content: string,
  rawReference: string,
  caseInsensitive = process.platform === 'win32',
): MessageFileLookup {
  return collectMessageFileTargets([content], rawReference, caseInsensitive);
}

function collectMessageFileTargets(
  contents: readonly string[],
  rawReference: string,
  caseInsensitive: boolean,
): MessageFileLookup {
  const trimmed = rawReference.trim();
  if (!isBareFileName(trimmed)) return { status: 'not_bare' };
  const targetName = normalizeForMatch(trimmed, caseInsensitive);
  const byKey = new Map<string, string>();
  for (const content of contents) {
    if (!content) continue;
    for (const candidate of mentionedFiles(content)) {
      if (!hasDirectoryPrefix(candidate)) continue;
      const base = normalizeForMatch(baseNameOf(candidate), caseInsensitive);
      if (base !== targetName) continue;
      const dedupeKey = normalizeForMatch(candidate, caseInsensitive);
      if (!byKey.has(dedupeKey)) {
        byKey.set(dedupeKey, candidate);
      }
      if (byKey.size > MAX_MESSAGE_CANDIDATES) break;
    }
    if (byKey.size > MAX_MESSAGE_CANDIDATES) break;
  }
  const candidates = [...byKey.values()];
  if (candidates.length === 0) return { status: 'none' };
  if (candidates.length === 1) return { status: 'found', path: candidates[0] };
  return { status: 'ambiguous', candidates: candidates.slice(0, MAX_MESSAGE_CANDIDATES) };
}

/** 读取与点击上下文绑定的本会话助手回复正文。 */
export function linkedAssistantContents(
  store: Store,
  sessionId: string,
  context: DeliverableContext | undefined,
): string[] {
  if (!context || (!context.messageId && !context.turnId)) return [];
  const rows: Array<{ id: string; payload_json: string }> = [];
  const seen = new Set<string>();
  const push = (row: { id: string; payload_json: string } | undefined) => {
    if (!row || seen.has(row.id)) return;
    seen.add(row.id);
    rows.push(row);
  };
  if (context.messageId) {
    push(store.get<{ id: string; payload_json: string }>(
      "SELECT id,payload_json FROM events WHERE session_id=? AND id=? AND type='assistant_message'",
      sessionId,
      context.messageId,
    ));
  }
  if (context.turnId) {
    const matched = store.db.prepare(
      "SELECT id,payload_json FROM events WHERE session_id=? AND type='assistant_message' AND json_extract(payload_json, '$.turnId')=? ORDER BY seq ASC",
    ).all(sessionId, context.turnId) as Array<{ id: string; payload_json: string }>;
    for (const row of matched) push(row);
  }
  if (!rows.length) return [];
  const contents: string[] = [];
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json) as { content?: unknown };
      if (typeof payload.content === 'string') contents.push(payload.content);
    } catch {
      // 损坏事件直接跳过，不影响其余有效记录。
    }
  }
  return contents;
}

/**
 * 从同一回复与同一轮任务正文里收集明确的目录上下文与带目录文件的父目录，
 * 供后端在收到裸文件名时组合成真实候选并逐一校验；这里不做磁盘访问。
 */
export function messageDirectoryContexts(contents: readonly string[]): string[] {
  const directories = new Map<string, string>();
  const add = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 4096) return;
    const key = trimmed.replaceAll('\\', '/');
    if (!directories.has(key)) directories.set(key, trimmed);
  };
  for (const content of contents) {
    if (!content) continue;
    for (const candidate of mentionedFiles(content)) {
      if (isDirectoryReference(candidate)) {
        add(candidate);
      } else if (hasDirectoryPrefix(candidate)) {
        const normalized = candidate.replaceAll('\\', '/');
        const separator = normalized.lastIndexOf('/');
        if (separator > 0) add(normalized.slice(0, separator + 1));
      }
      if (directories.size >= 50) return [...directories.values()];
    }
  }
  return [...directories.values()];
}

/**
 * 严格按本会话校验助手消息来源，查找同条回复中与裸文件名匹配的带目录路径。
 */
export function lookupMessageFileReference(
  store: Store,
  sessionId: string,
  context: DeliverableContext | undefined,
  rawReference: string,
  caseInsensitive = process.platform === 'win32',
): MessageFileLookup {
  if (!isBareFileName(rawReference.trim())) return { status: 'not_bare' };
  return collectMessageFileTargets(linkedAssistantContents(store, sessionId, context), rawReference, caseInsensitive);
}
