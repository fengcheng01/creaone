import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_DIFF_KINDS, applyImportedWorkbookFilters, cellChangeKind, decodeWorkbookFilterBundle, encodeWorkbookFilterBundle,
  formatWorkbookFilterName, mergeImportedWorkbookFilters, moveWorkbookFilterPreset, normalizeWorkbookKinds,
  parseWorkbookFilterPresets, previewWorkbookFilterImport, readWorkbookFilterPresets,
  renameWorkbookFilterPreset, saveWorkbookFilterPreset,
  workbookFiltersActive, writeWorkbookFilterPresets,
} from "../src/utils/workbookFilters.ts";

const draft = (query = "", overrides = {}) => ({
  range: "current", field: "all", query, kinds: [...ALL_DIFF_KINDS], ...overrides,
});

function memoryStorage() {
  const values = new Map();
  return {
    values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

test("差异类型归一化保留至少一种，并按新增移除和改值识别单元格变化", () => {
  assert.deepEqual(normalizeWorkbookKinds([]), ALL_DIFF_KINDS);
  assert.deepEqual(normalizeWorkbookKinds(["removed", "changed", "removed"]), ["changed", "removed"]);
  assert.deepEqual(normalizeWorkbookKinds(["unknown"]), ALL_DIFF_KINDS);
  assert.equal(cellChangeKind({ before: null, after: "新值" }), "added");
  assert.equal(cellChangeKind({ before: "旧值", after: null }), "removed");
  assert.equal(cellChangeKind({ before: "旧值", after: "新值" }), "changed");
  assert.equal(workbookFiltersActive({ query: "  ", kinds: ALL_DIFF_KINDS }), false);
  assert.equal(workbookFiltersActive({ query: "金额", kinds: ALL_DIFF_KINDS }), true);
  assert.equal(workbookFiltersActive({ query: "", kinds: ["added"] }), true);
});

test("常用筛选自动生成可读名称，并按当前工作簿隔离", () => {
  assert.equal(formatWorkbookFilterName({
    range: "current", field: "after", query: " 甲 ", kinds: ["removed", "added"],
  }, "汇总"), "汇总 · 新增+移除 · 新值 · “甲”");
  assert.equal(formatWorkbookFilterName({
    range: "all", field: "all", query: "", kinds: ALL_DIFF_KINDS,
  }, "汇总"), "全部表 · 全部类型");
  assert.equal(formatWorkbookFilterName(draft("x".repeat(200)), "长名称").length, 80);
});

test("保存常用筛选会去重并保留最近八个条件", () => {
  let presets = [];
  for (let index = 0; index < 10; index++) {
    presets = saveWorkbookFilterPreset(presets, draft("条件" + index), "销售").presets;
  }
  assert.equal(presets.length, 8);
  assert.deepEqual(presets.map(preset => preset.query), [9, 8, 7, 6, 5, 4, 3, 2].map(index => "条件" + index));
  const repeated = saveWorkbookFilterPreset(presets, draft(" 条件9 "), "另一个表");
  assert.equal(repeated.preset.id, presets[0].id);
  assert.equal(repeated.presets.length, 8);
  const combined = saveWorkbookFilterPreset(presets, draft("组合", {
    range: "all", field: "before", kinds: ["removed"],
  }), "销售").presets[0];
  assert.equal(combined.name, "全部表 · 移除 · 原值 · “组合”");
  assert.deepEqual(combined.kinds, ["removed"]);
});

test("筛选预设解析容忍损坏数据并严格限制字段、数量与空类型", () => {
  const valid = { id: "ok", name: "n".repeat(100), range: "all", field: "after", query: "金额", kinds: [] };
  const parsed = parseWorkbookFilterPresets(JSON.stringify([
    valid,
    { ...valid, id: "bad-range", range: "other" },
    { ...valid, id: "bad-field", field: "both" },
    { ...valid, id: "bad-kind", kinds: ["renamed"] },
    { ...valid, id: "long-query", query: "x".repeat(201) },
  ]));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, "ok");
  assert.equal(parsed[0].name.length, 80);
  assert.deepEqual(parsed[0].kinds, ALL_DIFF_KINDS);
  assert.deepEqual(parseWorkbookFilterPresets("{bad json"), []);
  assert.deepEqual(parseWorkbookFilterPresets(JSON.stringify({ items: [valid] })), []);
});

test("预设按路径读写、支持特殊路径并只保留最近四十个路径", () => {
  const storage = memoryStorage();
  const preset = id => ({
    id, name: id, range: "current", field: "all", query: id, kinds: ["changed"],
  });
  writeWorkbookFilterPresets(storage, "甲.xlsx", [preset("a")]);
  writeWorkbookFilterPresets(storage, "乙.xlsx", [preset("b")]);
  assert.deepEqual(readWorkbookFilterPresets(storage, "甲.xlsx").map(item => item.id), ["a"]);
  assert.deepEqual(readWorkbookFilterPresets(storage, "丙.xlsx"), []);
  writeWorkbookFilterPresets(storage, "__proto__", [preset("proto")]);
  assert.deepEqual(readWorkbookFilterPresets(storage, "__proto__").map(item => item.id), ["proto"]);
  assert.deepEqual(readWorkbookFilterPresets(storage, "constructor"), []);
  for (let index = 0; index < 45; index++) {
    writeWorkbookFilterPresets(storage, "路径-" + index, [preset("p" + index)]);
  }
  const stored = JSON.parse(storage.getItem("creaone.workbookFilters.v1"));
  assert.equal(Object.keys(stored).length, 40);
  assert.deepEqual(readWorkbookFilterPresets(storage, "路径-0"), []);
  assert.deepEqual(readWorkbookFilterPresets(storage, "路径-4"), []);
  assert.equal(readWorkbookFilterPresets(storage, "路径-5")[0].id, "p5");
  assert.equal(readWorkbookFilterPresets(storage, "路径-44")[0].id, "p44");
});

test("筛选预设包可导出并严格校验版本、字段和数量", () => {
  const preset = saveWorkbookFilterPreset([], draft("新增", {
    range: "all", field: "after", kinds: ["added"],
  }), "销售").preset;
  const raw = encodeWorkbookFilterBundle([preset], "2026-12-14T12:00:00.000Z");
  assert.ok(raw.endsWith("\n"));
  assert.deepEqual(decodeWorkbookFilterBundle(raw), [{
    name: preset.name, range: "all", field: "after", query: "新增", kinds: ["added"],
  }]);
  assert.throws(() => decodeWorkbookFilterBundle(raw.replace("creaone-workbook-filter-presets", "other")), /版本/);
  assert.throws(() => decodeWorkbookFilterBundle(raw.replace('"version": 1', '"version": 2')), /版本/);
  assert.throws(() => decodeWorkbookFilterBundle("{bad"), /JSON/);
  assert.throws(() => decodeWorkbookFilterBundle(raw.replace('"added"', '"renamed"')), /无效条件/);
  const tooMany = Array.from({ length: 9 }, (_, index) => ({ ...preset, name: "条件" + index }));
  assert.throws(() => encodeWorkbookFilterBundle(tooMany), /最多/);
  const bundleTooMany = JSON.parse(raw);
  bundleTooMany.presets = Array.from({ length: 9 }, () => bundleTooMany.presets[0]);
  assert.throws(() => decodeWorkbookFilterBundle(JSON.stringify(bundleTooMany)), /最多/);
});

test("导入筛选预设去重、补足容量并保留已有条件", () => {
  const existing = Array.from({ length: 7 }, (_, index) => ({
    id: "old-" + index, name: "已有" + index, range: "current", field: "all", query: "旧" + index, kinds: ["changed"],
  }));
  const incoming = [
    { name: "重复", range: "current", field: "all", query: "旧0", kinds: ["changed"] },
    { name: "新条件", range: "all", field: "after", query: " 金额 ", kinds: ["added", "added"] },
    { name: "超容量", range: "current", field: "all", query: "多余", kinds: ["removed"] },
  ];
  const merged = mergeImportedWorkbookFilters(existing, incoming, 1000);
  assert.equal(merged.presets.length, 8);
  assert.equal(merged.imported.length, 1);
  assert.equal(merged.duplicateCount, 1);
  assert.equal(merged.skippedCount, 1);
  assert.equal(merged.presets[0].name, "新条件");
  assert.equal(merged.presets[0].query, "金额");
  assert.deepEqual(merged.presets[0].kinds, ["added"]);
  assert.notEqual(merged.presets[0].id, "new");
  assert.deepEqual(merged.presets.slice(1).map(item => item.id), existing.map(item => item.id));
  const repeated = mergeImportedWorkbookFilters([], [
    { name: "第一条", range: "all", field: "after", query: "金额", kinds: ["added"] },
    { name: "重复条", range: "all", field: "after", query: " 金额 ", kinds: ["added"] },
  ], 2000);
  assert.equal(repeated.imported.length, 1);
  assert.equal(repeated.duplicateCount, 1);
});

test("导入筛选预设可明确覆盖当前工作簿并清理包内重复条件", () => {
  const existing = [{
    id: "old", name: "旧条件", range: "current", field: "all", query: "旧", kinds: ["changed"],
  }];
  const incoming = [
    { name: "新一", range: "all", field: "after", query: " 金额 ", kinds: ["added"] },
    { name: "重复一", range: "all", field: "after", query: "金额", kinds: ["added", "added"] },
    { name: "新二", range: "current", field: "address", query: "A1", kinds: ["removed"] },
  ];
  const replaced = applyImportedWorkbookFilters(existing, incoming, "replace", 3000);
  assert.equal(replaced.replacedCount, 1);
  assert.equal(replaced.presets.length, 2);
  assert.deepEqual(replaced.presets.map(item => item.query), ["金额", "A1"]);
  assert.equal(replaced.imported.length, 2);
  assert.equal(replaced.duplicateCount, 1);
  assert.ok(replaced.presets.every(item => item.id.startsWith("import-")));
  const cleared = applyImportedWorkbookFilters(existing, [], "replace", 4000);
  assert.deepEqual(cleared.presets, []);
  assert.equal(cleared.imported.length, 0);
  assert.equal(cleared.replacedCount, 1);
});

test("筛选预设可重命名、自动处理重名并按原顺序持久化", () => {
  const first = {
    id: "first", name: "原名称", range: "current", field: "all", query: "甲", kinds: ["changed"],
  };
  const second = {
    id: "second", name: "已有名称", range: "all", field: "after", query: "乙", kinds: ["added"],
  };
  const presets = [first, second];
  const renamed = renameWorkbookFilterPreset(presets, "first", "  新名称  ");
  assert.equal(renamed.preset.name, "新名称");
  assert.deepEqual(renamed.presets.map(item => item.id), ["first", "second"]);
  assert.equal(presets[0].name, "原名称");
  const deduplicated = renameWorkbookFilterPreset(presets, "first", "已有名称");
  assert.equal(deduplicated.preset.name, "已有名称（2）");
  assert.equal(renameWorkbookFilterPreset(presets, "first", "x".repeat(80)).preset.name.length, 80);
  assert.throws(() => renameWorkbookFilterPreset(presets, "first", "   "), /不能为空/);
  assert.throws(() => renameWorkbookFilterPreset(presets, "first", "x".repeat(81)), /80/);
  assert.throws(() => renameWorkbookFilterPreset(presets, "missing", "名称"), /未找到/);
  const storage = memoryStorage();
  writeWorkbookFilterPresets(storage, "排序.xlsx", deduplicated.presets);
  assert.deepEqual(readWorkbookFilterPresets(storage, "排序.xlsx").map(item => item.id), ["first", "second"]);
  assert.equal(readWorkbookFilterPresets(storage, "排序.xlsx")[0].name, "已有名称（2）");
});

test("筛选预设上移下移保持边界、不修改输入并持久化顺序", () => {
  const presets = ["a", "b", "c"].map(id => ({
    id, name: id, range: "current", field: "all", query: id, kinds: ["changed"],
  }));
  const movedUp = moveWorkbookFilterPreset(presets, "b", "up");
  assert.deepEqual(movedUp.map(item => item.id), ["b", "a", "c"]);
  assert.deepEqual(presets.map(item => item.id), ["a", "b", "c"]);
  const movedDown = moveWorkbookFilterPreset(presets, "b", "down");
  assert.deepEqual(movedDown.map(item => item.id), ["a", "c", "b"]);
  assert.equal(moveWorkbookFilterPreset(presets, "a", "up"), presets);
  assert.equal(moveWorkbookFilterPreset(presets, "c", "down"), presets);
  assert.equal(moveWorkbookFilterPreset(presets, "missing", "up"), presets);
  const storage = memoryStorage();
  writeWorkbookFilterPresets(storage, "移动.xlsx", movedDown);
  assert.deepEqual(readWorkbookFilterPresets(storage, "移动.xlsx").map(item => item.id), ["a", "c", "b"]);
});

test("筛选预设导入预览准确区分新增、重复、容量略过与覆盖移除", () => {
  const existing = Array.from({ length: 7 }, (_, index) => ({
    id: "old-" + index, name: "已有" + index, range: "current", field: "all",
    query: "旧" + index, kinds: ["changed"],
  }));
  const incoming = [
    { name: "重复", range: "current", field: "all", query: "旧0", kinds: ["changed"] },
    { name: "新增", range: "all", field: "after", query: " 金额 ", kinds: ["added", "added"] },
    { name: "超出", range: "current", field: "all", query: "多余", kinds: ["removed"] },
  ];
  const mergedPreview = previewWorkbookFilterImport(existing, incoming, "merge");
  assert.deepEqual(mergedPreview.additions.map(item => [item.name, item.query, item.kinds]), [["新增", "金额", ["added"]]]);
  assert.deepEqual(mergedPreview.duplicates.map(item => item.name), ["重复"]);
  assert.deepEqual(mergedPreview.skipped.map(item => item.name), ["超出"]);
  assert.deepEqual(mergedPreview.removed, []);
  const merged = applyImportedWorkbookFilters(existing, incoming, "merge", 5000);
  assert.equal(merged.imported.length, mergedPreview.additions.length);
  assert.equal(merged.duplicateCount, mergedPreview.duplicates.length);
  assert.equal(merged.skippedCount, mergedPreview.skipped.length);

  const replaceExisting = existing.slice(0, 2);
  const replacePreview = previewWorkbookFilterImport(replaceExisting, incoming, "replace");
  assert.deepEqual(replacePreview.additions.map(item => item.name), ["重复", "新增", "超出"]);
  assert.deepEqual(replacePreview.removed.map(item => item.id), ["old-0", "old-1"]);
  assert.equal(replacePreview.duplicates.length, 0);
  const replaced = applyImportedWorkbookFilters(replaceExisting, incoming, "replace", 6000);
  assert.equal(replaced.replacedCount, 2);
  assert.equal(replaced.presets.length, 3);
});
