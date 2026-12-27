import { extractMarkdownFileReferenceSpans, type MarkdownFileReference } from '../../common/markdown-file-refs.ts';
import type { DeliverableContext } from '../shared/contract.ts';
import type { Store } from './db.ts';

const MAX_MESSAGE_CANDIDATES = 20;
const contextBoundary = /[\n\r。！？!?；;,，]/u;
const rootMarkerPattern = /(?:项目|仓库|工作区|当前(?:工作)?)?根目录|(?:项目|仓库|工作区)根(?!目录)|当前(?:工作)?目录|workspace\s+root|project\s+root|repo(?:sitory)?\s+root/giu;

export type MessageFileLookup =
  | { status: 'not_bare' }
  | { status: 'none' }
  | { status: 'found'; path: string }
  | { status: 'ambiguous'; candidates: string[] };

export interface MessageFileContext {
  paths: string[];
  directories: string[];
  root: boolean;
}

export type MessageFileReferenceLookup =
  | { status: 'not_bare' }
  | { status: 'none' }
  | { status: 'bound'; context: MessageFileContext }
  | { status: 'ambiguous'; candidates: string[] };

interface LinkedAssistantMessage {
  content: string;
  current: boolean;
}

interface TextRange {
  start: number;
  end: number;
}

interface ScopeIntent {
  paths: string[];
  directories: string[];
  root: boolean;
}

function emptyIntent(): ScopeIntent {
  return { paths: [], directories: [], root: false };
}

function hasIntent(intent: ScopeIntent): boolean {
  return intent.root || intent.paths.length > 0 || intent.directories.length > 0;
}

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
  return value.replaceAll('\\', '/').includes('/');
}

function rangeContains(range: TextRange, occurrence: MarkdownFileReference): boolean {
  return occurrence.start < range.end && occurrence.end > range.start;
}

function clauseRange(content: string, occurrence: MarkdownFileReference): TextRange {
  let start = occurrence.start;
  while (start > 0 && !contextBoundary.test(content[start - 1])) start--;
  let end = occurrence.end;
  while (end < content.length && !contextBoundary.test(content[end])) end++;
  return { start, end };
}

function trailingRange(content: string): TextRange | undefined {
  let end = content.length;
  while (end > 0 && /\s/u.test(content[end - 1])) end--;
  while (end > 0 && contextBoundary.test(content[end - 1])) end--;
  if (end <= 0) return undefined;
  let start = end;
  while (start > 0 && !contextBoundary.test(content[start - 1])) start--;
  return start < end ? { start, end } : undefined;
}

/** 取目标前一个相邻分句或非空行；只用于“目录标题后下一行是裸文件名”等紧邻写法。 */
function previousRange(content: string, start: number): TextRange | undefined {
  let end = start;
  while (end > 0 && /\s/u.test(content[end - 1])) end--;
  while (end > 0 && contextBoundary.test(content[end - 1])) end--;
  if (end <= 0) return undefined;
  let begin = end;
  while (begin > 0 && !contextBoundary.test(content[begin - 1])) begin--;
  return begin < end ? { start: begin, end } : undefined;
}

function distanceBetween(left: TextRange, right: TextRange): number {
  if (left.end <= right.start) return right.start - left.end;
  if (right.end <= left.start) return left.start - right.end;
  return 0;
}

function uniquePush(values: Map<string, string>, value: string, key: string): void {
  if (value && !values.has(key) && values.size < MAX_MESSAGE_CANDIDATES) values.set(key, value);
}

function rootMarkers(
  content: string,
  range: TextRange,
  occurrences: readonly MarkdownFileReference[],
): TextRange[] {
  const segment = content.slice(range.start, range.end);
  const markers: TextRange[] = [];
  for (const match of segment.matchAll(rootMarkerPattern)) {
    const marker = {
      start: range.start + match.index!,
      end: range.start + match.index! + match[0].length,
    };
    // 路径本身包含“根目录”时不是自然语言里的根目录提示。
    if (occurrences.some(occurrence => occurrence.start < marker.end && occurrence.end > marker.start)) continue;
    markers.push(marker);
  }
  return markers;
}

