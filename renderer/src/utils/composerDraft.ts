/**
 * 输入框文本与附件草稿纯序列化/反序列化、限额裁剪与键空间工具
 * 纯函数实现，无 React/DOM 依赖，供外部 store、workbench 与单元测试复用
 */

import type { AttachmentInput, DraftAttachment } from "../types/contract.ts";
import { MAX_ATTACHMENTS_PER_MESSAGE, attachmentInputKey, isServerAttachmentId } from "./attachments.ts";

/** 尚未创建会话的草稿键 */
export const NEW_SESSION_DRAFT_KEY = "__new__";

/** 文本草稿 localStorage 存储键 */
export const COMPOSER_TEXT_STORAGE_KEY = "creaone.composerTextDrafts.v1";

/** 附件草稿元数据 localStorage 存储键（旧版兼容） */
export const COMPOSER_ATTACHMENTS_STORAGE_KEY = "creaone.composerAttachmentDrafts.v1";

/** P2：正文与附件合并为单条快照的原子持久化键（单次 setItem 提交，物理消除双键写入间隙） */
export const COMPOSER_DRAFT_SNAPSHOT_STORAGE_KEY = "creaone.composerDraftSnapshot.v2";

/** 最大持久化会话草稿数 */
export const MAX_DRAFT_SESSIONS = 30;

/** 恢复或校验后不可用附件的统一提示文案 */
export const ATTACHMENT_UNAVAILABLE_ERROR = "文件已移走或不可读，请重新选择或移除";

/** 单条文本草稿发送字符上限 */
export const MAX_DRAFT_TEXT_LENGTH = 20_000;

/** 单条文本草稿持久化字符上限（F03：超发送限额但不超此上限时完整落盘，避免重启丢失尾部指令） */
export const MAX_PERSIST_DRAFT_TEXT_LENGTH = 200_000;

/** 单条消息最多携带的 Agent 回复引用数 */
export const MAX_COMPOSER_REPLY_QUOTES = 4;

/** 每条 Agent 回复引用的正文上限 */
export const MAX_DRAFT_QUOTE_CHARS = 8_000;

/** 输入框内独立于正文保存的 Agent 回复引用 */
export interface ComposerReplyQuote {
  id: string;
  text: string;
  truncated: boolean;
}

/** 文本草稿记录 */
export interface ComposerTextDraft {
  text: string;
  updatedAt: number;
  quotes?: ComposerReplyQuote[];
  /** 若持久化或配额降级时发生过裁切，记录裁切前的原始字符长度（用于展示差异）。 */
  truncatedFromLength?: number;
  /** H04：独立于当前字数的「仍需用户核对」锁定标记，防止粘贴至等长/超长再撤销后误解锁。 */
  truncationUnverified?: boolean;
}

/** 文本草稿完整内存快照（G01/H04：编辑历史消息进入/取消时原子保存与恢复，不丢截断锁定状态） */
export interface ComposerDraftSnapshot {
  text: string;
  quotes: ComposerReplyQuote[];
  truncatedFromLength: number | null;
  truncationUnverified?: boolean;
}

/** 文本草稿持久化结果（G02：向调用方与监听器明确反馈是否成功及未落盘会话键） */
export interface ComposerPersistResult {
  ok: boolean;
  degradedTruncation: boolean;
  persistedKeys: ReadonlySet<string>;
  unsavedKeys: string[];
}

/** P2：正文、引用、截断锁与附件共享同一版本的原子单快照结构 */
export interface ComposerDraftAtomicSnapshot {
  version: 2;
  commitId: number;
  texts: Record<string, ComposerTextDraft>;
  attachments: Record<string, StoredDraftAttachment[]>;
}

/** P2：由工作台提供的附件快照读取器，使正文与附件在单次 setItem 中原子提交 */
export type AttachmentSnapshotProvider = () => {
  map: AttachmentDraftMap;
  updatedAtByKey: Readonly<Record<string, number>>;
};

/** 仅存储可重建的附件元数据（绝不含 previewUrl / File 字节 / 密钥；失效项保留 unavailable 标记） */
export interface StoredDraftAttachment {
  id: string;
  kind: "image" | "file";
  name: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  path?: string;
  /** G03：已定位的附件在校验不可用后持久化为失效状态，避免重启丢失缺件提醒。 */
  unavailable?: true;
  error?: string;
}

/** 按会话键组织的附件草稿映射 */
export type AttachmentDraftMap = Record<string, DraftAttachment[]>;

/** 将 sessionId 映射为统一草稿键 */
export function draftKeyForSession(sessionId: string | null | undefined): string {
  const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
  return trimmed ? trimmed : NEW_SESSION_DRAFT_KEY;
}

/** 安全的 Unicode 切片，避免按 UTF-16 长度截断时把 emoji 等代理对切成非法字符。 */
function safeQuoteSlice(text: string, end: number): string {
  let safeEnd = Math.max(0, Math.min(text.length, Math.floor(end)));
  if (safeEnd > 0 && safeEnd < text.length) {
    const previous = text.charCodeAt(safeEnd - 1);
    if (previous >= 0xd800 && previous <= 0xdbff) safeEnd -= 1;
  }
  return text.slice(0, safeEnd);
}

/**
 * 根据正文与附件各自的最近更新时间，计算统一的保留会话键集合（R11）。
 * 同一时间戳下优先保留 `__new__`，避免重启后正文存在而附件丢失。
 */
export function selectRetainedDraftKeys(
  textUpdatedAt: Readonly<Record<string, number>>,
  attachmentUpdatedAt: Readonly<Record<string, number>>,
  limit = MAX_DRAFT_SESSIONS,
): Set<string> {
  const merged = new Map<string, number>();
  for (const [rawKey, ts] of Object.entries(textUpdatedAt)) {
    const key = rawKey.trim();
    if (!key) continue;
    const safeTs = typeof ts === "number" && Number.isFinite(ts) && ts >= 0 ? Math.floor(ts) : 0;
    merged.set(key, Math.max(merged.get(key) ?? 0, safeTs));
  }
  for (const [rawKey, ts] of Object.entries(attachmentUpdatedAt)) {
    const key = rawKey.trim();
    if (!key) continue;
    const safeTs = typeof ts === "number" && Number.isFinite(ts) && ts >= 0 ? Math.floor(ts) : 0;
    merged.set(key, Math.max(merged.get(key) ?? 0, safeTs));
  }
  const ranked = [...merged.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    if (a[0] === NEW_SESSION_DRAFT_KEY) return -1;
    if (b[0] === NEW_SESSION_DRAFT_KEY) return 1;
    return 0;
  });
  return new Set(ranked.slice(0, Math.max(0, limit)).map(([key]) => key));
}

