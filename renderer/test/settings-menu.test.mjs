import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("设置中心导航不再提供验证动作入口", () => {
  const source = readFileSync(new URL("../src/components/SettingsModal.tsx", import.meta.url), "utf8");
  assert.match(source, /const MODAL_TABS/);
  assert.doesNotMatch(source, /project-actions|ProjectActionsTab|FileCheck|验证动作/);
});
