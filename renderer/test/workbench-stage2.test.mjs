import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  readSessionPanelState, reconcileScopedCollectionIndex, sessionPanelStorageKey, writeSessionPanelState,
} from "../src/utils/sessionWorkspaceState.ts";
import { summarizeAgentTasks } from "../src/utils/sessionOverview.ts";
import {
  confirmDiscardUnsavedChanges, pendingUnsavedLabels, registerUnsavedChangesGuard,
} from "../src/utils/unsavedChanges.ts";
import { settleAppDialog, subscribeAppDialogs } from "../src/utils/appDialog.ts";
import { RightTab } from "../../src/shared/contract.ts";

function memoryStorage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    values,
  };
}

test("右栏筛选按会话隔离，损坏或过期值安全回退", () => {
  const storage = memoryStorage();
  writeSessionPanelState(storage, "session/a", "table-search", "订单");
  writeSessionPanelState(storage, "session-b", "table-search", "库存");
  assert.equal(readSessionPanelState(storage, "session/a", "table-search", "", v => typeof v === "string"), "订单");
  assert.equal(readSessionPanelState(storage, "session-b", "table-search", "", v => typeof v === "string"), "库存");
  assert.match(sessionPanelStorageKey("session/a", "table-search"), /session%2Fa/);
  storage.setItem(sessionPanelStorageKey("session/a", "table-search"), "{broken");
  assert.equal(readSessionPanelState(storage, "session/a", "table-search", "", v => typeof v === "string"), "");
  storage.setItem(sessionPanelStorageKey("session/a", "table-search"), "42");
  assert.equal(readSessionPanelState(storage, "session/a", "table-search", "", v => typeof v === "string"), "");
});

test("表格与评审索引在切换会话和异步加载期间不被空列表覆盖", () => {
  // 切到已保存索引为 2 的会话时，旧会话列表先被清空，再异步加载新列表。
  assert.equal(reconcileScopedCollectionIndex({ sessionId: "old", count: 3 }, "new", 0, 2), null);
  assert.equal(reconcileScopedCollectionIndex({ sessionId: "new", count: 0 }, "new", 3, 2), null);
  // 同一会话新增一项时跟随到最新，条目减少时只校正越界索引。
  assert.equal(reconcileScopedCollectionIndex({ sessionId: "new", count: 3 }, "new", 4, 2), 3);
  assert.equal(reconcileScopedCollectionIndex({ sessionId: "new", count: 4 }, "new", 2, 3), 1);
  assert.equal(reconcileScopedCollectionIndex({ sessionId: "new", count: 4 }, "new", 3, 1), null);
  assert.equal(reconcileScopedCollectionIndex({ sessionId: "new", count: 3 }, "new", 0, 2), null);
  // 从未保存过选择的会话仍沿用原默认：首次拿到数据时定位最新一项。
  assert.equal(reconcileScopedCollectionIndex({ sessionId: "new", count: 0 }, "new", 3, 0, false), 2);
  // 有已保存选择时保留已选项，即使它恰好是第 0 项。
  assert.equal(reconcileScopedCollectionIndex({ sessionId: "new", count: 0 }, "new", 3, 0, true), null);
});

test("独立概览纳入真实右栏标签，协作任务只统计实际状态", () => {
  assert.equal(RightTab.parse("overview"), "overview");
  assert.deepEqual(summarizeAgentTasks([
    { status: "queued" }, { status: "running" }, { status: "completed" },
    { status: "merged" }, { status: "failed" }, { status: "cancelled" },
  ]), { queued: 1, running: 1, completed: 2 });
  const panel = readFileSync(new URL("../src/components/RightPanel.tsx", import.meta.url), "utf8");
  assert.ok(panel.indexOf('{ id: "overview", label: "概览" }') < panel.indexOf('{ id: "diff", label: "变更" }'));
  assert.match(panel, /sessionStats.sessionCostSummary/);
  assert.match(panel, /sessionStats.steps/);
  assert.match(panel, /promotedBrowser/);
  assert.match(panel, /right-tools-menu/);
  assert.match(panel, /aria-haspopup="menu"/);
});

test("未保存草稿注册表忽略已保存项，并在离开前请求一次明确确认", async () => {
  const cleanupClean = registerUnsavedChangesGuard(() => false, "已保存表单");
  const cleanupDirty = registerUnsavedChangesGuard(() => true, "编排规则");
  try {
    assert.deepEqual(pendingUnsavedLabels(), ["编排规则"]);
    let requested;
    const unsubscribe = subscribeAppDialogs(request => {
      if (request?.kind !== "confirm") return;
      requested = request.options;
      settleAppDialog(request.id, false);
    });
    assert.equal(await confirmDiscardUnsavedChanges(), false);
    assert.equal(requested.title, "放弃未保存的修改？");
    assert.equal(requested.detail, "编排规则");
    unsubscribe();
  } finally {
    cleanupDirty();
    cleanupClean();
  }
  assert.deepEqual(pendingUnsavedLabels(), []);
  assert.equal(await confirmDiscardUnsavedChanges(), true);
});

