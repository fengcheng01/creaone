import type { AgentTaskRecord, HandoffMode, HistoryEvent, Session } from '../../shared/contract.ts';
import { redactSensitiveStructuredText } from '../../shared/redaction.ts';
import type { SessionHarnessBinding } from '../../storage/db.ts';
import { estimateTokens } from '../../../common/token-estimate.ts';
import { clipContextText } from '../context-text.ts';
import { filterCurrentWorkflowReports } from '../workflow-report-history.ts';
import { object, string } from './types.ts';
import type { WorkflowReportOrigin } from './handoff-card.ts';

const maxHandoffBytes = 40_000;
const maxHandoffTokens = 16_000;
const maxFullTurns = 20;
const maxLatestMessage = 12_000;
const maxUserMessage = 12_000;
const maxAssistantMessage = 6_000;
const maxAttachmentEntries = 8;
const maxConstraintExcerpts = 8;
const maxDecisionExcerpts = 4;
const maxDeltaDecisionExcerpts = 3;
const maxLaterUserExcerpts = 8;
const maxExcerptBytes = 260;
const maxVerificationEntries = 3;
const maxTaskResultEntries = 3;
const maxChangedFiles = 12;
const maxTodoExcerpts = 5;
const maxTodoBytes = 220;
const constraintPattern =
  /不要|不能|禁止|严禁|必须|务必|只改|只做|别动|别推|不推|不发|保留|不引入|保持|强制|不得|先不|暂不|暂时不|不改|避免|现在|目前|改为|改成|可以|允许|不再|不必|不用|无需|取消|撤销|放开|改做|\b(?:must not|must|do not|don't|never|only|keep|without|avoid)\b/iu;
const correctionPattern =
  /纠正|更正|改口|撤回|推翻|改回|更新为|后来|其实|算了|现在可以|现在允许|现在也|目前可以|目前允许|改为|改成|不再|取消|撤销/iu;
const decisionPattern =
  /决定|按这个|就按|先做|改为|改成|采用|方案|验收|确认|只看|优先|现在|目前|可以|允许|不再|不必|无需|取消|不做|改做|纠正|更正|改口|撤回|推翻|改回/iu;
const assistantTodoPattern =
  /待办|未完成|下一步|待验证|未验证|阻塞|后续|\b(?:TODO|Next|Remaining|Blocked)\b/iu;
const verificationCommandPattern =
  /\b(?:test|lint|typecheck|build|tsc|eslint|vitest|jest|pytest|mvn|gradle|gradlew|cargo\s+test|go\s+test)\b|verify:/iu;
const shellToolNames = new Set(['run_shell', 'bash', 'shell', 'exec', 'run_command', 'command_execution']);
const dialogue = (event: HistoryEvent) =>
  (event.type === 'user_message' || event.type === 'turn_instruction' || event.type === 'assistant_message') &&
  typeof event.payload.content === 'string';

type UserExcerpt = {
  event: HistoryEvent;
  sentenceIndex: number;
  text: string;
  source: '用户消息' | '用户引导';
};

type ToolCallInfo = { toolName: string; command: string };
type VerificationOutcome = 'passed' | 'failed' | 'unconfirmed';
type VerificationResult = {
  toolName: string;
  command: string;
  outcome: VerificationOutcome;
  detail: string;
  summary: string;
};

const byteLength = (value: string) => Buffer.byteLength(value);

function eventTime(value: unknown) {
  const raw = string(value).replace(/\s+/gu, ' ').trim();
  return raw ? clipContextText(redactSensitiveStructuredText(raw), 40, false) : '时间未知';
}

type SentenceOccurrence = { sentenceIndex: number; text: string; start: number; end: number };

function sentenceOccurrences(value: string) {
  const sentences: SentenceOccurrence[] = [];
  const processLine = (line: string, lineStart: number) => {
    let partStart = 0;
    for (const part of line.split(/(?<=[。！？；])|(?<=[.!?;])(?=\s+)/u)) {
      const sentence = part.trim();
      if (sentence) {
        const leading = part.length - part.trimStart().length;
        const start = lineStart + partStart + leading;
        sentences.push({ sentenceIndex: sentences.length, text: sentence, start, end: start + sentence.length });
      }
      partStart += part.length;
    }
  };
  let lineStart = 0;
  for (const lineBreak of value.matchAll(/\r\n?|\n/gu)) {
    processLine(value.slice(lineStart, lineBreak.index), lineStart);
    lineStart = lineBreak.index + lineBreak[0].length;
  }
  processLine(value.slice(lineStart), lineStart);
  return sentences;
}

function splitSentences(value: string) {
  return sentenceOccurrences(value).map(item => item.text);
}

function excerptKey(value: string) {
  return value.replace(/\s+/gu, ' ').trim().replace(/^[-*+]\s+/u, '').replace(/[。.!！？?；;]+$/u, '').toLowerCase();
}

function sentenceRef(eventSeq: number, sentenceIndex: number) {
  return eventSeq + ':' + sentenceIndex;
}

function sentenceRefs(eventSeq: number, content: string) {
  return sentenceOccurrences(content).map(item => sentenceRef(eventSeq, item.sentenceIndex));
}

function prepareUserSentenceContent(value: string, eventSeq: number, written: ReadonlySet<string>) {
  const occurrences = sentenceOccurrences(value);
  const removed = occurrences.filter(item => written.has(sentenceRef(eventSeq, item.sentenceIndex)));
  if (!removed.length) return { content: value, refs: sentenceRefs(eventSeq, value) };
  let content = '';
  let cursor = 0;
  for (const occurrence of removed) {
    content += value.slice(cursor, occurrence.start);
    cursor = occurrence.end;
  }
  content = (content + value.slice(cursor)).trim();
  return {
    content,
    refs: occurrences
      .filter(item => !written.has(sentenceRef(eventSeq, item.sentenceIndex)))
      .map(item => sentenceRef(eventSeq, item.sentenceIndex)),
  };
}

function visibleSentenceRefs(content: string, remainingRefs: readonly string[], visible: string) {
  if (visible === content) return [...remainingRefs];
  let prefix = 0;
  while (prefix < content.length && prefix < visible.length && content[prefix] === visible[prefix]) prefix++;
  let suffix = 0;
  while (suffix < content.length - prefix && suffix < visible.length - prefix &&
    content[content.length - 1 - suffix] === visible[visible.length - 1 - suffix]) suffix++;
  const suffixStart = content.length - suffix;
  return sentenceOccurrences(content)
    .filter(item => item.end <= prefix || (suffix > 0 && item.start >= suffixStart))
    .map(item => remainingRefs[item.sentenceIndex])
    .filter(Boolean);
}

function sanitizeInline(value: string, maxBytes: number, keepTail = true) {
  return clipContextText(redactSensitiveStructuredText(value.replace(/\s+/gu, ' ').trim()), maxBytes, keepTail);
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 0 || value === 1) return value === 1;
  return undefined;
}

