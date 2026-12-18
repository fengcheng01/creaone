import {
  MAX_COMPOSER_REPLY_QUOTES,
  MAX_DRAFT_QUOTE_CHARS,
  MAX_DRAFT_TEXT_LENGTH
} from "./composerDraft.ts";

export const MAX_MESSAGE_QUOTE_CHARS = MAX_DRAFT_QUOTE_CHARS;
export const MESSAGE_QUOTE_FOLLOW_UP_RESERVE = 512;

export interface FormattedMessageQuote {
  text: string;
  truncated: boolean;
}

export interface MessageQuoteBlock {
  text: string;
  truncated: boolean;
}

export interface MessageQuoteAppendResult {
  text: string;
  inserted: boolean;
  truncated: boolean;
}

export interface ComposerReplyQuoteFitResult {
  inserted: boolean;
  text: string;
  truncated: boolean;
  reason?: "empty" | "quote-limit" | "draft-full";
}

export interface ParsedMessageQuoteContent {
  quotes: MessageQuoteBlock[];
  body: string;
}

const FOLLOW_UP_GAP = "\n\n";
const MIN_APPEND_SPACE = 120;
const MESSAGE_QUOTE_TITLE = "> 引用 Agent 回复";
const MESSAGE_QUOTE_TRUNCATED_LINE = "> _（引用已按长度截断）_";
const MESSAGE_QUOTE_LEGACY_MARKER = MESSAGE_QUOTE_TRUNCATED_LINE.slice(2);
const MESSAGE_QUOTE_VERSION = "<!-- creaone-quote:v1 -->";
const MESSAGE_QUOTE_VERSION_LINE = `> ${MESSAGE_QUOTE_VERSION}`;
const MESSAGE_QUOTE_METADATA = "<!-- creaone-quote:truncated:v1 引用已按长度截断 -->";
const MESSAGE_QUOTE_METADATA_LINE = `> ${MESSAGE_QUOTE_METADATA}`;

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

/**
 * 新格式用独立元数据行说明截断，避免正文里恰好出现旧提示文字时被误删。
 * 正文中本来就长得像元数据的行统一多转义一个反斜杠；解析时再还原一次。
 */
function isEscapableQuoteMarker(line: string) {
  return [MESSAGE_QUOTE_METADATA, MESSAGE_QUOTE_LEGACY_MARKER].some(marker => {
    if (!line.endsWith(marker)) return false;
    const prefix = line.slice(0, -marker.length);
    return prefix.length === 0 || /^\\+$/u.test(prefix);
  });
}

function escapeQuoteLine(line: string) {
  return isEscapableQuoteMarker(line) ? `\\${line}` : line;
}

function unescapeQuoteLine(line: string) {
  return line.startsWith("\\") && isEscapableQuoteMarker(line) ? line.slice(1) : line;
}

function formatQuoteText(
  normalized: string,
  limit: number,
  forceTruncated = false,
): FormattedMessageQuote {
  const truncated = forceTruncated || normalized.length > limit;
  const sliced = normalized.length > limit ? safeSlice(normalized, limit) : normalized;
  const snippet = truncated ? sliced.replace(/\n+$/u, "") : sliced;
  const quoted = snippet
    .split("\n")
    .map(line => {
      if (!line.trim()) return ">";
      return `> ${escapeQuoteLine(line)}`;
    })
    .join("\n");
  return {
    text: [
      MESSAGE_QUOTE_TITLE,
      MESSAGE_QUOTE_VERSION_LINE,
      ...(truncated ? [MESSAGE_QUOTE_METADATA_LINE] : []),
      ">",
      quoted,
    ].join("\n"),
    truncated,
  };
}

export function formatMessageQuote(
  selection: string,
  maxChars = MAX_MESSAGE_QUOTE_CHARS,
): FormattedMessageQuote {
  const normalized = normalizeSelection(selection);
  if (!normalized) return { text: "", truncated: false };
  const limit = Math.max(0, Math.floor(maxChars));
  return formatQuoteText(normalized, limit);
}

/** 把输入框中的结构化引用还原为可存档的 Markdown 引用块。 */
function formatComposerReplyQuote(quote: MessageQuoteBlock): string {
  const normalized = normalizeSelection(quote.text);
  if (!normalized) return "";
  return formatQuoteText(normalized, MAX_MESSAGE_QUOTE_CHARS, quote.truncated).text;
}

/** 把输入框里的引用卡片与追问正文组合成后端兼容的消息文本。 */
export function composeMessageWithQuotes(
  body: string,
  quotes: readonly MessageQuoteBlock[],
): string {
  const blocks = quotes
    .map(formatComposerReplyQuote)
    .filter(Boolean);
  const normalizedBody = body.trim();
  return [...blocks, ...(normalizedBody ? [normalizedBody] : [])].join("\n\n");
}

