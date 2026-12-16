import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("设置中心导航不再提供验证动作入口", () => {
  const source = readFileSync(new URL("../src/components/SettingsModal.tsx", import.meta.url), "utf8");
  assert.match(source, /const MODAL_TABS/);
  assert.doesNotMatch(source, /project-actions|ProjectActionsTab|FileCheck|验证动作/);
});

test("场景与行为只管理工作场景，不再展示执行预算和步数上限", () => {
  const source = readFileSync(
    new URL("../src/components/settings/ScenesConfigTab.tsx", import.meta.url),
    "utf8"
  );
  assert.match(source, /工作场景配置/);
  assert.doesNotMatch(
    source,
    /单个任务的执行预算|maxModelSteps|taskTokenLimit|taskTimeLimitMinutes|保存步数|保存预算/
  );
});

test("侧栏底部使用设置入口替代插件与技能", () => {
  const source = readFileSync(
    new URL("../src/components/Sidebar.tsx", import.meta.url),
    "utf8"
  );
  assert.match(source, /sidebar-settings-link/);
  assert.match(source, /openSettings\("models"\)/);
  assert.match(source, /设置\s*<\/button>/);
  assert.doesNotMatch(source, /插件与技能|pluginStats|Puzzle/);
});