function objectValue(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return object(value);
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return {};
  try {
    return object(JSON.parse(trimmed));
  } catch {
    return {};
  }
}

function commandText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return commandText(JSON.parse(trimmed));
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (Array.isArray(value)) {
    return value.map(item => commandText(item)).filter(Boolean).join(' ').trim();
  }
  if (typeof value !== 'object') return '';
  const data = object(value);
  for (const key of ['command', 'cmd', 'commandOrPath', 'commandLine', 'script', 'argv']) {
    const found = commandText(data[key]);
    if (found) return found;
  }
  return '';
}

function callCommand(event: HistoryEvent, toolName: string) {
  const payload = event.payload;
  for (const key of ['command', 'cmd', 'commandOrPath', 'commandLine']) {
    const found = commandText(payload[key]);
    if (found) return found;
  }
  const args = payload.args;
  const nested = commandText(args);
  if (nested) {
    if (typeof args !== 'string' || args.trim().startsWith('{') || args.trim().startsWith('[') ||
        shellToolNames.has(toolName.toLowerCase())) return nested;
  }
  return '';
}

function buildToolCallIndex(events: readonly HistoryEvent[]) {
  const calls = new Map<string, ToolCallInfo>();
  for (const event of events) {
    if (event.type !== 'tool_call') continue;
    const callId = string(event.payload.callId);
    if (!callId) continue;
    const previous = calls.get(callId);
    const toolName = string(event.payload.toolName) || previous?.toolName || '';
    calls.set(callId, {
      toolName,
      command: callCommand(event, toolName) || previous?.command || '',
    });
  }
  return calls;
}

function resultToolName(event: HistoryEvent, calls: ReadonlyMap<string, ToolCallInfo>) {
  const directly = string(event.payload.toolName);
  return directly || calls.get(string(event.payload.callId))?.toolName || '';
}

function resultCommand(event: HistoryEvent, calls: ReadonlyMap<string, ToolCallInfo>) {
  const call = calls.get(string(event.payload.callId));
  const output = objectValue(event.payload.output);
  return call?.command || commandText(event.payload.command) || commandText(event.payload.commandOrPath) ||
    commandText(output.command) || commandText(output.commandPreview) || commandText(output.cmd);
}

function exitCodeFrom(output: Record<string, unknown>) {
  for (const key of ['exitCode', 'exit_code']) {
    const value = output[key];
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value === 'string' && /^-?\d+$/u.test(value.trim())) return Number(value.trim());
  }
  return undefined;
}

function normalizedStatus(value: unknown) {
  return string(value).trim().toLowerCase().replace(/\s+/gu, '_');
}

function evaluateVerification(event: HistoryEvent, toolName: string, output: Record<string, unknown>) {
  const normalizedTool = toolName.toLowerCase();
  const projectAction = normalizedTool === 'run_project_action';
  const ok = optionalBoolean(event.payload.ok);
  const timedOut = output.timedOut === true || output.timed_out === true;
  const status = normalizedStatus(output.status);
  const displayStatus = status ? sanitizeInline(status, 40) : '';
  const exitCode = exitCodeFrom(output);
  const passStatus = status === 'passed' || status === 'pass' || status === 'success' || status === 'succeeded';
  const failStatus = status === 'failed' || status === 'fail' || status === 'failure' || status === 'error' ||
    status === 'env_error' || status === 'cancelled' || status === 'canceled' || status === 'timed_out' ||
    status === 'timeout' || status === 'skipped' || status === 'no_tests';

  if (timedOut) return { outcome: 'failed' as const, detail: '失败（命令超时）' };
  if (projectAction) {
    if (exitCode !== undefined && exitCode !== 0) {
      return { outcome: 'failed' as const, detail: '失败（退出码 ' + exitCode + '）' };
    }
    if (status) {
      if (passStatus && ok !== false) return { outcome: 'passed' as const, detail: '通过（状态 ' + displayStatus + '）' };
      return { outcome: 'failed' as const, detail: '失败（状态 ' + displayStatus + '）' };
    }
    if (ok === false) return { outcome: 'failed' as const, detail: '失败（工具明确报告失败）' };
    if (ok === true) return { outcome: 'passed' as const, detail: '通过（项目验证结构化回执）' };
    if (exitCode !== undefined) {
      return exitCode === 0
        ? { outcome: 'passed' as const, detail: '通过（退出码 0）' }
        : { outcome: 'failed' as const, detail: '失败（退出码 ' + exitCode + '）' };
    }
    return { outcome: 'unconfirmed' as const, detail: '未确认（无明确退出码或验证状态）' };
  }

  if (failStatus || ok === false) {
    if (exitCode !== undefined && exitCode !== 0) {
      return { outcome: 'failed' as const, detail: '失败（退出码 ' + exitCode + '）' };
    }
    if (failStatus) return { outcome: 'failed' as const, detail: '失败（状态 ' + displayStatus + '）' };
    return { outcome: 'failed' as const, detail: '失败（工具明确报告失败）' };
  }
  if (exitCode !== undefined) {
    return exitCode === 0
      ? { outcome: 'passed' as const, detail: '通过（退出码 0）' }
      : { outcome: 'failed' as const, detail: '失败（退出码 ' + exitCode + '）' };
  }
  if (passStatus) return { outcome: 'passed' as const, detail: '通过（结构化状态 ' + displayStatus + '）' };
  if (ok === true) return { outcome: 'unconfirmed' as const, detail: '未确认（仅工具成功回执，无明确退出码或验证状态）' };
  return { outcome: 'unconfirmed' as const, detail: '未确认（无明确退出码或验证状态）' };
}

function contextReserves(contextWindow: number) {
  return {
    outputReserve: Math.min(8_192, Math.max(512, Math.ceil(contextWindow * 0.15))),
    safetyReserve: Math.max(512, Math.ceil(contextWindow * 0.10)),
  };
}

