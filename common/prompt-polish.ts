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
 * 判断草稿是否确实需要读取项目目录与技术栈概览（按需加入）：
 * - 对「帮我写英文文案」「把这段邮件改正式一点」等通用文字请求直接跳过扫盘；
 * - 仅当存在显式文件引用、路径/代码/命令或明确开发工程术语时才加入项目上下文。
 */
export function shouldIncludeProjectContext(draft: string, files?: readonly string[]): boolean {
  if (files && files.length > 0) return true;
  if (!draft || !draft.trim()) return false;
  // 存在代码块、反引号命令、@引用
  if (/```|`[^`\r\n]+`|@[^\s`"'<>()[\]{}]+/u.test(draft)) {
    if (/@[^\s`"'<>()[\]{}]+/u.test(draft)) {
      const hasStandaloneMention = [...draft.matchAll(/@([^\s`"'<>()[\]{}]+)/gu)]
        .some(match => isStandaloneMentionStart(draft, match.index ?? 0));
      if (hasStandaloneMention) return true;
    } else {
      return true;
    }
  }
  // 存在文件路径（Windows / POSIX 相对/绝对路径）或代码扩展名
  if (/[A-Za-z]:[\\/][^\s"'<>|*?]+/u.test(draft)) return true;
  if (/\b[\w.-]+\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|kt|cs|cpp|c|h|json|ya?ml|toml|sql|css|scss|html?|sh|md)\b/iu.test(draft)) return true;
  if (/(?:^|[\s`"'(（\[])(?:\.\/|\.\.\/|\/)?(?:src|renderer|electron|common|packages|apps|test|tests|scripts|docs)\/[^\s`"')）\]]+/iu.test(draft)) return true;
  // 存在明确软件工程/项目架构术语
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

/**
 * 检测草稿中是否包含明显凭据或密钥。
 * 返回脱敏后的凭据类别名（绝不返回凭据原文）；未命中返回 null。
 */
export function detectObviousDraftCredentials(draft: string): string | null {
  if (!draft) return null;
  for (const { label, pattern } of OBVIOUS_CREDENTIAL_PATTERNS) {
    if (pattern.test(draft)) return label;
  }
  for (const match of draft.matchAll(ASSIGNED_SECRET_PATTERN)) {
    const value = (match[1] ?? '').trim();
    if (!value || PLACEHOLDER_SECRET_VALUE.test(value)) continue;
    // 至少包含两类字符（字母/数字/符号），避免误拦普通英文说明词
    const classes = Number(/[a-z]/u.test(value)) + Number(/[A-Z]/u.test(value))
      + Number(/\d/u.test(value)) + Number(/[_+/=-]/u.test(value));
    if (classes >= 2 && value.length >= 12) {
      return '密钥/口令赋值';
    }
  }
  return null;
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

/** 抽取 `@引用` 与 `path:line` 引用的多重集合（用于核对完整集合、防丢失/凭空新增/重复）。 */
export function extractReferenceMultiset(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const withoutFences = stripFencedCodeBlocks(text);

  // 1. `@引用`（排除邮箱）
  const mentionPattern = /@([^\s`"'<>()[\]{}]+)/gu;
  for (const match of withoutFences.matchAll(mentionPattern)) {
    const idx = match.index ?? 0;
    if (!isStandaloneMentionStart(withoutFences, idx)) continue;
    const raw = trimTrailingPunctuation(match[1] ?? '');
    if (raw) addCount(counts, `@${raw}`);
  }

  // 2. 代码行号引用（复用 parseCodeQuoteReference 验证合法性）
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

/** 抽取数值 + 单位字面量（如 45s、45 秒、200ms、320px、64KB、60%、12,000 字符、2 层）。 */
function extractNumericUnits(text: string): Array<{ raw: string; number: string; unit: string }> {
  const results: Array<{ raw: string; number: string; unit: string }> = [];
  const seen = new Set<string>();
  const pattern = /(?:^|[\s`"'(（\[：:,，;；])(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*(ms|s|sec|min|m|h|hr|px|rem|em|pt|%|KB|MB|GB|TB|B|KiB|MiB|GiB|tok(?:en)?s?|字符|字节|秒|毫秒|分钟|小时|天|层|次|项|条|个|页|行|倍)/gu;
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

/** 转义正则表达式特殊字符，用于安全构造字面量匹配。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** 核对数值单位是否仍在结果中（允许数字与单位间可选单空白差异，如 45s === 45 s）。 */
function containsNumericUnit(text: string, item: { number: string; unit: string }): boolean {
  const numPattern = escapeRegExp(item.number);
  const unitPattern = escapeRegExp(item.unit);
  const re = new RegExp(`${numPattern}\\s?${unitPattern}(?![A-Za-z0-9_])`, 'u');
  return re.test(text);
}

/** 抽取原文中的明确命令行片段（含反引号外裸写的常见 CLI 命令）。 */
function extractExplicitCommands(text: string): string[] {
  const commands: string[] = [];
  const seen = new Set<string>();
  const withoutFences = stripFencedCodeBlocks(text);
  const commandPattern = /(?:^|[\s`"'(（\[；;])((?:npm\s+(?:run|test|install|ci|exec|prefix)\b|pnpm\s+(?:run|test|install|exec)\b|yarn\s+(?:run|test|install)\b|git\s+(?:status|diff|log|checkout|switch|branch|commit|push|pull|merge|rebase|worktree|add|reset|revert|stash)\b|node\s+--test\b|pytest\b|cargo\s+(?:test|build|check|clippy)\b|go\s+(?:test|build|vet|run)\b|mvn\s+(?:test|package|verify|compile)\b)[^\r\n`"'。，；！？]*)/gu;
  for (const match of withoutFences.matchAll(commandPattern)) {
    // 截断到中文说明或常见分隔符之前，仅保留纯 CLI 命令行部分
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
 * 从原文抽取必须完整保留的关键字面量列表：
 * - `@` 引用与代码行号引用（`path:line` / `path:start-end`）
 * - Windows 盘符/UNC 路径
 * - URL 链接
 * - 行内反引号片段
 * - 显式携带的 `explicitFiles` 路径（仅限原本出现在原文中的）
 * - API 路由路径片段（如 `/composer/polish`）
 * - 版本号（如 `v1.2.10`、`1.3.9`、`v2.4`）
 * - 明确命令行片段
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

  // 1. `@` 引用（保留完整 `@token`）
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

  // 3. Windows 盘符路径与 UNC 路径
  const winPathPattern = /(?:[A-Za-z]:[\\/][^\s`"'<>|*?，。；：！？、）)】\]]+|\\\\[A-Za-z0-9._-]+\\[^\s`"'<>|*?，。；：！？、）)】\]]+)/gu;
  for (const match of withoutFences.matchAll(winPathPattern)) {
    const winPath = trimTrailingPunctuation(match[0] ?? '');
    if (winPath) add(winPath);
  }

  // 4. 代码行号引用（复用 parseCodeQuoteReference 验证合法性）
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

  // 5. 行内反引号片段（跳过三反引号围栏块）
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
  const versionPattern = /(?:^|[\s`"'(（\[：:，,])(v\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9.-]+)?|\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/gu;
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

const READ_ONLY_BOUNDARY_PATTERN = /(?:仅(?:做|进行)?(?:分析|排查|评估|审查|检查|阅读|说明|总结)|只(?:做|进行)?(?:分析|排查|评估|审查|检查|看|读)|先(?:别|不要)(?:改|修改|动|动手|提交|推送|发布)|(?:不要|不得|禁止|别|勿)(?:修改|改动|改写|改代码|改文件|改源码|动代码|写代码|编辑|删除|提交|推送|发布|动手改|改(?=[，。；！？、\s]|$))|只看不改|\bread[- ]?only\b|\bonly\s+(?:analyze|analyse|review|check|explain)\b|\bdo\s+not\s+(?:modify|edit|change|commit|push|publish|release)\b|\bdon'?t\s+(?:modify|edit|change|commit|push|publish|release)\b)/iu;

const UNAUTHORIZED_WRITE_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '修改代码', pattern: /(?:修改|改写|编辑|更新|重写)(?:相关|现有|项目|业务|对应)?(?:代码|源码|文件|实现)/gu },
  { label: '提交代码', pattern: /(?:提交(?:代码|变更|改动|到?\s*git)?|\bgit\s+commit\b)/giu },
  { label: '推送远程', pattern: /(?:推送(?:代码|变更|到?远程|分支)?|\bgit\s+push\b)/giu },
  { label: '发布版本', pattern: /(?:发布(?:版本|新版|上线|正式版)|\bpublish\s+release\b)/giu },
  { label: '创建 PR', pattern: /(?:创建|提交|发起)\s*(?:PR|Pull\s*Request|合并请求)/giu },
];

const NEGATION_PREFIX_PATTERN = /(?:不要|不得|禁止|无需|不必|不用|别|勿|不可|避免|未授权|不涉及|不包括|不含|do\s+not|don'?t|never|without|not\s+to)\s{0,6}[^。；;！!?\n]{0,10}$/iu;

/** 检测原文是否声明了只读/禁改/禁提交/禁发布边界。 */
export function hasReadOnlyBoundary(draft: string): boolean {
  return READ_ONLY_BOUNDARY_PATTERN.test(draft);
}

/** 仅在原文具备只读边界时，检查润色结果是否新增了未在否定语境下的写/提交/发布指令。 */
function findUnauthorizedWriteAddition(original: string, polished: string): string | null {
  if (!hasReadOnlyBoundary(original)) return null;
  for (const { label, pattern } of UNAUTHORIZED_WRITE_PATTERNS) {
    // 若原文非否定语境已经包含该动作，则不判为新增
    let origPositive = false;
    pattern.lastIndex = 0;
    for (const m of original.matchAll(pattern)) {
      const idx = m.index ?? 0;
      const before = original.slice(Math.max(0, idx - 24), idx);
      if (!NEGATION_PREFIX_PATTERN.test(before)) {
        origPositive = true;
        break;
      }
    }
    if (origPositive) continue;

    pattern.lastIndex = 0;
    for (const m of polished.matchAll(pattern)) {
      const idx = m.index ?? 0;
      const before = polished.slice(Math.max(0, idx - 24), idx);
      if (!NEGATION_PREFIX_PATTERN.test(before)) {
        return label;
      }
    }
  }
  return null;
}

/**
 * 校验润色输出是否纯净、完整保留关键内容与引用集合且未发生越权指令或异常长度变化。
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

  // 若与原文完全一致，判定为无需修改（跳过异常长度校验）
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

  // 2. 关键字面量保留校验（路径、URL、版本号、行内反引号、明确命令）
  const literals = extractPreservedLiterals(original, options?.files);
  for (const literal of literals) {
    if (!trimmedPolished.includes(literal)) {
      return { ok: false, reason: `返回结果丢失了 ${literal}，已保留原草稿` };
    }
  }

  // 3. 数值 + 单位保护（允许单空白差异）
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

  // 6. 只读/分析意图边界保护：不得新增未授权的修改、提交、推送或发布指令
  const unauthorized = findUnauthorizedWriteAddition(trimmedOriginal, trimmedPolished);
  if (unauthorized) {
    return { ok: false, reason: `返回结果新增了未授权操作（${unauthorized}），已保留原草稿` };
  }

  return { ok: true, unchanged: false, text: trimmedPolished };
}
