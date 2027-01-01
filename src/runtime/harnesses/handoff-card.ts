import { attachmentIdPattern } from '../../shared/contract.ts';
import { redactSensitiveText } from '../../shared/redaction.ts';
import type {
  AttachmentInput, AttachmentMeta, HistoryEvent, SessionHandoffAttachment, SessionHandoffCard,
  SessionHandoffCodeReference, SessionHandoffExcerpt, SessionHandoffSelection, WorkflowAttachmentRef,
} from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import type { StoredHandoffSelection } from '../../storage/db.ts';
import { parseCodeQuoteReference, type CodeQuoteReference } from '../../../common/code-reference.ts';
import { workspaceAttachmentMime } from '../attachments.ts';
import { attachmentMime, attachmentName } from './handoff.ts';
import { object, string } from './types.ts';

const maxExcerptLength = 4_000;
const maxCodeExcerptLength = 4_000;
const maxAttachmentCandidates = 50;
const maxExcerptCandidates = 80;
const maxCodeReferenceCandidates = 80;

export type WorkflowReportOrigin = {
  runId: string;
  turnId: string;
  name: string;
  revision?: number;
  prompt?: string;
  attachments?: readonly WorkflowAttachmentRef[];
};

function workflowReportIdentity(
  event: HistoryEvent,
  origins: readonly WorkflowReportOrigin[],
): { runId?: string; label: string; origin?: WorkflowReportOrigin } | undefined {
  if (event.type !== 'assistant_message') return undefined;
  const explicit = string(event.payload.workflowRunId);
  const turnId = string(event.payload.turnId);
  const origin = origins.find(item => explicit ? item.runId === explicit : Boolean(turnId && item.turnId === turnId));
  const marked = string(event.payload.sourceKind) === 'workflow' || Boolean(explicit) || Boolean(origin);
  if (!marked) return undefined;
  return {
    ...(origin?.runId || explicit ? { runId: origin?.runId ?? explicit } : {}),
    label: origin?.name ? '编排「' + origin.name + '」' : '多 Agent 编排',
    ...(origin ? { origin } : {}),
  };
}

function workflowAttachmentPublicId(runId: string, index: number) {
  return 'workflow:' + runId + ':' + index;
}

export type HandoffConfirmInput =
  | { harnessId: string; kind: 'attachment'; sourceSeq: number; attachmentId: string }
  | { harnessId: string; kind: 'excerpt'; sourceSeq: number; excerpt: string; startOffset?: number; endOffset?: number }
  | { harnessId: string; kind: 'code'; sourceSeq: number; referenceId: string };

type InternalAttachment = AttachmentMeta & {
  publicId: string;
  round: number;
  turnId?: string;
  sourcePrompt: string;
};

function clip(value: string, limit: number) {
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
}