/**
 * 按目标模型窗口给历史交接留出保守空间。
 * 本轮输入始终由调用方完整放在交接内容之后，这里只压缩可回溯的历史。
 */
export function handoffMaxBytes({
  contextWindow, systemText = '', currentInput = '', extraContext = '', retainedContextTokens = 0,
}: {
  contextWindow?: number;
  systemText?: string;
  currentInput?: string;
  extraContext?: string;
  retainedContextTokens?: number;
}): number {
  if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return maxHandoffBytes;
  const fixedTokens = estimateTokens(systemText) + estimateTokens(currentInput) + estimateTokens(extraContext);
  const { outputReserve, safetyReserve } = contextReserves(contextWindow);
  const retained = Number.isFinite(retainedContextTokens) ? Math.max(0, Math.ceil(retainedContextTokens)) : 0;
  const availableTokens = contextWindow - fixedTokens - outputReserve - safetyReserve - retained;
  if (availableTokens < 768) return 0;
  const budgetTokens = Math.min(maxHandoffTokens, Math.floor(contextWindow * 0.25), availableTokens);
  return Math.min(maxHandoffBytes, Math.floor(budgetTokens * 2.5));
}

/**
 * 判断已有原生会话能否直接容纳新模型下的一轮输入。
 * 仅在目标窗口与已占用上下文都有真实数据时返回布尔值；未知时保留原续接行为。
 */
export function resumeFitsContextWindow({
  contextWindow, systemText = '', currentInput = '', extraContext = '', retainedContextTokens,
}: {
  contextWindow?: number;
  systemText?: string;
  currentInput?: string;
  extraContext?: string;
  retainedContextTokens?: number;
}): boolean | undefined {
  if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return undefined;
  if (typeof retainedContextTokens !== 'number' || !Number.isFinite(retainedContextTokens) || retainedContextTokens <= 0) {
    return undefined;
  }
  const fixedTokens = estimateTokens(systemText) + estimateTokens(currentInput) + estimateTokens(extraContext);
  const retained = Math.ceil(retainedContextTokens);
  const { outputReserve, safetyReserve } = contextReserves(contextWindow);
  return retained + fixedTokens + outputReserve + safetyReserve <= contextWindow;
}

function selectUserExcerpts(
  events: readonly HistoryEvent[],
  predicate: (text: string) => boolean,
  limit: number,
  excluded: ReadonlySet<string>,
) {
  const hidden = new Set(excluded);
  const selected: UserExcerpt[] = [];
  for (let eventIndex = events.length - 1; eventIndex >= 0 && selected.length < limit; eventIndex--) {
    const event = events[eventIndex];
    const source = event.type === 'user_message' ? '用户消息' : event.type === 'turn_instruction' ? '用户引导' : undefined;
    if (!source) continue;
    const content = string(event.payload.content);
    if (!content.trim()) continue;
    const sentences = splitSentences(redactSensitiveStructuredText(content));
    for (let sentenceIndex = sentences.length - 1; sentenceIndex >= 0 && selected.length < limit; sentenceIndex--) {
      const text = sentences[sentenceIndex];
      if (!predicate(text)) continue;
      const ref = sentenceRef(event.seq, sentenceIndex);
      if (hidden.has(ref)) continue;
      hidden.add(ref);
      selected.push({ event, sentenceIndex, text, source });
    }
  }
  return selected.reverse();
}

function collectUserContext(events: readonly HistoryEvent[], delta: boolean) {
  const ordered = [...events].sort((left, right) => left.seq - right.seq);
  const constraints = selectUserExcerpts(
    ordered, text => constraintPattern.test(text) || correctionPattern.test(text), maxConstraintExcerpts, new Set(),
  );
  const originalEvent = delta
    ? undefined
    : ordered.find(event => event.type === 'user_message' && string(event.payload.content).trim());
  const originalContent = originalEvent
    ? redactSensitiveStructuredText(string(originalEvent.payload.content)).trim() : '';
  const hidden = new Set(constraints.map(item => sentenceRef(item.event.seq, item.sentenceIndex)));
  if (originalEvent) for (const ref of sentenceRefs(originalEvent.seq, originalContent)) hidden.add(ref);
  const decisions = selectUserExcerpts(
    ordered,
    text => decisionPattern.test(text),
    delta ? maxDeltaDecisionExcerpts : maxDecisionExcerpts,
    hidden,
  );
  return {
    original: originalEvent && originalContent ? { event: originalEvent, content: originalContent } : undefined,
    constraints,
    decisions,
  };
}

function selectLaterUserExcerpts(
  events: readonly HistoryEvent[],
  excludedEvents: ReadonlySet<number>,
  excluded: ReadonlySet<string>,
  limit: number,
) {
  const hidden = new Set(excluded);
  const selected: UserExcerpt[] = [];
  for (let eventIndex = events.length - 1; eventIndex >= 0 && selected.length < limit; eventIndex--) {
    const event = events[eventIndex];
    if (excludedEvents.has(event.seq)) continue;
    const source = event.type === 'user_message' ? '用户消息' : event.type === 'turn_instruction' ? '用户引导' : undefined;
    if (!source) continue;
    const content = string(event.payload.content);
    if (!content.trim()) continue;
    const sentences = splitSentences(redactSensitiveStructuredText(content));
    for (let sentenceIndex = sentences.length - 1; sentenceIndex >= 0 && selected.length < limit; sentenceIndex--) {
      const text = sentences[sentenceIndex];
      const ref = sentenceRef(event.seq, sentenceIndex);
      if (hidden.has(ref)) continue;
      hidden.add(ref);
      selected.push({ event, sentenceIndex, text, source });
    }
  }
  return selected.reverse();
}

