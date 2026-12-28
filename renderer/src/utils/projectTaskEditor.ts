/**
 * 项目任务创建/编辑纯逻辑：
 * - R02：本地时区截止时间往返转换（未改省略 dueAt，清空传 null，拒绝夏令时跳过空档）；
 * - R03：验收条件按稳定 ID 管理，重排/插删不改既有身份，改写文本重置为未验证；
 * - R06：已完成任务的验收清单只读锁定，不允许提交 acceptanceCriteria。
 */

import type { AcceptanceCriterion, ProjectTask } from "../types/contract.ts";

export interface EditableCriterionRow {
  id: string;
  text: string;
  required: boolean;
  status: AcceptanceCriterion["status"];
  evidenceRefs: string[];
  verifiedAt?: string;
  waivedReason?: string;
  waivedBy?: string;
  /** 仅用于展示：原条件文本被改写后已自动重置为未验证。 */
  textModified?: boolean;
}

const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/u;
const EXPLICIT_OFFSET_RE = /(?:Z|[+-]\d{2}:\d{2})$/iu;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 返回设备当前 IANA 时区名称，供表单标签展示。 */
export function getLocalTimeZoneDisplay(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "本地时区";
  } catch {
    return "本地时区";
  }
}

/** 将 ISO 时间按设备本地年月日时分格式化为 datetime-local 输入值。 */
export function formatLocalDateTimeInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * 解析截止时间输入为标准 UTC ISO 字符串：
 * - 支持带显式偏移量（Z / ±HH:MM）的 ISO 字符串；
 * - 对无时区的本地 `YYYY-MM-DDTHH:mm` 做往返校验，拒绝夏令时跳过或不存在的本地时刻。
 */
export function parseLocalDateTimeToIso(
  raw: string,
): { ok: true; iso: string } | { ok: false; error: string } {
  const value = raw.trim();
  if (!value) return { ok: false, error: "截止时间不能为空" };
  if (EXPLICIT_OFFSET_RE.test(value)) {
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime())) {
      return { ok: false, error: "截止时间格式无效" };
    }
    return { ok: true, iso: parsed.toISOString() };
  }
  const match = LOCAL_DATETIME_RE.exec(value);
  if (!match) return { ok: false, error: "请填写有效的本地日期和时间" };
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const ms = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  if (
    month < 1 || month > 12 || day < 1 || day > 31
    || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59
  ) {
    return { ok: false, error: "日期或时间超出有效范围" };
  }
  const date = new Date(year, month - 1, day, hour, minute, second, ms);
  if (
    !Number.isFinite(date.getTime())
    || date.getFullYear() !== year
    || date.getMonth() !== month - 1
    || date.getDate() !== day
    || date.getHours() !== hour
    || date.getMinutes() !== minute
    || date.getSeconds() !== second
  ) {
    return { ok: false, error: "该本地时刻因夏令时跳变或日历无效而不存在，请选择其他时间" };
  }
  return { ok: true, iso: date.toISOString() };
}

let criterionSeq = 0;

