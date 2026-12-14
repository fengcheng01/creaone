import type {
  VersionDiffCellChange, WorkbookFilterField, WorkbookFilterPortable, WorkbookFilterRange,
} from '../src/shared/contract.ts';

export type WorkbookFilterDraft = {
  range: WorkbookFilterRange;
  field: WorkbookFilterField;
  query: string;
  kinds: VersionDiffCellChange[];
};
export type WorkbookFilterPreset = WorkbookFilterDraft & { id: string; name: string };
export type WorkbookFilterImportMode = "merge" | "replace";
export type WorkbookFilterImportResult = {
  presets: WorkbookFilterPreset[];
  imported: WorkbookFilterPreset[];
  duplicateCount: number;
  skippedCount: number;
  replacedCount: number;
};
export type WorkbookFilterImportPreview = {
  additions: WorkbookFilterPortable[];
  duplicates: WorkbookFilterPortable[];
  skipped: WorkbookFilterPortable[];
  removed: WorkbookFilterPreset[];
};
export type WorkbookFilterMoveDirection = "up" | "down";

export const ALL_DIFF_KINDS: VersionDiffCellChange[] = ["changed", "added", "removed"];
export const maxWorkbookFilterPresets = 8;
export const WORKBOOK_FILTER_BUNDLE_FORMAT = "creaone-workbook-filter-presets";
export const WORKBOOK_FILTER_BUNDLE_VERSION = 1;

const validRanges = new Set<WorkbookFilterRange>(["current", "all"]);
const validFields = new Set<WorkbookFilterField>(["all", "address", "before", "after"]);
const validKinds = new Set<VersionDiffCellChange>(ALL_DIFF_KINDS);

export function normalizeWorkbookKinds(kinds: Iterable<VersionDiffCellChange>): VersionDiffCellChange[] {
  const active = new Set(kinds);
  const normalized = ALL_DIFF_KINDS.filter(kind => active.has(kind));
  return normalized.length ? normalized : [...ALL_DIFF_KINDS];
}

export function cellChangeKind(cell: { before: string | null; after: string | null }): VersionDiffCellChange {
  return cell.before === null ? "added" : cell.after === null ? "removed" : "changed";
}

export function workbookFiltersActive(draft: Pick<WorkbookFilterDraft, "query" | "kinds">): boolean {
  return !!draft.query.trim() || normalizeWorkbookKinds(draft.kinds).length < ALL_DIFF_KINDS.length;
}

export function formatWorkbookFilterName(draft: WorkbookFilterDraft, currentSheet: string): string {
  const kinds = normalizeWorkbookKinds(draft.kinds);
  const range = draft.range === "all" ? "全部表" : currentSheet || "当前表";
  const kindLabel = kinds.length === ALL_DIFF_KINDS.length ? "全部类型"
    : kinds.map(kind => kind === "changed" ? "改值" : kind === "added" ? "新增" : "移除").join("+");
  const query = draft.query.trim();
  const field = draft.field === "address" ? "地址" : draft.field === "before" ? "原值" : draft.field === "after" ? "新值" : "内容";
  return [range, kindLabel, ...(query ? [field, "“" + query + "”"] : [])].join(" · ").slice(0, 80);
}

export function sameWorkbookFilter(a: WorkbookFilterDraft, b: WorkbookFilterDraft) {
  return a.range === b.range && a.field === b.field && a.query.trim() === b.query.trim() &&
    normalizeWorkbookKinds(a.kinds).join(",") === normalizeWorkbookKinds(b.kinds).join(",");
}

export function saveWorkbookFilterPreset(presets: WorkbookFilterPreset[], draft: WorkbookFilterDraft,
  currentSheet: string): { presets: WorkbookFilterPreset[]; preset: WorkbookFilterPreset } {
  const normalized: WorkbookFilterDraft = {
    range: draft.range, field: draft.field, query: draft.query.trim().slice(0, 200),
    kinds: normalizeWorkbookKinds(draft.kinds),
  };
  const existing = presets.find(preset => sameWorkbookFilter(preset, normalized));
  if (existing) return { presets, preset: existing };
  const preset: WorkbookFilterPreset = {
    ...normalized, id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: formatWorkbookFilterName(normalized, currentSheet),
  };
  return { presets: [preset, ...presets].slice(0, maxWorkbookFilterPresets), preset };
}