function scopeIntent(
  content: string,
  range: TextRange,
  occurrences: readonly MarkdownFileReference[],
  targetOccurrence: MarkdownFileReference | undefined,
  targetName: string,
  caseInsensitive: boolean,
): ScopeIntent {
  const inScope = occurrences.filter(occurrence => rangeContains(range, occurrence));
  const matchingPaths = inScope.filter(occurrence => occurrence.kind === 'file'
    && hasDirectoryPrefix(occurrence.path)
    && normalizeForMatch(baseNameOf(occurrence.path), caseInsensitive) === targetName);
  const directories = new Map<string, string>();
  for (const occurrence of inScope) {
    if (occurrence.kind !== 'directory') continue;
    const key = normalizeForMatch(occurrence.path, caseInsensitive);
    uniquePush(directories, occurrence.path, key);
  }
  const markers = rootMarkers(content, range, inScope);

  let nearestPath = Number.POSITIVE_INFINITY;
  if (targetOccurrence) {
    for (const occurrence of matchingPaths) {
      nearestPath = Math.min(nearestPath, distanceBetween(occurrence, targetOccurrence));
    }
  }
  let nearestDirectory = Number.POSITIVE_INFINITY;
  if (targetOccurrence) {
    for (const occurrence of inScope) {
      if (occurrence.kind === 'directory') {
        nearestDirectory = Math.min(nearestDirectory, distanceBetween(occurrence, targetOccurrence));
      }
    }
  }
  let nearestRoot = Number.POSITIVE_INFINITY;
  if (targetOccurrence) {
    for (const marker of markers) {
      nearestRoot = Math.min(nearestRoot, distanceBetween(marker, targetOccurrence));
    }
  }

  if (matchingPaths.length > 0) {
    if (markers.length > 0 && nearestRoot <= nearestPath) {
      return { ...emptyIntent(), root: true };
    }
    const paths = new Map<string, string>();
    for (const occurrence of matchingPaths) {
      uniquePush(paths, occurrence.path, normalizeForMatch(occurrence.path, caseInsensitive));
    }
    return { ...emptyIntent(), paths: [...paths.values()] };
  }
  if (directories.size > 0) {
    if (markers.length > 0 && (!targetOccurrence || nearestRoot <= nearestDirectory)) {
      return { ...emptyIntent(), root: true };
    }
    return { ...emptyIntent(), directories: [...directories.values()] };
  }
  if (markers.length > 0) return { ...emptyIntent(), root: true };
  return emptyIntent();
}

function intentForOccurrence(
  content: string,
  target: MarkdownFileReference,
  occurrences: readonly MarkdownFileReference[],
  targetName: string,
  caseInsensitive: boolean,
): ScopeIntent {
  const currentRange = clauseRange(content, target);
  const current = scopeIntent(content, currentRange, occurrences, target, targetName, caseInsensitive);
  if (hasIntent(current)) return current;

  // 当前句还出现其他文件时，不继承上一句或上一条消息的目录，避免跨引用污染。
  if (occurrences.some(occurrence => rangeContains(currentRange, occurrence) && occurrence !== target)) {
    return emptyIntent();
  }
  const previous = previousRange(content, currentRange.start);
  if (!previous) return emptyIntent();
  const inheritable = occurrences
    .filter(occurrence => rangeContains(previous, occurrence))
    .every(occurrence => occurrence.kind === 'directory'
      || normalizeForMatch(baseNameOf(occurrence.path), caseInsensitive) === targetName);
  return inheritable
    ? scopeIntent(content, previous, occurrences, undefined, targetName, caseInsensitive)
    : emptyIntent();
}

function trailingIntent(content: string, targetName: string, caseInsensitive: boolean): ScopeIntent {
  const range = trailingRange(content);
  if (!range) return emptyIntent();
  const occurrences = [...extractMarkdownFileReferenceSpans(content)];
  const inheritable = occurrences
    .filter(occurrence => rangeContains(range, occurrence))
    .every(occurrence => occurrence.kind === 'directory'
      || normalizeForMatch(baseNameOf(occurrence.path), caseInsensitive) === targetName);
  if (!inheritable) return emptyIntent();
  return scopeIntent(content, range, occurrences, undefined, targetName, caseInsensitive);
}

function addIntent(
  paths: Map<string, string>,
  directories: Map<string, string>,
  intent: ScopeIntent,
  caseInsensitive: boolean,
): boolean {
  for (const path of intent.paths) uniquePush(paths, path, normalizeForMatch(path, caseInsensitive));
  for (const directory of intent.directories) {
    uniquePush(directories, directory, normalizeForMatch(directory, caseInsensitive));
  }
  return intent.root;
}

