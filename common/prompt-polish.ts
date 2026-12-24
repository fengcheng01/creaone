import { parseCodeQuoteReference } from './code-reference.ts';

/** 提示词润色预算与上限常数（前后端共用） */
export const PROMPT_POLISH_MAX_DRAFT_CHARS = 12_000;
export const PROMPT_POLISH_MAX_PREV_USER_CHARS = 2_048;
export const PROMPT_POLISH_MAX_PREV_ASSISTANT_CHARS = 4_096;
export const PROMPT_POLISH_MAX_FILES = 32;
export const PROMPT_POLISH_MAX_ATTACHMENTS = 32;
export const PROMPT_POLISH_TIMEOUT_MS = 45_000;

export const PROMPT_POLISH_MAX_FILE_LENGTH = 1_024;
export const PROMPT_POLISH_MAX_ATTACHMENT_NAME_LENGTH = 255;

const MIN_LENGTH_CHECK_CHARS = 30;
const MIN_LENGTH_RATIO = 0.25;
const MAX_LENGTH_RATIO = 4;
const MAX_LENGTH_EXTRA_CHARS = 2_000;

/** 润色输出校验结果 */
export type PolishValidationResult =
  | { ok: true; unchanged: boolean; text: string }
  | { ok: false; reason: string };

/** 按中英文字符混合保守估算 Token 数（非 ASCII 按 1/1.5，ASCII 按 1/4，向上取整）。 */
export function estimatePolishTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

/** 清理路径或引用末尾的常见标点符号。 */
function trimTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?。，；：！？、'"”’）)】\]]+$/gu, '');
}

/**
 * 判断文本中 `@` 字符是否为独立引用前缀（排除邮箱地址如 `user@example.com`）。
 */
function isStandaloneMentionStart(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  return !/[A-Za-z0-9._%+-]/u.test(prev);
}

/**
 * 抽取草稿中的 `@` 引用路径与 `path:line` 代码文件路径（去重、限 32 项、单项 <= 1024 字符）。
 * 仅返回路径字符串，绝不读取文件内容。
 */
