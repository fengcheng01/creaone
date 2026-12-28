/**
 * 工作台状态纯辅助函数与本地缓存序列化工具（自 workbench.tsx 拆离）
 */

import type {
  DraftAttachment,
  RevertSnapshotResult,
  ReviewChecklistItem,
  ReviewChecklistPayload,
  ReviewItemLevel,
  SavedReview,
  SessionEventRecord,
  TablePreviewPayload
} from "../types/contract";
import {
  DISCOVERED_CTX_V2_STORAGE_KEY,
  parseDiscoveredContextCacheV2,
  serializeDiscoveredContextCacheV2,
  type DiscoveredContextCacheEntryV2
} from "../utils/modelContext";
import {
  COMPOSER_ATTACHMENTS_STORAGE_KEY,
  parseAttachmentDrafts,
  serializeAttachmentDrafts,
  type AttachmentDraftMap
} from "../utils/composerDraft";

export const MAX_SESSION_EVENTS = 2000;
export const DELIVERY_EDIT_TOOLS = new Set([
  "write_file",
  "patch_file",
  "office_export_spreadsheet",
  "office_export_word",
  "office_format_docx",
  "office_edit_pptx",
  "office_export_pptx",
  "office_update_spreadsheet"
]);

/** 仅保留 turnHarnessMap 与 deliveryCard 所需的精简元数据，丢弃大体积工具输出正文。 */
export function compactSessionEventForState(ev: SessionEventRecord): SessionEventRecord | null {
  const p = (ev.payload ?? {}) as Record<string, unknown>;
  if (ev.type === "turn_started") {
    const turnId = typeof p.turnId === "string" ? p.turnId : "";
    const harnessId = typeof p.harnessId === "string" ? p.harnessId.trim() : "";
    if (!turnId || !harnessId) return null;
    return { ...ev, payload: { turnId, harnessId } };
  }
  if (ev.type === "snapshot_created") {
    const snapObj = p.snapshot && typeof p.snapshot === "object"
      ? (p.snapshot as Record<string, unknown>)
      : null;
    const filePath = snapObj && typeof snapObj.filePath === "string" ? snapObj.filePath : "";
    return { ...ev, payload: { snapshot: { filePath } } };
  }
  if (ev.type === "checkpoint_created") {
    const cpObj = p.checkpoint && typeof p.checkpoint === "object"
      ? (p.checkpoint as Record<string, unknown>)
      : null;
    const files = Array.isArray(cpObj?.files)
      ? cpObj.files
          .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
          .map((f) => ({ filePath: typeof f.filePath === "string" ? f.filePath : "" }))
          .filter((f) => Boolean(f.filePath))
      : [];
    return { ...ev, payload: { checkpoint: { files } } };
  }
  if (ev.type === "tool_result") {
    const toolName = typeof p.toolName === "string" ? p.toolName : "";
    if (toolName === "run_project_action") {
      return { ...ev, payload: { toolName, ok: Boolean(p.ok), output: p.output } };
    }
    if (Boolean(p.ok) && DELIVERY_EDIT_TOOLS.has(toolName)) {
      const outObj = p.output && typeof p.output === "object"
        ? (p.output as Record<string, unknown>)
        : null;
      const path = outObj && typeof outObj.path === "string" ? outObj.path : "";
      return { ...ev, payload: { toolName, ok: true, output: path ? { path } : undefined } };
    }
    return null;
  }
  return null;
}

export function appendCompactSessionEvent(
  prev: SessionEventRecord[],
  incoming: SessionEventRecord
): SessionEventRecord[] {
  const compact = compactSessionEventForState(incoming);
  if (!compact) return prev;
  const next = [...prev, compact];
  return next.length > MAX_SESSION_EVENTS ? next.slice(-MAX_SESSION_EVENTS) : next;
}