function collectMessageReference(
  messages: readonly LinkedAssistantMessage[],
  rawReference: string,
  caseInsensitive: boolean,
): MessageFileReferenceLookup {
  const trimmed = rawReference.trim();
  if (!isBareFileName(trimmed)) return { status: 'not_bare' };
  const targetName = normalizeForMatch(trimmed, caseInsensitive);
  const paths = new Map<string, string>();
  const directories = new Map<string, string>();
  let root = false;

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!message.current || !message.content) continue;
    const occurrences = [...extractMarkdownFileReferenceSpans(message.content)];
    const targets = occurrences.filter(occurrence => occurrence.kind === 'file'
      && !hasDirectoryPrefix(occurrence.path)
      && normalizeForMatch(occurrence.path, caseInsensitive) === targetName);
    for (const target of targets) {
      let intent = intentForOccurrence(message.content, target, occurrences, targetName, caseInsensitive);
      if (!hasIntent(intent)) {
        const previous = index > 0 ? messages[index - 1] : undefined;
        if (previous?.content) intent = trailingIntent(previous.content, targetName, caseInsensitive);
      }
      root = addIntent(paths, directories, intent, caseInsensitive) || root;
    }
  }

  if (paths.size > 1) {
    return { status: 'ambiguous', candidates: [...paths.values()].slice(0, MAX_MESSAGE_CANDIDATES) };
  }
  if (!paths.size && !directories.size && !root) return { status: 'none' };
  return {
    status: 'bound',
    context: {
      paths: [...paths.values()],
      directories: [...directories.values()],
      root,
    },
  };
}

/** 从单条助手回复正文中查找与裸文件名匹配的明确路径线索。 */
export function extractMessageFileTargets(
  content: string,
  rawReference: string,
  caseInsensitive = process.platform === 'win32',
): MessageFileLookup {
  const result = collectMessageReference([{ content, current: true }], rawReference, caseInsensitive);
  if (result.status === 'ambiguous') return result;
  if (result.status === 'bound' && result.context.paths.length === 1) {
    return { status: 'found', path: result.context.paths[0] };
  }
  return result.status === 'not_bare' ? result : { status: 'none' };
}

/** 读取与点击上下文绑定的本会话助手回复，并按事件顺序标记当前回复。 */
export function linkedAssistantMessages(
  store: Store,
  sessionId: string,
  context: DeliverableContext | undefined,
): LinkedAssistantMessage[] {
  if (!context || (!context.messageId && !context.turnId)) return [];
  const rows: Array<{ id: string; payload_json: string; seq: number }> = [];
  const seen = new Set<string>();
  const push = (row: { id: string; payload_json: string; seq: number } | undefined) => {
    if (!row || seen.has(row.id)) return;
    seen.add(row.id);
    rows.push(row);
  };
  if (context.messageId) {
    push(store.get<{ id: string; payload_json: string; seq: number }>(
      "SELECT id,payload_json,seq FROM events WHERE session_id=? AND id=? AND type='assistant_message'",
      sessionId,
      context.messageId,
    ));
  }
  if (context.turnId) {
    const matched = store.db.prepare(
      "SELECT id,payload_json,seq FROM events WHERE session_id=? AND type='assistant_message' AND json_extract(payload_json, '$.turnId')=? ORDER BY seq ASC",
    ).all(sessionId, context.turnId) as Array<{ id: string; payload_json: string; seq: number }>;
    for (const row of matched) push(row);
  }
  if (!rows.length) return [];
  rows.sort((left, right) => left.seq - right.seq);
  const messages: LinkedAssistantMessage[] = [];
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json) as { content?: unknown };
      if (typeof payload.content === 'string') {
        messages.push({ content: payload.content, current: row.id === context.messageId });
      }
    } catch {
      // 损坏事件直接跳过，不影响其余有效记录。
    }
  }
  if (context.messageId && !messages.some(message => message.current) && messages.length) {
    messages.at(-1)!.current = true;
  } else if (!context.messageId && messages.length) {
    messages.at(-1)!.current = true;
  }
  return messages;
}

/** 读取与点击上下文绑定的助手回复正文。 */
export function linkedAssistantContents(
  store: Store,
  sessionId: string,
  context: DeliverableContext | undefined,
): string[] {
  return linkedAssistantMessages(store, sessionId, context).map(message => message.content);
}

/**
 * 只按当前裸文件引用及其紧邻语境确认目录、根目录或同名完整路径；
 * 其他文件引用不会聚合为全局目录上下文，这里同样不做磁盘访问。
 */
export function lookupMessageFileReferenceContext(
  store: Store,
  sessionId: string,
  context: DeliverableContext | undefined,
  rawReference: string,
  caseInsensitive = process.platform === 'win32',
): MessageFileReferenceLookup {
  return collectMessageReference(
    linkedAssistantMessages(store, sessionId, context),
    rawReference,
    caseInsensitive,
  );
}

/** 兼容只需要唯一明确目标的调用方。 */
export function lookupMessageFileReference(
  store: Store,
  sessionId: string,
  context: DeliverableContext | undefined,
  rawReference: string,
  caseInsensitive = process.platform === 'win32',
): MessageFileLookup {
  const result = lookupMessageFileReferenceContext(store, sessionId, context, rawReference, caseInsensitive);
  if (result.status === 'ambiguous') return result;
  if (result.status === 'bound' && result.context.paths.length === 1) {
    return { status: 'found', path: result.context.paths[0] };
  }
  return result.status === 'not_bare' ? result : { status: 'none' };
}