function fitExcerptLines(excerpts: readonly UserExcerpt[], maxBytes: number, bodyLimit: number) {
  if (!excerpts.length || maxBytes <= 0) return { text: '', bytes: 0, keys: [] };
  const ordered = [...excerpts].sort((left, right) =>
    left.event.seq - right.event.seq || left.sentenceIndex - right.sentenceIndex);
  const selected: Array<{ seq: number; sentenceIndex: number; line: string; ref: string; complete: boolean }> = [];
  let used = 0;
  for (let index = ordered.length - 1; index >= 0; index--) {
    const excerpt = ordered[index];
    const prefix = '\n- [' + excerpt.source + ' #' + excerpt.event.seq + ' · ' + eventTime(excerpt.event.createdAt) + ']：';
    let body = clipContextText(excerpt.text, bodyLimit, true);
    let line = prefix + body;
    if (used + byteLength(line) > maxBytes) {
      if (selected.length) continue;
      const room = maxBytes - used - byteLength(prefix);
      if (room <= 0) continue;
      body = clipContextText(excerpt.text, Math.min(bodyLimit, room), true);
      line = prefix + body;
    }
    if (!body || used + byteLength(line) > maxBytes) continue;
    selected.push({
      seq: excerpt.event.seq,
      sentenceIndex: excerpt.sentenceIndex,
      line,
      ref: sentenceRef(excerpt.event.seq, excerpt.sentenceIndex),
      complete: body === excerpt.text,
    });
    used += byteLength(line);
  }
  selected.sort((left, right) => left.seq - right.seq || left.sentenceIndex - right.sentenceIndex);
  return {
    text: selected.map(item => item.line).join(''),
    bytes: used,
    keys: selected.filter(item => item.complete).map(item => item.ref),
  };
}

function renderConstraintLayer(excerpts: readonly UserExcerpt[], maxBytes: number) {
  if (!excerpts.length || maxBytes <= 0) return { text: '', keys: [] };
  const header = '\n\n用户约束与更正摘录（原话，按时间顺序；后续用户消息优先。' +
    '若更晚原话明确撤回、取消或替换较早要求，以更晚原话为当前有效约束；较早原话仅供追溯，不得恢复为待执行要求）：';
  if (byteLength(header) >= maxBytes) return { text: clipContextText(header, maxBytes, true), keys: [] };
  const fitted = fitExcerptLines(excerpts, maxBytes - byteLength(header), maxExcerptBytes);
  return fitted.text ? { text: header + fitted.text, keys: fitted.keys } : { text: '', keys: [] };
}

function renderUserExcerptLayer(
  excerpts: readonly UserExcerpt[],
  maxBytes: number,
  header: string,
) {
  if (!excerpts.length || maxBytes <= 0) return { text: '', keys: [] };
  if (byteLength(header) >= maxBytes) return { text: clipContextText(header, maxBytes, true), keys: [] };
  const fitted = fitExcerptLines(excerpts, maxBytes - byteLength(header), maxExcerptBytes);
  return fitted.text ? { text: header + fitted.text, keys: fitted.keys } : { text: '', keys: [] };
}

function renderTargetLayer(
  original: { event: HistoryEvent; content: string } | undefined,
  decisions: readonly UserExcerpt[],
  maxBytes: number,
  written: ReadonlySet<string>,
) {
  if ((!original && !decisions.length) || maxBytes <= 0) return { text: '', originalIncluded: false, keys: [] };
  const header = '\n\n目标与最新决定：';
  if (byteLength(header) >= maxBytes) return { text: clipContextText(header, maxBytes, true), originalIncluded: false, keys: [] };
  const remainingAfterHeader = maxBytes - byteLength(header);
  const decisionFit = fitExcerptLines(decisions, remainingAfterHeader, maxExcerptBytes);
  let originalLine = '';
  let originalIncluded = false;
  let originalKeys: string[] = [];
  if (original) {
    const allOriginalRefs = sentenceRefs(original.event.seq, original.content);
    const prepared = prepareUserSentenceContent(original.content, original.event.seq, written);
    const prefix = '\n- 首轮需求 [用户消息 #' + original.event.seq + ' · ' + eventTime(original.event.createdAt) + ']：';
    const room = remainingAfterHeader - decisionFit.bytes - byteLength(prefix);
    if (prepared.content && room > 0) {
      const visible = clipContextText(prepared.content, room, true);
      if (visible) {
        originalLine = prefix + visible;
        originalKeys = visibleSentenceRefs(prepared.content, prepared.refs, visible);
        originalIncluded = allOriginalRefs.length > 0 &&
          allOriginalRefs.every(ref => written.has(ref) || originalKeys.includes(ref));
      }
    }
    if (!originalIncluded) {
      originalIncluded = allOriginalRefs.length > 0 && allOriginalRefs.every(ref => written.has(ref));
    }
  }
  const text = originalLine || decisionFit.text ? header + originalLine + decisionFit.text : '';
  return {
    text,
    originalIncluded,
    keys: [...decisionFit.keys, ...originalKeys],
  };
}

function collectChangedFiles(events: readonly HistoryEvent[]) {
  const files: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    const path = redactSensitiveStructuredText(string(value).replace(/\s+/gu, ' ')).trim();
    if (!path || seen.has(path) || files.length >= maxChangedFiles) return;
    seen.add(path);
    files.push(path);
  };
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type === 'snapshot_created') add(object(event.payload.snapshot).filePath);
    if (event.type === 'checkpoint_created') {
      const changes = object(event.payload.checkpoint).files;
      if (Array.isArray(changes)) {
        for (const change of changes) {
          const value = typeof change === 'string' ? change : object(change).filePath;
          add(value);
        }
      }
    }
    if (event.type === 'task_merged' && Array.isArray(event.payload.mergedFiles)) {
      for (const path of event.payload.mergedFiles) add(path);
    }
  }
  return files;
}

function collectTaskOutcomes(events: readonly HistoryEvent[]) {
  const outcomes: string[] = [];
  for (let index = events.length - 1; index >= 0 && outcomes.length < maxTaskResultEntries; index--) {
    const event = events[index];
    if (event.type === 'task_merged') {
      const paths = Array.isArray(event.payload.mergedFiles)
        ? event.payload.mergedFiles.filter(path => typeof path === 'string').slice(0, 5)
          .map(path => sanitizeInline(string(path).replace(/\s+/gu, ' '), 160))
        : [];
      const task = object(event.payload.task);
      const summary = sanitizeInline(string(task.summary) || string(task.role), 180);
      outcomes.push([paths.join('、'), summary].filter(Boolean).join(' · ') || '已合入');
    }
    if (event.type === 'task_completed' || event.type === 'task_discarded') {
      const task = object(event.payload.task);
      const rawStatus = string(task.status);
      const status = event.type === 'task_discarded' ? '已丢弃' : ({
        completed: '已完成（未合入）', failed: '失败', cancelled: '已取消',
      } as Record<string, string>)[rawStatus] || sanitizeInline(rawStatus, 60);
      const detail = sanitizeInline(string(task.summary) || string(task.errorMessage) || string(task.role), 180);
      const role = sanitizeInline(string(task.role), 100);
      if (status) outcomes.push([role, status, detail].filter(Boolean).join(' · '));
    }
  }
  return outcomes.reverse();
}