export function skippedRevertToast(skipped: NonNullable<RevertSnapshotResult["skippedFiles"]>) {
  const count = (reason: "unowned" | "unverified" | "changed" | "conflict") =>
    skipped.filter(item => item.reason === reason).length;
  const changed = count("changed");
  const unverified = count("unverified");
  const unowned = count("unowned");
  const conflict = count("conflict");
  if (changed === skipped.length && skipped.every(item => item.detail === "permission_changed")) {
    return `已保留 ${skipped.length} 个文件：文件权限已被后续修改`;
  }
  if (changed === skipped.length && skipped.every(item => item.detail === "content_changed")) {
    return `已保留 ${skipped.length} 个文件：文件内容已被后续修改`;
  }
  if (unverified === skipped.length && skipped.every(item => item.detail === "missing_after_digest")) {
    return `已保留 ${skipped.length} 个文件：外部引擎只申报了路径，缺少写后内容摘要`;
  }
  if (unverified === skipped.length && skipped.every(item =>
    item.detail === "legacy_snapshot_lacks_permission" || item.detail === "legacy_snapshot_lacks_evidence")) {
    return `已保留 ${skipped.length} 个文件：旧记录缺少写后证据，无法安全恢复`;
  }
  if (unowned === skipped.length) return `已保留 ${skipped.length} 个文件：无法确认它们来自本轮 Agent 修改`;
  if (conflict === skipped.length) return `已保留 ${skipped.length} 个文件：文件内容已被后续修改`;
  const detail = (value: NonNullable<typeof skipped[number]["detail"]>) =>
    skipped.filter(item => item.detail === value).length;
  const contentChanged = detail("content_changed");
  const permissionChanged = detail("permission_changed");
  const chainChanged = detail("write_chain_changed");
  const missingDigest = detail("missing_after_digest");
  const legacyEvidence =
    detail("legacy_snapshot_lacks_permission") + detail("legacy_snapshot_lacks_evidence");
  const verificationFailed = detail("verification_failed");
  const otherChanged = Math.max(0, changed - contentChanged - permissionChanged - chainChanged - verificationFailed);
  const otherUnverified = Math.max(0, unverified - missingDigest - legacyEvidence);
  const details = [
    contentChanged ? `内容已变化 ${contentChanged}` : "",
    permissionChanged ? `权限已变化 ${permissionChanged}` : "",
    chainChanged ? `写入归属已变化 ${chainChanged}` : "",
    verificationFailed ? `写后状态无法核验 ${verificationFailed}` : "",
    otherChanged ? `检测到其他修改 ${otherChanged}` : "",
    missingDigest ? `外部引擎只申报路径 ${missingDigest}` : "",
    legacyEvidence ? `旧记录缺少写后证据 ${legacyEvidence}` : "",
    otherUnverified ? `缺少写后依据 ${otherUnverified}` : "",
    unowned ? `无法确认归属 ${unowned}` : "",
    conflict ? `内容已变化 ${conflict}` : ""
  ].filter(Boolean).join("，");
  return details
    ? `已保留 ${skipped.length} 个文件：${details}`
    : `已保留 ${skipped.length} 个文件：检测到其他修改，请核对差异`;
}

export const EMPTY_ATTACHMENTS: DraftAttachment[] = [];
/** 流式增量的合并窗口：窗口内的增量合并成一次状态更新，模型输出再快也不逐个增量重渲染 */
export const STREAM_FLUSH_INTERVAL_MS = 50;

/** 读取已缓存的模型发现上下文窗口（v2，含 30 天 TTL，不读取旧 creaone.discoveredContextWindows） */
export function loadSavedDiscoveredContextCacheV2(): Record<string, DiscoveredContextCacheEntryV2> {
  try {
    const raw = localStorage.getItem(DISCOVERED_CTX_V2_STORAGE_KEY);
    return parseDiscoveredContextCacheV2(raw);
  } catch {
    return {};
  }
}

/** 持久化 v2 模型发现上下文窗口缓存 */
export function saveDiscoveredContextCacheV2(cache: Record<string, DiscoveredContextCacheEntryV2>): void {
  try {
    const serialized = serializeDiscoveredContextCacheV2(cache);
    if (serialized === "{}") {
      localStorage.removeItem(DISCOVERED_CTX_V2_STORAGE_KEY);
    } else {
      localStorage.setItem(DISCOVERED_CTX_V2_STORAGE_KEY, serialized);
    }
  } catch {
    // 忽略存储配额或隐私模式异常
  }
}

/** 读取已持久化的就绪附件草稿元数据 */
export function loadSavedAttachmentDrafts(): AttachmentDraftMap {
  try {
    return parseAttachmentDrafts(localStorage.getItem(COMPOSER_ATTACHMENTS_STORAGE_KEY));
  } catch {
    return {};
  }
}

/** 持久化就绪附件草稿元数据（仅 ready 且含服务端 ID / 工作区路径，支持统一保留集合与配额降级） */
export function saveAttachmentDrafts(
  map: AttachmentDraftMap,
  options?: {
    retainedKeys?: ReadonlySet<string>;
    updatedAtByKey?: Readonly<Record<string, number>>;
    priorityKeys?: readonly string[];
  },
): void {
  try {
    const serialized = serializeAttachmentDrafts(map, options);
    if (serialized === "{}") {
      localStorage.removeItem(COMPOSER_ATTACHMENTS_STORAGE_KEY);
    } else {
      localStorage.setItem(COMPOSER_ATTACHMENTS_STORAGE_KEY, serialized);
    }
  } catch {
    // 存储配额不足时优先保留当前活跃会话与新建草稿，避免所有附件草稿一并丢失。
    if (!options?.priorityKeys?.length) return;
    try {
      const prioritySet = new Set(options.priorityKeys);
      const degraded: AttachmentDraftMap = {};
      for (const [key, list] of Object.entries(map)) {
        if (prioritySet.has(key)) degraded[key] = list;
      }
      const serialized = serializeAttachmentDrafts(degraded);
      if (serialized === "{}") {
        localStorage.removeItem(COMPOSER_ATTACHMENTS_STORAGE_KEY);
      } else {
        localStorage.setItem(COMPOSER_ATTACHMENTS_STORAGE_KEY, serialized);
      }
    } catch {
      // 隐私模式或彻底无配额时静默降级
    }
  }
}