/** 规范化持久化引用，拒绝空 ID、空正文和重复项，并限制数量与正文长度。 */
export function normalizeComposerReplyQuotes(raw: unknown): ComposerReplyQuote[] {
  if (!Array.isArray(raw)) return [];
  const result: ComposerReplyQuote[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const value = item as Record<string, unknown>;
    const id = typeof value.id === "string" ? value.id.trim() : "";
    const normalizedText =
      typeof value.text === "string"
        ? value.text.replace(/\r\n?/gu, "\n").trim()
        : "";
    if (!id || !normalizedText || seenIds.has(id)) continue;
    const exceeded = normalizedText.length > MAX_DRAFT_QUOTE_CHARS;
    const text = exceeded
      ? safeQuoteSlice(normalizedText, MAX_DRAFT_QUOTE_CHARS)
      : normalizedText;
    result.push({
      id,
      text,
      truncated: value.truncated === true || exceeded
    });
    seenIds.add(id);
    if (result.length >= MAX_COMPOSER_REPLY_QUOTES) break;
  }
  return result;
}

function sameComposerReplyQuotes(
  left: readonly ComposerReplyQuote[],
  right: readonly ComposerReplyQuote[]
): boolean {
  return left.length === right.length && left.every((quote, index) => {
    const other = right[index];
    return Boolean(other) &&
      quote.id === other.id &&
      quote.text === other.text &&
      quote.truncated === other.truncated;
  });
}

/** 将恢复出的附件拆分为可用项与缺失项，供界面显式提示用户重新选择（R11）。 */
export function partitionRestoredAttachments(
  list: readonly DraftAttachment[],
  isReadable: (att: DraftAttachment) => boolean,
): { readable: DraftAttachment[]; missingNames: string[] } {
  const readable: DraftAttachment[] = [];
  const missingNames: string[] = [];
  for (const att of list) {
    if (isReadable(att)) readable.push(att);
    else missingNames.push(att.name || att.path || att.id);
  }
  return { readable, missingNames };
}

/** 判断草稿附件是否具有可持久化的定位信息（服务端附件 ID 或工作区相对路径） */
export function isLocatableDraftAttachment(att: DraftAttachment): boolean {
  if (isServerAttachmentId(att.id)) return true;
  return att.kind === "file" && typeof att.path === "string" && att.path.trim().length > 0;
}

/** 将单个草稿附件转换为可发送/可校验的 AttachmentInput（忽略无定位信息的临时项） */
function draftAttachmentToInput(att: DraftAttachment): AttachmentInput | null {
  if (att.kind === "image") {
    return att.id && isServerAttachmentId(att.id) ? { kind: "image", id: att.id } : null;
  }
  if (typeof att.path === "string" && att.path.trim().length > 0) {
    return { kind: "file", path: att.path.trim() };
  }
  if (att.id && isServerAttachmentId(att.id)) {
    return { kind: "file", id: att.id };
  }
  return null;
}

/** 提取可在线复查的所有附件输入（G03：同时包含可定位的 ready 与 failed 附件） */
export function draftsToCheckableAttachmentInputs(
  drafts: readonly DraftAttachment[],
): AttachmentInput[] {
  const result: AttachmentInput[] = [];
  for (const att of drafts) {
    if (att.status !== "ready" && att.status !== "failed") continue;
    const input = draftAttachmentToInput(att);
    if (input) result.push(input);
  }
  return result;
}

/** 将服务端校验返回不可用的恢复附件标记为 failed，保留记录供用户重新选择或移除（F05/G03）。 */
export function applyUnavailableAttachments(
  list: readonly DraftAttachment[],
  unavailable: readonly AttachmentInput[],
): { next: DraftAttachment[]; missingNames: string[] } {
  const { next, missingNames } = reconcileCheckedAttachments(list, [], unavailable);
  return { next, missingNames };
}

/** 按服务端校验结果双向对账：不可用项标 failed，已复原的可定位 failed 项恢复 ready（G03/G05）。 */
export function reconcileCheckedAttachments(
  list: readonly DraftAttachment[],
  available: readonly AttachmentInput[],
  unavailable: readonly AttachmentInput[],
): { next: DraftAttachment[]; missingNames: string[]; recoveredNames: string[] } {
  if (list.length === 0 || (available.length === 0 && unavailable.length === 0)) {
    return { next: list as DraftAttachment[], missingNames: [], recoveredNames: [] };
  }
  const availableKeys = new Set(available.map(attachmentInputKey));
  const unavailableKeys = new Set(unavailable.map(attachmentInputKey));
  let changed = false;
  const missingNames: string[] = [];
  const recoveredNames: string[] = [];
  const next = list.map((att) => {
    const input = draftAttachmentToInput(att);
    if (!input) return att;
    const key = attachmentInputKey(input);
    if (unavailableKeys.has(key) && (att.status === "ready" || (att.status === "failed" && !att.error))) {
      changed = true;
      missingNames.push(att.name || att.path || att.id);
      return {
        ...att,
        status: "failed" as const,
        error: ATTACHMENT_UNAVAILABLE_ERROR,
      };
    }
    if (availableKeys.has(key) && att.status === "failed") {
      changed = true;
      recoveredNames.push(att.name || att.path || att.id);
      return {
        ...att,
        status: "ready" as const,
        error: undefined,
      };
    }
    return att;
  });
  return { next: changed ? next : (list as DraftAttachment[]), missingNames, recoveredNames };
}

export interface AttachmentCheckTracker {
  /** 开始一次签名校验：已在途或已完成时返回 null，否则返回代次 token */
  begin(signature: string): number | null;
  /** 取消一次在途校验：仅当 token 仍匹配当前代次时释放，避免误清后续请求 */
  cancel(signature: string, token: number): void;
  /** 完成一次在途校验：仅当 token 匹配时移除在途状态，并在 applied=true 时记录已完成 */
  finish(signature: string, token: number, applied: boolean): boolean;
  /** 失效指定会话的全部已完成记录（切换会话返回时触发重查） */
  invalidateSession(sessionId: string): void;
  /** 清空全部在途与已完成记录（断线重连后允许全量复查） */
  resetAll(): void;
}

/** 附件校验请求去重与生命周期追踪器（G05）：分离在途与已完成集合，防止切走会话锁死重查。 */
export function createAttachmentCheckTracker(): AttachmentCheckTracker {
  let seq = 0;
  const inFlight = new Map<string, number>();
  const completed = new Set<string>();
  return {
    begin(signature) {
      if (inFlight.has(signature) || completed.has(signature)) return null;
      seq += 1;
      inFlight.set(signature, seq);
      return seq;
    },
    cancel(signature, token) {
      if (inFlight.get(signature) === token) {
        inFlight.delete(signature);
      }
    },
    finish(signature, token, applied) {
      if (inFlight.get(signature) !== token) return false;
      inFlight.delete(signature);
      if (applied) completed.add(signature);
      return true;
    },
    invalidateSession(sessionId) {
      const prefix = `${sessionId}|`;
      for (const sig of [...completed]) {
        if (sig.startsWith(prefix)) completed.delete(sig);
      }
    },
    resetAll() {
      inFlight.clear();
      completed.clear();
    },
  };
}