function uniquePresetName(presets: WorkbookFilterPreset[], id: string, requested: string): string {
  const base = requested.trim();
  if (!base) throw new Error("筛选预设名称不能为空");
  if (base.length > 80) throw new Error("筛选预设名称最多 80 个字符");
  const taken = new Set(presets.filter(preset => preset.id !== id).map(preset => preset.name));
  if (!taken.has(base)) return base;
  for (let index = 2; index < 10_000; index++) {
    const suffix = "（" + index + "）";
    const candidate = base.slice(0, 80 - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error("筛选预设名称重复");
}

export function renameWorkbookFilterPreset(presets: WorkbookFilterPreset[], id: string,
  name: string): { presets: WorkbookFilterPreset[]; preset: WorkbookFilterPreset } {
  const index = presets.findIndex(preset => preset.id === id);
  if (index < 0) throw new Error("未找到要重命名的筛选预设");
  const preset: WorkbookFilterPreset = {
    ...presets[index],
    name: uniquePresetName(presets, id, name),
  };
  return {
    presets: presets.map((item, position) => position === index ? preset : item),
    preset,
  };
}

export function moveWorkbookFilterPreset(presets: WorkbookFilterPreset[], id: string,
  direction: WorkbookFilterMoveDirection): WorkbookFilterPreset[] {
  const index = presets.findIndex(preset => preset.id === id);
  const target = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || target < 0 || target >= presets.length) return presets;
  const next = presets.slice();
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

function normalizedPortable(value: unknown, options: { requireName: boolean;
  strictName?: boolean; allowEmptyKinds?: boolean }): WorkbookFilterPortable | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Partial<WorkbookFilterPortable>;
  if (options.requireName && (typeof item.name !== "string" || !item.name.trim() ||
      (options.strictName && item.name.trim().length > 80))) return null;
  if (!validRanges.has(item.range as WorkbookFilterRange) || !validFields.has(item.field as WorkbookFilterField)) return null;
  if (typeof item.query !== "string" || item.query.length > 200) return null;
  if (!Array.isArray(item.kinds) || (!item.kinds.length && !options.allowEmptyKinds) ||
      item.kinds.length > ALL_DIFF_KINDS.length ||
      item.kinds.some(kind => !validKinds.has(kind as VersionDiffCellChange))) return null;
  return {
    name: typeof item.name === "string" ? item.name.trim().slice(0, 80) : "",
    range: item.range as WorkbookFilterRange,
    field: item.field as WorkbookFilterField,
    query: item.query.trim(),
    kinds: normalizeWorkbookKinds(item.kinds as VersionDiffCellChange[]),
  };
}

export function parseWorkbookFilterPresets(raw: string | null): WorkbookFilterPreset[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const result: WorkbookFilterPreset[] = [];
    for (const value of parsed.slice(0, maxWorkbookFilterPresets)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const item = value as Partial<WorkbookFilterPreset>;
      if (typeof item.id !== "string" || typeof item.name !== "string" || !item.name.trim()) continue;
      const normalized = normalizedPortable(item, {
        requireName: true, strictName: false, allowEmptyKinds: true,
      });
      if (!normalized) continue;
      result.push({ ...normalized, id: item.id.slice(0, 128), name: normalized.name || formatWorkbookFilterName(normalized, "") });
    }
    return result;
  } catch {
    return [];
  }
}