/** 规范化评审条目级别 */
export function normalizeReviewLevel(raw: unknown): ReviewItemLevel {
  if (raw === "高危" || raw === "中危" || raw === "边界" || raw === "测试") {
    return raw;
  }
  return "边界";
}

/** 规范化评审清单载荷，确保每条具有唯一 id 与合法 level */
export function normalizeReviewChecklistPayload(raw: Record<string, unknown>, fallbackPrefix: string): ReviewChecklistPayload {
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: ReviewChecklistItem[] = rawItems.map((item, idx) => {
    const obj = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    return {
      id: typeof obj.id === "string" && obj.id ? obj.id : `${fallbackPrefix}-${idx}`,
      level: normalizeReviewLevel(obj.level),
      text: typeof obj.text === "string" ? obj.text : String(obj.text ?? ""),
      done: Boolean(obj.done)
    };
  });
  return {
    kind: "review",
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : "需求评审清单",
    summary: typeof raw.summary === "string" ? raw.summary : "",
    items
  };
}

/** 规范化表格预览载荷 */
export function normalizeTablePreviewPayload(raw: Record<string, unknown>): TablePreviewPayload {
  const columns = Array.isArray(raw.columns)
    ? raw.columns.filter((c): c is string => typeof c === "string")
    : [];
  const rows = Array.isArray(raw.rows)
    ? raw.rows.filter((r): r is Record<string, string | number | boolean | null> => typeof r === "object" && r !== null)
    : [];
  const rawChart = typeof raw.chart === "object" && raw.chart !== null ? (raw.chart as Record<string, unknown>) : null;
  const chart: TablePreviewPayload["chart"] =
    rawChart && typeof rawChart.labelKey === "string" && typeof rawChart.valueKey === "string"
      ? {
          type: rawChart.type === "line" || rawChart.type === "horizontalBar" || rawChart.type === "donut"
            ? rawChart.type
            : ("bar" as const),
          labelKey: rawChart.labelKey,
          valueKey: rawChart.valueKey,
          unit: typeof rawChart.unit === "string" ? rawChart.unit : undefined
        }
      : undefined;

  return {
    kind: "table",
    eventId: typeof raw.eventId === "string" ? raw.eventId : undefined,
    rowCount: typeof raw.rowCount === "number" ? raw.rowCount : undefined,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title : "数据表格预览",
    columns,
    rows,
    chart
  };
}

/** 从持久化会话历史事件中还原右侧表格预览与需求评审清单 */
export function extractArtifactPreviewsFromEvents(events: SessionEventRecord[]): {
  tables: TablePreviewPayload[];
  reviews: SavedReview[];
} {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const tables: TablePreviewPayload[] = [];
  const reviews: SavedReview[] = [];

  for (const ev of sorted) {
    if (ev.type !== "artifact_preview") continue;
    const p = ev.payload ?? {};
    const inner =
      typeof p.payload === "object" && p.payload !== null
        ? (p.payload as Record<string, unknown>)
        : (p as Record<string, unknown>);
    const kind = p.kind === "table" || p.kind === "review" ? p.kind : inner.kind;
    if (kind === "table") {
      tables.push(normalizeTablePreviewPayload(inner));
    } else if (kind === "review") {
      reviews.push({ ...normalizeReviewChecklistPayload(inner, `rev-${ev.id}`), checklistId: ev.id });
    }
  }

  return { tables, reviews };
}

/** 构造模型选项唯一键 */
export function buildModelKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`;
}

/** 拆分模型唯一键 */
export function parseModelKey(key: string): { providerId: string; modelId: string } | null {
  const idx = key.indexOf("::");
  if (idx <= 0) return null;
  return {
    providerId: key.slice(0, idx),
    modelId: key.slice(idx + 2)
  };
}

/** 读取宿主平台并推导窗口控件默认样式 */
export async function detectInitialOsStyle(): Promise<"mac" | "win"> {
  if (window.creaoneHost?.getPlatformInfo) {
    try {
      const info = await window.creaoneHost.getPlatformInfo();
      return info.platform === "darwin" ? "mac" : "win";
    } catch {
      // 忽略异常回退 UA 检测
    }
  }
  return navigator.userAgent.toLowerCase().includes("mac") ? "mac" : "win";
}
