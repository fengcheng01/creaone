export const REASONING_TAIL_CHARS = 8 * 1024;
export const REASONING_CHUNK_CHARS = 4 * 1024;

export interface ReasoningChunk {
  key: number;
  start: number;
  text: string;
}

export interface ReasoningWindow {
  chunks: ReasoningChunk[];
  start: number;
  end: number;
  hiddenBefore: number;
  unreadChars: number;
  totalChars: number;
  previousStart: number | null;
  manual: boolean;
}

function isLowSurrogate(source: string, index: number) {
  if (index <= 0 || index >= source.length) return false;
  const code = source.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeBoundary(source: string, index: number) {
  return isLowSurrogate(source, index) ? index - 1 : index;
}

function nextBoundary(source: string, start: number, chunkChars: number, end: number) {
  const next = start + chunkChars;
  return next >= end ? end : safeBoundary(source, next);
}

/** 从字符串起点累进分块，保证追加流式文本时既有分块的边界和内容保持不变。 */
function alignStart(source: string, target: number, chunkChars: number, end = source.length) {
  let start = 0;
  for (;;) {
    const next = nextBoundary(source, start, chunkChars, end);
    if (next > target || next === end) return start;
    start = next;
  }
}

function previousBoundary(source: string, start: number, chunkChars: number) {
  if (start <= 0) return null;
  let previous = 0;
  for (;;) {
    const next = nextBoundary(source, previous, chunkChars, source.length);
    if (next >= start) return previous;
    previous = next;
  }
}

export function reasoningWindow(
  source: string,
  expandedStart: number | null,
  tailChars = REASONING_TAIL_CHARS,
  chunkChars = REASONING_CHUNK_CHARS,
  pinnedEnd: number | null = null,
): ReasoningWindow {
  const chunk = Math.max(1, Math.trunc(chunkChars));
  const totalChars = source.length;
  const tailStart = Math.max(0, totalChars - Math.max(1, Math.trunc(tailChars)));
  const defaultStart = alignStart(source, tailStart, chunk);
  const end = expandedStart !== null && pinnedEnd !== null && Number.isFinite(pinnedEnd)
    ? safeBoundary(source, Math.max(0, Math.min(totalChars, Math.trunc(pinnedEnd))))
    : totalChars;
  let start = alignStart(source, Math.min(defaultStart, end), chunk, end);
  let manual = false;
  if (expandedStart !== null && Number.isFinite(expandedStart)) {
    const requested = Math.max(0, Math.trunc(expandedStart));
    start = alignStart(source, Math.min(requested, defaultStart, end), chunk, end);
    manual = start < defaultStart;
  }
  const chunks: ReasoningChunk[] = [];
  let position = start;
  while (position < end) {
    const next = nextBoundary(source, position, chunk, end);
    chunks.push({ key: position, start: position, text: source.slice(position, next) });
    position = next;
  }
  return {
    chunks,
    start,
    end,
    hiddenBefore: start,
    unreadChars: Math.max(0, totalChars - end),
    totalChars,
    previousStart: previousBoundary(source, start, chunk),
    manual,
  };
}
