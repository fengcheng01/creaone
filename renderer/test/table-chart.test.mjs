import assert from "node:assert/strict";
import test from "node:test";
import {
  donutChartPoints,
  horizontalChartPoints,
  lineAxisLabelInterval,
  resolveChartSpec,
  tableChartPoints,
  tableChartRangeLabel,
  tableNumericColumns
} from "../../common/table-view.ts";
import { tablePreviewSchema } from "../../src/shared/contract.ts";

function table(rows, chart) {
  return {
    title: "构建统计",
    columns: ["日期", "模块", "耗时", "备注"],
    rows,
    chart
  };
}

test("图表契约接受四种侧栏图形，Agent 默认图与列配置保持不变", () => {
  for (const type of ["bar", "line", "horizontalBar", "donut"]) {
    const parsed = tablePreviewSchema.safeParse(table([], {
      type,
      labelKey: "日期",
      valueKey: "耗时"
    }));
    assert.equal(parsed.success, true, type);
  }
  assert.equal(tablePreviewSchema.safeParse(table([], {
    type: "scatter",
    labelKey: "日期",
    valueKey: "耗时"
  })).success, false);
  const sample = table([], { type: "donut", labelKey: "模块", valueKey: "耗时", unit: "秒" });
  assert.deepEqual(resolveChartSpec(sample), sample.chart);
});

test("数值列按整表识别，30 天趋势保留全部数据点并只减少坐标轴标签", () => {
  const rows = Array.from({ length: 30 }, (_, index) => ({
    日期: `12-${String(index + 1).padStart(2, "0")}`,
    模块: `module-${index}`,
    耗时: index === 0 ? "1,200" : index * 10,
    备注: index % 2 ? "完成" : null
  }));
  const sample = table(rows, { type: "line", labelKey: "日期", valueKey: "耗时" });
  assert.deepEqual(tableNumericColumns(sample), ["耗时"]);
  const points = tableChartPoints(sample, "日期", "耗时");
  assert.equal(points.length, 30);
  assert.equal(points[0].value, 1200);
  assert.equal(points.at(-1).label, "12-30");
  assert.equal(points.at(-1).value, 290);
  assert.equal(lineAxisLabelInterval(30), 3);
  assert.ok(Math.ceil(30 / (lineAxisLabelInterval(30) + 1)) <= 8);
  assert.equal(lineAxisLabelInterval(5), 0);
});

test("图表范围文案区分全表和当前搜索筛选，零行也明确显示", () => {
  assert.equal(tableChartRangeLabel("all", 30), "全表 · 30 项");
  assert.equal(tableChartRangeLabel("filtered", 3), "筛选结果 · 3 项");
  assert.equal(tableChartRangeLabel("filtered", 0), "筛选结果 · 0 项");
});

test("横向条形可展示 30 至 60 个类目，超出时明确截到 60 项", () => {
  const points = Array.from({ length: 75 }, (_, index) => ({
    label: `长模块名称-${index}`,
    value: 75 - index
  }));
  assert.equal(horizontalChartPoints(points.slice(0, 60)).length, 60);
  assert.equal(horizontalChartPoints(points).length, 60);
  assert.equal(horizontalChartPoints(points).at(-1).label, "长模块名称-59");
});

test("环形图只保留正数，长尾按值合并到其他且不修改原数据", () => {
  const points = Array.from({ length: 12 }, (_, index) => ({
    label: `模块-${index}`,
    value: 100 - index
  })).concat([{ label: "零", value: 0 }, { label: "负值", value: -20 }]);
  const original = structuredClone(points);
  const result = donutChartPoints(points);
  assert.equal(result.length, 9);
  assert.equal(result[0].label, "模块-0");
  assert.equal(result.at(-1).label, "其他");
  assert.equal(result.at(-1).value, 92 + 91 + 90 + 89);
  assert.deepEqual(points, original);
  assert.deepEqual(donutChartPoints([{ label: "不算", value: 0 }, { label: "负数", value: -1 }]), []);
});