export function extractDraftFileMentions(draft: string): string[] {
  if (!draft) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  const push = (value: string) => {
    const cleaned = value.trim();
    if (!cleaned || cleaned.length > PROMPT_POLISH_MAX_FILE_LENGTH || /[\r\n\0]/u.test(cleaned)) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    results.push(cleaned);
  };

  // 1. 抽取 `@路径` 引用（排除邮箱）
  const mentionPattern = /@([^\s`"'<>()[\]{}]+)/gu;
  for (const match of draft.matchAll(mentionPattern)) {
    const idx = match.index ?? 0;
    if (!isStandaloneMentionStart(draft, idx)) continue;
    const rawTarget = trimTrailingPunctuation(match[1] ?? '');
    if (!rawTarget) continue;
    const parsedCode = parseCodeQuoteReference(rawTarget);
    push(parsedCode ? parsedCode.path : rawTarget);
    if (results.length >= PROMPT_POLISH_MAX_FILES) return results;
  }

  // 2. 抽取 `相对路径:行号` / `相对路径:行号-行号` 代码引用
  const codeRefPattern = /[A-Za-z0-9_./\\-]+\.[A-Za-z][A-Za-z0-9]{0,12}:\d{1,9}(?:\s*[-–—]\s*\d{1,9})?/gu;
  for (const match of draft.matchAll(codeRefPattern)) {
    const candidate = trimTrailingPunctuation(match[0] ?? '');
    const parsed = parseCodeQuoteReference(candidate);
    if (parsed) {
      push(parsed.path);
      if (results.length >= PROMPT_POLISH_MAX_FILES) return results;
    }
  }

  return results;
}

/**
 * 清洗上一轮助手可见回复：剔除 `<think>`、`<analysis>`、`<details>` 内部或折叠块，
 * 压缩多余空行并按上限截断头部 `PROMPT_POLISH_MAX_PREV_ASSISTANT_CHARS` 字符。
 */
export function sanitizePreviousAssistantText(content: string): string {
  if (!content) return '';
  let cleaned = content
    .replace(/\0/gu, '')
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/giu, '')
    .replace(/<analysis\b[^>]*>[\s\S]*?<\/analysis>/giu, '')
    .replace(/<details\b[^>]*>[\s\S]*?<\/details>/giu, '')
    .replace(/\r\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  if (cleaned.length > PROMPT_POLISH_MAX_PREV_ASSISTANT_CHARS) {
    cleaned = cleaned.slice(0, PROMPT_POLISH_MAX_PREV_ASSISTANT_CHARS);
  }
  return cleaned;
}

/**
 * 剥离三反引号代码围栏块，便于抽取行内反引号片段时跳过多行代码块。
 */
function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/gu, ' ');
}

/**
 * 判断整段文本是否本身就是一个完整的代码围栏块（允许首尾空白）。
 */
function isSingleCodeFenceBlock(text: string): boolean {
  const trimmed = text.trim();
  const match = /^```[^\n]*\n[\s\S]*\n```$/u.exec(trimmed);
  if (!match) return false;
  // 若中间出现了闭合的 ``` 再开启新块，则不是单块代码围栏
  const inner = trimmed.slice(trimmed.indexOf('\n') + 1, trimmed.length - 3);
  return !inner.includes('```');
}

/**
 * 从原文抽取必须完整保留的关键字面量列表：
 * - `@` 引用
 * - 代码行号引用（`path:line` / `path:start-end`）
 * - URL 链接
 * - 行内反引号片段
 * - 显式携带的 `explicitFiles` 路径（仅限原本出现在原文中的）
 * - API 路由路径片段（如 `/composer/polish`）
 * - 语义版本号（如 `v1.2.10`）
 */
export function extractPreservedLiterals(draft: string, explicitFiles?: readonly string[]): string[] {
  if (!draft) return [];
  const literals: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const item = value.trim();
    if (!item || seen.has(item)) return;
    seen.add(item);
    literals.push(item);
  };

  // 1. `@` 引用（保留完整 `@token`，避免模型丢弃或改写）
  const mentionPattern = /@([^\s`"'<>()[\]{}]+)/gu;
  for (const match of draft.matchAll(mentionPattern)) {
    const idx = match.index ?? 0;
    if (!isStandaloneMentionStart(draft, idx)) continue;
    const raw = trimTrailingPunctuation(match[1] ?? '');
    if (raw) add(`@${raw}`);
  }

  // 2. URL 链接
  const urlPattern = /https?:\/\/[^\s`"'<>()[\]{}]+/giu;
  for (const match of draft.matchAll(urlPattern)) {
    const url = trimTrailingPunctuation(match[0] ?? '');
    if (url) add(url);
  }

  // 3. 代码行号引用（复用 parseCodeQuoteReference 验证合法性，保留原文写法）
  const codeRefPattern = /[A-Za-z0-9_./\\-]+\.[A-Za-z][A-Za-z0-9]{0,12}:\d{1,9}(?:\s*[-–—]\s*\d{1,9})?/gu;
  for (const match of draft.matchAll(codeRefPattern)) {
    const token = trimTrailingPunctuation(match[0] ?? '');
    // 跳过 URL 端口或协议里的片段
    const idx = match.index ?? 0;
    const prefix = draft.slice(Math.max(0, idx - 8), idx);
    if (/https?:\/\/$/iu.test(prefix)) continue;
    if (parseCodeQuoteReference(token)) {
      add(token);
    }
  }

  // 4. 行内反引号片段（跳过三反引号围栏块）
  const withoutFences = stripFencedCodeBlocks(draft);
  const inlineCodePattern = /`([^`\r\n]+)`/gu;
  for (const match of withoutFences.matchAll(inlineCodePattern)) {
    const inner = (match[1] ?? '').trim();
    if (inner) add(inner);
  }

  // 5. 显式传入的 files 路径（仅校验原文里实际出现的）
  if (explicitFiles?.length) {
    for (const file of explicitFiles) {
      const normalized = file.trim();
      if (normalized && draft.includes(normalized)) {
        add(normalized);
      }
    }
  }

  // 6. API 路由片段（如 `/composer/polish`、`/api/v1/sessions`），排除 URL 内路径重复抓取
  const withoutUrls = draft.replace(/https?:\/\/[^\s`"'<>()[\]{}]+/giu, ' ');
  const routePattern = /(?:^|[\s`"'(（\[])(\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/gu;
  for (const match of withoutUrls.matchAll(routePattern)) {
    const route = trimTrailingPunctuation(match[1] ?? '');
    // 排除纯数字日期片段（如 /2026/12）
    if (route && !/^\/\d+(?:\/\d+)+$/u.test(route)) {
      add(route);
    }
  }

  // 7. 语义版本号（如 `v1.2.10` 或 `1.3.9`）
  const versionPattern = /(?:^|[\s`"'(（\[])(v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/gu;
  for (const match of withoutUrls.matchAll(versionPattern)) {
    const ver = match[1] ?? '';
    if (ver) add(ver);
  }

  return literals;
}

/**
 * 转义正则表达式特殊字符，用于安全构造字面量匹配。
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * 校验润色输出是否纯净、完整保留关键字面量且未发生异常长度变化或引用伪造。
 */
export function validatePolishedOutput(
  original: string,
  polished: string,
  options?: { files?: readonly string[]; attachments?: readonly string[] },
): PolishValidationResult {
  if (typeof polished !== 'string') {
    return { ok: false, reason: '模型返回内容格式无效，已保留原草稿' };
  }
  if (polished.includes('\0')) {
    return { ok: false, reason: '模型返回内容包含非法控制字符，已保留原草稿' };
  }

  const trimmedOriginal = original.trim();
  const trimmedPolished = polished.trim();

  if (!trimmedPolished) {
    return { ok: false, reason: '模型返回为空，已保留原草稿' };
  }

  // 拒绝思考或分析标签泄漏
  if (/<\/?(?:think|analysis)\b/iu.test(trimmedPolished)) {
    return { ok: false, reason: '模型返回包含思考标签内容，已保留原草稿' };
  }

  // 原文非单块代码围栏时，拒绝整体被代码围栏包裹
  if (!isSingleCodeFenceBlock(trimmedOriginal) && isSingleCodeFenceBlock(trimmedPolished)) {
    return { ok: false, reason: '模型返回被代码围栏整体包裹，已保留原草稿' };
  }

  // 若与原文完全一致，判定为无需修改（skip 异常长度校验）
  if (trimmedPolished === trimmedOriginal) {
    return { ok: true, unchanged: true, text: original };
  }

  // 异常长度保护（仅对非极短文本生效）
  if (trimmedOriginal.length >= MIN_LENGTH_CHECK_CHARS) {
    const minLen = Math.floor(trimmedOriginal.length * MIN_LENGTH_RATIO);
    const maxLen = Math.max(
      Math.ceil(trimmedOriginal.length * MAX_LENGTH_RATIO),
      trimmedOriginal.length + MAX_LENGTH_EXTRA_CHARS,
    );
    if (trimmedPolished.length < minLen) {
      return { ok: false, reason: '润色结果被过度删减，已保留原草稿' };
    }
    if (trimmedPolished.length > maxLen) {
      return { ok: false, reason: '润色结果异常偏长，已保留原草稿' };
    }
  }

  // 关键字面量保留校验
  const literals = extractPreservedLiterals(original, options?.files);
  for (const literal of literals) {
    if (!trimmedPolished.includes(literal)) {
      return { ok: false, reason: `返回结果丢失了 ${literal}，已保留原草稿` };
    }
  }

  // 附件名防护：不得将未以 `@` 引用的附件文件名擅自改写成新的 `@附件名`
  if (options?.attachments?.length) {
    for (const rawName of options.attachments) {
      const name = rawName.trim();
      if (!name) continue;
      const mention = `@${name}`;
      const mentionPattern = new RegExp(`(?:^|[^A-Za-z0-9._%+-])${escapeRegExp(mention)}(?=$|[\\s\`"'<>()\\[\\]{}.,;:!?。，；：！？、）)】])`, 'u');
      if (!mentionPattern.test(original) && mentionPattern.test(trimmedPolished)) {
        return { ok: false, reason: `返回结果擅自新增了引用 ${mention}，已保留原草稿` };
      }
    }
  }

  return { ok: true, unchanged: false, text: trimmedPolished };
}
