/**
 * 输入框正文与引用预算评估纯函数（R04）：
 * 区分编辑缓冲、允许发送的长度与持久化额度，绝不静默截断用户输入或切坏 Unicode 代理对。
 */

import { MAX_DRAFT_TEXT_LENGTH, MAX_PERSIST_DRAFT_TEXT_LENGTH } from "./composerDraft.ts";
import { composeMessageWithQuotes, type MessageQuoteBlock } from "./messageQuote.ts";

/** 单条消息允许发送的字符上限（按 UTF-16 代码单元与原有草稿限额对齐）。 */
export const MAX_COMPOSER_SEND_LENGTH = MAX_DRAFT_TEXT_LENGTH;

/** 按 UTF-16 代码单元安全裁切，避免把 emoji 等代理对切成孤立代理单元。 */
export function safeUnicodeSlice(text: string, maxLength: number): string {
  const limit = Math.max(0, Math.floor(maxLength));
  if (text.length <= limit) return text;
  let end = limit;
  if (end > 0 && end < text.length) {
    const previous = text.charCodeAt(end - 1);
    if (previous >= 0xd800 && previous <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

export interface ComposerBudgetStatus {
  /** 完整正文长度（UTF-16 代码单元）。 */
  bodyLength: number;
  /** 组合引用后的完整待发送文本长度。 */
  composedLength: number;
  /** 允许发送的上限。 */
  limit: number;
  /** 超出上限的代码单元数（未超限时为 0）。 */
  overflow: number;
  /** 是否超过发送上限（超限时禁止直接发送/排队/引导）。 */
  overLimit: boolean;
  /** 是否因超过持久化上限而仅保留在内存中。 */
  memoryOnly: boolean;
  /** 若重启或配额降级前曾被截断，记录原始字符长度。 */
  truncatedFromLength: number | null;
  /** 与原始长度相比缺失的字符数。 */
  missingChars: number;
  /** 是否处于截断恢复锁定状态。 */
  truncatedRecovery: boolean;
  /** 综合发送阻断标记（超发送限额或截断恢复未核对）。 */
  sendBlocked: boolean;
}

export function evaluateComposerBudget(
  body: string,
  quotes: readonly MessageQuoteBlock[] = [],
  limit = MAX_COMPOSER_SEND_LENGTH,
  truncatedFromLength: number | null = null,
): ComposerBudgetStatus {
  const bodyLength = body.length;
  const composedLength = composeMessageWithQuotes(body, quotes).length;
  const effectiveLength = Math.max(bodyLength, composedLength);
  const overflow = Math.max(0, effectiveLength - limit);
  const safeTruncated =
    typeof truncatedFromLength === "number" &&
    Number.isFinite(truncatedFromLength) &&
    truncatedFromLength > 0
      ? Math.floor(truncatedFromLength)
      : null;
  // H04：只要存在未核对截断来源长度即保持锁定，不因字数粘贴到等长/超长后自动解除。
  const missingChars = safeTruncated !== null ? Math.max(0, safeTruncated - bodyLength) : 0;
  const truncatedRecovery = safeTruncated !== null;
  const overLimit = overflow > 0;
  return {
    bodyLength,
    composedLength,
    limit,
    overflow,
    overLimit,
    memoryOnly: bodyLength > MAX_PERSIST_DRAFT_TEXT_LENGTH,
    truncatedFromLength: safeTruncated,
    missingChars,
    truncatedRecovery,
    sendBlocked: overLimit || truncatedRecovery,
  };
}

export interface LongTextAttachmentConversion {
  fileName: string;
  content: string;
  byteSize: number;
  /** 建议保留在输入框里的末尾指令（用户确认后可继续编辑再发送）。 */
  suggestedPrompt: string;
}

/**
 * 为超长正文生成「转附件」预览草案：
 * - 完整原文写入 UTF-8 `.txt` 附件，不丢失任何字符；
 * - 提取末尾非空简短行（最多 200 字符）作为建议保留指令。
 */
export function buildLongTextAttachmentConversion(
  text: string,
  now = new Date(),
): LongTextAttachmentConversion {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const fileName = `长指令原文-${stamp}.txt`;
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  const lastLine = lines.at(-1) ?? "";
  const suggestedPrompt = lastLine.length > 0 && lastLine.length <= 200
    ? lastLine
    : "请阅读附件中的完整内容并按其中要求执行。";
  const byteSize = typeof TextEncoder !== "undefined"
    ? new TextEncoder().encode(text).byteLength
    : text.length * 3;
  return {
    fileName,
    content: text,
    byteSize,
    suggestedPrompt,
  };
}