function normalizePositiveLength(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const value = Math.floor(raw);
  return value > 0 ? value : undefined;
}

/**
 * H04：将「仍需核对」与「原稿长度」分开解析：
 * - 若显式标记 truncationUnverified === true，即使当前字数 >= 原稿长度也必须保留锁定；
 * - 若兼容旧数据未携带该字段，则仅在原稿长度 > 当前字数时推断为未核对锁定。
 */
function resolveTruncationState(
  rawLength: unknown,
  rawUnverified: unknown,
  textLength: number,
): { truncatedFromLength?: number; truncationUnverified?: boolean } {
  const len = normalizePositiveLength(rawLength);
  if (len === undefined) return {};
  if (rawUnverified === true) {
    return { truncatedFromLength: len, truncationUnverified: true };
  }
  if (rawUnverified === false) return {};
  return len > textLength ? { truncatedFromLength: len, truncationUnverified: true } : {};
}

/** 规范化并限额裁剪文本草稿映射 */
export function normalizeTextDraftMap(
  input: Record<string, ComposerTextDraft>,
  retainedKeys?: ReadonlySet<string>,
  maxTextLength = MAX_PERSIST_DRAFT_TEXT_LENGTH,
): Record<string, ComposerTextDraft> {
  const entries: Array<[string, ComposerTextDraft]> = [];
  for (const [rawKey, draft] of Object.entries(input)) {
    const key = rawKey.trim();
    if (!key || !draft) {
      continue;
    }
    if (retainedKeys && !retainedKeys.has(key)) continue;
    const sourceText = typeof draft.text === "string" ? draft.text : "";
    const previousState = resolveTruncationState(
      draft.truncatedFromLength,
      draft.truncationUnverified,
      sourceText.length,
    );
    const exceeded = sourceText.length > maxTextLength;
    const text = exceeded ? safeQuoteSlice(sourceText, maxTextLength) : sourceText;
    const truncatedFromLength = exceeded
      ? Math.max(sourceText.length, previousState.truncatedFromLength ?? 0)
      : previousState.truncatedFromLength;
    const truncationUnverified = exceeded || previousState.truncationUnverified === true;
    const quotes = normalizeComposerReplyQuotes(draft.quotes);
    if (text.length === 0 && quotes.length === 0) continue;
    const updatedAt =
      typeof draft.updatedAt === "number" && Number.isFinite(draft.updatedAt) && draft.updatedAt >= 0
        ? Math.floor(draft.updatedAt)
        : 0;
    const normalized: ComposerTextDraft = { text, updatedAt };
    if (quotes.length > 0) normalized.quotes = quotes;
    if (truncationUnverified && truncatedFromLength !== undefined) {
      normalized.truncatedFromLength = truncatedFromLength;
      normalized.truncationUnverified = true;
    }
    entries.push([key, normalized]);
  }

  // 按最近更新时间降序保留最多 MAX_DRAFT_SESSIONS 条（同时间优先 __new__）
  entries.sort((a, b) => {
    if (b[1].updatedAt !== a[1].updatedAt) return b[1].updatedAt - a[1].updatedAt;
    if (a[0] === NEW_SESSION_DRAFT_KEY) return -1;
    if (b[0] === NEW_SESSION_DRAFT_KEY) return 1;
    return 0;
  });
  const limited = retainedKeys ? entries : entries.slice(0, MAX_DRAFT_SESSIONS);
  const result: Record<string, ComposerTextDraft> = {};
  for (const [key, draft] of limited) {
    result[key] = draft;
  }
  return result;
}

/** 序列化文本草稿映射 */
export function serializeTextDrafts(
  map: Record<string, ComposerTextDraft>,
  options?: { retainedKeys?: ReadonlySet<string>; maxTextLength?: number },
): string {
  return JSON.stringify(normalizeTextDraftMap(map, options?.retainedKeys, options?.maxTextLength));
}

/** 反序列化文本草稿映射（非法 JSON、类型错误与超限自动容错） */
export function parseTextDrafts(raw: string | null): Record<string, ComposerTextDraft> {
  if (!raw || typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const candidate: Record<string, ComposerTextDraft> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const obj = val as Record<string, unknown>;
      const text = typeof obj.text === "string" ? obj.text : "";
      const quotes = normalizeComposerReplyQuotes(obj.quotes);
      if (text.length === 0 && quotes.length === 0) continue;
      const updatedAt =
        typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
          ? Math.floor(obj.updatedAt)
          : 0;
      const truncationState = resolveTruncationState(
        obj.truncatedFromLength,
        obj.truncationUnverified,
        text.length,
      );
      const entry: ComposerTextDraft = { text, updatedAt };
      if (quotes.length > 0) entry.quotes = quotes;
      if (truncationState.truncationUnverified && truncationState.truncatedFromLength !== undefined) {
        entry.truncatedFromLength = truncationState.truncatedFromLength;
        entry.truncationUnverified = true;
      }
      candidate[key] = entry;
    }
    return normalizeTextDraftMap(candidate);
  } catch {
    return {};
  }
}

/** 判定单个草稿附件是否满足可持久化条件（ready 或可定位的 failed 缺件；剔除 uploading 与无定位临时失败项） */
export function isPersistableDraftAttachment(att: DraftAttachment): boolean {
  if (att.status !== "ready" && att.status !== "failed") return false;
  return isLocatableDraftAttachment(att);
}

/** 将草稿附件裁剪为可持久化元数据（去除 previewUrl，failed 项保留 unavailable 标记与错误原因） */
function toStoredAttachment(att: DraftAttachment): StoredDraftAttachment {
  const stored: StoredDraftAttachment = {
    id: att.id,
    kind: att.kind,
    name: att.name,
    mime: att.mime,
    size: Number.isFinite(att.size) && att.size >= 0 ? Math.round(att.size) : 0
  };
  if (typeof att.width === "number" && Number.isFinite(att.width) && att.width > 0) {
    stored.width = Math.round(att.width);
  }
  if (typeof att.height === "number" && Number.isFinite(att.height) && att.height > 0) {
    stored.height = Math.round(att.height);
  }
  if (typeof att.path === "string" && att.path.trim().length > 0) {
    stored.path = att.path.trim();
  }
  if (att.status === "failed") {
    stored.unavailable = true;
    stored.error = typeof att.error === "string" && att.error.trim().length > 0
      ? att.error.trim()
      : ATTACHMENT_UNAVAILABLE_ERROR;
  }
  return stored;
}