function collectVerificationResults(events: readonly HistoryEvent[], calls: ReadonlyMap<string, ToolCallInfo>) {
  const results: VerificationResult[] = [];
  for (let index = events.length - 1; index >= 0 && results.length < maxVerificationEntries; index--) {
    const event = events[index];
    if (event.type !== 'tool_result') continue;
    const toolName = resultToolName(event, calls);
    const normalizedTool = toolName.toLowerCase();
    const command = resultCommand(event, calls);
    const projectAction = normalizedTool === 'run_project_action';
    if (!projectAction &&
        !(shellToolNames.has(normalizedTool) && command && verificationCommandPattern.test(command))) continue;
    const output = objectValue(event.payload.output);
    const evaluated = evaluateVerification(event, toolName, output);
    const rawSummary = string(output.summary) || string(output.aggregatedOutput) || string(event.payload.summary);
    results.push({
      toolName,
      command,
      outcome: evaluated.outcome,
      detail: evaluated.detail,
      summary: rawSummary.trim() ? sanitizeInline(rawSummary, 180) : '',
    });
  }
  return results.reverse();
}

function fitTextLines(lines: readonly string[], maxBytes: number, newestFirst = false) {
  if (!lines.length || maxBytes <= 0) return { text: '', bytes: 0 };
  const indexes: number[] = [];
  let used = 0;
  const order = lines.map((_, index) => index);
  if (newestFirst) order.reverse();
  for (const index of order) {
    const line = lines[index];
    if (used + byteLength(line) <= maxBytes) {
      indexes.push(index);
      used += byteLength(line);
    } else if (!indexes.length) {
      const clipped = clipContextText(line, maxBytes, true);
      if (clipped) return { text: clipped, bytes: byteLength(clipped) };
    } else break;
  }
  if (newestFirst) indexes.sort((left, right) => left - right);
  return { text: indexes.map(index => lines[index]).join(''), bytes: used };
}

function renderChangedFileLine(files: readonly string[], maxBytes: number) {
  if (!files.length || maxBytes <= 0) return '';
  const prefix = '\n- 改动文件：';
  if (byteLength(prefix) >= maxBytes) return clipContextText(prefix, maxBytes, true);
  const shown: string[] = [];
  let used = byteLength(prefix);
  let hidden = 0;
  for (let index = 0; index < files.length; index++) {
    const path = clipContextText(files[index], 220, true);
    const separator = shown.length ? '、' : '';
    if (used + byteLength(separator + path) > maxBytes) {
      hidden = files.length - index;
      break;
    }
    shown.push(path);
    used += byteLength(separator + path);
  }
  if (!shown.length && files.length) {
    const room = maxBytes - byteLength(prefix);
    if (room > 0) shown.push(clipContextText(files[0], room, true));
    if (files.length > 1) hidden = files.length - 1;
  }
  let text = prefix + shown.join('、');
  if (hidden) {
    const note = '（另有 ' + hidden + ' 个未显示）';
    if (byteLength(text + note) <= maxBytes) text += note;
  }
  return clipContextText(text, maxBytes, true);
}

function renderExecutionLayer(
  events: readonly HistoryEvent[],
  calls: ReadonlyMap<string, ToolCallInfo>,
  gitStatus: string | undefined,
  maxBytes: number,
) {
  const files = collectChangedFiles(events);
  const verifications = collectVerificationResults(events, calls);
  const tasks = collectTaskOutcomes(events);
  if (!files.length && !verifications.length && !tasks.length && gitStatus === undefined) return '';
  const header = '\n\n改动文件与验证结果：';
  if (maxBytes <= 0) return '';
  if (byteLength(header) >= maxBytes) return clipContextText(header, maxBytes, true);
  let remaining = maxBytes - byteLength(header);
  const sections: string[] = [];

  if (files.length) {
    const filesBudget = Math.min(remaining, 1_100, Math.max(100, Math.floor(maxBytes * 0.42)));
    const fileLine = renderChangedFileLine(files, filesBudget);
    if (fileLine) {
      sections.push(fileLine);
      remaining -= byteLength(fileLine);
    }
  }

  const taskReserve = tasks.length ? Math.min(700, Math.floor(maxBytes * 0.24), remaining) : 0;
  if (verifications.length) {
    const lines = verifications.map(result => {
      const tool = sanitizeInline(result.toolName || '工具', 80);
      const command = result.command ? sanitizeInline(result.command.replace(/\s+/gu, ' '), 150) : '';
      const summary = result.outcome === 'unconfirmed' ? '' : sanitizeInline(result.summary, 180);
      return '\n- 验证：' + tool + (command ? ' · ' + command : '') + ' · ' + result.detail +
        (summary ? ' · ' + summary : '');
    });
    const fitted = fitTextLines(lines, Math.min(1_200, Math.max(0, remaining - taskReserve)), true);
    if (fitted.text) {
      sections.push(fitted.text);
      remaining -= fitted.bytes;
    }
  }

  if (tasks.length) {
    const lines = tasks.map(task => '\n- 编排结果：' + task);
    const fitted = fitTextLines(lines, Math.min(700, remaining), true);
    if (fitted.text) {
      sections.push(fitted.text);
      remaining -= fitted.bytes;
    }
  }

  if (gitStatus !== undefined && remaining > 0) {
    const git = clipContextText(
      redactSensitiveStructuredText('\n当前 Git 变更：\n' + (gitStatus || '无')), remaining, true,
    );
    if (git) sections.push(git);
  }
  return header + sections.join('');
}

function latestTerminalStatus(events: readonly HistoryEvent[]) {
  let latest: HistoryEvent | undefined;
  for (const event of events) {
    if (event.type !== 'turn_completed' && event.type !== 'turn_error') continue;
    if (!latest || event.seq > latest.seq) latest = event;
  }
  if (!latest) return '';
  if (latest.type === 'turn_completed') {
    return string(latest.payload.finishReason).toLowerCase() === 'aborted' ? '\n- 上轮状态：上轮已中止。' : '';
  }
  const message = sanitizeInline(string(latest.payload.message), 260);
  const rawCode = latest.payload.code;
  const code = typeof rawCode === 'number' && Number.isFinite(rawCode)
    ? String(rawCode)
    : sanitizeInline(string(rawCode), 40);
  const codeText = code ? '（错误码 ' + code + '）' : '';
  return '\n- 上轮状态：上轮异常' + (message ? '：' + message : '') + codeText;
}

