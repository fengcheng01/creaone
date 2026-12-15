import { attachmentIdPattern } from '../../shared/contract.ts';
import type {
  AttachmentInput, AttachmentMeta, HistoryEvent, SessionHandoffAttachment, SessionHandoffCard, SessionHandoffExcerpt,
  SessionHandoffSelection,
} from '../../shared/contract.ts';
import { ApiError } from '../../shared/errors.ts';
import type { StoredHandoffSelection } from '../../storage/db.ts';
import { workspaceAttachmentMime } from '../attachments.ts';
import { attachmentMime, attachmentName } from './handoff.ts';
import { object, string } from './types.ts';

const maxExcerptLength = 4_000;
const maxAttachmentCandidates = 50;
const maxExcerptCandidates = 80;

export type HandoffConfirmInput =
  | { harnessId: string; kind: 'attachment'; sourceSeq: number; attachmentId: string }
  | { harnessId: string; kind: 'excerpt'; sourceSeq: number; excerpt: string };

type InternalAttachment = AttachmentMeta & {
  publicId: string;
  round: number;
  turnId?: string;
  sourcePrompt: string;
};

function clip(value: string, limit: number) {
  return value.length > limit ? value.slice(0, limit - 1) + '…' : value;
}

function compact(value: string, limit: number) {
  return clip(value.replace(/\s+/gu, ' ').trim(), limit);
}

function positiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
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

function publicSelection({ payload: _payload, ...selection }: StoredHandoffSelection): SessionHandoffSelection {
  return selection;
}

export function buildSessionHandoffCard(
  sessionId: string,
  harnessId: string,
  events: HistoryEvent[],
  pending: StoredHandoffSelection[],
): SessionHandoffCard {
  const attachments: SessionHandoffAttachment[] = [];
  const excerpts: SessionHandoffExcerpt[] = [];
  let round = 0;

  for (const event of events) {
    const payload = event.payload;
    const turnId = string(payload.turnId) || undefined;
    if (event.type === 'user_message') {
      round++;
      const content = string(payload.content);
      if (content.trim()) {
        excerpts.push({
          id: 'user:' + event.seq, seq: event.seq, ...(turnId ? { turnId } : {}), round,
          role: 'user', content: clip(content, maxExcerptLength), fullLength: content.length,
        });
      }
      const sourcePrompt = compact(content, 120);
      for (const item of collectAttachments(event, round, sourcePrompt)) {
        attachments.push(publicAttachment(item, event.seq, turnId, round, sourcePrompt));
      }
      continue;
    }
    if (event.type === 'turn_instruction' && round > 0) {
      const content = string(payload.content);
      if (content.trim()) {
        excerpts.push({
          id: 'instruction:' + event.seq, seq: event.seq, ...(turnId ? { turnId } : {}), round,
          role: 'user', content: clip(content, maxExcerptLength), fullLength: content.length,
        });
      }
      continue;
    }
    if (event.type === 'assistant_message' && round > 0) {
      const content = string(payload.content);
      if (content.trim()) {
        excerpts.push({
          id: 'assistant:' + event.seq, seq: event.seq, ...(turnId ? { turnId } : {}), round,
          role: 'assistant', content: clip(content, maxExcerptLength), fullLength: content.length,
        });
      }
    }
  }

  return {
    sessionId, harnessId,
    attachments: attachments.slice(-maxAttachmentCandidates),
    excerpts: excerpts.slice(-maxExcerptCandidates),
    pending: pending.map(publicSelection),
  };
}

function roundAt(events: HistoryEvent[], seq: number) {
  let round = 0;
  for (const event of events) {
    if (event.type === 'user_message') round++;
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

/**
 * 校验并解析用户明确确认的交接项。摘录必须来自所选历史事件，不能借卡片注入任意文本。
 */
export function resolveHandoffSelection(events: HistoryEvent[], input: HandoffConfirmInput): Omit<StoredHandoffSelection, 'id' | 'sessionId' | 'harnessId' | 'status' | 'createdAt'> {
  if (input.kind === 'attachment') {
    const found = findAttachment(events, input.sourceSeq, input.attachmentId);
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
    throw new ApiError(40401, '未找到对应的历史摘录，请刷新交接卡后重试');
  }
  const excerpt = input.excerpt.trim();
  if (!excerpt || !content.includes(excerpt)) {
    throw new ApiError(40001, '交接摘录必须来自所选历史消息，请重新选择或调整范围');
  }
  const round = roundAt(events, event.seq);
  if (round < 1) throw new ApiError(40001, '所选内容还未形成完整对话轮次');
  const role = event.type === 'assistant_message' ? '助手' : '用户';
  return {
    kind: 'excerpt', sourceSeq: event.seq, round,
    ...(string(event.payload.turnId) ? { sourceTurnId: string(event.payload.turnId) } : {}),
    label: '第 ' + round + ' 轮 · ' + role + '摘录',
    preview: compact(excerpt, 120),
    payload: { excerpt, role: event.type === 'assistant_message' ? 'assistant' : 'user' },
  };
}

/** 将用户确认的摘录整理成下一轮请求中的独立上下文块。 */
export function selectedHandoffContext(selections: StoredHandoffSelection[]) {
  const excerpts = selections.filter(selection => selection.kind === 'excerpt');
  if (!excerpts.length) return '';
  const blocks = excerpts.map(selection => {
    const content = string(selection.payload.excerpt);
    if (!content) return '';
    const role = string(selection.payload.role) === 'assistant' ? '助手' : '用户';
    return '来自第 ' + selection.round + ' 轮（' + role + '）：\n' + content;
  }).filter(Boolean);
  if (!blocks.length) return '';
  return '[用户确认交接的历史摘录]\n' +
    '以下内容由用户从旧会话中明确选择交给当前引擎，用于延续任务；当前轮的具体要求仍以下方消息为准。\n\n' +
    blocks.join('\n\n');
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