test("关闭弹窗或设置分类时只确认所属界面的草稿，不牵连背后页面", async () => {
  const cleanupSettings = registerUnsavedChangesGuard(() => true, "MCP 服务配置", "settings");
  const cleanupAssistant = registerUnsavedChangesGuard(() => true, "助手记忆或话题草稿", "assistant-page");
  try {
    assert.deepEqual(pendingUnsavedLabels("settings"), ["MCP 服务配置"]);
    assert.deepEqual(pendingUnsavedLabels("assistant-page"), ["助手记忆或话题草稿"]);
    let detail = "";
    const unsubscribe = subscribeAppDialogs(request => {
      if (request?.kind !== "confirm") return;
      detail = request.options.detail;
      settleAppDialog(request.id, true);
    });
    assert.equal(await confirmDiscardUnsavedChanges("settings"), true);
    assert.equal(detail, "MCP 服务配置");
    unsubscribe();
  } finally {
    cleanupAssistant();
    cleanupSettings();
  }
});

test("推理档位只预览后应用，设置表单退出共用离开保护", () => {
  const picker = readFileSync(new URL("../src/components/ComposerModelPopover.tsx", import.meta.url), "utf8");
  assert.match(picker, /reasoningPreview/);
  assert.ok(picker.includes("setReasoningPreview(level)"));
  assert.match(picker, /应用到下一轮/);
  assert.ok(picker.includes("setReasoningLevel(effectiveReasoningPreview)"));
  const settings = readFileSync(new URL("../src/components/SettingsModal.tsx", import.meta.url), "utf8");
  assert.match(settings, /confirmDiscardUnsavedChanges/);
  assert.match(settings, /requestTab/);
});

test("编辑已有 MCP 服务与 Skill 时以打开时的快照判断改动，初始加载不算草稿", () => {
  const mcp = readFileSync(new URL("../src/components/settings/McpServersTab.tsx", import.meta.url), "utf8");
  assert.match(mcp, /formBaselineRef\.current = \{[\s\S]*name: srv\.name[\s\S]*riskLevel: srv\.riskLevel/);
  assert.match(mcp, /const formDirty = formOpen && \([\s\S]*command !== formBaselineRef\.current\.command/);
  assert.match(mcp, /useUnsavedChangesGuard\(formDirty, "MCP 服务配置", "settings"\)/);
  assert.match(mcp, /"MCP 配置包草稿",\s*"settings"/);
  assert.doesNotMatch(mcp, /formOpen && Boolean\(name\.trim\(\)/);

  const skills = readFileSync(new URL("../src/components/settings/PluginsSkillsTab.tsx", import.meta.url), "utf8");
  assert.match(skills, /skillBaselineRef\.current = \{ name: found\.name, scene: found\.scene, contentMd: found\.contentMd \}/);
  assert.match(skills, /const skillDirty = skillFormOpen && \([\s\S]*skillContentMd !== skillBaselineRef\.current\.contentMd/);
  assert.match(skills, /useUnsavedChangesGuard\(\s*skillDirty,/);
  assert.doesNotMatch(skills, /skillFormOpen && Boolean\(skillName\.trim\(\)/);
});

test("同组件多份草稿与助手记忆编辑器各自确认，取消不会误丢弃另一份输入", () => {
  const memory = readFileSync(new URL("../src/components/settings/MemoryTab.tsx", import.meta.url), "utf8");
  assert.match(memory, /const confirmCreateLeave = useUnsavedChangesGuard\(createDirty/);
  assert.match(memory, /const confirmEditLeave = useUnsavedChangesGuard\(editDirty/);
  assert.doesNotMatch(memory, /confirmCreateLeave\(\)\.then\([\s\S]{0,120}confirmEditLeave/);

  const scenes = readFileSync(new URL("../src/components/settings/ScenesConfigTab.tsx", import.meta.url), "utf8");
  assert.match(scenes, /const confirmCreateLeave = useUnsavedChangesGuard\(createDirty/);
  assert.match(scenes, /const confirmEditLeave = useUnsavedChangesGuard\(editDirty/);

  const assistant = readFileSync(new URL("../src/components/PersonalAssistantPage.tsx", import.meta.url), "utf8");
  assert.match(assistant, /editingMemoryBaselineRef/);
  assert.match(assistant, /useUnsavedChangesGuard\(editingMemoryDirty, "助手记忆编辑", "assistant-page"\)/);
  assert.match(assistant, /beginEditMemory\(mem\)/);
  assert.doesNotMatch(assistant, /onClick=\{\(\) => setEditingMemory\(null\)\}>取消/);

  const models = readFileSync(new URL("../src/components/settings/ModelsSecurityTab.tsx", import.meta.url), "utf8");
  assert.match(models, /modelFormBaselineRef/);
  assert.match(models, /useUnsavedChangesGuard\(modelFormDirty, "模型供应商配置", "settings"\)/);
  assert.match(models, /await confirmModelFormLeave\(\)\) setModelFormOpen\(false\)/);
});