function latestAssistantTodoLines(events: readonly HistoryEvent[]) {
  let latest: HistoryEvent | undefined;
  for (const event of events) {
    if (event.type !== 'assistant_message' || !string(event.payload.content).trim()) continue;
    if (!latest || event.seq > latest.seq) latest = event;
  }
  const content = latest ? redactSensitiveStructuredText(string(latest.payload.content)) : '';
  if (!content) return [];
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of content.replace(/\r\n?/gu, '\n').split('\n')) {
    const cleaned = rawLine.trim().replace(/^[-*+]\s+/u, '').replace(/^\d+[.)]\s+/u, '').trim();
    if (!cleaned || !assistantTodoPattern.test(cleaned)) continue;
    const meaningful = cleaned.replace(assistantTodoPattern, '').replace(/[\s:：\-—*#]/gu, '');
    const key = excerptKey(cleaned);
    if (!meaningful || !key || seen.has(key)) continue;
    seen.add(key);
    const visible = clipContextText(cleaned, maxTodoBytes, true);
    if (visible) lines.push('\n- 上轮助手报告（未核实）：' + visible);
    if (lines.length >= maxTodoExcerpts) break;
  }
  return lines;
}

function activeTaskLines(tasks: readonly AgentTaskRecord[]) {
  const active = tasks.filter(task => task.status === 'queued' || task.status === 'running');
  const shown = active.slice(0, 12).map(task => {
    const raw = task.id + ' · ' + task.role + ' · ' +
      (task.status === 'queued' ? '排队中' : '执行中') + ' · ' +
      (task.mode === 'workspace_write' ? '可写' : '只读') +
      (task.worktreeBranch ? ' · 工作树 ' + task.worktreeBranch : '');
    return '- ' + sanitizeInline(raw, 240);
  });
  return { lines: shown, total: active.length };
}

function renderStatusLayer(events: readonly HistoryEvent[], tasks: readonly AgentTaskRecord[], maxBytes: number) {
  const terminal = latestTerminalStatus(events);
  const todos = latestAssistantTodoLines(events);
  const active = activeTaskLines(tasks);
  if (!terminal && !todos.length && !active.total) return '';
  const header = '\n\n未完成事项与上轮状态：';
  if (maxBytes <= 0) return '';
  if (byteLength(header) >= maxBytes) return clipContextText(header, maxBytes, true);
  let remaining = maxBytes - byteLength(header);
  const sections: string[] = [];

  let terminalText = '';
  if (terminal && remaining > 0) {
    terminalText = clipContextText(terminal, Math.min(400, remaining), true);
    remaining -= byteLength(terminalText);
  }

  const activeReserve = active.total ? Math.min(500, Math.floor(remaining * 0.45)) : 0;
  let todoText = '';
  if (todos.length && remaining > 0) {
    const fitted = fitTextLines(todos, Math.min(1_400, Math.max(0, remaining - activeReserve)), false);
    todoText = fitted.text;
    remaining -= fitted.bytes;
  }

  if (active.total && remaining > 0) {
    const prefix = '\n后台任务（仍在运行，结果会在下一轮交接中补充）：';
    if (remaining > byteLength(prefix)) {
      const selected: string[] = [];
      let used = byteLength(prefix);
      for (const line of active.lines) {
        if (used + byteLength('\n' + line) > remaining) break;
        selected.push('\n' + line);
        used += byteLength('\n' + line);
      }
      let activeText = prefix + selected.join('');
      const hidden = Math.max(0, active.total - selected.length);
      const hiddenLine = hidden ? '\n- 另有 ' + hidden + ' 个后台任务' : '';
      if (hiddenLine && byteLength(activeText + hiddenLine) <= remaining) activeText += hiddenLine;
      else if (!selected.length) {
        const partial = clipContextText('\n' + (active.lines[0] ?? ''), remaining - byteLength(prefix), true);
        activeText = prefix + partial;
      }
      sections.push(activeText);
      remaining -= byteLength(activeText);
    }
  }

  if (terminalText) sections.push(terminalText);
  if (todoText) sections.push(todoText);
  return header + sections.join('');
}

type AttachmentEntry = { kind: '图片' | '文件'; name: string; mime: string; round: number; count: number };

export function attachmentName(value: string) {
  const leaf = value.replaceAll('\\', '/').replace(/\/+$/u, '').split('/').pop() ?? '';
  const name = leaf.replace(/[\x00-\x1f\x7f]/gu, '').trim().slice(0, 120);
  return name === '.' || name === '..' ? '' : name;
}

export function attachmentMime(value: string) {
  return /^[\w.+-]+\/[\w.+-]+$/u.test(value) ? value.slice(0, 80) : '';
}