/** 生成在当前列表内唯一的稳定验收条件 ID。 */
export function nextCriterionId(existingIds: Iterable<string>): string {
  const taken = new Set(existingIds);
  for (;;) {
    criterionSeq += 1;
    const candidate = `criterion-${Date.now().toString(36)}-${criterionSeq.toString(36)}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** 从任务现有验收清单初始化可编辑行；若存量含重复 ID，自动为后续重复项分配新 ID 并标记需核对。 */
export function initCriterionRows(criteria: readonly AcceptanceCriterion[]): EditableCriterionRow[] {
  const seen = new Set<string>();
  const allIds = new Set(criteria.map(item => item.id));
  return criteria.map(item => {
    let rowId = item.id;
    const duplicate = seen.has(rowId);
    if (duplicate) {
      rowId = nextCriterionId(allIds);
      allIds.add(rowId);
    }
    seen.add(rowId);
    return {
      id: rowId,
      text: item.text,
      required: item.required,
      status: duplicate ? "unverified" : item.status,
      evidenceRefs: duplicate ? [] : [...item.evidenceRefs],
      ...(duplicate || !item.verifiedAt ? {} : { verifiedAt: item.verifiedAt }),
      ...(duplicate || !item.waivedReason ? {} : { waivedReason: item.waivedReason }),
      ...(duplicate || !item.waivedBy ? {} : { waivedBy: item.waivedBy }),
      ...(duplicate ? { textModified: true } : {}),
    };
  });
}

export function addCriterionRow(rows: readonly EditableCriterionRow[], text = ""): EditableCriterionRow[] {
  const id = nextCriterionId(rows.map(row => row.id));
  return [
    ...rows,
    { id, text, required: true, status: "unverified", evidenceRefs: [] },
  ];
}

export function updateCriterionRowText(
  rows: readonly EditableCriterionRow[],
  id: string,
  text: string,
  originalById?: ReadonlyMap<string, AcceptanceCriterion>,
): EditableCriterionRow[] {
  return rows.map(row => {
    if (row.id !== id) return row;
    const original = originalById?.get(id);
    const trimmed = text.trim();
    if (original && original.text !== trimmed && original.status !== "unverified") {
      return {
        ...row,
        text,
        status: "unverified",
        evidenceRefs: [],
        verifiedAt: undefined,
        waivedReason: undefined,
        waivedBy: undefined,
        textModified: true,
      };
    }
    if (original && original.text === trimmed && row.textModified) {
      return {
        ...row,
        text,
        status: original.status,
        evidenceRefs: [...original.evidenceRefs],
        verifiedAt: original.verifiedAt,
        waivedReason: original.waivedReason,
        waivedBy: original.waivedBy,
        textModified: false,
      };
    }
    return { ...row, text };
  });
}

export function toggleCriterionRowRequired(
  rows: readonly EditableCriterionRow[],
  id: string,
): EditableCriterionRow[] {
  return rows.map(row => (row.id === id ? { ...row, required: !row.required } : row));
}

export function moveCriterionRow(
  rows: readonly EditableCriterionRow[],
  id: string,
  direction: "up" | "down",
): EditableCriterionRow[] {
  const index = rows.findIndex(row => row.id === id);
  if (index < 0) return [...rows];
  const target = direction === "up" ? index - 1 : index + 1;
  if (target < 0 || target >= rows.length) return [...rows];
  const next = [...rows];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
}

export function removeCriterionRow(
  rows: readonly EditableCriterionRow[],
  id: string,
): EditableCriterionRow[] {
  return rows.filter(row => row.id !== id);
}

/** 将可编辑行转为待提交的 AcceptanceCriterion 数组（过滤空文本行）。 */
export function serializeCriterionRows(rows: readonly EditableCriterionRow[]): AcceptanceCriterion[] {
  return rows
    .map(row => ({ ...row, text: row.text.trim() }))
    .filter(row => row.text.length > 0)
    .map(row => {
      const base: AcceptanceCriterion = {
        id: row.id,
        text: row.text,
        required: row.required,
        status: row.status,
        evidenceRefs: row.status === "verified" ? row.evidenceRefs : [],
      };
      if (row.status === "verified" && row.verifiedAt) base.verifiedAt = row.verifiedAt;
      if (row.status === "waived") {
        if (row.waivedReason) base.waivedReason = row.waivedReason;
        if (row.waivedBy) base.waivedBy = row.waivedBy;
      }
      return base;
    });
}

/** 判断两组验收条件在顺序、ID、文本、必需性及状态上是否完全一致。 */
export function areCriteriaEqual(
  left: readonly AcceptanceCriterion[],
  right: readonly AcceptanceCriterion[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((a, idx) => {
    const b = right[idx];
    return Boolean(b)
      && a.id === b.id
      && a.text === b.text
      && a.required === b.required
      && a.status === b.status
      && a.verifiedAt === b.verifiedAt
      && a.waivedReason === b.waivedReason
      && a.waivedBy === b.waivedBy
      && a.evidenceRefs.length === b.evidenceRefs.length
      && a.evidenceRefs.every((ref, i) => ref === b.evidenceRefs[i]);
  });
}

export interface ProjectTaskEditDraft {
  title: string;
  description: string;
  priority: ProjectTask["priority"];
  /** 截止时间输入值；仅当与初始格式化值不同时才提交 dueAt。 */
  dueAtInput: string;
  initialDueAtInput: string;
  criteriaRows: readonly EditableCriterionRow[];
}

export function buildProjectTaskPatch(
  task: ProjectTask,
  draft: ProjectTaskEditDraft,
): { ok: true; patch: Record<string, unknown> } | { ok: false; error: string } {
  const title = draft.title.trim();
  if (!title) return { ok: false, error: "任务标题不能为空" };
  const description = draft.description.trim();
  const patch: Record<string, unknown> = {};
  if (title !== task.title) patch.title = title;
  if (description !== task.description) patch.description = description;
  if (draft.priority !== task.priority) patch.priority = draft.priority;

  if (draft.dueAtInput !== draft.initialDueAtInput) {
    if (!draft.dueAtInput.trim()) {
      patch.dueAt = null;
    } else {
      const parsed = parseLocalDateTimeToIso(draft.dueAtInput);
      if (!parsed.ok) return parsed;
      patch.dueAt = parsed.iso;
    }
  }

  // R06：已完成任务的验收清单锁定，绝不发送 acceptanceCriteria。
  if (task.status !== "done") {
    const nextCriteria = serializeCriterionRows(draft.criteriaRows);
    const idSet = new Set(nextCriteria.map(item => item.id));
    if (idSet.size !== nextCriteria.length) {
      return { ok: false, error: "验收条件存在重复编号，请刷新后重试" };
    }
    if (!areCriteriaEqual(task.acceptanceCriteria, nextCriteria)) {
      patch.acceptanceCriteria = nextCriteria;
    }
  }

  return { ok: true, patch };
}
