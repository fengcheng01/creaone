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
  | { ok: true; unchanged: boolean; text: string; requiresConfirmation?: boolean; confirmationReason?: string }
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

/** 判断文本中 `@` 字符是否为独立引用前缀（排除邮箱地址如 `user@example.com`）。 */
function isStandaloneMentionStart(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1];
  return !/[A-Za-z0-9._%+-]/u.test(prev);
}

/** 抽取草稿中的 `@` 引用路径与 `path:line` 代码文件路径（去重、限 32 项、单项 <= 1024 字符）。 */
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
 * 判断草稿是否确实需要读取项目目录与技术栈概览（按需加入）：
 * - 对「帮我写英文文案」「把这段邮件改正式一点」等通用文字请求直接跳过扫盘；
 * - 仅当存在显式文件引用、路径/代码/命令或明确开发工程术语时才加入项目上下文。
 */
export function shouldIncludeProjectContext(draft: string, files?: readonly string[]): boolean {
  if (files && files.length > 0) return true;
  if (!draft || !draft.trim()) return false;
  if (/```|`[^`\r\n]+`|@[^\s`"'<>()[\]{}]+/u.test(draft)) {
    if (/@[^\s`"'<>()[\]{}]+/u.test(draft)) {
      const hasStandaloneMention = [...draft.matchAll(/@([^\s`"'<>()[\]{}]+)/gu)]
        .some(match => isStandaloneMentionStart(draft, match.index ?? 0));
      if (hasStandaloneMention) return true;
    } else {
      return true;
    }
  }
  if (/[A-Za-z]:[\\/][^\s"'<>|*?]+/u.test(draft)) return true;
  if (/\b[\w.-]+\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|cs|cpp|c|h|json|ya?ml|toml|sql|css|scss|html?|sh|md)\b/iu.test(draft)) return true;
  if (/(?:^|[\s`"'(（\[])(?:\.\/|\.\.\/|\/)?(?:src|renderer|electron|common|packages|apps|test|tests|scripts|docs)\/[^\s`"')）\]]+/iu.test(draft)) return true;
  if (/(?:代码|源码|仓库|项目|工程|模块|组件|接口|路由|后端|前端|渲染|主进程|数据库|表结构|迁移|契约|类型|单测|单元测试|集成测试|构建|打包|编译|依赖|脚本|报错|堆栈|超时|并发|竞态|回调|状态机|重构|调试|排查|实现|修复|提交|分支|合并|回归|输入舱|工作台|模型服务)/u.test(draft)) {
    return true;
  }
  if (/\b(?:repo|repository|codebase|project|module|component|api|endpoint|route|backend|frontend|database|sqlite|schema|migration|contract|typecheck|eslint|lint|build|bundle|compile|dependency|script|stack|trace|timeout|concurrency|refactor|debug|commit|branch|merge|test|tests|vitest|pytest|cargo|maven|gradle|npm|pnpm|yarn|electron|react|vite|node|typescript)\b/iu.test(draft)) {
    return true;
  }
  return false;
}

const OBVIOUS_CREDENTIAL_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '私钥内容', pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/u },
  { label: 'API Key（OpenAI / Anthropic）', pattern: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/u },
  { label: 'GitHub Token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/u },
  { label: 'Slack Token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/u },
  { label: 'AWS Access Key', pattern: /\bAKIA[0-9A-Z]{16}\b/u },
  { label: 'Google API Key', pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/u },
  { label: 'Bearer 令牌', pattern: /\bBearer[ \t]+[A-Za-z0-9._~+/-]{20,}=*\b/iu },
  { label: '带密码的连接串', pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|amqp|https?):\/\/[^\s:/@]+:[^\s/@]{4,}@[^\s/]+/iu },
];

const PLACEHOLDER_SECRET_VALUE = /^(?:\$[A-Za-z_{]|process\.env\.|import\.meta\.env\.|<[^>]+>|\{\{[^}]+\}\}|\[已隐藏\]|\*{3,}|x{4,}|your[_-]|example|placeholder|changeme|replace[_-]|dummy|fake[_-]|test[_-])/iu;
const ASSIGNED_SECRET_PATTERN = /(?:^|[\s,{;])["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|password|passwd|secret)["']?\s*[:=]\s*["']?([^\s"',;}]{12,})["']?/giu;

/** 检测草稿中是否包含明显凭据或密钥（返回类别名，绝不返回凭据原文）。 */
export function detectObviousDraftCredentials(draft: string): string | null {
  if (!draft) return null;
  for (const { label, pattern } of OBVIOUS_CREDENTIAL_PATTERNS) {
    if (pattern.test(draft)) return label;
  }
  for (const match of draft.matchAll(ASSIGNED_SECRET_PATTERN)) {
    const value = (match[1] ?? '').trim();
    if (!value || PLACEHOLDER_SECRET_VALUE.test(value)) continue;
    const classes = Number(/[a-z]/u.test(value)) + Number(/[A-Z]/u.test(value))
      + Number(/\d/u.test(value)) + Number(/[_+/=-]/u.test(value));
    if (classes >= 2 && value.length >= 12) {
      return '密钥/口令赋值';
    }
  }
  return null;
}

/** 清洗上一轮助手可见回复：剔除 `<think>`、`<analysis>`、`<details>` 块并截断前 4096 字符。 */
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

/** 抽取所有完整三反引号代码块（按出现顺序保留原文）。 */
function extractFencedCodeBlocks(text: string): string[] {
  return [...text.matchAll(/```[\s\S]*?```/gu)].map(match => match[0]);
}

/** 剥离三反引号代码围栏块，便于抽取行内片段时跳过多行代码块。 */
function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/gu, ' ');
}

/** 判断整段文本是否本身就是一个完整的代码围栏块（允许首尾空白）。 */
function isSingleCodeFenceBlock(text: string): boolean {
  const trimmed = text.trim();
  const match = /^```[^\n]*\n[\s\S]*\n```$/u.exec(trimmed);
  if (!match) return false;
  const inner = trimmed.slice(trimmed.indexOf('\n') + 1, trimmed.length - 3);
  return !inner.includes('```');
}

function addCount(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

/** 转义正则表达式特殊字符，用于安全构造字面量匹配。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * 完整字面量边界匹配（杜绝子串误放行，如 `v1.2.10` 不得匹配 `v1.2.100`，`45s` 不得匹配 `145s`）。
 */
export function containsLiteralWithBoundary(text: string, literal: string): boolean {
  if (!literal) return true;
  const isVersion = /^v?\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.-]+)?$/u.test(literal);
  const isWinOrUncPath = /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(literal);
  const isPosixRoute = /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/u.test(literal);

  let prefix = '';
  let suffix = '';

  if (isVersion) {
    prefix = '(?<![A-Za-z0-9_.])';
    suffix = '(?![A-Za-z0-9._-])';
  } else if (isWinOrUncPath) {
    prefix = '(?<![A-Za-z0-9_])';
    suffix = '(?![A-Za-z0-9_./\\\\-])';
  } else if (isPosixRoute) {
    prefix = '(?<![A-Za-z0-9_./-])';
    suffix = '(?![A-Za-z0-9_./-])';
  } else {
    const first = literal[0] ?? '';
    const last = literal[literal.length - 1] ?? '';
    if (/[A-Za-z0-9_]/u.test(first)) prefix = '(?<![A-Za-z0-9_])';
    if (/[A-Za-z0-9_]/u.test(last)) suffix = '(?![A-Za-z0-9_])';
  }

  const pattern = new RegExp(`${prefix}${escapeRegExp(literal)}${suffix}`, 'u');
  return pattern.test(text);
}

/** 抽取 `@引用` 与 `path:line` 引用的多重集合（用于核对完整集合、防丢失/凭空新增/重复）。 */
export function extractReferenceMultiset(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const withoutFences = stripFencedCodeBlocks(text);

  const mentionPattern = /@([^\s`"'<>()[\]{}]+)/gu;
  for (const match of withoutFences.matchAll(mentionPattern)) {
    const idx = match.index ?? 0;
    if (!isStandaloneMentionStart(withoutFences, idx)) continue;
    const raw = trimTrailingPunctuation(match[1] ?? '');
    if (raw) addCount(counts, `@${raw}`);
  }

  const codeRefPattern = /[A-Za-z0-9_./\\-]+\.[A-Za-z][A-Za-z0-9]{0,12}:\d{1,9}(?:\s*[-–—]\s*\d{1,9})?/gu;
  for (const match of withoutFences.matchAll(codeRefPattern)) {
    const token = trimTrailingPunctuation(match[0] ?? '');
    const idx = match.index ?? 0;
    const prefix = withoutFences.slice(Math.max(0, idx - 8), idx);
    if (/https?:\/\/$/iu.test(prefix)) continue;
    if (parseCodeQuoteReference(token)) {
      addCount(counts, token);
    }
  }

  return counts;
}

/** 抽取数值 + 单位字面量（取消中文前导限制，确保「超时45s」「最大320px」等均可精确抽取）。 */
function extractNumericUnits(text: string): Array<{ raw: string; number: string; unit: string }> {
  const results: Array<{ raw: string; number: string; unit: string }> = [];
  const seen = new Set<string>();
  const pattern = /(?<![A-Za-z0-9_.,])(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*(ms|s|sec|min|m|h|hr|px|rem|em|pt|%|KB|MB|GB|TB|B|KiB|MiB|GiB|tok(?:en)?s?|字符|字节|秒|毫秒|分钟|小时|天|层|次|项|条|个|页|行|倍)(?![A-Za-z0-9_])/gu;
  for (const match of text.matchAll(pattern)) {
    const num = match[1] ?? '';
    const unit = match[2] ?? '';
    const key = `${num}|${unit}`;
    if (!num || !unit || seen.has(key)) continue;
    seen.add(key);
    results.push({ raw: `${num}${unit}`, number: num, unit });
  }
  return results;
}

/** 核对数值单位是否完整保留（强制前后双边界，拦截 45s → 145s、45s → 45s0、超时45s → 超时60s）。 */
function containsNumericUnit(text: string, item: { number: string; unit: string }): boolean {
  const numPattern = escapeRegExp(item.number);
  const unitPattern = escapeRegExp(item.unit);
  const re = new RegExp(`(?<![A-Za-z0-9_.,])${numPattern}\\s?${unitPattern}(?![A-Za-z0-9_])`, 'u');
  return re.test(text);
}

/** 抽取 Windows 盘符与 UNC 路径（支持引号/反引号包裹及常见未加引号含空格路径；先排除 URL）。 */
function extractWindowsPaths(text: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const sanitized = text.replace(/https?:\/\/[^\s`"'<>()[\]{}]+/giu, ' ');
  const push = (raw: string) => {
    const cleaned = trimTrailingPunctuation(raw.trim());
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      results.push(cleaned);
    }
  };

  // 1. 优先抽取双引号、单引号或反引号内完整 Windows / UNC 路径（允许内部空格）
  const quotedPattern = /["'`]((?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._-]+\\)[^"'`\r\n<>|*?]+)["'`]/gu;
  for (const match of sanitized.matchAll(quotedPattern)) {
    push(match[1] ?? '');
  }

  // 2. 抽取裸写的含空格 Windows 路径（必须以明确文件扩展名结尾，防止吞噬后续中文/英文句子）
  const bareSpacedPattern = /(?<![A-Za-z0-9_])(?:[A-Za-z]:\\|\\\\[A-Za-z0-9._-]+\\)(?:[^\\/:*?"<>|\r\n，。；：！？]+\\)+[^\\/:*?"<>|\r\n，。；：！？]+\.[A-Za-z0-9]{1,10}(?=$|[\s`"'<>()[\]{}，。；：！？、）)】\]])/gu;
  for (const match of sanitized.matchAll(bareSpacedPattern)) {
    push(match[0] ?? '');
  }

  // 3. 抽取不含空格的常规 Windows 盘符或 UNC 路径
  const compactPattern = /(?<![A-Za-z0-9_])(?:[A-Za-z]:[\\/][^\s`"'<>|*?，。；：！？、）)】\]]+|\\\\[A-Za-z0-9._-]+\\[^\s`"'<>|*?，。；：！？、）)】\]]+)/gu;
  for (const match of sanitized.matchAll(compactPattern)) {
    const candidate = trimTrailingPunctuation(match[0] ?? '');
    // 若已被某个更长的含空格路径完整包含，则不重复加入前缀片段
    if (candidate && !results.some(existing => existing !== candidate && existing.includes(candidate))) {
      push(candidate);
    }
  }

  return results;
}

/** 抽取原文中的明确命令行片段（含反引号外裸写的常见 CLI 命令）。 */
function extractExplicitCommands(text: string): string[] {
  const commands: string[] = [];
  const seen = new Set<string>();
  const withoutFences = stripFencedCodeBlocks(text);
  const commandPattern = /(?:^|[\s`"'(（\[；;])((?:npm\s+(?:run|test|install|ci|exec|prefix)\b|pnpm\s+(?:run|test|install|exec)\b|yarn\s+(?:run|test|install)\b|git\s+(?:status|diff|log|checkout|switch|branch|commit|push|pull|merge|rebase|worktree|add|reset|revert|stash)\b|node\s+--test\b|pytest\b|cargo\s+(?:test|build|check|clippy)\b|go\s+(?:test|build|vet|run)\b|mvn\s+(?:test|package|verify|compile)\b)[^\r\n`"'。，；！？]*)/gu;
  for (const match of withoutFences.matchAll(commandPattern)) {
    const raw = (match[1] ?? '')
      .split(/[\u4e00-\u9fff）)】\]]/u)[0]
      .trim()
      .replace(/[.,;:!?]+$/u, '');
    if (raw && !seen.has(raw)) {
      seen.add(raw);
      commands.push(raw);
    }
  }
  return commands;
}

/**
 * 从原文抽取必须完整保留的关键字面量列表。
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

  const withoutFences = stripFencedCodeBlocks(draft);

  // 1. `@` 引用
  const mentionPattern = /@([^\s`"'<>()[\]{}]+)/gu;
  for (const match of withoutFences.matchAll(mentionPattern)) {
    const idx = match.index ?? 0;
    if (!isStandaloneMentionStart(withoutFences, idx)) continue;
    const raw = trimTrailingPunctuation(match[1] ?? '');
    if (raw) add(`@${raw}`);
  }

  // 2. URL 链接
  const urlPattern = /https?:\/\/[^\s`"'<>()[\]{}]+/giu;
  for (const match of withoutFences.matchAll(urlPattern)) {
    const url = trimTrailingPunctuation(match[0] ?? '');
    if (url) add(url);
  }

  // 3. Windows 盘符路径与 UNC 路径（支持含空格路径）
  for (const winPath of extractWindowsPaths(withoutFences)) {
    add(winPath);
  }

  // 4. 代码行号引用
  const codeRefPattern = /[A-Za-z0-9_./\\-]+\.[A-Za-z][A-Za-z0-9]{0,12}:\d{1,9}(?:\s*[-–—]\s*\d{1,9})?/gu;
  for (const match of withoutFences.matchAll(codeRefPattern)) {
    const token = trimTrailingPunctuation(match[0] ?? '');
    const idx = match.index ?? 0;
    const prefix = withoutFences.slice(Math.max(0, idx - 8), idx);
    if (/https?:\/\/$/iu.test(prefix)) continue;
    if (parseCodeQuoteReference(token)) {
      add(token);
    }
  }

  // 5. 行内反引号片段
  const inlineCodePattern = /`([^`\r\n]+)`/gu;
  for (const match of withoutFences.matchAll(inlineCodePattern)) {
    const inner = (match[1] ?? '').trim();
    if (inner) add(inner);
  }

  // 6. 显式传入的 files 路径（仅校验原文里实际出现的）
  if (explicitFiles?.length) {
    for (const file of explicitFiles) {
      const normalized = file.trim();
      if (normalized && withoutFences.includes(normalized)) {
        add(normalized);
      }
    }
  }

  // 7. API 路由片段（排除 URL 内路径与 Windows 路径）
  const withoutUrls = withoutFences.replace(/https?:\/\/[^\s`"'<>()[\]{}]+/giu, ' ');
  const routePattern = /(?:^|[\s`"'(（\[])(\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/gu;
  for (const match of withoutUrls.matchAll(routePattern)) {
    const route = trimTrailingPunctuation(match[1] ?? '');
    if (route && !/^\/\d+(?:\/\d+)+$/u.test(route)) {
      add(route);
    }
  }

  // 8. 版本号（覆盖 v1.2.10、1.3.9、v2.4、v1.2.10-beta.1）
  const versionPattern = /(?<![A-Za-z0-9_.])(v\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.-]+)?|\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)(?![A-Za-z0-9._-])/gu;
  for (const match of withoutUrls.matchAll(versionPattern)) {
    const ver = match[1] ?? '';
    if (ver) add(ver);
  }

  // 9. 明确命令行片段
  for (const cmd of extractExplicitCommands(withoutFences)) {
    add(cmd);
  }

  return literals;
}

export type ProhibitionConstraint =
  | 'no_modify'
  | 'no_commit'
  | 'no_push'
  | 'no_merge'
  | 'no_publish_release'
  | 'no_delete';

const PROHIBITION_PATTERNS: ReadonlyArray<{ kind: ProhibitionConstraint; label: string; pattern: RegExp }> = [
  {
    kind: 'no_modify',
    label: '禁止修改/只读约束',
    pattern: /(?:仅(?:做|进行)?(?:分析|排查|评估|审查|检查|阅读|说明|总结|评审)|只(?:做|进行)?(?:分析|排查|评估|审查|检查|看|读|评审)|先(?:别|不要)[^。；;！!?\n]{0,16}(?:改|修改|动|动手|修|修复)|(?:不要|不得|禁止|别|勿|无需|不必)[^。；;！!?\n]{0,16}(?:修改|改动|改写|改代码|改文件|改源码|动代码|动文件|写代码|修复|编辑|动手改|改(?=[，。；！？、\s]|$))|只看不改|\bread[- ]?only\b|\breview[- ]?only\b|\bonly\s+(?:analyze|analyse|review|check|explain)\b|\b(?:do\s+not|don'?t|never)\b[^.;!?\n]{0,32}\b(?:modify|edit|change|fix|touch|write)\b)/iu,
  },
  {
    kind: 'no_commit',
    label: '禁止提交约束',
    pattern: /(?:先(?:别|不要)[^。；;！!?\n]{0,16}提交|(?:不要|不得|禁止|别|勿|无需|不必)[^。；;！!?\n]{0,16}提交|\b(?:do\s+not|don'?t|never)\b[^.;!?\n]{0,32}\bcommit\b)/iu,
  },
  {
    kind: 'no_push',
    label: '禁止推送约束',
    pattern: /(?:先(?:别|不要)[^。；;！!?\n]{0,16}推送|(?:不要|不得|禁止|别|勿|无需|不必)[^。；;！!?\n]{0,16}推送|\b(?:do\s+not|don'?t|never)\b[^.;!?\n]{0,32}\bpush\b)/iu,
  },
  {
    kind: 'no_merge',
    label: '禁止合并约束',
    pattern: /(?:先(?:别|不要)[^。；;！!?\n]{0,16}合并|(?:不要|不得|禁止|别|勿|无需|不必)[^。；;！!?\n]{0,16}合并|\b(?:do\s+not|don'?t|never)\b[^.;!?\n]{0,32}\bmerge\b)/iu,
  },
  {
    kind: 'no_publish_release',
    label: '禁止发布/部署约束',
    pattern: /(?:先(?:别|不要)[^。；;！!?\n]{0,16}(?:发布|发版|上线|部署)|(?:不要|不得|禁止|别|勿|无需|不必)[^。；;！!?\n]{0,16}(?:发布|发版|上线|部署)|\b(?:do\s+not|don'?t|never)\b[^.;!?\n]{0,32}\b(?:publish|release|deploy)\b)/iu,
  },
  {
    kind: 'no_delete',
    label: '禁止删除约束',
    pattern: /(?:先(?:别|不要)[^。；;！!?\n]{0,16}删除|(?:不要|不得|禁止|别|勿|无需|不必)[^。；;！!?\n]{0,16}删除|\b(?:do\s+not|don'?t|never)\b[^.;!?\n]{0,32}\b(?:delete|remove)\b)/iu,
  },
];

const GLOBAL_HIGH_RISK_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  {
    label: '提交代码',
    pattern: /(?:提交(?:代码|变更|改动|到?\s*git)?|\bgit\s+commit\b|\bcommit\b(?:\s+(?:all|the|these|your|my))?\s+(?:changes?|code|updates?|files?|work|fixes?)\b|\bcreate\s+(?:a\s+)?commit\b)/giu,
  },
  {
    label: '推送远程',
    pattern: /(?:推送(?:代码|变更|到?远程|分支)?|\bgit\s+push\b|\bpush\b(?:\s+(?:all|the|these|your))?\s+(?:changes?|commits?|branch|code)\b|\bpush\s+to\s+(?:remote|origin|main|master)\b)/giu,
  },
  {
    label: '发布版本',
    pattern: /(?:发布(?:版本|新版|上线|正式版)?|发版|上线发布|\b(?:publish|cut|ship)\b(?:\s+(?:a|the))?(?:\s+new)?\s+(?:release|version|package)\b|\brelease\s+(?:a\s+)?new\s+(?:version|release)\b|\bdeploy\s+to\s+(?:prod|production)\b)/giu,
  },
  {
    label: '创建 PR / 合并分支',
    pattern: /(?:(?:创建|提交|发起)\s*(?:PR|Pull\s*Request|合并请求)|合并到\s*main|\b(?:open|create|submit)\s+(?:a\s+)?(?:pr|pull\s+request)\b|\bmerge\s+(?:into|to)\s+(?:main|master)\b|\bgit\s+merge\b)/giu,
  },
  {
    label: '删除文件',
    pattern: /(?:删除(?:文件|目录|源码|数据库)|强制删除|\brm\s+-rf\b|\bdelete\s+(?:the\s+)?files?\b)/giu,
  },
];

const READ_ONLY_FORBIDDEN_MUTATIONS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '修改代码', pattern: /(?:修改|改动|改写|编辑|更新|重写)(?:相关|现有|项目|业务|对应)?(?:代码|源码|文件|实现|逻辑)?/gu },
  { label: '修复问题', pattern: /(?:修复|修正|修补|直接修复|一并修复|\bfix\b|\bpatch\b)/giu },
  { label: '重构/实现', pattern: /(?:重构|改造|落地实现|编写实现|\brefactor\b|\bimplement\b|\bmodify\b|\bedit\b)/giu },
  { label: '写入/删除', pattern: /(?:写入文件|落盘修改|删除)/gu },
];

const NEGATION_PREFIX_PATTERN = /(?:不要|不得|禁止|无需|不必|不用|别|勿|不可|避免|未授权|不涉及|不包括|不含|do\s+not|don'?t|never|without|not\s+to)\s{0,6}[^。；;！!?\n]{0,12}$/iu;
// 建议/方案语境识别：修复中文后缀不能接 `\b` 的问题，并覆盖前导 suggest a fix / 给出 等表达
const ADVISORY_SUFFIX_PATTERN = /^\s*(?:建议|方案|思路|意见|清单|说明|计划|指南|报告|(?:\b(?:proposals?|suggestions?|plans?|recommendations?|advice)\b))/iu;
const ADVISORY_PREFIX_PATTERN = /(?:suggest(?:ing)?\s+(?:a\s+|an\s+|the\s+|some\s+)?|propos(?:e|ing)\s+(?:a\s+|an\s+|the\s+)?|recommend(?:ing)?\s+(?:a\s+|an\s+|the\s+)?|advis(?:e|ing)\s+|给出|提供)\s*$/iu;
const SENSITIVE_SCOPE_PATTERN = /(?:建议|方案|思路|意见|评审|审查|\b(?:suggest(?:ions?)?|propos(?:e|als?)|recommend(?:ations?)?|advice|review)\b)/iu;

const EXPLICIT_IMPLEMENTATION_PATTERN = /(?:帮我改|修改|修复|实现|新增|添加|补充|重构|删除|调整|优化|改进|完善|改掉|\bfix\b|\bimplement\b|\badd\b|\brefactor\b|\bupdate\b|\bchange\b|\bremove\b|\bdelete\b|\bwrite\b|\bimprove\b|\badjust\b|\bpolish\b|\brefine\b)/iu;
const SCOPE_EXPANSION_VERB_PATTERN = /(?:修复|修改|改写|重构|改造|调整实现|优化代码|编写代码|补齐实现|\bfix\b|\brefactor\b|\bmodify\b|\bimplement\b|\brewrite\b|\bpatch\b)/giu;
const HIGH_RISK_ROOT_PATTERN = /(?:提交|推送|发布|发版|上线|部署|合并|删除|\b(?:commit|push|publish|release|deploy|merge|pull\s+request|delete)\b)/giu;

/** 抽取原文声明的禁止/只读约束维度集合。 */
export function extractProhibitionConstraints(text: string): Map<ProhibitionConstraint, string> {
  const found = new Map<ProhibitionConstraint, string>();
  for (const { kind, label, pattern } of PROHIBITION_PATTERNS) {
    if (pattern.test(text)) {
      found.set(kind, label);
    }
  }
  return found;
}

/** 检测原文是否声明了只读/审查/禁改约束。 */
export function hasReadOnlyBoundary(draft: string): boolean {
  return extractProhibitionConstraints(draft).has('no_modify');
}

/** 判断草稿是否带明确限制、只读审查或建议性质（改写后统一走对比确认，不自动替换）。 */
export function hasSensitiveScopeDraft(draft: string): boolean {
  if (extractProhibitionConstraints(draft).size > 0) return true;
  return SENSITIVE_SCOPE_PATTERN.test(draft);
}

function hasPositiveMatch(text: string, pattern: RegExp): boolean {
  pattern.lastIndex = 0;
  for (const m of text.matchAll(pattern)) {
    const idx = m.index ?? 0;
    const before = text.slice(Math.max(0, idx - 24), idx);
    if (NEGATION_PREFIX_PATTERN.test(before)) continue;
    if (ADVISORY_PREFIX_PATTERN.test(before)) continue;
    const after = text.slice(idx + m[0].length, idx + m[0].length + 24);
    if (ADVISORY_SUFFIX_PATTERN.test(after)) continue;
    return true;
  }
  return false;
}

/** 检测原文是否包含非否定、非建议语境的明确实施/优化动作。 */
function hasPositiveImplementationIntent(text: string): boolean {
  const globalPattern = new RegExp(EXPLICIT_IMPLEMENTATION_PATTERN.source, 'giu');
  return hasPositiveMatch(text, globalPattern);
}

/** 核对原文明确的禁止约束是否被完整保留（丢失直接硬拦截）。 */
function findDroppedProhibitionConstraint(original: string, polished: string): string | null {
  const origConstraints = extractProhibitionConstraints(original);
  if (origConstraints.size === 0) return null;
  const polishedConstraints = extractProhibitionConstraints(polished);
  for (const [kind, label] of origConstraints) {
    if (!polishedConstraints.has(kind)) {
      return label;
    }
  }
  return null;
}

/** 拦截未经授权的新增高危动作或只读边界下的写/修复动作。 */
function findUnauthorizedOperationAddition(original: string, polished: string): string | null {
  // 1. 全草稿通用：任何草稿都不得凭空新增提交/推送/发布/PR/合并/删除等高危动作
  for (const { label, pattern } of GLOBAL_HIGH_RISK_PATTERNS) {
    if (!hasPositiveMatch(original, pattern) && hasPositiveMatch(polished, pattern)) {
      return label;
    }
  }

  // 2. 只读/审查/分析边界：严禁新增任何修改、修复、重构、实现、写入/删除动作
  if (hasReadOnlyBoundary(original)) {
    for (const { label, pattern } of READ_ONLY_FORBIDDEN_MUTATIONS) {
      if (!hasPositiveMatch(original, pattern) && hasPositiveMatch(polished, pattern)) {
        return label;
      }
    }
  }

  return null;
}

/**
 * 语义边界可疑检测（兜底机制）：
 * - 无法确定润色结果是否扩大操作意图时，返回需用户对比确认的提示，绝不自动替换草稿。
 */
export function detectScopeExpansionRisk(original: string, polished: string): string | null {
  // 1. 原文未出现任何高危词根，但润色结果出现了（即便未命中硬拦截具体短语），交由用户对比确认
  if (!hasPositiveMatch(original, HIGH_RISK_ROOT_PATTERN) && hasPositiveMatch(polished, HIGH_RISK_ROOT_PATTERN)) {
    return '润色结果包含原文未提及的高危操作词，请对比原文后确认是否替换';
  }
  // 2. 原文未包含明确实施/优化动作（非否定、非建议语境），而润色结果引入了修改/修复/重构类动词
  if (
    !hasReadOnlyBoundary(original)
    && !hasPositiveImplementationIntent(original)
    && hasPositiveMatch(polished, SCOPE_EXPANSION_VERB_PATTERN)
  ) {
    return '润色结果可能扩大了操作范围（包含修改/修复类动作），请对比原文后确认是否替换';
  }
  return null;
}

/**
 * 校验润色输出是否纯净、完整保留关键内容与引用集合且未发生越权操作或异常长度变化。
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

  if (/<\/?(?:think|analysis)\b/iu.test(trimmedPolished)) {
    return { ok: false, reason: '模型返回包含思考标签内容，已保留原草稿' };
  }

  if (!isSingleCodeFenceBlock(trimmedOriginal) && isSingleCodeFenceBlock(trimmedPolished)) {
    return { ok: false, reason: '模型返回被代码围栏整体包裹，已保留原草稿' };
  }

  if (trimmedPolished === trimmedOriginal) {
    return { ok: true, unchanged: true, text: original };
  }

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

  // 1. 完整代码块原样保护
  const originalBlocks = extractFencedCodeBlocks(trimmedOriginal);
  if (originalBlocks.length > 0) {
    const polishedBlocks = extractFencedCodeBlocks(trimmedPolished);
    const blockCounts = new Map<string, number>();
    for (const block of polishedBlocks) addCount(blockCounts, block);
    for (const block of originalBlocks) {
      const left = blockCounts.get(block) ?? 0;
      if (left <= 0) {
        return { ok: false, reason: '返回结果修改或丢失了原有代码块，已保留原草稿' };
      }
      blockCounts.set(block, left - 1);
    }
  }

  // 2. 关键字面量完整边界校验（路径、URL、版本号、行内反引号、明确命令）
  const literals = extractPreservedLiterals(original, options?.files);
  for (const literal of literals) {
    if (!containsLiteralWithBoundary(trimmedPolished, literal)) {
      return { ok: false, reason: `返回结果丢失或篡改了 ${literal}，已保留原草稿` };
    }
  }

  // 3. 数值 + 单位双边界保护（允许数字与单位间单空白差异）
  const numericUnits = extractNumericUnits(stripFencedCodeBlocks(original));
  const polishedNoFences = stripFencedCodeBlocks(trimmedPolished);
  for (const item of numericUnits) {
    if (!containsNumericUnit(polishedNoFences, item)) {
      return { ok: false, reason: `返回结果丢失或篡改了数值单位 ${item.raw}，已保留原草稿` };
    }
  }

  // 4. 引用完整集合核对（防丢失、防凭空新增、防机械重复）
  const origRefs = extractReferenceMultiset(original);
  const polishedRefs = extractReferenceMultiset(trimmedPolished);
  for (const [ref, count] of origRefs) {
    const got = polishedRefs.get(ref) ?? 0;
    if (got < count) {
      return { ok: false, reason: `返回结果丢失了引用 ${ref}，已保留原草稿` };
    }
    if (got > count) {
      return { ok: false, reason: `返回结果重复了引用 ${ref}，已保留原草稿` };
    }
  }
  for (const [ref] of polishedRefs) {
    if (!origRefs.has(ref)) {
      return { ok: false, reason: `返回结果凭空新增了引用 ${ref}，已保留原草稿` };
    }
  }

  // 5. 附件名防护：不得将未以 `@` 引用的附件文件名擅自改写成新的 `@附件名`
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

  // 6. 原文明确的禁止/只读约束必须完整保留（静默删除直接硬拦截）
  const droppedConstraint = findDroppedProhibitionConstraint(trimmedOriginal, trimmedPolished);
  if (droppedConstraint) {
    return { ok: false, reason: `返回结果丢失了原文的${droppedConstraint}，已保留原草稿` };
  }

  // 7. 操作意图硬拦截（通用高危动作禁止新增 + 只读/审查边界严禁新增改动/修复动词）
  const unauthorized = findUnauthorizedOperationAddition(trimmedOriginal, trimmedPolished);
  if (unauthorized) {
    return { ok: false, reason: `返回结果新增了未授权操作（${unauthorized}），已保留原草稿` };
  }

  // 8. 机制级兜底：带明确限制、只读审查或建议性质的改写统一进入对比确认界面（普通润色继续直接替换）
  if (hasSensitiveScopeDraft(trimmedOriginal)) {
    return {
      ok: true,
      unchanged: false,
      text: trimmedPolished,
      requiresConfirmation: true,
      confirmationReason: '原文包含明确限制、只读审查或建议性要求，请对比原文与润色结果后确认替换',
    };
  }

  // 9. 语义边界可疑时返回需对比确认标记，由前端展示原文与润色结果对比后让用户决定
  const expansionReason = detectScopeExpansionRisk(trimmedOriginal, trimmedPolished);
  if (expansionReason) {
    return {
      ok: true,
      unchanged: false,
      text: trimmedPolished,
      requiresConfirmation: true,
      confirmationReason: expansionReason,
    };
  }

  return { ok: true, unchanged: false, text: trimmedPolished };
}
