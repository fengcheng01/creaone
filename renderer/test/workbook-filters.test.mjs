import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_DIFF_KINDS, cellChangeKind, formatWorkbookFilterName, normalizeWorkbookKinds,
  parseWorkbookFilterPresets, readWorkbookFilterPresets, saveWorkbookFilterPreset,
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
