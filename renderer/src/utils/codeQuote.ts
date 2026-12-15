import { MAX_DRAFT_TEXT_LENGTH } from "./composerDraft.ts";
import { fileCategory } from "./fileCatalog.ts";

export const MAX_CODE_QUOTE_CHARS = 8_000;

export interface CodeQuoteSelection {
  path: string;
  text: string;
  startLine: number;
  endLine: number;
  language?: string;
}

export interface CodeLocation {
  startLine: number;
  endLine: number;
}

export interface CodeQuoteReference extends CodeLocation {
  path: string;
  raw: string;
}

export interface FormattedCodeQuote {
  text: string;
  reference: string;
  truncated: boolean;
}

export interface CodeQuoteAppendResult {
  text: string;
  inserted: boolean;
  truncated: boolean;
  reference: string;
}

/** 展示路径不默认暴露本机绝对路径；能识别项目目录时从 src/renderer 等目录开始显示。 */
export function displayCodePath(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+/g, "/").replace(/^\.\/+/u, "");
  if (!normalized) return "代码片段";
  const segments = normalized.split("/").filter(Boolean);
  const absolute = normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized);
  if (!absolute) return segments.join("/") || "代码片段";
  const projectSegment = segments.findIndex(segment =>
    ["src", "renderer", "electron", "common", "test", "tests"].includes(segment));
  if (projectSegment >= 0) return segments.slice(projectSegment).join("/");
  return segments.at(-1) || "代码片段";
}

const MAX_REFERENCE_PATH_LENGTH = 1024;
const MAX_REFERENCE_LINE = 1_000_000;
const MAX_REFERENCE_SPAN = 100_000;

/**
 * 解析对话中的 `相对路径:42`、`相对路径:42–67` 引用。
 * 只接受当前会话可解析的相对文件路径，拒绝绝对路径、URL、越界段和非法行号；
 * 真正的目录边界仍由主进程的会话文件授权再校验一次。
 */
export function parseCodeQuoteReference(value: string): CodeQuoteReference | null {
  const raw = value.trim();
  const match = /^(.*):(\d{1,9})(?:\s*[-–—]\s*(\d{1,9}))?$/u.exec(raw);
  if (!match) return null;
  const rawPath = match[1].replaceAll("\\", "/").replace(/^\.\/+/u, "");
  if (!rawPath || rawPath.length > MAX_REFERENCE_PATH_LENGTH) return null;
  if (rawPath.startsWith("/") || rawPath.startsWith("~") || rawPath.includes("://") ||
      rawPath.includes(":") || /[\x00-\x1f<>"|?*]/u.test(rawPath)) return null;
  const segments = rawPath.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) return null;
  const name = segments.at(-1) ?? "";
  if (!/^[^/]+\.[A-Za-z][A-Za-z0-9]{0,12}$/u.test(name) || fileCategory(name) !== "代码") return null;
  const startLine = Number(match[2]);
  const endLine = Number(match[3] ?? match[2]);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
      startLine < 1 || endLine < startLine || endLine > MAX_REFERENCE_LINE ||
      endLine - startLine > MAX_REFERENCE_SPAN) return null;
  return {
    path: segments.join("/"),
    startLine,
    endLine,
    raw: `${segments.join("/")}:${startLine}${endLine > startLine ? `–${endLine}` : ""}`,
  };
}

export function lineRangeForOffsets(text: string, startOffset: number, endOffset: number): {
  startLine: number;
  endLine: number;
} {
  const start = Math.max(0, Math.min(text.length, Math.floor(startOffset)));
  const end = Math.max(start, Math.min(text.length, Math.floor(endOffset)));
  const lineAt = (offset: number) => {
    let line = 1;
    for (let index = 0; index < offset; index++) {
      if (text.charCodeAt(index) === 10) line++;
    }
    return line;
  };
  return {
    startLine: lineAt(start),
    // 选中整行时通常包含行尾换行，最后一行仍应是实际字符所在行，而不是下一行。
    endLine: lineAt(end > start ? end - 1 : end),
  };
}

function safeLanguage(language: string | undefined): string {
  const value = (language ?? "").trim().toLowerCase();
  return /^[a-z0-9_+.-]{1,24}$/u.test(value) ? value : "";
}

function longestBacktickRun(text: string): number {
  let longest = 0;
  let current = 0;
  for (const char of text) {
    if (char === "`") {
      current++;
      longest = Math.max(longest, current);
    } else {
      current = 0;
    }
  }
  return longest;
}

export function formatCodeQuote(
  selection: CodeQuoteSelection,
  maxChars = MAX_CODE_QUOTE_CHARS,
): FormattedCodeQuote {
  const raw = selection.text.replace(/\r\n?/gu, "\n");
  const limit = Math.max(0, Math.floor(maxChars));
  const truncated = raw.length > limit;
  const snippet = truncated ? raw.slice(0, limit) : raw;
  const fence = "`".repeat(Math.max(3, longestBacktickRun(snippet) + 1));
  const language = safeLanguage(selection.language);
  const path = displayCodePath(selection.path).replaceAll("`", "'");
  const startLine = Math.max(1, Math.floor(selection.startLine));
  const endLine = Math.max(startLine, Math.floor(selection.endLine));
  const reference = `${path}:${startLine}${endLine > startLine ? `–${endLine}` : ""}`;
  const text = [
    `> 引用 \`${reference}\``,
    `${fence}${language}`,
    snippet,
    fence,
    ...(truncated ? ["_（摘录已按长度截断）_"] : []),
  ].join("\n");
  return { text, reference, truncated };
}

/**
 * 把代码引用追加到草稿末尾。优先保留完整短摘录；超长时只裁剪新引用，
 * 不改写用户已有草稿。没有足够空间时拒绝插入，避免静默丢内容。
 */
export function appendCodeQuote(
  existing: string,
  selection: CodeQuoteSelection,
  maxLength = MAX_DRAFT_TEXT_LENGTH,
): CodeQuoteAppendResult {
  const separator = !existing.trim() ? "" : existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  const available = maxLength - existing.length - separator.length;
  if (available < 120) {
    return { text: existing, inserted: false, truncated: false, reference: "" };
  }
  let maxChars = Math.min(MAX_CODE_QUOTE_CHARS, selection.text.length);
  while (maxChars > 0) {
    const formatted = formatCodeQuote(selection, maxChars);
    if (formatted.text.length <= available) {
      return {
        text: existing + separator + formatted.text,
        inserted: true,
        truncated: formatted.truncated,
        reference: formatted.reference,
      };
    }
    const overflow = formatted.text.length - available;
    const next = Math.min(maxChars - 1, maxChars - overflow);
    if (next < 1) break;
    maxChars = next;
  }
  return { text: existing, inserted: false, truncated: false, reference: "" };
}
