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
import { topicsAffectedByMemory } from "../src/utils/assistantMemoryImpact.ts";
import { diffSceneTemplate } from "../src/utils/sceneTemplateDiff.ts";
import { editableGraphKey, reconcileGraphSave } from "../src/utils/studioGraphDraft.ts";
import { isTableFilterPreset, isTableFilterPresets, upsertTableFilterPreset } from "../src/utils/tableFilterPresets.ts";
import { confirmLeaveStudio, registerStudioLeaveHandler } from "../src/utils/studioLeaveGuard.ts";
import {
  fileConflictConfirmation, fileConflictPreviewData, rollbackPreviewFromSkipped,
} from "../src/utils/fileConflictPreview.ts";
import { assistantTaskDraftPreview } from "../src/utils/assistantDraftPreview.ts";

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
  ]), { queued: 1, running: 1, completed: 2, failed: 1 });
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
  assert.doesNotMatch(mcp, /MCP 配置包草稿/);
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

test("删除助手记忆前列出当前受影响话题，项目范围不会混入其他项目", () => {
  const topics = [
    { sessionId: "home", workspaceId: "project-a" },
    { sessionId: "project-b", workspaceId: "project-b" },
    { sessionId: "source", workspaceId: null },
  ];
  assert.deepEqual(
    topicsAffectedByMemory({ scope: "personal", sourceTopicId: null }, topics).map(topic => topic.sessionId),
    ["home", "project-b", "source"],
  );
  assert.deepEqual(
    topicsAffectedByMemory({ scope: "project-a", sourceTopicId: "source" }, topics).map(topic => topic.sessionId),
    ["home", "source"],
  );
  const assistant = readFileSync(new URL("../src/components/PersonalAssistantPage.tsx", import.meta.url), "utf8");
  assert.match(assistant, /setDeleteMemoryTarget\(mem\)/);
  assert.match(assistant, /topicsAffectedByMemory\(deleteMemoryTarget, topics\)/);
  assert.match(assistant, /if \(res\.duplicate && res\.taskId && draft\.draftKind === "project_task"\)/);
  assert.match(assistant, /onClick=\{\(\) => locateProjectTask\(taskId\)\}/);
});