/** 校验并还原单条持久化附件元数据（unavailable 项还原为 failed，绝不伪装为 ready） */
function parseStoredAttachment(raw: unknown): DraftAttachment | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const kind = obj.kind === "image" || obj.kind === "file" ? obj.kind : null;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  const mime = typeof obj.mime === "string" ? obj.mime : "";
  const size =
    typeof obj.size === "number" && Number.isFinite(obj.size) && obj.size >= 0
      ? Math.round(obj.size)
      : 0;
  const path = typeof obj.path === "string" && obj.path.trim().length > 0 ? obj.path.trim() : undefined;

  if (!id || !kind || !name) return null;
  // 仅恢复可通过服务端 URL 或工作区相对路径重建的附件；禁止恢复 blob: 预览或临时上传项
  if (!isServerAttachmentId(id) && !(kind === "file" && Boolean(path))) {
    return null;
  }

  const isUnavailable = obj.unavailable === true;
  const draft: DraftAttachment = isUnavailable
    ? {
        id,
        kind,
        name,
        mime,
        size,
        status: "failed",
        error: typeof obj.error === "string" && obj.error.trim().length > 0
          ? obj.error.trim()
          : ATTACHMENT_UNAVAILABLE_ERROR,
      }
    : {
        id,
        kind,
        name,
        mime,
        size,
        status: "ready"
      };
  if (typeof obj.width === "number" && Number.isFinite(obj.width) && obj.width > 0) {
    draft.width = Math.round(obj.width);
  }
  if (typeof obj.height === "number" && Number.isFinite(obj.height) && obj.height > 0) {
    draft.height = Math.round(obj.height);
  }
  if (path) {
    draft.path = path;
  }
  return draft;
}

