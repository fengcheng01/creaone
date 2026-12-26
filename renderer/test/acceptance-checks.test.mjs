import assert from "node:assert/strict";
import test from "node:test";
import { acceptanceChecks } from "../src/utils/acceptanceChecks.ts";

test("验收概览不采信旧审测或仅有成功退出码的验证", () => {
  const states = ["passed", "stale", "missing", "expired", "unrecorded", "insufficient-scope", "failed"];
  const rows = acceptanceChecks({
    plan: { state: "not-required" }, roles: [{ role: "frontend", state: "unresolved", legacy: true }],
    validations: states.map(state => ({ actionId: state, state, exitCode: 0 })),
    review: { state: "stale-implementation", passed: true, label: "结论早于试改送审" }
  });
  assert.deepEqual(rows.filter(row => row.tone === "passed").map(row => row.id), ["passed"]);
  assert.equal(rows.at(-1).status, "结论早于试改送审");
  assert.equal(rows.at(-1).tone, "waiting");
  assert.equal(rows.at(-2).tone, "failed");
  assert.ok(rows.every(row => row.status));
});

test("未指定命令时仅列出真实审批与审测", () => {
  const rows = acceptanceChecks({
    plan: { state: "pending" }, roles: [], validations: [], review: { state: "passed" }
  });
  assert.deepEqual(rows.map(row => [row.id, row.tone]), [["plan", "waiting"], ["review", "passed"]]);
});