test("表格筛选预设校验损坏数据并按工作表去重，保留筛选、排序、图型和范围", () => {
  const base = {
    id: "preset-1",
    scope: "sheet-1",
    name: "异常大额",
    search: "退款",
    sort: { column: "金额", dir: "desc" },
    chart: { scope: "sheet-1", type: "bar", labelKey: "日期", valueKey: "金额" },
    range: "filtered",
  };
  assert.equal(isTableFilterPreset(base), true);
  assert.equal(isTableFilterPresets([base]), true);
  assert.equal(isTableFilterPresets([{ ...base, sort: { column: "金额", dir: "sideways" } }]), false);
  const replaced = upsertTableFilterPreset([base], { ...base, id: "preset-2", search: "拒付" });
  assert.deepEqual(replaced.map(preset => [preset.id, preset.search]), [["preset-2", "拒付"]]);
  const panel = readFileSync(new URL("../src/components/RightPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /upsertTableFilterPreset\(current, preset\)/);
  assert.match(panel, /setFullChartKey\(preset\.range === "all" && preset\.search\.trim\(\)/);
  assert.match(panel, /导出范围[\s\S]*当前筛选与排序后的源表全部/);
});

test("编排保存回执只替换未变化的草稿，保存期间继续编辑不会被旧响应覆盖", () => {
  const sent = { id: "graph-a", name: "A", description: "", nodes: [], edges: [], execution: undefined };
  const updated = { ...sent, name: "A-saved" };
  const clean = reconcileGraphSave(sent, sent, updated);
  assert.equal(clean.apply, true);
  assert.equal(clean.dirty, false);
  assert.equal(clean.graph.name, "A-saved");

  const newer = { ...sent, name: "A-newer" };
  const changed = reconcileGraphSave(newer, sent, updated);
  assert.equal(changed.apply, false);
  assert.equal(changed.dirty, true);
  assert.equal(changed.newerEdits, true);
  assert.equal(changed.graph.name, "A-newer");

  const otherGraph = { ...sent, id: "graph-b", name: "B" };
  const switched = reconcileGraphSave(otherGraph, sent, updated);
  assert.equal(switched.apply, false);
  assert.equal(switched.graph.id, "graph-b");
  assert.notEqual(editableGraphKey(sent), editableGraphKey(newer));
});

test("编排离开保护注册真实处理器，并支持保存、放弃与继续编辑三种选择", async () => {
  let calls = 0;
  const cleanup = registerStudioLeaveHandler(async () => {
    calls += 1;
    return calls > 1;
  });
  try {
    assert.equal(await confirmLeaveStudio(), false);
    assert.equal(await confirmLeaveStudio(), true);
  } finally {
    cleanup();
  }
  assert.equal(await confirmLeaveStudio(), true);
  const studio = readFileSync(new URL("../src/components/studio/OrchestratorStudio.tsx", import.meta.url), "utf8");
  assert.match(studio, /label: "保存并离开"/);
  assert.match(studio, /label: "放弃修改并离开"/);
  assert.match(studio, /cancelLabel: "继续编辑"/);
  assert.match(studio, /reconcileGraphSave\(/);
});

test("任务创建在首击即加锁，并按标题、项目、验收、可选优先级与截止的顺序组织", () => {
  const tasks = readFileSync(new URL("../src/components/ProjectTasksPane.tsx", import.meta.url), "utf8");
  const createStart = tasks.indexOf("function CreateTaskDialog");
  const createEnd = tasks.indexOf("function EditTaskDialog", createStart);
  const create = tasks.slice(createStart, createEnd);
  assert.match(create, /submitLockRef\.current = true/);
  assert.ok(create.indexOf("项目工作空间") < create.indexOf("验收条件"));
  assert.ok(create.indexOf("验收条件") < create.indexOf("优先级与截止时间（可选）"));
});

test("评审写失败保持原勾选并可重试，场景恢复内置模板先展示字段差异", () => {
  const panel = readFileSync(new URL("../src/components/RightPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /保存失败，已保留原勾选状态/);
  assert.match(panel, /void saveReviewToggle\(reviewWriteFailure\.checklistId, index, reviewWriteFailure\.itemId\)/);
  const scenes = readFileSync(new URL("../src/components/settings/ScenesConfigTab.tsx", import.meta.url), "utf8");
  assert.match(scenes, /diffSceneTemplate\(resetSceneTarget, defaults\)/);
  assert.match(scenes, /确认恢复内置内容/);
  assert.deepEqual(
    diffSceneTemplate(
      { label: "新名称", shortLabel: "短", description: "旧说明", toolsBadge: "工具", defaultRightTab: "diff", instruction: "旧指令" },
      { label: "编码", shortLabel: "短", description: "新说明", toolsBadge: "工具", defaultRightTab: "diff", instruction: "新指令" },
    ).map(change => change.field),
    ["label", "description", "instruction"],
  );
});

test("文件冲突先校验并展示两侧新内容，没有比较结果时不能强制覆盖", () => {
  const side = { state: "file", size: 4, binary: false, sha256: "a".repeat(64), mode: 0o644, textPreview: "新内容" };
  const preview = {
    kind: "rollback",
    currentLabel: "当前磁盘内容",
    incomingLabel: "确认回滚后将写入",
    files: [{
      filePath: "notes.md",
      current: side,
      incoming: { ...side, textPreview: "旧内容" },
      additions: 1,
      deletions: 1,
      diffText: "-新内容\n+旧内容",
      diffTruncated: false,
    }],
  };
  assert.deepEqual(fileConflictPreviewData(preview), preview);
  assert.deepEqual(fileConflictConfirmation(preview), {
    files: [{
      filePath: "notes.md",
      currentSha256: "a".repeat(64),
      currentMode: 0o644,
      incomingSha256: "a".repeat(64),
      incomingMode: 0o644,
    }],
  });
  assert.equal(fileConflictPreviewData({ ...preview, files: [{ filePath: "notes.md" }] }), undefined);
  assert.equal(fileConflictPreviewData({ ...preview, kind: "overwrite" }), undefined);
  assert.deepEqual(rollbackPreviewFromSkipped([
    { filePath: "notes.md", reason: "conflict", conflict: preview.files[0] },
  ])?.files, preview.files);
  assert.equal(rollbackPreviewFromSkipped([{ filePath: "notes.md", reason: "changed" }]), undefined);

  const panel = readFileSync(new URL("../src/components/RightPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /<FileConflictCompare preview=\{conflictAction\.preview\}/);
  // 冲突弹窗为原生模态 FileConflictDialog：busy 锁取消/Esc，无可比内容时 confirmDisabled。
  assert.match(panel, /<FileConflictDialog/);
  assert.match(panel, /busy=\{confirmingConflict\}/);
  assert.match(panel, /confirmDisabled=\{!conflictAction\.preview\?\.files\.length\}/);
  assert.match(panel, /const confirmation = fileConflictConfirmation\(pending\.preview\)/);
  const conflictDialog = readFileSync(new URL("../src/components/FileConflictDialog.tsx", import.meta.url), "utf8");
  assert.match(conflictDialog, /showModal\(\)/);
  assert.match(conflictDialog, /cancelRef\.current\?\.focus\(\)/);
  assert.match(panel, /setConflictAction\(result\.conflict/);
  assert.match(panel, /没有取得可比较的新内容，本次先阻止强制覆盖/);
  const compare = readFileSync(new URL("../src/components/FileConflictCompare.tsx", import.meta.url), "utf8");
  assert.match(compare, /逐行差异/);
  assert.match(compare, /两侧内容/);
  assert.match(compare, /preview\.currentLabel/);
  assert.match(compare, /preview\.incomingLabel/);

  // 编排工作台直接回滚 Checkpoint 时也必须先比较，不能在侧栏外绕过新内容核对。
  const studio = readFileSync(new URL("../src/components/studio/OrchestratorStudio.tsx", import.meta.url), "utf8");
  assert.match(studio, /import \{ FileConflictCompare \} from "\.\.\/FileConflictCompare"/);
  assert.match(studio, /preview: res\.preview/);
  assert.match(studio, /<FileConflictCompare preview=\{conflictPrompt\.preview\} \/>/);
  assert.match(studio, /<FileConflictDialog/);
  assert.match(studio, /busy=\{revertingCheckpointId !== null\}/);
  assert.match(studio, /confirmDisabled=\{!conflictPrompt\.preview\?\.files\.length\}/);
  assert.match(studio, /const confirmation = fileConflictConfirmation\(pending\.preview\)/);
  assert.match(studio, /setConflictPrompt\(result\.conflict[\s\S]*preview: result\.preview/);
});

test("历史导出可取消且保留筛选，时间范围明确显示本机时区与样本边界", () => {
  const taskCenter = readFileSync(new URL("../src/components/TaskCenter.tsx", import.meta.url), "utf8");
  assert.match(taskCenter, /const cancelHistoryExport = \(\) =>/);
  assert.match(taskCenter, /已取消本次导出，筛选条件已保留/);
  assert.match(taskCenter, /取消导出/);
  assert.match(taskCenter, /本机时区/);
  assert.match(taskCenter, /matchingHistory\.from/);
  assert.match(taskCenter, /matchingHistory\.generatedAt/);
  assert.match(taskCenter, /当前筛选下的已结束任务/);
});

test("插件与 MCP 卸载先列出影响范围，MCP 明确全局范围和引擎共享边界", () => {
  const plugins = readFileSync(new URL("../src/components/settings/PluginsSkillsTab.tsx", import.meta.url), "utf8");
  assert.match(plugins, /pendingDeleteSkills/);
  assert.match(plugins, /卸载后会移除插件文件及其关联 Skills/);
  assert.match(plugins, /将同时移除 \{pendingDeleteSkills\.length\} 个关联 Skill/);
  assert.match(plugins, /setPendingDeletePluginId\(p\.id\)/);

  const mcp = readFileSync(new URL("../src/components/settings/McpServersTab.tsx", import.meta.url), "utf8");
  assert.match(mcp, /作用范围：全局 · 新建与后续会话/);
  assert.match(mcp, /来源：\{srv\.pluginId \? "随插件安装" : "手动配置"\}/);
  assert.match(mcp, /删除会移除这份连接配置、工具缓存与共享设置/);
  assert.match(mcp, /将移除 \{pendingDeleteMcp\.tools\.length\} 个已发现工具/);
});

test("更新安装与全部外观重置先显示范围和退出影响，取消不会执行", () => {
  const confirm = readFileSync(new URL("../src/components/UpdateInstallConfirmDialog.tsx", import.meta.url), "utf8");
  assert.match(confirm, /<ConfirmDialog/);
  assert.match(confirm, /退出并安装新版本/);
  assert.match(confirm, /暂不安装/);
  assert.match(confirm, /暂不打开/);
  assert.match(confirm, /SHA-256 摘要已通过/);
  assert.match(confirm, /task\.ready/);

  const about = readFileSync(new URL("../src/components/settings/AboutUpdateTab.tsx", import.meta.url), "utf8");
  const sidebar = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(about, /<UpdateInstallConfirmDialog/);
  assert.match(sidebar, /<UpdateInstallConfirmDialog/);
  assert.match(about, /setPendingUpdateAction\("install"\)/);
  assert.match(sidebar, /setPendingUpdateAction\(activeUpdate\.requiresManualInstall/);
  assert.doesNotMatch(about, /onClick=\{\(\) => void installAppUpdate\(\)\}/);
  assert.doesNotMatch(sidebar, /onClick=\{\(\) => void \(activeUpdate\.requiresManualInstall \? openUpdatePackage\(\) : installAppUpdate\(\)\)\}/);
  assert.match(about, /about-verification-details/);
  assert.match(about, /版本与架构由当前清单筛选/);
  assert.match(about, /Ed25519 清单验签/);

  const appearance = readFileSync(new URL("../src/components/settings/AppearanceTab.tsx", import.meta.url), "utf8");
  assert.match(appearance, /<ConfirmDialog/);
  assert.match(appearance, /全部恢复默认外观/);
  assert.match(appearance, /浅色与深色两套字体/);
  assert.match(appearance, /不会修改对话、任务或工作区内容/);
});

test("助手新提醒先生成确认草案，确认前界面不声称已经开始执行", () => {
  const overlay = readFileSync(new URL("../src/components/AssistantChatOverlay.tsx", import.meta.url), "utf8");
  assert.match(overlay, /draft\.draftKind === "project_task" \? "确认并执行" : "确认并启用"/);
  assert.match(overlay, /提醒计划已确认并保存/);
  const page = readFileSync(new URL("../src/components/PersonalAssistantPage.tsx", import.meta.url), "utf8");
  assert.match(page, /draft\.draftKind === "project_task" \? "已确认并启动" : "提醒计划已确认并保存"/);
  assert.match(page, /待确认<\/span>/);
  assert.match(page, /版本 \{d\.revision\}/);
  assert.match(page, /draftLock.current.*return/);
  assert.match(page, /确认后启用提醒/);
});

test("最近任务断线后保留上次成功结果、同步时间与自动重连说明", () => {
  const taskCenter = readFileSync(new URL("../src/components/TaskCenter.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(taskCenter, /if \(!online\) \{[\s\S]{0,120}setRows\(\[\]\)/);
  assert.match(taskCenter, /setActivitySyncedAt\(new Date\(\)\.toISOString\(\)\)/);
  assert.match(taskCenter, /task-activity-offline/);
  assert.match(taskCenter, /连接已断开[\s\S]*上次结果/);
  assert.match(taskCenter, /连接恢复后自动刷新/);
  assert.match(taskCenter, /stale \|\| !online \? "还没有上次同步的任务/);
});

test("助手任务草案在确认前展示实际正文与验收清单，忽略损坏载荷", () => {
  assert.deepEqual(assistantTaskDraftPreview({
    description: "实现导入预览",
    acceptanceCriteria: [
      "失败项原位保留",
      { text: "导出范围可核对", required: true },
      { text: 42 },
      null,
    ],
  }), {
    description: "实现导入预览",
    criteria: ["失败项原位保留", "导出范围可核对"],
  });
  assert.deepEqual(assistantTaskDraftPreview({ description: 3, acceptanceCriteria: "broken" }), {
    description: "",
    criteria: [],
  });
  const page = readFileSync(new URL("../src/components/PersonalAssistantPage.tsx", import.meta.url), "utf8");
  const overlay = readFileSync(new URL("../src/components/AssistantChatOverlay.tsx", import.meta.url), "utf8");
  assert.match(page, /pa-draft-criteria/);
  assert.match(overlay, /pa-draft-criteria/);
});