export function encodeWorkbookFilterBundle(presets: WorkbookFilterPortable[],
  exportedAt = new Date().toISOString()): string {
  if (!Array.isArray(presets) || presets.length > maxWorkbookFilterPresets) {
    throw new Error("筛选预设最多导出 8 个");
  }
  const normalized = presets.map(item => {
    const value = normalizedPortable(item, { requireName: true, strictName: true });
    if (!value) throw new Error("筛选预设内容无效");
    return value;
  });
  return JSON.stringify({
    format: WORKBOOK_FILTER_BUNDLE_FORMAT,
    version: WORKBOOK_FILTER_BUNDLE_VERSION,
    exportedAt,
    presets: normalized,
  }, null, 2) + "\n";
}

export function decodeWorkbookFilterBundle(raw: string): WorkbookFilterPortable[] {
  if (raw.length > 64 * 1024) throw new Error("筛选预设文件过大");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error("筛选预设文件不是有效 JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("筛选预设文件格式无效");
  const bundle = parsed as Record<string, unknown>;
  if (bundle.format !== WORKBOOK_FILTER_BUNDLE_FORMAT || bundle.version !== WORKBOOK_FILTER_BUNDLE_VERSION) {
    throw new Error("不支持的筛选预设文件版本");
  }
  if (typeof bundle.exportedAt !== "string" || !Number.isFinite(Date.parse(bundle.exportedAt))) {
    throw new Error("筛选预设文件缺少有效的导出时间");
  }
  if (!Array.isArray(bundle.presets) || bundle.presets.length > maxWorkbookFilterPresets) {
    throw new Error("筛选预设文件最多包含 8 个条件");
  }
  return bundle.presets.map(item => {
    const value = normalizedPortable(item, { requireName: true, strictName: true });
    if (!value) throw new Error("筛选预设文件包含无效条件");
    return value;
  });
}

export function mergeImportedWorkbookFilters(existing: WorkbookFilterPreset[],
  incoming: WorkbookFilterPortable[], now = Date.now()): WorkbookFilterImportResult {
  return applyImportedWorkbookFilters(existing, incoming, "merge", now);
}

export function previewWorkbookFilterImport(existing: WorkbookFilterPreset[],
  incoming: WorkbookFilterPortable[], mode: WorkbookFilterImportMode): WorkbookFilterImportPreview {
  const presets = existing.slice(0, maxWorkbookFilterPresets);
  const additions: WorkbookFilterPortable[] = [];
  const duplicates: WorkbookFilterPortable[] = [];
  const skipped: WorkbookFilterPortable[] = [];
  for (const raw of incoming) {
    const item: WorkbookFilterPortable = {
      ...raw,
      query: raw.query.trim(),
      kinds: normalizeWorkbookKinds(raw.kinds),
    };
    if ((mode === "merge" && presets.some(preset => sameWorkbookFilter(preset, item))) ||
        additions.some(preset => sameWorkbookFilter(preset, item))) {
      duplicates.push(item);
      continue;
    }
    if ((mode === "merge" && presets.length + additions.length >= maxWorkbookFilterPresets) ||
        additions.length >= maxWorkbookFilterPresets) {
      skipped.push(item);
      continue;
    }
    additions.push(item);
  }
  return {
    additions,
    duplicates,
    skipped,
    removed: mode === "replace" ? presets : [],
  };
}

export function applyImportedWorkbookFilters(existing: WorkbookFilterPreset[],
  incoming: WorkbookFilterPortable[], mode: WorkbookFilterImportMode, now = Date.now()): WorkbookFilterImportResult {
  const presets = existing.slice(0, maxWorkbookFilterPresets);
  const preview = previewWorkbookFilterImport(presets, incoming, mode);
  const imported: WorkbookFilterPreset[] = preview.additions.map((item, index) => ({
      ...item,
      id: "import-" + now.toString(36) + "-" + index + "-" + Math.random().toString(36).slice(2, 6),
    }));
  return {
    presets: mode === "replace"
      ? imported.slice(0, maxWorkbookFilterPresets)
      : [...imported, ...presets].slice(0, maxWorkbookFilterPresets),
    imported, duplicateCount: preview.duplicates.length, skippedCount: preview.skipped.length,
    replacedCount: mode === "replace" ? presets.length : 0,
  };
}