/** 历史附件只交接名称、类型、来源轮次和数量，不复制字节，也不把本机路径带入新引擎。 */
function attachmentSummary(events: HistoryEvent[], relevant = events) {
  const orderedEvents = [...events].sort((left, right) => left.seq - right.seq);
  const orderedRelevant = [...relevant].sort((left, right) => left.seq - right.seq);
  const rounds = new Map<number, number>();
  let round = 0;
  for (const event of orderedEvents) {
    if (event.type === 'user_message') rounds.set(event.seq, ++round);
  }
  const entries = new Map<string, AttachmentEntry>();
  let total = 0;
  const add = (kind: AttachmentEntry['kind'], rawName: string, rawMime: string, sourceRound: number) => {
    const name = attachmentName(redactSensitiveStructuredText(rawName));
    if (!name) return;
    const mime = attachmentMime(rawMime);
    const key = sourceRound + '\0' + kind + '\0' + name + '\0' + mime;
    const current = entries.get(key);
    if (current) current.count++;
    else entries.set(key, { kind, name, mime, round: sourceRound, count: 1 });
    total++;
  };
  for (let index = orderedRelevant.length - 1; index >= 0; index--) {
    const event = orderedRelevant[index];
    if (event.type !== 'user_message') continue;
    const sourceRound = rounds.get(event.seq) ?? 0;
    const metas = Array.isArray(event.payload.attachments) ? event.payload.attachments : [];
    if (metas.length) {
      for (const value of metas) {
        const meta = object(value);
        add(string(meta.kind) === 'image' ? '图片' : '文件', string(meta.name), string(meta.mime), sourceRound);
      }
      continue;
    }
    const files = Array.isArray(event.payload.attachedFiles) ? event.payload.attachedFiles : [];
    for (const value of files) add('文件', string(value), '', sourceRound);
  }
  if (!entries.size) return '';
  const all = [...entries.values()];
  const shown = all.slice(0, maxAttachmentEntries);
  const shownCount = shown.reduce((count, item) => count + item.count, 0);
  const lines = shown.map(item =>
    '- ' + (item.round ? '第 ' + item.round + ' 轮 · ' : '') + item.name + '（' + item.kind +
    (item.mime ? '，' + item.mime : '') + (item.count > 1 ? ' ×' + item.count : '') + '）');
  if (total > shownCount) lines.push('- 另有 ' + (total - shownCount) + ' 个附件未列出');
  return '\n\n历史附件（按来源轮次区分）：\n' + lines.join('\n') +
    '\n旧附件仅保留引用清单，不会自动重传；如本轮确实需要读取某个缺失附件，请提示用户重新附上。';
}

function isVerificationToolResult(event: HistoryEvent, calls: ReadonlyMap<string, ToolCallInfo>) {
  if (event.type !== 'tool_result') return false;
  const toolName = resultToolName(event, calls).toLowerCase();
  if (toolName === 'run_project_action') return true;
  if (!shellToolNames.has(toolName)) return false;
  const command = resultCommand(event, calls);
  return Boolean(command && verificationCommandPattern.test(command));
}

function changesContext(event: HistoryEvent, calls: ReadonlyMap<string, ToolCallInfo>) {
  return dialogue(event) ||
    event.type === 'task_merged' ||
    event.type === 'task_completed' ||
    event.type === 'task_discarded' ||
    event.type === 'snapshot_created' ||
    event.type === 'checkpoint_created' ||
    event.type === 'turn_error' ||
    (event.type === 'turn_completed' && string(event.payload.finishReason).toLowerCase() === 'aborted') ||
    isVerificationToolResult(event, calls);
}

export class HandoffBuilder {
  // UTF-8 字节作为跨引擎预算代理。40 KB 按约 2.5 字节/token 估算约为 16K tokens。
  private readonly maxBytes: number;

  constructor(maxBytes = 40_000) {
    this.maxBytes = maxBytes;
  }

  mode(session: Pick<Session, 'summaryText'>, binding: SessionHarnessBinding | undefined, events: HistoryEvent[]): HandoffMode {
    const calls = buildToolCallIndex(events);
    const previous = events.reduce(
      (latest, event) => changesContext(event, calls) ? Math.max(latest, event.seq) : latest, 0,
    );
    if (binding?.externalSessionId) return binding.lastSyncedSeq >= previous ? 'resume' : 'delta_handoff';
    return events.some(event => changesContext(event, calls)) || session.summaryText ? 'full_handoff' : 'none';
  }

