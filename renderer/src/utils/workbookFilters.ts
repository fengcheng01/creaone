import type { VersionDiffCellChange, VersionDiffExportField } from "../types/contract";

export type WorkbookFilterRange = "current" | "all";
export type WorkbookFilterField = "all" | VersionDiffExportField;
export type WorkbookFilterDraft = {
  range: WorkbookFilterRange;
  field: WorkbookFilterField;
  query: string;
  kinds: VersionDiffCellChange[];
};
export type WorkbookFilterPreset = WorkbookFilterDraft & { id: string; name: string };
export type FilterStorage = Pick<Storage, "getItem" | "setItem">;

export const ALL_DIFF_KINDS: VersionDiffCellChange[] = ["changed", "added", "removed"];
const presetStoreKey = "creaone.workbookFilters.v1";
const maxPresets = 8;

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

function sameFilter(a: WorkbookFilterDraft, b: WorkbookFilterDraft) {
  return a.range === b.range && a.field === b.field && a.query.trim() === b.query.trim() &&
    normalizeWorkbookKinds(a.kinds).join(",") === normalizeWorkbookKinds(b.kinds).join(",");
}

export function saveWorkbookFilterPreset(presets: WorkbookFilterPreset[], draft: WorkbookFilterDraft,
  currentSheet: string): { presets: WorkbookFilterPreset[]; preset: WorkbookFilterPreset } {
  const normalized: WorkbookFilterDraft = {
    range: draft.range, field: draft.field, query: draft.query.trim().slice(0, 200),
    kinds: normalizeWorkbookKinds(draft.kinds),
  };
  const existing = presets.find(preset => sameFilter(preset, normalized));
  if (existing) return { presets, preset: existing };
  const preset: WorkbookFilterPreset = {
    ...normalized, id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: formatWorkbookFilterName(normalized, currentSheet),
  };
  return { presets: [preset, ...presets].slice(0, maxPresets), preset };
}

export function parseWorkbookFilterPresets(raw: string | null): WorkbookFilterPreset[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const result: WorkbookFilterPreset[] = [];
    for (const item of parsed.slice(0, maxPresets)) {
      if (!item || typeof item !== "object") continue;
      const value = item as Partial<WorkbookFilterPreset>;
      if (typeof value.id !== "string" || typeof value.name !== "string") continue;
      if (value.range !== "current" && value.range !== "all") continue;
      if (!["all", "address", "before", "after"].includes(value.field ?? "")) continue;
      if (typeof value.query !== "string" || value.query.length > 200) continue;
      if (!Array.isArray(value.kinds) || value.kinds.some(kind => !ALL_DIFF_KINDS.includes(kind as VersionDiffCellChange))) continue;
      result.push({
        id: value.id, name: value.name.slice(0, 80), range: value.range, field: value.field as WorkbookFilterField,
        query: value.query, kinds: normalizeWorkbookKinds(value.kinds as VersionDiffCellChange[]),
      });
    }
    return result;
  } catch {
    return [];
  }
}

export function readWorkbookFilterPresets(storage: FilterStorage, path: string): WorkbookFilterPreset[] {
  try {
    const parsed = JSON.parse(storage.getItem(presetStoreKey) ?? "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, path)) return [];
    return parseWorkbookFilterPresets(JSON.stringify((parsed as Record<string, unknown>)[path]));
  } catch {
    return [];
  }
}

export function writeWorkbookFilterPresets(storage: FilterStorage, path: string,
  presets: WorkbookFilterPreset[]): void {
  try {
    const parsed = JSON.parse(storage.getItem(presetStoreKey) ?? "{}") as unknown;
    const all: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const key of Object.keys(parsed)) all[key] = (parsed as Record<string, unknown>)[key];
    }
    if (presets.length) all[path] = presets.slice(0, maxPresets);
    else delete all[path];
    const keys = Object.keys(all);
    for (const key of keys.slice(0, Math.max(0, keys.length - 40))) delete all[key];
    storage.setItem(presetStoreKey, JSON.stringify(all));
  } catch {
    // 本地预设写入失败不阻止导出或复制。
  }
}