/** 序列化附件草稿映射（仅保留 ready 元数据，限额 30 会话 × 12 附件，支持按统一保留集合淘汰） */
export function serializeAttachmentDrafts(
  map: AttachmentDraftMap,
  options?: {
    retainedKeys?: ReadonlySet<string>;
    updatedAtByKey?: Readonly<Record<string, number>>;
  },
): string {
  const result: Record<string, StoredDraftAttachment[]> = {};
  const entries = Object.entries(map);
  const kept: Array<[string, StoredDraftAttachment[]]> = [];

  for (const [rawKey, list] of entries) {
    const key = rawKey.trim();
    if (!key || !Array.isArray(list) || list.length === 0) continue;
    if (options?.retainedKeys && !options.retainedKeys.has(key)) continue;
    const stored: StoredDraftAttachment[] = [];
    const seenIds = new Set<string>();
    for (const att of list) {
      if (!att || !isPersistableDraftAttachment(att)) continue;
      if (seenIds.has(att.id)) continue;
      seenIds.add(att.id);
      stored.push(toStoredAttachment(att));
      if (stored.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
    }
    if (stored.length > 0) {
      kept.push([key, stored]);
    }
  }

  let trimmed = kept;
  if (!options?.retainedKeys) {
    if (options?.updatedAtByKey) {
      const updatedAt = options.updatedAtByKey;
      trimmed = [...kept].sort((a, b) => {
        const diff = (updatedAt[b[0]] ?? 0) - (updatedAt[a[0]] ?? 0);
        if (diff !== 0) return diff;
        if (a[0] === NEW_SESSION_DRAFT_KEY) return -1;
        if (b[0] === NEW_SESSION_DRAFT_KEY) return 1;
        return 0;
      }).slice(0, MAX_DRAFT_SESSIONS);
    } else if (kept.length > MAX_DRAFT_SESSIONS) {
      trimmed = kept.slice(kept.length - MAX_DRAFT_SESSIONS);
    }
  }
  for (const [key, list] of trimmed) {
    result[key] = list;
  }
  return JSON.stringify(result);
}

/** 反序列化附件草稿映射（绝不恢复 previewUrl，不恢复 uploading/failed） */
export function parseAttachmentDrafts(raw: string | null): AttachmentDraftMap {
  if (!raw || typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: AttachmentDraftMap = {};
    let sessionCount = 0;
    for (const [rawKey, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (sessionCount >= MAX_DRAFT_SESSIONS) break;
      const key = rawKey.trim();
      if (!key || !Array.isArray(val)) continue;
      const items: DraftAttachment[] = [];
      const seenIds = new Set<string>();
      for (const entry of val) {
        const draft = parseStoredAttachment(entry);
        if (!draft || seenIds.has(draft.id)) continue;
        seenIds.add(draft.id);
        items.push(draft);
        if (items.length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
      }
      if (items.length > 0) {
        result[key] = items;
        sessionCount += 1;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** P2：按同一份 retainedKeys 将正文与附件打包为单条 v2 原子快照 JSON */
export function serializeAtomicDraftSnapshot(
  texts: Record<string, ComposerTextDraft>,
  attachments: AttachmentDraftMap,
  options?: {
    commitId?: number;
    retainedKeys?: ReadonlySet<string>;
    maxTextLength?: number;
    updatedAtByKey?: Readonly<Record<string, number>>;
  },
): { serialized: string | null; textKeys: string[]; normalizedTexts: Record<string, ComposerTextDraft> } {
  const normalizedTexts = normalizeTextDraftMap(
    texts,
    options?.retainedKeys,
    options?.maxTextLength ?? MAX_PERSIST_DRAFT_TEXT_LENGTH,
  );
  const serializedAtt = serializeAttachmentDrafts(attachments, {
    retainedKeys: options?.retainedKeys,
    updatedAtByKey: options?.updatedAtByKey,
  });
  const parsedAttStored = JSON.parse(serializedAtt) as Record<string, StoredDraftAttachment[]>;
  const textKeys = Object.keys(normalizedTexts);
  if (textKeys.length === 0 && Object.keys(parsedAttStored).length === 0) {
    return { serialized: null, textKeys, normalizedTexts };
  }
  const snapshot: ComposerDraftAtomicSnapshot = {
    version: 2,
    commitId: typeof options?.commitId === "number" && Number.isFinite(options.commitId) && options.commitId >= 1
      ? Math.floor(options.commitId)
      : 1,
    texts: normalizedTexts,
    attachments: parsedAttStored,
  };
  return { serialized: JSON.stringify(snapshot), textKeys, normalizedTexts };
}

/** P2：解析并校验单条 v2 原子快照（非法版本或损坏 JSON 返回 null） */
export function parseAtomicDraftSnapshot(raw: string | null): {
  commitId: number;
  texts: Record<string, ComposerTextDraft>;
  attachments: AttachmentDraftMap;
} | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== 2) return null;
    if (!obj.texts || typeof obj.texts !== "object" || Array.isArray(obj.texts)) return null;
    if (!obj.attachments || typeof obj.attachments !== "object" || Array.isArray(obj.attachments)) return null;
    const commitId =
      typeof obj.commitId === "number" && Number.isFinite(obj.commitId) && obj.commitId >= 0
        ? Math.floor(obj.commitId)
        : 0;
    const texts = parseTextDrafts(JSON.stringify(obj.texts));
    const attachments = parseAttachmentDrafts(JSON.stringify(obj.attachments));
    return { commitId, texts, attachments };
  } catch {
    return null;
  }
}

/** P2：加载草稿原子快照（优先读 v2 单快照键；不存在或无效时自动回退旧双键兼容迁移） */
export function loadAtomicDraftSnapshot(storage: DraftStorageLike | null): {
  source: "v2" | "legacy" | "empty";
  commitId: number;
  texts: Record<string, ComposerTextDraft>;
  attachments: AttachmentDraftMap;
} {
  if (!storage) {
    return { source: "empty", commitId: 0, texts: {}, attachments: {} };
  }
  try {
    const v2 = parseAtomicDraftSnapshot(storage.getItem(COMPOSER_DRAFT_SNAPSHOT_STORAGE_KEY));
    if (v2) {
      return { source: "v2", ...v2 };
    }
  } catch {
    // 忽略读取异常并尝试回退旧键
  }
  try {
    const texts = parseTextDrafts(storage.getItem(COMPOSER_TEXT_STORAGE_KEY));
    const attachments = parseAttachmentDrafts(storage.getItem(COMPOSER_ATTACHMENTS_STORAGE_KEY));
    if (Object.keys(texts).length === 0 && Object.keys(attachments).length === 0) {
      return { source: "empty", commitId: 0, texts: {}, attachments: {} };
    }
    return { source: "legacy", commitId: 0, texts, attachments };
  } catch {
    return { source: "empty", commitId: 0, texts: {}, attachments: {} };
  }
}

export interface DraftStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ComposerDraftRestoreInput {
  text: string;
  quotes?: readonly ComposerReplyQuote[];
}

export interface ComposerTextStoreInstance {
  getText(key: string): string;
  getQuotes(key: string): readonly ComposerReplyQuote[];
  getTruncatedFromLength(key: string): number | null;
  acknowledgeTruncation(key: string): void;
  captureSnapshot(key: string): ComposerDraftSnapshot;
  restoreSnapshot(key: string, snapshot: ComposerDraftSnapshot): void;
  getUnsavedDraftKeys(): string[];
  getUpdatedAtMap(): Record<string, number>;
  isOverPersistLimit(key: string): boolean;
  setRetainedKeysResolver(resolver: ((textUpdatedAt: Record<string, number>) => ReadonlySet<string>) | null): void;
  setAttachmentSnapshotProvider(provider: AttachmentSnapshotProvider | null): void;
  setAttachmentPersister(persister: ((retainedKeys: ReadonlySet<string>) => { ok: boolean }) | null): void;
  setAfterPersistListener(listener: ((retainedKeys: ReadonlySet<string>) => void) | null): void;
  setPersistStatusListener(listener: ((result: ComposerPersistResult) => void) | null): void;
  setText(key: string, text: string): void;
  setQuotes(key: string, quotes: readonly ComposerReplyQuote[]): void;
  addQuote(key: string, quote: ComposerReplyQuote): boolean;
  removeQuote(key: string, quoteId: string): boolean;
  restore(key: string, draft: ComposerDraftRestoreInput): void;
  move(from: string, to: string): string;
  clear(key: string): void;
  drop(key: string): void;
  clearAll(): void;
  prune(validSessionIds: ReadonlySet<string>): void;
  flush(extraDirtyKeys?: readonly string[]): ComposerPersistResult;
  subscribe(key: string, listener: () => void): () => void;
}

const DEFAULT_PERSIST_DEBOUNCE_MS = 200;
const EMPTY_COMPOSER_REPLY_QUOTES: readonly ComposerReplyQuote[] = Object.freeze([]);

function getDefaultBrowserStorage(): DraftStorageLike | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // 隐私模式或受限环境下静默降级为纯内存模式
  }
  return null;
}

/** 创建可注入存储介质的文本草稿外部 Store 实例（无 React 依赖，便于单元测试与运行时共用） */
export function createComposerTextStore(options?: {
  storage?: DraftStorageLike | null;
  debounceMs?: number;
}): ComposerTextStoreInstance {
  const storage = options && "storage" in options ? options.storage ?? null : getDefaultBrowserStorage();
  const debounceMs = options?.debounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS;

  let drafts: Record<string, ComposerTextDraft> = {};
  let commitId = 0;
  try {
    const loaded = loadAtomicDraftSnapshot(storage);
    drafts = loaded.texts;
    commitId = loaded.commitId;
  } catch {
    drafts = {};
    commitId = 0;
  }

  const listeners = new Map<string, Set<() => void>>();
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let retainedKeysResolver: ((textUpdatedAt: Record<string, number>) => ReadonlySet<string>) | null = null;
  let attachmentSnapshotProvider: AttachmentSnapshotProvider | null = null;
  let attachmentPersister: ((retainedKeys: ReadonlySet<string>) => { ok: boolean }) | null = null;
  let afterPersistListener: ((retainedKeys: ReadonlySet<string>) => void) | null = null;
  let persistStatusListener: ((result: ComposerPersistResult) => void) | null = null;
  // H02：保留上一份已成功落盘的文本快照副本，配额降级时只允许裁切脏超限草稿，绝不缩短未编辑旧长稿。
  let persistedDrafts: Record<string, ComposerTextDraft> = Object.fromEntries(
    Object.entries(drafts).map(([key, draft]) => [
      key,
      draft.quotes ? { ...draft, quotes: draft.quotes.map((q) => ({ ...q })) } : { ...draft },
    ]),
  );
  const lastPersistedKeys = new Set<string>(Object.keys(drafts));
  const dirtyKeys = new Set<string>();
  let unsavedKeys: string[] = [];

  const getUpdatedAtMap = (): Record<string, number> => {
    const result: Record<string, number> = {};
    for (const [key, draft] of Object.entries(drafts)) {
      result[key] = draft.updatedAt;
    }
    return result;
  };

  const notifyKey = (key: string) => {
    const subs = listeners.get(key);
    if (!subs) return;
    for (const listener of subs) {
      listener();
    }
  };

  const cloneDraftMap = (source: Record<string, ComposerTextDraft>): Record<string, ComposerTextDraft> =>
    Object.fromEntries(
      Object.entries(source).map(([key, draft]) => [
        key,
        draft.quotes ? { ...draft, quotes: draft.quotes.map((q) => ({ ...q })) } : { ...draft },
      ]),
    );

  const writeToStorage = (
    payloadMap: Record<string, ComposerTextDraft>,
    retainedKeys: ReadonlySet<string> | undefined,
    maxTextLength: number,
  ): { keys: string[]; normalized: Record<string, ComposerTextDraft> } => {
    const normalized = normalizeTextDraftMap(payloadMap, retainedKeys, maxTextLength);
    const serialized = JSON.stringify(normalized);
    if (serialized === "{}") {
      storage!.removeItem(COMPOSER_TEXT_STORAGE_KEY);
    } else {
      storage!.setItem(COMPOSER_TEXT_STORAGE_KEY, serialized);
    }
    return { keys: Object.keys(normalized), normalized };
  };

  const restoreRawStorage = (key: string, prevRaw: string | null) => {
    try {
      if (prevRaw === null) storage!.removeItem(key);
      else storage!.setItem(key, prevRaw);
    } catch {
      // 回滚失败时保留内存状态，不再抛出二次异常覆盖原错误
    }
  };

  const writeNow = (): ComposerPersistResult => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (!storage) {
      return {
        ok: true,
        degradedTruncation: false,
        persistedKeys: new Set(lastPersistedKeys),
        unsavedKeys: [],
      };
    }
    const textUpdatedAt = getUpdatedAtMap();
    const retainedKeys = retainedKeysResolver ? retainedKeysResolver(textUpdatedAt) : undefined;
    const effectiveRetainedKeys = retainedKeys ?? selectRetainedDraftKeys(textUpdatedAt, {});
    // H02：仅检查本次实际被修改且超过发送限额的草稿，未编辑的旧长稿绝不参与裁切降级。
    const dirtyOverSendLimitKeys = [...dirtyKeys].filter(
      (key) => (!retainedKeys || retainedKeys.has(key)) && (drafts[key]?.text.length ?? 0) > MAX_DRAFT_TEXT_LENGTH,
    );

    const buildDegradedMap = (dirtyOverSendLimitKeys: string[]): Record<string, ComposerTextDraft> => {
      const degradedMap: Record<string, ComposerTextDraft> = {};
      const dirtyOverSet = new Set(dirtyOverSendLimitKeys);
      const candidateKeys = new Set<string>([...Object.keys(drafts), ...Object.keys(persistedDrafts)]);
      for (const key of candidateKeys) {
        if (retainedKeys && !retainedKeys.has(key)) continue;
        if (!dirtyKeys.has(key)) {
          // 未编辑会话严格保留已成功落盘的完整快照（含 30k+ 长稿末句），一字不删。
          const saved = persistedDrafts[key] ?? drafts[key];
          if (saved) degradedMap[key] = saved;
          continue;
        }
        const current = drafts[key];
        if (!current) continue;
        if (dirtyOverSet.has(key) && current.text.length > MAX_DRAFT_TEXT_LENGTH) {
          const prevState = resolveTruncationState(
            current.truncatedFromLength,
            current.truncationUnverified,
            current.text.length,
          );
          degradedMap[key] = {
            ...current,
            text: safeQuoteSlice(current.text, MAX_DRAFT_TEXT_LENGTH),
            truncatedFromLength: Math.max(current.text.length, prevState.truncatedFromLength ?? 0),
            truncationUnverified: true,
          };
        } else {
          degradedMap[key] = current;
        }
      }
      return degradedMap;
    };

    // P2：当接入附件快照提供者时，将正文与附件合并为单次 setItem 原子提交，物理消除双键撕裂窗口。
    if (attachmentSnapshotProvider) {
      const { map: attMap, updatedAtByKey } = attachmentSnapshotProvider();
      const nextCommitId = commitId + 1;
      const writeAtomic = (payloadMap: Record<string, ComposerTextDraft>) => {
        const packed = serializeAtomicDraftSnapshot(payloadMap, attMap, {
          commitId: nextCommitId,
          retainedKeys,
          maxTextLength: MAX_PERSIST_DRAFT_TEXT_LENGTH,
          updatedAtByKey,
        });
        if (packed.serialized === null) {
          storage.removeItem(COMPOSER_DRAFT_SNAPSHOT_STORAGE_KEY);
          try {
            storage.removeItem(COMPOSER_TEXT_STORAGE_KEY);
            storage.removeItem(COMPOSER_ATTACHMENTS_STORAGE_KEY);
          } catch {
            // 旧键清理失败不影响 v2 权威状态
          }
        } else {
          storage.setItem(COMPOSER_DRAFT_SNAPSHOT_STORAGE_KEY, packed.serialized);
        }
        return packed;
      };

      let ok = false;
      let degradedTruncation = false;
      let writtenKeys: string[] = [];
      let writtenNormalized: Record<string, ComposerTextDraft> = {};
      try {
        const packed = writeAtomic(drafts);
        writtenKeys = packed.textKeys;
        writtenNormalized = packed.normalizedTexts;
        ok = true;
      } catch {
        if (dirtyOverSendLimitKeys.length > 0) {
          try {
            const packed = writeAtomic(buildDegradedMap(dirtyOverSendLimitKeys));
            writtenKeys = packed.textKeys;
            writtenNormalized = packed.normalizedTexts;
            ok = true;
            degradedTruncation = true;
          } catch {
            ok = false;
          }
        }
      }

      if (ok) {
        commitId = nextCommitId;
        persistedDrafts = cloneDraftMap(writtenNormalized);
        lastPersistedKeys.clear();
        for (const key of writtenKeys) lastPersistedKeys.add(key);
        dirtyKeys.clear();
        unsavedKeys = [];
        if (afterPersistListener) {
          afterPersistListener(effectiveRetainedKeys);
        }
      } else {
        unsavedKeys = [...dirtyKeys];
      }

      const result: ComposerPersistResult = {
        ok,
        degradedTruncation,
        persistedKeys: new Set(lastPersistedKeys),
        unsavedKeys: [...unsavedKeys],
      };
      if (persistStatusListener) {
        persistStatusListener(result);
      }
      return result;
    }

    let prevTextRaw: string | null = null;
    try {
      prevTextRaw = storage.getItem(COMPOSER_TEXT_STORAGE_KEY);
    } catch {
      prevTextRaw = null;
    }

    let textOk = false;
    let degradedTruncation = false;
    let writtenKeys: string[] = [];
    let writtenNormalized: Record<string, ComposerTextDraft> = {};
    try {
      const wrote = writeToStorage(drafts, retainedKeys, MAX_PERSIST_DRAFT_TEXT_LENGTH);
      writtenKeys = wrote.keys;
      writtenNormalized = wrote.normalized;
      textOk = true;
    } catch {
      if (dirtyOverSendLimitKeys.length > 0) {
        try {
          // 传入 MAX_PERSIST_DRAFT_TEXT_LENGTH，避免二次裁切未编辑的旧长稿。
          const wrote = writeToStorage(buildDegradedMap(dirtyOverSendLimitKeys), retainedKeys, MAX_PERSIST_DRAFT_TEXT_LENGTH);
          writtenKeys = wrote.keys;
          writtenNormalized = wrote.normalized;
          textOk = true;
          degradedTruncation = true;
        } catch {
          textOk = false;
        }
      }
    }

    // H01：文本写入成功后立即在同一提交边界内写附件；附件失败则将文本回滚到旧快照，确保两侧同版。
    let ok = textOk;
    if (textOk && attachmentPersister) {
      const attResult = attachmentPersister(effectiveRetainedKeys);
      if (!attResult.ok) {
        restoreRawStorage(COMPOSER_TEXT_STORAGE_KEY, prevTextRaw);
        ok = false;
        degradedTruncation = false;
      }
    }

    if (ok) {
      persistedDrafts = cloneDraftMap(writtenNormalized);
      lastPersistedKeys.clear();
      for (const key of writtenKeys) lastPersistedKeys.add(key);
      dirtyKeys.clear();
      unsavedKeys = [];
      if (afterPersistListener) {
        afterPersistListener(effectiveRetainedKeys);
      }
    } else {
      unsavedKeys = [...dirtyKeys];
    }

    const result: ComposerPersistResult = {
      ok,
      degradedTruncation,
      persistedKeys: new Set(lastPersistedKeys),
      unsavedKeys: [...unsavedKeys],
    };
    if (persistStatusListener) {
      persistStatusListener(result);
    }
    return result;
  };

  const schedulePersist = () => {
    if (!storage) return;
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
    }
    persistTimer = setTimeout(() => {
      persistTimer = null;
      writeNow();
    }, debounceMs);
  };

  const getText = (key: string): string => {
    return drafts[key]?.text ?? "";
  };

  const getQuotes = (key: string): readonly ComposerReplyQuote[] => {
    return drafts[key]?.quotes ?? EMPTY_COMPOSER_REPLY_QUOTES;
  };

  const getTruncatedFromLength = (key: string): number | null => {
    const draft = drafts[key];
    if (!draft) return null;
    const state = resolveTruncationState(draft.truncatedFromLength, draft.truncationUnverified, draft.text.length);
    return state.truncationUnverified && state.truncatedFromLength !== undefined
      ? state.truncatedFromLength
      : null;
  };

  const acknowledgeTruncation = (key: string): void => {
    const current = drafts[key];
    if (!current || (current.truncatedFromLength === undefined && !current.truncationUnverified)) return;
    const next: ComposerTextDraft = {
      text: current.text,
      updatedAt: current.updatedAt,
      ...(current.quotes && current.quotes.length > 0 ? { quotes: current.quotes } : {}),
    };
    drafts[key] = next;
    dirtyKeys.add(key);
    notifyKey(key);
    schedulePersist();
  };

  const captureSnapshot = (key: string): ComposerDraftSnapshot => {
    const truncatedFromLength = getTruncatedFromLength(key);
    return {
      text: getText(key),
      quotes: [...getQuotes(key)],
      truncatedFromLength,
      truncationUnverified: truncatedFromLength !== null,
    };
  };

  const restoreSnapshot = (key: string, snapshot: ComposerDraftSnapshot): void => {
    const normalizedQuotes = normalizeComposerReplyQuotes(snapshot.quotes);
    const text = snapshot.text;
    const shouldLock = snapshot.truncatedFromLength !== null && snapshot.truncationUnverified !== false;
    const truncatedFromLength = shouldLock ? normalizePositiveLength(snapshot.truncatedFromLength) : undefined;
    const previous = drafts[key];
    const previousText = previous?.text ?? "";
    const previousQuotes = previous?.quotes ?? EMPTY_COMPOSER_REPLY_QUOTES;
    const previousTruncated = getTruncatedFromLength(key) ?? undefined;
    if (
      previousText === text &&
      sameComposerReplyQuotes(previousQuotes, normalizedQuotes) &&
      previousTruncated === truncatedFromLength
    ) {
      return;
    }
    if (text.length === 0 && normalizedQuotes.length === 0) {
      delete drafts[key];
    } else {
      drafts[key] = {
        text,
        updatedAt: Date.now(),
        ...(normalizedQuotes.length > 0 ? { quotes: normalizedQuotes } : {}),
        ...(truncatedFromLength !== undefined ? { truncatedFromLength, truncationUnverified: true } : {}),
      };
    }
    dirtyKeys.add(key);
    notifyKey(key);
    schedulePersist();
  };

  const getUnsavedDraftKeys = (): string[] => [...unsavedKeys];

  const isOverPersistLimit = (key: string): boolean => {
    return (drafts[key]?.text.length ?? 0) > MAX_PERSIST_DRAFT_TEXT_LENGTH;
  };

  const setRetainedKeysResolver = (
    resolver: ((textUpdatedAt: Record<string, number>) => ReadonlySet<string>) | null,
  ): void => {
    retainedKeysResolver = resolver;
  };

  const setAttachmentSnapshotProvider = (provider: AttachmentSnapshotProvider | null): void => {
    attachmentSnapshotProvider = provider;
  };

  const setAttachmentPersister = (
    persister: ((retainedKeys: ReadonlySet<string>) => { ok: boolean }) | null,
  ): void => {
    attachmentPersister = persister;
  };

  const setAfterPersistListener = (
    listener: ((retainedKeys: ReadonlySet<string>) => void) | null,
  ): void => {
    afterPersistListener = listener;
  };

  const setPersistStatusListener = (
    listener: ((result: ComposerPersistResult) => void) | null,
  ): void => {
    persistStatusListener = listener;
  };

  const storeDraft = (
    key: string,
    text: string,
    quotes: readonly ComposerReplyQuote[]
  ): void => {
    // R04：编辑缓冲完整保留用户输入，不在内存中静默截断或切坏 Unicode 字符。
    const normalizedQuotes = normalizeComposerReplyQuotes(quotes);
    const previous = drafts[key];
    const previousText = previous?.text ?? "";
    const previousQuotes = previous?.quotes ?? EMPTY_COMPOSER_REPLY_QUOTES;
    if (
      previousText === text &&
      sameComposerReplyQuotes(previousQuotes, normalizedQuotes)
    ) {
      return;
    }
    if (text.length === 0 && normalizedQuotes.length === 0) {
      delete drafts[key];
    } else {
      // H04：只要原记录仍未核对，无论用户粘贴到等长/超长还是撤销回原稿，都必须保留锁定标记。
      const prevState = resolveTruncationState(
        previous?.truncatedFromLength,
        previous?.truncationUnverified,
        previousText.length,
      );
      drafts[key] = {
        text,
        updatedAt: Date.now(),
        ...(normalizedQuotes.length > 0 ? { quotes: normalizedQuotes } : {}),
        ...(prevState.truncationUnverified && prevState.truncatedFromLength !== undefined
          ? { truncatedFromLength: prevState.truncatedFromLength, truncationUnverified: true }
          : {}),
      };
    }
    dirtyKeys.add(key);
    notifyKey(key);
    schedulePersist();
  };

  const setText = (key: string, text: string): void => {
    storeDraft(key, text, getQuotes(key));
  };

  const setQuotes = (key: string, quotes: readonly ComposerReplyQuote[]): void => {
    storeDraft(key, getText(key), quotes);
  };

  const addQuote = (key: string, quote: ComposerReplyQuote): boolean => {
    const normalized = normalizeComposerReplyQuotes([quote]);
    if (normalized.length === 0) return false;
    const current = getQuotes(key);
    if (current.length >= MAX_COMPOSER_REPLY_QUOTES) return false;
    if (current.some(item => item.id === normalized[0].id)) return false;
    storeDraft(key, getText(key), [...current, normalized[0]]);
    return true;
  };

  const removeQuote = (key: string, quoteId: string): boolean => {
    const current = getQuotes(key);
    if (!current.some(item => item.id === quoteId)) return false;
    storeDraft(key, getText(key), current.filter(item => item.id !== quoteId));
    return true;
  };

  const restore = (key: string, draft: ComposerDraftRestoreInput): void => {
    const currentText = getText(key);
    const currentQuotes = getQuotes(key);
    const restoredText = draft.text;
    const mergedText = [restoredText, currentText].filter(Boolean).join(
      restoredText && currentText ? "\n" : ""
    );
    const mergedQuotes = normalizeComposerReplyQuotes([
      ...(draft.quotes ?? []),
      ...currentQuotes
    ]);
    storeDraft(key, mergedText, mergedQuotes);
  };

  const move = (from: string, to: string): string => {
    if (!from || !to || from === to) return to;
    const source = drafts[from];
    if (!source || (!source.text && !(source.quotes && source.quotes.length > 0))) return to;
    const target = drafts[to];
    const sourceText = source.text;
    const targetText = target?.text ?? "";
    const mergedText = [sourceText, targetText].filter(Boolean).join(
      sourceText && targetText ? "\n" : ""
    );
    const mergedQuotes = normalizeComposerReplyQuotes([
      ...(source.quotes ?? []),
      ...(target?.quotes ?? [])
    ]);
    const sourceState = source.truncationUnverified || (source.truncatedFromLength ?? 0) > sourceText.length
      ? resolveTruncationState(source.truncatedFromLength, source.truncationUnverified, sourceText.length)
      : {};
    const targetState = target && (target.truncationUnverified || (target.truncatedFromLength ?? 0) > targetText.length)
      ? resolveTruncationState(target.truncatedFromLength, target.truncationUnverified, targetText.length)
      : {};
    const hasTruncated = Boolean(sourceState.truncationUnverified || targetState.truncationUnverified);
    const expectedTotal = hasTruncated
      ? (sourceState.truncatedFromLength ?? sourceText.length) + (targetState.truncatedFromLength ?? targetText.length)
      : undefined;
    drafts[to] = {
      text: mergedText,
      updatedAt: Date.now(),
      ...(mergedQuotes.length > 0 ? { quotes: mergedQuotes } : {}),
      ...(hasTruncated && expectedTotal !== undefined
        ? { truncatedFromLength: expectedTotal, truncationUnverified: true }
        : {}),
    };
    delete drafts[from];
    dirtyKeys.add(from);
    dirtyKeys.add(to);
    notifyKey(from);
    notifyKey(to);
    schedulePersist();
    return to;
  };

  const clear = (key: string): void => {
    if (!(key in drafts)) return;
    delete drafts[key];
    dirtyKeys.add(key);
    notifyKey(key);
    schedulePersist();
  };

  const drop = (key: string): void => {
    clear(key);
  };

  const clearAll = (): void => {
    const existingKeys = new Set<string>([...Object.keys(drafts), ...listeners.keys()]);
    drafts = {};
    persistedDrafts = {};
    dirtyKeys.clear();
    lastPersistedKeys.clear();
    unsavedKeys = [];
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (storage) {
      try {
        storage.removeItem(COMPOSER_DRAFT_SNAPSHOT_STORAGE_KEY);
        storage.removeItem(COMPOSER_TEXT_STORAGE_KEY);
        storage.removeItem(COMPOSER_ATTACHMENTS_STORAGE_KEY);
      } catch {
        // 忽略清理异常
      }
    }
    for (const key of existingKeys) {
      notifyKey(key);
    }
  };

  const prune = (validSessionIds: ReadonlySet<string>): void => {
    const removedKeys: string[] = [];
    for (const key of Object.keys(drafts)) {
      if (key !== NEW_SESSION_DRAFT_KEY && !validSessionIds.has(key)) {
        delete drafts[key];
        removedKeys.push(key);
      }
    }
    if (removedKeys.length === 0) return;
    for (const key of removedKeys) {
      dirtyKeys.add(key);
      notifyKey(key);
    }
    schedulePersist();
  };

  const flush = (extraDirtyKeys?: readonly string[]): ComposerPersistResult => {
    if (extraDirtyKeys && extraDirtyKeys.length > 0) {
      for (const rawKey of extraDirtyKeys) {
        const key = rawKey.trim();
        if (key) dirtyKeys.add(key);
      }
    }
    return writeNow();
  };

  const subscribe = (key: string, listener: () => void): (() => void) => {
    let subs = listeners.get(key);
    if (!subs) {
      subs = new Set();
      listeners.set(key, subs);
    }
    subs.add(listener);
    return () => {
      const current = listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        listeners.delete(key);
      }
    };
  };

  return {
    getText,
    getQuotes,
    getTruncatedFromLength,
    acknowledgeTruncation,
    captureSnapshot,
    restoreSnapshot,
    getUnsavedDraftKeys,
    getUpdatedAtMap,
    isOverPersistLimit,
    setRetainedKeysResolver,
    setAttachmentSnapshotProvider,
    setAttachmentPersister,
    setAfterPersistListener,
    setPersistStatusListener,
    setText,
    setQuotes,
    addQuote,
    removeQuote,
    restore,
    move,
    clear,
    drop,
    clearAll,
    prune,
    flush,
    subscribe
  };
}