/** 摘录提交值必须是原文子串，不把展示省略号混入可提交字段，也不切断 UTF-16 代理对。 */
function excerptSlice(value: string, limit: number) {
  if (value.length <= limit) return value;
  let end = limit;
  const boundary = value.charCodeAt(end - 1);
  if (boundary >= 0xd800 && boundary <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

/** 展示与预览统一先脱敏再截断，避免截断边界切开凭据导致泄露。 */
function compact(value: string, limit: number) {
  return clip(redactSensitiveText(value).replace(/\s+/gu, ' ').trim(), limit);
}

function positiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

interface ExtractedCodeReference {
  index: number;
  reference: CodeQuoteReference;
  language?: string;
  excerpt: string;
  fullLength: number;
  truncated: boolean;
}

function longestBacktickRun(value: string) {
  let longest = 0;
  let current = 0;
  for (const char of value) {
    if (char === '`') {
      current++;
      longest = Math.max(longest, current);
    } else {
      current = 0;
    }
  }
  return longest;
}

function safeLanguage(value: unknown) {
  const language = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z0-9_+.-]{1,24}$/u.test(language) ? language : '';
}

/** 只识别「> 引用 `路径:行号`」后紧跟的代码围栏，忽略普通代码块里的相似文本。 */
function extractCodeReferences(content: string): ExtractedCodeReference[] {
  const lines = content.replace(/\r\n?/gu, '\n').split('\n');
  const result: ExtractedCodeReference[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const quoted = /^ {0,3}> 引用 `([^`]+)`\s*$/u.exec(lines[cursor]);
    if (quoted) {
      const reference = parseCodeQuoteReference(quoted[1]);
      let openingIndex = cursor + 1;
      if (openingIndex < lines.length && !lines[openingIndex].trim()) openingIndex++;
      const opening = openingIndex < lines.length
        ? /^ {0,3}(`{3,})([A-Za-z0-9_+.-]{0,24})\s*$/u.exec(lines[openingIndex])
        : null;
      if (reference && opening) {
        let closingIndex = -1;
        for (let index = openingIndex + 1; index < lines.length; index++) {
          const closing = /^ {0,3}(`{3,})\s*$/u.exec(lines[index]);
          if (closing && closing[1].length >= opening[1].length) {
            closingIndex = index;
            break;
          }
        }
        if (closingIndex > openingIndex) {
          const snippet = lines.slice(openingIndex + 1, closingIndex).join('\n');
          if (snippet.trim()) {
            result.push({
              index: result.length,
              reference,
              ...(opening[2] ? { language: opening[2].toLowerCase() } : {}),
              excerpt: excerptSlice(snippet, maxCodeExcerptLength),
              fullLength: snippet.length,
              truncated: snippet.length > maxCodeExcerptLength,
            });
          }
          cursor = closingIndex + 1;
          continue;
        }
      }
    }
    const fence = /^ {0,3}(`{3,})/u.exec(lines[cursor]);
    if (fence) {
      let closingIndex = -1;
      for (let index = cursor + 1; index < lines.length; index++) {
        const closing = /^ {0,3}(`{3,})\s*$/u.exec(lines[index]);
        if (closing && closing[1].length >= fence[1].length) {
          closingIndex = index;
          break;
        }
      }
      if (closingIndex < 0) break;
      cursor = closingIndex + 1;
      continue;
    }
    cursor++;
  }
  return result;
}

/**
 * 卡片中的附件始终带来源轮次，避免两个同名文件在切换时无法区分。
 * 这里只保留用于再次附加的最小元数据，不把本机绝对路径返回给前端。
 */
function collectAttachments(event: HistoryEvent, round: number, sourcePrompt: string): InternalAttachment[] {
  const turnId = string(event.payload.turnId) || undefined;
  const result: InternalAttachment[] = [];
  const metas = Array.isArray(event.payload.attachments) ? event.payload.attachments : [];
  if (metas.length) {
    for (const [index, value] of metas.entries()) {
      const meta = object(value);
      const path = string(meta.path);
      const rawName = string(meta.name) || path;
      const name = attachmentName(rawName);
      if (!name) continue;
      const id = string(meta.id);
      const kind = string(meta.kind) === 'image' ? 'image' as const : 'file' as const;
      const mime = attachmentMime(string(meta.mime));
      const attachmentId = !path && attachmentIdPattern.test(id) ? id : undefined;
      result.push({
        id, kind, name, mime, size: positiveInteger(meta.size),
        ...(path ? { path } : {}),
        publicId: event.seq + ':' + (attachmentId ?? 'item-' + index),
        round, sourcePrompt,
        ...(turnId ? { turnId } : {}),
      });
    }
    return result;
  }
  const files = Array.isArray(event.payload.attachedFiles) ? event.payload.attachedFiles : [];
  for (const [index, value] of files.entries()) {
    const path = string(value);
    const name = attachmentName(path);
    if (!name) continue;
    result.push({
      id: '', kind: 'file', name, mime: workspaceAttachmentMime(path), size: 0, path,
      publicId: event.seq + ':legacy-' + index, round, sourcePrompt,
      ...(turnId ? { turnId } : {}),
    });
  }
  return result;
}

function publicAttachment(
  item: InternalAttachment, seq: number, turnId: string | undefined, round: number, sourcePrompt: string,
): SessionHandoffAttachment {
  const storedId = item.id && attachmentIdPattern.test(item.id) && !item.path ? item.id : undefined;
  return {
    id: item.publicId, ...(storedId ? { attachmentId: storedId } : {}),
    seq, ...(turnId ? { turnId } : {}), round, kind: item.kind, name: item.name,
    mime: item.mime, size: item.size, sourcePrompt,
  };
}

export function publicSelection({ payload: _payload, ...selection }: StoredHandoffSelection): SessionHandoffSelection {
  return selection;
}

export function buildSessionHandoffCard(
  sessionId: string,
  harnessId: string,
  events: HistoryEvent[],
  pending: StoredHandoffSelection[],
  workflowOrigins: readonly WorkflowReportOrigin[] = [],
): SessionHandoffCard {
  const attachments: SessionHandoffAttachment[] = [];
  const excerpts: SessionHandoffExcerpt[] = [];
  const codeReferences: SessionHandoffCodeReference[] = [];
  let round = 0;
  const userTurnIds = new Set<string>();

  for (const event of events) {
    const payload = event.payload;
    const turnId = string(payload.turnId) || undefined;
    const workflowReport = workflowReportIdentity(event, workflowOrigins);
    const addCodeReferences = (
      content: string,
      role: SessionHandoffCodeReference['role'],
      workflow?: { runId?: string; label: string },
    ) => {
      for (const item of extractCodeReferences(content)) {
        codeReferences.push({
          id: 'code:' + event.seq + ':' + item.index,
          seq: event.seq,
          ...(turnId ? { turnId } : {}),
          round,
          role,
          ...(workflow?.runId ? { sourceRunId: workflow.runId } : {}),
          ...(workflow ? { sourceLabel: workflow.label } : {}),
          path: item.reference.path,
          startLine: item.reference.startLine,
          endLine: item.reference.endLine,
          reference: item.reference.raw,
          ...(item.language ? { language: item.language } : {}),
          excerpt: item.excerpt,
          fullLength: item.fullLength,
          truncated: item.truncated,
        });
      }
    };
    if (event.type === 'user_message') {
      round++;
      if (turnId) userTurnIds.add(turnId);
      const content = string(payload.content);
      if (content.trim()) {
        const visible = excerptSlice(content, maxExcerptLength);
        excerpts.push({
          id: 'user:' + event.seq, seq: event.seq, ...(turnId ? { turnId } : {}), round,
          role: 'user', content: visible, fullLength: content.length, truncated: visible.length < content.length,
        });
        addCodeReferences(content, 'user');
      }
      const sourcePrompt = compact(content, 120);
      for (const item of collectAttachments(event, round, sourcePrompt)) {
        attachments.push(publicAttachment(item, event.seq, turnId, round, sourcePrompt));
      }
      continue;
    }
    if (workflowReport) {
      if (!turnId || !userTurnIds.has(turnId)) round++;
      const content = string(payload.content);
      if (content.trim()) {
        const visible = excerptSlice(content, maxExcerptLength);
        excerpts.push({
          id: 'workflow:' + (workflowReport.runId ?? '-') + ':' + event.seq, seq: event.seq,
          ...(turnId ? { turnId } : {}), round, role: 'assistant',
          content: visible, fullLength: content.length, truncated: visible.length < content.length,
          ...(workflowReport.runId ? { sourceRunId: workflowReport.runId } : {}),
          sourceLabel: workflowReport.label,
        });
        addCodeReferences(content, 'assistant', workflowReport);
        const origin = workflowReport.origin;
        if (origin && workflowReport.runId) {
          for (const [index, ref] of (origin.attachments ?? []).entries()) {
            const name = attachmentName(ref.name);
            if (!name) continue;
            const uploadedId = ref.source === 'uploaded' && ref.id && attachmentIdPattern.test(ref.id) ? ref.id : undefined;
            attachments.push({
              id: workflowAttachmentPublicId(workflowReport.runId, index),
              ...(uploadedId ? { attachmentId: uploadedId } : {}),
              seq: event.seq, ...(turnId ? { turnId } : {}), round,
              kind: ref.kind, name, mime: attachmentMime(ref.mime), size: positiveInteger(ref.size),
              sourcePrompt: compact(origin.prompt || workflowReport.label, 120),
              sourceRunId: workflowReport.runId, sourceLabel: workflowReport.label,
            });
          }
        }
      }
      continue;
    }
    if (event.type === 'turn_instruction' && round > 0) {
      const content = string(payload.content);
      if (content.trim()) {
        const visible = excerptSlice(content, maxExcerptLength);
        excerpts.push({
          id: 'instruction:' + event.seq, seq: event.seq, ...(turnId ? { turnId } : {}), round,
          role: 'user', content: visible, fullLength: content.length, truncated: visible.length < content.length,
        });
        addCodeReferences(content, 'user');
      }
      continue;
    }
    if (event.type === 'assistant_message' && round > 0) {
      const content = string(payload.content);
      if (content.trim()) {
        const visible = excerptSlice(content, maxExcerptLength);
        excerpts.push({
          id: 'assistant:' + event.seq, seq: event.seq, ...(turnId ? { turnId } : {}), round,
          role: 'assistant', content: visible, fullLength: content.length, truncated: visible.length < content.length,
        });
        addCodeReferences(content, 'assistant');
      }
    }
  }

  return {
    sessionId, harnessId,
    attachments: attachments.slice(-maxAttachmentCandidates),
    excerpts: excerpts.slice(-maxExcerptCandidates),
    codeReferences: codeReferences.slice(-maxCodeReferenceCandidates),
    pending: pending.map(publicSelection),
  };
}

function roundAt(events: HistoryEvent[], seq: number, origins: readonly WorkflowReportOrigin[] = []) {
  let round = 0;
  const userTurnIds = new Set<string>();
  for (const event of events) {
    const turnId = string(event.payload.turnId);
    if (event.type === 'user_message') {
      round++;
      if (turnId) userTurnIds.add(turnId);
    } else if (workflowReportIdentity(event, origins) && (!turnId || !userTurnIds.has(turnId))) {
      round++;
    }
    if (event.seq >= seq) break;
  }
  return round;
}

function findAttachment(events: HistoryEvent[], seq: number, id: string) {
  const event = events.find(item => item.seq === seq && item.type === 'user_message');
  if (!event) return undefined;
  const round = roundAt(events, seq);
  const sourcePrompt = compact(string(event.payload.content), 120);
  const match = collectAttachments(event, round, sourcePrompt).find(item =>
    item.publicId === id || Boolean(item.id && item.id === id));
  return match ? { event, round, match } : undefined;
}

function findWorkflowAttachment(
  events: HistoryEvent[],
  seq: number,
  id: string,
  origins: readonly WorkflowReportOrigin[],
) {
  const event = events.find(item => item.seq === seq && item.type === 'assistant_message');
  if (!event) return undefined;
  const report = workflowReportIdentity(event, origins);
  const origin = report?.origin;
  if (!report || !origin) return undefined;
  const index = (origin.attachments ?? []).findIndex((_, position) => workflowAttachmentPublicId(origin.runId, position) === id);
  const ref = index >= 0 ? origin.attachments?.[index] : undefined;
  if (!ref) return undefined;
  const name = attachmentName(ref.name);
  if (!name) return undefined;
  return { event, round: roundAt(events, seq, origins), ref, name, runId: origin.runId, label: report.label, prompt: origin.prompt };
}

/**
 * 校验并解析用户明确确认的交接项。摘录必须来自所选历史事件，不能借卡片注入任意文本。
 */
export function resolveHandoffSelection(
  events: HistoryEvent[],
  input: HandoffConfirmInput,
  workflowOrigins: readonly WorkflowReportOrigin[] = [],
): Omit<StoredHandoffSelection, 'id' | 'sessionId' | 'harnessId' | 'status' | 'createdAt'> {
  if (input.kind === 'attachment') {
    const found = findAttachment(events, input.sourceSeq, input.attachmentId);
    if (!found) {
      const workflowFound = findWorkflowAttachment(events, input.sourceSeq, input.attachmentId, workflowOrigins);
      if (workflowFound) {
        const { event, round, ref, name, runId, label, prompt } = workflowFound;
        const meta: AttachmentMeta = {
          id: ref.source === 'uploaded' && ref.id ? ref.id : '', kind: ref.kind, name,
          mime: attachmentMime(ref.mime), size: positiveInteger(ref.size),
          ...(ref.source === 'workspace' && ref.path ? { path: ref.path } : {}),
        };
        const size = meta.size > 0
          ? (meta.size >= 1024 * 1024 ? (meta.size / 1024 / 1024).toFixed(1) + ' MB'
            : meta.size >= 1024 ? Math.round(meta.size / 1024) + ' KB' : meta.size + ' B')
          : '';
        return {
          kind: 'attachment', sourceSeq: event.seq, round,
          ...(string(event.payload.turnId) ? { sourceTurnId: string(event.payload.turnId) } : {}),
          label: '第 ' + round + ' 轮 · ' + label + '附件「' + name + '」',
          preview: [meta.kind === 'image' ? '图片' : '文件', meta.mime, size].filter(Boolean).join(' · '),
          payload: {
            attachment: meta, workflowRunId: runId,
            ...(prompt ? { workflowPrompt: prompt } : {}),
          },
        };
      }
    }
    if (!found) throw new ApiError(40401, '未找到要交接的旧附件，请刷新交接卡后重试');
    const { event, round, match } = found;
    const name = match.name;
    const size = match.size > 0
      ? (match.size >= 1024 * 1024 ? (match.size / 1024 / 1024).toFixed(1) + ' MB'
        : match.size >= 1024 ? Math.round(match.size / 1024) + ' KB' : match.size + ' B')
      : '';
    const meta: AttachmentMeta = {
      id: match.id, kind: match.kind, name: match.name, mime: match.mime, size: match.size,
      ...(match.path ? { path: match.path } : {}),
    };
    return {
      kind: 'attachment', sourceSeq: event.seq, round,
      ...(string(event.payload.turnId) ? { sourceTurnId: string(event.payload.turnId) } : {}),
      label: '第 ' + round + ' 轮 · ' + name,
      preview: [match.kind === 'image' ? '图片' : '文件', match.mime, size].filter(Boolean).join(' · '),
      payload: { attachment: meta },
    };
  }

  const event = events.find(item => item.seq === input.sourceSeq);
  const content = event ? string(event.payload.content) : '';
  if (!event || !content.trim() ||
      !['user_message', 'turn_instruction', 'assistant_message'].includes(event.type)) {
    throw new ApiError(40401, '未找到对应的历史消息，请刷新交接卡后重试');
  }
  if (input.kind === 'code') {
    const round = roundAt(events, event.seq, workflowOrigins);
    const workflowReport = workflowReportIdentity(event, workflowOrigins);
    if (round < 1) throw new ApiError(40001, '所选内容还未形成完整对话轮次');
    const role = event.type === 'assistant_message' ? 'assistant' as const : 'user' as const;
    const found = extractCodeReferences(content).find(item => 'code:' + event.seq + ':' + item.index === input.referenceId);
    if (!found) throw new ApiError(40401, '未找到对应的历史代码引用，请刷新交接卡后重试');
    const roleLabel = workflowReport ? workflowReport.label : role === 'assistant' ? '助手' : '用户';
    return {
      kind: 'code', sourceSeq: event.seq, round,
      ...(string(event.payload.turnId) ? { sourceTurnId: string(event.payload.turnId) } : {}),
      label: '第 ' + round + ' 轮 · ' + roleLabel + '代码引用',
      preview: compact(found.reference.raw + ' · ' + found.excerpt, 120),
      payload: {
        reference: found.reference.raw,
        path: found.reference.path,
        startLine: found.reference.startLine,
        endLine: found.reference.endLine,
        ...(found.language ? { language: found.language } : {}),
        excerpt: found.excerpt,
        fullLength: found.fullLength,
        truncated: found.truncated,
        role,
        ...(workflowReport?.runId ? { workflowRunId: workflowReport.runId } : {}),
      },
    };
  }
  let matchedExcerpt = '';
  if (typeof input.startOffset === 'number' && typeof input.endOffset === 'number' &&
      Number.isSafeInteger(input.startOffset) && Number.isSafeInteger(input.endOffset) &&
      input.startOffset >= 0 && input.endOffset > input.startOffset && input.endOffset <= content.length) {
    // 优先按原文区间偏移提取，严禁使用脱敏文本反查原文。
    matchedExcerpt = content.slice(input.startOffset, input.endOffset).trim();
  } else {
    const rawExcerpt = input.excerpt.trim();
    if (rawExcerpt && content.includes(rawExcerpt)) matchedExcerpt = rawExcerpt;
  }
  if (!matchedExcerpt) {
    throw new ApiError(40001, '交接摘录必须来自所选历史消息，请重新选择或调整范围');
  }
  const round = roundAt(events, event.seq, workflowOrigins);
  if (round < 1) throw new ApiError(40001, '所选内容还未形成完整对话轮次');
  const workflowReport = workflowReportIdentity(event, workflowOrigins);
  const role = workflowReport ? workflowReport.label : event.type === 'assistant_message' ? '助手' : '用户';
  const safeExcerpt = redactSensitiveText(matchedExcerpt);
  return {
    kind: 'excerpt', sourceSeq: event.seq, round,
    ...(string(event.payload.turnId) ? { sourceTurnId: string(event.payload.turnId) } : {}),
    label: '第 ' + round + ' 轮 · ' + role + '摘录',
    preview: compact(safeExcerpt, 120),
    payload: {
      excerpt: safeExcerpt,
      role: event.type === 'assistant_message' ? 'assistant' : 'user',
      ...(typeof input.startOffset === 'number' && typeof input.endOffset === 'number'
        ? { startOffset: input.startOffset, endOffset: input.endOffset }
        : {}),
      ...(workflowReport?.runId ? { workflowRunId: workflowReport.runId } : {}),
    },
  };
}

function codeReferenceContext(selection: StoredHandoffSelection) {
  const reference = parseCodeQuoteReference(string(selection.payload.reference));
  const excerpt = redactSensitiveText(string(selection.payload.excerpt));
  if (!reference || !excerpt.trim()) return '';
  const role = string(selection.payload.role) === 'assistant' ? '助手' : '用户';
  const language = safeLanguage(selection.payload.language);
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(excerpt) + 1));
  const truncated = selection.payload.truncated === true || positiveInteger(selection.payload.fullLength) > excerpt.length;
  return [
    '来自第 ' + selection.round + ' 轮（' + role + '）· `' + reference.raw + '`：',
    fence + language,
    excerpt,
    fence,
    ...(truncated ? ['（摘录已截断，仅交接以上内容。）'] : []),
  ].join('\n');
}

/** 将用户确认的摘录与代码引用整理成下一轮请求中的独立上下文块。 */
export function selectedHandoffContext(selections: StoredHandoffSelection[]) {
  const excerpts = selections.filter(selection => selection.kind === 'excerpt');
  const codeReferences = selections.filter(selection => selection.kind === 'code');
  const sections: string[] = [];
  const excerptBlocks = excerpts.map(selection => {
    const content = redactSensitiveText(string(selection.payload.excerpt));
    if (!content) return '';
    const role = string(selection.payload.role) === 'assistant' ? '助手' : '用户';
    return '来自第 ' + selection.round + ' 轮（' + role + '）：\n' + content;
  }).filter(Boolean);
  if (excerptBlocks.length) {
    sections.push('[用户确认交接的历史摘录]\n' +
      '以下内容由用户从旧会话中明确选择交给当前引擎，用于延续任务；当前轮的具体要求仍以下方消息为准。\n\n' +
      excerptBlocks.join('\n\n'));
  }
  const codeBlocks = codeReferences.map(codeReferenceContext).filter(Boolean);
  if (codeBlocks.length) {
    sections.push('[用户确认交接的代码引用]\n' +
      '以下代码摘录由用户从旧会话中明确选择交给当前引擎，仅用于延续任务；不会自动重传整份文件，当前轮的具体要求仍以下方消息为准。\n\n' +
      codeBlocks.join('\n\n'));
  }
  return sections.join('\n\n');
}

/** 将用户确认的旧附件还原为当前轮的附件引用；卡片默认不会走到这里。 */
export function selectedHandoffAttachments(selections: StoredHandoffSelection[]) {
  const result: { selectionId: string; input: AttachmentInput }[] = [];
  for (const selection of selections) {
    if (selection.kind !== 'attachment') continue;
    const meta = object(selection.payload.attachment);
    const kind = string(meta.kind) === 'image' ? 'image' as const : 'file' as const;
    const path = string(meta.path);
    if (path) {
      result.push({ selectionId: selection.id, input: { kind: 'file', path } });
      continue;
    }
    const id = string(meta.id);
    if (attachmentIdPattern.test(id)) {
      result.push({
        selectionId: selection.id,
        input: kind === 'image' ? { kind: 'image', id } : { kind: 'file', id },
      });
    }
  }
  return result;
}
