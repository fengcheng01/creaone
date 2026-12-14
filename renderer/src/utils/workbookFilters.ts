import {
  parseWorkbookFilterPresets, type WorkbookFilterPreset,
} from "../../../common/workbook-filters.ts";

export {
  ALL_DIFF_KINDS, applyImportedWorkbookFilters, cellChangeKind, decodeWorkbookFilterBundle, encodeWorkbookFilterBundle,
  formatWorkbookFilterName, maxWorkbookFilterPresets, mergeImportedWorkbookFilters,
  moveWorkbookFilterPreset, normalizeWorkbookKinds, parseWorkbookFilterPresets,
  previewWorkbookFilterImport, renameWorkbookFilterPreset, saveWorkbookFilterPreset,
  sameWorkbookFilter, WORKBOOK_FILTER_BUNDLE_FORMAT, WORKBOOK_FILTER_BUNDLE_VERSION,
  workbookFiltersActive,
} from "../../../common/workbook-filters.ts";
export type {
  WorkbookFilterDraft, WorkbookFilterImportMode, WorkbookFilterImportPreview,
  WorkbookFilterImportResult, WorkbookFilterMoveDirection, WorkbookFilterPreset,
} from "../../../common/workbook-filters.ts";
export type { WorkbookFilterPortable } from "../../../src/shared/contract.ts";

export type FilterStorage = Pick<Storage, "getItem" | "setItem">;

const presetStoreKey = "creaone.workbookFilters.v1";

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
    if (presets.length) all[path] = presets.slice(0, 8);
    else delete all[path];
    const keys = Object.keys(all);
    for (const key of keys.slice(0, Math.max(0, keys.length - 40))) delete all[key];
    storage.setItem(presetStoreKey, JSON.stringify(all));
  } catch {
    // 本地预设写入失败不阻止导出或复制。
  }
}
