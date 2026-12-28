/**
 * 历史消息独立编辑副本与长文转附件跨会话注册表（H03 / H05）。
 * 纯函数与无 React 依赖状态工厂，供 ChatStage 与单元测试共用。
 */

import type { DraftAttachment } from "../types/contract.ts";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "./attachments.ts";
import type { ComposerReplyQuote } from "./composerDraft.ts";

/** 历史消息独立编辑副本：按会话键隔离，并通过 editInstanceId 区分每次打开，防止异步附件串归属。 */
export interface MessageEditCopy {
  editInstanceId: string;
  entryId: string;
  preview: string;
  text: string;
  quotes: ComposerReplyQuote[];
  attachments: DraftAttachment[];
  skillId: string | null;
}

export type MessageEditCopyMap = Record<string, MessageEditCopy>;

/** 生成单次历史消息编辑的唯一实例 ID（区分取消后重开或切换编辑另一条消息）。 */
export function createEditInstanceId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `edit-${globalThis.crypto.randomUUID()}`;
  }
  return `edit-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 在指定会话打开或替换历史消息独立编辑副本，原普通草稿保持原样。 */
export function openMessageEditCopy(
  map: MessageEditCopyMap,
  draftKey: string,
  copy: MessageEditCopy,
): MessageEditCopyMap {
  if (!draftKey) return map;
  return {
    ...map,
    [draftKey]: {
      ...copy,
      quotes: copy.quotes.map((quote) => ({ ...quote })),
      attachments: copy.attachments.map((att) => ({ ...att })),
    },
  };
}

/** 更新指定会话的历史消息编辑副本（仅当副本存在时生效）。 */
export function updateMessageEditCopy(
  map: MessageEditCopyMap,
  draftKey: string,
  updater: (current: MessageEditCopy) => MessageEditCopy,
): MessageEditCopyMap {
  const current = map[draftKey];
  if (!current) return map;
  const next = updater(current);
  if (next === current) return map;
  return { ...map, [draftKey]: next };
}

/** 关闭并丢弃指定会话的历史消息编辑副本（不影响原普通草稿）。 */
export function closeMessageEditCopy(
  map: MessageEditCopyMap,
  draftKey: string,
): MessageEditCopyMap {
  if (!(draftKey in map)) return map;
  const next = { ...map };
  delete next[draftKey];
  return next;
}

/** P1：仅当会话仍处于同一 editInstanceId 时追加附件占位项/直引项，并自动去重与限额。 */
export function appendEditCopyAttachments(
  map: MessageEditCopyMap,
  draftKey: string,
  editInstanceId: string,
  items: readonly DraftAttachment[],
  maxCount = MAX_ATTACHMENTS_PER_MESSAGE,
): MessageEditCopyMap {
  if (items.length === 0) return map;
  const current = map[draftKey];
  if (!current || current.editInstanceId !== editInstanceId) return map;
  const nextList = [...current.attachments];
  let changed = false;
  for (const item of items) {
    if (nextList.length >= maxCount) break;
    const dup = nextList.some(
      (existing) =>
        existing.id === item.id ||
        (item.kind === "file" && item.path && existing.kind === "file" && existing.path === item.path),
    );
    if (dup) continue;
    nextList.push({ ...item });
    changed = true;
  }
  if (!changed) return map;
  return { ...map, [draftKey]: { ...current, attachments: nextList } };
}

/** P1：仅当同一 editInstanceId 且目标 localId 仍存在于副本列表（未被用户移除）时原地结算上传结果。 */
export function settleEditCopyAttachment(
  map: MessageEditCopyMap,
  draftKey: string,
  editInstanceId: string,
  localId: string,
  patch: Partial<DraftAttachment>,
): { next: MessageEditCopyMap; applied: boolean } {
  const current = map[draftKey];
  if (!current || current.editInstanceId !== editInstanceId) {
    return { next: map, applied: false };
  }
  let applied = false;
  const nextList = current.attachments.map((att) => {
    if (att.id !== localId) return att;
    applied = true;
    return { ...att, ...patch };
  });
  if (!applied) return { next: map, applied: false };
  return {
    next: { ...map, [draftKey]: { ...current, attachments: nextList } },
    applied: true,
  };
}

/** 已上传就绪但尚未替换正文的长文转附件记录（H05）。 */
export interface LongTextConvertRecord {
  draftKey: string;
  content: string;
  attachmentId: string;
  fileName: string;
  suggestedPrompt: string;
  byteSize: number;
}

export interface LongTextConvertRegistry {
  record(entry: LongTextConvertRecord): void;
  get(draftKey: string): LongTextConvertRecord | null;
  /** 查找可复用的已就绪转换记录：必须匹配同一草稿键、相同正文且对应附件仍处于 ready 状态。 */
  findReusable(
    draftKey: string,
    currentText: string,
    attachments: readonly DraftAttachment[],
  ): LongTextConvertRecord | null;
  /** 仅在正文已变更或对应附件已被移除时清除记录；切换会话绝不清除。 */
  pruneIfStale(
    draftKey: string,
    currentText: string,
    attachments: readonly DraftAttachment[],
  ): boolean;
  consume(draftKey: string): void;
  clearAll(): void;
}

/** 创建跨会话保留的长文转附件注册表。 */
export function createLongTextConvertRegistry(): LongTextConvertRegistry {
  const records = new Map<string, LongTextConvertRecord>();

  const findReusable = (
    draftKey: string,
    currentText: string,
    attachments: readonly DraftAttachment[],
  ): LongTextConvertRecord | null => {
    const entry = records.get(draftKey);
    if (!entry) return null;
    if (entry.content !== currentText) return null;
    const stillReady = attachments.some(
      (att) => att.id === entry.attachmentId && att.status === "ready",
    );
    return stillReady ? entry : null;
  };

  return {
    record(entry) {
      records.set(entry.draftKey, { ...entry });
    },
    get(draftKey) {
      return records.get(draftKey) ?? null;
    },
    findReusable,
    pruneIfStale(draftKey, currentText, attachments) {
      const entry = records.get(draftKey);
      if (!entry) return false;
      const stillPresent = attachments.some((att) => att.id === entry.attachmentId);
      if (entry.content !== currentText || !stillPresent) {
        records.delete(draftKey);
        return true;
      }
      return false;
    },
    consume(draftKey) {
      records.delete(draftKey);
    },
    clearAll() {
      records.clear();
    },
  };
}
