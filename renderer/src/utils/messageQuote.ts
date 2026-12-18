import { MAX_DRAFT_TEXT_LENGTH } from "./composerDraft.ts";

export const MAX_MESSAGE_QUOTE_CHARS = 8_000;
export const MESSAGE_QUOTE_FOLLOW_UP_RESERVE = 512;

export interface FormattedMessageQuote {
  text: string;
  truncated: boolean;
}

export interface MessageQuoteAppendResult {
  text: string;
  inserted: boolean;
  truncated: boolean;
}

const FOLLOW_UP_GAP = "\n\n";
const MIN_APPEND_SPACE = 120;

function normalizeSelection(text: string): string {
  return text.replace(/\r\n?/gu, "\n").trim();
}

/** 避免按 UTF-16 长度截断时把 emoji 等代理对切成非法字符。 */
function safeSlice(text: string, end: number): string {
  let safeEnd = Math.max(0, Math.min(text.length, Math.floor(end)));
  if (safeEnd > 0 && safeEnd < text.length) {
    const previous = text.charCodeAt(safeEnd - 1);
    if (previous >= 0xd800 && previous <= 0xdbff) safeEnd--;
  }
  return text.slice(0, safeEnd);
}

export function formatMessageQuote(
  selection: string,
  maxChars = MAX_MESSAGE_QUOTE_CHARS,
): FormattedMessageQuote {
  const normalized = normalizeSelection(selection);
  if (!normalized) return { text: "", truncated: false };
  const limit = Math.max(0, Math.floor(maxChars));
  const truncated = normalized.length > limit;
  const snippet = truncated ? safeSlice(normalized, limit) : normalized;
  const quoted = snippet
    .split("\n")
    .map(line => line.trim() ? `> ${line}` : ">")
    .join("\n");
  const text = [
    "> 引用 Agent 回复",
    ">",
    quoted,
    ...(truncated ? [">", "> _（引用已按长度截断）_"] : []),
  ].join("\n");
  return { text, truncated };
}

/**
 * 把 Agent 回复摘录追加到当前草稿末尾。保留用户已有内容，并为接下来的追问
 * 留出空行和 512 字额度的输入空间；空间不足时拒绝插入，避免追问被草稿上限静默裁掉。
 */
export function appendMessageQuote(
  existing: string,
  selection: string,
  maxLength = MAX_DRAFT_TEXT_LENGTH,
): MessageQuoteAppendResult {
  const normalized = normalizeSelection(selection);
  if (!normalized) return { text: existing, inserted: false, truncated: false };
  const separator = !existing.trim()
    ? ""
    : existing.endsWith("\n\n")
      ? ""
      : existing.endsWith("\n")
        ? "\n"
        : "\n\n";
  const available =
    maxLength - existing.length - separator.length - FOLLOW_UP_GAP.length - MESSAGE_QUOTE_FOLLOW_UP_RESERVE;
  if (available < MIN_APPEND_SPACE) {
    return { text: existing, inserted: false, truncated: false };
  }

  const quoteLimit = Math.min(MAX_MESSAGE_QUOTE_CHARS, normalized.length);
  const fits = (chars: number) => formatMessageQuote(normalized, chars).text.length <= available;
  let fit = fits(quoteLimit);
  let low = 1;
  let high = quoteLimit;
  let chosen = fit ? quoteLimit : 0;
  // 多行引用的格式化长度包含每行前缀，不能按原始长度直接扣减溢出量。
  while (!fit && low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) {
      chosen = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (chosen > 0) {
    // 优先收在完整行边界；只有单行本身超过可容纳范围时才退到字符边界。
    const continuesLine = chosen < normalized.length &&
      normalized[chosen] !== "\n" && normalized[chosen - 1] !== "\n";
    if (continuesLine) {
      const lineBoundary = normalized.lastIndexOf("\n", chosen - 1);
      if (lineBoundary > 0) chosen = lineBoundary;
    }
    const formatted = formatMessageQuote(normalized, chosen);
    if (formatted.text.length <= available) {
      return {
        text: existing + separator + formatted.text + FOLLOW_UP_GAP,
        inserted: true,
        truncated: formatted.truncated,
      };
    }
  }
  return { text: existing, inserted: false, truncated: false };
}
