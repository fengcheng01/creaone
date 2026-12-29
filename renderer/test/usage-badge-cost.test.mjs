import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import ts from "typescript";

function loadCostFormatters() {
  const sourcePath = resolve(import.meta.dirname, "../src/components/UsageBadge.tsx");
  const source = readFileSync(sourcePath, "utf8");
  const labelMatch = source.match(/export function formatCostLabel[\s\S]*?\n\}/u);
  const valueMatch = source.match(/export function formatKnownCost[\s\S]*?\n\}/u);
  assert.ok(labelMatch, "UsageBadge.tsx 应导出 formatCostLabel");
  assert.ok(valueMatch, "UsageBadge.tsx 应导出 formatKnownCost");
  const snippet = `${labelMatch[0]}\n${valueMatch[0]}`;
  const transpiled = ts.transpileModule(snippet, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const runnable = transpiled.replaceAll("export function ", "function ");
  return new Function(`${runnable}\nreturn { formatCostLabel, formatKnownCost };`)();
}

test("UsageBadge 区分估算费用（参考单价/部分估算/未知）与已确认费用", () => {
  const { formatCostLabel, formatKnownCost } = loadCostFormatters();

  // 参考单价 $0.30075 必须明确标为「估算费用」与「约 $0.301（参考单价）」
  const estimatedRow = { knownCostUsd: 0.30075, costStatus: "estimated" };
  assert.equal(formatCostLabel(estimatedRow), "估算费用");
  assert.equal(formatKnownCost(estimatedRow), "约 $0.301（参考单价）");

  // 预算快照状态优先于行级状态
  const snapEstimatedRow = {
    knownCostUsd: 0.30075,
    costStatus: "exact",
    budget: { used: { knownCostUsd: 0.30075, costStatus: "estimated" } },
  };
  assert.equal(formatCostLabel(snapEstimatedRow), "估算费用");
  assert.equal(formatKnownCost(snapEstimatedRow), "约 $0.301（参考单价）");

  // 部分估算
  const partialRow = { knownCostUsd: 0.1234, costStatus: "partial" };
  assert.equal(formatCostLabel(partialRow), "估算费用");
  assert.equal(formatKnownCost(partialRow), "约 $0.123（部分估算）");

  // 未知
  const unknownRow = { knownCostUsd: null, costStatus: "unknown" };
  assert.equal(formatCostLabel(unknownRow), "估算费用");
  assert.equal(formatKnownCost(unknownRow), "未知");

  // 仅已确认费率显示「已确认费用」且无「约」前缀
  const exactRow = { knownCostUsd: 0.30075, costStatus: "exact" };
  assert.equal(formatCostLabel(exactRow), "已确认费用");
  assert.equal(formatKnownCost(exactRow), "$0.301");
});