/**
 * 在发送前为引用卡片寻找可容纳的最长摘录。引用不占 textarea 的正文额度，
 * 但仍共用 20,000 字消息草稿范围，并保留 512 字供用户继续输入追问。
 */
export function fitComposerReplyQuote(
  existingBody: string,
  existingQuotes: readonly MessageQuoteBlock[],
  selection: string,
  maxLength = MAX_DRAFT_TEXT_LENGTH,
): ComposerReplyQuoteFitResult {
  const normalized = normalizeSelection(selection);
  if (!normalized) return { inserted: false, text: "", truncated: false, reason: "empty" };
  if (existingQuotes.length >= MAX_COMPOSER_REPLY_QUOTES) {
    return { inserted: false, text: "", truncated: false, reason: "quote-limit" };
  }

  const limit = Math.min(MAX_MESSAGE_QUOTE_CHARS, normalized.length);
  const maxComposedLength = Math.max(0, maxLength - MESSAGE_QUOTE_FOLLOW_UP_RESERVE);
  const baseLength = composeMessageWithQuotes(existingBody, existingQuotes).length;
  const separator = baseLength > 0 ? FOLLOW_UP_GAP.length : 0;
  if (maxComposedLength - baseLength - separator < MIN_APPEND_SPACE) {
    return { inserted: false, text: "", truncated: false, reason: "draft-full" };
  }

  const fullCandidate: MessageQuoteBlock = { text: normalized, truncated: false };
  if (normalized.length <= limit &&
      composeMessageWithQuotes(existingBody, [...existingQuotes, fullCandidate]).length <=
        maxComposedLength) {
    return { inserted: true, text: normalized, truncated: false };
  }

  const fits = (chars: number) => {
    const snippet = safeSlice(normalized, chars);
    const candidate: MessageQuoteBlock = {
      text: snippet,
      truncated: chars < normalized.length
    };
    return composeMessageWithQuotes(existingBody, [...existingQuotes, candidate]).length <=
      maxComposedLength;
  };

  let chosen = 0;
  let low = 1;
  let high = limit;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) {
      chosen = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (chosen <= 0) {
    return { inserted: false, text: "", truncated: false, reason: "draft-full" };
  }

  const continuesLine = chosen < normalized.length &&
    normalized[chosen] !== "\n" && normalized[chosen - 1] !== "\n";
  if (continuesLine) {
    const lineBoundary = normalized.lastIndexOf("\n", chosen - 1);
    if (lineBoundary > 0) chosen = lineBoundary;
  }
  const text = safeSlice(normalized, chosen);
  return {
    inserted: true,
    text,
    truncated: chosen < normalized.length
  };
}

/** 从已发送消息中拆出结构化引用块，供用户消息气泡按卡片显示。 */
export function parseMessageQuoteBlocks(content: string): ParsedMessageQuoteContent {
  const normalized = content.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  const quotes: MessageQuoteBlock[] = [];
  let cursor = 0;

  while (cursor < lines.length && lines[cursor].trim().length === 0) cursor += 1;
  while (cursor < lines.length && lines[cursor].trim() === MESSAGE_QUOTE_TITLE) {
    let candidate = cursor + 1;
    let versioned = false;
    if (candidate < lines.length && lines[candidate].trim() === MESSAGE_QUOTE_VERSION_LINE) {
      versioned = true;
      candidate += 1;
    }
    let truncated = false;
    if (candidate < lines.length && lines[candidate].trim() === MESSAGE_QUOTE_METADATA_LINE) {
      truncated = true;
      candidate += 1;
    }
    if (candidate < lines.length && lines[candidate].trim() === ">") candidate += 1;
    const quotedLines: string[] = [];
    while (candidate < lines.length && lines[candidate].startsWith(">")) {
      const line = lines[candidate];
      quotedLines.push(line === ">" ? "" : line.startsWith("> ") ? line.slice(2) : line.slice(1));
      candidate += 1;
    }
    while (quotedLines.at(-1) === "") quotedLines.pop();
    // 未带版本且没有明确截断元数据的旧引用一律按原始正文解析。旧版截断标记
    // 与用户原文可能完全相同，不能为了显示“已截断”而改掉历史内容。
    const text = quotedLines
      .map(line => versioned || truncated ? unescapeQuoteLine(line) : line)
      .join("\n")
      .trim();
    if (!text) break;
    quotes.push({ text, truncated });
    cursor = candidate;

    let lookahead = cursor;
    while (lookahead < lines.length && lines[lookahead].trim().length === 0) lookahead += 1;
    if (lines[lookahead]?.trim() === MESSAGE_QUOTE_TITLE) {
      cursor = lookahead;
    } else {
      break;
    }
  }

  if (quotes.length === 0) return { quotes: [], body: content };
  while (cursor < lines.length && lines[cursor].trim().length === 0) cursor += 1;
  return {
    quotes,
    body: lines.slice(cursor).join("\n").trim()
  };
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