  build(session: Pick<Session, 'summaryText' | 'compactedBeforeSeq'>, binding: SessionHarnessBinding | undefined,
    events: HistoryEvent[], gitStatus?: string, maxBytes = this.maxBytes,
    historyLookup = true, workflowOrigins: readonly WorkflowReportOrigin[] = [],
    activeTasks: readonly AgentTaskRecord[] = []): { mode: HandoffMode; prefix?: string } {
    const currentEvents = filterCurrentWorkflowReports(events, workflowOrigins)
      .slice().sort((left, right) => left.seq - right.seq);
    const mode = this.mode(session, binding, currentEvents);
    if (mode === 'none' || mode === 'resume') return { mode };
    const delta = mode === 'delta_handoff';
    // mode 以 completed 判 resume（见 mode()）；delta 内容下限取双游标较大者，
    // 已送达但未完成的轮次只补 turn_error 等后续事件，不重发用户原文。
    const relevant = delta
      ? currentEvents.filter(event => event.seq > Math.max(binding!.lastSyncedSeq, binding!.deliveredThroughSeq ?? 0))
      : currentEvents;
    const calls = buildToolCallIndex(currentEvents);
    const userContext = collectUserContext(relevant, delta);
    const allMessages = relevant.filter(dialogue);
    const original = delta ? undefined : userContext.original;
    const candidates = allMessages.filter(event => event.seq !== original?.event.seq);
    let messages = candidates;
    if (!delta) {
      const uncompacted = candidates.filter(event => event.seq > (session.compactedBeforeSeq ?? 0));
      if (uncompacted.length) messages = uncompacted;
      const turn = (event: HistoryEvent) => event.payload.turnId ?? event.seq;
      const recent = new Set([...new Set(messages.map(turn).reverse())].slice(0, maxFullTurns));
      messages = messages.filter(event => recent.has(turn(event)));
    }
    const recentUserSeqs = new Set(messages.filter(dialogue).map(event => event.seq));

    const heading = delta ? '[引擎交接：上次运行后新增的对话]' : '[引擎交接：会话历史]';
    const budget = Math.max(0, Math.min(this.maxBytes, maxBytes));
    if (budget === 0) return { mode };
    const headingBytes = Buffer.byteLength(heading);
    if (headingBytes >= budget) return { mode, prefix: clipContextText(heading, budget, true) };
    const totalAvailable = budget - headingBytes;
    let remaining = totalAvailable;
    const lookupReserve = Math.min(totalAvailable, delta ? 180 : 260);
    const sections: string[] = [];
    const writtenUserRefs = new Set<string>();
    const layerBudget = (share: number, cap: number) => Math.min(
      cap,
      Math.floor(totalAvailable * share),
      Math.max(0, remaining - lookupReserve),
    );
    const append = (section: string, allocated: number) => {
      if (!section || allocated <= 0) return false;
      const safe = clipContextText(redactSensitiveStructuredText(section), allocated, true);
      if (!safe) return false;
      sections.push(safe);
      remaining -= byteLength(safe);
      return true;
    };
    const take = (value: string, share: number, cap: number) => {
      if (!value) return '';
      const allocated = layerBudget(share, cap);
      if (allocated <= 0) return '';
      // 必须先对完整字段脱敏再裁剪，避免长凭据被截断后绕过敏感字段识别。
      const clipped = clipContextText(redactSensitiveStructuredText(value), allocated, true);
      if (clipped) remaining -= byteLength(clipped);
      return clipped;
    };

    const constraintBudget = layerBudget(0.16, 3_200);
    const constraint = renderConstraintLayer(userContext.constraints, constraintBudget);
    if (append(constraint.text, constraintBudget)) {
      for (const ref of constraint.keys) writtenUserRefs.add(ref);
    }

    const targetBudget = layerBudget(0.18, 3_600);
    const target = renderTargetLayer(original, userContext.decisions, targetBudget, writtenUserRefs);
    if (append(target.text, targetBudget)) {
      for (const ref of target.keys) writtenUserRefs.add(ref);
    }

    const recentUsers = selectLaterUserExcerpts(messages, new Set(), writtenUserRefs, maxLaterUserExcerpts);
    const recentUserBudget = recentUsers.length
      ? Math.min(
        1_800,
        Math.max(480, Math.floor(totalAvailable * 0.08)),
        Math.max(0, remaining - lookupReserve),
      )
      : 0;
    const recentUserLayer = renderUserExcerptLayer(
      recentUsers,
      recentUserBudget,
      '\n\n近期用户原话（优先于助手回复保留；较新发言优先）：',
    );
    const recentUserSection = recentUserBudget > 0
      ? clipContextText(redactSensitiveStructuredText(recentUserLayer.text), recentUserBudget, true)
      : '';
    if (recentUserSection) {
      remaining -= byteLength(recentUserSection);
      for (const ref of recentUserLayer.keys) writtenUserRefs.add(ref);
    }

    const laterUsers = delta
      ? []
      : selectLaterUserExcerpts(relevant, recentUserSeqs, writtenUserRefs, maxLaterUserExcerpts);
    const laterUserBudget = laterUsers.length
      ? Math.min(
        2_400,
        Math.max(480, Math.floor(totalAvailable * 0.10)),
        Math.max(0, remaining - lookupReserve),
      )
      : 0;
    const laterUserLayer = renderUserExcerptLayer(
      laterUsers,
      laterUserBudget,
      '\n\n后续用户原话（未进入近期对话；较新发言优先保留）：',
    );
    if (append(laterUserLayer.text, laterUserBudget)) {
      for (const ref of laterUserLayer.keys) writtenUserRefs.add(ref);
    }

    const executionBudget = layerBudget(delta ? 0.14 : 0.18, 3_200);
    append(renderExecutionLayer(relevant, calls, gitStatus, executionBudget), executionBudget);

    const statusBudget = layerBudget(0.12, 2_200);
    append(renderStatusLayer(relevant, activeTasks, statusBudget), statusBudget);
    if (recentUserSection) sections.push(recentUserSection);

    const summary = take(!delta && session.summaryText ? '\n\n历史摘要：\n' + session.summaryText : '', 0.10, 2_800);
    if (summary) sections.push(summary);
    const attachments = take(attachmentSummary(events, relevant), delta ? 0.08 : 0.10, 1_800);
    if (attachments) sections.push(attachments);

    const included = new Set<number>();
    if (original && target.originalIncluded) included.add(original.event.seq);
    let dialogueBudget = Math.max(0, remaining - lookupReserve);
    const lines: Array<{ index: number; line: string }> = [];
    let sawLatest = false;
    for (let index = messages.length - 1; index >= 0 && dialogueBudget > 0; index--) {
      const event = messages[index];
      const explicitWorkflow = string(event.payload.sourceKind) === 'workflow' || Boolean(string(event.payload.workflowRunId));
      const turnId = string(event.payload.turnId);
      const legacyWorkflow = event.type === 'assistant_message' && Boolean(turnId) &&
        workflowOrigins.some(origin => origin.turnId === turnId);
      const roleLabel = event.type === 'assistant_message'
        ? (explicitWorkflow || legacyWorkflow ? '编排报告' : '助手') : '用户';
      const label = '\n' + roleLabel + ' #' + event.seq + '：';
      const safeContent = redactSensitiveStructuredText(string(event.payload.content)).trim();
      const userEvent = event.type === 'user_message' || event.type === 'turn_instruction';
      const content = userEvent
        ? prepareUserSentenceContent(safeContent, event.seq, writtenUserRefs).content
        : safeContent;
      if (!content) continue;
      const latest = !sawLatest;
      sawLatest = true;
      const maxContent = latest
        ? maxLatestMessage
        : event.type === 'assistant_message' ? maxAssistantMessage : maxUserMessage;
      const contentBudget = Math.min(maxContent, dialogueBudget - byteLength(label));
      if (contentBudget <= 0) break;
      const visible = clipContextText(content, contentBudget, true);
      if (!visible) break;
      if (visible === content) included.add(event.seq);
      const line = label + visible;
      lines.push({ index, line });
      dialogueBudget -= byteLength(line);
    }
    lines.sort((left, right) => left.index - right.index);
    const dialogueText = lines.map(item => item.line).join('');
    if (dialogueText) {
      sections.push(dialogueText);
      remaining -= byteLength(dialogueText);
    }
    for (const event of allMessages) {
      if (event.type !== 'user_message' && event.type !== 'turn_instruction') continue;
      const refs = sentenceRefs(event.seq, redactSensitiveStructuredText(string(event.payload.content)));
      if (refs.length && refs.every(ref => writtenUserRefs.has(ref))) included.add(event.seq);
    }
    const omitted = allMessages
      .filter(event => !included.has(event.seq) && string(event.payload.content).trim())
      .sort((left, right) => left.seq - right.seq);
    const first = omitted[0]?.seq;
    const last = omitted.at(-1)?.seq;
    // 只有目标引擎确实能拿到 read_session_history 工具时才提示按序号回查。
    const lookupRaw = first === undefined ? '' : '\n\n' + (historyLookup
      ? '历史有省略，可用 read_session_history 按序号回查 #' + first + (last === first ? '。' : ' 至 #' + last + '。')
      : '历史有省略：更早的对话未包含在本次交接中。');
    const lookup = lookupRaw ? clipContextText(lookupRaw, Math.min(remaining, lookupReserve), false) : '';
    return { mode, prefix: heading + sections.join('') + lookup };
  }
}
